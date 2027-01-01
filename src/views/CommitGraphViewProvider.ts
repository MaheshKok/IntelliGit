// WebviewViewProvider for the bottom panel commit graph.
// Loads the CommitGraphApp React app, handles pagination, branch filtering,
// and posts selected commit hashes back to the extension host.

import * as vscode from "vscode";
import { GitOps } from "../git/operations";
import {
    historyFilterRevision,
    isBranchHistoryFilter,
    resolveBranchSelections,
} from "../git/branchRefs";
import { postWebviewMessage } from "./webviewDelivery";
import type {
    Branch,
    Commit,
    CommitCiDetail,
    CommitDetail,
    GitWorktree,
    ThemeFolderIconMap,
} from "../types";
import type {
    BranchActionRequest,
    CommitAction,
    CommitGraphOutbound,
    CommitGraphInbound,
    WorktreeAction,
} from "../webviews/protocol/commitGraphTypes";
import {
    isCommitAction,
    isWorktreeAction,
    REVIEW_PROMPT_DECISION_VALUES,
    REVIEW_PROMPT_TARGET_VALUES,
} from "../webviews/protocol/commitGraphTypes";
import {
    registerReviewPromptHost,
    type ReviewPromptHost,
    type ReviewPromptResult,
} from "../services/reviewPromptHost";
import { getErrorMessage } from "../utils/errors";
import { IconThemeService } from "./shared/IconThemeService";
import { isRedundantPost, serializeWebviewPayload } from "./shared/postedPayload";
import { registerThemeChangeListeners, disposeAll } from "./shared/themeListeners";
import { buildWebviewShellHtml } from "./webviewHtml";
import { runBoundedFanout, COMMIT_CHECK_FANOUT_LIMIT } from "./commitCheckFanout";
import { assertValidBranchName } from "../utils/gitRefs";
import { isValidGitHash } from "../services/gitHelpers";
import {
    CommitChecksCoordinator,
    DEFAULT_COMMIT_CHECKS_TTL_MS,
    type CommitChecksCoordinatorOptions,
} from "../services/commitChecks/coordinator";
import { summaryForState } from "../services/commitChecks/normalize";
import { isE2eControlChannelActive } from "../e2e/activationState";
import {
    commitChecksSettingsFingerprint,
    type CommitChecksSettings,
} from "../services/commitChecks/settingsConfig";
import type { CommitChecksService } from "../services/commitChecks/service";
import type { CommitCiDetailService } from "../services/commitChecks/detailService";
import type { CiGenerations, CiOperationContext } from "../services/commitChecks/ciGenerations";
import type { CiTrace } from "../services/commitChecks/ciTrace";
import type { CommitChecksFetchOptions } from "../services/commitChecks/service";
import type { CiLogMemoryStore } from "../services/commitChecks/ciLogMemoryStore";
import {
    answerCommitCiDetailRequest,
    CommitCiDetailLoops,
    openCommitChecksSettings,
    type CommitCiDetailSource,
} from "./ciDetailHandler";
import { answerCiLogMessage } from "./ciLogHandler";
import {
    assertRowRepository,
    readBranchActionRequest,
    readBranchSelection,
    readCommitFileStatsRequest,
    readCompareVersionsRequest,
    readOpenCommitFileDiffRequest,
    readSelectCommitParentRequest,
    readSelectCommitRequest,
    readTagActionRequest,
    type CommitFileDiffRequest,
} from "./messageValidation";
import { answerOpenCiAnnotation } from "./ciAnnotationHandler";
import type { CiAnnotationsAccess } from "../services/commitChecks/ciDiagnostics";
import { answerCiActionMessage, ciActionAccess, type CiActionOptions } from "./ciActionHandler";
import { answerCiHistoryRequest, readLoadedCommits } from "./ciHistoryHandler";
import { answerCancelCiBisect, answerStartCiBisect } from "./ciBisectHandler";
import {
    answerChangedSinceGreenRequest,
    answerOpenCiRangeDiff,
    CiRangeDiffGrant,
} from "./ciChangedSinceGreenHandler";
import { openRevisionRangeFileDiff } from "../services/diffService";
import type { LoadedCommit } from "../services/commitChecks/changedSinceGreen";
import { GitHubProvider } from "../services/commitChecks/githubProvider";
import { GitLabProvider } from "../services/commitChecks/gitlabProvider";
import { BitbucketCloudProvider } from "../services/commitChecks/bitbucketCloudProvider";
import { BitbucketServerProvider } from "../services/commitChecks/bitbucketServerProvider";
import { httpGetJson } from "../services/commitChecks/http";
import type { CredentialStore } from "../services/commitChecks/credentialStore";
import type { CommitChecksProvider, HostMap } from "../services/commitChecks/types";
import { runGitOperationFromPanel, type CommitPanelGitOperation } from "./commitPanelActions";
import type { RebaseSubmissionEntry } from "../git/interactiveRebase/types";
import { CommitCompareController } from "./commitCompareSession";
import { BranchTagListController } from "./branchTagList";
import type { TagActionRequest } from "../webviews/protocol/tags";
import { CommitLogFilterController } from "./commitLogFilters";
import { startAsync } from "../utils/concurrency";
import type { CommitChangesRequest } from "../git/commitChanges";
import { CommitFileStatsReads } from "./commitFileStats";

/**
 * Hosts the commit graph webview used by the bottom panel and sidebar graph views.
 *
 * The provider owns graph pagination, branch/text filters, branch icon decoration,
 * and the currently selected commit detail snapshot. Messages from the webview are
 * treated as untrusted: branch and commit actions are checked against protocol
 * allow-lists, commit hashes are validated before firing extension events, and
 * repository-relative file paths are validated before diff commands can consume them.
 */
export class CommitGraphViewProvider implements vscode.WebviewViewProvider, ReviewPromptHost {
    public static readonly viewType = "intelligit.commitGraph";
    public static readonly sidebarViewType = "intelligit.sidebarGraph";
    private static readonly MAX_VISIBLE_COMMIT_CHECKS = 200;
    /** The only bundle that renders `ReviewPromptCard`; every other one ignores the message. */
    private static readonly CARD_SCRIPT_FILE = "webview-commitgraph.js";

    private view?: vscode.WebviewView;
    // A held "open the Checks tab" request, posted once the current webview has loaded.
    private pendingChecks?: { repoKey: string; hash: string };
    private checksReady = false;
    private currentBranch: string | null = null;
    private filterText = "";
    private offset = 0;
    private loadingMore = false;
    private requestSeq = 0;
    private readonly PAGE_SIZE = 500;
    /** "Compare with Current": while active, the graph's pages are the compared commits. */
    private readonly compare = new CommitCompareController({
        git: () => this.gitOps,
        branches: () => this.branches,
        post: (message) => this.postToWebview(message),
        reload: () => this.loadInitial(),
        invalidateDemand: () => {
            this.commitCheckDemandSeq += 1;
        },
        repoKey: () => this.rowsRepoKey(),
        iconTheme: () => this.iconTheme,
    });
    /** The branch tree's Tags section, read only while the webview has it open. */
    private readonly tags = new BranchTagListController({
        git: () => this.gitOps,
        post: (message) => this.postToWebview(message),
        repoKey: () => this.rowsRepoKey(),
    });

    /** The User, Date and Paths filters, which this view keeps like its branch filter. */
    private readonly logFilters = new CommitLogFilterController({
        git: () => this.gitOps,
        post: (message) => this.postToWebview(message),
        reload: () => this.loadInitial(),
        invalidateDemand: () => {
            this.commitCheckDemandSeq += 1;
        },
    });

