import { describe, expect, it, vi } from "vitest";

const coordinatorInstances = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const commitPanelArguments = vi.hoisted(() => [] as unknown[][]);
const undockedOptions = vi.hoisted(() => [] as Array<Record<string, unknown>>);
// Captures the constructed UndockedViewProvider instance itself (not just its constructor
// options, which `undockedOptions` already covers) so a test can assert the exact panel object
// `ensureUndockedPanel` (repositoryMode.ts) hands to registerUndockedCommitFileDiffHandler.
const undockedInstances = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const commitInfoInstances = vi.hoisted(() => [] as Array<{ clear: ReturnType<typeof vi.fn> }>);
const gitOpsDeriveFor = vi.hoisted(() => vi.fn((root: string) => ({ root })));
// Shared across GitOps instances so a test can count branch loads, which every repository
// refresh starts with.
const gitOpsGetBranches = vi.hoisted(() => vi.fn(async () => []));
const watchWholeIndexOperation = vi.hoisted(() => vi.fn(() => ({ dispose: vi.fn() })));
const repositoryCommandDeps = vi.hoisted(() => ({
    value: undefined as Record<string, unknown> | undefined,
}));
// Hoisted so the test can assert on this mock's own call state below: `ensureUndockedPanel`
// (repositoryMode.ts) must still call this seam and not just route correctly once called, which
// repositoryViewEvents.test.ts already proves in isolation.
const registerUndockedCommitFileDiffHandlerMock = vi.hoisted(() =>
    vi.fn(
        (
            _deps: { executor: unknown; gitOps: unknown; getRepoRoot: () => string },
            _undocked: unknown,
        ) => ({ dispose: vi.fn() }),
    ),
);

const disposable = () => ({ dispose: vi.fn() });
const event = () => vi.fn(() => disposable());

vi.mock("vscode", () => ({
    Uri: {
        file: (fsPath: string) => ({
            fsPath,
            path: fsPath,
            scheme: "file",
            toString: () => fsPath,
        }),
    },
    TreeItem: class {
        constructor(_label: string) {}
    },
    l10n: { t: (message: string) => message },
    commands: {
        executeCommand: vi.fn(async () => undefined),
        registerCommand: vi.fn(() => disposable()),
    },
    authentication: { onDidChangeSessions: vi.fn(() => disposable()) },
    workspace: {
        workspaceFolders: undefined,
        getWorkspaceFolder: vi.fn(() => undefined),
        getConfiguration: vi.fn(() => ({
            get: vi.fn(() => undefined),
            update: vi.fn(async () => undefined),
        })),
        onDidChangeWorkspaceFolders: vi.fn(() => disposable()),
        onDidChangeConfiguration: vi.fn(() => disposable()),
        registerTextDocumentContentProvider: vi.fn(() => disposable()),
        onDidCloseTextDocument: vi.fn(() => disposable()),
    },
    window: {
        activeTextEditor: undefined,
        createTreeView: vi.fn(() => ({ ...disposable(), badge: undefined })),
        registerWebviewViewProvider: vi.fn(() => disposable()),
        onDidChangeActiveTextEditor: vi.fn(() => disposable()),
        onDidChangeWindowState: vi.fn(() => disposable()),
        showWarningMessage: vi.fn(async () => undefined),
        showErrorMessage: vi.fn(async () => undefined),
        showQuickPick: vi.fn(async () => undefined),
    },
}));

vi.mock("../../../src/git/executor", () => ({
    GitExecutor: class {
        setRoot = vi.fn();
        constructor(_root: string) {}
    },
}));

vi.mock("../../../src/git/operations", () => ({
    GitOps: class {
        deriveFor = gitOpsDeriveFor;
        getBranches = gitOpsGetBranches;
        constructor(_executor: unknown) {}
    },
}));

vi.mock("../../../src/git/wholeIndexOperationWatcher", () => ({ watchWholeIndexOperation }));

