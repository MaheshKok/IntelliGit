import { lstat, realpath } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { GitExecutor } from "../git/executor";
import { GitOps } from "../git/operations";
import type { StashEntry } from "../types";
import {
    checkedOutMessage,
    checkoutBranch,
    getCheckedOutBranchName,
    isValidTagName,
} from "../services/gitHelpers";
import { WorktreeService } from "../services/worktreeService";
import {
    compareEditorFileWithBranch,
    compareEditorFileWithRevision,
    createReadonlyDiffUri,
    showEditorFileDiff,
} from "../services/diffService";
import { getErrorMessage } from "../utils/errors";
import { isValidBranchName } from "../utils/gitRefs";
import {
    runWithNotificationProgress,
    showTimedInformationMessage,
    showTimedWarningMessage,
} from "../utils/notifications";
import { runMergeCommand, type MergeLabels } from "./mergeCommand";
import { runRebaseCommand } from "./rebaseCommand";
import {
    rejectWhenChangelistOperationUnfinished,
    rejectWhenOperationInProgress,
} from "./operationFence";
import { runResetWorkflow } from "./commitBasicActions";
import { ManageRemotesPanel } from "../views/ManageRemotesPanel";
import { getFileBlameAnnotations } from "../services/fileBlameAnnotations";
import type { ChangelistStore } from "../changes/changelistStore";

/** The changelists a command reads to wait while an operation into one is unfinished (#642). */
type Changelists = Pick<ChangelistStore, "connect" | "get">;

/** Immutable clicked-file ownership and repository scope captured before user interaction. */
export interface ResolvedFileCommandContext {
    selectedUri: vscode.Uri;
    canonicalFilePath: string;
    repoRoot: string;
    repoRelativePath: string;
    gitOps: GitOps;
}

/** Captured-repository actions; callers refresh active views only if their root still matches. */
interface FileMergeCallbacks {
    refresh: (repoRoot: string) => Promise<void>;
    refreshConflicts: (repoRoot: string) => Promise<void>;
    openConflictSession: (gitOps: GitOps, repoRoot: string, labels: MergeLabels) => Promise<void>;
}

/**
 * Merges a picked branch in the selected local file's repository. Only absent context uses the
 * editor. The operation fence and HEAD identity are rechecked after both dialogs; these checks
 * detect dialog-time changes, not external Git changes after dispatch or later queued mutations.
 */
export async function mergeFileFromContext(
    ctx: unknown,
    gitOps: GitOps,
    changelists: Changelists,
    callbacks: FileMergeCallbacks,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Merge is only available for local files."),
            );
            return;
        }
        const { gitOps: scopedGitOps, repoRoot } = resolved;
        if (await rejectWhenOperationInProgress(scopedGitOps)) return;
        const target = await scopedGitOps.getMergeTarget();
        const branches = (await scopedGitOps.getBranches()).filter((branch) => !branch.isCurrent);
        if (branches.length === 0) {
            await vscode.window.showInformationMessage(
                vscode.l10n.t("No other branches are available to merge."),
            );
            return;
        }
        const selected = await vscode.window.showQuickPick(
            branches.map((branch) => ({ label: branch.name })),
            {
                title: repoRoot,
                placeHolder: vscode.l10n.t("Select a branch to merge into the current branch"),
            },
        );
        if (!selected) return;
        await runMergeCommand(selected.label, scopedGitOps, {
            targetBranch: target.head === "(detached)" ? target.oid.slice(0, 8) : target.head,
            merge: (branch) => scopedGitOps.merge(branch),
            refresh: () => callbacks.refresh(repoRoot),
            refreshConflicts: () => callbacks.refreshConflicts(repoRoot),
            openConflictSession: (labels) =>
                callbacks.openConflictSession(scopedGitOps, repoRoot, labels),
            beforeMerge: async () => {
                if (await rejectWhenOperationInProgress(scopedGitOps)) return false;
                if (await rejectWhenChangelistOperationUnfinished(scopedGitOps, changelists))
                    return false;
                const current = await scopedGitOps.getMergeTarget();
                if (current.head === target.head && current.oid === target.oid) return true;
                await vscode.window.showErrorMessage(
                    vscode.l10n.t("The current branch or HEAD changed. Start Merge again."),
                );
                return false;
            },
        });
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Merge failed: {message}", { message: getErrorMessage(error) }),
        );
    }
}

/**
 * Rebases the selected file's repository onto a chosen branch. The derived facade and root remain
 * captured across prompts and conflict callbacks; branch/HEAD and operation state are rechecked
 * immediately before dispatch so a dialog-time change cannot rewrite a different history.
 */
