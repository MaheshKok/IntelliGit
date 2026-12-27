import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { RepositoryMutationCoordinator } from "../../../src/git/mutationCoordinator";

const TOPIC: Branch = {
    name: "topic",
    hash: "a".repeat(40),
    isRemote: false,
    isCurrent: false,
    ahead: 0,
    behind: 0,
};
const DELETE_PAYLOADS = {
    "intelligit.deleteBranch": { branch: TOPIC },
    "intelligit.deleteBranches": { branches: [TOPIC] },
};

const git = async (args: string[]) => (args[0] === "rev-parse" ? `${TOPIC.hash}\n` : "");
const nextTimerTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Starts one real branch handler on fake Git and tells whether it has settled. */
function startHandler(
    id: string,
    options: {
        git?: (args: string[]) => Promise<string>;
        refresh?: () => Promise<void>;
        payload?: unknown;
        inClickOrder?: (run: () => Promise<void>) => Promise<void>;
    } = {},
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
        inClickOrder: options.inClickOrder,
    } as any).find((candidate) => candidate.id === id);
    if (!entry) throw new Error(`${id} is no longer registered`);
    let finished = false;
    const settled = entry.handler((options.payload ?? { branch: TOPIC }) as any).then(() => {
        finished = true;
    });
    return { done: () => finished, settled, run };
}

/** Collects the rejections nothing handled while `task` and one more timer turn run. */
async function unhandledRejectionsDuring(task: () => Promise<void>): Promise<unknown[]> {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
        await task();
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
    } finally {
        process.off("unhandledRejection", record);
    }
    return unhandled;
}

let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
    vi.clearAllMocks();
    mocks.showWarningMessage.mockImplementation(async (_message: string, ...rest: unknown[]) =>
        rest.find((item) => typeof item === "string"),
    );
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => consoleError.mockRestore());

// The branch-click queue (#548) holds every later click in the repository until this handler
// returns, and an unanswered "Deleted" offer can wait in the notification center forever.
describe("Delete Branch's Deleted offer", () => {
    it("finishes the delete while the Deleted offer is still open", async () => {
        mocks.showInformationMessage.mockReturnValue(new Promise(() => undefined));
        const { done, settled, run } = startHandler("intelligit.deleteBranch");

        await vi.waitFor(() =>
            expect(mocks.showInformationMessage).toHaveBeenCalledWith("Deleted: topic", "Restore"),
        );
        await nextTimerTurn();

        expect(run, "control: Git deleted the branch").toHaveBeenCalledWith([
            "branch",
            "-d",
            "topic",
        ]);
        expect(done(), "Delete must not wait for the Deleted offer").toBe(true);
        await settled;
    });

    it.each(Object.entries(DELETE_PAYLOADS))(
        "%s reports a failed Deleted offer, and leaves no rejection unhandled",
        async (id, payload) => {
            mocks.showInformationMessage.mockRejectedValue(new Error("offer broke"));
            mocks.showErrorMessage.mockRejectedValue(new Error("toast broke"));

            const unhandled = await unhandledRejectionsDuring(async () => {
                await startHandler(id, { payload }).settled;
                await vi.waitFor(() =>
                    expect(mocks.showErrorMessage).toHaveBeenCalledWith(
                        "Delete tracked branch failed: offer broke",
                    ),
                );
            });

            expect(unhandled, "no rejection may be left unhandled").toEqual([]);
            expect(consoleError).toHaveBeenCalledWith(
                "[IntelliGit] A step that runs in the background failed:",
                expect.objectContaining({ message: "toast broke" }),
            );
        },
    );

    it.each(Object.entries(DELETE_PAYLOADS))(
        "%s's Restore waits for its turn in the repository's click queue",
        async (id, payload) => {
            const queue = new RepositoryMutationCoordinator();
            const inClickOrder = (run: () => Promise<void>) => queue.run("repo", run);
            let pick!: (choice: string) => void;
            mocks.showInformationMessage.mockReturnValue(
                new Promise((resolve) => {
                    pick = resolve;
                }),
            );
            const { settled, run } = startHandler(id, { payload, inClickOrder });
            await settled;
            const restores = () =>
                run.mock.calls.filter(([args]) => args[0] === "branch" && args[1] === "topic");
            let releaseLaterClick!: () => void;
            const laterClick = queue.run(
                "repo",
                () =>
                    new Promise<void>((resolve) => {
                        releaseLaterClick = resolve;
                    }),
            );

            pick("Restore");
            await nextTimerTurn();
            expect(restores(), "Restore must wait for the click ahead of it").toEqual([]);
            releaseLaterClick();
            await laterClick;

            await vi.waitFor(() =>
                expect(restores()).toEqual([[["branch", "topic", `${TOPIC.hash}^{commit}`]]]),
            );
        },
    );
});

// The same holds for Merge into Current's error toasts: a toast the user never dismisses stays
// pending, so awaiting it would hold every later branch click in the repository.
describe("Merge into Current's error toasts", () => {
    const toasts = [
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
    ] as const;

    it.each(toasts)("finishes while the toast %j is still open", async (toast, options) => {
        mocks.showErrorMessage.mockReturnValue(new Promise(() => undefined));
        const { done, settled } = startHandler("intelligit.mergeIntoCurrent", options);

        await vi.waitFor(() => expect(mocks.showErrorMessage).toHaveBeenCalledWith(toast));
        await nextTimerTurn();

        expect(done(), "Merge must not wait for its error toast").toBe(true);
        await settled;
    });

    it.each(toasts)(
        "finishes and leaves no rejection unhandled when the toast %j fails",
        async (toast, options) => {
            mocks.showErrorMessage.mockRejectedValue(new Error("toast broke"));

            const unhandled = await unhandledRejectionsDuring(async () => {
                await startHandler("intelligit.mergeIntoCurrent", options).settled;
                expect(mocks.showErrorMessage).toHaveBeenCalledWith(toast);
            });

            expect(unhandled, "no rejection may be left unhandled").toEqual([]);
            expect(consoleError).toHaveBeenCalledWith(
                "[IntelliGit] A step that runs in the background failed:",
                expect.objectContaining({ message: "toast broke" }),
            );
        },
    );
});
