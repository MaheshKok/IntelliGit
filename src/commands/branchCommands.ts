// Branch action command handlers extracted from extension.ts.
// Each handler corresponds to a right-click action on a branch
// in the branch column: checkout, rebase, merge, push, delete, etc.

import path from "node:path";
import * as vscode from "vscode";
import { runMergeCommand } from "./mergeCommand";
import { runCheckoutAndUpdate, runPullIntoCurrent, type BranchSyncDeps } from "./branchSyncActions";
import { currentBranchRefusal, rejectWhenCurrentBranchChanged } from "./seenCurrentBranch";
import { GitExecutor } from "../git/executor";
import { GitOps, UpstreamPushDeclinedError } from "../git/operations";
import { branchRevision } from "../git/branchRefs";
import { readBranchMappingConfig, type BranchMappingConfig } from "../git/serverBranchMapping";
import type { Branch } from "../types";
import type { CreateWorktreeOptions } from "../services/worktreeService";
import { detach } from "../utils/detach";
import { getErrorMessage, isBranchNotFullyMergedError } from "../utils/errors";
import {
    runWithNotificationProgress,
    showTimedWarningMessage,
    showTimedInformationMessage,
} from "../utils/notifications";
import {
    checkedOutMessage,
    checkoutBranch,
    deleteOnServer,
    getCheckedOutBranchName,
    getLocalNameFromRemote,
    getLocalBranchMergeStatusForDelete,
    isValidBranchName,
    promptRebaseAfterPushRejection,
    resolveRemoteName,
    resolveServerBranch,
    resolveTrackedRemoteBranch,
    resolveTrackedServerBranch,
    showDeletedBranchActions,
    unclearTrackingRefusal,
} from "../services/gitHelpers";
import { assertValidBranchName, assertValidRemoteName } from "../utils/gitRefs";
import { pullFromPanel } from "../views/commitPanelActions";
import type { ChangelistStore } from "../changes/changelistStore";
import { rejectWhenChangelistOperationUnfinished } from "./operationFence";

/**
 * Runtime services captured by branch context-menu command handlers.
 *
 * Registrations capture services and branch snapshots before an operation fence or prompt,
 * so consent, publishing and conflict callbacks cannot follow a later repository selection.
 */
export interface BranchCommandDeps {
    executor: GitExecutor;
    gitOps: GitOps;
    getCurrentBranchName: () => string | undefined;
    getCurrentBranches: () => Branch[];
    createWorktree: (opts: CreateWorktreeOptions) => Promise<void>;
    openConflictSession: (labels?: {
        sourceBranch?: string;
        targetBranch?: string;
    }) => Promise<void>;
    refreshConflictUi: () => Promise<void>;
    /** Refreshes the repository captured for an Update command, even after a selection change. */
    refreshRepository?: () => Promise<void>;
    /** Publishes the branch in the repository captured by the originating host. */
    publishBranch?: () => Promise<void>;
    /** Opens the branch ↔ working-tree comparison in the captured repository. */
    showDiffWithWorkingTree: (branch: Branch) => Promise<void>;
    /** Commands that move the current branch wait while an operation into a list is unfinished. */
    changelists: ChangelistStore;
    /**
     * Runs a follow-up that changes the repository, such as one a notice offers, in the repository's
     * branch-click queue when the user picks it. Absent, it runs at once.
     */
    inClickOrder?: (run: () => Promise<void>) => Promise<void>;
}

type InClickOrder = NonNullable<BranchCommandDeps["inClickOrder"]>;

/**
 * VS Code command contribution paired with the branch tree item payload it expects.
 *
 * `id` must stay in sync with package command contributions and activation registration. Handlers
 * tolerate missing branch payloads because VS Code can invoke commands from palettes or stale menus.
 */
export interface BranchCommandEntry {
    id: string;
    /**
     * `seenCurrentBranch` is the current branch the branch menu showed, empty for a detached HEAD.
     * Merge, Rebase and Pull into refuse once another branch is checked out; other callers send none.
     */
    handler: (item: { branch?: Branch; seenCurrentBranch?: string }) => Promise<void>;
}