export async function rebaseFileFromContext(
    ctx: unknown,
    gitOps: GitOps,
    changelists: Changelists,
    callbacks: FileMergeCallbacks,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Rebase is only available for local files."),
            );
            return;
        }
        const { gitOps: scopedGitOps, repoRoot } = resolved;
        if (await rejectWhenOperationInProgress(scopedGitOps)) return;
        const target = await scopedGitOps.getMergeTarget();
        const branches = (await scopedGitOps.getBranches()).filter((branch) => !branch.isCurrent);
        if (branches.length === 0) {
            await vscode.window.showInformationMessage(
                vscode.l10n.t("No other branches are available to rebase onto."),
            );
            return;
        }
        const selected = await vscode.window.showQuickPick(
            branches.map((branch) => ({ label: branch.name })),
            {
                title: repoRoot,
                placeHolder: vscode.l10n.t("Select a branch to rebase the current branch onto"),
            },
        );
        if (!selected) return;
        const currentBranch = target.head === "(detached)" ? target.oid.slice(0, 8) : target.head;
        await runRebaseCommand(selected.label, scopedGitOps, {
            currentBranch,
            rebase: (branch) => scopedGitOps.rebase(branch),
            refresh: () => callbacks.refresh(repoRoot),
            refreshConflicts: () => callbacks.refreshConflicts(repoRoot),
            openConflictSession: (labels) =>
                callbacks.openConflictSession(scopedGitOps, repoRoot, labels),
            beforeRebase: async () => {
                if (await rejectWhenOperationInProgress(scopedGitOps)) return false;
                if (await rejectWhenChangelistOperationUnfinished(scopedGitOps, changelists))
                    return false;
                const current = await scopedGitOps.getMergeTarget();
                if (current.head === target.head && current.oid === target.oid) return true;
                await vscode.window.showErrorMessage(
                    vscode.l10n.t("The current branch or HEAD changed. Start Rebase again."),
                );
                return false;
            },
        });
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Rebase failed: {message}", { message: getErrorMessage(error) }),
        );
    }
}

/**
 * Chooses and checks out a branch in the clicked file's repository. The scoped Git facade,
 * executor, and worktree inventory remain bound to that root across both native pickers;
 * cancellation is inert and Git checkout failures are reported without changing dirty files.
 * Worktree discovery failure leaves branch checkout available without worktree annotations.
 * Checkout waits while an operation into a changelist of that repository is unfinished.
 */
export async function branchesFileFromContext(
    ctx: unknown,
    gitOps: GitOps,
    executor: GitExecutor,
    changelists: Changelists,
    refresh: (repoRoot: string) => Promise<void>,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Branches is only available for local files."),
            );
            return;
        }
        const { gitOps: scopedGitOps, repoRoot } = resolved;
        if (await rejectWhenOperationInProgress(scopedGitOps)) return;
        const scopedExecutor = executor.deriveFor(repoRoot);
        const worktreeService = new WorktreeService(scopedExecutor, () => repoRoot);
        try {
            const readBranches = async () => {
                let worktreesAvailable = true;
                try {
                    await worktreeService.refresh();
                } catch {
                    worktreesAvailable = false;
                }
                const rawBranches = await scopedGitOps.getBranches();
                return worktreesAvailable
                    ? worktreeService.decorateBranches(rawBranches)
                    : rawBranches;
            };
            const branches = await readBranches();
            if (branches.length === 0) {
                await vscode.window.showInformationMessage(
                    vscode.l10n.t("No branches are available."),
                );
                return;
            }
            const selected = await vscode.window.showQuickPick(
                branches.map((branch) => ({
                    label: branch.name,
                    description: branch.isCurrent
                        ? vscode.l10n.t("{branch} is already the current branch.", {
                              branch: branch.name,
                          })
                        : undefined,
                    branch,
                })),
                {
                    title: repoRoot,
                    placeHolder: vscode.l10n.t("Select a branch to check out"),
                },
            );
            if (!selected) return;
            // The branches as Git lists them now: they may have changed while the picker was open.
            const current = await readBranches();
            const branch = current.find(
                (candidate) =>
                    candidate.name === selected.branch.name &&
                    candidate.isRemote === selected.branch.isRemote,
            );
            if (!branch)
                throw new Error(
                    vscode.l10n.t(
                        "The selected branch is no longer available. Refresh the repository and try again.",
                    ),
                );
            if (await rejectWhenOperationInProgress(scopedGitOps)) return;
            if (await rejectWhenChangelistOperationUnfinished(scopedGitOps, changelists)) return;
            const result = await checkoutBranch(branch, current, scopedExecutor);
            if (result.kind === "openWorktree") {
                const target = await vscode.window.showQuickPick(
                    [
                        { label: vscode.l10n.t("Open in Current Window"), forceNewWindow: false },
                        { label: vscode.l10n.t("Open in New Window"), forceNewWindow: true },
                    ],
                    {
                        placeHolder: vscode.l10n.t("Open worktree for {branch}", {
                            branch: result.branch,
                        }),
                    },
                );
                if (target) {
                    await vscode.commands.executeCommand(
                        "vscode.openFolder",
                        vscode.Uri.file(result.path),
                        {
                            forceNewWindow: target.forceNewWindow,
                            forceReuseWindow: !target.forceNewWindow,
                        },
                    );
                }
                return;
            }
            showTimedInformationMessage(checkedOutMessage(result));
            try {
                await refresh(repoRoot);
            } catch (error) {
                await vscode.window.showErrorMessage(
                    vscode.l10n.t("Checkout succeeded, but refresh failed: {message}", {
                        message: getErrorMessage(error),
                    }),
                );
            }
        } finally {
            worktreeService.dispose();
        }
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Checkout failed: {message}", { message: getErrorMessage(error) }),
        );
    }
}

/**
 * Creates and checks out a branch from the clicked file's repository HEAD. The derived facade,
 * executor, and root remain captured across input; cancellation and failed operation fences do
 * not mutate Git. A later refresh failure is reported separately from successful checkout.
 */
