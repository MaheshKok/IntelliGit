import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";

const vscodeMock = vi.hoisted(() => ({
    l10n: {
        t: (message: string, args?: Record<string, string>) =>
            args
                ? Object.entries(args).reduce(
                      (text, [key, value]) => text.replaceAll(`{${key}}`, value),
                      message,
                  )
                : message,
    },
    window: { showErrorMessage: vi.fn() },
    commands: { executeCommand: vi.fn(async () => undefined) },
    Disposable: class {
        constructor(private readonly onDispose: () => void) {}
        dispose(): void {
            this.onDispose();
        }
    },
}));

vi.mock("vscode", () => vscodeMock);

const diffServiceMock = vi.hoisted(() => ({
    openCommitFileDiff: vi.fn(async () => undefined),
}));

// Cross-module mock: repositoryViewEvents.ts imports openCommitFileDiff from diffService.ts, so
// unlike diffService.ts's own internal callers, vi.mock can intercept this reference cleanly.
vi.mock("../../../src/services/diffService", () => diffServiceMock);

import {
    createOpenCommitFileDiffHandler,
    registerRepositoryViewEvents,
    registerUndockedCommitFileDiffHandler,
    type RepositoryViewEventDeps,
} from "../../../src/activation/repositoryViewEvents";
import type { GitExecutor } from "../../../src/git/executor";
import type { GitOps } from "../../../src/git/operations";
import type { CommitChangesRequest } from "../../../src/git/commitChanges";
import type { PendingRebaseDialogRequests } from "../../../src/git/interactiveRebase/types";
import type { RepositoryMutationGate } from "../../../src/git/repositoryMutationGate";
import type { CommitGraphViewProvider } from "../../../src/views/CommitGraphViewProvider";
import type { CommitInfoViewProvider } from "../../../src/views/CommitInfoViewProvider";
import type { CommitPanelViewProvider } from "../../../src/views/CommitPanelViewProvider";
import type { RefreshService } from "../../../src/views/RefreshService";
import type { Branch, CommitDetail } from "../../../src/types";

beforeEach(() => {
    vi.clearAllMocks();
});

/** Minimal double for vscode.EventEmitter<T>, capturing listeners so a test can fire them directly. */
function fakeEmitter<T>() {
    const listeners: Array<(value: T) => void> = [];
    return {
        event: (listener: (value: T) => void) => {
            listeners.push(listener);
            return { dispose: vi.fn() };
        },
        fire: (value: T) => listeners.forEach((listener) => listener(value)),
    };
}

describe("createOpenCommitFileDiffHandler", () => {
    const executor = {} as unknown as GitExecutor;
    const gitOps = {} as unknown as GitOps;

    // Exercised with both a docked-shaped repo-root accessor and an undocked-shaped one (a
    // selected-root accessor instead of the active-repository accessor) because these are the
    // exact two deps shapes the two real call sites (repositoryMode.ts's `activateRepositoryMode`
    // and `ensureUndockedPanel`) build this same factory with -- see the wiring test below.
    it.each([
        ["docked-shaped deps", "/repo"],
        ["undocked-shaped deps", "/other-repo"],
    ])("opens a commit file diff via openCommitFileDiff for %s", async (_name, repoRoot) => {
        const handler = createOpenCommitFileDiffHandler({
            executor,
            gitOps,
            getRepoRoot: () => repoRoot,
        });

        await handler({ commitHash: "abc123", filePath: "src/example.ts" });

        expect(diffServiceMock.openCommitFileDiff).toHaveBeenCalledWith(
            "abc123",
            "src/example.ts",
            repoRoot,
            gitOps,
            executor,
            {},
        );
    });

    it("hands the diff's left side on: a merge parent, a comparison's revision, a rename source", async () => {
        const handler = createOpenCommitFileDiffHandler({
            executor,
            gitOps,
            getRepoRoot: () => "/repo",
        });

        await handler({
            commitHash: "abc1234",
            filePath: "src/new.ts",
            oldPath: "src/old.ts",
            fromHash: "def5678",
        });
        await handler({ commitHash: "abc1234", filePath: "src/a.ts", parentNumber: 2 });

        expect(diffServiceMock.openCommitFileDiff).toHaveBeenCalledWith(
            "abc1234",
            "src/new.ts",
            "/repo",
            gitOps,
            executor,
            { oldPath: "src/old.ts", fromHash: "def5678" },
        );
        expect(diffServiceMock.openCommitFileDiff).toHaveBeenCalledWith(
            "abc1234",
            "src/a.ts",
            "/repo",
            gitOps,
            executor,
            { parentNumber: 2 },
        );
    });

    it("reports a failure from openCommitFileDiff as an error notification instead of throwing", async () => {
        diffServiceMock.openCommitFileDiff.mockRejectedValueOnce(new Error("cat-file failed"));
        const handler = createOpenCommitFileDiffHandler({
            executor,
            gitOps,
            getRepoRoot: () => "/repo",
        });

        await expect(
            handler({ commitHash: "abc123", filePath: "src/example.ts" }),
        ).resolves.toBeUndefined();

        expect(vscodeMock.window.showErrorMessage).toHaveBeenCalledWith(
            "Failed to open commit diff: cat-file failed",
        );
    });
});

