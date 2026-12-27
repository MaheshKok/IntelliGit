import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch } from "../../../src/types";

const mocks = vi.hoisted(() => ({
    showErrorMessage: vi.fn(),
    showTimedInformationMessage: vi.fn(),
    showTimedWarningMessage: vi.fn(),
    executeCommand: vi.fn(),
    showWarningMessage: vi.fn(),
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
        showInformationMessage: vi.fn(),
    },
    commands: { executeCommand: mocks.executeCommand },
    ProgressLocation: { Notification: 15 },
}));

vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: async (_label: string, task: () => Promise<void>) => {
        return task();
    },
    showTimedInformationMessage: mocks.showTimedInformationMessage,
    showTimedWarningMessage: mocks.showTimedWarningMessage,
}));

import { createBranchCommands } from "../../../src/commands/branchCommands";

const LOCAL: Branch = {
    name: "origin/feature",
    hash: "a".repeat(40),
    isRemote: false,
    isCurrent: false,
    ahead: 0,
    behind: 0,
};
const REMOTE: Branch = { ...LOCAL, hash: "b".repeat(40), isRemote: true, remote: "origin" };

function handlers() {
    const run = vi.fn(async (args: string[]) =>
        // Git shortens a full ref only as far as it stays unambiguous.
        args[1] === "--abbrev-ref=strict" ? `${args[2].replace("refs/", "")}\n` : "",
    );
    const executor = {
        run,
        // Git's default fetch refspec: `origin/feature` is `feature` on the server.
        runBinary: vi.fn(async () => ({
            stdout: Buffer.from("remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*\0"),
            exitCode: 0,
        })),
        runWithinMutationGate: async <T>(task: (gated: typeof run) => Promise<T>) => task(run),
    };
    const entries = createBranchCommands({
        executor,
        gitOps: {
            getConflictFilesDetailed: vi.fn(async () => []),
            getGitDirectories: async () => ({ root: "/repo", gitDir: "/repo/.git" }),
        },
        changelists: { connect: async () => undefined, get: () => ({}) },
        getCurrentBranchName: () => "main",
        getCurrentBranches: () => [LOCAL, REMOTE],
        createWorktree: vi.fn(async () => undefined),
        openConflictSession: vi.fn(async () => undefined),
        refreshConflictUi: vi.fn(async () => undefined),
        refreshRepository: vi.fn(async () => undefined),
    } as any);
    const invoke = (id: string, payload: unknown) => {
        const entry = entries.find((candidate) => candidate.id === id);
        if (!entry) throw new Error(`${id} is no longer registered`);
        return entry.handler(payload as any);
    };
    return { executor, run: invoke };
}

// A local branch can be spelled like a remote branch; Git resolves the bare name to the local one.
describe("branch commands on a remote branch a local branch shadows", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.showWarningMessage.mockImplementation(async (_message: string, ...rest: unknown[]) =>
            rest.find((item) => typeof item === "string"),
        );
    });

    it.each([
        ["intelligit.mergeIntoCurrent", ["merge", "remotes/origin/feature"]],
        ["intelligit.rebaseCurrentOnto", ["rebase", "refs/remotes/origin/feature"]],
    ])("%s gives Git the remote ref", async (id, args) => {
        const { executor, run } = handlers();
        await run(id, { branch: REMOTE });
        expect(executor.run).toHaveBeenCalledWith(args);
    });

    it("gives Git an unambiguous name of the local branch too", async () => {
        const { executor, run } = handlers();
        await run("intelligit.mergeIntoCurrent", { branch: LOCAL });
        expect(executor.run).toHaveBeenCalledWith(["merge", "heads/origin/feature"]);
    });

    it("deletes both branches when both are selected", async () => {
        const { executor, run } = handlers();
        await run("intelligit.deleteBranches", {
            branches: [LOCAL, { ...REMOTE, seenHash: REMOTE.hash }],
        });
        const deletes = executor.run.mock.calls
            .map(([args]) => args)
            .filter((args) => args.includes("-d") || args.includes("--delete"));
        expect(deletes).toEqual([
            ["branch", "-d", "origin/feature"],
            [
                "push",
                `--force-with-lease=refs/heads/feature:${REMOTE.hash}`,
                "origin",
                "--delete",
                "refs/heads/feature",
            ],
        ]);
    });
});