export async function newBranchFileFromContext(
    ctx: unknown,
    gitOps: GitOps,
    executor: GitExecutor,
    refresh: (repoRoot: string) => Promise<void>,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("New Branch is only available for local files."),
            );
            return;
        }
        const { gitOps: scopedGitOps, repoRoot } = resolved;
        if (await rejectWhenOperationInProgress(scopedGitOps)) return;
        const scopedExecutor = executor.deriveFor(repoRoot);
        const newName = await vscode.window.showInputBox({
            prompt: vscode.l10n.t("New branch from {branch}", { branch: "HEAD" }),
            placeHolder: "branch-name",
        });
        if (!newName) return;
        if (!isValidBranchName(newName)) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t(
                    "Invalid branch name '{branch}'. Names must contain only alphanumeric characters, dots, dashes, underscores, or slashes, and must not start with a dash.",
                    { branch: newName },
                ),
            );
            return;
        }
        if (await rejectWhenOperationInProgress(scopedGitOps)) return;
        await scopedExecutor.run(["checkout", "-b", newName]);
        showTimedInformationMessage(
            vscode.l10n.t("Created and checked out {branch}", { branch: newName }),
        );
        try {
            await refresh(repoRoot);
        } catch (error) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Checkout succeeded, but refresh failed: {message}", {
                    message: getErrorMessage(error),
                }),
            );
        }
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Failed to create branch: {message}", {
                message: getErrorMessage(error),
            }),
        );
    }
}

/**
 * Creates a local lightweight tag at the clicked repository's pre-prompt HEAD. The repository,
 * executor, and full commit hash stay captured across input, and both operation fences must pass
 * before any ref changes. Successful and rejected Git attempts refresh only that repository.
 */
export async function newTagFileFromContext(
    ctx: unknown,
    gitOps: GitOps,
    executor: GitExecutor,
    refresh: (repoRoot: string) => Promise<void>,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("New Tag is only available for local files."),
            );
            return;
        }
        const { gitOps: scopedGitOps, repoRoot } = resolved;
        if (await rejectWhenOperationInProgress(scopedGitOps)) return;
        const scopedExecutor = executor.deriveFor(repoRoot);
        const headHash = (await scopedExecutor.run(["rev-parse", "HEAD"])).trim();
        const tagName = await vscode.window.showInputBox({
            prompt: vscode.l10n.t("New tag at {short}", { short: headHash.slice(0, 7) }),
            placeHolder: "v1.0.0",
        });
        if (!tagName) return;
        if (!isValidTagName(tagName)) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Invalid tag name '{tag}'. Tag names must be valid git ref names.", {
                    tag: tagName,
                }),
            );
            return;
        }
        if (await rejectWhenOperationInProgress(scopedGitOps)) return;
        try {
            await scopedExecutor.run(["tag", "--no-sign", tagName, headHash]);
            showTimedInformationMessage(vscode.l10n.t("Created tag {tag}.", { tag: tagName }));
        } catch (error) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Failed to create tag: {message}", {
                    message: getErrorMessage(error),
                }),
            );
        }
        try {
            await refresh(repoRoot);
        } catch (error) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Tag views could not be refreshed: {message}", {
                    message: getErrorMessage(error),
                }),
            );
        }
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Failed to create tag: {message}", {
                message: getErrorMessage(error),
            }),
        );
    }
}

/**
 * Resets the clicked file's repository to a single resolved commit OID. The repository executor,
 * branch snapshot, target, and refresh root stay captured across all native prompts. Both operation
 * fences must pass, and only an attempted Git reset refreshes the captured repository.
 */
export async function resetHeadFileFromContext(
    ctx: unknown,
    gitOps: GitOps,
    executor: GitExecutor,
    changelists: Changelists,
    refresh: (repoRoot: string) => Promise<void>,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Reset HEAD is only available for local files."),
            );
            return;
        }
        const { gitOps: scopedGitOps, repoRoot } = resolved;
        const scopedExecutor = executor.deriveFor(repoRoot);
        if (await rejectWhenOperationInProgress(scopedGitOps)) return;
        const currentBranches = await scopedGitOps.getBranches();
        const branchName =
            (await getCheckedOutBranchName(scopedExecutor, currentBranches)) ?? "HEAD";
        const entered = await vscode.window.showInputBox({
            prompt: vscode.l10n.t("Reset current branch to revision"),
            value: "HEAD",
        });
        if (entered === undefined) return;
        const target = entered.trim();
        if (!target) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Enter a branch, tag, or commit revision to reset to."),
            );
            return;
        }
        let validatedHash: string;
        try {
            validatedHash = (
                await scopedExecutor.run([
                    "rev-parse",
                    "--verify",
                    "--end-of-options",
                    `${target}^{commit}`,
                ])
            ).trim();
            if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(validatedHash)) {
                throw new Error("Invalid commit object ID");
            }
        } catch {
            await vscode.window.showErrorMessage(
                vscode.l10n.t(
                    "Invalid reset target '{target}'. Enter a branch, tag, or commit revision.",
                    { target },
                ),
            );
            return;
        }
        await runResetWorkflow(
            {
                executor: scopedExecutor,
                currentBranches,
                branchName,
                validatedHash,
                short: validatedHash.slice(0, 8),
                refreshAll: () => refresh(repoRoot),
            },
            async () =>
                !(await rejectWhenOperationInProgress(scopedGitOps)) &&
                !(await rejectWhenChangelistOperationUnfinished(scopedGitOps, changelists)),
        );
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Reset failed: {message}", { message: getErrorMessage(error) }),
        );
    }
}

/**
 * Stashes the whole repository selected by a local file, including untracked files. The derived
 * Git operations and root remain captured across the message prompt; both operation checks must
 * pass before mutation. Cancellation, a no-op, and Git failure do not refresh; failures are reported.
 */
