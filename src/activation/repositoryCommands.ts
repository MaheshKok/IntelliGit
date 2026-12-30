import * as path from "path";
import * as vscode from "vscode";
import { ChangelistStore } from "../changes/changelistStore";
import { createBranchCommands, type BranchCommandEntry } from "../commands/branchCommands";
import {
    BRANCH_COMMAND_FENCE_DECISIONS,
    rejectWhenChangelistOperationUnfinished,
    rejectWhenOperationInProgress,
    TAG_ACTION_FENCE_DECISIONS,
} from "../commands/operationFence";
import { addToGitignoreFromContext, openIgnoredPath } from "../commands/ignoreCommands";
import { runTagAction, TAG_ACTION_COMMAND } from "../commands/tagCommands";
import { GitExecutor } from "../git/executor";
import {
    showFileHistory,
    showFolderHistory,
    showSelectionHistory,
} from "../commands/fileHistoryCommand";
import {
    addFileToVcsFromContext,
    annotateWithGitBlame,
    branchesFileFromContext,
    commitFileFromContext,
    compareFileWithBranchOrTag,
    compareFileWithRevision,
    fetchFile,
    mergeFileFromContext,
    manageRemotesFileFromContext,
    newBranchFileFromContext,
    newTagFileFromContext,
    resetHeadFileFromContext,
    resolveFileCommandContext,
    stashChangesFromContext,
    unstashChangesFromContext,
    rebaseFileFromContext,
    pullFileRepositoryFromContext,
    pushFileRepositoryFromContext,
    rollbackFile,
    showCurrentRevision,
    showFileDiff,
} from "../commands/fileContextCommands";
import { RepositoryMutationCoordinator } from "../git/mutationCoordinator";
import { GitOps } from "../git/operations";
import { remoteUrlToWebUrl } from "../git/remoteWebUrl";
import { runPublishBranchFlow } from "../services/publishService";
import { runCloneFlow, runGitHubCloneFlow } from "../services/cloneService";
import {
    createGitHubGistFromContext,
    createGitHubPullRequestFromContext,
    manageGitHubAccounts,
    shareGitHubProjectFromContext,
    syncGitHubForkFromContext,
    viewGitHubFileFromContext,
    viewGitHubPullRequestsFromContext,
} from "../commands/githubContextCommands";
import { WorktreeService } from "../services/worktreeService";
import {
    applySelectedCommitFileChange,
    compareCommitInfoFileWithLocal,
} from "../services/diffService";
import type { DiscoveredRepository } from "../services/repositoryDiscovery";
import { discoverGitRepositories } from "../services/repositoryDiscovery";
import type { Branch, GitWorktree } from "../types";
import { getErrorMessage } from "../utils/errors";
import { assertRepoRelativePath, deleteFileWithFallback } from "../utils/fileOps";
import { areSameRepositoryRoot } from "../utils/repositoryRoot";
import {
    runWithNotificationProgress,
    showTimedWarningMessage,
    showTimedInformationMessage,
} from "../utils/notifications";
import {
    commitSelectedFromPanel,
    runGitOperationFromPanel,
    type CommitPanelGitOperation,
} from "../views/commitPanelActions";
import { trackUnversionedFilesFromPanel } from "../views/panelFileActions";
import { assertString, assertStringArray, readTagActionRequest } from "../views/messageValidation";
import type { RefreshService } from "../views/RefreshService";
import {
    openBranchWorkingTreeDiff,
    openTagWorkingTreeDiff,
} from "../views/BranchWorkingTreeDiffPanel";
import { NO_REPOSITORY_MESSAGE, workspaceRoots } from "./common";

/**
 * Runtime services and callbacks captured by repository command handlers.
 *
 * Accessor callbacks must reflect the currently active repository because command
 * registrations stay alive while repository mode can switch roots.
 */
interface RepositoryCommandsDeps {
    context: vscode.ExtensionContext;
    executor: GitExecutor;
    gitOps: GitOps;
    worktreeService: WorktreeService;
    getRepoRoot: () => string;
    isKnownRepositoryRoot: (repositoryRoot: string) => boolean;
    setRepositories: (repositories: DiscoveredRepository[]) => void;
    getCurrentBranches: () => Branch[];
    commitGraphFilterByBranch: (branchName: string | null) => Promise<void>;
    getCurrentBranchName: () => string | undefined;
    setActiveRepository: (repository: DiscoveredRepository) => Promise<void>;
    refreshActiveRepository: () => Promise<void>;
    refreshRepository?: (repositoryRoot: string) => Promise<void>;
    refreshService: () => RefreshService;
    showUndockedGitLog: (options?: { deferDataLoad?: boolean }) => Promise<void>;
    pickUndockTargetAndOpen: () => Promise<void>;
    dockIntelliGit: () => Promise<void>;
    openMergeConflictForFile: (filePath: string) => Promise<void>;
    openConflictSession: (labels?: {
        sourceBranch?: string;
        targetBranch?: string;
    }) => Promise<void>;
    openConflictSessionForRepository: (
        gitOps: GitOps,
        repoRoot: string,
        labels: { sourceBranch?: string; targetBranch?: string },
    ) => Promise<void>;
    openVsCodeMergeEditorForFile: (filePath: string) => Promise<void>;
    /** Opens the resolved local file through its known repository's shared partial workflow. */
    openPartialChanges: (repositoryRoot: string, filePath: string) => Promise<void>;
    /** Saves one explicitly resolved whole file without changing repository selection or local bytes. */
    saveWholeFileToShelf?: (repositoryRoot: string, filePath: string) => Promise<void>;
}

/** Narrows command payloads from tree rows before file operations touch the repository. */
const isFilePathContext = (value: unknown): value is { filePath: string } => {
    return (
        !!value &&
        typeof value === "object" &&
        "filePath" in value &&
        typeof value.filePath === "string"
    );
};

/** Narrows VS Code tree-row payloads before destructive worktree commands can use the path. */
const isWorktreeContext = (value: unknown): value is GitWorktree => {
    return (
        !!value && typeof value === "object" && "path" in value && typeof value.path === "string"
    );
};

/** Captures a host-known repository without falling back after an explicit invalid request. */
function captureRepositoryRoot(deps: RepositoryCommandsDeps, value?: unknown): string {
    const root = value === undefined ? deps.getRepoRoot() : value;
    if (typeof root !== "string" || !root || !deps.isKnownRepositoryRoot(root)) {
        throw new Error(
            vscode.l10n.t(
                "The requested repository is no longer available. Select it again before running branch actions.",
            ),
        );
    }
    return root;
}

/** Native row contexts may address a repository independently of the active graph. */
function captureContextRepositoryRoot(deps: RepositoryCommandsDeps, context: unknown): string {
    const requested =
        context && typeof context === "object" && "repositoryRoot" in context
            ? context.repositoryRoot
            : undefined;
    return captureRepositoryRoot(deps, requested);
}

/** Publishes through root-stable services and fresh branch metadata across credential prompts. */
async function publishRepository(deps: RepositoryCommandsDeps, root: string): Promise<void> {
    const gitOps = deps.gitOps.deriveFor(root);
    if (!(await gitOps.hasAnyCommits())) {
        showTimedWarningMessage(vscode.l10n.t("Create a commit before publishing this branch."));
        return;
    }
    const currentBranch = (await gitOps.getBranches()).find(
        (branch) => branch.isCurrent && !branch.isRemote,
    );
    if (!currentBranch) {
        vscode.window.showErrorMessage(vscode.l10n.t("No current branch found."));
        return;
    }
    await runPublishBranchFlow(gitOps, currentBranch.name, root, deps.context.secrets);
}