describe("registerRepositoryViewEvents commit-file-diff wiring (spec 3.7)", () => {
    it("routes commitGraph, sidebarGraph, commitPanel, and commitInfo through the exact same handler reference", () => {
        const commitGraphDiff = fakeEmitter<{ commitHash: string; filePath: string }>();
        const sidebarGraphDiff = fakeEmitter<{ commitHash: string; filePath: string }>();
        const commitPanelDiff = fakeEmitter<{ commitHash: string; filePath: string }>();
        const commitInfoDiff = fakeEmitter<{ commitHash: string; filePath: string }>();

        const fakeGraphLikeProvider = (diffEmitter: typeof commitGraphDiff) => ({
            onCommitSelected: fakeEmitter<string>().event,
            onBranchFilterChanged: fakeEmitter<string | null>().event,
            onBranchAction: fakeEmitter<unknown>().event,
            onTagAction: fakeEmitter<unknown>().event,
            onCommitAction: fakeEmitter<unknown>().event,
            onRebaseDialogSubmit: fakeEmitter<unknown>().event,
            onRebaseDialogCancel: fakeEmitter<unknown>().event,
            onOpenCommitFileDiff: diffEmitter.event,
            onCommitChangesRequested: fakeEmitter<unknown>().event,
        });

        const fakeCommitPanel = {
            ...fakeGraphLikeProvider(commitPanelDiff),
            onRebaseControl: fakeEmitter<unknown>().event,
        };
        const fakeCommitInfo = {
            onOpenCommitFileDiff: commitInfoDiff.event,
            onCommitChangesRequested: fakeEmitter<unknown>().event,
            setCommitDetail: vi.fn(),
            clear: vi.fn(),
        };

        const handleOpenCommitFileDiff = vi.fn(async () => undefined);
        const deps: RepositoryViewEventDeps = {
            context: { subscriptions: [] } as unknown as vscode.ExtensionContext,
            executor: {} as unknown as GitExecutor,
            gitOps: {} as unknown as GitOps,
            commitGraph: fakeGraphLikeProvider(
                commitGraphDiff,
            ) as unknown as CommitGraphViewProvider,
            sidebarGraph: fakeGraphLikeProvider(
                sidebarGraphDiff,
            ) as unknown as CommitGraphViewProvider,
            commitPanel: fakeCommitPanel as unknown as CommitPanelViewProvider,
            commitInfo: fakeCommitInfo as unknown as CommitInfoViewProvider,
            getRepoRoot: () => "/repo",
            getRepositoryChangeSeq: () => 0,
            getCurrentBranches: () => [],
            getCurrentWorktrees: () => [],
            refreshService: () => ({ refreshAll: vi.fn() }) as unknown as RefreshService,
            pendingRebaseDialogRequests: {} as unknown as PendingRebaseDialogRequests,
            mutationGate: {} as unknown as RepositoryMutationGate,
        };

        registerRepositoryViewEvents(deps, handleOpenCommitFileDiff);

        commitGraphDiff.fire({ commitHash: "a1", filePath: "graph.ts" });
        sidebarGraphDiff.fire({ commitHash: "a2", filePath: "sidebar.ts" });
        commitPanelDiff.fire({ commitHash: "a3", filePath: "panel.ts" });
        commitInfoDiff.fire({ commitHash: "a4", filePath: "info.ts" });

        // Same function reference receiving all four calls -- not four independently-wired
        // look-alike handlers -- is what proves commit-info needs no webview changes: its message
        // lands in the identical host handler the docked graph/panel surfaces already use.
        expect(handleOpenCommitFileDiff).toHaveBeenCalledTimes(4);
        expect(handleOpenCommitFileDiff).toHaveBeenNthCalledWith(1, {
            commitHash: "a1",
            filePath: "graph.ts",
        });
        expect(handleOpenCommitFileDiff).toHaveBeenNthCalledWith(2, {
            commitHash: "a2",
            filePath: "sidebar.ts",
        });
        expect(handleOpenCommitFileDiff).toHaveBeenNthCalledWith(3, {
            commitHash: "a3",
            filePath: "panel.ts",
        });
        expect(handleOpenCommitFileDiff).toHaveBeenNthCalledWith(4, {
            commitHash: "a4",
            filePath: "info.ts",
        });
    });
});

