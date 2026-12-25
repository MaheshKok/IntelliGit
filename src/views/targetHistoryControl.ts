import * as vscode from "vscode";
import type { ChangelistStore } from "../changes/changelistStore";
import type { UnfinishedTargetOperation } from "../changes/targetOperation";
import type { GitOps } from "../git/operations";
import { RepositoryLockBusyError } from "../git/repositoryLock";
import { PendingTargetOperationKindError } from "../git/targetHistoryRecovery";
import { SAFETY_COPIES } from "../git/targetOperationRecovery";
import { getErrorMessage } from "../utils/errors";
import { showTimedInformationMessage } from "../utils/notifications";

/** Root and metadata collaborators are captured before any confirmation or native marker lookup. */
export interface TargetHistoryControlOptions {
    gitOps: GitOps;
    root: string;
    changelists: ChangelistStore;
    action: "continue" | "abort";
    onConflictStateChanged: () => Promise<void>;
}

/** Says that an earlier operation blocks this one, and which command ends it. */
export function unfinishedOperationMessage(): string {
    return vscode.l10n.t(
        'An Undo Commit, Cherry-pick, Revert or Unshelve into a changelist is not finished yet. To finish or close it, run the command "Complete Uncommitted History Action".',
    );
}

/** Shows a warning whose button leads to the question about the unfinished operation in `root`. */
export async function offerOperationReview(message: string, root: string): Promise<void> {
    const review = vscode.l10n.t("Review");
    if ((await vscode.window.showWarningMessage(message, review)) === review)
        await vscode.commands.executeCommand("intelligit.completeTargetedHistory", root);
}

function busyMessage(): string {
    return vscode.l10n.t(
        "Another IntelliGit operation is using this repository. Nothing was changed. Try again in a moment.",
    );
}

/** The question for this kind, and what stays true whichever step the operation stopped at. */
function closeQuestion(operation: UnfinishedTargetOperation): { question: string; detail: string } {
    switch (operation.kind) {
        case "undoCommit":
            return {
                question: vscode.l10n.t("Close the unfinished Undo Commit?"),
                detail: vscode.l10n.t(
                    "IntelliGit cannot finish it. Closing it changes no commits and no files. The commit may already be undone, so look at the log before you undo it again.",
                ),
            };
        case "shelfRestore":
            return {
                question: vscode.l10n.t("Close the unfinished Unshelve?"),
                detail:
                    operation.expectedPhase === "conflicted"
                        ? vscode.l10n.t(
                              "It still has conflicts, which you can resolve from the Shelf tab instead. Closing it changes no files, and what is still on the shelf stays there. Some of its changes may already be in your files.",
                          )
                        : vscode.l10n.t(
                              "IntelliGit cannot finish it. Closing it changes no files, and what is still on the shelf stays there. Its changes may already be in your files, so look at them before you unshelve again.",
                          ),
            };
        default:
            return {
                question:
                    operation.kind === "revert"
                        ? vscode.l10n.t("Close the unfinished Revert?")
                        : vscode.l10n.t("Close the unfinished Cherry-pick?"),
                detail: vscode.l10n.t(
                    "IntelliGit can no longer finish or discard it. Closing it changes no commits and no files. Conflicts that are still open stay in your files, and you resolve them as usual.",
                ),
            };
    }
}

/** Asks whether to close an operation that cannot be finished, and closes exactly that one. */
async function offerClose(
    options: TargetHistoryControlOptions,
    operation: UnfinishedTargetOperation,
): Promise<void> {
    const { question, detail } = closeQuestion(operation);
    const close = vscode.l10n.t("Close Operation");
    const again = vscode.l10n.t(
        'Before your next commit, check your files again and click "Select whole file".',
    );
    const answer = await vscode.window.showWarningMessage(
        question,
        { modal: true, detail: `${detail}\n\n${again}` },
        close,
    );
    if (answer !== close) return;
    let exposed: boolean;
    try {
        exposed = await options.gitOps.closeTargetOperation(
            options.root,
            options.changelists,
            operation,
        );
    } catch (error) {
        vscode.window.showErrorMessage(
            error instanceof RepositoryLockBusyError
                ? busyMessage()
                : vscode.l10n.t("The operation was not closed: {message}", {
                      message: getErrorMessage(error),
                  }),
        );
        return;
    }
    if (exposed)
        void vscode.window.showWarningMessage(
            vscode.l10n.t(
                "The unfinished operation is closed. Git does not ignore the folder {folder}, where IntelliGit keeps your replaced files. Copy what you still need out of it before you commit, stash or roll back.",
                { folder: SAFETY_COPIES },
            ),
        );
    else showTimedInformationMessage(vscode.l10n.t("The unfinished operation is closed."));
    await refreshViews(options);
}

async function refreshViews(options: TargetHistoryControlOptions): Promise<void> {
    try {
        await options.onConflictStateChanged();
    } catch (error) {
        // The targeted step already ran, so the control-failure message below would be untrue here.
        vscode.window.showErrorMessage(
            vscode.l10n.t("The view could not refresh after the targeted history step: {message}", {
                message: getErrorMessage(error),
            }),
        );
    }
}

function controlFailureMessage(error: unknown): string {
    if (error instanceof RepositoryLockBusyError) return busyMessage();
    return vscode.l10n.t(
        "Git was not changed because IntelliGit cannot confirm that no targeted history operation is pending. To go ahead without IntelliGit, run the Git command in a terminal; that skips IntelliGit's targeted recovery. Details: {message}",
        { message: getErrorMessage(error) },
    );
}

/** Return true whenever targeted control consumed the request, including cancellation and review. */
export async function controlTargetHistoryWithConfirmation(
    options: TargetHistoryControlOptions,
): Promise<boolean> {
    let result: Awaited<ReturnType<GitOps["controlTargetHistory"]>>;
    try {
        result = await options.gitOps.controlTargetHistory(
            options.root,
            options.changelists,
            options.action,
            async (review) => {
                const action =
                    options.action === "abort"
                        ? vscode.l10n.t("Discard Targeted Changes")
                        : vscode.l10n.t("Complete Without Commit");
                const message =
                    options.action === "abort"
                        ? vscode.l10n.t(
                              "Discard the reviewed changes from targeted history operation {id}?",
                              { id: review.id },
                          )
                        : vscode.l10n.t(
                              "Complete targeted history operation {id} without creating a commit?",
                              { id: review.id },
                          );
                return (
                    (await vscode.window.showWarningMessage(
                        message,
                        { modal: true, detail: review.paths.join("\n") },
                        action,
                    )) === action
                );
            },
        );
    } catch (error) {
        if (error instanceof PendingTargetOperationKindError) {
            await offerClose(options, error.operation);
            return true;
        }
        // Still consumed: busy, known-pending or unreadable metadata never proves no markerless operation is pending.
        vscode.window.showErrorMessage(controlFailureMessage(error));
        return true;
    }
    if (result.status === "noPending") return false;
    if (result.status === "cancelled") return true;
    if (result.result.outcome === "applied" || result.result.outcome === "notApplied") {
        showTimedInformationMessage(
            options.action === "abort"
                ? vscode.l10n.t("Targeted history changes discarded.")
                : vscode.l10n.t("Targeted history completed without a commit."),
        );
    } else if (result.result.outcome === "busy") {
        vscode.window.showErrorMessage(busyMessage());
    } else {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Targeted history operation {id} requires review: {message}", {
                id: result.result.id,
                message: result.result.reason ?? result.result.outcome,
            }),
        );
    }
    if (result.unfinished) await offerClose(options, result.unfinished);
    await refreshViews(options);
    return true;
}