export async function stashChangesFromContext(
    ctx: unknown,
    gitOps: GitOps,
    refresh: (repoRoot: string) => Promise<void>,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Stash Changes is only available for local files."),
            );
            return;
        }
        const { gitOps: scopedGitOps, repoRoot } = resolved;
        if (await rejectWhenOperationInProgress(scopedGitOps)) return;
        const message = await vscode.window.showInputBox({
            title: vscode.l10n.t("Stash Changes"),
            prompt: vscode.l10n.t("Stash all tracked and untracked changes in {repository}", {
                repository: path.basename(repoRoot),
            }),
            value: vscode.l10n.t("Stashed changes"),
        });
        if (message === undefined) return;
        if (await rejectWhenOperationInProgress(scopedGitOps)) return;
        const result = await scopedGitOps.stashSave(undefined, message);
        if (result.trim() === "No local changes to save") {
            showTimedInformationMessage(vscode.l10n.t("No local changes to save."));
            return;
        }
        showTimedInformationMessage(vscode.l10n.t("Changes stashed."));
        try {
            await refresh(repoRoot);
        } catch (error) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Stash succeeded, but refresh failed: {message}", {
                    message: getErrorMessage(error),
                }),
            );
        }
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Stash failed: {message}", { message: getErrorMessage(error) }),
        );
    }
}

interface UnstashSelection {
    hash: string;
    action: "apply" | "pop" | "branch";
    reinstateIndex: boolean;
    branchName?: string;
}

interface UnstashCallbacks {
    refresh: (repoRoot: string) => Promise<void>;
    openConflictSession: (gitOps: GitOps, repoRoot: string) => Promise<void>;
}

/**
 * Restores a selected stash in the clicked file's repository. The scoped facade and full object ID
 * survive every prompt; removal verifies a fresh selector after successful application. Git cannot
 * make that selector check and numeric drop atomic against an unrelated reflog writer.
 */
export async function unstashChangesFromContext(
    ctx: unknown,
    gitOps: GitOps,
    callbacks: UnstashCallbacks,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Unstash Changes is only available for local files."),
            );
            return;
        }
        const { gitOps: scopedGitOps, repoRoot } = resolved;
        if (await rejectWhenOperationInProgress(scopedGitOps)) return;
        if (await scopedGitOps.hasUncommittedChanges()) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Unstash Changes requires a clean working tree in {path}.", {
                    path: repoRoot,
                }),
            );
            return;
        }
        const stashes = await scopedGitOps.listStashesOrThrow();
        if (stashes.length === 0) {
            await vscode.window.showInformationMessage(
                vscode.l10n.t("No stashes found in {path}.", { path: repoRoot }),
            );
            return;
        }
        const selected = await pickUnstashOptions(stashes, scopedGitOps, repoRoot);
        if (!selected) return;
        const current = await scopedGitOps.listStashesOrThrow();
        if (
            current.filter((stash) => stash.hash.toLowerCase() === selected.hash.toLowerCase())
                .length !== 1
        ) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t(
                    "The selected stash changed or is no longer uniquely available. Run Unstash Changes again.",
                ),
            );
            return;
        }
        if (selected.branchName) {
            const branches = await scopedGitOps.getBranches();
            if (
                branches.some((branch) => !branch.isRemote && branch.name === selected.branchName)
            ) {
                await vscode.window.showErrorMessage(
                    vscode.l10n.t("A local branch named {branch} already exists.", {
                        branch: selected.branchName,
                    }),
                );
                return;
            }
        }
        if (await rejectWhenOperationInProgress(scopedGitOps)) return;
        if (await scopedGitOps.hasUncommittedChanges()) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Unstash Changes requires a clean working tree in {path}.", {
                    path: repoRoot,
                }),
            );
            return;
        }

        await runSelectedUnstash(scopedGitOps, repoRoot, selected, callbacks);
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Unstash failed: {message}", { message: getErrorMessage(error) }),
        );
    }
}

/** Collects explicit stash, action and index/branch choices without mutating the repository. */
async function pickUnstashOptions(
    stashes: StashEntry[],
    scopedGitOps: GitOps,
    repoRoot: string,
): Promise<UnstashSelection | undefined> {
    const title = vscode.l10n.t("Unstash Changes — {repository}", {
        repository: path.basename(repoRoot),
    });
    const picked = await vscode.window.showQuickPick(
        stashes.map((stash) => ({
            label: `stash@{${stash.index}}`,
            description: stash.message,
            detail: `${stash.hash.slice(0, 8)} · ${repoRoot}`,
            hash: stash.hash,
        })),
        { title, placeHolder: vscode.l10n.t("Select a stash to restore") },
    );
    if (!picked) return undefined;
    const action = await vscode.window.showQuickPick(
        [
            {
                label: vscode.l10n.t("Apply"),
                description: vscode.l10n.t("Restore changes and keep the stash"),
                action: "apply" as const,
            },
            {
                label: vscode.l10n.t("Pop"),
                description: vscode.l10n.t("Restore changes and remove the stash after success"),
                action: "pop" as const,
            },
            {
                label: vscode.l10n.t("As New Branch…"),
                description: vscode.l10n.t(
                    "Restore staged state and remove the stash after success.",
                ),
                action: "branch" as const,
            },
        ],
        { title },
    );
    if (!action) return undefined;
    if (action.action === "branch") {
        const branchName = await vscode.window.showInputBox({
            title: vscode.l10n.t("Unstash on New Branch"),
            prompt: vscode.l10n.t("Restores staged state and removes the stash after success."),
            placeHolder: "branch-name",
            validateInput: async (value) => {
                if (!isValidBranchName(value)) return vscode.l10n.t("Enter a valid branch name.");
                try {
                    const branches = await scopedGitOps.getBranches();
                    if (branches.some((branch) => !branch.isRemote && branch.name === value)) {
                        return vscode.l10n.t("A local branch named {branch} already exists.", {
                            branch: value,
                        });
                    }
                } catch (error) {
                    return vscode.l10n.t("Unable to inspect local branches: {message}", {
                        message: getErrorMessage(error),
                    });
                }
                return undefined;
            },
        });
        if (branchName === undefined) return undefined;
        if (!isValidBranchName(branchName)) {
            await vscode.window.showErrorMessage(vscode.l10n.t("Enter a valid branch name."));
            return undefined;
        }
        return { hash: picked.hash, action: "branch", reinstateIndex: true, branchName };
    }
    const indexChoice = await vscode.window.showQuickPick(
        [
            {
                label: vscode.l10n.t("Do Not Reinstate Index"),
                description: vscode.l10n.t("Restore changes without restoring staged state"),
                reinstate: false,
            },
            {
                label: vscode.l10n.t("Reinstate Index"),
                description: vscode.l10n.t("Restore the stash's staged state"),
                reinstate: true,
            },
        ],
        { title: vscode.l10n.t("Reinstate Index") },
    );
    return indexChoice
        ? { hash: picked.hash, action: action.action, reinstateIndex: indexChoice.reinstate }
        : undefined;
}

