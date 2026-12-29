import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch } from "../../../src/types";
import type { PullUpdateResult } from "../../../src/git/updateWithLocalChanges";
import type {
    CreateTrackingBranchResult,
    FastForwardCheckoutResult,
} from "../../../src/git/checkoutAndUpdate";

const mocks = vi.hoisted(() => ({
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showTimedInformationMessage: vi.fn(),
    showTimedWarningMessage: vi.fn(),
    executeCommand: vi.fn(),
    readPullUpdateStrategy: vi.fn(async () => "merge"),
}));

vi.mock("../../../src/services/updateStrategy", () => ({
    readPullUpdateStrategy: mocks.readPullUpdateStrategy,
}));

vi.mock("vscode", () => ({
    l10n: {
        t: (message: string, args?: Record<string, unknown>) =>
            args
                ? message.replace(/\{(\w+)\}/g, (_match, key: string) => String(args[key] ?? ""))
                : message,
    },
    window: {
        // A vi.fn handles every promise it returns, to record how it settled, so a toast call
        // nothing catches could never reject unhandled here. Hand out a copy, as VS Code would.
        showErrorMessage: (...args: unknown[]) => {
            const shown: unknown = mocks.showErrorMessage(...args);
            return shown instanceof Promise ? shown.then((choice) => choice) : shown;
        },
        showWarningMessage: mocks.showWarningMessage,
        showInformationMessage: vi.fn(),
    },
    commands: { executeCommand: mocks.executeCommand },
    ProgressLocation: { Notification: 15 },
}));

vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: async (
        _label: string,
        task: (progress: { report: () => void }) => Promise<unknown>,
    ) => task({ report: () => undefined }),
    showTimedInformationMessage: mocks.showTimedInformationMessage,
    showTimedWarningMessage: mocks.showTimedWarningMessage,
}));

import {
    planCheckoutAndUpdate,
    runCheckoutAndUpdate,
    runPullIntoCurrent,
    type BranchSyncDeps,
} from "../../../src/commands/branchSyncActions";
import { parseBranchMappingConfig } from "../../../src/git/serverBranchMapping";
import { RepositoryMutationCoordinator } from "../../../src/git/mutationCoordinator";

const FETCHED = "f".repeat(40);

function branch(overrides: Partial<Branch> & { name: string }): Branch {
    return {
        hash: "a".repeat(40),
        isRemote: false,
        isCurrent: false,
        ahead: 0,
        behind: 0,
        ...overrides,
    };
}

const MAIN = branch({ name: "main", isCurrent: true, upstream: "origin/main" });
const FEATURE = branch({ name: "feature", upstream: "origin/feature", behind: 2 });
const ORIGIN_MAIN = branch({ name: "origin/main", isRemote: true, remote: "origin" });
const ORIGIN_FEATURE = branch({ name: "origin/feature", isRemote: true, remote: "origin" });
const ORIGIN_NEW = branch({ name: "origin/fresh/work", isRemote: true, remote: "origin" });
const BRANCHES = [MAIN, FEATURE, ORIGIN_MAIN, ORIGIN_FEATURE, ORIGIN_NEW];

/** Branch mapping settings as `git config --null --get-regexp` prints them. */
function configOutput(...entries: [string, string][]): string {
    return entries.map(([key, value]) => `${key}\n${value}\0`).join("");
}
const DEFAULT_FETCH: [string, string] = [
    "remote.origin.fetch",
    "+refs/heads/*:refs/remotes/origin/*",
];
/** Shows the server's `team/topic` as `origin/topic`, while the server also has a `topic`. */
const TEAM_FETCH: [string, string] = [
    "remote.origin.fetch",
    "+refs/heads/team/*:refs/remotes/origin/*",
];
const DEFAULT_CONFIG = parseBranchMappingConfig(configOutput(DEFAULT_FETCH));
const TOPIC = branch({ name: "topic", upstream: "origin/topic", behind: 1 });
const ORIGIN_TOPIC = branch({ name: "origin/topic", isRemote: true, remote: "origin" });

const FORK_POINT = "e".repeat(40);
const CONTEXT = {
    repositoryRoot: "/captured",
    branch: "feature",
    head: "c".repeat(40),
    upstream: "refs/remotes/origin/feature",
    dirty: false,
};

