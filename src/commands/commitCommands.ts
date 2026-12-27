// Commit context menu action dispatcher extracted from extension.ts.
// Each action handles a right-click operation on a commit in the
// commit graph: cherry-pick, revert, reset, rebase, tag, etc.

import * as vscode from "vscode";
import { GitExecutor } from "../git/executor";
import { GitOps } from "../git/operations";
import type { RepositoryMutationGate } from "../git/repositoryMutationGate";
import type { CommitAction } from "../webviews/protocol/commitGraphTypes";
import { isValidGitHash } from "../services/gitHelpers";
import type { Branch } from "../types";
import type { CommitActionContext } from "./commitActionContext";
import type { PendingRebaseDialogRequests } from "../git/interactiveRebase/types";
import type { CommitGraphInbound } from "../webviews/protocol/commitGraphTypes";
import {
    COMMIT_ACTION_WAITS_FOR_CHANGELIST_OPERATION,
    rejectCommitActionWhenOperationInProgress,
    rejectWhenChangelistOperationUnfinished,
} from "./operationFence";
import type { ChangelistStore } from "../changes/changelistStore";
import { cherryPickToChangelist, revertToChangelist } from "./targetHistoryActions";
import {
    checkoutRevision,
    cherryPick,
    copyRevision,
    createPatch,
    newBranch,
    newTag,
    pushAllUpToHere,
    resetCurrentToHere,
    revertCommit,
} from "./commitBasicActions";
import {
    dropCommit,
    editCommitMessage,
    interactiveRebaseFromHere,
    squashCommits,
    undoCommit,
} from "./commitHistoryActions";

function assertNever(value: never): never {
    throw new Error(`Unhandled commit action: ${String(value)}`);
}

/**
 * Validates and dispatches a commit graph context-menu action for the active repository.
 *
 * This is the single entry point used by docked and undocked commit views. It
 * rejects malformed commit hashes before constructing the command context, then
 * delegates UI prompts, Git mutations, refresh behavior, and error reporting to
 * the selected action handler.
 */
export async function handleCommitContextAction(params: {
    action: CommitAction;
    hash: string;
    executor: GitExecutor;
    gitOps: GitOps;
    mutationGate: RepositoryMutationGate;
    repoRoot: string;
    changelists: ChangelistStore;
    currentBranches: Branch[];
    refreshAll: () => Promise<void>;
    originProvider: object;
    postRebaseDialog: (
        message: Extract<CommitGraphInbound, { type: "showRebaseDialog" }>,
    ) => boolean | Promise<boolean>;
    pendingRebaseDialogRequests: PendingRebaseDialogRequests;
}): Promise<void> {
    const {
        action,
        hash,
        executor,
        gitOps,
        mutationGate,
        repoRoot,
        changelists,
        currentBranches,
        refreshAll,
        originProvider,
        postRebaseDialog,
        pendingRebaseDialogRequests,
    } = params;
    const validatedHash = hash.trim();
    if (!isValidGitHash(validatedHash)) {
        console.error("Blocked commit action due to invalid hash:", { action, hash });
        vscode.window.showErrorMessage(
            vscode.l10n.t("Invalid commit hash received for commit action."),
        );
        return;
    }

    const ctx: CommitActionContext = {
        validatedHash,
        short: validatedHash.slice(0, 8),
        executor,
        gitOps,
        mutationGate,
        repoRoot,
        changelists,
        currentBranches,
        refreshAll,
        originProvider,
        postRebaseDialog,
        pendingRebaseDialogRequests,
    };
    await dispatchCommitContextAction(action, ctx);
}

/**
 * Routes a validated commit graph context-menu action to its concrete command handler.
 *
 * The dispatcher assumes `handleCommitContextAction` has already rejected unsafe hashes and built a
 * repository-scoped context. UI prompts, Git mutations, error notifications, and refresh behavior are
 * owned by the selected action implementation.
 */
async function dispatchCommitContextAction(
    action: CommitAction,
    ctx: CommitActionContext,
): Promise<void> {
    if (await rejectCommitActionWhenOperationInProgress(action, ctx.gitOps)) return;
    if (
        COMMIT_ACTION_WAITS_FOR_CHANGELIST_OPERATION[action] &&
        (await rejectWhenChangelistOperationUnfinished(
            ctx.gitOps.deriveFor(ctx.repoRoot),
            ctx.changelists,
        ))
    )
        return;

    switch (action) {
        case "copyRevision":
            await copyRevision(ctx);
            return;
        case "createPatch":
            await createPatch(ctx);
            return;
        case "cherryPick":
            await cherryPick(ctx);
            return;
        case "cherryPickToChangelist":
            await cherryPickToChangelist(ctx);
            return;
        case "revertToChangelist":
            await revertToChangelist(ctx);
            return;
        case "checkoutRevision":
            await checkoutRevision(ctx);
            return;
        case "resetCurrentToHere":
            await resetCurrentToHere(ctx);
            return;
        case "revertCommit":
            await revertCommit(ctx);
            return;
        case "pushAllUpToHere":
            await pushAllUpToHere(ctx);
            return;
        case "newBranch":
            await newBranch(ctx);
            return;
        case "newTag":
            await newTag(ctx);
            return;
        case "undoCommit":
            await undoCommit(ctx);
            return;
        case "editCommitMessage":
            await editCommitMessage(ctx);
            return;
        case "squashCommits":
            await squashCommits(ctx);
            return;
        case "dropCommit":
            await dropCommit(ctx);
            return;
        case "interactiveRebaseFromHere":
            await interactiveRebaseFromHere(ctx);
            return;
        default:
            return assertNever(action);
    }
}
