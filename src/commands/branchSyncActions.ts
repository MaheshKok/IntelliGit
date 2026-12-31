// Branch actions that fetch one remote branch and then integrate it: Checkout and Update, and
// Pull into the current branch Using Rebase or Merge. Both reuse the Pull transaction for every
// step that can meet local changes or conflicts, and refresh the views once, at the end.

import * as vscode from "vscode";
import type {
    CreateTrackingBranchResult,
    FastForwardCheckoutResult,
} from "../git/checkoutAndUpdate";
import type { GitExecutor } from "../git/executor";
import type { GitOps } from "../git/operations";
import { readBranchMappingConfig, type BranchMappingConfig } from "../git/serverBranchMapping";
import type { PullUpdateStrategy } from "../git/updateWithLocalChanges";
import type { Branch } from "../types";
import { detach } from "../utils/detach";
import { getErrorMessage } from "../utils/errors";
import { assertValidBranchName, assertValidRemoteName } from "../utils/gitRefs";
import {
    runWithNotificationProgress,
    showTimedInformationMessage,
    showTimedWarningMessage,
} from "../utils/notifications";
import {
    checkedOutMessage,
    checkoutBranch,
    getLocalNameFromRemote,
    resolveServerBranch,
    resolveTrackedServerBranch,
    unclearTrackingRefusal,
    type ServerBranchResolution,
} from "../services/gitHelpers";
import { pullFromPanel, type PanelPullDeps } from "../views/commitPanelActions";
import { rejectWhenOperationInProgress } from "./operationFence";

/** Repository-bound services captured by the branch command registration. */
export interface BranchSyncDeps {
    executor: GitExecutor;
    gitOps: GitOps;
    getCurrentBranchName: () => string | undefined;
    getCurrentBranches: () => Branch[];
    openConflictSession: (labels: {
        sourceBranch?: string;
        targetBranch?: string;
    }) => Promise<void>;
    refreshConflictUi: () => Promise<void>;
    refreshRepository: () => Promise<void>;
    openWorktree: (branchName: string, worktreePath: string) => Promise<void>;
    /** Runs an accepted follow-up in the repository's branch-click queue; absent, it runs at once. */
    inClickOrder?: (run: () => Promise<void>) => Promise<void>;
    /** Says why and returns true while an operation into a changelist is unfinished (#642). */
    changelistOperationUnfinished: () => Promise<boolean>;
}

/** A remote branch named by its remote and its branch name on that remote. */
interface RemoteBranchTarget {
    remote: string;
    remoteBranch: string;
    /** Short remote-tracking name, such as `origin/feature`. */
    trackingName: string;
}

/** What Checkout and Update must do for the selected row, decided without running Git. */
export type CheckoutUpdatePlan =
    | { kind: "update-current"; branch: string }
    | { kind: "open-worktree"; branch: string; path: string }
    | { kind: "update"; branch: string; upstream: RemoteBranchTarget }
    | { kind: "create"; remoteRow: Branch; upstream: RemoteBranchTarget }
    | { kind: "refused"; message: string };

/** Adds the remote-tracking name to a resolved branch on the server; a refusal is kept. */
function toRemoteTarget(
    server: ServerBranchResolution,
    trackingName: string,
): RemoteBranchTarget | Extract<CheckoutUpdatePlan, { kind: "refused" }> {
    if (server.kind === "refused") return server;
    return { remote: server.remote, remoteBranch: server.remoteBranch, trackingName };
}

/** Plans the update of a local branch from the remote-tracking branch it is configured to track. */
function planLocal(
    branch: Branch,
    branches: Branch[],
    currentName: string | undefined,
    config: BranchMappingConfig,
): CheckoutUpdatePlan {
    if (branch.isCurrent || branch.name === currentName) {
        const refusal = unclearTrackingRefusal(branch.name, config);
        return refusal
            ? { kind: "refused", message: refusal }
            : { kind: "update-current", branch: branch.name };
    }
    if (branch.isCheckedOutInWorktree && !branch.isCurrentWorktree && branch.worktreePath) {
        return { kind: "open-worktree", branch: branch.name, path: branch.worktreePath };
    }
    if (!branch.upstream) {
        return {
            kind: "refused",
            message: vscode.l10n.t(
                "'{branch}' does not track a remote branch, so there is nothing to update it from. Use Checkout instead.",
                { branch: branch.name },
            ),
        };
    }
    const upstreamRow = branches.find(
        (candidate) => candidate.isRemote && candidate.name === branch.upstream,
    );
    if (!upstreamRow) {
        return {
            kind: "refused",
            message: vscode.l10n.t(
                "The upstream branch {upstream} of '{branch}' no longer exists. Use Checkout instead.",
                { upstream: branch.upstream, branch: branch.name },
            ),
        };
    }
    const upstream = toRemoteTarget(
        resolveTrackedServerBranch(branch.name, upstreamRow.name, config),
        upstreamRow.name,
    );
    if ("message" in upstream) return upstream;
    return { kind: "update", branch: branch.name, upstream };
}