/** Keeps a worktree service and its refresh bound to one command, including confirmation waits. */
async function withCapturedWorktree(
    deps: RepositoryCommandsDeps,
    value: unknown,
    operation: (service: WorktreeService) => Promise<void | false>,
): Promise<void> {
    const root = captureContextRepositoryRoot(deps, value);
    const service = new WorktreeService(deps.executor.deriveFor(root), () => root);
    try {
        if ((await operation(service)) === false) return;
        if (deps.refreshRepository) await deps.refreshRepository(root);
        else if (areSameRepositoryRoot(root, deps.getRepoRoot()))
            await deps.refreshActiveRepository();
        else await deps.refreshService().refreshCommitPanels();
    } finally {
        service.dispose();
    }
}

/** Extracts merge-conflict file paths only from known VS Code command payload shapes. */
const resolveConflictPath = (ctx: unknown): string | null =>
    isFilePathContext(ctx) ? ctx.filePath : null;

/**
 * Accepts only native Add to VCS payloads whose root and paths can be validated before GitOps
 * selection. Returning undefined deliberately keeps malformed context-menu input side-effect free.
 */
function resolveAddToVcsContext(
    value: unknown,
): { repositoryRoot: string; filePaths: string[] } | undefined {
    if (!value || typeof value !== "object") return undefined;
    const { repositoryRoot, filePaths } = value as {
        repositoryRoot?: unknown;
        filePaths?: unknown;
    };
    if (typeof repositoryRoot !== "string" || !Array.isArray(filePaths) || filePaths.length === 0)
        return undefined;
    try {
        return {
            repositoryRoot,
            filePaths: filePaths.map((filePath) => {
                if (typeof filePath !== "string") throw new Error("Invalid repository path.");
                return assertRepoRelativePath(filePath);
            }),
        };
    } catch {
        return undefined;
    }
}

/** Opens or reveals an Ignored Files row in the repository its payload names. */
async function openIgnoredRow(
    deps: RepositoryCommandsDeps,
    ctx: unknown,
    action: "open" | "reveal",
): Promise<void> {
    try {
        const root = captureContextRepositoryRoot(deps, ctx);
        const filePath = isFilePathContext(ctx) ? ctx.filePath : undefined;
        await openIgnoredPath(root, filePath, action);
    } catch (error) {
        await vscode.window.showErrorMessage(getErrorMessage(error));
    }
}

/**
 * Registers the command surface that requires an active IntelliGit repository.
 *
 * Called only from repository mode after Git services, providers, and refresh
 * state exist. Each command disposable is pushed into `deps.context.subscriptions`;
 * when no-repository mode transitions here it has already disposed placeholder
 * handlers for the same command IDs.
 */
export function registerRepositoryCommands(deps: RepositoryCommandsDeps): void {
    deps.context.subscriptions.push(
        vscode.commands.registerCommand("intelligit.showFileHistory", (uri?: vscode.Uri) =>
            showFileHistory(deps.context.extensionUri, uri),
        ),
        vscode.commands.registerCommand("intelligit.showSelectionHistory", (uri?: vscode.Uri) =>
            showSelectionHistory(deps.context.extensionUri, uri),
        ),
        vscode.commands.registerCommand("intelligit.showFolderHistory", (uri?: vscode.Uri) =>
            showFolderHistory(deps.context.extensionUri, uri, deps.getRepoRoot()),
        ),
    );
    registerWindowAndRepositoryCommands(deps);
    registerMergeCommands(deps);
    // Branch and tag clicks share one queue per repository, so they run in click order together.
    const queueFor = createClickQueue();
    registerBranchCommands(deps, queueFor);
    registerTagCommands(deps, queueFor);
    registerCommitFileCommands(deps);
}

/**
 * Registers repository-level commands for refresh, publish, selection, filtering, and undocking.
 *
 * These handlers assume `getRepoRoot`, `gitOps`, and branch callbacks point at the
 * current active repository. They may rediscover workspace repositories, mutate
 * configuration, focus views, and refresh providers through the active
 * `RefreshService`.
 */