/** Applies the captured OID, optionally removes its verified selector, then reports Git and refresh outcomes separately. */
async function runSelectedUnstash(
    scopedGitOps: GitOps,
    repoRoot: string,
    selected: UnstashSelection,
    callbacks: UnstashCallbacks,
): Promise<void> {
    let result: "applied" | "removed" | "removalFailed" | "failed" = "applied";
    let failure = "";
    try {
        if (selected.branchName)
            await scopedGitOps.stashBranchByHash(selected.branchName, selected.hash);
        else await scopedGitOps.stashApplyByHash(selected.hash, selected.reinstateIndex);
    } catch (error) {
        result = "failed";
        failure = await describeUnstashFailure(error, scopedGitOps, repoRoot, selected, callbacks);
    }
    if (result === "applied" && (selected.action === "pop" || selected.branchName)) {
        try {
            const after = (await scopedGitOps.listStashesOrThrow()).filter(
                (stash) => stash.hash.toLowerCase() === selected.hash.toLowerCase(),
            );
            if (after.length !== 1)
                throw new Error(
                    vscode.l10n.t("The selected stash is no longer uniquely available."),
                );
            await scopedGitOps.stashDeleteIfHashMatches(after[0].index, selected.hash);
            result = "removed";
        } catch (error) {
            result = "removalFailed";
            failure = getErrorMessage(error);
        }
    }
    let refreshError: string | undefined;
    try {
        await callbacks.refresh(repoRoot);
    } catch (error) {
        refreshError = getErrorMessage(error);
    }
    if (result === "failed") {
        await vscode.window.showErrorMessage(failure);
    } else if (result === "removalFailed") {
        showTimedWarningMessage(
            vscode.l10n.t(
                "Stash applied, but the selected stash could not be safely removed: {message}",
                { message: failure },
            ),
        );
    } else if (refreshError === undefined) {
        showTimedInformationMessage(
            selected.branchName
                ? vscode.l10n.t("Stash applied on branch {branch} and removed.", {
                      branch: selected.branchName,
                  })
                : result === "removed"
                  ? vscode.l10n.t("Stash applied and removed.")
                  : vscode.l10n.t("Stash applied. The stash was kept."),
        );
    }
    if (refreshError !== undefined) {
        await vscode.window.showErrorMessage(
            result === "failed"
                ? vscode.l10n.t("Refreshing IntelliGit also failed: {message}", {
                      message: refreshError,
                  })
                : vscode.l10n.t(
                      "Changes were applied, but refreshing IntelliGit failed: {message}",
                      { message: refreshError },
                  ),
        );
    }
}

/** Reports the original Git failure and any captured-repository conflict state without implying removal. */
async function describeUnstashFailure(
    error: unknown,
    scopedGitOps: GitOps,
    repoRoot: string,
    selected: UnstashSelection,
    callbacks: UnstashCallbacks,
): Promise<string> {
    let failure = getErrorMessage(error);
    let hasConflicts = false;
    let inspectionError: string | undefined;
    try {
        hasConflicts = (await scopedGitOps.getConflictFilesDetailed()).length > 0;
    } catch (error) {
        inspectionError = getErrorMessage(error);
    }
    if (inspectionError !== undefined) {
        failure = vscode.l10n.t(
            "Unstash failed in {path}; the stash was retained: {message}. Unable to inspect conflicts: {inspection}",
            { path: repoRoot, message: failure, inspection: inspectionError },
        );
    } else if (hasConflicts) {
        failure = vscode.l10n.t(
            "Unstash encountered conflicts in {path}. The stash was retained: {message}",
            { path: repoRoot, message: failure },
        );
        try {
            await callbacks.openConflictSession(scopedGitOps, repoRoot);
        } catch (error) {
            failure = `${failure} ${vscode.l10n.t("Unable to open conflict view: {message}", {
                message: getErrorMessage(error),
            })}`;
        }
    } else {
        failure = vscode.l10n.t("Unstash failed in {path}; the stash was retained: {message}", {
            path: repoRoot,
            message: failure,
        });
    }
    return selected.branchName
        ? vscode.l10n.t("Branch or HEAD may have changed during failed unstash. {message}", {
              message: failure,
          })
        : failure;
}

/**
 * Canonicalizes a file's parent without following the leaf, preserving tracked symlink identity.
 * Missing-parent callers may walk ENOENT ancestors and append the missing lexical suffix; the
 * returned directory always exists so repository discovery can use it without creating folders.
 */