describe("registerUndockedCommitFileDiffHandler wiring (spec 3.7)", () => {
    /**
     * `ensureUndockedPanel` (src/activation/repositoryMode.ts) wires the undocked panel's
     * commit-file-diff event through this exact seam, extracted specifically so the wiring can
     * run in a test without constructing the rest of that factory's large, mostly-unrelated
     * dependency graph (WorktreeService, rebase submission handlers, workspace-state
     * persistence, ...). This fires a real event through the real seam and observes the shared
     * factory's handler actually run -- not a source-text stand-in for that claim -- which is
     * what proves spec 3.7's "same host handler" claim for the undocked surface: the deps this
     * call is given reach openCommitFileDiff, via the identical createOpenCommitFileDiffHandler
     * the docked providers above are wired through.
     */
    it("routes a fired onOpenCommitFileDiff event through createOpenCommitFileDiffHandler with the given deps", () => {
        const executor = {} as unknown as GitExecutor;
        const gitOps = {} as unknown as GitOps;
        const undockedDiff = fakeEmitter<{ commitHash: string; filePath: string }>();

        registerUndockedCommitFileDiffHandler(
            { executor, gitOps, getRepoRoot: () => "/other-repo" },
            { onOpenCommitFileDiff: undockedDiff.event },
        );

        undockedDiff.fire({ commitHash: "u1", filePath: "undocked.ts" });

        expect(diffServiceMock.openCommitFileDiff).toHaveBeenCalledWith(
            "u1",
            "undocked.ts",
            "/other-repo",
            gitOps,
            executor,
            {},
        );
    });
});