function makeDeps(
    options: {
        branches?: Branch[];
        fastForward?: FastForwardCheckoutResult;
        pull?: PullUpdateResult;
        dirty?: boolean;
        fetchError?: Error;
        config?: string;
    } = {},
) {
    const executor = {
        run: vi.fn(async (_args: string[]) => ""),
        runBinary: vi.fn(async (_args: string[]) => ({
            stdout: Buffer.from(options.config ?? configOutput(DEFAULT_FETCH)),
            stderr: Buffer.from(""),
            exitCode: 0,
            truncated: false,
        })),
    };
    const gitOps = {
        readForkPoint: vi.fn(async () => FORK_POINT),
        fetchRemoteBranch: vi.fn(async () => {
            if (options.fetchError) throw options.fetchError;
            return FETCHED;
        }),
        fastForwardAndCheckout: vi.fn(
            async (): Promise<FastForwardCheckoutResult> =>
                options.fastForward ?? { kind: "checked-out", relation: "fast-forward" },
        ),
        createTrackingBranch: vi.fn(
            async (_request: unknown): Promise<CreateTrackingBranchResult> => ({
                kind: "checked-out",
            }),
        ),
        preparePullWithLocalChanges: vi.fn(async () => ({
            kind: "ready" as const,
            context: { ...CONTEXT, dirty: options.dirty ?? false },
        })),
        pullPreservingLocalChanges: vi.fn(
            async (): Promise<PullUpdateResult> => options.pull ?? { kind: "complete" },
        ),
        getActiveOperation: vi.fn(async () => "none" as const),
    };
    const deps = {
        executor,
        gitOps,
        getCurrentBranchName: () => "main",
        getCurrentBranches: () => options.branches ?? BRANCHES,
        openConflictSession: vi.fn(async () => undefined),
        refreshConflictUi: vi.fn(async () => undefined),
        refreshRepository: vi.fn(async () => undefined),
        openWorktree: vi.fn(async () => undefined),
        changelistOperationUnfinished: vi.fn(async () => false),
    };
    return { executor, gitOps, deps: deps as unknown as BranchSyncDeps & typeof deps };
}

/** Lets the not-awaited "Checkout Only" offer finish its follow-up work. */
async function settle(): Promise<void> {
    for (let index = 0; index < 10; index++) await Promise.resolve();
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.showErrorMessage.mockResolvedValue(undefined);
    mocks.readPullUpdateStrategy.mockResolvedValue("merge");
});

