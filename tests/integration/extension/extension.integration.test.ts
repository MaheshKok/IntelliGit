import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
    PullUpdateOptions,
    PullUpdatePreparation,
    PullUpdateResult,
} from "../../../src/git/updateWithLocalChanges";
import { interpolateL10n } from "../../helpers/l10nTestHelper";
import { fixturePath } from "../../helpers/fixturePaths";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

/** Command callback shape captured by the VS Code command-registration mock. */
type CommandHandler = (...args: unknown[]) => unknown;

/** Only a full hash is taken as the commit the user saw. */
const FULL_HASH = "a1b2c3d4".repeat(5);
const registeredCommands = new Map<string, CommandHandler>();
const mockDisposables: Array<{ dispose: () => void }> = [];
const executeCommandFallback = vi.fn(async () => undefined);
const showInformationMessage = vi.fn(async () => undefined);
const showErrorMessage = vi.fn(async () => undefined);
const showWarningMessage = vi.fn(
    async (_msg?: string, _opts?: unknown, ...items: string[]) => items[0],
);
const showInputBox = vi.fn(async (opts?: { prompt?: string; value?: string }) => {
    if (!opts?.prompt) return "input";
    if (opts.prompt.includes("New branch")) return "feature/new";
    if (opts.prompt.includes("New tag")) return "v1.0.0";
    if (opts.prompt.includes("Rename")) return "renamed-branch";
    if (opts.prompt.includes("Edit commit message")) return "edited message";
    return "input";
});
const showSaveDialog = vi.fn(async () => ({ fsPath: "/tmp/patch.diff", path: "/tmp/patch.diff" }));
const showOpenDialog = vi.fn(async () => [{ fsPath: "/tmp", path: "/tmp" }]);
const showQuickPick = vi.fn(async (items: unknown[]) => items[0]);
const showTextDocument = vi.fn(async () => undefined);
const openTextDocument = vi.fn(async (arg: unknown) => arg);
const writeFile = vi.fn(async () => undefined);
const clipboardWriteText = vi.fn(async () => undefined);
const createOutputChannel = vi.fn(() => ({ appendLine: vi.fn() }));
const withProgress = vi.fn(
    async (
        _options: unknown,
        task: (
            progress: { report: ReturnType<typeof vi.fn> },
            token: {
                isCancellationRequested: boolean;
                onCancellationRequested: ReturnType<typeof vi.fn>;
            },
        ) => Promise<unknown>,
    ) =>
        task(
            { report: vi.fn() },
            { isCancellationRequested: false, onCancellationRequested: vi.fn() },
        ),
);
const registerWebviewViewProvider = vi.fn(() => ({ dispose: vi.fn() }));
const registerWebviewPanelSerializer = vi.fn(() => ({ dispose: vi.fn() }));
const registerTextDocumentContentProvider = vi.fn(() => ({ dispose: vi.fn() }));
const registerCustomEditorProvider = vi.fn(() => ({ dispose: vi.fn() }));
const createTerminal = vi.fn(() => ({ show: vi.fn(), sendText: vi.fn() }));
type MockWorkspaceUri = { fsPath: string; path: string };
type TextDocumentChangeListener = (event: { document: { uri: MockWorkspaceUri } }) => void;
type TextDocumentSaveListener = (document: { uri: MockWorkspaceUri }) => void;
type WorkspaceFilesListener = (event: { files: MockWorkspaceUri[] }) => void;
type WorkspaceRenameListener = (event: {
    files: Array<{ oldUri: MockWorkspaceUri; newUri: MockWorkspaceUri }>;
}) => void;

const textDocListeners: TextDocumentChangeListener[] = [];
const activeTextEditorListeners: Array<(editor?: { document: { uri: unknown } }) => void> = [];
const workspaceFolderListeners: Array<() => Promise<void> | void> = [];
let activeTextEditor: { document: { uri: unknown } } | undefined;
const closeDocListeners: Array<
    (document: { uri: { scheme: string; toString: () => string } }) => void
> = [];
const saveDocListeners: TextDocumentSaveListener[] = [];
const createFileListeners: WorkspaceFilesListener[] = [];
const deleteFileListeners: WorkspaceFilesListener[] = [];
const renameFileListeners: WorkspaceRenameListener[] = [];
const authSessionListeners: Array<(event: { provider: { id: string } }) => void> = [];
const configurationValues = new Map<string, unknown>();
const configurationUpdate = vi.fn(async (key: string, value: unknown) => {
    configurationValues.set(key, value);
});
/** Node `fs.watch` callback shape used by refresh-service integration mocks. */
type FsWatchCallback = (...args: unknown[]) => void;
const fsWatchCallbacks: FsWatchCallback[] = [];
/** Minimal native tree-view shape needed for badge and description assertions. */
type MockTreeView = {
    badge?: { value: number; tooltip?: string };
    description?: string;
    dispose: ReturnType<typeof vi.fn>;
};
const createdTreeViews = new Map<string, MockTreeView>();
const initialTreeViewBadges = new Map<string, MockTreeView["badge"]>();
/** Built-in Git extension repository subset used by activation refresh tests. */
type MockGitRepository = {
    rootUri: { fsPath: string; path: string };
    onDidChangeState: ReturnType<typeof vi.fn>;
};
const gitRepositoryStateListeners: Array<() => void> = [];
const gitOpenRepositoryListeners: Array<(repository: MockGitRepository) => void> = [];
const gitCloseRepositoryListeners: Array<(repository: MockGitRepository) => void> = [];
const mockGitRepository: MockGitRepository = {
    rootUri: { fsPath: "/repo", path: "/repo" },
    onDidChangeState: vi.fn((listener: () => void) => {
        gitRepositoryStateListeners.push(listener);
        return { dispose: vi.fn() };
    }),
};
const mockGitApi = {
    repositories: [mockGitRepository],
    onDidOpenRepository: vi.fn((listener: (repository: MockGitRepository) => void) => {
        gitOpenRepositoryListeners.push(listener);
        return { dispose: vi.fn() };
    }),
    onDidCloseRepository: vi.fn((listener: (repository: MockGitRepository) => void) => {
        gitCloseRepositoryListeners.push(listener);
        return { dispose: vi.fn() };
    }),
};
const vscodeGitGetAPI = vi.fn(() => mockGitApi);
const vscodeGitActivate = vi.fn(async () => ({
    getAPI: vscodeGitGetAPI,
}));

let workspaceFolders: Array<{ uri: { fsPath: string; path: string } }> | undefined = [
    { uri: { fsPath: "/repo", path: "/repo" } },
];

/** Disposable mock that runs a provided cleanup callback. */
class MockDisposable {
    constructor(private readonly fn: () => void) {}
    /** Runs the captured cleanup callback used by VS Code disposable mocks. */
    dispose(): void {
        this.fn();
    }
}

/** Synchronous event emitter mock matching VS Code's listener registration contract. */
class MockEventEmitter<T> {
    private listeners: Array<(value: T) => void> = [];
    readonly event = (listener: (value: T) => void) => {
        this.listeners.push(listener);
        return { dispose: vi.fn() };
    };
    /** Synchronously emits events so integration tests can assert immediate side effects. */
    fire(value: T): void {
        for (const listener of this.listeners) listener(value);
    }
    dispose = vi.fn();
}

/** Full object ID `git rev-parse HEAD` resolves to; the short form appears only in view payloads. */
const HEAD_OID = "feed1234abcdef0123456789abcdef0123456789";
/** Full object ID `git rev-parse --verify <selected>^` resolves to in command fixtures. */
const PARENT_OID = "0123456789abcdef0123456789abcdef01234567";

/** Provides deterministic Git command output for extension activation command tests. */
const defaultExecutorRunImpl = async (args: string[]) => {
    if (args[0] === "bisect") throw new Error("not bisecting");
    if (args[0] === "symbolic-ref") return "refs/heads/main";
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return "main";
    if (args[1] === "--abbrev-ref=strict") return args[2].replace(/^refs\/(heads|remotes)\//, "");
    if (args[0] === "rev-parse" && args[2]?.startsWith("refs/heads/")) return FULL_HASH;
    if (args[0] === "rev-parse" && args[1] === "--verify") return PARENT_OID;
    if (args[0] === "rev-parse" && args[1] === "HEAD") return HEAD_OID;
    if (args[0] === "format-patch") return "patch-content";
    if (args[0] === "status" && args[1] === "--porcelain") return "";
    if (args[0] === "rev-list" && args[1] === "--reverse" && args[2] === "--parents") {
        return ["a1b2c3d4 parent0", "feed1234 a1b2c3d4"].join("\n");
    }
    if (args[0] === "log" && args.includes("--format=%B")) return "current commit body";
    if (args[0] === "log" && args.includes("--format=%s")) return "first commit\nsecond commit";
    if (args[0] === "rev-list" && args[1] === "--count") return "2";
    // No remote has the commit.
    if (args[0] === "rev-list" && args.at(-1) === "--remotes") return args[2];
    if (args[0] === "rev-list" && args[1] === "--parents") {
        const hash = args[args.length - 1];
        if (hash === "deadbee") return `${hash} parent1 parent2`;
        return `${hash} parent1`;
    }
    if (args[0] === "merge-base" && args.includes("feature-unmerged")) {
        throw new Error("not ancestor");
    }
    if (args[0] === "branch" && args[1] === "-d" && args[2] === "feature-force") {
        throw new Error("not fully merged");
    }
    return "";
};
const executorRun = vi.fn(defaultExecutorRunImpl);
const defaultExecutorRunBinaryImpl = async (args: string[]) => {
    // The settings that name branches on the server: Git's default fetch refspec for `origin`.
    if (args[0] === "config" && args.includes("--get-regexp")) {
        return {
            stdout: Buffer.from("remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*\0"),
            truncated: false,
        };
    }
    const range = args.at(-1) ?? "";
    const baseHash = range.split("^", 1)[0] || "a".repeat(40);
    if (args[0] === "log") {
        return {
            stdout: Buffer.from(
                [
                    baseHash,
                    "Ada Lovelace",
                    "2026-08-01T12:00:00.000Z",
                    "first commit",
                    "feed1234",
                    "Grace Hopper",
                    "2026-08-01T13:00:00.000Z",
                    "second commit",
                    "",
                ].join("\0"),
            ),
            truncated: false,
        };
    }
    return { stdout: Buffer.from(`${baseHash}\n`), truncated: false };
};
const executorRunBinary = vi.fn(defaultExecutorRunBinaryImpl);
const notifyGitSuccessSafely = vi.fn();

const gitOpsState = {
    controlTargetHistory: vi.fn(),
    isRepository: vi.fn(async () => true),
    getRepositoryRoot: vi.fn(async () => "/repo"),
    getBranches: vi.fn(async () => [
        {
            name: "main",
            hash: "feed1234",
            isRemote: false,
            isCurrent: true,
            upstream: "origin/main",
            ahead: 0,
            behind: 0,
        },
        {
            name: "feature-local",
            hash: "a1b2c3d4",
            isRemote: false,
            isCurrent: false,
            ahead: 0,
            behind: 0,
        },
        {
            name: "origin/main",
            hash: "feed1234",
            isRemote: true,
            isCurrent: false,
            remote: "origin",
            ahead: 0,
            behind: 0,
        },
        {
            name: "origin/feature-remote",
            hash: "a1b2c3d4",
            isRemote: true,
            isCurrent: false,
            remote: "origin",
            ahead: 0,
            behind: 0,
        },
        {
            name: "origin/force-fail",
            hash: "abc123",
            isRemote: true,
            isCurrent: false,
            remote: "origin",
            ahead: 0,
            behind: 0,
        },
    ]),
    getCommitChanges: vi.fn(
        async (_request: unknown, _isCurrent?: unknown, _signal?: AbortSignal): Promise<unknown> =>
            undefined,
    ),
    getCommitDetail: vi.fn(async (hash: string) => ({
        hash,
        shortHash: hash.slice(0, 7),
        message: "msg",
        body: "",
        author: "Mahesh",
        email: "m@example.com",
        date: "2026-02-19T00:00:00Z",
        parentHashes: [],
        refs: [],
        files: [],
    })),
    getUnpushedCommitHashes: vi.fn(async () => ["a1b2c3d4", "feed1234", "deadbee"]),
    getFileContentAtRef: vi.fn(async (_filePath: string, ref: string) => `content:${ref}`),
    rollbackFiles: vi.fn(async () => undefined),
    stashSave: vi.fn(async () => "saved"),
    getFileHistory: vi.fn(async () => "history"),
    hasUncommittedChanges: vi.fn(async () => false),
    getStatus: vi.fn(async () => []),
    listStashes: vi.fn(async () => []),
    getStashFiles: vi.fn(async () => []),
    getConflictedFiles: vi.fn(async () => []),
    getConflictFilesDetailed: vi.fn(async () => []),
    acceptConflictSide: vi.fn(async () => undefined),
    abortMerge: vi.fn(async () => undefined),
    getConflictFileVersions: vi.fn(async () => ({ base: "", ours: "", theirs: "" })),
    hasWholeIndexOperationInProgress: vi.fn(async () => false),
    getActiveOperation: vi.fn(async () => "none"),
    stageFile: vi.fn(async () => undefined),
    push: vi.fn(async () => ""),
    pullRebase: vi.fn(async () => ""),
    preparePullWithLocalChanges: vi.fn(
        async (repositoryRoot: string): Promise<PullUpdatePreparation> => ({
            kind: "ready",
            context: {
                repositoryRoot,
                branch: "main",
                head: "a".repeat(40),
                upstream: "refs/remotes/origin/main",
                dirty: false,
            },
        }),
    ),
    pullPreservingLocalChanges: vi.fn(
        async (_options: PullUpdateOptions): Promise<PullUpdateResult> => ({ kind: "complete" }),
    ),
};

const deleteFileWithFallback = vi.fn(async () => true);
/** Extension context subset used by activation integration tests. */
type MockExtensionContext = {
    extensionUri: { fsPath: string; path: string };
    workspaceState?: {
        get: <T>(key: string, defaultValue?: T) => T | undefined;
        keys: () => readonly string[];
        update: ReturnType<typeof vi.fn>;
    };
    subscriptions: Array<{ dispose: () => void }>;
};

let latestCommitGraphProvider: MockCommitGraphViewProvider | undefined;
let latestSidebarGraphProvider: MockCommitGraphViewProvider | undefined;
let latestCommitPanelProvider: MockCommitPanelViewProvider | undefined;
let latestCommitInfoProvider: MockCommitInfoViewProvider | undefined;
let latestUndockedProvider: MockUndockedViewProvider | undefined;
let commitPanelRefreshHook:
    ((provider: MockCommitPanelViewProvider) => void | Promise<void>) | undefined;

/** Captures the most recently constructed undocked provider for cross-surface assertions. */
function updateLatestUndockedProvider(provider: MockUndockedViewProvider): void {
    latestUndockedProvider = provider;
}

/** Commit graph provider mock with event emitters exposed for host-command tests. */
class MockCommitGraphViewProvider {
    static readonly viewType = "intelligit.commitGraph";
    static readonly sidebarViewType = "intelligit.sidebarGraph";
    private commitSelectedEmitter = new MockEventEmitter<string>();
    private branchFilterEmitter = new MockEventEmitter<string | null>();
    private branchActionEmitter = new MockEventEmitter<{
        action: string;
        branchName: string;
        isRemote: boolean;
    }>();
    private deleteBranchesEmitter = new MockEventEmitter<Array<{ name: string } | string>>();
    private commitActionEmitter = new MockEventEmitter<{
        action: string;
        hash: string;
    }>();
    private rebaseDialogSubmitEmitter = new MockEventEmitter<{
        requestId: string;
        entries: unknown[];
    }>();
    private rebaseDialogCancelEmitter = new MockEventEmitter<{ requestId: string }>();
    private openCommitFileDiffEmitter = new MockEventEmitter<{
        commitHash: string;
        filePath: string;
    }>();
    private openCommitInChecksEmitter = new MockEventEmitter<string>();
    private findCiBreakInChecksEmitter = new MockEventEmitter<unknown[]>();

    constructor(
        _uri: unknown,
        _gitOps: unknown,
        _credentialStore: unknown,
        readonly options?: {
            scriptFile?: string;
            title?: string;
            ciRepoKey?: () => string;
            relayRepoKey?: () => string;
        },
    ) {
        if (options?.scriptFile === "webview-compactcommitgraph.js") {
            latestSidebarGraphProvider = this;
        } else {
            latestCommitGraphProvider = this;
        }
    }
    onCommitSelected = this.commitSelectedEmitter.event;
    onBranchFilterChanged = this.branchFilterEmitter.event;
    onBranchAction = this.branchActionEmitter.event;
    private tagActionEmitter = new MockEventEmitter<{ action: string; tagName: string }>();
    onTagAction = this.tagActionEmitter.event;
    onDeleteBranches = this.deleteBranchesEmitter.event;
    onCommitAction = this.commitActionEmitter.event;
    onRebaseDialogSubmit = this.rebaseDialogSubmitEmitter.event;
    onRebaseDialogCancel = this.rebaseDialogCancelEmitter.event;
    onOpenCommitFileDiff = this.openCommitFileDiffEmitter.event;
    onOpenCommitInChecks = this.openCommitInChecksEmitter.event;
    onFindCiBreakInChecks = this.findCiBreakInChecksEmitter.event;
    private commitChangesRequestedEmitter = new MockEventEmitter<unknown>();
    onCommitChangesRequested = this.commitChangesRequestedEmitter.event;
    getCommitCiDetail = vi.fn(async () => undefined);
    loadedCommits = vi.fn((): unknown[] => []);
    ciDetailSource = vi.fn((repoKey: () => string) => ({
        repoKey,
        getDetail: (...args: unknown[]) => this.getCommitCiDetail(...(args as [])),
        bisect: { source: {}, loaded: () => this.loadedCommits() },
    }));
    headChecksSource = vi.fn(() => ({}));
    openChecksTab = vi.fn();
    setBranches = vi.fn();
    refresh = vi.fn(async () => undefined);
    clearChecksCache = vi.fn();
    filterByBranch = vi.fn(async () => undefined);
    resetFilters = vi.fn();
    setCommitDetail = vi.fn();
    clearCommitDetail = vi.fn();
    setRepositoryLabel = vi.fn();
    setShowRepositoryLabel = vi.fn();
    /** Mirrors the real provider's delivery contract: true only while a webview is live. */
    showRebaseDialog = vi.fn(() => true);
    dispose = vi.fn();

    /** Emits commit selection from the mocked graph provider. */
    emitCommitSelected(hash: string): void {
        this.commitSelectedEmitter.fire(hash);
    }
    /** Emits branch filter changes from the mocked graph provider. */
    emitBranchFilterChanged(value: string | null): void {
        this.branchFilterEmitter.fire(value);
    }
    /** Emits branch-menu actions from the mocked graph provider. */
    emitBranchAction(payload: { action: string; branchName: string; isRemote: boolean }): void {
        this.branchActionEmitter.fire(payload);
    }
    /** Emits tag-menu actions from the mocked graph provider. */
    emitTagAction(payload: { action: string; tagName: string }): void {
        this.tagActionEmitter.fire(payload);
    }
    /** Emits bulk branch deletion from the mocked graph provider. */
    emitDeleteBranches(branches: Array<{ name: string } | string>): void {
        this.deleteBranchesEmitter.fire(branches);
    }
    /** Emits commit-row actions from the mocked graph provider. */
    emitCommitAction(payload: { action: string; hash: string }): void {
        this.commitActionEmitter.fire(payload);
    }
    /** Emits an interactive-rebase dialog submission from this mocked graph provider. */
    emitRebaseDialogSubmit(payload: { requestId: string; entries: unknown[] }): void {
        this.rebaseDialogSubmitEmitter.fire(payload);
    }
    /** Emits an interactive-rebase dialog cancellation from this mocked graph provider. */
    emitRebaseDialogCancel(payload: { requestId: string }): void {
        this.rebaseDialogCancelEmitter.fire(payload);
    }
    /** Emits file-diff requests from the mocked graph provider. */
    emitOpenCommitFileDiff(payload: { commitHash: string; filePath: string }): void {
        this.openCommitFileDiffEmitter.fire(payload);
    }
    /** Emits an Open in Checks request from the mocked graph provider's badge popover. */
    emitOpenCommitInChecks(hash: string): void {
        this.openCommitInChecksEmitter.fire(hash);
    }
    /** Emits a "Find where CI broke" range from the mocked compact graph's row menu. */
    emitFindCiBreakInChecks(commits: unknown[]): void {
        this.findCiBreakInChecksEmitter.fire(commits);
    }
}

/** Commit info provider mock for file-diff event plumbing. */
class MockCommitInfoViewProvider {
    static readonly viewType = "intelligit.commitFiles";
    constructor() {
        latestCommitInfoProvider = this;
    }
    private openCommitFileDiffEmitter = new MockEventEmitter<{
        commitHash: string;
        filePath: string;
    }>();
    setCommitDetail = vi.fn();
    clear = vi.fn();
    setCiSource = vi.fn();
    setCommitFileStatsSource = vi.fn();
    openChecksTab = vi.fn();
    startCiBisect = vi.fn();
    refreshChecksTab = vi.fn();
    onOpenCommitFileDiff = this.openCommitFileDiffEmitter.event;
    private commitChangesRequestedEmitter = new MockEventEmitter<unknown>();
    onCommitChangesRequested = this.commitChangesRequestedEmitter.event;
    dispose = vi.fn();
}

/** Commit panel provider mock for selection, branch, file-count, and working-tree events. */
class MockCommitPanelViewProvider {
    static readonly viewType = "intelligit.commitPanel";
    private fileCountEmitter = new MockEventEmitter<number>();
    private workingTreeEmitter = new MockEventEmitter<void>();
    private commitSelectedEmitter = new MockEventEmitter<string>();
    private branchFilterEmitter = new MockEventEmitter<string | null>();
    private branchActionEmitter = new MockEventEmitter<{
        action: string;
        branchName: string;
        isRemote: boolean;
    }>();
    private commitActionEmitter = new MockEventEmitter<{
        action: string;
        hash: string;
    }>();
    private rebaseDialogSubmitEmitter = new MockEventEmitter<{
        requestId: string;
        entries: unknown[];
    }>();
    private rebaseDialogCancelEmitter = new MockEventEmitter<{ requestId: string }>();
    private rebaseControlEmitter = new MockEventEmitter<{
        action: "continue" | "abort";
        repositoryRoot?: string;
    }>();
    private openCommitFileDiffEmitter = new MockEventEmitter<{
        commitHash: string;
        filePath: string;
    }>();
    constructor(_uri: unknown, _gitOps: unknown) {
        latestCommitPanelProvider = this;
    }
    onDidChangeFileCount = this.fileCountEmitter.event;
    onDidChangeWorkingTree = this.workingTreeEmitter.event;
    onCommitSelected = this.commitSelectedEmitter.event;
    onBranchFilterChanged = this.branchFilterEmitter.event;
    onBranchAction = this.branchActionEmitter.event;
    onCommitAction = this.commitActionEmitter.event;
    onRebaseDialogSubmit = this.rebaseDialogSubmitEmitter.event;
    onRebaseDialogCancel = this.rebaseDialogCancelEmitter.event;
    onRebaseControl = this.rebaseControlEmitter.event;
    onOpenCommitFileDiff = this.openCommitFileDiffEmitter.event;
    refresh = vi.fn(async () => {
        await commitPanelRefreshHook?.(this);
    });
    refreshSilent = vi.fn(async () => {
        await commitPanelRefreshHook?.(this);
    });
    getLastKnownFileCount = vi.fn(() => 0);
    refreshFileCountFor = vi.fn(async () => undefined);
    setRepositories = vi.fn();
    setRepositoryRootUri = vi.fn();
    setRepositoryLabel = vi.fn();
    setBranches = vi.fn();
    setCommitDetail = vi.fn();
    clearCommitDetail = vi.fn();
    /** Mirrors the real provider's delivery contract: true only while a webview is live. */
    showRebaseDialog = vi.fn(() => true);
    dispose = vi.fn();
    /** Emits changed-file counts from the mocked commit panel. */
    emitFileCount(count: number): void {
        this.fileCountEmitter.fire(count);
    }
    /** Emits working-tree changes from the mocked commit panel. */
    emitWorkingTreeChanged(): void {
        this.workingTreeEmitter.fire(undefined);
    }
    /** Emits commit selection from the mocked commit panel. */
    emitCommitSelected(hash: string): void {
        this.commitSelectedEmitter.fire(hash);
    }
    /** Emits branch filter changes from the mocked commit panel. */
    emitBranchFilterChanged(value: string | null): void {
        this.branchFilterEmitter.fire(value);
    }
    /** Emits branch actions from the mocked commit panel. */
    emitBranchAction(payload: { action: string; branchName: string; isRemote: boolean }): void {
        this.branchActionEmitter.fire(payload);
    }
    /** Emits commit-row actions from the mocked commit panel. */
    emitCommitAction(payload: { action: string; hash: string }): void {
        this.commitActionEmitter.fire(payload);
    }
    /** Emits an interactive-rebase dialog submission from this mocked commit panel. */
    emitRebaseDialogSubmit(payload: { requestId: string; entries: unknown[] }): void {
        this.rebaseDialogSubmitEmitter.fire(payload);
    }
    /** Emits an interactive-rebase dialog cancellation from this mocked commit panel. */
    emitRebaseDialogCancel(payload: { requestId: string }): void {
        this.rebaseDialogCancelEmitter.fire(payload);
    }
    /** Delivers the real docked control event to activation's pending-first dispatcher. */
    emitRebaseControl(payload: { action: "continue" | "abort"; repositoryRoot?: string }): void {
        this.rebaseControlEmitter.fire(payload);
    }
    /** Emits file-diff requests from the mocked commit panel. */
    emitOpenCommitFileDiff(payload: { commitHash: string; filePath: string }): void {
        this.openCommitFileDiffEmitter.fire(payload);
    }
}

/** Undocked provider mock for dock/open/refresh integration coverage. */
class MockUndockedViewProvider {
    static readonly viewType = "intelligit.undocked";
    private commitSelectedEmitter = new MockEventEmitter<string>();
    private branchActionEmitter = new MockEventEmitter<{
        action: string;
        branchName: string;
        isRemote: boolean;
    }>();
    private commitActionEmitter = new MockEventEmitter<{
        action: string;
        hash: string;
    }>();
    private rebaseDialogSubmitEmitter = new MockEventEmitter<{
        requestId: string;
        entries: unknown[];
    }>();
    private rebaseDialogCancelEmitter = new MockEventEmitter<{ requestId: string }>();
    private rebaseControlEmitter = new MockEventEmitter<{
        action: "continue" | "abort";
        repositoryRoot?: string;
    }>();
    private openCommitFileDiffEmitter = new MockEventEmitter<{
        commitHash: string;
        filePath: string;
    }>();
    private fileCountEmitter = new MockEventEmitter<number>();
    private workingTreeEmitter = new MockEventEmitter<void>();
    private dockRequestedEmitter = new MockEventEmitter<void>();
    private disposeEmitter = new MockEventEmitter<void>();

    private selectedRootChanged?: (root: string) => Promise<void> | void;
    private selectedRoot = "/repo";
    private readonly executor?: { setRoot: (root: string) => void };
    private readonly loadRepositoryData?: (
        root: string,
    ) => Promise<{ branches: unknown[]; worktrees?: unknown[] }>;

    constructor(
        _uri: unknown,
        _gitOps: unknown,
        _repoRootUri: unknown,
        _credentialStore: unknown,
        _workspaceState?: unknown,
        _commitCheckHostMap?: unknown,
        _commitCheckSettings?: unknown,
        options?: {
            executor?: { setRoot: (root: string) => void };
            loadRepositoryData?: (
                root: string,
            ) => Promise<{ branches: unknown[]; worktrees?: unknown[] }>;
            onSelectedRepositoryRootChanged?: (root: string) => Promise<void> | void;
        },
    ) {
        this.executor = options?.executor;
        this.loadRepositoryData = options?.loadRepositoryData;
        this.selectedRootChanged = options?.onSelectedRepositoryRootChanged;
        updateLatestUndockedProvider(this);
    }

    onCommitSelected = this.commitSelectedEmitter.event;
    onBranchAction = this.branchActionEmitter.event;
    private tagActionEmitter = new MockEventEmitter<{ action: string; tagName: string }>();
    onTagAction = this.tagActionEmitter.event;
    onCommitAction = this.commitActionEmitter.event;
    onRebaseDialogSubmit = this.rebaseDialogSubmitEmitter.event;
    onRebaseDialogCancel = this.rebaseDialogCancelEmitter.event;
    onRebaseControl = this.rebaseControlEmitter.event;
    onOpenCommitFileDiff = this.openCommitFileDiffEmitter.event;
    private commitChangesRequestedEmitter = new MockEventEmitter<unknown>();
    onCommitChangesRequested = this.commitChangesRequestedEmitter.event;
    onDidChangeFileCount = this.fileCountEmitter.event;
    onDidChangeWorkingTree = this.workingTreeEmitter.event;
    onDockRequested = this.dockRequestedEmitter.event;
    onDidDispose = this.disposeEmitter.event;
    setRepositoryLabel = vi.fn();
    setRepositoryRootUri = vi.fn();
    setRepositories = vi.fn();
    setBranches = vi.fn();
    setCommitDetail = vi.fn();
    open = vi.fn(async () => undefined);
    refresh = vi.fn(async () => undefined);
    refreshSilent = vi.fn(async () => undefined);
    /** Mirrors the real provider's delivery contract: true only while a webview is live. */
    showRebaseDialog = vi.fn(() => true);
    clearChecksCache = vi.fn();
    reveal = vi.fn();
    dispose = vi.fn(() => {
        this.disposeEmitter.fire(undefined);
    });
    /** Emits working-tree changes from the mocked undocked provider. */
    emitWorkingTreeChanged(): void {
        this.workingTreeEmitter.fire(undefined);
    }
    /** Emits changed-file counts from the mocked undocked provider. */
    emitFileCount(count: number): void {
        this.fileCountEmitter.fire(count);
    }
    /** Emits a commit click from the mocked undocked provider. */
    emitCommitSelected(hash: string): void {
        this.commitSelectedEmitter.fire(hash);
    }
    /** Emits Compare Versions, a merge parent or a multi-row selection from the mocked tab. */
    emitCommitChangesRequested(request: unknown): void {
        this.commitChangesRequestedEmitter.fire(request);
    }
    /** Emits a request to dock the mocked undocked provider. */
    requestDock(): void {
        this.dockRequestedEmitter.fire(undefined);
    }
    /** Emits commit-row actions from the mocked undocked provider. */
    emitCommitAction(payload: { action: string; hash: string }): void {
        this.commitActionEmitter.fire(payload);
    }
    /** Emits an interactive-rebase dialog submission from this mocked undocked provider. */
    emitRebaseDialogSubmit(payload: { requestId: string; entries: unknown[] }): void {
        this.rebaseDialogSubmitEmitter.fire(payload);
    }
    /** Emits an interactive-rebase dialog cancellation from this mocked undocked provider. */
    emitRebaseDialogCancel(payload: { requestId: string }): void {
        this.rebaseDialogCancelEmitter.fire(payload);
    }
    /** Emits an interactive-rebase continue/abort request from the mocked undocked provider. */
    emitRebaseControl(payload: { action: "continue" | "abort"; repositoryRoot?: string }): void {
        this.rebaseControlEmitter.fire(payload);
    }
    /** Simulates the undocked webview selecting a different repository root. */
    async changeSelectedRepositoryRoot(root: string): Promise<void> {
        // The real provider retargets its injected executor before notifying activation.
        this.selectedRoot = root;
        this.executor?.setRoot(root);
        await this.selectedRootChanged?.(root);
    }

    /** Invokes the host data callback using the provider's current selected root. */
    async reloadRepositoryData(): Promise<{ branches: unknown[]; worktrees?: unknown[] }> {
        if (!this.loadRepositoryData) throw new Error("Expected a repository-data callback.");
        return this.loadRepositoryData(this.selectedRoot);
    }
}

vi.mock("fs", async (importOriginal) => {
    const actual = await importOriginal<typeof import("fs")>();
    return {
        ...actual,
        watch: vi.fn((...args: unknown[]) => {
            const callback = args[args.length - 1];
            if (typeof callback === "function") fsWatchCallbacks.push(callback);
            return { close: vi.fn() };
        }),
    };
});

vi.mock("vscode", () => ({
    Disposable: MockDisposable,
    EventEmitter: MockEventEmitter,
    ThemeIcon: class {
        constructor(_id: string, _color?: unknown) {}
    },
    ThemeColor: class {
        constructor(_id: string) {}
    },
    TreeItem: class {
        constructor(_label: string, _state?: unknown) {}
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ViewColumn: { Active: -1, One: 1, Two: 2, Three: 3 },
    ProgressLocation: { Notification: 15 },
    // None of this file's fake ExtensionContext objects set `extensionMode`, so it is
    // `undefined` for every test here -- which correctly fails `activateE2eControlChannel`'s
    // `extensionMode !== ExtensionMode.Development` gate check and leaves the E2E control
    // channel inert, matching real production behavior. Only the enum itself needs to exist so
    // that comparison doesn't throw.
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    Uri: {
        // Like the real one, this writes a Windows drive letter small.
        file: (value: string) => ({
            fsPath: value.replace(/^[A-Z]:/, (drive) => drive.toLowerCase()),
            path: value,
        }),
        parse: (value: string) => ({
            fsPath: value,
            path: value,
            scheme: value.split(":", 1)[0],
            toString: () => value,
        }),
        from: (components: { scheme: string; path: string; query?: string }) => {
            const query = components.query ?? "";
            const serializedPath = components.path.split("/").map(encodeURIComponent).join("/");
            return {
                fsPath: components.path,
                path: components.path,
                query,
                scheme: components.scheme,
                toString: () => `${components.scheme}:${serializedPath}${query ? `?${query}` : ""}`,
            };
        },
        joinPath: (base: { fsPath?: string; path?: string }, ...parts: string[]) => {
            const prefix = base.fsPath ?? base.path ?? "";
            const joined = [prefix, ...parts].join("/").replace(/\/+/g, "/");
            return { fsPath: joined, path: joined };
        },
    },
    commands: {
        registerCommand: vi.fn((id: string, handler: CommandHandler) => {
            registeredCommands.set(id, handler);
            return { dispose: vi.fn() };
        }),
        executeCommand: vi.fn(async (id: string, ...args: unknown[]) => {
            const handler = registeredCommands.get(id);
            if (handler) return handler(...args);
            return executeCommandFallback(id, ...args);
        }),
    },
    window: {
        registerWebviewViewProvider,
        registerWebviewPanelSerializer,
        registerCustomEditorProvider,
        get activeTextEditor() {
            return activeTextEditor;
        },
        onDidChangeActiveTextEditor: vi.fn(
            (listener: (editor?: { document: { uri: unknown } }) => void) => {
                activeTextEditorListeners.push(listener);
                return { dispose: vi.fn() };
            },
        ),
        onDidChangeWindowState: vi.fn(() => ({ dispose: vi.fn() })),
        createTreeView: vi.fn((id: string) => {
            const view: MockTreeView = {
                badge: initialTreeViewBadges.get(id),
                description: undefined,
                dispose: vi.fn(),
            };
            createdTreeViews.set(id, view);
            return view;
        }),
        createWebviewPanel: vi.fn(() => {
            const msgListeners: Array<(msg: unknown) => void> = [];
            const disposeListeners: Array<() => void> = [];
            return {
                webview: {
                    options: {},
                    html: "",
                    onDidReceiveMessage: vi.fn((listener: (msg: unknown) => void) => {
                        msgListeners.push(listener);
                        return { dispose: vi.fn() };
                    }),
                    postMessage: vi.fn(async () => true),
                    asWebviewUri: vi.fn((uri: { path?: string }) => uri),
                    cspSource: "https://test.csp",
                },
                onDidDispose: vi.fn((listener: () => void) => {
                    disposeListeners.push(listener);
                    return { dispose: vi.fn() };
                }),
                reveal: vi.fn(),
                dispose: vi.fn(() => {
                    for (const listener of disposeListeners) listener();
                }),
            };
        }),
        showInformationMessage,
        showErrorMessage,
        showWarningMessage,
        showInputBox,
        showSaveDialog,
        showOpenDialog,
        showQuickPick,
        showTextDocument,
        createTerminal,
        createOutputChannel,
        withProgress,
        // Activation registers the diff view-switch buttons, which listen here. Stable API
        // since 1.67, so the double owes it the same shape rather than the production code
        // owing it a guard: a guard would silently drop the buttons if it ever went missing.
        tabGroups: {
            activeTabGroup: { activeTab: undefined },
            close: vi.fn(async () => true),
            onDidChangeTabs: vi.fn(() => ({ dispose: vi.fn() })),
            onDidChangeTabGroups: vi.fn(() => ({ dispose: vi.fn() })),
        },
    },
    workspace: {
        get workspaceFolders() {
            return workspaceFolders;
        },
        getConfiguration: vi.fn((_section?: string) => ({
            get: <T>(key: string, defaultValue: T) =>
                configurationValues.has(key) ? (configurationValues.get(key) as T) : defaultValue,
            update: configurationUpdate,
        })),
        onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
        onDidChangeWorkspaceFolders: vi.fn((listener: () => Promise<void> | void) => {
            workspaceFolderListeners.push(listener);
            return { dispose: vi.fn() };
        }),
        fs: { writeFile },
        openTextDocument,
        registerTextDocumentContentProvider,
        onDidCloseTextDocument: vi.fn(
            (listener: (document: { uri: { scheme: string; toString: () => string } }) => void) => {
                closeDocListeners.push(listener);
                return { dispose: vi.fn() };
            },
        ),
        onDidChangeTextDocument: vi.fn((listener: TextDocumentChangeListener) => {
            textDocListeners.push(listener);
            return { dispose: vi.fn() };
        }),
        onDidSaveTextDocument: vi.fn((listener: TextDocumentSaveListener) => {
            saveDocListeners.push(listener);
            return { dispose: vi.fn() };
        }),
        onDidCreateFiles: vi.fn((listener: WorkspaceFilesListener) => {
            createFileListeners.push(listener);
            return { dispose: vi.fn() };
        }),
        onDidDeleteFiles: vi.fn((listener: WorkspaceFilesListener) => {
            deleteFileListeners.push(listener);
            return { dispose: vi.fn() };
        }),
        onDidRenameFiles: vi.fn((listener: WorkspaceRenameListener) => {
            renameFileListeners.push(listener);
            return { dispose: vi.fn() };
        }),
    },
    authentication: {
        onDidChangeSessions: vi.fn((listener: (event: { provider: { id: string } }) => void) => {
            authSessionListeners.push(listener);
            return { dispose: vi.fn() };
        }),
    },
    extensions: {
        getExtension: vi.fn((id: string) =>
            id === "vscode.git" ? { activate: vscodeGitActivate } : undefined,
        ),
    },
    env: {
        language: "en",
        clipboard: { writeText: clipboardWriteText },
    },
    l10n: {
        t: interpolateL10n,
    },
}));

vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: vi.fn(
        async (_message: string, task: (progress: unknown, token: unknown) => Promise<unknown>) =>
            withProgress(
                {
                    location: 15,
                    title: `IntelliGit: ${_message}`,
                    cancellable: false,
                },
                task,
            ),
    ),
    showTimedInformationMessage: showInformationMessage,
    showTimedWarningMessage: showWarningMessage,
}));