/** Builds safe prompt defaults from a branch name without letting remote prefixes leak into folder names. */
function getWorktreeDefaults(
    branch: Branch,
    forceNewBranch: boolean,
): { folder: string; branch: string } {
    const baseBranch = branch.isRemote ? getLocalNameFromRemote(branch.name) : branch.name;
    const defaultBranch = forceNewBranch ? `${baseBranch}-worktree` : baseBranch;
    return { folder: defaultBranch.replace(/^.*\//, "") || "worktree", branch: defaultBranch };
}

/** Accepts only one folder segment so the picker controls the parent directory boundary. */
function isPlainFolderName(value: string): boolean {
    return (
        value.trim().length > 0 &&
        !path.isAbsolute(value) &&
        !value.includes("/") &&
        !value.includes("\\")
    );
}

/** Collects a user-confirmed worktree target and leaves path/branch validation to the service layer. */
async function promptCreateWorktreeOptions(
    branch: Branch,
    forceNewBranch = false,
): Promise<CreateWorktreeOptions | undefined> {
    const parent = await vscode.window.showOpenDialog({
        title: vscode.l10n.t("Select Worktree Parent Folder"),
        openLabel: vscode.l10n.t("Create Worktree"),
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
    });
    const parentFolder = parent?.[0]?.fsPath;
    if (!parentFolder) return undefined;

    const defaults = getWorktreeDefaults(branch, forceNewBranch);
    const folderName = await vscode.window.showInputBox({
        prompt: vscode.l10n.t("Worktree folder name"),
        value: defaults.folder,
    });
    if (!folderName) return undefined;
    if (!isPlainFolderName(folderName)) {
        vscode.window.showErrorMessage(vscode.l10n.t("Invalid worktree folder name."));
        return undefined;
    }

    const branchName = await vscode.window.showInputBox({
        prompt: vscode.l10n.t("Branch name for worktree"),
        value: defaults.branch,
    });
    if (!branchName) return undefined;

    const selectedBranchName = branch.isRemote ? getLocalNameFromRemote(branch.name) : branch.name;
    return {
        path: path.join(parentFolder, folderName),
        branch,
        ...(branchName === selectedBranchName ? {} : { newBranch: branchName }),
    };
}

/** Prompts for the target VS Code window before opening an existing worktree folder. */
export async function promptAndOpenWorktree(
    branchName: string,
    worktreePath: string,
): Promise<void> {
    const picked = await vscode.window.showQuickPick(
        [
            {
                label: vscode.l10n.t("Open in Current Window"),
                description: vscode.l10n.t("Reuse this VS Code window"),
                forceNewWindow: false,
            },
            {
                label: vscode.l10n.t("Open in New Window"),
                description: vscode.l10n.t("Keep this VS Code window open"),
                forceNewWindow: true,
            },
        ],
        {
            placeHolder: vscode.l10n.t("Open worktree for {branch}", { branch: branchName }),
        },
    );
    if (!picked) return;

    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(worktreePath), {
        forceNewWindow: picked.forceNewWindow,
        forceReuseWindow: !picked.forceNewWindow,
    });
}

/**
 * Normalizes Git update failures before they are shown in VS Code error notifications.
 *
 * Fast-forward divergence is rewritten to the actionable IntelliGit message; other Git stderr is
 * compacted so fetch progress and hints do not overwhelm the branch action error toast.
 */
function formatUpdateFailureMessage(error: unknown): string {
    const raw = getErrorMessage(error);
    if (isFastForwardDivergenceMessage(raw)) {
        return vscode.l10n.t(
            "The local and remote branches have diverged. Merge or rebase the tracked remote branch, then try again.",
        );
    }
    return compactGitErrorMessage(raw);
}

/** Detects Git's fast-forward refusal variants so update errors get a targeted user message. */
function isFastForwardDivergenceMessage(message: string): boolean {
    const lower = message.toLowerCase();
    return (
        lower.includes("diverging branches") ||
        lower.includes("not possible to fast-forward") ||
        lower.includes("non-fast-forward")
    );
}

/** Removes noisy Git hint/banner lines while preserving the actionable failure text. */
function compactGitErrorMessage(message: string): string {
    const compact = message
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => {
            if (!line) return false;
            if (line.startsWith("hint:")) return false;
            if (line.startsWith("From ")) return false;
            if (/^\*\s+branch\s+.+->\s+FETCH_HEAD$/i.test(line)) return false;
            return true;
        })
        .map((line) => line.replace(/^(fatal|error):\s*/i, ""))
        .join(" ")
        .trim();
    return compact || message.trim();
}

/**
 * Validates a branch ref before a handler passes it to Git and reports failures through VS Code UI.
 *
 * Returning `false` is the handler contract: invalid context-menu data should cancel the action
 * without throwing past command registration.
 */
function validateBranchArg(name: string, label: string = "branch name"): boolean {
    try {
        assertValidBranchName(name, label);
        return true;
    } catch (err) {
        vscode.window.showErrorMessage(getErrorMessage(err));
        return false;
    }
}

/**
 * Validates a remote/branch pair that will be interpolated into fetch, push, or delete arguments.
 *
 * Validation failures are shown to the user and converted to `false` so branch commands can stop
 * before mutating remotes or local refs.
 */
function validateTrackedRemote(tracked: { remote: string; remoteBranch: string }): boolean {
    try {
        assertValidRemoteName(tracked.remote);
        assertValidBranchName(tracked.remoteBranch, "remote branch name");
        return true;
    } catch (err) {
        vscode.window.showErrorMessage(getErrorMessage(err));
        return false;
    }
}

/** Whether `branch` is on HEAD's commit, so a new branch there leaves HEAD's commit alone. */
async function pointsAtHead(executor: GitExecutor, branch: Branch): Promise<boolean> {
    const tip = (
        await executor.run(["rev-parse", "--verify", `${branchRevision(branch)}^{commit}`])
    ).trim();
    // An unborn HEAD is on no commit; the changelist check then decides.
    const head = await executor.run(["rev-parse", "--verify", "HEAD"]).catch(() => undefined);
    return tip === head?.trim();
}

/**
 * Extracts the trusted branch list from the bulk-delete command payload.
 *
 * The command is callable from webviews, tests, and command palette plumbing, so it treats
 * the payload as untrusted until the array shape, branch names, and current-branch invariants
 * are checked by the command handler.
 */
function assertBranchListPayload(payload: unknown): Branch[] {
    const rawBranches = Array.isArray(payload)
        ? payload
        : ((payload as { branches?: unknown; branchNames?: unknown } | undefined)?.branches ??
          (payload as { branchNames?: unknown } | undefined)?.branchNames);
    if (!Array.isArray(rawBranches)) return [];
    return rawBranches
        .map((branch): Branch | undefined => {
            if (typeof branch === "string") {
                return {
                    name: branch,
                    hash: "",
                    isRemote: false,
                    isCurrent: false,
                    ahead: 0,
                    behind: 0,
                };
            }
            if (!branch || typeof branch !== "object") return undefined;
            return typeof (branch as Branch).name === "string" ? (branch as Branch) : undefined;
        })
        .filter((branch): branch is Branch => Boolean(branch));
}

/**
 * Removes duplicate branch rows while preserving the user's selection order. A local and a
 * remote branch that share a name are different branches.
 */
