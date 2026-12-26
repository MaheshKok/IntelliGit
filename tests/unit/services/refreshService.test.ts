import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import type { GitOps } from "../../../src/git/operations";
import { RefreshService, type RefreshServiceDeps } from "../../../src/views/RefreshService";
import type { Branch } from "../../../src/types";
import type { CommitGraphViewProvider } from "../../../src/views/CommitGraphViewProvider";
import type { CommitPanelViewProvider } from "../../../src/views/CommitPanelViewProvider";
import type { MergeConflictsTreeProvider } from "../../../src/views/MergeConflictsTreeProvider";
import { discoverGitRepositories } from "../../../src/services/repositoryDiscovery";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

vi.mock("vscode", () => {
    /** Creates disposable mocks for VS Code watcher/listener registrations. */
    const disposable = () => ({ dispose: vi.fn() });
    class EventEmitter<T> {
        private readonly listeners = new Set<(value: T) => unknown>();

        readonly event = (listener: (value: T) => unknown) => {
            this.listeners.add(listener);
            return { dispose: () => this.listeners.delete(listener) };
        };

        fire(value: T): void {
            for (const listener of this.listeners) listener(value);
        }

        dispose(): void {
            this.listeners.clear();
        }
    }
    const fileSystemWatcher = {
        onDidChange: vi.fn(() => disposable()),
        onDidCreate: vi.fn(() => disposable()),
        onDidDelete: vi.fn(() => disposable()),
        dispose: vi.fn(),
    };

    return {
        EventEmitter,
        commands: {
            executeCommand: vi.fn(),
        },
        extensions: {
            getExtension: vi.fn(() => undefined),
        },
        workspace: {
            onDidChangeTextDocument: vi.fn(() => disposable()),
            onDidSaveTextDocument: vi.fn(() => disposable()),
            onDidCreateFiles: vi.fn(() => disposable()),
            onDidDeleteFiles: vi.fn(() => disposable()),
            onDidRenameFiles: vi.fn(() => disposable()),
            createFileSystemWatcher: vi.fn(() => fileSystemWatcher),
        },
        Uri: {
            file: (fsPath: string) => ({ fsPath }),
        },
        RelativePattern: class RelativePattern {
            readonly baseUri: { fsPath: string };
            readonly pattern: string;

            constructor(baseUri: { fsPath: string }, pattern: string) {
                this.baseUri = baseUri;
                this.pattern = pattern;
            }
        },
    };
});

/** Refresh source labels used to reach the private scheduler in tests. */
type RefreshEventType =
    "workspace-file" | "git-index" | "git-state" | "git-refs" | "git-repository-state";

/** Narrow test-only view of the refresh service scheduler method. */
interface RefreshServiceSchedulerAccess {
    scheduleRefreshEvent(eventType: RefreshEventType): void;
}

/** Builds the current-branch fixture used by refresh propagation tests. */
function makeBranch(): Branch {
    return {
        name: "main",
        hash: "abc1234",
        isRemote: false,
        isCurrent: true,
        ahead: 0,
        behind: 0,
    };
}

/** Creates a refresh service with mocked downstream providers and scheduler access. */
function makeService(repoRoot = "/tmp/intelligit-refresh-test"): {
    service: RefreshService;
    scheduler: RefreshServiceSchedulerAccess;
    deps: RefreshServiceDeps;
} {
    const branches = [makeBranch()];
    const commitGraph = {
        setBranches: vi.fn(),
        refresh: vi.fn(async () => undefined),
    } as unknown as CommitGraphViewProvider;
    const commitPanel = {
        setBranches: vi.fn(),
        refresh: vi.fn(async () => undefined),
        refreshSilent: vi.fn(async () => undefined),
    } as unknown as CommitPanelViewProvider;
    const mergeConflicts = {
        refresh: vi.fn(async () => 0),
    } as unknown as MergeConflictsTreeProvider;

    const deps: RefreshServiceDeps = {
        gitOps: {
            getBranches: vi.fn(async () => branches),
        } as unknown as GitOps,
        commitGraph,
        commitPanel,
        mergeConflicts,
        mergeConflictsView: { description: "" },
        onBranchesUpdated: vi.fn(),
    };
    const service = new RefreshService(deps, repoRoot);

    return {
        service,
        scheduler: service as unknown as RefreshServiceSchedulerAccess,
        deps,
    };
}