async function resolveCanonicalFileLocation(
    filePath: string,
    allowMissingParent = false,
): Promise<{ canonicalDirectory: string; canonicalFilePath: string }> {
    let existingDirectory = path.dirname(filePath);
    let canonicalDirectory: string;
    for (;;) {
        try {
            canonicalDirectory = await realpath(existingDirectory);
            break;
        } catch (error) {
            const parentDirectory = path.dirname(existingDirectory);
            if (
                !allowMissingParent ||
                (error as NodeJS.ErrnoException).code !== "ENOENT" ||
                parentDirectory === existingDirectory
            ) {
                throw error;
            }
            existingDirectory = parentDirectory;
        }
    }
    return {
        canonicalDirectory,
        canonicalFilePath: path.join(
            canonicalDirectory,
            path.relative(existingDirectory, filePath),
        ),
    };
}

/**
 * Resolves an explicit local-file command context, or the active editor only when context is absent.
 *
 * Repository discovery follows the canonical parent directory for linked worktrees and symlinked
 * parents, while `selectedUri` retains the original editor identity for dirty-buffer comparisons.
 * Malformed explicit contexts return `undefined`; repository and path validation failures reject.
 * Commit may opt into walking missing parents to the nearest existing ancestor, retaining their
 * lexical suffix beneath that ancestor's canonical path. Its caller must then validate an exact
 * tracked deletion; other commands continue to require the immediate parent to exist.
 */
export async function resolveFileCommandContext(
    ctx: unknown,
    gitOps: GitOps,
    options?: { allowMissingParent?: boolean },
): Promise<ResolvedFileCommandContext | undefined> {
    const selectedUri =
        ctx === undefined
            ? vscode.window.activeTextEditor?.document.uri
            : ctx instanceof vscode.Uri
              ? ctx
              : undefined;
    if (!selectedUri || selectedUri.scheme !== "file") return undefined;

    const { canonicalDirectory, canonicalFilePath } = await resolveCanonicalFileLocation(
        selectedUri.fsPath,
        options?.allowMissingParent,
    );
    const executor = new GitExecutor(canonicalDirectory);
    const output = await executor.run(["rev-parse", "--show-toplevel"]);
    const repoRoot = output.replace(/\r?\n$/, "");
    const relativePath = path.relative(repoRoot, canonicalFilePath);
    if (
        !repoRoot ||
        !relativePath ||
        relativePath === ".." ||
        relativePath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativePath)
    ) {
        throw new Error(
            vscode.l10n.t("Selected file is outside the current IntelliGit repository workspace."),
        );
    }

    return {
        selectedUri,
        canonicalFilePath,
        repoRoot,
        repoRelativePath: relativePath.split(path.sep).join("/"),
        gitOps: gitOps.deriveFor(repoRoot),
    };
}

/** Opens Manage Remotes with the clicked file's repository captured before panel interaction. */
export async function manageRemotesFileFromContext(
    ctx: unknown,
    gitOps: GitOps,
    extensionUri: vscode.Uri,
    refresh: (repoRoot: string) => Promise<void>,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Manage Remotes is only available for local files."),
            );
            return;
        }
        ManageRemotesPanel.open(extensionUri, resolved.gitOps, resolved.repoRoot, refresh);
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Manage Remotes failed: {message}", { message: getErrorMessage(error) }),
        );
    }
}

/**
 * Fetches remote refs for the repository that owns the selected local file.
 *
 * The selected path is used only to resolve repository ownership. A successful fetch returns the
 * canonical repository root so callers can avoid refreshing a different active repository.
 */
export async function fetchFile(ctx: unknown, gitOps: GitOps): Promise<string | undefined> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Fetch is only available for local files."),
            );
            return undefined;
        }
        await runWithNotificationProgress(vscode.l10n.t("Fetching..."), async () => {
            await resolved.gitOps.fetch();
        });
        await vscode.window.showInformationMessage(vscode.l10n.t("Fetched successfully."));
        return resolved.repoRoot;
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Fetch failed: {message}", { message: getErrorMessage(error) }),
        );
        return undefined;
    }
}

/**
 * Resolves the selected local file's repository and delegates Pull to the shared panel flow.
 *
 * The callback receives repository-scoped Git operations plus the canonical root so its caller can
 * refresh only the matching active graph. Resolution and callback failures are reported here.
 */
export async function pullFileRepositoryFromContext(
    ctx: unknown,
    gitOps: GitOps,
    changelists: Changelists,
    runPull: (scopedGitOps: GitOps, repoRoot: string) => Promise<void>,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Pull is only available for local files."),
            );
            return;
        }
        // Before Pull's own question about changed files, as for Update and Pull into.
        if (await rejectWhenChangelistOperationUnfinished(resolved.gitOps, changelists)) return;
        await runPull(resolved.gitOps, resolved.repoRoot);
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Pull failed: {message}", { message: getErrorMessage(error) }),
        );
    }
}

/**
 * Resolves the selected local file's repository and delegates Push to the shared panel flow.
 *
 * The callback receives repository-scoped Git operations plus the canonical root so its caller can
 * publish and refresh the selected repository without borrowing active-repository state.
 */
export async function pushFileRepositoryFromContext(
    ctx: unknown,
    gitOps: GitOps,
    runPush: (scopedGitOps: GitOps, repoRoot: string) => Promise<void>,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Push is only available for local files."),
            );
            return;
        }
        await runPush(resolved.gitOps, resolved.repoRoot);
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Push failed: {message}", { message: getErrorMessage(error) }),
        );
    }
}