vi.mock("../../../src/ai/commitMessageGenerationCoordinator", () => ({
    CommitMessageGenerationCoordinator: class {
        dispose = vi.fn();
        constructor(public readonly dependencies: { resolveRoot: (root: string) => unknown }) {
            coordinatorInstances.push(this as unknown as Record<string, unknown>);
        }
    },
}));

vi.mock("../../../src/views/CommitPanelViewProvider", () => ({
    CommitPanelViewProvider: class {
        static readonly viewType = "intelligit.commitPanel";
        onDidChangeFileCount = event();
        onDidChangeWorkingTree = event();
        getLastKnownFileCount = vi.fn(() => 0);
        setRepositoryLabel = vi.fn();
        setRepositories = vi.fn();
        setBranches = vi.fn();
        setRepositoryRootUri = vi.fn();
        clearCommitDetail = vi.fn();
        refresh = vi.fn(async () => undefined);
        refreshSilent = vi.fn(async () => undefined);
        dispose = vi.fn();
        constructor(...args: unknown[]) {
            commitPanelArguments.push(args);
        }
    },
}));

vi.mock("../../../src/views/UndockedViewProvider", () => ({
    UndockedViewProvider: class {
        onDidDispose = event();
        onDockRequested = event();
        onCommitSelected = event();
        onBranchAction = event();
        onTagAction = event();
        onWorktreeAction = event();
        onDeleteBranches = event();
        onCommitAction = event();
        onRebaseDialogSubmit = event();
        onRebaseDialogCancel = event();
        onRebaseControl = event();
        onOpenCommitFileDiff = event();
        onCommitChangesRequested = event();
        onDidChangeWorkingTree = event();
        onDidChangeFileCount = event();
        setRepositoryLabel = vi.fn();
        setRepositories = vi.fn();
        setBranches = vi.fn();
        open = vi.fn();
        reveal = vi.fn();
        refresh = vi.fn(async () => undefined);
        refreshSilent = vi.fn(async () => undefined);
        clearChecksCache = vi.fn();
        // Mirrors the real provider's delivery contract: true only while a webview is live.
        showRebaseDialog = vi.fn(() => true);
        dispose = vi.fn();
        constructor(...args: unknown[]) {
            undockedInstances.push(this as unknown as Record<string, unknown>);
            undockedOptions.push(
                args.find(
                    (argument): argument is Record<string, unknown> =>
                        typeof argument === "object" &&
                        argument !== null &&
                        "repositories" in argument,
                ) ?? {},
            );
        }
    },
}));

vi.mock("../../../src/views/CommitGraphViewProvider", () => ({
    CommitGraphViewProvider: class {
        static readonly viewType = "intelligit.commitGraph";
        static readonly sidebarViewType = "intelligit.sidebarGraph";
        setRepositoryLabel = vi.fn();
        setShowRepositoryLabel = vi.fn();
        setBranches = vi.fn();
        resetFilters = vi.fn();
        clearCommitDetail = vi.fn();
        clearCommitsOfOtherRepository = vi.fn();
        clearChecksCache = vi.fn();
        refresh = vi.fn(async () => undefined);
        onOpenCommitInChecks = event();
        onFindCiBreakInChecks = event();
        getCommitCiDetail = vi.fn(async () => undefined);
        ciDetailSource = vi.fn((repoKey: () => string) => ({
            repoKey,
            getDetail: (...args: unknown[]) => this.getCommitCiDetail(...(args as [])),
        }));
        headChecksSource = vi.fn(() => ({}));
        dispose = vi.fn();
        constructor(..._args: unknown[]) {}
    },
}));

vi.mock("../../../src/views/CommitInfoViewProvider", () => ({
    CommitInfoViewProvider: class {
        static readonly viewType = "intelligit.commitInfo";
        clear = vi.fn();
        setCiSource = vi.fn();
        setCommitFileStatsSource = vi.fn();
        openChecksTab = vi.fn();
        startCiBisect = vi.fn();
        refreshChecksTab = vi.fn();
        dispose = vi.fn();
        constructor(..._args: unknown[]) {
            commitInfoInstances.push(this);
        }
    },
}));

