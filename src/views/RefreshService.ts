// Auto-refresh service extracted from extension.ts.
// Manages debounced light (commit panel only) and full
// (branches + graph + panel + conflicts) refresh cycles,
// plus subscriptions to shared root filesystem and Git-state watchers.

import * as vscode from "vscode";
import { GitOps } from "../git/operations";
import type { Branch, GitWorktree } from "../types";
import { CommitGraphViewProvider } from "./CommitGraphViewProvider";
import { CommitPanelViewProvider } from "./CommitPanelViewProvider";
import { MergeConflictsTreeProvider } from "./MergeConflictsTreeProvider";
import type { UndockedViewProvider } from "./UndockedViewProvider";
import type { WorktreeService } from "../services/worktreeService";
import { realSpelling } from "../utils/repositoryRoot";
import {
    normalizedPath,
    type VsCodeGitExtension,
    type VsCodeGitRepository,
} from "./nativeCommitInputBridge";
import {
    publishRepositoryWorkingTreeChange,
    subscribeToRepositoryWorkingTreeChanges,
    type RepositoryWorkingTreeChangeSource,
} from "../services/repositoryChangeEvents";

/**
 * View and Git dependencies coordinated by refresh events for one active repository.
 *
 * The service assumes all providers in this bundle already point at the same repository root;
 * callers must replace or recreate the service when the active repository changes so cached view
 * state does not cross repository boundaries.
 */
export interface RefreshServiceDeps {
    gitOps: GitOps;
    commitGraph: CommitGraphViewProvider;
    additionalCommitGraphs?: CommitGraphViewProvider[];
    commitPanel: CommitPanelViewProvider;
    mergeConflicts: MergeConflictsTreeProvider;
    mergeConflictsView: vscode.TreeView<unknown>;
    worktrees?: WorktreeService;
    onBranchesUpdated: (branches: Branch[]) => void;
    onWorktreesUpdated?: (worktrees: GitWorktree[]) => void;
    getUndocked?: () => Pick<UndockedViewProvider, "refreshSilent"> | undefined;
    /**
     * Called before reading Git. `keepDocked` says whether the docked views take the answer, which
     * they do unless they show a newer one; `showUndocked` shows it unless the tab moved on.
     */
    beginRead?: () => {
        keepDocked: () => boolean;
        showUndocked: (data: { branches: Branch[]; worktrees: GitWorktree[] }) => void;
    };
}

/**
 * Coordinates debounced UI refreshes and repository watchers for one active Git root.
 *
 * The service owns timers, VS Code Git API listeners, and conflict badge/context updates. Shared
 * root watchers publish typed events separately so non-active repository consumers can retain the
 * same source while this active service is replaced.
 */
export class RefreshService implements vscode.Disposable {
    private static readonly lightRefreshSuppressionAfterFullMs = 800;
    private static readonly pollingRefreshIntervalMs = 5000;
    private lightTimer: ReturnType<typeof setTimeout> | undefined;
    private fullTimer: ReturnType<typeof setTimeout> | undefined;
    private pollTimer: ReturnType<typeof setInterval> | undefined;
    private readonly gitRepositoryStateDisposables = new Map<string, vscode.Disposable>();
    private readonly disposables: vscode.Disposable[] = [];
    private rootChangeSubscription: vscode.Disposable | undefined;
    private suppressedLightTimer: ReturnType<typeof setTimeout> | undefined;
    private pollingRefreshInFlight = false;
    private recentFullScheduledUntil = 0;
    private disposed = false;

    /** Create a refresh coordinator for one active repository root. */
    constructor(
        private readonly deps: RefreshServiceDeps,
        private readonly repoRoot: string,
    ) {}

    /** Refresh the merge-conflict tree and expose the conflict badge/context state. */
    async refreshMergeConflicts(shouldContinue: () => boolean = () => true): Promise<void> {
        if (!shouldContinue()) return;
        // The switch guard after the refresh prevents stale conflict context updates.
        // react-doctor-disable-next-line react-doctor/async-defer-await
        const count = await this.deps.mergeConflicts.refresh();
        if (!shouldContinue()) return;
        this.deps.mergeConflictsView.description = count > 0 ? `${count}` : "";
        await vscode.commands.executeCommand(
            "setContext",
            "intelligit.hasMergeConflicts",
            count > 0,
        );
    }

