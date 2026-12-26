// The branch menu names the current branch in Merge, Rebase and Pull into, but Git acts on whatever
// branch is checked out when the command runs. These checks keep the two the same.

import * as vscode from "vscode";
import type { GitExecutor } from "../git/executor";
import { currentBranch } from "../git/targetHistoryOperation";
import { showTimedWarningMessage } from "../utils/notifications";

/**
 * Why an action the branch menu named for the current branch must not run: the menu showed `seen`
 * as the current branch, empty for a detached HEAD, and another one is checked out now. Without
 * `seen`, for a command that did not come from the menu, nothing is checked and Git is not asked.
 */
export async function currentBranchRefusal(
    run: (args: string[]) => Promise<string>,
    seen: string | undefined,
): Promise<string | undefined> {
    if (seen === undefined) return undefined;
    const now = await currentBranch(run);
    if (now === seen) return undefined;
    return currentBranchChangedMessage(now, seen);
}

/**
 * Says that `current` is checked out now instead of `seen`, the current branch the branch menu
 * showed, so its action changed nothing. Either one is empty for a detached HEAD.
 */
export function currentBranchChangedMessage(current: string, seen: string): string {
    // The menu calls a detached HEAD 'HEAD' too.
    return vscode.l10n.t(
        "'{current}' is checked out now, not '{seen}' as the menu showed, so nothing was changed.",
        { current: current || "HEAD", seen: seen || "HEAD" },
    );
}

/**
 * Reports a {@link currentBranchRefusal} before the action asks anything, and returns whether the
 * caller must stop. The action checks again under the repository lock right before Git runs.
 */
export async function rejectWhenCurrentBranchChanged(
    executor: Pick<GitExecutor, "run">,
    seen: string | undefined,
): Promise<boolean> {
    const refusal = await currentBranchRefusal((args) => executor.run(args), seen);
    if (refusal) showTimedWarningMessage(refusal);
    return refusal !== undefined;
}