/**
 * Decides what Checkout and Update does for a branch row.
 *
 * A remote row checks out the local branch of the same name when that branch tracks it, and
 * creates it otherwise. A same-name local branch that tracks something else is refused, because
 * updating it from this remote branch would change what it tracks. `config` names the branch on
 * the server that is fetched.
 */
export function planCheckoutAndUpdate(
    selected: Branch,
    branches: Branch[],
    currentName: string | undefined,
    config: BranchMappingConfig,
): CheckoutUpdatePlan {
    if (!selected.isRemote) return planLocal(selected, branches, currentName, config);
    const localName = getLocalNameFromRemote(selected.name, selected.remote);
    const local = branches.find((candidate) => !candidate.isRemote && candidate.name === localName);
    if (!local) {
        const upstream = toRemoteTarget(resolveServerBranch(selected.name, config), selected.name);
        return "message" in upstream ? upstream : { kind: "create", remoteRow: selected, upstream };
    }
    // With remotes `team` and `team/sub`, a branch that tracks `sub/topic` on `team` has the
    // upstream `team/sub/topic` too, so the remotes must also match.
    const tracksAnotherRemote = local.remote !== undefined && local.remote !== selected.remote;
    if (local.upstream !== selected.name || tracksAnotherRemote) {
        return {
            kind: "refused",
            message: vscode.l10n.t(
                "The local branch '{branch}' tracks another branch, not {upstream}. Use New Branch from {upstream} instead.",
                { branch: local.name, upstream: selected.name },
            ),
        };
    }
    return planLocal(local, branches, currentName, config);
}

/** Pull dependencies bound to the captured repository; conflicts open with the given labels. */
function pullDeps(deps: BranchSyncDeps, sourceLabel?: string): PanelPullDeps {
    return {
        gitOps: deps.gitOps,
        refreshData: deps.refreshRepository,
        fireWorkingTreeChanged: () => undefined,
        openConflictSession: async (context) => {
            await deps.openConflictSession({
                sourceBranch: sourceLabel ?? context.upstream,
                targetBranch: context.branch,
            });
            await deps.refreshConflictUi();
        },
    };
}

/**
 * Offers a plain checkout after the fetch failed. The offer is not awaited by the command, so an
 * accepted checkout takes its turn in the repository's branch-click queue then, and the operation
 * fence is checked again.
 */
function offerCheckoutOnly(deps: BranchSyncDeps, selected: Branch, error: unknown): void {
    const checkoutOnly = vscode.l10n.t("Checkout Only");
    const inClickOrder = deps.inClickOrder ?? ((run) => run());
    detach(
        vscode.window
            .showErrorMessage(
                vscode.l10n.t("Could not fetch {branch}, so nothing was changed: {message}", {
                    branch: selected.isRemote
                        ? selected.name
                        : (selected.upstream ?? selected.name),
                    message: getErrorMessage(error),
                }),
                checkoutOnly,
            )
            .then(async (choice) => {
                if (choice !== checkoutOnly) return;
                await inClickOrder(async () => {
                    // A failed refusal toast would otherwise reject with nothing handling it.
                    const refused = await rejectWhenOperationInProgress(deps.gitOps, (message) =>
                        detach(vscode.window.showErrorMessage(message)),
                    );
                    if (refused) return;
                    if (await deps.changelistOperationUnfinished()) return;
                    // The branch as Git lists it now: a worktree may have been made for it since.
                    const branches = deps.getCurrentBranches();
                    const branch = branches.find(
                        (candidate) =>
                            candidate.name === selected.name &&
                            candidate.isRemote === selected.isRemote,
                    );
                    if (!branch)
                        throw new Error(
                            vscode.l10n.t(
                                "The selected branch is no longer available. Refresh the repository and try again.",
                            ),
                        );
                    const result = await checkoutBranch(branch, branches, deps.executor);
                    if (result.kind === "openWorktree") {
                        await deps.openWorktree(result.branch, result.path);
                        return;
                    }
                    showTimedInformationMessage(checkedOutMessage(result));
                    await deps.refreshRepository();
                });
            }),
        (checkoutError) =>
            vscode.window.showErrorMessage(
                vscode.l10n.t("Checkout failed: {message}", {
                    message: getErrorMessage(checkoutError),
                }),
            ),
    );
}

/** Fetches one remote branch into a private ref and returns the fetched commit. */
function fetchUpstream(deps: BranchSyncDeps, upstream: RemoteBranchTarget): Promise<string> {
    return deps.gitOps.fetchRemoteBranch(
        assertValidRemoteName(upstream.remote),
        assertValidBranchName(upstream.remoteBranch, "remote branch name"),
    );
}