describe("RefreshService refresh scheduling", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(0));
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.clearAllMocks();
    });

    it("suppresses light refresh events while a full refresh is freshly scheduled", async () => {
        const { service, scheduler, deps } = makeService();

        scheduler.scheduleRefreshEvent("git-refs");
        scheduler.scheduleRefreshEvent("git-repository-state");

        await vi.advanceTimersByTimeAsync(300);
        expect(deps.commitPanel.refreshSilent).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(200);
        expect(deps.gitOps.getBranches).toHaveBeenCalledTimes(1);
        expect(deps.commitPanel.refresh).not.toHaveBeenCalled();
        expect(deps.commitPanel.refreshSilent).toHaveBeenCalledTimes(1);

        service.dispose();
    });

    it("runs one trailing light refresh for light events suppressed by a full refresh", async () => {
        const { service, scheduler, deps } = makeService();

        scheduler.scheduleRefreshEvent("git-refs");
        await vi.advanceTimersByTimeAsync(100);
        scheduler.scheduleRefreshEvent("git-index");

        await vi.advanceTimersByTimeAsync(400);
        expect(deps.commitPanel.refreshSilent).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(600);
        expect(deps.commitPanel.refreshSilent).toHaveBeenCalledTimes(2);

        service.dispose();
    });

    it("cancels a pending light refresh when a full refresh is scheduled", async () => {
        const { service, scheduler, deps } = makeService();

        scheduler.scheduleRefreshEvent("git-index");
        await vi.advanceTimersByTimeAsync(100);
        scheduler.scheduleRefreshEvent("git-state");

        await vi.advanceTimersByTimeAsync(300);
        expect(deps.commitPanel.refreshSilent).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(200);
        expect(deps.gitOps.getBranches).toHaveBeenCalledTimes(1);
        expect(deps.commitPanel.refresh).not.toHaveBeenCalled();
        expect(deps.commitPanel.refreshSilent).toHaveBeenCalledTimes(1);

        service.dispose();
    });

    it("refreshes when repository file watcher sees external file changes", async () => {
        const vscode = await import("vscode");
        const { service, deps } = makeService();
        service.registerFileWatchers();

        const createFileSystemWatcher = vscode.workspace
            .createFileSystemWatcher as unknown as ReturnType<typeof vi.fn>;
        const watcher = createFileSystemWatcher.mock.results[0].value as {
            onDidCreate: ReturnType<typeof vi.fn>;
        };
        const onDidCreate = watcher.onDidCreate.mock.calls[0][0] as (uri: {
            fsPath: string;
        }) => void;

        onDidCreate({ fsPath: "/tmp/intelligit-refresh-test/.git/index" });
        await vi.advanceTimersByTimeAsync(300);
        expect(deps.commitPanel.refreshSilent).not.toHaveBeenCalled();

        for (const dir of ["dist", "build", "out"]) {
            onDidCreate({ fsPath: `/tmp/intelligit-refresh-test/${dir}/bundle.js` });
            await vi.advanceTimersByTimeAsync(300);
            expect(deps.commitPanel.refreshSilent).not.toHaveBeenCalled();
        }

        onDidCreate({ fsPath: "/tmp/intelligit-refresh-test/src/generated.ts" });
        await vi.advanceTimersByTimeAsync(300);
        expect(deps.commitPanel.refreshSilent).toHaveBeenCalledTimes(1);

        service.dispose();
    });

    /**
     * Everything this service refreshes re-reads Git, which cannot move until a write lands, so
     * an edit still sitting in a buffer schedules a refresh that recomputes the same answer --
     * once per keystroke. Both directions are asserted from the one listener: dropping the
     * filter makes the dirty case refresh, and over-filtering on `source` rather than on
     * `unsaved` makes the saved case stop refreshing.
     */
    it("skips refreshes for unsaved buffer edits but not for the write that follows", async () => {
        const vscode = await import("vscode");
        const { service, deps } = makeService();
        service.registerFileWatchers();

        const onDidChangeTextDocument = vscode.workspace
            .onDidChangeTextDocument as unknown as ReturnType<typeof vi.fn>;
        const fireDocumentChange = onDidChangeTextDocument.mock.calls[0][0] as (event: {
            document: { uri: { fsPath: string }; isDirty: boolean };
        }) => void;
        const uri = { fsPath: "/tmp/intelligit-refresh-test/src/generated.ts" };

        for (let keystroke = 0; keystroke < 5; keystroke++) {
            fireDocumentChange({ document: { uri, isDirty: true } });
        }
        await vi.advanceTimersByTimeAsync(300);
        expect(
            deps.commitPanel.refreshSilent,
            "five keystrokes in one unsaved buffer cannot change what `git status` reports",
        ).not.toHaveBeenCalled();

        fireDocumentChange({ document: { uri, isDirty: false } });
        await vi.advanceTimersByTimeAsync(300);
        expect(
            deps.commitPanel.refreshSilent,
            "the same route must still refresh once the edit is on disk",
        ).toHaveBeenCalledTimes(1);

        service.dispose();
    });

    it("polls commit panels every five seconds as a fallback", async () => {
        const { service, deps } = makeService();
        service.registerFileWatchers();

        await vi.advanceTimersByTimeAsync(4_999);
        expect(deps.commitPanel.refreshSilent).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(deps.commitPanel.refreshSilent).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(5_000);
        expect(deps.commitPanel.refreshSilent).toHaveBeenCalledTimes(2);

        service.dispose();
    });

    it("decorates full-refresh branches before storing provider state", async () => {
        const { service, scheduler, deps } = makeService();
        const rawBranches = [makeBranch()];
        const decoratedBranches = [
            {
                ...rawBranches[0],
                isCheckedOutInWorktree: true,
                isCurrentWorktree: true,
                worktreePath: "/tmp/intelligit-refresh-test",
            },
        ];
        deps.gitOps.getBranches = vi.fn(async () => rawBranches) as never;
        deps.worktrees = {
            refresh: vi.fn(async () => []),
            decorateBranches: vi.fn(() => decoratedBranches),
        } as never;

        scheduler.scheduleRefreshEvent("git-refs");
        await vi.advanceTimersByTimeAsync(500);

        expect(deps.worktrees.refresh).toHaveBeenCalledTimes(1);
        expect(deps.worktrees.decorateBranches).toHaveBeenCalledWith(rawBranches, []);
        expect(deps.onBranchesUpdated).toHaveBeenCalledWith(decoratedBranches);
        expect(deps.commitGraph.setBranches).toHaveBeenCalledWith(
            decoratedBranches,
            [],
            "/tmp/intelligit-refresh-test",
        );
        expect(deps.commitPanel.setBranches).toHaveBeenCalledWith(decoratedBranches);
        service.dispose();
    });

    it("allows light refresh events after the full-refresh suppression window expires", async () => {
        const { service, scheduler, deps } = makeService();

        scheduler.scheduleRefreshEvent("git-state");
        await vi.advanceTimersByTimeAsync(500);
        expect(deps.gitOps.getBranches).toHaveBeenCalledTimes(1);

        vi.clearAllMocks();
        await vi.advanceTimersByTimeAsync(1_000);
        scheduler.scheduleRefreshEvent("workspace-file");
        await vi.advanceTimersByTimeAsync(300);

        expect(deps.gitOps.getBranches).not.toHaveBeenCalled();
        expect(deps.commitPanel.refresh).not.toHaveBeenCalled();
        expect(deps.commitPanel.refreshSilent).toHaveBeenCalledTimes(1);

        service.dispose();
    });

    it("drops a branch read that ends after the service was replaced", async () => {
        const { service, scheduler, deps } = makeService();
        let answer!: (branches: Branch[]) => void;
        vi.mocked(deps.gitOps.getBranches).mockReturnValue(
            new Promise((resolve) => (answer = resolve)),
        );
        scheduler.scheduleRefreshEvent("git-refs");
        await vi.advanceTimersByTimeAsync(500);
        expect(deps.gitOps.getBranches).toHaveBeenCalledTimes(1);

        service.dispose();
        answer([makeBranch()]);
        await vi.advanceTimersByTimeAsync(0);

        expect(deps.onBranchesUpdated).not.toHaveBeenCalled();
        expect(deps.commitGraph.setBranches).not.toHaveBeenCalled();
    });

    it("refreshes docked and undocked commit panels silently for implicit updates", async () => {
        const { service, deps } = makeService();
        const undocked = {
            refresh: vi.fn(async () => undefined),
            refreshSilent: vi.fn(async () => undefined),
        };
        deps.getUndocked = vi.fn(() => undocked as never);

        await service.refreshCommitPanels();

        expect(deps.commitPanel.refresh).not.toHaveBeenCalled();
        expect(deps.commitPanel.refreshSilent).toHaveBeenCalledTimes(1);
        expect(undocked.refresh).not.toHaveBeenCalled();
        expect(undocked.refreshSilent).toHaveBeenCalledTimes(1);
        service.dispose();
    });
});