    private branches: Branch[] = [];
    private worktrees: GitWorktree[] = [];
    /** The repository `branches` and `worktrees` were read from; absent when that is not certain. */
    private branchesRepoKey: string | undefined;
    /** The repository of the commit page shown. */
    private pageRepoKey: string | undefined;
    private selectedCommitDetail: CommitDetail | null = null;
    private commitDetailLoading = false;
    private readonly commitChecks: CommitChecksCoordinator;
    private commitCheckDemandSeq = 0;
    private readonly ciDetailLoops = new CommitCiDetailLoops();
    private readonly ciBisectRuns = new CommitCiDetailLoops();
    private readonly rangeDiffGrant = new CiRangeDiffGrant();
    /** Each loaded commit's parents, so the standalone Changed Files view can walk them too. */
    private loadedCommitHashes = new Map<string, readonly string[]>();
    private checkableCommitHashes = new Set<string>();
    private constrainCommitCheckHashes = false;
    private folderIconsByName: ThemeFolderIconMap = {};
    private branchFolderIconsByName: ThemeFolderIconMap = {};
    private commitDetailSeq = 0;
    /** Serialized form of the last `setCommitDetail` payload actually posted to the CURRENT
     * webview -- see `shared/postedPayload.ts`. Reset to `undefined` whenever a fresh webview is
     * resolved or the commit-detail cache is cleared, so a redundant-looking repost after either
     * is never wrongly suppressed. */
    private lastPostedPayload: string | undefined;
    /** Advances on every `ready`; a reload keeps this webview object, so a reply is told apart by it. */
    private webviewGeneration = 0;
    private reviewPromptSeq = 0;
    /** The single outstanding review card, if one is on screen; answers from any other ID are stale. */
    private pendingReviewPrompt?: {
        requestId: string;
        settle: (result: ReviewPromptResult | undefined) => void;
    };
    private unregisterReviewPromptHost?: () => void;
    private readonly rendersReviewPrompt: boolean;
    /** Webview bundle this registration loads; the sidebar and the panel use different ones. */
    private get scriptFile(): string {
        return this.options.scriptFile ?? CommitGraphViewProvider.CARD_SCRIPT_FILE;
    }
    private themeChangeDisposables: vscode.Disposable[] = [];
    private repositoryLabel: string | null = null;
    private readonly iconTheme: IconThemeService;
    private readonly _onCommitSelected = new vscode.EventEmitter<string>();
    readonly onCommitSelected = this._onCommitSelected.event;

    private readonly _onBranchFilterChanged = new vscode.EventEmitter<string | null>();
    readonly onBranchFilterChanged = this._onBranchFilterChanged.event;

    private readonly _onBranchAction = new vscode.EventEmitter<BranchActionRequest>();
    readonly onBranchAction = this._onBranchAction.event;

    private readonly _onDeleteBranches = new vscode.EventEmitter<Branch[]>();
    readonly onDeleteBranches = this._onDeleteBranches.event;

    private readonly _onTagAction = new vscode.EventEmitter<TagActionRequest>();
    readonly onTagAction = this._onTagAction.event;

    private readonly _onWorktreeAction = new vscode.EventEmitter<{
        action: WorktreeAction;
        path: string;
    }>();
    readonly onWorktreeAction = this._onWorktreeAction.event;

    private readonly _onCommitAction = new vscode.EventEmitter<{
        action: CommitAction;
        hash: string;
    }>();
    readonly onCommitAction = this._onCommitAction.event;

    private readonly _onRebaseDialogSubmit = new vscode.EventEmitter<{
        requestId: string;
        entries: RebaseSubmissionEntry[];
    }>();
    readonly onRebaseDialogSubmit = this._onRebaseDialogSubmit.event;

    private readonly _onRebaseDialogCancel = new vscode.EventEmitter<{ requestId: string }>();
    readonly onRebaseDialogCancel = this._onRebaseDialogCancel.event;

    private readonly _onOpenCommitFileDiff = new vscode.EventEmitter<CommitFileDiffRequest>();
    readonly onOpenCommitFileDiff = this._onOpenCommitFileDiff.event;

    /** Compare Versions, "Changes to Parents" and a selection of several rows. */
    private readonly _onCommitChangesRequested = new vscode.EventEmitter<CommitChangesRequest>();
    readonly onCommitChangesRequested = this._onCommitChangesRequested.event;
    private readonly fileStats = new CommitFileStatsReads();

    /** The sidebar graph's "Open in Checks": its details pane lives in another view. */
    private readonly _onOpenCommitInChecks = new vscode.EventEmitter<string>();
    readonly onOpenCommitInChecks = this._onOpenCommitInChecks.event;

    /** The sidebar graph's "Find where CI broke": the selected range, for the other view's Checks tab. */
    private readonly _onFindCiBreakInChecks = new vscode.EventEmitter<LoadedCommit[]>();
    readonly onFindCiBreakInChecks = this._onFindCiBreakInChecks.event;