vi.mock("../../../src/views/MergeConflictsTreeProvider", () => ({
    MergeConflictsTreeProvider: class {
        setWorkspaceRoot = vi.fn();
        dispose = vi.fn();
        constructor(..._args: unknown[]) {}
    },
}));

vi.mock("../../../src/views/RefreshService", () => ({
    RefreshService: class {
        registerFileWatchers = vi.fn();
        dispose = vi.fn();
        refreshMergeConflicts = vi.fn(async () => undefined);
        refreshConflictUi = vi.fn(async () => undefined);
        constructor(..._args: unknown[]) {}
    },
}));

vi.mock("../../../src/services/worktreeService", () => ({
    WorktreeService: class {
        refresh = vi.fn(async () => []);
        decorateBranches = vi.fn((branches: unknown[]) => branches);
        dispose = vi.fn();
        constructor(..._args: unknown[]) {}
    },
}));

vi.mock("../../../src/services/commitChecks/credentialStore", () => ({
    CredentialStore: class {
        constructor(..._args: unknown[]) {}
    },
}));

vi.mock("../../../src/services/commitChecks/service", () => ({
    CommitChecksService: class {
        constructor(..._args: unknown[]) {}
    },
}));

// The real key constants stay: activation's cleanup of the old global CI caches reads them.
vi.mock("../../../src/services/commitChecks/persistentCache", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    CommitChecksPersistentCache: class {
        constructor(..._args: unknown[]) {}
    },
}));

vi.mock("../../../src/services/commitChecks/requestGate", () => ({
    CommitChecksRequestGateRegistry: class {
        reset = vi.fn();
        run = vi.fn((_provider: string, _url: string, action: (generation: number) => unknown) =>
            action(0),
        );
        constructor(..._args: unknown[]) {}
    },
    gatedFetchWithMeta: vi.fn(),
}));

vi.mock("../../../src/services/commitChecks/githubProvider", () => ({ GitHubProvider: class {} }));
vi.mock("../../../src/services/commitChecks/gitlabProvider", () => ({ GitLabProvider: class {} }));
vi.mock("../../../src/services/commitChecks/bitbucketCloudProvider", () => ({
    BitbucketCloudProvider: class {},
}));
vi.mock("../../../src/services/commitChecks/bitbucketServerProvider", () => ({
    BitbucketServerProvider: class {},
}));
vi.mock("../../../src/services/commitChecks/http", () => ({ createHttpGetJson: vi.fn() }));
vi.mock("../../../src/services/commitChecks/hostConfig", () => ({
    normalizeHostMap: vi.fn(() => ({})),
}));
vi.mock("../../../src/services/commitChecks/settingsConfig", () => ({
    normalizeCommitChecksSettings: vi.fn(() => ({
        ciCdPattern: undefined,
        ciCdFilterInvalid: false,
    })),
    readShowCiColumn: vi.fn(() => false),
}));
vi.mock("../../../src/activation/shelfSettings", () => ({
    readShelfSettings: vi.fn(() => ({ removeOnUnshelve: true, cleanupAfterDays: 30 })),
}));
vi.mock("../../../src/activation/repositoryCommands", () => ({
    registerRepositoryCommands: vi.fn(
        (deps: Record<string, unknown>) => (repositoryCommandDeps.value = deps),
    ),
}));
vi.mock("../../../src/activation/shelfCommands", () => ({ registerShelfCommands: vi.fn() }));
vi.mock("../../../src/activation/repositoryViewEvents", () => ({
    createOpenCommitFileDiffHandler: vi.fn(() => vi.fn()),
    registerRepositoryViewEvents: vi.fn(),
    // ensureUndockedPanel (repositoryMode.ts) wires the undocked commit-file-diff event through
    // this seam; showUndockedGitLog below reaches it, so the mock needs the export too. Hoisted so
    // the test can assert this mock's own call state -- see registerUndockedCommitFileDiffHandlerMock.
    registerUndockedCommitFileDiffHandler: registerUndockedCommitFileDiffHandlerMock,
}));

