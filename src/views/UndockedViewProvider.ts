import { ChangelistStore } from "../changes/changelistStore";
import { WorkingFileStatsLoader } from "./workingFileStatsLoader";
import { IgnoredFilesLoader } from "./ignoredFilesLoader";
import { openIgnoredPath } from "../commands/ignoreCommands";
import { mergeWorkingFileStats } from "../webviews/protocol/workingFileStats";
import {
    attachAfterChangelistLoad,
    changelistDraftBridge,
    saveAggregateDraft,
    readAggregateDraft,
} from "./changelistDraftBridge";
// Manages a vscode.WebviewPanel (editor tab) that combines the commit graph
// and commit panel into a single unified view. Used when the user enables
// intelligit.undockableWindow to allow dragging to a second monitor.
import * as vscode from "vscode";
import { ChangeWorkflowHost, isChangeWorkflowCommand } from "./ChangeWorkflowHost";
import { captureWebview } from "../e2e/webviewCapture";
import type { GitExecutor } from "../git/executor";
import { GitOps } from "../git/operations";
import {
    historyFilterRevision,
    isBranchHistoryFilter,
    resolveBranchSelections,
} from "../git/branchRefs";
import {
    type CommitMessageGenerationHost,
    CommitMessageGenerationCoordinator,
} from "../ai/commitMessageGenerationCoordinator";
import { showCommitMessageGenerationNotification } from "../ai/commitMessageGenerationNotifications";
import type { ShelfService } from "../services/shelfService";
import { openRevisionRangeFileDiff } from "../services/diffService";
import type { ShelfEntry, ShelfHealthWarning } from "../webviews/protocol/commitPanelMessages";
import { IconThemeService } from "./shared/IconThemeService";
import { isRedundantPost, serializeWebviewPayload } from "./shared/postedPayload";
import { operationSnapshotForRepository } from "./commitPanelOperationSnapshot";
import { registerThemeChangeListeners, disposeAll } from "./shared/themeListeners";
import { buildWebviewShellHtml } from "./webviewHtml";
import { runBoundedFanout, COMMIT_CHECK_FANOUT_LIMIT } from "./commitCheckFanout";
import {
    answerCommitCiDetailRequest,
    CommitCiDetailLoops,
    openCommitChecksSettings,
    type CommitCiDetailSource,
} from "./ciDetailHandler";
import { answerCiLogMessage } from "./ciLogHandler";
import { answerCiActionMessage, ciActionAccess, type CiActionOptions } from "./ciActionHandler";
import { answerCiHistoryRequest } from "./ciHistoryHandler";
import { answerCancelCiBisect, answerStartCiBisect } from "./ciBisectHandler";
import {
    answerChangedSinceGreenRequest,
    answerOpenCiRangeDiff,
    CiRangeDiffGrant,
} from "./ciChangedSinceGreenHandler";
import { answerOpenCiAnnotation } from "./ciAnnotationHandler";
import type { CiAnnotationsAccess } from "../services/commitChecks/ciDiagnostics";
import { decorateShelfFiles, shelfFilePaths } from "./shelfIconDecoration";
import { getErrorMessage } from "../utils/errors";
import { postWebviewMessage } from "./webviewDelivery";
import { assertValidBranchName } from "../utils/gitRefs";
import { isCommitAction, isWorktreeAction } from "../webviews/protocol/commitGraphTypes";
import type {
    Branch,
    Commit,
    CommitDetail,
    GitWorktree,
    StashEntry,
    ThemeFolderIconMap,
    WorkingFile,
} from "../types";
import type {
    BranchActionRequest,
    CommitAction,
    WorktreeAction,
} from "../webviews/protocol/commitGraphTypes";
import type { RebaseSubmissionEntry } from "../git/interactiveRebase/types";
import type {
    RepositoryViewIdentity,
    UnifiedOutbound,
    UnifiedInbound,
} from "../webviews/protocol/undockedMessages";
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
import type { CiGenerations } from "../services/commitChecks/ciGenerations";
import type { CiLogMemoryStore } from "../services/commitChecks/ciLogMemoryStore";
import type { CiTrace } from "../services/commitChecks/ciTrace";
import { GitHubProvider } from "../services/commitChecks/githubProvider";
import { GitLabProvider } from "../services/commitChecks/gitlabProvider";
import { BitbucketCloudProvider } from "../services/commitChecks/bitbucketCloudProvider";
import { BitbucketServerProvider } from "../services/commitChecks/bitbucketServerProvider";
import { httpGetJson } from "../services/commitChecks/http";
import type { CredentialStore } from "../services/commitChecks/credentialStore";
import type { CommitChecksProvider, HostMap } from "../services/commitChecks/types";
import {
    assertGitHash,
    assertNullableString,
    assertNumber,
    assertRepoPathArray,
    assertRowRepository,
    assertShelfId,
    assertString,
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
import type { CommitChangesRequest } from "../git/commitChanges";
import { CommitFileStatsReads } from "./commitFileStats";
import {
    commitAndPushFromPanel,
    commitOnlyFromPanel,
    commitSelectedFromPanel,
    executeShelfMutationRequest,
    executeStashFileMutationRequest,
    executeStashMutationRequest,
    openShelfConflictEditorFromMessage,
    rollbackFromPanel,
    runGitOperationFromPanel,
    stashMutationFromPanel,
    stashMutationFromUnstashMessage,
    stashSaveFromPanel,
    shelfReadFromMessage,
    type StashMutation,
} from "./commitPanelActions";
import {
    deleteFileFromPanel,
    openFileFromPanel,
    publishBranchFromPanel,
    selectStashFromPanel,
    showDiffFromPanel,
    showStashDiffFromPanel,
    stageFilesFromPanel,
    unstageFilesFromPanel,
} from "./panelFileActions";
import { abortMergeWithConfirmation } from "./mergeAbort";
import { ShelfConflictEditorPanel } from "./ShelfConflictEditorPanel";
import { CommitCompareController } from "./commitCompareSession";
import { BranchTagListController } from "./branchTagList";
import type { TagActionRequest } from "../webviews/protocol/tags";
import { CommitLogFilterController } from "./commitLogFilters";
import { startAsync } from "../utils/concurrency";
import {
    NativeCommitInputBridge,
    type NativeCommitInputBridgeOptions,
} from "./nativeCommitInputBridge";
interface PersistedColumnWidths {
    repositoryWidth: number;
    branchWidth: number;
    graphWidth: number;
    infoWidth: number;
    commitPanelWidth: number;
}

const DEFAULT_REPOSITORY_COLUMN_WIDTH = 168;

interface UndockedRepositoryData {
    branches: Branch[];
    worktrees?: GitWorktree[];
}

interface UndockedViewProviderOptions {
    executor?: Pick<GitExecutor, "setRoot">;
    repositories?: RepositoryViewIdentity[];
    selectedRepositoryRoot?: string;
    loadRepositoryData?: (root: string) => Promise<UndockedRepositoryData>;
    onSelectedRepositoryRootChanged?: (root: string) => Promise<void> | void;
    shelfServiceForRepository?: (root: string) => ShelfService | undefined;
    /** Activation-time default for removing successfully applied entries after unshelve. */
    shelfRemoveOnUnshelve?: boolean;
    commitChecksService?: CommitChecksService;
    commitCiDetailService?: CommitCiDetailService;
    ciGenerations?: CiGenerations;
    ciTrace?: CiTrace;
    ciFixture?: CommitChecksCoordinatorOptions["fixture"];
    /** The window's CI log store; absent = the Checks tab gets no log. */
    ciLogStore?: CiLogMemoryStore;
    /** The window's action fences and write-token help; absent = no CI write actions. */
    ciActions?: CiActionOptions;
    /** HEAD's CI annotations; absent = the Checks tab lists none. */
    ciAnnotations?: CiAnnotationsAccess;
    commitChecksProviders?: readonly CommitChecksProvider[];
    /** Shared activation-owned coordinator; undocked providers never construct their own. */
    commitMessageGenerationCoordinator?: CommitMessageGenerationCoordinator;
    nativeCommitInputBridgeFactory?: (
        options: NativeCommitInputBridgeOptions,
    ) => Pick<
        NativeCommitInputBridge,
        "attach" | "detach" | "setFromPanel" | "setVisible" | "dispose"
    >;
}

/**
 * Reads persisted undocked column widths while tolerating older payload shapes.
 *
 * Older workspaces may not contain `graphWidth` or `repositoryWidth`; compatible
 * fallbacks preserve the former four widths without rejecting the whole layout.
 * Non-finite or incomplete payloads are rejected so stale memento data cannot
 * push invalid layout sizes into the webview.
 */
function migratePersistedColumnWidths(value: unknown): PersistedColumnWidths | undefined {
    if (!value || typeof value !== "object") return undefined;
    const saved = value as Record<string, unknown>;
    const repositoryWidth = saved.repositoryWidth;
    const branchWidth = saved.branchWidth;
    const graphWidth = saved.graphWidth;
    const infoWidth = saved.infoWidth;
    const commitPanelWidth = saved.commitPanelWidth;
    if (
        typeof branchWidth !== "number" ||
        !Number.isFinite(branchWidth) ||
        typeof infoWidth !== "number" ||
        !Number.isFinite(infoWidth) ||
        typeof commitPanelWidth !== "number" ||
        !Number.isFinite(commitPanelWidth)
    ) {
        return undefined;
    }
    return {
        repositoryWidth:
            typeof repositoryWidth === "number" && Number.isFinite(repositoryWidth)
                ? repositoryWidth
                : DEFAULT_REPOSITORY_COLUMN_WIDTH,
        branchWidth,
        graphWidth:
            typeof graphWidth === "number" && Number.isFinite(graphWidth) ? graphWidth : infoWidth,
        infoWidth,
        commitPanelWidth,
    };
}

/**
 * Owns the undocked IntelliGit webview panel that combines graph, commit info, and Changes UI.
 *
 * The provider mirrors sidebar commit graph and commit-panel behavior for one active repository,
 * including pagination, branch filters, commit details, stashes, drafts, and persisted column
 * widths. Webview messages are validated before Git operations or file actions run, and all
 * script/resources are loaded from the extension `dist` directory.
 */
export class UndockedViewProvider {
    private readonly changeWorkflows = new Map<string, ChangeWorkflowHost>();
    public static readonly viewType = "intelligit.undocked";
    private static readonly MAX_VISIBLE_COMMIT_CHECKS = 200;
    private panel?: vscode.WebviewPanel;
    private readonly gitOps: GitOps;
    private readonly executor?: Pick<GitExecutor, "setRoot">;
    private readonly loadRepositoryData?: (root: string) => Promise<UndockedRepositoryData>;
    private readonly onSelectedRepositoryRootChanged?: (root: string) => Promise<void> | void;
    private readonly shelfServiceForRepository?: (root: string) => ShelfService | undefined;
    private readonly shelfRemoveOnUnshelve: boolean;
    private readonly commitMessageGenerationCoordinator?: CommitMessageGenerationCoordinator;
    private readonly nativeCommitInputBridge: Pick<
        NativeCommitInputBridge,
        "attach" | "detach" | "setFromPanel" | "setVisible" | "dispose"
    >;
    private bridgedRoots = new Set<string>();
    private shelfService?: ShelfService;
    private readonly shelfRewriteSubscriptions = new Map<ShelfService, () => void>();
    private readonly iconTheme: IconThemeService;
    /** For file paths only: `fsPath` writes a Windows drive letter small, unlike the selected root. */
    private repoRootUri: vscode.Uri;
    private repositoryLabel = "";
    private repositories: RepositoryViewIdentity[] = [];
    private selectedRepositoryRoot: string;
    // Graph-side state
    private currentBranch: string | null = null;
    private filterText = "";
    private offset = 0;
    private loadingMore = false;
    private requestSeq = 0;
    private repositorySwitchSeq = 0;
    /**
     * Sent as `repositorySwitch`: raised by each switch and when a removed root returns, so an
     * open Ignored Files group asks again. Unlike `repositorySwitchSeq` it cuts off no work.
     */
    private ignoredFilesAskSeq = 0;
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
        iconTheme: () => this.iconTheme,
    });
    /** The branch tree's Tags section, read only while the webview has it open. */
    private readonly tags = new BranchTagListController({
        git: () => this.gitOps,
        post: (message) => this.postToWebview(message),
        repoKey: () => this.selectedRepositoryRoot,
    });
    /** The User, Date and Paths filters, which this tab keeps like its branch filter. */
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
    private selectedCommitDetail: CommitDetail | null = null;
    private commitDetailLoading = false;
    private readonly commitChecks: CommitChecksCoordinator;
    private readonly ciGenerations?: CiGenerations;
    private readonly ciLogStore?: CiLogMemoryStore;
    private readonly ciActions?: CiActionOptions;
    private readonly ciAnnotations?: CiAnnotationsAccess;
    private commitChecksGeneration = 0;
    private commitCheckDemandSeq = 0;
    private readonly ciDetailLoops = new CommitCiDetailLoops();
    private readonly ciBisectRuns = new CommitCiDetailLoops();
    private readonly rangeDiffGrant = new CiRangeDiffGrant();
    /** Loaded commit hashes with their parents, which a bisect's first-parent walk trusts. */
    private loadedCommitHashes = new Map<string, readonly string[]>();
    private checkableCommitHashes = new Set<string>();
    private constrainCommitCheckHashes = false;
    private folderIconsByName: ThemeFolderIconMap = {};
    private branchFolderIconsByName: ThemeFolderIconMap = {};
    private commitDetailSeq = 0;
    private readonly fileStats = new WorkingFileStatsLoader();
    /** Reads ignored paths only while the selected repository's Ignored Files group is expanded. */
    private readonly ignoredFiles = new IgnoredFilesLoader();
    /** Serialized form of the last `setCommitDetail` payload actually posted to the CURRENT
     * panel webview -- see `shared/postedPayload.ts`. Reset to `undefined` whenever a fresh panel
     * is created (`open()`'s create-panel branch, never its `reveal()` fast path) or the
     * commit-detail cache is cleared, so a redundant-looking repost after either is never wrongly
     * suppressed. */
    private lastPostedPayload: string | undefined;
    /** Advances on every `ready`; a reload keeps this panel, so a reply is told apart by it. */
    private webviewGeneration = 0;
    private themeChangeDisposables: vscode.Disposable[] = [];
    // Commit-panel state
    private files: WorkingFile[] = [];
    /** The changelist store's epoch from before `files` were read. */
    private filesEpoch = 0;
    private stashes: StashEntry[] = [];
    private selectedStashIndex: number | null = null;
    private stashFiles: WorkingFile[] = [];
    private shelves: ShelfEntry[] = [];
    private catalogGeneration = 0;
    private selectedShelfId: string | null = null;
    private lastFileCount = 0;
    // Event emitters
    private readonly _onCommitSelected = new vscode.EventEmitter<string>();
    readonly onCommitSelected = this._onCommitSelected.event;
    private readonly _onBranchAction = new vscode.EventEmitter<BranchActionRequest>();
    readonly onBranchAction = this._onBranchAction.event;

    private readonly _onDeleteBranches = new vscode.EventEmitter<Branch[]>();
    readonly onDeleteBranches = this._onDeleteBranches.event;
    private readonly _onTagAction = new vscode.EventEmitter<TagActionRequest>();
    readonly onTagAction = this._onTagAction.event;
    private readonly _onWorktreeAction = new vscode.EventEmitter<{
        action: WorktreeAction;
        path: string;
        repositoryRoot: string;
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
    /** Emits an interactive-rebase continue/abort request scoped to the active repository. */
    private readonly _onRebaseControl = new vscode.EventEmitter<{
        action: "continue" | "abort";
        repositoryRoot: string;
    }>();
    readonly onRebaseControl = this._onRebaseControl.event;
    private readonly _onOpenCommitFileDiff = new vscode.EventEmitter<CommitFileDiffRequest>();
    readonly onOpenCommitFileDiff = this._onOpenCommitFileDiff.event;
    /** Compare Versions, "Changes to Parents" and a selection of several rows. */
    private readonly _onCommitChangesRequested = new vscode.EventEmitter<CommitChangesRequest>();
    readonly onCommitChangesRequested = this._onCommitChangesRequested.event;
    private readonly commitFileStats = new CommitFileStatsReads();
    private readonly _onDidChangeFileCount = new vscode.EventEmitter<number>();
    readonly onDidChangeFileCount = this._onDidChangeFileCount.event;
    private readonly _onDidChangeWorkingTree = new vscode.EventEmitter<void>();
    readonly onDidChangeWorkingTree = this._onDidChangeWorkingTree.event;
    private readonly _onDockRequested = new vscode.EventEmitter<void>();
    readonly onDockRequested = this._onDockRequested.event;
    private readonly _onDidDispose = new vscode.EventEmitter<void>();
    readonly onDidDispose = this._onDidDispose.event;
    /** Stable host identity scopes shared-generation cancellation to this provider lifetime. */
    private readonly commitMessageGenerationHost: CommitMessageGenerationHost = {
        emit: (event) => {
            this.postToWebview({ type: "commitMessageGeneration", ...event });
            if (event.kind === "error" && event.errorKind) {
                void showCommitMessageGenerationNotification(event.errorKind).catch(
                    (error: unknown) => {
                        console.error(
                            "[IntelliGit] Commit-message generation notification failed:",
                            error,
                        );
                    },
                );
            }
        },
    };
    private static readonly COMMIT_DRAFT_KEY_PREFIX = "commitDraft:";
    private static readonly COLUMN_WIDTHS_KEY = "intelligit.undockedColumnWidths";
    /**
     * Creates the retained undocked panel controller for one active repository.
     *
     * The repository URI scopes file actions, commit drafts, and refresh assumptions, while the
     * optional memento stores layout and draft state that outlives individual webview panels.
     */
    constructor(
        private readonly extensionUri: vscode.Uri,
        gitOps: GitOps,
        repoRootUri: vscode.Uri,
        credentialStore: CredentialStore,
        private readonly workspaceState?: vscode.Memento,
        hostMap: HostMap = {},
        private readonly commitChecksSettings?: CommitChecksSettings,
        options: UndockedViewProviderOptions = {},
        private readonly interactiveRebaseStorageRoot?: string,
    ) {
        this.gitOps = gitOps;
        this.executor = options.executor;
        this.loadRepositoryData = options.loadRepositoryData;
        this.onSelectedRepositoryRootChanged = options.onSelectedRepositoryRootChanged;
        this.shelfServiceForRepository = options.shelfServiceForRepository;
        this.shelfRemoveOnUnshelve = options.shelfRemoveOnUnshelve ?? true;
        this.commitMessageGenerationCoordinator = options.commitMessageGenerationCoordinator;
        this.repositories =
            options.repositories && options.repositories.length > 0
                ? options.repositories
                : [this.repositoryFromRoot(repoRootUri.fsPath)];
        this.selectedRepositoryRoot =
            this.findRepository(options.selectedRepositoryRoot ?? repoRootUri.fsPath)?.root ??
            this.findRepository(repoRootUri.fsPath)?.root ??
            this.repositories[0]?.root ??
            repoRootUri.fsPath;
        this.repoRootUri = vscode.Uri.file(this.selectedRepositoryRoot);
        this.shelfService = this.shelfServiceForRepository?.(this.selectedRepositoryRoot);
        this.subscribeToShelfRewrites(this.shelfService);
        this.executor?.setRoot(this.selectedRepositoryRoot);
        this.iconTheme = new IconThemeService(this.extensionUri);
        this.nativeCommitInputBridge = (
            options.nativeCommitInputBridgeFactory ??
            ((bridgeOptions) => new NativeCommitInputBridge(bridgeOptions))
        )({
            ...changelistDraftBridge(this.workspaceState, (root, message) => {
                this.postToWebview({
                    type: "restoreCommitDraft",
                    repositoryRoot: root,
                    message,
                });
            }),
        });
        this.ciGenerations = options.ciGenerations;
        this.ciLogStore = options.ciLogStore;
        this.ciActions = options.ciActions;
        this.ciAnnotations = options.ciAnnotations;
        this.commitChecks = new CommitChecksCoordinator(
            this.gitOps,
            options.commitChecksProviders ?? [
                new GitHubProvider(httpGetJson, commitChecksSettings?.ciCdPattern),
                new GitLabProvider(httpGetJson, credentialStore, commitChecksSettings?.ciCdPattern),
                new BitbucketCloudProvider(httpGetJson, credentialStore),
                new BitbucketServerProvider(httpGetJson, credentialStore),
            ],
            hostMap,
            {
                enabled: commitChecksSettings?.enabled,
                providerEnabled: commitChecksSettings?.providers,
                ttlMs: DEFAULT_COMMIT_CHECKS_TTL_MS,
                service: options.commitChecksService,
                detailService: options.commitCiDetailService,
                generations: options.ciGenerations,
                trace: options.ciTrace,
                fixture: options.ciFixture,
                settingsFingerprint: commitChecksSettingsFingerprint(commitChecksSettings),
            },
        );
        this.syncBridgeRoots();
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
        this.commitChecksGeneration += 1;
        this.commitChecks.clear();
        this.postToWebview({ type: "commitCiDetailInvalidated" });
    }

    /** What the panel's Checks tab messages are answered with. */
    private ciDetailSource(): CommitCiDetailSource {
        const store = this.ciLogStore;
        const ciActions = this.ciActions;
        return {
            repoKey: () => this.selectedRepositoryRoot,
            generations: this.ciGenerations,
            getDetail: (hash, options, ctx, onScanUpdate) =>
                this.commitChecks.getDetail(hash, options, ctx, onScanUpdate),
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
            ...(ciActions && { actions: ciActionAccess(this.commitChecks, ciActions) }),
            ...(this.ciAnnotations && { annotations: this.ciAnnotations }),
            bisect: { source: this.commitChecks, loaded: () => this.loadedCommits() },
        };
    }

    /** The commits the panel's Git Log has loaded, with their parents. */
    private loadedCommits(): { hash: string; parents: readonly string[] }[] {
        return [...this.loadedCommitHashes].map(([hash, parents]) => ({ hash, parents }));
    }
    /**
     * Updates the panel title fragment used when the active repository label changes.
     */
    setRepositoryLabel(label: string): void {
        this.repositoryLabel = label;
        if (this.panel) this.panel.title = `IntelliGit — ${label}`;
    }

    /**
     * Replaces known repositories while preserving the selected undocked root when possible.
     *
     * If no known root remains, active generation work and async repository operations for the
     * previous selection are cancelled without inventing a replacement root.
     */
    setRepositories(
        repositories: RepositoryViewIdentity[],
        selectedRepositoryRoot = this.selectedRepositoryRoot,
    ): void {
        const wasOffered = this.findRepository(this.selectedRepositoryRoot) !== undefined;
        this.repositories = repositories;
        this.syncBridgeRoots();
        const selected =
            this.findRepository(selectedRepositoryRoot) ??
            this.findRepository(this.selectedRepositoryRoot) ??
            this.repositories[0];
        if (!selected) {
            this.beginRepositorySwitch();
            this.commitMessageGenerationCoordinator?.dropHostRoot(
                this.commitMessageGenerationHost,
                this.selectedRepositoryRoot,
            );
            this.sendRepositories();
            return;
        }
        const changed = selected.root !== this.selectedRepositoryRoot;
        const shouldContinue = changed ? this.beginRepositorySwitch() : undefined;
        // The root returns after a removal; what the webview asked for meanwhile was dropped.
        if (!changed && !wasOffered) this.ignoredFilesAskSeq += 1;
        if (changed) {
            this.commitMessageGenerationCoordinator?.dropHostRoot(
                this.commitMessageGenerationHost,
                this.selectedRepositoryRoot,
            );
        }
        this.applyRepositoryRoot(selected, changed);
        if (shouldContinue) {
            this.sendRepositories();
            void this.reloadSelectedRepository(shouldContinue).catch((err) => {
                const message = getErrorMessage(err);
                vscode.window.showErrorMessage(message);
                this.postToWebview({ type: "error", message });
            });
            return;
        }
        this.sendRepositories();
    }

    /** Hydrate durable drafts before native attachment; removed roots cannot attach from late replies. */
    private syncBridgeRoots(): void {
        const nextRoots = new Set(this.repositories.map((repository) => repository.root));
        for (const root of this.bridgedRoots) {
            if (!nextRoots.has(root)) this.nativeCommitInputBridge.detach(root);
        }
        this.bridgedRoots = nextRoots;
        for (const root of nextRoots)
            attachAfterChangelistLoad(
                this.workspaceState,
                root,
                () => this.gitOps.deriveFor(root).getGitDirectories(),
                () => {
                    if (this.bridgedRoots.has(root)) this.nativeCommitInputBridge.attach(root);
                },
            );
    }

    /**
     * Switches the dedicated undocked runtime to a known repository root.
     *
     * Unknown roots are rejected before the executor moves. Successful switches reset repository
     * caches, persist selection through the caller callback, reload branches, reload the first graph
     * page, refresh the commit-panel snapshot, and restore the selected repository draft.
     */
    async setActiveRepositoryRoot(root: string): Promise<void> {
        const repository = this.findRepository(root);
        if (!repository) {
            throw new Error("Unknown repository root received from webview.");
        }
        if (repository.root !== this.selectedRepositoryRoot) {
            this.commitMessageGenerationCoordinator?.dropHostRoot(
                this.commitMessageGenerationHost,
                this.selectedRepositoryRoot,
            );
        }
        const shouldContinue = this.beginRepositorySwitch();
        this.applyRepositoryRoot(repository, true);
        if (!shouldContinue()) return;
        // Re-key the webview before the fallible preference write: the host already serves the
        // new root and drops requests keyed to the old one, so a failed write must not leave the
        // Checks tab waiting on a reply that never comes.
        this.sendRepositories();
        this.postCommitDetailState();
        // react-doctor-disable-next-line react-doctor/async-defer-await
        await this.onSelectedRepositoryRootChanged?.(repository.root);
        if (!shouldContinue()) return;
        await this.reloadSelectedRepository(shouldContinue);
    }

    /**
     * Starts a repository switch and returns a guard for async continuations spawned by it.
     */
    private beginRepositorySwitch(): () => boolean {
        this.fileStats.dispose();
        this.ignoredFiles.cancel();
        this.ignoredFilesAskSeq += 1;
        const requestId = ++this.repositorySwitchSeq;
        return () => requestId === this.repositorySwitchSeq;
    }

    /**
     * Reloads all repository-scoped panels after the selected root changes.
     */
    private async reloadSelectedRepository(shouldContinue: () => boolean): Promise<void> {
        if (!shouldContinue()) return;
        const repositoryRoot = this.selectedRepositoryRoot;
        // react-doctor-disable-next-line react-doctor/async-defer-await
        await this.iconTheme.initIconThemeData();
        if (!shouldContinue()) return;
        if (!(await this.reloadBranches(shouldContinue))) return;
        if (!shouldContinue()) return;
        // The post-await guard prevents a superseded repository switch from updating the panel.
        // react-doctor-disable-next-line react-doctor/async-defer-await
        await this.loadInitial();
        if (!shouldContinue()) return;
        this.postCommitDetailState();
        // react-doctor-disable-next-line react-doctor/async-defer-await
        await this.refreshCommitPanelData(false, shouldContinue);
        if (!shouldContinue()) return;
        this.postToWebview({
            type: "restoreCommitDraft",
            repositoryRoot,
            message: this.getStoredCommitDraft(repositoryRoot),
        });
    }

    private applyRepositoryRoot(repository: RepositoryViewIdentity, reset: boolean): void {
        this.selectedRepositoryRoot = repository.root;
        this.repoRootUri = vscode.Uri.file(repository.root);
        this.repositoryLabel = repository.label;
        this.shelfService = this.shelfServiceForRepository?.(repository.root);
        this.subscribeToShelfRewrites(this.shelfService);
        if (this.panel) this.panel.title = `IntelliGit — ${repository.label}`;
        if (!reset) return;
        this.executor?.setRoot(repository.root);
        this.resetRepositoryScopedState();
    }

    private resetRepositoryScopedState(): void {
        this.requestSeq += 1;
        this.commitDetailSeq += 1;
        this.files = [];
        this.stashes = [];
        this.selectedStashIndex = null;
        this.stashFiles = [];
        this.shelves = [];
        this.catalogGeneration = 0;
        this.selectedShelfId = null;
        this.branches = [];
        this.worktrees = [];
        this.currentBranch = null;
        this.lastFileCount = 0;
        this.selectedCommitDetail = null;
        this.commitFileStats.keepFor(undefined);
        this.folderIconsByName = {};
        this.branchFolderIconsByName = {};
        this.commitChecksGeneration += 1;
        this.commitChecks.clearProviderResolution();
        this.clearCommitCheckHashScope();
        // Aborted, not fenced: the fence reads the current repository, so A -> B -> A would revive it.
        this.ciBisectRuns.dispose();
        this.compare.reset();
        this.tags.reset();
        this.logFilters.reset();
        this.filterText = "";
        this.offset = 0;
        this.loadingMore = false;
    }
    /**
     * Replaces the graph branch cache and posts decorated branch metadata when a panel exists.
     */
    setBranches(branches: Branch[], worktrees: GitWorktree[] = []): void {
        this.branches = branches;
        this.worktrees = worktrees;
        this.compare.branchesChanged();
        this.tags.branchesChanged();
        // Cache-only until a panel exists -- see `CommitGraphViewProvider.setBranches` for why an
        // unawaited asynchronous send still reaches a panel that opens in the meantime, and why
        // the webview cannot have received such a post.
        if (!this.panel) return;
        this.sendBranches().catch((err) => {
            const message = getErrorMessage(err);
            vscode.window.showErrorMessage(
                vscode.l10n.t("Branch update error: {message}", { message }),
            );
        });
    }

    private async reloadBranches(shouldContinue: () => boolean = () => true): Promise<boolean> {
        if (!shouldContinue()) return false;
        // react-doctor-disable-next-line react-doctor/async-defer-await
        const data = this.loadRepositoryData
            ? await this.loadRepositoryData(this.selectedRepositoryRoot)
            : { branches: await this.gitOps.getBranches(), worktrees: [] };
        if (!shouldContinue()) return false;
        this.branches = data.branches;
        this.worktrees = data.worktrees ?? [];
        this.compare.branchesChanged();
        this.tags.branchesChanged();
        await this.sendBranches(shouldContinue);
        return shouldContinue();
    }

    private repositoryFromRoot(root: string): RepositoryViewIdentity {
        const parts = root.split(/[\\/]/).filter(Boolean);
        return {
            root,
            label: parts[parts.length - 1] ?? root,
        };
    }

    private findRepository(root: string | undefined): RepositoryViewIdentity | undefined {
        if (!root) return undefined;
        return this.repositories.find((repository) => repository.root === root);
    }

    private sendRepositories(): void {
        this.postToWebview({
            type: "repositories",
            repositories: this.repositories,
            selectedRepositoryRoot: this.selectedRepositoryRoot,
            repositorySwitch: this.ignoredFilesAskSeq,
        });
    }

    /**
     * Caches the selected commit detail and decorates it with icon metadata asynchronously.
     *
     * A sequence token prevents slower decoration work from overwriting a newer selected commit or
     * a clear operation.
     */
    setCommitDetail(detail: CommitDetail): void {
        const requestId = ++this.commitDetailSeq;
        this.commitFileStats.keepFor(detail.scope);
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
     * Clears the selected commit detail and invalidates pending decoration requests.
     */
    clearCommitDetail(options?: { loading?: boolean }): void {
        this.commitDetailSeq += 1;
        this.commitFileStats.keepFor(undefined);
        this.selectedCommitDetail = null;
        this.commitDetailLoading = options?.loading ?? false;
        this.folderIconsByName = {};
        this.lastPostedPayload = undefined;
        this.postToWebview(
            this.commitDetailLoading
                ? { type: "clearCommitDetail", loading: true }
                : { type: "clearCommitDetail" },
        );
    }
    /**
     * Refreshes graph branches/commits and commit-panel data for the current repository.
     */
    async refresh(shouldContinue: () => boolean = () => true): Promise<void> {
        if (!shouldContinue()) return;
        // Theme data must be current before branch and commit payloads are decorated.
        // react-doctor-disable-next-line react-doctor/async-parallel, react-doctor/async-defer-await
        await this.iconTheme.initIconThemeData();
        if (!shouldContinue()) return;
        // react-doctor-disable-next-line react-doctor/async-defer-await
        await this.sendBranches(shouldContinue);
        if (!shouldContinue()) return;
        // react-doctor-disable-next-line react-doctor/async-defer-await
        await this.loadInitial(shouldContinue);
        if (!shouldContinue()) return;
        await this.refreshCommitPanelData(false, shouldContinue);
    }

    /**
     * Refreshes graph and commit-panel data without showing commit-panel refresh feedback.
     *
     * `lists` replace the cached ones before anything is awaited, so the caller can store and hand
     * them over in one step. Whoever replaces them again meanwhile sends the newer ones itself.
     */
    async refreshSilent(lists?: { branches: Branch[]; worktrees: GitWorktree[] }): Promise<void> {
        if (lists) {
            this.branches = lists.branches;
            this.worktrees = lists.worktrees;
            this.compare.branchesChanged();
            this.tags.branchesChanged();
        }
        // Silent refresh keeps the same theme -> branches -> log ordering as visible refresh.
        // react-doctor-disable-next-line react-doctor/async-parallel
        await this.iconTheme.initIconThemeData();
        await this.sendBranches(lists && (() => this.branches === lists.branches), lists?.branches);
        await this.loadInitial();
        await this.refreshCommitPanelData(true);
    }

    /**
     * Reveals the retained panel when it exists and otherwise leaves state untouched.
     *
     * Callers can use this for optional focus commands without accidentally creating a new webview
     * or resurrecting a disposed panel.
     */
    reveal(): void {
        if (this.panel) {
            this.panel.reveal();
        }
    }
    /**
     * Creates or reveals the retained undocked webview panel.
     *
     * A new panel attaches icon-theme resources, registers theme/configuration listeners, and
     * installs the unified message bridge. Reopening an existing panel only reveals it so webview
     * state retained by VS Code is preserved. Fresh creation and teardown invalidate viewport
     * demand owned by the previous panel lifecycle.
     */
    open(): void {
        if (this.panel) {
            this.panel.reveal();
            return;
        }
        this.commitCheckDemandSeq += 1;
        const rawPanel = vscode.window.createWebviewPanel(
            UndockedViewProvider.viewType,
            `IntelliGit — ${this.repositoryLabel}`,
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist")],
            },
        );
        this.panel = captureWebview(rawPanel, "undocked");
        this.lastPostedPayload = undefined;
        this.iconTheme.attachWebview(this.panel.webview);
        this.registerThemeChangeListeners();
        this.panel.webview.html = this.getHtml(this.panel.webview);
        this.nativeCommitInputBridge.setVisible(this.panel.visible);
        this.panel.onDidDispose(() => {
            this.fileStats.dispose();
            this.ignoredFiles.cancel();
            this.commitCheckDemandSeq += 1;
            // A comparison's Git reads end with the tab, and their abort is no error.
            this.requestSeq += 1;
            this.compare.stopReads();
            this.tags.stopReads();
            this.logFilters.stopReads();
            this.ciDetailLoops.dispose();
            this.ciBisectRuns.dispose();
            this.rangeDiffGrant.clear();
            this.commitMessageGenerationCoordinator?.dropHost(this.commitMessageGenerationHost);
            this.nativeCommitInputBridge.setVisible(false);
            this.panel = undefined;
            this.iconTheme.dispose();
            this.disposeThemeChangeDisposables();
            this._onDidDispose.fire();
        });
        const panel = this.panel;
        this.panel.webview.onDidReceiveMessage(async (msg: UnifiedOutbound) => {
            // Request ids restart in each panel, so a closed panel's late Checks tab message
            // could restart or cancel its successor's loop.
            const ciMessage =
                msg.type === "requestCommitCiDetail" ||
                msg.type === "cancelCommitCiDetail" ||
                msg.type === "previewCiLog" ||
                msg.type === "openCiLog" ||
                msg.type === "runCiAction" ||
                msg.type === "requestCiHistory" ||
                msg.type === "requestChangedSinceGreen" ||
                msg.type === "openCiRangeDiff" ||
                msg.type === "openCiAnnotation" ||
                msg.type === "startCiBisect" ||
                msg.type === "cancelCiBisect";
            if (ciMessage && this.panel !== panel) return;
            // A window reload sends ready without reopening the panel: it ends the old scan loop
            // and orphans a history reply asked before it. A closed panel's late ready does neither.
            if (msg.type === "ready" && this.panel === panel) {
                this.webviewGeneration += 1;
                this.ignoredFiles.cancel();
                this.ciDetailLoops.dispose();
                this.ciBisectRuns.dispose();
                this.rangeDiffGrant.clear();
            }
            try {
                if (isChangeWorkflowCommand(msg.type)) await this.handleChangeWorkflowMessage(msg);
                else await this.handleMessage(msg);
            } catch (err) {
                const message = getErrorMessage(err);
                vscode.window.showErrorMessage(message);
                this.postToWebview({ type: "error", message });
            }
        });
        // Forward real panel visibility; the retained webview cannot trust
        // document.visibilityState, so demand must be gated by the host signal.
        this.panel.onDidChangeViewState(() => {
            this.nativeCommitInputBridge.setVisible(this.panel?.visible ?? false);
            this.postToWebview({
                type: "setViewVisibility",
                visible: this.panel?.visible ?? false,
            });
        });
    }
    /**
     * Invalidates commit-check demand and disposes the panel, theme resources, and host emitters.
     */
    dispose(): void {
        this.fileStats.dispose();
        this.ignoredFiles.cancel();
        for (const workflow of this.changeWorkflows.values()) workflow.dispose();
        this.changeWorkflows.clear();
        for (const unsubscribe of this.shelfRewriteSubscriptions.values()) unsubscribe();
        this.shelfRewriteSubscriptions.clear();
        this.commitCheckDemandSeq += 1;
        this.commitMessageGenerationCoordinator?.dropHost(this.commitMessageGenerationHost);
        this.nativeCommitInputBridge.dispose();
        this.iconTheme.dispose();
        this.disposeThemeChangeDisposables();
        this._onCommitSelected.dispose();
        this._onBranchAction.dispose();
        this._onDeleteBranches.dispose();
        this._onTagAction.dispose();
        this._onWorktreeAction.dispose();
        this._onCommitAction.dispose();
        this._onRebaseDialogSubmit.dispose();
        this._onRebaseDialogCancel.dispose();
        this._onRebaseControl.dispose();
        this._onOpenCommitFileDiff.dispose();
        this._onCommitChangesRequested.dispose();
        this.commitFileStats.keepFor(undefined);
        this._onDidChangeFileCount.dispose();
        this._onDidChangeWorkingTree.dispose();
        this._onDockRequested.dispose();
        // Disposed last: `panel.dispose()` is what fires `_onDidDispose`, so tearing the emitter
        // down first silently drops that event on the programmatic disposal paths (docking,
        // extension deactivation) and leaves subscribers' cleanup unrun.
        this.panel?.dispose();
        this._onDidDispose.dispose();
    }
    // --- Message handling --------------------------------------------------
    /**
     * Dispatches the unified graph, commit-panel, layout, and dock messages from the webview.
     *
     * Readiness restores layout settings before expensive Git refreshes so persisted widths are not
     * overwritten by default webview measurements. Path arrays, stash indexes, commit hashes, and
     * branch action names are validated before any Git or VS Code command boundary is crossed.
     */
    /** Runs a correlated stash mutation and posts a rootless completion for the active pane. */
    private runStashMutationRequest(
        mutation: StashMutation,
        requestIdValue: unknown,
    ): Promise<void> {
        const root = this.selectedRepositoryRoot;
        return executeStashMutationRequest(
            {
                gitOps: this.gitOps.deriveFor(root),
                refreshData: () => this.refreshCommitPanelData(),
                fireWorkingTreeChanged: () => this._onDidChangeWorkingTree.fire(),
            },
            mutation,
            requestIdValue,
            (requestId) => this.postToWebview({ type: "stashMutationCompleted", requestId }),
        );
    }

    /** Selects a shelf from the service bound to the current undocked repository root. */
    private async selectShelf(shelfIdValue: unknown): Promise<void> {
        const shelfId = assertShelfId(shelfIdValue, "shelfId");
        const service = this.requireShelfService();
        const listed = await service.listShelves();
        if (!listed.shelves.some((shelf) => shelf.id === shelfId)) {
            throw new Error("Shelf does not exist.");
        }
        this.shelves = await decorateShelfFiles(this.iconTheme, listed.shelves);
        this.catalogGeneration = listed.catalogGeneration;
        this.selectedShelfId = shelfId;
        await this.refreshCommitPanelData(true);
    }

    /** Runs a correlated shelf mutation against this panel's selected repository only. */
    private async runShelfMutationRequest(message: Record<string, unknown>): Promise<void> {
        assertString(message.requestId, "requestId");
        const shelfService = this.requireShelfService();
        try {
            await executeShelfMutationRequest(
                {
                    shelfService,
                    changelists: ChangelistStore.forStorage(this.workspaceState),
                    refreshData: () => this.refreshCommitPanelData(false),
                    fireWorkingTreeChanged: () => this._onDidChangeWorkingTree.fire(),
                    selectExportDestination: async () =>
                        (await vscode.window.showSaveDialog())?.fsPath,
                    selectImportSources: async () =>
                        (
                            await vscode.window.showOpenDialog({
                                canSelectFiles: true,
                                canSelectFolders: false,
                                canSelectMany: true,
                                filters: { "Patch files": ["patch", "diff"] },
                            })
                        )?.map((uri) => uri.fsPath),
                },
                message,
                (completion) => this.postToWebview(completion),
            );
        } catch {
            // A valid correlated request already posted shelfMutationCompleted.
        }
    }

    private requireShelfService(): ShelfService {
        if (!this.shelfService)
            throw new Error("Shelf service is unavailable for this repository.");
        return this.shelfService;
    }

    /** Re-lists the shown repository when its service's host-side rewrite published a new generation. */
    private subscribeToShelfRewrites(service: ShelfService | undefined): void {
        if (!service || this.shelfRewriteSubscriptions.has(service)) return;
        this.shelfRewriteSubscriptions.set(
            service,
            service.subscribeToRewrites(() => {
                if (service !== this.shelfService) return;
                const repositoryRoot = this.selectedRepositoryRoot;
                this.refreshCommitPanelData(true).catch((error: unknown) => {
                    this.postToWebview({
                        type: "error",
                        repositoryRoot,
                        message: getErrorMessage(error),
                    });
                });
            }),
        );
    }

    /** Validates and opens a non-mutating shelf conflict editor for the selected repository. */
    private async openShelfConflictEditor(message: Record<string, unknown>): Promise<void> {
        const shelfService = this.requireShelfService();
        await openShelfConflictEditorFromMessage(
            {
                shelfService,
                openShelfConflictEditor: (shelfId, changeId) =>
                    ShelfConflictEditorPanel.open({
                        extensionUri: this.extensionUri,
                        repositoryRoot: this.selectedRepositoryRoot,
                        shelfService,
                        shelfId,
                        changeId,
                        onApplied: async () => {
                            await this.refreshCommitPanelData(false);
                            this._onDidChangeWorkingTree.fire();
                        },
                    }),
            },
            message,
        );
    }

    private async shelfSnapshot(): Promise<{
        shelves: ShelfEntry[];
        catalogGeneration: number;
        selectedShelfId: string | null;
        shelfRemoveOnUnshelve: boolean;
        shelfHealth: ShelfHealthWarning[];
    }> {
        if (!this.shelfService) {
            return {
                shelves: [],
                catalogGeneration: 0,
                selectedShelfId: null,
                shelfRemoveOnUnshelve: this.shelfRemoveOnUnshelve,
                shelfHealth: [],
            };
        }
        const listed = await this.shelfService.listShelves();
        const selectedShelfId = listed.shelves.some((shelf) => shelf.id === this.selectedShelfId)
            ? this.selectedShelfId
            : (listed.shelves[0]?.id ?? null);
        return {
            shelves: await decorateShelfFiles(this.iconTheme, listed.shelves),
            catalogGeneration: listed.catalogGeneration,
            selectedShelfId,
            shelfRemoveOnUnshelve: this.shelfRemoveOnUnshelve,
            shelfHealth: this.shelfService.getHealthWarnings().map((warning) => ({ ...warning })),
        };
    }

    /** Runs a correlated single-file stash request for the active undocked repository. */
    private runStashFileMutationRequest(message: Record<string, unknown>): Promise<void> {
        const root = this.selectedRepositoryRoot;
        return executeStashFileMutationRequest(
            {
                gitOps: this.gitOps.deriveFor(root),
                refreshData: () => this.refreshCommitPanelData(),
                fireWorkingTreeChanged: () => this._onDidChangeWorkingTree.fire(),
            },
            message,
            (requestId) => this.postToWebview({ type: "stashMutationCompleted", requestId }),
        );
    }

    /** Pins Pull before preparation or consent yields and fences refresh against root switches. */
    private async pullFromSelectedRepository(): Promise<void> {
        const repositoryRoot = this.selectedRepositoryRoot;
        const repositorySwitchSeq = this.repositorySwitchSeq;
        const canRefresh = () =>
            repositoryRoot === this.selectedRepositoryRoot &&
            repositorySwitchSeq === this.repositorySwitchSeq;
        await runGitOperationFromPanel(
            {
                gitOps: this.gitOps.deriveFor(repositoryRoot),
                refreshData: () =>
                    canRefresh()
                        ? this.refreshCommitPanelData(false, canRefresh)
                        : Promise.resolve(),
                refreshGraphData: () => this.refreshGraphForRequest(canRefresh),
                fireWorkingTreeChanged: () => {
                    if (canRefresh()) this._onDidChangeWorkingTree.fire();
                },
            },
            "pull",
        );
    }

    /** Keeps graph refreshes from an old request out of a newly selected repository. */
    private async refreshGraphForRequest(canRefresh: () => boolean): Promise<void> {
        if (!canRefresh()) return;
        await this.sendBranches(canRefresh);
        if (!canRefresh()) return;
        await this.loadInitial(canRefresh);
        if (canRefresh()) this.postCommitDetailState();
    }

    /** Rejects addressed actions from a retired render without discarding late draft storage. */
    /**
     * A selection of one or several rows, Compare Versions and "Changes to Parents" go to the
     * shared detail loader; line counts are answered here for the repository the rows came from.
     */
    private async handleCommitChangesMessage(
        msg: Extract<
            UnifiedOutbound,
            {
                type:
                    | "selectCommit"
                    | "compareVersions"
                    | "selectCommitParent"
                    | "requestCommitFileStats";
            }
        >,
        git: GitOps,
        canRefresh: () => boolean,
    ): Promise<void> {
        if (msg.type === "requestCommitFileStats") {
            await this.commitFileStats.answer(readCommitFileStatsRequest(msg), git, (reply) => {
                if (canRefresh()) this.postToWebview(reply);
            });
            return;
        }
        if (msg.type === "compareVersions") {
            this._onCommitChangesRequested.fire(readCompareVersionsRequest(msg));
            return;
        }
        if (msg.type === "selectCommitParent") {
            this._onCommitChangesRequested.fire(readSelectCommitParentRequest(msg));
            return;
        }
        const { hash, selection } = readSelectCommitRequest(msg);
        if (selection) {
            this._onCommitChangesRequested.fire({ kind: "selection", hash, hashes: selection });
        } else {
            this._onCommitSelected.fire(hash);
        }
    }

    private assertBranchMessageRoot(msg: UnifiedOutbound, root: string): void {
        const requiresRoot = [
            "branchAction",
            "deleteBranches",
            "tagAction",
            "worktreeAction",
            "commitAction",
            "compareVersions",
            "compareWithCurrent",
            "swapCompare",
            "closeCompare",
            "showCompareView",
            "requestCompareFiles",
            "requestCompareFileStats",
            "openCompareFile",
        ].includes(msg.type);
        if (
            [
                "selectRepository",
                "saveCommitDraft",
                "generateCommitMessage",
                "cancelCommitMessageGeneration",
                // Stopping a read is harmless, also when it arrives from a retired repository.
                "cancelIgnoredFiles",
                // `loadIgnoredFiles` drops a request for the previous repository instead.
                "loadIgnoredFiles",
            ].includes(msg.type) ||
            (!requiresRoot && !("repositoryRoot" in msg))
        )
            return;
        const requested = "repositoryRoot" in msg ? msg.repositoryRoot : undefined;
        assertRowRepository(this.findRepository(requested) && requested, root);
    }

    /** Dispatches validated webview actions, routing Pull through a captured repository facade. */
    private async handleMessage(msg: UnifiedOutbound): Promise<void> {
        switch (msg.type) {
            case "generateCommitMessage":
                this.handleGenerateCommitMessage(msg);
                return;
            case "cancelCommitMessageGeneration":
                this.handleCancelCommitMessageGeneration(msg);
                return;
            default:
                return this.handleRepositoryMessage(msg);
        }
    }

    /**
     * Lists the selected repository's ignored paths. A request naming another repository, or one
     * the panel no longer offers, is dropped: it can arrive just after a switch or a removal, and
     * the group asks again with the new root.
     */
    private async loadIgnoredFiles(
        msg: Extract<UnifiedOutbound, { type: "loadIgnoredFiles" }>,
        root: string,
        gitOps: GitOps,
        canRefresh: () => boolean,
    ): Promise<void> {
        if (
            (msg.repositoryRoot !== undefined && msg.repositoryRoot !== root) ||
            !this.findRepository(root)
        )
            return;
        await this.ignoredFiles.load(msg.requestId, root, gitOps, this.iconTheme, (reply) => {
            if (canRefresh()) this.postToWebview(reply);
        });
    }

    /** Keeps bounded generation validation separate from repository facade construction. */
    private async handleRepositoryMessage(
        msg: Exclude<
            UnifiedOutbound,
            { type: "generateCommitMessage" | "cancelCommitMessageGeneration" }
        >,
    ): Promise<void> {
        const commitRepositoryRoot = this.selectedRepositoryRoot;
        const rootUri = this.repoRootUri;
        const requestSequence = this.repositorySwitchSeq;
        const canRefresh = () =>
            commitRepositoryRoot === this.selectedRepositoryRoot &&
            requestSequence === this.repositorySwitchSeq;
        const commitDraftStorageKey = this.getCommitDraftStorageKey();
        const expectedDraft = this.getStoredCommitDraft(commitRepositoryRoot);
        this.assertBranchMessageRoot(msg, commitRepositoryRoot);
        const rootGitOps = this.gitOps.deriveFor(commitRepositoryRoot);
        const actionDeps = {
            gitOps: rootGitOps,
            refreshData: () =>
                canRefresh() ? this.refreshCommitPanelData(false, canRefresh) : Promise.resolve(),
            refreshGraphData: () => this.refreshGraphForRequest(canRefresh),
            fireWorkingTreeChanged: () => {
                if (canRefresh()) this._onDidChangeWorkingTree.fire();
            },
            /** Keeps cleanup tied to the initiating root and draft across asynchronous Git work and repository switches. */
            postCommitted: () =>
                this.deliverCommitted(commitRepositoryRoot, commitDraftStorageKey, expectedDraft),
            maybeOfferPublishBranch: () => Promise.resolve(),
        };
        const fileActionDeps = {
            gitOps: rootGitOps,
            getWorkspaceRoot: () => rootUri,
            refreshData: actionDeps.refreshData,
            fireWorkingTreeChanged: actionDeps.fireWorkingTreeChanged,
        };
        const publishBranch = () => publishBranchFromPanel(fileActionDeps, commitRepositoryRoot);
        switch (msg.type) {
            case "requestWorkingFileStats":
                await this.fileStats.request(
                    msg.revision,
                    msg.paths,
                    commitRepositoryRoot,
                    rootGitOps,
                    (reply) => {
                        if (!canRefresh()) return;
                        this.files = mergeWorkingFileStats(this.files, reply);
                        this.postToWebview(reply);
                    },
                );
                break;
            // Graph-side
            case "ready":
                // A fresh webview context has received nothing, so any commit-detail post made
                // during this handler must never be suppressed as a duplicate of what the
                // PREVIOUS context was sent. This panel sets retainContextWhenHidden, but
                // `ready` still fires again on a window reload, when `open()`'s create-panel
                // reset does NOT run.
                //
                // The reset runs before the awaits below, not after them: those awaits yield,
                // and a commit selected or refreshed while they run posts against this new
                // context. Resetting afterwards would both suppress that post (it is compared
                // against the retired context's payload) and then make the following
                // `postCommitDetailState()` re-send what the webview already has --
                // reintroducing the duplicate post this guard exists to remove.
                this.lastPostedPayload = undefined;
                this.postToWebview({
                    type: "setViewVisibility",
                    visible: this.panel?.visible ?? false,
                });
                // Restore column widths first, before the slow git operations
                // below, so the webview applies saved widths immediately and
                // never overwrites them with its pre-restore equal widths.
                this.sendPersistedColumnWidths();
                this.sendSettings();
                this.sendRepositories();
                // Before any await: a webview whose first read fails still gets the epoch its
                // filter buttons wait for.
                this.logFilters.repost();
                await this.iconTheme.initIconThemeData();
                await this.sendBranches();
                this.compare.repost();
                await this.loadInitial();
                this.postCommitDetailState();
                await this.refreshCommitPanelData();
                this.postToWebview({
                    type: "restoreCommitDraft",
                    repositoryRoot: commitRepositoryRoot,
                    message: this.getStoredCommitDraft(commitRepositoryRoot),
                });
                break;
            case "selectRepository":
                await this.setActiveRepositoryRoot(
                    assertString(msg.repositoryRoot, "repositoryRoot"),
                );
                break;
            case "selectCommit":
            case "compareVersions":
            case "selectCommitParent":
            case "requestCommitFileStats":
                await this.handleCommitChangesMessage(msg, rootGitOps, canRefresh);
                break;
            case "loadMore":
                await this.loadMore();
                break;
            case "filterText":
                await this.filterByText(assertString(msg.text, "text"));
                break;
            case "filterBranch":
                this.currentBranch = assertNullableString(msg.branch, "branch");
                this.compare.leave();
                this.commitCheckDemandSeq += 1;
                this.filterText = "";
                this.postToWebview({
                    type: "setSelectedBranch",
                    branch: this.currentBranch,
                });
                await this.loadInitial();
                break;
            case "branchAction":
                this._onBranchAction.fire(readBranchActionRequest(msg));
                break;
            case "deleteBranches":
                this._onDeleteBranches.fire(this.assertBranchSelection(msg));
                break;
            case "compareWithCurrent":
            case "swapCompare":
            case "closeCompare":
            case "showCompareView":
            case "requestCompareFiles":
            case "requestCompareFileStats":
            case "openCompareFile":
                await this.compare.handleMessage(msg);
                break;
            case "requestTags":
                await this.tags.handleMessage(msg);
                break;
            case "tagAction":
                this._onTagAction.fire(readTagActionRequest(msg));
                break;
            case "setLogFilters":
            case "requestLogAuthors":
            case "pickLogPaths":
                await this.logFilters.handleMessage(msg);
                break;
            case "worktreeAction":
                if (!isWorktreeAction(assertString(msg.action, "action"))) {
                    throw new Error("Invalid worktree action received from webview.");
                }
                this._onWorktreeAction.fire({
                    action: msg.action,
                    path: assertString(msg.path, "path"),
                    repositoryRoot: commitRepositoryRoot,
                });
                break;
            case "commitAction":
                if (!isCommitAction(assertString(msg.action, "action"))) {
                    throw new Error("Invalid commit action received from webview.");
                }
                this._onCommitAction.fire({
                    action: msg.action,
                    hash: assertGitHash(msg.hash, "hash"),
                });
                break;
            case "startInteractiveRebase": {
                const requestId = assertString(msg.requestId, "requestId");
                if (requestId.length === 0) {
                    throw new Error("Expected non-empty string for 'requestId'.");
                }
                if (!Array.isArray(msg.entries)) throw new Error("Expected array for 'entries'.");
                this._onRebaseDialogSubmit.fire({
                    requestId,
                    entries: msg.entries,
                });
                break;
            }
            case "cancelRebaseDialog": {
                const requestId = assertString(msg.requestId, "requestId");
                if (requestId.length === 0) {
                    throw new Error("Expected non-empty string for 'requestId'.");
                }
                this._onRebaseDialogCancel.fire({ requestId });
                break;
            }
            case "continueRebase":
                this._onRebaseControl.fire({
                    action: "continue",
                    repositoryRoot: this.selectedRepositoryRoot,
                });
                break;
            case "abortRebase":
                this._onRebaseControl.fire({
                    action: "abort",
                    repositoryRoot: this.selectedRepositoryRoot,
                });
                break;
            case "openCommitFileDiff":
                this._onOpenCommitFileDiff.fire(readOpenCommitFileDiffRequest(msg));
                break;
            case "requestVisibleCommitChecks":
                await this.sendVisibleCommitChecksRequest(msg);
                break;
            case "openCommitCheckUrl":
                await this.openExternalHttpUrl(assertString(msg.url, "url"));
                break;
            case "signInForCommitChecks":
                await vscode.commands.executeCommand(
                    "intelligit.commitChecks.signIn",
                    assertString(msg.host, "host"),
                );
                break;
            case "requestCommitCiDetail": {
                const panel = this.panel;
                await answerCommitCiDetailRequest(
                    this.ciDetailSource(),
                    { ...msg },
                    (reply) => {
                        // Reply to the panel that asked, never one opened since.
                        if (this.panel === panel) this.postToWebview(reply);
                    },
                    this.ciDetailLoops,
                );
                break;
            }
            case "previewCiLog":
            case "openCiLog": {
                const panel = this.panel;
                await answerCiLogMessage(this.ciDetailSource(), { ...msg }, (reply) => {
                    if (this.panel === panel) this.postToWebview(reply);
                });
                break;
            }
            case "runCiAction": {
                const panel = this.panel;
                await answerCiActionMessage(this.ciDetailSource(), { ...msg }, (reply) => {
                    if (this.panel === panel) this.postToWebview(reply);
                });
                break;
            }
            case "requestCiHistory": {
                const panel = this.panel;
                const generation = this.webviewGeneration;
                await answerCiHistoryRequest(this.ciDetailSource(), { ...msg }, (reply) => {
                    if (this.panel === panel && generation === this.webviewGeneration) {
                        this.postToWebview(reply);
                    }
                });
                break;
            }
            case "requestChangedSinceGreen": {
                const panel = this.panel;
                const generation = this.webviewGeneration;
                await answerChangedSinceGreenRequest(this.ciDetailSource(), { ...msg }, (reply) => {
                    if (this.panel === panel && generation === this.webviewGeneration) {
                        this.rangeDiffGrant.record(reply);
                        this.postToWebview(reply);
                    }
                });
                break;
            }
            case "openCiRangeDiff":
                await answerOpenCiRangeDiff(this.ciDetailSource(), { ...msg }, this.rangeDiffGrant);
                break;
            case "openCiAnnotation":
                await answerOpenCiAnnotation(this.ciDetailSource(), { ...msg });
                break;
            case "cancelCommitCiDetail":
                this.ciDetailLoops.cancel(msg.requestId);
                break;
            case "startCiBisect": {
                const panel = this.panel;
                const generation = this.webviewGeneration;
                await answerStartCiBisect(
                    this.ciDetailSource(),
                    { ...msg },
                    (reply) => {
                        if (this.panel === panel && generation === this.webviewGeneration) {
                            this.postToWebview(reply);
                        }
                    },
                    this.ciBisectRuns,
                );
                break;
            }
            case "cancelCiBisect":
                answerCancelCiBisect({ ...msg }, this.ciBisectRuns);
                break;
            case "openCommitChecksSettings":
                await openCommitChecksSettings();
                break;
            case "dock":
                this._onDockRequested.fire();
                break;
            case "columnWidths":
                await this.workspaceState?.update(UndockedViewProvider.COLUMN_WIDTHS_KEY, {
                    repositoryWidth: assertNumber(msg.repositoryWidth, "repositoryWidth"),
                    branchWidth: assertNumber(msg.branchWidth, "branchWidth"),
                    graphWidth: assertNumber(msg.graphWidth, "graphWidth"),
                    infoWidth: assertNumber(msg.infoWidth, "infoWidth"),
                    commitPanelWidth: assertNumber(msg.commitPanelWidth, "commitPanelWidth"),
                });
                break;
            // Commit-panel-side
            case "refresh":
                await this.refreshCommitPanelData(false);
                break;
            case "shelfSelect":
                await this.selectShelf(msg.shelfId);
                break;
            case "shelfOpenConflictEditor":
                await this.openShelfConflictEditor(msg);
                break;
            case "shelfDiff":
            case "shelfCompareWithLocal":
                await shelfReadFromMessage(this.requireShelfService(), msg, () => this.repoRootUri);
                break;
            case "shelveSave":
            case "unshelve":
            case "shelfDelete":
            case "shelfRename":
            case "shelfExportPatch":
            case "shelfCopyPatchToClipboard":
            case "shelfImportPatch":
            case "shelfRestoreGhost":
            case "shelfCleanUp":
            case "shelfResolveStructural":
            case "shelfPurgeRecovery":
                await this.runShelfMutationRequest(msg);
                break;
            case "abortMerge":
                await abortMergeWithConfirmation({
                    gitOps: rootGitOps,
                    root: commitRepositoryRoot,
                    changelists: ChangelistStore.forStorage(this.workspaceState),
                    onConflictStateChanged: async () => {
                        await Promise.all([
                            this.refreshCommitPanelData(false),
                            this.sendBranches(),
                            this.loadInitial(),
                        ]);
                        this.postCommitDetailState();
                        this._onDidChangeWorkingTree.fire();
                        await vscode.commands.executeCommand("intelligit.mergeConflictsRefresh");
                    },
                });
                break;
            case "loadIgnoredFiles":
                await this.loadIgnoredFiles(msg, commitRepositoryRoot, rootGitOps, canRefresh);
                break;
            case "cancelIgnoredFiles":
                // A retired repository's late cancel must not stop the selected one's listing.
                if (msg.repositoryRoot === undefined || msg.repositoryRoot === commitRepositoryRoot)
                    this.ignoredFiles.cancel();
                break;
            case "openIgnoredFile":
                await openIgnoredPath(commitRepositoryRoot, msg.path, "open");
                break;
            case "saveCommitDraft": {
                const message = assertString(msg.message, "message");
                const repository = this.findRepository(msg.repositoryRoot);
                if (!repository) {
                    throw new Error("Unknown repository root received from webview.");
                }
                this.mirrorAggregateText(repository.root, message);
                await saveAggregateDraft(
                    this.workspaceState,
                    this.getCommitDraftStorageKey(repository.root),
                    message,
                );
                break;
            }
            case "stageFiles":
                await stageFilesFromPanel(fileActionDeps, msg.paths);
                break;
            case "unstageFiles":
                await unstageFilesFromPanel(fileActionDeps, msg.paths);
                break;
            case "commitSelected": {
                const message = (typeof msg.message === "string" ? msg.message : "").trim();
                await this.runCommitActionWithLease(commitRepositoryRoot, (rootGitOps) =>
                    commitSelectedFromPanel(
                        { ...actionDeps, gitOps: rootGitOps, publishBranch },
                        {
                            message,
                            amend: msg.amend === true,
                            push: msg.push === true,
                            paths: assertRepoPathArray(msg.paths, "paths"),
                        },
                    ),
                );
                break;
            }
            case "commit": {
                const message = (typeof msg.message === "string" ? msg.message : "").trim();
                await this.runCommitActionWithLease(commitRepositoryRoot, (rootGitOps) =>
                    commitOnlyFromPanel(
                        { ...actionDeps, gitOps: rootGitOps },
                        message,
                        msg.amend === true,
                    ),
                );
                break;
            }
            case "commitAndPush": {
                const message = (typeof msg.message === "string" ? msg.message : "").trim();
                await this.runCommitActionWithLease(commitRepositoryRoot, (rootGitOps) =>
                    commitAndPushFromPanel(
                        { ...actionDeps, gitOps: rootGitOps, publishBranch },
                        message,
                        msg.amend === true,
                    ),
                );
                break;
            }
            case "pull":
                await this.pullFromSelectedRepository();
                break;
            case "fetch":
            case "sync":
                await runGitOperationFromPanel({ ...actionDeps, publishBranch }, msg.type);
                break;
            case "push":
                await runGitOperationFromPanel(
                    { ...actionDeps, publishBranch },
                    "push",
                    msg.force === true,
                );
                break;
            case "openRepository":
                await vscode.commands.executeCommand(
                    "intelligit.openRepository",
                    this.selectedRepositoryRoot,
                );
                break;
            case "publishBranch":
                await publishBranch();
                break;
            case "getLastCommitMessage": {
                await this.handleGetLastCommitMessage();
                break;
            }
            case "getAmendBranchCommits": {
                const commits = await this.gitOps
                    .deriveFor(commitRepositoryRoot)
                    .getAmendBranchCommits();
                this.postToWebview({
                    type: "amendBranchCommits",
                    repositoryRoot: commitRepositoryRoot,
                    commits,
                });
                break;
            }
            case "rollback": {
                await rollbackFromPanel(actionDeps, assertRepoPathArray(msg.paths, "paths"));
                break;
            }
            case "showDiff":
                await showDiffFromPanel(fileActionDeps, msg.path);
                break;
            case "stashSave": {
                await stashSaveFromPanel(actionDeps, {
                    name: typeof msg.name === "string" ? msg.name : "Stashed changes",
                    paths:
                        msg.paths !== undefined
                            ? assertRepoPathArray(msg.paths, "paths")
                            : undefined,
                });
                break;
            }
            case "stashPop":
                await stashMutationFromPanel(actionDeps, {
                    action: "pop",
                    index: assertNumber(msg.index, "index"),
                    reinstateIndex: false,
                });
                break;
            case "stashApply":
                await stashMutationFromPanel(actionDeps, {
                    action: "apply",
                    index: assertNumber(msg.index, "index"),
                    reinstateIndex: false,
                });
                break;
            case "cherryPickStashFile":
                await this.runStashFileMutationRequest(msg);
                break;
            case "stashDelete":
                await this.runStashMutationRequest(
                    { action: "delete", index: assertNumber(msg.index, "index") },
                    msg.requestId,
                );
                break;
            case "stashUnstash": {
                await this.runStashMutationRequest(
                    stashMutationFromUnstashMessage(msg),
                    msg.requestId,
                );
                break;
            }
            case "stashClear":
                await this.runStashMutationRequest({ action: "clear" }, msg.requestId);
                break;
            case "stashSelect": {
                const stashRepositoryRoot = this.selectedRepositoryRoot;
                const stashSwitchSeq = this.repositorySwitchSeq;
                const stashGitOps = this.gitOps.deriveFor(stashRepositoryRoot);
                await selectStashFromPanel(
                    {
                        ...fileActionDeps,
                        gitOps: stashGitOps,
                        iconTheme: this.iconTheme,
                        getFiles: () => this.files,
                        getStashes: () => this.stashes,
                        getShelfFilePaths: () => shelfFilePaths(this.shelves),
                        currentBranchHasUpstream: async () => {
                            const branches = await stashGitOps.getBranches();
                            const currentBranch = branches.find((branch) => branch.isCurrent);
                            return (
                                currentBranch?.upstream !== undefined &&
                                currentBranch.upstream.length > 0
                            );
                        },
                        setStashState: (state) => {
                            this.selectedStashIndex = state.selectedStashIndex;
                            this.stashFiles = state.stashFiles;
                        },
                        postUpdate: async (message) => {
                            // The selected-root check after this await prevents stale updates.
                            // react-doctor-disable-next-line react-doctor/async-defer-await
                            const [hasCommits, operation] = await Promise.all([
                                stashGitOps.hasAnyCommits(),
                                this.operationSnapshotFor(stashGitOps, stashRepositoryRoot),
                            ]);
                            if (
                                this.selectedRepositoryRoot !== stashRepositoryRoot ||
                                this.repositorySwitchSeq !== stashSwitchSeq
                            ) {
                                return;
                            }
                            this.postToWebview({
                                ...message,
                                repositoryRoot: stashRepositoryRoot,
                                shelves: this.shelves,
                                catalogGeneration: this.catalogGeneration,
                                selectedShelfId: this.selectedShelfId,
                                hasCommits,
                                wholeIndexOperationInProgress: operation.activeOperation !== "none",
                                ...operation,
                            });
                        },
                    },
                    msg.index,
                );
                break;
            }
            case "showStashDiff":
                await showStashDiffFromPanel(
                    fileActionDeps,
                    msg.index,
                    msg.path,
                    msg.preview !== false,
                );
                break;
            case "openFile":
                await openFileFromPanel(fileActionDeps, msg.path);
                break;
            case "deleteFile":
                await deleteFileFromPanel(fileActionDeps, msg.path);
                break;
        }
    }

    /** Clears only unchanged captured draft text; a later edit also suppresses native/webview clearing. */
    private async deliverCommitted(
        root: string,
        storageKey: string,
        expected: string,
    ): Promise<void> {
        let clearCommitMessage =
            vscode.workspace
                .getConfiguration("intelligit")
                .get<boolean>("clearLastCommit", true) !== false;
        if (clearCommitMessage && this.workspaceState) {
            try {
                await saveAggregateDraft(this.workspaceState, storageKey, "", expected);
            } catch {
                clearCommitMessage = false;
            }
        }
        if (clearCommitMessage) this.mirrorAggregateText(root, "");
        if (this.selectedRepositoryRoot !== root) return;
        this.postToWebview({ type: "committed", repositoryRoot: root, clearCommitMessage });
    }

    /** Runs one root-bound commit action while holding the shared commit lease until it settles. */
    private async runCommitActionWithLease(
        commitRepositoryRoot: string,
        operation: (rootGitOps: GitOps) => Promise<void>,
    ): Promise<void> {
        const rootGitOps = this.gitOps.deriveFor(commitRepositoryRoot);
        const release =
            this.commitMessageGenerationCoordinator?.acquireCommitLease(commitRepositoryRoot);
        try {
            await operation(rootGitOps);
        } finally {
            release?.();
        }
    }

    private async handleChangeWorkflowMessage(msg: UnifiedOutbound): Promise<void> {
        const message = msg as unknown as Record<string, unknown>;
        const root =
            typeof message.repositoryRoot === "string" ? message.repositoryRoot : undefined;
        if (!root || !this.findRepository(root)) throw new Error("Unknown changelist repository.");
        await this.changeWorkflow(root).handle(message);
    }

    /** A later repository switch cannot redirect an already dispatched workflow or clear its draft. */
    private changeWorkflow(root: string): ChangeWorkflowHost {
        const previous = this.changeWorkflows.get(root);
        if (previous) return previous;
        const gitOps = this.gitOps.deriveFor(root);
        const current = () => this.selectedRepositoryRoot === root;
        const expectedDraft = this.getStoredCommitDraft(root);
        const workflow = new ChangeWorkflowHost({
            root,
            extensionUri: this.extensionUri,
            workspaceState: this.workspaceState,
            shelfService: this.shelfServiceForRepository?.(root),
            focusView: () => this.panel?.reveal(undefined, false),
            mirrorDraft: (_scope, text) => this.setFromPanelSafely(root, text),
            postScopedCommit: () =>
                this.postToWebview({
                    type: "committed",
                    repositoryRoot: root,
                    clearCommitMessage: false,
                }),
            clearLastCommit: () =>
                vscode.workspace
                    .getConfiguration("intelligit")
                    .get<boolean>("clearLastCommit", true),
            gitOps,
            files: () => ({ files: current() ? this.files : [], epoch: this.filesEpoch }),
            post: (message) => this.postToWebview(message),
            actions: {
                gitOps,
                refreshData: () => (current() ? this.refreshCommitPanelData() : Promise.resolve()),
                refreshGraphData: async () => {
                    if (!current()) return;
                    await this.sendBranches();
                    await this.loadInitial();
                },
                fireWorkingTreeChanged: () => this._onDidChangeWorkingTree.fire(),
                /** Fences fallback aggregate cleanup with the root and text captured when this workflow was created. */
                postCommitted: () =>
                    this.deliverCommitted(root, this.getCommitDraftStorageKey(root), expectedDraft),
                maybeOfferPublishBranch: () => Promise.resolve(),
            },
            runCommit: (operation) => this.runCommitActionWithLease(root, () => operation()),
        });
        this.changeWorkflows.set(root, workflow);
        return workflow;
    }

    /** Registers an undocked request before root-bound asynchronous status validation. */
    private handleGenerateCommitMessage(message: { [key: string]: unknown }): void {
        const repositoryRoot = message.repositoryRoot;
        const requestId = message.requestId;
        if (typeof repositoryRoot !== "string" || typeof requestId !== "string") return;
        const reject = () => this.postInvalidCommitMessageGeneration(repositoryRoot, requestId);
        if (!repositoryRoot || !requestId || typeof message.amend !== "boolean") {
            reject();
            return;
        }
        const coordinator = this.commitMessageGenerationCoordinator;
        if (
            !coordinator ||
            !this.findRepository(repositoryRoot) ||
            repositoryRoot !== this.selectedRepositoryRoot
        ) {
            reject();
            return;
        }
        if (
            !Array.isArray(message.paths) ||
            message.paths.length > UndockedViewProvider.MAX_VISIBLE_COMMIT_CHECKS
        ) {
            reject();
            return;
        }
        let paths: string[];
        try {
            paths = Array.from(new Set(assertRepoPathArray(message.paths, "paths")));
        } catch {
            reject();
            return;
        }
        const amend = message.amend;
        const gitOps = this.gitOps.deriveFor(repositoryRoot);
        coordinator.submit({
            repositoryRoot,
            requestId,
            host: this.commitMessageGenerationHost,
            validate: async (control) => {
                // The post-await active check is the generation cancellation fence.
                // react-doctor-disable-next-line react-doctor/async-defer-await
                const validatedStatusSnapshot = await gitOps.getStatus({ withStats: false });
                if (!control.isActive()) return undefined;
                const selectablePaths = new Set<string>();
                const renameSources = new Set<string>();
                for (const file of validatedStatusSnapshot) {
                    if (file.status !== "!") selectablePaths.add(file.path);
                    if (file.status === "R" && file.sourcePath) renameSources.add(file.sourcePath);
                }
                if (
                    paths.some(
                        (filePath) => !selectablePaths.has(filePath) || renameSources.has(filePath),
                    )
                ) {
                    return undefined;
                }
                if (paths.length === 0 && !amend) return undefined;
                if (amend) {
                    const hasAnyCommits = await gitOps.hasAnyCommits();
                    if (!control.isActive() || !hasAnyCommits) return undefined;
                }
                return { paths, amend, validatedStatusSnapshot };
            },
        });
    }

    /** Cancels only this provider's current correlated attempt for its selected root. */
    private handleCancelCommitMessageGeneration(message: { [key: string]: unknown }): void {
        const repositoryRoot = message.repositoryRoot;
        const requestId = message.requestId;
        if (typeof repositoryRoot !== "string" || typeof requestId !== "string") return;
        const coordinator = this.commitMessageGenerationCoordinator;
        if (
            !repositoryRoot ||
            !requestId ||
            !coordinator ||
            !this.findRepository(repositoryRoot) ||
            repositoryRoot !== this.selectedRepositoryRoot
        ) {
            this.postInvalidCommitMessageGeneration(repositoryRoot, requestId);
            return;
        }
        coordinator.cancel({
            repositoryRoot,
            requestId,
            host: this.commitMessageGenerationHost,
        });
    }

    /** Emits a correlated invalid-request error without routing it through generic webview failures. */
    private postInvalidCommitMessageGeneration(repositoryRoot: string, requestId: string): void {
        this.commitMessageGenerationHost.emit({
            repositoryRoot,
            requestId,
            kind: "error",
            errorKind: "invalidRequest",
        });
    }
    // --- Graph data fetching ------------------------------------------------
    /**
     * Loads the first graph page and ignores stale results from superseded requests.
     */
    private async loadInitial(shouldContinue: () => boolean = () => true): Promise<void> {
        const requestId = ++this.requestSeq;
        this.offset = 0;
        this.loadingMore = false;
        this.logFilters.startFirstPage();
        const filter = this.currentBranch;
        if (filter && !isBranchHistoryFilter(this.branches, filter)) {
            // A filter set from the Tags section is the tag's full ref; only a tag lookup keeps it.
            const keep = await this.tags.isTagHistoryFilter(filter);
            if (requestId !== this.requestSeq || !shouldContinue()) return;
            if (!keep) {
                this.currentBranch = null;
                this.postToWebview({ type: "setSelectedBranch", branch: null });
            }
        }
        try {
            // Stale-request guard must run after both async reads settle.
            // react-doctor-disable-next-line react-doctor/async-defer-await
            const [{ commits, hasMore }, unpushedHashes] = await Promise.all([
                this.readPage(0),
                startAsync(() => this.gitOps.getUnpushedCommitHashes()),
            ]);
            if (requestId !== this.requestSeq || !shouldContinue()) return;
            this.offset = commits.length;
            this.replaceCommitCheckHashScope(commits, unpushedHashes);
            this.postToWebview({
                type: "loadCommits",
                commits,
                hasMore,
                append: false,
                unpushedHashes,
            });
        } catch (err) {
            if (requestId !== this.requestSeq || !shouldContinue()) return;
            const message = getErrorMessage(err);
            vscode.window.showErrorMessage(vscode.l10n.t("Git log error: {message}", { message }));
            this.postToWebview({ type: "loadError", message, append: false });
        }
    }
    /**
     * Appends the next graph page while preventing duplicate pagination against one offset.
     *
     * Nothing is added while a first page is loading (`offset` is 0 until it arrives): a page read
     * from 0 would repeat the newest commits below the old rows. The webview asks again after them.
     */
    private async loadMore(): Promise<void> {
        if (this.loadingMore || this.offset === 0) {
            // Answered with no rows, or the webview would wait for it and never ask again.
            this.postToWebview({
                type: "loadCommits",
                commits: [],
                hasMore: false,
                append: true,
                unpushedHashes: [],
            });
            return;
        }
        this.loadingMore = true;
        const requestId = ++this.requestSeq;
        try {
            // Pagination guard must compare the captured request after async reads settle.
            // react-doctor-disable-next-line react-doctor/async-defer-await
            const [{ commits, hasMore }, unpushedHashes] = await Promise.all([
                this.readPage(this.offset),
                startAsync(() => this.gitOps.getUnpushedCommitHashes()),
            ]);
            if (requestId !== this.requestSeq) return;
            this.offset += commits.length;
            this.addCommitCheckHashScope(commits, unpushedHashes);
            this.postToWebview({
                type: "loadCommits",
                commits,
                hasMore,
                append: true,
                unpushedHashes,
            });
        } catch (err) {
            if (requestId !== this.requestSeq) return;
            const message = getErrorMessage(err);
            vscode.window.showErrorMessage(vscode.l10n.t("Git log error: {message}", { message }));
            this.postToWebview({ type: "loadError", message, append: true });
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

    /** Stores the current text filter, invalidates viewport demand, and reloads page one. */
    private async filterByText(text: string): Promise<void> {
        this.commitCheckDemandSeq += 1;
        this.filterText = text;
        await this.loadInitial();
    }

    /**
     * Fetches one permitted snapshot and posts it only if cache and viewport generations still match.
     *
     * @param hash - Checked commit hash within the selected repository graph.
     * @param demandGeneration - Viewport demand generation that owns the reply.
     * @param force - Whether this webview request must bypass fresh cache layers.
     */
    private async sendCommitChecks(
        hash: string,
        demandGeneration: number,
        force: boolean,
    ): Promise<void> {
        const cacheGeneration = this.commitChecksGeneration;
        // Generation guard must run after the provider returns its snapshot.
        // react-doctor-disable-next-line react-doctor/async-defer-await
        const snapshot = await this.commitChecks.getChecks(hash, { force });
        if (cacheGeneration !== this.commitChecksGeneration) {
            this.commitChecks.clearProviderResolution();
            return;
        }
        if (demandGeneration !== this.commitCheckDemandSeq) return;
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
        msg: Extract<UnifiedOutbound, { type: "requestVisibleCommitChecks" }>,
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
        msg: Extract<UnifiedOutbound, { type: "requestVisibleCommitChecks" }>,
    ): string[] {
        if (!Array.isArray(msg.hashes)) throw new Error("Expected commit-check hashes array.");
        if (msg.hashes.length > UndockedViewProvider.MAX_VISIBLE_COMMIT_CHECKS) {
            throw new Error("Too many visible commit-check hashes.");
        }
        return Array.from(new Set(msg.hashes.map((hash) => assertGitHash(hash, "hashes"))));
    }

    private async openExternalHttpUrl(rawUrl: string): Promise<void> {
        const uri = vscode.Uri.parse(rawUrl);
        if (uri.scheme !== "https" && uri.scheme !== "http") {
            throw new Error("Unsupported commit check URL.");
        }
        await vscode.env.openExternal(uri);
    }
    // --- Commit panel data fetching -----------------------------------------
    /**
     * Validates bulk branch-delete selections from the undocked webview before host dispatch.
     *
     * Branch names and row kinds are resolved through the latest host-owned snapshot so forged webview
     * payloads cannot alter local/remote metadata before command dispatch.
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
        if (!value.every((item): item is string => typeof item === "string")) {
            throw new Error(`Expected string array for '${field}'.`);
        }
        if (value.length === 0) {
            throw new Error(`Expected at least one branch name for '${field}'.`);
        }
        for (const name of value) {
            assertValidBranchName(name);
        }
        return value;
    }

    /**
     * Reloads working-tree files, stashes, selected stash contents, and upstream status through one
     * root-bound GitOps facade.
     *
     * The selected stash is preserved when still present; otherwise the first stash is selected.
     * Non-silent calls emit `refreshing` messages so the undocked UI can show action feedback.
     * The captured root and repository-switch sequence fence every asynchronous continuation so a
     * superseded or ABA repository selection cannot mutate cached state or post a stale snapshot.
     */
    private async refreshCommitPanelData(
        silent = false,
        shouldContinue: () => boolean = () => true,
    ): Promise<void> {
        const repositoryRoot = this.selectedRepositoryRoot;
        const repositorySwitchSeq = this.repositorySwitchSeq;
        const rootGitOps = this.gitOps.deriveFor(repositoryRoot);
        const canUpdate = () =>
            shouldContinue() &&
            repositorySwitchSeq === this.repositorySwitchSeq &&
            repositoryRoot === this.selectedRepositoryRoot;
        if (!silent) this.postToWebview({ type: "refreshing", active: true });
        try {
            // Theme initialization must finish before decorated working-tree files are built.
            // react-doctor-disable-next-line react-doctor/async-parallel, react-doctor/async-defer-await
            await this.iconTheme.initIconThemeData();
            if (!canUpdate()) return;
            // From the store: the webview may ask for the changelists, which makes the host, later.
            const epoch = ChangelistStore.forStorage(this.workspaceState).observerEpoch(
                repositoryRoot,
            );
            // The post-await root guard prevents stale refresh data from being published.
            // react-doctor-disable-next-line react-doctor/async-defer-await
            const status = await rootGitOps.getStatus({ withStats: "lazy" });
            if (!canUpdate()) return;
            // The post-await root guard prevents stale refresh data from being published.
            // react-doctor-disable-next-line react-doctor/async-defer-await
            const files = await this.iconTheme.decorateWorkingFiles(status);
            if (!canUpdate()) return;
            // The post-await root guard prevents stale refresh data from being published.
            // react-doctor-disable-next-line react-doctor/async-defer-await
            const [stashes, currentBranchStatus, shelfState] = await Promise.all([
                rootGitOps.listStashes(),
                this.currentBranchStatus(rootGitOps),
                this.shelfSnapshot().catch(() => ({
                    shelves: this.shelves,
                    catalogGeneration: this.catalogGeneration,
                    selectedShelfId: this.selectedShelfId,
                })),
            ]);
            if (!canUpdate()) return;
            const { folderIcons, iconFonts } = this.iconTheme.getThemeData();
            const hasSelected =
                this.selectedStashIndex !== null &&
                stashes.some((entry) => entry.index === this.selectedStashIndex);
            const selectedStashIndex = hasSelected
                ? this.selectedStashIndex
                : stashes.length > 0
                  ? stashes[0].index
                  : null;
            // The post-await root guard prevents stale refresh data from being published.
            // react-doctor-disable-next-line react-doctor/async-defer-await
            const stashFiles =
                selectedStashIndex !== null
                    ? await this.iconTheme.decorateWorkingFiles(
                          await rootGitOps.getStashFiles(selectedStashIndex),
                      )
                    : [];
            if (!canUpdate()) return;
            // The post-await root guard prevents stale refresh data from being published.
            // react-doctor-disable-next-line react-doctor/async-defer-await
            const cpFolderIconsByName = await this.iconTheme.getFolderIconsByPaths([
                ...files.map((file) => file.path),
                ...stashFiles.map((file) => file.path),
                ...shelfFilePaths(shelfState.shelves),
            ]);
            if (!canUpdate()) return;
            // The post-await root guard prevents stale refresh data from being published.
            // react-doctor-disable-next-line react-doctor/async-defer-await
            const [hasCommits, operation, statsBasis] = await Promise.all([
                rootGitOps.hasAnyCommits(),
                this.operationSnapshotFor(rootGitOps, repositoryRoot),
                this.fileStats.capture(files, rootGitOps, repositoryRoot),
            ]);
            if (!canUpdate()) return;
            this.files = this.fileStats.reset(files, statsBasis);
            this.filesEpoch = epoch;
            void this.changeWorkflows
                .get(repositoryRoot)
                ?.reconcile(files, epoch)
                .catch((error: unknown) => {
                    // The tab may show another repository by now; coming back reconciles again.
                    if (repositoryRoot !== this.selectedRepositoryRoot) return;
                    this.postToWebview({
                        type: "error",
                        repositoryRoot,
                        message: getErrorMessage(error),
                    });
                });
            this.stashes = stashes;
            this.selectedStashIndex = selectedStashIndex;
            this.stashFiles = stashFiles;
            this.shelves = shelfState.shelves;
            this.catalogGeneration = shelfState.catalogGeneration;
            this.selectedShelfId = shelfState.selectedShelfId;
            const uniquePaths = new Set<string>();
            for (const file of files) {
                if (file.status !== "!") uniquePaths.add(file.path);
            }
            const count = uniquePaths.size;
            this._onDidChangeFileCount.fire(count);
            this.lastFileCount = count;
            this.postToWebview({
                type: "update",
                repositoryRoot,
                files: this.files,
                stashes,
                stashFiles,
                selectedStashIndex,
                shelves: this.shelves,
                catalogGeneration: this.catalogGeneration,
                selectedShelfId: this.selectedShelfId,
                folderIcon: folderIcons.folderIcon,
                folderExpandedIcon: folderIcons.folderExpandedIcon,
                folderIconsByName: cpFolderIconsByName,
                iconFonts,
                currentBranchHasUpstream: currentBranchStatus.hasUpstream,
                hasRemotes: currentBranchStatus.hasRemotes,
                currentBranchAhead: currentBranchStatus.ahead,
                currentBranchBehind: currentBranchStatus.behind,
                currentBranchName: currentBranchStatus.name,
                currentBranchUpstream: currentBranchStatus.upstream,
                hasCommits,
                wholeIndexOperationInProgress: operation.activeOperation !== "none",
                ...operation,
            });
        } finally {
            if (!silent && canUpdate()) this.postToWebview({ type: "refreshing", active: false });
        }
    }

    /**
     * Derives the operation state that fences commit-toolbar controls for this repository.
     *
     * Takes the root its caller captured rather than reading `selectedRepositoryRoot` again: a
     * repository switch between the two reads would correlate one repository's active operation
     * with another's rebase manifest and Git directory.
     */
    private async operationSnapshotFor(rootGitOps: GitOps, repositoryRoot: string) {
        return operationSnapshotForRepository({
            gitOps: rootGitOps,
            repositoryRoot,
            interactiveRebaseStorageRoot: this.interactiveRebaseStorageRoot,
        });
    }
    // --- Branch sending -----------------------------------------------------
    /**
     * Sends cached branches with folder icons derived from branch path segments.
     *
     * A caller that has just read the branches passes them as `justRead`, so Git is not asked for
     * them again to describe the current one.
     */
    private async sendBranches(
        shouldContinue: () => boolean = () => true,
        justRead?: Branch[],
    ): Promise<void> {
        if (!shouldContinue()) return;
        // react-doctor-disable-next-line react-doctor/async-defer-await
        const [folderIconsByName, currentBranchStatus] = await Promise.all([
            this.iconTheme.getFolderIconsByBranches(this.branches),
            this.currentBranchStatus(
                justRead && {
                    getBranches: () => Promise.resolve(justRead),
                    getRemotes: () => this.gitOps.getRemotes(),
                },
            ),
        ]);
        if (!shouldContinue()) return;
        this.branchFolderIconsByName = folderIconsByName;
        const { folderIcons, iconFonts } = this.iconTheme.getThemeData();
        this.postToWebview({
            type: "setBranches",
            branches: this.branches,
            worktrees: this.worktrees,
            folderIcon: folderIcons.folderIcon,
            folderExpandedIcon: folderIcons.folderExpandedIcon,
            folderIconsByName,
            iconFonts,
            currentBranchHasUpstream: currentBranchStatus.hasUpstream,
            hasRemotes: currentBranchStatus.hasRemotes,
            currentBranchAhead: currentBranchStatus.ahead,
            currentBranchBehind: currentBranchStatus.behind,
            currentBranchName: currentBranchStatus.name,
            currentBranchUpstream: currentBranchStatus.upstream,
            commitChecksEnabled: this.commitChecksSettings?.enabled ?? true,
            // The CI column ships hidden: off while the Checks tab switch is off (Phase 18 removes this).
            ...(isE2eControlChannelActive() &&
                this.commitChecksSettings?.showCiColumn === true && { showCiColumn: true }),
        });
    }

    /**
     * Resolves branch and remote state through the supplied repository facade.
     *
     * Refresh callers pass their captured facade so branch metadata cannot come from a later root.
     */
    private async currentBranchStatus(
        gitOps: Pick<GitOps, "getBranches" | "getRemotes"> = this.gitOps,
    ): Promise<{
        hasUpstream: boolean;
        hasRemotes: boolean;
        ahead: number;
        behind: number;
        name: string | null;
        upstream: string | null;
    }> {
        const [branches, remotes] = await Promise.all([gitOps.getBranches(), gitOps.getRemotes()]);
        const currentBranch = branches.find((branch) => branch.isCurrent && !branch.isRemote);
        const upstream = currentBranch?.upstream?.trim() || null;
        return {
            hasUpstream: upstream !== null,
            hasRemotes: remotes.length > 0,
            ahead: currentBranch?.ahead ?? 0,
            behind: currentBranch?.behind ?? 0,
            name: currentBranch?.name ?? null,
            upstream,
        };
    }

    // --- Commit detail ------------------------------------------------------
    /**
     * Posts cached commit detail state, or an explicit clear message when no commit is selected.
     */
    private postCommitDetailState(): void {
        const { folderIcons, iconFonts } = this.iconTheme.getThemeData();
        if (this.selectedCommitDetail) {
            const payload: UnifiedInbound = {
                type: "setCommitDetail",
                detail: this.selectedCommitDetail,
                folderIcon: folderIcons.folderIcon,
                folderExpandedIcon: folderIcons.folderExpandedIcon,
                folderIconsByName: this.folderIconsByName,
                iconFonts,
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
        this.postToWebview(
            this.commitDetailLoading
                ? { type: "clearCommitDetail", loading: true }
                : { type: "clearCommitDetail" },
        );
    }
    /**
     * Decorates commit detail rows and stores them only if the request is still current.
     */
    private async decorateAndStoreCommitDetail(
        detail: CommitDetail,
        requestId: number,
    ): Promise<void> {
        // Decoration can become stale while awaiting; requestId is checked immediately after.
        // react-doctor-disable-next-line react-doctor/async-defer-await
        const decorated = await this.iconTheme.decorateCommitDetailWithFolderIcons(detail);
        if (requestId !== this.commitDetailSeq) return;
        this.selectedCommitDetail = decorated.detail;
        this.folderIconsByName = decorated.folderIconsByName;
        this.postCommitDetailState();
    }
    // --- HTML generation ----------------------------------------------------
    /**
     * Builds the undocked shell HTML with webview-scoped script and resource URIs.
     */
    private getHtml(webview: vscode.Webview): string {
        return buildWebviewShellHtml({
            extensionUri: this.extensionUri,
            webview,
            scriptFile: "webview-undocked.js",
            title: vscode.l10n.t("IntelliGit"),
            backgroundVar: "var(--vscode-editor-background)",
        });
    }
    // --- Commit draft persistence -------------------------------------------
    /**
     * Builds the repository-scoped workspace-state key for the undocked commit draft.
     */
    private getCommitDraftStorageKey(repositoryRoot = this.selectedRepositoryRoot): string {
        return `${UndockedViewProvider.COMMIT_DRAFT_KEY_PREFIX}${repositoryRoot}`;
    }
    /** Restores the explicit All draft for the requested repository, with a bounded legacy fallback when metadata is refused. */
    private getStoredCommitDraft(repositoryRoot = this.selectedRepositoryRoot): string {
        return readAggregateDraft(
            this.workspaceState,
            this.getCommitDraftStorageKey(repositoryRoot),
        );
    }
    /** Compatibility messages address All and cannot replace the focused named-list mirror. */
    private mirrorAggregateText(root: string | undefined, message: string): void {
        if (root && ChangelistStore.forStorage(this.workspaceState).mirrorScope(root) === "all")
            this.setFromPanelSafely(root, message);
    }

    private setFromPanelSafely(root: string | undefined, message: string): void {
        if (!root) return;
        try {
            this.nativeCommitInputBridge.setFromPanel(root, message);
        } catch (error: unknown) {
            console.error("[IntelliGit] Failed to mirror commit draft:", error);
        }
    }

    /** Captures the repository and All draft before reading HEAD; a switch or competing draft edit prevents stale replacement. */
    private async handleGetLastCommitMessage(): Promise<void> {
        const repositoryRoot = this.selectedRepositoryRoot;
        const switchSeq = this.repositorySwitchSeq;
        const store = ChangelistStore.forStorage(this.workspaceState);
        const expected = store.draft(repositoryRoot, "all");
        const lastMsg = await this.gitOps.deriveFor(repositoryRoot).getLastCommitMessage();
        if (this.repositorySwitchSeq !== switchSeq) return;
        await store.saveDraft(repositoryRoot, "all", expected, lastMsg);
        if (store.mirrorScope(repositoryRoot) === "all")
            this.setFromPanelSafely(repositoryRoot, lastMsg);
        this.postToWebview({ type: "lastCommitMessage", repositoryRoot, message: lastMsg });
    }
    /**
     * Sends validated persisted column widths before the webview performs layout writes.
     */
    private sendPersistedColumnWidths(): void {
        const saved = migratePersistedColumnWidths(
            this.workspaceState?.get(UndockedViewProvider.COLUMN_WIDTHS_KEY),
        );
        if (
            saved &&
            Number.isFinite(saved.repositoryWidth) &&
            Number.isFinite(saved.branchWidth) &&
            Number.isFinite(saved.graphWidth) &&
            Number.isFinite(saved.infoWidth) &&
            Number.isFinite(saved.commitPanelWidth)
        ) {
            this.postToWebview({
                type: "columnWidths",
                repositoryWidth: saved.repositoryWidth,
                branchWidth: saved.branchWidth,
                graphWidth: saved.graphWidth,
                infoWidth: saved.infoWidth,
                commitPanelWidth: saved.commitPanelWidth,
            });
        }
    }
    /**
     * Posts layout settings that depend on IntelliGit and VS Code workbench configuration.
     */
    private sendSettings(): void {
        this.postToWebview({
            type: "settings",
            commitWindowPosition: this.resolveCommitWindowPosition(),
        });
    }
    /**
     * Resolves the commit-panel side, falling back to the VS Code sidebar location for `auto`.
     */
    private resolveCommitWindowPosition(): "left" | "right" {
        const config = vscode.workspace.getConfiguration();
        const rawPosition = config.get<string>("intelligit.commitWindowPosition") ?? "auto";
        if (rawPosition === "left" || rawPosition === "right") return rawPosition;
        return config.get<string>("workbench.sideBar.location") === "right" ? "right" : "left";
    }
    // --- Theme change listeners ---------------------------------------------
    /**
     * Refreshes theme data from listeners without leaking rejected promises into VS Code callbacks.
     */
    private refreshThemeDataWithErrorHandling(): void {
        this.refreshThemeData().catch((err) => {
            const message = getErrorMessage(err);
            vscode.window.showErrorMessage(
                vscode.l10n.t("IntelliGit error: {message}", { message }),
            );
            this.postToWebview({ type: "error", message });
        });
    }
    /**
     * Reloads icon theme metadata and re-sends branch/compared file/detail decoration to the webview.
     */
    private async refreshThemeData(): Promise<void> {
        // Theme refresh must complete before branch/detail decorations are recalculated.
        // react-doctor-disable-next-line react-doctor/async-defer-await
        await this.iconTheme.initIconThemeData();
        await this.sendBranches();
        await this.compare.iconThemeChanged();
        if (!this.selectedCommitDetail) {
            this.postCommitDetailState();
            return;
        }
        const requestId = ++this.commitDetailSeq;
        await this.decorateAndStoreCommitDetail(this.selectedCommitDetail, requestId);
    }
    private registerThemeChangeListeners(): void {
        this.themeChangeDisposables.push(
            ...registerThemeChangeListeners(() => this.refreshThemeDataWithErrorHandling()),
            vscode.workspace.onDidChangeConfiguration((event) => {
                if (
                    event.affectsConfiguration("intelligit.commitWindowPosition") ||
                    event.affectsConfiguration("workbench.sideBar.location")
                ) {
                    this.sendSettings();
                }
            }),
        );
    }
    private disposeThemeChangeDisposables(): void {
        disposeAll(this.themeChangeDisposables);
    }
    // --- Webview helpers ----------------------------------------------------
    /**
     * Posts a validated rebase-dialog request only to this undocked panel instance.
     *
     * Resolves to the webview delivery result, so a caller that already registered a one-shot
     * request can retract it instead of leaving the user with neither a dialog nor an error.
     */
    async showRebaseDialog(
        message: Extract<UnifiedInbound, { type: "showRebaseDialog" }>,
    ): Promise<boolean> {
        const panel = this.panel;
        if (!panel) return false;
        const delivered = await panel.webview.postMessage(message);
        return delivered;
    }

    /**
     * A missing panel is deliberately silent -- a closed panel is an ordinary state, not a fault.
     * A message the panel refuses or rejects is not; see {@link postWebviewMessage}.
     */
    private postToWebview(msg: UnifiedInbound): void {
        const panel = this.panel;
        if (!panel) return;
        postWebviewMessage(panel.webview, msg, "Undocked panel");
    }
}
