import { assertValidBranchName, assertValidRemoteName } from "../utils/gitRefs";
import type { GitExecutor } from "./executor";

type RunGit = Parameters<Parameters<GitExecutor["runWithinMutationGate"]>[0]>[0];

/** How a local branch tip relates to the tip just fetched for its upstream. */
type BranchTipRelation = "equal" | "fast-forward" | "ahead" | "diverged";

/**
 * Outcome of the gated fast-forward and checkout.
 *
 * `diverged` means the branch is now checked out unchanged and still needs a rebase or merge,
 * which the caller runs through the Pull transaction. A failed checkout after a fast-forward keeps
 * the fast-forward: the branch only moved to a commit that contains it.
 */
export type FastForwardCheckoutResult =
    | { kind: "checked-out"; relation: Exclude<BranchTipRelation, "diverged"> }
    | { kind: "diverged" }
    | { kind: "refused"; reason: "missing" | "checked-out" | "symbolic" }
    | {
          kind: "failed";
          phase: "fast-forward" | "checkout";
          fastForwarded: boolean;
          error: unknown;
      };

const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Rejects anything but a full object ID, so a fetched commit can never be read as a ref or option. */
function assertFetchedTip(tip: string): string {
    if (!FULL_OBJECT_ID.test(tip))
        throw new Error("Invalid fetched commit for Checkout and Update.");
    return tip;
}

/** Reads the branch tip, the worktree, if any, that has it checked out, and its symref target. */
async function readLocalBranch(
    run: RunGit,
    ref: string,
): Promise<{ tip: string; worktreePath: string; symref: string } | undefined> {
    // The pattern also matches refs below `ref/`, so only the exact name is accepted.
    const output = await run([
        "for-each-ref",
        "--format=%(refname)%00%(objectname)%00%(worktreepath)%00%(symref)",
        ref,
    ]);
    for (const line of output.split("\n")) {
        const [name, tip, worktreePath, symref] = line.split("\0");
        if (name !== ref) continue;
        if (!tip || !FULL_OBJECT_ID.test(tip)) throw new Error(`Git reported no tip for ${ref}.`);
        return { tip, worktreePath: worktreePath ?? "", symref: symref ?? "" };
    }
    return undefined;
}

/** Counts commits on each side; unrelated histories are simply diverged. */
async function readRelation(
    run: RunGit,
    local: string,
    fetched: string,
): Promise<BranchTipRelation> {
    if (local === fetched) return "equal";
    const output = await run(["rev-list", "--left-right", "--count", `${local}...${fetched}`]);
    const [onlyLocal, onlyFetched] = output.trim().split(/\s+/).map(Number);
    if (!Number.isSafeInteger(onlyLocal) || !Number.isSafeInteger(onlyFetched)) {
        throw new Error("Git did not report how the branch relates to its upstream.");
    }
    if (onlyLocal === 0) return onlyFetched === 0 ? "equal" : "fast-forward";
    return onlyFetched === 0 ? "ahead" : "diverged";
}

/**
 * Checks out a local branch. Unlike `git checkout`, `git switch` itself refuses during a rebase,
 * merge, cherry-pick or revert, even one that another Git process started after the last check.
 */
async function switchToBranch(run: RunGit, branch: string): Promise<void> {
    await run(["switch", "--no-guess", branch]);
}

/**
 * Fast-forwards `branch` to `fetchedTip` when that loses nothing, then checks it out.
 *
 * The supplied runner must be the ungated runner of a held mutation gate. A branch checked out in
 * any worktree, including this one, is refused: moving its ref would leave that worktree's files
 * and index describing the old commit. A symbolic branch is refused too: Git reports no worktree
 * for it even when its target is checked out, and the ref write would move that target.
 *
 * The ref is written by fetching the commit from this repository. Unlike `update-ref`, fetch
 * checks in the same process that writes the ref that no worktree has the branch checked out, so
 * another Git process checking it out after the read above is refused too; and it only
 * fast-forwards, so a concurrent writer's commits are never discarded. Nothing is transferred,
 * because the commit is already here.
 */