/**
 * Finds unsaved editors through direct or canonical parent aliases without querying Git.
 * Commit opts into missing-parent resolution so deleted files keep their dirty-buffer identity;
 * other callers preserve the existing behavior for inaccessible parent directories.
 */
async function hasDirtyDocument(
    resolved: ResolvedFileCommandContext,
    allowMissingParent = false,
): Promise<boolean> {
    for (const document of vscode.workspace.textDocuments) {
        if (!document.isDirty) continue;
        if (document.uri.toString() === resolved.selectedUri.toString()) return true;
        if (document.uri.scheme !== "file") continue;
        try {
            const { canonicalFilePath } = await resolveCanonicalFileLocation(
                document.uri.fsPath,
                allowMissingParent,
            );
            if (canonicalFilePath === resolved.canonicalFilePath) return true;
        } catch {
            // An inaccessible alias cannot identify the selected file.
        }
    }
    return false;
}

/** Accepts filesystem files/symlinks or an exact tracked deletion, never a directory pathspec. */
async function isCommitFileTarget(resolved: ResolvedFileCommandContext): Promise<boolean> {
    try {
        const file = await lstat(resolved.canonicalFilePath);
        return file.isFile() || file.isSymbolicLink();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const status = await resolved.gitOps.getStatus({ withStats: false });
        return status.some(
            (file) => file.path === resolved.repoRelativePath && file.status === "D",
        );
    }
}

/** Accepts only an existing file or symlink node for the non-recursive Add to VCS action. */
async function isAddToVcsFileTarget(resolved: ResolvedFileCommandContext): Promise<boolean> {
    try {
        const file = await lstat(resolved.canonicalFilePath);
        return file.isFile() || file.isSymbolicLink();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
    }
}

/**
 * Resolves one native file context and delegates its repository-relative path to Add to VCS.
 *
 * Only an absent context may use the active editor. Existing directory and missing-file targets
 * are rejected before Git sees them. The callback reports refresh failures after successful Git
 * tracking; this wrapper then reports the exact selected path as successfully added.
 */
export async function addFileToVcsFromContext(
    ctx: unknown,
    gitOps: GitOps,
    runAdd: (scopedGitOps: GitOps, repoRoot: string, filePath: string) => Promise<void>,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved || !(await isAddToVcsFileTarget(resolved))) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Add to VCS is only available for local files."),
            );
            return;
        }
        await runAdd(resolved.gitOps, resolved.repoRoot, resolved.repoRelativePath);
        showTimedInformationMessage(
            vscode.l10n.t("Added {path} to VCS.", { path: resolved.repoRelativePath }),
        );
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Add to VCS failed: {message}", { message: getErrorMessage(error) }),
        );
    }
}

/**
 * Refuses Commit before staging for both classified operations and additional whole-index markers.
 * Specific operation messages are preserved; unreadable extra markers reject to the caller's
 * localized failure handler rather than being treated as an idle repository.
 */
async function rejectFileCommitWhenOperationInProgress(gitOps: GitOps): Promise<boolean> {
    if (await rejectWhenOperationInProgress(gitOps)) return true;
    if (!(await gitOps.hasWholeIndexOperationInProgress())) return false;
    await vscode.window.showErrorMessage(
        vscode.l10n.t("A Git operation is in progress — continue or abort it first."),
    );
    return true;
}

/**
 * Prompts for a saved local file commit in the repository that owns the selected URI.
 *
 * Explicit contexts never fall back to the editor. Dirty buffers and active Git operations are
 * refused before and after the prompt; cancellation and blank messages never reach the callback.
 * The callback must keep commits path-scoped and report refresh failures separately after success.
 */
export async function commitFileFromContext(
    ctx: unknown,
    gitOps: GitOps,
    changelists: Changelists,
    runCommit: (
        scopedGitOps: GitOps,
        repoRoot: string,
        filePath: string,
        message: string,
    ) => Promise<void>,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps, { allowMissingParent: true });
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Commit is only available for local files."),
            );
            return;
        }
        const selectedPath = resolved.repoRelativePath;
        if (!(await isCommitFileTarget(resolved))) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Commit is only available for local files."),
            );
            return;
        }
        if (await hasDirtyDocument(resolved, true)) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Save {path} before committing.", { path: selectedPath }),
            );
            return;
        }
        if (await rejectFileCommitWhenOperationInProgress(resolved.gitOps)) return;
        const message = await vscode.window.showInputBox({
            title: vscode.l10n.t("Commit File: {path}", { path: selectedPath }),
            prompt: vscode.l10n.t("Press Enter to commit only {path}. Escape to cancel.", {
                path: selectedPath,
            }),
            placeHolder: vscode.l10n.t("Enter a commit message."),
            validateInput: (value) =>
                value.trim() ? undefined : vscode.l10n.t("Enter a commit message."),
        });
        if (!message?.trim()) return;
        if (!(await isCommitFileTarget(resolved))) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Commit is only available for local files."),
            );
            return;
        }
        if (await hasDirtyDocument(resolved, true)) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Save {path} before committing.", { path: selectedPath }),
            );
            return;
        }
        if (await rejectFileCommitWhenOperationInProgress(resolved.gitOps)) return;
        if (await rejectWhenChangelistOperationUnfinished(resolved.gitOps, changelists)) return;
        await runCommit(resolved.gitOps, resolved.repoRoot, selectedPath, message);
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Commit failed: {message}", { message: getErrorMessage(error) }),
        );
    }
}

