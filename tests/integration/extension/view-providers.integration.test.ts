import { ChangelistStore } from "../../../src/changes/changelistStore";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";
import { COMMIT_CHECK_FANOUT_LIMIT } from "../../../src/views/commitCheckFanout";
import { createNoopNativeCommitInputBridge } from "../../helpers/nativeCommitInputBridgeDouble";
import type { CommitCiDetail } from "../../../src/types";

type MessageHandler = (message: unknown) => void | Promise<void>;
type CommandHandler = (...args: unknown[]) => unknown;
type UndockedViewProviderConstructor =
    typeof import("../../../src/views/UndockedViewProvider").UndockedViewProvider;

function createTestUndockedViewProvider(
    Provider: UndockedViewProviderConstructor,
    ...args: ConstructorParameters<UndockedViewProviderConstructor>
): InstanceType<UndockedViewProviderConstructor> {
    const options = args[7];
    args[7] = {
        ...options,
        nativeCommitInputBridgeFactory:
            options?.nativeCommitInputBridgeFactory ?? createNoopNativeCommitInputBridge,
    };
    return new Provider(...args);
}

class FakeEventEmitter<T> {
    private listeners: Array<(value: T) => void> = [];
    readonly event = (listener: (value: T) => void) => {
        this.listeners.push(listener);
        return { dispose: vi.fn() };
    };
    fire(value: T): void {
        for (const listener of this.listeners) listener(value);
    }
    dispose = vi.fn();
}

class FakeTreeItem {
    public iconPath?: unknown;
    public contextValue?: string;
    public description?: string;
    public command?: unknown;
    constructor(
        public readonly label: string,
        public readonly collapsibleState: number = 0,
    ) {}
}

class FakeThemeIcon {
    constructor(
        public readonly id: string,
        public readonly color?: unknown,
    ) {}
}

class FakeThemeColor {
    constructor(public readonly id: string) {}
}

class FakeRelativePattern {
    constructor(
        public readonly baseUri: { fsPath?: string; path?: string },
        public readonly pattern: string,
    ) {}
}

class FakeCancellationTokenSource {
    readonly token = {
        isCancellationRequested: false,
        onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })),
    };

    cancel(): void {
        this.token.isCancellationRequested = true;
    }

    dispose(): void {
        this.cancel();
    }
}

class FakeFileSystemWatcher {
    private changeListeners: Array<(uri: { fsPath: string; path: string }) => void> = [];
    private createListeners: Array<(uri: { fsPath: string; path: string }) => void> = [];
    private deleteListeners: Array<(uri: { fsPath: string; path: string }) => void> = [];
    dispose = vi.fn();

    constructor(public readonly pattern: unknown) {}

    onDidChange = vi.fn((listener: (uri: { fsPath: string; path: string }) => void) => {
        this.changeListeners.push(listener);
        return { dispose: vi.fn(() => this.removeListener(this.changeListeners, listener)) };
    });

    onDidCreate = vi.fn((listener: (uri: { fsPath: string; path: string }) => void) => {
        this.createListeners.push(listener);
        return { dispose: vi.fn(() => this.removeListener(this.createListeners, listener)) };
    });

    onDidDelete = vi.fn((listener: (uri: { fsPath: string; path: string }) => void) => {
        this.deleteListeners.push(listener);
        return { dispose: vi.fn(() => this.removeListener(this.deleteListeners, listener)) };
    });

    trigger(kind: "change" | "create" | "delete", fsPath: string): void {
        const uri = { fsPath, path: fsPath };
        const listeners =
            kind === "change"
                ? this.changeListeners
                : kind === "create"
                  ? this.createListeners
                  : this.deleteListeners;
        for (const listener of listeners) listener(uri);
    }

    private removeListener(
        listeners: Array<(uri: { fsPath: string; path: string }) => void>,
        listener: (uri: { fsPath: string; path: string }) => void,
    ): void {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
    }
}

const showErrorMessage = vi.fn(async () => undefined);
const showWarningMessage = vi.fn(async () => undefined);
const showInformationMessage = vi.fn(async () => undefined);
const showTextDocument = vi.fn(async () => undefined);
const executeCommand = vi.fn(async () => undefined);
const openExternal = vi.fn(async () => true);
const openTextDocument = vi.fn(async () => ({ getText: () => "local file contents" }));
// Resolves `true` because that is what a live `vscode.Webview.postMessage` returns; a bare
// `vi.fn()` hands back `undefined`, which the host now correctly reads as "the view never got it"
// and reports. Every provider in this file would otherwise log an undelivered message per post.
const postMessageSpy = vi.fn().mockResolvedValue(true);
const fileSystemWatchers: FakeFileSystemWatcher[] = [];
const createdWebviewPanels: Array<{
    panel: Record<string, unknown>;
    send: (message: unknown) => Promise<void>;
    setViewState: (visible: boolean) => void;
    dispose: () => void;
}> = [];
const registeredCommands = new Map<string, CommandHandler>();
const activeTextEditorListeners: Array<(editor?: { document: { uri: unknown } }) => void> = [];
const workspaceFolderListeners: Array<() => Promise<void> | void> = [];
const workspaceFolderDisposables: Array<{ dispose: ReturnType<typeof vi.fn> }> = [];
const authSessionListeners: Array<(event: { provider: { id: string } }) => void> = [];
let activeTextEditor: { document: { uri: unknown } } | undefined;
const withProgress = vi.fn(
    async (_options: unknown, task: (progress: unknown, token: unknown) => Promise<unknown>) =>
        task(
            { report: vi.fn() },
            { isCancellationRequested: false, onCancellationRequested: vi.fn() },
        ),
);

const workspaceState: {
    workspaceFolders: Array<{ uri: { fsPath: string; path: string } }> | undefined;
} = {
    workspaceFolders: [{ uri: { fsPath: "/repo", path: "/repo" } }],
};

function createMemento(initial: Record<string, unknown> = {}) {
    const store = new Map<string, unknown>(Object.entries(initial));
    return {
        get: vi.fn((key: string) => store.get(key)),
        keys: vi.fn(() => [...store.keys()]),
        update: vi.fn(async (key: string, value: unknown | undefined) => {
            if (value === undefined) {
                store.delete(key);
            } else {
                store.set(key, value);
            }
        }),
    };
}

function createControlledMemento(initial: Record<string, unknown> = {}) {
    const store = new Map<string, unknown>(Object.entries(initial));
    const pendingUpdates: Array<{
        key: string;
        value: unknown | undefined;
        resolved?: boolean;
        resolve: () => void;
    }> = [];
    return {
        memento: {
            get: vi.fn((key: string) => store.get(key)),
            keys: vi.fn(() => [...store.keys()]),
            update: vi.fn(
                (key: string, value: unknown | undefined) =>
                    new Promise<void>((resolve) => {
                        pendingUpdates.push({
                            key,
                            value,
                            resolve: () => {
                                if (value === undefined) {
                                    store.delete(key);
                                } else {
                                    store.set(key, value);
                                }
                                resolve();
                            },
                        });
                    }),
            ),
        },
        pendingUpdates,
    };
}

const vscodeMock = {
    CancellationTokenSource: FakeCancellationTokenSource,
    EventEmitter: FakeEventEmitter,
    TreeItem: FakeTreeItem,
    ThemeIcon: FakeThemeIcon,
    ThemeColor: FakeThemeColor,
    RelativePattern: FakeRelativePattern,
    env: {
        language: "en",
        openExternal,
    },
    l10n: {
        t: (message: string, _placeholders?: unknown) => message,
    },
    ProgressLocation: { Notification: 15 },
    ViewColumn: { One: 1, Active: -1 },
    FileType: { File: 1, Directory: 2, SymbolicLink: 64 },
    Disposable: class {
        constructor(private readonly disposeCallback: () => void) {}
        dispose(): void {
            this.disposeCallback();
        }
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    Uri: {
        // Like the real one, this writes a Windows drive letter small.
        file: (
            value: string,
        ): { fsPath: string; path: string; scheme: string; toString: () => string } => ({
            fsPath: value.replace(/^[A-Z]:/, (drive) => drive.toLowerCase()),
            path: value,
            scheme: "file",
            toString: () => value,
        }),
        parse: (
            value: string,
        ): { fsPath: string; path: string; scheme: string; toString: () => string } => ({
            fsPath: value,
            path: value,
            scheme: value.split(":", 1)[0],
            toString: () => value,
        }),
        from: (components: { scheme: string; path: string; query?: string }) => ({
            fsPath: components.path,
            path: components.path,
            query: components.query ?? "",
            scheme: components.scheme,
            toString: () =>
                `${components.scheme}:${components.path}${components.query ? `?${components.query}` : ""}`,
        }),
        joinPath: (
            base: { fsPath?: string; path?: string },
            ...segments: string[]
        ): { fsPath: string; path: string } => {
            const basePath = base.fsPath ?? base.path;
            if (!basePath) {
                throw new Error("joinPath base must provide fsPath or path");
            }
            for (const segment of segments) {
                if (typeof segment !== "string") {
                    throw new Error("joinPath segments must be strings");
                }
            }
            const joined = [basePath, ...segments].join("/").replace(/\/+/g, "/");
            return { fsPath: joined, path: joined };
        },
    },
    window: {
        showErrorMessage,
        showWarningMessage,
        showInformationMessage,
        showTextDocument,
        withProgress,
        get activeTextEditor() {
            return activeTextEditor;
        },
        registerWebviewViewProvider: vi.fn(() => ({ dispose: vi.fn() })),
        createWebviewPanel: vi.fn(() => {
            const webview = createWebviewView();
            let viewStateHandler: (() => void) | undefined;
            const panel = {
                ...webview.view,
                reveal: vi.fn(),
                onDidChangeViewState: vi.fn((cb: () => void) => {
                    viewStateHandler = cb;
                    return { dispose: vi.fn() };
                }),
                dispose: vi.fn(() => webview.dispose()),
            };
            createdWebviewPanels.push({
                panel,
                send: webview.send,
                setViewState: (visible: boolean) => {
                    panel.visible = visible;
                    viewStateHandler?.();
                },
                dispose: panel.dispose,
            });
            return panel;
        }),
        createTreeView: vi.fn(() => ({
            dispose: vi.fn(),
            badge: undefined,
            description: undefined,
        })),
        onDidChangeActiveTextEditor: vi.fn(
            (listener: (editor?: { document: { uri: unknown } }) => void) => {
                activeTextEditorListeners.push(listener);
                return { dispose: vi.fn() };
            },
        ),
        onDidChangeActiveColorTheme: vi.fn(() => ({ dispose: vi.fn() })),
        onDidChangeWindowState: vi.fn(() => ({ dispose: vi.fn() })),
    },
    commands: {
        registerCommand: vi.fn((id: string, handler: CommandHandler) => {
            registeredCommands.set(id, handler);
            return { dispose: vi.fn() };
        }),
        executeCommand: vi.fn(async (id: string, ...args: unknown[]) => {
            const handler = registeredCommands.get(id);
            if (handler) return handler(...args);
            return executeCommand(id, ...args);
        }),
    },
    workspace: {
        textDocuments: [],
        get workspaceFolders() {
            return workspaceState.workspaceFolders as
                Array<{ uri: { fsPath: string; path: string } }> | undefined;
        },
        set workspaceFolders(value: Array<{ uri: { fsPath: string; path: string } }> | undefined) {
            workspaceState.workspaceFolders = value;
        },
        fs: {
            // Every registered path resolves as an ordinary existing text file -- nothing in this
            // suite exercises the missing/symlink/directory branches of loadWorktree, which have
            // their own dedicated coverage in sideLoader.test.ts.
            stat: vi.fn(async () => ({ type: 1, size: 1024, ctime: 0, mtime: 0 })),
            readFile: vi.fn(async () => new TextEncoder().encode("local file content\n")),
        },
        openTextDocument,
        onDidChangeWorkspaceFolders: vi.fn((listener: () => Promise<void> | void) => {
            workspaceFolderListeners.push(listener);
            const disposable = { dispose: vi.fn() };
            workspaceFolderDisposables.push(disposable);
            return disposable;
        }),
        getConfiguration: vi.fn(() => ({
            get: vi.fn((key: string) => {
                if (key === "workbench.sideBar.location") return "left";
                if (key === "commitChecks.hosts") return commitChecksConfiguration.hostMap;
                if (key === "clearLastCommit") return commitChecksConfiguration.clearLastCommit;
                if (key === "commitAndPush.showPushDialog") return pushDialogState.showAfterCommit;
                return undefined;
            }),
        })),
        onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
        registerTextDocumentContentProvider: vi.fn(() => ({ dispose: vi.fn() })),
        onDidCloseTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
        onDidChangeTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
        onDidSaveTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
        onDidCreateFiles: vi.fn(() => ({ dispose: vi.fn() })),
        onDidDeleteFiles: vi.fn(() => ({ dispose: vi.fn() })),
        onDidRenameFiles: vi.fn(() => ({ dispose: vi.fn() })),
        createFileSystemWatcher: vi.fn((pattern: unknown) => {
            const watcher = new FakeFileSystemWatcher(pattern);
            fileSystemWatchers.push(watcher);
            return watcher;
        }),
    },
    authentication: {
        getSession: githubSessionGet,
        onDidChangeSessions: vi.fn((listener: (event: { provider: { id: string } }) => void) => {
            authSessionListeners.push(listener);
            return { dispose: vi.fn() };
        }),
    },
};

const deleteFileWithFallback = vi.fn(async () => true);
// Spy on the GitHub provider's network boundary so the real CommitChecksCoordinator
// runs inside the view provider (exercising its cache/re-fetch logic end-to-end).
const providerGetChecks = vi.hoisted(() => vi.fn());
const openEditableDiffMock = vi.hoisted(() => vi.fn());
const useRealGitHubCommitChecks = vi.hoisted(() => ({ value: false }));
const githubProviderCalls = vi.hoisted(() => [] as string[]);
const githubProviderRoots = vi.hoisted(() => [] as string[]);
const githubProviderKeys = vi.hoisted(() => [] as string[]);
const githubSessionGet = vi.hoisted(() => vi.fn());
const commitChecksConfiguration = vi.hoisted(() => ({
    hostMap: undefined as Record<string, string> | undefined,
    clearLastCommit: true,
}));
// Network boundary for the real GitLabProvider. Mocked so self-hosted-routing tests
// never touch the network; defaults are set per test. GitHub-remote tests never reach
// the GitLab path (GitHub matches first), so this stays uninvoked there.
const httpGetJsonSpy = vi.hoisted(() => vi.fn());
const createHttpGetJsonSpy = vi.hoisted(() => vi.fn(() => httpGetJsonSpy));
const githubRequestGateInstances = vi.hoisted(
    () =>
        [] as Array<{
            observeResponse: ReturnType<typeof vi.fn>;
            reset: ReturnType<typeof vi.fn>;
            run: ReturnType<typeof vi.fn>;
        }>,
);
const requestGateRegistryInstances = vi.hoisted(
    () =>
        [] as Array<{
            observeResponse: ReturnType<typeof vi.fn>;
            reset: ReturnType<typeof vi.fn>;
            run: ReturnType<typeof vi.fn>;
        }>,
);
const runPublishBranchFlowSpy = vi.hoisted(() => vi.fn(async () => undefined));
const gitExecutorSetRoot = vi.hoisted(() => vi.fn());
const activeGitRoot = vi.hoisted(() => ({ value: "" }));
const gitStatusByRoot = vi.hoisted(() => new Map<string, unknown[]>());
const gitLogByRoot = vi.hoisted(() => new Map<string, unknown[]>());
const gitRemoteUrlByRoot = vi.hoisted(() => new Map<string, string>());
const discoverGitRepositoriesSpy = vi.hoisted(() => vi.fn(async () => []));
const deferBranchRefreshes = vi.hoisted(() => ({ active: false }));
const branchRefreshControls = vi.hoisted(
    () =>
        [] as Array<{
            root: string;
            resolved?: boolean;
            resolve: (branches: unknown[]) => void;
        }>,
);
const refreshServiceInstances = vi.hoisted(
    () =>
        [] as Array<{
            root: string;
            registerFileWatchers: ReturnType<typeof vi.fn>;
            refreshCommitPanels: ReturnType<typeof vi.fn>;
            dispose: ReturnType<typeof vi.fn>;
        }>,
);
const makeBranchesForRoot = vi.hoisted(() => (root: string) => [
    {
        name: `branch-${root.split(/[\\/]/).pop() ?? root}`,
        hash: "abc1234",
        isRemote: false,
        isCurrent: true,
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
    },
]);

vi.mock("vscode", () => vscodeMock);
// Commit and Push tests here cover the direct push behind `commitAndPush.showPushDialog: false`;
// the Push dialog has suites of its own, so these see only what a toolbar Push hands it.
const pushDialogState = vi.hoisted(() => ({
    showAfterCommit: false,
    open: vi.fn(async (_options: unknown) => undefined),
}));
vi.mock("../../../src/views/PushDialogPanel", () => ({ openPushDialog: pushDialogState.open }));
vi.mock("../../../src/diff/editableDiffOpener", () => ({
    openEditableDiff: openEditableDiffMock,
}));
vi.mock("../../../src/services/repositoryDiscovery", async () => {
    const actual = await vi.importActual<
        typeof import("../../../src/services/repositoryDiscovery")
    >("../../../src/services/repositoryDiscovery");
    return {
        ...actual,
        discoverGitRepositories: discoverGitRepositoriesSpy,
    };
});
vi.mock("../../../src/git/executor", () => ({
    GitExecutor: class MockGitExecutor {
        public root: string;

        constructor(root: string) {
            this.root = root;
            activeGitRoot.value = root;
        }
        setRoot = vi.fn((root: string) => {
            this.root = root;
            activeGitRoot.value = root;
            gitExecutorSetRoot(root);
        });
        deriveFor = (root: string) => new MockGitExecutor(root);
    },
}));
vi.mock("../../../src/git/operations", async (importOriginal) => {
    // Spread the real module so pure helpers -- e.g. `isMissingGitPathError`, which
    // panelFileActions.ts's stash single-file diff path imports directly -- stay real instead of
    // silently becoming undefined. Only GitOps is replaced, with the hand-rolled fake below.
    const actual = await importOriginal<typeof import("../../../src/git/operations")>();
    return {
        ...actual,
        GitOps: class MockGitOps {
            constructor(private readonly executor?: { root?: string }) {}

            private currentRoot(): string {
                return this.executor?.root ?? activeGitRoot.value;
            }

            getBranches = vi.fn(async () => {
                const root = this.currentRoot();
                if (!deferBranchRefreshes.active) return makeBranchesForRoot(root);
                return new Promise<unknown[]>((resolve) => {
                    branchRefreshControls.push({ root, resolve });
                });
            });
            getLog = vi.fn(async () => gitLogByRoot.get(this.currentRoot()) ?? []);
            getRemotes = vi.fn(async () => ["origin"]);
            getRemoteUrl = vi.fn(
                async () =>
                    gitRemoteUrlByRoot.get(this.currentRoot()) ??
                    "https://github.com/owner/repo.git",
            );
            getUnpushedCommitHashes = vi.fn(async () => []);
            hasAnyCommits = vi.fn(async () => true);
            hasUncommittedChanges = vi.fn(async () => false);
            hasWholeIndexOperationInProgress = vi.fn(async () => false);
            getActiveOperation = vi.fn(async () => "none");
            getStatus = vi.fn(async () => gitStatusByRoot.get(this.currentRoot()) ?? []);
            listStashes = vi.fn(async () => []);
            getConflictFilesDetailed = vi.fn(async () => []);
            getGitDirectories = vi.fn(async () => {
                const root = this.currentRoot();
                const gitDir = path.join(root, ".git");
                return { root, gitDir, commonDir: gitDir };
            });
            deriveFor = vi.fn((root: string) => new MockGitOps({ root }));
        },
    };
});
vi.mock("../../../src/services/worktreeService", () => ({
    WorktreeService: class {
        refresh = vi.fn(async () => []);
        decorateBranches = vi.fn((branches: unknown[]) => branches);
        dispose = vi.fn();
    },
}));
vi.mock("../../../src/views/RefreshService", () => ({
    RefreshService: class {
        constructor(
            _deps: unknown,
            public readonly root: string,
        ) {
            refreshServiceInstances.push(this);
        }
        refreshMergeConflicts = vi.fn(async () => undefined);
        refreshConflictUi = vi.fn(async () => undefined);
        refreshAll = vi.fn(async () => undefined);
        refreshCommitPanels = vi.fn(async () => undefined);
        registerFileWatchers = vi.fn();
        dispose = vi.fn();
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
vi.mock("../../../src/views/webviewHtml", () => ({
    buildWebviewShellHtml: vi.fn(() => "<html></html>"),
    escapeHtmlAttr: (value: string) =>
        value
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;"),
    escapeHtmlText: (value: string) =>
        value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
}));
vi.mock("../../../src/utils/fileOps", async () => {
    const actual = await vi.importActual("../../../src/utils/fileOps");
    return {
        ...actual,
        deleteFileWithFallback,
    };
});
vi.mock("../../../src/services/commitChecks/githubProvider", async () => {
    const actual = await vi.importActual<
        typeof import("../../../src/services/commitChecks/githubProvider")
    >("../../../src/services/commitChecks/githubProvider");
    return {
        ...actual,
        GitHubProvider: class {
            readonly id = "github";
            private readonly real: InstanceType<typeof actual.GitHubProvider>;

            constructor(...args: ConstructorParameters<typeof actual.GitHubProvider>) {
                this.real = new actual.GitHubProvider(...args);
            }

            get firstErrorPatterns() {
                return this.real.firstErrorPatterns;
            }
            get stepStartPrefix() {
                return this.real.stepStartPrefix;
            }

            match(
                remoteUrl: string,
                hostMap: Record<string, string>,
            ): { host: string; owner: string; repo: string } | null {
                if (useRealGitHubCommitChecks.value) return this.real.match(remoteUrl, hostMap);
                return remoteUrl.includes("github.com")
                    ? { host: "github.com", owner: "owner", repo: "repo" }
                    : null;
            }
            keyFor(ref: { host: string; owner: string; repo: string }): string {
                if (useRealGitHubCommitChecks.value) return this.real.keyFor(ref);
                return `github:${ref.host}:${ref.owner}/${ref.repo}`;
            }
            getChecks(
                ...args: Parameters<typeof actual.GitHubProvider.prototype.getChecks>
            ): unknown {
                if (useRealGitHubCommitChecks.value) {
                    githubProviderCalls.push(args[1]);
                    githubProviderRoots.push(activeGitRoot.value);
                    githubProviderKeys.push(this.real.keyFor(args[0]));
                    return this.real.getChecks(...args);
                }
                return providerGetChecks(args[1]);
            }
        },
    };
});
// Mock the GitLabProvider's network boundary (the view providers inject this exact
// module-level function). Self-hosted-routing tests set a per-test resolved value.
vi.mock("../../../src/services/commitChecks/http", async () => {
    const actual = await vi.importActual<typeof import("../../../src/services/commitChecks/http")>(
        "../../../src/services/commitChecks/http",
    );
    // Conditional polls of running commits take the metadata path (the gate builds it from
    // `createConditionalRequest`); route them through the same spy so every provider request
    // is counted and none reaches the network.
    const metadataViaSpy =
        (onResponse?: Parameters<typeof actual.createHttpGetJsonWithMeta>[0]) =>
        async (url: string, headers: Record<string, string>) => ({
            statusCode: 200,
            headers: {},
            body: await (createHttpGetJsonSpy as unknown as typeof actual.createHttpGetJson)(
                onResponse,
            )(url, headers),
        });
    return {
        ...actual,
        createHttpGetJson: createHttpGetJsonSpy,
        createHttpGetJsonWithMeta: metadataViaSpy,
        createConditionalRequest: metadataViaSpy,
        httpGetJson: httpGetJsonSpy,
    };
});
vi.mock("../../../src/services/commitChecks/requestGate", async () => {
    const actual = await vi.importActual<
        typeof import("../../../src/services/commitChecks/requestGate")
    >("../../../src/services/commitChecks/requestGate");
    type ActualGate = InstanceType<typeof actual.GitHubRequestGate>;
    type ActualRegistry = InstanceType<typeof actual.CommitChecksRequestGateRegistry>;
    return {
        ...actual,
        CommitChecksRequestGateRegistry: class {
            private readonly realRegistry: ActualRegistry | undefined;
            readonly observeResponse = vi.fn(
                (...args: Parameters<ActualRegistry["observeResponse"]>) =>
                    this.realRegistry?.observeResponse(...args),
            );
            readonly reset = vi.fn(() => this.realRegistry?.reset());
            readonly run = vi.fn(
                (
                    providerId: Parameters<ActualRegistry["run"]>[0],
                    url: string,
                    task: () => Promise<unknown>,
                    credential?: string,
                ) =>
                    this.realRegistry
                        ? this.realRegistry.run(providerId, url, task, credential)
                        : task(),
            );

            constructor(
                ...args: ConstructorParameters<typeof actual.CommitChecksRequestGateRegistry>
            ) {
                this.realRegistry = useRealGitHubCommitChecks.value
                    ? new actual.CommitChecksRequestGateRegistry(...args)
                    : undefined;
                requestGateRegistryInstances.push(this);
            }
        },
        GitHubRequestGate: class {
            private readonly realGate: ActualGate | undefined;
            readonly observeResponse = vi.fn(
                (metadata: Parameters<ActualGate["observeResponse"]>[0]) =>
                    this.realGate?.observeResponse(metadata),
            );
            readonly reset = vi.fn(() => this.realGate?.reset());
            readonly run = vi.fn((task: () => Promise<unknown>) =>
                this.realGate ? this.realGate.run(task) : task(),
            );

            constructor(limit: number) {
                this.realGate = useRealGitHubCommitChecks.value
                    ? new actual.GitHubRequestGate(limit)
                    : undefined;
                githubRequestGateInstances.push(this);
            }
        },
    };
});
vi.mock("../../../src/services/publishService", () => ({
    runPublishBranchFlow: runPublishBranchFlowSpy,
}));

function createWebviewView() {
    let messageHandler: MessageHandler | undefined;
    let disposeHandler: (() => void) | undefined;
    let visibilityHandler: (() => void) | undefined;

    const webview = {
        options: {},
        html: "",
        cspSource: "vscode-resource:",
        asWebviewUri: (uri: { fsPath?: string; path?: string }) => ({
            fsPath: `webview:${uri.fsPath ?? uri.path ?? ""}`,
            path: `webview:${uri.path ?? uri.fsPath ?? ""}`,
        }),
        postMessage: postMessageSpy,
        onDidReceiveMessage: vi.fn((cb: MessageHandler) => {
            messageHandler = cb;
            return { dispose: vi.fn() };
        }),
    };

    const view: Record<string, unknown> = {
        webview,
        visible: true,
        badge: undefined as { tooltip: string; value: number } | undefined,
        description: undefined as string | undefined,
        onDidChangeVisibility: vi.fn((cb: () => void) => {
            visibilityHandler = cb;
            return { dispose: vi.fn() };
        }),
        onDidDispose: vi.fn((cb: () => void) => {
            disposeHandler = cb;
            return { dispose: vi.fn() };
        }),
    };

    return {
        view,
        send: async (msg: unknown) => {
            if (messageHandler) {
                await messageHandler(msg);
            }
        },
        setVisible: (visible: boolean) => {
            view.visible = visible;
            visibilityHandler?.();
        },
        dispose: () => disposeHandler?.(),
    };
}

function renderedButtonActions(html: string): string[] {
    return Array.from(html.matchAll(/<button[^>]+data-action="([^"]+)"/g)).map((match) => match[1]);
}

/**
 * Scripts repository behavior independently of facade identity. A same-root derivation gets
 * a distinct facade with the configured spies; another root gets isolated state and status.
 */
function makeGitOpsMock(repositoryRoot = "/repo") {
    const gitOps = {
        // The commit panel reads the operation kind and derives its own fence input from it, so
        // tests that need a busy index script this rather than the boolean predicate.
        getActiveOperation: vi.fn(async () => "none"),
        hasWholeIndexOperationInProgress: vi.fn(async () => false),
        deriveFor: vi.fn((root: string): object => {
            if (root === repositoryRoot) return { ...gitOps };
            const derived = makeGitOpsMock(root);
            derived.getStatus.mockImplementation(async () => gitStatusByRoot.get(root) ?? []);
            return derived;
        }),
        getLog: vi.fn(async () => [
            {
                hash: "abc1234",
                shortHash: "abc1234",
                message: "feat: test",
                author: "Mahesh",
                email: "m@example.com",
                date: "2026-02-19T00:00:00Z",
                parentHashes: [],
                refs: [],
            },
        ]),
        getBranches: vi.fn(async () => [
            {
                name: "main",
                hash: "abc1234",
                isRemote: false,
                isCurrent: true,
                upstream: "origin/main",
                ahead: 0,
                behind: 0,
            },
        ]),
        getRemotes: vi.fn(async () => ["origin"]),
        getRemoteUrl: vi.fn(async () => "https://github.com/owner/repo.git"),
        getUnpushedCommitHashes: vi.fn(async () => ["abc1234"]),
        hasAnyCommits: vi.fn(async () => true),
        hasUncommittedChanges: vi.fn(async () => false),
        getStatus: vi.fn(async () => [
            { path: "src/a.ts", status: "M", staged: false, additions: 1, deletions: 0 },
        ]),
        getDiffForPaths: vi.fn(async () => ({
            diff: "diff",
            summarizedPaths: [],
            truncated: false,
        })),
        getRecentCommitSubjects: vi.fn(async () => []),
        listStashes: vi.fn(async () => [
            { index: 0, message: "On main: save", date: "2026-02-19T00:00:00Z", hash: "stashhash" },
        ]),
        getStashFiles: vi.fn(async () => [
            { path: "src/a.ts", status: "M", staged: false, additions: 2, deletions: 1 },
        ]),
        stageFiles: vi.fn(async () => undefined),
        intentToAddFiles: vi.fn(async () => undefined),
        unstageFiles: vi.fn(async () => undefined),
        commit: vi.fn(async () => "ok"),
        commitAndPush: vi.fn(async () => "ok"),
        fetch: vi.fn(async () => "ok"),
        pullRebase: vi.fn(async () => "ok"),
        push: vi.fn(async () => "ok"),
        readCheckedOutBranch: vi.fn(async (): Promise<string | undefined> => "main"),
        getLastCommitMessage: vi.fn(async () => "last message"),
        getAmendBranchCommits: vi.fn(async () => [
            {
                hash: "abc1234".padEnd(40, "0"),
                shortHash: "abc1234",
                subject: "feat: amend ctx",
                date: "2026-02-19T00:00:00Z",
            },
        ]),
        rollbackAll: vi.fn(async () => undefined),
        rollbackFiles: vi.fn(async () => undefined),
        stashSave: vi.fn(async () => "saved"),
        stashPop: vi.fn(async () => "popped"),
        stashApply: vi.fn(async () => "applied"),
        applyStashFile: vi.fn(async () => undefined),
        stashBranch: vi.fn(async () => "branched"),
        stashDelete: vi.fn(async () => "deleted"),
        stashClear: vi.fn(async () => "cleared"),
        getConflictFilesDetailed: vi.fn(async () => []),
        getRepositoryRoot: vi.fn(async () => "/repo"),
        abortMerge: vi.fn(async () => undefined),
        controlTargetHistory: vi.fn(async () => ({ status: "noPending" as const })),
        getStashFilePatch: vi.fn(async () => "diff --git a b"),
        getStashFileContents: vi.fn(async () => ({ before: "base", after: "stash" })),
        getFileContentAtRef: vi.fn(async () => "stash file content\n"),
        getFileHistory: vi.fn(async () => "history line"),
    };
    return gitOps;
}

// Minimal CredentialStore double for the view providers' GitLab provider. The github
// remote matches first in these tests, so GitLabProvider.getChecks (the only path that
// reads a token) is never invoked; get() returning undefined keeps it inert if it were.
function makeCredentialStore() {
    return {
        get: vi.fn(async () => undefined),
        set: vi.fn(async () => undefined),
        delete: vi.fn(async () => undefined),
    };
}

// CredentialStore double that returns a stored token for any host. Used by the
// self-hosted GitLab routing test that exercises the full fetch path.
function makeCredentialStoreWithToken(token: string) {
    return {
        get: vi.fn(async () => token),
        set: vi.fn(async () => undefined),
        delete: vi.fn(async () => undefined),
    };
}

function makeSecretStorage() {
    return {
        get: vi.fn(async () => undefined),
        store: vi.fn(async () => undefined),
        delete: vi.fn(async () => undefined),
    };
}

async function flushVisibleRefresh<T>(promise: Promise<T>): Promise<T> {
    await vi.advanceTimersByTimeAsync(1_000);
    return promise;
}

async function flushInitialVisibleRefresh(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
}

async function flushMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
}

/**
 * A Checks tab detail with a failed-job overflow scan in `scan` state. A scan page posted
 * before its read's reply should be "done": a running page stays shown over the read's older
 * reply and keeps the re-read ladder going.
 */
async function scanDetail(hash: string, scan: "running" | "done"): Promise<CommitCiDetail> {
    const { NO_CI_CAPABILITIES } = await import("../../../src/shared/ci/capabilities");
    return {
        hash,
        provider: "github",
        complete: true,
        outcome: "failure",
        runs: [
            {
                id: "1",
                name: "CI",
                state: "failure",
                jobs: [],
                jobsCoverage: { reason: "pageBound", shown: 1000 },
                failedScan: { state: scan, found: 0 },
            },
        ],
        runsCoverage: "full",
        otherChecks: [],
        otherChecksCoverage: "full",
        capabilities: NO_CI_CAPABILITIES,
        repoKey: "/repo",
    };
}

function refreshingStates(): boolean[] {
    return postMessageSpy.mock.calls
        .map(([message]) => message)
        .filter(
            (message): message is { type: "refreshing"; active: boolean } =>
                typeof message === "object" &&
                message !== null &&
                "type" in message &&
                message.type === "refreshing" &&
                "active" in message &&
                typeof message.active === "boolean",
        )
        .map((message) => message.active);
}

function lastSetRepositoriesMessage():
    | {
          type: "setRepositories";
          repositories: Array<{ root: string; label: string; changedFileCount: number }>;
          activeRepositoryRoot: string | null;
      }
    | undefined {
    const messages = postMessageSpy.mock.calls
        .map(([message]) => message)
        .filter(
            (
                message,
            ): message is {
                type: "setRepositories";
                repositories: Array<{ root: string; label: string; changedFileCount: number }>;
                activeRepositoryRoot: string | null;
            } =>
                typeof message === "object" &&
                message !== null &&
                "type" in message &&
                message.type === "setRepositories",
        );
    return messages.at(-1);
}

/**
 * Resolves a root the way `repositoryChangeEvents` does before it builds a watcher pattern.
 *
 * The watcher's `RelativePattern` is built from the NORMALIZED root, so a fixture spelled
 * `/repo-b` is watched as `d:\repo-b` on Windows and a raw string comparison finds nothing --
 * the row reads as unwatched when it is watched. Both sides go through this, because
 * normalizing only the lookup would still miss a pattern recorded in another spelling.
 */
function normalizeFixtureRoot(root: string): string {
    const resolved = path.resolve(root);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function activeWatcherForRoot(root: string): FakeFileSystemWatcher | undefined {
    const wanted = normalizeFixtureRoot(root);
    return fileSystemWatchers.find((watcher) => {
        if (watcher.dispose.mock.calls.length > 0) return false;
        const pattern = watcher.pattern as { baseUri?: { fsPath?: string; path?: string } };
        const base = pattern.baseUri?.fsPath ?? pattern.baseUri?.path;
        return base !== undefined && normalizeFixtureRoot(base) === wanted;
    });
}

// Returns the snapshot from the most recent setCommitChecks postMessage, or undefined
// if the view never emitted one. Used by the self-hosted GitLab routing tests to assert
// on the snapshot's state and error text.
function lastCommitChecksSnapshot():
    { state: string; summary?: string; error?: string; items?: unknown[] } | undefined {
    const snapshots = postMessageSpy.mock.calls
        .map(([message]) => message)
        .filter(
            (
                message,
            ): message is {
                type: "setCommitChecks";
                snapshot: { state: string; summary?: string; error?: string; items?: unknown[] };
            } =>
                typeof message === "object" &&
                message !== null &&
                "type" in message &&
                message.type === "setCommitChecks",
        )
        .map((message) => message.snapshot);
    return snapshots[snapshots.length - 1];
}

async function setupCommitPanelProvider(
    configure?: (gitOps: ReturnType<typeof makeGitOpsMock>) => void,
    options: {
        secrets?: ReturnType<typeof makeSecretStorage>;
        shelfService?: unknown;
        coordinator?: unknown;
        root?: string;
    } = {},
) {
    const { CommitPanelViewProvider } = await import("../../../src/views/CommitPanelViewProvider");
    const gitOps = makeGitOpsMock(options.root);
    configure?.(gitOps);
    const draftStore = createMemento();
    const provider = new CommitPanelViewProvider(
        { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
        gitOps as unknown as object,
        { fsPath: options.root ?? "/repo", path: options.root ?? "/repo" } as unknown as {
            fsPath: string;
            path: string;
        },
        draftStore as unknown as object,
        options.secrets as unknown as object,
        options.shelfService
            ? ((() => options.shelfService) as unknown as (repositoryRoot: string) => object)
            : undefined,
        true,
        options.coordinator as never,
    );
    const webview = createWebviewView();
    provider.resolveWebviewView(
        webview.view as unknown as object,
        {} as unknown as object,
        {} as unknown as object,
    );
    await webview.send({ type: "ready" });
    return { provider, gitOps, webview, draftStore };
}

/** Real Git repositories with distinct content and an unresolved normal Changes view. */
async function nativePartialProviderFixture() {
    const directory = await realpath(
        await mkdtemp(path.join(tmpdir(), "intelligit-native-partial-")),
    );
    const roots = [path.join(directory, "a"), path.join(directory, "b")];
    for (const root of roots) {
        await mkdir(root);
        const run = (args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
        run(["init", "-q"]);
        run(["config", "user.name", "Native"]);
        run(["config", "user.email", "native@example.invalid"]);
        run(["config", "commit.gpgSign", "false"]);
        await writeFile(path.join(root, "file.txt"), "base\n");
        run(["add", "file.txt"]);
        run(["commit", "-qm", "base"]);
        await writeFile(path.join(root, "file.txt"), `repository ${path.basename(root)} change\n`);
    }
    const { GitExecutor } = await vi.importActual<typeof import("../../../src/git/executor")>(
        "../../../src/git/executor",
    );
    const { GitOps } = await vi.importActual<typeof import("../../../src/git/operations")>(
        "../../../src/git/operations",
    );
    const { ChangelistStore: CurrentStore } = await import("../../../src/changes/changelistStore");
    const { CommitPanelViewProvider } = await import("../../../src/views/CommitPanelViewProvider");
    const state = createMemento();
    const executor = new GitExecutor(roots[0]);
    const gitOps = new GitOps(executor);
    const attached: string[] = [];
    const provider = new CommitPanelViewProvider(
        vscodeMock.Uri.file("/ext") as never,
        gitOps,
        vscodeMock.Uri.file(roots[0]) as never,
        state as never,
        undefined,
        undefined,
        true,
        undefined,
        undefined,
        () => ({
            ...createNoopNativeCommitInputBridge(),
            attach: (root: string) => {
                attached.push(root);
            },
        }),
    );
    provider.setRepositories(
        roots.map((root) => ({ root, label: path.basename(root), kind: "repository" as const })),
        roots[0],
    );
    await vi.waitFor(() => expect(attached).toEqual(expect.arrayContaining(roots)));
    return {
        directory,
        roots,
        provider,
        executor,
        gitOps,
        state,
        Store: CurrentStore,
        dispose: async () => {
            for (const panel of createdWebviewPanels) panel.dispose();
            provider.dispose();
            await removeScratchDirectories(directory);
        },
    };
}

describe("view providers integration", () => {
    beforeEach(async () => {
        // Normally primed once during activation, before any diff-opening code can run. This
        // suite builds providers directly without going through activation, so the unified diff
        // funnel's success path (openDiffViewer) needs it set here or it throws for every rewired
        // diff call. A dynamic import, not a static one, so loading it doesn't force "vscode" to
        // resolve before vscodeMock (defined further down this file) is initialized -- vi.mock's
        // hoisting would otherwise race the two and throw "Cannot access 'vscodeMock' before
        // initialization".
        const { setDiffViewerExtensionUri } = await import("../../../src/diff/diffViewerOpener");
        setDiffViewerExtensionUri(
            vscodeMock.Uri.file("/ext") as unknown as Parameters<
                typeof setDiffViewerExtensionUri
            >[0],
        );

        vi.clearAllMocks();
        registeredCommands.clear();
        activeTextEditorListeners.length = 0;
        workspaceFolderListeners.length = 0;
        workspaceFolderDisposables.length = 0;
        authSessionListeners.length = 0;
        githubRequestGateInstances.length = 0;
        requestGateRegistryInstances.length = 0;
        githubProviderCalls.length = 0;
        githubProviderRoots.length = 0;
        githubProviderKeys.length = 0;
        useRealGitHubCommitChecks.value = false;
        commitChecksConfiguration.hostMap = undefined;
        commitChecksConfiguration.clearLastCommit = true;
        githubSessionGet.mockReset();
        activeTextEditor = undefined;
        activeGitRoot.value = "";
        gitStatusByRoot.clear();
        gitLogByRoot.clear();
        gitRemoteUrlByRoot.clear();
        discoverGitRepositoriesSpy.mockResolvedValue([]);
        deferBranchRefreshes.active = false;
        branchRefreshControls.length = 0;
        refreshServiceInstances.length = 0;
        fileSystemWatchers.length = 0;
        createdWebviewPanels.length = 0;
        workspaceState.workspaceFolders = [{ uri: { fsPath: "/repo", path: "/repo" } }];
        showWarningMessage.mockResolvedValue(undefined);
        providerGetChecks.mockImplementation(async (hash: string) => ({
            hash,
            state: "success",
            summary: "All checks passed",
            items: [],
        }));
        openEditableDiffMock.mockImplementation(async (...args: unknown[]) => {
            const nativeDelegate = args[1] as (cancellationToken: {
                isCancellationRequested: boolean;
            }) => Promise<void>;
            await nativeDelegate({ isCancellationRequested: false });
        });
    });

    it("native partial entry uses repository B while A is selected", async () => {
        const fixture = await nativePartialProviderFixture();
        const { ChangeWorkflowHost } = await import("../../../src/views/ChangeWorkflowHost");
        const calls = vi.spyOn(ChangeWorkflowHost.prototype, "openFromEditor");
        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                await fixture.provider.openPartialChanges(fixture.roots[1], "file.txt");
                postMessageSpy.mockClear();
                await createdWebviewPanels.at(-1)!.send({ type: "ready" });
                const data = postMessageSpy.mock.calls
                    .map(([message]) => message)
                    .find((message) => message.type === "partialFile");
                expect(data, "repository B must produce a usable partial panel").toMatchObject({
                    listId: "all",
                    file: { path: "file.txt" },
                });
                expect(
                    JSON.stringify(data.file.blocks),
                    "explicit repository B must win over selected A",
                ).toContain("repository b change");
                expect(JSON.stringify(data.file.blocks)).not.toContain("repository a change");
            }
            expect(
                (fixture.provider as unknown as { activeRepositoryRoot: string })
                    .activeRepositoryRoot,
            ).toBe(fixture.roots[0]);
            expect(calls.mock.instances[0], "native opens must reuse the root's workflow").toBe(
                calls.mock.instances[1],
            );
        } finally {
            calls.mockRestore();
            await fixture.dispose();
        }
    });

    it("native partial entry normalizes Git root spelling before runtime lookup", async () => {
        const fixture = await nativePartialProviderFixture();
        const gitRoot = `${fixture.roots[1].split(path.sep).join("/")}/.`;
        try {
            await expect(
                fixture.provider.openPartialChanges(gitRoot, "file.txt"),
                "Git root spelling must resolve the known repository",
            ).resolves.toBeUndefined();
            await createdWebviewPanels.at(-1)!.send({ type: "ready" });
            expect(JSON.stringify(postMessageSpy.mock.calls)).toContain("repository b change");
            expect(
                (fixture.provider as unknown as { activeRepositoryRoot: string })
                    .activeRepositoryRoot,
            ).toBe(fixture.roots[0]);
        } finally {
            await fixture.dispose();
        }
    });

    it("native partial entry rejects an unknown repository without opening a panel", async () => {
        const fixture = await nativePartialProviderFixture();
        try {
            await expect(
                fixture.provider.openPartialChanges(
                    path.join(fixture.directory, "unknown"),
                    "file.txt",
                ),
                "unknown roots must not fall back to the selected repository",
            ).rejects.toThrow("known IntelliGit repository");
            expect(createdWebviewPanels).toHaveLength(0);
        } finally {
            await fixture.dispose();
        }
    });

    it("native partial entry works before the commit view is resolved", async () => {
        const fixture = await nativePartialProviderFixture();
        try {
            await fixture.provider.openPartialChanges(fixture.roots[1], "file.txt");
            await createdWebviewPanels.at(-1)!.send({ type: "ready" });
            expect(postMessageSpy.mock.calls.map(([message]) => message)).toContainEqual(
                expect.objectContaining({ type: "partialFile", listId: "all" }),
            );
            expect(JSON.stringify(postMessageSpy.mock.calls)).toContain("repository b change");
        } finally {
            await fixture.dispose();
        }
    });

    it("native command reports hidden-view durable connection failure", async () => {
        const fixture = await nativePartialProviderFixture();
        const { registerRepositoryCommands } =
            await import("../../../src/activation/repositoryCommands");
        const contextCommands = await import("../../../src/commands/fileContextCommands");
        const resolve = vi.spyOn(contextCommands, "resolveFileCommandContext").mockResolvedValue({
            repoRoot: fixture.roots[1],
            repoRelativePath: "file.txt",
        } as never);
        const connect = vi
            .spyOn(fixture.Store.prototype, "connect")
            .mockRejectedValueOnce(new Error("hidden-view durable failure"));
        const translate = vi
            .spyOn(vscodeMock.l10n, "t")
            .mockImplementation((message, values) =>
                message.replace(
                    /\{([^}]+)\}/g,
                    (match, key: string) =>
                        (values as Record<string, string> | undefined)?.[key] ?? match,
                ),
            );
        try {
            registerRepositoryCommands({
                context: { subscriptions: [], extensionUri: vscodeMock.Uri.file("/ext") },
                executor: fixture.executor,
                gitOps: fixture.gitOps,
                worktreeService: {},
                getRepoRoot: () => fixture.roots[0],
                getCurrentBranches: () => [],
                getCurrentBranchName: () => "main",
                refreshService: () => ({}),
                openPartialChanges: (root: string, file: string) =>
                    fixture.provider.openPartialChanges(root, file),
            } as never);
            await registeredCommands.get("intelligit.openPartialChanges")?.(
                vscodeMock.Uri.file(path.join(fixture.roots[1], "file.txt")),
            );
            expect(
                showErrorMessage,
                "hidden-view connection failure must reach native error UI",
            ).toHaveBeenCalledWith(expect.stringContaining("hidden-view durable failure"));
            expect(createdWebviewPanels).toHaveLength(0);
        } finally {
            translate.mockRestore();
            connect.mockRestore();
            resolve.mockRestore();
            await fixture.dispose();
        }
    });

    it("CommitPanelViewProvider sends one correlated generation request with its fresh validated snapshot", async () => {
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const gitOps = makeGitOpsMock();
        const coordinator = {
            submit: vi.fn(),
            cancel: vi.fn(),
            dropHost: vi.fn(),
            dropHostRoot: vi.fn(),
            acquireCommitLease: vi.fn(() => vi.fn()),
        };
        const provider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            createMemento() as unknown as object,
            undefined,
            undefined,
            true,
            coordinator as never,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        await webview.send({ type: "ready" });
        const snapshot = [
            { path: "destination.ts", status: "R", sourcePath: "source.ts", staged: false },
            { path: "ignored.log", status: "!", staged: false },
        ];
        gitOps.getStatus.mockClear();
        gitOps.getStatus.mockResolvedValueOnce(snapshot);

        await webview.send({
            type: "generateCommitMessage",
            repositoryRoot: "/repo",
            requestId: "generation-1",
            paths: ["destination.ts", "destination.ts"],
            amend: false,
        });

        expect(coordinator.submit).toHaveBeenCalledWith(
            expect.objectContaining({
                repositoryRoot: "/repo",
                requestId: "generation-1",
            }),
        );
        const request = coordinator.submit.mock.calls[0]?.[0] as {
            host: { emit(event: unknown): void };
            validate(control: { isActive(): boolean }): Promise<unknown>;
        };
        await expect(request.validate({ isActive: () => true })).resolves.toEqual({
            paths: ["destination.ts"],
            amend: false,
            validatedStatusSnapshot: snapshot,
        });
        expect(gitOps.getStatus).toHaveBeenCalledWith({ withStats: false });
        request.host.emit({
            repositoryRoot: "/repo",
            requestId: "generation-1",
            kind: "chunk",
            text: "feat: generated",
        });
        await webview.send({
            type: "cancelCommitMessageGeneration",
            repositoryRoot: "/repo",
            requestId: "generation-1",
        });
        expect(coordinator.cancel).toHaveBeenCalledWith({
            repositoryRoot: "/repo",
            requestId: "generation-1",
            host: request.host,
        });
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "commitMessageGeneration",
            repositoryRoot: "/repo",
            requestId: "generation-1",
            kind: "chunk",
            text: "feat: generated",
        });
        provider.dispose();
    });

    it("CommitPanelViewProvider rejects amend generation while the repository has no commits", async () => {
        const coordinator = {
            submit: vi.fn(),
            cancel: vi.fn(),
            dropHost: vi.fn(),
            dropHostRoot: vi.fn(),
            acquireCommitLease: vi.fn(() => vi.fn()),
        };
        const { provider, gitOps, webview } = await setupCommitPanelProvider(undefined, {
            coordinator,
        });
        const snapshot = [{ path: "destination.ts", status: "M", staged: false }];
        gitOps.getStatus.mockResolvedValue(snapshot);
        await webview.send({
            type: "generateCommitMessage",
            repositoryRoot: "/repo",
            requestId: "amend-unborn",
            paths: ["destination.ts"],
            amend: true,
        });
        const request = coordinator.submit.mock.calls[0]?.[0] as {
            validate(control: { isActive(): boolean }): Promise<unknown>;
        };
        gitOps.hasAnyCommits.mockResolvedValue(false);
        await expect(request.validate({ isActive: () => true })).resolves.toBeUndefined();

        gitOps.hasAnyCommits.mockResolvedValue(true);
        await expect(request.validate({ isActive: () => true })).resolves.toEqual({
            paths: ["destination.ts"],
            amend: true,
            validatedStatusSnapshot: snapshot,
        });
        provider.dispose();
    });

    it("registers a docked request before deferred status so an exact cancel cannot restart it", async () => {
        const { CommitMessageGenerationCoordinator } =
            await import("../../../src/ai/commitMessageGenerationCoordinator");
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const gitOps = makeGitOpsMock();
        const status =
            Promise.withResolvers<Array<{ path: string; status: string; staged: boolean }>>();
        const prepare = vi.fn();
        const resolveRoot = vi.fn(() => ({
            workspaceFolder: { uri: { fsPath: "/workspace" } } as never,
            gitOps: gitOps as never,
            watchWholeIndexOperation: () => ({ dispose: vi.fn() }),
        }));
        const coordinator = new CommitMessageGenerationCoordinator({
            resolveRoot,
            prepare,
        });
        const provider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            createMemento() as unknown as object,
            undefined,
            undefined,
            true,
            coordinator,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        await webview.send({ type: "ready" });
        await vi.waitFor(() => expect(gitOps.getStatus).toHaveBeenCalled());
        postMessageSpy.mockClear();
        gitOps.getStatus.mockClear();
        gitOps.getStatus.mockReturnValueOnce(status.promise);

        await webview.send({
            type: "generateCommitMessage",
            repositoryRoot: "/repo",
            requestId: "cancel-during-status",
            paths: ["src/a.ts"],
            amend: false,
        });
        await flushMicrotasks();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(resolveRoot).toHaveBeenCalledWith("/repo");
        await vi.waitFor(() => {
            expect(gitOps.getStatus).toHaveBeenCalledWith({ withStats: false });
        });
        await webview.send({
            type: "cancelCommitMessageGeneration",
            repositoryRoot: "/repo",
            requestId: "cancel-during-status",
        });
        status.resolve([{ path: "src/a.ts", status: "M", staged: false }]);
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "commitMessageGeneration",
            repositoryRoot: "/repo",
            requestId: "cancel-during-status",
            kind: "cancelled",
        });
        expect(gitOps.getStatus).toHaveBeenCalledTimes(1);
        expect(gitOps.getDiffForPaths).not.toHaveBeenCalled();
        expect(prepare).not.toHaveBeenCalled();
        provider.dispose();
    });

    it("CommitPanelViewProvider rejects synchronous invalid generation boundaries without superseding a valid submission", async () => {
        const coordinator = {
            submit: vi.fn(),
            cancel: vi.fn(),
            dropHost: vi.fn(),
            dropHostRoot: vi.fn(),
            acquireCommitLease: vi.fn(() => vi.fn()),
        };
        const { provider, gitOps, webview } = await setupCommitPanelProvider(undefined, {
            coordinator,
        });
        await flushMicrotasks();
        gitOps.getStatus.mockClear();
        postMessageSpy.mockClear();

        await webview.send({
            type: "generateCommitMessage",
            repositoryRoot: "/repo",
            requestId: "valid-current",
            paths: ["destination.ts"],
            amend: false,
        });
        await webview.send({
            type: "generateCommitMessage",
            repositoryRoot: "/missing",
            requestId: "unknown-root",
            paths: ["destination.ts"],
            amend: false,
        });
        await webview.send({
            type: "generateCommitMessage",
            repositoryRoot: "/repo",
            requestId: "bad-amend",
            paths: ["destination.ts"],
            amend: "false",
        });
        await webview.send({
            type: "generateCommitMessage",
            repositoryRoot: "/repo",
            requestId: "bad-paths",
            paths: [42],
            amend: false,
        });

        expect(coordinator.submit).toHaveBeenCalledTimes(1);
        expect(gitOps.getStatus).not.toHaveBeenCalled();
        expect(
            postMessageSpy.mock.calls
                .map(([message]) => message)
                .filter(
                    (
                        message,
                    ): message is {
                        type: "commitMessageGeneration";
                        requestId: string;
                        kind: string;
                        errorKind: string;
                    } =>
                        typeof message === "object" &&
                        message !== null &&
                        "type" in message &&
                        message.type === "commitMessageGeneration",
                ),
        ).toEqual(
            ["unknown-root", "bad-amend", "bad-paths"].map((requestId) => ({
                type: "commitMessageGeneration",
                repositoryRoot: requestId === "unknown-root" ? "/missing" : "/repo",
                requestId,
                kind: "error",
                errorKind: "invalidRequest",
            })),
        );
        provider.dispose();
    });

    it("CommitPanelViewProvider fails closed with a correlated error when no coordinator is injected", async () => {
        const { provider, webview } = await setupCommitPanelProvider();
        postMessageSpy.mockClear();

        await webview.send({
            type: "generateCommitMessage",
            repositoryRoot: "/repo",
            requestId: "no-coordinator",
            paths: ["src/a.ts"],
            amend: false,
        });

        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "commitMessageGeneration",
            repositoryRoot: "/repo",
            requestId: "no-coordinator",
            kind: "error",
            errorKind: "invalidRequest",
        });
        provider.dispose();
    });

    it("CommitPanelViewProvider cancels exact requests and drops only retired roots", async () => {
        const coordinator = {
            submit: vi.fn(),
            cancel: vi.fn(),
            dropHost: vi.fn(),
            dropHostRoot: vi.fn(),
            acquireCommitLease: vi.fn(() => vi.fn()),
        };
        const { provider, webview } = await setupCommitPanelProvider(undefined, { coordinator });

        await webview.send({
            type: "cancelCommitMessageGeneration",
            repositoryRoot: "/repo",
            requestId: "cancel-me",
        });
        expect(coordinator.cancel).toHaveBeenCalledWith(
            expect.objectContaining({ repositoryRoot: "/repo", requestId: "cancel-me" }),
        );

        provider.setRepositories(
            [
                { root: "/repo-a", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo-a",
        );
        coordinator.dropHostRoot.mockClear();
        provider.setRepositoryRootUri({ fsPath: "/repo-b", path: "/repo-b" } as never);
        expect(coordinator.dropHostRoot).toHaveBeenCalledTimes(1);
        expect(coordinator.dropHostRoot).toHaveBeenCalledWith(expect.any(Object), "/repo-a");

        coordinator.dropHostRoot.mockClear();
        provider.setRepositories([{ root: "/repo-b", label: "Repo B" }], "/repo-b");
        expect(coordinator.dropHostRoot).toHaveBeenCalledTimes(1);
        expect(coordinator.dropHostRoot).toHaveBeenCalledWith(expect.any(Object), "/repo-a");

        provider.dispose();
        expect(coordinator.dropHost).toHaveBeenCalledTimes(1);
    });

    it("CommitPanelViewProvider releases the root generation lease after selected commits succeed or fail", async () => {
        const release = vi.fn();
        const coordinator = {
            submit: vi.fn(),
            cancel: vi.fn(),
            dropHost: vi.fn(),
            dropHostRoot: vi.fn(),
            acquireCommitLease: vi.fn(() => release),
        };
        const { provider, gitOps, webview } = await setupCommitPanelProvider(undefined, {
            coordinator,
        });
        gitOps.commit.mockImplementationOnce(async () => {
            expect(coordinator.acquireCommitLease).toHaveBeenCalledWith("/repo");
            throw new Error("commit failed");
        });

        await webview.send({
            type: "commitSelected",
            repositoryRoot: "/repo",
            message: "feat: fail",
            amend: false,
            push: false,
            paths: ["src/a.ts"],
        });
        await webview.send({
            type: "commitSelected",
            repositoryRoot: "/repo",
            message: "feat: pass",
            amend: false,
            push: false,
            paths: ["src/a.ts"],
        });

        expect(coordinator.acquireCommitLease).toHaveBeenCalledTimes(2);
        expect(release).toHaveBeenCalledTimes(2);
        provider.dispose();
    });

    it("CommitPanelViewProvider includes fresh repository predicates in every full and cached update", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        const testProvider = provider as unknown as {
            runtimes: Map<string, unknown>;
            postWorkingTreeSnapshot(runtime: unknown): Promise<void>;
            refreshRepositoryData(runtime: unknown, silent: boolean): Promise<void>;
        };
        const runtime = testProvider.runtimes.get("/repo");
        postMessageSpy.mockClear();
        gitOps.getActiveOperation.mockResolvedValueOnce("none");
        gitOps.hasAnyCommits.mockResolvedValueOnce(false);
        await testProvider.postWorkingTreeSnapshot(runtime);
        gitOps.getActiveOperation.mockResolvedValueOnce("merge");
        gitOps.hasAnyCommits.mockResolvedValueOnce(true);
        gitOps.getBranches.mockResolvedValueOnce([
            {
                name: "HEAD",
                hash: "abc1234",
                isRemote: false,
                isCurrent: true,
                upstream: "",
                ahead: 0,
                behind: 0,
            },
        ]);
        await testProvider.refreshRepositoryData(runtime, true);
        await webview.send({ type: "stashSelect", index: 0 });

        const updates = postMessageSpy.mock.calls
            .map(([message]) => message)
            .filter(
                (message): message is { type: "update"; wholeIndexOperationInProgress: boolean } =>
                    typeof message === "object" &&
                    message !== null &&
                    "type" in message &&
                    message.type === "update",
            );
        expect(updates).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ wholeIndexOperationInProgress: false }),
                expect.objectContaining({ wholeIndexOperationInProgress: true }),
                expect.objectContaining({ hasCommits: false }),
                expect.objectContaining({ hasCommits: true, currentBranchName: "HEAD" }),
            ]),
        );
        expect(updates).not.toHaveLength(0);
        expect(
            updates.every((update) => typeof update.wholeIndexOperationInProgress === "boolean"),
        ).toBe(true);
        expect(updates.every((update) => typeof update.hasCommits === "boolean")).toBe(true);
        provider.dispose();
    });

    it("CommitPanelViewProvider keeps a rebase fenced when its state vanishes mid-snapshot", async () => {
        // The kind probe and the ownership probe are separate filesystem reads, so a rebase that
        // finishes between them leaves no rebase directory to classify. Reporting "none" there
        // would also drop any merge the kind probe saw underneath it and unfence the commit path,
        // so the snapshot keeps the operation and reports the uncorrelated control scope instead.
        const { provider, gitOps } = await setupCommitPanelProvider();
        const testProvider = provider as unknown as {
            runtimes: Map<string, unknown>;
            postWorkingTreeSnapshot(runtime: unknown): Promise<void>;
        };
        postMessageSpy.mockClear();
        gitOps.getActiveOperation.mockResolvedValueOnce("rebase");

        await testProvider.postWorkingTreeSnapshot(testProvider.runtimes.get("/repo"));

        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "update",
                activeOperation: "rebase",
                rebaseControl: "unowned",
                wholeIndexOperationInProgress: true,
            }),
        );
        provider.dispose();
    });

    it("commit-message generation notifications offer only the documented actions in order", async () => {
        const { showCommitMessageGenerationNotification } =
            await import("../../../src/ai/commitMessageGenerationNotifications");
        showErrorMessage.mockReset();
        openExternal.mockReset();
        githubSessionGet.mockReset();
        showErrorMessage.mockResolvedValue(undefined);
        showErrorMessage.mockResolvedValueOnce("Install Copilot");
        await showCommitMessageGenerationNotification("copilotUnavailable");
        expect(showErrorMessage).toHaveBeenLastCalledWith(
            "GitHub Copilot is unavailable for commit-message generation.",
            "Install Copilot",
            "Sign In",
        );
        expect(openExternal).toHaveBeenCalledWith(
            expect.objectContaining({
                scheme: "https",
                fsPath: "https://marketplace.visualstudio.com/items?itemName=GitHub.copilot",
            }),
        );

        showErrorMessage.mockResolvedValueOnce(undefined);
        await showCommitMessageGenerationNotification("notFound");
        expect(showErrorMessage).toHaveBeenLastCalledWith(
            "GitHub Copilot is unavailable for commit-message generation.",
            "Install Copilot",
            "Sign In",
        );
        expect(openExternal).toHaveBeenCalledTimes(1);
        expect(githubSessionGet).not.toHaveBeenCalled();

        showErrorMessage.mockResolvedValueOnce("Sign In");
        await showCommitMessageGenerationNotification("noPermissions");
        expect(showErrorMessage).toHaveBeenLastCalledWith(
            "GitHub Copilot permission is required for commit-message generation.",
            "Sign In",
        );
        expect(openExternal).toHaveBeenCalledTimes(1);
        expect(githubSessionGet).toHaveBeenCalledWith("github", ["user:email"], {
            createIfNone: true,
        });

        await showCommitMessageGenerationNotification("blocked");
        expect(showInformationMessage).toHaveBeenCalledWith(
            "GitHub Copilot blocked commit-message generation.",
        );
        const errorCallCount = showErrorMessage.mock.calls.length;
        const informationCallCount = showInformationMessage.mock.calls.length;
        await showCommitMessageGenerationNotification("unknown");
        expect(showErrorMessage).toHaveBeenCalledTimes(errorCallCount);
        expect(showInformationMessage).toHaveBeenCalledTimes(informationCallCount);
    });

    it("contains rejected notification remediation actions at the docked host boundary", async () => {
        const { provider } = await setupCommitPanelProvider();
        const notificationHost = provider as unknown as {
            commitMessageGenerationHost: { emit(event: unknown): void };
        };
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        showErrorMessage.mockReset();
        showErrorMessage.mockResolvedValue("Install Copilot");
        openExternal.mockRejectedValueOnce(new Error("marketplace unavailable"));

        notificationHost.commitMessageGenerationHost.emit({
            repositoryRoot: "/repo",
            requestId: "install-rejected",
            kind: "error",
            errorKind: "copilotUnavailable",
        });
        await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
        expect(log).toHaveBeenCalledWith(
            "[IntelliGit] Commit-message generation notification failed:",
            expect.any(Error),
        );

        log.mockClear();
        showErrorMessage.mockResolvedValueOnce("Sign In");
        githubSessionGet.mockRejectedValueOnce(new Error("sign-in unavailable"));
        notificationHost.commitMessageGenerationHost.emit({
            repositoryRoot: "/repo",
            requestId: "sign-in-rejected",
            kind: "error",
            errorKind: "noPermissions",
        });
        await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
        provider.dispose();
    });

    it("starts shelf recovery before initial snapshots without blocking activation", async () => {
        const repositoryRoot = await mkdtemp(path.join(tmpdir(), "intelligit-shelf-repository-"));
        await mkdir(path.join(repositoryRoot, ".git"));
        const globalStoragePath = await mkdtemp(path.join(tmpdir(), "intelligit-shelf-storage-"));
        const { ShelfService } = await import("../../../src/services/shelfService");
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        const resumePendingRecovery = vi
            .spyOn(ShelfService.prototype, "resumePendingRecovery")
            .mockRejectedValueOnce(new Error("resume failed"));
        // Activation deliberately does not await the initial snapshots -- that is the behaviour under
        // test -- so the panel's catalog read is still in flight when this test body returns. Left
        // real it takes the shelf store lock, which creates `shelves/<repo>/.store-lock` under the
        // temp storage root moments AFTER cleanup has begun, and the final rmdir fails ENOTEMPTY.
        // The catalog is an unrelated collaborator here: the assertions below are about recovery
        // being started and its failure surfacing, so stubbing it removes the writer rather than
        // racing it.
        const listShelves = vi.spyOn(ShelfService.prototype, "listShelves").mockResolvedValue({
            shelfIds: [],
            corruptShelfIds: [],
            catalogGeneration: 0,
            shelves: [],
        });
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    globalStorageUri: vscodeMock.Uri.file(globalStoragePath),
                    subscriptions: [],
                    workspaceState: createMemento(),
                    secrets: {},
                } as never,
                [{ root: repositoryRoot, label: "Shelf repository" }],
            );

            expect(resumePendingRecovery).toHaveBeenCalledOnce();
            await flushMicrotasks();
            expect(showErrorMessage).toHaveBeenCalledWith("resume failed");
            // Not a synchronisation barrier: the stub above resolves without touching disk, so no
            // catalog read is left in flight to wait out. This is a tripwire on the stub's
            // relevance -- if activation ever reaches the catalog by some route this spy no longer
            // intercepts, the stub stops removing the writer, and this line times out red rather
            // than letting a real `.store-lock` write race the cleanup below unobserved.
            await vi.waitFor(() => expect(listShelves).toHaveBeenCalled());
        } finally {
            resumePendingRecovery.mockRestore();
            listShelves.mockRestore();
            consoleError.mockRestore();
            await removeScratchDirectories(repositoryRoot, globalStoragePath);
        }
    });

    it.each([true, false])(
        "refreshes the commit panels after startup recovery only when it upgraded the shelves (upgraded=%s)",
        async (upgraded) => {
            const repositoryRoot = await mkdtemp(
                path.join(tmpdir(), "intelligit-shelf-repository-"),
            );
            await mkdir(path.join(repositoryRoot, ".git"));
            const globalStoragePath = await mkdtemp(
                path.join(tmpdir(), "intelligit-shelf-storage-"),
            );
            const { ShelfService } = await import("../../../src/services/shelfService");
            const { activateRepositoryMode } =
                await import("../../../src/activation/repositoryMode");
            let finishRecovery!: () => void;
            const resumePendingRecovery = vi
                .spyOn(ShelfService.prototype, "resumePendingRecovery")
                .mockImplementationOnce(
                    () =>
                        new Promise((resolve) => {
                            finishRecovery = () =>
                                resolve({ rolledBackIds: [], retainedIds: [], upgraded });
                        }),
                );
            // Both stubs keep real store-lock writes from racing the scratch cleanup, as above.
            const cleanUp = vi
                .spyOn(ShelfService.prototype, "cleanUpExpiredGhosts")
                .mockResolvedValue({ status: "ok" } as never);
            const listShelves = vi.spyOn(ShelfService.prototype, "listShelves").mockResolvedValue({
                shelfIds: [],
                corruptShelfIds: [],
                catalogGeneration: 0,
                shelves: [],
            });
            const refreshes = () =>
                refreshServiceInstances.reduce(
                    (count, instance) => count + instance.refreshCommitPanels.mock.calls.length,
                    0,
                );
            try {
                await activateRepositoryMode(
                    {
                        extensionUri: vscodeMock.Uri.file("/ext"),
                        globalStorageUri: vscodeMock.Uri.file(globalStoragePath),
                        subscriptions: [],
                        workspaceState: createMemento(),
                        secrets: {},
                    } as never,
                    [{ root: repositoryRoot, label: "Shelf repository" }],
                );
                await flushMicrotasks();
                const before = refreshes();
                finishRecovery();
                await vi.waitFor(() => expect(cleanUp).toHaveBeenCalled());
                await flushMicrotasks();
                expect(refreshes() - before).toBe(upgraded ? 1 : 0);
                await vi.waitFor(() => expect(listShelves).toHaveBeenCalled());
            } finally {
                resumePendingRecovery.mockRestore();
                cleanUp.mockRestore();
                listShelves.mockRestore();
                await removeScratchDirectories(repositoryRoot, globalStoragePath);
            }
        },
    );

    it("activates every repository when one repository's changelist metadata fails to connect", async () => {
        const failingRoot = await mkdtemp(path.join(tmpdir(), "intelligit-shelf-repository-"));
        const healthyRoot = await mkdtemp(path.join(tmpdir(), "intelligit-shelf-repository-"));
        await mkdir(path.join(failingRoot, ".git"));
        await mkdir(path.join(healthyRoot, ".git"));
        const globalStoragePath = await mkdtemp(path.join(tmpdir(), "intelligit-shelf-storage-"));
        const { ShelfService } = await import("../../../src/services/shelfService");
        const { ChangelistStore: CurrentStore } =
            await import("../../../src/changes/changelistStore");
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        const connect = vi
            .spyOn(CurrentStore.prototype, "connect")
            .mockImplementation(async (root: string) => {
                if (root === failingRoot) throw new Error("conflicting changelist metadata");
            });
        // Both shelf services start recovery; stubbing it and the catalog keeps real store-lock
        // writes from racing the scratch cleanup, as in the recovery cases above.
        const resumePendingRecovery = vi
            .spyOn(ShelfService.prototype, "resumePendingRecovery")
            .mockResolvedValue({ rolledBackIds: [], retainedIds: [], upgraded: false } as never);
        const cleanUp = vi
            .spyOn(ShelfService.prototype, "cleanUpExpiredGhosts")
            .mockResolvedValue({ status: "ok" } as never);
        const listShelves = vi.spyOn(ShelfService.prototype, "listShelves").mockResolvedValue({
            shelfIds: [],
            corruptShelfIds: [],
            catalogGeneration: 0,
            shelves: [],
        });
        const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    globalStorageUri: vscodeMock.Uri.file(globalStoragePath),
                    subscriptions: [],
                    workspaceState: createMemento(),
                    secrets: {},
                } as never,
                [
                    { root: failingRoot, label: "Failing repository" },
                    { root: healthyRoot, label: "Healthy repository" },
                ],
            );

            expect(connect).toHaveBeenCalledTimes(2);
            expect(
                vscodeMock.window.registerWebviewViewProvider.mock.calls.some(
                    ([viewType]) => viewType === "intelligit.commitPanel",
                ),
                "the Changes view must still register",
            ).toBe(true);
            expect(registeredCommands.has("intelligit.fileSaveToShelf")).toBe(true);
            expect(resumePendingRecovery, "both repositories keep a shelf service").toBeCalledTimes(
                2,
            );
            expect(
                consoleWarn.mock.calls.some(
                    ([line]) =>
                        typeof line === "string" &&
                        line.includes(failingRoot) &&
                        line.includes("conflicting changelist metadata"),
                ),
                "the warning names the repository and keeps the error message",
            ).toBe(true);
            await vi.waitFor(() => expect(cleanUp).toHaveBeenCalledTimes(2));
            await vi.waitFor(() => expect(listShelves).toHaveBeenCalled());
        } finally {
            connect.mockRestore();
            resumePendingRecovery.mockRestore();
            cleanUp.mockRestore();
            listShelves.mockRestore();
            consoleWarn.mockRestore();
            await removeScratchDirectories(failingRoot, healthyRoot, globalStoragePath);
        }
    });

    it("graph active repository follows the active editor without mutating commit accordion expansion", async () => {
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        const repoA = "/workspace";
        const repoB = "/workspace/packages/app";
        const captured: {
            commitGraph?: {
                clearCommitDetail: () => void;
                refresh: () => Promise<void>;
                setRepositoryLabel: (label: string) => void;
            };
            sidebarGraph?: {
                clearCommitDetail: () => void;
                refresh: () => Promise<void>;
                setRepositoryLabel: (label: string) => void;
            };
            commitPanel?: {
                activeRepositoryRoot: string | null;
                expandedRepositoryRoots: Set<string>;
                repositories: Array<{ root: string; label: string }>;
                runtimes: Map<string, unknown>;
                setRepositoryLabel: (label: string) => void;
                setRepositoryRootUri: (uri: { fsPath: string }) => void;
            };
        } = {};
        const context = {
            extensionUri: vscodeMock.Uri.file("/ext"),
            subscriptions: [],
            workspaceState: createMemento(),
            secrets: {},
        };

        await activateRepositoryMode(
            context as never,
            [
                { root: repoA, label: "workspace" },
                { root: repoB, label: "app" },
            ],
            {
                commitGraph: {
                    setProvider: (provider: unknown) => (captured.commitGraph = provider as never),
                },
                sidebarGraph: {
                    setProvider: (provider: unknown) => (captured.sidebarGraph = provider as never),
                },
                commitPanel: {
                    setProvider: (provider: unknown) => (captured.commitPanel = provider as never),
                },
            } as never,
        );
        expect(activeTextEditorListeners).toHaveLength(1);
        expect(registeredCommands.has("intelligit.sidebarRepositoryIndicator")).toBe(true);
        expect(registeredCommands.has("intelligit.sidebarRepositoryIndicator.color")).toBe(true);
        expect(
            await registeredCommands.get("intelligit.sidebarRepositoryIndicator")!(),
        ).toBeUndefined();
        expect(
            await registeredCommands.get("intelligit.sidebarRepositoryIndicator.color")!(),
        ).toBeUndefined();
        expect(executeCommand).toHaveBeenCalledWith(
            "setContext",
            "intelligit.hasMultipleRepositories",
            true,
        );
        expect(captured.commitPanel!.repositories).toEqual([
            { root: repoA, label: "workspace" },
            { root: repoB, label: "app" },
        ]);
        expect(captured.commitPanel!.activeRepositoryRoot).toBe(repoA);
        expect(captured.commitPanel!.runtimes.has(repoA)).toBe(true);
        expect(captured.commitPanel!.runtimes.has(repoB)).toBe(true);

        const commitGraphLabelSpy = vi.spyOn(captured.commitGraph!, "setRepositoryLabel");
        const sidebarGraphLabelSpy = vi.spyOn(captured.sidebarGraph!, "setRepositoryLabel");
        const commitGraphClearSpy = vi.spyOn(captured.commitGraph!, "clearCommitDetail");
        const sidebarGraphClearSpy = vi.spyOn(captured.sidebarGraph!, "clearCommitDetail");
        const commitGraphRefreshSpy = vi.spyOn(captured.commitGraph!, "refresh");
        const sidebarGraphRefreshSpy = vi.spyOn(captured.sidebarGraph!, "refresh");
        const commitPanelRootSpy = vi.spyOn(captured.commitPanel!, "setRepositoryRootUri");
        const commitPanelLabelSpy = vi.spyOn(captured.commitPanel!, "setRepositoryLabel");
        captured.commitPanel!.expandedRepositoryRoots.add(repoA);
        gitExecutorSetRoot.mockClear();

        const fireActiveEditor = async (uri: unknown): Promise<void> => {
            activeTextEditorListeners.forEach((listener) => listener({ document: { uri } }));
            for (let index = 0; index < 5; index += 1) {
                await flushMicrotasks();
            }
        };

        await fireActiveEditor({ scheme: "untitled", fsPath: `${repoB}/src/file.ts` });
        await fireActiveEditor(vscodeMock.Uri.file("/other/src/file.ts"));

        expect(gitExecutorSetRoot).not.toHaveBeenCalledWith(repoB);
        expect(commitGraphClearSpy).not.toHaveBeenCalled();
        expect(sidebarGraphClearSpy).not.toHaveBeenCalled();
        expect(commitPanelRootSpy).not.toHaveBeenCalled();

        await fireActiveEditor(vscodeMock.Uri.file(`${repoB}/src/file.ts`));

        expect(gitExecutorSetRoot).toHaveBeenCalledWith(repoB);
        expect(commitGraphLabelSpy).toHaveBeenCalledWith("app");
        expect(sidebarGraphLabelSpy).toHaveBeenCalledWith("app");
        expect(commitGraphClearSpy).toHaveBeenCalled();
        expect(sidebarGraphClearSpy).toHaveBeenCalled();
        expect(commitGraphRefreshSpy).toHaveBeenCalled();
        expect(sidebarGraphRefreshSpy).toHaveBeenCalled();
        expect(commitPanelRootSpy).toHaveBeenCalledWith(expect.objectContaining({ fsPath: repoB }));
        expect(commitPanelLabelSpy).toHaveBeenCalledWith("app");
        expect(captured.commitPanel!.activeRepositoryRoot).toBe(repoB);
        expect(captured.commitPanel!.expandedRepositoryRoots.has(repoA)).toBe(true);
        expect(captured.commitPanel!.runtimes.has(repoA)).toBe(true);
        expect(captured.commitPanel!.runtimes.has(repoB)).toBe(true);
    });

    it("switching the active repository clears the CI annotations at once", async () => {
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        const { CiDiagnostics } = await import("../../../src/services/commitChecks/ciDiagnostics");
        const clear = vi.spyOn(CiDiagnostics.prototype, "clear");
        const repoA = "/workspace";
        const repoB = "/workspace/packages/app";
        try {
            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState: createMemento(),
                    secrets: {},
                } as never,
                [
                    { root: repoA, label: "workspace" },
                    { root: repoB, label: "app" },
                ],
                {
                    commitGraph: { setProvider: () => undefined },
                    sidebarGraph: { setProvider: () => undefined },
                    commitPanel: { setProvider: () => undefined },
                } as never,
            );
            clear.mockClear();
            const fireActiveEditor = async (uri: unknown): Promise<void> => {
                activeTextEditorListeners.forEach((listener) => listener({ document: { uri } }));
                for (let index = 0; index < 5; index += 1) {
                    await flushMicrotasks();
                }
            };

            await fireActiveEditor(vscodeMock.Uri.file(`${repoA}/src/file.ts`));
            expect(
                clear,
                "staying in the same repository keeps the annotations",
            ).not.toHaveBeenCalled();
            await fireActiveEditor(vscodeMock.Uri.file(`${repoB}/src/file.ts`));
            expect(
                clear,
                "a repository switch must clear the old repository's Problems entries",
            ).toHaveBeenCalled();
        } finally {
            clear.mockRestore();
        }
    });

    it("clears the multi-repository context for single-repository activation", async () => {
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");

        await activateRepositoryMode(
            {
                extensionUri: vscodeMock.Uri.file("/ext"),
                subscriptions: [],
                workspaceState: createMemento(),
                secrets: {},
            } as never,
            [{ root: "/workspace", label: "workspace" }],
        );

        expect(executeCommand).toHaveBeenCalledWith(
            "setContext",
            "intelligit.hasMultipleRepositories",
            false,
        );
    });

    it("resets non-GitHub cooldowns through badge refresh while retaining GitHub session refresh", async () => {
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        useRealGitHubCommitChecks.value = true;
        await activateRepositoryMode(
            {
                extensionUri: vscodeMock.Uri.file("/ext"),
                subscriptions: [],
                workspaceState: createMemento(),
                secrets: {},
            } as never,
            [{ root: "/workspace", label: "workspace" }],
        );

        const registry = requestGateRegistryInstances[0];
        expect(registry).toBeDefined();
        const gitlabUrl = "https://gitlab.example.test/api/v4/projects/1/statuses/main";
        registry.observeResponse("gitlab", {
            url: gitlabUrl,
            statusCode: 200,
            headers: {
                "ratelimit-limit": "1000",
                "ratelimit-remaining": "100",
                "ratelimit-reset": String(Math.ceil((Date.now() + 60_000) / 1000)),
            },
        });
        const task = vi.fn(async () => "ok");
        await expect(registry.run("gitlab", gitlabUrl, task)).rejects.toMatchObject({
            statusCode: 429,
        });
        expect(task).not.toHaveBeenCalled();

        await registeredCommands.get("intelligit.commitChecks.refreshBadges")!();
        expect(registry.reset).toHaveBeenCalledTimes(1);
        await expect(registry.run("gitlab", gitlabUrl, task)).resolves.toBe("ok");

        authSessionListeners[0]({ provider: { id: "gitlab" } });
        await flushMicrotasks();
        expect(registry.reset).toHaveBeenCalledTimes(1);

        authSessionListeners[0]({ provider: { id: "github" } });
        await flushMicrotasks();
        expect(registry.reset).toHaveBeenCalledTimes(2);
    });

    it("ignores delayed GitLab rate metadata and errors after credential badge refresh", async () => {
        let graph:
            | {
                  clearChecksCache: () => void;
                  dispose: () => void;
                  resolveWebviewView: (view: object, context: object, token: object) => void;
              }
            | undefined;
        try {
            const { activateRepositoryMode } =
                await import("../../../src/activation/repositoryMode");
            const { HttpError } = await import("../../../src/services/commitChecks/http");
            const root = "/workspace";
            const firstHash = "a".repeat(40);
            const secondHash = "b".repeat(40);
            let firstResponse:
                | ((metadata: {
                      url: string;
                      statusCode: number;
                      headers: Record<string, string>;
                  }) => void)
                | undefined;
            let rejectFirstRequest: ((reason?: unknown) => void) | undefined;
            let markFirstRequestStarted: (() => void) | undefined;
            let requestsStarted = 0;
            const requestedUrls: string[] = [];
            const firstRequestStarted = new Promise<void>((resolve) => {
                markFirstRequestStarted = resolve;
            });
            useRealGitHubCommitChecks.value = true;
            commitChecksConfiguration.hostMap = { "gitlab-stale.example": "gitlab" };
            gitRemoteUrlByRoot.set(root, "https://gitlab-stale.example/group/repo.git");
            gitLogByRoot.set(
                root,
                [firstHash, secondHash].map((hash) => ({
                    hash,
                    shortHash: hash.slice(0, 7),
                    message: `commit ${hash}`,
                    author: "Mahesh",
                    email: "m@example.com",
                    date: "2026-07-10T00:00:00Z",
                    parentHashes: [],
                    refs: [],
                })),
            );
            createHttpGetJsonSpy.mockImplementation(
                (
                    onResponse: (metadata: {
                        url: string;
                        statusCode: number;
                        headers: Record<string, string>;
                    }) => void,
                ) =>
                    async (url: string) => {
                        requestsStarted += 1;
                        requestedUrls.push(url);
                        if (requestsStarted === 1) {
                            firstResponse = onResponse;
                            markFirstRequestStarted?.();
                            await new Promise<void>((_resolve, reject) => {
                                rejectFirstRequest = reject;
                            });
                            return [];
                        }
                        onResponse({ url, statusCode: 200, headers: {} });
                        return [];
                    },
            );

            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState: createMemento(),
                    globalState: createMemento(),
                    secrets: {
                        get: vi.fn(async () => "provider-token"),
                        store: vi.fn(async () => undefined),
                        delete: vi.fn(async () => undefined),
                    },
                } as never,
                [{ root, label: "workspace" }],
                {
                    commitGraph: {
                        setProvider: (provider: unknown) => (graph = provider as typeof graph),
                    },
                } as never,
            );
            const webview = createWebviewView();
            graph!.resolveWebviewView(webview.view, {}, {});
            await webview.send({ type: "ready" });

            const firstRequest = webview.send({
                type: "requestVisibleCommitChecks",
                hashes: [firstHash],
            });
            await firstRequestStarted;
            await registeredCommands.get("intelligit.commitChecks.refreshBadges")!();
            expect(requestsStarted).toBe(1);

            firstResponse?.({
                url: "https://gitlab-stale.example/api/v4/projects/group%2Frepo/repository/commits/statuses",
                statusCode: 200,
                headers: {
                    "ratelimit-limit": "1000",
                    "ratelimit-remaining": "100",
                    "ratelimit-reset": String(Math.ceil((Date.now() + 60_000) / 1000)),
                },
            });
            rejectFirstRequest?.(
                new HttpError(429, "HTTP 429: slow down", { "retry-after": "60" }),
            );
            await firstRequest;

            graph!.clearChecksCache();
            const before = requestedUrls.length;
            await webview.send({ type: "requestVisibleCommitChecks", hashes: [secondHash] });
            // No cooldown from the stale 429: the second commit's request still goes out.
            expect(requestedUrls.slice(before).some((url) => url.includes(secondHash))).toBe(true);
        } finally {
            graph?.dispose();
        }
    });

    it("a credential change tells every open Checks tab to drop its detail and ask again", async () => {
        let graph:
            | {
                  dispose: () => void;
                  resolveWebviewView: (view: object, context: object, token: object) => void;
              }
            | undefined;
        try {
            const { activateRepositoryMode } =
                await import("../../../src/activation/repositoryMode");
            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState: createMemento(),
                    globalState: createMemento(),
                    secrets: {},
                } as never,
                [{ root: "/workspace", label: "workspace" }],
                {
                    commitGraph: {
                        setProvider: (provider: unknown) => (graph = provider as typeof graph),
                    },
                } as never,
            );
            const commitInfo = vscodeMock.window.registerWebviewViewProvider.mock.calls.find(
                ([viewType]) => viewType === "intelligit.commitFiles",
            )?.[1] as {
                resolveWebviewView: (view: object, context: object, token: object) => void;
            };
            expect(commitInfo, "the Changed Files view provider").toBeDefined();
            const graphView = createWebviewView();
            const infoView = createWebviewView();
            const graphPosts = vi.fn(async () => true);
            const infoPosts = vi.fn(async () => true);
            (graphView.view.webview as { postMessage: unknown }).postMessage = graphPosts;
            (infoView.view.webview as { postMessage: unknown }).postMessage = infoPosts;
            graph!.resolveWebviewView(graphView.view, {}, {});
            commitInfo.resolveWebviewView(infoView.view, {}, {});
            await flushMicrotasks();
            graphPosts.mockClear();
            infoPosts.mockClear();

            await registeredCommands.get("intelligit.commitChecks.refreshBadges")!();

            const invalidated = { type: "commitCiDetailInvalidated" };
            expect(graphPosts, "the Git Log panel's Checks tab").toHaveBeenCalledWith(invalidated);
            expect(infoPosts, "the Changed Files view's Checks tab").toHaveBeenCalledWith(
                invalidated,
            );
        } finally {
            graph?.dispose();
        }
    });

    it("the Changed Files view's Checks tab receives each overflow-scan page the Git Log graph reads", async () => {
        const { setE2eControlChannelActive } = await import("../../../src/e2e/activationState");
        let graph:
            | {
                  dispose: () => void;
                  getCommitCiDetail: (...args: unknown[]) => Promise<CommitCiDetail | undefined>;
              }
            | undefined;
        try {
            const { activateRepositoryMode } =
                await import("../../../src/activation/repositoryMode");
            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState: createMemento(),
                    globalState: createMemento(),
                    secrets: {},
                } as never,
                [{ root: "/workspace", label: "workspace" }],
                {
                    commitGraph: {
                        setProvider: (provider: unknown) => (graph = provider as typeof graph),
                    },
                } as never,
            );
            const commitInfo = vscodeMock.window.registerWebviewViewProvider.mock.calls.find(
                ([viewType]) => viewType === "intelligit.commitFiles",
            )?.[1] as {
                resolveWebviewView: (view: object, context: object, token: object) => void;
            };
            const hash = "a".repeat(40);
            const page = await scanDetail(hash, "done");
            const getDetail = vi
                .spyOn(graph!, "getCommitCiDetail")
                .mockImplementation(async (...args) => {
                    (args[3] as ((detail: CommitCiDetail) => void) | undefined)?.(page);
                    return undefined;
                });
            const infoView = createWebviewView();
            const infoPosts = vi.fn(async () => true);
            (infoView.view.webview as { postMessage: unknown }).postMessage = infoPosts;
            commitInfo.resolveWebviewView(infoView.view, {}, {});
            await infoView.send({ type: "ready" });
            setE2eControlChannelActive(true);

            await infoView.send({
                type: "requestCommitCiDetail",
                requestId: 6,
                repoKey: "/workspace",
                hash,
            });
            expect(getDetail, "the Changed Files request reached the graph").toHaveBeenCalled();
            expect(
                infoPosts,
                "the scan page posted to the Changed Files view",
            ).toHaveBeenCalledWith({
                type: "commitCiDetail",
                requestId: 6,
                repoKey: "/workspace",
                hash,
                detail: page,
            });
        } finally {
            setE2eControlChannelActive(false);
            graph?.dispose();
        }
    });

    it("workspace folder changes refresh repository rows and fall back when the active repository disappears", async () => {
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        const repoA = "/workspace/app-a";
        const repoB = "/workspace/app-b";
        const context = {
            extensionUri: vscodeMock.Uri.file("/ext"),
            subscriptions: [] as unknown[],
            workspaceState: createMemento(),
            secrets: {},
        };
        const captured: {
            commitPanel?: {
                activeRepositoryRoot: string | null;
                repositories: Array<{ root: string; label: string }>;
                runtimes: Map<string, unknown>;
            };
        } = {};

        await activateRepositoryMode(
            context as never,
            [
                { root: repoA, label: "app-a" },
                { root: repoB, label: "app-b" },
            ],
            {
                commitPanel: {
                    setProvider: (provider: unknown) => (captured.commitPanel = provider as never),
                },
            } as never,
        );
        expect(workspaceFolderListeners).toHaveLength(1);
        expect(context.subscriptions).toContain(workspaceFolderDisposables[0]);
        expect(captured.commitPanel!.activeRepositoryRoot).toBe(repoA);
        gitExecutorSetRoot.mockClear();

        workspaceState.workspaceFolders = [{ uri: { fsPath: repoB, path: repoB } }];
        discoverGitRepositoriesSpy.mockResolvedValueOnce([{ root: repoB, label: "app-b" }]);
        await workspaceFolderListeners[0]();
        await flushMicrotasks();

        expect(discoverGitRepositoriesSpy).toHaveBeenCalledWith([repoB]);
        expect(gitExecutorSetRoot).toHaveBeenCalledWith(repoB);
        expect(executeCommand).toHaveBeenCalledWith(
            "setContext",
            "intelligit.hasMultipleRepositories",
            false,
        );
        expect(captured.commitPanel!.repositories).toEqual([{ root: repoB, label: "app-b" }]);
        expect(captured.commitPanel!.activeRepositoryRoot).toBe(repoB);
        expect(captured.commitPanel!.runtimes.has(repoA)).toBe(false);
        expect(captured.commitPanel!.runtimes.has(repoB)).toBe(true);
    });

    it("bumps the CI lifecycle generation when CI settings change or a repository closes", async () => {
        const { CiGenerations } = await import("../../../src/services/commitChecks/ciGenerations");
        const bumpLifecycle = vi.spyOn(CiGenerations.prototype, "bumpLifecycle");
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        const repoA = "/workspace/app-a";
        const repoB = "/workspace/app-b";
        const context = {
            extensionUri: vscodeMock.Uri.file("/ext"),
            subscriptions: [] as unknown[],
            workspaceState: createMemento(),
            secrets: {},
        };
        try {
            await activateRepositoryMode(
                context as never,
                [
                    { root: repoA, label: "app-a" },
                    { root: repoB, label: "app-b" },
                ],
                { commitPanel: { setProvider: vi.fn() } } as never,
            );
            const configListeners = (
                vscodeMock.workspace.onDidChangeConfiguration.mock.calls as unknown as [
                    (event: { affectsConfiguration(section: string): boolean }) => void,
                ][]
            ).map(([listener]) => listener);
            bumpLifecycle.mockClear();

            for (const listener of configListeners) {
                listener({ affectsConfiguration: (section) => section === "intelligit.shelf" });
            }
            expect(bumpLifecycle).not.toHaveBeenCalled();
            for (const listener of configListeners) {
                listener({
                    affectsConfiguration: (section) => section === "intelligit.commitChecks",
                });
            }
            expect(bumpLifecycle).toHaveBeenCalledTimes(1);

            bumpLifecycle.mockClear();
            discoverGitRepositoriesSpy.mockResolvedValueOnce([
                { root: repoA, label: "app-a" },
                { root: repoB, label: "app-b" },
            ]);
            await workspaceFolderListeners[0]();
            await flushMicrotasks();
            expect(bumpLifecycle).not.toHaveBeenCalled();

            workspaceState.workspaceFolders = [{ uri: { fsPath: repoB, path: repoB } }];
            discoverGitRepositoriesSpy.mockResolvedValueOnce([{ root: repoB, label: "app-b" }]);
            await workspaceFolderListeners[0]();
            await flushMicrotasks();
            expect(bumpLifecycle).toHaveBeenCalledTimes(1);
        } finally {
            bumpLifecycle.mockRestore();
        }
    });

    it("clears the snapshot and detail caches when CI settings change", async () => {
        const { CommitChecksService } = await import("../../../src/services/commitChecks/service");
        const { CommitCiDetailService } =
            await import("../../../src/services/commitChecks/detailService");
        const snapshotClear = vi.spyOn(CommitChecksService.prototype, "clear");
        const detailClear = vi.spyOn(CommitCiDetailService.prototype, "clear");
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        try {
            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState: createMemento(),
                    secrets: {},
                } as never,
                [{ root: "/workspace", label: "workspace" }],
            );
            const configListeners = (
                vscodeMock.workspace.onDidChangeConfiguration.mock.calls as unknown as [
                    (event: { affectsConfiguration(section: string): boolean }) => void,
                ][]
            ).map(([listener]) => listener);
            snapshotClear.mockClear();
            detailClear.mockClear();

            for (const listener of configListeners) {
                listener({ affectsConfiguration: (section) => section === "intelligit.shelf" });
            }
            expect(snapshotClear).not.toHaveBeenCalled();
            expect(detailClear).not.toHaveBeenCalled();
            for (const listener of configListeners) {
                listener({
                    affectsConfiguration: (section) => section === "intelligit.commitChecks",
                });
            }
            expect(snapshotClear).toHaveBeenCalledTimes(1);
            expect(detailClear).toHaveBeenCalledTimes(1);
        } finally {
            snapshotClear.mockRestore();
            detailClear.mockRestore();
        }
    });

    it("keeps the CI caches in workspaceState and deletes the old global payloads at activation", async () => {
        const { DEFAULT_STORAGE_KEY: SNAPSHOT_CACHE_KEY, clearGenerationKey } =
            await import("../../../src/services/commitChecks/persistentCache");
        const { DEFAULT_STORAGE_KEY: DETAIL_CACHE_KEY } =
            await import("../../../src/services/commitChecks/detailPersistentCache");
        const { STORE_KEY: USUAL_DURATIONS_KEY, EPOCH_KEY: USUAL_DURATIONS_EPOCH_KEY } =
            await import("../../../src/services/commitChecks/ciTiming");
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        const payloadKeys = [SNAPSHOT_CACHE_KEY, DETAIL_CACHE_KEY, USUAL_DURATIONS_KEY];
        const markerKeys = [
            clearGenerationKey(SNAPSHOT_CACHE_KEY),
            clearGenerationKey(DETAIL_CACHE_KEY),
            USUAL_DURATIONS_EPOCH_KEY,
        ];
        const ciKeys = [...payloadKeys, ...markerKeys];
        const workspace = createMemento();
        const global = createMemento(Object.fromEntries(ciKeys.map((key) => [key, "old"])));

        await activateRepositoryMode(
            {
                extensionUri: vscodeMock.Uri.file("/ext"),
                subscriptions: [],
                workspaceState: workspace,
                globalState: global,
                secrets: {},
            } as never,
            [{ root: "/workspace", label: "workspace" }],
        );
        // The cleanup deletes the three old payloads and leaves the three markers.
        await vi.waitFor(() => expect(global.get(USUAL_DURATIONS_KEY)).toBeUndefined());
        expect(global.get(SNAPSHOT_CACHE_KEY)).toBeUndefined();
        expect(global.get(DETAIL_CACHE_KEY)).toBeUndefined();
        for (const marker of markerKeys) expect(global.get(marker)).toBe("old");
        global.update.mockClear();

        const configListeners = (
            vscodeMock.workspace.onDidChangeConfiguration.mock.calls as unknown as [
                (event: { affectsConfiguration(section: string): boolean }) => void,
            ][]
        ).map(([listener]) => listener);
        for (const listener of configListeners) {
            listener({ affectsConfiguration: (section) => section === "intelligit.commitChecks" });
        }

        // Each store's clear writes its own marker in the workspace's store, one per assertion.
        await vi.waitFor(() =>
            expect(workspace.update).toHaveBeenCalledWith(
                clearGenerationKey(DETAIL_CACHE_KEY),
                expect.any(String),
            ),
        );
        expect(workspace.update).toHaveBeenCalledWith(
            clearGenerationKey(SNAPSHOT_CACHE_KEY),
            expect.any(String),
        );
        expect(workspace.update).toHaveBeenCalledWith(
            clearGenerationKey(DETAIL_CACHE_KEY),
            expect.any(String),
        );
        expect(workspace.update).toHaveBeenCalledWith(
            USUAL_DURATIONS_EPOCH_KEY,
            expect.any(String),
        );
        expect(
            global.update.mock.calls.filter(([key]) => ciKeys.includes(key)).map(([key]) => key),
        ).toEqual([]);
    });

    it("starts the old global payload cleanup before it builds the CI services", async () => {
        const { DEFAULT_STORAGE_KEY: SNAPSHOT_CACHE_KEY } =
            await import("../../../src/services/commitChecks/persistentCache");
        const { CiActionFenceStore } =
            await import("../../../src/services/commitChecks/ciActionFence");
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        const events: string[] = [];
        // The service constructors are the first callers of the fence store's onDidEnd.
        const serviceBuilt = vi
            .spyOn(CiActionFenceStore.prototype, "onDidEnd")
            .mockImplementation(() => {
                events.push("service built");
                return { dispose: () => undefined };
            });
        const global = createMemento({ [SNAPSHOT_CACHE_KEY]: "old" });
        global.get.mockImplementation((key: string) => {
            if (key === SNAPSHOT_CACHE_KEY) events.push("cleanup started");
            return key === SNAPSHOT_CACHE_KEY ? "old" : undefined;
        });
        try {
            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState: createMemento(),
                    globalState: global,
                    secrets: {},
                } as never,
                [{ root: "/workspace", label: "workspace" }],
            );
            expect(
                events.slice(0, 2),
                "the services were built before the old payload cleanup started",
            ).toEqual(["cleanup started", "service built"]);
        } finally {
            serviceBuilt.mockRestore();
        }
    });

    it.each([["snapshot"], ["detail"]] as const)(
        "keeps deactivate waiting for the %s cache clear a settings change started",
        async (store) => {
            const { DEFAULT_STORAGE_KEY: SNAPSHOT_CACHE_KEY, clearGenerationKey } =
                await import("../../../src/services/commitChecks/persistentCache");
            const { DEFAULT_STORAGE_KEY: DETAIL_CACHE_KEY } =
                await import("../../../src/services/commitChecks/detailPersistentCache");
            const { activateRepositoryMode } =
                await import("../../../src/activation/repositoryMode");
            const { deactivate } = await import("../../../src/extension");
            // The clear's first write is its generation marker; hold it back.
            const held = clearGenerationKey(
                store === "snapshot" ? SNAPSHOT_CACHE_KEY : DETAIL_CACHE_KEY,
            );
            const workspace = createMemento();
            const unheldUpdate = workspace.update.getMockImplementation()!;
            let release!: () => void;
            const gate = new Promise<void>((resolve) => (release = resolve));
            workspace.update.mockImplementation(async (key, value) => {
                if (key === held) await gate;
                return unheldUpdate(key, value);
            });

            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState: workspace,
                    globalState: createMemento(),
                    secrets: {},
                } as never,
                [{ root: "/workspace", label: "workspace" }],
            );
            const configListeners = (
                vscodeMock.workspace.onDidChangeConfiguration.mock.calls as unknown as [
                    (event: { affectsConfiguration(section: string): boolean }) => void,
                ][]
            ).map(([listener]) => listener);
            for (const listener of configListeners) {
                listener({
                    affectsConfiguration: (section) => section === "intelligit.commitChecks",
                });
            }
            await vi.waitFor(() =>
                expect(workspace.update).toHaveBeenCalledWith(held, expect.any(String)),
            );

            let settled = false;
            void deactivate().then(() => (settled = true));
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(
                settled,
                `deactivate stopped waiting while the ${store} clear was still writing`,
            ).toBe(false);
            release();
            await vi.waitFor(() => expect(settled, "deactivate never finished").toBe(true));
        },
    );

    it.each([["snapshot"], ["detail"]] as const)(
        "stops waiting for a %s cache clear that never settles and still drains the global queue",
        async (store) => {
            const { DEFAULT_STORAGE_KEY: SNAPSHOT_CACHE_KEY, clearGenerationKey } =
                await import("../../../src/services/commitChecks/persistentCache");
            const { DEFAULT_STORAGE_KEY: DETAIL_CACHE_KEY } =
                await import("../../../src/services/commitChecks/detailPersistentCache");
            const { activateRepositoryMode } =
                await import("../../../src/activation/repositoryMode");
            const { queueGlobalStateWrites } =
                await import("../../../src/activation/globalStateQueue");
            const { deactivate } = await import("../../../src/extension");
            const held = clearGenerationKey(
                store === "snapshot" ? SNAPSHOT_CACHE_KEY : DETAIL_CACHE_KEY,
            );
            const workspace = createMemento();
            const unheldUpdate = workspace.update.getMockImplementation()!;
            // The clear's first write never settles.
            workspace.update.mockImplementation((key, value) =>
                key === held ? new Promise<void>(() => undefined) : unheldUpdate(key, value),
            );
            // A global write that is still queued when deactivate runs.
            const realGlobal = createMemento();
            const unheldGlobalUpdate = realGlobal.update.getMockImplementation()!;
            let releaseGlobal!: () => void;
            const globalGate = new Promise<void>((resolve) => (releaseGlobal = resolve));
            realGlobal.update.mockImplementation(async (key, value) => {
                await globalGate;
                return unheldGlobalUpdate(key, value);
            });
            const { globalState } = queueGlobalStateWrites({ globalState: realGlobal } as never);
            void globalState.update("some.key", 1);

            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState: workspace,
                    globalState: createMemento(),
                    secrets: {},
                } as never,
                [{ root: "/workspace", label: "workspace" }],
            );
            const configListeners = (
                vscodeMock.workspace.onDidChangeConfiguration.mock.calls as unknown as [
                    (event: { affectsConfiguration(section: string): boolean }) => void,
                ][]
            ).map(([listener]) => listener);
            for (const listener of configListeners) {
                listener({
                    affectsConfiguration: (section) => section === "intelligit.commitChecks",
                });
            }
            await vi.waitFor(() =>
                expect(workspace.update).toHaveBeenCalledWith(held, expect.any(String)),
            );

            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            try {
                let settled = false;
                void deactivate().then(() => (settled = true));
                // VS Code gives deactivate 5 s, so the CI wait gives up at 2 s and leaves the
                // global queue the rest. A literal, not the source constant, so the value itself
                // is pinned. The bound's timer is the only fake timer pending.
                await vi.advanceTimersByTimeAsync(1_999);
                expect(vi.getTimerCount(), "the CI wait ended before 2 s").toBe(1);
                await vi.advanceTimersByTimeAsync(1);
                expect(vi.getTimerCount(), "the CI wait did not end at 2 s").toBe(0);
                expect(
                    settled,
                    "deactivate stopped waiting for the global queue after the CI wait ended",
                ).toBe(false);
                releaseGlobal();
                await vi.advanceTimersByTimeAsync(0);
                expect(
                    settled,
                    `deactivate still waited for the ${store} clear that never settles`,
                ).toBe(true);
            } finally {
                vi.useRealTimers();
                releaseGlobal();
            }
        },
    );

    it("registers the CI log document and clears the log store with the CI caches", async () => {
        const { CiLogMemoryStore } =
            await import("../../../src/services/commitChecks/ciLogMemoryStore");
        const logClear = vi.spyOn(CiLogMemoryStore.prototype, "clear");
        const logDispose = vi.spyOn(CiLogMemoryStore.prototype, "dispose");
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        const subscriptions: { dispose(): void }[] = [];
        try {
            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions,
                    workspaceState: createMemento(),
                    secrets: {},
                } as never,
                [{ root: "/workspace", label: "workspace" }],
            );
            expect(vscodeMock.workspace.registerTextDocumentContentProvider).toHaveBeenCalledWith(
                "intelligit-ci-log",
                expect.objectContaining({ provideTextDocumentContent: expect.any(Function) }),
            );
            const configListeners = (
                vscodeMock.workspace.onDidChangeConfiguration.mock.calls as unknown as [
                    (event: { affectsConfiguration(section: string): boolean }) => void,
                ][]
            ).map(([listener]) => listener);
            logClear.mockClear();

            for (const listener of configListeners) {
                listener({ affectsConfiguration: (section) => section === "intelligit.shelf" });
            }
            expect(logClear).not.toHaveBeenCalled();
            for (const listener of configListeners) {
                listener({
                    affectsConfiguration: (section) => section === "intelligit.commitChecks",
                });
            }
            expect(logClear).toHaveBeenCalledTimes(1);

            // A credential change (sign-in or sign-out) empties the store too.
            await registeredCommands.get("intelligit.commitChecks.refreshBadges")!();
            expect(logClear).toHaveBeenCalledTimes(2);

            for (const subscription of subscriptions) subscription.dispose();
            expect(logDispose).toHaveBeenCalledTimes(1);
        } finally {
            logClear.mockRestore();
            logDispose.mockRestore();
        }
    });

    it("the Changed Files view's log preview reads the seeded log through the window's store, cut at the provider's error marker", async () => {
        const { setE2eControlChannelActive } = await import("../../../src/e2e/activationState");
        const { E2E_CI_FIXTURE_KEY } = await import("../../../src/e2e/ciFixture");
        const { NO_CI_CAPABILITIES } = await import("../../../src/shared/ci/capabilities");
        const lines = Array.from({ length: 120 }, (_, index) => `step output ${index}`);
        lines[10] = "Test Files  1 failed (1)";
        lines[100] = "ERROR: Job failed: exit code 1";
        // GitLab: this file replaces the GitHub provider class with a stub.
        const workspaceState = createMemento({
            [E2E_CI_FIXTURE_KEY]: {
                detail: {
                    provider: "gitlab",
                    complete: true,
                    outcome: "failure",
                    runs: [
                        {
                            id: "5",
                            name: "CI",
                            state: "failure",
                            jobs: [
                                {
                                    id: "7",
                                    logicalId: "CI\0unit",
                                    name: "unit",
                                    checkName: "unit",
                                    state: "failure",
                                    steps: [],
                                },
                            ],
                            jobsCoverage: "full",
                        },
                    ],
                    runsCoverage: "full",
                    otherChecks: [],
                    otherChecksCoverage: "full",
                },
                capabilities: { ...NO_CI_CAPABILITIES, logs: true },
                logs: { "7": lines.join("\n") },
            },
        });
        try {
            const { activateRepositoryMode } =
                await import("../../../src/activation/repositoryMode");
            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState,
                    globalState: createMemento(),
                    secrets: {},
                } as never,
                [{ root: "/workspace", label: "workspace" }],
            );
            const commitInfo = vscodeMock.window.registerWebviewViewProvider.mock.calls.find(
                ([viewType]) => viewType === "intelligit.commitFiles",
            )?.[1] as {
                resolveWebviewView: (view: object, context: object, token: object) => void;
            };
            const infoView = createWebviewView();
            const infoPosts = vi.fn(async () => true);
            (infoView.view.webview as { postMessage: unknown }).postMessage = infoPosts;
            commitInfo.resolveWebviewView(infoView.view, {}, {});
            await infoView.send({ type: "ready" });
            setE2eControlChannelActive(true);

            await infoView.send({
                type: "previewCiLog",
                requestId: 3,
                repoKey: "/workspace",
                hash: "a".repeat(40),
                runId: "5",
                jobId: "7",
                selectionToken: 4,
            });
            const replies = infoPosts.mock.calls
                .map(([message]) => message as { type?: string; excerpt?: string })
                .filter((message) => message.type === "ciLogPreview");
            expect(replies).toEqual([
                expect.objectContaining({ outcome: "ready", selectionToken: 4, truncated: false }),
            ]);
            expect(replies[0]!.excerpt, "the excerpt holds the provider's error line").toContain(
                "ERROR: Job failed",
            );
            expect(replies[0]!.excerpt, "not the generic fallback's bait line").not.toContain(
                "Test Files",
            );
        } finally {
            setE2eControlChannelActive(false);
        }
    });

    it("the generic fallback starts after the failed GitHub step, not at an earlier recovered error", async () => {
        const { setE2eControlChannelActive } = await import("../../../src/e2e/activationState");
        const { E2E_CI_FIXTURE_KEY } = await import("../../../src/e2e/ciFixture");
        const { NO_CI_CAPABILITIES } = await import("../../../src/shared/ci/capabilities");
        const lines = Array.from({ length: 120 }, (_, index) => `step output ${index}`);
        lines[0] = "##[group]Run actions/checkout@v4";
        lines[3] = "Error: fetch timed out, retrying";
        lines[60] = "##[group]Run npm test";
        lines[70] = "Assertion failed: expected 3 to be 4";
        const workspaceState = createMemento({
            [E2E_CI_FIXTURE_KEY]: {
                detail: {
                    provider: "github",
                    complete: true,
                    outcome: "failure",
                    runs: [
                        {
                            id: "5",
                            name: "CI",
                            state: "failure",
                            jobs: [
                                {
                                    id: "7",
                                    logicalId: "CI\0unit",
                                    name: "unit",
                                    checkName: "unit",
                                    state: "failure",
                                    steps: [
                                        {
                                            number: 1,
                                            name: "Run actions/checkout@v4",
                                            state: "success",
                                        },
                                        { number: 2, name: "Run npm test", state: "failure" },
                                    ],
                                },
                            ],
                            jobsCoverage: "full",
                        },
                    ],
                    runsCoverage: "full",
                    otherChecks: [],
                    otherChecksCoverage: "full",
                },
                capabilities: { ...NO_CI_CAPABILITIES, logs: true },
                logs: { "7": lines.join("\n") },
            },
        });
        try {
            const { activateRepositoryMode } =
                await import("../../../src/activation/repositoryMode");
            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState,
                    globalState: createMemento(),
                    secrets: {},
                } as never,
                [{ root: "/workspace", label: "workspace" }],
            );
            const commitInfo = vscodeMock.window.registerWebviewViewProvider.mock.calls.find(
                ([viewType]) => viewType === "intelligit.commitFiles",
            )?.[1] as {
                resolveWebviewView: (view: object, context: object, token: object) => void;
            };
            const infoView = createWebviewView();
            const infoPosts = vi.fn(async () => true);
            (infoView.view.webview as { postMessage: unknown }).postMessage = infoPosts;
            commitInfo.resolveWebviewView(infoView.view, {}, {});
            await infoView.send({ type: "ready" });
            setE2eControlChannelActive(true);

            await infoView.send({
                type: "previewCiLog",
                requestId: 3,
                repoKey: "/workspace",
                hash: "a".repeat(40),
                runId: "5",
                jobId: "7",
                selectionToken: 4,
            });
            const replies = infoPosts.mock.calls
                .map(([message]) => message as { type?: string; excerpt?: string })
                .filter((message) => message.type === "ciLogPreview");
            expect(replies).toEqual([expect.objectContaining({ outcome: "ready" })]);
            expect(replies[0]!.excerpt, "the excerpt holds the failed step's error").toContain(
                "Assertion failed",
            );
            expect(replies[0]!.excerpt, "not the recovered error before the step").not.toContain(
                "fetch timed out",
            );
        } finally {
            setE2eControlChannelActive(false);
        }
    });

    it("names the CI trace channel with a localized string", async () => {
        const { CommitCiDetailService } =
            await import("../../../src/services/commitChecks/detailService");
        const detailClear = vi.spyOn(CommitCiDetailService.prototype, "clear");
        const translate = vi
            .spyOn(vscodeMock.l10n, "t")
            .mockImplementation((message: string) => `[t]${message}`);
        const window = vscodeMock.window as unknown as Record<string, unknown>;
        const createOutputChannel = vi.fn(() => ({
            trace: vi.fn(),
            info: vi.fn(),
            warn: vi.fn(),
            dispose: vi.fn(),
        }));
        window.createOutputChannel = createOutputChannel;
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        try {
            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState: createMemento(),
                    secrets: {},
                } as never,
                [{ root: "/workspace", label: "workspace" }],
            );
            // The credential refresh clears the shared detail service; its spy hands us the instance.
            await registeredCommands.get("intelligit.commitChecks.refreshBadges")!();
            const details = detailClear.mock.contexts[0] as {
                trace: (event: { kind: string; outcome: string }) => void;
            };
            details.trace({ kind: "detail", outcome: "fetched" });

            expect(createOutputChannel).toHaveBeenCalledWith("[t]IntelliGit CI", { log: true });
        } finally {
            delete window.createOutputChannel;
            translate.mockRestore();
            detailClear.mockRestore();
        }
    });

    it("registers startup active-editor repository watchers once", async () => {
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        const repoA = "/workspace/app-a";
        const repoB = "/workspace/app-b";
        activeTextEditor = {
            document: { uri: vscodeMock.Uri.file(`${repoB}/src/file.ts`) },
        };

        await activateRepositoryMode(
            {
                extensionUri: vscodeMock.Uri.file("/ext"),
                subscriptions: [],
                workspaceState: createMemento(),
                secrets: {},
            } as never,
            [
                { root: repoA, label: "app-a" },
                { root: repoB, label: "app-b" },
            ],
        );

        const repoBRefreshServices = refreshServiceInstances.filter(
            (instance) => instance.root === repoB,
        );
        expect(repoBRefreshServices).toHaveLength(1);
        expect(repoBRefreshServices[0].registerFileWatchers).toHaveBeenCalledTimes(1);
    });

    it("keeps the latest active-editor repository when earlier refreshes finish last", async () => {
        const { SELECTED_REPOSITORY_KEY } = await import("../../../src/activation/common");
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        const initialRepo = "/workspace/app-c";
        const repoA = "/workspace/app-a";
        const repoB = "/workspace/app-b";
        const captured: {
            commitGraph?: { setBranches: (branches: unknown[], worktrees: unknown[]) => void };
            commitPanel?: { setRepositoryRootUri: (uri: { fsPath: string }) => void };
        } = {};
        const controlledWorkspaceStore = createControlledMemento();
        const context = {
            extensionUri: vscodeMock.Uri.file("/ext"),
            subscriptions: [],
            workspaceState: controlledWorkspaceStore.memento,
            secrets: {},
        };

        await activateRepositoryMode(
            context as never,
            [
                { root: initialRepo, label: "app-c" },
                { root: repoA, label: "app-a" },
                { root: repoB, label: "app-b" },
            ],
            {
                commitGraph: {
                    setProvider: (provider: unknown) => (captured.commitGraph = provider as never),
                },
                commitPanel: {
                    setProvider: (provider: unknown) => (captured.commitPanel = provider as never),
                },
            } as never,
        );

        const commitGraphBranchesSpy = vi.spyOn(captured.commitGraph!, "setBranches");
        const commitPanelRootSpy = vi.spyOn(captured.commitPanel!, "setRepositoryRootUri");
        deferBranchRefreshes.active = true;
        const resolvePendingUpdatesFor = async (root: string): Promise<void> => {
            let resolvedAny = true;
            while (resolvedAny) {
                resolvedAny = false;
                for (const update of controlledWorkspaceStore.pendingUpdates.filter(
                    (candidate) => !candidate.resolved && candidate.value === root,
                )) {
                    update.resolved = true;
                    update.resolve();
                    resolvedAny = true;
                }
                await flushMicrotasks();
            }
        };
        const resolveBranchRefreshesFor = async (root: string): Promise<void> => {
            let resolvedAny = true;
            while (resolvedAny) {
                resolvedAny = false;
                for (const control of branchRefreshControls.filter(
                    (candidate) => !candidate.resolved && candidate.root === root,
                )) {
                    control.resolved = true;
                    control.resolve(makeBranchesForRoot(root));
                    resolvedAny = true;
                }
                await flushMicrotasks();
            }
        };

        activeTextEditorListeners.forEach((listener) =>
            listener({ document: { uri: vscodeMock.Uri.file(`${repoA}/src/a.ts`) } }),
        );
        await flushMicrotasks();
        await resolveBranchRefreshesFor(repoA);
        expect(
            controlledWorkspaceStore.pendingUpdates.some(
                (update) => !update.resolved && update.value === repoA,
            ),
        ).toBe(true);

        activeTextEditorListeners.forEach((listener) =>
            listener({ document: { uri: vscodeMock.Uri.file(`${repoB}/src/b.ts`) } }),
        );
        await flushMicrotasks();

        await resolveBranchRefreshesFor(repoB);
        await resolvePendingUpdatesFor(repoB);
        await resolvePendingUpdatesFor(repoA);
        await resolvePendingUpdatesFor(repoB);

        const latestBranches = commitGraphBranchesSpy.mock.calls.at(-1)?.[0] as
            Array<{ name: string }> | undefined;
        expect(commitPanelRootSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({ fsPath: repoB }),
        );
        expect(latestBranches?.[0]?.name).toBe("branch-app-b");
        expect(controlledWorkspaceStore.memento.get(SELECTED_REPOSITORY_KEY)).toBe(repoB);
    });

    it("OnboardingViewProvider renders clone and open-folder actions when no workspace is open", async () => {
        const { OnboardingViewProvider } =
            await import("../../../src/views/OnboardingViewProvider");
        const provider = new OnboardingViewProvider(
            { fsPath: "/ext", path: "/ext" },
            "no-workspace",
            "IntelliGit",
        );
        const webview = createWebviewView();

        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        const html = (webview.view.webview as { html: string }).html;
        expect(renderedButtonActions(html)).toEqual(["cloneRepository", "openFolder"]);
    });

    it("OnboardingViewProvider can hide empty-workspace actions for the graph view", async () => {
        const { OnboardingViewProvider } =
            await import("../../../src/views/OnboardingViewProvider");
        const provider = new OnboardingViewProvider(
            { fsPath: "/ext", path: "/ext" },
            "no-workspace",
            "Graph",
            false,
        );
        const webview = createWebviewView();

        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        const html = (webview.view.webview as { html: string }).html;
        expect(renderedButtonActions(html)).toEqual([]);
        expect(html).not.toContain("No Folder Open");
        expect(html).not.toContain("Open a folder to get started with IntelliGit.");
        expect(html).not.toContain('alt="IntelliGit"');
    });

    it("OnboardingViewProvider can hide initialize action for the graph view", async () => {
        const { OnboardingViewProvider } =
            await import("../../../src/views/OnboardingViewProvider");
        const provider = new OnboardingViewProvider(
            { fsPath: "/ext", path: "/ext" },
            "no-git-repo",
            "Graph",
            false,
        );
        const webview = createWebviewView();

        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        const html = (webview.view.webview as { html: string }).html;
        expect(renderedButtonActions(html)).toEqual([]);
        expect(html).not.toContain("No Git Repository");
        expect(html).not.toContain(
            "Initialize a Git repository or open an existing one to get started.",
        );
        expect(html).not.toContain('alt="IntelliGit"');
    });

    it("OnboardingViewProvider renders only initialize for an uninitialized workspace", async () => {
        const { OnboardingViewProvider } =
            await import("../../../src/views/OnboardingViewProvider");
        const provider = new OnboardingViewProvider(
            { fsPath: "/ext", path: "/ext" },
            "no-git-repo",
            "Commit",
        );
        const webview = createWebviewView();

        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        const html = (webview.view.webview as { html: string }).html;
        expect(renderedButtonActions(html)).toEqual(["initializeRepository"]);
        expect(html).toContain("btn-primary");
    });

    it("OnboardingViewProvider uses nonce-based CSP for inline style and script blocks", async () => {
        const { OnboardingViewProvider } =
            await import("../../../src/views/OnboardingViewProvider");
        const provider = new OnboardingViewProvider(
            { fsPath: "/ext", path: "/ext" },
            "no-git-repo",
            "Commit",
        );
        const webview = createWebviewView();

        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        const html = (webview.view.webview as { html: string }).html;
        const nonceMatch = html.match(/script-src 'nonce-([^']+)'/);
        expect(nonceMatch?.[1]).toBeTruthy();
        expect(html).not.toContain("'unsafe-inline'");
        expect(html).toContain(`style-src 'nonce-${nonceMatch?.[1]}' vscode-resource:`);
        expect(html).toContain(`<style nonce="${nonceMatch?.[1]}">`);
        expect(html).toContain(`<script nonce="${nonceMatch?.[1]}">`);
    });

    it("OnboardingViewProvider forwards button messages to extension commands", async () => {
        const { OnboardingViewProvider } =
            await import("../../../src/views/OnboardingViewProvider");
        const provider = new OnboardingViewProvider(
            { fsPath: "/ext", path: "/ext" },
            "no-git-repo",
            "Commit",
        );
        const webview = createWebviewView();

        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        await webview.send({ type: "initializeRepository" });
        await webview.send({ type: "cloneRepository" });
        await webview.send({ type: "openFolder" });

        expect(executeCommand).toHaveBeenCalledWith("intelligit.initializeRepository");
        expect(executeCommand).toHaveBeenCalledWith("intelligit.cloneRepository");
        expect(executeCommand).toHaveBeenCalledWith("intelligit.openFolder");
    });

    it("CommitInfoViewProvider handles ready/set/clear lifecycle", async () => {
        const { CommitInfoViewProvider } =
            await import("../../../src/views/CommitInfoViewProvider");
        const provider = new CommitInfoViewProvider({ fsPath: "/ext", path: "/ext" } as unknown as {
            fsPath: string;
            path: string;
        });
        const webview = createWebviewView();

        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        provider.setCommitDetail({
            hash: "abc",
            shortHash: "abc",
            message: "msg",
            body: "",
            author: "a",
            email: "e",
            date: "d",
            parentHashes: [],
            refs: [],
            files: [],
        });
        expect(postMessageSpy).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: "setCommitDetail" }),
        );

        await webview.send({ type: "ready" });
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({ type: "setCommitDetail" }),
        );

        provider.clear();
        expect(postMessageSpy).toHaveBeenCalledWith({ type: "clear" });

        webview.dispose();
        provider.dispose();
    });

    it("UndockedViewProvider migrates legacy persisted column widths", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento({
                "intelligit.undockedColumnWidths": {
                    branchWidth: 400,
                    infoWidth: 300,
                    commitPanelWidth: 200,
                },
            }) as unknown as object,
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            sendPersistedColumnWidths: () => void;
        };
        testProvider.panel = {
            webview: { postMessage: postMessageSpy },
            dispose: vi.fn(),
        };

        testProvider.sendPersistedColumnWidths();

        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "columnWidths",
            repositoryWidth: 168,
            branchWidth: 400,
            graphWidth: 300,
            infoWidth: 300,
            commitPanelWidth: 200,
        });
    });

    it("UndockedViewProvider returns the webview rebase-dialog delivery result", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento() as unknown as object,
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
        };
        testProvider.panel = { webview: { postMessage: postMessageSpy }, dispose: vi.fn() };
        postMessageSpy.mockResolvedValueOnce(false);

        await expect(
            provider.showRebaseDialog({
                type: "showRebaseDialog",
                requestId: "request-1",
                commits: [],
                branch: "refs/heads/main",
                hasPushed: false,
            }),
        ).resolves.toBe(false);
        provider.dispose();
    });

    it.each(
        ["commit", "commitAndPush", "commitSelected"].flatMap((type) =>
            ["same host", "second host"].map((writer) => [type, writer]),
        ),
    )(
        "UndockedViewProvider preserves a newer aggregate draft during %s from %s",
        async (type, writer) => {
            const { UndockedViewProvider } =
                await import("../../../src/views/UndockedViewProvider");
            const gitOps = makeGitOpsMock();
            gitOps.deriveFor.mockImplementation(() => gitOps);
            let finishCommit!: () => void;
            gitOps.commit.mockImplementation(
                () =>
                    new Promise<string>((resolve) => {
                        finishCommit = () => resolve("ok");
                    }),
            );
            const gitDir = await mkdtemp(path.join(tmpdir(), "intelligit-draft-hosts-"));
            const workspaceStore = createMemento({ [`commitDraft:${gitDir}`]: "captured draft" });
            const provider = createTestUndockedViewProvider(
                UndockedViewProvider,
                { fsPath: "/ext", path: "/ext" } as never,
                gitOps as never,
                { fsPath: gitDir, path: gitDir } as never,
                makeCredentialStore() as never,
                workspaceStore as never,
            );
            const testProvider = provider as unknown as {
                panel: { webview: { postMessage: typeof postMessageSpy }; dispose: () => void };
                handleMessage(message: unknown): Promise<void>;
                nativeCommitInputBridge: { setFromPanel(root: string, message: string): void };
            };
            testProvider.panel = { webview: { postMessage: postMessageSpy }, dispose: vi.fn() };
            const nativeMirror = vi.spyOn(testProvider.nativeCommitInputBridge, "setFromPanel");
            try {
                await ChangelistStore.forStorage(workspaceStore).connect(gitDir, gitDir);
                const secondHost = new ChangelistStore(createMemento());
                await secondHost.connect(gitDir, gitDir);
                const commit = testProvider.handleMessage({
                    type,
                    message: "captured draft",
                    amend: false,
                    push: false,
                    paths: ["src/a.ts"],
                });
                await flushMicrotasks();
                expect(gitOps.commit).toHaveBeenCalled();
                if (writer === "second host") {
                    await secondHost.saveDraft(gitDir, "all", "captured draft", "newer draft");
                } else {
                    await testProvider.handleMessage({
                        type: "saveCommitDraft",
                        repositoryRoot: gitDir,
                        message: "newer draft",
                    });
                }
                finishCommit();
                await commit;
                expect(
                    ChangelistStore.forStorage(workspaceStore).draft(gitDir, "all"),
                    "commit completion must preserve the newer aggregate draft",
                ).toBe("newer draft");
                expect(nativeMirror).not.toHaveBeenCalledWith(gitDir, "");
                expect(postMessageSpy).toHaveBeenCalledWith(
                    expect.objectContaining({
                        type: "committed",
                        clearCommitMessage: false,
                    }),
                );
            } finally {
                provider.dispose();
                await removeScratchDirectories(gitDir);
            }
        },
    );

    it("UndockedViewProvider retains stored commit text when clearLastCommit is false", async () => {
        commitChecksConfiguration.clearLastCommit = false;
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const gitOps = makeGitOpsMock();
        gitOps.deriveFor.mockImplementation(() => gitOps);
        const workspaceStore = createMemento({ "commitDraft:/repo": "retained draft" });
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as never,
            gitOps as never,
            { fsPath: "/repo", path: "/repo" } as never,
            makeCredentialStore() as never,
            workspaceStore as never,
        );
        const testProvider = provider as unknown as {
            panel: { webview: { postMessage: typeof postMessageSpy }; dispose: () => void };
            handleMessage(message: unknown): Promise<void>;
            nativeCommitInputBridge: { setFromPanel(root: string, message: string): void };
        };
        testProvider.panel = { webview: { postMessage: postMessageSpy }, dispose: vi.fn() };
        const nativeMirror = vi.spyOn(testProvider.nativeCommitInputBridge, "setFromPanel");
        try {
            for (const type of ["commit", "commitAndPush", "commitSelected"]) {
                postMessageSpy.mockClear();
                await testProvider.handleMessage({
                    type,
                    message: "retained draft",
                    amend: false,
                    push: false,
                    paths: ["src/a.ts"],
                });
                expect(ChangelistStore.forStorage(workspaceStore).draft("/repo", "all")).toBe(
                    "retained draft",
                );
                expect(postMessageSpy).toHaveBeenCalledWith(
                    expect.objectContaining({ type: "committed", clearCommitMessage: false }),
                );
            }
            expect(nativeMirror).not.toHaveBeenCalledWith("/repo", "");
        } finally {
            provider.dispose();
        }
    });

    it("UndockedViewProvider reports commit completion when draft cleanup rejects", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const gitOps = makeGitOpsMock();
        const workspaceStore = createMemento();
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            workspaceStore as unknown as object,
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            handleMessage: (message: unknown) => Promise<void>;
        };
        testProvider.panel = { webview: { postMessage: postMessageSpy }, dispose: vi.fn() };
        workspaceStore.update.mockRejectedValueOnce(new Error("draft cleanup failed"));

        await testProvider.handleMessage({
            type: "commitAndPush",
            message: "feat: saved",
            amend: false,
        });

        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "committed",
            repositoryRoot: "/repo",
            clearCommitMessage: false,
        });
        provider.dispose();
    });

    it("UndockedViewProvider keeps a delayed commit completion scoped to its original repository", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const gitOps = makeGitOpsMock();
        gitOps.deriveFor.mockImplementation(() => gitOps);
        let resolveCommit!: () => void;
        gitOps.commit = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    resolveCommit = resolve;
                }),
        );
        const workspaceStore = createMemento({
            "commitDraft:/repo-a": "draft A",
            "commitDraft:/repo-b": "draft B",
        });
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            { fsPath: "/repo-a", path: "/repo-a" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            workspaceStore as unknown as object,
            {},
            undefined,
            {
                repositories: [
                    { root: "/repo-a", label: "repo-a" },
                    { root: "/repo-b", label: "repo-b" },
                ],
            } as never,
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            handleMessage: (message: unknown) => Promise<void>;
            refreshCommitPanelData: () => Promise<void>;
            sendBranches: () => Promise<void>;
            loadInitial: () => Promise<void>;
            postCommitDetailState: () => void;
        };
        testProvider.panel = { webview: { postMessage: postMessageSpy }, dispose: vi.fn() };
        testProvider.refreshCommitPanelData = vi.fn(async () => undefined);
        testProvider.sendBranches = vi.fn(async () => undefined);
        testProvider.loadInitial = vi.fn(async () => undefined);
        testProvider.postCommitDetailState = vi.fn();

        const commit = testProvider.handleMessage({
            type: "commitAndPush",
            message: "feat: delayed",
            amend: false,
        });
        await flushMicrotasks();
        await provider.setActiveRepositoryRoot("/repo-b");
        resolveCommit();
        await commit;

        expect(new ChangelistStore(workspaceStore).draft("/repo-a", "all")).toBe("");
        expect(new ChangelistStore(workspaceStore).draft("/repo-b", "all")).toBe("draft B");
        expect(postMessageSpy).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: "committed" }),
        );
        provider.dispose();
    });

    describe("a Windows root, whose drive letter VS Code writes small in a Uri (#597)", () => {
        const repoA = "D:\\work\\Alpha";
        const repoB = "D:\\work\\Beta";
        const repositories = [
            { root: repoA, label: "Alpha" },
            { root: repoB, label: "Beta" },
        ];

        /** The IntelliGit tab on repository A. */
        async function openTab(known = repositories, memento = createMemento()) {
            const { UndockedViewProvider } =
                await import("../../../src/views/UndockedViewProvider");
            const gitOps = Object.assign(makeGitOpsMock(repoA), {
                partialChangesFor: () => ({}),
            });
            const provider = createTestUndockedViewProvider(
                UndockedViewProvider,
                vscodeMock.Uri.file("/ext") as never,
                gitOps as never,
                vscodeMock.Uri.file(repoA) as never,
                makeCredentialStore() as never,
                memento as never,
                {},
                undefined,
                { repositories: known, selectedRepositoryRoot: repoA } as never,
            );
            const host = provider as unknown as {
                panel: unknown;
                files: unknown[];
                handleMessage(message: unknown): Promise<void>;
                refreshCommitPanelData(): Promise<void>;
                changeWorkflow(root: string): {
                    deps: { files(): unknown };
                    reconcile(files: unknown[]): Promise<void>;
                };
            };
            host.panel = { webview: { postMessage: postMessageSpy }, dispose: vi.fn() };
            return { provider, host, gitOps };
        }

        it("commits and pushes from the tab when the window has one repository", async () => {
            const { provider, host, gitOps } = await openTab([repositories[0]]);

            await host.handleMessage({
                type: "commitSelected",
                repositoryRoot: repoA,
                message: "feat: x",
                amend: false,
                push: false,
                paths: ["src/a.ts"],
            });
            await host.handleMessage({ type: "push", repositoryRoot: repoA });

            expect(postMessageSpy).toHaveBeenCalledWith(
                expect.objectContaining({ type: "committed", repositoryRoot: repoA }),
            );
            expect(pushDialogState.open).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ gitOps, force: false }),
            );
            provider.dispose();
        });

        it("Commit and Push from the tab commits, then opens the Push dialog for that repository", async () => {
            pushDialogState.showAfterCommit = true;
            try {
                const { provider, host, gitOps } = await openTab([repositories[0]]);
                pushDialogState.open.mockClear();

                await host.handleMessage({
                    type: "commitSelected",
                    repositoryRoot: repoA,
                    message: "feat: review first",
                    amend: false,
                    push: true,
                    paths: ["src/a.ts"],
                });

                expect(postMessageSpy).toHaveBeenCalledWith(
                    expect.objectContaining({ type: "committed", repositoryRoot: repoA }),
                );
                expect(gitOps.push).not.toHaveBeenCalled();
                expect(pushDialogState.open).toHaveBeenCalledExactlyOnceWith(
                    expect.objectContaining({ gitOps, force: false }),
                );
                provider.dispose();
            } finally {
                pushDialogState.showAfterCommit = false;
            }
        });

        it("neither shows nor touches a message an old version saved under the small letter", async () => {
            const oldKey = "commitDraft:d:\\work\\Alpha";
            const memento = createMemento({ [oldKey]: "old text" });
            const { CommitPanelViewProvider } =
                await import("../../../src/views/CommitPanelViewProvider");
            const commitPanel = new CommitPanelViewProvider(
                vscodeMock.Uri.file("/ext") as never,
                makeGitOpsMock(repoA) as never,
                vscodeMock.Uri.file(repoA) as never,
                memento as never,
            );
            commitPanel.setRepositories(repositories as never, repoA);
            commitPanel.setRepositoryRootUri(vscodeMock.Uri.file(repoB) as never);
            commitPanel.setRepositoryRootUri(vscodeMock.Uri.file(repoA) as never);
            const { provider, host } = await openTab(repositories, memento);

            await host.handleMessage({ type: "ready" });
            await host.handleMessage({
                type: "saveCommitDraft",
                repositoryRoot: repoA,
                message: "feat: x",
            });
            await host.handleMessage({ type: "commit", message: "feat: x", amend: false });

            expect(postMessageSpy).not.toHaveBeenCalledWith(
                expect.objectContaining({ message: "old text" }),
            );
            expect(memento.get(oldKey)).toBe("old text");
            expect(memento.update).not.toHaveBeenCalledWith(oldKey, expect.anything());
            provider.dispose();
            commitPanel.dispose();
        });

        it("switches to the repository of the file that is opened", async () => {
            const { activateRepositoryMode } =
                await import("../../../src/activation/repositoryMode");
            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState: createMemento(),
                    secrets: {},
                } as never,
                repositories as never,
                {} as never,
            );
            gitExecutorSetRoot.mockClear();

            activeTextEditorListeners.forEach((listener) =>
                listener({
                    document: { uri: vscodeMock.Uri.file(`${repoB}\\src\\file.ts`) },
                }),
            );
            await flushMicrotasks();

            expect(gitExecutorSetRoot).toHaveBeenCalledWith(repoB);
        });

        it("keeps every repository in the Commit panel after a switch", async () => {
            const { CommitPanelViewProvider } =
                await import("../../../src/views/CommitPanelViewProvider");
            const provider = new CommitPanelViewProvider(
                vscodeMock.Uri.file("/ext") as never,
                makeGitOpsMock(repoA) as never,
                vscodeMock.Uri.file(repoA) as never,
                createMemento() as never,
            );
            provider.setRepositories(repositories as never, repoA);

            provider.setRepositoryRootUri(vscodeMock.Uri.file(repoB) as never);

            const shown = provider as unknown as {
                repositories: { root: string }[];
                activeRepositoryRoot: string | null;
            };
            expect(shown.repositories.map(({ root }) => root)).toEqual([repoA, repoB]);
            expect(shown.activeRepositoryRoot).toBe(repoB);
            provider.dispose();
        });

        it("runs a branch action of the tab in the tab's own repository", async () => {
            const { provider, host } = await openTab();
            const action = vi.fn();
            provider.onBranchAction(action);

            await host.handleMessage({
                type: "branchAction",
                repositoryRoot: repoA,
                action: "checkout",
                branchName: "topic",
                isRemote: false,
            });

            expect(action).toHaveBeenCalledOnce();
            provider.dispose();
        });

        it("publishes from the tab under the root the command knows", async () => {
            const { provider, host } = await openTab();

            await host.handleMessage({ type: "publishBranch" });

            expect(executeCommand).toHaveBeenCalledWith("intelligit.publishBranch", repoA);
            provider.dispose();
        });

        it("tells the tab about a commit and reads its files again", async () => {
            const { provider, host } = await openTab();
            const refresh = vi.spyOn(host, "refreshCommitPanelData").mockResolvedValue(undefined);
            await host.handleMessage({
                type: "saveCommitDraft",
                repositoryRoot: repoA,
                message: "feat: x",
            });

            await host.handleMessage({ type: "commit", message: "feat: x", amend: false });

            expect(postMessageSpy).toHaveBeenCalledWith({
                type: "committed",
                repositoryRoot: repoA,
                clearCommitMessage: true,
            });
            expect(refresh).toHaveBeenCalled();
            provider.dispose();
        });

        it("restores the saved message of the tab when the tab loads again", async () => {
            const { provider, host } = await openTab();
            await host.handleMessage({
                type: "saveCommitDraft",
                repositoryRoot: repoA,
                message: "my message",
            });

            await host.handleMessage({ type: "ready" });

            expect(postMessageSpy).toHaveBeenCalledWith({
                type: "restoreCommitDraft",
                repositoryRoot: repoA,
                message: "my message",
            });
            provider.dispose();
        });

        it.each([
            ["continueRebase", "continue"],
            ["abortRebase", "abort"],
        ])("sends %s from the tab with the root from the list", async (type, action) => {
            const { provider, host } = await openTab();
            const control = vi.fn();
            provider.onRebaseControl(control);

            await host.handleMessage({ type });

            expect(control).toHaveBeenCalledWith({ action, repositoryRoot: repoA });
            provider.dispose();
        });

        it("drops a late changelist error of a repository the tab has left", async () => {
            const { provider, host } = await openTab();
            let fail!: (error: Error) => void;
            vi.spyOn(host.changeWorkflow(repoA), "reconcile").mockReturnValue(
                new Promise<void>((_resolve, reject) => {
                    fail = reject;
                }),
            );
            await host.refreshCommitPanelData();

            await host.handleMessage({ type: "selectRepository", repositoryRoot: repoB });
            expect(host.selectedRepositoryRoot).toBe(repoB);
            fail(new Error("late"));
            await flushMicrotasks();

            expect(postMessageSpy).not.toHaveBeenCalledWith(
                expect.objectContaining({ type: "error", message: "late" }),
            );
            provider.dispose();
        });

        it("gives the tab's changelists the files of its repository", async () => {
            const { provider, host } = await openTab();
            const workflow = host.changeWorkflow(repoA);
            const reconcile = vi.spyOn(workflow, "reconcile").mockRejectedValue(new Error("late"));

            await host.refreshCommitPanelData();
            await flushMicrotasks();

            const files = [expect.objectContaining({ path: "src/a.ts" })];
            expect(workflow.deps.files()).toEqual({ files, epoch: 0 });
            expect(reconcile).toHaveBeenCalledWith(files, 0);
            expect(postMessageSpy).toHaveBeenCalledWith({
                type: "error",
                repositoryRoot: repoA,
                message: "late",
            });
            provider.dispose();
        });
    });

    it("UndockedViewProvider rejects a stale branch row after selecting another known root", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const gitOps = makeGitOpsMock();
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as never,
            gitOps as never,
            { fsPath: "/repo", path: "/repo" } as never,
            makeCredentialStore() as never,
        );
        provider.setRepositories(
            [
                { root: "/repo", label: "A" },
                { root: "/repo-b", label: "B" },
            ],
            "/repo-b",
        );
        const action = vi.fn();
        provider.onBranchAction(action);
        const host = provider as unknown as { handleMessage(message: unknown): Promise<void> };
        await expect(
            host.handleMessage({
                type: "branchAction",
                repositoryRoot: "/repo",
                action: "mergeIntoCurrent",
                branchName: "topic",
                isRemote: false,
            }),
        ).rejects.toThrow("repository is no longer available");
        expect(action).not.toHaveBeenCalled();
        provider.dispose();
    });

    it("UndockedViewProvider rejects a branch row whose repository was the last one and is gone (#544)", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as never,
            makeGitOpsMock() as never,
            { fsPath: "/repo", path: "/repo" } as never,
            makeCredentialStore() as never,
        );
        const action = vi.fn();
        provider.onBranchAction(action);
        const host = provider as unknown as { handleMessage(message: unknown): Promise<void> };
        const click = () =>
            host.handleMessage({
                type: "branchAction",
                repositoryRoot: "/repo",
                action: "mergeIntoCurrent",
                branchName: "topic",
                isRemote: false,
            });
        provider.setRepositories([{ root: "/repo", label: "A" }], "/repo");
        await click();
        expect(
            action,
            "control: it is accepted while the repository is there",
        ).toHaveBeenCalledOnce();

        provider.setRepositories([]);

        await expect(click()).rejects.toThrow("repository is no longer available");
        expect(action).toHaveBeenCalledOnce();
        provider.dispose();
    });

    it("UndockedViewProvider handles graph and commit-panel message protocols", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const gitOps = makeGitOpsMock();
        const workspaceStore = createMemento({ "commitDraft:/repo": "stored draft" });
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            workspaceStore as unknown as object,
        );
        const selected: string[] = [];
        const branchActions: unknown[] = [];
        const commitActions: unknown[] = [];
        const fileDiffs: unknown[] = [];
        const fileCounts: number[] = [];
        const workingTreeEvents: void[] = [];
        const dockRequests: void[] = [];
        provider.onCommitSelected((hash) => selected.push(hash));
        provider.onBranchAction((action) => branchActions.push(action));
        provider.onCommitAction((action) => commitActions.push(action));
        provider.onOpenCommitFileDiff((payload) => fileDiffs.push(payload));
        provider.onDidChangeFileCount((count) => fileCounts.push(count));
        provider.onDidChangeWorkingTree(() => workingTreeEvents.push(undefined));
        provider.onDockRequested(() => dockRequests.push(undefined));

        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            iconTheme: {
                initIconThemeData: ReturnType<typeof vi.fn>;
                getFolderIconsByBranches: ReturnType<typeof vi.fn>;
                getThemeData: ReturnType<typeof vi.fn>;
                decorateWorkingFiles: ReturnType<typeof vi.fn>;
                getFolderIconsByWorkingFiles: ReturnType<typeof vi.fn>;
                getFolderIconsByPaths: ReturnType<typeof vi.fn>;
                decorateFilePaths: ReturnType<typeof vi.fn>;
                decorateCommitDetailWithFolderIcons: ReturnType<typeof vi.fn>;
                dispose: ReturnType<typeof vi.fn>;
            };
            handleMessage: (msg: unknown) => Promise<void>;
        };
        testProvider.panel = {
            webview: { postMessage: postMessageSpy },
            dispose: vi.fn(),
        };
        testProvider.iconTheme = {
            initIconThemeData: vi.fn(async () => undefined),
            getFolderIconsByBranches: vi.fn(async () => ({})),
            getThemeData: vi.fn(() => ({
                folderIcons: { folderIcon: "folder", folderExpandedIcon: "folder-open" },
                iconFonts: [],
            })),
            decorateWorkingFiles: vi.fn(async (files: unknown) => files),
            getFolderIconsByWorkingFiles: vi.fn(async () => ({})),
            getFolderIconsByPaths: vi.fn(async () => ({})),
            decorateFilePaths: vi.fn(async (items: unknown) => items),
            decorateCommitDetailWithFolderIcons: vi.fn(async (detail: unknown) => ({
                detail,
                folderIconsByName: {},
            })),
            dispose: vi.fn(),
        };
        provider.setBranches([
            {
                name: "main",
                hash: "abc1234",
                isRemote: false,
                isCurrent: true,
                upstream: "origin/main",
                ahead: 0,
                behind: 0,
            },
        ]);
        const send = (msg: unknown) => testProvider.handleMessage.call(provider, msg);
        postMessageSpy.mockClear();

        await send({ type: "ready" });
        expect(gitOps.getLog).toHaveBeenCalledWith(500, undefined, undefined, 0);
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "restoreCommitDraft",
            repositoryRoot: "/repo",
            message: "stored draft",
        });

        postMessageSpy.mockClear();
        // Same-root facades share scripted spies; isolate selection from ready's hydration.
        gitOps.getStashFiles.mockClear();
        const selectedStashGitOps = makeGitOpsMock();
        gitOps.deriveFor.mockImplementation((root: string) => {
            expect(root).toBe("/repo");
            return selectedStashGitOps;
        });
        await send({ type: "stashSelect", index: 0 });
        expect(selectedStashGitOps.getStashFiles).toHaveBeenLastCalledWith(0);
        expect(gitOps.getStashFiles).not.toHaveBeenCalledWith(0);
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "update",
                repositoryRoot: "/repo",
                selectedStashIndex: 0,
                stashFiles: [expect.objectContaining({ path: "src/a.ts" })],
            }),
        );

        await send({
            type: "columnWidths",
            repositoryWidth: 180,
            branchWidth: 410,
            graphWidth: 510,
            infoWidth: 310,
            commitPanelWidth: 210,
        });
        expect(workspaceStore.update).toHaveBeenCalledWith("intelligit.undockedColumnWidths", {
            repositoryWidth: 180,
            branchWidth: 410,
            graphWidth: 510,
            infoWidth: 310,
            commitPanelWidth: 210,
        });

        await send({ type: "selectCommit", hash: "abc1234" });
        await send({ type: "filterText", text: "fix" });
        await send({ type: "filterBranch", branch: "main" });
        await send({ type: "loadMore" });
        await send({
            type: "branchAction",
            action: "checkout",
            branchName: "main",
            isRemote: false,
            repositoryRoot: "/repo",
        });
        await send({
            type: "commitAction",
            action: "copyRevision",
            hash: "abc1234",
            repositoryRoot: "/repo",
        });
        await send({ type: "openCommitFileDiff", commitHash: "abc1234", filePath: "src/a.ts" });
        await send({ type: "dock" });
        expect(selected).toEqual(["abc1234"]);
        expect(branchActions).toEqual([
            { action: "checkout", branchName: "main", isRemote: false },
        ]);
        expect(commitActions).toEqual([{ action: "copyRevision", hash: "abc1234" }]);
        expect(fileDiffs).toEqual([{ commitHash: "abc1234", filePath: "src/a.ts" }]);
        expect(dockRequests).toHaveLength(1);
        expect(gitOps.getLog).toHaveBeenCalledWith(500, undefined, "fix", 0);
        expect(gitOps.getLog).toHaveBeenCalledWith(500, "refs/heads/main", undefined, 0);
        expect(gitOps.getLog).toHaveBeenCalledWith(500, "refs/heads/main", undefined, 1);

        await send({ type: "saveCommitDraft", repositoryRoot: "/repo", message: "new draft" });
        expect(new ChangelistStore(workspaceStore).draft("/repo", "all")).toBe("new draft");

        await send({ type: "stageFiles", paths: ["src/a.ts"] });
        await send({ type: "unstageFiles", paths: ["src/a.ts"] });
        gitOps.getStatus.mockResolvedValue([]);
        const selectedCommitGitOps = makeGitOpsMock();
        gitOps.deriveFor.mockImplementation((root: string) => {
            expect(root).toBe("/repo");
            return selectedCommitGitOps;
        });
        await send({
            type: "commitSelected",
            message: "feat: selected",
            amend: false,
            push: true,
            paths: ["src/a.ts"],
        });
        await send({ type: "commit", message: "feat: commit", amend: false });
        await send({ type: "commitAndPush", message: "feat: push", amend: false });
        await send({ type: "publishBranch" });
        await send({ type: "getLastCommitMessage" });
        await send({ type: "getAmendBranchCommits" });
        showWarningMessage.mockResolvedValueOnce("Rollback");
        await send({ type: "rollback", paths: ["src/a.ts"] });
        await send({ type: "showDiff", path: "src/a.ts" });
        await send({ type: "stashSave", name: "work", paths: ["src/a.ts"] });
        await send({ type: "stashPop", index: 0 });
        await send({ type: "stashApply", index: 0 });
        showWarningMessage.mockResolvedValueOnce("Apply Change");
        await send({
            type: "cherryPickStashFile",
            index: 0,
            stashHash: "a".repeat(40),
            path: "src/a.ts",
            requestId: "undocked-file",
            repositoryRoot: "/repo",
        });
        await send({
            type: "stashUnstash",
            mode: "currentBranch",
            index: 0,
            action: "apply",
            reinstateIndex: true,
            requestId: "undocked-apply",
        });
        await send({
            type: "stashUnstash",
            mode: "branch",
            index: 0,
            branchName: "feature/unstash",
            requestId: "undocked-branch",
        });
        showWarningMessage.mockResolvedValueOnce("Delete");
        await send({ type: "stashDelete", index: 0, requestId: "undocked-delete" });
        showWarningMessage.mockResolvedValueOnce("Clear All Stashes");
        await send({ type: "stashClear", requestId: "undocked-clear" });
        openEditableDiffMock.mockClear();
        openEditableDiffMock.mockResolvedValueOnce(undefined);
        await send({ type: "showStashDiff", index: 0, path: "src/a.ts" });
        await send({ type: "openFile", path: "src/a.ts" });
        showWarningMessage.mockResolvedValueOnce("Delete");
        await send({ type: "deleteFile", path: "src/a.ts" });

        expect(selectedStashGitOps.stageFiles).toHaveBeenCalledWith(["src/a.ts"]);
        expect(selectedStashGitOps.unstageFiles).toHaveBeenCalledWith(["src/a.ts"]);
        expect(gitOps.stageFiles).not.toHaveBeenCalled();
        expect(gitOps.unstageFiles).not.toHaveBeenCalled();
        expect(gitOps.deriveFor).toHaveBeenCalledWith("/repo");
        expect(selectedCommitGitOps.stageFiles).toHaveBeenCalledWith(["src/a.ts"]);
        expect(selectedCommitGitOps.commit).toHaveBeenCalledWith("feat: selected", false, [
            "src/a.ts",
        ]);
        expect(gitOps.commit).not.toHaveBeenCalledWith("feat: selected", false, ["src/a.ts"]);
        expect(selectedCommitGitOps.commit).toHaveBeenCalledWith("feat: commit", false);
        expect(selectedCommitGitOps.commit).toHaveBeenCalledWith("feat: push", false);
        expect(selectedCommitGitOps.commitAndPush).not.toHaveBeenCalled();
        expect(selectedCommitGitOps.push).toHaveBeenCalled();
        expect(executeCommand).toHaveBeenCalledWith("intelligit.publishBranch", "/repo");
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "lastCommitMessage",
            repositoryRoot: "/repo",
            message: "last message",
        });
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "amendBranchCommits",
            repositoryRoot: "/repo",
            commits: [
                {
                    hash: "abc1234".padEnd(40, "0"),
                    shortHash: "abc1234",
                    subject: "feat: amend ctx",
                    date: "2026-02-19T00:00:00Z",
                },
            ],
        });
        expect(selectedCommitGitOps.rollbackFiles).toHaveBeenCalledWith(["src/a.ts"]);
        expect(gitOps.rollbackFiles).not.toHaveBeenCalled();
        expect(executeCommand).toHaveBeenCalledWith("git.openChange", expect.any(Object));
        expect(selectedCommitGitOps.stashSave).toHaveBeenCalledWith(["src/a.ts"], "work");
        expect(selectedCommitGitOps.stashPop).toHaveBeenCalledWith(0);
        expect(selectedCommitGitOps.stashApply).toHaveBeenCalledWith(0);
        expect(selectedCommitGitOps.applyStashFile).toHaveBeenCalledWith(
            0,
            "a".repeat(40),
            "src/a.ts",
        );
        expect(selectedCommitGitOps.stashApply).toHaveBeenCalledWith(0, true);
        expect(selectedCommitGitOps.stashBranch).toHaveBeenCalledWith("feature/unstash", 0);
        expect(selectedCommitGitOps.stashDelete).toHaveBeenCalledWith(0);
        expect(selectedCommitGitOps.stashClear).toHaveBeenCalledTimes(1);
        expect(gitOps.stashSave).not.toHaveBeenCalled();
        expect(gitOps.stashPop).not.toHaveBeenCalled();
        expect(gitOps.stashDelete).not.toHaveBeenCalled();
        expect(
            postMessageSpy.mock.calls
                .map(([message]) => message)
                .filter((message) => message.type === "stashMutationCompleted"),
        ).toEqual([
            { type: "stashMutationCompleted", requestId: "undocked-file" },
            { type: "stashMutationCompleted", requestId: "undocked-apply" },
            { type: "stashMutationCompleted", requestId: "undocked-branch" },
            { type: "stashMutationCompleted", requestId: "undocked-delete" },
            { type: "stashMutationCompleted", requestId: "undocked-clear" },
        ]);
        // A single-file stash diff owns its working-tree document, so the provider sends it to
        // the editable opener with that real URI rather than the read-only unified panel.
        expect(openEditableDiffMock).toHaveBeenCalledWith(
            expect.objectContaining({
                fileUri: expect.objectContaining({ fsPath: "/repo/src/a.ts" }),
                left: expect.objectContaining({ kind: "worktree" }),
                right: expect.objectContaining({ kind: "provider" }),
            }),
            expect.any(Function),
            expect.any(Function),
        );
        // The opener is mocked here, so nothing drives the stash side by itself and the
        // `setDiffData` assertion this replaced could no longer fire. Drive the side directly: it
        // must resolve the stash blob by the stash's stable commit hash, never `stash@{index}`.
        const stashSide = openEditableDiffMock.mock.calls.at(-1)?.[0] as {
            right: { load: (maxOutputBytes: number) => Promise<{ status: string }> };
        };
        await expect(stashSide.right.load(1_000_000)).resolves.toEqual(
            expect.objectContaining({ status: "loaded" }),
        );
        expect(selectedCommitGitOps.getFileContentAtRef).toHaveBeenCalledWith(
            "src/a.ts",
            "stashhash",
        );
        expect(executeCommand).not.toHaveBeenCalledWith(
            "vscode.diff",
            expect.objectContaining({
                scheme: "intelligit-diff",
                path: "/src/a.ts",
                query: expect.stringContaining('"ref":"Local File"'),
            }),
            expect.objectContaining({
                scheme: "intelligit-diff",
                path: "/src/a.ts",
                query: expect.stringContaining('"ref":"Stash {reference}"'),
            }),
            "{path} (Local File <-> Stash {reference})",
            { preview: true },
        );
        expect(deleteFileWithFallback).toHaveBeenCalledWith(
            selectedCommitGitOps,
            expect.any(Object),
            "src/a.ts",
        );
        expect(workingTreeEvents.length).toBeGreaterThanOrEqual(9);
        expect(fileCounts.length).toBeGreaterThan(0);
    });

    it("UndockedViewProvider dispatches shelf mutations for its selected repository", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const shelf = {
            shelve: vi.fn(async () => ({
                status: "ok",
                entries: [],
                shelfId: "shelf-u",
                newGeneration: 2,
            })),
            listShelves: vi.fn(async () => ({
                shelfIds: ["shelf-u"],
                corruptShelfIds: [],
                catalogGeneration: 4,
                shelves: [
                    {
                        id: "shelf-u",
                        generation: 2,
                        metadata: { name: "Undocked shelf", lifecycle: "shelved" },
                        files: [],
                    },
                ],
            })),
            getShelfFiles: vi.fn(async () => []),
            getHealthWarnings: vi.fn(() => []),
            subscribeToRewrites: vi.fn(() => () => undefined),
        };
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento() as unknown as object,
            {},
            undefined,
            { shelfServiceForRepository: () => shelf as never },
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            iconTheme: {
                initIconThemeData: ReturnType<typeof vi.fn>;
                getThemeData: ReturnType<typeof vi.fn>;
                decorateWorkingFiles: ReturnType<typeof vi.fn>;
                getFolderIconsByWorkingFiles: ReturnType<typeof vi.fn>;
                getFolderIconsByPaths: ReturnType<typeof vi.fn>;
                decorateFilePaths: ReturnType<typeof vi.fn>;
            };
            handleMessage: (msg: unknown) => Promise<void>;
        };
        testProvider.panel = { webview: { postMessage: postMessageSpy }, dispose: vi.fn() };
        testProvider.iconTheme = {
            initIconThemeData: vi.fn(async () => undefined),
            getThemeData: vi.fn(() => ({
                folderIcons: { folderIcon: "folder", folderExpandedIcon: "folder-open" },
                iconFonts: [],
            })),
            decorateWorkingFiles: vi.fn(async (files: unknown) => files),
            getFolderIconsByWorkingFiles: vi.fn(async () => ({})),
            getFolderIconsByPaths: vi.fn(async () => ({})),
            decorateFilePaths: vi.fn(async (items: unknown) => items),
        };
        postMessageSpy.mockClear();

        await testProvider.handleMessage.call(provider, {
            type: "shelveSave",
            requestId: "undocked-shelf",
            name: "Undocked shelf",
            paths: ["src/a.ts"],
            silent: true,
            keepLocal: true,
            idempotencyToken: "undocked-token",
            expectedCatalogGeneration: 3,
        });

        expect(shelf.shelve).toHaveBeenCalledWith(
            expect.objectContaining({
                idempotencyToken: "undocked-token",
                expectedCatalogGeneration: 3,
                keepLocal: true,
            }),
        );
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "shelfMutationCompleted",
                requestId: "undocked-shelf",
                status: "ok",
                newCatalogGeneration: 4,
            }),
        );
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "update",
                shelves: [expect.objectContaining({ id: "shelf-u", generation: 2 })],
                catalogGeneration: 4,
                selectedShelfId: "shelf-u",
            }),
        );
        // The mutation re-reads the shelf catalog, so the refresh icon spins for the
        // fetch instead of leaving the panel looking idle while Git runs.
        expect(refreshingStates()).toEqual([true, false]);
    });

    it("UndockedViewProvider hydrates and switches repositories through its own runtime root", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const executor = {
            root: "/repo-a",
            setRoot: vi.fn((root: string) => {
                executor.root = root;
            }),
        };
        const callRoots: string[] = [];
        const gitOps = makeGitOpsMock();
        gitOps.getBranches = vi.fn(async () => {
            callRoots.push(`branches:${executor.root}`);
            return makeBranchesForRoot(executor.root);
        });
        gitOps.getLog = vi.fn(async () => {
            callRoots.push(`log:${executor.root}`);
            return [];
        });
        gitOps.getUnpushedCommitHashes = vi.fn(async () => {
            callRoots.push(`unpushed:${executor.root}`);
            return [];
        });
        gitOps.getStatus = vi.fn(async () => {
            callRoots.push(`status:${executor.root}`);
            return [];
        });
        gitOps.getRemotes = vi.fn(async () => {
            callRoots.push(`remotes:${executor.root}`);
            return ["origin"];
        });
        gitOps.listStashes = vi.fn(async () => {
            callRoots.push(`stashes:${executor.root}`);
            return [];
        });
        gitOps.deriveFor.mockImplementation((root: string) => ({
            ...gitOps,
            getBranches: vi.fn(async () => {
                callRoots.push(`branches:${root}`);
                return makeBranchesForRoot(root);
            }),
            getRemotes: vi.fn(async () => {
                callRoots.push(`remotes:${root}`);
                return ["origin"];
            }),
            getStatus: vi.fn(async () => {
                callRoots.push(`status:${root}`);
                return [];
            }),
            listStashes: vi.fn(async () => {
                callRoots.push(`stashes:${root}`);
                return [];
            }),
            hasWholeIndexOperationInProgress: vi.fn(async () => false),
        }));
        const workspaceStore = createMemento({ "commitDraft:/repo-a": "draft A" });
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            { fsPath: "/repo-a", path: "/repo-a" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            workspaceStore as unknown as object,
            {},
            undefined,
            {
                executor,
                repositories: [
                    { root: "/repo-a", label: "Repo A" },
                    { root: "/repo-b", label: "Repo B" },
                ],
                selectedRepositoryRoot: "/repo-a",
                loadRepositoryData: async () => ({
                    branches: await gitOps.getBranches(),
                    worktrees: [],
                }),
                onSelectedRepositoryRootChanged: async (root: string) => {
                    await workspaceStore.update("intelligit.undockedSelectedRepositoryRoot", root);
                },
            },
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            iconTheme: {
                initIconThemeData: ReturnType<typeof vi.fn>;
                getFolderIconsByBranches: ReturnType<typeof vi.fn>;
                getThemeData: ReturnType<typeof vi.fn>;
                decorateWorkingFiles: ReturnType<typeof vi.fn>;
                getFolderIconsByWorkingFiles: ReturnType<typeof vi.fn>;
                getFolderIconsByPaths: ReturnType<typeof vi.fn>;
                decorateFilePaths: ReturnType<typeof vi.fn>;
                decorateCommitDetailWithFolderIcons: ReturnType<typeof vi.fn>;
                dispose: ReturnType<typeof vi.fn>;
            };
            handleMessage: (msg: unknown) => Promise<void>;
        };
        testProvider.panel = {
            webview: { postMessage: postMessageSpy },
            dispose: vi.fn(),
        };
        testProvider.iconTheme = {
            initIconThemeData: vi.fn(async () => undefined),
            getFolderIconsByBranches: vi.fn(async () => ({})),
            getThemeData: vi.fn(() => ({
                folderIcons: { folderIcon: "folder", folderExpandedIcon: "folder-open" },
                iconFonts: [],
            })),
            decorateWorkingFiles: vi.fn(async (files: unknown) => files),
            getFolderIconsByWorkingFiles: vi.fn(async () => ({})),
            getFolderIconsByPaths: vi.fn(async () => ({})),
            decorateFilePaths: vi.fn(async (items: unknown) => items),
            decorateCommitDetailWithFolderIcons: vi.fn(async (detail: unknown) => ({
                detail,
                folderIconsByName: {},
            })),
            dispose: vi.fn(),
        };
        const send = (msg: unknown) => testProvider.handleMessage.call(provider, msg);

        postMessageSpy.mockClear();
        await send({ type: "ready" });
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "repositories",
            repositories: [
                { root: "/repo-a", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            selectedRepositoryRoot: "/repo-a",
            repositorySwitch: expect.any(Number),
        });
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "restoreCommitDraft",
            repositoryRoot: "/repo-a",
            message: "draft A",
        });

        postMessageSpy.mockClear();
        callRoots.length = 0;
        await send({ type: "selectRepository", repositoryRoot: "/repo-b" });

        expect(executor.setRoot).toHaveBeenCalledWith("/repo-b");
        expect(workspaceStore.update).toHaveBeenCalledWith(
            "intelligit.undockedSelectedRepositoryRoot",
            "/repo-b",
        );
        expect(callRoots).toEqual(
            expect.arrayContaining(["branches:/repo-b", "log:/repo-b", "status:/repo-b"]),
        );
        expect(callRoots).not.toEqual(expect.arrayContaining(["log:/repo-a", "status:/repo-a"]));
        // The Checks tab's repository key: without it the tab keeps asking under /repo-a and
        // the host, now on /repo-b, answers none of those requests.
        expect(postMessageSpy, "the new selection reaches the webview").toHaveBeenCalledWith({
            type: "repositories",
            repositories: [
                { root: "/repo-a", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            selectedRepositoryRoot: "/repo-b",
            repositorySwitch: expect.any(Number),
        });
        const restoreMessages = postMessageSpy.mock.calls
            .map(([message]) => message)
            .filter(
                (
                    message,
                ): message is {
                    type: "restoreCommitDraft";
                    repositoryRoot: string;
                    message: string;
                } =>
                    typeof message === "object" &&
                    message !== null &&
                    "type" in message &&
                    message.type === "restoreCommitDraft",
            );
        expect(restoreMessages.at(-1)).toEqual({
            type: "restoreCommitDraft",
            repositoryRoot: "/repo-b",
            message: "",
        });
        expect(restoreMessages).not.toContainEqual({
            type: "restoreCommitDraft",
            repositoryRoot: "/repo-a",
            message: "draft A",
        });

        postMessageSpy.mockClear();
        callRoots.length = 0;
        executor.setRoot.mockClear();
        provider.setRepositories([{ root: "/repo-a", label: "Repo A" }], "/repo-a");
        for (let index = 0; index < 12; index += 1) {
            await flushMicrotasks();
            if (
                postMessageSpy.mock.calls.some(([message]) =>
                    expect
                        .objectContaining({
                            type: "restoreCommitDraft",
                            repositoryRoot: "/repo-a",
                            message: "draft A",
                        })
                        .asymmetricMatch(message),
                )
            ) {
                break;
            }
        }

        expect(executor.setRoot).toHaveBeenCalledWith("/repo-a");
        expect(callRoots).toEqual(
            expect.arrayContaining(["branches:/repo-a", "log:/repo-a", "status:/repo-a"]),
        );
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "restoreCommitDraft",
            repositoryRoot: "/repo-a",
            message: "draft A",
        });

        executor.setRoot.mockClear();
        await expect(
            send({ type: "selectRepository", repositoryRoot: "/missing" }),
        ).rejects.toThrow("Unknown repository root received from webview.");
        expect(executor.setRoot).not.toHaveBeenCalled();
        provider.dispose();
    });

    it("UndockedViewProvider re-keys the webview before a repository preference write that fails", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const executor = { root: "/repo-a", setRoot: vi.fn() };
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock("/repo-a") as unknown as object,
            { fsPath: "/repo-a", path: "/repo-a" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento() as unknown as object,
            {},
            undefined,
            {
                executor,
                repositories: [
                    { root: "/repo-a", label: "Repo A" },
                    { root: "/repo-b", label: "Repo B" },
                ],
                selectedRepositoryRoot: "/repo-a",
                onSelectedRepositoryRootChanged: async () => {
                    throw new Error("preference write failed");
                },
            },
        );
        const testProvider = provider as unknown as {
            panel: { webview: { postMessage: typeof postMessageSpy }; dispose: () => void };
            iconTheme: { getThemeData: () => unknown; dispose: () => void };
            handleMessage: (msg: unknown) => Promise<void>;
        };
        testProvider.panel = { webview: { postMessage: postMessageSpy }, dispose: vi.fn() };
        testProvider.iconTheme = {
            dispose: vi.fn(),
            getThemeData: () => ({
                folderIcons: { folderIcon: "folder", folderExpandedIcon: "folder-open" },
                iconFonts: [],
            }),
        };
        postMessageSpy.mockClear();

        await expect(
            testProvider.handleMessage.call(provider, {
                type: "selectRepository",
                repositoryRoot: "/repo-b",
            }),
        ).rejects.toThrow("preference write failed");

        // The host already serves /repo-b, so a Checks request still keyed to /repo-a would get
        // no reply and the tab would keep loading.
        expect(executor.setRoot).toHaveBeenCalledWith("/repo-b");
        expect(
            postMessageSpy,
            "the new key reaches the pane after a failed preference write",
        ).toHaveBeenCalledWith(
            expect.objectContaining({ type: "repositories", selectedRepositoryRoot: "/repo-b" }),
        );
        expect(
            postMessageSpy,
            "the old selection is cleared after a failed preference write",
        ).toHaveBeenCalledWith({ type: "clearCommitDetail" });
        provider.dispose();
    });

    it("UndockedViewProvider ignores stale repository switch completions", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const executor = {
            root: "/repo-a",
            setRoot: vi.fn((root: string) => {
                executor.root = root;
            }),
        };
        const callRoots: string[] = [];
        type BranchRows = ReturnType<typeof makeBranchesForRoot>;
        let resolveRepoB!: (value: { branches: BranchRows; worktrees: never[] }) => void;
        const repoBBranches = new Promise<{ branches: BranchRows; worktrees: never[] }>(
            (resolve) => {
                resolveRepoB = resolve;
            },
        );
        const gitOps = makeGitOpsMock();
        gitOps.getLog = vi.fn(async () => {
            callRoots.push(`log:${executor.root}`);
            return [];
        });
        gitOps.getUnpushedCommitHashes = vi.fn(async () => {
            callRoots.push(`unpushed:${executor.root}`);
            return [];
        });
        gitOps.getStatus = vi.fn(async () => {
            callRoots.push(`status:${executor.root}`);
            return [];
        });
        gitOps.deriveFor.mockImplementation((root: string) => ({
            ...gitOps,
            getStatus: vi.fn(async () => {
                callRoots.push(`status:${root}`);
                return [];
            }),
            hasWholeIndexOperationInProgress: vi.fn(async () => false),
        }));
        const workspaceStore = createMemento({ "commitDraft:/repo-a": "draft A" });
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            { fsPath: "/repo-a", path: "/repo-a" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            workspaceStore as unknown as object,
            {},
            undefined,
            {
                executor,
                repositories: [
                    { root: "/repo-a", label: "Repo A" },
                    { root: "/repo-b", label: "Repo B" },
                ],
                selectedRepositoryRoot: "/repo-a",
                loadRepositoryData: async (root: string) =>
                    root === "/repo-b"
                        ? repoBBranches
                        : { branches: makeBranchesForRoot(root), worktrees: [] },
                onSelectedRepositoryRootChanged: async (root: string) => {
                    await workspaceStore.update("intelligit.undockedSelectedRepositoryRoot", root);
                },
            },
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            iconTheme: {
                initIconThemeData: ReturnType<typeof vi.fn>;
                getFolderIconsByBranches: ReturnType<typeof vi.fn>;
                getThemeData: ReturnType<typeof vi.fn>;
                decorateWorkingFiles: ReturnType<typeof vi.fn>;
                getFolderIconsByWorkingFiles: ReturnType<typeof vi.fn>;
                getFolderIconsByPaths: ReturnType<typeof vi.fn>;
                decorateFilePaths: ReturnType<typeof vi.fn>;
                dispose: ReturnType<typeof vi.fn>;
            };
            handleMessage: (msg: unknown) => Promise<void>;
        };
        testProvider.panel = {
            webview: { postMessage: postMessageSpy },
            dispose: vi.fn(),
        };
        testProvider.iconTheme = {
            initIconThemeData: vi.fn(async () => undefined),
            getFolderIconsByBranches: vi.fn(async () => ({})),
            getThemeData: vi.fn(() => ({
                folderIcons: { folderIcon: "folder", folderExpandedIcon: "folder-open" },
                iconFonts: [],
            })),
            decorateWorkingFiles: vi.fn(async (files: unknown) => files),
            getFolderIconsByWorkingFiles: vi.fn(async () => ({})),
            getFolderIconsByPaths: vi.fn(async () => ({})),
            decorateFilePaths: vi.fn(async (items: unknown) => items),
            dispose: vi.fn(),
        };
        const send = (msg: unknown) => testProvider.handleMessage.call(provider, msg);

        const repoBSwitch = send({ type: "selectRepository", repositoryRoot: "/repo-b" });
        await flushMicrotasks();
        const repoASwitch = send({ type: "selectRepository", repositoryRoot: "/repo-a" });
        await repoASwitch;
        resolveRepoB({ branches: makeBranchesForRoot("/repo-b"), worktrees: [] });
        await repoBSwitch;

        expect(callRoots).toEqual(expect.arrayContaining(["log:/repo-a", "status:/repo-a"]));
        expect(callRoots).not.toEqual(expect.arrayContaining(["log:/repo-b", "status:/repo-b"]));
        expect(workspaceStore.get("intelligit.undockedSelectedRepositoryRoot")).toBe("/repo-a");
        provider.dispose();
    });

    it("UndockedViewProvider drops stale commit-check replies after cache scope changes", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento() as unknown as object,
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            handleMessage: (msg: unknown) => Promise<void>;
        };
        testProvider.panel = {
            webview: { postMessage: postMessageSpy },
            dispose: vi.fn(),
        };
        let resolveFirst!: (value: unknown) => void;
        let markFirstFetchStarted!: () => void;
        const firstFetchStarted = new Promise<void>((resolve) => {
            markFirstFetchStarted = resolve;
        });
        providerGetChecks.mockReset();
        providerGetChecks
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        markFirstFetchStarted();
                        resolveFirst = resolve;
                    }),
            )
            .mockResolvedValueOnce({
                hash: "abc1234",
                state: "success",
                summary: "All checks passed",
                items: [],
            });
        postMessageSpy.mockClear();

        const staleRequest = testProvider.handleMessage.call(provider, {
            type: "requestVisibleCommitChecks",
            hashes: ["abc1234"],
        });
        await firstFetchStarted;
        provider.clearChecksCache();
        resolveFirst({
            hash: "abc1234",
            state: "pending",
            summary: "Checks pending",
            items: [],
        });
        await staleRequest;

        expect(lastCommitChecksSnapshot()).toBeUndefined();

        await testProvider.handleMessage.call(provider, {
            type: "requestVisibleCommitChecks",
            hashes: ["abc1234"],
        });
        expect(lastCommitChecksSnapshot()).toEqual(expect.objectContaining({ state: "success" }));
        expect(providerGetChecks).toHaveBeenCalledTimes(2);
        provider.dispose();
    });

    it("UndockedViewProvider tells its Checks tab to ask again after a credential change", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento() as unknown as object,
        );
        const posts = vi.fn(async () => true);
        (provider as unknown as { panel: object }).panel = {
            webview: { postMessage: posts },
            dispose: vi.fn(),
        };

        provider.clearChecksCache();

        expect(posts).toHaveBeenCalledWith({ type: "commitCiDetailInvalidated" });
        provider.dispose();
    });

    it("UndockedViewProvider forwards forced commit-check refreshes", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento() as unknown as object,
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            handleMessage: (msg: unknown) => Promise<void>;
        };
        testProvider.panel = {
            webview: { postMessage: postMessageSpy },
            dispose: vi.fn(),
        };
        providerGetChecks.mockReset();
        providerGetChecks
            .mockResolvedValueOnce({
                hash: "abc1234",
                state: "pending",
                summary: "Checks pending",
                items: [],
            })
            .mockResolvedValueOnce({
                hash: "abc1234",
                state: "success",
                summary: "All checks passed",
                items: [],
            });
        postMessageSpy.mockClear();

        await testProvider.handleMessage.call(provider, {
            type: "requestVisibleCommitChecks",
            hashes: ["abc1234"],
        });
        await testProvider.handleMessage.call(provider, {
            type: "requestVisibleCommitChecks",
            hashes: ["abc1234"],
            force: true,
        });

        expect(providerGetChecks).toHaveBeenCalledTimes(2);
        expect(lastCommitChecksSnapshot()).toEqual(expect.objectContaining({ state: "success" }));
        provider.dispose();
    });

    it("UndockedViewProvider deduplicates visible commit-check hashes", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento() as unknown as object,
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            handleMessage: (msg: unknown) => Promise<void>;
        };
        testProvider.panel = {
            webview: { postMessage: postMessageSpy },
            dispose: vi.fn(),
        };
        providerGetChecks.mockReset();
        providerGetChecks.mockImplementation(async (hash: string) => ({
            hash,
            state: "success",
            summary: "All checks passed",
            items: [],
        }));
        postMessageSpy.mockClear();

        await testProvider.handleMessage.call(provider, {
            type: "requestVisibleCommitChecks",
            hashes: ["abc1234", "abc1234", "def5678"],
        });

        const snapshots = postMessageSpy.mock.calls
            .map(([message]) => message)
            .filter(
                (message): message is { type: "setCommitChecks"; snapshot: { hash: string } } =>
                    typeof message === "object" &&
                    message !== null &&
                    "type" in message &&
                    message.type === "setCommitChecks",
            )
            .map((message) => message.snapshot.hash);
        expect(snapshots).toEqual(["abc1234", "def5678"]);
        expect(providerGetChecks).toHaveBeenCalledTimes(2);
        provider.dispose();
    });

    it("UndockedViewProvider replaces stale visible commit-check demand", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento() as unknown as object,
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            handleMessage: (msg: unknown) => Promise<void>;
        };
        testProvider.panel = {
            webview: { postMessage: postMessageSpy },
            dispose: vi.fn(),
        };
        // One more hash than the fan-out's concurrency limit: every call hangs until resolved
        // below, so the last hash can only be left unstarted by the newer (empty) demand racing
        // it — not by running out of mocked responses.
        const hashes = ["aaa1111", "bbb2222", "ccc3333", "ddd4444", "eee5555"];
        expect(hashes.length).toBe(COMMIT_CHECK_FANOUT_LIMIT + 1);
        const resolvers: Array<() => void> = [];
        providerGetChecks.mockReset();
        providerGetChecks.mockImplementation(
            (hash: string) =>
                new Promise((resolve) => {
                    resolvers.push(() =>
                        resolve({
                            hash,
                            state: "success",
                            summary: "All checks passed",
                            items: [],
                        }),
                    );
                }),
        );
        postMessageSpy.mockClear();

        const firstDemand = testProvider.handleMessage.call(provider, {
            type: "requestVisibleCommitChecks",
            hashes,
        });
        await vi.waitFor(() =>
            expect(providerGetChecks).toHaveBeenCalledTimes(COMMIT_CHECK_FANOUT_LIMIT),
        );
        await testProvider.handleMessage.call(provider, {
            type: "requestVisibleCommitChecks",
            hashes: [],
        });
        // Drain until the workers stop registering deferreds, not once: freeing a worker lets it
        // claim another hash several awaits later. Quiescence is the signal rather than a fixed
        // tick count, so an implementation that wrongly keeps claiming fails the count assertion
        // below instead of hanging this test on a deferred nobody ever resolves.
        for (let round = 0, quiet = 0; round < 400 && quiet < 20; round += 1) {
            const pending = resolvers.splice(0);
            for (const resolve of pending) resolve();
            quiet = pending.length === 0 ? quiet + 1 : 0;
            await Promise.resolve();
        }
        await firstDemand;

        // Exactly the concurrency limit started; the newer (empty) demand cancelled the
        // (limit + 1)th hash before any worker claimed it, and every in-flight reply lost its
        // generation by the time it resolved, so none of them reach the webview.
        expect(providerGetChecks).toHaveBeenCalledTimes(COMMIT_CHECK_FANOUT_LIMIT);
        expect(providerGetChecks).not.toHaveBeenCalledWith("eee5555");
        expect(postMessageSpy).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: "setCommitChecks" }),
        );
        provider.dispose();
    });

    it("UndockedViewProvider keeps outstanding viewport demand alive across a force retry", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento() as unknown as object,
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            handleMessage: (msg: unknown) => Promise<void>;
        };
        testProvider.panel = {
            webview: { postMessage: postMessageSpy },
            dispose: vi.fn(),
        };
        // A force retry is always a SUBSET of the viewport already demanded: CommitList's ladder
        // re-requests only the hashes whose snapshot has come due. Treating it as a newer viewport
        // would cancel every hash it does not name, and nothing re-requests those — the viewport
        // effect re-posts only when the hash list or visibility changes, and the retry scheduler
        // skips "loading" entries. Those badges would sit on the spinner until the user scrolled.
        const hashes = ["aaa1111", "bbb2222", "ccc3333", "ddd4444", "eee5555"];
        expect(hashes.length).toBe(COMMIT_CHECK_FANOUT_LIMIT + 1);
        const resolvers: Array<() => void> = [];
        providerGetChecks.mockReset();
        providerGetChecks.mockImplementation(
            (hash: string) =>
                new Promise((resolve) => {
                    resolvers.push(() =>
                        resolve({
                            hash,
                            state: "success",
                            summary: "All checks passed",
                            items: [],
                        }),
                    );
                }),
        );
        postMessageSpy.mockClear();

        let viewportSettled = false;
        const viewportDemand = testProvider.handleMessage
            .call(provider, { type: "requestVisibleCommitChecks", hashes })
            .then(() => {
                viewportSettled = true;
            });
        await vi.waitFor(() =>
            expect(providerGetChecks).toHaveBeenCalledTimes(COMMIT_CHECK_FANOUT_LIMIT),
        );

        // Exactly what the ladder emits: one due hash, forced, while the rest are still in flight.
        let retrySettled = false;
        const retryDemand = testProvider.handleMessage
            .call(provider, {
                type: "requestVisibleCommitChecks",
                hashes: [hashes[0]],
                force: true,
            })
            .then(() => {
                retrySettled = true;
            });

        // Freeing a worker lets it claim the next hash and register a new resolver, so drain in
        // rounds. Bounded, so a regression fails on the assertion below rather than by hanging.
        for (let round = 0; round < 20 && !(viewportSettled && retrySettled); round += 1) {
            for (const resolve of resolvers.splice(0)) resolve();
            // A full task turn, so every await between a freed worker and its next fetch drains.
            await new Promise<void>((done) => setImmediate(done));
        }
        await viewportDemand;
        await retryDemand;

        expect(providerGetChecks).toHaveBeenCalledWith("eee5555");
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "setCommitChecks",
                snapshot: expect.objectContaining({ hash: "eee5555" }),
            }),
        );
        provider.dispose();
    });

    it("UndockedViewProvider invalidates visible demand when the panel disposes", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as ConstructorParameters<
                typeof UndockedViewProvider
            >[0],
            makeGitOpsMock() as unknown as ConstructorParameters<typeof UndockedViewProvider>[1],
            { fsPath: "/repo", path: "/repo" } as unknown as ConstructorParameters<
                typeof UndockedViewProvider
            >[2],
            makeCredentialStore() as unknown as ConstructorParameters<
                typeof UndockedViewProvider
            >[3],
            createMemento() as unknown as ConstructorParameters<typeof UndockedViewProvider>[4],
        );
        provider.open();
        const panel = createdWebviewPanels.at(-1);
        expect(panel).toBeDefined();
        // One more hash than the fan-out's concurrency limit: every call hangs until resolved
        // below, so the last hash can only be left unstarted by disposal racing it — not by
        // running out of mocked responses.
        const hashes = ["aaa1111", "bbb2222", "ccc3333", "ddd4444", "eee5555"];
        expect(hashes.length).toBe(COMMIT_CHECK_FANOUT_LIMIT + 1);
        const resolvers: Array<() => void> = [];
        providerGetChecks.mockReset();
        providerGetChecks.mockImplementation(
            (hash: string) =>
                new Promise((resolve) => {
                    resolvers.push(() =>
                        resolve({
                            hash,
                            state: "success",
                            summary: "All checks passed",
                            items: [],
                        }),
                    );
                }),
        );
        postMessageSpy.mockClear();

        const demand = panel!.send({
            type: "requestVisibleCommitChecks",
            hashes,
        });
        await vi.waitFor(() =>
            expect(providerGetChecks).toHaveBeenCalledTimes(COMMIT_CHECK_FANOUT_LIMIT),
        );
        panel!.dispose();
        // Drain until the workers stop registering deferreds, not once: freeing a worker lets it
        // claim another hash several awaits later. Quiescence is the signal rather than a fixed
        // tick count, so an implementation that wrongly keeps claiming fails the count assertion
        // below instead of hanging this test on a deferred nobody ever resolves.
        for (let round = 0, quiet = 0; round < 400 && quiet < 20; round += 1) {
            const pending = resolvers.splice(0);
            for (const resolve of pending) resolve();
            quiet = pending.length === 0 ? quiet + 1 : 0;
            await Promise.resolve();
        }
        await demand;

        expect(providerGetChecks).toHaveBeenCalledTimes(COMMIT_CHECK_FANOUT_LIMIT);
        expect(providerGetChecks).not.toHaveBeenCalledWith("eee5555");
        expect(postMessageSpy).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: "setCommitChecks" }),
        );
        provider.dispose();
    });

    it("UndockedViewProvider invalidates visible demand when a filter replaces hash scope", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const gitOps = makeGitOpsMock();
        const loadedCommits = [
            {
                hash: "aaa1111",
                shortHash: "aaa1111",
                message: "first visible commit",
                author: "Mahesh",
                email: "m@example.com",
                date: "2026-02-19T00:00:00Z",
                parentHashes: [],
                refs: [],
            },
            {
                hash: "bbb2222",
                shortHash: "bbb2222",
                message: "second visible commit",
                author: "Mahesh",
                email: "m@example.com",
                date: "2026-02-18T00:00:00Z",
                parentHashes: [],
                refs: [],
            },
        ];
        let resolveFilteredLog!: (commits: typeof loadedCommits) => void;
        gitOps.getLog.mockResolvedValueOnce(loadedCommits).mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFilteredLog = resolve;
                }),
        );
        gitOps.getUnpushedCommitHashes.mockResolvedValue([]);
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento() as unknown as object,
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            handleMessage: (msg: unknown) => Promise<void>;
        };
        testProvider.panel = {
            webview: { postMessage: postMessageSpy },
            dispose: vi.fn(),
        };
        await testProvider.handleMessage.call(provider, { type: "ready" });
        let resolveFirst!: (snapshot: {
            hash: string;
            state: "success";
            summary: string;
            items: never[];
        }) => void;
        providerGetChecks.mockReset();
        providerGetChecks
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveFirst = resolve;
                    }),
            )
            .mockImplementation(async (hash: string) => ({
                hash,
                state: "success",
                summary: "All checks passed",
                items: [],
            }));
        postMessageSpy.mockClear();

        const firstDemand = testProvider.handleMessage.call(provider, {
            type: "requestVisibleCommitChecks",
            hashes: ["aaa1111", "bbb2222"],
        });
        await vi.waitFor(() => expect(providerGetChecks).toHaveBeenCalledWith("aaa1111"));
        const filterChange = testProvider.handleMessage.call(provider, {
            type: "filterText",
            text: "second",
        });
        await vi.waitFor(() => expect(gitOps.getLog).toHaveBeenCalledTimes(2));
        resolveFirst({
            hash: "aaa1111",
            state: "success",
            summary: "All checks passed",
            items: [],
        });
        await firstDemand;
        resolveFilteredLog([loadedCommits[1]]);
        await filterChange;

        // Both hashes fit within the fan-out's concurrency limit, so bbb2222 starts alongside
        // aaa1111 instead of waiting behind it; the filter's newer generation still discards
        // aaa1111's stale reply before it reaches the webview.
        expect(providerGetChecks).toHaveBeenCalledTimes(2);
        expect(postMessageSpy).not.toHaveBeenCalledWith(
            expect.objectContaining({
                type: "setCommitChecks",
                snapshot: expect.objectContaining({ hash: "aaa1111" }),
            }),
        );
        provider.dispose();
    });

    it("UndockedViewProvider rejects more than 200 visible commit-check hashes", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento() as unknown as object,
        );
        const testProvider = provider as unknown as {
            handleMessage: (msg: unknown) => Promise<void>;
        };

        await expect(
            testProvider.handleMessage.call(provider, {
                type: "requestVisibleCommitChecks",
                hashes: Array.from({ length: 201 }, (_, index) => index.toString(16)),
            }),
        ).rejects.toThrow("Too many visible commit-check hashes.");
        expect(providerGetChecks).not.toHaveBeenCalled();
        provider.dispose();
    });

    it("UndockedViewProvider skips GitHub checks for loaded unpushed commits", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const gitOps = makeGitOpsMock();
        gitOps.getUnpushedCommitHashes.mockResolvedValue(["abc1234"]);
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento() as unknown as object,
        );
        const testProvider = provider as unknown as {
            panel: {
                webview: { postMessage: typeof postMessageSpy };
                dispose: ReturnType<typeof vi.fn>;
            };
            handleMessage: (msg: unknown) => Promise<void>;
        };
        testProvider.panel = {
            webview: { postMessage: postMessageSpy },
            dispose: vi.fn(),
        };
        providerGetChecks.mockReset();
        postMessageSpy.mockClear();

        await testProvider.handleMessage.call(provider, { type: "ready" });
        postMessageSpy.mockClear();
        await testProvider.handleMessage.call(provider, {
            type: "requestVisibleCommitChecks",
            hashes: ["abc1234"],
        });

        expect(providerGetChecks).not.toHaveBeenCalled();
        expect(lastCommitChecksSnapshot()).toEqual(expect.objectContaining({ state: "none" }));
        provider.dispose();
    });

    it("CommitGraphViewProvider shows repository labels in the sidebar graph description only when enabled", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const sidebarProvider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            makeCredentialStore() as unknown as object,
            {
                scriptFile: "webview-compactcommitgraph.js",
                title: "Graph",
                showRepositoryLabel: true,
            },
        );
        const sidebarWebview = createWebviewView();

        sidebarProvider.setRepositoryLabel("repo-a");
        sidebarProvider.resolveWebviewView(
            sidebarWebview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        expect(sidebarWebview.view.description).toBe("(repo-a)");
        await sidebarWebview.send({ type: "ready" });

        sidebarProvider.setRepositoryLabel("repo-b");
        expect(sidebarWebview.view.description).toBe("(repo-b)");
        sidebarProvider.setShowRepositoryLabel(false);
        expect(sidebarWebview.view.description).toBeUndefined();
        sidebarProvider.setShowRepositoryLabel(true);
        expect(sidebarWebview.view.description).toBe("(repo-b)");

        const fullGraphProvider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            makeCredentialStore() as unknown as object,
            { title: "Graph" },
        );
        const fullGraphWebview = createWebviewView();

        fullGraphProvider.resolveWebviewView(
            fullGraphWebview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        fullGraphProvider.setRepositoryLabel("repo-a");
        expect(fullGraphWebview.view.description).toBeUndefined();
    });

    it("CommitGraphViewProvider handles webview events and refresh/load flows", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();

        const selected = vi.fn();
        const branchFilter = vi.fn();
        const branchAction = vi.fn();
        const commitAction = vi.fn();
        const openCommitFileDiff = vi.fn();

        provider.onCommitSelected(selected);
        provider.onBranchFilterChanged(branchFilter);
        provider.onBranchAction(branchAction);
        provider.onCommitAction(commitAction);
        provider.onOpenCommitFileDiff(openCommitFileDiff);

        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        provider.setRepositoryLabel("pycharm-git-for-vscode");
        expect(webview.view.description).toBeUndefined();
        await webview.send({ type: "ready" });
        expect(gitOps.getLog).toHaveBeenCalled();

        provider.setBranches([
            {
                name: "main",
                hash: "abc",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
        ]);
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({ type: "setBranches" }),
        );

        await webview.send({ type: "selectCommit", hash: "abc1234" });
        expect(selected).toHaveBeenCalledWith("abc1234");

        await webview.send({ type: "filterBranch", branch: "main" });
        expect(branchFilter).toHaveBeenCalledWith("main");
        expect(postMessageSpy).toHaveBeenCalledWith({ type: "setFilterText", text: "" });

        await webview.send({
            type: "branchAction",
            action: "checkout",
            branchName: "main",
            isRemote: false,
        });
        expect(branchAction).toHaveBeenCalledWith({
            action: "checkout",
            branchName: "main",
            isRemote: false,
        });

        await webview.send({ type: "commitAction", action: "copyRevision", hash: "abc1234" });
        expect(commitAction).toHaveBeenCalledWith({
            action: "copyRevision",
            hash: "abc1234",
        });

        await webview.send({
            type: "openCommitFileDiff",
            commitHash: "abc1234",
            filePath: "src/file.ts",
        });
        expect(openCommitFileDiff).toHaveBeenCalledWith({
            commitHash: "abc1234",
            filePath: "src/file.ts",
        });

        const logCallsBeforePagedFetch = gitOps.getLog.mock.calls.length;
        await webview.send({ type: "filterText", text: "feat" });
        await webview.send({ type: "loadMore" });
        expect(gitOps.getLog.mock.calls.length - logCallsBeforePagedFetch).toBe(2);

        provider.resetFilters();
        expect(postMessageSpy).toHaveBeenCalledWith({ type: "setSelectedBranch", branch: null });
        expect(postMessageSpy).toHaveBeenCalledWith({ type: "setFilterText", text: "" });
        await provider.refresh();
        expect(gitOps.getLog.mock.calls.at(-1)?.[1]).toBeUndefined();
        expect(gitOps.getLog.mock.calls.at(-1)?.[2]).toBeUndefined();

        gitOps.getLog.mockRejectedValueOnce(new Error("git failed"));
        await provider.refresh();
        expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("Git log error"));

        provider.dispose();
    });

    it("CommitGraphViewProvider sends initial and changed host visibility to the webview", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        postMessageSpy.mockClear();
        await webview.send({ type: "ready" });
        expect(postMessageSpy).toHaveBeenCalledWith({ type: "setViewVisibility", visible: true });

        postMessageSpy.mockClear();
        webview.setVisible(false);
        expect(postMessageSpy).toHaveBeenCalledWith({ type: "setViewVisibility", visible: false });

        postMessageSpy.mockClear();
        webview.setVisible(true);
        expect(postMessageSpy).toHaveBeenCalledWith({ type: "setViewVisibility", visible: true });

        provider.dispose();
    });

    it("UndockedViewProvider sends initial and changed panel visibility to the webview", async () => {
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const provider = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as ConstructorParameters<
                typeof UndockedViewProvider
            >[0],
            makeGitOpsMock() as unknown as ConstructorParameters<typeof UndockedViewProvider>[1],
            { fsPath: "/repo", path: "/repo" } as unknown as ConstructorParameters<
                typeof UndockedViewProvider
            >[2],
            makeCredentialStore() as unknown as ConstructorParameters<
                typeof UndockedViewProvider
            >[3],
            createMemento() as unknown as ConstructorParameters<typeof UndockedViewProvider>[4],
        );
        provider.open();
        const panel = createdWebviewPanels.at(-1);
        expect(panel).toBeDefined();

        postMessageSpy.mockClear();
        await panel!.send({ type: "ready" });
        expect(postMessageSpy).toHaveBeenCalledWith({ type: "setViewVisibility", visible: true });

        postMessageSpy.mockClear();
        panel!.setViewState(false);
        expect(postMessageSpy).toHaveBeenCalledWith({ type: "setViewVisibility", visible: false });

        postMessageSpy.mockClear();
        panel!.setViewState(true);
        expect(postMessageSpy).toHaveBeenCalledWith({ type: "setViewVisibility", visible: true });

        provider.dispose();
    });

    it("CommitGraphViewProvider serves a cached pending snapshot until a forced refresh", async () => {
        // Production wiring uses a non-zero TTL (DEFAULT_COMMIT_CHECKS_TTL_MS ~15s), so two
        // back-to-back requests for the same hash within that window serve cache rather than
        // re-fetching on every webview re-render. The after-TTL re-fetch is covered by the
        // coordinator unit tests with a fake clock; here we guard the throttle end-to-end.
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        // Drop the shared beforeEach impl and any once-values a prior test left unconsumed
        // (clearAllMocks does not drain the mockResolvedValueOnce queue, and the TTL means
        // each test now makes a single call, so an unused second value would leak forward).
        // A second mock value proves the cache is what suppresses the re-fetch: if the TTL
        // were ignored, the second send would consume it and post "success".
        providerGetChecks.mockReset();
        providerGetChecks
            .mockResolvedValueOnce({
                hash: "abc1234",
                state: "pending",
                summary: "Checks pending",
                items: [],
            })
            .mockResolvedValueOnce({
                hash: "abc1234",
                state: "success",
                summary: "All checks passed",
                items: [],
            });

        await webview.send({ type: "requestVisibleCommitChecks", hashes: ["abc1234"] });
        await webview.send({ type: "requestVisibleCommitChecks", hashes: ["abc1234"] });

        expect(providerGetChecks).toHaveBeenCalledTimes(1);
        expect(postMessageSpy).toHaveBeenLastCalledWith({
            type: "setCommitChecks",
            snapshot: expect.objectContaining({ state: "pending" }),
        });

        await webview.send({
            type: "requestVisibleCommitChecks",
            hashes: ["abc1234"],
            force: true,
        });

        expect(providerGetChecks).toHaveBeenCalledTimes(2);
        expect(postMessageSpy).toHaveBeenLastCalledWith({
            type: "setCommitChecks",
            snapshot: expect.objectContaining({ state: "success" }),
        });
        provider.dispose();
    });

    it("CommitGraphViewProvider serves a cached none snapshot for a sub-poll burst (TTL throttle)", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        // See the pending test above: reset the shared spy so a leftover once-value cannot
        // satisfy this test's first fetch.
        providerGetChecks.mockReset();
        providerGetChecks
            .mockResolvedValueOnce({
                hash: "abc1234",
                state: "none",
                summary: "No checks found",
                items: [],
            })
            .mockResolvedValueOnce({
                hash: "abc1234",
                state: "pending",
                summary: "Checks pending",
                items: [],
            });

        await webview.send({ type: "requestVisibleCommitChecks", hashes: ["abc1234"] });
        await webview.send({ type: "requestVisibleCommitChecks", hashes: ["abc1234"] });

        expect(providerGetChecks).toHaveBeenCalledTimes(1);
        expect(postMessageSpy).toHaveBeenLastCalledWith({
            type: "setCommitChecks",
            snapshot: expect.objectContaining({ state: "none" }),
        });
        provider.dispose();
    });

    it("composes verified idle retry protocol with real GitHub provider traffic", async () => {
        let graph:
            | {
                  resolveWebviewView: (view: object, context: object, token: object) => void;
                  dispose: () => void;
              }
            | undefined;
        try {
            const { activateRepositoryMode } =
                await import("../../../src/activation/repositoryMode");
            const repositories = Array.from({ length: 30 }, (_, index) => ({
                root: `/workspace/repository-${index}`,
                label: `repository-${index}`,
            }));
            const activeHashes = Array.from({ length: 12 }, (_, index) =>
                index.toString(16).padStart(40, "0"),
            );
            useRealGitHubCommitChecks.value = true;
            githubSessionGet.mockResolvedValue({
                accessToken: "gh-token",
                account: { id: "gh-user", label: "gh-user" },
            });
            createHttpGetJsonSpy.mockImplementation(
                (onResponse: (metadata: { headers: Record<string, string> }) => void) =>
                    async (url: string, headers: Record<string, string>) => {
                        onResponse({
                            url,
                            statusCode: 200,
                            headers: {
                                "x-ratelimit-limit": "5000",
                                "x-ratelimit-remaining": "4999",
                            },
                        });
                        return httpGetJsonSpy(url, headers);
                    },
            );
            httpGetJsonSpy.mockImplementation(async (url: string) =>
                url.includes("/check-runs") ? { check_runs: [] } : [],
            );
            for (const [index, repository] of repositories.entries()) {
                const hashes =
                    index === 0 ? activeHashes : [(index + 128).toString(16).padStart(40, "0")];
                gitRemoteUrlByRoot.set(
                    repository.root,
                    `https://github.com/owner/repository-${index}.git`,
                );
                gitLogByRoot.set(
                    repository.root,
                    hashes.map((hash) => ({
                        hash,
                        shortHash: hash.slice(0, 7),
                        message: `commit ${hash}`,
                        author: "Mahesh",
                        email: "m@example.com",
                        date: "2026-07-10T00:00:00Z",
                        parentHashes: [],
                        refs: [],
                    })),
                );
            }
            providerGetChecks.mockReset();
            providerGetChecks.mockImplementation(async (hash: string) => ({
                hash,
                state: "none",
                summary: "No checks found",
                items: [],
            }));

            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState: createMemento(),
                    globalState: createMemento(),
                    secrets: makeSecretStorage(),
                } as never,
                repositories,
                {
                    commitGraph: {
                        setProvider: (provider: unknown) => (graph = provider as typeof graph),
                    },
                } as never,
            );

            const webview = createWebviewView();
            graph!.resolveWebviewView(webview.view, {}, {});
            await webview.send({ type: "ready" });
            // Replay the exact protocol emitted by the paired CommitList timer test. Its
            // initial one-row demand is followed by the stable exact viewport, then its
            // automatic +30s/+60s forced head retries. None is a cache hit in the second
            // message, so host output has 15 snapshots while provider work remains 14.
            await webview.send({
                type: "requestVisibleCommitChecks",
                hashes: [activeHashes[0]],
                force: false,
            });
            await webview.send({
                type: "requestVisibleCommitChecks",
                hashes: activeHashes,
                force: false,
            });
            await webview.send({
                type: "requestVisibleCommitChecks",
                hashes: [activeHashes[0]],
                force: true,
            });
            await webview.send({
                type: "requestVisibleCommitChecks",
                hashes: [activeHashes[0]],
                force: true,
            });

            expect(githubProviderCalls).toEqual([
                ...activeHashes,
                activeHashes[0],
                activeHashes[0],
            ]);
            // Per fetch: check runs, statuses and the one-item check-suite count.
            expect(httpGetJsonSpy).toHaveBeenCalledTimes(42);
            expect(githubProviderKeys).toEqual(
                Array(14).fill("github:github.com:owner/repository-0"),
            );
            for (const repository of repositories.slice(1)) {
                expect(gitLogByRoot.get(repository.root)).toHaveLength(1);
                expect(githubProviderKeys).not.toContain(
                    `github:github.com:owner/${repository.label}`,
                );
            }
            const snapshots = postMessageSpy.mock.calls
                .map(([message]) => message)
                .filter(
                    (
                        message,
                    ): message is { type: "setCommitChecks"; snapshot: { state: string } } =>
                        typeof message === "object" &&
                        message !== null &&
                        "type" in message &&
                        message.type === "setCommitChecks",
                )
                .map((message) => message.snapshot);
            expect(snapshots).toHaveLength(15);
            expect(snapshots.every((snapshot) => snapshot.state === "none")).toBe(true);
        } finally {
            graph?.dispose();
        }
    });

    it("composes verified pending retry protocol with bounded real GitHub traffic", async () => {
        let graph:
            | {
                  resolveWebviewView: (view: object, context: object, token: object) => void;
                  dispose: () => void;
              }
            | undefined;
        try {
            const { activateRepositoryMode } =
                await import("../../../src/activation/repositoryMode");
            const activeHashes = Array.from({ length: 12 }, (_, index) =>
                (index + 16).toString(16).padStart(40, "0"),
            );
            const repositories = [{ root: "/workspace/active", label: "active" }];
            useRealGitHubCommitChecks.value = true;
            githubSessionGet.mockResolvedValue({
                accessToken: "gh-token",
                account: { id: "gh-user", label: "gh-user" },
            });
            createHttpGetJsonSpy.mockImplementation(
                (onResponse: (metadata: { headers: Record<string, string> }) => void) =>
                    async (url: string, headers: Record<string, string>) => {
                        const response = await httpGetJsonSpy(url, headers);
                        onResponse({
                            url,
                            statusCode: 200,
                            headers: {
                                "x-ratelimit-limit": "5000",
                                "x-ratelimit-remaining": "4999",
                            },
                        });
                        return response;
                    },
            );
            httpGetJsonSpy.mockImplementation(async (url: string) =>
                url.includes("/check-runs")
                    ? { check_runs: [{ name: "CI", status: "queued" }] }
                    : [],
            );
            gitLogByRoot.set(
                repositories[0].root,
                activeHashes.map((hash) => ({
                    hash,
                    shortHash: hash.slice(0, 7),
                    message: `commit ${hash}`,
                    author: "Mahesh",
                    email: "m@example.com",
                    date: "2026-07-10T00:00:00Z",
                    parentHashes: [],
                    refs: [],
                })),
            );

            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState: createMemento(),
                    globalState: createMemento(),
                    secrets: makeSecretStorage(),
                } as never,
                repositories,
                {
                    commitGraph: {
                        setProvider: (provider: unknown) => (graph = provider as typeof graph),
                    },
                } as never,
            );

            const webview = createWebviewView();
            graph!.resolveWebviewView(webview.view, {}, {});
            await webview.send({ type: "ready" });
            await webview.send({ type: "requestVisibleCommitChecks", hashes: activeHashes });
            // The paired CommitList test proves automatic force demand at +30/+60/+120 seconds.
            // Feed only those verified emissions into the extension host; no user refresh occurs.
            for (let retry = 0; retry < 3; retry += 1) {
                await webview.send({
                    type: "requestVisibleCommitChecks",
                    hashes: activeHashes,
                    force: true,
                });
            }

            const fetchesByHash = new Map<string, number>();
            for (const hash of githubProviderCalls) {
                fetchesByHash.set(hash, (fetchesByHash.get(hash) ?? 0) + 1);
            }
            expect(fetchesByHash.size).toBe(activeHashes.length);
            expect([...fetchesByHash.values()].every((count) => count <= 4)).toBe(true);
            expect(githubProviderCalls.length).toBeLessThanOrEqual(48);
            // Three requests per fetch: check runs, statuses and the check-suite count.
            expect(httpGetJsonSpy.mock.calls.length).toBeLessThanOrEqual(144);

            const providerCallsAfterFinalRetry = githubProviderCalls.length;
            const httpCallsAfterFinalRetry = httpGetJsonSpy.mock.calls.length;
            // The host owns no retry timer. The paired UI test advances one hour and emits no
            // further protocol demand; without such a message this real host remains idle.
            await Promise.resolve();
            expect(githubProviderCalls).toHaveLength(providerCallsAfterFinalRetry);
            expect(httpGetJsonSpy).toHaveBeenCalledTimes(httpCallsAfterFinalRetry);
        } finally {
            graph?.dispose();
        }
    });

    it("shares activation request safeguards across GitLab and Bitbucket providers", async () => {
        vi.useFakeTimers();
        let graph:
            | {
                  resolveWebviewView: (view: object, context: object, token: object) => void;
                  clearChecksCache: () => void;
                  dispose: () => void;
              }
            | undefined;
        try {
            const { activateRepositoryMode } =
                await import("../../../src/activation/repositoryMode");
            const repositories = [{ root: "/workspace/active", label: "active" }];
            useRealGitHubCommitChecks.value = true;
            commitChecksConfiguration.hostMap = {
                "gitlab-rate.example": "gitlab",
                "gitlab-other.example": "gitlab",
                "gitlab-auth.example": "gitlab",
                "bitbucket-rate.example": "bitbucket-server",
                "bitbucket-other.example": "bitbucket-server",
            };
            const activeHashes = ["a", "b", "c", "d", "e", "f", "1", "2", "3", "4"].map((value) =>
                value.repeat(40),
            );
            const httpStarts: string[] = [];
            createHttpGetJsonSpy.mockImplementation(
                (
                    onResponse: (metadata: {
                        url: string;
                        statusCode: number;
                        headers: Record<string, string>;
                    }) => void,
                ) =>
                    async (url: string, headers: Record<string, string>) => {
                        httpStarts.push(url);
                        const host = new URL(url).host;
                        if (host === "gitlab-auth.example") {
                            onResponse({ url, statusCode: 403, headers: {} });
                            throw new Error("HTTP 403: denied");
                        }
                        if (host === "gitlab-rate.example" || host === "bitbucket-rate.example") {
                            onResponse({ url, statusCode: 429, headers: { "retry-after": "60" } });
                        } else if (host === "api.bitbucket.org") {
                            onResponse({
                                url,
                                statusCode: 200,
                                headers: { "x-ratelimit-nearlimit": "true" },
                            });
                        } else {
                            onResponse({ url, statusCode: 200, headers: {} });
                        }
                        return httpGetJsonSpy(url, headers);
                    },
            );
            httpGetJsonSpy.mockImplementation(async (url: string) => {
                if (url.includes("api.bitbucket.org")) return { values: [] };
                if (url.includes("rest/build-status")) return { values: [], isLastPage: true };
                return [];
            });
            gitLogByRoot.set(
                repositories[0].root,
                activeHashes.map((hash) => ({
                    hash,
                    shortHash: hash.slice(0, 7),
                    message: `commit ${hash}`,
                    author: "Mahesh",
                    email: "m@example.com",
                    date: "2026-07-10T00:00:00Z",
                    parentHashes: [],
                    refs: [],
                })),
            );

            await activateRepositoryMode(
                {
                    extensionUri: vscodeMock.Uri.file("/ext"),
                    subscriptions: [],
                    workspaceState: createMemento(),
                    globalState: createMemento(),
                    secrets: {
                        get: vi.fn(async () => "provider-token"),
                        store: vi.fn(async () => undefined),
                        delete: vi.fn(async () => undefined),
                    },
                } as never,
                repositories,
                {
                    commitGraph: {
                        setProvider: (provider: unknown) => (graph = provider as typeof graph),
                    },
                } as never,
            );
            const webview = createWebviewView();
            graph!.resolveWebviewView(webview.view, {}, {});
            await webview.send({ type: "ready" });
            const request = async (remoteUrl: string, hash: string): Promise<void> => {
                gitRemoteUrlByRoot.set(repositories[0].root, remoteUrl);
                graph!.clearChecksCache();
                await webview.send({ type: "requestVisibleCommitChecks", hashes: [hash] });
            };

            await request("https://gitlab-rate.example/group/repo.git", activeHashes[0]);
            expect(httpStarts).toHaveLength(1);
            await request("https://gitlab-rate.example/group/repo.git", activeHashes[1]);
            expect(httpStarts).toHaveLength(1);
            await request("https://gitlab-other.example/group/repo.git", activeHashes[2]);
            expect(httpStarts).toHaveLength(2);

            await request("https://gitlab-auth.example/group/repo.git", activeHashes[3]);
            expect(lastCommitChecksSnapshot()?.state).toBe("unavailable");
            await request("https://gitlab-auth.example/group/repo.git", activeHashes[4]);
            expect(httpStarts).toHaveLength(4);

            await request("https://bitbucket.org/workspace/repo.git", activeHashes[5]);
            expect(httpStarts).toHaveLength(5);
            await request("https://bitbucket.org/workspace/repo.git", activeHashes[6]);
            expect(httpStarts).toHaveLength(5);

            await request("https://bitbucket-rate.example/scm/PROJ/repo.git", activeHashes[7]);
            expect(httpStarts).toHaveLength(6);
            await request("https://bitbucket-rate.example/scm/PROJ/repo.git", activeHashes[8]);
            expect(httpStarts).toHaveLength(6);
            await request("https://bitbucket-other.example/scm/PROJ/repo.git", activeHashes[9]);
            expect(httpStarts).toHaveLength(7);
        } finally {
            graph?.dispose();
            vi.useRealTimers();
        }
    });

    it("CommitGraphViewProvider deduplicates visible commit-check hashes", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        providerGetChecks.mockReset();
        providerGetChecks.mockImplementation(async (hash: string) => ({
            hash,
            state: "success",
            summary: "All checks passed",
            items: [],
        }));
        postMessageSpy.mockClear();

        await webview.send({
            type: "requestVisibleCommitChecks",
            hashes: ["abc1234", "abc1234", "def5678"],
        });

        const snapshots = postMessageSpy.mock.calls
            .map(([message]) => message)
            .filter(
                (message): message is { type: "setCommitChecks"; snapshot: { hash: string } } =>
                    typeof message === "object" &&
                    message !== null &&
                    "type" in message &&
                    message.type === "setCommitChecks",
            )
            .map((message) => message.snapshot.hash);
        expect(snapshots).toEqual(["abc1234", "def5678"]);
        expect(providerGetChecks).toHaveBeenCalledTimes(2);
        provider.dispose();
    });

    it("CommitGraphViewProvider answers no Checks tab request from a replaced webview", async () => {
        const { setE2eControlChannelActive } = await import("../../../src/e2e/activationState");
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        setE2eControlChannelActive(true);
        try {
            const provider = new CommitGraphViewProvider(
                { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
                makeGitOpsMock() as unknown as object,
                makeCredentialStore() as unknown as object,
                { ciRepoKey: () => "/repo" } as unknown as object,
            );
            const getDetail = vi.spyOn(provider, "getCommitCiDetail").mockResolvedValue(undefined);
            const retired = createWebviewView();
            provider.resolveWebviewView(
                retired.view as unknown as object,
                {} as unknown as object,
                {} as unknown as object,
            );
            const current = createWebviewView();
            provider.resolveWebviewView(
                current.view as unknown as object,
                {} as unknown as object,
                {} as unknown as object,
            );
            postMessageSpy.mockClear();

            await retired.send({
                type: "requestCommitCiDetail",
                requestId: 1,
                repoKey: "/repo",
                hash: "a".repeat(40),
            });

            expect(
                getDetail,
                "the replaced webview's request starts no fetch",
            ).not.toHaveBeenCalled();
            expect(
                postMessageSpy.mock.calls.filter(
                    ([message]) =>
                        typeof message === "object" &&
                        message !== null &&
                        "type" in message &&
                        message.type === "commitCiDetail",
                ),
                "no reply reaches the current webview",
            ).toEqual([]);
            provider.dispose();
        } finally {
            setE2eControlChannelActive(false);
        }
    });

    it.each([
        { stop: "a successor webview is resolved", replace: true },
        { stop: "the provider is disposed", replace: false },
    ])("CommitGraphViewProvider stops a Checks tab loop when $stop", async ({ replace }) => {
        const { setE2eControlChannelActive } = await import("../../../src/e2e/activationState");
        const { NO_CI_CAPABILITIES } = await import("../../../src/shared/ci/capabilities");
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        setE2eControlChannelActive(true);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const provider = new CommitGraphViewProvider(
                { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
                makeGitOpsMock() as unknown as object,
                makeCredentialStore() as unknown as object,
                { ciRepoKey: () => "/repo" } as unknown as object,
            );
            // An overflow scan that never ends keeps the request's loop re-reading.
            const getDetail = vi
                .spyOn(provider, "getCommitCiDetail")
                .mockImplementation(async (hash: string) => ({
                    hash,
                    provider: "github",
                    complete: true,
                    outcome: "failure",
                    runs: [
                        {
                            id: "1",
                            name: "CI",
                            state: "failure",
                            jobs: [],
                            jobsCoverage: { reason: "pageBound", shown: 1000 },
                            failedScan: { state: "running", found: 0 },
                        },
                    ],
                    runsCoverage: "full",
                    otherChecks: [],
                    otherChecksCoverage: "full",
                    capabilities: NO_CI_CAPABILITIES,
                    repoKey: "/repo",
                }));
            const first = createWebviewView();
            provider.resolveWebviewView(
                first.view as unknown as object,
                {} as unknown as object,
                {} as unknown as object,
            );
            const answered = first.send({
                type: "requestCommitCiDetail",
                requestId: 1,
                repoKey: "/repo",
                hash: "a".repeat(40),
            });
            await vi.advanceTimersByTimeAsync(0);
            expect(getDetail).toHaveBeenCalledTimes(1);

            if (replace) {
                provider.resolveWebviewView(
                    createWebviewView().view as unknown as object,
                    {} as unknown as object,
                    {} as unknown as object,
                );
            } else {
                provider.dispose();
            }
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(getDetail, "fetches after the loop's webview was gone").toHaveBeenCalledTimes(1);
            await answered;
            provider.dispose();
        } finally {
            vi.useRealTimers();
            setE2eControlChannelActive(false);
        }
    });

    it("CommitGraphViewProvider stops a Checks tab loop on a webview reload, not on a replaced webview's late ready", async () => {
        const { setE2eControlChannelActive } = await import("../../../src/e2e/activationState");
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        setE2eControlChannelActive(true);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const provider = new CommitGraphViewProvider(
                { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
                makeGitOpsMock() as unknown as object,
                makeCredentialStore() as unknown as object,
                { ciRepoKey: () => "/repo" } as unknown as object,
            );
            const getDetail = vi
                .spyOn(provider, "getCommitCiDetail")
                .mockImplementation(async (hash: string) => scanDetail(hash, "running"));
            const retired = createWebviewView();
            provider.resolveWebviewView(
                retired.view as unknown as object,
                {} as unknown as object,
                {} as unknown as object,
            );
            const current = createWebviewView();
            provider.resolveWebviewView(
                current.view as unknown as object,
                {} as unknown as object,
                {} as unknown as object,
            );
            const answered = current.send({
                type: "requestCommitCiDetail",
                requestId: 1,
                repoKey: "/repo",
                hash: "a".repeat(40),
            });
            await vi.advanceTimersByTimeAsync(0);
            expect(getDetail).toHaveBeenCalledTimes(1);

            const lateReady = retired.send({ type: "ready" });
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            await lateReady;
            const fetches = getDetail.mock.calls.length;
            expect(
                fetches,
                "the current webview's loop kept re-reading after a replaced webview's late ready",
            ).toBeGreaterThan(1);

            // VS Code reloads a hidden view's webview without resolving the view again.
            const reloaded = current.send({ type: "ready" });
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            await reloaded;
            expect(getDetail, "fetches after the webview reloaded").toHaveBeenCalledTimes(fetches);
            await answered;
            provider.dispose();
        } finally {
            vi.useRealTimers();
            setE2eControlChannelActive(false);
        }
    });

    it("CommitGraphViewProvider posts each overflow-scan page of a Checks tab request", async () => {
        const { setE2eControlChannelActive } = await import("../../../src/e2e/activationState");
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        setE2eControlChannelActive(true);
        try {
            const provider = new CommitGraphViewProvider(
                { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
                makeGitOpsMock() as unknown as object,
                makeCredentialStore() as unknown as object,
                { ciRepoKey: () => "/repo" } as unknown as object,
            );
            const hash = "a".repeat(40);
            const page = await scanDetail(hash, "done");
            // The coordinator itself is replaced, so both the handler adapter and
            // `getCommitCiDetail` must hand the page callback on for it to arrive.
            const commitChecks = (
                provider as unknown as {
                    commitChecks: { getDetail: (...args: unknown[]) => Promise<unknown> };
                }
            ).commitChecks;
            vi.spyOn(commitChecks, "getDetail").mockImplementation(async (...args) => {
                (args[3] as ((detail: unknown) => void) | undefined)?.(page);
                return undefined;
            });
            const webview = createWebviewView();
            provider.resolveWebviewView(
                webview.view as unknown as object,
                {} as unknown as object,
                {} as unknown as object,
            );
            postMessageSpy.mockClear();

            await webview.send({
                type: "requestCommitCiDetail",
                requestId: 4,
                repoKey: "/repo",
                hash,
            });
            expect(postMessageSpy, "the scan page posted to the Checks tab").toHaveBeenCalledWith({
                type: "commitCiDetail",
                requestId: 4,
                repoKey: "/repo",
                hash,
                detail: page,
            });
            provider.dispose();
        } finally {
            setE2eControlChannelActive(false);
        }
    });

    it("CommitGraphViewProvider replaces stale visible commit-check demand", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        // One more hash than the fan-out's concurrency limit: every call hangs until resolved
        // below, so the last hash can only be left unstarted by the newer (empty) demand racing
        // it — not by running out of mocked responses.
        const hashes = ["aaa1111", "bbb2222", "ccc3333", "ddd4444", "eee5555"];
        expect(hashes.length).toBe(COMMIT_CHECK_FANOUT_LIMIT + 1);
        const resolvers: Array<() => void> = [];
        providerGetChecks.mockReset();
        providerGetChecks.mockImplementation(
            (hash: string) =>
                new Promise((resolve) => {
                    resolvers.push(() =>
                        resolve({
                            hash,
                            state: "success",
                            summary: "All checks passed",
                            items: [],
                        }),
                    );
                }),
        );
        postMessageSpy.mockClear();

        const firstDemand = webview.send({
            type: "requestVisibleCommitChecks",
            hashes,
        });
        await vi.waitFor(() =>
            expect(providerGetChecks).toHaveBeenCalledTimes(COMMIT_CHECK_FANOUT_LIMIT),
        );
        await webview.send({ type: "requestVisibleCommitChecks", hashes: [] });
        // Drain until the workers stop registering deferreds, not once: freeing a worker lets it
        // claim another hash several awaits later. Quiescence is the signal rather than a fixed
        // tick count, so an implementation that wrongly keeps claiming fails the count assertion
        // below instead of hanging this test on a deferred nobody ever resolves.
        for (let round = 0, quiet = 0; round < 400 && quiet < 20; round += 1) {
            const pending = resolvers.splice(0);
            for (const resolve of pending) resolve();
            quiet = pending.length === 0 ? quiet + 1 : 0;
            await Promise.resolve();
        }
        await firstDemand;

        // Exactly the concurrency limit started; the newer (empty) demand cancelled the
        // (limit + 1)th hash before any worker claimed it, and every in-flight reply lost its
        // generation by the time it resolved, so none of them reach the webview.
        expect(providerGetChecks).toHaveBeenCalledTimes(COMMIT_CHECK_FANOUT_LIMIT);
        expect(providerGetChecks).not.toHaveBeenCalledWith("eee5555");
        expect(postMessageSpy).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: "setCommitChecks" }),
        );
        provider.dispose();
    });

    it("CommitGraphViewProvider keeps outstanding viewport demand alive across a force retry", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        // A force retry is always a SUBSET of the viewport already demanded: CommitList's ladder
        // re-requests only the hashes whose snapshot has come due. Treating it as a newer viewport
        // would cancel every hash it does not name, and nothing re-requests those — the viewport
        // effect re-posts only when the hash list or visibility changes, and the retry scheduler
        // skips "loading" entries. Those badges would sit on the spinner until the user scrolled.
        const hashes = ["aaa1111", "bbb2222", "ccc3333", "ddd4444", "eee5555"];
        expect(hashes.length).toBe(COMMIT_CHECK_FANOUT_LIMIT + 1);
        const resolvers: Array<() => void> = [];
        providerGetChecks.mockReset();
        providerGetChecks.mockImplementation(
            (hash: string) =>
                new Promise((resolve) => {
                    resolvers.push(() =>
                        resolve({
                            hash,
                            state: "success",
                            summary: "All checks passed",
                            items: [],
                        }),
                    );
                }),
        );
        postMessageSpy.mockClear();

        let viewportSettled = false;
        const viewportDemand = webview
            .send({ type: "requestVisibleCommitChecks", hashes })
            .then(() => {
                viewportSettled = true;
            });
        await vi.waitFor(() =>
            expect(providerGetChecks).toHaveBeenCalledTimes(COMMIT_CHECK_FANOUT_LIMIT),
        );

        // Exactly what the ladder emits: one due hash, forced, while the rest are still in flight.
        let retrySettled = false;
        const retryDemand = webview
            .send({ type: "requestVisibleCommitChecks", hashes: [hashes[0]], force: true })
            .then(() => {
                retrySettled = true;
            });

        // Freeing a worker lets it claim the next hash and register a new resolver, so drain in
        // rounds. Bounded, so a regression fails on the assertion below rather than by hanging.
        for (let round = 0; round < 20 && !(viewportSettled && retrySettled); round += 1) {
            for (const resolve of resolvers.splice(0)) resolve();
            // A full task turn, so every await between a freed worker and its next fetch drains.
            await new Promise<void>((done) => setImmediate(done));
        }
        await viewportDemand;
        await retryDemand;

        expect(providerGetChecks).toHaveBeenCalledWith("eee5555");
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "setCommitChecks",
                snapshot: expect.objectContaining({ hash: "eee5555" }),
            }),
        );
        provider.dispose();
    });

    it("CommitGraphViewProvider invalidates visible demand when the view disposes", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as ConstructorParameters<
                typeof CommitGraphViewProvider
            >[0],
            makeGitOpsMock() as unknown as ConstructorParameters<typeof CommitGraphViewProvider>[1],
            makeCredentialStore() as unknown as ConstructorParameters<
                typeof CommitGraphViewProvider
            >[2],
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as Parameters<typeof provider.resolveWebviewView>[0],
            {} as Parameters<typeof provider.resolveWebviewView>[1],
            {} as unknown as Parameters<typeof provider.resolveWebviewView>[2],
        );
        // One more hash than the fan-out's concurrency limit: every call hangs until resolved
        // below, so the last hash can only be left unstarted by disposal racing it — not by
        // running out of mocked responses.
        const hashes = ["aaa1111", "bbb2222", "ccc3333", "ddd4444", "eee5555"];
        expect(hashes.length).toBe(COMMIT_CHECK_FANOUT_LIMIT + 1);
        const resolvers: Array<() => void> = [];
        providerGetChecks.mockReset();
        providerGetChecks.mockImplementation(
            (hash: string) =>
                new Promise((resolve) => {
                    resolvers.push(() =>
                        resolve({
                            hash,
                            state: "success",
                            summary: "All checks passed",
                            items: [],
                        }),
                    );
                }),
        );
        postMessageSpy.mockClear();

        const demand = webview.send({
            type: "requestVisibleCommitChecks",
            hashes,
        });
        await vi.waitFor(() =>
            expect(providerGetChecks).toHaveBeenCalledTimes(COMMIT_CHECK_FANOUT_LIMIT),
        );
        webview.dispose();
        // Drain until the workers stop registering deferreds, not once: freeing a worker lets it
        // claim another hash several awaits later. Quiescence is the signal rather than a fixed
        // tick count, so an implementation that wrongly keeps claiming fails the count assertion
        // below instead of hanging this test on a deferred nobody ever resolves.
        for (let round = 0, quiet = 0; round < 400 && quiet < 20; round += 1) {
            const pending = resolvers.splice(0);
            for (const resolve of pending) resolve();
            quiet = pending.length === 0 ? quiet + 1 : 0;
            await Promise.resolve();
        }
        await demand;

        expect(providerGetChecks).toHaveBeenCalledTimes(COMMIT_CHECK_FANOUT_LIMIT);
        expect(providerGetChecks).not.toHaveBeenCalledWith("eee5555");
        expect(postMessageSpy).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: "setCommitChecks" }),
        );
        provider.dispose();
    });

    it("CommitGraphViewProvider invalidates visible demand when a filter replaces hash scope", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        const loadedCommits = [
            {
                hash: "aaa1111",
                shortHash: "aaa1111",
                message: "first visible commit",
                author: "Mahesh",
                email: "m@example.com",
                date: "2026-02-19T00:00:00Z",
                parentHashes: [],
                refs: [],
            },
            {
                hash: "bbb2222",
                shortHash: "bbb2222",
                message: "second visible commit",
                author: "Mahesh",
                email: "m@example.com",
                date: "2026-02-18T00:00:00Z",
                parentHashes: [],
                refs: [],
            },
        ];
        let resolveFilteredLog!: (commits: typeof loadedCommits) => void;
        gitOps.getLog.mockResolvedValueOnce(loadedCommits).mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFilteredLog = resolve;
                }),
        );
        gitOps.getUnpushedCommitHashes.mockResolvedValue([]);
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        await webview.send({ type: "ready" });
        let resolveFirst!: (snapshot: {
            hash: string;
            state: "success";
            summary: string;
            items: never[];
        }) => void;
        providerGetChecks.mockReset();
        providerGetChecks
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveFirst = resolve;
                    }),
            )
            .mockImplementation(async (hash: string) => ({
                hash,
                state: "success",
                summary: "All checks passed",
                items: [],
            }));
        postMessageSpy.mockClear();

        const firstDemand = webview.send({
            type: "requestVisibleCommitChecks",
            hashes: ["aaa1111", "bbb2222"],
        });
        await vi.waitFor(() => expect(providerGetChecks).toHaveBeenCalledWith("aaa1111"));
        const filterChange = webview.send({ type: "filterText", text: "second" });
        await vi.waitFor(() => expect(gitOps.getLog).toHaveBeenCalledTimes(2));
        resolveFirst({
            hash: "aaa1111",
            state: "success",
            summary: "All checks passed",
            items: [],
        });
        await firstDemand;
        resolveFilteredLog([loadedCommits[1]]);
        await filterChange;

        // Both hashes fit within the fan-out's concurrency limit, so bbb2222 starts alongside
        // aaa1111 instead of waiting behind it; the filter's newer generation still discards
        // aaa1111's stale reply before it reaches the webview.
        expect(providerGetChecks).toHaveBeenCalledTimes(2);
        expect(postMessageSpy).not.toHaveBeenCalledWith(
            expect.objectContaining({
                type: "setCommitChecks",
                snapshot: expect.objectContaining({ hash: "aaa1111" }),
            }),
        );
        provider.dispose();
    });

    it("CommitGraphViewProvider rejects more than 200 visible commit-check hashes", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        showErrorMessage.mockClear();
        providerGetChecks.mockReset();

        await webview.send({
            type: "requestVisibleCommitChecks",
            hashes: Array.from({ length: 201 }, (_, index) => index.toString(16)),
        });

        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Commit graph error"),
        );
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "error",
            message: "Too many visible commit-check hashes.",
        });
        expect(providerGetChecks).not.toHaveBeenCalled();
        provider.dispose();
    });

    it("CommitGraphViewProvider ignores stale commit-check requests after repository reset", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        gitOps.getUnpushedCommitHashes.mockResolvedValue([]);
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        await webview.send({ type: "ready" });
        provider.resetFilters();
        providerGetChecks.mockReset();
        postMessageSpy.mockClear();

        await webview.send({ type: "requestVisibleCommitChecks", hashes: ["abc1234"] });

        expect(providerGetChecks).not.toHaveBeenCalled();
        expect(lastCommitChecksSnapshot()).toBeUndefined();
        provider.dispose();
    });

    it("CommitGraphViewProvider drops an in-flight repository log after reset", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        const oldCommits = [
            {
                hash: "aaa1111",
                shortHash: "aaa1111",
                message: "old repository commit",
                author: "Mahesh",
                email: "m@example.com",
                date: "2026-02-19T00:00:00Z",
                parentHashes: [],
                refs: [],
            },
        ];
        let resolveOldLog!: (commits: typeof oldCommits) => void;
        gitOps.getLog.mockImplementationOnce(
            () =>
                new Promise<typeof oldCommits>((resolve) => {
                    resolveOldLog = resolve;
                }),
        );
        gitOps.getUnpushedCommitHashes.mockResolvedValue([]);
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        providerGetChecks.mockReset();
        providerGetChecks.mockImplementation(async (hash: string) => ({
            hash,
            state: "success",
            summary: "All checks passed",
            items: [],
        }));

        const ready = webview.send({ type: "ready" });
        await vi.waitFor(() => expect(gitOps.getLog).toHaveBeenCalledTimes(1));
        provider.resetFilters();
        postMessageSpy.mockClear();
        resolveOldLog(oldCommits);
        await ready;
        await webview.send({ type: "requestVisibleCommitChecks", hashes: ["aaa1111"] });

        expect(providerGetChecks).not.toHaveBeenCalled();
        expect(postMessageSpy).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: "loadCommits" }),
        );
        provider.dispose();
    });

    it("CommitGraphViewProvider skips GitHub checks for loaded unpushed commits", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        gitOps.getUnpushedCommitHashes.mockResolvedValue(["abc1234"]);
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        await webview.send({ type: "ready" });
        providerGetChecks.mockReset();
        postMessageSpy.mockClear();

        await webview.send({ type: "requestVisibleCommitChecks", hashes: ["abc1234"] });

        expect(providerGetChecks).not.toHaveBeenCalled();
        expect(lastCommitChecksSnapshot()).toEqual(expect.objectContaining({ state: "none" }));
        provider.dispose();
    });

    it("CommitGraphViewProvider rejects invalid webview command payloads", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        const selected = vi.fn();
        const branchAction = vi.fn();
        const commitAction = vi.fn();
        const openCommitFileDiff = vi.fn();

        provider.onCommitSelected(selected);
        provider.onBranchAction(branchAction);
        provider.onCommitAction(commitAction);
        provider.onOpenCommitFileDiff(openCommitFileDiff);

        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        await webview.send({ type: "selectCommit", hash: "../not-a-hash" });
        await webview.send({ type: "branchAction", action: "runShell", branchName: "main" });
        await webview.send({ type: "commitAction", action: "resetCurrentToHere", hash: "--bad" });
        await webview.send({
            type: "openCommitFileDiff",
            commitHash: "abc1234",
            filePath: "../secret.txt",
        });

        expect(selected).not.toHaveBeenCalled();
        expect(branchAction).not.toHaveBeenCalled();
        expect(commitAction).not.toHaveBeenCalled();
        expect(openCommitFileDiff).not.toHaveBeenCalled();
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Commit graph error"),
        );

        provider.dispose();
    });

    it("dispatches only transport-shaped interactive-rebase dialog messages from every commit-list provider", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const { UndockedViewProvider } = await import("../../../src/views/UndockedViewProvider");
        const entries = [
            { hash: "not-validated-here", action: "not-an-action", message: "bad\nraw" },
        ];

        const graph = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const graphWebview = createWebviewView();
        const graphSubmit = vi.fn();
        const graphCancel = vi.fn();
        graph.onRebaseDialogSubmit(graphSubmit);
        graph.onRebaseDialogCancel(graphCancel);
        graph.resolveWebviewView(
            graphWebview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        await graphWebview.send({ type: "startInteractiveRebase", requestId: "graph", entries });
        await graphWebview.send({ type: "cancelRebaseDialog", requestId: "graph" });
        await graphWebview.send({ type: "startInteractiveRebase", requestId: "", entries });
        await graphWebview.send({
            type: "startInteractiveRebase",
            requestId: "graph",
            entries: {},
        });
        expect(graphSubmit).toHaveBeenCalledTimes(1);
        expect(graphSubmit).toHaveBeenLastCalledWith({ requestId: "graph", entries });
        expect(graphCancel).toHaveBeenCalledTimes(1);
        expect(graphCancel).toHaveBeenLastCalledWith({ requestId: "graph" });

        const panel = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
        );
        const panelSubmit = vi.fn();
        const panelCancel = vi.fn();
        const panelRebaseControl = vi.fn();
        panel.onRebaseDialogSubmit(panelSubmit);
        panel.onRebaseDialogCancel(panelCancel);
        panel.onRebaseControl(panelRebaseControl);
        const panelMessages = panel as unknown as {
            handleMessage: (message: unknown) => Promise<void>;
        };
        await panelMessages.handleMessage({
            type: "startInteractiveRebase",
            requestId: "panel",
            entries,
        });
        await panelMessages.handleMessage({ type: "cancelRebaseDialog", requestId: "panel" });
        await panelMessages.handleMessage({ type: "continueRebase", repositoryRoot: "/repo" });
        await panelMessages.handleMessage({ type: "abortRebase", repositoryRoot: "/repo" });
        await expect(
            panelMessages.handleMessage({ type: "startInteractiveRebase", requestId: "", entries }),
        ).rejects.toThrow("non-empty string");
        await expect(
            panelMessages.handleMessage({
                type: "startInteractiveRebase",
                requestId: "panel",
                entries: {},
            }),
        ).rejects.toThrow("Expected array");
        expect(panelSubmit).toHaveBeenCalledTimes(1);
        expect(panelSubmit).toHaveBeenLastCalledWith({ requestId: "panel", entries });
        expect(panelCancel).toHaveBeenCalledTimes(1);
        expect(panelCancel).toHaveBeenLastCalledWith({ requestId: "panel" });
        expect(panelRebaseControl).toHaveBeenNthCalledWith(1, {
            action: "continue",
            repositoryRoot: "/repo",
        });
        expect(panelRebaseControl).toHaveBeenNthCalledWith(2, {
            action: "abort",
            repositoryRoot: "/repo",
        });

        const undocked = createTestUndockedViewProvider(
            UndockedViewProvider,
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            makeCredentialStore() as unknown as object,
            createMemento() as unknown as object,
        );
        const undockedSubmit = vi.fn();
        const undockedCancel = vi.fn();
        const undockedRebaseControl = vi.fn();
        undocked.onRebaseDialogSubmit(undockedSubmit);
        undocked.onRebaseDialogCancel(undockedCancel);
        undocked.onRebaseControl(undockedRebaseControl);
        const undockedMessages = undocked as unknown as {
            handleMessage: (message: unknown) => Promise<void>;
        };
        await undockedMessages.handleMessage({
            type: "startInteractiveRebase",
            requestId: "undocked",
            entries,
        });
        await undockedMessages.handleMessage({ type: "cancelRebaseDialog", requestId: "undocked" });
        await expect(
            undockedMessages.handleMessage({
                type: "continueRebase",
                repositoryRoot: "/forged",
            }),
        ).rejects.toThrow("repository");
        await expect(
            undockedMessages.handleMessage({ type: "abortRebase", repositoryRoot: "/stale" }),
        ).rejects.toThrow("repository");
        expect(undockedRebaseControl).not.toHaveBeenCalled();
        await undockedMessages.handleMessage({ type: "continueRebase", repositoryRoot: "/repo" });
        await undockedMessages.handleMessage({ type: "abortRebase", repositoryRoot: "/repo" });
        await expect(
            undockedMessages.handleMessage({
                type: "startInteractiveRebase",
                requestId: "",
                entries,
            }),
        ).rejects.toThrow("non-empty string");
        await expect(
            undockedMessages.handleMessage({
                type: "startInteractiveRebase",
                requestId: "undocked",
                entries: {},
            }),
        ).rejects.toThrow("Expected array");
        expect(undockedSubmit).toHaveBeenCalledTimes(1);
        expect(undockedSubmit).toHaveBeenLastCalledWith({ requestId: "undocked", entries });
        expect(undockedCancel).toHaveBeenCalledTimes(1);
        expect(undockedCancel).toHaveBeenLastCalledWith({ requestId: "undocked" });
        expect(undockedRebaseControl).toHaveBeenNthCalledWith(1, {
            action: "continue",
            repositoryRoot: "/repo",
        });
        expect(undockedRebaseControl).toHaveBeenNthCalledWith(2, {
            action: "abort",
            repositoryRoot: "/repo",
        });

        graph.dispose();
        panel.dispose();
        undocked.dispose();
    });

    it("CommitGraphViewProvider emits validated bulk branch delete messages", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        const deleteBranches = vi.fn();

        (
            provider as unknown as {
                onDeleteBranches(listener: (branches: unknown[]) => void): void;
            }
        ).onDeleteBranches(deleteBranches);
        const branchRows = [
            {
                name: "feature-one",
                hash: "abc1234",
                isRemote: false,
                isCurrent: false,
                ahead: 0,
                behind: 0,
            },
            {
                name: "origin/feature-two",
                hash: "def5678",
                isRemote: true,
                isCurrent: false,
                remote: "origin",
                ahead: 0,
                behind: 0,
            },
        ];
        // A local branch spelled like the remote one is a different branch.
        const localNamesake = { ...branchRows[1], isRemote: false, remote: undefined };
        provider.setBranches([...branchRows, localNamesake]);
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        await webview.send({
            type: "deleteBranches",
            branches: [{ name: "feature-one" }, { name: "origin/feature-two", isRemote: true }],
        });

        expect(deleteBranches).toHaveBeenCalledWith(branchRows);

        provider.dispose();
    });

    it("CommitGraphViewProvider rejects invalid bulk branch delete payloads", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        const deleteBranches = vi.fn();

        (
            provider as unknown as {
                onDeleteBranches(listener: (branches: unknown[]) => void): void;
            }
        ).onDeleteBranches(deleteBranches);
        provider.setBranches([
            {
                name: "feature-one",
                hash: "abc1234",
                isRemote: false,
                isCurrent: false,
                ahead: 0,
                behind: 0,
            },
        ]);
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        await webview.send({ type: "deleteBranches", branches: [{ name: "feature-one" }, {}] });
        await webview.send({ type: "deleteBranches", branches: [] });
        await webview.send({
            type: "deleteBranches",
            branches: [{ name: "feature-one", isRemote: true }],
        });

        expect(deleteBranches).not.toHaveBeenCalled();
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Branch action error"),
        );

        provider.dispose();
    });

    it("CommitGraphViewProvider answers a review prompt only from its own open request", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();

        expect(provider.canShowReviewPrompt()).toBe(false);
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        expect(provider.canShowReviewPrompt()).toBe(true);

        const answer = provider.showReviewPrompt();
        const request = postMessageSpy.mock.calls
            .map((call) => call[0] as { type?: string; requestId?: string })
            .find((message) => message.type === "showReviewPrompt");
        expect(request?.requestId).toBeTruthy();

        // A replayed or forged answer carrying any other id must not record a decision.
        await webview.send({
            type: "reviewPromptResult",
            requestId: "not-the-open-request",
            decision: "rated",
        });
        await webview.send({
            type: "reviewPromptResult",
            requestId: request?.requestId,
            decision: "declined",
            open: "feedback",
        });

        await expect(answer).resolves.toEqual({ decision: "declined", open: "feedback" });
        provider.dispose();
    });

    it("CommitGraphViewProvider never offers the review card from a bundle without one", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        // The sidebar registration: same class, different bundle, no ReviewPromptCard in it.
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            makeCredentialStore() as unknown as object,
            { scriptFile: "webview-compactcommitgraph.js" } as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        expect(provider.canShowReviewPrompt()).toBe(false);
        // Asking anyway resolves instead of hanging, so the caller falls back to the toast.
        await expect(provider.showReviewPrompt()).resolves.toBeUndefined();
        expect(
            postMessageSpy.mock.calls
                .map((call) => call[0] as { type?: string })
                .some((message) => message.type === "showReviewPrompt"),
        ).toBe(false);

        provider.dispose();
    });

    it("CommitGraphViewProvider releases an unanswered review prompt when its webview dies", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        const answer = provider.showReviewPrompt();
        webview.dispose();

        await expect(answer).resolves.toBeUndefined();
        expect(provider.canShowReviewPrompt()).toBe(false);
        provider.dispose();
    });

    it("CommitGraphViewProvider rejects an unsupported review prompt answer without stalling", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        const answer = provider.showReviewPrompt();
        const request = postMessageSpy.mock.calls
            .map((call) => call[0] as { type?: string; requestId?: string })
            .find((message) => message.type === "showReviewPrompt");

        await webview.send({
            type: "reviewPromptResult",
            requestId: request?.requestId,
            decision: "rated",
            open: "https://example.com",
        });

        await expect(answer).resolves.toBeUndefined();
        provider.dispose();
    });

    it("CommitInfoViewProvider rejects invalid open-file-diff payloads", async () => {
        const { CommitInfoViewProvider } =
            await import("../../../src/views/CommitInfoViewProvider");
        const provider = new CommitInfoViewProvider({ fsPath: "/ext", path: "/ext" } as unknown as {
            fsPath: string;
            path: string;
        });
        const webview = createWebviewView();
        const openCommitFileDiff = vi.fn();

        provider.onOpenCommitFileDiff(openCommitFileDiff);
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        await webview.send({
            type: "openCommitFileDiff",
            commitHash: "abc1234",
            filePath: "../secret.txt",
        });
        await webview.send({
            type: "openCommitFileDiff",
            commitHash: "--bad",
            filePath: "src/a.ts",
        });

        expect(openCommitFileDiff).not.toHaveBeenCalled();
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Commit file action error"),
        );

        provider.dispose();
    });

    it("CommitPanelViewProvider resolveWebviewView replays no Git data until ready or visible", async () => {
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const gitOps = makeGitOpsMock();
        const provider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            createMemento() as unknown as object,
        );
        const webview = createWebviewView();

        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        expect(gitOps.getStatus).not.toHaveBeenCalled();
        expect(postMessageSpy).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: "update" }),
        );
        provider.dispose();
    });

    it("CommitPanelViewProvider repository runtimes retain unchanged roots and drop removed roots", async () => {
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const provider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            createMemento() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        const repoA = { root: "/repo-a", label: "Repo A" };
        const repoB = { root: "/repo-b", label: "Repo B" };
        postMessageSpy.mockClear();

        provider.setRepositories([repoA, repoB], repoA.root);
        const testProvider = provider as unknown as {
            activeRepositoryRoot: string | null;
            repositories: Array<{ root: string; label: string }>;
            runtimes: Map<
                string,
                {
                    files: Array<{
                        path: string;
                        status: string;
                        staged: boolean;
                        additions: number;
                        deletions: number;
                    }>;
                }
            >;
        };
        const runtimeA = testProvider.runtimes.get(repoA.root);
        const runtimeB = testProvider.runtimes.get(repoB.root);
        expect(runtimeA).toBeDefined();
        expect(runtimeB).toBeDefined();
        runtimeB!.files = [
            { path: "src/b.ts", status: "M", staged: false, additions: 1, deletions: 0 },
        ];

        provider.setRepositories([repoB]);

        expect(testProvider.runtimes.has(repoA.root)).toBe(false);
        expect(testProvider.runtimes.get(repoB.root)).toBe(runtimeB);
        expect(testProvider.activeRepositoryRoot).toBe(repoB.root);
        expect(testProvider.repositories).toEqual([repoB]);
        expect(postMessageSpy).toHaveBeenLastCalledWith({
            type: "setRepositories",
            repositories: [{ ...repoB, changedFileCount: 1 }],
            activeRepositoryRoot: repoB.root,
        });
        provider.dispose();
    });

    it("CommitPanelViewProvider repository runtimes preserve hydrated roots when active root changes", async () => {
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const provider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            createMemento() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        const repoA = { root: "/repo-a", label: "Repo A" };
        const repoB = { root: "/repo-b", label: "Repo B" };
        provider.setRepositories([repoA, repoB], repoA.root);
        const testProvider = provider as unknown as {
            activeRepositoryRoot: string | null;
            runtimes: Map<string, unknown>;
        };
        const runtimeA = testProvider.runtimes.get(repoA.root);
        const runtimeB = testProvider.runtimes.get(repoB.root);
        expect(runtimeA).toBeDefined();
        expect(runtimeB).toBeDefined();
        postMessageSpy.mockClear();

        provider.setRepositoryRootUri({ fsPath: repoB.root, path: repoB.root } as unknown as {
            fsPath: string;
            path: string;
        });

        expect(testProvider.runtimes.get(repoA.root)).toBe(runtimeA);
        expect(testProvider.runtimes.get(repoB.root)).toBe(runtimeB);
        expect(testProvider.activeRepositoryRoot).toBe(repoB.root);
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "restoreCommitDraft",
            repositoryRoot: repoB.root,
            message: "",
        });
        expect(postMessageSpy).toHaveBeenLastCalledWith({
            type: "setRepositories",
            repositories: [
                { ...repoA, changedFileCount: 0 },
                { ...repoB, changedFileCount: 0 },
            ],
            activeRepositoryRoot: repoB.root,
        });
        provider.dispose();
    });

    it("CommitPanelViewProvider aggregates changed-file counts across repository runtimes", async () => {
        const { provider } = await setupCommitPanelProvider();
        const counts: number[] = [];
        const disposable = provider.onDidChangeFileCount((count) => counts.push(count));
        gitStatusByRoot.set("/repo-b", [
            { path: "src/b.ts", status: "M", staged: false, additions: 2, deletions: 0 },
            { path: "src/b.ts", status: "M", staged: true, additions: 2, deletions: 0 },
            { path: "ignored.log", status: "!", staged: false, additions: 0, deletions: 0 },
            { path: "src/c.ts", status: "A", staged: false, additions: 1, deletions: 0 },
        ]);
        postMessageSpy.mockClear();

        provider.setRepositories(
            [
                { root: "/repo", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo",
        );
        await flushMicrotasks();

        expect(counts).toContain(3);
        expect(lastSetRepositoriesMessage()?.repositories).toEqual([
            { root: "/repo", label: "Repo A", changedFileCount: 1 },
            { root: "/repo-b", label: "Repo B", changedFileCount: 2 },
        ]);
        disposable.dispose();
        provider.dispose();
    });

    it("CommitPanelViewProvider recounts a collapsed repository another view changed", async () => {
        const { provider } = await setupCommitPanelProvider();
        const counts: number[] = [];
        const disposable = provider.onDidChangeFileCount((count) => counts.push(count));
        gitStatusByRoot.set("/repo-b", [
            { path: "src/b.ts", status: "M", staged: false, additions: 2, deletions: 0 },
        ]);
        provider.setRepositories(
            [
                { root: "/repo", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo",
        );
        await flushMicrotasks();
        expect(counts.at(-1), "the control: A's one file plus B's one file").toBe(2);

        // The IntelliGit tab changed B, which the docked panel shows collapsed.
        gitStatusByRoot.set("/repo-b", [
            { path: "src/b.ts", status: "M", staged: false, additions: 2, deletions: 0 },
            { path: "src/c.ts", status: "A", staged: false, additions: 1, deletions: 0 },
            { path: "src/d.ts", status: "?", staged: false, additions: 0, deletions: 0 },
        ]);
        await provider.refreshSilent();
        await flushMicrotasks();
        expect(counts.at(-1), "the control: a silent refresh rereads only the watched A").toBe(2);

        await provider.refreshFileCountFor("/repo-b");
        await flushMicrotasks();
        expect(counts.at(-1), "the total counts B's new files").toBe(4);
        disposable.dispose();
        provider.dispose();
    });

    it("CommitPanelViewProvider restores cached changed-file counts before status scans finish", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(1_000));
        let resolveStatus!: (files: unknown[]) => void;
        const pendingStatus = new Promise<unknown[]>((resolve) => {
            resolveStatus = resolve;
        });
        gitStatusByRoot.set("/repo-b", pendingStatus);
        const memento = createMemento({
            "intelligit.changedFileCounts.v1": {
                schemaVersion: 1,
                entries: [
                    { root: "/repo-a", includeIgnored: false, count: 2, updatedAt: 1_000 },
                    { root: "/repo-b", includeIgnored: false, count: 3, updatedAt: 1_000 },
                ],
            },
        });
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const provider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            undefined,
            memento as unknown as object,
        );
        const webview = createWebviewView();
        const counts: number[] = [];
        const disposable = provider.onDidChangeFileCount((count) => counts.push(count));
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        provider.setRepositories(
            [
                { root: "/repo-a", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo-a",
        );

        expect(provider.getLastKnownFileCount()).toBe(5);
        expect(counts).toContain(5);
        expect(lastSetRepositoriesMessage()?.repositories).toEqual([
            { root: "/repo-a", label: "Repo A", changedFileCount: 2 },
            { root: "/repo-b", label: "Repo B", changedFileCount: 3 },
        ]);

        resolveStatus([
            { path: "src/b.ts", status: "M", staged: false, additions: 0, deletions: 0 },
            { path: "src/c.ts", status: "A", staged: false, additions: 0, deletions: 0 },
            { path: "ignored.log", status: "!", staged: false, additions: 0, deletions: 0 },
        ]);
        // Drained unconditionally rather than breaking on the count. `storeChangedFileCount`
        // updates the in-memory count first and CHAINS the workspace-state write behind it, so the
        // count settling is the earlier of the two events -- stopping there leaves the write still
        // queued and the assertion below reads a memento nothing ever called. It survived on Vitest
        // 1 only because the count happened to settle a tick later there.
        for (let index = 0; index < 10; index += 1) {
            await flushMicrotasks();
        }

        expect(provider.getLastKnownFileCount()).toBe(4);
        expect(memento.update).toHaveBeenLastCalledWith(
            "intelligit.changedFileCounts.v1",
            expect.objectContaining({
                schemaVersion: 1,
                entries: expect.arrayContaining([
                    expect.objectContaining({ root: "/repo-b", count: 2, updatedAt: 1_000 }),
                ]),
            }),
        );

        disposable.dispose();
        provider.dispose();
        vi.useRealTimers();
    });

    it("CommitPanelViewProvider refreshes in-memory cache freshness without rewriting unchanged counts", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(1_000));
        gitStatusByRoot.set("/repo-b", [
            { path: "src/b.ts", status: "M", staged: false, additions: 0, deletions: 0 },
            { path: "src/c.ts", status: "A", staged: false, additions: 0, deletions: 0 },
            { path: "src/d.ts", status: "M", staged: false, additions: 0, deletions: 0 },
        ]);
        const memento = createMemento({
            "intelligit.changedFileCounts.v1": {
                schemaVersion: 1,
                entries: [{ root: "/repo-b", includeIgnored: false, count: 3, updatedAt: 0 }],
            },
        });
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const provider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            undefined,
            memento as unknown as object,
        );

        provider.setRepositories(
            [
                { root: "/repo-a", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo-a",
        );
        for (let index = 0; index < 10; index += 1) {
            await flushMicrotasks();
            const stored = (
                provider as unknown as {
                    storedChangedFileCounts: Map<string, { updatedAt: number }>;
                }
            ).storedChangedFileCounts.get("/repo-b\u0000tracked");
            if (stored?.updatedAt === 1_000) break;
        }

        expect(
            (
                provider as unknown as {
                    storedChangedFileCounts: Map<string, { updatedAt: number; count: number }>;
                }
            ).storedChangedFileCounts.get("/repo-b\u0000tracked"),
        ).toEqual(expect.objectContaining({ count: 3, updatedAt: 1_000 }));
        expect(memento.update).not.toHaveBeenCalled();

        provider.dispose();
        vi.useRealTimers();
    });

    it("CommitPanelViewProvider keeps valid stale cache when a count scan fails", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(1_000));
        gitStatusByRoot.set("/repo-b", Promise.reject(new Error("status failed")));
        const memento = createMemento({
            "intelligit.changedFileCounts.v1": {
                schemaVersion: 1,
                entries: [
                    { root: "/repo-a", includeIgnored: false, count: 0, updatedAt: 1_000 },
                    { root: "/repo-b", includeIgnored: false, count: 3, updatedAt: 1_000 },
                ],
            },
        });
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const provider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            undefined,
            memento as unknown as object,
        );
        provider.setRepositories(
            [
                { root: "/repo-a", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo-a",
        );
        await flushMicrotasks();

        expect(provider.getLastKnownFileCount()).toBe(3);
        expect(
            (
                provider as unknown as {
                    runtimes: Map<string, { lastKnownChangedFileCount: number | null }>;
                }
            ).runtimes.get("/repo-a")?.lastKnownChangedFileCount,
        ).toBe(0);
        expect(memento.update).not.toHaveBeenCalled();

        provider.dispose();
        vi.useRealTimers();
    });

    it("CommitPanelViewProvider ignores invalid cache entries and does not clear aggregate on active switches", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(1_000));
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const provider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            undefined,
            createMemento({
                "intelligit.changedFileCounts.v1": {
                    schemaVersion: 1,
                    entries: [
                        { root: "/repo-a", includeIgnored: false, count: 2, updatedAt: 1_000 },
                        { root: "/repo-b", includeIgnored: false, count: 3, updatedAt: 1_000 },
                        {
                            root: "/expired",
                            includeIgnored: false,
                            count: 9,
                            updatedAt: 1_000 - 31 * 24 * 60 * 60 * 1_000,
                        },
                        { root: "/negative", includeIgnored: false, count: -1, updatedAt: 1_000 },
                        {
                            root: "/fractional",
                            includeIgnored: false,
                            count: 1.5,
                            updatedAt: 1_000,
                        },
                    ],
                },
            }) as unknown as object,
        );
        const counts: number[] = [];
        const disposable = provider.onDidChangeFileCount((count) => counts.push(count));
        provider.setRepositories(
            [
                { root: "/repo-a", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
                { root: "/expired", label: "Expired" },
                { root: "/negative", label: "Negative" },
                { root: "/fractional", label: "Fractional" },
            ],
            "/repo-a",
        );
        expect(provider.getLastKnownFileCount()).toBe(5);

        provider.setRepositoryRootUri({ fsPath: "/repo-b", path: "/repo-b" } as unknown as {
            fsPath: string;
            path: string;
        });
        expect(counts).not.toContain(0);
        expect(provider.getLastKnownFileCount()).toBe(5);

        provider.setRepositories([{ root: "/repo-a", label: "Repo A" }], "/repo-a");
        expect(provider.getLastKnownFileCount()).toBe(2);

        disposable.dispose();
        provider.dispose();

        const wrongSchemaProvider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            makeGitOpsMock() as unknown as object,
            undefined,
            createMemento({
                "intelligit.changedFileCounts.v1": {
                    schemaVersion: 2,
                    entries: [
                        { root: "/repo-a", includeIgnored: false, count: 7, updatedAt: 1_000 },
                    ],
                },
            }) as unknown as object,
        );
        wrongSchemaProvider.setRepositories([{ root: "/repo-a", label: "Repo A" }], "/repo-a");
        expect(wrongSchemaProvider.getLastKnownFileCount()).toBe(0);
        wrongSchemaProvider.dispose();
        vi.useRealTimers();
    });

    it("CommitPanelViewProvider scans initial collapsed repository counts without full row refresh", async () => {
        const { provider } = await setupCommitPanelProvider();
        gitStatusByRoot.set("/repo-b", [
            { path: "src/b.ts", status: "M", staged: false, additions: 2, deletions: 0 },
            { path: "ignored.log", status: "!", staged: false, additions: 0, deletions: 0 },
        ]);
        postMessageSpy.mockClear();

        provider.setRepositories(
            [
                { root: "/repo", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo",
        );
        await flushMicrotasks();

        expect(lastSetRepositoriesMessage()?.repositories).toEqual([
            { root: "/repo", label: "Repo A", changedFileCount: 1 },
            { root: "/repo-b", label: "Repo B", changedFileCount: 1 },
        ]);
        expect(postMessageSpy).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: "update", repositoryRoot: "/repo-b" }),
        );
        provider.dispose();
    });

    it("CommitPanelViewProvider rejects unknown expanded repository roots", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        gitOps.getStatus.mockClear();
        showErrorMessage.mockClear();
        postMessageSpy.mockClear();

        await webview.send({ type: "setExpandedRepositories", repositoryRoots: ["/unknown"] });

        expect(gitOps.getStatus).not.toHaveBeenCalled();
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Unknown repository root received from webview.",
        );
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "error",
            message: "Unknown repository root received from webview.",
        });
        provider.dispose();
    });

    it("CommitPanelViewProvider watches expanded non-active repositories with targeted refreshes", async () => {
        vi.resetModules();
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        vi.useFakeTimers();
        try {
            const repoBGitOps = makeGitOpsMock();
            repoBGitOps.getStatus.mockResolvedValue([
                { path: "src/b.ts", status: "M", staged: false, additions: 2, deletions: 0 },
            ]);
            provider.setRepositories(
                [
                    { root: "/repo", label: "Repo A" },
                    { root: "/repo-b", label: "Repo B" },
                ],
                "/repo",
            );
            const runtimeB = (
                provider as unknown as {
                    runtimes: Map<string, { gitOps: ReturnType<typeof makeGitOpsMock> }>;
                }
            ).runtimes.get("/repo-b");
            expect(runtimeB).toBeDefined();
            runtimeB!.gitOps = repoBGitOps;
            await flushMicrotasks();

            expect(activeWatcherForRoot("/repo")).toBeUndefined();
            expect(activeWatcherForRoot("/repo-b")).toBeUndefined();

            await webview.send({ type: "setExpandedRepositories", repositoryRoots: ["/repo-b"] });
            const expandedWatcher = activeWatcherForRoot("/repo-b");
            expect(activeWatcherForRoot("/repo")).toBeUndefined();
            expect(expandedWatcher).toBeDefined();

            gitOps.getStatus.mockClear();
            repoBGitOps.getStatus.mockClear();
            postMessageSpy.mockClear();
            expandedWatcher!.trigger("change", "/repo-b/src/b.ts");
            await vi.advanceTimersByTimeAsync(300);

            expect(repoBGitOps.getStatus).toHaveBeenCalledWith({ withStats: "lazy" });
            expect(gitOps.getStatus).not.toHaveBeenCalled();
            expect(postMessageSpy).toHaveBeenCalledWith(
                expect.objectContaining({ type: "update", repositoryRoot: "/repo-b" }),
            );

            await webview.send({ type: "setExpandedRepositories", repositoryRoots: [] });
            expect(expandedWatcher!.dispose).toHaveBeenCalled();
            expect(activeWatcherForRoot("/repo")).toBeUndefined();
            expect(activeWatcherForRoot("/repo-b")).toBeUndefined();
        } finally {
            provider.dispose();
            vi.useRealTimers();
        }
    });

    it("CommitPanelViewProvider disposes expanded repository watchers when rows are removed", async () => {
        const { provider, webview } = await setupCommitPanelProvider();
        gitStatusByRoot.set("/repo-b", [
            { path: "src/b.ts", status: "M", staged: false, additions: 2, deletions: 0 },
        ]);
        const counts: number[] = [];
        const disposable = provider.onDidChangeFileCount((count) => counts.push(count));
        provider.setRepositories(
            [
                { root: "/repo", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo",
        );
        await webview.send({ type: "setExpandedRepositories", repositoryRoots: ["/repo-b"] });
        const expandedWatcher = activeWatcherForRoot("/repo-b");
        expect(expandedWatcher).toBeDefined();
        expect(counts).toContain(2);
        counts.length = 0;

        provider.setRepositories([{ root: "/repo", label: "Repo A" }], "/repo");

        expect(counts).toEqual([1]);
        expect(expandedWatcher!.dispose).toHaveBeenCalled();
        expect(activeWatcherForRoot("/repo-b")).toBeUndefined();
        disposable.dispose();
        provider.dispose();
    });

    it("Unknown repository showDiff is rejected before Git or git.openChange", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        gitOps.getStatus.mockClear();
        executeCommand.mockClear();
        showErrorMessage.mockClear();
        postMessageSpy.mockClear();

        await webview.send({ type: "showDiff", repositoryRoot: "/unknown", path: "src/a.ts" });

        expect(gitOps.getStatus).not.toHaveBeenCalled();
        expect(executeCommand).not.toHaveBeenCalledWith("git.openChange", expect.anything());
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Unknown repository root received from webview.",
        );
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "error",
            message: "Unknown repository root received from webview.",
        });
        provider.dispose();
    });

    it("Unknown repository openCommitFileDiff is rejected before firing the graph event", async () => {
        const { provider, webview } = await setupCommitPanelProvider();
        const openCommitFileDiff = vi.fn();
        const disposable = provider.onOpenCommitFileDiff(openCommitFileDiff);
        showErrorMessage.mockClear();
        postMessageSpy.mockClear();

        await webview.send({
            type: "openCommitFileDiff",
            repositoryRoot: "/unknown",
            commitHash: "abc1234",
            filePath: "src/a.ts",
        });

        expect(openCommitFileDiff).not.toHaveBeenCalled();
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Unknown repository root received from webview.",
        );
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "error",
            message: "Unknown repository root received from webview.",
        });
        disposable.dispose();
        provider.dispose();
    });

    it("CommitPanelViewProvider repository runtimes route scoped actions through selected runtime GitOps and root", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        const repoBGitOps = makeGitOpsMock();
        repoBGitOps.getStatus.mockResolvedValue([
            { path: "src/b.ts", status: "M", staged: false, additions: 2, deletions: 0 },
        ]);
        provider.setRepositories(
            [
                { root: "/repo", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo",
        );
        const runtimeB = (
            provider as unknown as {
                runtimes: Map<string, { gitOps: ReturnType<typeof makeGitOpsMock> }>;
            }
        ).runtimes.get("/repo-b");
        expect(runtimeB).toBeDefined();
        runtimeB!.gitOps = repoBGitOps;
        gitOps.stageFiles.mockClear();
        repoBGitOps.stageFiles.mockClear();
        postMessageSpy.mockClear();

        await webview.send({
            type: "stageFiles",
            repositoryRoot: "/repo-b",
            paths: ["src/b.ts"],
        });

        expect(repoBGitOps.stageFiles).toHaveBeenCalledWith(["src/b.ts"]);
        expect(gitOps.stageFiles).not.toHaveBeenCalled();
        expect(repoBGitOps.getStatus).toHaveBeenCalledWith({ withStats: "lazy" });
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "update",
                repositoryRoot: "/repo-b",
                files: [expect.objectContaining({ path: "src/b.ts" })],
            }),
        );

        executeCommand.mockClear();
        await webview.send({
            type: "showDiff",
            repositoryRoot: "/repo-b",
            path: "src/b.ts",
        });
        expect(executeCommand).toHaveBeenCalledWith(
            "git.openChange",
            expect.objectContaining({ fsPath: "/repo-b/src/b.ts" }),
        );
        provider.dispose();
    });

    it("CommitPanelViewProvider scopes repository command errors to the selected runtime", async () => {
        const { provider, webview } = await setupCommitPanelProvider();
        const repoBGitOps = makeGitOpsMock();
        repoBGitOps.stashApply.mockRejectedValueOnce(new Error("stash apply failed"));
        repoBGitOps.getConflictFilesDetailed.mockResolvedValueOnce([]);
        provider.setRepositories(
            [
                { root: "/repo", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo",
        );
        const runtimeB = (
            provider as unknown as {
                runtimes: Map<string, { gitOps: ReturnType<typeof makeGitOpsMock> }>;
            }
        ).runtimes.get("/repo-b");
        expect(runtimeB).toBeDefined();
        runtimeB!.gitOps = repoBGitOps;
        postMessageSpy.mockClear();

        await webview.send({ type: "stashApply", repositoryRoot: "/repo-b", index: 0 });

        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "error",
            repositoryRoot: "/repo-b",
            message: "stash apply failed",
        });
        provider.dispose();
    });

    it("CommitPanelViewProvider reads ignored files only when the group asks, for the addressed repository", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        const repoBGitOps = makeGitOpsMock();
        const listIgnoredFiles = vi.fn(async () => ({
            entries: [{ path: "dist", directory: true }],
            truncated: false,
        }));
        const activeListIgnoredFiles = vi.fn();
        Object.assign(repoBGitOps, { listIgnoredFiles });
        Object.assign(gitOps, { listIgnoredFiles: activeListIgnoredFiles });
        provider.setRepositories(
            [
                { root: "/repo", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo",
        );
        const runtimeB = (
            provider as unknown as {
                runtimes: Map<string, { gitOps: ReturnType<typeof makeGitOpsMock> }>;
            }
        ).runtimes.get("/repo-b");
        runtimeB!.gitOps = repoBGitOps;

        await webview.send({ type: "refresh", repositoryRoot: "/repo-b" });
        await webview.send({ type: "refresh" });
        expect(listIgnoredFiles).not.toHaveBeenCalled();
        expect(activeListIgnoredFiles).not.toHaveBeenCalled();
        expect(repoBGitOps.getStatus).not.toHaveBeenCalledWith(
            expect.objectContaining({ includeIgnored: true }),
        );

        postMessageSpy.mockClear();
        await webview.send({ type: "loadIgnoredFiles", repositoryRoot: "/repo-b", requestId: 4 });
        expect(listIgnoredFiles).toHaveBeenCalledTimes(1);
        expect(activeListIgnoredFiles).not.toHaveBeenCalled();
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "ignoredFiles",
                repositoryRoot: "/repo-b",
                requestId: 4,
                files: [expect.objectContaining({ path: "dist", directory: true })],
                truncated: false,
            }),
        );

        showErrorMessage.mockClear();
        // A late cancel from a repository that is gone is not an error worth showing...
        await webview.send({ type: "cancelIgnoredFiles", repositoryRoot: "/removed" });
        expect(showErrorMessage).not.toHaveBeenCalled();
        // ...but a listing for an unknown repository is refused before Git runs.
        await webview.send({ type: "loadIgnoredFiles", repositoryRoot: "/removed", requestId: 5 });
        expect(showErrorMessage).toHaveBeenCalledWith(
            "Unknown repository root received from webview.",
        );
        expect(listIgnoredFiles).toHaveBeenCalledTimes(1);
    });

    it("CommitPanelViewProvider keeps a retained repository's ignored listing across an active-repository change", async () => {
        const { provider, webview } = await setupCommitPanelProvider();
        const repositories = [
            { root: "/repo", label: "Repo A" },
            { root: "/repo-b", label: "Repo B" },
        ];
        provider.setRepositories(repositories, "/repo");
        const finishes: Array<() => void> = [];
        const listIgnoredFiles = vi.fn(
            (signal: AbortSignal) =>
                new Promise<{
                    entries: { path: string; directory: boolean }[];
                    truncated: boolean;
                }>((resolve, reject) => {
                    finishes.push(() =>
                        resolve({ entries: [{ path: "dist", directory: true }], truncated: false }),
                    );
                    signal.addEventListener("abort", () => reject(new Error("aborted")));
                }),
        );
        const runtimeA = (
            provider as unknown as {
                runtimes: Map<string, { gitOps: ReturnType<typeof makeGitOpsMock> }>;
            }
        ).runtimes.get("/repo");
        runtimeA!.gitOps = Object.assign(makeGitOpsMock(), { listIgnoredFiles });
        postMessageSpy.mockClear();

        const kept = webview.send({
            type: "loadIgnoredFiles",
            repositoryRoot: "/repo",
            requestId: 7,
        });
        await vi.waitFor(() => expect(listIgnoredFiles).toHaveBeenCalledTimes(1));
        provider.setRepositories(repositories, "/repo-b");
        finishes[0]!();
        await kept;
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "ignoredFiles",
                repositoryRoot: "/repo",
                requestId: 7,
            }),
        );

        // A repository that leaves the panel stops its listing without a reply.
        const stopped = webview.send({
            type: "loadIgnoredFiles",
            repositoryRoot: "/repo",
            requestId: 8,
        });
        await vi.waitFor(() => expect(listIgnoredFiles).toHaveBeenCalledTimes(2));
        provider.setRepositories([{ root: "/repo-b", label: "Repo B" }], "/repo-b");
        await stopped;
        expect(postMessageSpy).not.toHaveBeenCalledWith(expect.objectContaining({ requestId: 8 }));
        provider.dispose();
    });

    it("CommitPanelViewProvider stops a running ignored listing when a new document opens", async () => {
        const { provider, webview } = await setupCommitPanelProvider();
        provider.setRepositories([{ root: "/repo", label: "Repo A" }], "/repo");
        let blockedSignal: AbortSignal | undefined;
        const listIgnoredFiles = vi.fn(
            (signal: AbortSignal) =>
                new Promise((_resolve, reject) => {
                    blockedSignal = signal;
                    signal.addEventListener("abort", () => reject(new Error("aborted")));
                }),
        );
        const runtime = (
            provider as unknown as {
                runtimes: Map<string, { gitOps: ReturnType<typeof makeGitOpsMock> }>;
            }
        ).runtimes.get("/repo");
        runtime!.gitOps = Object.assign(makeGitOpsMock(), { listIgnoredFiles });
        const running = webview.send({
            type: "loadIgnoredFiles",
            repositoryRoot: "/repo",
            requestId: 9,
        });
        await vi.waitFor(() => expect(listIgnoredFiles).toHaveBeenCalledTimes(1));

        // Every document opens with attempt 1; later attempts are the same document asking again.
        await webview.send({ type: "ready", attempt: 1 });

        expect(blockedSignal?.aborted).toBe(true);
        await running;
        provider.dispose();
    });

    it("CommitPanelViewProvider repository runtimes skip graph refresh for non-active scoped actions", async () => {
        vi.useFakeTimers();
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        const repoBGitOps = makeGitOpsMock();
        repoBGitOps.getStatus.mockResolvedValue([
            { path: "src/b.ts", status: "M", staged: false, additions: 2, deletions: 0 },
        ]);
        provider.setRepositories(
            [
                { root: "/repo", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo",
        );
        const runtimeB = (
            provider as unknown as {
                runtimes: Map<string, { gitOps: ReturnType<typeof makeGitOpsMock> }>;
            }
        ).runtimes.get("/repo-b");
        expect(runtimeB).toBeDefined();
        runtimeB!.gitOps = repoBGitOps;
        gitOps.getLog.mockClear();
        repoBGitOps.fetch.mockClear();
        repoBGitOps.getStatus.mockClear();
        repoBGitOps.listStashes.mockClear();
        repoBGitOps.getLog.mockClear();
        postMessageSpy.mockClear();

        try {
            const fetch = webview.send({ type: "fetch", repositoryRoot: "/repo-b" });
            await vi.advanceTimersByTimeAsync(1_000);
            await fetch;
        } finally {
            vi.useRealTimers();
        }

        expect(repoBGitOps.fetch).toHaveBeenCalledTimes(1);
        expect(repoBGitOps.getStatus).toHaveBeenCalledWith({ withStats: "lazy" });
        expect(repoBGitOps.listStashes).toHaveBeenCalledTimes(1);
        expect(repoBGitOps.getLog).not.toHaveBeenCalled();
        expect(gitOps.getLog).not.toHaveBeenCalled();
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "update",
                repositoryRoot: "/repo-b",
                files: [expect.objectContaining({ path: "src/b.ts" })],
            }),
        );
        expect(postMessageSpy).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: "loadCommits" }),
        );
        provider.dispose();
    });

    it("CommitPanelViewProvider repository runtimes skip graph refresh for non-active abortMerge", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        const repoBGitOps = makeGitOpsMock();
        // Abort derives root-bound GitOps; this double is already bound to its repository.
        Object.assign(repoBGitOps, { deriveFor: vi.fn(() => repoBGitOps) });
        repoBGitOps.getStatus.mockResolvedValue([
            { path: "src/b.ts", status: "M", staged: false, additions: 2, deletions: 0 },
        ]);
        provider.setRepositories(
            [
                { root: "/repo", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo",
        );
        const runtimeB = (
            provider as unknown as {
                runtimes: Map<string, { gitOps: ReturnType<typeof makeGitOpsMock> }>;
            }
        ).runtimes.get("/repo-b");
        expect(runtimeB).toBeDefined();
        runtimeB!.gitOps = repoBGitOps;
        const workingTreeChanged = vi.fn();
        const disposable = provider.onDidChangeWorkingTree(workingTreeChanged);
        gitOps.getLog.mockClear();
        repoBGitOps.abortMerge.mockClear();
        repoBGitOps.getStatus.mockClear();
        repoBGitOps.listStashes.mockClear();
        repoBGitOps.getLog.mockClear();
        executeCommand.mockClear();
        postMessageSpy.mockClear();
        showWarningMessage.mockResolvedValueOnce("Abort Merge");

        await webview.send({ type: "abortMerge", repositoryRoot: "/repo-b" });

        expect(repoBGitOps.abortMerge).toHaveBeenCalledTimes(1);
        expect(repoBGitOps.getStatus).toHaveBeenCalledWith({ withStats: "lazy" });
        expect(repoBGitOps.listStashes).toHaveBeenCalledTimes(1);
        expect(repoBGitOps.getLog).not.toHaveBeenCalled();
        expect(gitOps.getLog).not.toHaveBeenCalled();
        expect(workingTreeChanged).toHaveBeenCalledTimes(1);
        expect(executeCommand).toHaveBeenCalledWith("intelligit.mergeConflictsRefresh");
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "update",
                repositoryRoot: "/repo-b",
                files: [expect.objectContaining({ path: "src/b.ts" })],
            }),
        );
        expect(postMessageSpy).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: "loadCommits" }),
        );
        disposable.dispose();
        provider.dispose();
    });

    it("CommitPanelViewProvider repository runtimes route scoped publishBranch through selected runtime", async () => {
        const secrets = makeSecretStorage();
        const { provider, gitOps, webview } = await setupCommitPanelProvider(undefined, {
            secrets,
        });
        const repoBGitOps = makeGitOpsMock();
        repoBGitOps.getBranches.mockResolvedValue([
            {
                name: "feature-b",
                hash: "def5678",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
        ]);
        provider.setRepositories(
            [
                { root: "/repo", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo",
        );
        const runtimeB = (
            provider as unknown as {
                runtimes: Map<string, { gitOps: ReturnType<typeof makeGitOpsMock> }>;
            }
        ).runtimes.get("/repo-b");
        expect(runtimeB).toBeDefined();
        runtimeB!.gitOps = repoBGitOps;
        gitOps.hasAnyCommits.mockClear();
        gitOps.getBranches.mockClear();
        repoBGitOps.hasAnyCommits.mockClear();
        repoBGitOps.getBranches.mockClear();
        executeCommand.mockClear();
        runPublishBranchFlowSpy.mockClear();

        await webview.send({ type: "publishBranch", repositoryRoot: "/repo-b" });

        expect(repoBGitOps.hasAnyCommits).toHaveBeenCalled();
        expect(repoBGitOps.getBranches).toHaveBeenCalledTimes(1);
        expect(gitOps.hasAnyCommits).not.toHaveBeenCalled();
        expect(gitOps.getBranches).not.toHaveBeenCalled();
        expect(runPublishBranchFlowSpy).toHaveBeenCalledWith(
            repoBGitOps,
            "feature-b",
            "/repo-b",
            secrets,
        );
        expect(executeCommand).not.toHaveBeenCalledWith("intelligit.publishBranch");
        provider.dispose();
    });

    it("CommitPanelViewProvider repository runtimes route unpublished push publish through selected runtime", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        const repoBGitOps = makeGitOpsMock();
        repoBGitOps.getBranches.mockResolvedValue([
            {
                name: "feature-b",
                hash: "def5678",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
        ]);
        repoBGitOps.getStatus.mockResolvedValue([]);
        provider.setRepositories(
            [
                { root: "/repo", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo",
        );
        const runtimeB = (
            provider as unknown as {
                runtimes: Map<string, { gitOps: ReturnType<typeof makeGitOpsMock> }>;
            }
        ).runtimes.get("/repo-b");
        expect(runtimeB).toBeDefined();
        runtimeB!.gitOps = repoBGitOps;
        gitOps.hasAnyCommits.mockClear();
        gitOps.getBranches.mockClear();
        gitOps.push.mockClear();
        repoBGitOps.hasAnyCommits.mockClear();
        repoBGitOps.getBranches.mockClear();
        repoBGitOps.push.mockClear();
        executeCommand.mockClear();
        runPublishBranchFlowSpy.mockClear();

        pushDialogState.open.mockClear();
        await webview.send({ type: "push", repositoryRoot: "/repo-b" });
        expect(pushDialogState.open).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ gitOps: repoBGitOps, force: false }),
        );
        // Without a remote the dialog hands over to Publish, which must stay on runtime B.
        const [[dialog]] = pushDialogState.open.mock.calls as unknown as [
            [{ publish: () => Promise<void> }],
        ];
        await dialog.publish();

        expect(repoBGitOps.hasAnyCommits).toHaveBeenCalled();
        expect(repoBGitOps.getBranches).toHaveBeenCalled();
        expect(repoBGitOps.push).not.toHaveBeenCalled();
        expect(gitOps.hasAnyCommits).not.toHaveBeenCalled();
        expect(gitOps.getBranches).not.toHaveBeenCalled();
        expect(gitOps.push).not.toHaveBeenCalled();
        expect(runPublishBranchFlowSpy).toHaveBeenCalledWith(
            repoBGitOps,
            "feature-b",
            "/repo-b",
            undefined,
        );
        expect(executeCommand).not.toHaveBeenCalledWith("intelligit.publishBranch");
        provider.dispose();
    });

    it("CommitPanelViewProvider repository runtimes route post-commit publish prompt through selected runtime", async () => {
        const { provider, gitOps } = await setupCommitPanelProvider();
        const repoBGitOps = makeGitOpsMock();
        repoBGitOps.getBranches.mockResolvedValue([
            {
                name: "feature-b",
                hash: "def5678",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
        ]);
        provider.setRepositories(
            [
                { root: "/repo", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo",
        );
        const testProvider = provider as unknown as {
            maybeOfferPublishBranch(runtime: unknown): Promise<void>;
            runtimes: Map<string, { gitOps: ReturnType<typeof makeGitOpsMock> }>;
        };
        const runtimeB = testProvider.runtimes.get("/repo-b");
        expect(runtimeB).toBeDefined();
        runtimeB!.gitOps = repoBGitOps;
        showInformationMessage.mockResolvedValueOnce("Publish Branch...");
        gitOps.hasAnyCommits.mockClear();
        gitOps.getBranches.mockClear();
        repoBGitOps.hasAnyCommits.mockClear();
        repoBGitOps.getBranches.mockClear();
        executeCommand.mockClear();
        runPublishBranchFlowSpy.mockClear();

        await testProvider.maybeOfferPublishBranch(runtimeB);

        expect(showInformationMessage).toHaveBeenCalledWith(
            'Branch "{branch}" has not been published.',
            "Publish Branch...",
        );
        expect(repoBGitOps.hasAnyCommits).toHaveBeenCalledTimes(2);
        expect(repoBGitOps.getBranches).toHaveBeenCalledTimes(2);
        expect(gitOps.hasAnyCommits).not.toHaveBeenCalled();
        expect(gitOps.getBranches).not.toHaveBeenCalled();
        expect(runPublishBranchFlowSpy).toHaveBeenCalledWith(
            repoBGitOps,
            "feature-b",
            "/repo-b",
            undefined,
        );
        expect(executeCommand).not.toHaveBeenCalledWith("intelligit.publishBranch");
        provider.dispose();
    });

    it("CommitPanelViewProvider handles staging and unstaging", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        expect(gitOps.getStatus).toHaveBeenCalled();
        expect(postMessageSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "update" }));

        await webview.send({ type: "stageFiles", paths: ["src/a.ts"] });
        await webview.send({ type: "unstageFiles", paths: ["src/a.ts"] });
        expect(gitOps.stageFiles).toHaveBeenCalledWith(["src/a.ts"]);
        expect(gitOps.unstageFiles).toHaveBeenCalledWith(["src/a.ts"]);
        provider.dispose();
    });

    it("CommitPanelViewProvider tracks unversioned files with intent-to-add and a silent refresh", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        const workingTreeChanged = vi.fn();
        const disposable = provider.onDidChangeWorkingTree(workingTreeChanged);
        gitOps.getStatus.mockResolvedValue([
            { path: "new-file.txt", status: "?", staged: false, additions: 0, deletions: 0 },
        ]);
        postMessageSpy.mockClear();
        executeCommand.mockClear();

        await webview.send({ type: "trackUnversionedFiles", paths: ["new-file.txt"] });

        expect(gitOps.intentToAddFiles).toHaveBeenCalledWith(["new-file.txt"]);
        expect(workingTreeChanged).toHaveBeenCalledTimes(1);
        expect(postMessageSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "update" }));
        expect(refreshingStates()).toEqual([]);
        expect(executeCommand).not.toHaveBeenCalledWith(
            "setContext",
            "intelligit.commitPanel.refreshing",
            true,
        );
        disposable.dispose();
        provider.dispose();
    });

    it("CommitPanelViewProvider accepts already intent-to-add files from stale drop checks", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        gitOps.getStatus.mockResolvedValue([
            { path: "new-file.txt", status: "A", staged: false, additions: 0, deletions: 0 },
        ]);

        await webview.send({ type: "trackUnversionedFiles", paths: ["new-file.txt"] });

        expect(gitOps.intentToAddFiles).toHaveBeenCalledWith(["new-file.txt"]);
        expect(showErrorMessage).not.toHaveBeenCalledWith(expect.stringContaining("unversioned"));
        provider.dispose();
    });

    it("CommitPanelViewProvider rejects stale track-unversioned requests before intent-to-add", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        gitOps.getStatus.mockResolvedValue([
            { path: "new-file.txt", status: "M", staged: false, additions: 1, deletions: 0 },
        ]);

        await webview.send({ type: "trackUnversionedFiles", paths: ["new-file.txt"] });

        expect(gitOps.intentToAddFiles).not.toHaveBeenCalled();
        expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("unversioned"));
        provider.dispose();
    });

    it("CommitPanelViewProvider silently refreshes when a resolved view becomes visible", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        gitOps.getStatus.mockResolvedValue([
            { path: "visible.ts", status: "M", staged: false, additions: 2, deletions: 0 },
        ]);
        gitOps.getStatus.mockClear();
        postMessageSpy.mockClear();
        executeCommand.mockClear();

        webview.setVisible(false);
        await flushMicrotasks();
        expect(gitOps.getStatus).not.toHaveBeenCalled();

        webview.setVisible(true);
        for (let i = 0; i < 10; i += 1) {
            await flushMicrotasks();
            const hasVisibleUpdate = postMessageSpy.mock.calls.some(([message]) => {
                if (
                    typeof message !== "object" ||
                    message === null ||
                    !("type" in message) ||
                    message.type !== "update" ||
                    !("files" in message) ||
                    !Array.isArray(message.files)
                ) {
                    return false;
                }
                return message.files.some(
                    (file) =>
                        typeof file === "object" &&
                        file !== null &&
                        "path" in file &&
                        file.path === "visible.ts",
                );
            });
            if (hasVisibleUpdate) break;
        }

        expect(gitOps.getStatus).toHaveBeenCalled();
        expect(refreshingStates()).toEqual([]);
        expect(executeCommand).not.toHaveBeenCalledWith(
            "setContext",
            "intelligit.commitPanel.refreshing",
            true,
        );
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "update",
                files: expect.arrayContaining([expect.objectContaining({ path: "visible.ts" })]),
            }),
        );
        provider.dispose();
    });

    it("CommitPanelViewProvider refreshSilent updates without showing refreshing state", async () => {
        const { provider } = await setupCommitPanelProvider();
        postMessageSpy.mockClear();
        executeCommand.mockClear();

        await (provider as typeof provider & { refreshSilent(): Promise<void> }).refreshSilent();

        const messages = postMessageSpy.mock.calls.map(([message]) => message);
        const updateIndex = messages.findIndex(
            (message) =>
                typeof message === "object" &&
                message !== null &&
                "type" in message &&
                message.type === "update",
        );

        expect(updateIndex).toBeGreaterThanOrEqual(0);
        expect(refreshingStates()).toEqual([]);
        expect(executeCommand).not.toHaveBeenCalledWith(
            "setContext",
            "intelligit.commitPanel.refreshing",
            true,
        );
        provider.dispose();
    });

    it("CommitPanelViewProvider replays the cached file snapshot when the webview becomes ready", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        gitOps.getStatus.mockResolvedValue([
            { path: "later.ts", status: "M", staged: false, additions: 2, deletions: 0 },
        ]);
        postMessageSpy.mockClear();

        await webview.send({ type: "ready" });

        const updates = postMessageSpy.mock.calls
            .map(([message]) => message)
            .filter(
                (message): message is { type: "update"; files: Array<{ path: string }> } =>
                    typeof message === "object" &&
                    message !== null &&
                    "type" in message &&
                    message.type === "update" &&
                    "files" in message,
            );
        expect(updates[0]?.files.map((file) => file.path)).toEqual(["src/a.ts"]);
        provider.dispose();
    });

    it("CommitPanelViewProvider still updates files when stash metadata refresh fails", async () => {
        const { provider } = await setupCommitPanelProvider((gitOps) => {
            gitOps.getStatus.mockResolvedValueOnce([
                { path: "src/a.ts", status: "M", staged: false, additions: 1, deletions: 0 },
                { path: "src/b.ts", status: "?", staged: false, additions: 0, deletions: 0 },
            ]);
            gitOps.listStashes.mockRejectedValueOnce(new Error("stash metadata failed"));
        });

        const updates = postMessageSpy.mock.calls
            .map(([message]) => message)
            .filter(
                (message): message is { type: "update"; files: Array<{ path: string }> } =>
                    typeof message === "object" &&
                    message !== null &&
                    "type" in message &&
                    message.type === "update" &&
                    "files" in message,
            );

        expect(updates.at(-1)?.files.map((file) => file.path)).toEqual(["src/a.ts", "src/b.ts"]);
        provider.dispose();
    });

    it("CommitPanelViewProvider clears stash files when a new selected stash fails to load", async () => {
        const { provider, gitOps } = await setupCommitPanelProvider();
        gitOps.listStashes.mockResolvedValueOnce([
            { index: 1, message: "On main: next", date: "2026-02-20T00:00:00Z", hash: "next" },
        ]);
        gitOps.getStashFiles.mockRejectedValueOnce(new Error("stash files failed"));
        postMessageSpy.mockClear();

        await (provider as typeof provider & { refreshSilent(): Promise<void> }).refreshSilent();

        const updates = postMessageSpy.mock.calls
            .map(([message]) => message)
            .filter(
                (
                    message,
                ): message is {
                    type: "update";
                    selectedStashIndex: number | null;
                    stashFiles: Array<{ path: string }>;
                } =>
                    typeof message === "object" &&
                    message !== null &&
                    "type" in message &&
                    message.type === "update" &&
                    "stashFiles" in message,
            );
        expect(updates.at(-1)).toEqual(
            expect.objectContaining({
                selectedStashIndex: 1,
                stashFiles: [],
            }),
        );
        provider.dispose();
    });

    it("CommitPanelViewProvider ignores stale refresh results from older requests", async () => {
        const { provider, gitOps } = await setupCommitPanelProvider();
        let resolveSlowStatus: (
            files: Array<{
                path: string;
                status: "M";
                staged: false;
                additions: number;
                deletions: number;
            }>,
        ) => void = () => {};
        const slowStatus = new Promise<
            Array<{
                path: string;
                status: "M";
                staged: false;
                additions: number;
                deletions: number;
            }>
        >((resolve) => {
            resolveSlowStatus = resolve;
        });
        gitOps.getStatus
            .mockImplementationOnce(async () => slowStatus)
            .mockResolvedValueOnce([
                { path: "newer.ts", status: "M", staged: false, additions: 3, deletions: 0 },
            ]);
        postMessageSpy.mockClear();

        const slowRefresh = (
            provider as typeof provider & { refreshSilent(): Promise<void> }
        ).refreshSilent();
        const fastRefresh = (
            provider as typeof provider & { refreshSilent(): Promise<void> }
        ).refreshSilent();
        resolveSlowStatus([
            { path: "stale.ts", status: "M", staged: false, additions: 1, deletions: 0 },
        ]);
        await Promise.all([slowRefresh, fastRefresh]);

        const updates = postMessageSpy.mock.calls
            .map(([message]) => message)
            .filter(
                (message): message is { type: "update"; files: Array<{ path: string }> } =>
                    typeof message === "object" &&
                    message !== null &&
                    "type" in message &&
                    message.type === "update" &&
                    "files" in message,
            );
        expect(updates.at(-1)?.files.map((file) => file.path)).toEqual(["newer.ts"]);
        provider.dispose();
    });

    it("CommitPanelViewProvider adds no graph commits while a first page loads (#565)", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        const firstPage = await gitOps.getLog();
        let releaseSearch!: () => void;
        gitOps.getLog.mockClear();
        gitOps.getLog.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    releaseSearch = () => resolve(firstPage);
                }),
        );
        postMessageSpy.mockClear();

        const search = webview.send({ type: "filterText", text: "feat" });
        await vi.waitFor(() => expect(gitOps.getLog).toHaveBeenCalledTimes(1));
        await webview.send({ type: "loadMore" });
        releaseSearch();
        await search;

        // Read again from offset 0, the page would have added the newest commits below the old rows.
        expect(gitOps.getLog.mock.calls.map((call) => call[3])).toEqual([0]);
        const pages = postMessageSpy.mock.calls
            .map(([message]) => message)
            .filter((message) => message?.type === "loadCommits");
        expect(pages).toEqual([expect.objectContaining({ append: false })]);
        provider.dispose();
    });

    it("CommitPanelViewProvider announces the cold-start load that fills the shelf and stash tabs", async () => {
        // The webview mounts against an empty cache, so it renders "No shelves." while
        // Git is still being read. Without this the wait is indistinguishable from an
        // empty repository — the refresh icon has to say the panel is still working.
        const { provider } = await setupCommitPanelProvider();
        expect(refreshingStates()).toEqual([true, false]);
        provider.dispose();
    });

    it("CommitPanelViewProvider keeps the blue refresh indicator visible long enough to be seen", async () => {
        const { provider } = await setupCommitPanelProvider();
        await provider.refresh();
        postMessageSpy.mockClear();
        executeCommand.mockClear();

        vi.useFakeTimers();
        try {
            const refresh = provider.refresh();
            await vi.advanceTimersByTimeAsync(0);

            expect(refreshingStates()).toEqual([true]);
            expect(executeCommand).toHaveBeenCalledWith(
                "setContext",
                "intelligit.commitPanel.refreshing",
                true,
            );

            await vi.advanceTimersByTimeAsync(599);
            expect(refreshingStates()).toEqual([true]);
            expect(executeCommand).not.toHaveBeenCalledWith(
                "setContext",
                "intelligit.commitPanel.refreshing",
                false,
            );

            await vi.advanceTimersByTimeAsync(1);
            await refresh;

            expect(refreshingStates()).toEqual([true, false]);
            expect(executeCommand).toHaveBeenCalledWith(
                "setContext",
                "intelligit.commitPanel.refreshing",
                false,
            );
        } finally {
            vi.useRealTimers();
        }
        provider.dispose();
    });

    it("CommitPanelViewProvider keeps global refresh context active until overlapping visible repository refreshes finish", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        const repoBGitOps = makeGitOpsMock();
        repoBGitOps.getStatus.mockResolvedValue([
            { path: "src/b.ts", status: "M", staged: false, additions: 2, deletions: 0 },
        ]);
        provider.setRepositories(
            [
                { root: "/repo", label: "Repo A" },
                { root: "/repo-b", label: "Repo B" },
            ],
            "/repo",
        );
        const runtimeB = (
            provider as unknown as {
                runtimes: Map<string, { gitOps: ReturnType<typeof makeGitOpsMock> }>;
            }
        ).runtimes.get("/repo-b");
        expect(runtimeB).toBeDefined();
        runtimeB!.gitOps = repoBGitOps;
        await webview.send({ type: "setExpandedRepositories", repositoryRoots: ["/repo-b"] });
        postMessageSpy.mockClear();
        executeCommand.mockClear();

        type StatusFile = {
            path: string;
            status: "M";
            staged: false;
            additions: number;
            deletions: number;
        };
        let resolveActiveStatus: (files: StatusFile[]) => void = () => {};
        let resolveExpandedStatus: (files: StatusFile[]) => void = () => {};
        const activeStatus = new Promise<StatusFile[]>((resolve) => {
            resolveActiveStatus = resolve;
        });
        const expandedStatus = new Promise<StatusFile[]>((resolve) => {
            resolveExpandedStatus = resolve;
        });
        gitOps.getStatus.mockImplementationOnce(() => activeStatus);
        repoBGitOps.getStatus.mockImplementationOnce(() => expandedStatus);

        vi.useFakeTimers();
        try {
            const refresh = provider.refresh();
            await vi.advanceTimersByTimeAsync(0);

            expect(executeCommand).toHaveBeenCalledWith(
                "setContext",
                "intelligit.commitPanel.refreshing",
                true,
            );

            resolveActiveStatus([
                { path: "active.ts", status: "M", staged: false, additions: 1, deletions: 0 },
            ]);
            await flushMicrotasks();
            await vi.advanceTimersByTimeAsync(600);

            expect(executeCommand).not.toHaveBeenCalledWith(
                "setContext",
                "intelligit.commitPanel.refreshing",
                false,
            );

            resolveExpandedStatus([
                { path: "expanded.ts", status: "M", staged: false, additions: 1, deletions: 0 },
            ]);
            await flushMicrotasks();
            await refresh;

            expect(executeCommand).toHaveBeenCalledWith(
                "setContext",
                "intelligit.commitPanel.refreshing",
                false,
            );
        } finally {
            vi.useRealTimers();
        }
        provider.dispose();
    });

    it("CommitPanelViewProvider marks unpublished branches and routes publish action", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        gitOps.getBranches.mockResolvedValue([
            {
                name: "main",
                hash: "abc1234",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
        ]);

        withProgress.mockClear();
        await webview.send({ type: "refresh" });
        const view = (provider as unknown as { view: Record<string, unknown> }).view;
        expect(view.description).toBe("");
        expect(withProgress).toHaveBeenCalledWith(
            { location: { viewId: "intelligit.commitPanel" } },
            expect.any(Function),
        );
        await webview.send({ type: "publishBranch" });

        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "update",
                currentBranchHasUpstream: false,
            }),
        );
        expect(runPublishBranchFlowSpy).toHaveBeenCalledWith(gitOps, "main", "/repo", undefined);
        expect(executeCommand).not.toHaveBeenCalledWith("intelligit.publishBranch");
        provider.dispose();
    });

    it.each(
        ["commit", "commitAndPush", "commitSelected"].flatMap((type) =>
            ["same host", "second host"].map((writer) => [type, writer]),
        ),
    )(
        "CommitPanelViewProvider preserves a newer aggregate draft during %s from %s",
        async (type, writer) => {
            // Match the provider's module instance after the earlier hydration test resets modules.
            const { ChangelistStore } = await import("../../../src/changes/changelistStore");
            const gitDir = await mkdtemp(path.join(tmpdir(), "intelligit-draft-hosts-"));
            const { provider, gitOps, webview, draftStore } = await setupCommitPanelProvider(
                undefined,
                { root: gitDir },
            );
            const bridge = (
                provider as unknown as {
                    nativeCommitInputBridge: { setFromPanel(root: string, message: string): void };
                }
            ).nativeCommitInputBridge;
            const nativeMirror = vi.spyOn(bridge, "setFromPanel");
            let finishCommit!: () => void;
            gitOps.commit.mockImplementation(
                () =>
                    new Promise<string>((resolve) => {
                        finishCommit = () => resolve("ok");
                    }),
            );
            try {
                await webview.send({ type: "saveCommitDraft", message: "captured draft" });
                await ChangelistStore.forStorage(draftStore).connect(gitDir, gitDir);
                const secondHost = new ChangelistStore(createMemento());
                await secondHost.connect(gitDir, gitDir);
                const commit = webview.send({
                    type,
                    message: "captured draft",
                    amend: false,
                    push: false,
                    paths: ["src/a.ts"],
                });
                await flushMicrotasks();
                expect(gitOps.commit).toHaveBeenCalled();
                if (writer === "second host") {
                    await secondHost.saveDraft(gitDir, "all", "captured draft", "newer draft");
                } else {
                    await webview.send({ type: "saveCommitDraft", message: "newer draft" });
                }
                finishCommit();
                await commit;
                expect(
                    ChangelistStore.forStorage(draftStore).draft(gitDir, "all"),
                    "commit completion must preserve the newer aggregate draft",
                ).toBe("newer draft");
                expect(nativeMirror).not.toHaveBeenCalledWith(gitDir, "");
                expect(postMessageSpy).toHaveBeenCalledWith(
                    expect.objectContaining({
                        type: "committed",
                        clearCommitMessage: false,
                    }),
                );
            } finally {
                provider.dispose();
                await removeScratchDirectories(gitDir);
            }
        },
    );

    it("CommitPanelViewProvider clears stored commit text after successful commit flows by default", async () => {
        const { provider, gitOps, webview, draftStore } = await setupCommitPanelProvider();
        await webview.send({ type: "saveCommitDraft", message: "feat: keep draft" });
        await webview.send({ type: "commit", message: "", amend: false });
        expect(showWarningMessage).toHaveBeenCalledWith("Enter a commit message.");

        await webview.send({
            type: "commitSelected",
            message: "feat: selected",
            amend: false,
            push: false,
            paths: [],
        });
        expect(showWarningMessage).toHaveBeenCalledWith("Select files to commit.");
        expect(gitOps.stageFiles).not.toHaveBeenCalled();

        gitOps.getStatus.mockResolvedValue([]);
        await webview.send({ type: "commit", message: "feat: ok", amend: false });
        await webview.send({
            type: "commitSelected",
            message: "feat: selected",
            amend: false,
            push: true,
            paths: ["src/a.ts"],
        });
        await webview.send({ type: "commitAndPush", message: "feat: push", amend: false });
        expect(gitOps.commit).toHaveBeenCalled();
        expect(gitOps.commitAndPush).not.toHaveBeenCalled();
        expect(gitOps.push).toHaveBeenCalled();
        expect(withProgress).toHaveBeenCalled();
        expect(new ChangelistStore(draftStore).draft("/repo", "all")).toBe("");
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({ type: "committed", clearCommitMessage: true }),
        );

        await webview.send({ type: "getLastCommitMessage" });
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "lastCommitMessage",
            repositoryRoot: "/repo",
            message: "last message",
        });

        await webview.send({ type: "getAmendBranchCommits" });
        expect(gitOps.getAmendBranchCommits).toHaveBeenCalled();
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "amendBranchCommits",
            repositoryRoot: "/repo",
            commits: [
                {
                    hash: "abc1234".padEnd(40, "0"),
                    shortHash: "abc1234",
                    subject: "feat: amend ctx",
                    date: "2026-02-19T00:00:00Z",
                },
            ],
        });
        provider.dispose();
    });

    it("CommitPanelViewProvider retains stored commit text when clearLastCommit is false", async () => {
        commitChecksConfiguration.clearLastCommit = false;
        const { provider, webview, draftStore } = await setupCommitPanelProvider();
        await webview.send({ type: "saveCommitDraft", message: "feat: retain" });
        await webview.send({ type: "commit", message: "feat: retain", amend: false });

        expect(new ChangelistStore(draftStore).draft("/repo", "all")).toBe("feat: retain");
        expect(draftStore.update).not.toHaveBeenCalledWith("commitDraft:/repo", undefined);
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({ type: "committed", clearCommitMessage: false }),
        );
        provider.dispose();
    });

    it("CommitPanelViewProvider reports commit completion when draft cleanup rejects", async () => {
        const { provider, draftStore } = await setupCommitPanelProvider();
        const testProvider = provider as unknown as {
            handleMessage: (message: unknown) => Promise<void>;
        };
        draftStore.update.mockRejectedValueOnce(new Error("draft cleanup failed"));

        await testProvider.handleMessage({ type: "commit", message: "feat: saved", amend: false });

        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({ type: "committed", clearCommitMessage: false }),
        );
        provider.dispose();
    });

    it("CommitPanelViewProvider preserves push rejection when draft cleanup rejects", async () => {
        const { provider, gitOps, draftStore } = await setupCommitPanelProvider();
        const testProvider = provider as unknown as {
            handleMessage: (message: unknown) => Promise<void>;
        };
        const pushError = new Error("push failed");
        gitOps.push.mockRejectedValueOnce(pushError);
        draftStore.update.mockRejectedValueOnce(new Error("draft cleanup failed"));

        await expect(
            testProvider.handleMessage({
                type: "commitAndPush",
                message: "feat: saved",
                amend: false,
            }),
        ).rejects.toThrow(pushError);
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({ type: "committed", clearCommitMessage: false }),
        );
        provider.dispose();
    });

    it("CommitPanelViewProvider restores and saves commit draft text per repo", async () => {
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const gitOps = makeGitOpsMock();
        const draftStore = createMemento({ "commitDraft:/repo": "draft from storage" });
        const provider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            draftStore as unknown as object,
        );
        const webview = createWebviewView();

        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        await webview.send({ type: "ready" });

        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "restoreCommitDraft",
            repositoryRoot: "/repo",
            message: "draft from storage",
        });

        await webview.send({ type: "saveCommitDraft", message: "draft changed" });
        expect(new ChangelistStore(draftStore).draft("/repo", "all")).toBe("draft changed");

        provider.dispose();
    });

    it("CommitPanelViewProvider validates malformed commit payloads defensively", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();

        // Each payload exercises a single validation guard independently:
        // 1. Non-string message with valid paths → message guard
        await webview.send({
            type: "commitSelected",
            message: undefined,
            amend: false,
            push: false,
            paths: ["src/a.ts"],
        });
        // 2. Valid message with empty paths → paths guard
        await webview.send({
            type: "commitSelected",
            message: "valid msg",
            amend: false,
            push: false,
            paths: [],
        });
        // 3. Null message on commitAndPush → message guard
        await webview.send({ type: "commitAndPush", message: null, amend: false });

        expect(showWarningMessage).toHaveBeenCalledTimes(3);
        expect(showWarningMessage).toHaveBeenNthCalledWith(1, "Enter a commit message.");
        expect(showWarningMessage).toHaveBeenNthCalledWith(2, "Select files to commit.");
        expect(showWarningMessage).toHaveBeenNthCalledWith(3, "Enter a commit message.");
        expect(gitOps.stageFiles).not.toHaveBeenCalled();
        expect(gitOps.commit).not.toHaveBeenCalled();
        expect(gitOps.commitAndPush).not.toHaveBeenCalled();

        provider.dispose();
    });

    it("CommitPanelViewProvider keeps branch out of the header and fires file count after commit", async () => {
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const gitOps = makeGitOpsMock();
        const draftStore = createMemento();
        const provider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            draftStore as unknown as object,
        );
        const webview = createWebviewView();

        // Register event listener BEFORE resolving the view (which triggers refreshData)
        const counts: number[] = [];
        provider.onDidChangeFileCount((n: number) => counts.push(n));

        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        provider.setRepositoryLabel("pycharm-git-for-vscode");
        await webview.send({ type: "ready" });

        const view = (provider as unknown as { view: Record<string, unknown> }).view;

        // Initial state: getStatus returns 1 file -> no duplicated header branch and file-count event.
        // The activity bar count is carried by the hidden fileCountBadge view to avoid double counting.
        expect(view.description).toBe("");
        expect(view.badge).toBeUndefined();
        expect(counts).toContain(1);

        // After commit, getStatus returns 0 files -> header stays branch-free and count fires 0.
        gitOps.getStatus.mockResolvedValueOnce([]);
        await webview.send({ type: "commit", message: "feat: clear", amend: false });
        expect(view.description).toBe("");
        expect(view.badge).toBeUndefined();
        expect(counts).toContain(0);

        provider.dispose();
    });

    it("CommitPanelViewProvider dedupes status rows and updates file count after working-tree actions", async () => {
        vi.useFakeTimers();
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const gitOps = makeGitOpsMock();
        gitOps.getStatus
            .mockResolvedValueOnce([
                { path: "src/a.ts", status: "M", staged: false, additions: 1, deletions: 0 },
                { path: "src/a.ts", status: "M", staged: true, additions: 2, deletions: 0 },
                { path: "src/b.ts", status: "A", staged: false, additions: 3, deletions: 0 },
            ])
            .mockResolvedValueOnce([
                { path: "src/b.ts", status: "A", staged: true, additions: 3, deletions: 0 },
            ])
            .mockResolvedValueOnce([
                { path: "src/b.ts", status: "A", staged: false, additions: 3, deletions: 0 },
                { path: "src/c.ts", status: "M", staged: false, additions: 1, deletions: 1 },
            ])
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([
                { path: "src/d.ts", status: "M", staged: false, additions: 4, deletions: 0 },
            ])
            .mockResolvedValueOnce([
                { path: "src/d.ts", status: "M", staged: false, additions: 4, deletions: 0 },
            ])
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([
                { path: "src/e.ts", status: "D", staged: false, additions: 0, deletions: 5 },
            ])
            .mockResolvedValueOnce([]);
        const provider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            { fsPath: "/repo", path: "/repo" } as unknown as { fsPath: string; path: string },
            createMemento() as unknown as object,
        );
        const webview = createWebviewView();
        const counts: number[] = [];
        const workingTreeEvents: void[] = [];
        provider.onDidChangeFileCount((count) => counts.push(count));
        provider.onDidChangeWorkingTree(() => workingTreeEvents.push(undefined));

        try {
            provider.resolveWebviewView(
                webview.view as unknown as object,
                {} as unknown as object,
                {} as unknown as object,
            );
            await webview.send({ type: "ready" });

            const view = (provider as unknown as { view: Record<string, unknown> }).view;
            expect(view.description).toBe("");
            expect(view.badge).toBeUndefined();

            await flushVisibleRefresh(webview.send({ type: "stageFiles", paths: ["src/a.ts"] }));
            expect(view.description).toBe("");

            await flushVisibleRefresh(webview.send({ type: "unstageFiles", paths: ["src/b.ts"] }));
            expect(view.description).toBe("");

            await flushVisibleRefresh(
                webview.send({ type: "commit", message: "feat: commit", amend: false }),
            );
            expect(view.description).toBe("");

            await flushVisibleRefresh(
                webview.send({
                    type: "commitSelected",
                    message: "feat: selected",
                    amend: false,
                    push: true,
                    paths: ["src/d.ts"],
                }),
            );
            expect(view.description).toBe("");

            showWarningMessage.mockResolvedValueOnce("Rollback");
            await flushVisibleRefresh(webview.send({ type: "rollback", paths: [] }));
            expect(view.description).toBe("");

            showWarningMessage.mockResolvedValueOnce("Delete");
            await flushVisibleRefresh(webview.send({ type: "deleteFile", path: "src/e.ts" }));
            expect(view.description).toBe("");

            await flushVisibleRefresh(
                webview.send({ type: "stashSave", name: "work", paths: ["src/e.ts"] }),
            );
            expect(view.description).toBe("");

            expect(counts).toEqual([2, 1, 2, 0, 1, 0, 1, 0]);
            expect(workingTreeEvents).toHaveLength(7);
            expect(gitOps.stageFiles).toHaveBeenCalledWith(["src/a.ts"]);
            expect(gitOps.unstageFiles).toHaveBeenCalledWith(["src/b.ts"]);
            expect(gitOps.commit).toHaveBeenCalledWith("feat: commit", false);
            expect(gitOps.commit).toHaveBeenCalledWith("feat: selected", false, ["src/d.ts"]);
            expect(gitOps.commitAndPush).not.toHaveBeenCalled();
            expect(gitOps.push).toHaveBeenCalled();
            expect(gitOps.rollbackAll).toHaveBeenCalled();
            expect(deleteFileWithFallback).toHaveBeenCalledWith(
                gitOps,
                expect.any(Object),
                "src/e.ts",
            );
            expect(gitOps.stashSave).toHaveBeenCalledWith(["src/e.ts"], "work");
        } finally {
            provider.dispose();
            vi.useRealTimers();
        }
    });

    it("CommitPanelViewProvider handles rollback actions", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        showWarningMessage.mockResolvedValueOnce("Rollback");
        await webview.send({ type: "rollback", paths: [] });
        showWarningMessage.mockResolvedValueOnce("Rollback");
        await webview.send({ type: "rollback", paths: ["src/a.ts"] });
        expect(gitOps.rollbackAll).toHaveBeenCalled();
        expect(gitOps.rollbackFiles).toHaveBeenCalledWith(["src/a.ts"]);
        provider.dispose();
    });

    it("CommitPanelViewProvider handles diff/open actions", async () => {
        const { provider, webview } = await setupCommitPanelProvider();
        await webview.send({ type: "showDiff", path: "src/a.ts" });
        expect(executeCommand).toHaveBeenCalledWith("git.openChange", expect.any(Object));
        await webview.send({ type: "openFile", path: "src/a.ts" });
        expect(showTextDocument).toHaveBeenCalled();
        provider.dispose();
    });

    it("CommitPanelViewProvider dispatches shelf mutations and publishes shelf snapshots", async () => {
        const shelfOneFiles = [
            {
                changeId: "change-1",
                worktreeBlock: {
                    path: "src/a.ts",
                    status: "M",
                    patchObjectHash: "a".repeat(64),
                },
                binary: false,
                untracked: false,
                baseAvailability: "none",
                exactReconstruction: true,
                lifecycle: "shelved",
            },
        ];
        const shelf = {
            shelve: vi.fn(async () => ({
                status: "ok",
                entries: [],
                shelfId: "shelf-1",
                newGeneration: 3,
            })),
            listShelves: vi.fn(async () => ({
                shelfIds: ["shelf-1"],
                corruptShelfIds: [],
                catalogGeneration: 7,
                shelves: [
                    {
                        id: "shelf-1",
                        generation: 3,
                        files: shelfOneFiles,
                        metadata: { name: "Shelf one", lifecycle: "shelved" },
                    },
                ],
            })),
            getShelfFiles: vi.fn(async () => shelfOneFiles),
            getHealthWarnings: vi.fn(() => []),
            subscribeToRewrites: vi.fn(() => () => undefined),
        };
        const { provider, webview } = await setupCommitPanelProvider(undefined, {
            shelfService: shelf,
        });
        postMessageSpy.mockClear();

        await webview.send({
            type: "shelveSave",
            requestId: "dock-shelf",
            name: "Shelf one",
            paths: ["src/a.ts"],
            silent: false,
            keepLocal: false,
            idempotencyToken: "dock-token",
            expectedCatalogGeneration: 6,
        });

        expect(shelf.shelve).toHaveBeenCalledWith({
            name: "Shelf one",
            paths: ["src/a.ts"],
            silent: false,
            keepLocal: false,
            idempotencyToken: "dock-token",
            expectedCatalogGeneration: 6,
        });
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "shelfMutationCompleted",
                repositoryRoot: "/repo",
                requestId: "dock-shelf",
                status: "ok",
                newCatalogGeneration: 7,
            }),
        );
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "update",
                shelves: [
                    expect.objectContaining({
                        id: "shelf-1",
                        generation: 3,
                        files: [expect.objectContaining({ changeId: "change-1" })],
                    }),
                ],
                catalogGeneration: 7,
                selectedShelfId: "shelf-1",
            }),
        );
        // The mutation re-reads the shelf catalog, so the refresh icon spins for the
        // fetch instead of leaving the panel looking idle while Git runs.
        expect(refreshingStates()).toEqual([true, false]);

        postMessageSpy.mockClear();
        shelf.getShelfFiles.mockClear();
        await webview.send({ type: "shelfSelect", shelfId: "shelf-1" });
        // Listing already shipped every shelf's files, so selecting one reads nothing more.
        expect(shelf.getShelfFiles).not.toHaveBeenCalled();
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "update",
                selectedShelfId: "shelf-1",
                catalogGeneration: 7,
            }),
        );
        provider.dispose();
    });

    it("CommitPanelViewProvider handles stash operations", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        await webview.send({ type: "stashSave", name: "work", paths: ["src/a.ts"] });
        await webview.send({ type: "stashPop", index: 0 });
        await webview.send({ type: "stashApply", index: 0 });
        showWarningMessage.mockResolvedValueOnce("Apply Change");
        await webview.send({
            type: "cherryPickStashFile",
            index: 0,
            stashHash: "a".repeat(40),
            path: "src/a.ts",
            requestId: "docked-file",
            repositoryRoot: "/repo",
        });
        await webview.send({
            type: "stashUnstash",
            mode: "currentBranch",
            index: 0,
            action: "apply",
            reinstateIndex: true,
            requestId: "docked-apply",
        });
        await webview.send({
            type: "stashUnstash",
            mode: "branch",
            index: 0,
            branchName: "feature/unstash",
            requestId: "docked-branch",
        });
        showWarningMessage.mockResolvedValueOnce("Delete");
        await webview.send({ type: "stashDelete", index: 0, requestId: "docked-delete" });
        showWarningMessage.mockResolvedValueOnce("Clear All Stashes");
        await webview.send({ type: "stashClear", requestId: "docked-clear" });
        expect(gitOps.stashSave).toHaveBeenCalled();
        expect(gitOps.stashPop).toHaveBeenCalledWith(0);
        expect(gitOps.stashApply).toHaveBeenCalledWith(0);
        expect(gitOps.applyStashFile).toHaveBeenCalledWith(0, "a".repeat(40), "src/a.ts");
        expect(gitOps.stashApply).toHaveBeenCalledWith(0, true);
        expect(gitOps.stashBranch).toHaveBeenCalledWith("feature/unstash", 0);
        expect(gitOps.stashDelete).toHaveBeenCalledWith(0);
        expect(gitOps.stashClear).toHaveBeenCalledTimes(1);
        expect(
            postMessageSpy.mock.calls
                .map(([message]) => message)
                .filter((message) => message.type === "stashMutationCompleted"),
        ).toEqual([
            {
                type: "stashMutationCompleted",
                requestId: "docked-file",
                repositoryRoot: "/repo",
            },
            {
                type: "stashMutationCompleted",
                requestId: "docked-apply",
                repositoryRoot: "/repo",
            },
            {
                type: "stashMutationCompleted",
                requestId: "docked-branch",
                repositoryRoot: "/repo",
            },
            {
                type: "stashMutationCompleted",
                requestId: "docked-delete",
                repositoryRoot: "/repo",
            },
            {
                type: "stashMutationCompleted",
                requestId: "docked-clear",
                repositoryRoot: "/repo",
            },
        ]);

        await webview.send({ type: "stashSelect", index: Number.NaN });
        expect(postMessageSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "error",
                message: expect.stringContaining("Expected number"),
            }),
        );

        const applyCount = gitOps.applyStashFile.mock.calls.length;
        await webview.send({
            type: "cherryPickStashFile",
            index: -1,
            stashHash: "b".repeat(40),
            path: "src/a.ts",
            requestId: "docked-invalid-index",
            repositoryRoot: "/repo",
        });
        await webview.send({
            type: "cherryPickStashFile",
            index: 0,
            stashHash: "not-a-hash",
            path: "src/a.ts",
            requestId: "docked-invalid-hash",
            repositoryRoot: "/repo",
        });
        await webview.send({
            type: "cherryPickStashFile",
            index: 0,
            stashHash: "b".repeat(40),
            path: "../secret.txt",
            requestId: "docked-traversal",
            repositoryRoot: "/repo",
        });
        expect(gitOps.applyStashFile).toHaveBeenCalledTimes(applyCount);
        expect(
            postMessageSpy.mock.calls
                .map(([message]) => message)
                .filter((message) =>
                    ["docked-invalid-index", "docked-invalid-hash", "docked-traversal"].includes(
                        message.requestId,
                    ),
                ),
        ).toEqual([
            {
                type: "stashMutationCompleted",
                requestId: "docked-invalid-index",
                repositoryRoot: "/repo",
            },
            {
                type: "stashMutationCompleted",
                requestId: "docked-invalid-hash",
                repositoryRoot: "/repo",
            },
            {
                type: "stashMutationCompleted",
                requestId: "docked-traversal",
                repositoryRoot: "/repo",
            },
        ]);

        // A single-file stash diff owns its working-tree document, so the provider sends it to
        // the editable opener with that real URI rather than the read-only unified panel.
        openEditableDiffMock.mockClear();
        openEditableDiffMock.mockResolvedValueOnce(undefined);
        await webview.send({ type: "showStashDiff", index: 0, path: "src/a.ts" });
        expect(openEditableDiffMock).toHaveBeenCalledWith(
            expect.objectContaining({
                fileUri: expect.objectContaining({ fsPath: "/repo/src/a.ts" }),
                left: expect.objectContaining({ kind: "worktree" }),
                right: expect.objectContaining({ kind: "provider" }),
            }),
            expect.any(Function),
            expect.any(Function),
        );
        // The opener is mocked here, so nothing drives the stash side by itself and the
        // `setDiffData` assertion this replaced could no longer fire. Drive the side directly: it
        // must resolve the stash blob by the stash's stable commit hash, never `stash@{index}`.
        const stashSide = openEditableDiffMock.mock.calls.at(-1)?.[0] as {
            right: { load: (maxOutputBytes: number) => Promise<{ status: string }> };
        };
        await expect(stashSide.right.load(1_000_000)).resolves.toEqual(
            expect.objectContaining({ status: "loaded" }),
        );
        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("src/a.ts", "stashhash");
        expect(executeCommand).not.toHaveBeenCalledWith(
            "vscode.diff",
            expect.objectContaining({
                scheme: "intelligit-diff",
                path: "/src/a.ts",
                query: expect.stringContaining('"ref":"Local File"'),
            }),
            expect.objectContaining({
                scheme: "intelligit-diff",
                path: "/src/a.ts",
                query: expect.stringContaining('"ref":"Stash {reference}"'),
            }),
            "{path} (Local File <-> Stash {reference})",
            { preview: true },
        );
        provider.dispose();
    });

    it("CommitPanelViewProvider opens conflicts after stash pop conflict", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        gitOps.stashPop.mockRejectedValueOnce(new Error("stash pop failed"));
        gitOps.getConflictFilesDetailed.mockResolvedValueOnce([
            { path: "src/a.ts", code: "UU", ours: "Modified", theirs: "Modified" },
        ]);

        await webview.send({ type: "stashPop", index: 0 });

        expect(executeCommand).toHaveBeenCalledWith("intelligit.openConflictSession", {
            repositoryRoot: "/repo",
        });
        expect(postMessageSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
        provider.dispose();
    });

    it("CommitPanelViewProvider opens conflicts after stash apply conflict", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        gitOps.stashApply.mockRejectedValueOnce(new Error("stash apply failed"));
        gitOps.getConflictFilesDetailed.mockResolvedValueOnce([
            { path: "src/a.ts", code: "UU", ours: "Modified", theirs: "Modified" },
        ]);

        await webview.send({ type: "stashApply", index: 0 });

        expect(executeCommand).toHaveBeenCalledWith("intelligit.openConflictSession", {
            repositoryRoot: "/repo",
        });
        expect(postMessageSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
        provider.dispose();
    });

    it("CommitPanelViewProvider surfaces stash failures without conflicts", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        gitOps.stashApply.mockRejectedValueOnce(new Error("stash apply failed"));
        gitOps.getConflictFilesDetailed.mockResolvedValueOnce([]);

        await webview.send({ type: "stashApply", index: 0 });

        expect(executeCommand).not.toHaveBeenCalledWith("intelligit.openConflictSession");
        expect(showErrorMessage).toHaveBeenCalledWith("stash apply failed");
        expect(postMessageSpy).toHaveBeenCalledWith({
            type: "error",
            message: "stash apply failed",
        });
        provider.dispose();
    });

    it("CommitPanelViewProvider handles file delete with confirmation", async () => {
        const { provider, webview } = await setupCommitPanelProvider();
        showWarningMessage.mockResolvedValueOnce("Delete");
        await webview.send({ type: "deleteFile", path: "src/a.ts" });
        expect(deleteFileWithFallback).toHaveBeenCalled();
        provider.dispose();
    });

    it("CommitPanelViewProvider rejects malformed array payloads strictly", async () => {
        const { provider, webview } = await setupCommitPanelProvider();
        // Mixed array with non-string elements should fail, not silently filter
        await webview.send({ type: "stageFiles", paths: ["src/a.ts", 42] });
        expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("all elements"));
        // Non-array should also fail
        await webview.send({ type: "unstageFiles", paths: "not-an-array" });
        expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("Expected string[]"));
        provider.dispose();
    });

    it("CommitPanelViewProvider rejects path traversal in file operations", async () => {
        const { provider, webview } = await setupCommitPanelProvider();
        await webview.send({ type: "showDiff", path: "../etc/passwd" });
        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("escaping repo root"),
        );
        await webview.send({ type: "openFile", path: "/etc/passwd" });
        expect(showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("non-relative"));
        provider.dispose();
    });

    it("CommitPanelViewProvider validates commitSelected paths before staging", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();

        await webview.send({
            type: "commitSelected",
            message: "feat: guarded",
            amend: false,
            push: false,
            paths: ["../etc/passwd"],
        });

        expect(showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("escaping repo root"),
        );
        expect(gitOps.stageFiles).not.toHaveBeenCalled();
        expect(gitOps.commit).not.toHaveBeenCalled();
        provider.dispose();
    });

    it("CommitPanelViewProvider surfaces operation errors", async () => {
        const { provider, gitOps, webview } = await setupCommitPanelProvider();
        gitOps.stageFiles.mockRejectedValueOnce(new Error("stage failed"));
        await webview.send({ type: "stageFiles", paths: ["src/a.ts"] });
        expect(showErrorMessage).toHaveBeenCalledWith("stage failed");
        expect(postMessageSpy).toHaveBeenCalledWith({ type: "error", message: "stage failed" });
        provider.dispose();
    });

    it("CommitPanelViewProvider guards workspace-dependent actions", async () => {
        const { CommitPanelViewProvider } =
            await import("../../../src/views/CommitPanelViewProvider");
        const gitOps = makeGitOpsMock();
        const provider = new CommitPanelViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );
        await webview.send({ type: "ready" });

        workspaceState.workspaceFolders = undefined;
        await webview.send({ type: "showDiff", path: "src/a.ts" });
        expect(showErrorMessage).toHaveBeenCalledWith("No workspace folder is open.");

        provider.dispose();
    });

    it("commitSelectedFromPanel stages only checked files when some are unchecked", async () => {
        // Scenario: 4 changed files, 2 unversioned files — only 2 changed files checked.
        // Unchecked files must not be staged or committed.
        const { provider, gitOps, webview } = await setupCommitPanelProvider();

        gitOps.stageFiles.mockClear();
        gitOps.commit.mockClear();

        await webview.send({
            type: "commitSelected",
            message: "feat: selective",
            amend: false,
            push: false,
            paths: ["src/changed1.ts", "src/changed2.ts"],
        });

        // Only the 2 checked paths staged — no extra paths leaked.
        expect(gitOps.stageFiles).toHaveBeenCalledTimes(1);
        expect(gitOps.stageFiles).toHaveBeenCalledWith(["src/changed1.ts", "src/changed2.ts"]);
        expect(gitOps.commit).toHaveBeenCalledTimes(1);
        expect(gitOps.commit).toHaveBeenCalledWith("feat: selective", false, [
            "src/changed1.ts",
            "src/changed2.ts",
        ]);
        expect(showInformationMessage).toHaveBeenCalledWith("Committed successfully.");
        provider.dispose();
    });

    it("commitSelectedFromPanel stages checked changed + unversioned files together", async () => {
        // Scenario: 1 changed file + 1 unversioned file, both checked.
        const { provider, gitOps, webview } = await setupCommitPanelProvider();

        gitOps.stageFiles.mockClear();
        gitOps.commit.mockClear();

        await webview.send({
            type: "commitSelected",
            message: "feat: mixed",
            amend: false,
            push: false,
            paths: ["src/changed.ts", "src/new-unversioned.ts"],
        });

        expect(gitOps.stageFiles).toHaveBeenCalledTimes(1);
        expect(gitOps.stageFiles).toHaveBeenCalledWith([
            "src/changed.ts",
            "src/new-unversioned.ts",
        ]);
        expect(gitOps.commit).toHaveBeenCalledWith("feat: mixed", false, [
            "src/changed.ts",
            "src/new-unversioned.ts",
        ]);
        expect(showInformationMessage).toHaveBeenCalledWith("Committed successfully.");
        provider.dispose();
    });

    it("commitSelectedFromPanel stages only selected subset and pushes when requested", async () => {
        // Scenario: 6 files total, 2 checked, push=true.
        const { provider, gitOps, webview } = await setupCommitPanelProvider();

        gitOps.stageFiles.mockClear();
        gitOps.commitAndPush.mockClear();
        gitOps.push.mockClear();
        gitOps.getStatus.mockResolvedValue([]);

        await webview.send({
            type: "commitSelected",
            message: "feat: subset push",
            amend: false,
            push: true,
            paths: ["src/a.ts", "src/b.ts"],
        });

        expect(gitOps.stageFiles).toHaveBeenCalledTimes(1);
        expect(gitOps.stageFiles).toHaveBeenCalledWith(["src/a.ts", "src/b.ts"]);
        expect(gitOps.commit).toHaveBeenCalledWith("feat: subset push", false, [
            "src/a.ts",
            "src/b.ts",
        ]);
        expect(gitOps.commitAndPush).not.toHaveBeenCalled();
        expect(gitOps.push).toHaveBeenCalledTimes(1);
        expect(showInformationMessage).toHaveBeenCalledWith("Pushed successfully.");
        provider.dispose();
    });

    it("commitSelectedFromPanel stages all checked files from large mixed set", async () => {
        // Scenario: 10 changed + 3 unversioned files, 5 checked across both groups.
        const { provider, gitOps, webview } = await setupCommitPanelProvider();

        gitOps.stageFiles.mockClear();
        gitOps.commit.mockClear();

        const checkedPaths = [
            "src/a.ts",
            "src/b.ts",
            "docs/readme.md",
            "newfile.txt",
            "scripts/deploy.sh",
        ];

        await webview.send({
            type: "commitSelected",
            message: "feat: large subset",
            amend: false,
            push: false,
            paths: checkedPaths,
        });

        expect(gitOps.stageFiles).toHaveBeenCalledTimes(1);
        expect(gitOps.stageFiles).toHaveBeenCalledWith(checkedPaths);
        // The staged paths array must match exactly — no extra paths from the
        // 8 unchecked files must appear.
        const stagedCall = gitOps.stageFiles.mock.calls[0] as [string[]];
        expect(stagedCall[0]).toHaveLength(checkedPaths.length);
        expect(stagedCall[0].sort()).toEqual([...checkedPaths].sort());
        expect(gitOps.commit).toHaveBeenCalledTimes(1);
        provider.dispose();
    });

    it("CommitGraphViewProvider routes a configured self-hosted GitLab remote to the GitLab provider", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        gitOps.getRemoteUrl.mockResolvedValue("https://git.acme.com/group/repo.git");
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStore() as unknown as object,
            { hostMap: { "git.acme.com": "gitlab" } },
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        await webview.send({ type: "requestVisibleCommitChecks", hashes: ["abc1234"] });

        // GitHub did not claim the self-hosted remote, so the real GitLab provider handled it.
        expect(providerGetChecks).not.toHaveBeenCalled();
        // No token is stored, so the provider short-circuits before any network call.
        expect(httpGetJsonSpy).not.toHaveBeenCalled();
        const snapshot = lastCommitChecksSnapshot();
        expect(snapshot?.state).toBe("unavailable");
        // The error is the GitLab sign-in hint (l10n mock returns the raw template), proving
        // the host mapped to gitlab rather than the coordinator's no-supported-remote path.
        expect(snapshot?.error).toMatch(/sign in/i);
        expect(snapshot?.error).not.toMatch(/no supported remote/i);
        provider.dispose();
    });

    it("CommitGraphViewProvider does not route a self-hosted remote without a host mapping", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        gitOps.getRemoteUrl.mockResolvedValue("https://git.acme.com/group/repo.git");
        // No hostMap: neither provider claims the remote.
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStore() as unknown as object,
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        await webview.send({ type: "requestVisibleCommitChecks", hashes: ["abc1234"] });

        expect(providerGetChecks).not.toHaveBeenCalled();
        expect(httpGetJsonSpy).not.toHaveBeenCalled();
        const snapshot = lastCommitChecksSnapshot();
        // No provider claims the remote, so the coordinator yields no badge (state "none"),
        // NOT an "unavailable" error badge. Contrast the prior test, where the host maps to
        // GitLab and an absent token surfaces a recoverable sign-in hint — that is what makes
        // the host mapping necessary.
        expect(snapshot?.state).toBe("none");
        expect(snapshot?.error).toBeUndefined();
        provider.dispose();
    });

    it("CommitGraphViewProvider fetches GitLab statuses for a configured self-hosted remote with a token", async () => {
        const { CommitGraphViewProvider } =
            await import("../../../src/views/CommitGraphViewProvider");
        const gitOps = makeGitOpsMock();
        gitOps.getRemoteUrl.mockResolvedValue("https://git.acme.com/group/repo.git");
        httpGetJsonSpy.mockResolvedValueOnce([{ name: "build", status: "success" }]);
        const provider = new CommitGraphViewProvider(
            { fsPath: "/ext", path: "/ext" } as unknown as { fsPath: string; path: string },
            gitOps as unknown as object,
            makeCredentialStoreWithToken("glpat-test-token") as unknown as object,
            { hostMap: { "git.acme.com": "gitlab" } },
        );
        const webview = createWebviewView();
        provider.resolveWebviewView(
            webview.view as unknown as object,
            {} as unknown as object,
            {} as unknown as object,
        );

        await webview.send({ type: "requestVisibleCommitChecks", hashes: ["abc1234"] });

        // The self-hosted host produced the correct GitLab API URL on its own domain.
        expect(httpGetJsonSpy).toHaveBeenCalledTimes(1);
        const [requestedUrl] = httpGetJsonSpy.mock.calls[0] as [string, Record<string, string>];
        expect(requestedUrl).toContain("https://git.acme.com/api/v4/projects/");
        expect(requestedUrl).toContain(encodeURIComponent("group/repo"));
        expect(requestedUrl).toContain("/repository/commits/abc1234/statuses");
        const snapshot = lastCommitChecksSnapshot();
        expect(snapshot?.state).toBe("success");
        expect(providerGetChecks).not.toHaveBeenCalled();
        provider.dispose();
    });
});