function registerWindowAndRepositoryCommands(deps: RepositoryCommandsDeps): void {
    const {
        context,
        gitOps,
        getRepoRoot,
        setRepositories,
        setActiveRepository,
        refreshActiveRepository,
        showUndockedGitLog,
        pickUndockTargetAndOpen,
        dockIntelliGit,
        refreshService,
    } = deps;
    const runGraphGitOperation = async (operation: CommitPanelGitOperation): Promise<void> => {
        const repoRoot = captureRepositoryRoot(deps);
        const operationGitOps = gitOps.deriveFor(repoRoot);
        await runGitOperationFromPanel(
            {
                gitOps: operationGitOps,
                refreshData: async () => {
                    if (!areSameRepositoryRoot(repoRoot, getRepoRoot())) return;
                    await refreshActiveRepository();
                },
                publishBranch: () => publishRepository(deps, repoRoot),
                openConflictSession: async () =>
                    deps.openConflictSessionForRepository(operationGitOps, repoRoot, {}),
                fireWorkingTreeChanged: () => undefined,
            },
            operation,
        );
    };
    const refreshRepository = async (): Promise<void> => {
        await vscode.window.withProgress(
            { location: { viewId: "intelligit.commitPanel" } },
            async () => {
                await refreshActiveRepository();
            },
        );
    };
    const selectRepository = async (): Promise<void> => {
        const repositories = await discoverGitRepositories(workspaceRoots());
        setRepositories(repositories);
        if (repositories.length === 0) {
            showTimedInformationMessage(NO_REPOSITORY_MESSAGE);
            return;
        }
        const picked = await vscode.window.showQuickPick(
            repositories.map((repo) => ({
                label: repo.label,
                description: repo.root === getRepoRoot() ? "Active" : repo.root,
                repository: repo,
            })),
            { placeHolder: vscode.l10n.t("Select IntelliGit repository") },
        );
        if (!picked) return;
        await setActiveRepository(picked.repository);
    };

    const openRepositoryInBrowser = async (repositoryRoot?: string): Promise<void> => {
        // Both panels are multi-repository: the accordion row or pane the user clicked
        // can be scoped to a repository that is not the active one, and it already sends
        // its root with the message. Honour it the way `fetch`/`pull`/`push`/`sync` do --
        // reading the active repository here opened the wrong remote for every other row.
        const ops = repositoryRoot ? gitOps.deriveFor(repositoryRoot) : gitOps;
        // `origin` is the remote a browsing user means. Falling back to the first
        // configured remote keeps the button useful on forks and mirrors, where the
        // only remote may be named `upstream`.
        const remotes = await ops.getRemotes();
        const remote = remotes.includes("origin") ? "origin" : remotes[0];
        if (!remote) {
            showTimedWarningMessage(
                vscode.l10n.t("This repository has no remote to open in a browser."),
            );
            return;
        }
        const remoteUrl = await ops.getRemoteUrl(remote);
        const webUrl = remoteUrl ? remoteUrlToWebUrl(remoteUrl) : null;
        if (!webUrl) {
            showTimedWarningMessage(
                vscode.l10n.t("Could not determine a web page for remote '{0}'.", remote),
            );
            return;
        }
        await vscode.env.openExternal(vscode.Uri.parse(webUrl));
    };

    // The same two ids are invoked from a `view/title` menu, where VS Code passes the
    // view's own context object as the first argument, and from the webview panels,
    // which pass a repository root. Narrowing to `string` keeps the menu payload from
    // being handed to `deriveFor` as a bogus root.
    const openRepositoryFromCommand = async (repositoryRoot?: unknown): Promise<void> => {
        await openRepositoryInBrowser(
            typeof repositoryRoot === "string" ? repositoryRoot : undefined,
        );
    };

    context.subscriptions.push(
        vscode.commands.registerCommand("intelligit.refresh", refreshRepository),
        vscode.commands.registerCommand("intelligit.openRepository", openRepositoryFromCommand),
        vscode.commands.registerCommand(
            "intelligit.openRepository.color",
            openRepositoryFromCommand,
        ),
        vscode.commands.registerCommand("intelligit.refresh.color", refreshRepository),
        vscode.commands.registerCommand("intelligit.graph.fetch", async () => {
            await runGraphGitOperation("fetch");
        }),
        vscode.commands.registerCommand("intelligit.graph.fetch.color", async () => {
            await runGraphGitOperation("fetch");
        }),
        vscode.commands.registerCommand("intelligit.graph.pull", async () => {
            await runGraphGitOperation("pull");
        }),
        vscode.commands.registerCommand("intelligit.graph.pull.color", async () => {
            await runGraphGitOperation("pull");
        }),
        vscode.commands.registerCommand("intelligit.graph.push", async () => {
            await runGraphGitOperation("push");
        }),
        vscode.commands.registerCommand("intelligit.graph.push.color", async () => {
            await runGraphGitOperation("push");
        }),
        vscode.commands.registerCommand("intelligit.graph.sync", async () => {
            await runGraphGitOperation("sync");
        }),
        vscode.commands.registerCommand("intelligit.graph.sync.color", async () => {
            await runGraphGitOperation("sync");
        }),
        vscode.commands.registerCommand("intelligit.publishBranch", async (root?: unknown) => {
            await publishRepository(deps, captureRepositoryRoot(deps, root));
        }),
        vscode.commands.registerCommand("intelligit.worktree.delete", async (ctx: unknown) => {
            if (!isWorktreeContext(ctx)) return;
            try {
                await withCapturedWorktree(deps, ctx, async (service) => {
                    const removed = await runWithNotificationProgress(
                        vscode.l10n.t("Deleting worktree {path}...", { path: ctx.path }),
                        () => service.removeWorktree(ctx.path),
                    );
                    if (!removed) return false;
                    showTimedInformationMessage(
                        vscode.l10n.t("Deleted worktree {path}", { path: ctx.path }),
                    );
                });
            } catch (err) {
                vscode.window.showErrorMessage(
                    vscode.l10n.t("Delete worktree failed: {message}", {
                        message: getErrorMessage(err),
                    }),
                );
            }
        }),
        vscode.commands.registerCommand("intelligit.worktree.lock", async (ctx: unknown) => {
            if (!isWorktreeContext(ctx)) return;
            try {
                await withCapturedWorktree(deps, ctx, async (service) => {
                    const reason = await vscode.window.showInputBox({
                        prompt: vscode.l10n.t("Lock reason (optional)"),
                    });
                    if (reason === undefined) return false;
                    await runWithNotificationProgress(
                        vscode.l10n.t("Locking worktree {path}...", { path: ctx.path }),
                        () => service.lockWorktree(ctx.path, reason.trim() || undefined),
                    );
                    showTimedInformationMessage(
                        vscode.l10n.t("Locked worktree {path}", { path: ctx.path }),
                    );
                });
            } catch (err) {
                vscode.window.showErrorMessage(
                    vscode.l10n.t("Worktree operation failed: {message}", {
                        message: getErrorMessage(err),
                    }),
                );
            }
        }),
        vscode.commands.registerCommand("intelligit.worktree.unlock", async (ctx: unknown) => {
            if (!isWorktreeContext(ctx)) return;
            try {
                await withCapturedWorktree(deps, ctx, async (service) => {
                    await service.unlockWorktree(ctx.path);
                    showTimedInformationMessage(
                        vscode.l10n.t("Unlocked worktree {path}", { path: ctx.path }),
                    );
                });
            } catch (err) {
                vscode.window.showErrorMessage(
                    vscode.l10n.t("Worktree operation failed: {message}", {
                        message: getErrorMessage(err),
                    }),
                );
            }
        }),
        vscode.commands.registerCommand("intelligit.worktree.move", async (ctx: unknown) => {
            if (!isWorktreeContext(ctx)) return;
            try {
                await withCapturedWorktree(deps, ctx, async (service) => {
                    const picked = await vscode.window.showOpenDialog({
                        title: vscode.l10n.t("Select New Worktree Location"),
                        openLabel: vscode.l10n.t("Move Worktree"),
                        canSelectFiles: false,
                        canSelectFolders: true,
                        canSelectMany: false,
                    });
                    const newPath = picked?.[0]?.fsPath;
                    if (!newPath) return false;
                    await runWithNotificationProgress(
                        vscode.l10n.t("Moving worktree {path}...", { path: ctx.path }),
                        () => service.moveWorktree(ctx.path, newPath),
                    );
                    showTimedInformationMessage(
                        vscode.l10n.t("Moved worktree {path}", { path: newPath }),
                    );
                });
            } catch (err) {
                vscode.window.showErrorMessage(
                    vscode.l10n.t("Worktree operation failed: {message}", {
                        message: getErrorMessage(err),
                    }),
                );
            }
        }),
        vscode.commands.registerCommand("intelligit.worktree.prune", async (ctx?: unknown) => {
            try {
                await withCapturedWorktree(deps, ctx, async (service) => {
                    await service.pruneWorktrees();
                    showTimedInformationMessage(vscode.l10n.t("Pruned worktrees."));
                });
            } catch (err) {
                vscode.window.showErrorMessage(
                    vscode.l10n.t("Worktree operation failed: {message}", {
                        message: getErrorMessage(err),
                    }),
                );
            }
        }),
        vscode.commands.registerCommand("intelligit.worktree.repair", async (ctx?: unknown) => {
            try {
                await withCapturedWorktree(deps, ctx, async (service) => {
                    await service.repairWorktrees();
                    showTimedInformationMessage(vscode.l10n.t("Repaired worktrees."));
                });
            } catch (err) {
                vscode.window.showErrorMessage(
                    vscode.l10n.t("Worktree operation failed: {message}", {
                        message: getErrorMessage(err),
                    }),
                );
            }
        }),
        vscode.commands.registerCommand("intelligit.selectRepository", selectRepository),
        vscode.commands.registerCommand("intelligit.selectRepository.color", selectRepository),
        vscode.commands.registerCommand(
            "intelligit.filterByBranch",
            async (branchName?: string) => {
                await deps.commitGraphFilterByBranch(branchName ?? null);
            },
        ),
        vscode.commands.registerCommand("intelligit.showGitLog", async () => {
            const useUndockedWindow = vscode.workspace
                .getConfiguration("intelligit")
                .get<boolean>("undockableWindow", false);
            if (useUndockedWindow) {
                await showUndockedGitLog();
                return;
            }
            await vscode.commands.executeCommand("intelligit.commitGraph.focus");
        }),
        vscode.commands.registerCommand("intelligit.openUndocked", pickUndockTargetAndOpen),
        vscode.commands.registerCommand("intelligit.openUndocked.color", pickUndockTargetAndOpen),
        vscode.commands.registerCommand("intelligit.dockWindow", dockIntelliGit),
        vscode.commands.registerCommand("intelligit.mergeConflictsRefresh", async () => {
            await refreshService().refreshMergeConflicts();
        }),
        vscode.commands.registerCommand("intelligit.toggleUndocked", async () => {
            const config = vscode.workspace.getConfiguration("intelligit");
            const nextValue = !config.get<boolean>("undockableWindow", false);
            if (nextValue) {
                await config.update("undockableWindow", true, true);
                await showUndockedGitLog();
            } else {
                await dockIntelliGit();
            }
        }),
    );
}