/**
 * Reads the settings that name the branches on the server. A failure is shown with `failed`, which
 * gets Git's message, and leaves nothing to act on.
 */
async function readMappingOrShow(
    deps: BranchSyncDeps,
    failed: (message: string) => string,
): Promise<BranchMappingConfig | undefined> {
    try {
        return await readBranchMappingConfig(deps.executor);
    } catch (error) {
        void vscode.window.showErrorMessage(failed(getErrorMessage(error)));
        return undefined;
    }
}

/** One progress notification for the whole fetch-then-checkout, so toasts do not stack up. */
function withCheckoutProgress<T>(branch: string, task: () => Promise<T>): Promise<T> {
    return runWithNotificationProgress(
        vscode.l10n.t("Checking out and updating {branch}...", { branch }),
        task,
    );
}

/** Reports the gated fast-forward and checkout, then integrates a diverged branch through Pull. */
async function updateAndCheckout(
    deps: BranchSyncDeps,
    selected: Branch,
    plan: Extract<CheckoutUpdatePlan, { kind: "update" }>,
): Promise<void> {
    const values = { branch: plan.branch, upstream: plan.upstream.trackingName };
    const outcome = await withCheckoutProgress(
        plan.branch,
        async (): Promise<
            | { fetchError: unknown }
            | { waited: true }
            | { forkPoint?: string; fetchedTip: string; result: FastForwardCheckoutResult }
        > => {
            let forkPoint: string | undefined;
            let fetchedTip: string;
            try {
                forkPoint = await deps.gitOps.readForkPoint(
                    plan.branch,
                    plan.upstream.trackingName,
                );
                fetchedTip = await fetchUpstream(deps, plan.upstream);
            } catch (fetchError) {
                return { fetchError };
            }
            // After the fetch, which can be slow enough for an operation to begin meanwhile.
            if (await deps.changelistOperationUnfinished()) return { waited: true };
            try {
                return {
                    forkPoint,
                    fetchedTip,
                    result: await deps.gitOps.fastForwardAndCheckout(plan.branch, fetchedTip),
                };
            } catch (error) {
                return {
                    forkPoint,
                    fetchedTip,
                    result: { kind: "failed", phase: "fast-forward", fastForwarded: false, error },
                };
            }
        },
    );
    if ("fetchError" in outcome) {
        offerCheckoutOnly(deps, selected, outcome.fetchError);
        return;
    }
    if ("waited" in outcome) return deps.refreshRepository();
    const { forkPoint, fetchedTip, result } = outcome;
    if (result.kind === "diverged") {
        // Pull refuses to integrate unless this branch is still checked out and its upstream is
        // still the fetched commit. It refreshes once when it runs; a refused or cancelled Pull
        // still leaves a new checkout.
        const pull = await pullFromPanel(pullDeps(deps, plan.upstream.trackingName), {
            source: { kind: "fetchedUpstream", branch: plan.branch, tip: fetchedTip, forkPoint },
        });
        if (pull === "not-started") await deps.refreshRepository();
        return;
    }
    if (result.kind === "checked-out") {
        showTimedInformationMessage(
            {
                equal: vscode.l10n.t("Checked out {branch}. It is already up to date.", values),
                "fast-forward": vscode.l10n.t(
                    "Checked out {branch} and updated it from {upstream}.",
                    values,
                ),
                ahead: vscode.l10n.t(
                    "Checked out {branch}. It is ahead of {upstream}, so there was nothing to update.",
                    values,
                ),
            }[result.relation],
        );
    } else if (result.kind === "refused") {
        showTimedWarningMessage(
            {
                missing: vscode.l10n.t(
                    "The selected branch is no longer available. Refresh the repository and try again.",
                ),
                "checked-out": vscode.l10n.t(
                    "'{branch}' is checked out in a worktree, so Checkout and Update left it unchanged.",
                    values,
                ),
                symbolic: vscode.l10n.t(
                    "'{branch}' is a symbolic reference to another branch, so Checkout and Update left it unchanged.",
                    values,
                ),
            }[result.reason],
        );
    } else {
        const message = getErrorMessage(result.error);
        void vscode.window.showErrorMessage(
            result.fastForwarded
                ? vscode.l10n.t(
                      "{branch} was updated from {upstream}, but checking it out failed: {message}",
                      { ...values, message },
                  )
                : vscode.l10n.t("Checkout and Update failed: {message}", { message }),
        );
    }
    // The fetch already moved the remote-tracking branch, so every outcome refreshes once.
    await deps.refreshRepository();
}

/**
 * Fetches a remote branch that has no local branch yet, then creates the local branch at the
 * fetched commit, makes it track the remote branch and checks it out.
 */