/**
 * Rolls back one clicked local file, or the active editor when no explicit context was supplied.
 *
 * Dirty editor buffers are rejected because Git cannot restore their in-memory text. The selected
 * path must exist in `HEAD` before confirmation so untracked and staged-new files never reach the
 * cleanup branches of `rollbackFiles`.
 */
export async function rollbackFile(ctx: unknown, gitOps: GitOps): Promise<void> {
    let selectedPath: string | undefined;
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Rollback is only available for local files."),
            );
            return;
        }
        selectedPath = resolved.repoRelativePath;
        if (await hasDirtyDocument(resolved)) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Save or discard unsaved changes to {path} before rolling it back.", {
                    path: selectedPath,
                }),
            );
            return;
        }
        if (!(await resolved.gitOps.hasFileAtHead(selectedPath))) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Cannot roll back {path} because it does not exist in HEAD.", {
                    path: selectedPath,
                }),
            );
            return;
        }

        const rollbackAction = vscode.l10n.t("Rollback");
        const confirmation = await vscode.window.showWarningMessage(
            vscode.l10n.t("Rollback {path}?", { path: selectedPath }),
            { modal: true },
            rollbackAction,
        );
        if (confirmation !== rollbackAction) return;

        await resolved.gitOps.rollbackFiles([selectedPath]);
        await vscode.window.showInformationMessage(
            vscode.l10n.t("Rolled back {path}.", { path: selectedPath }),
        );
    } catch (error) {
        const message = getErrorMessage(error);
        await vscode.window.showErrorMessage(
            selectedPath
                ? vscode.l10n.t("Rollback failed for {path}: {message}", {
                      path: selectedPath,
                      message,
                  })
                : vscode.l10n.t("Rollback failed: {message}", { message }),
        );
    }
}

/**
 * Compares the explicitly selected local file, or the active editor when no context was supplied,
 * using Git services scoped to the repository that owns that file.
 *
 * Explicit malformed and non-file contexts fail closed instead of borrowing the active editor.
 * The selected URI is captured before repository discovery so an editor change during Git lookup
 * cannot redirect the action. Discovery failures are reported without switching the active graph.
 */
export async function compareFileWithRevision(ctx: unknown, gitOps: GitOps): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Compare with Revision is only available for local files."),
            );
            return;
        }
        await compareEditorFileWithRevision(
            resolved.selectedUri,
            resolved.repoRoot,
            resolved.gitOps,
            resolved.repoRelativePath,
        );
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Compare with revision failed: {message}", {
                message: getErrorMessage(error),
            }),
        );
    }
}

/**
 * Compares the selected local file with a branch or tag from the repository that owns that file.
 *
 * The original URI remains the working-tree editor identity, while Git reads use the canonical
 * repository root and validated relative path. Invalid explicit contexts fail closed, and discovery
 * or comparison failures are reported without switching the active IntelliGit repository.
 */
export async function compareFileWithBranchOrTag(ctx: unknown, gitOps: GitOps): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Compare with Branch or Tag is only available for local files."),
            );
            return;
        }
        await compareEditorFileWithBranch(
            resolved.selectedUri,
            resolved.repoRoot,
            resolved.gitOps,
            resolved.repoRelativePath,
        );
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Compare with branch or tag failed: {message}", {
                message: getErrorMessage(error),
            }),
        );
    }
}

/**
 * Opens `HEAD` against the selected file's current working document in its owning repository.
 *
 * The original URI is preserved for dirty-buffer and symlink identity, while Git reads use the
 * canonical repository root and validated relative path. Explicit malformed contexts fail closed;
 * only an absent context may fall back to the active editor.
 */
export async function showFileDiff(ctx: unknown, gitOps: GitOps): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Show Diff is only available for local files."),
            );
            return;
        }
        await showEditorFileDiff(
            resolved.selectedUri,
            resolved.repoRoot,
            resolved.gitOps,
            resolved.repoRelativePath,
        );
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Show Diff failed: {message}", {
                message: getErrorMessage(error),
            }),
        );
    }
}

/**
 * Opens the selected file's immutable `HEAD` content in a readonly virtual document.
 *
 * Git reads use the canonical repository-relative path and the `GitOps` instance derived for the
 * file's owning repository. Explicit malformed contexts fail closed; only an absent context may
 * fall back to the active editor. Read or repository failures are reported without opening a
 * working-tree document.
 */
export async function showCurrentRevision(ctx: unknown, gitOps: GitOps): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Show Current Revision is only available for local files."),
            );
            return;
        }
        const content = await resolved.gitOps.getFileContentAtRef(
            resolved.repoRelativePath,
            "HEAD",
        );
        const uri = createReadonlyDiffUri(resolved.repoRelativePath, content, "HEAD");
        await vscode.window.showTextDocument(uri);
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Show Current Revision failed: {message}", {
                message: getErrorMessage(error),
            }),
        );
    }
}

/**
 * Toggles line-start Git blame annotations in the selected file's native source editor.
 *
 * Repository ownership is captured before opening the editor; the activation-owned service
 * keeps unsaved text, split editors, and subsequent repository changes aligned with each line.
 */
export async function annotateWithGitBlame(
    ctx: unknown,
    gitOps: GitOps,
    context: vscode.ExtensionContext,
): Promise<void> {
    try {
        const resolved = await resolveFileCommandContext(ctx, gitOps);
        if (!resolved) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Annotate with Git Blame is only available for local files."),
            );
            return;
        }

        await getFileBlameAnnotations(context).toggle(resolved);
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Annotate with Git Blame failed: {message}", {
                message: getErrorMessage(error),
            }),
        );
    }
}
