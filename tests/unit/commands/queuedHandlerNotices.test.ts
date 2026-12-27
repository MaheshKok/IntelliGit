import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch } from "../../../src/types";

const mocks = vi.hoisted(() => ({
    showErrorMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    executeCommand: vi.fn(),
}));

vi.mock("vscode", () => ({
    l10n: {
        t: (message: string, args?: Record<string, unknown>) =>
            args
                ? message.replace(/\{(\w+)\}/g, (_match, key: string) => String(args[key] ?? ""))
                : message,
    },
    window: {
        showErrorMessage: mocks.showErrorMessage,
        showWarningMessage: mocks.showWarningMessage,
        showInformationMessage: mocks.showInformationMessage,
    },
    commands: { executeCommand: mocks.executeCommand },
    ProgressLocation: { Notification: 15 },
}));

vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: async (_label: string, task: () => Promise<void>) => task(),
    showTimedInformationMessage: vi.fn(),
    showTimedWarningMessage: vi.fn(),
}));

import { createBranchCommands } from "../../../src/commands/branchCommands";

const TOPIC: Branch = {
    name: "topic",
    hash: "a".repeat(40),
    isRemote: false,
    isCurrent: false,
    ahead: 0,
    behind: 0,
};

const git = async (args: string[]) => (args[0] === "rev-parse" ? `${TOPIC.hash}\n` : "");

/** Starts one real branch handler on fake Git and tells whether it has settled. */
function startHandler(
    id: string,
    options: { git?: (args: string[]) => Promise<string>; refresh?: () => Promise<void> } = {},
): {
    done: () => boolean;
    settled: Promise<void>;
    run: ReturnType<typeof vi.fn>;
} {
    const run = vi.fn(options.git ?? git);
    const executor = {
        run,
        runBinary: vi.fn(async () => ({ stdout: Buffer.from(""), exitCode: 1 })),
        runWithinMutationGate: async <T>(task: (gated: typeof run) => Promise<T>) => task(run),
    };
    const entry = createBranchCommands({
        executor,
        gitOps: {
            getConflictFilesDetailed: vi.fn(async () => []),
            getGitDirectories: async () => ({ root: "/repo", gitDir: "/repo/.git" }),
        },
        changelists: { connect: async () => undefined, get: () => ({}) },
        getCurrentBranchName: () => "main",
        getCurrentBranches: () => [TOPIC],
        createWorktree: vi.fn(async () => undefined),
        openConflictSession: vi.fn(async () => undefined),
        refreshConflictUi: vi.fn(async () => undefined),
        refreshRepository: vi.fn(options.refresh ?? (async () => undefined)),
    } as any).find((candidate) => candidate.id === id);
    if (!entry) throw new Error(`${id} is no longer registered`);
    let finished = false;
    const settled = entry.handler({ branch: TOPIC } as any).then(() => {
        finished = true;
    });
    return { done: () => finished, settled, run };
}

// The branch-click queue (#548) holds every later click in the repository until this handler
// returns, and an unanswered "Deleted" offer can wait in the notification center forever.
describe("Delete Branch's Deleted offer", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.showWarningMessage.mockImplementation(async (_message: string, ...rest: unknown[]) =>
            rest.find((item) => typeof item === "string"),
        );
    });

    it("finishes the delete while the Deleted offer is still open", async () => {
        mocks.showInformationMessage.mockReturnValue(new Promise(() => undefined));
        const { done, settled, run } = startHandler("intelligit.deleteBranch");

        await vi.waitFor(() =>
            expect(mocks.showInformationMessage).toHaveBeenCalledWith("Deleted: topic", "Restore"),
        );
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(run, "control: Git deleted the branch").toHaveBeenCalledWith([
            "branch",
            "-d",
            "topic",
        ]);
        expect(done(), "Delete must not wait for the Deleted offer").toBe(true);
        await settled;
    });

    it("reports a failed Deleted offer instead of leaving its rejection unhandled", async () => {
        mocks.showInformationMessage.mockRejectedValue(new Error("offer broke"));
        const { settled } = startHandler("intelligit.deleteBranch");
        await settled;

        await vi.waitFor(() =>
            expect(mocks.showErrorMessage).toHaveBeenCalledWith(
                "Delete tracked branch failed: offer broke",
            ),
        );
    });
});

// The same holds for Merge into Current's error toasts: a toast the user never dismisses stays
// pending, so awaiting it would hold every later branch click in the repository.
describe("Merge into Current's error toasts", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.showWarningMessage.mockImplementation(async (_message: string, ...rest: unknown[]) =>
            rest.find((item) => typeof item === "string"),
        );
        mocks.showErrorMessage.mockReturnValue(new Promise(() => undefined));
    });

    it.each([
        [
            "Merge failed: local changes would be overwritten",
            {
                git: async (args: string[]) => {
                    if (args[0] === "merge") throw new Error("local changes would be overwritten");
                    return git(args);
                },
            },
        ],
        [
            "Merge succeeded, but refresh failed: panel gone",
            {
                refresh: async () => {
                    throw new Error("panel gone");
                },
            },
        ],
    ])("finishes while the toast %j is still open", async (toast, options) => {
        const { done, settled } = startHandler("intelligit.mergeIntoCurrent", options);

        await vi.waitFor(() => expect(mocks.showErrorMessage).toHaveBeenCalledWith(toast));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(done(), "Merge must not wait for its error toast").toBe(true);
        await settled;
    });
});