describe("commit-message generation host wiring", () => {
    it("constructs one coordinator, injects it into both hosts, binds known roots, and disposes once", async () => {
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        const context = {
            extensionUri: { fsPath: "/extension", path: "/extension" },
            subscriptions: [] as Array<{ dispose: () => void }>,
            workspaceState: {
                get: vi.fn(),
                keys: vi.fn(() => []),
                update: vi.fn(async () => undefined),
            },
            secrets: {},
        };

        await activateRepositoryMode(context as never, [
            { root: "/repo-a", label: "repo-a" },
            { root: "/repo-b", label: "repo-b" },
        ]);
        await (repositoryCommandDeps.value?.showUndockedGitLog as () => Promise<void>)();

        expect(coordinatorInstances).toHaveLength(1);
        const coordinator = coordinatorInstances[0] as {
            dependencies: { resolveRoot: (root: string) => Record<string, unknown> };
            dispose: ReturnType<typeof vi.fn>;
        };
        // Injection is asserted by identity rather than by position: the panel's constructor takes
        // positional dependencies, and pinning this to the last slot fails whenever an unrelated
        // one is appended.
        expect(commitPanelArguments[0]).toContain(coordinator);
        expect(undockedOptions[0]?.commitMessageGenerationCoordinator).toBe(coordinator);

        // Defect 2 fix-round 2: `ensureUndockedPanel` (repositoryMode.ts) must still call this
        // seam, not just route correctly once called -- repositoryViewEvents.test.ts already
        // proves routing in isolation. Deleting the production call site throws nothing and
        // leaves every assertion above untouched, so only the mock's own call state catches it.
        expect(registerUndockedCommitFileDiffHandlerMock).toHaveBeenCalledTimes(1);
        const [undockedDiffDeps, undockedDiffPanel] =
            registerUndockedCommitFileDiffHandlerMock.mock.calls[0];
        expect(Object.keys(undockedDiffDeps).sort()).toEqual(["executor", "getRepoRoot", "gitOps"]);
        expect(undockedDiffDeps.getRepoRoot()).toBe("/repo-a");
        expect(undockedDiffPanel).toBe(undockedInstances[0]);

        const rootContext = coordinator.dependencies.resolveRoot("/repo-b");
        expect(rootContext.workspaceFolder).toEqual({
            uri: expect.objectContaining({ fsPath: "/repo-b" }),
            name: "repo-b",
            index: 0,
        });
        expect(gitOpsDeriveFor).toHaveBeenCalledWith("/repo-b");
        const onDidChange = vi.fn();
        const onDidError = vi.fn();
        rootContext.watchWholeIndexOperation?.(onDidChange, onDidError);
        expect(watchWholeIndexOperation).toHaveBeenCalledWith("/repo-b", onDidChange, onDidError);
        expect(() => coordinator.dependencies.resolveRoot("/unknown")).toThrow(
            "Unknown repository root for commit-message generation.",
        );

        expect(context.subscriptions.filter((entry) => entry === coordinator)).toHaveLength(1);
        for (const subscription of context.subscriptions) {
            subscription.dispose();
        }
        expect(coordinator.dispose).toHaveBeenCalledTimes(1);
    });
});

