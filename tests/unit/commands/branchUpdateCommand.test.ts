import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch } from "../../../src/types";

vi.mock("../../../src/services/updateStrategy", () => ({
    readPullUpdateStrategy: vi.fn(async () => "merge"),
}));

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

const CURRENT: Branch = {
    name: "feature",
    hash: "a".repeat(40),
    isRemote: false,
    isCurrent: true,
    upstream: "origin/feature",
    ahead: 0,
    behind: 2,
};

const OTHER: Branch = {
    name: "release",
    hash: "b".repeat(40),
    isRemote: false,
    isCurrent: false,
    upstream: "origin/release",
    ahead: 0,
    behind: 1,
};

/** Branch mapping settings as `git config --null --get-regexp` prints them. */
function configOutput(...entries: [string, string][]): string {
    return entries.map(([key, value]) => `${key}\n${value}\0`).join("");
}
const DEFAULT_FETCH: [string, string] = [
    "remote.origin.fetch",
    "+refs/heads/*:refs/remotes/origin/*",
];
/** Shows the server's `team/release` as `origin/release`, while the server also has a `release`. */
const TEAM_FETCH: [string, string] = [
    "remote.origin.fetch",
    "+refs/heads/team/*:refs/remotes/origin/*",
];

function makeDeps(overrides: { hasUncommittedChanges?: boolean; config?: string } = {}) {
    const executor = {
        run: vi.fn(async () => ""),
        runBinary: vi.fn(async () => ({
            stdout: Buffer.from(overrides.config ?? configOutput(DEFAULT_FETCH)),
            stderr: Buffer.from(""),
            exitCode: 0,
            truncated: false,
        })),
    };
    const gitOps = {
        pullRebase: vi.fn(async () => undefined),
        hasUncommittedChanges: vi.fn(async () => overrides.hasUncommittedChanges ?? false),
        getBranches: vi.fn(async () => [CURRENT, OTHER]),
        getConflictFilesDetailed: vi.fn(async () => []),
        preparePullWithLocalChanges: vi.fn(async () => ({
            kind: "ready",
            context: {
                repositoryRoot: "/captured",
                branch: "feature",
                head: "a".repeat(40),
                upstream: "refs/remotes/origin/feature",
                dirty: overrides.hasUncommittedChanges ?? false,
            },
        })),
        pullPreservingLocalChanges: vi.fn(async () => ({ kind: "complete" })),
        getGitDirectories: async () => ({ root: "/captured", gitDir: "/captured/.git" }),
    };
    return {
        executor,
        gitOps,
        deps: {
            executor,
            gitOps,
            getCurrentBranchName: () => "feature",
            getCurrentBranches: () => [CURRENT, OTHER],
            createWorktree: vi.fn(async () => undefined),
            openConflictSession: vi.fn(async () => undefined),
            refreshConflictUi: vi.fn(async () => undefined),
            refreshRepository: vi.fn(async () => undefined),
            changelists: { connect: async () => undefined, get: () => ({}) },
        },
    };
}

function updateHandler(deps: ReturnType<typeof makeDeps>["deps"]) {
    const entries = createBranchCommands(deps as any);
    const entry = entries.find((candidate) => candidate.id === "intelligit.updateBranch");
    if (!entry) throw new Error("intelligit.updateBranch is no longer registered");
    return entry.handler;
}