    /** Refresh commit panel views without reloading branch or graph state. */
    async refreshCommitPanels(): Promise<void> {
        const undocked = this.deps.getUndocked?.();
        await Promise.all([
            this.deps.commitPanel.refreshSilent(),
            ...(undocked ? [undocked.refreshSilent()] : []),
        ]);
    }

    /** Refresh commit panels and merge-conflict UI after conflict-affecting commands. */
    async refreshConflictUi(): Promise<void> {
        await this.refreshCommitPanels();
        await this.refreshMergeConflicts();
    }

    /** Delegate to the extension-wide refresh command. */
    async refreshAll(): Promise<void> {
        await vscode.commands.executeCommand("intelligit.refresh");
    }

    /** Schedule a lightweight refresh that updates commit panel state only. */
    debouncedLightRefresh(): void {
        if (this.lightTimer) clearTimeout(this.lightTimer);
        this.lightTimer = setTimeout(() => {
            void this.refreshCommitPanels().catch((err) => {
                console.error("[IntelliGit] Light refresh failed:", err);
            });
        }, 300);
    }

    /** Schedule a full refresh and suppress redundant light refreshes from nearby Git events. */
    debouncedFullRefresh(): void {
        this.recentFullScheduledUntil =
            Date.now() + RefreshService.lightRefreshSuppressionAfterFullMs;
        if (this.lightTimer) {
            clearTimeout(this.lightTimer);
            this.lightTimer = undefined;
        }
        if (this.suppressedLightTimer) {
            clearTimeout(this.suppressedLightTimer);
            this.suppressedLightTimer = undefined;
        }
        if (this.fullTimer) clearTimeout(this.fullTimer);
        this.fullTimer = setTimeout(() => {
            void (async () => {
                const read = this.deps.beginRead?.();
                const rawBranches = await this.deps.gitOps.getBranches();
                let worktrees: GitWorktree[] = [];
                try {
                    worktrees = (await this.deps.worktrees?.refresh()) ?? [];
                } catch (err) {
                    console.error("[IntelliGit] Worktrees refresh failed:", err);
                }
                // Replaced while reading: the shared Git runner now points at another repository.
                if (this.disposed) return;
                const branches =
                    this.deps.worktrees?.decorateBranches(rawBranches, worktrees) ?? rawBranches;
                const commitGraphs = [
                    this.deps.commitGraph,
                    ...(this.deps.additionalCommitGraphs ?? []),
                ];
                if (read?.keepDocked() ?? true) {
                    this.deps.onBranchesUpdated(branches);
                    this.deps.onWorktreesUpdated?.(worktrees);
                    for (const graph of commitGraphs) {
                        graph.setBranches(branches, worktrees, this.repoRoot);
                    }
                    this.deps.commitPanel.setBranches(branches);
                }
                read?.showUndocked({ branches, worktrees });
                await Promise.all([
                    ...commitGraphs.map((graph) => graph.refresh()),
                    this.refreshCommitPanels(),
                    this.refreshMergeConflicts(),
                ]);
            })().catch((err) => {
                console.error("[IntelliGit] Full refresh failed:", err);
            });
        }, 500);
    }

    /** Registers the shared root change event alongside active-repository Git state listeners. */
    registerFileWatchers(): void {
        if (this.rootChangeSubscription) return;
        this.rootChangeSubscription = subscribeToRepositoryWorkingTreeChanges(
            this.repoRoot,
            (event) => {
                // Every refresh this service schedules re-reads Git -- commit panels, branches,
                // worktrees, merge conflicts. None of that can move until a write lands, so an
                // edit still sitting in a buffer would only re-run them for the same answer,
                // once per keystroke. The diff viewer subscribes to the same stream and does
                // need those events, which is why the filter belongs here and not at the
                // publisher; `affectsExpandedRow` filters the commit panel's row watcher for
                // the same reason.
                if (event.unsaved === true) return;
                this.scheduleRefreshEvent(event.source);
            },
        );
        this.registerVsCodeGitWatchers();
        this.registerPollingRefresh();
    }

    /** Polls as a fallback for file changes that VS Code or Git watchers miss. */
    private registerPollingRefresh(): void {
        if (this.pollTimer) return;
        this.pollTimer = setInterval(() => {
            if (this.disposed || this.pollingRefreshInFlight) return;
            this.pollingRefreshInFlight = true;
            void this.refreshCommitPanels()
                .catch((err) => {
                    console.error("[IntelliGit] Polling refresh failed:", err);
                })
                .finally(() => {
                    this.pollingRefreshInFlight = false;
                });
        }, RefreshService.pollingRefreshIntervalMs);
    }