vi.mock("../../../src/git/executor", () => ({
    GitExecutor: class MockGitExecutor {
        repoRoot: string;
        constructor(repoRoot: string) {
            this.repoRoot = repoRoot;
        }
        run = executorRun;
        runBinary = executorRunBinary;
        runWithinMutationGate = (operation: (run: typeof executorRun) => unknown) =>
            operation(executorRun);
        setRoot = vi.fn((repoRoot: string) => {
            this.repoRoot = repoRoot;
        });
        deriveFor = (repoRoot: string) => new MockGitExecutor(repoRoot);
    },
    setGitSuccessListener: vi.fn(),
    notifyGitSuccessSafely,
}));

// The review prompt owns its own suite, and the mock contexts here carry no global
// storage for it to use; stubbing it keeps this suite focused on activation wiring.
vi.mock("../../../src/services/reviewPrompt", () => ({
    registerReviewPrompt: vi.fn(async () => undefined),
}));

// The Git version check owns its own suite and would spawn the real Git; activation only
// needs to fire it.
vi.mock("../../../src/services/gitVersionCheck", () => ({
    warnIfGitTooOld: vi.fn(async () => undefined),
}));

vi.mock("../../../src/git/operations", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../src/git/operations")>();
    return {
        UpstreamPushDeclinedError: actual.UpstreamPushDeclinedError,
        GitOps: class MockGitOps {
            constructor(private readonly executor: { repoRoot: string }) {}
            deriveFor = (repoRoot: string) => new MockGitOps({ repoRoot });
            isRepository = () => gitOpsState.isRepository(this.executor.repoRoot);
            getRepositoryRoot = () => gitOpsState.getRepositoryRoot(this.executor.repoRoot);
            getGitDirectories = async () => {
                await gitOpsState.getRepositoryRoot(this.executor.repoRoot);
                const root = this.executor.repoRoot;
                const gitDir = path.join(root, ".git");
                return { root, gitDir, commonDir: gitDir };
            };
            controlTargetHistory = gitOpsState.controlTargetHistory;
            getBranches = gitOpsState.getBranches;
            getCommitDetail = gitOpsState.getCommitDetail;
            getCommitChanges = gitOpsState.getCommitChanges;
            getUnpushedCommitHashes = gitOpsState.getUnpushedCommitHashes;
            getFileContentAtRef = gitOpsState.getFileContentAtRef;
            rollbackFiles = gitOpsState.rollbackFiles;
            stashSave = gitOpsState.stashSave;
            getFileHistory = gitOpsState.getFileHistory;
            getStatus = gitOpsState.getStatus;
            listStashes = gitOpsState.listStashes;
            getStashFiles = gitOpsState.getStashFiles;
            getConflictedFiles = gitOpsState.getConflictedFiles;
            getConflictFilesDetailed = gitOpsState.getConflictFilesDetailed;
            acceptConflictSide = gitOpsState.acceptConflictSide;
            abortMerge = gitOpsState.abortMerge;
            getConflictFileVersions = gitOpsState.getConflictFileVersions;
            hasWholeIndexOperationInProgress = gitOpsState.hasWholeIndexOperationInProgress;
            getActiveOperation = gitOpsState.getActiveOperation;
            stageFile = gitOpsState.stageFile;
            push = gitOpsState.push;
            hasUncommittedChanges = gitOpsState.hasUncommittedChanges;
            pullRebase = gitOpsState.pullRebase;
            preparePullWithLocalChanges = () =>
                gitOpsState.preparePullWithLocalChanges(this.executor.repoRoot);
            pullPreservingLocalChanges = gitOpsState.pullPreservingLocalChanges;
            init = async (_repoPath: string) => executorRun(["init"]);
        },
    };
});

vi.mock("../../../src/views/CommitGraphViewProvider", () => ({
    CommitGraphViewProvider: MockCommitGraphViewProvider,
}));

// The Push dialog is a webview of its own, covered by its own suites; these tests see what the
// branch commands hand it, and a dialog that cannot open reports the way a failed push does.
const openPushDialog = vi.hoisted(() =>
    vi.fn(async (options: { branch?: string }) => {
        if (options.branch === "force-fail") throw new Error("push boom");
    }),
);
vi.mock("../../../src/views/PushDialogPanel", () => ({
    openPushDialog,
    setPushDialogExtensionUri: vi.fn(),
}));

vi.mock("../../../src/views/CommitInfoViewProvider", () => ({
    CommitInfoViewProvider: MockCommitInfoViewProvider,
}));

vi.mock("../../../src/views/CommitPanelViewProvider", () => ({
    CommitPanelViewProvider: MockCommitPanelViewProvider,
}));

vi.mock("../../../src/views/UndockedViewProvider", () => ({
    UndockedViewProvider: MockUndockedViewProvider,
}));

vi.mock("../../../src/utils/fileOps", async () => {
    const actual = await vi.importActual("../../../src/utils/fileOps");
    return {
        ...actual,
        deleteFileWithFallback,
    };
});

/**
 * Drains microtasks and mocked timers used by async extension activation handlers.
 *
 * Only some cases in this file install fake timers, so the timer drain has to be conditional. It
 * asks whether they are installed rather than calling and recognising the resulting error by its
 * text: that text is Vitest's to reword, and it did -- "Timers are not mocked" became "the timers
 * APIs are not mocked" in Vitest 4, which slipped past the substring list and failed 32 cases that
 * were only ever meant to skip a drain they did not need.
 */
