// Git helper functions extracted from extension.ts.
// Provides branch resolution, hash validation, and commit utilities
// used by multiple command modules.

import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { GitExecutor } from "../git/executor";
import { GitOps } from "../git/operations";
import { branchRevision } from "../git/branchRefs";
import {
    findServerBranchOfTrackingRef,
    findTrackedServerBranch,
    type BranchMappingConfig,
    type ServerBranchMatch,
} from "../git/serverBranchMapping";
import type { Branch } from "../types";
import { detach } from "../utils/detach";
import { getErrorMessage } from "../utils/errors";
import { EMPTY_TREE_HASH } from "../utils/constants";
import { runWithNotificationProgress, showTimedInformationMessage } from "../utils/notifications";
import { assertRepoRelativePath } from "../utils/fileOps";
import {
    assertValidBranchName,
    assertValidRemoteName,
    isValidBranchName as isValidBranchNameValue,
    isValidRemoteName,
    remoteOfBranchName,
} from "../utils/gitRefs";

/**
 * Re-exports branch-name validation for command modules that already depend on service helpers.
 */
export { isValidBranchName } from "../utils/gitRefs";

/**
 * Result from a merge-commit mainline picker.
 *
 * `parentNumber` is one-based to match Git's `-m` argument and is present only
 * when the user selected a parent. Callers should treat `cancelled` as a no-op,
 * not as an error.
 */
export interface MainlineParentPickResult {
    kind: "notMerge" | "cancelled" | "selected";
    parentNumber?: number;
}

/**
 * Checks whether a value is a plausible abbreviated or full Git object hash.
 *
 * The check is intentionally syntactic and accepts 7-40 hexadecimal characters;
 * it does not prove the object exists in the active repository.
 */
export function isValidGitHash(value: string): boolean {
    return /^[0-9a-fA-F]{7,40}$/.test(value);
}

/**
 * Validates a tag name with the same pure TypeScript ref rules used for branch names.
 *
 * This avoids spawning Git from UI validators while preserving the same safety
 * expectations as branch creation and checkout prompts.
 */
export function isValidTagName(value: string): boolean {
    return isValidBranchNameValue(value);
}

/**
 * Compares commit hashes with abbreviation support while avoiding full-hash prefix collisions.
 *
 * When both values are full 40-character hashes they must be exactly equal;
 * otherwise either value may be the prefix selected by a UI list or Git command.
 */
export function isHashMatch(a: string, b: string): boolean {
    // Use exact equality when both are full-length hashes to avoid
    // prefix collision on large repos.
    if (a.length === 40 && b.length === 40) return a === b;
    return a.startsWith(b) || b.startsWith(a);
}

/**
 * Strips the remote prefix from a slash-separated remote branch name: the row's own remote, which
 * can contain a slash itself, as in `team/sub/topic`, or else everything up to the first slash.
 *
 * Callers should validate the resulting branch name before passing it to Git;
 * this helper only handles the display and tracking-name transformation.
 */
export function getLocalNameFromRemote(remoteBranchName: string, remote?: string): string {
    if (remote && remoteBranchName.startsWith(`${remote}/`)) {
        return remoteBranchName.slice(remote.length + 1);
    }
    return remoteBranchName.split("/").slice(1).join("/");
}

/**
 * Resolves the current checked-out branch name with a cached-branch fallback.
 *
 * A detached HEAD, invalid ref name, or failed `rev-parse` returns `null` rather
 * than showing UI. Command handlers decide whether that means cancellation,
 * disabled actions, or a user-facing error.
 */