async function createAndCheckout(
    deps: BranchSyncDeps,
    plan: Extract<CheckoutUpdatePlan, { kind: "create" }>,
): Promise<void> {
    const branch = getLocalNameFromRemote(plan.remoteRow.name, plan.remoteRow.remote);
    const outcome = await withCheckoutProgress(
        branch,
        async (): Promise<
            { fetchError: unknown } | { waited: true } | CreateTrackingBranchResult
        > => {
            let fetchedTip: string;
            try {
                fetchedTip = await fetchUpstream(deps, plan.upstream);
            } catch (fetchError) {
                return { fetchError };
            }
            // After the fetch, which can be slow enough for an operation to begin meanwhile.
            if (await deps.changelistOperationUnfinished()) return { waited: true };
            try {
                return await deps.gitOps.createTrackingBranch({
                    branch,
                    fetchedTip,
                    remote: plan.upstream.remote,
                    remoteBranch: plan.upstream.remoteBranch,
                });
            } catch (error) {
                return { kind: "failed", phase: "create", error };
            }
        },
    );
    if ("fetchError" in outcome) {
        offerCheckoutOnly(deps, plan.remoteRow, outcome.fetchError);
        return;
    }
    if ("waited" in outcome) return deps.refreshRepository();
    if (outcome.kind === "checked-out") {
        showTimedInformationMessage(vscode.l10n.t("Checked out {branch}", { branch }));
    } else {
        const values = { branch, upstream: plan.upstream.trackingName };
        const message = getErrorMessage(outcome.error);
        void vscode.window.showErrorMessage(
            {
                create: vscode.l10n.t("Checkout failed: {message}", { message }),
                track: vscode.l10n.t(
                    "{branch} was created, but setting it to track {upstream} failed: {message}",
                    { ...values, message },
                ),
                checkout: vscode.l10n.t(
                    "{branch} was created to track {upstream}, but checking it out failed: {message}",
                    { ...values, message },
                ),
            }[outcome.phase],
        );
    }
    // The fetch can have moved the remote-tracking branch, and a failure can leave a new branch.
    await deps.refreshRepository();
}

/**
 * Checkout and Update: fetches only the selected branch's upstream, fast-forwards the local branch
 * when it is behind, and checks it out once. A diverged branch is checked out and then rebased or
 * merged through Pull with `intelligit.updateStrategy`; the current branch is simply pulled.
 */
export async function runCheckoutAndUpdate(
    deps: BranchSyncDeps,
    selected: Branch | undefined,
): Promise<void> {
    if (!selected) return;
    const config = await readMappingOrShow(deps, (message) =>
        vscode.l10n.t("Checkout and Update failed: {message}", { message }),
    );
    if (!config) return;
    const plan = planCheckoutAndUpdate(
        selected,
        deps.getCurrentBranches(),
        deps.getCurrentBranchName(),
        config,
    );
    switch (plan.kind) {
        case "update-current":
            if (await deps.changelistOperationUnfinished()) return;
            // Pull refuses if another branch was checked out since the branch list was read.
            await pullFromPanel(pullDeps(deps), {
                source: { kind: "upstream", branch: plan.branch },
            });
            return;
        case "open-worktree":
            await deps.openWorktree(plan.branch, plan.path);
            return;
        case "refused":
            showTimedWarningMessage(plan.message);
            return;
        case "create":
            await createAndCheckout(deps, plan);
            return;
        case "update":
            await updateAndCheckout(deps, selected, plan);
            return;
    }
}

/**
 * Pull into the current branch Using Rebase or Using Merge: fetches only the selected remote
 * branch and integrates it with the strategy the menu item names, ignoring
 * `intelligit.updateStrategy`. The current branch needs no upstream of its own.
 *
 * `seenCurrentBranch` is the branch the menu named as current (empty for a detached HEAD); Pull
 * refuses once another branch is checked out. Without it, from outside the menu, Pull goes into
 * whatever branch is checked out.
 */
export async function runPullIntoCurrent(
    deps: BranchSyncDeps,
    selected: Branch | undefined,
    strategy: PullUpdateStrategy,
    seenCurrentBranch?: string,
): Promise<void> {
    if (!selected?.isRemote) return;
    const config = await readMappingOrShow(deps, (message) =>
        vscode.l10n.t("Pull failed: {message}", { message }),
    );
    if (!config) return;
    const target = resolveServerBranch(selected.name, config);
    if (target.kind === "refused") {
        void vscode.window.showErrorMessage(target.message);
        return;
    }
    await pullFromPanel(pullDeps(deps, selected.name), {
        source: {
            kind: "remoteBranch",
            remote: target.remote,
            branch: target.remoteBranch,
            ...(seenCurrentBranch === undefined ? {} : { into: seenCurrentBranch }),
        },
        strategy,
    });
}