describe("planCheckoutAndUpdate", () => {
    it.each([
        ["the current branch", MAIN, { kind: "update-current", branch: "main" }],
        [
            "a local branch with an existing upstream",
            FEATURE,
            {
                kind: "update",
                branch: "feature",
                upstream: {
                    remote: "origin",
                    remoteBranch: "feature",
                    trackingName: "origin/feature",
                },
            },
        ],
        [
            "a remote branch whose local branch tracks it",
            ORIGIN_FEATURE,
            { kind: "update", branch: "feature" },
        ],
        ["the current branch's upstream", ORIGIN_MAIN, { kind: "update-current", branch: "main" }],
        [
            "a remote branch without a local branch",
            ORIGIN_NEW,
            {
                kind: "create",
                remoteRow: ORIGIN_NEW,
                upstream: { remote: "origin", remoteBranch: "fresh/work" },
            },
        ],
    ])("plans %s", (_name, selected, expected) => {
        expect(planCheckoutAndUpdate(selected, BRANCHES, "main", DEFAULT_CONFIG)).toMatchObject(
            expected,
        );
    });

    it("opens the worktree that already has the branch checked out", () => {
        const elsewhere = { ...FEATURE, isCheckedOutInWorktree: true, worktreePath: "/linked" };
        expect(planCheckoutAndUpdate(elsewhere, BRANCHES, "main", DEFAULT_CONFIG)).toEqual({
            kind: "open-worktree",
            branch: "feature",
            path: "/linked",
        });
    });

    it.each([
        ["without an upstream", { ...FEATURE, upstream: undefined }, BRANCHES],
        [
            "whose upstream is gone",
            FEATURE,
            BRANCHES.filter((candidate) => candidate !== ORIGIN_FEATURE),
        ],
        [
            "whose same-name local branch tracks something else",
            ORIGIN_FEATURE,
            [MAIN, { ...FEATURE, upstream: "upstream/feature" }, ORIGIN_FEATURE],
        ],
    ])("refuses a branch %s", (_name, selected, branches) => {
        expect(planCheckoutAndUpdate(selected, branches, "main", DEFAULT_CONFIG)).toMatchObject({
            kind: "refused",
        });
    });

    it.each([
        ["the fetch setting of the remote", []],
        [
            "the tracking setting of the local branch",
            [
                ["branch.topic.remote", "origin"],
                ["branch.topic.merge", "refs/heads/team/topic"],
            ],
        ],
    ] as [string, [string, string][]][])(
        "fetches the branch on the server that %s names",
        (_name, tracking) => {
            const config = parseBranchMappingConfig(configOutput(TEAM_FETCH, ...tracking));
            const upstream = {
                remote: "origin",
                remoteBranch: "team/topic",
                trackingName: "origin/topic",
            };
            expect(
                planCheckoutAndUpdate(ORIGIN_TOPIC, [MAIN, ORIGIN_TOPIC], "main", config),
            ).toEqual({ kind: "create", remoteRow: ORIGIN_TOPIC, upstream });
            for (const selected of [TOPIC, ORIGIN_TOPIC]) {
                expect(
                    planCheckoutAndUpdate(selected, [MAIN, TOPIC, ORIGIN_TOPIC], "main", config),
                ).toEqual({ kind: "update", branch: "topic", upstream });
            }
        },
    );

    it("follows the tracking setting of the local branch over an unclear fetch setting", () => {
        const config = parseBranchMappingConfig(
            configOutput(
                DEFAULT_FETCH,
                TEAM_FETCH,
                ["branch.topic.remote", "origin"],
                ["branch.topic.merge", "refs/heads/team/topic"],
            ),
        );
        expect(
            planCheckoutAndUpdate(ORIGIN_TOPIC, [MAIN, TOPIC, ORIGIN_TOPIC], "main", config),
        ).toMatchObject({ kind: "update", upstream: { remoteBranch: "team/topic" } });
    });

    it("refuses, and says why, when the fetch settings map two branches to the remote one", () => {
        const config = parseBranchMappingConfig(configOutput(DEFAULT_FETCH, TEAM_FETCH));
        expect(planCheckoutAndUpdate(ORIGIN_TOPIC, [MAIN, ORIGIN_TOPIC], "main", config)).toEqual({
            kind: "refused",
            message:
                "The fetch settings map more than one branch on the server to origin/topic (refs/heads/topic (origin), refs/heads/team/topic (origin)), so IntelliGit cannot tell which one it is.",
        });
        expect(
            planCheckoutAndUpdate(TOPIC, [MAIN, TOPIC, ORIGIN_TOPIC], "main", config),
        ).toMatchObject({ kind: "refused" });
    });

    it.each([
        ["two branches", ["refs/heads/main", "refs/heads/other"], "origin", "refused"],
        ["one branch twice", ["refs/heads/main", "refs/heads/main"], "origin", "update-current"],
        ["a local branch", ["refs/heads/other"], ".", "update-current"],
    ])(
        "pulls the current branch, whose tracking setting names %s, only for one branch",
        (_name, merges, remote, kind) => {
            const config = parseBranchMappingConfig(
                configOutput(
                    DEFAULT_FETCH,
                    ["branch.main.remote", remote],
                    ...merges.map((merge): [string, string] => ["branch.main.merge", merge]),
                ),
            );
            for (const selected of [MAIN, ORIGIN_MAIN]) {
                expect(planCheckoutAndUpdate(selected, BRANCHES, "main", config)).toMatchObject({
                    kind,
                });
            }
        },
    );
});