describe("repository switch", () => {
    it("clears the commit selection before a repository preference write that fails", async () => {
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        const context = {
            extensionUri: { fsPath: "/extension", path: "/extension" },
            subscriptions: [] as Array<{ dispose: () => void }>,
            workspaceState: {
                get: vi.fn(),
                keys: vi.fn(() => []),
                update: vi.fn(async (key: string, value: unknown) => {
                    if (key === "intelligit.selectedRepositoryRoot" && value === "/repo-b") {
                        throw new Error("preference write failed");
                    }
                }),
            },
            secrets: {},
        };
        await activateRepositoryMode(context as never, [
            { root: "/repo-a", label: "repo-a" },
            { root: "/repo-b", label: "repo-b" },
        ]);
        const deps = repositoryCommandDeps.value as {
            getRepoRoot: () => string;
            setActiveRepository: (repository: { root: string; label: string }) => Promise<void>;
        };
        const commitInfo = commitInfoInstances.at(-1);
        commitInfo?.clear.mockClear();

        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await deps.setActiveRepository({ root: "/repo-b", label: "repo-b" });
        expect(logged).toHaveBeenCalledWith(
            "[IntelliGit] Failed to read the selected repository:",
            new Error("preference write failed"),
        );
        logged.mockRestore();

        // The Changed Files and Git Log panes key Checks requests by the host's current root, so
        // a selection left showing /repo-a after the host moved to /repo-b would load forever.
        expect(deps.getRepoRoot()).toBe("/repo-b");
        expect(
            commitInfo?.clear,
            "the old selection is cleared after a failed preference write",
        ).toHaveBeenCalled();
        for (const subscription of context.subscriptions) subscription.dispose();
    });

    it("a switch overtaken during its preference write leaves the newer switch's repository, cleared once by each", async () => {
        const { activateRepositoryMode } = await import("../../../src/activation/repositoryMode");
        let finishOvertakenWrite!: () => void;
        const update = vi.fn(async (key: string, value: unknown) => {
            if (key === "intelligit.selectedRepositoryRoot" && value === "/repo-b") {
                await new Promise<void>((resolve) => (finishOvertakenWrite = resolve));
            }
        });
        const context = {
            extensionUri: { fsPath: "/extension", path: "/extension" },
            subscriptions: [] as Array<{ dispose: () => void }>,
            workspaceState: { get: vi.fn(), keys: vi.fn(() => []), update },
            secrets: {},
        };
        await activateRepositoryMode(context as never, [
            { root: "/repo-a", label: "repo-a" },
            { root: "/repo-b", label: "repo-b" },
        ]);
        const deps = repositoryCommandDeps.value as {
            getRepoRoot: () => string;
            setActiveRepository: (repository: { root: string; label: string }) => Promise<void>;
        };
        await vi.waitFor(() => expect(gitOpsGetBranches).toHaveBeenCalled());
        const commitInfo = commitInfoInstances.at(-1);
        commitInfo?.clear.mockClear();
        gitOpsGetBranches.mockClear();
        update.mockClear();

        const overtaken = deps.setActiveRepository({ root: "/repo-b", label: "repo-b" });
        // Panes key Checks requests by the host's root, which already names /repo-b here.
        expect(
            commitInfo?.clear,
            "the /repo-b switch clears the /repo-a selection before it waits on its write",
        ).toHaveBeenCalledTimes(1);
        await deps.setActiveRepository({ root: "/repo-a", label: "repo-a" });
        finishOvertakenWrite();
        await overtaken;

        expect(deps.getRepoRoot(), "the newer switch's repository is active").toBe("/repo-a");
        expect(
            commitInfo?.clear,
            "each switch cleared once and nothing restored a stale selection",
        ).toHaveBeenCalledTimes(2);
        expect(
            update.mock.calls
                .filter(([key]) => key === "intelligit.selectedRepositoryRoot")
                .map(([, value]) => value),
            "the overtaken write had already started; the newer one is issued last",
        ).toEqual(["/repo-b", "/repo-a"]);
        expect(gitOpsGetBranches, "only the newer switch loads branch data").toHaveBeenCalledTimes(
            1,
        );
        for (const subscription of context.subscriptions) subscription.dispose();
    });
});