/** Wires two graphs, the commit panel and the Changed Files view to fakes whose loads wait. */
function wireTwoGraphs() {
    const pendingDetails = new Map<string, (detail: CommitDetail) => void>();
    const fakeGraph = () => {
        const commitSelected = fakeEmitter<string>();
        const changesRequested = fakeEmitter<CommitChangesRequest>();
        const branchFilter = fakeEmitter<string | null>();
        return {
            commitSelected,
            changesRequested,
            branchFilter,
            onCommitSelected: commitSelected.event,
            onCommitChangesRequested: changesRequested.event,
            onBranchFilterChanged: branchFilter.event,
            onBranchAction: fakeEmitter<unknown>().event,
            onTagAction: fakeEmitter<unknown>().event,
            onCommitAction: fakeEmitter<unknown>().event,
            onRebaseDialogSubmit: fakeEmitter<unknown>().event,
            onRebaseDialogCancel: fakeEmitter<unknown>().event,
            onOpenCommitFileDiff: fakeEmitter<{ commitHash: string; filePath: string }>().event,
            filterByBranch: vi.fn(async () => undefined),
            clearCommitDetail: vi.fn(),
            setCommitDetail: vi.fn(),
        };
    };

    const commitGraph = fakeGraph();
    const sidebarGraph = fakeGraph();
    const commitPanel = { ...fakeGraph(), onRebaseControl: fakeEmitter<unknown>().event };
    const commitInfoChanges = fakeEmitter<CommitChangesRequest>();
    const commitInfo = {
        onOpenCommitFileDiff: fakeEmitter<{ commitHash: string; filePath: string }>().event,
        onCommitChangesRequested: commitInfoChanges.event,
        setCommitDetail: vi.fn(),
        clear: vi.fn(),
    };
    const changeSignals: AbortSignal[] = [];
    // Every load waits until the test settles it, so a test can land two picks' responses in
    // the order a slow `git show` would.
    const gitOps = {
        deriveFor: () => gitOps,
        getCommitDetail: vi.fn(
            (hash: string) =>
                new Promise<CommitDetail>((resolve) => pendingDetails.set(hash, resolve)),
        ),
        getCommitChanges: vi.fn(
            (request: CommitChangesRequest, _isCurrent: () => boolean, signal: AbortSignal) => {
                changeSignals.push(signal);
                const key = `${request.kind}:${request.hash}`;
                return new Promise<CommitDetail>((resolve) => pendingDetails.set(key, resolve));
            },
        ),
    };

    const deps: RepositoryViewEventDeps = {
        context: { subscriptions: [] } as unknown as vscode.ExtensionContext,
        executor: {} as unknown as GitExecutor,
        gitOps: gitOps as unknown as GitOps,
        commitGraph: commitGraph as unknown as CommitGraphViewProvider,
        sidebarGraph: sidebarGraph as unknown as CommitGraphViewProvider,
        commitPanel: commitPanel as unknown as CommitPanelViewProvider,
        commitInfo: commitInfo as unknown as CommitInfoViewProvider,
        getRepoRoot: () => "/repo",
        getRepositoryChangeSeq: () => 0,
        getCurrentBranches: () => [],
        getCurrentWorktrees: () => [],
        refreshService: () => ({ refreshAll: vi.fn() }) as unknown as RefreshService,
        pendingRebaseDialogRequests: {} as unknown as PendingRebaseDialogRequests,
        mutationGate: {} as unknown as RepositoryMutationGate,
    };

    registerRepositoryViewEvents(
        deps,
        vi.fn(async () => undefined),
    );

    /** Lands `hash`'s detail load, then lets the host's handler finish with it. */
    async function settle(hash: string): Promise<void> {
        pendingDetails.get(hash)?.({ hash } as unknown as CommitDetail);
        await new Promise((resolve) => setImmediate(resolve));
    }

    return {
        commitGraph,
        sidebarGraph,
        commitPanel,
        commitInfo,
        commitInfoChanges,
        gitOps,
        changeSignals,
        settle,
    };
}

/**
 * Regression cover for #226.
 *
 * The sidebar and bottom graphs are two instances of the same class. Each draws its own
 * selected-row ring, and they share the details panes: whichever pick's load lands last fills
 * them. The ring must follow the commit whose changed files those are -- every graph that lists
 * that commit rings it, and a graph that does not list it rings nothing. And the sidebar always
 * draws the checked-out branch, so a branch picked in one graph must stay in that graph.
 */