export async function fastForwardAndCheckoutWithinGate(
    run: RunGit,
    request: { branch: string; fetchedTip: string },
): Promise<FastForwardCheckoutResult> {
    const branch = assertValidBranchName(request.branch);
    const fetchedTip = assertFetchedTip(request.fetchedTip);
    const ref = `refs/heads/${branch}`;
    const local = await readLocalBranch(run, ref);
    if (!local) return { kind: "refused", reason: "missing" };
    if (local.symref) return { kind: "refused", reason: "symbolic" };
    if (local.worktreePath) return { kind: "refused", reason: "checked-out" };
    const relation = await readRelation(run, local.tip, fetchedTip);
    let fastForwarded = false;
    if (relation === "fast-forward") {
        try {
            // No --update-head-ok, so a checked-out branch is refused. The other options keep fetch
            // configuration from touching FETCH_HEAD, tags, submodules or other refs, or from
            // starting maintenance.
            await run([
                "fetch",
                "--no-write-fetch-head",
                "--no-tags",
                "--no-recurse-submodules",
                "--no-prune",
                "--no-auto-maintenance",
                "--",
                ".",
                `${fetchedTip}:${ref}`,
            ]);
            fastForwarded = true;
        } catch (error) {
            return { kind: "failed", phase: "fast-forward", fastForwarded, error };
        }
    }
    try {
        await switchToBranch(run, branch);
    } catch (error) {
        return { kind: "failed", phase: "checkout", fastForwarded, error };
    }
    return relation === "diverged" ? { kind: "diverged" } : { kind: "checked-out", relation };
}

/**
 * Outcome of creating a tracking branch. `track` means the branch exists but its tracking may be
 * incomplete; `checkout` means it exists and tracks the remote branch but is not checked out, or
 * a checkout hook failed after the switch.
 */
export type CreateTrackingBranchResult =
    | { kind: "checked-out" }
    | { kind: "failed"; phase: "create" | "track" | "checkout"; error: unknown };

/**
 * Creates `branch` at the fetched commit, makes it track the remote branch, then checks it out.
 *
 * Tracking is written to the branch config instead of using `checkout --track`, which needs a
 * remote-tracking ref covered by the remote's fetch refspec; when the refspec leaves the branch
 * out, that ref is stale or missing even though the commit was fetched. `branch.autoSetupRebase`
 * is honored as `--track` would. Tracking is set before the checkout, so a failing checkout or
 * checkout hook still leaves a branch that Checkout and Update can update next time.
 */
export async function createTrackingBranchWithinGate(
    run: RunGit,
    request: { branch: string; fetchedTip: string; remote: string; remoteBranch: string },
): Promise<CreateTrackingBranchResult> {
    const branch = assertValidBranchName(request.branch);
    const remote = assertValidRemoteName(request.remote);
    const remoteBranch = assertValidBranchName(request.remoteBranch, "remote branch name");
    const fetchedTip = assertFetchedTip(request.fetchedTip);
    try {
        await run(["branch", "--no-track", "--", branch, fetchedTip]);
    } catch (error) {
        return { kind: "failed", phase: "create", error };
    }
    try {
        await run(["config", `branch.${branch}.remote`, remote]);
        await run(["config", `branch.${branch}.merge`, `refs/heads/${remoteBranch}`]);
        const autoSetupRebase = await run([
            "config",
            "--default",
            "never",
            "--get",
            "branch.autoSetupRebase",
        ]);
        if (["remote", "always"].includes(autoSetupRebase.trim())) {
            await run(["config", `branch.${branch}.rebase`, "true"]);
        }
    } catch (error) {
        return { kind: "failed", phase: "track", error };
    }
    try {
        await switchToBranch(run, branch);
    } catch (error) {
        return { kind: "failed", phase: "checkout", error };
    }
    return { kind: "checked-out" };
}