/**
 * Registers merge-conflict and editor-compare commands for the active repository.
 *
 * Tree-view command contexts are treated as optional UI input and ignored when
 * they do not carry a conflict file path. Merge side effects refresh conflict UI
 * through the current `RefreshService`; command disposables are owned by the
 * extension context.
 */
function registerMergeCommands(deps: RepositoryCommandsDeps): void {
    const { context, gitOps, openMergeConflictForFile, openVsCodeMergeEditorForFile } = deps;

    context.subscriptions.push(
        vscode.commands.registerCommand("intelligit.openMergeConflict", async (ctx: unknown) => {
            const filePath = resolveConflictPath(ctx);
            if (!filePath) return;
            await openMergeConflictForFile(filePath);
        }),
        vscode.commands.registerCommand("intelligit.compareWithRevision", async (ctx?: unknown) => {
            await compareFileWithRevision(ctx, gitOps);
        }),
        vscode.commands.registerCommand("intelligit.compareWithBranch", async (ctx?: unknown) => {
            await compareFileWithBranchOrTag(ctx, gitOps);
        }),
        vscode.commands.registerCommand("intelligit.showFileDiff", async (ctx?: unknown) => {
            await showFileDiff(ctx, gitOps);
        }),
        vscode.commands.registerCommand("intelligit.showCurrentRevision", async (ctx?: unknown) => {
            await showCurrentRevision(ctx, gitOps);
        }),
        vscode.commands.registerCommand(
            "intelligit.annotateWithGitBlame",
            async (ctx?: unknown) => {
                await annotateWithGitBlame(ctx, gitOps, context);
            },
        ),
        vscode.commands.registerCommand("intelligit.openConflictSession", async (ctx?: unknown) => {
            // Read once, so that the check and the window stay in one repository.
            let root = deps.getRepoRoot();
            // Explicit roots can arrive from a webview-backed Pull. Reject invalid payloads;
            // never silently redirect a captured-repository request into the active repository.
            if (ctx !== undefined) {
                const explicitRoot =
                    ctx && typeof ctx === "object" && "repositoryRoot" in ctx
                        ? ctx.repositoryRoot
                        : undefined;
                if (typeof explicitRoot !== "string" || !deps.isKnownRepositoryRoot(explicitRoot)) {
                    throw new Error(
                        vscode.l10n.t(
                            "The requested repository is no longer available. Select it again before opening conflicts.",
                        ),
                    );
                }
                root = explicitRoot;
            }
            const scoped = gitOps.deriveFor(root);
            const conflicts = await scoped.getConflictFilesDetailed();
            if (conflicts.length) await deps.openConflictSessionForRepository(scoped, root, {});
            else if (ctx === undefined)
                showTimedInformationMessage(vscode.l10n.t("No unresolved merge conflicts found."));
        }),
        vscode.commands.registerCommand(
            "intelligit.openMergeConflictInVsCode",
            async (ctx: unknown) => {
                const filePath = resolveConflictPath(ctx);
                if (!filePath) return;
                await openVsCodeMergeEditorForFile(filePath);
            },
        ),
        vscode.commands.registerCommand("intelligit.conflictAcceptYours", async (ctx: unknown) => {
            await acceptConflictSide(ctx, "ours", deps);
        }),
        vscode.commands.registerCommand("intelligit.conflictAcceptTheirs", async (ctx: unknown) => {
            await acceptConflictSide(ctx, "theirs", deps);
        }),
    );
}

/** Applies one side of a merge conflict and refreshes conflict UI after Git mutates the file. */
async function acceptConflictSide(
    ctx: unknown,
    side: "ours" | "theirs",
    deps: RepositoryCommandsDeps,
): Promise<void> {
    const filePath = resolveConflictPath(ctx);
    if (!filePath) return;
    const actionText =
        side === "ours"
            ? {
                  progress: vscode.l10n.t("Accepting yours for {path}...", { path: filePath }),
                  success: vscode.l10n.t("Accepted yours for {path}", { path: filePath }),
                  failure: (message: string) =>
                      vscode.l10n.t("Accept yours failed: {message}", { message }),
              }
            : {
                  progress: vscode.l10n.t("Accepting theirs for {path}...", { path: filePath }),
                  success: vscode.l10n.t("Accepted theirs for {path}", { path: filePath }),
                  failure: (message: string) =>
                      vscode.l10n.t("Accept theirs failed: {message}", { message }),
              };
    try {
        const root = captureContextRepositoryRoot(deps, ctx);
        const gitOps = deps.gitOps.deriveFor(root);
        await runWithNotificationProgress(actionText.progress, async () => {
            await gitOps.acceptConflictSide(filePath, side);
        });
        showTimedInformationMessage(actionText.success);
        if (areSameRepositoryRoot(root, deps.getRepoRoot()))
            await deps.refreshService().refreshConflictUi();
        else await deps.refreshRepository?.(root);
    } catch (error) {
        const message = getErrorMessage(error);
        vscode.window.showErrorMessage(actionText.failure(message));
    }
}

/** Queues one click's work, or a follow-up's, in its repository's turn; see {@link createClickQueue}. */
type ClickQueue = (root: string) => (run: (endTurn: () => void) => Promise<void>) => Promise<void>;

/**
 * Branch and tag clicks run one at a time per repository, in click order, look-ups included (#548).
 * Its own queue, not the Git mutation gate's, which the handlers' Git calls enter. A queued handler
 * must not await a non-modal notification: one left in the notification center holds the queue.
 *
 * The queue for a root takes clicks and the follow-ups they offer. A turn ends when the work
 * settles or calls `endTurn`, whichever comes first; the returned promise waits for the work.
 */
function createClickQueue(): ClickQueue {
    const clickOrder = new RepositoryMutationCoordinator();
    return (root) => (run) => {
        let work!: Promise<void>;
        return clickOrder
            .run(
                path.resolve(root),
                () =>
                    new Promise<void>((endTurn) => {
                        work = run(endTurn);
                        const finish = () => endTurn();
                        void work.then(finish, finish);
                    }),
            )
            .then(() => work);
    };
}

/**
 * Registers branch action commands created by the branch command factory.
 *
 * The command item is normalized before dispatch because branch actions can be
 * invoked from different VS Code surfaces. Handlers use callbacks so branch
 * state, merge-conflict refreshes, and repository roots follow the active
 * repository.
 */
function registerBranchCommands(deps: RepositoryCommandsDeps, queueFor: ClickQueue): void {
    const branchCommands = createBranchCommands({
        executor: deps.executor,
        gitOps: deps.gitOps,
        getCurrentBranchName: deps.getCurrentBranchName,
        getCurrentBranches: deps.getCurrentBranches,
        createWorktree: (opts) => deps.worktreeService.createWorktree(opts).then(() => undefined),
        openConflictSession: deps.openConflictSession,
        refreshConflictUi: () => deps.refreshService().refreshConflictUi(),
        showDiffWithWorkingTree: (branch) =>
            openBranchWorkingTreeDiff(deps.context.extensionUri, deps.getRepoRoot(), branch),
        changelists: ChangelistStore.forStorage(deps.context.workspaceState),
    });
    // Push can wait on a token question and a sign-in before it pushes, and checks nothing out.
    const isUnordered = (commandId: string) => commandId === "intelligit.pushBranch";

    for (const cmd of branchCommands) {
        deps.context.subscriptions.push(
            vscode.commands.registerCommand(cmd.id, async (item: unknown) => {
                // Capture ownership before either an operation fence or a prompt can yield.
                const explicitRoot =
                    item && typeof item === "object" && "repositoryRoot" in item
                        ? item.repositoryRoot
                        : undefined;
                const hasExplicitRoot =
                    !!item && typeof item === "object" && "repositoryRoot" in item;
                if (
                    hasExplicitRoot &&
                    (typeof explicitRoot !== "string" ||
                        !explicitRoot ||
                        !deps.isKnownRepositoryRoot(explicitRoot))
                ) {
                    throw new Error(
                        vscode.l10n.t(
                            "The requested repository is no longer available. Select it again before running branch actions.",
                        ),
                    );
                }
                // A click that names no repository takes the active one, captured now. When its
                // turn comes, both read that repository from Git: the cached branch state may
                // be from before an earlier click changed it (#548).
                const repositoryRoot = hasExplicitRoot
                    ? (explicitRoot as string)
                    : captureRepositoryRoot(deps);
                const inClickOrder = queueFor(repositoryRoot);
                const run = (endTurn: () => void) =>
                    runScopedBranchCommand(
                        deps,
                        cmd.id,
                        repositoryRoot,
                        item && typeof item === "object" ? item : {},
                        inClickOrder,
                        endTurn,
                    );
                return isUnordered(cmd.id) ? run(() => undefined) : inClickOrder(run);
            }),
        );
    }
}