describe("registerRepositoryViewEvents across the two graphs (#226)", () => {
    it("leaves the other graph's branch alone when a branch is picked in either graph", () => {
        const { commitGraph, sidebarGraph } = wireTwoGraphs();

        commitGraph.branchFilter.fire("feature/awesome");
        sidebarGraph.branchFilter.fire(null);

        expect(
            sidebarGraph.filterByBranch,
            "a branch picked in the bottom graph re-scoped the sidebar graph, which must always " +
                "show the checked-out branch",
        ).not.toHaveBeenCalled();
        expect(
            commitGraph.filterByBranch,
            "a branch pick in the sidebar graph re-scoped the bottom graph",
        ).not.toHaveBeenCalled();
    });

    it("sends the picked commit's detail to both graphs, so both can ring it", async () => {
        const { commitGraph, sidebarGraph, settle } = wireTwoGraphs();

        commitGraph.commitSelected.fire("b1");
        await settle("b1");

        expect(
            commitGraph.setCommitDetail,
            "the control: the bottom graph's pick must have reached the details panes",
        ).toHaveBeenCalledWith({ hash: "b1" });
        expect(
            sidebarGraph.setCommitDetail,
            "the sidebar graph lists the same commit but was never told which commit the details " +
                "show, so it could not ring it",
        ).toHaveBeenCalledWith({ hash: "b1" });
    });

    it("sends a commit picked in the sidebar graph to both graphs too", async () => {
        const { commitGraph, sidebarGraph, settle } = wireTwoGraphs();

        sidebarGraph.commitSelected.fire("s1");
        await settle("s1");

        expect(
            sidebarGraph.setCommitDetail,
            "the control: the sidebar graph's pick must have reached the details panes",
        ).toHaveBeenCalledWith({ hash: "s1" });
        expect(
            commitGraph.setCommitDetail,
            "the bottom graph lists the same commit but was never told which commit the details " +
                "show, so it could not ring it",
        ).toHaveBeenCalledWith({ hash: "s1" });
    });

    it("sends a commit picked in the commit panel to both graphs as well", async () => {
        const { commitGraph, sidebarGraph, commitPanel, settle } = wireTwoGraphs();

        commitPanel.commitSelected.fire("p1");
        await settle("p1");

        expect(
            commitGraph.setCommitDetail,
            "the commit panel's commit fills the details, but the bottom graph was never told",
        ).toHaveBeenCalledWith({ hash: "p1" });
        expect(
            sidebarGraph.setCommitDetail,
            "the commit panel's commit fills the details, but the sidebar graph was never told",
        ).toHaveBeenCalledWith({ hash: "p1" });
    });

    it("sends the graphs only the pick whose details land, not one a newer pick overtook", async () => {
        const { commitGraph, sidebarGraph, settle } = wireTwoGraphs();

        // The sidebar pick's load is still running when a bottom-graph pick replaces it.
        sidebarGraph.commitSelected.fire("s1");
        commitGraph.commitSelected.fire("b1");
        await settle("b1");
        await settle("s1");

        expect(
            commitGraph.setCommitDetail,
            "the control: the newer pick's details must have reached the graphs exactly once",
        ).toHaveBeenCalledTimes(1);
        expect(commitGraph.setCommitDetail).toHaveBeenCalledWith({ hash: "b1" });
        expect(
            sidebarGraph.setCommitDetail,
            "the overtaken pick still reached the sidebar graph, so a ring could land on a commit " +
                "whose changed files are not the ones on show",
        ).toHaveBeenCalledTimes(1);
        expect(sidebarGraph.setCommitDetail).toHaveBeenCalledWith({ hash: "b1" });
    });
});

