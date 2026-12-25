import * as vscode from "vscode";
import type { ChangelistStore } from "../changes/changelistStore";
import type { UnfinishedTargetOperation } from "../changes/targetOperation";
import type { GitOps } from "../git/operations";
import { RepositoryLockBusyError } from "../git/repositoryLock";
import {
    PendingTargetOperationKindError,
    type TargetHistoryBlocker,
    type TargetHistoryReview,
} from "../git/targetHistoryRecovery";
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
                detail: operation.expectedPhase.startsWith("abort")
                    ? vscode.l10n.t(
                          "Discarding it stopped halfway. Closing it changes no commits and no files. Some files may already be back to their old content, and a file may be missing. What IntelliGit moved away is in the folder {folder}. Look there yourself, because Git and the Commit panel do not show it.",
                          { folder: SAFETY_COPIES },
                      )
                    : vscode.l10n.t(
                          "IntelliGit can no longer finish or discard it. Closing it changes no commits and no files. Conflicts that are still open stay in your files, and you resolve them as usual.",
                      ),
            };
    }
}

/** What to do after closing, since the changelists no longer know which lines were picked. */
function checkAgainHint(): string {
    return vscode.l10n.t(
        'Before your next commit, check your files again and click "Select whole file".',
    );
}

/** After a refused step: what stopped it, and the ways to go on without closing. */
function refusalDetails(
    options: TargetHistoryControlOptions,
    phase: string,
    cause: string,
    movedFrom?: string,
) {
    if (movedFrom)
        return [
            vscode.l10n.t(
                "This stopped it: the current branch is no longer at commit {commit}, where this began. If you only switched to another branch, cancel, switch back and try again.",
                { commit: movedFrom.slice(0, 8) },
            ),
        ];
    return [
        vscode.l10n.t(
            "This stopped it: {message}\nIf you can fix that, for example a file that is open in another program or a full disk, cancel, fix it and try again.",
            { message: cause },
        ),
        ...(options.action === "continue" && phase === "conflicted"
            ? [
                  vscode.l10n.t(
                      'To throw its changes away instead, cancel and run the command "Discard Uncommitted History Action".',
                  ),
              ]
            : []),
    ];
}

/** Asks whether to close an operation that cannot be finished, and closes exactly that one. */
async function offerClose(
    options: TargetHistoryControlOptions,
    operation: UnfinishedTargetOperation,
    cause?: string,
    movedFrom?: string,
): Promise<void> {
    const { question, detail } = closeQuestion(operation);
    const close = vscode.l10n.t("Close Operation");
    const first =
        cause === undefined || operation.expectedPhase.startsWith("abort")
            ? detail
            : vscode.l10n.t(
                  "IntelliGit could not go on with it. Closing it changes no commits and no files. Its changes may already be in your files.",
              );
    const more =
        cause === undefined
            ? []
            : refusalDetails(options, operation.expectedPhase, cause, movedFrom);
    const answer = await vscode.window.showWarningMessage(
        question,
        { modal: true, detail: [first, ...more, checkAgainHint()].join("\n\n") },
        close,
    );
    if (answer === close) await closeOperation(options, operation);
}

async function closeOperation(
    options: TargetHistoryControlOptions,
    operation: UnfinishedTargetOperation,
): Promise<void> {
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

/** Says what to deal with before the same step can work. */
function blockerMessage(blocker: TargetHistoryBlocker): string {
    switch (blocker.reason) {
        case "conflicts":
            return vscode.l10n.t("Resolve the conflicts first, then try again.");
        case "operation":
            return vscode.l10n.t(
                "Finish or abort the rebase, merge, cherry-pick or revert that is in progress, then try again.",
            );
        case "lock":
            return vscode.l10n.t(
                "Another Git process is using this repository. Try again when it is done. If no Git process is running, delete the file {path}.",
                { path: blocker.path },
            );
        case "changed":
            return vscode.l10n.t("Something changed in the meantime. Try again.");
    }
}

/**
 * Asks before anything is completed or discarded. An operation that can no longer do what was
 * `wanted` gets its own question.
 */
async function confirmReview(
    wanted: TargetHistoryControlOptions["action"],
    review: TargetHistoryReview,
): Promise<boolean | "close"> {
    const discard = vscode.l10n.t("Discard Targeted Changes");
    const complete = vscode.l10n.t("Complete Without Commit");
    const files = review.paths.join("\n");
    if (wanted === review.action) {
        const abort = review.action === "abort";
        const action = abort ? discard : complete;
        const message = abort
            ? vscode.l10n.t("Discard the reviewed changes from targeted history operation {id}?", {
                  id: review.id,
              })
            : vscode.l10n.t("Complete targeted history operation {id} without creating a commit?", {
                  id: review.id,
              });
        const answer = await vscode.window.showWarningMessage(
            message,
            { modal: true, detail: files },
            action,
        );
        return answer === action;
    }
    const name = review.kind === "revert" ? "Revert" : "Cherry-pick";
    if (review.action === "continue")
        return (
            (await vscode.window.showWarningMessage(
                vscode.l10n.t(
                    'The unfinished action "{name}" can no longer be discarded by IntelliGit, only completed. Complete it without creating a commit?',
                    { name },
                ),
                {
                    modal: true,
                    detail: [vscode.l10n.t("Its changes stay in your files."), files].join("\n\n"),
                },
                complete,
            )) === complete
        );
    if (review.expectedPhase.startsWith("abort"))
        return (
            (await vscode.window.showWarningMessage(
                vscode.l10n.t('Discarding the action "{name}" was interrupted. Go on with it?', {
                    name,
                }),
                { modal: true, detail: files },
                discard,
            )) === discard
        );
    const close = vscode.l10n.t("Close Operation");
    const ways = vscode.l10n.t(
        '"{discard}" takes its changes out of your files again. "{close}" changes no commits and no files.',
        { discard, close },
    );
    const answer = await vscode.window.showWarningMessage(
        vscode.l10n.t(
            'The unfinished action "{name}" can no longer be completed. What should happen to it?',
            { name },
        ),
        { modal: true, detail: [ways, checkAgainHint(), files].join("\n\n") },
        discard,
        close,
    );
    return answer === close ? "close" : answer === discard;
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
    let { action } = options;
    try {
        result = await options.gitOps.controlTargetHistory(
            options.root,
            options.changelists,
            action,
            (review) => {
                const wanted = action;
                ({ action } = review);
                return confirmReview(wanted, review);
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
    if (result.status === "close") {
        await closeOperation(options, result.operation);
        return true;
    }
    const { outcome, id, reason, movedFrom } = result.result;
    if (outcome === "applied" || outcome === "notApplied") {
        showTimedInformationMessage(
            action === "abort"
                ? vscode.l10n.t("Targeted history changes discarded.")
                : vscode.l10n.t("Targeted history completed without a commit."),
        );
    } else if (outcome === "busy") {
        vscode.window.showErrorMessage(busyMessage());
    } else if (result.blocker) {
        vscode.window.showWarningMessage(blockerMessage(result.blocker));
    } else if (result.unfinished) {
        await offerClose(options, result.unfinished, reason, movedFrom);
    } else {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Targeted history operation {id} requires review: {message}", {
                id,
                message: reason ?? outcome,
            }),
        );
    }
    await refreshViews(options);
    return true;
}