describe("runCheckoutAndUpdate", () => {
    it("fetches only the upstream, fast-forwards and checks out once, then refreshes once", async () => {
        const { executor, gitOps, deps } = makeDeps();
        await runCheckoutAndUpdate(deps, FEATURE);
        expect(executor.runBinary, "the settings are read once").toHaveBeenCalledOnce();
        expect(gitOps.fetchRemoteBranch).toHaveBeenCalledExactlyOnceWith("origin", "feature");
        expect(gitOps.fastForwardAndCheckout).toHaveBeenCalledExactlyOnceWith("feature", FETCHED);
        expect(gitOps.pullPreservingLocalChanges).not.toHaveBeenCalled();
        expect(mocks.showTimedInformationMessage).toHaveBeenCalledWith(
            "Checked out feature and updated it from origin/feature.",
        );
        expect(deps.refreshRepository).toHaveBeenCalledOnce();
    });

    it.each([
        ["equal", "Checked out feature. It is already up to date."],
        [
            "ahead",
            "Checked out feature. It is ahead of origin/feature, so there was nothing to update.",
        ],
    ] as const)("reports a branch that is %s without pulling", async (relation, message) => {
        const { gitOps, deps } = makeDeps({ fastForward: { kind: "checked-out", relation } });
        await runCheckoutAndUpdate(deps, ORIGIN_FEATURE);
        expect(mocks.showTimedInformationMessage).toHaveBeenCalledWith(message);
        expect(gitOps.pullPreservingLocalChanges).not.toHaveBeenCalled();
        expect(deps.refreshRepository).toHaveBeenCalledOnce();
    });

    it("integrates a diverged branch through Pull with the update setting and no second fetch", async () => {
        const { gitOps, deps } = makeDeps({ fastForward: { kind: "diverged" } });
        await runCheckoutAndUpdate(deps, FEATURE);
        const source = {
            kind: "fetchedUpstream",
            branch: "feature",
            tip: FETCHED,
            forkPoint: FORK_POINT,
        };
        expect(gitOps.readForkPoint).toHaveBeenCalledExactlyOnceWith("feature", "origin/feature");
        expect(
            gitOps.readForkPoint,
            "the fetch moves the remote-tracking branch",
        ).toHaveBeenCalledBefore(gitOps.fetchRemoteBranch);
        expect(gitOps.preparePullWithLocalChanges).toHaveBeenCalledWith(source);
        expect(mocks.readPullUpdateStrategy).toHaveBeenCalledOnce();
        expect(gitOps.pullPreservingLocalChanges).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ strategy: "merge", source }),
        );
        expect(gitOps.fetchRemoteBranch).toHaveBeenCalledOnce();
        expect(deps.refreshRepository, "Pull's refresh is the only refresh").toHaveBeenCalledOnce();
    });

    it("still refreshes once when the diverged branch's Pull is cancelled at consent", async () => {
        const { gitOps, deps } = makeDeps({ fastForward: { kind: "diverged" }, dirty: true });
        mocks.showWarningMessage.mockResolvedValueOnce(undefined);
        await runCheckoutAndUpdate(deps, FEATURE);
        expect(gitOps.pullPreservingLocalChanges).not.toHaveBeenCalled();
        expect(deps.refreshRepository).toHaveBeenCalledOnce();
    });

    it("opens conflicts for a diverged branch with the upstream as the incoming side", async () => {
        const { deps } = makeDeps({
            fastForward: { kind: "diverged" },
            pull: {
                kind: "integration-conflict",
                error: new Error("conflict"),
                hasUnmergedPaths: true,
            },
        });
        await runCheckoutAndUpdate(deps, FEATURE);
        expect(deps.openConflictSession).toHaveBeenCalledExactlyOnceWith({
            sourceBranch: "origin/feature",
            targetBranch: "feature",
        });
        expect(deps.refreshConflictUi).toHaveBeenCalledOnce();
    });

    it("changes nothing when the fetch fails and offers a plain checkout", async () => {
        const { executor, gitOps, deps } = makeDeps({ fetchError: new Error("offline") });
        mocks.showErrorMessage.mockResolvedValueOnce("Checkout Only");
        await runCheckoutAndUpdate(deps, FEATURE);
        expect(gitOps.fastForwardAndCheckout).not.toHaveBeenCalled();
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Could not fetch origin/feature, so nothing was changed: offline",
            "Checkout Only",
        );
        await settle();
        expect(gitOps.getActiveOperation, "the fence is checked again").toHaveBeenCalledOnce();
        expect(executor.run).toHaveBeenCalledExactlyOnceWith(["checkout", "feature", "--"]);
        expect(deps.refreshRepository).toHaveBeenCalledOnce();
    });

    it("says when Checkout Only lands on a local branch that does not track the remote one (#549)", async () => {
        const { executor, deps } = makeDeps({
            fetchError: new Error("offline"),
            branches: [MAIN, ORIGIN_MAIN, ORIGIN_NEW],
        });
        // While the offer is open, a terminal makes a local branch of that name that follows nothing.
        mocks.showErrorMessage.mockImplementationOnce(async () => {
            deps.getCurrentBranches = () => [
                MAIN,
                branch({ name: "fresh/work" }),
                ORIGIN_MAIN,
                ORIGIN_NEW,
            ];
            return "Checkout Only";
        });
        await runCheckoutAndUpdate(deps, ORIGIN_NEW);
        await settle();
        expect(executor.run).toHaveBeenCalledExactlyOnceWith(["checkout", "fresh/work", "--"]);
        expect(mocks.showTimedInformationMessage).toHaveBeenCalledExactlyOnceWith(
            "Checked out fresh/work. It does not track origin/fresh/work, so it may hold other commits.",
        );
    });

    it("does not check out when the fetch fails and the offer is dismissed", async () => {
        const { executor, deps } = makeDeps({ fetchError: new Error("offline") });
        await runCheckoutAndUpdate(deps, FEATURE);
        await settle();
        expect(executor.run).not.toHaveBeenCalled();
        expect(deps.refreshRepository).not.toHaveBeenCalled();
    });

    it("runs an accepted Checkout Only in the repository's click order (#548)", async () => {
        const { executor, gitOps, deps } = makeDeps({ fetchError: new Error("offline") });
        const queue = new RepositoryMutationCoordinator();
        const inClickOrder = (run: () => Promise<void>) => queue.run("repo", run);
        let releaseProbe!: () => void;
        gitOps.getActiveOperation.mockImplementationOnce(
            () =>
                new Promise<"none">((resolve) => {
                    releaseProbe = () => resolve("none");
                }),
        );
        mocks.showErrorMessage.mockResolvedValueOnce("Checkout Only");

        await runCheckoutAndUpdate({ ...deps, inClickOrder }, FEATURE);
        await vi.waitFor(() => expect(gitOps.getActiveOperation).toHaveBeenCalledOnce());
        const clickB = inClickOrder(async () => {
            await executor.run(["checkout", "b", "--"]);
        });
        await settle();
        releaseProbe();
        await clickB;

        expect(
            executor.run.mock.calls.map(([args]) => args[1]),
            "Checkout B must wait for the Checkout Only the user accepted first",
        ).toEqual(["feature", "b"]);
    });

    it("leaves no rejection unhandled when the Checkout Only offer fails", async () => {
        const { executor, deps } = makeDeps({ fetchError: new Error("offline") });
        mocks.showErrorMessage.mockRejectedValue(new Error("toast broke"));
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const unhandled: unknown[] = [];
        const record = (reason: unknown) => unhandled.push(reason);
        process.on("unhandledRejection", record);
        try {
            await runCheckoutAndUpdate(deps, FEATURE);
            await new Promise<void>((resolve) => setTimeout(resolve, 20));
        } finally {
            process.off("unhandledRejection", record);
        }
        expect(unhandled, "no rejection may be left unhandled").toEqual([]);
        expect(mocks.showErrorMessage).toHaveBeenCalledWith("Checkout failed: toast broke");
        expect(consoleError).toHaveBeenCalledWith(
            "[IntelliGit] A step that runs in the background failed:",
            expect.objectContaining({ message: "toast broke" }),
        );
        expect(executor.run).not.toHaveBeenCalled();
        consoleError.mockRestore();
    });

    it("leaves no rejection unhandled when an accepted Checkout Only's refusal toast fails", async () => {
        const { executor, gitOps, deps } = makeDeps({ fetchError: new Error("offline") });
        gitOps.getActiveOperation.mockResolvedValue("rebase" as never);
        mocks.showErrorMessage
            .mockResolvedValueOnce("Checkout Only")
            .mockRejectedValueOnce(new Error("toast broke"));
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const unhandled: unknown[] = [];
        const record = (reason: unknown) => unhandled.push(reason);
        process.on("unhandledRejection", record);
        try {
            await runCheckoutAndUpdate(deps, FEATURE);
            await vi.waitFor(() =>
                expect(mocks.showErrorMessage).toHaveBeenCalledWith(
                    "A rebase is in progress — continue or abort it first.",
                ),
            );
            await new Promise<void>((resolve) => setTimeout(resolve, 20));
        } finally {
            process.off("unhandledRejection", record);
            consoleError.mockRestore();
        }
        expect(unhandled, "no rejection may be left unhandled").toEqual([]);
        expect(executor.run, "nothing is checked out during a rebase").not.toHaveBeenCalled();
    });

    it("refuses a symbolic branch with its own message", async () => {
        const { gitOps, deps } = makeDeps({
            fastForward: { kind: "refused", reason: "symbolic" },
        });
        await runCheckoutAndUpdate(deps, FEATURE);
        expect(mocks.showTimedWarningMessage).toHaveBeenCalledWith(
            "'feature' is a symbolic reference to another branch, so Checkout and Update left it unchanged.",
        );
        expect(gitOps.pullPreservingLocalChanges).not.toHaveBeenCalled();
        expect(deps.refreshRepository).toHaveBeenCalledOnce();
    });

    it("says the branch moved when checkout fails after the fast-forward", async () => {
        const { deps } = makeDeps({
            fastForward: {
                kind: "failed",
                phase: "checkout",
                fastForwarded: true,
                error: new Error("local changes would be overwritten"),
            },
        });
        await runCheckoutAndUpdate(deps, FEATURE);
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "feature was updated from origin/feature, but checking it out failed: local changes would be overwritten",
        );
        expect(deps.refreshRepository).toHaveBeenCalledOnce();
    });

    it("reports a gate failure without claiming a fast-forward", async () => {
        const { gitOps, deps } = makeDeps();
        gitOps.fastForwardAndCheckout.mockRejectedValueOnce(new Error("repository is busy"));
        await runCheckoutAndUpdate(deps, FEATURE);
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Checkout and Update failed: repository is busy",
        );
    });

    it("creates a tracking branch at the fetched commit for a remote branch without a local branch", async () => {
        const { executor, gitOps, deps } = makeDeps();
        await runCheckoutAndUpdate(deps, ORIGIN_NEW);
        expect(gitOps.fetchRemoteBranch).toHaveBeenCalledExactlyOnceWith("origin", "fresh/work");
        expect(gitOps.createTrackingBranch).toHaveBeenCalledExactlyOnceWith({
            branch: "fresh/work",
            fetchedTip: FETCHED,
            remote: "origin",
            remoteBranch: "fresh/work",
        });
        expect(executor.run).not.toHaveBeenCalled();
        expect(gitOps.fastForwardAndCheckout).not.toHaveBeenCalled();
        expect(mocks.showTimedInformationMessage).toHaveBeenCalledWith("Checked out fresh/work");
        expect(deps.refreshRepository).toHaveBeenCalledOnce();
    });

    it.each([
        ["create", "Checkout failed: boom"],
        ["track", "fresh/work was created, but setting it to track origin/fresh/work failed: boom"],
        [
            "checkout",
            "fresh/work was created to track origin/fresh/work, but checking it out failed: boom",
        ],
    ] as const)("says what exists when creating the branch fails at %s", async (phase, message) => {
        const { gitOps, deps } = makeDeps();
        gitOps.createTrackingBranch.mockResolvedValueOnce({
            kind: "failed",
            phase,
            error: new Error("boom"),
        });
        await runCheckoutAndUpdate(deps, ORIGIN_NEW);
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(message);
        expect(deps.refreshRepository).toHaveBeenCalledOnce();
    });

    it("reports a branch creation the gate rejected as a plain checkout failure", async () => {
        const { gitOps, deps } = makeDeps();
        gitOps.createTrackingBranch.mockRejectedValueOnce(new Error("repository is busy"));
        await runCheckoutAndUpdate(deps, ORIGIN_NEW);
        expect(mocks.showErrorMessage).toHaveBeenCalledWith("Checkout failed: repository is busy");
        expect(deps.refreshRepository).toHaveBeenCalledOnce();
    });

    it.each([
        ["itself", MAIN],
        ["its remote branch", ORIGIN_MAIN],
    ])(
        "pulls the current branch, bound to its name, when selecting %s",
        async (_name, selected) => {
            const { gitOps, deps } = makeDeps();
            await runCheckoutAndUpdate(deps, selected);
            expect(gitOps.fetchRemoteBranch).not.toHaveBeenCalled();
            const source = { kind: "upstream", branch: "main" };
            expect(gitOps.preparePullWithLocalChanges).toHaveBeenCalledWith(source);
            expect(gitOps.pullPreservingLocalChanges).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ source }),
            );
        },
    );

    it("refuses a remote branch whose same-name local branch tracks something else", async () => {
        const { gitOps, deps } = makeDeps({
            branches: [MAIN, { ...FEATURE, upstream: "upstream/feature" }, ORIGIN_FEATURE],
        });
        await runCheckoutAndUpdate(deps, ORIGIN_FEATURE);
        expect(mocks.showTimedWarningMessage).toHaveBeenCalledWith(
            "The local branch 'feature' tracks another branch, not origin/feature. Use New Branch from origin/feature instead.",
        );
        expect(gitOps.fetchRemoteBranch).not.toHaveBeenCalled();
        expect(deps.refreshRepository).not.toHaveBeenCalled();
    });

    it("fetches and tracks the branch on the server that the fetch setting names", async () => {
        const { gitOps, deps } = makeDeps({
            branches: [MAIN, ORIGIN_TOPIC],
            config: configOutput(TEAM_FETCH),
        });
        await runCheckoutAndUpdate(deps, ORIGIN_TOPIC);
        expect(gitOps.fetchRemoteBranch).toHaveBeenCalledExactlyOnceWith("origin", "team/topic");
        expect(gitOps.createTrackingBranch).toHaveBeenCalledExactlyOnceWith({
            branch: "topic",
            fetchedTip: FETCHED,
            remote: "origin",
            remoteBranch: "team/topic",
        });
    });

    it("changes nothing when the fetch settings name no single branch", async () => {
        const { gitOps, deps } = makeDeps({
            branches: [MAIN, ORIGIN_TOPIC],
            config: configOutput(DEFAULT_FETCH, TEAM_FETCH),
        });
        await runCheckoutAndUpdate(deps, ORIGIN_TOPIC);
        expect(mocks.showTimedWarningMessage).toHaveBeenCalledWith(
            expect.stringContaining("map more than one branch on the server to origin/topic"),
        );
        expect(gitOps.fetchRemoteBranch).not.toHaveBeenCalled();
        expect(deps.refreshRepository).not.toHaveBeenCalled();
    });

    it("changes nothing and says why when Git cannot read the settings", async () => {
        const { executor, gitOps, deps } = makeDeps();
        executor.runBinary.mockRejectedValueOnce(new Error("bad config line 3"));
        await runCheckoutAndUpdate(deps, FEATURE);
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Checkout and Update failed: bad config line 3",
        );
        expect(gitOps.fetchRemoteBranch).not.toHaveBeenCalled();
        expect(deps.refreshRepository).not.toHaveBeenCalled();
    });
});