    /** Start asynchronous registration for VS Code's Git repository state events. */
    private registerVsCodeGitWatchers(): void {
        void this.registerVsCodeGitWatchersAsync().catch((err) => {
            console.error("[IntelliGit] Failed to register VS Code Git refresh listener:", err);
        });
    }

    /** Register already-open repositories and future repository open/close events. */
    private async registerVsCodeGitWatchersAsync(): Promise<void> {
        const gitExtension = vscode.extensions?.getExtension<VsCodeGitExtension>("vscode.git");
        if (!gitExtension) return;

        const git = await gitExtension.activate();
        if (!this.disposed) {
            const api = git.getAPI(1);
            for (const repository of api.repositories) {
                this.registerGitRepositoryStateWatcher(repository);
            }

            if (api.onDidOpenRepository) {
                this.disposables.push(
                    api.onDidOpenRepository((repository) => {
                        this.registerGitRepositoryStateWatcher(repository);
                    }),
                );
            }

            if (api.onDidCloseRepository) {
                this.disposables.push(
                    api.onDidCloseRepository((repository) => {
                        this.disposeGitRepositoryStateWatcher(repository);
                    }),
                );
            }
        }
    }

    /** Register a VS Code Git state listener for the active repository only. */
    private registerGitRepositoryStateWatcher(repository: VsCodeGitRepository): void {
        if (this.disposed || !this.isActiveRepository(repository) || !repository.onDidChangeState) {
            return;
        }

        const rootKey = normalizedPath(repository.rootUri.fsPath);
        if (this.gitRepositoryStateDisposables.has(rootKey)) return;

        this.gitRepositoryStateDisposables.set(
            rootKey,
            repository.onDidChangeState(() =>
                publishRepositoryWorkingTreeChange({
                    repoRoot: this.repoRoot,
                    source: "git-repository-state",
                }),
            ),
        );
    }

    /** Dispose the VS Code Git state listener for a repository that closed. */
    private disposeGitRepositoryStateWatcher(repository: VsCodeGitRepository): void {
        const rootKey = normalizedPath(repository.rootUri.fsPath);
        const disposable = this.gitRepositoryStateDisposables.get(rootKey);
        if (!disposable) return;
        disposable.dispose();
        this.gitRepositoryStateDisposables.delete(rootKey);
    }

    /** Check whether a VS Code Git repository matches this service's repository root. */
    private isActiveRepository(repository: VsCodeGitRepository): boolean {
        return (
            normalizedPath(realSpelling(repository.rootUri.fsPath)) ===
            normalizedPath(this.repoRoot)
        );
    }

    /** Route refresh events through one light/full coalescing policy. */
    private scheduleRefreshEvent(eventType: RepositoryWorkingTreeChangeSource): void {
        switch (eventType) {
            case "git-state":
            case "git-refs":
                this.debouncedFullRefresh();
                return;
            case "workspace-file":
                this.debouncedLightRefresh();
                return;
            case "git-index":
            case "git-repository-state":
                if (Date.now() < this.recentFullScheduledUntil) {
                    if (this.suppressedLightTimer) clearTimeout(this.suppressedLightTimer);
                    this.suppressedLightTimer = setTimeout(() => {
                        this.suppressedLightTimer = undefined;
                        this.debouncedLightRefresh();
                    }, this.recentFullScheduledUntil - Date.now());
                    return;
                }
                this.debouncedLightRefresh();
                return;
        }
    }

    /** Dispose timers, file watchers, and VS Code Git listeners owned by this service. */
    dispose(): void {
        this.disposed = true;
        if (this.lightTimer) clearTimeout(this.lightTimer);
        if (this.fullTimer) clearTimeout(this.fullTimer);
        if (this.pollTimer) clearInterval(this.pollTimer);
        if (this.suppressedLightTimer) clearTimeout(this.suppressedLightTimer);
        this.rootChangeSubscription?.dispose();
        this.rootChangeSubscription = undefined;
        for (const disposable of this.gitRepositoryStateDisposables.values()) {
            disposable.dispose();
        }
        this.gitRepositoryStateDisposables.clear();
        for (const disposable of this.disposables) {
            disposable.dispose();
        }
    }
}