async function waitForAsync(): Promise<void> {
    const maxPasses = 8;
    for (let i = 0; i < maxPasses; i++) {
        await Promise.resolve();
        if (vi.isFakeTimers()) {
            await vi.advanceTimersByTimeAsync(0);
        } else {
            // Real timers still need a yield per pass, and it has to be at least as strong as the
            // one this replaced: awaiting the old call's REJECTION was itself a microtask tick, so
            // simply skipping the call drains half as far and leaves activation chains unfinished.
            // A macrotask turn is the honest version -- it drains the whole microtask queue behind
            // it rather than counting ticks.
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
    }
    await Promise.resolve();
}

/** Fake webview view plus send helper used to drive registered webview providers. */
type FakeWebviewView = {
    view: {
        webview: {
            options: Record<string, unknown>;
            html: string;
            onDidReceiveMessage: ReturnType<typeof vi.fn>;
            asWebviewUri: (uri: { fsPath?: string; path?: string }) => {
                fsPath: string;
                path: string;
            };
        };
        onDidDispose: ReturnType<typeof vi.fn>;
    };
    send: (message: unknown) => Promise<void>;
};

/** Creates a fake webview view with a capturable message handler. */
function createFakeWebviewView(): FakeWebviewView {
    let messageHandler: ((message: unknown) => void | Promise<void>) | undefined;
    const webview = {
        options: {},
        html: "",
        asWebviewUri: (uri: { fsPath?: string; path?: string }) => ({
            fsPath: `webview:${uri.fsPath ?? uri.path ?? ""}`,
            path: `webview:${uri.path ?? uri.fsPath ?? ""}`,
        }),
        onDidReceiveMessage: vi.fn((handler: (message: unknown) => void | Promise<void>) => {
            messageHandler = handler;
            return { dispose: vi.fn() };
        }),
    };
    return {
        view: {
            webview,
            onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
        },
        send: async (message: unknown) => {
            await messageHandler?.(message);
        },
    };
}

/** Resolves and initializes a registered webview provider by view type. */
function resolveRegisteredWebviewProvider(viewType: string): FakeWebviewView {
    const provider = registerWebviewViewProvider.mock.calls.find(([id]) => id === viewType)?.[1] as
        | {
              resolveWebviewView: (
                  view: unknown,
                  context: unknown,
                  token: unknown,
              ) => void | Promise<void>;
          }
        | undefined;
    if (!provider) {
        throw new Error(`No provider registered for ${viewType}`);
    }
    const webview = createFakeWebviewView();
    provider.resolveWebviewView(webview.view, {}, {});
    return webview;
}

/** Extracts rendered button action IDs from static webview HTML. */
function renderedButtonActions(html: string): string[] {
    return Array.from(html.matchAll(/<button[^>]+data-action="([^"]+)"/g)).map((match) => match[1]);
}

/** Provides a minimal in-memory workspace state implementation for activation tests. */
function createWorkspaceState(
    initial: Record<string, unknown> = {},
): MockExtensionContext["workspaceState"] {
    const values = new Map<string, unknown>(Object.entries(initial));
    return {
        get: vi.fn(<T>(key: string, defaultValue?: T) =>
            values.has(key) ? (values.get(key) as T) : defaultValue,
        ),
        keys: vi.fn(() => [...values.keys()]),
        update: vi.fn(async (key: string, value: unknown) => {
            values.set(key, value);
        }),
    };
}

describe("extension integration", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        gitOpsState.controlTargetHistory.mockResolvedValue({ status: "noPending" });
        registeredCommands.clear();
        mockDisposables.length = 0;
        textDocListeners.length = 0;
        activeTextEditorListeners.length = 0;
        workspaceFolderListeners.length = 0;
        activeTextEditor = undefined;
        closeDocListeners.length = 0;
        saveDocListeners.length = 0;
        createFileListeners.length = 0;
        deleteFileListeners.length = 0;
        renameFileListeners.length = 0;
        authSessionListeners.length = 0;
        fsWatchCallbacks.length = 0;
        createdTreeViews.clear();
        initialTreeViewBadges.clear();
        gitRepositoryStateListeners.length = 0;
        gitOpenRepositoryListeners.length = 0;
        gitCloseRepositoryListeners.length = 0;
        mockGitApi.repositories = [mockGitRepository];
        configurationValues.clear();
        configurationValues.set("updateStrategy", "rebase");
        workspaceFolders = [{ uri: { fsPath: "/repo", path: "/repo" } }];
        latestCommitGraphProvider = undefined;
        latestSidebarGraphProvider = undefined;
        latestCommitPanelProvider = undefined;
        latestCommitInfoProvider = undefined;
        latestUndockedProvider = undefined;
        commitPanelRefreshHook = undefined;

        showInformationMessage.mockImplementation(async () => undefined);
        showErrorMessage.mockImplementation(async () => undefined);
        showWarningMessage.mockImplementation(
            async (_msg?: string, _opts?: unknown, ...items: string[]) => items[0],
        );
        executorRun.mockImplementation(defaultExecutorRunImpl);
        executorRunBinary.mockImplementation(defaultExecutorRunBinaryImpl);
        gitOpsState.isRepository.mockResolvedValue(true);
        // clearAllMocks preserves implementations; reset the fail-closed probe so blockers do not leak.
        gitOpsState.getActiveOperation.mockResolvedValue("none");
        gitOpsState.getRepositoryRoot.mockResolvedValue("/repo");
        gitOpsState.getBranches.mockResolvedValue([
            {
                // The shared pull action reads the upstream from the branch snapshot rather than
                // from the menu payload, so the default current branch carries the one the
                // module-level fixture already gives it.
                name: "main",
                hash: "feed1234",
                isRemote: false,
                isCurrent: true,
                upstream: "origin/main",
                ahead: 0,
                behind: 0,
            },
            {
                name: "feature-local",
                hash: "a1b2c3d4",
                isRemote: false,
                isCurrent: false,
                ahead: 0,
                behind: 0,
            },
            {
                name: "origin/main",
                hash: "feed1234",
                isRemote: true,
                isCurrent: false,
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
            {
                name: "origin/feature-remote",
                hash: "a1b2c3d4",
                isRemote: true,
                isCurrent: false,
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
            {
                name: "origin/force-fail",
                hash: "abc123",
                isRemote: true,
                isCurrent: false,
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
        ]);
        gitOpsState.getCommitDetail.mockImplementation(async (hash: string) => ({
            hash,
            shortHash: hash.slice(0, 7),
            message: "msg",
            body: "",
            author: "Mahesh",
            email: "m@example.com",
            date: "2026-02-19T00:00:00Z",
            parentHashes: [],
            refs: [],
            files: [],
        }));
        gitOpsState.getUnpushedCommitHashes.mockResolvedValue(["a1b2c3d4", "feed1234", "deadbee"]);
        gitOpsState.getFileContentAtRef.mockImplementation(
            async (_filePath: string, ref: string) => `content:${ref}`,
        );
        gitOpsState.rollbackFiles.mockResolvedValue(undefined);
        gitOpsState.stashSave.mockResolvedValue("saved");
        gitOpsState.getFileHistory.mockResolvedValue("history");
        gitOpsState.getConflictedFiles.mockResolvedValue([]);
        gitOpsState.getConflictFilesDetailed.mockResolvedValue([]);
        gitOpsState.hasUncommittedChanges.mockResolvedValue(false);
        gitOpsState.pullRebase.mockResolvedValue("");
        gitOpsState.preparePullWithLocalChanges.mockImplementation(async (repositoryRoot) => ({
            kind: "ready",
            context: {
                repositoryRoot,
                branch: "main",
                head: "a".repeat(40),
                upstream: "refs/remotes/origin/main",
                dirty: false,
            },
        }));
        gitOpsState.pullPreservingLocalChanges.mockResolvedValue({ kind: "complete" });
        gitOpsState.acceptConflictSide.mockResolvedValue(undefined);
        gitOpsState.abortMerge.mockResolvedValue(undefined);
        deleteFileWithFallback.mockResolvedValue(true);

        showWarningMessage.mockImplementation(
            async (_msg?: string, _opts?: unknown, ...items: string[]) => items[0],
        );
        showInputBox.mockImplementation(async (opts?: { prompt?: string; value?: string }) => {
            if (!opts?.prompt) return "input";
            if (opts.prompt.includes("New branch")) return "feature/new";
            if (opts.prompt.includes("New tag")) return "v1.0.0";
            if (opts.prompt.includes("Rename")) return "renamed-branch";
            if (opts.prompt.includes("Edit commit message")) return "edited message";
            return "input";
        });
        showSaveDialog.mockResolvedValue({
            fsPath: "/tmp/patch.diff",
            path: "/tmp/patch.diff",
        } as unknown as { fsPath: string; path: string });
        showQuickPick.mockImplementation(
            async (items: Array<{ parentNumber: number }>) => items[0],
        );
    });

    it("activates onboarding with clone and open-folder actions when no workspace is open", async () => {
        workspaceFolders = undefined;
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);

        const graphWebview = resolveRegisteredWebviewProvider("intelligit.commitGraph");
        const sidebarGraphWebview = resolveRegisteredWebviewProvider("intelligit.sidebarGraph");
        const panelWebview = resolveRegisteredWebviewProvider("intelligit.commitPanel");
        await registeredCommands.get("intelligit.openUndocked")?.();
        await registeredCommands.get("intelligit.toggleUndocked")?.();

        expect(renderedButtonActions(graphWebview.view.webview.html)).toEqual([
            "cloneRepository",
            "openFolder",
        ]);
        expect(renderedButtonActions(sidebarGraphWebview.view.webview.html)).toEqual([]);
        expect(renderedButtonActions(panelWebview.view.webview.html)).toEqual([
            "cloneRepository",
            "openFolder",
        ]);
        expect(registeredCommands.has("intelligit.cloneRepository")).toBe(true);
        expect(registeredCommands.has("intelligit.openFolder")).toBe(true);
        expect(registeredCommands.has("intelligit.openUndocked")).toBe(true);
        expect(registeredCommands.has("intelligit.dockWindow")).toBe(true);
        expect(registeredCommands.has("intelligit.toggleUndocked")).toBe(true);
        expect(registerCustomEditorProvider).toHaveBeenCalledWith(
            "intelligit.editableDiff",
            expect.anything(),
            { webviewOptions: { enableFindWidget: true, retainContextWhenHidden: true } },
        );
        expect(showInformationMessage).toHaveBeenCalledWith(
            "No Git repositories found in this workspace.",
        );
        expect(latestUndockedProvider).toBeUndefined();
    });

    it("activates onboarding with initialize action outside the graph view when a workspace is not a Git repository", async () => {
        gitOpsState.getRepositoryRoot.mockRejectedValue(new Error("not a repository"));
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);

        const graphWebview = resolveRegisteredWebviewProvider("intelligit.commitGraph");
        const sidebarGraphWebview = resolveRegisteredWebviewProvider("intelligit.sidebarGraph");
        const panelWebview = resolveRegisteredWebviewProvider("intelligit.commitPanel");

        expect(renderedButtonActions(graphWebview.view.webview.html)).toEqual([
            "initializeRepository",
        ]);
        expect(renderedButtonActions(sidebarGraphWebview.view.webview.html)).toEqual([]);
        expect(renderedButtonActions(panelWebview.view.webview.html)).toEqual([
            "initializeRepository",
        ]);
        expect(registeredCommands.has("intelligit.initializeRepository")).toBe(true);
    });

    it("initializes Git in an uninitialized workspace and activates repository views without reload", async () => {
        let initialized = false;
        gitOpsState.getRepositoryRoot.mockImplementation(async () => {
            if (!initialized) throw new Error("not a repository");
            return "/repo";
        });
        executorRun.mockImplementation(async (args: string[]) => {
            if (args[0] === "init") {
                initialized = true;
                return "Initialized empty Git repository";
            }
            return defaultExecutorRunImpl(args);
        });
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);
        await registeredCommands.get("intelligit.initializeRepository")?.();

        expect(executorRun).toHaveBeenCalledWith(["init"]);
        expect(gitOpsState.getRepositoryRoot).toHaveBeenCalledTimes(2);
        expect(showInformationMessage).toHaveBeenCalledWith("Repository initialized.");
        expect(executeCommandFallback).not.toHaveBeenCalledWith("workbench.action.reloadWindow");
        expect(latestCommitGraphProvider).toBeDefined();
        expect(latestSidebarGraphProvider).toBeDefined();
        expect(latestCommitPanelProvider).toBeDefined();
        expect(latestCommitGraphProvider!.setRepositoryLabel).toHaveBeenCalledWith("repo");
        expect(latestCommitPanelProvider!.setRepositoryLabel).toHaveBeenCalledWith("repo");
    });

    it("refreshes commit-check badges when the GitHub auth session changes", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);
        expect(latestCommitGraphProvider).toBeDefined();
        expect(latestSidebarGraphProvider).toBeDefined();
        expect(authSessionListeners).toHaveLength(1);

        latestCommitGraphProvider!.clearChecksCache.mockClear();
        latestSidebarGraphProvider!.clearChecksCache.mockClear();
        latestCommitGraphProvider!.refresh.mockClear();
        latestSidebarGraphProvider!.refresh.mockClear();

        authSessionListeners[0]({ provider: { id: "gitlab" } });
        await Promise.resolve();

        expect(latestCommitGraphProvider!.clearChecksCache).not.toHaveBeenCalled();
        expect(latestSidebarGraphProvider!.clearChecksCache).not.toHaveBeenCalled();

        authSessionListeners[0]({ provider: { id: "github" } });
        await Promise.resolve();

        expect(latestCommitGraphProvider!.clearChecksCache).toHaveBeenCalledTimes(1);
        expect(latestSidebarGraphProvider!.clearChecksCache).toHaveBeenCalledTimes(1);
        expect(latestCommitGraphProvider!.refresh).toHaveBeenCalledTimes(1);
        expect(latestSidebarGraphProvider!.refresh).toHaveBeenCalledTimes(1);
    });

    it("asks about an unfinished operation in the repository whose message was clicked (#581)", async () => {
        const [repo, second] = ["/repo", "/second"].map((root) => path.resolve(root));
        workspaceFolders = [repo, second].map((root) => ({ uri: { fsPath: root, path: root } }));
        gitOpsState.getRepositoryRoot.mockImplementation(async (root: string) => root);
        const { activate } = await import("../../../src/extension");
        await activate({
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext);

        await registeredCommands.get("intelligit.completeTargetedHistory")?.(second);
        await registeredCommands.get("intelligit.completeTargetedHistory")?.();

        const roots = gitOpsState.controlTargetHistory.mock.calls.map(([root]) => root as string);
        expect(roots).toEqual([second, repo]);
    });

    it("does not ask in a folder that is none of the open repositories (#581)", async () => {
        const { activate } = await import("../../../src/extension");
        await activate({
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext);

        const elsewhere = path.resolve("/elsewhere");
        await registeredCommands.get("intelligit.completeTargetedHistory")?.(elsewhere);

        expect(gitOpsState.controlTargetHistory).not.toHaveBeenCalled();
        expect(showErrorMessage).toHaveBeenCalledWith(
            "This repository is no longer open in VS Code. Open it again, then try again.",
        );
    });

    it("Open in Checks from the sidebar graph opens that commit in the details pane's Checks tab", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);
        if (!latestSidebarGraphProvider) throw new Error("Expected sidebar graph provider");
        if (!latestCommitInfoProvider) throw new Error("Expected commit info provider");
        const hash = "a".repeat(40);

        latestSidebarGraphProvider.emitOpenCommitInChecks(hash);

        expect(latestCommitInfoProvider.openChecksTab).toHaveBeenCalledWith(hash);
    });

    it("Find where CI broke from the sidebar graph runs in the details pane's Checks tab, capped to the sidebar's rows", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);
        if (!latestSidebarGraphProvider) throw new Error("Expected sidebar graph provider");
        if (!latestCommitGraphProvider) throw new Error("Expected commit graph provider");
        if (!latestCommitInfoProvider) throw new Error("Expected commit info provider");
        const range = [{ hash: "a".repeat(40), parents: ["b".repeat(40)] }];

        latestSidebarGraphProvider.emitFindCiBreakInChecks(range);
        expect(latestCommitInfoProvider.startCiBisect).toHaveBeenCalledWith(range);

        const source = latestCommitInfoProvider.setCiSource.mock.calls.at(-1)?.[0] as {
            bisect: { loaded: () => unknown[] };
        };
        latestCommitGraphProvider.loadedCommits.mockReturnValue([{ hash: "c".repeat(40) }]);
        latestSidebarGraphProvider.loadedCommits.mockReturnValue(range);
        expect(source.bisect.loaded(), "the cap is the sidebar graph's loaded page").toEqual(range);

        const repoKey = latestCommitGraphProvider.options?.ciRepoKey?.();
        expect(repoKey, "the control: the card graph names its repository").toBeTruthy();
        expect(
            latestSidebarGraphProvider.options?.relayRepoKey?.(),
            "the sidebar's relay checks clicks against the current repository",
        ).toBe(repoKey);
        expect(
            latestSidebarGraphProvider.options?.ciRepoKey,
            "and gets no Checks tab handlers of its own",
        ).toBeUndefined();
    });

    it("clears the activity bar changed-files badge when the refreshed count reaches zero", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);
        expect(latestCommitPanelProvider).toBeDefined();

        const badgeView = createdTreeViews.get("intelligit.fileCountBadge");
        expect(badgeView).toBeDefined();

        latestCommitPanelProvider!.emitFileCount(2);
        expect(badgeView!.badge).toEqual({ tooltip: "2 changed files", value: 2 });

        latestCommitPanelProvider!.emitFileCount(0);
        expect(badgeView!.badge).toBeUndefined();
    });

    it("clears a stale activity bar changed-files badge during initial clean refresh", async () => {
        initialTreeViewBadges.set("intelligit.fileCountBadge", {
            tooltip: "1 changed file",
            value: 1,
        });
        commitPanelRefreshHook = (provider) => {
            provider.emitFileCount(0);
        };
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);
        await waitForAsync();

        const badgeView = createdTreeViews.get("intelligit.fileCountBadge");
        expect(badgeView).toBeDefined();
        expect(badgeView!.badge).toBeUndefined();
    });

    it("captures the file count emitted by the initial commit panel refresh", async () => {
        commitPanelRefreshHook = (provider) => {
            provider.emitFileCount(2);
        };
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);
        await waitForAsync();

        const badgeView = createdTreeViews.get("intelligit.fileCountBadge");
        expect(badgeView).toBeDefined();
        expect(badgeView!.badge).toEqual({ tooltip: "2 changed files", value: 2 });
    });

    it("updates the activity bar changed-files badge tooltip when refreshed counts change", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);
        expect(latestCommitPanelProvider).toBeDefined();

        const badgeView = createdTreeViews.get("intelligit.fileCountBadge");
        expect(badgeView).toBeDefined();

        latestCommitPanelProvider!.emitFileCount(1);
        expect(badgeView!.badge).toEqual({ tooltip: "1 changed file", value: 1 });

        latestCommitPanelProvider!.emitFileCount(3);
        expect(badgeView!.badge).toEqual({ tooltip: "3 changed files", value: 3 });

        latestCommitPanelProvider!.emitFileCount(0);
        expect(badgeView!.badge).toBeUndefined();
    });

    it("keeps the activity bar badge on the docked count when the IntelliGit tab reports its own repository", async () => {
        showQuickPick.mockResolvedValueOnce({
            label: "Undock in Editor Tab",
            target: "editorTab",
        });
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);
        await registeredCommands.get("intelligit.openUndocked")?.();
        expect(latestUndockedProvider).toBeDefined();

        const badgeView = createdTreeViews.get("intelligit.fileCountBadge");
        expect(badgeView).toBeDefined();
        const dockedBadge = { tooltip: "1 changed file", value: 1 };

        latestCommitPanelProvider!.emitFileCount(1);
        expect(badgeView!.badge, "the control: the docked panel's count reaches the badge").toEqual(
            dockedBadge,
        );

        latestUndockedProvider!.emitFileCount(4);
        expect(badgeView!.badge, "the tab selecting another repository leaves the badge").toEqual(
            dockedBadge,
        );

        latestUndockedProvider!.emitFileCount(0);
        expect(badgeView!.badge, "a clean repository in the tab does not clear it").toEqual(
            dockedBadge,
        );

        latestUndockedProvider!.emitFileCount(3);
        latestUndockedProvider!.dispose();
        expect(badgeView!.badge, "closing the tab leaves the docked count").toEqual(dockedBadge);
    });

    it("drops a commit detail the closed IntelliGit tab asked for, also once the tab is reopened", async () => {
        showQuickPick.mockResolvedValue({ label: "Undock in Editor Tab", target: "editorTab" });
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);
        await registeredCommands.get("intelligit.openUndocked")?.();
        const closed = latestUndockedProvider!;
        let answer!: (detail: unknown) => void;
        gitOpsState.getCommitDetail.mockImplementationOnce(
            () => new Promise((resolve) => (answer = resolve)),
        );
        closed.emitCommitSelected("a1b2c3d4");
        await waitForAsync();
        closed.dispose();
        await registeredCommands.get("intelligit.openUndocked")?.();
        const reopened = latestUndockedProvider!;
        expect(reopened).not.toBe(closed);
        answer({ hash: "a1b2c3d4", files: [] });
        await waitForAsync();
        expect(reopened.setCommitDetail).not.toHaveBeenCalled();
        expect(closed.setCommitDetail).not.toHaveBeenCalled();
    });

    it("stops the IntelliGit tab's comparison read when the tab's repository changes, not on the same one", async () => {
        showQuickPick.mockResolvedValue({ label: "Undock in Editor Tab", target: "editorTab" });
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);
        await registeredCommands.get("intelligit.openUndocked")?.();
        const undocked = latestUndockedProvider!;
        await undocked.changeSelectedRepositoryRoot("/repo-b");
        let readSignal: AbortSignal | undefined;
        gitOpsState.getCommitChanges.mockImplementationOnce(
            (_request, _isCurrent, signal) =>
                new Promise((_resolve, reject) => {
                    readSignal = signal;
                    signal?.addEventListener("abort", () => reject(signal.reason));
                }),
        );
        undocked.emitCommitChangesRequested({
            kind: "versions",
            hash: "a1b2c3d4",
            older: "b1b2c3d4",
            newer: "a1b2c3d4",
        });
        await waitForAsync();
        expect(readSignal, "the comparison read started").toBeDefined();
        await undocked.changeSelectedRepositoryRoot("/repo-b");
        expect(readSignal?.aborted, "the same repository keeps its read").toBe(false);
        await undocked.changeSelectedRepositoryRoot("/repo-c");
        expect(readSignal?.aborted, "another repository stops the read").toBe(true);
    });

    it("still moves the activity bar badge with the docked count while the IntelliGit tab is open", async () => {
        showQuickPick.mockResolvedValueOnce({
            label: "Undock in Editor Tab",
            target: "editorTab",
        });
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);
        await registeredCommands.get("intelligit.openUndocked")?.();
        expect(latestUndockedProvider).toBeDefined();

        const badgeView = createdTreeViews.get("intelligit.fileCountBadge");
        expect(badgeView).toBeDefined();

        latestCommitPanelProvider!.emitFileCount(1);
        latestUndockedProvider!.emitFileCount(4);
        latestCommitPanelProvider!.emitFileCount(2);
        expect(badgeView!.badge, "a new docked count after the tab's count wins").toEqual({
            tooltip: "2 changed files",
            value: 2,
        });

        latestUndockedProvider!.emitFileCount(4);
        latestCommitPanelProvider!.emitFileCount(0);
        expect(badgeView!.badge, "a clean docked count clears it").toBeUndefined();
    });

    it("recounts the tab's repository in the docked panel when the IntelliGit tab loads its files", async () => {
        showQuickPick.mockResolvedValueOnce({
            label: "Undock in Editor Tab",
            target: "editorTab",
        });
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);
        await registeredCommands.get("intelligit.openUndocked")?.();
        expect(latestUndockedProvider).toBeDefined();
        latestCommitPanelProvider!.refreshFileCountFor.mockClear();

        latestUndockedProvider!.emitFileCount(4);
        await waitForAsync();

        expect(
            latestCommitPanelProvider!.refreshFileCountFor.mock.calls,
            "the tab's load asks the docked panel to recount the tab's repository",
        ).toEqual([[path.resolve("/repo")]]);
    });

    it("disposes stale restored undocked panels instead of leaving an empty editor", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);

        const serializer = registerWebviewPanelSerializer.mock.calls.find(
            ([viewType]) => viewType === "intelligit.undocked",
        )?.[1] as
            | {
                  deserializeWebviewPanel: (
                      panel: { dispose: () => void },
                      state: unknown,
                  ) => Promise<void>;
              }
            | undefined;
        const restoredPanel = { dispose: vi.fn() };

        await serializer?.deserializeWebviewPanel(restoredPanel, {});

        expect(serializer).toBeDefined();
        expect(restoredPanel.dispose).toHaveBeenCalledTimes(1);
        expect(latestUndockedProvider).toBeUndefined();
    });

    it("activates and executes branch/file command handlers", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: mockDisposables,
        } as unknown as MockExtensionContext;
        const worktreeListOutput = [
            "worktree /repo",
            "HEAD feed1234",
            "branch refs/heads/main",
            "",
            "worktree /repo-feature",
            "HEAD a1b2c3d4",
            "branch refs/heads/feature-worktree",
            "",
        ].join("\0");
        executorRun.mockImplementation(async (args: string[]) => {
            if (args[0] === "worktree" && args[1] === "list") return worktreeListOutput;
            return defaultExecutorRunImpl(args);
        });
        await reportBranches(
            { name: "feature-worktree" },
            { name: "feature-unmerged" },
            { name: "feature-force" },
        );

        await activate(context);

        expect(registeredCommands.has("intelligit.refresh")).toBe(true);
        expect(registeredCommands.has("intelligit.refresh.color")).toBe(true);
        expect(registeredCommands.has("intelligit.graph.fetch")).toBe(true);
        expect(registeredCommands.has("intelligit.graph.fetch.color")).toBe(true);
        expect(registeredCommands.has("intelligit.graph.pull")).toBe(true);
        expect(registeredCommands.has("intelligit.graph.pull.color")).toBe(true);
        expect(registeredCommands.has("intelligit.graph.push")).toBe(true);
        expect(registeredCommands.has("intelligit.graph.push.color")).toBe(true);
        expect(registeredCommands.has("intelligit.graph.sync")).toBe(true);
        expect(registeredCommands.has("intelligit.graph.sync.color")).toBe(true);
        expect(registeredCommands.has("intelligit.selectRepository.color")).toBe(true);
        expect(registeredCommands.has("intelligit.openUndocked.color")).toBe(true);
        expect(registeredCommands.has("intelligit.openWorktree")).toBe(true);
        expect(registeredCommands.has("intelligit.createWorktreeFromBranch")).toBe(true);
        expect(registeredCommands.has("intelligit.worktree.create")).toBe(true);
        expect(registeredCommands.has("intelligit.worktree.delete")).toBe(true);
        expect(registeredCommands.has("intelligit.worktree.lock")).toBe(true);
        expect(registeredCommands.has("intelligit.worktree.unlock")).toBe(true);
        expect(registeredCommands.has("intelligit.worktree.move")).toBe(true);
        expect(registeredCommands.has("intelligit.worktree.prune")).toBe(true);
        expect(registeredCommands.has("intelligit.worktree.repair")).toBe(true);
        expect(registeredCommands.has("intelligit.checkout")).toBe(true);
        expect(registeredCommands.has("intelligit.fileDelete")).toBe(true);
        expect(registeredCommands.has("intelligit.openMergeConflict")).toBe(true);
        expect(registeredCommands.has("intelligit.openMergeConflictInVsCode")).toBe(true);
        expect(registeredCommands.has("intelligit.conflictAcceptYours")).toBe(true);
        expect(registeredCommands.has("intelligit.conflictAcceptTheirs")).toBe(true);
        expect(registeredCommands.has("intelligit.openConflictSession")).toBe(true);

        /** Fetches a registered command and fails the test with its command ID when missing. */
        function getCommand(id: string): CommandHandler {
            const cmd = registeredCommands.get(id);
            if (!cmd) throw new Error(`Missing command registration: ${id}`);
            return cmd;
        }

        await getCommand("intelligit.refresh")();
        await getCommand("intelligit.filterByBranch")("main");
        await getCommand("intelligit.showGitLog")();

        await getCommand("intelligit.checkout")({
            branch: { name: "feature-local", isRemote: false },
        });
        executorRun.mockClear();
        const worktreeParent = await fs.mkdtemp(path.join(os.tmpdir(), "intelligit-worktree-"));
        showOpenDialog.mockResolvedValueOnce([{ fsPath: worktreeParent, path: worktreeParent }]);
        showInputBox
            .mockResolvedValueOnce("feature-created")
            .mockResolvedValueOnce("feature-local");
        showErrorMessage.mockClear();
        await getCommand("intelligit.createWorktreeFromBranch")({
            branch: { name: "feature-local", isRemote: false },
        });
        expect(showErrorMessage).not.toHaveBeenCalled();
        expect(executorRun).toHaveBeenCalledWith([
            "worktree",
            "add",
            path.join(worktreeParent, "feature-created"),
            "feature-local",
        ]);
        await removeScratchDirectories(worktreeParent);
        executeCommandFallback.mockClear();
        executorRun.mockClear();
        // Git's worktree paths are resolved, so on Windows "/repo-feature" opens as a drive path.
        const vscode = await import("vscode");
        await getCommand("intelligit.openWorktree")({
            branch: {
                name: "feature-worktree",
                isRemote: false,
                worktreePath: "/repo-feature",
            },
        });
        expect(executeCommandFallback).toHaveBeenCalledWith(
            "vscode.openFolder",
            vscode.Uri.file(fixturePath("/repo-feature")),
            { forceNewWindow: false, forceReuseWindow: true },
        );

        executeCommandFallback.mockClear();
        executorRun.mockClear();
        await getCommand("intelligit.checkout")({
            branch: {
                name: "feature-worktree",
                isRemote: false,
                isCheckedOutInWorktree: true,
                isCurrentWorktree: false,
                worktreePath: "/repo-feature",
            },
        });
        expect(executorRun).not.toHaveBeenCalledWith(["checkout", "feature-worktree"]);
        expect(executeCommandFallback).toHaveBeenCalledWith(
            "vscode.openFolder",
            vscode.Uri.file(fixturePath("/repo-feature")),
            { forceNewWindow: false, forceReuseWindow: true },
        );
        executorRun.mockClear();
        showInformationMessage.mockClear();
        withProgress.mockClear();
        await getCommand("intelligit.worktree.delete")({
            path: "/repo-feature",
            branch: "feature-worktree",
            head: "a1b2c3d4",
            state: "linked",
            isMain: false,
            isCurrent: false,
            isLocked: false,
            isPrunable: false,
        });
        expect(executorRun).toHaveBeenCalledWith(["status", "--porcelain"]);
        expect(executorRun).toHaveBeenCalledWith([
            "worktree",
            "remove",
            fixturePath("/repo-feature"),
        ]);
        expect(showInformationMessage).toHaveBeenCalledWith("Deleted worktree /repo-feature");
        await getCommand("intelligit.worktree.lock")({
            path: "/repo-feature",
            branch: "feature-worktree",
        });
        await getCommand("intelligit.worktree.move")({
            path: "/repo-feature",
            branch: "feature-worktree",
        });
        for (const title of [
            "Deleting worktree /repo-feature...",
            "Locking worktree /repo-feature...",
            "Moving worktree /repo-feature...",
        ]) {
            expect(withProgress).toHaveBeenCalledWith(
                expect.objectContaining({ location: 15, title: expect.stringContaining(title) }),
                expect.any(Function),
            );
        }
        await getCommand("intelligit.newBranchFrom")({
            branch: { name: "feature-local", isRemote: false },
        });
        await getCommand("intelligit.checkoutAndRebase")({
            branch: { name: "feature-local", isRemote: false },
        });
        await getCommand("intelligit.rebaseCurrentOnto")({
            branch: { name: "feature-local", isRemote: false },
        });
        await getCommand("intelligit.mergeIntoCurrent")({
            branch: { name: "feature-local", isRemote: false },
        });
        await getCommand("intelligit.updateBranch")({
            branch: { name: "main", isRemote: false, isCurrent: true },
        });
        await getCommand("intelligit.pushBranch")({
            branch: { name: "main", isRemote: false, isCurrent: true, remote: "origin" },
        });
        await getCommand("intelligit.renameBranch")({
            branch: { name: "feature-local", isRemote: false },
        });
        await getCommand("intelligit.deleteBranch")({
            branch: { name: "feature-unmerged", isRemote: false },
        });
        await getCommand("intelligit.deleteBranch")({
            branch: { name: "feature-force", isRemote: false },
        });
        await getCommand("intelligit.deleteBranch")({
            branch: { name: "origin/feature-remote", isRemote: true, remote: "origin" },
        });

        await getCommand("intelligit.fileRollback")({ filePath: "src/a.ts" });
        await getCommand("intelligit.fileJumpToSource")({ filePath: "src/a.ts" });
        await getCommand("intelligit.fileDelete")({ filePath: "src/a.ts" });
        await getCommand("intelligit.fileShelve")({ filePath: "src/a.ts" });
        await getCommand("intelligit.fileRefresh")();
        await getCommand("intelligit.openMergeConflict")({
            filePath: "src/conflicted.ts",
        });
        await getCommand("intelligit.openMergeConflictInVsCode")({
            filePath: "src/conflicted.ts",
        });
        await getCommand("intelligit.conflictAcceptYours")({
            filePath: "src/conflicted.ts",
        });
        await getCommand("intelligit.conflictAcceptTheirs")({
            filePath: "src/conflicted.ts",
        });
        await getCommand("intelligit.mergeConflictsRefresh")();
        await getCommand("intelligit.openConflictSession")();

        expect(executorRun).toHaveBeenCalled();
        expect(showInformationMessage).toHaveBeenCalled();
        expect(showWarningMessage).toHaveBeenCalled();
        expect(gitOpsState.acceptConflictSide).toHaveBeenCalledWith("src/conflicted.ts", "ours");
        expect(gitOpsState.acceptConflictSide).toHaveBeenCalledWith("src/conflicted.ts", "theirs");
        expect(withProgress).toHaveBeenCalledWith(
            expect.objectContaining({
                location: 15,
                title: expect.stringContaining("Deleting remote branch origin/feature-remote"),
            }),
            expect.any(Function),
        );
        expect(deleteFileWithFallback).toHaveBeenCalled();
    });

    /** Activates the extension with the shared mock context used by command-branch tests. */
    async function activateExtensionForCommandTests(): Promise<void> {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);
    }

    /**
     * Puts rows into the branch list Git reports, replacing any of the same name and kind. A branch
     * click reads that list when its turn comes, and acts on a branch only if Git lists it (#548).
     */
    async function reportBranches(
        ...rows: Array<Record<string, unknown> & { name: string }>
    ): Promise<void> {
        const added = rows.map((row) => ({
            hash: "a1b2c3d4",
            isRemote: false,
            isCurrent: false,
            ahead: 0,
            behind: 0,
            ...row,
        }));
        const reported = ((await gitOpsState.getBranches.getMockImplementation()?.()) ??
            []) as Array<{ name: string; isRemote: boolean }>;
        gitOpsState.getBranches.mockResolvedValue([
            ...reported.filter(
                (row) =>
                    !added.some((add) => add.name === row.name && add.isRemote === row.isRemote),
            ),
            ...added,
        ] as never);
    }

    /** Has Git list `branch` as checked out in a second worktree, at `/repo-feature`. */
    function checkOutInAnotherWorktree(branch: string): void {
        const worktreeListOutput = [
            "worktree /repo",
            "HEAD feed1234",
            "branch refs/heads/main",
            "",
            "worktree /repo-feature",
            "HEAD a1b2c3d4",
            `branch refs/heads/${branch}`,
            "",
        ].join("\0");
        executorRun.mockImplementation(async (args: string[]) => {
            if (args[0] === "worktree" && args[1] === "list") return worktreeListOutput;
            return defaultExecutorRunImpl(args);
        });
    }

    /** Fetches a registered command for focused command tests. */
    function requireCommand(id: string): CommandHandler {
        const command = registeredCommands.get(id);
        if (!command) throw new Error(`Missing command registration: ${id}`);
        return command;
    }

    it("bulk branch delete rejects the current branch before mutating any branch", async () => {
        await activateExtensionForCommandTests();
        executorRun.mockClear();

        await requireCommand("intelligit.deleteBranches")({
            branches: [
                { name: "main", isRemote: false, isCurrent: true },
                { name: "feature-local", isRemote: false, isCurrent: false },
            ],
        });

        expect(executorRun).not.toHaveBeenCalledWith(
            expect.arrayContaining(["branch", "-d", "feature-local"]),
        );
        expect(showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("current branch"));
    });

    it("bulk branch delete rejects branches checked out in another worktree before mutating any branch", async () => {
        await activateExtensionForCommandTests();
        await reportBranches({ name: "feature-worktree" });
        checkOutInAnotherWorktree("feature-worktree");
        executorRun.mockClear();

        await requireCommand("intelligit.deleteBranches")({
            branches: [
                {
                    name: "feature-worktree",
                    isRemote: false,
                    isCheckedOutInWorktree: true,
                    isCurrentWorktree: false,
                },
                { name: "feature-local", isRemote: false },
            ],
        });

        expect(executorRun).not.toHaveBeenCalledWith(
            expect.arrayContaining(["branch", "-d", "feature-local"]),
        );
        expect(showWarningMessage).toHaveBeenCalledWith(
            expect.stringContaining("feature-worktree"),
        );
    });

    it("rename warns instead of prompting for a branch checked out in another worktree", async () => {
        await activateExtensionForCommandTests();
        await reportBranches({ name: "feature-worktree" });
        checkOutInAnotherWorktree("feature-worktree");
        executorRun.mockClear();
        showInputBox.mockClear();
        showWarningMessage.mockClear();

        await requireCommand("intelligit.renameBranch")({
            branch: {
                name: "feature-worktree",
                isRemote: false,
                isCheckedOutInWorktree: true,
                isCurrentWorktree: false,
            },
        });

        expect(showWarningMessage).toHaveBeenCalledWith(
            expect.stringContaining("feature-worktree"),
            { modal: true },
            "OK",
        );
        expect(showInputBox).not.toHaveBeenCalled();
        expect(executorRun).not.toHaveBeenCalledWith(["branch", "-m", expect.anything()]);
    });

    it("rejects stale branch names from graph bulk delete without deleting a subset", async () => {
        await activateExtensionForCommandTests();
        executorRun.mockClear();

        latestCommitGraphProvider!.emitDeleteBranches(["feature-local", "missing-branch"]);
        await waitForAsync();

        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Cannot delete missing branch(es): missing-branch"),
        );
        expect(executorRun).not.toHaveBeenCalledWith(
            expect.arrayContaining(["branch", "-d", "feature-local"]),
        );
    });

    it("graph bulk branch delete preserves remote branch rows before command dispatch", async () => {
        await activateExtensionForCommandTests();
        executorRun.mockClear();

        latestCommitGraphProvider!.emitDeleteBranches([
            { name: "origin/feature-remote", seenHash: FULL_HASH },
        ]);
        await waitForAsync();

        expect(executorRun).toHaveBeenCalledWith([
            "push",
            `--force-with-lease=refs/heads/feature-remote:${FULL_HASH}`,
            "origin",
            "--delete",
            "refs/heads/feature-remote",
        ]);
        expect(executorRun).not.toHaveBeenCalledWith(["branch", "-d", "origin/feature-remote"]);
    });

    it("bulk branch delete deletes branches sequentially, offers local delete actions, and refreshes once", async () => {
        gitOpsState.getBranches.mockResolvedValue([
            {
                name: "main",
                hash: "feed1234",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
            {
                name: "feature-local",
                hash: "a1b2c3d4",
                isRemote: false,
                isCurrent: false,
                upstream: "origin/feature-local",
                ahead: 0,
                behind: 0,
            },
            {
                name: "feature-two",
                hash: "b2c3d4e5",
                isRemote: false,
                isCurrent: false,
                upstream: "origin/feature-two",
                ahead: 0,
                behind: 0,
            },
            {
                name: "origin/feature-local",
                hash: "a1b2c3d4",
                isRemote: true,
                isCurrent: false,
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
            {
                name: "origin/feature-two",
                hash: "b2c3d4e5",
                isRemote: true,
                isCurrent: false,
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
        ]);
        await activateExtensionForCommandTests();
        executorRun.mockClear();
        latestCommitPanelProvider?.refresh.mockClear();

        await requireCommand("intelligit.deleteBranches")({
            // Rows a view sends carry the commit they showed, which Delete Tracked Branch leases on.
            branches: [
                {
                    name: "feature-local",
                    isRemote: false,
                    isCurrent: false,
                    seenHash: "a1b2c3d4".repeat(5),
                },
                {
                    name: "feature-two",
                    isRemote: false,
                    isCurrent: false,
                    seenHash: "b2c3d4e5".repeat(5),
                },
            ],
        });

        const deleteCalls = executorRun.mock.calls
            .map(([args]) => args)
            .filter((args) => args[0] === "branch" && args[1] === "-d")
            .map((args) => args.slice(0, 3));
        expect(deleteCalls).toEqual([
            ["branch", "-d", "feature-local"],
            ["branch", "-d", "feature-two"],
        ]);
        const deletedToasts = showInformationMessage.mock.calls
            .filter(([message]) => typeof message === "string" && message.startsWith("Deleted:"))
            .map(([message, ...actions]) => [message, ...actions]);
        expect(deletedToasts).toEqual([
            ["Deleted: feature-local", "Restore", "Delete Tracked Branch"],
            ["Deleted: feature-two", "Restore", "Delete Tracked Branch"],
        ]);
        expect(latestCommitPanelProvider?.refresh).toHaveBeenCalledTimes(1);
    });

    it("bulk branch delete runs push-delete for remote branch rows", async () => {
        await activateExtensionForCommandTests();
        executorRun.mockClear();

        await requireCommand("intelligit.deleteBranches")({
            branches: [
                {
                    name: "origin/feature-remote",
                    isRemote: true,
                    isCurrent: false,
                    remote: "origin",
                    seenHash: FULL_HASH,
                },
            ],
        });

        expect(executorRun).toHaveBeenCalledWith([
            "push",
            `--force-with-lease=refs/heads/feature-remote:${FULL_HASH}`,
            "origin",
            "--delete",
            "refs/heads/feature-remote",
        ]);
        expect(executorRun).not.toHaveBeenCalledWith([
            "branch",
            "-d",
            "-r",
            "origin/feature-remote",
        ]);
    });

    it("bulk branch delete supports the tracked-remote delete action for local branches", async () => {
        gitOpsState.getBranches.mockResolvedValue([
            {
                name: "main",
                hash: "feed1234",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
            {
                name: "feature-local",
                hash: FULL_HASH,
                isRemote: false,
                isCurrent: false,
                upstream: "origin/feature-local",
                ahead: 0,
                behind: 0,
            },
            {
                name: "origin/feature-local",
                hash: FULL_HASH,
                isRemote: true,
                isCurrent: false,
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
        ]);
        showInformationMessage.mockImplementation(async (message?: string) => {
            if (typeof message === "string" && message.startsWith("Deleted: feature-local")) {
                return "Delete Tracked Branch";
            }
            return undefined;
        });
        await activateExtensionForCommandTests();
        executorRun.mockClear();

        await requireCommand("intelligit.deleteBranches")({
            branches: [
                {
                    name: "feature-local",
                    hash: FULL_HASH,
                    seenHash: FULL_HASH,
                    isRemote: false,
                    isCurrent: false,
                    upstream: "origin/feature-local",
                },
            ],
        });

        expect(executorRun).toHaveBeenCalledWith(["branch", "-d", "feature-local"]);
        // The tracked-branch delete takes its own turn in the click queue once Delete returns (#548).
        await vi.waitFor(() =>
            expect(executorRun).toHaveBeenCalledWith([
                "push",
                `--force-with-lease=refs/heads/feature-local:${FULL_HASH}`,
                "origin",
                "--delete",
                "refs/heads/feature-local",
            ]),
        );
        expect(showInformationMessage).toHaveBeenCalledWith(
            "Deleted: feature-local",
            "Restore",
            "Delete Tracked Branch",
        );
    });

    it("bulk branch delete reports partial failures after earlier deletions succeed", async () => {
        gitOpsState.getBranches.mockResolvedValue([
            {
                name: "main",
                hash: "feed1234",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
            {
                name: "feature-local",
                hash: "a1b2c3d4",
                isRemote: false,
                isCurrent: false,
                ahead: 0,
                behind: 0,
            },
            {
                name: "feature-fails",
                hash: "b2c3d4e5",
                isRemote: false,
                isCurrent: false,
                ahead: 0,
                behind: 0,
            },
        ]);
        executorRun.mockImplementation(async (args: string[]) => {
            if (args[0] === "branch" && args[1] === "-d" && args[2] === "feature-fails") {
                throw new Error("cannot delete feature-fails");
            }
            return defaultExecutorRunImpl(args);
        });
        await activateExtensionForCommandTests();
        executorRun.mockClear();
        gitOpsState.getBranches.mockClear();

        await requireCommand("intelligit.deleteBranches")({
            branches: [
                { name: "feature-local", isRemote: false, isCurrent: false },
                { name: "feature-fails", isRemote: false, isCurrent: false },
            ],
        });

        expect(executorRun).toHaveBeenCalledWith(
            expect.arrayContaining(["branch", "-d", "feature-local"]),
        );
        expect(gitOpsState.getBranches).toHaveBeenCalled();
        expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("partially deleted"));
    });

    it("bulk branch delete reports a direct failure when the first delete fails", async () => {
        gitOpsState.getBranches.mockResolvedValue([
            {
                name: "main",
                hash: "feed1234",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
            {
                name: "feature-fails",
                hash: "b2c3d4e5",
                isRemote: false,
                isCurrent: false,
                ahead: 0,
                behind: 0,
            },
        ]);
        executorRun.mockImplementation(async (args: string[]) => {
            if (args[0] === "branch" && args[1] === "-d" && args[2] === "feature-fails") {
                throw new Error("cannot delete feature-fails");
            }
            return defaultExecutorRunImpl(args);
        });
        await activateExtensionForCommandTests();
        executorRun.mockClear();

        await requireCommand("intelligit.deleteBranches")({
            branches: [{ name: "feature-fails", isRemote: false, isCurrent: false }],
        });

        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("failed to delete feature-fails"),
        );
        expect(showErrorMessage).not.toHaveBeenCalledWith(
            expect.stringContaining("partially deleted 0"),
        );
    });

    it("does not open the undocked editor tab on activation when undockableWindow is enabled", async () => {
        configurationValues.set("undockableWindow", true);
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);

        expect(latestUndockedProvider).toBeUndefined();
        expect(executeCommandFallback).not.toHaveBeenCalledWith("workbench.action.reloadWindow");
    });

    it("opens and reopens the undocked editor tab only from showGitLog without changing settings or reloading on close", async () => {
        configurationValues.set("undockableWindow", true);
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);

        await registeredCommands.get("intelligit.showGitLog")?.();

        const firstUndocked = latestUndockedProvider;
        expect(firstUndocked?.open).toHaveBeenCalledTimes(1);
        expect(firstUndocked?.refresh).toHaveBeenCalledTimes(1);
        expect(configurationUpdate).not.toHaveBeenCalled();
        expect(executeCommandFallback).not.toHaveBeenCalledWith("workbench.action.reloadWindow");

        firstUndocked?.dispose();

        expect(configurationUpdate).not.toHaveBeenCalled();
        expect(executeCommandFallback).not.toHaveBeenCalledWith("workbench.action.reloadWindow");

        await registeredCommands.get("intelligit.showGitLog")?.();

        expect(latestUndockedProvider).not.toBe(firstUndocked);
        expect(latestUndockedProvider?.open).toHaveBeenCalledTimes(1);
    });

    it("refreshes the undocked commit panel when docked commit state changes", async () => {
        vi.resetModules();
        vi.useFakeTimers();
        let context: MockExtensionContext | undefined;
        try {
            configurationValues.set("undockableWindow", true);
            const { activate } = await import("../../../src/extension");
            context = {
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: [],
            } as unknown as MockExtensionContext;

            await activate(context);
            await registeredCommands.get("intelligit.showGitLog")?.();

            const undocked = latestUndockedProvider;
            expect(undocked).toBeDefined();
            latestCommitPanelProvider!.refresh.mockClear();
            latestCommitPanelProvider!.refreshSilent.mockClear();
            undocked!.refresh.mockClear();
            undocked!.refreshSilent.mockClear();

            latestCommitPanelProvider!.emitWorkingTreeChanged();
            await waitForAsync();

            expect(undocked!.refresh).not.toHaveBeenCalled();
            expect(undocked!.refreshSilent).toHaveBeenCalledTimes(1);
            expect(latestCommitPanelProvider!.refresh).not.toHaveBeenCalled();

            undocked!.refresh.mockClear();
            undocked!.refreshSilent.mockClear();

            undocked!.emitWorkingTreeChanged();
            await waitForAsync();

            expect(latestCommitPanelProvider!.refresh).not.toHaveBeenCalled();
            expect(latestCommitPanelProvider!.refreshSilent).toHaveBeenCalledTimes(1);
            expect(latestCommitGraphProvider!.refresh).toHaveBeenCalledTimes(1);

            latestCommitPanelProvider!.refresh.mockClear();
            latestCommitPanelProvider!.refreshSilent.mockClear();
            latestCommitGraphProvider!.refresh.mockClear();

            textDocListeners[0]?.({
                document: { uri: { fsPath: "/repo/src/example.ts", path: "/repo/src/example.ts" } },
            });
            vi.advanceTimersByTime(300);
            await waitForAsync();

            expect(latestCommitPanelProvider!.refresh).not.toHaveBeenCalled();
            expect(latestCommitPanelProvider!.refreshSilent).toHaveBeenCalledTimes(1);
            expect(undocked!.refresh).not.toHaveBeenCalled();
            expect(undocked!.refreshSilent).toHaveBeenCalledTimes(1);

            latestCommitPanelProvider!.refresh.mockClear();
            latestCommitPanelProvider!.refreshSilent.mockClear();
            undocked!.refresh.mockClear();
            undocked!.refreshSilent.mockClear();

            fsWatchCallbacks[0]?.("change", "index");
            vi.advanceTimersByTime(300);
            await waitForAsync();

            expect(latestCommitPanelProvider!.refresh).not.toHaveBeenCalled();
            expect(latestCommitPanelProvider!.refreshSilent).toHaveBeenCalledTimes(1);
            expect(undocked!.refresh).not.toHaveBeenCalled();
            expect(undocked!.refreshSilent).toHaveBeenCalledTimes(1);
        } finally {
            for (const subscription of context?.subscriptions ?? []) subscription.dispose();
            vi.useRealTimers();
        }
    });

    it("refreshes the commit panel from VS Code Git repository state changes", async () => {
        vi.useFakeTimers();
        try {
            const { activate } = await import("../../../src/extension");
            const context = {
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: [],
            } as unknown as MockExtensionContext;

            await activate(context);
            await waitForAsync();

            expect(vscodeGitActivate).toHaveBeenCalledTimes(1);
            expect(vscodeGitGetAPI).toHaveBeenCalledWith(1);
            expect(gitRepositoryStateListeners).toHaveLength(1);

            latestCommitPanelProvider!.refresh.mockClear();
            latestCommitPanelProvider!.refreshSilent.mockClear();

            gitRepositoryStateListeners[0]();
            vi.advanceTimersByTime(299);
            await Promise.resolve();

            expect(latestCommitPanelProvider!.refresh).not.toHaveBeenCalled();
            expect(latestCommitPanelProvider!.refreshSilent).not.toHaveBeenCalled();

            vi.advanceTimersByTime(1);
            await waitForAsync();

            expect(latestCommitPanelProvider!.refresh).not.toHaveBeenCalled();
            expect(latestCommitPanelProvider!.refreshSilent).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("ignores stale undocked restore state on activation and keeps docked providers registered", async () => {
        configurationValues.set("undockableWindow", true);
        const workspaceState = createWorkspaceState({
            "intelligit.restoreUndockedEditorOnActivation": true,
        });
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            workspaceState,
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);

        expect(latestUndockedProvider).toBeUndefined();
        expect(registerWebviewViewProvider).toHaveBeenCalledWith(
            "intelligit.commitGraph",
            expect.any(MockCommitGraphViewProvider),
            { webviewOptions: { retainContextWhenHidden: true } },
        );
        expect(registerWebviewViewProvider).toHaveBeenCalledWith(
            "intelligit.commitPanel",
            expect.any(MockCommitPanelViewProvider),
            { webviewOptions: { retainContextWhenHidden: true } },
        );
        expect(registeredCommands.has("intelligit.fileRollback")).toBe(true);
        expect(registeredCommands.has("intelligit.fileFetch")).toBe(true);
        expect(registeredCommands.has("intelligit.filePull")).toBe(true);
        expect(registeredCommands.has("intelligit.filePush")).toBe(true);
        expect(workspaceState?.update).not.toHaveBeenCalledWith(
            "intelligit.restoreUndockedEditorOnActivation",
            expect.anything(),
        );
    });

    it("docks the undocked editor from the command without reloading", async () => {
        configurationValues.set("undockableWindow", true);
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);
        await registeredCommands.get("intelligit.showGitLog")?.();

        const opened = latestUndockedProvider;
        await registeredCommands.get("intelligit.dockWindow")?.();

        expect(opened?.dispose).toHaveBeenCalled();
        expect(configurationUpdate).toHaveBeenCalledWith("undockableWindow", false, true);
        expect(executeCommandFallback).toHaveBeenCalledWith("intelligit.commitPanel.focus");
        expect(executeCommandFallback).toHaveBeenCalledWith("intelligit.commitGraph.focus");
        expect(executeCommandFallback).not.toHaveBeenCalledWith("workbench.action.reloadWindow");
    });

    it("docks the undocked editor from the webview button without reloading", async () => {
        configurationValues.set("undockableWindow", true);
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);
        await registeredCommands.get("intelligit.showGitLog")?.();

        const opened = latestUndockedProvider;
        opened?.requestDock();
        await waitForAsync();

        expect(opened?.dispose).toHaveBeenCalled();
        expect(configurationUpdate).toHaveBeenCalledWith("undockableWindow", false, true);
        expect(executeCommandFallback).toHaveBeenCalledWith("intelligit.commitPanel.focus");
        expect(executeCommandFallback).toHaveBeenCalledWith("intelligit.commitGraph.focus");
        expect(executeCommandFallback).not.toHaveBeenCalledWith("workbench.action.reloadWindow");
    });

    it("openUndocked shows undock options and opens the unified editor tab", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);

        await registeredCommands.get("intelligit.openUndocked")?.();

        expect(showQuickPick).toHaveBeenCalledWith(
            expect.arrayContaining([
                expect.objectContaining({ label: "Undock in Editor Tab", target: "editorTab" }),
                expect.objectContaining({ label: "Undock in New Window", target: "newWindow" }),
            ]),
            expect.objectContaining({ placeHolder: "Choose how to undock IntelliGit" }),
        );
        expect(configurationUpdate).toHaveBeenCalledWith("undockableWindow", true, true);
        expect(latestUndockedProvider?.open).toHaveBeenCalledTimes(1);
        expect(executeCommandFallback).not.toHaveBeenCalledWith("workbench.action.reloadWindow");
    });

    it("openUndocked can move the unified editor to a new VS Code window", async () => {
        showQuickPick.mockResolvedValueOnce({ target: "newWindow" });
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);

        await registeredCommands.get("intelligit.openUndocked")?.();

        expect(configurationUpdate).toHaveBeenCalledWith("undockableWindow", true, true);
        expect(latestUndockedProvider?.open).toHaveBeenCalledTimes(1);
        expect(executeCommandFallback).toHaveBeenCalledWith(
            "workbench.action.moveEditorToNewWindow",
        );
        expect(executeCommandFallback).not.toHaveBeenCalledWith("workbench.action.reloadWindow");
    });

    it("openUndocked does not move the active editor when the undocked panel is already open", async () => {
        showQuickPick
            .mockResolvedValueOnce({ target: "newWindow" })
            .mockResolvedValueOnce({ target: "newWindow" });
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);

        await registeredCommands.get("intelligit.openUndocked")?.();
        const opened = latestUndockedProvider;
        expect(opened?.open).toHaveBeenCalledTimes(1);
        expect(executeCommandFallback).toHaveBeenCalledWith(
            "workbench.action.moveEditorToNewWindow",
        );

        executeCommandFallback.mockClear();
        await registeredCommands.get("intelligit.openUndocked")?.();

        expect(opened?.open).toHaveBeenCalledTimes(1);
        expect(opened?.reveal).toHaveBeenCalledTimes(1);
        expect(executeCommandFallback).not.toHaveBeenCalledWith(
            "workbench.action.moveEditorToNewWindow",
        );
    });

    // All current-branch update entry points use the selected shared Pull transaction.
    it("updates the current local branch with the configured shared Pull strategy", async () => {
        configurationValues.set("updateStrategy", "merge");
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);

        await registeredCommands.get("intelligit.updateBranch")?.({
            branch: {
                name: "main",
                isRemote: false,
                isCurrent: true,
                upstream: "origin/main",
                remote: "origin",
            },
        });

        expect(gitOpsState.pullPreservingLocalChanges).toHaveBeenCalledTimes(1);
        expect(gitOpsState.pullPreservingLocalChanges).toHaveBeenCalledWith(
            expect.objectContaining({ strategy: "merge" }),
        );
        const calls = executorRun.mock.calls.map(([args]) => args);
        expect(
            calls.filter((args) => Array.isArray(args) && args.includes("merge")),
            "updating the checked-out branch still merged the tracked remote ref",
        ).toEqual([]);
        expect(executorRun).not.toHaveBeenCalledWith([
            "fetch",
            "origin",
            "--recurse-submodules=no",
            "--progress",
            "--prune",
        ]);
        expect(executorRun).not.toHaveBeenCalledWith(["pull", "--ff-only"]);
        expect(executorRun).not.toHaveBeenCalledWith(["pull", "--ff-only", "origin", "main"]);
    });

    // Updated for #218: the subject is unchanged -- a stale `isCurrent` flag in the menu payload
    // must not send the checked-out branch down the not-checked-out path -- but the branch it must
    // take is now the shared pull rather than fetch-then-merge.
    it("uses the current-branch pull path when cached branch metadata misses the current flag", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);

        await registeredCommands.get("intelligit.updateBranch")?.({
            branch: {
                name: "main",
                isRemote: false,
                isCurrent: false,
                remote: "origin",
            },
        });

        expect(gitOpsState.pullPreservingLocalChanges).toHaveBeenCalledTimes(1);
        expect(executorRun).not.toHaveBeenCalledWith([
            "fetch",
            "origin",
            "refs/heads/main:refs/heads/main",
            "--recurse-submodules=no",
            "--progress",
            "--prune",
        ]);
    });

    it("shows a concise professional update error for fast-forward divergence output", async () => {
        const divergentError = [
            "From github.com:MaheshKok/IntelliGit",
            " * branch            main       -> FETCH_HEAD",
            "hint: Diverging branches can't be fast-forwarded, you need to either:",
            "hint:",
            "hint: \tgit merge --no-ff",
            "hint:",
            "hint: or:",
            "hint:",
            "hint: \tgit rebase",
            "hint:",
            'hint: Disable this message with "git config set advice.diverging false"',
            "fatal: Not possible to fast-forward, aborting.",
        ].join("\n");
        executorRun.mockImplementation(async (args: string[]) => {
            if (
                args[0] === "fetch" &&
                args[1] === "origin" &&
                args[2] === "refs/heads/feature-remote:refs/heads/feature-remote"
            ) {
                throw new Error(divergentError);
            }
            return defaultExecutorRunImpl(args);
        });

        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);
        await reportBranches({ name: "feature-remote", remote: "origin" });

        await registeredCommands.get("intelligit.updateBranch")?.({
            branch: {
                name: "feature-remote",
                isRemote: false,
                isCurrent: false,
                remote: "origin",
            },
        });

        expect(showErrorMessage).toHaveBeenCalledWith(
            "Update failed: The local and remote branches have diverged. Merge or rebase the tracked remote branch, then try again.",
        );
    });

    // Updated for #218: the failure is now armed on the shared `pull --rebase` instead of on the
    // merge the current-branch path used to run. The contract is unchanged -- an update that
    // leaves unresolved files opens the Conflicts session instead of reporting a raw Git error.
    it("opens conflict session when a current-branch update leaves unresolved conflicts", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);

        gitOpsState.pullPreservingLocalChanges.mockResolvedValue({
            kind: "integration-conflict",
            error: new Error("merge conflict"),
            hasUnmergedPaths: true,
        });
        gitOpsState.getConflictFilesDetailed.mockResolvedValue([
            {
                path: "src/conflicted.ts",
                code: "UU",
                ours: "Modified",
                theirs: "Modified",
            },
        ]);

        await registeredCommands.get("intelligit.updateBranch")?.({
            branch: {
                name: "main",
                isRemote: false,
                isCurrent: true,
                upstream: "origin/main",
                remote: "origin",
            },
        });

        const vscode = await import("vscode");
        const createWebviewPanelMock = vi.mocked(vscode.window.createWebviewPanel);
        expect(createWebviewPanelMock).toHaveBeenCalledWith(
            "intelligit.mergeConflictSession",
            "Conflicts",
            expect.any(Number),
            expect.objectContaining({ enableScripts: true }),
        );
        expect(showWarningMessage).toHaveBeenCalledWith(
            expect.stringContaining("Pull stopped for conflicts"),
        );
        expect(showErrorMessage).not.toHaveBeenCalledWith(
            expect.stringContaining("Update failed:"),
        );
        const panelResult = createWebviewPanelMock.mock.results[0]?.value as
            { dispose?: () => void } | undefined;
        panelResult?.dispose?.();
    });

    it("refreshes conflict UI after opening the VS Code merge editor", async () => {
        const vscode = await import("vscode");
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);
        expect(latestCommitPanelProvider).toBeDefined();

        executeCommandFallback.mockClear();
        latestCommitPanelProvider!.refreshSilent.mockClear();
        gitOpsState.getConflictFilesDetailed.mockClear();

        await registeredCommands.get("intelligit.openMergeConflictInVsCode")?.({
            filePath: "src/conflicted.ts",
        });

        expect(executeCommandFallback).toHaveBeenCalledWith(
            "git.openMergeEditor",
            vscode.Uri.file(fixturePath("/repo/src/conflicted.ts")),
        );
        expect(executeCommandFallback).not.toHaveBeenCalledWith("vscode.open", expect.anything());
        expect(latestCommitPanelProvider!.refreshSilent).toHaveBeenCalledTimes(1);
    });

    it("rejects unsafe conflict-session accept paths before git operations", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);
        gitOpsState.getConflictFilesDetailed.mockResolvedValue([
            {
                path: "src/conflicted.ts",
                code: "UU",
                ours: "Modified",
                theirs: "Modified",
            },
        ]);

        await registeredCommands.get("intelligit.openConflictSession")?.();

        const vscode = await import("vscode");
        const createWebviewPanelMock = vi.mocked(vscode.window.createWebviewPanel);
        /** Webview panel subset captured from `createWebviewPanel` calls. */
        type CreatedPanel = {
            webview: {
                onDidReceiveMessage: ReturnType<typeof vi.fn>;
            };
            dispose?: () => void;
        };
        const panelResult = createWebviewPanelMock.mock.results[0]?.value as
            CreatedPanel | undefined;
        const handler = panelResult?.webview.onDidReceiveMessage.mock.calls[0]?.[0] as
            ((msg: unknown) => Promise<void>) | undefined;
        expect(handler).toBeDefined();

        gitOpsState.acceptConflictSide.mockClear();
        showErrorMessage.mockClear();
        await handler?.({ type: "acceptYours", filePath: "../secret.txt" });
        await handler?.({ type: "acceptTheirs", filePath: "/tmp/secret.txt" });

        expect(gitOpsState.acceptConflictSide).not.toHaveBeenCalled();
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Rejected path escaping repo root: ../secret.txt",
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Rejected non-relative path: /tmp/secret.txt",
        );

        gitOpsState.acceptConflictSide.mockClear();
        showErrorMessage.mockClear();
        await handler?.({ type: "acceptYours", filePath: "   " });

        expect(gitOpsState.acceptConflictSide).not.toHaveBeenCalled();
        expect(showErrorMessage).not.toHaveBeenCalled();

        gitOpsState.acceptConflictSide.mockClear();
        showErrorMessage.mockClear();
        await handler?.({ type: "acceptYours", filePath: "src/conflicted.ts " });

        expect(gitOpsState.acceptConflictSide).toHaveBeenCalledWith("src/conflicted.ts ", "ours");
        expect(showErrorMessage).not.toHaveBeenCalled();
        panelResult?.dispose?.();
    });

    it("aborts merge from conflict session after confirmation", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);
        gitOpsState.getConflictFilesDetailed.mockResolvedValue([
            {
                path: "src/conflicted.ts",
                code: "UU",
                ours: "Modified",
                theirs: "Modified",
            },
        ]);

        await registeredCommands.get("intelligit.openConflictSession")?.();

        const vscode = await import("vscode");
        const createWebviewPanelMock = vi.mocked(vscode.window.createWebviewPanel);
        type CreatedPanel = {
            webview: {
                onDidReceiveMessage: ReturnType<typeof vi.fn>;
            };
            dispose: ReturnType<typeof vi.fn>;
        };
        const panelResult = createWebviewPanelMock.mock.results[0]?.value as
            CreatedPanel | undefined;
        const handler = panelResult?.webview.onDidReceiveMessage.mock.calls[0]?.[0] as
            ((msg: unknown) => Promise<void>) | undefined;
        expect(handler).toBeDefined();

        gitOpsState.abortMerge.mockClear();
        await handler?.({ type: "abortMerge" });

        expect(gitOpsState.abortMerge).toHaveBeenCalledTimes(1);
        expect(panelResult?.dispose).toHaveBeenCalled();
        expect(showInformationMessage).toHaveBeenCalledWith("Merge aborted.");
    });

    // Updated for #218: the old current-branch path ran fetch and then merge, and this test
    // pinned that a failure in the fetch half never opened the Conflicts session. `pull --rebase`
    // has no separate fetch half, so the surviving contract is the one that still discriminates:
    // an update failure that leaves no unresolved files reports itself and opens nothing.
    it("does not open a conflict session when a current-branch update fails without conflicts", async () => {
        gitOpsState.pullPreservingLocalChanges.mockResolvedValue({
            kind: "failed",
            phase: "pull",
            error: new Error("fetch failed"),
            localChanges: "untouched",
        });
        gitOpsState.getConflictFilesDetailed.mockResolvedValue([]);

        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);

        await registeredCommands.get("intelligit.updateBranch")?.({
            branch: {
                name: "main",
                isRemote: false,
                isCurrent: true,
                upstream: "origin/main",
                remote: "origin",
            },
        });

        const vscode = await import("vscode");
        const createWebviewPanelMock = vi.mocked(vscode.window.createWebviewPanel);
        expect(createWebviewPanelMock).not.toHaveBeenCalledWith(
            "intelligit.mergeConflictSession",
            "Conflicts",
            expect.any(Number),
            expect.objectContaining({ enableScripts: true }),
        );
        expect(showErrorMessage).toHaveBeenCalledWith("Pull failed: fetch failed");
    });

    it("updates non-current local branch via fetch refspec without checkout", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);
        await reportBranches({ name: "feature-remote", remote: "origin" });

        await registeredCommands.get("intelligit.updateBranch")?.({
            branch: {
                name: "feature-remote",
                isRemote: false,
                isCurrent: false,
                remote: "origin",
            },
        });

        expect(executorRun).toHaveBeenCalledWith([
            "fetch",
            "origin",
            "refs/heads/feature-remote:refs/heads/feature-remote",
            "--recurse-submodules=no",
            "--progress",
            "--prune",
        ]);
        expect(executorRun).not.toHaveBeenCalledWith(["checkout", "feature-remote"]);
        expect(withProgress).toHaveBeenCalledWith(
            expect.objectContaining({
                location: 15,
                title: expect.stringContaining("Updating feature-remote"),
            }),
            expect.any(Function),
        );
    });

    // Update A is clicked while A is checked out, and waits behind a Checkout B clicked first. When
    // its turn comes A is no longer current, so it must fetch A instead of pulling into B (#548).
    describe("Update clicked behind a Checkout of another branch (#548)", () => {
        const local = (name: string, current: string) => ({
            name,
            hash: FULL_HASH,
            isRemote: false,
            isCurrent: name === current,
            upstream: `origin/${name}`,
            remote: "origin",
            ahead: 0,
            behind: 0,
        });
        const remote = (name: string) => ({
            name: `origin/${name}`,
            hash: FULL_HASH,
            isRemote: true,
            isCurrent: false,
            remote: "origin",
            ahead: 0,
            behind: 0,
        });
        const onBranch = (current: string) => [
            local("a", current),
            local("b", current),
            remote("a"),
            remote("b"),
        ];
        const selectRoot = async (root: string) => {
            showQuickPick.mockResolvedValueOnce({
                label: root,
                description: root,
                repository: { root, label: root, kind: "repository" as const },
            });
            await requireCommand("intelligit.selectRepository")();
        };

        async function updateABehindCheckoutB(options: {
            updateRoot?: string;
            activateBeforeTurn?: string;
            /** Checkout and Rebase B instead, whose rebase a pre-rebase hook refuses. */
            rebaseRefused?: boolean;
        }): Promise<void> {
            gitOpsState.getBranches.mockResolvedValue(onBranch("a"));
            await activateExtensionForCommandTests();
            let releaseCheckout!: () => void;
            const checkoutHeld = new Promise<void>((resolve) => {
                releaseCheckout = resolve;
            });
            let checkoutRequested = false;
            executorRun.mockImplementation(async (args: string[]) => {
                if (args[0] === "checkout" && args[1] === "b") {
                    checkoutRequested = true;
                    await checkoutHeld;
                }
                if (args[0] === "rebase" && options.rebaseRefused)
                    throw new Error("The pre-rebase hook refused to rebase.");
                return defaultExecutorRunImpl(args);
            });
            try {
                const checkoutB = requireCommand(
                    options.rebaseRefused ? "intelligit.checkoutAndRebase" : "intelligit.checkout",
                )({
                    branch: local("b", "a"),
                });
                await vi.waitFor(() =>
                    expect(checkoutRequested, "control: Checkout B reached Git").toBe(true),
                );
                const updateA = requireCommand("intelligit.updateBranch")({
                    branch: local("a", "a"),
                    ...(options.updateRoot ? { repositoryRoot: options.updateRoot } : {}),
                });
                if (options.activateBeforeTurn) await selectRoot(options.activateBeforeTurn);
                gitOpsState.getBranches.mockResolvedValue(onBranch("b"));
                releaseCheckout();
                await checkoutB;
                await updateA;
            } finally {
                releaseCheckout();
            }
        }

        const expectFetchOfA = () => {
            expect(
                gitOpsState.pullPreservingLocalChanges,
                "Update A must not pull into B",
            ).not.toHaveBeenCalled();
            expect(
                executorRun,
                "Update A fetches A, which is no longer checked out",
            ).toHaveBeenCalledWith([
                "fetch",
                "origin",
                "refs/heads/a:refs/heads/a",
                "--recurse-submodules=no",
                "--progress",
                "--prune",
            ]);
        };

        it("fetches A when the click names no repository", async () => {
            await updateABehindCheckoutB({});
            expectFetchOfA();
        });

        /**
         * Clicks Checkout and Rebase of C from a menu that named A as the current branch. With
         * `behindCheckoutB` it waits behind a Checkout B clicked first; `listedCurrent` is the
         * current branch the list read at its turn shows, whatever Git has checked out.
         */
        async function rebaseCOntoA(options: {
            behindCheckoutB?: boolean;
            listedCurrent?: string;
        }): Promise<void> {
            const listed = (current: string) => [...onBranch(current), local("c", current)];
            gitOpsState.getBranches.mockResolvedValue(listed(options.listedCurrent ?? "a"));
            await activateExtensionForCommandTests();
            let head = "a";
            let releaseCheckout!: () => void;
            const checkoutHeld = new Promise<void>((resolve) => {
                releaseCheckout = resolve;
            });
            let checkoutRequested = false;
            executorRun.mockImplementation(async (args: string[]) => {
                if (args[0] === "branch" && args[1] === "--show-current") return `${head}\n`;
                if (args[0] === "checkout" && args[1] === "b") {
                    checkoutRequested = true;
                    await checkoutHeld;
                    head = "b";
                }
                if (args[0] === "checkout" && args[1] === "c") head = "c";
                return defaultExecutorRunImpl(args);
            });
            try {
                const checkoutB = options.behindCheckoutB
                    ? requireCommand("intelligit.checkout")({ branch: local("b", "a") })
                    : undefined;
                if (checkoutB)
                    await vi.waitFor(() =>
                        expect(checkoutRequested, "control: Checkout B reached Git").toBe(true),
                    );
                const rebaseC = requireCommand("intelligit.checkoutAndRebase")({
                    branch: local("c", "a"),
                    seenCurrentBranch: "a",
                });
                if (checkoutB) {
                    gitOpsState.getBranches.mockResolvedValue(listed("b"));
                    releaseCheckout();
                    await checkoutB;
                }
                await rebaseC;
            } finally {
                releaseCheckout();
            }
        }
        const rebases = () =>
            executorRun.mock.calls.map(([args]) => args).filter((args) => args[0] === "rebase");

        it("refuses a Checkout and Rebase onto A once a Checkout B clicked first has run", async () => {
            await rebaseCOntoA({ behindCheckoutB: true });

            expect(showWarningMessage).toHaveBeenCalledWith(
                expect.stringContaining(
                    "'b' is checked out now, not 'a' as the menu showed, so nothing was changed.",
                ),
            );
            expect(executorRun, "C must not be checked out").not.toHaveBeenCalledWith([
                "checkout",
                "c",
                "--",
            ]);
            expect(rebases(), "nothing may be rebased").toEqual([]);
        });

        it("checks out C and rebases it onto A when nothing intervenes", async () => {
            await rebaseCOntoA({});

            expect(executorRun).toHaveBeenCalledWith(["checkout", "c", "--"]);
            expect(rebases()).toEqual([["rebase", "a"]]);
        });

        it("rebases onto A, the branch the menu named, though the list read at its turn shows B", async () => {
            await rebaseCOntoA({ listedCurrent: "b" });

            expect(rebases(), "the rebase must go onto the branch the menu named").toEqual([
                ["rebase", "a"],
            ]);
        });

        it("fetches A when another repository became active before its turn", async () => {
            await updateABehindCheckoutB({ activateBeforeTurn: "/repo-other" });
            expectFetchOfA();
        });

        it("control: fetches A when the click names its repository", async () => {
            await updateABehindCheckoutB({ updateRoot: fixturePath("/repo") });
            expectFetchOfA();
        });

        // A failed handler leaves the views' branch list as it was, B still not current.
        it("fetches A behind a Checkout and Rebase of B whose rebase is refused", async () => {
            await updateABehindCheckoutB({ rebaseRefused: true });
            expect(showErrorMessage, "control: the rebase was refused").toHaveBeenCalledWith(
                "Checkout and rebase failed: The pre-rebase hook refused to rebase.",
            );
            expectFetchOfA();
        });
    });

    // #548: a follow-up the user accepts later takes its own turn, and must see the repository as
    // it is then, not as the click that offered it read it.
    it.each([
        ["remote", "origin/b", true],
        ["local", "b", false],
    ] as const)(
        "Checkout Only on a %s branch accepted after a Create Worktree of the branch offers to open that worktree",
        async (_kind, selected, isRemote) => {
            const row = (name: string, isRemote: boolean) => ({
                name,
                hash: FULL_HASH,
                isRemote,
                isCurrent: name === "main",
                ...(isRemote
                    ? { remote: "origin" }
                    : { upstream: `origin/${name}`, remote: "origin" }),
                ahead: 0,
                behind: 0,
            });
            gitOpsState.getBranches.mockResolvedValue([
                row("main", false),
                row("b", false),
                row("origin/b", true),
            ] as never);
            await activateExtensionForCommandTests();
            const parent = await fs.mkdtemp(path.join(os.tmpdir(), "intelligit-worktree-"));
            const worktreePath = path.join(parent, "b-tree");
            let created = false;
            executorRun.mockImplementation(async (args: string[]) => {
                if (args[0] === "fetch") throw new Error("offline");
                if (args[0] === "worktree" && args[1] === "add") created = true;
                if (args[0] === "worktree" && args[1] === "list")
                    return [
                        "worktree /repo",
                        "HEAD feed1234",
                        "branch refs/heads/main",
                        "",
                        ...(created
                            ? [
                                  `worktree ${worktreePath}`,
                                  "HEAD feed1234",
                                  "branch refs/heads/b",
                                  "",
                              ]
                            : []),
                    ].join("\0");
                return defaultExecutorRunImpl(args);
            });
            let acceptCheckoutOnly!: () => void;
            showErrorMessage.mockImplementation(async (message?: string) => {
                if (typeof message === "string" && message.startsWith("Could not fetch"))
                    return new Promise((resolve) => {
                        acceptCheckoutOnly = () => resolve("Checkout Only");
                    });
                return undefined;
            });
            showOpenDialog.mockResolvedValueOnce([{ fsPath: parent, path: parent }]);
            showInputBox.mockReset();
            showInputBox.mockResolvedValueOnce("b-tree").mockResolvedValueOnce("b");
            showQuickPick.mockClear();
            try {
                await requireCommand("intelligit.checkoutAndUpdate")({
                    branch: row(selected, isRemote),
                });
                await vi.waitFor(() =>
                    expect(acceptCheckoutOnly, "control: the fetch failed").toBeDefined(),
                );
                await requireCommand("intelligit.createWorktreeFromBranch")({
                    branch: row("b", false),
                });
                expect(created, "control: the worktree was created").toBe(true);

                acceptCheckoutOnly();

                await vi.waitFor(() =>
                    expect(
                        showQuickPick,
                        "Checkout Only must offer to open B's worktree",
                    ).toHaveBeenCalledWith(
                        expect.arrayContaining([
                            expect.objectContaining({ label: "Open in Current Window" }),
                        ]),
                        expect.anything(),
                    ),
                );
                expect(
                    executorRun,
                    "B is checked out in the new worktree",
                ).not.toHaveBeenCalledWith(["checkout", "b", "--"]);
            } finally {
                await removeScratchDirectories(parent);
            }
        },
    );

    it("Checkout Only refuses once the local branch it was offered for is gone, though a remote one has its name", async () => {
        const row = (name: string, isRemote: boolean) => ({
            name,
            hash: FULL_HASH,
            isRemote,
            isCurrent: name === "main",
            remote: "origin",
            ...(isRemote ? {} : { upstream: "origin/b" }),
            ahead: 0,
            behind: 0,
        });
        // The local branch is named like the remote one, so only its kind tells them apart.
        gitOpsState.getBranches.mockResolvedValue([
            row("main", false),
            row("origin/b", false),
            row("origin/b", true),
        ] as never);
        await activateExtensionForCommandTests();
        executorRun.mockImplementation(async (args: string[]) => {
            if (args[0] === "fetch") throw new Error("offline");
            return defaultExecutorRunImpl(args);
        });
        let acceptCheckoutOnly!: () => void;
        showErrorMessage.mockImplementation(async (message?: string) => {
            if (typeof message === "string" && message.startsWith("Could not fetch"))
                return new Promise((resolve) => {
                    acceptCheckoutOnly = () => resolve("Checkout Only");
                });
            return undefined;
        });

        await requireCommand("intelligit.checkoutAndUpdate")({ branch: row("origin/b", false) });
        await vi.waitFor(() =>
            expect(acceptCheckoutOnly, "control: the fetch failed").toBeDefined(),
        );
        gitOpsState.getBranches.mockResolvedValue([
            row("main", false),
            row("origin/b", true),
        ] as never);
        executorRun.mockClear();

        acceptCheckoutOnly();

        await vi.waitFor(() =>
            expect(showErrorMessage).toHaveBeenCalledWith(
                "Checkout failed: The selected branch is no longer available. Refresh the repository and try again.",
            ),
        );
        expect(
            executorRun.mock.calls.filter(
                ([args]) => args[0] === "checkout" || args[0] === "switch",
            ),
            "nothing may be checked out",
        ).toEqual([]);
    });

    describe("Rename clicked behind a Create Worktree of the same branch (#548)", () => {
        const local = (name: string) => ({
            name,
            hash: FULL_HASH,
            isRemote: false,
            isCurrent: name === "main",
            ahead: 0,
            behind: 0,
        });

        async function renameBBehindCreateWorktreeB(renameRoot?: string): Promise<void> {
            gitOpsState.getBranches.mockResolvedValue([local("main"), local("b")]);
            await activateExtensionForCommandTests();
            const parent = await fs.mkdtemp(path.join(os.tmpdir(), "intelligit-worktree-"));
            const worktreePath = path.join(parent, "b-tree");
            let created = false;
            executorRun.mockImplementation(async (args: string[]) => {
                if (args[0] === "worktree" && args[1] === "add") created = true;
                if (args[0] === "worktree" && args[1] === "list")
                    return [
                        "worktree /repo",
                        "HEAD feed1234",
                        "branch refs/heads/main",
                        "",
                        ...(created
                            ? [
                                  `worktree ${worktreePath}`,
                                  "HEAD feed1234",
                                  "branch refs/heads/b",
                                  "",
                              ]
                            : []),
                    ].join("\0");
                return defaultExecutorRunImpl(args);
            });
            showOpenDialog.mockResolvedValueOnce([{ fsPath: parent, path: parent }]);
            showInputBox.mockReset();
            showInputBox
                .mockResolvedValueOnce("b-tree")
                .mockResolvedValueOnce("b")
                .mockResolvedValue("renamed-b");
            showWarningMessage.mockClear();
            try {
                // Both clicks come from one rendering of the branch list, B in no worktree.
                const createWorktreeB = requireCommand("intelligit.createWorktreeFromBranch")({
                    branch: local("b"),
                });
                const renameB = requireCommand("intelligit.renameBranch")({
                    branch: local("b"),
                    ...(renameRoot ? { repositoryRoot: renameRoot } : {}),
                });
                await createWorktreeB;
                await renameB;
                expect(executorRun, "control: the worktree was created").toHaveBeenCalledWith([
                    "worktree",
                    "add",
                    worktreePath,
                    "b",
                ]);
            } finally {
                await removeScratchDirectories(parent);
            }
        }

        const expectRenameRefused = () => {
            expect(showWarningMessage).toHaveBeenCalledWith(
                expect.stringContaining("'b'"),
                { modal: true },
                "OK",
            );
            expect(
                executorRun.mock.calls.filter(([args]) => args[0] === "branch" && args[1] === "-m"),
                "B is checked out in the new worktree, so it is not renamed",
            ).toEqual([]);
        };

        it("refuses when the click names no repository", async () => {
            await renameBBehindCreateWorktreeB();
            expectRenameRefused();
        });

        it("control: refuses when the click names its repository", async () => {
            await renameBBehindCreateWorktreeB(fixturePath("/repo"));
            expectRenameRefused();
        });
    });

    it("opens conflict session when merge fails with unresolved conflicts", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);

        executorRun.mockImplementation(async (args: string[]) => {
            if (args[0] === "merge" && args[1] === "feature-local") {
                throw new Error("merge conflict");
            }
            return defaultExecutorRunImpl(args);
        });
        gitOpsState.getConflictedFiles.mockResolvedValue(["src/conflicted.ts"]);
        gitOpsState.getConflictFilesDetailed.mockResolvedValue([
            {
                path: "src/conflicted.ts",
                code: "UU",
                ours: "Modified",
                theirs: "Modified",
            },
        ]);

        await registeredCommands.get("intelligit.mergeIntoCurrent")?.({
            branch: { name: "feature-local", isRemote: false },
        });

        const vscode = await import("vscode");
        const createWebviewPanelMock = vi.mocked(vscode.window.createWebviewPanel);
        expect(createWebviewPanelMock).toHaveBeenCalledWith(
            "intelligit.mergeConflictSession",
            "Conflicts",
            expect.any(Number),
            expect.objectContaining({ enableScripts: true }),
        );
        expect(showWarningMessage).toHaveBeenCalledWith(
            expect.stringContaining("unresolved conflict file"),
        );
        expect(showErrorMessage).not.toHaveBeenCalledWith(expect.stringContaining("Merge failed:"));
    });

    it("offers restore action after deleting local branch", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);
        await reportBranches({
            name: "feature-local",
            upstream: "origin/feature-local",
            remote: "origin",
        });

        showInformationMessage.mockImplementation(async (message?: string) => {
            if (typeof message === "string" && message.startsWith("Deleted: feature-local")) {
                return "Restore";
            }
            return undefined;
        });
        await registeredCommands.get("intelligit.deleteBranch")?.({
            branch: {
                name: "feature-local",
                hash: FULL_HASH,
                seenHash: FULL_HASH,
                isRemote: false,
                isCurrent: false,
                upstream: "origin/feature-local",
                remote: "origin",
            },
        });

        expect(executorRun).toHaveBeenCalledWith(["branch", "-d", "feature-local"]);
        // Restore takes its own turn, which reads the repository again first (#548).
        await vi.waitFor(() =>
            expect(executorRun).toHaveBeenCalledWith([
                "branch",
                "feature-local",
                `${FULL_HASH}^{commit}`,
            ]),
        );
        expect(showInformationMessage).toHaveBeenCalledWith(
            "Deleted: feature-local",
            "Restore",
            "Delete Tracked Branch",
        );
    });

    // #548: Restore and Delete Tracked Branch take their own turn, which reads the repository again.
    // Restore needs only the commit it saved, so a failed read must not keep the branch deleted;
    // Delete Tracked Branch leases on the server branch that read names, so it must refuse.
    describe("a choice in the Deleted notice whose turn cannot read the repository (#548)", () => {
        const reads = {
            "the branch list": () =>
                gitOpsState.getBranches.mockRejectedValue(new Error("git broke")),
            "the worktree list": () =>
                executorRun.mockImplementation(async (args: string[]) => {
                    if (args[0] === "worktree" && args[1] === "list") throw new Error("git broke");
                    return defaultExecutorRunImpl(args);
                }),
        };

        async function deleteAndPick(choice: string, failRead: () => unknown): Promise<void> {
            await activateExtensionForCommandTests();
            await reportBranches(
                { name: "feature-local", upstream: "origin/feature-local", remote: "origin" },
                { name: "origin/feature-local", isRemote: true, remote: "origin" },
            );
            showInformationMessage.mockImplementation(async (message?: string) => {
                if (typeof message === "string" && message.startsWith("Deleted: feature-local")) {
                    failRead();
                    return choice;
                }
                return undefined;
            });

            await requireCommand("intelligit.deleteBranch")({
                branch: {
                    name: "feature-local",
                    hash: FULL_HASH,
                    seenHash: FULL_HASH,
                    isRemote: false,
                    isCurrent: false,
                    upstream: "origin/feature-local",
                    remote: "origin",
                },
            });
        }

        it.each(Object.keys(reads))("restores the branch though %s fails", async (read) => {
            await deleteAndPick("Restore", reads[read as keyof typeof reads]);

            await vi.waitFor(() =>
                expect(executorRun, "Restore must recreate the branch").toHaveBeenCalledWith([
                    "branch",
                    "feature-local",
                    `${FULL_HASH}^{commit}`,
                ]),
            );
            await vi.waitFor(() =>
                expect(showInformationMessage).toHaveBeenCalledWith(
                    expect.stringContaining("Restored feature-local"),
                ),
            );
        });

        it.each(Object.keys(reads))(
            "refuses Delete Tracked Branch, deleting nothing on the server, when %s fails",
            async (read) => {
                await deleteAndPick("Delete Tracked Branch", reads[read as keyof typeof reads]);

                await vi.waitFor(() =>
                    expect(showErrorMessage).toHaveBeenCalledWith(
                        "Delete tracked branch failed: git broke",
                    ),
                );
                expect(
                    executorRun.mock.calls.filter(
                        ([args]) => args[0] === "push" && args.includes("--delete"),
                    ),
                    "the server branch must not be deleted",
                ).toEqual([]);
            },
        );
    });

    it("supports delete tracked branch action after deleting local branch", async () => {
        gitOpsState.getBranches.mockResolvedValue([
            {
                name: "feature-local",
                hash: FULL_HASH,
                isRemote: false,
                isCurrent: false,
                upstream: "origin/feature-local",
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
            {
                name: "origin/feature-local",
                hash: FULL_HASH,
                isRemote: true,
                isCurrent: false,
                ahead: 0,
                behind: 0,
            },
        ]);
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);

        showInformationMessage.mockImplementation(async (message?: string) => {
            if (typeof message === "string" && message.startsWith("Deleted: feature-local")) {
                return "Delete Tracked Branch";
            }
            return undefined;
        });
        await registeredCommands.get("intelligit.deleteBranch")?.({
            branch: {
                name: "feature-local",
                hash: FULL_HASH,
                seenHash: FULL_HASH,
                isRemote: false,
                isCurrent: false,
                upstream: "origin/feature-local",
                remote: "origin",
            },
        });

        expect(executorRun).toHaveBeenCalledWith(["branch", "-d", "feature-local"]);
        // The tracked-branch delete takes its own turn in the click queue once Delete returns (#548).
        await vi.waitFor(() =>
            expect(executorRun).toHaveBeenCalledWith([
                "push",
                `--force-with-lease=refs/heads/feature-local:${FULL_HASH}`,
                "origin",
                "--delete",
                "refs/heads/feature-local",
            ]),
        );
        expect(withProgress).toHaveBeenCalledWith(
            expect.objectContaining({
                location: 15,
                title: expect.stringContaining("Deleting tracked branch origin/feature-local"),
            }),
            expect.any(Function),
        );
        expect(showInformationMessage).toHaveBeenCalledWith(
            "Deleted: feature-local",
            "Restore",
            "Delete Tracked Branch",
        );
    });

    // #548: a payload that does not say its kind is a local branch. A name-only lookup took the last
    // row of that name, so Delete removed the server branch named like the local one.
    describe("Delete given a branch name that a local and a remote branch share (#548)", () => {
        const pushDeletes = () =>
            executorRun.mock.calls.filter(
                ([args]) => args[0] === "push" && args.includes("--delete"),
            );

        async function withBranches(...rows: Array<{ name: string; isRemote?: boolean }>) {
            await activateExtensionForCommandTests();
            gitOpsState.getBranches.mockResolvedValue([] as never);
            await reportBranches(...rows.map((row) => ({ ...row, remote: "origin" })));
            executorRun.mockClear();
        }

        it("deletes the local branch", async () => {
            await withBranches({ name: "origin/topic" }, { name: "origin/topic", isRemote: true });

            await requireCommand("intelligit.deleteBranch")({
                branch: { name: "origin/topic", seenHash: FULL_HASH },
            });

            expect(executorRun).toHaveBeenCalledWith(["branch", "-d", "origin/topic"]);
            expect(pushDeletes(), "the server branch must not be deleted").toEqual([]);
        });

        it("refuses, changing nothing, once the local branch is gone", async () => {
            await withBranches({ name: "origin/topic", isRemote: true });

            await expect(
                requireCommand("intelligit.deleteBranch")({
                    branch: { name: "origin/topic", seenHash: FULL_HASH },
                }),
            ).rejects.toThrow("The selected branch is no longer available.");

            expect(pushDeletes(), "the server branch must not be deleted").toEqual([]);
            expect(
                executorRun.mock.calls.filter(([args]) => args[0] === "branch"),
                "no branch is deleted",
            ).toEqual([]);
        });

        it.each(["branches", "branchNames"])(
            "deletes the local branch named in a bulk %s list",
            async (key) => {
                await withBranches(
                    { name: "origin/topic" },
                    { name: "origin/topic", isRemote: true },
                    { name: "feature-local" },
                );

                await requireCommand("intelligit.deleteBranches")({
                    [key]: ["origin/topic", "feature-local"],
                });

                expect(executorRun).toHaveBeenCalledWith(["branch", "-d", "origin/topic"]);
                expect(pushDeletes(), "the server branch must not be deleted").toEqual([]);
            },
        );

        it.each(["branches", "branchNames"])(
            "refuses a bulk %s list, changing nothing, when one of its local branches is gone",
            async (key) => {
                await withBranches(
                    { name: "feature-local" },
                    { name: "origin/topic", isRemote: true },
                );

                await expect(
                    requireCommand("intelligit.deleteBranches")({
                        [key]: ["feature-local", "origin/topic"],
                    }),
                ).rejects.toThrow("The selected branch is no longer available.");

                expect(pushDeletes(), "the server branch must not be deleted").toEqual([]);
                expect(
                    executorRun.mock.calls.filter(([args]) => args[0] === "branch"),
                    "no branch is deleted",
                ).toEqual([]);
            },
        );

        it("refuses a remote branch given in branchNames, changing nothing", async () => {
            await withBranches({ name: "origin/b", isRemote: true });

            await expect(
                requireCommand("intelligit.deleteBranches")({
                    branchNames: [{ name: "origin/b", isRemote: true, seenHash: FULL_HASH }],
                }),
            ).rejects.toThrow("Expected all elements of 'branchNames' to be strings");

            expect(pushDeletes(), "the server branch must not be deleted").toEqual([]);
            expect(
                executorRun.mock.calls.filter(([args]) => args[0] === "branch"),
                "no branch is deleted",
            ).toEqual([]);
        });

        it("refuses a bulk delete that gives both branches and branchNames, changing nothing", async () => {
            await withBranches({ name: "b" });

            await expect(
                requireCommand("intelligit.deleteBranches")({
                    branches: ["b"],
                    branchNames: ["gone"],
                }),
            ).rejects.toThrow("Expected 'branches' or 'branchNames', not both");

            expect(
                executorRun.mock.calls.filter(([args]) => args[0] === "branch"),
                "no branch is deleted",
            ).toEqual([]);
        });

        it("offers only Restore after a bulk delete by name, which saw no commit to lease on", async () => {
            await withBranches(
                { name: "b", upstream: "origin/up" },
                { name: "origin/up", isRemote: true },
            );
            showInformationMessage.mockClear();

            await requireCommand("intelligit.deleteBranches")({ branchNames: ["b"] });

            await vi.waitFor(() =>
                expect(showInformationMessage).toHaveBeenCalledWith("Deleted: b", "Restore"),
            );
            expect(showInformationMessage).not.toHaveBeenCalledWith(
                "Deleted: b",
                "Restore",
                "Delete Tracked Branch",
            );
        });

        it.each(["branches", "branchNames"])(
            "does not delete a branch a bulk %s list names that another worktree has checked out",
            async (key) => {
                await withBranches({ name: "feature-local" });
                checkOutInAnotherWorktree("feature-local");

                await requireCommand("intelligit.deleteBranches")({
                    [key]: ["feature-local"],
                }).catch(() => undefined);

                expect(
                    executorRun.mock.calls.filter(
                        ([args]) =>
                            args[0] === "branch" && (args.includes("-d") || args.includes("-D")),
                    ),
                    "a branch checked out in another worktree must not be deleted",
                ).toEqual([]);
            },
        );
    });

    it("deletes remote branch even when remote field is missing", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);
        await reportBranches({ name: "origin/feature-fallback", isRemote: true });

        await registeredCommands.get("intelligit.deleteBranch")?.({
            branch: {
                name: "origin/feature-fallback",
                isRemote: true,
                seenHash: FULL_HASH,
            },
        });

        expect(executorRun).toHaveBeenCalledWith([
            "push",
            `--force-with-lease=refs/heads/feature-fallback:${FULL_HASH}`,
            "origin",
            "--delete",
            "refs/heads/feature-fallback",
        ]);
        expect(withProgress).toHaveBeenCalledWith(
            expect.objectContaining({
                location: 15,
                title: expect.stringContaining("Deleting remote branch origin/feature-fallback"),
            }),
            expect.any(Function),
        );
    });

    it("handles commit context actions forwarded from commit graph", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);

        /** Emits graph commit actions and drains async handlers for command assertions. */
        const emitCommitAction = async (payload: { action: string; hash: string }) => {
            latestCommitGraphProvider!.emitCommitAction(payload);
            await waitForAsync();
        };
        await emitCommitAction({ action: "copyRevision", hash: "a1b2c3d4" });
        await emitCommitAction({ action: "createPatch", hash: "a1b2c3d4" });
        await emitCommitAction({ action: "cherryPick", hash: "deadbee" });
        await emitCommitAction({ action: "checkoutRevision", hash: "a1b2c3d4" });
        await emitCommitAction({ action: "resetCurrentToHere", hash: "a1b2c3d4" });
        await emitCommitAction({ action: "revertCommit", hash: "deadbee" });
        await emitCommitAction({ action: "newBranch", hash: "a1b2c3d4" });
        await emitCommitAction({ action: "newTag", hash: "a1b2c3d4" });
        await emitCommitAction({ action: "undoCommit", hash: "a1b2c3d4" });
        await emitCommitAction({ action: "editCommitMessage", hash: "feed1234" });
        const { RepositoryMutationGate } = await import("../../../src/git/repositoryMutationGate");
        const gateRun = vi
            .spyOn(RepositoryMutationGate.prototype, "run")
            .mockImplementation(async (_repoRoot, _commonDir, operation) => operation());
        try {
            executorRunBinary.mockImplementation(async (args: string[]) => ({
                stdout: Buffer.from(await defaultExecutorRunImpl(args)),
                truncated: false,
            }));
            await emitCommitAction({ action: "squashCommits", hash: "a1b2c3d4" });
        } finally {
            gateRun.mockRestore();
            executorRunBinary.mockImplementation(defaultExecutorRunBinaryImpl);
        }
        await emitCommitAction({ action: "dropCommit", hash: "a1b2c3d4" });
        await emitCommitAction({
            action: "interactiveRebaseFromHere",
            hash: "a1b2c3d4",
        });
        latestCommitGraphProvider!.emitBranchAction({
            action: "checkout",
            branchName: "main",
            isRemote: false,
        });
        await waitForAsync();
        latestCommitGraphProvider!.emitCommitSelected("a1b2c3d4");
        await waitForAsync();
        latestCommitGraphProvider!.emitBranchFilterChanged("main");
        await waitForAsync();

        expect(clipboardWriteText).toHaveBeenCalledWith("a1b2c3d4");
        expect(showSaveDialog).toHaveBeenCalled();
        expect(executorRun).toHaveBeenCalledWith(
            expect.arrayContaining(["format-patch", "-1", "--stdout", "a1b2c3d4"]),
        );
        expect(executorRunBinary).toHaveBeenCalledWith(["reset", "--soft", "a1b2c3d4^"]);
        expect(executorRunBinary).toHaveBeenCalledWith(["commit", "-m", "input"]);
        expect(notifyGitSuccessSafely).toHaveBeenCalledTimes(1);
        expect(notifyGitSuccessSafely).toHaveBeenCalledWith(["commit", "-m", "input"]);
        expect(showErrorMessage).not.toHaveBeenCalledWith(
            "Invalid commit hash received for commit action.",
        );
    });

    describe("operation fence through commit graph actions", () => {
        /** Activates the extension and isolates action effects from activation work. */
        const activateCommitGraph = async (): Promise<void> => {
            const { activate } = await import("../../../src/extension");
            const context = {
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: [],
            } as unknown as MockExtensionContext;

            await activate(context);
            executorRun.mockClear();
            showErrorMessage.mockClear();
        };

        /** Sends one commit action through the graph event path used by the webview. */
        const emitCommitAction = async (action: string, hash = "a1b2c3d4"): Promise<void> => {
            latestCommitGraphProvider!.emitCommitAction({ action, hash });
            await waitForAsync();
        };

        /**
         * Derives the integration matrix from the production decision map after mocks initialize.
         *
         * The partition itself is pinned against literals by the unit suite
         * (`tests/unit/commands/operationFence.test.ts`), which owns the decision contract. This
         * layer only needs the list to drive its wiring checks, so restating the literals here
         * would create a second copy to maintain without catching anything the unit pin misses.
         */
        const getFencedCommitActions = async (): Promise<string[]> => {
            const { COMMIT_ACTION_FENCE_DECISIONS } =
                await import("../../../src/commands/operationFence");

            return Object.entries(COMMIT_ACTION_FENCE_DECISIONS)
                .filter(([, fenced]) => fenced)
                .map(([action]) => action);
        };

        it("refuses every fenced action during a rebase before its Git effect reaches the executor", async () => {
            const fenced = await getFencedCommitActions();
            await activateCommitGraph();
            gitOpsState.getActiveOperation.mockResolvedValue("rebase");

            for (const action of fenced) {
                executorRun.mockClear();
                showErrorMessage.mockClear();
                await emitCommitAction(action);

                expect(showErrorMessage).toHaveBeenCalledWith(
                    "A rebase is in progress — continue or abort it first.",
                );
                expect(executorRun).not.toHaveBeenCalled();
            }
        });

        it("keeps copyRevision and createPatch available during a rebase", async () => {
            await activateCommitGraph();
            gitOpsState.getActiveOperation.mockResolvedValue("rebase");

            await emitCommitAction("copyRevision");
            await emitCommitAction("createPatch");

            expect(clipboardWriteText).toHaveBeenCalledWith("a1b2c3d4");
            expect(showSaveDialog).toHaveBeenCalled();
            expect(showErrorMessage).not.toHaveBeenCalled();
        });

        it.each([
            ["merge", "A merge is in progress — resolve or abort it first."],
            ["cherry-pick", "A cherry-pick is in progress — continue or abort it first."],
            ["revert", "A revert is in progress — continue or abort it first."],
        ] as const)("names an active %s operation", async (operation, message) => {
            await activateCommitGraph();
            gitOpsState.getActiveOperation.mockResolvedValue(operation);

            await emitCommitAction("cherryPick");

            expect(showErrorMessage).toHaveBeenCalledWith(message);
            expect(executorRun).not.toHaveBeenCalled();
        });

        it("refuses checkout branch actions during a rebase through the graph event path", async () => {
            await activateCommitGraph();
            gitOpsState.getActiveOperation.mockResolvedValue("rebase");

            latestCommitGraphProvider!.emitBranchAction({
                action: "checkout",
                branchName: "main",
                isRemote: false,
            });
            await waitForAsync();

            expect(showErrorMessage).toHaveBeenCalledWith(
                "A rebase is in progress — continue or abort it first.",
            );
            expect(executorRun).not.toHaveBeenCalled();
        });

        it("refuses checkout of a tag during a rebase through the graph event path", async () => {
            await activateCommitGraph();
            gitOpsState.getActiveOperation.mockResolvedValue("rebase");

            latestCommitGraphProvider!.emitTagAction({ action: "checkoutTag", tagName: "v1.0" });
            await waitForAsync();

            expect(showErrorMessage).toHaveBeenCalledWith(
                "A rebase is in progress — continue or abort it first.",
            );
            expect(executorRun).not.toHaveBeenCalled();
        });

        it("keeps pushBranch routed through the graph event path during a rebase", async () => {
            await activateCommitGraph();
            gitOpsState.getActiveOperation.mockResolvedValue("rebase");

            latestCommitGraphProvider!.emitBranchAction({
                action: "pushBranch",
                branchName: "main",
                isRemote: false,
            });
            await waitForAsync();

            // Push is not fenced by the rebase: its dialog opens for the branch the row showed.
            expect(openPushDialog).toHaveBeenCalledWith(
                expect.objectContaining({ branch: "main" }),
            );
            expect(showErrorMessage).not.toHaveBeenCalled();
        });

        it("refuses multi-select branch deletion during a rebase", async () => {
            await activateCommitGraph();
            gitOpsState.getActiveOperation.mockResolvedValue("rebase");

            latestCommitGraphProvider!.emitDeleteBranches([{ name: "main" }]);
            await waitForAsync();

            expect(showErrorMessage).toHaveBeenCalledWith(
                "A rebase is in progress — continue or abort it first.",
            );
            expect(executorRun).not.toHaveBeenCalled();
        });
    });

    it("pushes commits up to selected revision from commit context action", async () => {
        const { activate } = await import("../../../src/extension");
        gitOpsState.getBranches.mockResolvedValueOnce([
            {
                name: "main",
                hash: "feed1234",
                isRemote: false,
                isCurrent: true,
                upstream: "origin/main",
                remote: "origin",
                ahead: 2,
                behind: 0,
            },
            {
                name: "origin/main",
                hash: "feed1234",
                isRemote: true,
                isCurrent: false,
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
        ]);
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        await activate(context);

        latestCommitGraphProvider!.emitCommitAction({
            action: "pushAllUpToHere",
            hash: "a1b2c3d4",
        });
        await waitForAsync();

        expect(executorRun).toHaveBeenCalledWith([
            "merge-base",
            "--is-ancestor",
            "a1b2c3d4",
            "HEAD",
        ]);
        expect(executorRun).toHaveBeenCalledWith(["push", "origin", "a1b2c3d4:refs/heads/main"]);
        expect(withProgress).toHaveBeenCalledWith(
            expect.objectContaining({
                location: 15,
                title: expect.stringContaining("Pushing commits up to a1b2c3d4"),
            }),
            expect.any(Function),
        );
        expect(showInformationMessage).toHaveBeenCalledWith("Pushed commits up to a1b2c3d4.");
    });

    it("rolls back to the original HEAD when squash commit creation fails", async () => {
        const { RepositoryMutationGate } = await import("../../../src/git/repositoryMutationGate");
        const gateRun = vi
            .spyOn(RepositoryMutationGate.prototype, "run")
            .mockImplementation(async (_repoRoot, _commonDir, operation) => operation());
        try {
            const { activate } = await import("../../../src/extension");
            const context = {
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: [],
            } as unknown as MockExtensionContext;
            await activate(context);

            executorRunBinary.mockImplementation(async (args: string[]) => {
                if (args[0] === "rev-parse" && args[1] === "--git-common-dir") {
                    return { stdout: Buffer.from(".git\n"), truncated: false };
                }
                if (args[0] === "rev-parse" && args[1] === "HEAD") {
                    return { stdout: Buffer.from(`${HEAD_OID}\n`), truncated: false };
                }
                if (args[0] === "commit" && args[1] === "-m") throw new Error("commit boom");
                if (args[0] === "reset" && args[1] === "--hard" && args[2] === HEAD_OID) {
                    throw new Error("rollback boom");
                }
                return {
                    stdout: Buffer.from(await defaultExecutorRunImpl(args)),
                    truncated: false,
                };
            });

            latestCommitGraphProvider!.emitCommitAction({
                action: "squashCommits",
                hash: "a1b2c3d4",
            });
            await waitForAsync();
            await waitForAsync();
            await waitForAsync();

            expect(executorRunBinary).toHaveBeenCalledWith(["reset", "--soft", "a1b2c3d4^"]);
            expect(executorRunBinary).toHaveBeenCalledWith(["commit", "-m", "input"]);
            expect(executorRunBinary).toHaveBeenCalledWith(["reset", "--hard", HEAD_OID]);
            expect(notifyGitSuccessSafely).not.toHaveBeenCalled();
            expect(showErrorMessage).toHaveBeenCalledWith(
                expect.stringContaining("commit boom; rollback to feed1234 failed: rollback boom"),
            );
        } finally {
            gateRun.mockRestore();
        }
    });

    it("opens commit diff when commit graph requests file diff", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        openTextDocument.mockImplementation(async (arg: unknown) => {
            if (arg && typeof arg === "object" && "content" in (arg as Record<string, unknown>)) {
                const contentDoc = arg as { content: string };
                return {
                    uri: {
                        toString: () => `untitled:${contentDoc.content}`,
                    },
                    languageId: "typescript",
                };
            }
            return {
                uri: {
                    toString: () => JSON.stringify(arg),
                },
                languageId: "typescript",
            };
        });

        await activate(context);

        executeCommandFallback.mockClear();
        latestCommitGraphProvider!.emitOpenCommitFileDiff({
            commitHash: "a1b2c3d4",
            filePath: "src/feature.ts",
        });
        await waitForAsync();

        expect(gitOpsState.getFileContentAtRef).toHaveBeenNthCalledWith(
            1,
            "src/feature.ts",
            "parent1",
        );
        expect(gitOpsState.getFileContentAtRef).toHaveBeenNthCalledWith(
            2,
            "src/feature.ts",
            "a1b2c3d4",
        );
        expect(executeCommandFallback).toHaveBeenCalledWith(
            "vscode.diff",
            expect.anything(),
            expect.anything(),
            "src/feature.ts (parent1 ↔ a1b2c3d4)",
        );
        expect(registerTextDocumentContentProvider).toHaveBeenCalledWith(
            "intelligit-diff",
            expect.objectContaining({ provideTextDocumentContent: expect.any(Function) }),
        );
        const diffCall = executeCommandFallback.mock.calls.find(
            ([command]) => command === "vscode.diff",
        );
        const leftUri = diffCall?.[1] as { scheme?: string; toString: () => string };
        const rightUri = diffCall?.[2] as { scheme?: string; toString: () => string };
        expect(leftUri.scheme).toBe("intelligit-diff");
        expect(rightUri.scheme).toBe("intelligit-diff");

        const diffRegistration = (
            registerTextDocumentContentProvider.mock.calls as unknown as [string, unknown][]
        ).findLast(([scheme]) => scheme === "intelligit-diff");
        const provider = diffRegistration?.[1] as {
            provideTextDocumentContent: (uri: unknown) => string;
            dispose: () => void;
        };
        expect(provider.provideTextDocumentContent(leftUri)).toBe("content:parent1");
        expect(provider.provideTextDocumentContent(rightUri)).toBe("content:a1b2c3d4");

        closeDocListeners.forEach((listener) => listener({ uri: leftUri }));
        expect(provider.provideTextDocumentContent(leftUri)).toBe("");
        expect(provider.provideTextDocumentContent(rightUri)).toBe("content:a1b2c3d4");

        provider.dispose();
        expect(provider.provideTextDocumentContent(rightUri)).toBe("");
    });

    it("prompts merge parent selection before opening commit file diff", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        showQuickPick.mockResolvedValueOnce({ parentNumber: 2 });
        openTextDocument.mockImplementation(async (arg: unknown) => {
            if (arg && typeof arg === "object" && "content" in (arg as Record<string, unknown>)) {
                const contentDoc = arg as { content: string };
                return {
                    uri: {
                        toString: () => `untitled:${contentDoc.content}`,
                    },
                    languageId: "typescript",
                };
            }
            return {
                uri: {
                    toString: () => JSON.stringify(arg),
                },
                languageId: "typescript",
            };
        });

        await activate(context);

        executeCommandFallback.mockClear();
        latestCommitGraphProvider!.emitOpenCommitFileDiff({
            commitHash: "deadbee",
            filePath: "src/feature.ts",
        });
        await waitForAsync();

        expect(showQuickPick).toHaveBeenCalled();
        expect(gitOpsState.getFileContentAtRef).toHaveBeenNthCalledWith(
            1,
            "src/feature.ts",
            "deadbee^2",
        );
        expect(gitOpsState.getFileContentAtRef).toHaveBeenNthCalledWith(
            2,
            "src/feature.ts",
            "deadbee",
        );
        expect(executeCommandFallback).toHaveBeenCalledWith(
            "vscode.diff",
            expect.anything(),
            expect.anything(),
            "src/feature.ts (parent2 ↔ deadbee)",
        );
    });

    it("covers activation guards and debounced refresh sources", async () => {
        const { activate, deactivate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;

        workspaceFolders = undefined;
        await activate(context);
        expect(registeredCommands.has("intelligit.openUndocked")).toBe(true);
        expect(registeredCommands.has("intelligit.toggleUndocked")).toBe(true);
        registeredCommands.clear();

        workspaceFolders = [{ uri: { fsPath: "/repo", path: "/repo" } }];
        gitOpsState.isRepository.mockResolvedValueOnce(false);
        await activate(context);
        expect(registeredCommands.has("intelligit.selectRepository")).toBe(true);
        expect(registeredCommands.has("intelligit.fileRollback")).toBe(true);
        expect(registeredCommands.has("intelligit.fileFetch")).toBe(true);
        expect(registeredCommands.has("intelligit.filePull")).toBe(true);
        expect(registeredCommands.has("intelligit.filePush")).toBe(true);
        expect(registeredCommands.has("intelligit.annotateWithGitBlame")).toBe(true);
        registeredCommands.clear();

        vi.useFakeTimers();
        try {
            await activate(context);
            expect(registeredCommands.has("intelligit.annotateWithGitBlame")).toBe(true);

            gitOpsState.getCommitDetail.mockRejectedValueOnce(new Error("detail failed"));
            latestCommitGraphProvider!.emitCommitSelected("a1b2c3d4");
            await waitForAsync();
            expect(showErrorMessage).toHaveBeenCalledWith(
                expect.stringContaining("Failed to load commit: detail failed"),
            );

            executorRun.mockImplementation(async (args: string[]) => {
                if (args[0] === "reset" && args[1] === "--hard") throw new Error("reset failed");
                return defaultExecutorRunImpl(args);
            });
            showQuickPick.mockImplementationOnce(async (items: unknown[]) => items[2]);
            const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
            try {
                latestCommitGraphProvider!.emitCommitAction({
                    action: "resetCurrentToHere",
                    hash: "a1b2c3d4",
                });
                // The reset first reads the changelists from disk, which fake timers do not wait for.
                await vi.waitFor(() =>
                    expect(showErrorMessage).toHaveBeenCalledWith(
                        expect.stringContaining("Reset failed: reset failed"),
                    ),
                );
            } finally {
                consoleErrorSpy.mockRestore();
            }

            latestCommitGraphProvider!.emitBranchAction({
                action: "checkout",
                branchName: "missing-branch",
                isRemote: false,
            });

            const changedUri = { fsPath: "/repo/src/example.ts", path: "/repo/src/example.ts" };
            textDocListeners.forEach((listener) => listener({ document: { uri: changedUri } }));
            saveDocListeners.forEach((listener) => listener({ uri: changedUri }));
            createFileListeners.forEach((listener) => listener({ files: [changedUri] }));
            deleteFileListeners.forEach((listener) => listener({ files: [changedUri] }));
            renameFileListeners.forEach((listener) =>
                listener({ files: [{ oldUri: changedUri, newUri: changedUri }] }),
            );
            fsWatchCallbacks[0]?.("change", "HEAD");
            fsWatchCallbacks[0]?.("change", "FETCH_HEAD");
            fsWatchCallbacks[1]?.();

            vi.advanceTimersByTime(1200);
            await waitForAsync();

            expect(latestCommitPanelProvider!.refreshSilent).toHaveBeenCalled();
            expect(latestCommitGraphProvider!.refresh).toHaveBeenCalled();
            void deactivate();
        } finally {
            vi.useRealTimers();
        }
    });

    it("activates when the workspace contains a nested git repository", async () => {
        const { activate } = await import("../../../src/extension");
        const workspace = await fs.realpath(
            await fs.mkdtemp(path.join(os.tmpdir(), "intelligit-workspace-")),
        );
        const nestedRepo = path.join(workspace, "app");
        try {
            await fs.mkdir(path.join(nestedRepo, ".git"), { recursive: true });
            workspaceFolders = [{ uri: { fsPath: workspace, path: workspace } }];
            gitOpsState.isRepository.mockImplementation(
                async (root: string) => root === nestedRepo,
            );
            gitOpsState.getRepositoryRoot.mockImplementation(async (root: string) => root);

            const context = {
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: [],
            } as unknown as MockExtensionContext;
            await activate(context);

            expect(latestCommitGraphProvider).toBeDefined();
            expect(latestCommitPanelProvider).toBeDefined();
            expect(latestCommitGraphProvider!.setRepositoryLabel).toHaveBeenCalledWith("app");
            expect(latestCommitPanelProvider!.setRepositoryLabel).toHaveBeenCalledWith("app");
            expect(gitOpsState.getBranches).toHaveBeenCalled();
        } finally {
            await removeScratchDirectories(workspace);
        }
    });

    it("keeps an open conflict session's editor and fallback URI in A after selecting B", async () => {
        const { activate } = await import("../../../src/extension");
        const { MergeEditorPanel } = await import("../../../src/views/MergeEditorPanel");
        const vscode = await import("vscode");
        const workspace = await fs.realpath(
            await fs.mkdtemp(path.join(os.tmpdir(), "intelligit-merge-scope-")),
        );
        const a = path.join(workspace, "app-a");
        const b = path.join(workspace, "app-b");
        const openEditor = vi.spyOn(MergeEditorPanel, "open").mockResolvedValue(undefined);
        const panels = vi.mocked(vscode.window.createWebviewPanel);
        try {
            await fs.mkdir(path.join(a, ".git"), { recursive: true });
            await fs.mkdir(path.join(b, ".git"), { recursive: true });
            workspaceFolders = [{ uri: { fsPath: workspace, path: workspace } }];
            gitOpsState.isRepository.mockImplementation(async (root: string) =>
                [a, b].includes(root),
            );
            gitOpsState.getRepositoryRoot.mockImplementation(async (root: string) => root);
            await activate({
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: [],
                workspaceState: createWorkspaceState(),
            } as unknown as MockExtensionContext);
            gitOpsState.getConflictFilesDetailed.mockResolvedValue([
                { path: "shared.ts", code: "UU", ours: "Modified", theirs: "Modified" },
            ]);
            await registeredCommands.get("intelligit.openConflictSession")?.();
            const session = panels.mock.results.at(-1)?.value as {
                webview: { onDidReceiveMessage: ReturnType<typeof vi.fn> };
                dispose: () => void;
            };
            const receive = session.webview.onDidReceiveMessage.mock.calls[0][0] as (
                message: unknown,
            ) => Promise<void>;
            showQuickPick.mockImplementationOnce(async (items: unknown[]) => items[1]);
            await registeredCommands.get("intelligit.selectRepository")?.();
            await receive({ type: "openMerge", filePath: "shared.ts" });
            const options = openEditor.mock.calls[0][0];
            expect(options.getRepoRoot(), "session editor retains A despite active B").toBe(a);
            expect(await options.gitOps.getRepositoryRoot()).toBe(a);
            openEditor.mockRejectedValueOnce(new Error("editor unavailable"));
            await receive({ type: "openMerge", filePath: "shared.ts" });
            expect(executeCommandFallback).toHaveBeenCalledWith(
                "vscode.open",
                vscode.Uri.file(path.join(a, "shared.ts")),
            );
            session.dispose();
        } finally {
            openEditor.mockRestore();
            await removeScratchDirectories(workspace);
        }
    });

    it.each([
        {
            label: "Windows drive roots with different case and separators",
            capturedRoot: "C:\\Repos\\IntelliGit",
            activeRoot: "c:/repos/intelligit/",
            expectedConflictRefreshes: 1,
        },
        {
            label: "Windows UNC roots with different case and separators",
            capturedRoot: "\\\\Server\\Share\\IntelliGit",
            activeRoot: "\\\\server/share/intelligit/",
            expectedConflictRefreshes: 1,
        },
        {
            label: "case-distinct POSIX roots",
            capturedRoot: "/repo/IntelliGit",
            activeRoot: "/repo/intelligit",
            expectedConflictRefreshes: 0,
        },
    ])(
        "refreshes conflict UI for $label only when the active root matches the captured root",
        async ({ capturedRoot, activeRoot, expectedConflictRefreshes }) => {
            const { activate } = await import("../../../src/extension");
            const { MergeEditorPanel } = await import("../../../src/views/MergeEditorPanel");
            const { RefreshService } = await import("../../../src/views/RefreshService");
            const vscode = await import("vscode");
            const panels = vi.mocked(vscode.window.createWebviewPanel);
            type CreatedPanel = {
                webview: { onDidReceiveMessage: ReturnType<typeof vi.fn> };
                dispose: () => void;
            };
            const openEditor = vi.spyOn(MergeEditorPanel, "open").mockResolvedValue(undefined);
            const refreshCommitPanels = vi.spyOn(RefreshService.prototype, "refreshCommitPanels");
            const refreshConflictUi = vi.spyOn(RefreshService.prototype, "refreshConflictUi");
            let session: CreatedPanel | undefined;
            const selectRoot = async (root: string) => {
                showQuickPick.mockResolvedValueOnce({
                    label: root,
                    description: root,
                    repository: { root, label: root, kind: "repository" as const },
                });
                await registeredCommands.get("intelligit.selectRepository")?.();
            };

            try {
                await activate({
                    extensionUri: { fsPath: "/ext", path: "/ext" },
                    subscriptions: [],
                    workspaceState: createWorkspaceState(),
                } as unknown as MockExtensionContext);
                await selectRoot(capturedRoot);
                gitOpsState.getConflictFilesDetailed.mockResolvedValue([
                    { path: "shared.ts", code: "UU", ours: "Modified", theirs: "Modified" },
                ]);
                await registeredCommands.get("intelligit.openConflictSession")?.();
                session = panels.mock.results.at(-1)?.value as CreatedPanel;
                const receive = session.webview.onDidReceiveMessage.mock.calls[0][0] as (
                    message: unknown,
                ) => Promise<void>;
                await receive({ type: "openMerge", filePath: "shared.ts" });
                const editorOptions = openEditor.mock.calls[0][0];
                await selectRoot(activeRoot);

                refreshCommitPanels.mockClear();
                refreshConflictUi.mockClear();
                await receive({ type: "acceptYours", filePath: "shared.ts" });
                const sessionResult = {
                    commitPanels: refreshCommitPanels.mock.calls.length,
                    conflictUi: refreshConflictUi.mock.calls.length,
                };

                refreshCommitPanels.mockClear();
                refreshConflictUi.mockClear();
                await editorOptions.onConflictStateChanged();
                const editorResult = {
                    commitPanels: refreshCommitPanels.mock.calls.length,
                    conflictUi: refreshConflictUi.mock.calls.length,
                };
                expect
                    .soft(sessionResult.commitPanels, "session callback refreshes commit panels")
                    .toBeGreaterThan(0);
                expect
                    .soft(sessionResult.conflictUi, "session callback requests conflict UI")
                    .toBe(expectedConflictRefreshes);
                expect
                    .soft(editorResult.commitPanels, "editor callback refreshes commit panels")
                    .toBeGreaterThan(0);
                expect
                    .soft(editorResult.conflictUi, "editor callback requests conflict UI")
                    .toBe(expectedConflictRefreshes);
            } finally {
                session?.dispose();
                refreshConflictUi.mockRestore();
                refreshCommitPanels.mockRestore();
                openEditor.mockRestore();
            }
        },
    );

    it("switches the active repository from the selector", async () => {
        const vscode = await import("vscode");
        const { SELECTED_REPOSITORY_KEY } = await import("../../../src/activation/common");
        const { activate } = await import("../../../src/extension");
        const workspace = await fs.realpath(
            await fs.mkdtemp(path.join(os.tmpdir(), "intelligit-workspace-")),
        );
        const firstRepo = path.join(workspace, "app-a");
        const secondRepo = path.join(workspace, "app-b");
        try {
            await fs.mkdir(path.join(firstRepo, ".git"), { recursive: true });
            await fs.mkdir(path.join(secondRepo, ".git"), { recursive: true });
            workspaceFolders = [{ uri: { fsPath: workspace, path: workspace } }];
            gitOpsState.isRepository.mockImplementation(async (root: string) =>
                [firstRepo, secondRepo].includes(root),
            );
            gitOpsState.getRepositoryRoot.mockImplementation(async (root: string) => root);
            showQuickPick.mockImplementationOnce(async (items: unknown[]) => items[1]);

            const context = {
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: [],
                workspaceState: createWorkspaceState(),
            } as unknown as MockExtensionContext;
            await activate(context);
            await registeredCommands.get("intelligit.selectRepository")?.();

            expect(context.workspaceState?.update).toHaveBeenCalledWith(
                SELECTED_REPOSITORY_KEY,
                secondRepo,
            );
            expect(latestCommitGraphProvider!.setRepositoryLabel).toHaveBeenCalledWith("app-b");
            expect(latestCommitPanelProvider!.setRepositoryRootUri).toHaveBeenCalledWith(
                vscode.Uri.file(secondRepo),
            );
            expect(latestCommitPanelProvider!.refresh).toHaveBeenCalled();
            expect(latestCommitGraphProvider!.refresh).toHaveBeenCalled();
            expect(latestCommitGraphProvider!.resetFilters).toHaveBeenCalled();
            expect(latestSidebarGraphProvider!.resetFilters).toHaveBeenCalled();

            showQuickPick.mockImplementationOnce(async (items: unknown[]) => items[0]);
            await registeredCommands.get("intelligit.selectRepository")?.();

            expect(context.workspaceState?.update).toHaveBeenCalledWith(
                SELECTED_REPOSITORY_KEY,
                firstRepo,
            );
            expect(latestCommitGraphProvider!.setRepositoryLabel).toHaveBeenCalledWith("app-a");
            expect(latestCommitPanelProvider!.setRepositoryRootUri).toHaveBeenCalledWith(
                vscode.Uri.file(firstRepo),
            );
        } finally {
            await removeScratchDirectories(workspace);
        }
    });

    it.each([
        ["a file that exists", true],
        ["a file that was deleted with its folder", false],
    ])("switches repositories in a workspace opened through a link: %s", async (_name, exists) => {
        const vscode = await import("vscode");
        const { activate } = await import("../../../src/extension");
        const scratch = await fs.realpath(
            await fs.mkdtemp(path.join(os.tmpdir(), "intelligit-linked-workspace-")),
        );
        const workspace = path.join(scratch, "real");
        const opened = path.join(scratch, "opened");
        const firstRepo = path.join(workspace, "app-a");
        const secondRepo = path.join(workspace, "app-b");
        try {
            await fs.mkdir(path.join(firstRepo, ".git"), { recursive: true });
            await fs.mkdir(path.join(secondRepo, ".git"), { recursive: true });
            if (exists) {
                await fs.mkdir(path.join(secondRepo, "src"));
                await fs.writeFile(path.join(secondRepo, "src", "a.ts"), "");
            }
            // A junction needs no extra rights on Windows; elsewhere this is a symbolic link.
            await fs.symlink(workspace, opened, "junction");
            workspaceFolders = [{ uri: { fsPath: opened, path: opened } }];
            gitOpsState.isRepository.mockImplementation(async (root: string) =>
                [firstRepo, secondRepo].includes(root),
            );
            gitOpsState.getRepositoryRoot.mockImplementation(async (root: string) => root);
            await activate({
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: [],
                workspaceState: createWorkspaceState(),
            } as unknown as MockExtensionContext);
            expect(latestCommitGraphProvider!.setRepositoryLabel).toHaveBeenLastCalledWith("app-a");

            const uri = {
                ...vscode.Uri.file(path.join(opened, "app-b", "src", "a.ts")),
                scheme: "file",
            };
            for (const listener of activeTextEditorListeners) listener({ document: { uri } });

            await vi.waitFor(() =>
                expect(latestCommitPanelProvider!.setRepositoryRootUri).toHaveBeenCalledWith(
                    vscode.Uri.file(secondRepo),
                ),
            );
        } finally {
            await removeScratchDirectories(scratch);
        }
    });

    it("covers commit-context guarded/error branches", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);

        /** Emits graph commit actions and drains async handlers for guarded action assertions. */
        const emitCommitAction = async (payload: { action: string; hash: string }) => {
            latestCommitGraphProvider!.emitCommitAction(payload);
            await waitForAsync();
        };

        await emitCommitAction({ action: "copyRevision", hash: "not-a-hash" });

        gitOpsState.getBranches.mockResolvedValueOnce([
            {
                name: "origin/main",
                hash: "feed1234",
                isRemote: true,
                isCurrent: false,
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
        ]);
        await registeredCommands.get("intelligit.refresh")?.();

        showWarningMessage.mockResolvedValueOnce("Cherry-pick");
        showQuickPick.mockResolvedValueOnce(undefined);
        await emitCommitAction({ action: "cherryPick", hash: "deadbee" });

        showInputBox.mockResolvedValueOnce("-bad-branch-name");
        await emitCommitAction({ action: "newBranch", hash: "a1b2c3d4" });
        showInputBox.mockResolvedValueOnce("bad..tag");
        await emitCommitAction({ action: "newTag", hash: "a1b2c3d4" });

        gitOpsState.getUnpushedCommitHashes.mockResolvedValueOnce([]);
        await emitCommitAction({ action: "pushAllUpToHere", hash: "a1b2c3d4" });

        gitOpsState.getUnpushedCommitHashes.mockResolvedValueOnce([]);
        await emitCommitAction({ action: "undoCommit", hash: "a1b2c3d4" });
        gitOpsState.getUnpushedCommitHashes.mockResolvedValueOnce(["deadbee"]);
        await emitCommitAction({ action: "undoCommit", hash: "deadbee" });

        gitOpsState.getUnpushedCommitHashes.mockResolvedValueOnce([]);
        await emitCommitAction({ action: "editCommitMessage", hash: "a1b2c3d4" });
        gitOpsState.getUnpushedCommitHashes.mockResolvedValueOnce(["deadbee"]);
        await emitCommitAction({ action: "editCommitMessage", hash: "deadbee" });
        gitOpsState.getUnpushedCommitHashes.mockResolvedValueOnce(["a1b2c3d4"]);
        await emitCommitAction({ action: "editCommitMessage", hash: "a1b2c3d4" });

        gitOpsState.getUnpushedCommitHashes.mockResolvedValueOnce([]);
        await emitCommitAction({ action: "dropCommit", hash: "a1b2c3d4" });
        gitOpsState.getUnpushedCommitHashes.mockResolvedValueOnce(["deadbee"]);
        await emitCommitAction({ action: "dropCommit", hash: "deadbee" });

        gitOpsState.getUnpushedCommitHashes.mockResolvedValueOnce([]);
        await emitCommitAction({ action: "squashCommits", hash: "a1b2c3d4" });
        gitOpsState.getUnpushedCommitHashes.mockResolvedValueOnce(["deadbee"]);
        await emitCommitAction({ action: "squashCommits", hash: "deadbee" });

        gitOpsState.getUnpushedCommitHashes.mockResolvedValueOnce([]);
        await emitCommitAction({ action: "interactiveRebaseFromHere", hash: "a1b2c3d4" });
        gitOpsState.getUnpushedCommitHashes.mockResolvedValueOnce(["deadbee"]);
        await emitCommitAction({ action: "interactiveRebaseFromHere", hash: "deadbee" });

        expect(showErrorMessage).toHaveBeenCalledWith(
            "Invalid commit hash received for commit action.",
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Invalid branch name '-bad-branch-name'"),
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Invalid tag name 'bad..tag'"),
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Push All up to Here is available only for unpushed commits.",
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Undo Commit is available only for unpushed commits.",
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Undo Commit is not available for merge commits.",
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Edit Commit Message is available only for unpushed commits.",
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Edit Commit Message is not available for merge commits.",
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Drop Commit is available only for unpushed commits.",
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Drop Commit is not available for merge commits.",
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Squash Commits is available only for unpushed commits.",
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Squash Commits is not available for merge commits.",
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Interactive Rebase from Here received an invalid selected commit.",
        );
        expect(createTerminal).toHaveBeenCalled();
    });

    it("preserves selected commit details during explicit repository refresh", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: mockDisposables,
        } as unknown as MockExtensionContext;

        await activate(context);
        await waitForAsync();

        if (!latestCommitGraphProvider) throw new Error("Expected commit graph provider");
        if (!latestSidebarGraphProvider) throw new Error("Expected sidebar graph provider");
        if (!latestCommitPanelProvider) throw new Error("Expected commit panel provider");

        latestCommitGraphProvider.emitCommitSelected("a1b2c3d4");
        await waitForAsync();

        latestCommitGraphProvider.clearCommitDetail.mockClear();
        latestSidebarGraphProvider.clearCommitDetail.mockClear();
        latestCommitPanelProvider.clearCommitDetail.mockClear();

        const refresh = registeredCommands.get("intelligit.refresh");
        if (!refresh) throw new Error("Missing intelligit.refresh command");
        await refresh();

        expect(latestCommitGraphProvider.clearCommitDetail).not.toHaveBeenCalled();
        expect(latestSidebarGraphProvider.clearCommitDetail).not.toHaveBeenCalled();
        expect(latestCommitPanelProvider.clearCommitDetail).not.toHaveBeenCalled();
        expect(latestCommitPanelProvider.setCommitDetail).toHaveBeenCalledWith(
            expect.objectContaining({ hash: "a1b2c3d4" }),
        );
    });

    it("clears selected commit details when a branch filter command applies", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: mockDisposables,
        } as unknown as MockExtensionContext;

        await activate(context);
        await waitForAsync();

        if (!latestCommitGraphProvider) throw new Error("Expected commit graph provider");
        if (!latestSidebarGraphProvider) throw new Error("Expected sidebar graph provider");
        const filterByBranch = registeredCommands.get("intelligit.filterByBranch");
        if (!filterByBranch) throw new Error("Missing intelligit.filterByBranch command");
        const graph = latestCommitGraphProvider;
        // The real provider tells of the filter before it reloads its page (#605).
        graph.filterByBranch.mockImplementationOnce(async () =>
            graph.emitBranchFilterChanged("main"),
        );

        await filterByBranch("main");

        expect(latestCommitGraphProvider.clearCommitDetail).toHaveBeenCalledWith({
            loading: true,
        });
        expect(latestSidebarGraphProvider.clearCommitDetail).toHaveBeenCalledWith({
            loading: true,
        });
        expect(latestCommitGraphProvider.filterByBranch).toHaveBeenCalledWith("main");
        expect(
            latestSidebarGraphProvider.filterByBranch,
            "the branch tree's filter command re-scoped the sidebar graph, which must always " +
                "show the checked-out branch (#226)",
        ).not.toHaveBeenCalled();
    });

    it("suppresses stale commit detail errors after the selection is cleared", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: mockDisposables,
        } as unknown as MockExtensionContext;
        let rejectDetail!: (error: Error) => void;
        gitOpsState.getCommitDetail.mockReturnValueOnce(
            new Promise((_resolve, reject) => {
                rejectDetail = reject;
            }),
        );

        await activate(context);
        await waitForAsync();
        showErrorMessage.mockClear();

        latestCommitGraphProvider!.emitCommitSelected("a1b2c3d4");
        latestCommitGraphProvider!.emitBranchFilterChanged(null);
        rejectDetail(new Error("detail failed after clear"));
        await waitForAsync();

        expect(showErrorMessage).not.toHaveBeenCalledWith(
            expect.stringContaining("Failed to load commit: detail failed after clear"),
        );
    });

    it("routes an interactive rebase dialog to only the provider that dispatched its action", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: mockDisposables,
        } as unknown as MockExtensionContext;

        await activate(context);
        await registeredCommands.get("intelligit.openUndocked")?.();
        await waitForAsync();

        const graph = latestCommitGraphProvider;
        const sidebar = latestSidebarGraphProvider;
        const panel = latestCommitPanelProvider;
        const undocked = latestUndockedProvider;
        if (!graph || !sidebar || !panel || !undocked) {
            throw new Error("Expected all four commit-list providers.");
        }
        const providers = [graph, sidebar, panel, undocked] as const;
        const emitFrom = async (
            origin: (typeof providers)[number],
            emit: () => void,
        ): Promise<void> => {
            providers.forEach((provider) => provider.showRebaseDialog.mockClear());
            showErrorMessage.mockClear();
            executorRun.mockClear();
            emit();
            await waitForAsync();
            await waitForAsync();
            await waitForAsync();
            await waitForAsync();
            expect(showErrorMessage).not.toHaveBeenCalled();
            expect(executorRun).toHaveBeenCalled();
            expect(
                providers.map((provider) => provider.showRebaseDialog.mock.calls.length),
            ).toEqual(providers.map((provider) => (provider === origin ? 1 : 0)));
        };
        const fullHash = "a".repeat(40);

        await emitFrom(graph, () =>
            graph.emitCommitAction({ action: "interactiveRebaseFromHere", hash: fullHash }),
        );
        await emitFrom(sidebar, () =>
            sidebar.emitCommitAction({ action: "interactiveRebaseFromHere", hash: fullHash }),
        );
        await emitFrom(panel, () =>
            panel.emitCommitAction({ action: "interactiveRebaseFromHere", hash: fullHash }),
        );
        await emitFrom(undocked, () =>
            undocked.emitCommitAction({ action: "interactiveRebaseFromHere", hash: fullHash }),
        );
        expect(createTerminal).not.toHaveBeenCalled();
    });

    it("does not apply an undocked load after its repository selection switches", async () => {
        const runModule = await import("../../../src/git/interactiveRebase/run");
        const submissionModule = await import("../../../src/git/interactiveRebase/submission");
        let resolveRun!: (result: { status: "completed"; rebasedHeadOid: string }) => void;
        let resolveBranches!: (
            branches: Awaited<ReturnType<typeof gitOpsState.getBranches>>,
        ) => void;
        let branchRequested = false;
        const runResult = new Promise<{ status: "completed"; rebasedHeadOid: string }>(
            (resolve) => {
                resolveRun = resolve;
            },
        );
        const deferredBranches = new Promise<Awaited<ReturnType<typeof gitOpsState.getBranches>>>(
            (resolve) => {
                resolveBranches = resolve;
            },
        );
        const runSpy = vi
            .spyOn(runModule, "runInteractiveRebaseSubmission")
            .mockReturnValue(runResult);
        const submissionSpy = vi
            .spyOn(submissionModule, "createInteractiveRebaseSubmissionHandler")
            .mockImplementation(
                () =>
                    ({
                        submit: vi.fn(async () => ({
                            status: "accepted",
                            request: {
                                repoRoot: "/repo-a",
                                expectedBranch: "refs/heads/main",
                                expectedHead: HEAD_OID,
                                rangeHashes: [],
                                hasPushedCommit: false,
                                baseHash: "base",
                            },
                            entries: [],
                        })),
                        cancel: vi.fn(() => true),
                    }) as never,
            );
        try {
            const { activate } = await import("../../../src/extension");
            const context = {
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: mockDisposables,
                asAbsolutePath: (relative: string) => `/ext/${relative}`,
            } as unknown as MockExtensionContext;
            await activate(context);
            await registeredCommands.get("intelligit.openUndocked")?.();
            await waitForAsync();
            const undocked = latestUndockedProvider;
            if (!undocked) throw new Error("Expected an undocked provider.");

            await undocked.changeSelectedRepositoryRoot("/repo-a");
            undocked.setBranches.mockClear();
            undocked.refresh.mockClear();
            gitOpsState.getBranches.mockImplementationOnce(() => {
                branchRequested = true;
                return deferredBranches;
            });
            undocked.emitRebaseDialogSubmit({ requestId: "stale-request", entries: [] });
            await waitForAsync();
            expect(runSpy).toHaveBeenCalled();
            resolveRun({ status: "completed", rebasedHeadOid: HEAD_OID });
            await waitForAsync();
            expect(branchRequested).toBe(true);

            await undocked.changeSelectedRepositoryRoot("/repo-b");
            resolveBranches([]);
            for (let i = 0; i < 5; i++) await waitForAsync();

            expect(undocked.setBranches).not.toHaveBeenCalled();
            expect(undocked.refresh).not.toHaveBeenCalled();
        } finally {
            resolveRun({ status: "completed", rebasedHeadOid: HEAD_OID });
            resolveBranches([]);
            runSpy.mockRestore();
            submissionSpy.mockRestore();
        }
    });

    it("does not continue a docked-root refresh after undocked selection switches", async () => {
        const runModule = await import("../../../src/git/interactiveRebase/run");
        const submissionModule = await import("../../../src/git/interactiveRebase/submission");
        let resolveRefresh!: () => void;
        let refreshStarted = false;
        let refreshAcceptedAfterSwitch = false;
        const deferredRefresh = new Promise<void>((resolve) => {
            resolveRefresh = resolve;
        });
        const runSpy = vi
            .spyOn(runModule, "runInteractiveRebaseSubmission")
            .mockResolvedValue({ status: "completed", rebasedHeadOid: HEAD_OID });
        const submissionSpy = vi
            .spyOn(submissionModule, "createInteractiveRebaseSubmissionHandler")
            .mockImplementation(
                () =>
                    ({
                        submit: vi.fn(async () => ({
                            status: "accepted",
                            request: {
                                repoRoot: "/repo",
                                expectedBranch: "refs/heads/main",
                                expectedHead: HEAD_OID,
                                rangeHashes: [],
                                hasPushedCommit: false,
                                baseHash: "base",
                            },
                            entries: [],
                        })),
                        cancel: vi.fn(() => true),
                    }) as never,
            );
        try {
            const { activate } = await import("../../../src/extension");
            const context = {
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: mockDisposables,
                asAbsolutePath: (relative: string) => `/ext/${relative}`,
            } as unknown as MockExtensionContext;
            await activate(context);
            await registeredCommands.get("intelligit.openUndocked")?.();
            await waitForAsync();
            const undocked = latestUndockedProvider;
            if (!undocked) throw new Error("Expected an undocked provider.");

            undocked.refresh.mockClear();
            undocked.refresh.mockImplementationOnce(async (shouldContinue?: () => boolean) => {
                refreshStarted = true;
                await deferredRefresh;
                if (shouldContinue?.()) refreshAcceptedAfterSwitch = true;
            });
            undocked.emitRebaseDialogSubmit({ requestId: "docked-root-refresh", entries: [] });
            for (let i = 0; i < 8 && !refreshStarted; i++) await waitForAsync();
            expect(refreshStarted).toBe(true);

            await undocked.changeSelectedRepositoryRoot("/repo-b");
            resolveRefresh();
            for (let i = 0; i < 8; i++) await waitForAsync();

            expect(refreshAcceptedAfterSwitch).toBe(false);
        } finally {
            resolveRefresh();
            runSpy.mockRestore();
            submissionSpy.mockRestore();
        }
    });

    it("keeps undocked host data rooted to the latest repository callback", async () => {
        const commitCommands = await import("../../../src/commands/commitCommands");
        const commitActionSpy = vi
            .spyOn(commitCommands, "handleCommitContextAction")
            .mockResolvedValue(undefined);
        const branchA = [
            {
                name: "repo-a-branch",
                hash: "a1b2c3d4",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
        ];
        const branchB = [
            {
                name: "repo-b-branch",
                hash: "feed1234",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
        ];
        let resolveA!: (branches: typeof branchA) => void;
        const deferredA = new Promise<typeof branchA>((resolve) => {
            resolveA = resolve;
        });
        let branchRequestCount = 0;
        try {
            const { activate } = await import("../../../src/extension");
            const context = {
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: mockDisposables,
                asAbsolutePath: (relative: string) => `/ext/${relative}`,
            } as unknown as MockExtensionContext;
            await activate(context);
            await registeredCommands.get("intelligit.openUndocked")?.();
            await waitForAsync();
            const undocked = latestUndockedProvider;
            if (!undocked) throw new Error("Expected an undocked provider.");

            await undocked.changeSelectedRepositoryRoot("/repo-a");
            gitOpsState.getBranches
                .mockImplementationOnce(() => {
                    branchRequestCount += 1;
                    return deferredA;
                })
                .mockImplementationOnce(async () => {
                    branchRequestCount += 1;
                    return branchB;
                });
            const loadA = undocked.reloadRepositoryData();
            await waitForAsync();
            expect(branchRequestCount).toBe(1);

            await undocked.changeSelectedRepositoryRoot("/repo-b");
            await undocked.reloadRepositoryData();
            resolveA(branchA);
            await loadA;
            await waitForAsync();

            commitActionSpy.mockClear();
            undocked.emitCommitAction({ action: "copyRevision", hash: HEAD_OID });
            for (let i = 0; i < 4; i++) await waitForAsync();

            expect(commitActionSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    currentBranches: expect.arrayContaining([
                        expect.objectContaining({ name: "repo-b-branch" }),
                    ]),
                }),
            );
            expect(commitActionSpy).not.toHaveBeenCalledWith(
                expect.objectContaining({
                    currentBranches: expect.arrayContaining([
                        expect.objectContaining({ name: "repo-a-branch" }),
                    ]),
                }),
            );
        } finally {
            resolveA(branchA);
            commitActionSpy.mockRestore();
        }
    });

    it("keeps undocked rebase submission work rooted after selection switches", async () => {
        const runModule = await import("../../../src/git/interactiveRebase/run");
        const pushModule = await import("../../../src/git/interactiveRebase/push");
        const submissionModule = await import("../../../src/git/interactiveRebase/submission");
        const originalFactory = submissionModule.createInteractiveRebaseSubmissionHandler;
        const factoryDeps: Array<{ executor: { repoRoot: string }; getRepoRoot: () => string }> =
            [];
        const factorySpy = vi
            .spyOn(submissionModule, "createInteractiveRebaseSubmissionHandler")
            .mockImplementation((deps) => {
                factoryDeps.push(deps);
                return originalFactory(deps);
            });
        const runSpy = vi.spyOn(runModule, "runInteractiveRebaseSubmission").mockResolvedValue({
            status: "completed-pending-push",
            manifest: {
                version: 1,
                sessionId: "session-a",
                repoRoot: "/repo-a",
                branch: "refs/heads/main",
                pushTarget: {
                    remoteName: "origin",
                    remoteHeadRef: "refs/heads/main",
                    upstreamOid: HEAD_OID,
                },
                hasPushedCommit: true,
                baseHash: "base",
                expectedHead: HEAD_OID,
                createdAt: "2026-08-04T00:00:00.000Z",
                lifecycle: "completed",
                rebasedHeadOid: HEAD_OID,
            },
        });
        const forcePushSpy = vi
            .spyOn(pushModule, "forcePushRebasedHead")
            .mockResolvedValue({ status: "pushed", offerRetained: false });
        let resolveValidation!: (value: string) => void;
        let validationRequested = false;
        const deferredValidation = new Promise<string>((resolve) => {
            resolveValidation = resolve;
        });
        try {
            const { activate } = await import("../../../src/extension");
            const context = {
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: mockDisposables,
                asAbsolutePath: (relative: string) => `/ext/${relative}`,
            } as unknown as MockExtensionContext;
            await activate(context);
            await registeredCommands.get("intelligit.openUndocked")?.();
            await waitForAsync();
            const undocked = latestUndockedProvider;
            if (!undocked) throw new Error("Expected an undocked provider.");
            await undocked.changeSelectedRepositoryRoot("/repo-a");

            const hash = "a".repeat(40);
            executorRunBinary.mockImplementation(async (args: string[]) => {
                if (args[0] === "log") {
                    return {
                        stdout: Buffer.from(
                            [
                                hash,
                                "Ada Lovelace",
                                "2026-08-01T12:00:00.000Z",
                                "first commit",
                                HEAD_OID,
                                "Grace Hopper",
                                "2026-08-01T13:00:00.000Z",
                                "second commit",
                                "",
                            ].join("\0"),
                        ),
                        truncated: false,
                    };
                }
                return { stdout: Buffer.from(`${hash}\n${HEAD_OID}\n`), truncated: false };
            });
            undocked.emitCommitAction({ action: "interactiveRebaseFromHere", hash });
            for (let i = 0; i < 4; i++) await waitForAsync();
            const dialog = undocked.showRebaseDialog.mock.calls.at(-1)?.[0] as {
                requestId?: string;
                commits?: Array<{ hash: string }>;
            };
            if (!dialog.requestId || !dialog.commits) throw new Error("Expected a rebase dialog.");

            executorRun.mockImplementation(async (args: string[]) => {
                if (args[0] === "symbolic-ref" && !validationRequested) {
                    validationRequested = true;
                    return deferredValidation;
                }
                return defaultExecutorRunImpl(args);
            });
            undocked.refresh.mockClear();
            undocked.emitRebaseDialogSubmit({
                requestId: dialog.requestId,
                entries: dialog.commits.map((commit) => ({ hash: commit.hash, action: "pick" })),
            });
            for (let i = 0; i < 4; i++) await waitForAsync();
            expect(validationRequested).toBe(true);

            await undocked.changeSelectedRepositoryRoot("/repo-b");
            showWarningMessage.mockImplementationOnce(async () => "Force Push");
            resolveValidation("refs/heads/main");
            for (let i = 0; i < 8; i++) await waitForAsync();

            expect(factoryDeps.at(-1)?.executor.repoRoot).toBe("/repo-a");
            expect(factoryDeps.at(-1)?.getRepoRoot()).toBe("/repo-a");
            expect(runSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    executor: expect.objectContaining({ repoRoot: "/repo-a" }),
                }),
                expect.anything(),
            );
            expect(gitOpsState.getRepositoryRoot).toHaveBeenCalledWith("/repo-a");
            expect(forcePushSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    executor: expect.objectContaining({ repoRoot: "/repo-a" }),
                }),
                expect.objectContaining({ repoRoot: "/repo-a" }),
            );
            expect(undocked.refresh).not.toHaveBeenCalled();
        } finally {
            resolveValidation("refs/heads/main");
            factorySpy.mockRestore();
            runSpy.mockRestore();
            forcePushSpy.mockRestore();
        }
    });

    it("binds interactive-rebase dialog submission to the provider that opened the request", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: mockDisposables,
            // The rebase runner resolves its editor helper through the context, which the real
            // `ExtensionContext` always provides.
            asAbsolutePath: (relative: string) => `/ext/${relative}`,
        } as unknown as MockExtensionContext;

        await activate(context);
        await waitForAsync();
        const graph = latestCommitGraphProvider;
        const sidebar = latestSidebarGraphProvider;
        if (!graph || !sidebar) throw new Error("Expected docked graph providers.");
        const hash = "a".repeat(40);
        executorRunBinary.mockImplementation(async (args: string[]) => {
            if (args[0] === "log") {
                return {
                    stdout: Buffer.from(
                        [
                            hash,
                            "Ada Lovelace",
                            "2026-08-01T12:00:00.000Z",
                            "first commit",
                            HEAD_OID,
                            "Grace Hopper",
                            "2026-08-01T13:00:00.000Z",
                            "second commit",
                            "",
                        ].join("\0"),
                    ),
                    truncated: false,
                };
            }
            return { stdout: Buffer.from(`${hash}\n${HEAD_OID}\n`), truncated: false };
        });
        graph.emitCommitAction({ action: "interactiveRebaseFromHere", hash });
        await waitForAsync();
        await waitForAsync();
        await waitForAsync();
        await waitForAsync();
        const dialog = graph.showRebaseDialog.mock.calls.at(-1)?.[0] as {
            requestId?: string;
            commits?: Array<{ hash: string }>;
        };
        if (!dialog.requestId || !dialog.commits) {
            throw new Error("Expected the graph dialog request ID and offered commits.");
        }
        const entries = dialog.commits.map((commit) => ({ hash: commit.hash, action: "pick" }));

        showErrorMessage.mockClear();
        showInformationMessage.mockClear();
        sidebar.emitRebaseDialogSubmit({
            requestId: dialog.requestId,
            entries,
        });
        await waitForAsync();
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("different IntelliGit view"),
        );

        graph.emitRebaseDialogSubmit({
            requestId: dialog.requestId,
            entries,
        });
        await waitForAsync();
        await waitForAsync();
        // The owning view's submission now reaches the real runner, which reports the first
        // thing it cannot satisfy in this harness: the extension has no global storage.
        expect(showErrorMessage).toHaveBeenCalledTimes(2);
        expect(showErrorMessage).toHaveBeenLastCalledWith(
            expect.stringContaining("Extension storage is unavailable"),
        );
        expect(showInformationMessage).not.toHaveBeenCalled();
    });

    it("routes interactive-rebase submit and cancel through commit-panel and undocked origins", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: mockDisposables,
            asAbsolutePath: (relative: string) => `/ext/${relative}`,
        } as unknown as MockExtensionContext;
        const hash = "a".repeat(40);

        await activate(context);
        await registeredCommands.get("intelligit.openUndocked")?.();
        await waitForAsync();
        const panel = latestCommitPanelProvider;
        const undocked = latestUndockedProvider;
        if (!panel || !undocked) throw new Error("Expected commit-panel and undocked providers.");
        executorRunBinary.mockImplementation(async (args: string[]) => {
            if (args[0] === "log") {
                return {
                    stdout: Buffer.from(
                        [
                            hash,
                            "Ada Lovelace",
                            "2026-08-01T12:00:00.000Z",
                            "first commit",
                            HEAD_OID,
                            "Grace Hopper",
                            "2026-08-01T13:00:00.000Z",
                            "second commit",
                            "",
                        ].join("\0"),
                    ),
                    truncated: false,
                };
            }
            return { stdout: Buffer.from(`${hash}\n${HEAD_OID}\n`), truncated: false };
        });
        const openDialog = async (emit: () => void, calls: unknown[][]) => {
            emit();
            await waitForAsync();
            await waitForAsync();
            await waitForAsync();
            await waitForAsync();
            const dialog = calls.at(-1)?.[0] as {
                requestId?: string;
                commits?: Array<{ hash: string }>;
            };
            if (!dialog.requestId || !dialog.commits) throw new Error("Expected a rebase dialog.");
            return {
                requestId: dialog.requestId,
                entries: dialog.commits.map((commit) => ({ hash: commit.hash, action: "pick" })),
            };
        };

        const panelDialog = await openDialog(
            () => panel.emitCommitAction({ action: "interactiveRebaseFromHere", hash }),
            panel.showRebaseDialog.mock.calls,
        );
        showErrorMessage.mockClear();
        showInformationMessage.mockClear();
        panel.emitRebaseDialogSubmit(panelDialog);
        await waitForAsync();
        await waitForAsync();
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Extension storage is unavailable"),
        );
        expect(showInformationMessage).not.toHaveBeenCalled();

        showErrorMessage.mockClear();
        panel.emitRebaseDialogCancel({ requestId: "missing" });
        await waitForAsync();
        expect(showErrorMessage).not.toHaveBeenCalled();

        const cancelledPanelDialog = await openDialog(
            () => panel.emitCommitAction({ action: "interactiveRebaseFromHere", hash }),
            panel.showRebaseDialog.mock.calls,
        );
        showErrorMessage.mockClear();
        showInformationMessage.mockClear();
        panel.emitRebaseDialogCancel({ requestId: cancelledPanelDialog.requestId });
        panel.emitRebaseDialogSubmit(cancelledPanelDialog);
        await waitForAsync();
        expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("no longer active"));
        expect(showInformationMessage).not.toHaveBeenCalled();

        const panelOwnedDialog = await openDialog(
            () => panel.emitCommitAction({ action: "interactiveRebaseFromHere", hash }),
            panel.showRebaseDialog.mock.calls,
        );
        showErrorMessage.mockClear();
        undocked.emitRebaseDialogSubmit(panelOwnedDialog);
        await waitForAsync();
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("different IntelliGit view"),
        );

        const undockedDialog = await openDialog(
            () => undocked.emitCommitAction({ action: "interactiveRebaseFromHere", hash }),
            undocked.showRebaseDialog.mock.calls,
        );
        showErrorMessage.mockClear();
        showInformationMessage.mockClear();
        undocked.emitRebaseDialogSubmit(undockedDialog);
        await waitForAsync();
        await waitForAsync();
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Extension storage is unavailable"),
        );
        expect(showInformationMessage).not.toHaveBeenCalled();

        const cancelledUndockedDialog = await openDialog(
            () => undocked.emitCommitAction({ action: "interactiveRebaseFromHere", hash }),
            undocked.showRebaseDialog.mock.calls,
        );
        showErrorMessage.mockClear();
        showInformationMessage.mockClear();
        undocked.emitRebaseDialogCancel({ requestId: cancelledUndockedDialog.requestId });
        undocked.emitRebaseDialogSubmit(cancelledUndockedDialog);
        await waitForAsync();
        expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("no longer active"));
        expect(showInformationMessage).not.toHaveBeenCalled();
    });

    it.each(["docked", "undocked"] as const)(
        "targeted history %s Continue and Abort dispatch never fall through for pending cancellation or handled results",
        async (surface) => {
            const controlModule = await import("../../../src/git/interactiveRebase/control");
            const ordinaryContinue = vi.spyOn(controlModule, "continueInteractiveRebase");
            const ordinaryAbort = vi.spyOn(controlModule, "abortInteractiveRebase");
            const { activate } = await import("../../../src/extension");
            const context = {
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: mockDisposables,
                asAbsolutePath: (relative: string) => `/ext/${relative}`,
            } as unknown as MockExtensionContext;
            await activate(context);
            await registeredCommands.get("intelligit.openUndocked")?.();
            await waitForAsync();
            const provider =
                surface === "docked" ? latestCommitPanelProvider : latestUndockedProvider;
            if (!provider) throw new Error("Expected the activated history control host.");
            const capturedRoot = fixturePath("/repo");
            try {
                for (const action of ["continue", "abort"] as const) {
                    for (const status of ["cancelled", "handled"] as const) {
                        gitOpsState.controlTargetHistory.mockResolvedValueOnce(
                            status === "cancelled"
                                ? { status, id: "pending" }
                                : {
                                      status,
                                      result: {
                                          id: "pending",
                                          outcome: "appliedNeedsReview",
                                          reason: "Retained",
                                      },
                                  },
                        );
                        provider.emitRebaseControl({ action, repositoryRoot: capturedRoot });
                        await waitForAsync();
                        await waitForAsync();
                        expect(
                            gitOpsState.controlTargetHistory,
                            "each host control must carry the captured root and action",
                        ).toHaveBeenLastCalledWith(
                            capturedRoot,
                            expect.anything(),
                            action,
                            expect.any(Function),
                        );
                    }
                }
                expect(
                    ordinaryContinue,
                    "pending targeted Continue must never invoke ordinary native continue",
                ).not.toHaveBeenCalled();
                expect(
                    ordinaryAbort,
                    "pending targeted Abort must never invoke ordinary native abort",
                ).not.toHaveBeenCalled();
            } finally {
                ordinaryContinue.mockRestore();
                ordinaryAbort.mockRestore();
            }
        },
    );

    it("routes undocked rebase controls through a root-captured Git runtime", async () => {
        const controlModule = await import("../../../src/git/interactiveRebase/control");
        const continueSpy = vi
            .spyOn(controlModule, "continueInteractiveRebase")
            .mockResolvedValue({ status: "continued", rebaseControl: "unowned" });
        const abortSpy = vi
            .spyOn(controlModule, "abortInteractiveRebase")
            .mockResolvedValue({ status: "aborted", rebaseControl: "foreign" });
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: mockDisposables,
            asAbsolutePath: (relative: string) => `/ext/${relative}`,
        } as unknown as MockExtensionContext;

        await activate(context);
        await registeredCommands.get("intelligit.openUndocked")?.();
        await waitForAsync();
        const undocked = latestUndockedProvider;
        if (!undocked) throw new Error("Expected an undocked provider.");

        const controlRoot = process.cwd();
        gitOpsState.getRepositoryRoot.mockClear();
        showErrorMessage.mockClear();
        showInformationMessage.mockClear();
        try {
            undocked.emitRebaseControl({ action: "continue", repositoryRoot: controlRoot });
            undocked.emitRebaseControl({ action: "abort", repositoryRoot: controlRoot });
            await waitForAsync();
            await waitForAsync();

            expect(continueSpy).toHaveBeenCalledTimes(1);
            expect(continueSpy).toHaveBeenCalledWith(expect.anything(), controlRoot);
            expect(abortSpy).toHaveBeenCalledTimes(1);
            expect(abortSpy).toHaveBeenCalledWith(expect.anything(), controlRoot);
            expect(gitOpsState.getRepositoryRoot).toHaveBeenCalledWith(controlRoot);
            expect(
                gitOpsState.getRepositoryRoot.mock.calls.filter(([root]) => root === controlRoot),
            ).toHaveLength(2);
            expect(showInformationMessage).toHaveBeenNthCalledWith(
                1,
                "Interactive rebase continued.",
            );
            expect(showInformationMessage).toHaveBeenNthCalledWith(
                2,
                "Interactive rebase aborted.",
            );
            expect(showErrorMessage).not.toHaveBeenCalled();
        } finally {
            continueSpy.mockRestore();
            abortSpy.mockRestore();
        }
    });

    it("refreshes both matching surfaces and does not refresh a newly selected undocked root", async () => {
        const controlModule = await import("../../../src/git/interactiveRebase/control");
        let resolveFirstControl!: (result: { status: "completed"; rebasedHeadOid: string }) => void;
        let resolveSecondControl!: (result: {
            status: "completed";
            rebasedHeadOid: string;
        }) => void;
        const firstControl = new Promise<{ status: "completed"; rebasedHeadOid: string }>(
            (resolve) => {
                resolveFirstControl = resolve;
            },
        );
        const secondControl = new Promise<{ status: "completed"; rebasedHeadOid: string }>(
            (resolve) => {
                resolveSecondControl = resolve;
            },
        );
        const continueSpy = vi
            .spyOn(controlModule, "continueInteractiveRebase")
            .mockReturnValueOnce(firstControl)
            .mockReturnValueOnce(secondControl);
        try {
            const { activate } = await import("../../../src/extension");
            const context = {
                extensionUri: { fsPath: "/ext", path: "/ext" },
                subscriptions: mockDisposables,
                asAbsolutePath: (relative: string) => `/ext/${relative}`,
            } as unknown as MockExtensionContext;
            await activate(context);
            await registeredCommands.get("intelligit.openUndocked")?.();
            await waitForAsync();
            const undocked = latestUndockedProvider;
            if (!undocked || !latestCommitGraphProvider || !latestCommitPanelProvider) {
                throw new Error("Expected all repository view providers.");
            }

            latestCommitGraphProvider.refresh.mockClear();
            latestSidebarGraphProvider?.refresh.mockClear();
            latestCommitPanelProvider.refresh.mockClear();
            undocked.refresh.mockClear();
            undocked.emitRebaseControl({
                action: "continue",
                repositoryRoot: fixturePath("/repo"),
            });
            await waitForAsync();
            expect(continueSpy).toHaveBeenCalledWith(expect.anything(), fixturePath("/repo"));

            resolveFirstControl({ status: "completed", rebasedHeadOid: HEAD_OID });
            await waitForAsync();
            await waitForAsync();
            expect(latestCommitGraphProvider.refresh).toHaveBeenCalled();
            expect(latestSidebarGraphProvider?.refresh).toHaveBeenCalled();
            expect(latestCommitPanelProvider.refresh).toHaveBeenCalled();
            expect(undocked.refresh).toHaveBeenCalled();

            latestCommitGraphProvider.refresh.mockClear();
            latestSidebarGraphProvider?.refresh.mockClear();
            latestCommitPanelProvider.refresh.mockClear();
            undocked.refresh.mockClear();
            undocked.emitRebaseControl({
                action: "continue",
                repositoryRoot: fixturePath("/repo"),
            });
            await waitForAsync();
            await undocked.changeSelectedRepositoryRoot(fixturePath("/repo-after-switch"));
            resolveSecondControl({ status: "completed", rebasedHeadOid: HEAD_OID });
            await waitForAsync();
            await waitForAsync();

            expect(undocked.refresh).not.toHaveBeenCalled();
            expect(latestCommitGraphProvider.refresh).toHaveBeenCalled();
            expect(latestSidebarGraphProvider?.refresh).toHaveBeenCalled();
            expect(latestCommitPanelProvider.refresh).toHaveBeenCalled();
        } finally {
            continueSpy.mockRestore();
        }
    });

    it("rejects invalid file context command paths before Git operations", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: mockDisposables,
        } as unknown as MockExtensionContext;

        await activate(context);

        await registeredCommands.get("intelligit.fileRollback")?.({ filePath: "../secret.txt" });
        await registeredCommands.get("intelligit.fileShelve")?.({ filePath: "../secret.txt" });
        await registeredCommands.get("intelligit.fileDelete")?.({ filePath: "../secret.txt" });

        expect(gitOpsState.rollbackFiles).not.toHaveBeenCalled();
        expect(gitOpsState.stashSave).not.toHaveBeenCalled();
        expect(deleteFileWithFallback).not.toHaveBeenCalled();
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Rollback failed: Rejected path escaping repo root"),
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Stash failed: Rejected path escaping repo root"),
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining(
                "Delete failed for '../secret.txt': Rejected path escaping repo root",
            ),
        );
    });

    it("covers branch/file command failure and fallback branches", async () => {
        const { activate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        await activate(context);

        executorRun.mockImplementation(async (args: string[]) => {
            if (args[0] === "checkout" && args[1] === "broken-branch")
                throw new Error("checkout boom");
            if (args[0] === "rebase" && args[1] === "refs/heads/fail-rebase")
                throw new Error("rebase boom");
            if (args[0] === "merge" && args[1] === "fail-merge") throw new Error("merge boom");
            if (args[0] === "fetch") throw new Error("fetch boom");
            if (args[0] === "push" && args[2]?.startsWith("refs/heads/force-fail"))
                throw new Error("push boom");
            if (args[0] === "branch" && args[1] === "-m" && args[2] === "fail-rename") {
                throw new Error("rename boom");
            }
            if (args[0] === "branch" && args[1] === "-d" && args[2] === "feature-force-fail") {
                throw new Error("branch is not fully merged");
            }
            if (args[0] === "branch" && args[1] === "-D" && args[2] === "feature-force-fail") {
                throw new Error("force delete failed");
            }
            if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
                throw new Error("rev-parse failed");
            }
            return defaultExecutorRunImpl(args);
        });
        await reportBranches(
            { name: "origin/feature-local", isRemote: true, remote: "origin" },
            { name: "origin/topic/new", isRemote: true, remote: "origin" },
            ...[
                "broken-branch",
                "fail-rebase",
                "fail-merge",
                "topic",
                "fail-rename",
                "feature-force-fail",
            ].map((name) => ({ name })),
        );

        await registeredCommands.get("intelligit.checkout")?.({
            branch: { name: "origin/feature-local", isRemote: true },
        });
        await registeredCommands.get("intelligit.checkout")?.({
            branch: { name: "origin/topic/new", isRemote: true },
        });
        await registeredCommands.get("intelligit.checkout")?.({
            branch: { name: "broken-branch", isRemote: false },
        });

        const noCurrentBranch = [
            { name: "topic", hash: "a1", isRemote: false, isCurrent: false, ahead: 0, behind: 0 },
        ];
        gitOpsState.getBranches.mockResolvedValueOnce(noCurrentBranch);
        await registeredCommands.get("intelligit.refresh")?.();
        // The click reads the branch list again when its turn comes.
        gitOpsState.getBranches.mockResolvedValueOnce(noCurrentBranch);
        await registeredCommands.get("intelligit.checkoutAndRebase")?.({
            branch: { name: "topic", isRemote: false },
        });

        gitOpsState.getBranches.mockResolvedValueOnce([
            {
                name: "main",
                hash: "feed1234",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
            {
                name: "origin/main",
                hash: "feed1234",
                isRemote: true,
                isCurrent: false,
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
            {
                name: "origin/force-fail",
                hash: "abc123",
                isRemote: true,
                isCurrent: false,
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
        ]);
        await registeredCommands.get("intelligit.refresh")?.();
        await registeredCommands.get("intelligit.checkoutAndRebase")?.({
            branch: { name: "main", isRemote: false },
        });

        await registeredCommands.get("intelligit.rebaseCurrentOnto")?.({
            branch: { name: "fail-rebase", isRemote: false },
        });
        await registeredCommands.get("intelligit.mergeIntoCurrent")?.({
            branch: { name: "fail-merge", isRemote: false },
        });
        gitOpsState.pullPreservingLocalChanges.mockResolvedValueOnce({
            kind: "failed",
            phase: "pull",
            error: new Error("pull boom"),
            localChanges: "untouched",
        });
        await registeredCommands.get("intelligit.updateBranch")?.({
            branch: { name: "main", isRemote: false, isCurrent: false, remote: "origin" },
        });

        await registeredCommands.get("intelligit.pushBranch")?.({
            branch: { name: "main", isRemote: false, isCurrent: true },
        });
        await registeredCommands.get("intelligit.pushBranch")?.({
            branch: { name: "topic", isRemote: false, isCurrent: false },
        });
        // Git lists force-fail as the current branch for this one click.
        gitOpsState.getBranches.mockResolvedValueOnce([
            {
                name: "force-fail",
                hash: "abc123",
                isRemote: false,
                isCurrent: true,
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
            {
                name: "origin/force-fail",
                hash: "abc123",
                isRemote: true,
                isCurrent: false,
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
        ]);
        await registeredCommands.get("intelligit.pushBranch")?.({
            branch: { name: "force-fail", isRemote: false, isCurrent: true, remote: "origin" },
        });

        showInputBox.mockResolvedValueOnce("renamed-branch");
        await registeredCommands.get("intelligit.renameBranch")?.({
            branch: { name: "fail-rename", isRemote: false },
        });

        await registeredCommands.get("intelligit.deleteBranch")?.({
            branch: { name: "main", isRemote: false },
        });
        await registeredCommands.get("intelligit.deleteBranch")?.({
            branch: { name: "feature-force-fail", isRemote: false },
        });

        gitOpsState.rollbackFiles.mockRejectedValueOnce(new Error("rollback failed"));
        await registeredCommands.get("intelligit.fileRollback")?.({ filePath: "src/a.ts" });
        gitOpsState.stashSave.mockRejectedValueOnce(new Error("stash failed"));
        await registeredCommands.get("intelligit.fileShelve")?.({ filePath: "src/a.ts" });
        deleteFileWithFallback.mockResolvedValueOnce(false);
        await registeredCommands.get("intelligit.fileDelete")?.({ filePath: "src/a.ts" });

        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Checkout failed: checkout boom"),
        );
        expect(showErrorMessage).toHaveBeenCalledWith("No current branch found.");
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Merge failed: merge boom"),
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Pull failed: pull boom"),
        );
        expect(showWarningMessage).not.toHaveBeenCalledWith("The repo has not been published yet.");
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Push failed: push boom"),
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Rename failed: rename boom"),
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Delete failed: force delete failed"),
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Rollback failed: rollback failed"),
        );
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Stash failed: stash failed"),
        );
    });

    it("handles fs.watch setup failures and exposes deactivate", async () => {
        vi.resetModules();
        const fs = await import("fs");
        const watchMock = vi.mocked(fs.watch as unknown as (...args: unknown[]) => unknown);
        watchMock
            .mockImplementationOnce(() => {
                throw new Error("watch .git failed");
            })
            .mockImplementationOnce(() => {
                throw new Error("watch refs failed");
            });

        const { activate, deactivate } = await import("../../../src/extension");
        const context = {
            extensionUri: { fsPath: "/ext", path: "/ext" },
            subscriptions: [],
        } as unknown as MockExtensionContext;
        try {
            await activate(context);
            void deactivate();
            expect(watchMock).toHaveBeenCalled();
        } finally {
            for (const subscription of context.subscriptions) subscription.dispose();
        }
    });
});