describe("registerRepositoryViewEvents for Compare Versions, parents and selections", () => {
    it("loads what a graph or the Changed Files view asks for and fans it out to every view", async () => {
        const { commitGraph, sidebarGraph, commitInfo, commitInfoChanges, gitOps, settle } =
            wireTwoGraphs();
        const versions: CommitChangesRequest = {
            kind: "versions",
            hash: "b2",
            older: "b1",
            newer: "b2",
        };

        commitGraph.changesRequested.fire(versions);
        await settle("versions:b2");

        expect(gitOps.getCommitChanges).toHaveBeenCalledWith(
            versions,
            expect.any(Function),
            expect.any(AbortSignal),
        );
        expect(sidebarGraph.setCommitDetail).toHaveBeenCalledWith({ hash: "versions:b2" });
        expect(commitInfo.setCommitDetail).toHaveBeenCalledWith({ hash: "versions:b2" });

        commitInfoChanges.fire({ kind: "parent", hash: "m1", parent: 2 });
        await settle("parent:m1");
        expect(commitGraph.setCommitDetail).toHaveBeenLastCalledWith({ hash: "parent:m1" });
    });

    it("stops the Git reads of a comparison a newer pick replaced and drops its reply", async () => {
        const { commitGraph, sidebarGraph, changeSignals, settle } = wireTwoGraphs();

        sidebarGraph.changesRequested.fire({ kind: "selection", hash: "s2", hashes: ["s2", "s1"] });
        commitGraph.commitSelected.fire("b1");

        expect(changeSignals).toHaveLength(1);
        expect(changeSignals[0].aborted, "the replaced selection's Git reads kept running").toBe(
            true,
        );
        await settle("b1");
        await settle("selection:s2");
        expect(commitGraph.setCommitDetail).toHaveBeenCalledTimes(1);
        expect(commitGraph.setCommitDetail).toHaveBeenCalledWith({ hash: "b1" });
    });
});

describe("registerRepositoryViewEvents branch actions", () => {
    it("passes the branch kind on when a local branch shares a remote branch's name", async () => {
        const branchAction = fakeEmitter<unknown>();
        const deleteBranches = fakeEmitter<unknown>();
        const fakeProvider = () => ({
            onCommitSelected: fakeEmitter<string>().event,
            onBranchFilterChanged: fakeEmitter<string | null>().event,
            onBranchAction: fakeEmitter<unknown>().event,
            onTagAction: fakeEmitter<unknown>().event,
            onCommitAction: fakeEmitter<unknown>().event,
            onRebaseDialogSubmit: fakeEmitter<unknown>().event,
            onRebaseDialogCancel: fakeEmitter<unknown>().event,
            onOpenCommitFileDiff: fakeEmitter<{ commitHash: string; filePath: string }>().event,
            onCommitChangesRequested: fakeEmitter<unknown>().event,
        });
        const branch = (name: string, isRemote: boolean): Branch => ({
            name,
            hash: "abc1234",
            isRemote,
            isCurrent: false,
            ahead: 0,
            behind: 0,
        });
        const local = branch("origin/feature", false);
        const remote = branch("origin/feature", true);
        const deps: RepositoryViewEventDeps = {
            context: { subscriptions: [] } as unknown as vscode.ExtensionContext,
            executor: {} as unknown as GitExecutor,
            gitOps: {} as unknown as GitOps,
            commitGraph: {
                ...fakeProvider(),
                onBranchAction: branchAction.event,
                onDeleteBranches: deleteBranches.event,
            } as unknown as CommitGraphViewProvider,
            sidebarGraph: fakeProvider() as unknown as CommitGraphViewProvider,
            commitPanel: {
                ...fakeProvider(),
                onRebaseControl: fakeEmitter<unknown>().event,
            } as unknown as CommitPanelViewProvider,
            commitInfo: {
                onOpenCommitFileDiff: fakeEmitter<{ commitHash: string; filePath: string }>().event,
                onCommitChangesRequested: fakeEmitter<unknown>().event,
                setCommitDetail: vi.fn(),
                clear: vi.fn(),
            } as unknown as CommitInfoViewProvider,
            getRepoRoot: () => "/repo",
            getRepositoryChangeSeq: () => 0,
            getCurrentBranches: () => [local, remote],
            getCurrentWorktrees: () => [],
            refreshService: () => ({ refreshAll: vi.fn() }) as unknown as RefreshService,
            pendingRebaseDialogRequests: {} as unknown as PendingRebaseDialogRequests,
            mutationGate: {} as unknown as RepositoryMutationGate,
        };
        registerRepositoryViewEvents(
            deps,
            vi.fn(async () => undefined),
        );

        branchAction.fire({ action: "deleteBranch", branchName: "origin/feature", isRemote: true });
        branchAction.fire({
            action: "renameBranch",
            branchName: "origin/feature",
            isRemote: false,
        });
        branchAction.fire({
            action: "mergeIntoCurrent",
            branchName: "origin/feature",
            isRemote: true,
            seenCurrentBranch: "main",
        });
        await Promise.resolve();

        deleteBranches.fire([{ ...remote }]);
        await Promise.resolve();

        // The command looks the branch up in Git again by name and kind.
        expect(vscodeMock.commands.executeCommand.mock.calls).toEqual([
            [
                "intelligit.deleteBranch",
                { branch: { name: "origin/feature", isRemote: true }, repositoryRoot: "/repo" },
            ],
            [
                "intelligit.renameBranch",
                { branch: { name: "origin/feature", isRemote: false }, repositoryRoot: "/repo" },
            ],
            // With the current branch the menu named, which the merge checks under the lock.
            [
                "intelligit.mergeIntoCurrent",
                {
                    branch: { name: "origin/feature", isRemote: true },
                    seenCurrentBranch: "main",
                    repositoryRoot: "/repo",
                },
            ],
            ["intelligit.deleteBranches", { branches: [remote], repositoryRoot: "/repo" }],
        ]);
    });
});