/**
 * Finds a command payload's branch in a fresh branch list, by name and kind. A payload that does not
 * say its kind, and a bare name, mean a local branch, as the delete handlers read them: a remote
 * branch of the same name (`origin/main`) is never taken for it.
 */
export function findPayloadBranch(
    branches: readonly Branch[],
    value: (Pick<Branch, "name"> & Partial<Pick<Branch, "isRemote">>) | string,
): Branch | undefined {
    const name = typeof value === "string" ? value : value?.name;
    const isRemote = typeof value === "string" ? false : value?.isRemote === true;
    return branches.find((candidate) => candidate.name === name && candidate.isRemote === isRemote);
}

/**
 * Reads the current branch the branch menu showed from a command payload. Merge, Rebase and Pull
 * into refuse once another branch is checked out; a payload from elsewhere carries none.
 */
function readSeenCurrentBranch(item: object): { seenCurrentBranch?: string } {
    const seen = "seenCurrentBranch" in item ? item.seenCurrentBranch : undefined;
    return seen === undefined ? {} : { seenCurrentBranch: assertString(seen, "seenCurrentBranch") };
}

/**
 * Reads the repository's branches from Git, each marked with the worktree it is checked out in.
 * Without `canUseUndecorated`, a failure to list the worktrees fails the read.
 */
async function readBranchesFromGit(
    executor: GitExecutor,
    gitOps: GitOps,
    repositoryRoot: string,
    canUseUndecorated: boolean,
): Promise<Branch[]> {
    const worktrees = new WorktreeService(executor, () => repositoryRoot);
    try {
        const [branches, hasWorktreeMetadata] = await Promise.all([
            gitOps.getBranches(),
            worktrees.listWorktrees().then(
                () => true,
                (error: unknown) => {
                    if (!canUseUndecorated) throw error;
                    return false;
                },
            ),
        ]);
        return hasWorktreeMetadata ? worktrees.decorateBranches(branches) : branches;
    } finally {
        worktrees.dispose();
    }
}

/** Resolves the originating panel's trusted root before any prompt, gate or Git mutation. */
async function runScopedBranchCommand(
    deps: RepositoryCommandsDeps,
    commandId: string,
    repositoryRoot: string,
    item: object,
    inClickOrder: (run: (endTurn: () => void) => Promise<void>) => Promise<void>,
    endClickTurn: () => void,
): Promise<void> {
    /** Ends the turn now running for this click: the click's own, or a follow-up's. */
    let endTurn = endClickTurn;
    const executor = deps.executor.deriveFor(repositoryRoot);
    const gitOps = deps.gitOps.deriveFor(repositoryRoot);
    const worktrees = new WorktreeService(executor, () => repositoryRoot);
    try {
        if (
            BRANCH_COMMAND_FENCE_DECISIONS[commandId] !== false &&
            (await rejectWhenOperationInProgress(gitOps))
        )
            return;
        const canUseUndecoratedBranches =
            commandId === "intelligit.mergeIntoCurrent" || commandId === "intelligit.updateBranch";
        const readBranches = () =>
            readBranchesFromGit(executor, gitOps, repositoryRoot, canUseUndecoratedBranches);
        let currentBranches = await readBranches();
        let failedRead: { error: unknown } | undefined;
        /** The branches of the latest read; a failed read is thrown to whatever asks for them. */
        const branchesNow = (): Branch[] => {
            if (failedRead) throw failedRead.error;
            return currentBranches;
        };
        // A follow-up the user accepts later, such as Checkout Only or Restore, takes its own turn
        // and reads the repository again then: an earlier click may have changed it (#548). A failed
        // read stops only the follow-ups that ask for the branches; Restore needs only the commit it
        // saved, so it still runs.
        const inFreshTurn = (run: () => Promise<void>): Promise<void> =>
            inClickOrder(async (endFollowUpTurn) => {
                endTurn = endFollowUpTurn;
                try {
                    currentBranches = await readBranches();
                    failedRead = undefined;
                } catch (error) {
                    failedRead = { error };
                }
                await run();
            });
        const payload = item as {
            branch?: Branch;
            branches?: Array<Branch | string>;
            branchNames?: string[];
        };
        const resolveBranch = (value: Branch | string): Branch => {
            const branch = findPayloadBranch(currentBranches, value);
            if (!branch)
                throw new Error(
                    vscode.l10n.t(
                        "The selected branch is no longer available. Refresh the repository and try again.",
                    ),
                );
            return typeof value === "string" ? branch : { ...branch, seenHash: value.seenHash };
        };
        // One selection list, or the handler would act on one and drop the other unchecked.
        if (payload.branches && payload.branchNames)
            throw new Error("Expected 'branches' or 'branchNames', not both");
        // Names are local branches; they resolve to the branches themselves, so the handler sees
        // which are checked out.
        const names = payload.branchNames && assertStringArray(payload.branchNames, "branchNames");
        const validated = {
            ...(payload.branch ? { branch: resolveBranch(payload.branch) } : {}),
            ...(payload.branches || names
                ? { branches: (payload.branches ?? names ?? []).map(resolveBranch) }
                : {}),
            ...readSeenCurrentBranch(item),
        };
        const refresh = async (): Promise<void> => {
            // A handler asks for the views' refresh once its Git work is done, and the next click
            // reads Git itself, so it does not wait for the views (#643).
            endTurn();
            if (deps.refreshRepository) await deps.refreshRepository(repositoryRoot);
            else if (areSameRepositoryRoot(repositoryRoot, deps.getRepoRoot()))
                await deps.refreshActiveRepository();
            else await deps.refreshService().refreshCommitPanels();
        };
        const commands: BranchCommandEntry[] = createBranchCommands({
            executor,
            gitOps,
            getCurrentBranchName: () => branchesNow().find((branch) => branch.isCurrent)?.name,
            getCurrentBranches: branchesNow,
            createWorktree: (options) => worktrees.createWorktree(options).then(() => undefined),
            openConflictSession: (labels = {}) =>
                deps.openConflictSessionForRepository(gitOps, repositoryRoot, labels),
            refreshConflictUi: async () => {
                if (areSameRepositoryRoot(repositoryRoot, deps.getRepoRoot()))
                    await deps.refreshService().refreshConflictUi();
            },
            refreshRepository: refresh,
            publishBranch: () => publishRepository(deps, repositoryRoot),
            showDiffWithWorkingTree: (branch) =>
                openBranchWorkingTreeDiff(deps.context.extensionUri, repositoryRoot, branch),
            changelists: ChangelistStore.forStorage(deps.context.workspaceState),
            inClickOrder: inFreshTurn,
        });
        await commands.find((command) => command.id === commandId)?.handler(validated);
    } finally {
        worktrees.dispose();
    }
}