function uniqueBranches(branches: Branch[]): Branch[] {
    const seen = new Set<string>();
    const unique: Branch[] = [];
    for (const branch of branches) {
        const key = `${branch.isRemote}:${branch.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(branch);
    }
    return unique;
}

/**
 * Checks merge safety for every local branch before bulk deletion mutates refs.
 *
 * Git's `branch -d` also enforces this, but preflighting the whole selection avoids deleting
 * earlier branches before discovering a later branch is unmerged.
 */
async function assertBulkBranchesMerged(
    executor: GitExecutor,
    branches: Branch[],
): Promise<string[]> {
    const localBranches = branches.filter((branch) => !branch.isRemote);
    const results = await Promise.all(
        localBranches.map(async (branch) => {
            try {
                await executor.run(["merge-base", "--is-ancestor", branchRevision(branch), "HEAD"]);
                return null;
            } catch {
                return branch.name;
            }
        }),
    );
    return results.filter((name): name is string => name !== null);
}

/**
 * The most branches one question can name. The native macOS window does not scroll: 20 names of 70
 * characters make it 774 points high, which just fits a screen of 800.
 */
const MAX_BULK_DELETE_BRANCHES = 20;

/** A branch on a server: the remote and the branch's name there. */
type ServerBranch = { remote: string; remoteBranch: string };

/**
 * Names the branch on the server that each remote row stands for, before anything is asked, so the
 * question can name it and exactly that branch is deleted. Throws why for the first row that
 * stands for no single branch.
 */
function resolveDeleteTargets(
    branches: Branch[],
    config: BranchMappingConfig,
): Map<Branch, ServerBranch> {
    const targets = new Map<Branch, ServerBranch>();
    for (const branch of branches.filter((candidate) => candidate.isRemote)) {
        const target = resolveServerBranch(branch.name, config);
        if (target.kind === "refused") throw new Error(target.message);
        targets.set(branch, target);
    }
    return targets;
}

/** Whether the server calls a remote row's branch something other than the row's name says. */
function isRenamedOnServer(
    branch: Branch,
    target: ServerBranch | undefined,
): target is ServerBranch {
    return target !== undefined && `${target.remote}/${target.remoteBranch}` !== branch.name;
}

/** Asks to delete one branch, naming the branch on the server when a fetch setting renames it. */
function deleteBranchQuestion(branch: Branch, target: ServerBranch | undefined): string {
    if (!isRenamedOnServer(branch, target)) {
        return vscode.l10n.t("Delete branch {branch}?", { branch: branch.name });
    }
    return vscode.l10n.t("Delete branch {branch}? On {remote} this is the branch {remoteBranch}.", {
        branch: branch.name,
        remote: target.remote,
        remoteBranch: target.remoteBranch,
    });
}

/** Asks once before a bulk deletion, with the name of every branch it would delete. */
async function confirmBulkBranchDelete(
    branches: Branch[],
    targets: Map<Branch, ServerBranch>,
): Promise<boolean> {
    const names = branches.map((branch) => {
        const target = targets.get(branch);
        if (!isRenamedOnServer(branch, target)) return branch.name;
        return vscode.l10n.t("{branch} (on {remote}: {remoteBranch})", {
            branch: branch.name,
            remote: target.remote,
            remoteBranch: target.remoteBranch,
        });
    });
    const deleteLabel = vscode.l10n.t("Delete");
    const single = branches.length === 1;
    const confirmed = await vscode.window.showWarningMessage(
        single
            ? deleteBranchQuestion(branches[0], targets.get(branches[0]))
            : vscode.l10n.t("Delete these branches?"),
        { modal: true, detail: single ? undefined : names.join("\n") },
        deleteLabel,
    );
    return confirmed === deleteLabel;
}

/**
 * Deletes a local branch and returns the commit it had then, read under the same lock, so Restore
 * does not bring back an older one. Empty when that commit could not be read.
 */
async function deleteLocalRef(
    executor: GitExecutor,
    name: string,
    forceDelete: boolean,
): Promise<string> {
    return executor.runWithinMutationGate(async (run) => {
        // The delete still runs when this fails, so that Git's own words about it are shown.
        const hash = await run(["rev-parse", "--verify", `refs/heads/${name}`]).catch(() => "");
        await run(["branch", forceDelete ? "-D" : "-d", name]);
        return hash.trim();
    });
}

/**
 * Deletes either a local branch ref or, for a remote row, the server branch the question named,
 * without mixing the two paths. Returns the commit a local branch had.
 */
async function deleteBranchRef(
    executor: GitExecutor,
    branch: Branch,
    target: ServerBranch | undefined,
): Promise<string> {
    if (!branch.isRemote) return deleteLocalRef(executor, branch.name, false);
    if (!target) {
        throw new Error(
            vscode.l10n.t("unable to determine remote target for '{branch}'", {
                branch: branch.name,
            }),
        );
    }
    await deleteOnServer(executor, target, branch.seenHash);
    return "";
}

type BranchDeleteConfirmation = {
    forceDelete: boolean;
    deleteAnywayLabel: string;
};

/**
 * Performs single-branch safety checks and requests the exact delete confirmation required by Git state.
 *
 * A missing result means a payload, worktree, merge-safety, or user-cancellation guard stopped the command.
 */
async function confirmSingleBranchDelete(
    branch: Branch,
    executor: GitExecutor,
    getCurrentBranches: () => Branch[],
    target: ServerBranch | undefined,
): Promise<BranchDeleteConfirmation | undefined> {
    const name = branch.name;
    if (!name) return undefined;

    const isRemote = !!branch.isRemote;
    if (!isRemote && !validateBranchArg(name)) return undefined;

    const isCheckedOutInAnotherWorktree =
        !isRemote && branch.isCheckedOutInWorktree && !branch.isCurrentWorktree;
    const checkedOutBranch = isRemote
        ? null
        : await getCheckedOutBranchName(executor, getCurrentBranches());
    if (
        !isRemote &&
        (isCheckedOutInAnotherWorktree || (checkedOutBranch !== null && checkedOutBranch === name))
    ) {
        await vscode.window.showWarningMessage(
            vscode.l10n.t(
                "Cannot delete '{branch}' because it is currently checked out. Switch to another branch and try again.",
                { branch: name },
            ),
            { modal: true },
            vscode.l10n.t("OK"),
        );
        return undefined;
    }

    const deleteLabel = vscode.l10n.t("Delete");
    const deleteAnywayLabel = vscode.l10n.t("Delete Anyway");
    let confirmLabel = deleteLabel;
    let confirmMessage = deleteBranchQuestion(branch, target);
    if (!isRemote) {
        const mergeStatus = await getLocalBranchMergeStatusForDelete(
            name,
            checkedOutBranch,
            executor,
        );
        if (!mergeStatus.merged) {
            confirmLabel = deleteAnywayLabel;
            confirmMessage =
                mergeStatus.target === "HEAD"
                    ? vscode.l10n.t(
                          "Branch {branch} has unmerged commits relative to the current branch. Delete anyway? This may permanently lose commits not reachable from the current branch.",
                          { branch: name },
                      )
                    : vscode.l10n.t(
                          "Branch {branch} has unmerged commits relative to '{target}'. Delete anyway? This may permanently lose commits not reachable from '{target}'.",
                          { branch: name, target: mergeStatus.target },
                      );
        }
    }

    const confirmed = await vscode.window.showWarningMessage(
        confirmMessage,
        { modal: true },
        confirmLabel,
    );
    if (confirmed !== confirmLabel) return undefined;

    return {
        forceDelete: confirmLabel === deleteAnywayLabel,
        deleteAnywayLabel,
    };
}

/**
 * Names the server branch a remote row is deleted from before the question is asked; on a refusal
 * or a failed read it says why and gives nothing.
 */
async function readDeleteTarget(
    branch: Branch,
    executor: GitExecutor,
): Promise<ServerBranch | undefined> {
    try {
        return resolveDeleteTargets([branch], await readBranchMappingConfig(executor)).get(branch);
    } catch (error) {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Delete failed: {message}", { message: getErrorMessage(error) }),
        );
        return undefined;
    }
}

/** Deletes the confirmed server branch through Git progress UI and refreshes branch state afterward. */
async function deleteRemoteBranch(
    branch: Branch,
    target: ServerBranch,
    executor: GitExecutor,
    refresh: () => Promise<void>,
): Promise<void> {
    await runWithNotificationProgress(
        vscode.l10n.t("Deleting remote branch {remote}/{remoteBranch}...", {
            remote: target.remote,
            remoteBranch: target.remoteBranch,
        }),
        async () => {
            await deleteOnServer(executor, target, branch.seenHash);
        },
    );
    showTimedInformationMessage(
        vscode.l10n.t("Deleted {remote}/{remoteBranch}", {
            remote: target.remote,
            remoteBranch: target.remoteBranch,
        }),
    );
    await refresh();
}

/**
 * Deletes a local branch, then refreshes before offering post-delete restore or remote actions.
 * Returns "unmerged" when Git refuses a plain delete of an unmerged branch.
 */
async function deleteLocalBranch(
    branch: Branch,
    executor: GitExecutor,
    getCurrentBranches: () => Branch[],
    forceDelete: boolean,
    refresh: () => Promise<void>,
    inClickOrder: InClickOrder,
): Promise<"unmerged" | undefined> {
    // Git deletes a branch's tracking settings with it, and Delete Tracked Branch needs them, so they
    // are read first. Delete must complete before refresh/actions observe the new branch state.
    const config = await readBranchMappingConfig(executor);
    let hash: string;
    try {
        // react-doctor-disable-next-line react-doctor/async-parallel, react-doctor/server-sequential-independent-await
        hash = await deleteLocalRef(executor, branch.name, forceDelete);
    } catch (error) {
        // Only Git's own refusal: the refresh below can fail with any text.
        if (!forceDelete && isBranchNotFullyMergedError(error)) return "unmerged";
        throw error;
    }
    await refresh();
    offerDeletedBranchActions(
        { ...branch, hash },
        getCurrentBranches,
        executor,
        config,
        refresh,
        inClickOrder,
    );
    return undefined;
}

/**
 * Shows the "Deleted" offer without waiting for it: it can stay in the notification center forever,
 * and the delete runs in the repository's branch-click queue, which it would hold (#548). What the
 * user picks from it takes its own turn in that queue.
 */
function offerDeletedBranchActions(
    branch: Branch,
    getCurrentBranches: () => Branch[],
    executor: GitExecutor,
    config: BranchMappingConfig,
    refresh: () => Promise<void>,
    inClickOrder: InClickOrder,
): void {
    detach(
        showDeletedBranchActions(
            branch,
            getCurrentBranches,
            executor,
            config,
            refresh,
            inClickOrder,
        ),
        (error) =>
            vscode.window.showErrorMessage(
                vscode.l10n.t("Delete tracked branch failed: {message}", {
                    message: getErrorMessage(error),
                }),
            ),
    );
}

/** Offers the force-delete fallback only for Git's unmerged-branch failure and handles its final error. */
async function handleUnmergedBranchDelete(
    branch: Branch,
    executor: GitExecutor,
    getCurrentBranches: () => Branch[],
    deleteAnywayLabel: string,
    refresh: () => Promise<void>,
    inClickOrder: InClickOrder,
): Promise<void> {
    const forceConfirm = await vscode.window.showWarningMessage(
        vscode.l10n.t(
            "Branch '{branch}' has unmerged commits. Do you still want to delete it? This may permanently lose commits not reachable from the current branch.",
            { branch: branch.name },
        ),
        { modal: true },
        deleteAnywayLabel,
    );
    if (forceConfirm !== deleteAnywayLabel) return;

    try {
        await deleteLocalBranch(branch, executor, getCurrentBranches, true, refresh, inClickOrder);
    } catch (forceErr) {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Delete failed: {message}", { message: getErrorMessage(forceErr) }),
        );
    }
}

/** Coordinates one branch deletion while keeping confirmation and execution paths independently testable. */
async function deleteSingleBranch(
    branch: Branch,
    executor: GitExecutor,
    getCurrentBranches: () => Branch[],
    refresh: () => Promise<void>,
    inClickOrder: InClickOrder,
): Promise<void> {
    if (!branch.name) return;
    const target = branch.isRemote ? await readDeleteTarget(branch, executor) : undefined;
    if (branch.isRemote && !target) return;
    const confirmation = await confirmSingleBranchDelete(
        branch,
        executor,
        getCurrentBranches,
        target,
    );
    if (!confirmation) return;

    let outcome: "unmerged" | undefined;
    try {
        if (target) {
            await deleteRemoteBranch(branch, target, executor, refresh);
            return;
        }
        outcome = await deleteLocalBranch(
            branch,
            executor,
            getCurrentBranches,
            confirmation.forceDelete,
            refresh,
            inClickOrder,
        );
    } catch (err) {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Delete failed: {message}", { message: getErrorMessage(err) }),
        );
        return;
    }
    if (outcome === "unmerged") {
        await handleUnmergedBranchDelete(
            branch,
            executor,
            getCurrentBranches,
            confirmation.deleteAnywayLabel,
            refresh,
            inClickOrder,
        );
    }
}

/**
 * Creates the branch tree command handlers registered by repository activation.
 *
 * The returned entries wire `intelligit.checkout`, `intelligit.newBranchFrom`,
 * `intelligit.checkoutAndRebase`, `intelligit.checkoutAndUpdate`,
 * `intelligit.pullIntoCurrentWithRebase`, `intelligit.pullIntoCurrentWithMerge`,
 * `intelligit.rebaseCurrentOnto`,
 * `intelligit.mergeIntoCurrent`, `intelligit.updateBranch`, `intelligit.pushBranch`,
 * `intelligit.renameBranch`, `intelligit.deleteBranch`, and the read-only
 * `intelligit.showDiffWithWorkingTree`. Handlers require a branch payload from the branch view and
 * otherwise no-op.
 *
 * Successful branch mutations refresh IntelliGit views through `intelligit.refresh`. Git failures
 * are caught and shown as VS Code messages; merge/update conflicts open the Conflicts session and
 * refresh conflict UI instead of surfacing the raw merge error. The handlers can modify checked-out
 * branch state, local branch refs, remote refs, and working tree/index state for checkout, merge,
 * rebase, update, push, rename, and delete actions.
 */
export function createBranchCommands(deps: BranchCommandDeps): BranchCommandEntry[] {
    const {
        executor,
        gitOps,
        getCurrentBranchName,
        getCurrentBranches,
        createWorktree,
        openConflictSession,
        refreshConflictUi,
    } = deps;
    const refreshRepository = async (): Promise<void> => {
        if (deps.refreshRepository) await deps.refreshRepository();
        else await vscode.commands.executeCommand("intelligit.refresh");
    };
    const changelistOperationUnfinished = (): Promise<boolean> =>
        rejectWhenChangelistOperationUnfinished(gitOps, deps.changelists);
    const inClickOrder: InClickOrder = deps.inClickOrder ?? ((run) => run());

    const syncDeps: BranchSyncDeps = {
        inClickOrder,
        executor,
        gitOps,
        getCurrentBranchName,
        getCurrentBranches,
        openConflictSession,
        refreshConflictUi,
        refreshRepository,
        openWorktree: promptAndOpenWorktree,
        changelistOperationUnfinished,
    };

    /** Runs the prompt/service flow for branch-originated worktree creation commands. */
    const runCreateWorktree = async (branch: Branch, forceNewBranch = false): Promise<void> => {
        const opts = await promptCreateWorktreeOptions(branch, forceNewBranch);
        if (!opts) return;
        try {
            await createWorktree(opts);
            showTimedInformationMessage(
                vscode.l10n.t("Created worktree at {path}", { path: opts.path }),
            );
            await refreshRepository();
        } catch (err) {
            vscode.window.showErrorMessage(
                vscode.l10n.t("Create worktree failed: {message}", {
                    message: getErrorMessage(err),
                }),
            );
        }
    };

    return [
        {
            id: "intelligit.openWorktree",
            handler: async (item) => {
                const branch = item.branch;
                if (!branch?.worktreePath) return;
                await promptAndOpenWorktree(branch.name, branch.worktreePath);
            },
        },
        {
            id: "intelligit.createWorktreeFromBranch",
            handler: async (item) => {
                if (!item.branch) return;
                await runCreateWorktree(item.branch);
            },
        },
        {
            id: "intelligit.worktree.create",
            handler: async () => {
                const currentBranchName = getCurrentBranchName();
                const branch = getCurrentBranches().find(
                    (candidate) => candidate.name === currentBranchName,
                );
                if (!branch) {
                    vscode.window.showErrorMessage(vscode.l10n.t("No current branch found."));
                    return;
                }
                await runCreateWorktree(branch, true);
            },
        },
        {
            id: "intelligit.checkout",
            handler: async (item) => {
                const branch = item.branch;
                if (!branch) return;
                try {
                    if (await changelistOperationUnfinished()) return;
                    const result = await checkoutBranch(branch, getCurrentBranches(), executor);
                    if (result.kind === "openWorktree") {
                        await promptAndOpenWorktree(result.branch, result.path);
                        return;
                    }
                    showTimedInformationMessage(checkedOutMessage(result));
                    await refreshRepository();
                } catch (err) {
                    const msg = getErrorMessage(err);
                    vscode.window.showErrorMessage(
                        vscode.l10n.t("Checkout failed: {message}", { message: msg }),
                    );
                }
            },
        },
        {
            id: "intelligit.newBranchFrom",
            handler: async (item) => {
                const branch = item.branch;
                const base = branch?.name;
                if (!branch || !base) return;
                if (!validateBranchArg(base, "base branch name")) return;
                const newName = await vscode.window.showInputBox({
                    prompt: vscode.l10n.t("New branch from {branch}", { branch: base }),
                    placeHolder: "branch-name",
                });
                if (!newName) return;
                if (!isValidBranchName(newName)) {
                    vscode.window.showErrorMessage(
                        vscode.l10n.t(
                            "Invalid branch name '{branch}'. Names must contain only alphanumeric characters, dots, dashes, underscores, or slashes, and must not start with a dash.",
                            { branch: newName },
                        ),
                    );
                    return;
                }
                try {
                    if (
                        !(await pointsAtHead(executor, branch)) &&
                        (await changelistOperationUnfinished())
                    )
                        return;
                    await executor.run(["checkout", "-b", newName, branchRevision(branch)]);
                    showTimedInformationMessage(
                        vscode.l10n.t("Created and checked out {branch}", { branch: newName }),
                    );
                    await refreshRepository();
                } catch (err) {
                    const msg = getErrorMessage(err);
                    vscode.window.showErrorMessage(
                        vscode.l10n.t("Failed to create branch: {message}", { message: msg }),
                    );
                }
            },
        },
        {
            id: "intelligit.checkoutAndRebase",
            handler: async (item) => {
                const branch = item.branch;
                if (!branch) return;
                const seen = item.seenCurrentBranch;
                // The menu named the branch to rebase onto; after the checkout, HEAD no longer says it.
                const onto = seen ?? getCurrentBranchName();
                if (!onto) {
                    vscode.window.showErrorMessage(vscode.l10n.t("No current branch found."));
                    return;
                }
                if (!validateBranchArg(onto, "current branch name")) return;
                if (await changelistOperationUnfinished()) return;
                try {
                    // Read under the repository lock, after any change still holding it. The gate is
                    // not re-entrant, so the checkout, which takes it itself, follows the turn.
                    const refusal = await executor.runWithinMutationGate((run) =>
                        currentBranchRefusal(run, seen),
                    );
                    if (refusal) {
                        showTimedWarningMessage(refusal);
                        return;
                    }
                    const result = await checkoutBranch(branch, getCurrentBranches(), executor);
                    if (result.kind === "openWorktree") {
                        await promptAndOpenWorktree(result.branch, result.path);
                        return;
                    }
                    const checkedOut = result.branch;
                    if (checkedOut === onto) {
                        showTimedInformationMessage(
                            vscode.l10n.t("{branch} is already the current branch.", {
                                branch: checkedOut,
                            }),
                        );
                        return;
                    }
                    await executor.run(["rebase", onto]);
                    showTimedInformationMessage(
                        result.untrackedRemote
                            ? vscode.l10n.t(
                                  "Checked out {branch} and rebased onto {onto}. {branch} does not track {remote}, so it may hold other commits.",
                                  { branch: checkedOut, onto, remote: result.untrackedRemote },
                              )
                            : vscode.l10n.t("Checked out {branch} and rebased onto {onto}", {
                                  branch: checkedOut,
                                  onto,
                              }),
                    );
                    await refreshRepository();
                } catch (err) {
                    const msg = getErrorMessage(err);
                    vscode.window.showErrorMessage(
                        vscode.l10n.t("Checkout and rebase failed: {message}", { message: msg }),
                    );
                }
            },
        },
        {
            id: "intelligit.checkoutAndUpdate",
            handler: (item) => runCheckoutAndUpdate(syncDeps, item.branch),
        },
        {
            id: "intelligit.pullIntoCurrentWithRebase",
            handler: async (item) => {
                if (await changelistOperationUnfinished()) return;
                await runPullIntoCurrent(syncDeps, item.branch, "rebase", item.seenCurrentBranch);
            },
        },
        {
            id: "intelligit.pullIntoCurrentWithMerge",
            handler: async (item) => {
                if (await changelistOperationUnfinished()) return;
                await runPullIntoCurrent(syncDeps, item.branch, "merge", item.seenCurrentBranch);
            },
        },
        {
            id: "intelligit.rebaseCurrentOnto",
            handler: async (item) => {
                const branch = item.branch;
                const name = branch?.name;
                if (!branch || !name) return;
                if (!validateBranchArg(name)) return;
                const seen = item.seenCurrentBranch;
                if (await rejectWhenCurrentBranchChanged(executor, seen)) return;
                if (await changelistOperationUnfinished()) return;
                const rebaseLabel = vscode.l10n.t("Rebase");
                const confirm = await vscode.window.showWarningMessage(
                    vscode.l10n.t("Rebase current branch onto {branch}?", { branch: name }),
                    { modal: true },
                    rebaseLabel,
                );
                if (confirm !== rebaseLabel) return;
                // Again after the question: an operation may have begun while it was open.
                if (await changelistOperationUnfinished()) return;
                try {
                    const refusal = await executor.runWithinMutationGate(async (run) => {
                        const refused = await currentBranchRefusal(run, seen);
                        if (refused) return refused;
                        await run(["rebase", branchRevision(branch)]);
                        return undefined;
                    });
                    if (refusal) {
                        showTimedWarningMessage(refusal);
                        return;
                    }
                    showTimedInformationMessage(
                        vscode.l10n.t("Rebased onto {branch}", { branch: name }),
                    );
                    await refreshRepository();
                } catch (err) {
                    const msg = getErrorMessage(err);
                    vscode.window.showErrorMessage(
                        vscode.l10n.t("Rebase failed: {message}", { message: msg }),
                    );
                }
            },
        },
        {
            id: "intelligit.mergeIntoCurrent",
            handler: async (item) => {
                const branch = item.branch;
                const name = branch?.name;
                if (!branch || !name) return;
                if (!validateBranchArg(name)) return;
                const seen = item.seenCurrentBranch;
                if (await rejectWhenCurrentBranchChanged(executor, seen)) return;
                await runMergeCommand(name, gitOps, {
                    beforeMerge: async () => !(await changelistOperationUnfinished()),
                    targetBranch: getCurrentBranchName() || undefined,
                    merge: () =>
                        executor.runWithinMutationGate(async (run) => {
                            const refused = await currentBranchRefusal(run, seen);
                            if (refused) return refused;
                            // Git writes the name it is given into the merge message and the
                            // conflict markers, so it gets the shortest one that still means only
                            // this branch.
                            const shortName = await run([
                                "rev-parse",
                                "--abbrev-ref=strict",
                                branchRevision(branch),
                            ]);
                            await run(["merge", shortName.trim()]);
                            return undefined;
                        }),
                    refresh: refreshRepository,
                    refreshConflicts: refreshConflictUi,
                    openConflictSession,
                });
            },
        },
        {
            id: "intelligit.updateBranch",
            handler: async (item) => {
                const branch = item.branch;
                const name = branch?.name;
                if (!name || branch?.isRemote) return;
                if (!validateBranchArg(name)) return;
                const tracked = resolveTrackedRemoteBranch(branch, getCurrentBranches());
                if (tracked && !validateTrackedRemote(tracked)) return;
                if (!tracked) {
                    showTimedWarningMessage(vscode.l10n.t("The repo has not been published yet."));
                    return;
                }
                const currentBranchName = getCurrentBranchName();
                const isSelectedBranchCurrent = branch.isCurrent || currentBranchName === name;
                try {
                    const config = await readBranchMappingConfig(executor);
                    if (isSelectedBranchCurrent) {
                        const refusal = unclearTrackingRefusal(name, config);
                        if (refusal) {
                            vscode.window.showErrorMessage(
                                vscode.l10n.t("Update failed: {message}", { message: refusal }),
                            );
                            return;
                        }
                        if (await changelistOperationUnfinished()) return;
                        // Registration captures this repository before the operation fence;
                        // consent, restoration and conflict UI use that same captured scope.
                        // Bound to the branch, so Pull refuses under its lock if another one was
                        // checked out since the branch list was read (#548).
                        await pullFromPanel(
                            {
                                gitOps,
                                refreshData: deps.refreshRepository ?? refreshRepository,
                                openConflictSession: async (context) => {
                                    await openConflictSession({
                                        sourceBranch: context.upstream,
                                        targetBranch: context.branch,
                                    });
                                    await refreshConflictUi();
                                },
                                fireWorkingTreeChanged: () => undefined,
                            },
                            { source: { kind: "upstream", branch: name } },
                        );
                        return;
                    }

                    // The list names remote-tracking branches; the branch on the server, which
                    // the fetch below names, can be called differently.
                    const server = resolveTrackedServerBranch(
                        name,
                        `${tracked.remote}/${tracked.remoteBranch}`,
                        config,
                    );
                    if (server.kind === "refused") {
                        vscode.window.showErrorMessage(
                            vscode.l10n.t("Update failed: {message}", { message: server.message }),
                        );
                        return;
                    }
                    await runWithNotificationProgress(
                        vscode.l10n.t("Updating {branch}...", { branch: name }),
                        async () => {
                            // Full refs: a tag on the server named like the branch must not win.
                            await executor.run([
                                "fetch",
                                server.remote,
                                `refs/heads/${server.remoteBranch}:refs/heads/${name}`,
                                "--recurse-submodules=no",
                                "--progress",
                                "--prune",
                            ]);
                        },
                    );
                    showTimedInformationMessage(
                        vscode.l10n.t("Updated {branch}", { branch: name }),
                    );
                    await refreshRepository();
                } catch (err) {
                    const msg = formatUpdateFailureMessage(err);
                    vscode.window.showErrorMessage(
                        vscode.l10n.t("Update failed: {message}", { message: msg }),
                    );
                }
            },
        },
        {
            id: "intelligit.pushBranch",
            handler: async (item) => {
                const branch = item.branch;
                if (!branch || branch.isRemote) return;
                if (!validateBranchArg(branch.name)) return;
                const tracked = resolveTrackedRemoteBranch(branch, getCurrentBranches());
                if (!tracked && branch.isCurrent) {
                    await (deps.publishBranch?.() ??
                        vscode.commands.executeCommand("intelligit.publishBranch"));
                    return;
                }
                const fallbackRemote = !tracked
                    ? await resolveRemoteName(branch, executor)
                    : undefined;
                const fallbackRemoteName = fallbackRemote ?? "";
                if (!tracked && !fallbackRemoteName) {
                    vscode.window.showWarningMessage(
                        vscode.l10n.t(
                            "No remote is configured for branch '{branch}'. Publish the branch before pushing it.",
                            { branch: branch.name },
                        ),
                    );
                    return;
                }
                /** Pushes the selected branch through the right upstream or publish flow. */
                const pushBranch = async (): Promise<void> => {
                    if (tracked) {
                        assertValidRemoteName(tracked.remote);
                        assertValidBranchName(tracked.remoteBranch, "remote branch name");
                    }
                    if (branch.isCurrent) {
                        if (tracked) {
                            await executor.run([
                                "push",
                                tracked.remote,
                                `${branchRevision(branch)}:${tracked.remoteBranch}`,
                            ]);
                        } else {
                            await gitOps.push();
                        }
                    } else {
                        if (tracked) {
                            await executor.run([
                                "push",
                                tracked.remote,
                                `${branchRevision(branch)}:${tracked.remoteBranch}`,
                            ]);
                        } else {
                            const remoteName = assertValidRemoteName(fallbackRemoteName);
                            await executor.run(["push", "-u", remoteName, branchRevision(branch)]);
                        }
                    }
                };
                try {
                    await runWithNotificationProgress(
                        vscode.l10n.t("Pushing {branch}...", { branch: branch.name }),
                        async () => {
                            await pushBranch();
                        },
                    );
                    showTimedInformationMessage(
                        vscode.l10n.t("Pushed {branch}", { branch: branch.name }),
                    );
                    await refreshRepository();
                } catch (err) {
                    if (err instanceof UpstreamPushDeclinedError) return;
                    if (
                        branch.isCurrent &&
                        (await promptRebaseAfterPushRejection(err, gitOps, pushBranch, {
                            inTurn: inClickOrder,
                            // Push is not in the click queue, so something done meanwhile may
                            // have checked out another branch. The check and the rebase share
                            // one lock turn, so nothing can check one out between them (#548).
                            rebase: async () => {
                                const refusal = await executor.runWithinMutationGate(
                                    async (run) => {
                                        const refused = await currentBranchRefusal(
                                            run,
                                            branch.name,
                                        );
                                        if (refused) return refused;
                                        await run(["pull", "--rebase"]);
                                        return undefined;
                                    },
                                );
                                if (refusal) throw new Error(refusal);
                            },
                        }))
                    ) {
                        await refreshRepository();
                        return;
                    }
                    const msg = getErrorMessage(err);
                    detach(
                        vscode.window.showErrorMessage(
                            vscode.l10n.t("Push failed: {message}", { message: msg }),
                        ),
                    );
                }
            },
        },
        {
            id: "intelligit.renameBranch",
            handler: async (item) => {
                const branch = item.branch;
                const name = branch?.name;
                if (!name) return;
                if (branch.isCheckedOutInWorktree && !branch.isCurrentWorktree) {
                    await vscode.window.showWarningMessage(
                        vscode.l10n.t(
                            "Cannot delete '{branch}' because it is currently checked out. Switch to another branch and try again.",
                            { branch: name },
                        ),
                        { modal: true },
                        vscode.l10n.t("OK"),
                    );
                    return;
                }
                if (!validateBranchArg(name)) return;
                const newName = await vscode.window.showInputBox({
                    prompt: vscode.l10n.t("Rename {branch} to", { branch: name }),
                    value: name,
                });
                if (!newName || newName === name) return;
                if (!isValidBranchName(newName)) {
                    vscode.window.showErrorMessage(
                        vscode.l10n.t(
                            "Invalid branch name '{branch}'. Names must contain only alphanumeric characters, dots, dashes, underscores, or slashes, and must not start with a dash.",
                            { branch: newName },
                        ),
                    );
                    return;
                }
                try {
                    await executor.run(["branch", "-m", name, newName]);
                    showTimedInformationMessage(
                        vscode.l10n.t("Renamed {oldBranch} to {newBranch}", {
                            oldBranch: name,
                            newBranch: newName,
                        }),
                    );
                    await refreshRepository();
                } catch (err) {
                    const msg = getErrorMessage(err);
                    vscode.window.showErrorMessage(
                        vscode.l10n.t("Rename failed: {message}", { message: msg }),
                    );
                }
            },
        },
        {
            id: "intelligit.deleteBranch",
            handler: async (item) => {
                const branch = item.branch;
                if (!branch) return;
                await deleteSingleBranch(
                    branch,
                    executor,
                    getCurrentBranches,
                    refreshRepository,
                    inClickOrder,
                );
            },
        },
        {
            id: "intelligit.showDiffWithWorkingTree",
            handler: async (item) => {
                const branch = item.branch;
                if (!branch) return;
                if (!validateBranchArg(branch.name)) return;
                await deps.showDiffWithWorkingTree(branch);
            },
        },
        {
            id: "intelligit.deleteBranches",
            handler: async (payload) => {
                const branches = uniqueBranches(assertBranchListPayload(payload));
                if (branches.length === 0) return;

                try {
                    for (const branch of branches) {
                        assertValidBranchName(branch.name);
                    }

                    const currentName = getCurrentBranchName();
                    const current = branches.find(
                        (branch) =>
                            !branch.isRemote && (branch.isCurrent || branch.name === currentName),
                    );
                    if (current) {
                        showTimedWarningMessage(
                            vscode.l10n.t("Cannot delete the current branch: {branch}", {
                                branch: current.name,
                            }),
                        );
                        return;
                    }

                    const checkedOutElsewhere = branches.find(
                        (branch) =>
                            !branch.isRemote &&
                            branch.isCheckedOutInWorktree &&
                            !branch.isCurrentWorktree,
                    );
                    if (checkedOutElsewhere) {
                        showTimedWarningMessage(
                            vscode.l10n.t(
                                "Cannot delete '{branch}' because it is currently checked out. Switch to another branch and try again.",
                                { branch: checkedOutElsewhere.name },
                            ),
                        );
                        return;
                    }

                    const unmerged = await assertBulkBranchesMerged(executor, branches);
                    if (unmerged.length > 0) {
                        vscode.window.showErrorMessage(
                            vscode.l10n.t("Cannot delete unmerged branches: {branches}", {
                                branches: unmerged.join(", "),
                            }),
                        );
                        return;
                    }

                    if (branches.length > MAX_BULK_DELETE_BRANCHES) {
                        vscode.window.showErrorMessage(
                            vscode.l10n.t(
                                "Delete Branches supports at most {count} branches at once.",
                                { count: MAX_BULK_DELETE_BRANCHES },
                            ),
                        );
                        return;
                    }
                    // Read before any delete: Git deletes a branch's tracking settings with it.
                    // The server branches are named before the question, which names them, and
                    // exactly those are deleted; a row that names none stops everything.
                    const config = await readBranchMappingConfig(executor);
                    const targets = resolveDeleteTargets(branches, config);
                    if (!(await confirmBulkBranchDelete(branches, targets))) return;

                    const deleted: string[] = [];
                    for (const branch of branches) {
                        try {
                            // Bulk delete is intentionally ordered so the first failure reports partial progress.
                            // react-doctor-disable-next-line react-doctor/async-await-in-loop
                            const hash = await deleteBranchRef(
                                executor,
                                branch,
                                targets.get(branch),
                            );
                            deleted.push(branch.name);
                            if (!branch.isRemote) {
                                offerDeletedBranchActions(
                                    { ...branch, hash },
                                    getCurrentBranches,
                                    executor,
                                    config,
                                    refreshRepository,
                                    inClickOrder,
                                );
                            }
                        } catch (err) {
                            const msg = getErrorMessage(err);
                            if (deleted.length > 0) {
                                await refreshRepository();
                            }
                            const message =
                                deleted.length > 0
                                    ? vscode.l10n.t(
                                          "partially deleted {count} branch(es), but failed to delete {branch}: {message}",
                                          {
                                              count: deleted.length,
                                              branch: branch.name,
                                              message: msg,
                                          },
                                      )
                                    : vscode.l10n.t("failed to delete {branch}: {message}", {
                                          branch: branch.name,
                                          message: msg,
                                      });
                            vscode.window.showErrorMessage(message);
                            return;
                        }
                    }

                    await refreshRepository();
                    showTimedInformationMessage(
                        vscode.l10n.t("Deleted {count} branch(es).", { count: deleted.length }),
                    );
                } catch (err) {
                    const msg = getErrorMessage(err);
                    vscode.window.showErrorMessage(
                        vscode.l10n.t("Delete failed: {message}", { message: msg }),
                    );
                }
            },
        },
    ];
}