describe("intelligit.updateBranch", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    // Current Update shares Pull's selected strategy instead of integrating the tracked ref separately.
    it("routes Update on the current branch through the selected shared Pull strategy", async () => {
        const { executor, gitOps, deps } = makeDeps();

        await updateHandler(deps)({ branch: CURRENT });

        expect(
            gitOps.pullPreservingLocalChanges,
            "Update on the checked-out branch did not run the shared Pull operation",
        ).toHaveBeenCalledTimes(1);
        expect(gitOps.pullPreservingLocalChanges).toHaveBeenCalledWith(
            expect.objectContaining({ strategy: "merge" }),
        );
        const mergeCalls = executor.run.mock.calls.filter((call) =>
            (call[0] as string[] | undefined)?.includes("merge"),
        );
        expect(
            mergeCalls,
            "Update on the checked-out branch bypassed the shared Pull operation",
        ).toEqual([]);
    });

    // #548: Pull reads the branch again under its lock and refuses another one (the refusal itself
    // is pinned in updateWithLocalChanges.test.ts), but only for a Pull bound to its branch.
    it("binds Update on the current branch to that branch", async () => {
        const { gitOps, deps } = makeDeps();

        await updateHandler(deps)({ branch: CURRENT });

        const source = { kind: "upstream", branch: CURRENT.name };
        expect(
            gitOps.preparePullWithLocalChanges,
            "Pull must be prepared for the branch the click saw as current",
        ).toHaveBeenCalledWith(source);
        expect(
            gitOps.pullPreservingLocalChanges,
            "Pull must check that branch again under its lock",
        ).toHaveBeenCalledWith(expect.objectContaining({ source }));
    });

    it("current Update saves local changes only after explicit consent", async () => {
        const { executor, gitOps, deps } = makeDeps({ hasUncommittedChanges: true });
        mocks.showWarningMessage.mockResolvedValueOnce("Save Changes and Pull");
        await updateHandler(deps)({ branch: CURRENT });
        expect(gitOps.pullPreservingLocalChanges).toHaveBeenCalledWith(
            expect.objectContaining({ saveLocalChanges: true, strategy: "merge" }),
        );
        expect(executor.run).not.toHaveBeenCalled();
        expect(gitOps.pullRebase).not.toHaveBeenCalled();
        expect(deps.refreshRepository).toHaveBeenCalledOnce();
        expect(mocks.executeCommand).not.toHaveBeenCalled();
    });

    // A branch that is not checked out cannot be pulled into: Git needs the fetch refspec form.
    // This is the path the fix must leave alone, and the mutation that reroutes the current branch
    // cannot touch it.
    it("still updates a branch that is not checked out with a fetch refspec", async () => {
        const { executor, gitOps, deps } = makeDeps();

        await updateHandler(deps)({ branch: OTHER });

        expect(
            executor.run,
            "updating a branch that is not checked out stopped using the fetch refspec",
        ).toHaveBeenCalledWith([
            "fetch",
            "origin",
            "refs/heads/release:refs/heads/release",
            "--recurse-submodules=no",
            "--progress",
            "--prune",
        ]);
        expect(
            gitOps.pullRebase,
            "updating a branch that is not checked out pulled into the checked-out branch instead",
        ).not.toHaveBeenCalled();
    });

    it.each([
        ["the fetch setting of the remote", []],
        [
            "the tracking setting of the branch",
            [
                ["branch.release.remote", "origin"],
                ["branch.release.merge", "refs/heads/team/release"],
            ],
        ],
    ] as [string, [string, string][]][])(
        "fetches the branch on the server that %s names",
        async (_name, tracking) => {
            const { executor, deps } = makeDeps({ config: configOutput(TEAM_FETCH, ...tracking) });

            await updateHandler(deps)({ branch: OTHER });

            expect(executor.run).toHaveBeenCalledExactlyOnceWith([
                "fetch",
                "origin",
                "refs/heads/team/release:refs/heads/release",
                "--recurse-submodules=no",
                "--progress",
                "--prune",
            ]);
        },
    );

    it("fetches nothing and says why when the fetch settings name two branches", async () => {
        const { executor, deps } = makeDeps({ config: configOutput(DEFAULT_FETCH, TEAM_FETCH) });

        await updateHandler(deps)({ branch: OTHER });

        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Update failed: The fetch settings map more than one branch on the server to origin/release (refs/heads/release (origin), refs/heads/team/release (origin)), so IntelliGit cannot tell which one it is.",
        );
        expect(executor.run).not.toHaveBeenCalled();
        expect(deps.refreshRepository).not.toHaveBeenCalled();
    });

    it("does not pull the current branch when its tracking setting names two branches", async () => {
        const { gitOps, deps } = makeDeps({
            config: configOutput(
                DEFAULT_FETCH,
                ["branch.feature.remote", "origin"],
                ["branch.feature.merge", "refs/heads/feature"],
                ["branch.feature.merge", "refs/heads/other"],
            ),
        });

        await updateHandler(deps)({ branch: CURRENT });

        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Update failed: The tracking setting of 'feature' does not name exactly one branch on a remote, so IntelliGit cannot tell which branch on the server it is.",
        );
        expect(gitOps.preparePullWithLocalChanges).not.toHaveBeenCalled();
        expect(gitOps.pullPreservingLocalChanges).not.toHaveBeenCalled();
    });

    it("pulls the current branch when its tracking setting names one branch twice", async () => {
        const { gitOps, deps } = makeDeps({
            config: configOutput(
                DEFAULT_FETCH,
                ["branch.feature.remote", "origin"],
                ["branch.feature.merge", "refs/heads/feature"],
                ["branch.feature.merge", "refs/heads/feature"],
            ),
        });

        await updateHandler(deps)({ branch: CURRENT });

        expect(mocks.showErrorMessage).not.toHaveBeenCalled();
        expect(gitOps.pullPreservingLocalChanges).toHaveBeenCalledOnce();
    });
});