describe("RefreshService in a workspace opened through a link", () => {
    /** Runs `body` with a watched repository that VS Code Git names through the opened link. */
    async function withLinkedRepository(
        body: (linked: {
            state: { listener: (() => unknown) | undefined; dispose: ReturnType<typeof vi.fn> };
            deps: RefreshServiceDeps;
            close: () => void;
            open: (repository: unknown) => void;
            discover: (folder: string) => Promise<unknown>;
            scratch: string;
        }) => Promise<void>,
    ): Promise<void> {
        const scratch = await fs.realpath(
            await fs.mkdtemp(path.join(os.tmpdir(), "intelligit-linked-refresh-")),
        );
        const real = path.join(scratch, "real");
        const opened = path.join(scratch, "opened");
        await fs.mkdir(path.join(real, "app"), { recursive: true });
        await fs.symlink(real, opened, "junction");
        const discover = (folder: string): Promise<unknown> =>
            discoverGitRepositories([folder], {
                maxDepth: 0,
                resolveGitRepository: async () => null,
            });
        await discover(opened);

        const state = { listener: undefined as (() => unknown) | undefined, dispose: vi.fn() };
        const repository = {
            rootUri: { fsPath: path.join(opened, "app") },
            onDidChangeState: (listener: () => unknown) => {
                state.listener = listener;
                return { dispose: state.dispose };
            },
        };
        let closed: ((repository: unknown) => void) | undefined;
        let open: ((repository: unknown) => void) | undefined;
        vi.mocked(vscode.extensions.getExtension).mockReturnValue({
            activate: async () => ({
                getAPI: () => ({
                    repositories: [repository],
                    onDidOpenRepository: (listener: (repository: unknown) => void) => {
                        open = listener;
                        return { dispose: () => undefined };
                    },
                    onDidCloseRepository: (listener: (repository: unknown) => void) => {
                        closed = listener;
                        return { dispose: () => undefined };
                    },
                }),
            }),
        } as never);
        const { service, deps } = makeService(path.join(real, "app"));
        try {
            service.registerFileWatchers();
            await vi.waitFor(() => expect(closed).toBeDefined());
            await body({
                state,
                deps,
                close: () => closed?.(repository),
                open: (next) => open?.(next),
                discover,
                scratch,
            });
        } finally {
            service.dispose();
            vi.mocked(vscode.extensions.getExtension).mockReturnValue(undefined);
            await removeScratchDirectories(scratch);
        }
    }

    it("refreshes the commit panel when VS Code Git reports a change", async () => {
        await withLinkedRepository(async ({ state, deps }) => {
            state.listener?.();
            await vi.waitFor(() => expect(deps.commitPanel.refreshSilent).toHaveBeenCalled());
        });
    });

    it("stops listening to a closed repository after its folder left the workspace", async () => {
        await withLinkedRepository(async ({ state, close, discover, scratch }) => {
            expect(state.listener).toBeDefined();
            const other = path.join(scratch, "other");
            await fs.mkdir(other);
            await discover(other);

            close();

            expect(state.dispose).toHaveBeenCalledOnce();
        });
    });

    it("listens again after the link led elsewhere while the repository closed", async () => {
        await withLinkedRepository(async ({ state, close, open, discover, scratch }) => {
            const opened = path.join(scratch, "opened");
            const other = path.join(scratch, "other");
            await fs.mkdir(other);
            await fs.unlink(opened);
            await fs.symlink(other, opened, "junction");
            await discover(opened);

            close();

            expect(state.dispose).toHaveBeenCalledOnce();

            await fs.unlink(opened);
            await fs.symlink(path.join(scratch, "real"), opened, "junction");
            await discover(opened);
            const onDidChangeState = vi.fn(() => ({ dispose: () => undefined }));
            open({ rootUri: { fsPath: path.join(opened, "app") }, onDidChangeState });

            expect(onDidChangeState).toHaveBeenCalledOnce();
        });
    });
});