describe("runPullIntoCurrent", () => {
    it.each(["rebase", "merge"] as const)(
        "pulls only the selected remote branch with %s and ignores the update setting",
        async (strategy) => {
            const { gitOps, deps } = makeDeps();
            await runPullIntoCurrent(deps, ORIGIN_NEW, strategy);
            const source = { kind: "remoteBranch", remote: "origin", branch: "fresh/work" };
            expect(gitOps.preparePullWithLocalChanges).toHaveBeenCalledExactlyOnceWith(source);
            expect(mocks.readPullUpdateStrategy).not.toHaveBeenCalled();
            expect(gitOps.pullPreservingLocalChanges).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ strategy, source }),
            );
            expect(gitOps.fetchRemoteBranch).not.toHaveBeenCalled();
            expect(deps.refreshRepository).toHaveBeenCalledOnce();
        },
    );

    it("opens conflicts with the selected remote branch as the incoming side", async () => {
        const { deps } = makeDeps({
            pull: {
                kind: "integration-conflict",
                error: new Error("conflict"),
                hasUnmergedPaths: true,
            },
        });
        await runPullIntoCurrent(deps, ORIGIN_FEATURE, "rebase");
        expect(deps.openConflictSession).toHaveBeenCalledExactlyOnceWith({
            sourceBranch: "origin/feature",
            targetBranch: "feature",
        });
    });

    it("ignores a local branch, which the menu never offers", async () => {
        const { gitOps, deps } = makeDeps();
        await runPullIntoCurrent(deps, FEATURE, "merge");
        expect(gitOps.preparePullWithLocalChanges).not.toHaveBeenCalled();
    });

    it("pulls only into the current branch the menu named, and says so when it is gone", async () => {
        const { gitOps, deps } = makeDeps();
        await runPullIntoCurrent(deps, ORIGIN_NEW, "merge", "main");
        const source = {
            kind: "remoteBranch",
            remote: "origin",
            branch: "fresh/work",
            into: "main",
        };
        expect(gitOps.preparePullWithLocalChanges).toHaveBeenCalledExactlyOnceWith(source);
        expect(gitOps.pullPreservingLocalChanges).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ source }),
        );

        vi.clearAllMocks();
        gitOps.preparePullWithLocalChanges.mockResolvedValueOnce({
            kind: "refused",
            reason: "context-changed",
            branchChange: { checkedOut: "release", expected: "main", fromMenu: true },
        } as never);
        await runPullIntoCurrent(deps, ORIGIN_NEW, "merge", "main");
        expect(mocks.showTimedWarningMessage).toHaveBeenCalledExactlyOnceWith(
            "'release' is checked out now, not 'main' as the menu showed, so nothing was changed.",
        );
        expect(gitOps.pullPreservingLocalChanges).not.toHaveBeenCalled();
        expect(deps.refreshRepository).not.toHaveBeenCalled();
    });

    it("names the branch checked out when it changes under the lock, as the menu calls it", async () => {
        const { deps } = makeDeps({
            pull: {
                kind: "refused",
                reason: "context-changed",
                branchChange: { checkedOut: "release", expected: "", fromMenu: true },
            },
        });
        await runPullIntoCurrent(deps, ORIGIN_NEW, "rebase", "");
        expect(mocks.showTimedWarningMessage).toHaveBeenCalledExactlyOnceWith(
            "'release' is checked out now, not 'HEAD' as the menu showed, so nothing was changed.",
        );
        expect(deps.refreshRepository).not.toHaveBeenCalled();
    });

    it("pulls the branch on the server that the fetch setting names", async () => {
        const { gitOps, deps } = makeDeps({ config: configOutput(TEAM_FETCH) });
        await runPullIntoCurrent(deps, ORIGIN_TOPIC, "merge");
        const source = { kind: "remoteBranch", remote: "origin", branch: "team/topic" };
        expect(gitOps.preparePullWithLocalChanges).toHaveBeenCalledExactlyOnceWith(source);
        expect(gitOps.pullPreservingLocalChanges).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ source }),
        );
    });

    it.each([
        [
            "the fetch settings name no single branch",
            configOutput(DEFAULT_FETCH, TEAM_FETCH),
            expect.stringContaining("map more than one branch on the server to origin/topic"),
        ],
        [
            "no fetch setting names one",
            "",
            "No remote's fetch setting maps a branch on the server to origin/topic, so IntelliGit cannot tell which branch it is.",
        ],
    ])("pulls nothing and says why when %s", async (_name, config, message) => {
        const { gitOps, deps } = makeDeps({ config });
        await runPullIntoCurrent(deps, ORIGIN_TOPIC, "rebase");
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(message);
        expect(gitOps.preparePullWithLocalChanges).not.toHaveBeenCalled();
    });

    it("pulls nothing and says why when Git cannot read the settings", async () => {
        const { executor, gitOps, deps } = makeDeps();
        executor.runBinary.mockRejectedValueOnce(new Error("bad config line 3"));
        await runPullIntoCurrent(deps, ORIGIN_FEATURE, "merge");
        expect(mocks.showErrorMessage).toHaveBeenCalledWith("Pull failed: bad config line 3");
        expect(gitOps.preparePullWithLocalChanges).not.toHaveBeenCalled();
    });
});