/**
 * Registers the internal command that runs one tag action for the repository the clicked row came
 * from. The payload is validated again here, the operation fence applies to the actions that touch
 * HEAD, and every callback stays bound to that repository across prompts. Each click takes its
 * turn in the repository's click queue with the branch clicks (#548), all but Push, as for branches.
 */
function registerTagCommands(deps: RepositoryCommandsDeps, queueFor: ClickQueue): void {
    deps.context.subscriptions.push(
        vscode.commands.registerCommand(TAG_ACTION_COMMAND, async (item: unknown) => {
            if (!item || typeof item !== "object") {
                throw new Error("Invalid tag action payload.");
            }
            const payload = item as Record<string, unknown>;
            const request = readTagActionRequest(payload);
            const root = payload.repositoryRoot;
            if (typeof root !== "string" || !root || !deps.isKnownRepositoryRoot(root)) {
                throw new Error(
                    vscode.l10n.t(
                        "The requested repository is no longer available. Select it again before running branch actions.",
                    ),
                );
            }
            const executor = deps.executor.deriveFor(root);
            const gitOps = deps.gitOps.deriveFor(root);
            const changelists = ChangelistStore.forStorage(deps.context.workspaceState);
            const inClickOrder = queueFor(root);
            /** Ends the turn now running for this click: the click's own, or a follow-up's. */
            let endTurn = (): void => undefined;
            const run = async (endClickTurn: () => void): Promise<void> => {
                endTurn = endClickTurn;
                // In the turn, so an earlier click's Git work is seen.
                if (
                    TAG_ACTION_FENCE_DECISIONS[request.action] &&
                    ((await rejectWhenOperationInProgress(gitOps)) ||
                        (await rejectWhenChangelistOperationUnfinished(gitOps, changelists)))
                ) {
                    return;
                }
                await runTagAction(
                    {
                        executor,
                        gitOps,
                        changelists,
                        refresh: async () => {
                            // The next click reads Git itself, so it does not wait for the views (#643).
                            endTurn();
                            if (deps.refreshRepository) await deps.refreshRepository(root);
                            else if (areSameRepositoryRoot(root, deps.getRepoRoot()))
                                await deps.refreshActiveRepository();
                            else await deps.refreshService().refreshCommitPanels();
                        },
                        openConflictSession: (labels) =>
                            deps.openConflictSessionForRepository(gitOps, root, labels),
                        refreshConflictUi: async () => {
                            if (areSameRepositoryRoot(root, deps.getRepoRoot()))
                                await deps.refreshService().refreshConflictUi();
                        },
                        showDiffWithWorkingTree: (tagName) =>
                            openTagWorkingTreeDiff(deps.context.extensionUri, root, tagName),
                        inClickOrder: (work) =>
                            inClickOrder(async (endFollowUpTurn) => {
                                endTurn = endFollowUpTurn;
                                await work();
                            }),
                    },
                    request,
                );
            };
            // Push can wait on a sign-in before it pushes, and checks nothing out.
            return request.action === "pushTag" ? run(() => undefined) : inClickOrder(run);
        }),
    );
}

/**
 * Registers commit-panel file commands that operate on repository-relative paths.
 *
 * Handlers validate path input before filesystem or Git side effects, prompt for
 * destructive rollback/delete actions, and refresh commit panels after operations
 * that can change the working tree. All disposables are owned by the extension
 * context.
 */
