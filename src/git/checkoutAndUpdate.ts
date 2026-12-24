import { assertValidBranchName } from "../utils/gitRefs";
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
 * Fast-forwards `branch` to `fetchedTip` when that loses nothing, then checks it out.
 *
 * The supplied runner must be the ungated runner of a held mutation gate. A branch checked out in
 * any worktree, including this one, is refused: moving its ref would leave that worktree's files
 * and index describing the old commit. A symbolic branch is refused too: Git reports no worktree
 * for it even when its target is checked out, and `update-ref` would move that target. The ref
 * update is a compare-and-swap on the tip read here, so a concurrent writer makes it fail instead
 * of being overwritten.
 */
export async function fastForwardAndCheckoutWithinGate(
    run: RunGit,
    request: { branch: string; fetchedTip: string },
): Promise<FastForwardCheckoutResult> {
    const branch = assertValidBranchName(request.branch);
    if (!FULL_OBJECT_ID.test(request.fetchedTip)) {
        throw new Error("Invalid fetched commit for Checkout and Update.");
    }
    const ref = `refs/heads/${branch}`;
    const local = await readLocalBranch(run, ref);
    if (!local) return { kind: "refused", reason: "missing" };
    if (local.symref) return { kind: "refused", reason: "symbolic" };
    if (local.worktreePath) return { kind: "refused", reason: "checked-out" };
    const relation = await readRelation(run, local.tip, request.fetchedTip);
    let fastForwarded = false;
    if (relation === "fast-forward") {
        try {
            await run([
                "update-ref",
                "-m",
                "IntelliGit: fast-forward before checkout",
                ref,
                request.fetchedTip,
                local.tip,
            ]);
            fastForwarded = true;
        } catch (error) {
            return { kind: "failed", phase: "fast-forward", fastForwarded, error };
        }
    }
    try {
        // The trailing `--` keeps a file that shares the branch name from being read as a path.
        await run(["checkout", branch, "--"]);
    } catch (error) {
        return { kind: "failed", phase: "checkout", fastForwarded, error };
    }
    return relation === "diverged" ? { kind: "diverged" } : { kind: "checked-out", relation };
}