export async function getCheckedOutBranchName(
    executor: GitExecutor,
    currentBranches: Branch[],
): Promise<string | null> {
    try {
        const head = (await executor.run(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
        if (head && head !== "HEAD" && isValidBranchNameValue(head)) return head;
    } catch {
        // Fall back to cached branch metadata.
    }
    const fallback = currentBranches.find((b) => b.isCurrent)?.name;
    return fallback && isValidBranchNameValue(fallback) ? fallback : null;
}

/**
 * Determines the remote and remote-branch pair tracked by a local branch.
 *
 * Upstream metadata is preferred, then explicit branch metadata, then a single
 * unambiguous remote-branch suffix match. Invalid or ambiguous refs return
 * `null` so callers do not push, delete, or restore the wrong remote branch.
 */
export function resolveTrackedRemoteBranch(
    branch: Branch,
    currentBranches: Branch[],
): { remote: string; remoteBranch: string } | null {
    if (branch.upstream && branch.upstream.includes("/")) {
        const remote = remoteOfBranchName(branch.upstream, branch.remote ? [branch.remote] : []);
        const remoteBranch = branch.upstream.slice(remote.length + 1);
        if (isValidRemoteName(remote) && isValidBranchNameValue(remoteBranch)) {
            return { remote, remoteBranch };
        }
    }

    if (branch.remote && isValidRemoteName(branch.remote) && isValidBranchNameValue(branch.name)) {
        const expected = `${branch.remote}/${branch.name}`;
        if (currentBranches.some((b) => b.isRemote && b.name === expected)) {
            return { remote: branch.remote, remoteBranch: branch.name };
        }
    }

    // Fallback: match remote branches whose name ends with the local branch name.
    // Only used when there is exactly one match to avoid ambiguity.
    const suffixMatches = currentBranches.filter(
        (b) => b.isRemote && b.name.endsWith(`/${branch.name}`),
    );
    if (suffixMatches.length === 1) {
        const [match] = suffixMatches;
        const remote = remoteOfBranchName(match.name, match.remote ? [match.remote] : []);
        const remoteBranch = match.name.slice(remote.length + 1);
        if (isValidRemoteName(remote) && isValidBranchNameValue(remoteBranch)) {
            return { remote, remoteBranch };
        }
    }

    return null;
}

/**
 * The branch on a server that an action fetches, pulls or deletes, or why the action is refused.
 */
export type ServerBranchResolution =
    | { kind: "resolved"; remote: string; remoteBranch: string }
    | { kind: "refused"; message: string };

/**
 * Names the branch on the server that a remote-tracking branch such as `origin/topic` shows: the
 * one the remotes' fetch refspecs map to it, which is `topic` on `origin` with Git's default
 * refspec. When no refspec or several map a branch to it, the action is refused, not guessed.
 */
export function resolveServerBranch(
    trackingName: string,
    config: BranchMappingConfig,
): ServerBranchResolution {
    const match = findServerBranchOfTrackingRef(config, `refs/remotes/${trackingName}`);
    return fromServerBranchMatch(match, trackingName);
}

/**
 * Names the branch on the server that a local branch tracks: the one its tracking settings name,
 * or without them, the one shown by `trackingName`, the remote-tracking branch picked for it.
 */
export function resolveTrackedServerBranch(
    localBranch: string,
    trackingName: string,
    config: BranchMappingConfig,
): ServerBranchResolution {
    const tracking = findTrackedServerBranch(config, localBranch);
    if (tracking.kind === "found") {
        return validServerBranch(tracking.remote, tracking.branch, localBranch);
    }
    if (tracking.kind === "untracked") return resolveServerBranch(trackingName, config);
    return { kind: "refused", message: unclearTrackingMessage(localBranch) };
}

/**
 * Why the checked-out branch is not pulled, when its tracking settings name several branches or
 * something other than a branch. A plain `git pull` would integrate whatever they name, while
 * IntelliGit's actions integrate exactly one branch. Tracking one local branch is fine.
 */
export function unclearTrackingRefusal(
    localBranch: string,
    config: BranchMappingConfig,
): string | undefined {
    const tracking = findTrackedServerBranch(config, localBranch);
    return tracking.kind === "unclear" ? unclearTrackingMessage(localBranch) : undefined;
}

function unclearTrackingMessage(localBranch: string): string {
    return vscode.l10n.t(
        "The tracking setting of '{branch}' does not name exactly one branch on a remote, so IntelliGit cannot tell which branch on the server it is.",
        { branch: localBranch },
    );
}

/** Takes the branch a remote-tracking branch shows, or says why it shows no single one. */
function fromServerBranchMatch(
    match: ServerBranchMatch,
    trackingName: string,
): ServerBranchResolution {
    if (match.kind === "found") return validServerBranch(match.remote, match.branch, trackingName);
    if (match.kind === "none") {
        return {
            kind: "refused",
            message: vscode.l10n.t(
                "No remote's fetch setting maps a branch on the server to {branch}, so IntelliGit cannot tell which branch it is.",
                { branch: trackingName },
            ),
        };
    }
    return {
        kind: "refused",
        message: vscode.l10n.t(
            "The fetch settings map more than one branch on the server to {branch} ({candidates}), so IntelliGit cannot tell which one it is.",
            {
                branch: trackingName,
                candidates: match.candidates
                    .map(({ remote, ref }) => `${ref} (${remote})`)
                    .join(", "),
            },
        ),
    };
}

/** Refuses names that Git could read as options or that IntelliGit does not pass to Git. */
function validServerBranch(
    remote: string,
    remoteBranch: string,
    label: string,
): ServerBranchResolution {
    if (isValidRemoteName(remote) && isValidBranchNameValue(remoteBranch)) {
        return { kind: "resolved", remote, remoteBranch };
    }
    return {
        kind: "refused",
        message: vscode.l10n.t("unable to determine remote target for '{branch}'", {
            branch: label,
        }),
    };
}

/**
 * Finds the remote that should receive a branch push or fallback operation.
 *
 * Branch metadata wins when valid; otherwise the first configured Git remote is
 * used. Git failures are swallowed and reported as `null` because callers show
 * workflow-specific messages or prompt for alternate actions.
 */
export async function resolveRemoteName(
    branch: Branch,
    executor: GitExecutor,
): Promise<string | null> {
    if (branch.remote && isValidRemoteName(branch.remote)) return branch.remote;
    try {
        const raw = await executor.run(["remote"]);
        const remotes = raw
            .split("\n")
            .map((r) => r.trim())
            .filter(isValidRemoteName);
        return remotes[0] ?? null;
    } catch {
        return null;
    }
}

/**
 * Reads the parent commit hashes for a commit using `git rev-list --parents`.
 *
 * The returned array excludes the commit itself and preserves Git's parent
 * ordering for merge mainline prompts. Callers must validate untrusted hashes
 * before invoking this helper.
 */
export async function getCommitParentHashes(
    hash: string,
    executor: GitExecutor,
): Promise<string[]> {
    const raw = (await executor.run(["rev-list", "--parents", "-n", "1", hash])).trim();
    const parts = raw.split(/\s+/).filter(Boolean);
    return parts.slice(1);
}

/**
 * Reports whether a commit has multiple parents in the active repository.
 *
 * This propagates Git failures so history commands can block unsafe rebase or
 * edit workflows before they mutate commits.
 */
export async function isMergeCommitHash(hash: string, executor: GitExecutor): Promise<boolean> {
    return (await getCommitParentHashes(hash, executor)).length > 1;
}

/**
 * Checks whether a commit appears in IntelliGit's unpushed commit list.
 *
 * Hash comparisons allow abbreviated UI hashes while protecting exact full-hash
 * comparisons from prefix collisions.
 */
export async function isCommitUnpushed(hash: string, gitOps: GitOps): Promise<boolean> {
    const unpushed = await gitOps.getUnpushedCommitHashes();
    return unpushed.some((h) => isHashMatch(h, hash));
}

const REBASE_PUSH_REJECTION_PATTERNS = [
    "fetch first",
    "non-fast-forward",
    "remote contains work",
    "tip of your current branch is behind",
    "updates were rejected because",
];

/**
 * Detects push rejections that are safe to offer as a pull-rebase-then-push retry.
 *
 * This is a conservative string classifier for common Git non-fast-forward
 * messages, not a general transport error parser.
 */
export function isRebaseablePushRejection(error: unknown): boolean {
    const message = getErrorMessage(error).toLowerCase();
    const isRejectedPush =
        message.includes("failed to push some refs") || message.includes("updates were rejected");

    return (
        isRejectedPush &&
        message.includes("rejected") &&
        REBASE_PUSH_REJECTION_PATTERNS.some((pattern) => message.includes(pattern))
    );
}

/**
 * Prompts the user to rebase after a non-fast-forward push rejection and retries the push.
 *
 * The workflow mutates repository state by running `pull --rebase` and then the
 * caller-provided push retry inside a progress notification. Rebase and retry
 * failures are shown to the user and return `false` instead of propagating. The branch panel's
 * Push passes `inTurn`, which takes the repository's branch-click queue turn first, and `rebase`,
 * which checks the branch under the same lock as the rebase (#548).
 */
export async function promptRebaseAfterPushRejection(
    error: unknown,
    gitOps: GitOps,
    retryPush: () => Promise<void>,
    {
        inTurn = (run) => run(),
        rebase = async () => {
            await gitOps.pullRebase();
        },
    }: {
        inTurn?: (rebaseAndPush: () => Promise<void>) => Promise<void>;
        rebase?: () => Promise<void>;
    } = {},
): Promise<boolean> {
    if (!isRebaseablePushRejection(error)) return false;

    const rebaseLabel = vscode.l10n.t("Rebase and Push");
    const selection = await vscode.window.showWarningMessage(
        vscode.l10n.t(
            "Push rejected because the remote branch contains commits that are not in your local branch. Rebase and push now?",
        ),
        { modal: true },
        rebaseLabel,
    );
    if (selection !== rebaseLabel) return false;

    try {
        await inTurn(() =>
            runWithNotificationProgress(
                vscode.l10n.t("Rebasing and pushing current branch..."),
                async () => {
                    await rebase();
                    await retryPush();
                },
            ),
        );
        showTimedInformationMessage(vscode.l10n.t("Rebased and pushed current branch."));
    } catch (rebaseError) {
        const message = getErrorMessage(rebaseError);
        detach(
            vscode.window.showErrorMessage(
                vscode.l10n.t("Rebase and push failed: {message}", { message }),
            ),
        );
        return false;
    }

    return true;
}

/**
 * Counts how many commits would be affected by undoing from the selected commit to `HEAD`.
 *
 * A non-positive or unparsable Git result falls back to `1` so confirmation
 * prompts remain conservative instead of silently showing zero affected commits.
 */
export async function getUndoCommitCount(hash: string, executor: GitExecutor): Promise<number> {
    const raw = (await executor.run(["rev-list", "--count", `${hash}^..HEAD`])).trim();
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

/**
 * Prompts for the one-based mainline parent Git expects for merge-commit operations.
 *
 * Non-merge commits return `notMerge` without UI, and prompt cancellation returns
 * `cancelled`. Callers should not mutate history or file patches after a
 * cancelled result.
 */
export async function pickMainlineParent(
    hash: string,
    actionLabel: string,
    executor: GitExecutor,
    knownParents?: string[],
): Promise<MainlineParentPickResult> {
    const parents = knownParents ?? (await getCommitParentHashes(hash, executor));
    if (parents.length <= 1) return { kind: "notMerge" };

    const pick = await vscode.window.showQuickPick(
        parents.map((parent, idx) => ({
            label: vscode.l10n.t("Parent {number} ({short})", {
                number: idx + 1,
                short: parent.slice(0, 8),
            }),
            detail:
                idx === 0
                    ? vscode.l10n.t("Usually the target branch side of the merge.")
                    : vscode.l10n.t("Alternate merge parent."),
            parentNumber: idx + 1,
        })),
        {
            title: vscode.l10n.t("{action}: select mainline parent", {
                action: actionLabel,
            }),
            placeHolder: vscode.l10n.t("Pick the parent number to use with -m"),
        },
    );

    if (!pick) return { kind: "cancelled" };
    return { kind: "selected", parentNumber: pick.parentNumber };
}

/**
 * Result of resolving a branch checkout request against current worktree state. `untrackedRemote`
 * names the remote branch that was picked when the checkout landed on a same-name local branch
 * that does not track it.
 */
export type CheckoutBranchResult =
    | { kind: "checkedOut"; branch: string; untrackedRemote?: string }
    | { kind: "openWorktree"; branch: string; path: string };

/** The message for a finished checkout; it says when the branch does not track the remote branch. */
export function checkedOutMessage(
    result: Extract<CheckoutBranchResult, { kind: "checkedOut" }>,
): string {
    return result.untrackedRemote
        ? vscode.l10n.t(
              "Checked out {branch}. It does not track {remote}, so it may hold other commits.",
              { branch: result.branch, remote: result.untrackedRemote },
          )
        : vscode.l10n.t("Checked out {branch}", { branch: result.branch });
}

/** Returns an open-folder checkout result when Git would reject checking out a branch already in a worktree. */
function getOpenWorktreeCheckoutResult(branch: Branch): CheckoutBranchResult | undefined {
    if (!branch.isCheckedOutInWorktree || branch.isCurrentWorktree || !branch.worktreePath) {
        return undefined;
    }
    return { kind: "openWorktree", branch: branch.name, path: branch.worktreePath };
}

/**
 * Checks out a local branch or creates a tracking local branch for a remote branch selection.
 *
 * Branch names are validated before Git receives them. This mutates the working
 * tree and index through `git checkout`, and Git failures propagate for command
 * handlers to display with their own action context.
 */
export async function checkoutBranch(
    branch: Branch,
    currentBranches: Branch[],
    executor: GitExecutor,
): Promise<CheckoutBranchResult> {
    if (!branch.isRemote) {
        assertValidBranchName(branch.name);
        const openWorktreeResult = getOpenWorktreeCheckoutResult(branch);
        if (openWorktreeResult) return openWorktreeResult;
        // With "--" the name is never a file: a branch deleted just now must not restore one.
        await executor.run(["checkout", branch.name, "--"]);
        return { kind: "checkedOut", branch: branch.name };
    }

    const localName = getLocalNameFromRemote(branch.name, branch.remote);
    assertValidBranchName(branch.name, "remote branch name");
    assertValidBranchName(localName, "local branch name");
    const existingLocal = currentBranches.find((b) => !b.isRemote && b.name === localName);
    if (existingLocal) {
        assertValidBranchName(existingLocal.name);
        const openWorktreeResult = getOpenWorktreeCheckoutResult(existingLocal);
        if (openWorktreeResult) return openWorktreeResult;
        await executor.run(["checkout", existingLocal.name, "--"]);
        // The branch is never moved or re-pointed; the user is only told it may differ.
        return existingLocal.upstream === branch.name
            ? { kind: "checkedOut", branch: existingLocal.name }
            : { kind: "checkedOut", branch: existingLocal.name, untrackedRemote: branch.name };
    }

    // `checkout --track` stages the branch's files before Git finds that it cannot track the ref,
    // and leaves them staged. `branch --track` gives Git's verdict without touching HEAD, the
    // index or the files, so it runs first on a branch name only this call uses. Submodules are
    // left out: `--no-recurse-submodules` still makes the branch in them, these settings do not.
    // The user's hooks never see the probe, so a hook that allows only some branch names, or
    // refuses deletions, cannot block a checkout that works without it or keep the probe alive.
    // The real checkout runs them all.
    await executor.runWithinMutationGate(async (run) => {
        const probe = `intelligit-track-probe-${randomUUID()}`;
        const noHooks = await settingsWithoutHooks(run, probe);
        try {
            // The error shown to the user names the first two arguments, so the probe's
            // hooks path, which holds its name, comes after them.
            await run([
                "-c",
                "submodule.recurse=false",
                ...noHooks,
                "-c",
                "submodule.propagateBranches=false",
                "branch",
                "--track",
                "--",
                probe,
                branchRevision(branch),
            ]);
        } finally {
            await removeTrackingProbe(run, probe, noHooks);
        }
        // Named, since Git would take everything after the first slash, `sub/topic` for `team/sub/topic`.
        await run(["checkout", "--track", "-b", localName, branchRevision(branch)]);
    });
    return { kind: "checkedOut", branch: localName };
}

type RunGit = Parameters<Parameters<GitExecutor["runWithinMutationGate"]>[0]>[0];

/**
 * `-c` settings that keep the user's hooks out of one command: a hooks directory that does not
 * exist, for scripts in the hooks directory, and `enabled=false` for each hook set in config,
 * which `core.hooksPath` does not reach. `-c` splits at the first "=", so a hook whose name
 * holds one still runs; it can only refuse the probe, and with it the checkout.
 */
async function settingsWithoutHooks(run: RunGit, probe: string): Promise<string[]> {
    const settings = ["-c", `core.hooksPath=${path.join(tmpdir(), probe)}`];
    const keys = await run(
        ["config", "-z", "--name-only", "--get-regexp", String.raw`^hook\..*\.command$`],
        { expectedExitCodes: [0, 1] },
    );
    for (const key of keys.split("\0")) {
        const name = key.slice("hook.".length, -".command".length);
        if (key && !name.includes("=")) settings.push("-c", `hook.${name}.enabled=false`);
    }
    return settings;
}

/**
 * Removes the probe branch and its settings, which Git may have made even while refusing. Each
 * removal runs even if the other fails. A failure is only logged, so the caller still reports
 * Git's verdict on tracking.
 */
async function removeTrackingProbe(run: RunGit, probe: string, noHooks: string[]): Promise<void> {
    const ref = `refs/heads/${probe}`;
    try {
        const made = await run(["rev-parse", "--verify", "--quiet", ref], {
            expectedExitCodes: [0, 1],
        });
        if (made) await run([...noHooks, "update-ref", "-d", ref, made.trim()]);
    } catch (cleanupError) {
        console.error(
            "[IntelliGit] Could not remove the branch IntelliGit made to ask Git about tracking:",
            cleanupError,
        );
    }
    try {
        // The probe's name holds only letters, digits and dashes, so it is safe in a pattern.
        const settings = await run(["config", "--get-regexp", String.raw`^branch\.${probe}\.`], {
            expectedExitCodes: [0, 1],
        });
        if (settings) await run(["config", "--remove-section", `branch.${probe}`]);
    } catch (cleanupError) {
        console.error(
            "[IntelliGit] Could not remove the settings of the branch IntelliGit made to ask Git about tracking:",
            cleanupError,
        );
    }
}

/**
 * Builds the binary patch for a single file as changed by a commit.
 *
 * The commit hash and repository-relative file path are validated before Git is
 * invoked. A merge commit uses `parentNumber`, the parent the user's list compares with, or else
 * prompts for the mainline parent and returns `null` when cancelled; successful calls use
 * `--literal-pathspecs` and `--` so file names
 * are treated as data rather than Git pathspec expressions.
 */
export async function buildCommitFilePatch(
    commitHash: string,
    filePath: string,
    actionLabel: string,
    executor: GitExecutor,
    parentNumber?: number,
): Promise<string | null> {
    const validatedHash = commitHash.trim();
    if (!isValidGitHash(validatedHash)) {
        throw new Error("Invalid commit hash received for file change action.");
    }
    const safePath = assertRepoRelativePath(filePath);
    const parents = await getCommitParentHashes(validatedHash, executor);

    let baseRef: string;
    if (parents.length > 1 && parentNumber !== undefined) {
        // The parent the list showed; the change applied is the one the user looked at.
        if (parentNumber > parents.length) {
            throw new Error(`Commit ${validatedHash.slice(0, 8)} has no parent ${parentNumber}.`);
        }
        baseRef = `${validatedHash}^${parentNumber}`;
    } else if (parents.length > 1) {
        const result = await pickMainlineParent(validatedHash, actionLabel, executor, parents);
        if (result.kind === "cancelled") return null;
        baseRef = `${validatedHash}^${result.parentNumber}`;
    } else {
        baseRef = parents.length === 0 ? EMPTY_TREE_HASH : parents[0];
    }

    return executor.run([
        "--literal-pathspecs",
        "diff",
        "--binary",
        "--full-index",
        "--no-color",
        baseRef,
        validatedHash,
        "--",
        safePath,
    ]);
}

/**
 * Checks whether a local branch has already been merged into the current delete target.
 *
 * The target is the current branch when known or `HEAD` otherwise. Invalid names
 * throw before Git runs, while a failed ancestor check returns `merged: false`
 * so delete prompts can warn instead of assuming safety.
 */
export async function getLocalBranchMergeStatusForDelete(
    branchName: string,
    currentBranchName: string | null,
    executor: GitExecutor,
): Promise<{ merged: boolean; target: string }> {
    const target = currentBranchName?.trim() || "HEAD";
    assertValidBranchName(branchName);
    if (target !== "HEAD") {
        assertValidBranchName(target, "current branch name");
    }
    try {
        await executor.run(["merge-base", "--is-ancestor", branchName, target]);
        return { merged: true, target };
    } catch {
        return { merged: false, target };
    }
}

function unseenCommitsError(): Error {
    return new Error(
        vscode.l10n.t(
            "The branch has commits on the server that you may not have seen, so it was not deleted. Fetch and check them first.",
        ),
    );
}

/** Only a full hash: Git reads a short one as a tag or branch of that name, if there is one. */
const FULL_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Returns the commit the user saw; without one, nothing may be deleted on the server. */
function requireSeenHash(seenHash: string | undefined): string {
    if (seenHash && FULL_HASH.test(seenHash)) return seenHash;
    throw new Error(
        vscode.l10n.t(
            "The selected branch is no longer available. Refresh the repository and try again.",
        ),
    );
}

/**
 * Deletes a branch on the server, but only while it is still at `seenHash`, the commit the user
 * saw. Git checks that with the server, so commits pushed since then are never deleted.
 */
export async function deleteOnServer(
    executor: GitExecutor,
    { remote, remoteBranch }: { remote: string; remoteBranch: string },
    seenHash: string | undefined,
): Promise<void> {
    const lease = `--force-with-lease=refs/heads/${remoteBranch}:${requireSeenHash(seenHash)}`;
    try {
        await executor.run(["push", lease, remote, "--delete", `refs/heads/${remoteBranch}`]);
    } catch (error) {
        // Git's line about the branch starts with "!" and may be translated, except for these words.
        const output = getErrorMessage(error);
        // A remote can have several push addresses. When one of them did delete the branch (a line
        // that starts with "- ["), only Git's own lines tell what happened where.
        const deletedElsewhere = /^ *- \[/m.test(output);
        if (!deletedElsewhere && /^ *!.*\(stale info\)$/m.test(output)) throw unseenCommitsError();
        throw error;
    }
}

/**
 * Shows restore and tracked-branch cleanup actions for a branch marked as deleted.
 *
 * Restore creates a local branch at the recorded commit hash. Deleting a tracked
 * branch prompts modally and is refused when the server branch has commits that the
 * deleted branch did not have in the row the user clicked. All Git failures are
 * displayed to the user, and successful mutations request an IntelliGit refresh.
 * `config` must be read before the local branch was deleted, as Git deletes its tracking settings
 * with it. `getCurrentBranches` is read when the offer is shown and again when a choice takes its
 * turn. `refresh` is the repository refresh of the click that offered them, which ends the choice's
 * turn in that queue.
 */
export async function showDeletedBranchActions(
    branch: Branch,
    getCurrentBranches: () => Branch[],
    executor: GitExecutor,
    config: BranchMappingConfig,
    refresh: () => Promise<void>,
    inClickOrder: (run: () => Promise<void>) => Promise<void> = (run) => run(),
): Promise<void> {
    const restoreLabel = vscode.l10n.t("Restore");
    const deleteTrackedLabel = vscode.l10n.t("Delete Tracked Branch");
    const tracked = resolveTrackedRemoteBranch(branch, getCurrentBranches());
    const restorable = FULL_HASH.test(branch.hash);
    // The server delete is leased on the commit the user saw; a branch selected by name saw none.
    const buttons = [
        ...(restorable ? [restoreLabel] : []),
        ...(tracked && branch.seenHash ? [deleteTrackedLabel] : []),
    ];
    const action = await vscode.window.showInformationMessage(
        restorable
            ? vscode.l10n.t("Deleted: {branch}", { branch: branch.name })
            : vscode.l10n.t(
                  "Deleted: {branch}. Restore is not available, because its commit could not be read.",
                  { branch: branch.name },
              ),
        ...buttons,
    );
    if (action !== restoreLabel && action !== deleteTrackedLabel) return;

    // Both choices change the repository, so they take their turn in its branch-click queue when
    // the user picks them (#548). The turn reads the repository first, and that can fail.
    await inClickOrder(async () => {
        if (action === restoreLabel) {
            if (!isValidBranchNameValue(branch.name)) {
                detach(
                    vscode.window.showErrorMessage(
                        vscode.l10n.t("Cannot restore '{branch}': invalid branch name.", {
                            branch: branch.name,
                        }),
                    ),
                );
                return;
            }
            if (!FULL_HASH.test(branch.hash)) {
                detach(
                    vscode.window.showErrorMessage(
                        vscode.l10n.t(
                            "Cannot restore '{branch}': missing or invalid commit hash.",
                            {
                                branch: branch.name,
                            },
                        ),
                    ),
                );
                return;
            }
            try {
                // For a bare hash, `git branch` would take a tag of that name.
                await executor.run(["branch", branch.name, `${branch.hash}^{commit}`]);
                showTimedInformationMessage(
                    vscode.l10n.t("Restored {branch}", { branch: branch.name }),
                );
                await refresh();
            } catch (error) {
                const msg = getErrorMessage(error);
                detach(
                    vscode.window.showErrorMessage(
                        vscode.l10n.t("Restore failed: {message}", { message: msg }),
                    ),
                );
            }
            return;
        }

        if (action === deleteTrackedLabel && tracked) {
            const trackingName = `${tracked.remote}/${tracked.remoteBranch}`;
            const server = resolveTrackedServerBranch(branch.name, trackingName, config);
            if (server.kind === "refused") {
                detach(
                    vscode.window.showErrorMessage(
                        vscode.l10n.t("Delete tracked branch failed: {message}", {
                            message: server.message,
                        }),
                    ),
                );
                return;
            }
            assertValidRemoteName(server.remote);
            assertValidBranchName(server.remoteBranch, "remote branch name");
            const confirm = await vscode.window.showWarningMessage(
                vscode.l10n.t("Delete tracked branch '{remote}/{remoteBranch}'?", {
                    remote: server.remote,
                    remoteBranch: server.remoteBranch,
                }),
                { modal: true },
                deleteTrackedLabel,
            );
            if (confirm !== deleteTrackedLabel) return;

            try {
                await runWithNotificationProgress(
                    vscode.l10n.t("Deleting tracked branch {remote}/{remoteBranch}...", {
                        remote: server.remote,
                        remoteBranch: server.remoteBranch,
                    }),
                    async () => {
                        // Read at this turn: the tracking branch can have moved since the offer.
                        const known = getCurrentBranches().find(
                            (item) => item.isRemote && item.name === trackingName,
                        )?.hash;
                        // Not `branch.hash`: the deleted branch can have had commits the user never saw.
                        const seen = requireSeenHash(branch.seenHash);
                        const unseen =
                            known &&
                            (await executor.run(["rev-list", "-n", "1", known, `^${seen}`]));
                        if (unseen?.trim()) throw unseenCommitsError();
                        await deleteOnServer(executor, server, known);
                    },
                );
                showTimedInformationMessage(
                    vscode.l10n.t("Deleted tracked branch {remote}/{remoteBranch}", {
                        remote: server.remote,
                        remoteBranch: server.remoteBranch,
                    }),
                );
                await refresh();
            } catch (error) {
                const msg = getErrorMessage(error);
                detach(
                    vscode.window.showErrorMessage(
                        vscode.l10n.t("Delete tracked branch failed: {message}", { message: msg }),
                    ),
                );
            }
        }
    }).then(undefined, (error: unknown) => {
        const message = getErrorMessage(error);
        detach(
            vscode.window.showErrorMessage(
                action === restoreLabel
                    ? vscode.l10n.t("Restore failed: {message}", { message })
                    : vscode.l10n.t("Delete tracked branch failed: {message}", { message }),
            ),
        );
    });
}