function registerCommitFileCommands(deps: RepositoryCommandsDeps): void {
    const {
        context,
        executor,
        gitOps,
        getRepoRoot,
        isKnownRepositoryRoot,
        refreshActiveRepository,
        refreshService,
    } = deps;
    const changelists = ChangelistStore.forStorage(context.workspaceState);

    context.subscriptions.push(
        vscode.commands.registerCommand("intelligit.openPartialChanges", async (ctx: unknown) => {
            try {
                const resolved = await resolveFileCommandContext(ctx, gitOps);
                if (!resolved) {
                    await vscode.window.showErrorMessage(
                        vscode.l10n.t("Open Partial Changes is only available for local files."),
                    );
                    return;
                }
                await deps.openPartialChanges(resolved.repoRoot, resolved.repoRelativePath);
            } catch (error) {
                await vscode.window.showErrorMessage(
                    vscode.l10n.t("Open Partial Changes failed: {message}", {
                        message: getErrorMessage(error),
                    }),
                );
            }
        }),
        vscode.commands.registerCommand("intelligit.fileSaveToShelf", async (ctx: unknown) => {
            try {
                const resolved = isFilePathContext(ctx)
                    ? {
                          repoRoot: captureContextRepositoryRoot(deps, ctx),
                          repoRelativePath: assertRepoRelativePath(ctx.filePath),
                      }
                    : await resolveFileCommandContext(ctx, gitOps);
                if (!resolved || !deps.saveWholeFileToShelf)
                    throw new Error(
                        "Save to Shelf is only available for a local file in a known repository.",
                    );
                await deps.saveWholeFileToShelf(resolved.repoRoot, resolved.repoRelativePath);
            } catch (error) {
                await vscode.window.showErrorMessage(
                    vscode.l10n.t("Save to Shelf failed: {message}", {
                        message: getErrorMessage(error),
                    }),
                );
            }
        }),
        vscode.commands.registerCommand("intelligit.fileCommit", async (ctx: unknown) => {
            await commitFileFromContext(
                ctx,
                gitOps,
                changelists,
                async (scopedGitOps, repoRoot, filePath, message) => {
                    await commitSelectedFromPanel(
                        {
                            gitOps: scopedGitOps,
                            refreshData: async () => {
                                try {
                                    await refreshService().refreshCommitPanels();
                                    if (areSameRepositoryRoot(repoRoot, getRepoRoot())) {
                                        await refreshActiveRepository();
                                    }
                                } catch (error) {
                                    console.error("Failed to refresh after file Commit:", error);
                                    await vscode.window.showErrorMessage(
                                        vscode.l10n.t(
                                            "Commit succeeded, but refresh failed: {message}",
                                            { message: getErrorMessage(error) },
                                        ),
                                    );
                                }
                            },
                            fireWorkingTreeChanged: () => undefined,
                            postCommitted: () => undefined,
                            maybeOfferPublishBranch: () => Promise.resolve(),
                        },
                        {
                            message,
                            paths: [filePath],
                            amend: false,
                            push: false,
                            rejectActiveOperation: true,
                        },
                    );
                },
            );
        }),
        vscode.commands.registerCommand("intelligit.fileAddToVcs", async (ctx: unknown) => {
            if (ctx === undefined || ctx instanceof vscode.Uri) {
                await addFileToVcsFromContext(
                    ctx,
                    gitOps,
                    async (scopedGitOps, repoRoot, filePath) => {
                        await trackUnversionedFilesFromPanel(
                            {
                                gitOps: scopedGitOps,
                                getWorkspaceRoot: () => vscode.Uri.file(repoRoot),
                                refreshData: async () => {
                                    try {
                                        await refreshService().refreshCommitPanels();
                                    } catch (error) {
                                        await vscode.window.showErrorMessage(
                                            vscode.l10n.t(
                                                "Added to VCS, but refresh failed: {message}",
                                                { message: getErrorMessage(error) },
                                            ),
                                        );
                                    }
                                },
                                fireWorkingTreeChanged: () => undefined,
                            },
                            [filePath],
                        );
                    },
                );
                return;
            }
            const input = resolveAddToVcsContext(ctx);
            if (!input || !isKnownRepositoryRoot(input.repositoryRoot)) return;
            const scopedGitOps = gitOps.deriveFor(input.repositoryRoot);
            await trackUnversionedFilesFromPanel(
                {
                    gitOps: scopedGitOps,
                    getWorkspaceRoot: () => vscode.Uri.file(input.repositoryRoot),
                    refreshData: () => refreshService().refreshCommitPanels(),
                    fireWorkingTreeChanged: () => undefined,
                },
                input.filePaths,
            );
        }),
        vscode.commands.registerCommand("intelligit.fileAddToGitignore", async (ctx: unknown) => {
            await addToGitignoreFromContext(ctx, {
                gitOps,
                isKnownRepositoryRoot,
                refresh: async (root) => {
                    if (deps.refreshRepository) await deps.refreshRepository(root);
                    else await refreshService().refreshCommitPanels();
                },
            });
        }),
        vscode.commands.registerCommand("intelligit.ignoredFileOpen", async (ctx: unknown) => {
            await openIgnoredRow(deps, ctx, "open");
        }),
        vscode.commands.registerCommand("intelligit.ignoredFileReveal", async (ctx: unknown) => {
            await openIgnoredRow(deps, ctx, "reveal");
        }),
        vscode.commands.registerCommand(
            "intelligit.commitFileCompareWithLocal",
            async (ctx: unknown) => {
                const root = captureContextRepositoryRoot(deps, ctx);
                await compareCommitInfoFileWithLocal(ctx, root, gitOps.deriveFor(root));
            },
        ),
        vscode.commands.registerCommand(
            "intelligit.commitFileCherryPickChange",
            async (ctx: unknown) => {
                const root = captureContextRepositoryRoot(deps, ctx);
                await applySelectedCommitFileChange(
                    ctx,
                    "cherry-pick",
                    executor.deriveFor(root),
                    async () => {
                        if (areSameRepositoryRoot(root, getRepoRoot()))
                            await refreshService().refreshConflictUi();
                        else await deps.refreshRepository?.(root);
                    },
                );
            },
        ),
        vscode.commands.registerCommand(
            "intelligit.commitFileRevertChange",
            async (ctx: unknown) => {
                const root = captureContextRepositoryRoot(deps, ctx);
                await applySelectedCommitFileChange(
                    ctx,
                    "revert",
                    executor.deriveFor(root),
                    async () => {
                        if (areSameRepositoryRoot(root, getRepoRoot()))
                            await refreshService().refreshConflictUi();
                        else await deps.refreshRepository?.(root);
                    },
                );
            },
        ),
        vscode.commands.registerCommand("intelligit.fileFetch", async (ctx: unknown) => {
            const fetchedRoot = await fetchFile(ctx, gitOps);
            if (fetchedRoot && areSameRepositoryRoot(fetchedRoot, getRepoRoot())) {
                await refreshActiveRepository();
            }
        }),
        vscode.commands.registerCommand("intelligit.fileMerge", async (ctx: unknown) => {
            await mergeFileFromContext(ctx, gitOps, changelists, {
                refresh: async (repoRoot) => {
                    await refreshService().refreshCommitPanels();
                    if (areSameRepositoryRoot(repoRoot, getRepoRoot())) {
                        await refreshActiveRepository();
                    }
                },
                refreshConflicts: async (repoRoot) => {
                    await refreshService().refreshCommitPanels();
                    if (areSameRepositoryRoot(repoRoot, getRepoRoot())) {
                        await refreshService().refreshConflictUi();
                    }
                },
                openConflictSession: deps.openConflictSessionForRepository,
            });
        }),
        vscode.commands.registerCommand("intelligit.fileRebase", async (ctx: unknown) => {
            await rebaseFileFromContext(ctx, gitOps, changelists, {
                refresh: async (repoRoot) => {
                    await refreshService().refreshCommitPanels();
                    if (areSameRepositoryRoot(repoRoot, getRepoRoot())) {
                        await refreshActiveRepository();
                    }
                },
                refreshConflicts: async (repoRoot) => {
                    await refreshService().refreshCommitPanels();
                    if (areSameRepositoryRoot(repoRoot, getRepoRoot())) {
                        await refreshService().refreshConflictUi();
                    }
                },
                openConflictSession: deps.openConflictSessionForRepository,
            });
        }),
        vscode.commands.registerCommand("intelligit.fileBranches", async (ctx: unknown) => {
            await branchesFileFromContext(ctx, gitOps, executor, changelists, async (repoRoot) => {
                await refreshService().refreshCommitPanels();
                if (areSameRepositoryRoot(repoRoot, getRepoRoot())) {
                    await refreshActiveRepository();
                }
            });
        }),
        vscode.commands.registerCommand("intelligit.fileNewBranch", async (ctx: unknown) => {
            await newBranchFileFromContext(ctx, gitOps, executor, async (repoRoot) => {
                await refreshService().refreshCommitPanels();
                if (areSameRepositoryRoot(repoRoot, getRepoRoot())) {
                    await refreshActiveRepository();
                }
            });
        }),
        vscode.commands.registerCommand("intelligit.fileNewTag", async (ctx: unknown) => {
            await newTagFileFromContext(ctx, gitOps, executor, async (repoRoot) => {
                await refreshService().refreshCommitPanels();
                if (areSameRepositoryRoot(repoRoot, getRepoRoot())) {
                    await refreshActiveRepository();
                }
            });
        }),
        vscode.commands.registerCommand("intelligit.fileResetHead", async (ctx: unknown) => {
            await resetHeadFileFromContext(ctx, gitOps, executor, changelists, async (repoRoot) => {
                await refreshService().refreshCommitPanels();
                if (areSameRepositoryRoot(repoRoot, getRepoRoot())) {
                    await refreshActiveRepository();
                }
            });
        }),
        vscode.commands.registerCommand("intelligit.fileStashChanges", async (ctx: unknown) => {
            await stashChangesFromContext(ctx, gitOps, async (repoRoot) => {
                await refreshService().refreshCommitPanels();
                if (areSameRepositoryRoot(repoRoot, getRepoRoot())) {
                    await refreshActiveRepository();
                }
            });
        }),
        vscode.commands.registerCommand("intelligit.fileManageRemotes", async (ctx: unknown) => {
            await manageRemotesFileFromContext(
                ctx,
                gitOps,
                deps.context.extensionUri,
                async (repoRoot) => {
                    await refreshService().refreshCommitPanels();
                    if (areSameRepositoryRoot(repoRoot, getRepoRoot())) {
                        await refreshActiveRepository();
                    }
                },
            );
        }),
        vscode.commands.registerCommand(
            "intelligit.fileContextUnstashChanges",
            async (ctx: unknown) => {
                await unstashChangesFromContext(ctx, gitOps, {
                    refresh: async (repoRoot) => {
                        await refreshService().refreshCommitPanels();
                        if (areSameRepositoryRoot(repoRoot, getRepoRoot())) {
                            await refreshActiveRepository();
                        }
                    },
                    openConflictSession: async (scopedGitOps, repoRoot) =>
                        deps.openConflictSessionForRepository(scopedGitOps, repoRoot, {}),
                });
            },
        ),
        vscode.commands.registerCommand("intelligit.github.createPullRequest", (ctx: unknown) =>
            createGitHubPullRequestFromContext(ctx, gitOps),
        ),
        vscode.commands.registerCommand("intelligit.github.viewPullRequests", (ctx: unknown) =>
            viewGitHubPullRequestsFromContext(ctx, gitOps),
        ),
        vscode.commands.registerCommand("intelligit.github.syncFork", (ctx: unknown) =>
            syncGitHubForkFromContext(ctx, gitOps, {
                refresh: async (repoRoot) => {
                    await refreshService().refreshCommitPanels();
                    if (areSameRepositoryRoot(repoRoot, getRepoRoot()))
                        await refreshActiveRepository();
                },
                refreshConflicts: async (repoRoot) => {
                    await refreshService().refreshCommitPanels();
                    if (areSameRepositoryRoot(repoRoot, getRepoRoot()))
                        await refreshService().refreshConflictUi();
                },
                openConflictSession: async (scopedGitOps, repoRoot) =>
                    deps.openConflictSessionForRepository(scopedGitOps, repoRoot, {}),
            }),
        ),
        vscode.commands.registerCommand("intelligit.github.createGist", (ctx: unknown) =>
            createGitHubGistFromContext(ctx, gitOps),
        ),
        vscode.commands.registerCommand("intelligit.github.viewInBrowser", (ctx: unknown) =>
            viewGitHubFileFromContext(ctx, gitOps),
        ),
        vscode.commands.registerCommand("intelligit.github.shareProject", (ctx: unknown) =>
            shareGitHubProjectFromContext(ctx, gitOps),
        ),
        vscode.commands.registerCommand("intelligit.github.cloneRepository", () =>
            runGitHubCloneFlow(),
        ),
        vscode.commands.registerCommand("intelligit.cloneRepository", () =>
            runCloneFlow(deps.context.secrets),
        ),
        vscode.commands.registerCommand("intelligit.github.manageAccounts", () =>
            manageGitHubAccounts(),
        ),
        vscode.commands.registerCommand("intelligit.filePull", async (ctx: unknown) => {
            await pullFileRepositoryFromContext(
                ctx,
                gitOps,
                changelists,
                async (scopedGitOps, repoRoot) => {
                    await runGitOperationFromPanel(
                        {
                            gitOps: scopedGitOps,
                            refreshData: async () => {
                                if (!areSameRepositoryRoot(repoRoot, getRepoRoot())) return;
                                await refreshActiveRepository();
                            },
                            openConflictSession: async () =>
                                deps.openConflictSessionForRepository(scopedGitOps, repoRoot, {}),
                            fireWorkingTreeChanged: () => undefined,
                        },
                        "pull",
                    );
                },
            );
        }),
        vscode.commands.registerCommand("intelligit.filePush", async (ctx: unknown) => {
            await pushFileRepositoryFromContext(ctx, gitOps, async (scopedGitOps, repoRoot) => {
                await runGitOperationFromPanel(
                    {
                        gitOps: scopedGitOps,
                        refreshData: async () => {
                            if (!areSameRepositoryRoot(repoRoot, getRepoRoot())) return;
                            try {
                                await refreshActiveRepository();
                            } catch (error) {
                                console.error("Failed to refresh after file Push:", error);
                                await vscode.window.showErrorMessage(
                                    vscode.l10n.t("Could not refresh after Push: {message}", {
                                        message: getErrorMessage(error),
                                    }),
                                );
                            }
                        },
                        fireWorkingTreeChanged: () => undefined,
                        publishBranch: async () => {
                            const hasCommits = await scopedGitOps.hasAnyCommits();
                            if (!hasCommits) {
                                showTimedWarningMessage(
                                    vscode.l10n.t("Create a commit before publishing this branch."),
                                );
                                return;
                            }
                            const currentBranch = (await scopedGitOps.getBranches()).find(
                                (branch) => branch.isCurrent,
                            );
                            if (!currentBranch) {
                                vscode.window.showErrorMessage(
                                    vscode.l10n.t("No current branch found."),
                                );
                                return;
                            }
                            await runPublishBranchFlow(
                                scopedGitOps,
                                currentBranch.name,
                                repoRoot,
                                context.secrets,
                            );
                        },
                    },
                    "push",
                );
            });
        }),
        vscode.commands.registerCommand("intelligit.fileRollback", async (ctx: unknown) => {
            if (!isFilePathContext(ctx)) {
                try {
                    await rollbackFile(ctx, gitOps);
                } finally {
                    await refreshService().refreshCommitPanels();
                }
                return;
            }
            try {
                const root = captureRepositoryRoot(
                    deps,
                    "repositoryRoot" in ctx ? ctx.repositoryRoot : undefined,
                );
                const scopedGitOps = gitOps.deriveFor(root);
                const safePath = assertRepoRelativePath(ctx.filePath);
                const rollbackAction = vscode.l10n.t("Rollback");
                const confirm = await vscode.window.showWarningMessage(
                    vscode.l10n.t("Rollback {path}?", { path: safePath }),
                    { modal: true },
                    rollbackAction,
                );
                if (confirm !== rollbackAction) return;
                await scopedGitOps.rollbackFiles([safePath]);
                showTimedInformationMessage(vscode.l10n.t("Changes rolled back."));
            } catch (error) {
                const message = getErrorMessage(error);
                console.error("Failed to rollback file:", error);
                vscode.window.showErrorMessage(
                    vscode.l10n.t("Rollback failed: {message}", { message }),
                );
            } finally {
                await refreshService().refreshCommitPanels();
            }
        }),
        vscode.commands.registerCommand(
            "intelligit.fileJumpToSource",
            async (ctx: { filePath?: string; repositoryRoot?: unknown }) => {
                if (!ctx?.filePath) return;
                const root = captureRepositoryRoot(deps, ctx.repositoryRoot);
                const uri = vscode.Uri.file(path.join(root, assertRepoRelativePath(ctx.filePath)));
                await vscode.window.showTextDocument(uri);
            },
        ),
        vscode.commands.registerCommand(
            "intelligit.fileDelete",
            async (ctx: { filePath?: string; repositoryRoot?: unknown }) => {
                if (!ctx?.filePath) return;
                try {
                    const root = captureRepositoryRoot(deps, ctx.repositoryRoot);
                    const scopedGitOps = gitOps.deriveFor(root);
                    const safePath = assertRepoRelativePath(ctx.filePath);
                    const deleteAction = vscode.l10n.t("Delete");
                    const confirm = await vscode.window.showWarningMessage(
                        vscode.l10n.t("Delete {path}?", { path: safePath }),
                        { modal: true },
                        deleteAction,
                    );
                    if (confirm !== deleteAction) return;

                    const deleted = await deleteFileWithFallback(
                        scopedGitOps,
                        vscode.Uri.file(root),
                        safePath,
                    );
                    if (deleted) {
                        showTimedInformationMessage(
                            vscode.l10n.t("Deleted {path}", { path: safePath }),
                        );
                    }
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    vscode.window.showErrorMessage(
                        vscode.l10n.t("Delete failed for '{path}': {message}", {
                            path: ctx.filePath,
                            message,
                        }),
                    );
                } finally {
                    await refreshService().refreshCommitPanels();
                }
            },
        ),
        vscode.commands.registerCommand(
            "intelligit.fileShelve",
            async (ctx: { filePath?: string; repositoryRoot?: unknown }) => {
                if (!ctx?.filePath) return;
                try {
                    const root = captureRepositoryRoot(deps, ctx.repositoryRoot);
                    const scopedGitOps = gitOps.deriveFor(root);
                    const safePath = assertRepoRelativePath(ctx.filePath);
                    await scopedGitOps.stashSave([safePath]);
                    showTimedInformationMessage(
                        vscode.l10n.t("Stashed {path}.", { path: safePath }),
                    );
                } catch (error) {
                    const message = getErrorMessage(error);
                    console.error("Failed to stash file:", error);
                    vscode.window.showErrorMessage(
                        vscode.l10n.t("Stash failed: {message}", { message }),
                    );
                } finally {
                    await refreshService().refreshCommitPanels();
                }
            },
        ),
        vscode.commands.registerCommand("intelligit.fileRefresh", async () => {
            await refreshService().refreshCommitPanels();
        }),
    );
}