describe("registerRepositoryViewEvents tag actions", () => {
    it("sends a tag action from either graph to the tag command with the active repository", async () => {
        const commitGraphTags = fakeEmitter<unknown>();
        const sidebarGraphTags = fakeEmitter<unknown>();
        const fakeProvider = () => ({
            onCommitSelected: fakeEmitter<string>().event,
            onBranchFilterChanged: fakeEmitter<string | null>().event,
            onBranchAction: fakeEmitter<unknown>().event,
            onTagAction: fakeEmitter<unknown>().event,
            onCommitAction: fakeEmitter<unknown>().event,
            onRebaseDialogSubmit: fakeEmitter<unknown>().event,
            onRebaseDialogCancel: fakeEmitter<unknown>().event,
            onOpenCommitFileDiff: fakeEmitter<{ commitHash: string; filePath: string }>().event,
            onCommitChangesRequested: fakeEmitter<unknown>().event,
        });
        const deps: RepositoryViewEventDeps = {
            context: { subscriptions: [] } as unknown as vscode.ExtensionContext,
            executor: {} as unknown as GitExecutor,
            gitOps: {} as unknown as GitOps,
            commitGraph: {
                ...fakeProvider(),
                onTagAction: commitGraphTags.event,
            } as unknown as CommitGraphViewProvider,
            sidebarGraph: {
                ...fakeProvider(),
                onTagAction: sidebarGraphTags.event,
            } as unknown as CommitGraphViewProvider,
            commitPanel: {
                ...fakeProvider(),
                onRebaseControl: fakeEmitter<unknown>().event,
            } as unknown as CommitPanelViewProvider,
            commitInfo: {
                onOpenCommitFileDiff: fakeEmitter<{ commitHash: string; filePath: string }>().event,
                onCommitChangesRequested: fakeEmitter<unknown>().event,
                setCommitDetail: vi.fn(),
                clear: vi.fn(),
            } as unknown as CommitInfoViewProvider,
            getRepoRoot: () => "/repo",
            getRepositoryChangeSeq: () => 0,
            getCurrentBranches: () => [],
            getCurrentWorktrees: () => [],
            refreshService: () => ({ refreshAll: vi.fn() }) as unknown as RefreshService,
            pendingRebaseDialogRequests: {} as unknown as PendingRebaseDialogRequests,
            mutationGate: {} as unknown as RepositoryMutationGate,
        };
        registerRepositoryViewEvents(
            deps,
            vi.fn(async () => undefined),
        );

        commitGraphTags.fire({ action: "deleteTag", tagName: "v1.0" });
        sidebarGraphTags.fire({
            action: "mergeTagIntoCurrent",
            tagName: "release/v2",
            seenCurrentBranch: "main",
        });
        await Promise.resolve();

        // The command checks the repository and looks the tag up in Git again.
        expect(vscodeMock.commands.executeCommand.mock.calls).toEqual([
            [
                "intelligit.tagAction",
                { action: "deleteTag", tagName: "v1.0", repositoryRoot: "/repo" },
            ],
            [
                "intelligit.tagAction",
                {
                    action: "mergeTagIntoCurrent",
                    tagName: "release/v2",
                    seenCurrentBranch: "main",
                    repositoryRoot: "/repo",
                },
            ],
        ]);
    });

    it("reports a failed tag command instead of leaving the promise unhandled", async () => {
        const tags = fakeEmitter<unknown>();
        vscodeMock.commands.executeCommand.mockRejectedValueOnce(new Error("repository gone"));
        const fakeProvider = () => ({
            onCommitSelected: fakeEmitter<string>().event,
            onBranchFilterChanged: fakeEmitter<string | null>().event,
            onBranchAction: fakeEmitter<unknown>().event,
            onTagAction: fakeEmitter<unknown>().event,
            onCommitAction: fakeEmitter<unknown>().event,
            onRebaseDialogSubmit: fakeEmitter<unknown>().event,
            onRebaseDialogCancel: fakeEmitter<unknown>().event,
            onOpenCommitFileDiff: fakeEmitter<{ commitHash: string; filePath: string }>().event,
            onCommitChangesRequested: fakeEmitter<unknown>().event,
        });
        registerRepositoryViewEvents(
            {
                context: { subscriptions: [] } as unknown as vscode.ExtensionContext,
                executor: {} as unknown as GitExecutor,
                gitOps: {} as unknown as GitOps,
                commitGraph: {
                    ...fakeProvider(),
                    onTagAction: tags.event,
                } as unknown as CommitGraphViewProvider,
                sidebarGraph: fakeProvider() as unknown as CommitGraphViewProvider,
                commitPanel: {
                    ...fakeProvider(),
                    onRebaseControl: fakeEmitter<unknown>().event,
                } as unknown as CommitPanelViewProvider,
                commitInfo: {
                    onOpenCommitFileDiff: fakeEmitter<{
                        commitHash: string;
                        filePath: string;
                    }>().event,
                    onCommitChangesRequested: fakeEmitter<unknown>().event,
                    setCommitDetail: vi.fn(),
                    clear: vi.fn(),
                } as unknown as CommitInfoViewProvider,
                getRepoRoot: () => "/repo",
                getRepositoryChangeSeq: () => 0,
                getCurrentBranches: () => [],
                getCurrentWorktrees: () => [],
                refreshService: () => ({ refreshAll: vi.fn() }) as unknown as RefreshService,
                pendingRebaseDialogRequests: {} as unknown as PendingRebaseDialogRequests,
                mutationGate: {} as unknown as RepositoryMutationGate,
            },
            vi.fn(async () => undefined),
        );

        tags.fire({ action: "pushTag", tagName: "v1.0" });
        await vi.waitFor(() =>
            expect(vscodeMock.window.showErrorMessage).toHaveBeenCalledWith(
                "Tag action failed: repository gone",
            ),
        );
    });
});