    /**
     * Creates the graph provider for one active repository view contribution.
     *
     * The optional bundle/title settings let the sidebar and bottom-panel registrations share the
     * same protocol code while still owning separate VS Code view instances and icon-theme caches.
     */
    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly gitOps: GitOps,
        credentialStore: CredentialStore,
        private readonly options: {
            scriptFile?: string;
            title?: string;
            showRepositoryLabel?: boolean;
            /** The sidebar graph: its branch filter always follows HEAD's own branch (#226). */
            followsHead?: boolean;
            hostMap?: HostMap;
            settings?: CommitChecksSettings;
            commitChecksService?: CommitChecksService;
            commitCiDetailService?: CommitCiDetailService;
            ciGenerations?: CiGenerations;
            ciTrace?: CiTrace;
            commitChecksProviders?: readonly CommitChecksProvider[];
            /** Repository the Checks tab asks about; absent hides the Checks tab. */
            ciRepoKey?: () => string;
            /**
             * The sidebar graph's repository, which its pages name and a "Find where CI broke" relay
             * must match; absent = no relay. Separate from `ciRepoKey`, which would turn on this
             * view's own Checks tab handlers.
             */
            relayRepoKey?: () => string;
            ciFixture?: CommitChecksCoordinatorOptions["fixture"];
            /** The window's CI log store; absent = the Checks tab gets no log. */
            ciLogStore?: CiLogMemoryStore;
            /** The window's action fences and write-token help; absent = no CI write actions. */
            ciActions?: CiActionOptions;
            /** HEAD's CI annotations; absent = the Checks tab lists none. */
            ciAnnotations?: CiAnnotationsAccess;
        } = {},
    ) {
        this.iconTheme = new IconThemeService(this.extensionUri);
        this.rendersReviewPrompt = this.scriptFile === CommitGraphViewProvider.CARD_SCRIPT_FILE;
        const settings = options.settings;
        this.commitChecks = new CommitChecksCoordinator(
            this.gitOps,
            options.commitChecksProviders ?? [
                new GitHubProvider(httpGetJson, settings?.ciCdPattern),
                new GitLabProvider(httpGetJson, credentialStore, settings?.ciCdPattern),
                new BitbucketCloudProvider(httpGetJson, credentialStore),
                new BitbucketServerProvider(httpGetJson, credentialStore),
            ],
            options.hostMap ?? {},
            {
                enabled: settings?.enabled,
                providerEnabled: settings?.providers,
                ttlMs: DEFAULT_COMMIT_CHECKS_TTL_MS,
                service: options.commitChecksService,
                detailService: options.commitCiDetailService,
                generations: options.ciGenerations,
                trace: options.ciTrace,
                fixture: options.ciFixture,
                settingsFingerprint: commitChecksSettingsFingerprint(settings),
            },
        );
    }

    /**
     * Drops cached commit-check snapshots so the next request re-fetches.
     *
     * Called after a credential change (sign-in or sign-out) because a stored
     * "unavailable" snapshot is a terminal state the coordinator would otherwise
     * never re-fetch, leaving the badge stuck after the user signs in. An open Checks tab
     * is told to drop the previous account's detail and ask again.
     */
    clearChecksCache(): void {
        this.commitChecks.clear();
        this.postToWebview({ type: "commitCiDetailInvalidated" });
    }

    /**
     * The CI detail of one commit, for the Checks tab of this or another view. `onScanUpdate`
     * receives the detail again after each failed-job overflow scan page.
     *
     * @returns Undefined when no enabled provider serves the repository or `ctx` went stale.
     */
    getCommitCiDetail(
        hash: string,
        options: CommitChecksFetchOptions,
        ctx: CiOperationContext,
        onScanUpdate?: (detail: CommitCiDetail) => void,
    ): Promise<CommitCiDetail | undefined> {
        return this.commitChecks.getDetail(hash, options, ctx, onScanUpdate);
    }

    /**
     * Shows the Checks tab for a commit, for the HEAD status bar item and notification.
     * Held until the webview has loaded: the panel may still be opening.
     *
     * @param hash - Full Git commit hash.
     */
    openChecksTab(hash: string): void {
        const repoKey = this.options.ciRepoKey;
        if (!repoKey) return;
        // The hash belongs to the repository it was asked in, not the one current when posted.
        this.pendingChecks = { repoKey: repoKey(), hash };
        this.postPendingChecksTab();
    }

    private postPendingChecksTab(): void {
        const pending = this.pendingChecks;
        const repoKey = this.options.ciRepoKey;
        if (!this.checksReady || !this.view || !pending || !repoKey) return;
        this.pendingChecks = undefined;
        // A repository switch before the webview was ready drops the request.
        if (repoKey() !== pending.repoKey) return;
        this.postToWebview({ type: "openChecksTab", ...pending });
    }

    /** The HEAD monitor's view of this graph's CI coordinator. */
    headChecksSource(): Pick<
        CommitChecksCoordinator,
        | "getChecks"
        | "getDetail"
        | "invalidateDetail"
        | "capabilities"
        | "requestBucket"
        | "annotations"
    > {
        return this.commitChecks;
    }

    /** The commits this graph has loaded, with their parents, for a view that has no list. */
    loadedCommits(): LoadedCommit[] {
        return [...this.loadedCommitHashes].map(([hash, parents]) => ({ hash, parents }));
    }

    /**
     * What this view's Checks tab, or another view showing the same repository, answers CI
     * messages with.
     *
     * @param repoKey - The repository the Checks tab asks about.
     */
    ciDetailSource(repoKey: () => string): CommitCiDetailSource {
        const store = this.options.ciLogStore;
        const ciActions = this.options.ciActions;
        return {
            repoKey,
            generations: this.options.ciGenerations,
            getDetail: (hash, options, ctx, onScanUpdate) =>
                this.getCommitCiDetail(hash, options, ctx, onScanUpdate),
            history: (parents, line) => this.commitChecks.ciHistory(parents, line),
            changedSinceGreen: (request, key) => this.commitChecks.changedSinceGreen(request, key),
            openRangeDiff: (fromRev, toRev, file) =>
                openRevisionRangeFileDiff(fromRev, toRev, file, this.gitOps),
            ...(store && {
                logs: {
                    store,
                    target: (hash, job, ctx) => this.commitChecks.ciLogTarget(hash, job, ctx),
                },
            }),
            ...(ciActions && {
                actions: ciActionAccess(this.commitChecks, ciActions),
            }),
            ...(this.options.ciAnnotations && { annotations: this.options.ciAnnotations }),
            bisect: { source: this.commitChecks, loaded: () => this.loadedCommits() },
        };
    }

    /**
     * Stores the active repository label for compact multi-repository graph chrome.
     */
    setRepositoryLabel(label: string): void {
        this.repositoryLabel = label.trim() || null;
        this.applyRepositoryDescription();
    }

    /**
     * Toggles whether the compact graph view should show the active repository label.
     */
    setShowRepositoryLabel(showRepositoryLabel: boolean): void {
        this.options.showRepositoryLabel = showRepositoryLabel;
        this.applyRepositoryDescription();
    }

    /**
     * Attaches a freshly resolved VS Code webview view to the commit graph protocol.
     *
     * Each resolution replaces the previous webview, re-registers theme listeners,
     * limits local resources to the bundled `dist` directory, and installs the
     * message bridge. The webview may send readiness, pagination, filtering,
     * branch/commit action, and commit-file diff requests; invalid payloads are
     * surfaced to the user and echoed back as webview errors. Resolution and teardown
     * invalidate viewport demand owned by the replaced or disposed view.
     */
    resolveWebviewView(
        webviewView: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken,
    ): void {
        this.commitCheckDemandSeq += 1;
        this.disposeThemeChangeDisposables();
        this.iconTheme.dispose();
        // The replaced view's re-post loop would keep fetching for a webview that is gone.
        this.ciDetailLoops.dispose();
        this.ciBisectRuns.dispose();
        this.view = webviewView;
        this.checksReady = false;
        this.lastPostedPayload = undefined;
        this.applyRepositoryDescription();

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist")],
        };
        this.iconTheme.attachWebview(webviewView.webview);
        this.registerThemeChangeListeners();

        this.unregisterReviewPromptHost?.();
        this.unregisterReviewPromptHost = registerReviewPromptHost(this);

        webviewView.onDidDispose(() => {
            if (this.view === webviewView) {
                this.commitCheckDemandSeq += 1;
                // A comparison's Git reads end with the view, and their abort is no error.
                this.requestSeq += 1;
                this.compare.stopReads();
                this.tags.stopReads();
                this.logFilters.stopReads();
                this.ciDetailLoops.dispose();
                this.ciBisectRuns.dispose();
                this.rangeDiffGrant.clear();
                this.view = undefined;
                this.checksReady = false;
                this.iconTheme.dispose();
                this.disposeThemeChangeDisposables();
                this.unregisterReviewPromptHost?.();
                this.unregisterReviewPromptHost = undefined;
                // A card that died with its webview was never answered; releasing it as
                // unanswered lets the caller fall back to the notification.
                this.settleReviewPrompt(undefined);
            }
        });

        webviewView.webview.html = this.getHtml(webviewView.webview);

        // Forward real host visibility; the webview iframe cannot trust
        // document.visibilityState (it stays "visible" while the view is hidden).
        webviewView.onDidChangeVisibility(() => {
            this.postToWebview({ type: "setViewVisibility", visible: webviewView.visible });
        });

        webviewView.webview.onDidReceiveMessage(async (msg: CommitGraphOutbound) => {
            try {
                switch (msg.type) {
                    case "ready":
                        // A fresh webview context has received nothing, so any commit-detail
                        // post made during this handler must never be suppressed as a duplicate
                        // of what the PREVIOUS context was sent. `ready` fires again whenever VS
                        // Code tears this view down while it is hidden and reloads it on show --
                        // `resolveWebviewView` does NOT re-run then, so its reset alone would
                        // leave the pane empty.
                        //
                        // The reset runs before the awaits below, not after them: those awaits
                        // yield, and a commit selected or refreshed while they run posts against
                        // this new context. Resetting afterwards would both suppress that post
                        // (it is compared against the retired context's payload) and then make
                        // the final `postCommitDetailState()` re-send what the webview already
                        // has -- reintroducing the duplicate post this guard exists to remove.
                        this.lastPostedPayload = undefined;
                        // A reload ends the old scan loop and orphans a history reply asked before
                        // it; a replaced view's late ready must do neither to its successor.
                        if (this.view === webviewView) {
                            this.webviewGeneration += 1;
                            this.ciDetailLoops.dispose();
                            this.ciBisectRuns.dispose();
                            this.rangeDiffGrant.clear();
                        }
                        this.postToWebview({
                            type: "setViewVisibility",
                            visible: webviewView.visible,
                        });
                        // Before any await: a webview whose first read fails still gets the
                        // epoch its filter buttons wait for.
                        this.logFilters.repost();
                        await this.iconTheme.initIconThemeData();
                        await this.sendBranches();
                        this.compare.repost();
                        await this.loadInitial();
                        this.postCommitDetailState();
                        if (this.view === webviewView) {
                            this.checksReady = true;
                            this.postPendingChecksTab();
                        }
                        break;
                    case "selectCommit":
                        this.handleSelectCommit(msg);
                        break;
                    case "compareVersions":
                        assertRowRepository(msg.repositoryRoot, this.rowsRepoKey());
                        this._onCommitChangesRequested.fire(readCompareVersionsRequest(msg));
                        break;
                    case "selectCommitParent":
                        this._onCommitChangesRequested.fire(readSelectCommitParentRequest(msg));
                        break;
                    case "requestCommitFileStats":
                        await this.fileStats.answer(
                            readCommitFileStatsRequest(msg),
                            this.gitOps,
                            (reply) => this.postToWebview(reply),
                        );
                        break;
                    case "loadMore":
                        await this.loadMore();
                        break;
                    case "filterText":
                        await this.filterByText(this.assertString(msg.text, "text"));
                        break;
                    case "filterBranch":
                        this.currentBranch = this.assertNullableString(msg.branch, "branch");
                        this.compare.leave();
                        this.commitCheckDemandSeq += 1;
                        this.filterText = "";
                        this._onBranchFilterChanged.fire(this.currentBranch);
                        this.postToWebview({
                            type: "setSelectedBranch",
                            branch: this.currentBranch,
                        });
                        this.postToWebview({ type: "setFilterText", text: "" });
                        await this.loadInitial();
                        break;
                    case "branchAction":
                        assertRowRepository(msg.repositoryRoot, this.rowsRepoKey());
                        this._onBranchAction.fire(readBranchActionRequest(msg));
                        break;
                    case "deleteBranches":
                        assertRowRepository(msg.repositoryRoot, this.rowsRepoKey());
                        this._onDeleteBranches.fire(this.assertBranchSelection(msg));
                        break;
                    case "compareWithCurrent":
                    case "swapCompare":
                    case "closeCompare":
                    case "showCompareView":
                    case "requestCompareFiles":
                    case "requestCompareFileStats":
                    case "openCompareFile":
                        assertRowRepository(msg.repositoryRoot, this.rowsRepoKey());
                        await this.compare.handleMessage(msg);
                        break;
                    case "requestTags":
                        await this.tags.handleMessage(msg);
                        break;
                    case "tagAction":
                        assertRowRepository(msg.repositoryRoot, this.rowsRepoKey());
                        this._onTagAction.fire(readTagActionRequest(msg));
                        break;
                    case "setLogFilters":
                    case "requestLogAuthors":
                    case "pickLogPaths":
                        await this.logFilters.handleMessage(msg);
                        break;
                    case "worktreeAction":
                        if (!isWorktreeAction(this.assertString(msg.action, "action"))) {
                            throw new Error("Invalid worktree action received from webview.");
                        }
                        assertRowRepository(msg.repositoryRoot, this.rowsRepoKey());
                        this._onWorktreeAction.fire({
                            action: msg.action,
                            path: this.assertString(msg.path, "path"),
                        });
                        break;
                    case "commitAction":
                        if (!isCommitAction(this.assertString(msg.action, "action"))) {
                            throw new Error("Invalid commit action received from webview.");
                        }
                        assertRowRepository(msg.repositoryRoot, this.rowsRepoKey());
                        this._onCommitAction.fire({
                            action: msg.action,
                            hash: this.assertGitHash(msg.hash, "hash"),
                        });
                        break;
                    case "startInteractiveRebase":
                        this._onRebaseDialogSubmit.fire({
                            requestId: this.assertNonEmptyString(msg.requestId, "requestId"),
                            entries: this.assertRebaseSubmissionEntries(msg.entries),
                        });
                        break;
                    case "cancelRebaseDialog":
                        this._onRebaseDialogCancel.fire({
                            requestId: this.assertNonEmptyString(msg.requestId, "requestId"),
                        });
                        break;
                    case "reviewPromptResult":
                        this.handleReviewPromptResult(msg);
                        break;
                    case "openCommitFileDiff":
                        this._onOpenCommitFileDiff.fire(readOpenCommitFileDiffRequest(msg));
                        break;
                    case "requestVisibleCommitChecks":
                        await this.sendVisibleCommitChecksRequest(msg);
                        break;
                    case "openCommitCheckUrl":
                        await this.openExternalHttpUrl(this.assertString(msg.url, "url"));
                        break;
                    case "signInForCommitChecks":
                        await vscode.commands.executeCommand(
                            "intelligit.commitChecks.signIn",
                            this.assertString(msg.host, "host"),
                        );
                        break;
                    case "requestCommitCiDetail": {
                        const repoKey = this.options.ciRepoKey;
                        // A late message from a replaced webview must not touch its successor.
                        if (!repoKey || this.view !== webviewView) break;
                        const view = webviewView;
                        await answerCommitCiDetailRequest(
                            this.ciDetailSource(repoKey),
                            { ...msg },
                            (reply) => {
                                // Reply to the webview that asked, never one resolved since.
                                if (this.view === view) this.postToWebview(reply);
                            },
                            this.ciDetailLoops,
                        );
                        break;
                    }
                    case "previewCiLog":
                    case "openCiLog": {
                        const repoKey = this.options.ciRepoKey;
                        if (!repoKey || this.view !== webviewView) break;
                        const view = webviewView;
                        await answerCiLogMessage(
                            this.ciDetailSource(repoKey),
                            { ...msg },
                            (reply) => {
                                if (this.view === view) this.postToWebview(reply);
                            },
                        );
                        break;
                    }
                    case "runCiAction": {
                        const repoKey = this.options.ciRepoKey;
                        if (!repoKey || this.view !== webviewView) break;
                        const view = webviewView;
                        await answerCiActionMessage(
                            this.ciDetailSource(repoKey),
                            { ...msg },
                            (reply) => {
                                if (this.view === view) this.postToWebview(reply);
                            },
                        );
                        break;
                    }
                    case "requestCiHistory": {
                        const repoKey = this.options.ciRepoKey;
                        if (!repoKey || this.view !== webviewView) break;
                        const view = webviewView;
                        const generation = this.webviewGeneration;
                        await answerCiHistoryRequest(
                            this.ciDetailSource(repoKey),
                            { ...msg },
                            (reply) => {
                                if (this.view === view && generation === this.webviewGeneration) {
                                    this.postToWebview(reply);
                                }
                            },
                        );
                        break;
                    }
                    case "requestChangedSinceGreen":
                    case "openCiRangeDiff":
                    case "openCiAnnotation":
                        await this.handleCiFileMessage(webviewView, msg);
                        break;
                    case "cancelCommitCiDetail":
                        if (this.view === webviewView) this.ciDetailLoops.cancel(msg.requestId);
                        break;
                    case "startCiBisect":
                    case "cancelCiBisect":
                        await this.handleCiBisectMessage(webviewView, msg);
                        break;
                    case "openCommitChecksSettings":
                        await openCommitChecksSettings();
                        break;
                    case "openCommitInChecks":
                        this._onOpenCommitInChecks.fire(this.assertGitHash(msg.hash, "hash"));
                        break;
                    case "findCiBreakInChecks":
                        this.relayFindCiBreak(webviewView, msg.commits, msg.repoKey);
                        break;
                    case "fetch":
                    case "pull":
                    case "push":
                    case "sync":
                        await this.runGitOperation(msg.type);
                        break;
                }
            } catch (err) {
                const message = getErrorMessage(err);
                const label =
                    msg.type === "tagAction"
                        ? "Tag action error: {message}"
                        : msg.type === "branchAction" ||
                            msg.type === "deleteBranches" ||
                            msg.type === "worktreeAction"
                          ? "Branch action error: {message}"
                          : "Commit graph error: {message}";
                vscode.window.showErrorMessage(vscode.l10n.t(label, { message }));
                this.postToWebview({ type: "error", message });
            }
        });
    }

    /**
     * "Find where CI broke" from the compact layout: hands the range to the Changed Files view's
     * Checks tab. Ships hidden like the bisect itself: off with the Checks tab switch, before
     * validating, so a disabled range posts not even an error. Only a click naming the current
     * repository relays, so one queued before a switch cannot start a bisect for the new
     * repository, even over shared history. The range goes on whole: the bisect caps it to the
     * loaded rows and says so. A late click from a replaced webview is not the current action.
     *
     * @param webviewView - The view the message came from.
     * @param commits - The selected rows, unvalidated from the webview.
     * @param repoKey - The repository of the page the rows came from, unvalidated.
     */
    private relayFindCiBreak(
        webviewView: vscode.WebviewView,
        commits: unknown,
        repoKey: unknown,
    ): void {
        if (!isE2eControlChannelActive() || this.view !== webviewView) return;
        const current = this.options.relayRepoKey;
        if (!current || typeof repoKey !== "string" || repoKey !== current()) return;
        this._onFindCiBreakInChecks.fire(readLoadedCommits(commits));
    }

    /**
     * "Find where CI broke": runs a bisect for the webview that asked and posts its progress and
     * result there, unless it reloaded since, or stops the running one.
     *
     * @param webviewView - The view the message came from.
     * @param msg - The row menu's start or the bisect view's cancel.
     */
    private async handleCiBisectMessage(
        webviewView: vscode.WebviewView,
        msg: Extract<CommitGraphOutbound, { type: "startCiBisect" | "cancelCiBisect" }>,
    ): Promise<void> {
        const repoKey = this.options.ciRepoKey;
        if (this.view !== webviewView) return;
        if (msg.type === "cancelCiBisect") {
            answerCancelCiBisect({ ...msg }, this.ciBisectRuns);
            return;
        }
        if (!repoKey) return;
        const generation = this.webviewGeneration;
        await answerStartCiBisect(
            this.ciDetailSource(repoKey),
            { ...msg },
            (reply) => {
                if (this.view === webviewView && generation === this.webviewGeneration) {
                    this.postToWebview(reply);
                }
            },
            this.ciBisectRuns,
        );
    }

    /**
     * "Changed since last green": answers the file list to the webview that asked, unless it
     * reloaded since, and opens one file's two-revision diff.
     *
     * @param webviewView - The view the message came from.
     * @param msg - The Checks tab's request.
     */
    private async handleCiFileMessage(
        webviewView: vscode.WebviewView,
        msg: Extract<
            CommitGraphOutbound,
            { type: "requestChangedSinceGreen" | "openCiRangeDiff" | "openCiAnnotation" }
        >,
    ): Promise<void> {
        const repoKey = this.options.ciRepoKey;
        // A late message from a replaced webview must not touch its successor.
        if (!repoKey || this.view !== webviewView) return;
        if (msg.type === "openCiAnnotation") {
            await answerOpenCiAnnotation(this.ciDetailSource(repoKey), { ...msg });
            return;
        }
        if (msg.type === "openCiRangeDiff") {
            await answerOpenCiRangeDiff(
                this.ciDetailSource(repoKey),
                { ...msg },
                this.rangeDiffGrant,
            );
            return;
        }
        const generation = this.webviewGeneration;
        await answerChangedSinceGreenRequest(this.ciDetailSource(repoKey), { ...msg }, (reply) => {
            if (this.view === webviewView && generation === this.webviewGeneration) {
                this.rangeDiffGrant.record(reply);
                this.postToWebview(reply);
            }
        });
    }

    /**
     * Replaces the cached branch list and sends decorated branch metadata if a view is alive.
     *
     * Folder-icon lookup is asynchronous and can fail independently of branch discovery, so
     * failures are reported without mutating the already cached branch array.
     */
    setBranches(branches: Branch[], worktrees: GitWorktree[] = [], repoKey?: string): void {
        this.branches = branches;
        this.worktrees = worktrees;
        this.branchesRepoKey = repoKey;
        this.compare.branchesChanged();
        this.tags.branchesChanged();
        // Cache-only until a view exists. `sendBranches` is asynchronous and this call does not
        // await it, so without this guard a call made before `resolveWebviewView` still posts --
        // the await lets the view attach first, and the `ready` handler then posts the identical
        // list a second time. The webview cannot have received the first one: it had not yet
        // signalled `ready`, so its listener was not attached.
        if (!this.view) return;
        // A webview can signal `ready` -- and so run its first `loadInitial` -- before the host
        // has read any branches, and that load cannot know which branch HEAD is on. Seeding here
        // closes that window; the reload only happens on the seeding call, because every later
        // one finds the filter already set and leaves it alone.
        const seededFirstFilter = this.currentBranch === null && this.applyDefaultBranchFilter();
        this.sendBranches().catch((err) => {
            const message = getErrorMessage(err);
            vscode.window.showErrorMessage(
                vscode.l10n.t("Branch update error: {message}", { message }),
            );
        });
        // `loadInitial` reports its own Git failures to the user and never rejects.
        if (seededFirstFilter) void this.loadInitial();
    }

    /**
     * Applies a host-driven branch filter and resets text search before reloading page one.
     *
     * This mirrors webview-originated branch filtering so external branch-tree selections and
     * in-graph selections share the same selected-branch state. Existing viewport demand is
     * invalidated before the asynchronous graph reload starts.
     */
    async filterByBranch(branch: string | null): Promise<void> {
        this.commitCheckDemandSeq += 1;
        this.compare.leave();
        this.currentBranch = branch;
        this.filterText = "";
        // As a pick in the graph does: the details clear, and one still loading is dropped (#605).
        this._onBranchFilterChanged.fire(branch);
        this.postToWebview({ type: "setSelectedBranch", branch });
        this.postToWebview({ type: "setFilterText", text: "" });
        await this.loadInitial();
    }

    /**
     * Points a HEAD-following graph's (the sidebar's) branch filter back at HEAD's own branch,
     * overriding any pick (#226). Other graphs keep the filter they have.
     *
     * Returns whether the filter moved, so callers that are not already about to reload the
     * graph can tell when one is needed.
     */
    private applyDefaultBranchFilter(): boolean {
        if (!this.options.followsHead) return false;
        const head = this.branches.find((b) => b.isCurrent && !b.isRemote)?.name ?? null;
        if (head === this.currentBranch) return false;
        this.currentBranch = head;
        this.postToWebview({ type: "setSelectedBranch", branch: head });
        return true;
    }

    /**
     * Clears repository-scoped filters before a different repository root is loaded.
     */
    resetFilters(): void {
        this.requestSeq += 1;
        this.currentBranch = null;
        this.filterText = "";
        this.compare.reset();
        this.tags.reset();
        if (this.logFilters.reset()) {
            // Rows listed with the cleared filters are no page of this log (A -> B -> A): none are
            // added to them, and a failed read of the repository empties them.
            this.offset = 0;
            this.pageRepoKey = undefined;
        }
        this.commitChecks.clearProviderResolution();
        this.clearCommitCheckHashScope();
        // Aborted, not fenced: the fence reads the current repository, so A -> B -> A would revive it.
        this.ciBisectRuns.dispose();
        this.postToWebview({ type: "setSelectedBranch", branch: null });
        this.postToWebview({ type: "setFilterText", text: "" });
    }

    /**
     * Refreshes theme, branch, and first-page commit data for the currently selected filters.
     *
     * The selected commit detail remains cached separately; graph refreshes intentionally avoid
     * clearing it so detail panels can survive branch or working-tree updates until the host
     * publishes a new selection.
     */
    async refresh(shouldContinue: () => boolean = () => true): Promise<void> {
        if (!shouldContinue()) return;
        // Theme data must be current before branch/log payloads are decorated.
        // react-doctor-disable-next-line react-doctor/async-parallel, react-doctor/async-defer-await
        await this.iconTheme.initIconThemeData();
        if (!shouldContinue()) return;
        // react-doctor-disable-next-line react-doctor/async-defer-await
        await this.sendBranches(shouldContinue);
        if (!shouldContinue()) return;
        await this.loadInitial(shouldContinue);
    }

    /**
     * Caches and posts a selected commit detail, then decorates it with folder icon metadata.
     *
     * The undecorated detail is sent immediately for responsiveness. A sequence token prevents
     * slower icon decoration from overwriting a newer commit selection or a cleared detail state.
     */
    setCommitDetail(detail: CommitDetail): void {
        const requestId = ++this.commitDetailSeq;
        this.fileStats.keepFor(detail.scope);
        this.selectedCommitDetail = detail;
        this.commitDetailLoading = false;
        this.folderIconsByName = {};
        this.postCommitDetailState();
        this.decorateAndStoreCommitDetail(detail, requestId).catch((err) => {
            if (requestId !== this.commitDetailSeq) return;
            const message = getErrorMessage(err);
            vscode.window.showErrorMessage(
                vscode.l10n.t("Commit detail error: {message}", { message }),
            );
        });
    }

    /**
     * Clears the selected commit detail and invalidates any in-flight decoration request.
     */
    clearCommitDetail(options?: { loading?: boolean }): void {
        this.commitDetailSeq += 1;
        this.fileStats.keepFor(undefined);
        this.selectedCommitDetail = null;
        this.commitDetailLoading = options?.loading ?? false;
        this.folderIconsByName = {};
        this.lastPostedPayload = undefined;
        this.postCommitDetailState();
    }

    /** The active repository, as rows name it and a click on one must; absent in unit tests. */
    private rowsRepoKey(): string | undefined {
        return (this.options.relayRepoKey ?? this.options.ciRepoKey)?.();
    }

    /**
     * Sends cached branches with folder icon data derived from branch path segments.
     *
     * Theme data is read from the attached {@link IconThemeService}; callers should initialize
     * or refresh the service first when responding to webview readiness or theme changes.
     */
    private async sendBranches(shouldContinue: () => boolean = () => true): Promise<void> {
        this.branchFolderIconsByName = await this.iconTheme.getFolderIconsByBranches(this.branches);
        if (!shouldContinue()) return;
        const { folderIcons, iconFonts } = this.iconTheme.getThemeData();
        this.postToWebview({
            type: "setBranches",
            branches: this.branches,
            worktrees: this.worktrees,
            ...(this.branchesRepoKey !== undefined && { repoKey: this.branchesRepoKey }),
            folderIcon: folderIcons.folderIcon,
            folderExpandedIcon: folderIcons.folderExpandedIcon,
            folderIconsByName: this.branchFolderIconsByName,
            iconFonts,
            commitChecksEnabled: this.options.settings?.enabled ?? true,
            // The CI column ships hidden: off while the Checks tab switch is off (Phase 18 removes this).
            ...(isE2eControlChannelActive() &&
                this.options.settings?.showCiColumn === true && { showCiColumn: true }),
        });
    }

    /**
     * Routes Pull through the active-repository command, which pins its root before preparation.
     * Both graph contributions follow activation's active repository; other operations retain
     * their existing local refresh behavior.
     */
    private async runGitOperation(operation: CommitPanelGitOperation): Promise<void> {
        if (operation === "pull") {
            await vscode.commands.executeCommand("intelligit.graph.pull");
            return;
        }
        await runGitOperationFromPanel(
            {
                gitOps: this.gitOps,
                refreshData: () => this.refresh(),
                fireWorkingTreeChanged: () => undefined,
            },
            operation,
        );
    }

    /**
     * Loads the first commit page for the active filters and drops stale async results.
     *
     * A HEAD-following graph re-points its filter at HEAD here, which is also what moves it after
     * a checkout. Any other graph's filter is cleared when the cached branch list no longer
     * contains the selected branch. `requestSeq` coalesces overlapping filter, refresh, and
     * pagination operations so only the latest Git log response can update the offset or webview
     * state.
     */
    private async loadInitial(shouldContinue: () => boolean = () => true): Promise<void> {
        const requestId = ++this.requestSeq;
        this.offset = 0;
        this.loadingMore = false;
        this.logFilters.startFirstPage();

        const filter = this.currentBranch;
        if (
            !this.applyDefaultBranchFilter() &&
            filter &&
            !isBranchHistoryFilter(this.branches, filter)
        ) {
            // A filter set from the Tags section is the tag's full ref; only a tag lookup keeps it.
            const keep = await this.tags.isTagHistoryFilter(filter);
            if (requestId !== this.requestSeq || !shouldContinue()) return;
            if (!keep) {
                this.currentBranch = null;
                this.postToWebview({ type: "setSelectedBranch", branch: null });
            }
        }

        // The page names the repository its log is read from: a "Find where CI broke" menu takes
        // it from the rows it opened on, not from the commit detail, which arrives separately.
        const pageRepoKey = this.rowsRepoKey();
        try {
            const [{ commits, hasMore }, unpushedHashes] = await Promise.all([
                this.readPage(0),
                startAsync(() => this.gitOps.getUnpushedCommitHashes()),
            ]);
            if (requestId === this.requestSeq && shouldContinue()) {
                this.offset = commits.length;
                this.pageRepoKey = pageRepoKey;
                this.replaceCommitCheckHashScope(commits, unpushedHashes);
                this.postToWebview({
                    type: "loadCommits",
                    commits,
                    hasMore,
                    append: false,
                    unpushedHashes,
                    ...(pageRepoKey !== undefined && { repoKey: pageRepoKey }),
                });
            }
        } catch (err) {
            if (requestId === this.requestSeq && shouldContinue()) {
                const message = getErrorMessage(err);
                vscode.window.showErrorMessage(
                    vscode.l10n.t("Git log error: {message}", { message }),
                );
                // On this error the page keeps its rows while it waits for more of them.
                this.clearCommitsOfOtherRepository();
                this.postToWebview({ type: "loadError", message, append: false });
            }
        }
    }

    /**
     * Empties the commit list if its rows are not of the active repository, whose own could not be
     * read. No more commits are loaded until its first page arrives.
     */
    clearCommitsOfOtherRepository(): void {
        const repoKey = this.rowsRepoKey();
        if (this.pageRepoKey === repoKey) return;
        this.pageRepoKey = undefined;
        this.postToWebview({
            type: "loadCommits",
            commits: [],
            hasMore: false,
            append: false,
            unpushedHashes: [],
            repoKey,
        });
    }

    /**
     * Appends the next commit page unless a pagination request is already running.
     *
     * The loading guard prevents duplicate webview `loadMore` messages from racing the same
     * offset, while `requestSeq` still discards results that lose to a full reload or filter
     * change before they complete. Nothing is added to the page of another repository, which stays
     * shown until the rows of the new one arrive. Nothing is added either while a first page is
     * loading (`offset` is 0 until it arrives): the webview asks again after its rows.
     */
    private async loadMore(): Promise<void> {
        if (this.loadingMore || this.offset === 0 || this.pageRepoKey !== this.rowsRepoKey()) {
            return;
        }
        this.loadingMore = true;
        const requestId = ++this.requestSeq;
        try {
            const [{ commits, hasMore }, unpushedHashes] = await Promise.all([
                this.readPage(this.offset),
                startAsync(() => this.gitOps.getUnpushedCommitHashes()),
            ]);
            if (requestId === this.requestSeq) {
                this.offset += commits.length;
                this.addCommitCheckHashScope(commits, unpushedHashes);
                this.postToWebview({
                    type: "loadCommits",
                    commits,
                    hasMore,
                    append: true,
                    unpushedHashes,
                });
            }
        } catch (err) {
            if (requestId === this.requestSeq) {
                const message = getErrorMessage(err);
                vscode.window.showErrorMessage(
                    vscode.l10n.t("Git log error: {message}", { message }),
                );
                this.postToWebview({ type: "loadError", message, append: true });
            }
        } finally {
            if (requestId === this.requestSeq) {
                this.loadingMore = false;
            }
        }
    }

    /** Reads the page at `offset`: the compared commits while comparing, else the filtered log. */
    private readPage(offset: number): Promise<{ commits: Commit[]; hasMore: boolean }> {
        return this.compare.readPage(
            offset,
            this.PAGE_SIZE,
            this.filterText,
            () =>
                this.logFilters.readLog(
                    this.PAGE_SIZE,
                    historyFilterRevision(this.branches, this.currentBranch),
                    this.filterText || undefined,
                    offset,
                ),
            this.logFilters.query(),
        );
    }

    /**
     * Stores the current text filter, invalidates viewport demand, and reloads page one.
     */
    private async filterByText(text: string): Promise<void> {
        this.commitCheckDemandSeq += 1;
        this.filterText = text;
        await this.loadInitial();
    }

    /**
     * Posts a validated rebase-dialog request only to this graph provider's webview instance.
     *
     * Returns whether a live webview existed to receive it, so a caller that already registered a
     * one-shot request can retract it instead of leaving the user with neither a dialog nor an error.
     */
    showRebaseDialog(message: Extract<CommitGraphInbound, { type: "showRebaseDialog" }>): boolean {
        if (!this.view) return false;
        this.postToWebview(message);
        return true;
    }

    /**
     * True only while a card-capable graph view is on screen.
     *
     * The bundle check is not defensive nicety: the sidebar registration renders
     * `NativeCommitGraph`, which has no card and ignores `showReviewPrompt` entirely. A host
     * that cannot answer would leave `showReviewPrompt` pending forever, stalling the prompt
     * queue and suppressing the notification fallback — silence with no way to diagnose it.
     */
    canShowReviewPrompt(): boolean {
        return this.view?.visible === true && this.rendersReviewPrompt;
    }

    /**
     * Opens the centered review card and resolves with the user's answer.
     *
     * A second request replaces the first, which is settled as unanswered rather than left
     * pending: the caller awaits this promise, and an abandoned one would stall its queue.
     */
    showReviewPrompt(): Promise<ReviewPromptResult | undefined> {
        if (!this.canShowReviewPrompt()) return Promise.resolve(undefined);
        this.settleReviewPrompt(undefined);
        const requestId = `review-${++this.reviewPromptSeq}`;
        return new Promise<ReviewPromptResult | undefined>((resolve) => {
            this.pendingReviewPrompt = { requestId, settle: resolve };
            this.postToWebview({ type: "showReviewPrompt", requestId });
        });
    }

    /** Resolves the outstanding card exactly once; later calls for the same request are inert. */
    private settleReviewPrompt(result: ReviewPromptResult | undefined): void {
        const pending = this.pendingReviewPrompt;
        if (!pending) return;
        this.pendingReviewPrompt = undefined;
        pending.settle(result);
    }

    /**
     * Accepts a card answer only from the request this provider currently has open.
     *
     * The decision is terminal and unrepeatable, so a replayed or forged message from a stale
     * webview must not be able to record one.
     */
    private handleReviewPromptResult(
        msg: Extract<CommitGraphOutbound, { type: "reviewPromptResult" }>,
    ): void {
        const pending = this.pendingReviewPrompt;
        if (!pending || pending.requestId !== msg.requestId) return;
        const valid =
            REVIEW_PROMPT_DECISION_VALUES.includes(msg.decision) &&
            (msg.open === undefined || REVIEW_PROMPT_TARGET_VALUES.includes(msg.open));
        // Settle before rejecting the payload: the caller is awaiting this promise, so a
        // throw that left it pending would stall the prompt queue for the session.
        this.settleReviewPrompt(valid ? { decision: msg.decision, open: msg.open } : undefined);
        if (!valid) throw new Error("Unsupported review prompt answer.");
    }

    /**
     * A missing view is deliberately silent -- a closed graph is an ordinary state, not a fault.
     * A message the view refuses or rejects is not; see {@link postWebviewMessage}.
     */
    private postToWebview(msg: CommitGraphInbound): void {
        const view = this.view;
        if (!view) return;
        postWebviewMessage(view.webview, msg, "Commit graph");
    }

    /**
     * Fetches one permitted snapshot and posts it only while this viewport demand remains current.
     *
     * @param hash - Checked commit hash within the active graph data.
     * @param generation - Viewport demand generation that owns the reply.
     * @param force - Whether this webview request must bypass fresh cache layers.
     */
    private async sendCommitChecks(
        hash: string,
        generation: number,
        force: boolean,
    ): Promise<void> {
        if (generation !== this.commitCheckDemandSeq) return;
        // react-doctor-disable-next-line react-doctor/async-defer-await
        const snapshot = await this.commitChecks.getChecks(hash, { force });
        if (generation !== this.commitCheckDemandSeq) return;
        this.postToWebview({ type: "setCommitChecks", snapshot });
    }

    /**
     * Replaces prior viewport demand and fans its validated hashes out with bounded concurrency.
     *
     * A later viewport still cancels hashes that have not started; hashes already in flight are
     * left to settle because {@link sendCommitChecks} and {@link sendCommitChecksIfCheckable}
     * gate their own webview posts on the current demand generation. The shared coordinator gate
     * continues to coalesce work across independent view surfaces.
     *
     * A forced request joins the current generation instead of opening a new one. Force means "a
     * retry for hashes already on screen" — the webview's ladder re-requests only the subset whose
     * snapshots have come due — so opening a generation would cancel every hash the retry omits,
     * and nothing would ask for them again: the webview re-posts its viewport only when the hash
     * list or visibility changes, and its retry scheduler skips entries still marked loading.
     */
    private async sendVisibleCommitChecksRequest(
        msg: Extract<CommitGraphOutbound, { type: "requestVisibleCommitChecks" }>,
    ): Promise<void> {
        const generation =
            msg.force === true ? this.commitCheckDemandSeq : ++this.commitCheckDemandSeq;
        const hashes = this.assertVisibleCommitCheckHashes(msg);
        await runBoundedFanout(
            hashes,
            COMMIT_CHECK_FANOUT_LIMIT,
            () => generation === this.commitCheckDemandSeq,
            (hash) => this.sendCommitChecksIfCheckable(hash, generation, msg.force === true),
        );
    }

    /**
     * Enforces loaded and pushed-commit scope before fetching or posting a visible badge.
     * Synthetic `none` snapshots obey the same demand generation as provider-backed snapshots.
     */
    private async sendCommitChecksIfCheckable(
        hash: string,
        generation: number,
        force: boolean,
    ): Promise<void> {
        if (!this.constrainCommitCheckHashes) {
            await this.sendCommitChecks(hash, generation, force);
            return;
        }
        if (!this.loadedCommitHashes.has(hash)) return;
        if (!this.checkableCommitHashes.has(hash)) {
            if (generation !== this.commitCheckDemandSeq) return;
            this.postToWebview({
                type: "setCommitChecks",
                snapshot: { hash, state: "none", summary: summaryForState("none"), items: [] },
            });
            return;
        }
        await this.sendCommitChecks(hash, generation, force);
    }

    /** Replaces first-page hash scope and invalidates demand tied to the previous graph result. */
    private replaceCommitCheckHashScope(commits: Commit[], unpushedHashes: string[]): void {
        this.commitCheckDemandSeq += 1;
        this.loadedCommitHashes = new Map();
        this.checkableCommitHashes = new Set();
        this.constrainCommitCheckHashes = true;
        this.addCommitCheckHashScope(commits, unpushedHashes);
    }

    /**
     * Extends pagination scope without invalidating active viewport demand.
     * Commits newly identified as unpushed become non-checkable.
     */
    private addCommitCheckHashScope(commits: Commit[], unpushedHashes: string[]): void {
        const unpushed = new Set(unpushedHashes);
        this.constrainCommitCheckHashes = true;
        for (const commit of commits) {
            this.loadedCommitHashes.set(commit.hash, commit.parentHashes);
            if (unpushed.has(commit.hash)) {
                this.checkableCommitHashes.delete(commit.hash);
            } else {
                this.checkableCommitHashes.add(commit.hash);
            }
        }
    }

    /** Clears repository hash scope and invalidates any in-flight viewport demand. */
    private clearCommitCheckHashScope(): void {
        this.commitCheckDemandSeq += 1;
        this.loadedCommitHashes.clear();
        this.checkableCommitHashes.clear();
        this.constrainCommitCheckHashes = true;
    }

    /** Validates, bounds, and deduplicates untrusted visible hashes from the webview boundary. */
    private assertVisibleCommitCheckHashes(
        msg: Extract<CommitGraphOutbound, { type: "requestVisibleCommitChecks" }>,
    ): string[] {
        if (!Array.isArray(msg.hashes)) throw new Error("Expected commit-check hashes array.");
        if (msg.hashes.length > CommitGraphViewProvider.MAX_VISIBLE_COMMIT_CHECKS) {
            throw new Error("Too many visible commit-check hashes.");
        }
        return Array.from(new Set(msg.hashes.map((hash) => this.assertGitHash(hash, "hashes"))));
    }

    private async openExternalHttpUrl(rawUrl: string): Promise<void> {
        const uri = vscode.Uri.parse(rawUrl);
        if (uri.scheme !== "https" && uri.scheme !== "http") {
            throw new Error("Unsupported commit check URL.");
        }
        await vscode.env.openExternal(uri);
    }

    /** Answers a commit click; one on rows another repository is replacing tells nothing (#605). */
    private handleSelectCommit(msg: Record<string, unknown>): void {
        if (msg.repositoryRoot !== this.rowsRepoKey()) return;
        const { hash, selection } = readSelectCommitRequest(msg);
        if (selection) {
            this._onCommitChangesRequested.fire({ kind: "selection", hash, hashes: selection });
        } else {
            this._onCommitSelected.fire(hash);
        }
    }

    /**
     * Validates branch selections received from bulk webview actions before command dispatch.
     *
     * Names and row kinds are resolved through the latest host-owned branch snapshot so webviews cannot
     * forge remote metadata or smuggle path traversal/options into repository commands.
     */
    private assertBranchSelection(msg: { branches?: unknown; branchNames?: unknown }): Branch[] {
        const field = Array.isArray(msg.branches) ? "branches" : "branchNames";
        const selections = Array.isArray(msg.branches)
            ? msg.branches.map((item, index) => readBranchSelection(item, `branches[${index}]`))
            : this.assertBranchNames(msg.branchNames, "branchNames").map((name) => ({ name }));
        if (selections.length === 0) {
            throw new Error(`Expected at least one branch for '${field}'.`);
        }
        const { selected, missing } = resolveBranchSelections(this.branches, selections);
        if (missing.length > 0) {
            throw new Error(`Unknown branch name(s) for '${field}': ${missing.join(", ")}`);
        }
        return selected;
    }

    private assertBranchNames(value: unknown, field: string): string[] {
        if (!Array.isArray(value)) {
            throw new Error(`Expected string array for '${field}'.`);
        }
        const names = value.map((item, index) => this.assertString(item, `${field}[${index}]`));
        if (names.length === 0) {
            throw new Error(`Expected at least one branch name for '${field}'.`);
        }
        for (const name of names) {
            assertValidBranchName(name);
        }
        return names;
    }

    /**
     * Validates a scalar webview field before it is used by Git or VS Code commands.
     */
    private assertString(value: unknown, field: string): string {
        if (typeof value !== "string") {
            throw new Error(`Expected string for '${field}', got ${typeof value}`);
        }
        return value;
    }

    private assertNullableString(value: unknown, field: string): string | null {
        if (value === null) return null;
        return this.assertString(value, field);
    }

    /** Validates only the dialog transport envelope, leaving entry content to the host handler. */
    private assertRebaseSubmissionEntries(value: unknown): RebaseSubmissionEntry[] {
        if (!Array.isArray(value)) throw new Error("Expected array for 'entries'.");
        return value as RebaseSubmissionEntry[];
    }

    /** Rejects an empty host-issued dialog request ID without normalizing webview input. */
    private assertNonEmptyString(value: unknown, field: string): string {
        const string = this.assertString(value, field);
        if (string.length === 0) throw new Error(`Expected non-empty string for '${field}'.`);
        return string;
    }

    /**
     * Normalizes and validates a webview-provided commit hash before firing host events.
     */
    private assertGitHash(value: unknown, field: string): string {
        const hash = this.assertString(value, field).trim();
        if (!isValidGitHash(hash)) {
            throw new Error(`Invalid git hash for '${field}'.`);
        }
        return hash;
    }

    /**
     * Publishes the current commit detail cache, including the latest available theme metadata.
     *
     * A missing selection is represented by a `clearCommitDetail` message so the webview never
     * has to infer cleared state from absent payloads.
     */
    private postCommitDetailState(): void {
        const { folderIcons, iconFonts } = this.iconTheme.getThemeData();
        if (this.selectedCommitDetail) {
            const payload: CommitGraphInbound = {
                type: "setCommitDetail",
                detail: this.selectedCommitDetail,
                folderIcon: folderIcons.folderIcon,
                folderExpandedIcon: folderIcons.folderExpandedIcon,
                folderIconsByName: this.folderIconsByName,
                iconFonts,
                ciRepoKey: this.rowsRepoKey(),
            };
            const serialized = serializeWebviewPayload(payload);
            if (isRedundantPost(serialized, this.lastPostedPayload)) return;
            // Recorded only after the post is handed over, so a payload that was never sent
            // cannot suppress the next identical one.
            this.postToWebview(payload);
            this.lastPostedPayload = serialized;
            return;
        }
        this.lastPostedPayload = undefined;
        const ciRepoKey = this.options.ciRepoKey?.();
        this.postToWebview({
            type: "clearCommitDetail",
            ...(this.commitDetailLoading && { loading: true }),
            ...(ciRepoKey !== undefined && { ciRepoKey }),
        });
    }

    /**
     * Decorates commit files with icon theme data and stores the result if still current.
     */
    private async decorateAndStoreCommitDetail(
        detail: CommitDetail,
        requestId: number,
    ): Promise<void> {
        if (requestId !== this.commitDetailSeq) return;
        const decorated = await this.iconTheme.decorateCommitDetailWithFolderIcons(detail);
        if (requestId === this.commitDetailSeq) {
            this.selectedCommitDetail = decorated.detail;
            this.folderIconsByName = decorated.folderIconsByName;
            this.postCommitDetailState();
        }
    }

    /**
     * Builds the commit graph shell HTML with script/resource URIs scoped to this webview.
     */
    private getHtml(webview: vscode.Webview): string {
        return buildWebviewShellHtml({
            extensionUri: this.extensionUri,
            webview,
            scriptFile: this.scriptFile,
            title: this.options.title ?? "Commit Graph",
            backgroundVar: "var(--vscode-editor-background)",
        });
    }

    /**
     * Mirrors the active repository name into the VS Code-owned view header suffix.
     */
    private applyRepositoryDescription(): void {
        if (!this.view) return;
        this.view.description =
            this.options.showRepositoryLabel && this.repositoryLabel
                ? `(${this.repositoryLabel})`
                : undefined;
    }

    /**
     * Invalidates commit-check demand and releases resources owned by the graph provider.
     */
    dispose(): void {
        this.commitCheckDemandSeq += 1;
        this.requestSeq += 1;
        this.compare.stopReads();
        this.tags.stopReads();
        this.ciDetailLoops.dispose();
        this.ciBisectRuns.dispose();
        this.iconTheme.dispose();
        this.disposeThemeChangeDisposables();
        this._onCommitSelected.dispose();
        this._onBranchFilterChanged.dispose();
        this._onBranchAction.dispose();
        this._onDeleteBranches.dispose();
        this._onTagAction.dispose();
        this._onWorktreeAction.dispose();
        this._onCommitAction.dispose();
        this._onRebaseDialogSubmit.dispose();
        this._onRebaseDialogCancel.dispose();
        this._onOpenCommitFileDiff.dispose();
        this._onCommitChangesRequested.dispose();
        this.fileStats.keepFor(undefined);
        this._onOpenCommitInChecks.dispose();
        this._onFindCiBreakInChecks.dispose();
    }

    /**
     * Runs a theme refresh without letting listener-triggered failures escape VS Code callbacks.
     */
    private refreshThemeDataWithErrorHandling(): void {
        this.refreshThemeData().catch((err) => {
            const message = getErrorMessage(err);
            vscode.window.showErrorMessage(
                vscode.l10n.t("Commit graph error: {message}", { message }),
            );
            this.postToWebview({ type: "error", message });
        });
    }

    /**
     * Refreshes icon theme data and re-sends branch, compared file and commit detail decorations.
     */
    private async refreshThemeData(): Promise<void> {
        await this.iconTheme.initIconThemeData();
        await this.sendBranches();
        await this.compare.iconThemeChanged();
        const selectedCommitDetail = this.selectedCommitDetail;
        if (selectedCommitDetail) {
            const requestId = ++this.commitDetailSeq;
            await this.decorateAndStoreCommitDetail(selectedCommitDetail, requestId);
        } else {
            this.postCommitDetailState();
        }
    }

    private registerThemeChangeListeners(): void {
        this.themeChangeDisposables.push(
            ...registerThemeChangeListeners(() => this.refreshThemeDataWithErrorHandling()),
        );
    }

    private disposeThemeChangeDisposables(): void {
        disposeAll(this.themeChangeDisposables);
    }
}
