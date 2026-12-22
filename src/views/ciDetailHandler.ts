// Host side of the Checks tab, shared by every webview host that renders the commit
// details pane. A reply is posted only while the world the request started in still
// exists: same repository on screen, same sign-in, same CI settings.

import { AsyncResource } from "node:async_hooks";
import * as vscode from "vscode";
import { isE2eControlChannelActive } from "../e2e/activationState";
import type { CiActionFenceStore } from "../services/commitChecks/ciActionFence";
import type { CiActionOutcome, CiRefreshingView } from "../services/commitChecks/ciActions";
import type {
    CiAnnotationsAccess,
    CiDiagnosticsTarget,
} from "../services/commitChecks/ciDiagnostics";
import type { CiGenerations, CiOperationContext } from "../services/commitChecks/ciGenerations";
import type { CiLogMemoryStore } from "../services/commitChecks/ciLogMemoryStore";
import type { CiLogTarget, DiscardNotice } from "../services/commitChecks/coordinator";
import {
    entryOf,
    outdatedCheckOf,
    snapshotOf,
    snapshotsSoFar,
    standInOf,
    withoutSnapshot,
} from "../services/commitChecks/detailService";
import type { CommitChecksFetchOptions } from "../services/commitChecks/service";
import type { CiActionRequest, CiLogJob } from "../services/commitChecks/types";
import { isValidGitHash } from "../services/gitHelpers";
import type {
    ChangedSinceGreen,
    ChangedSinceGreenRequest,
    LoadedCommit,
} from "../services/commitChecks/changedSinceGreen";
import type { CiHistory } from "../shared/ci/history";
import { PENDING_CHECK_RETRY_DELAYS_MS } from "../shared/ci/pollSchedule";
import type { CiRangeDiffFile, CommitCiDetail } from "../types";
import type { CommitCiDetailMessage } from "../webviews/protocol/commitCiMessages";
import type { CiBisectSource } from "../services/commitChecks/ciBisect";

/** What a host bisects with: its coordinator and the commits its Git Log has loaded. */
interface CiBisectAccess {
    source: CiBisectSource;
    loaded(): readonly LoadedCommit[];
}

/** What a host offers to answer a Checks tab request. */
export interface CommitCiDetailSource {
    /** Repository the host shows now; read again after every await. */
    repoKey(): string;
    generations?: CiGenerations;
    getDetail(
        hash: string,
        options: CommitChecksFetchOptions &
            DiscardNotice & {
                /** The view's own liveness check: false once it closed or moved on (#521). */
                isCurrent?: () => boolean;
                /** The view that asks; its newer read replaces this one as the scan's requester. */
                viewer?: object;
                /** When the view's request began: its older request landing late replaces none. */
                order?: number;
            },
        ctx: CiOperationContext,
        onScanUpdate?: (detail: CommitCiDetail) => void,
    ): Promise<CommitCiDetail | undefined>;
    /** The window's CI logs; absent = the host answers no log message. */
    logs?: CiLogAccess;
    /** CI write actions and their fences; absent = the host answers no action message. */
    actions?: CiActionAccess;
    /**
     * The snapshots the history tags compare with, and the cached first-parent line of the
     * loaded commits; absent = the host answers no history request.
     */
    history?: (
        parents: readonly string[],
        line: { hash: string; loaded: readonly LoadedCommit[] },
    ) => Promise<CiHistory>;
    /** "Changed since last green"; absent = the host answers no such request. */
    changedSinceGreen?: (
        request: ChangedSinceGreenRequest,
        repoKey: string,
    ) => Promise<ChangedSinceGreen | undefined>;
    /** Opens a file's diff between two revisions; absent = the host opens none. */
    openRangeDiff?: (fromRev: string, toRev: string, file: CiRangeDiffFile) => Promise<void>;
    /** HEAD's CI annotations; absent = replies carry none and the host opens none. */
    annotations?: CiAnnotationsAccess;
    /** "Find where CI broke"; absent = the host starts no bisect. */
    bisect?: CiBisectAccess;
}

/**
 * Refresh also reads HEAD's annotations again, so a failed read does not stay shown; the
 * detail shown once that read ends is posted again with the new view.
 */
async function rereadAnnotations(
    annotations: CiAnnotationsAccess | undefined,
    target: Omit<CiDiagnosticsTarget, "detail">,
    shown: () => CommitCiDetail | undefined,
    post: (detail: CommitCiDetail) => void,
): Promise<void> {
    const detail = shown();
    // A failed Refresh shows the cached detail, whose jobs may be stale: keep what is placed.
    if (!annotations || !detail || detail.refreshError !== undefined) return;
    await annotations.refresh({ ...target, detail });
    const latest = shown();
    if (latest) post(latest);
}

/**
 * The copy of the shown detail a view is sent. The annotations ride on it only, never on a
 * cached detail. The outdated check is read with no await before the post: another window's
 * re-run or cancel may have begun while the reply waited, or since the detail was first posted.
 */
function postedCopy(
    detail: CommitCiDetail,
    view: CommitCiDetail["annotations"] | undefined,
    outdated: (() => boolean) | undefined,
): CommitCiDetail {
    const annotated = view ? { ...detail, annotations: view } : detail;
    return !annotated.mayBeOld && outdated?.() === true
        ? { ...annotated, mayBeOld: true }
        : annotated;
}

/** A host's way to run CI write actions for the repository it shows. */
export interface CiActionAccess {
    /** The window's action fences; their changes re-post the shown detail. */
    fences: Pick<CiActionFenceStore, "fenceFor" | "onDidChange" | "onDidEnd">;
    run(
        hash: string,
        request: CiActionRequest,
        ctx: CiOperationContext,
        currentRepoKey: () => string,
    ): Promise<CiActionOutcome>;
    /**
     * The Refresh button: ends a "not seen yet" fence, then fetches with `force`. `view` is the
     * asking view's liveness check and identity, as its ordinary reads carry them (#527).
     */
    refresh(
        hash: string,
        ctx: CiOperationContext,
        onScanUpdate?: (detail: CommitCiDetail) => void,
        onDiscarded?: () => void,
        view?: CiRefreshingView,
    ): Promise<CommitCiDetail | undefined>;
    /** The docs page on tokens that can re-run or cancel; absent when it cannot be named. */
    helpUrl?: string;
}

/** A host's way to the window's log store for the repository it shows. */
interface CiLogAccess {
    store: CiLogMemoryStore;
    /** The store key and download record of a job's log; undefined when no provider has logs. */
    target(hash: string, job: CiLogJob, ctx: CiOperationContext): Promise<CiLogTarget | undefined>;
}

/** Checks tab requests begun in this window; ranks one view's requests (#527). */
let requestsBegun = 0;

/**
 * Validates a `requestCommitCiDetail` message, fetches the detail and posts the reply,
 * dropping it when the repository, sign-in or CI settings changed meanwhile. While a run's
 * failed-job overflow scan is running or paused, its progress is re-posted under the same
 * request id after each scan page and on the pending ladder until the scan finishes or stops,
 * or the loop is cancelled.
 *
 * @param source - The host's repository, generations and detail fetch.
 * @param msg - Untrusted webview message.
 * @param post - Delivers the reply to the webview that asked.
 * @param loops - The asking webview's loops; this request's loop replaces the running one.
 * @throws When a field of the message is malformed.
 */
export async function answerCommitCiDetailRequest(
    source: CommitCiDetailSource,
    msg: Record<string, unknown>,
    post: (reply: CommitCiDetailMessage) => void,
    loops: CommitCiDetailLoops,
): Promise<void> {
    const { requestId, repoKey, hash, force } = msg;
    if (typeof requestId !== "number" || !Number.isSafeInteger(requestId)) {
        throw new Error("Invalid CI detail request id.");
    }
    if (typeof repoKey !== "string") throw new Error("Invalid CI detail repository.");
    if (typeof hash !== "string" || !isValidGitHash(hash)) {
        throw new Error("Invalid CI detail hash.");
    }
    if (force !== undefined && typeof force !== "boolean") {
        throw new Error("Invalid CI detail force flag.");
    }
    // The Checks tab switch (see `isChecksTabEnabled` in the webview's checksTabState.ts): while
    // the tab is hidden, no message may start a CI detail fetch or its overflow scan.
    if (!isE2eControlChannelActive()) return;
    if (repoKey !== source.repoKey()) return;
    const stopped = loops.start(requestId, `${repoKey}\n${hash}`);
    // Taken before any await, so a request that waits longer than a newer one still ranks below it.
    const order = ++requestsBegun;
    const watched = loops.watched();
    const ctx: CiOperationContext = source.generations?.capture(repoKey) ?? {
        repoKey,
        authGeneration: 0,
        lifecycleGeneration: 0,
    };
    const inContext = (): boolean => {
        const currentRepoKey = source.repoKey();
        return source.generations
            ? source.generations.isCurrent(ctx, currentRepoKey)
            : repoKey === currentRepoKey;
    };
    const isCurrent = (): boolean => !stopped.aborted && inContext();
    // The liveness this request's reads hand the coordinator: this view's newer request for the
    // same commit keeps it, so the scan goes on until that request takes it over (#526).
    const stillWatched = (): boolean => !watched.aborted && inContext();
    // Each overflow-scan page re-posts at once while this request is still the loop's newest,
    // and becomes the shown detail a fence change re-posts. A reply or page waits on the
    // merge-rule read and the account check after its snapshot is built, so they can arrive out
    // of order, and an old entry's page can reach a newer read's hooks: one whose snapshot is
    // older than the shown one is dropped. Unnumbered ones (no provider, a sign-in failure, a
    // fence re-post of the shown copy) are posted as they come. The number ranks only the data:
    // what a dropped one says about the request itself still reaches the view on the shown data,
    // unless the shown data is newer than the dropped one's. A failed Refresh's outcome stays on
    // every later update of the same cache entry and goes with the first one of a newer entry.
    // A reply or page carries the fence of the moment it was built, so every post takes the
    // store's live fence instead, with no await.
    // A read that ran out of account tries says how many copies had been served when it began
    // (#504): it is shown unless the view already shows a copy served since.
    const fences = source.actions?.fences;
    let detail: CommitCiDetail | undefined;
    let newest = -1;
    let shownEntry: unknown;
    // Notes a failed Refresh's outcome, even on an update dropped here or below. False for an
    // out-of-tries error older than the shown data, which rings the doorbell below instead: the
    // account changed since that data was read, so only a fresh read can say what is current.
    const admits = (
        update: CommitCiDetail | undefined,
        outcome: ReturnType<typeof requestOutcome>,
    ): boolean => {
        if (outcome) refreshFailed = true;
        const standIn = update && standInOf(update);
        if (update && standIn) {
            if (newest > standIn.snapshot) {
                ring(update);
                return false;
            }
            newest = standIn.snapshot;
        }
        return true;
    };
    // The shown detail's outdated check, kept here because the shown copy drops it.
    let shownCheck: (() => boolean) | undefined;
    let held: ReturnType<typeof requestOutcome>;
    // Set when any update carries a failed Refresh's outcome, even one dropped below for newer data.
    let refreshFailed = false;
    // Notes the cache entry an update belongs to and its failed Refresh's outcome, which every
    // later copy of that entry carries.
    const noteEntry = (entry: unknown, outcome: ReturnType<typeof requestOutcome>): void => {
        if (entry !== shownEntry) held = undefined;
        shownEntry = entry;
        held = outcome ?? held;
    };
    const show = (update: CommitCiDetail | undefined): void => {
        if (!isCurrent()) return;
        const snapshot = update && snapshotOf(update);
        const entry = update && entryOf(update);
        const outcome = update && requestOutcome(update);
        if (!admits(update, outcome)) return;
        let next = update;
        if (snapshot !== undefined && snapshot <= newest) {
            // The same served copy can reach this request twice (a re-read and a listed Refresh's hooks).
            if (snapshot === newest || !outcome || !detail || entry !== shownEntry) return;
            next = { ...detail, ...outcome };
        } else if (snapshot !== undefined) {
            newest = snapshot;
        }
        // A re-post of the shown copy, or a dropped page's outcome on it, keeps the shown check.
        if (next === update && update !== detail) shownCheck = outdatedCheckOf(update);
        if (entry !== undefined) {
            noteEntry(entry, outcome);
            if (held && next) next = { ...next, ...held };
        }
        detail =
            next &&
            withoutSnapshot(fences ? withFence(next, fences.fenceFor(repoKey, hash)) : next);
        const posted =
            detail && postedCopy(detail, source.annotations?.viewFor(repoKey, hash), shownCheck);
        post({ type: "commitCiDetail", requestId, repoKey, hash, detail: posted ?? null });
        // A late post (a doorbell or fence re-read, a scan page) can show a scan running after the
        // ladder ended. Its end may be posted to another requester only (#519), unless it was the
        // commit's last scan (#533), so re-reads follow it.
        if (answered) ladder();
    };
    // A scan update's account-changed error (#504) is never shown: a reply built before the scan
    // stopped may still be on its way, and only a read begun after the stop can say what the
    // signed-in account sees. So it refuses every copy served so far and makes sure one re-read
    // starts now; one already out gets one more queued behind it. Only that re-read's own failure
    // is shown: its out-of-tries error, or the error itself when it comes back empty.
    let rang: CommitCiDetail | undefined;
    let rereading = false;
    let rereadAgain = false;
    // Bound to this request's own async context: a scan update arrives inside the scan's account
    // scope, and a read started there is refused once that account has changed.
    const rereadAfterError = AsyncResource.bind((): void => {
        if (rereading) {
            rereadAgain = true;
            return;
        }
        rereading = true;
        void (async () => {
            try {
                // A re-read that fails keeps the one queued behind it; a closed view starts no more.
                do {
                    rereadAgain = false;
                    const shownBefore = newest;
                    let reply: CommitCiDetail | undefined;
                    try {
                        reply = await source.getDetail(
                            hash,
                            { force: false, isCurrent: stillWatched, viewer: loops, order },
                            ctx,
                            onScan,
                        );
                    } catch {
                        reply = undefined;
                    }
                    // An empty reply keeps a copy served since this attempt began.
                    if (reply) showReply(reply);
                    else if (newest === shownBefore) show(rang);
                } while (rereadAgain && isCurrent());
            } finally {
                rereading = false;
            }
        })();
    });
    const ring = (update: CommitCiDetail): void => {
        if (!isCurrent()) return;
        rang = withoutSnapshot(update);
        newest = Math.max(newest, snapshotsSoFar());
        rereadAfterError();
    };
    // The only error a scan update carries is the account-changed one.
    const onScan = (update: CommitCiDetail): void => {
        if (update.error === undefined) show(update);
        else ring(update);
    };
    // A read's reply no newer than a shown account-changed error is not shown (#504 F-a): it may
    // be older than data this view has seen replaced. It rings a fresh read instead, whose
    // failure shows that same error again. Its failed Refresh's outcome still counts.
    const showReply = (reply: CommitCiDetail | undefined): void => {
        const shown = detail;
        const number = reply && snapshotOf(reply);
        if (
            !reply ||
            !shown ||
            number === undefined ||
            number > newest ||
            reply.error !== undefined ||
            shown.error === undefined
        ) {
            show(reply);
            return;
        }
        // Without an outcome it notes nothing: another entry would drop the shown one's held outcome.
        const outcome = requestOutcome(reply);
        if (outcome) {
            refreshFailed = true;
            noteEntry(entryOf(reply), outcome);
        }
        ring(shown);
    };
    const read = async (
        fetch: (
            onScanUpdate: (update: CommitCiDetail) => void,
            onDiscarded: () => void,
        ) => Promise<CommitCiDetail | undefined>,
        postEmpty = true,
    ): Promise<void> => {
        let discarded = false;
        const reply = await fetch(onScan, () => (discarded = true));
        // A discarded read (#522) says nothing about the commit: the view keeps what it shows and
        // the ladder goes on. With nothing shown yet, its empty reply is posted as before.
        if (discarded && detail !== undefined) return;
        if (reply !== undefined || postEmpty) showReply(reply);
    };
    const reread = (postEmpty = true): Promise<void> =>
        read(
            (onScanUpdate, onDiscarded) =>
                source.getDetail(
                    hash,
                    { force: false, onDiscarded, isCurrent: stillWatched, viewer: loops, order },
                    ctx,
                    onScanUpdate,
                ),
            postEmpty,
        );
    // Until a commit's last scan ends its pages reach only the newest requester and the failed
    // Refreshes (#533), and a stop can be lost on its way (#519), so while a scan runs its progress
    // is also re-read and re-posted under the same request id until it ends. A newer request or a
    // hidden tab stops the loop, its pending wait included, and the loop ends on a shown error, not
    // on a rejected read. A view whose
    // Refresh failed keeps the error shown and re-checks only while a scan runs: the loop's reads
    // are never forced, so a failed Refresh is never retried on its own, and its error stays shown
    // over every copy of the same entry until newer data or the next request. Not awaited by the
    // request; bound to its async context, as a post from a scan page runs inside the scan's
    // account scope.
    let answered = false;
    let laddering = false;
    const scanShown = (): boolean => scanInProgress(detail) && detail?.error === undefined;
    const ladder = AsyncResource.bind((): void => {
        if (laddering || !isCurrent()) return;
        laddering = true;
        void (async () => {
            try {
                for (let rung = 0; scanShown(); rung += 1) {
                    const delays = PENDING_CHECK_RETRY_DELAYS_MS;
                    await sleep(delays[Math.min(rung, delays.length - 1)], stopped);
                    // A post during the wait (a retire, the scan's last page) may have ended it.
                    if (!isCurrent() || !scanShown()) return;
                    try {
                        await reread();
                    } catch {
                        // Says nothing about the commit, like a discarded read (#522): go on.
                    }
                    if (!isCurrent()) return;
                }
            } finally {
                laddering = false;
            }
        })();
    });
    // Listening before the first read: a publication between the first reply and the end of
    // this request is re-posted, not lost.
    if (source.annotations && !stopped.aborted) {
        const changed = source.annotations.onDidChange(() => {
            if (!stopped.aborted && detail) show(detail);
        });
        stopped.addEventListener("abort", () => changed.dispose(), { once: true });
    }
    try {
        await read((onScanUpdate, onDiscarded) =>
            force === true && source.actions
                ? source.actions.refresh(hash, ctx, onScanUpdate, onDiscarded, {
                      isCurrent: stillWatched,
                      viewer: loops,
                      order,
                  })
                : source.getDetail(
                      hash,
                      {
                          force: force === true,
                          onDiscarded,
                          isCurrent: stillWatched,
                          viewer: loops,
                          order,
                      },
                      ctx,
                      onScanUpdate,
                  ),
        );
        if (!isCurrent()) return;
        if (force === true) {
            // A failed Refresh whose reply was withheld shows an error without its refreshError.
            const shownUnlessFailed = () =>
                refreshFailed && detail?.error !== undefined ? undefined : detail;
            await rereadAnnotations(
                source.annotations,
                { repoKey, hash, ctx },
                shownUnlessFailed,
                show,
            );
            if (!isCurrent()) return;
        }
        if (source.actions) {
            repostOnFenceChange(source.actions.fences, stopped, repoKey, hash, {
                shown: () => detail,
                post: show,
                refetch: () => reread(false),
            });
        }
    } finally {
        // Also when the request throws: the scan it may have shown still needs its re-checks
        // (#531). A stopped request, or one that shows no scan, starts none.
        answered = true;
        ladder();
    }
}

/**
 * One per webview: the scan re-post loop of its newest Checks tab request. A newer request,
 * a cancel for that request (tab hidden, pane gone) or the view's disposal stops it.
 */
export class CommitCiDetailLoops {
    private current: { requestId: number; controller: AbortController } | undefined;
    private interest: { subject: string; controller: AbortController } | undefined;

    /**
     * Stops the running loop and returns the signal that stops this request's loop. A `subject`
     * different from the newest request's ends the view's interest in that one (see watched()).
     */
    start(requestId: number, subject?: string): AbortSignal {
        this.current?.controller.abort();
        if (this.interest?.subject !== subject) {
            this.interest?.controller.abort();
            this.interest =
                subject === undefined ? undefined : { subject, controller: new AbortController() };
        }
        const controller = new AbortController();
        this.current = { requestId, controller };
        return controller.signal;
    }

    /**
     * Aborts once the view stops watching the subject of its newest request: a request for
     * another subject, a cancel, or the view's disposal. A newer request for the same subject
     * keeps it, unlike start()'s signal (#526). So a view that re-asks for the same subject
     * without a cancel keeps the older requests' reads live too, as every read was before #521.
     */
    watched(): AbortSignal {
        return this.interest?.controller.signal ?? AbortSignal.abort();
    }

    /**
     * Stops the loop of `requestId` if it is still the newest; a late cancel is ignored.
     *
     * @param requestId - Untrusted id from a `cancelCommitCiDetail` message.
     * @throws When the id is not a safe integer.
     */
    cancel(requestId: unknown): void {
        if (typeof requestId !== "number" || !Number.isSafeInteger(requestId)) {
            throw new Error("Invalid CI detail request id.");
        }
        if (this.current?.requestId === requestId) this.dispose();
    }

    /** Stops whatever loop is running (the view was disposed). */
    dispose(): void {
        this.current?.controller.abort();
        this.current = undefined;
        this.interest?.controller.abort();
        this.interest = undefined;
    }
}

/** Waits `ms`, or less when `signal` aborts first; never leaves a timer or listener behind. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(finish, ms);
        signal.addEventListener("abort", finish, { once: true });
        function finish(): void {
            clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            resolve();
        }
    });
}

/**
 * Re-posts the shown detail under the request's id while it is the newest: a fence switching
 * to "not seen yet" re-posts it (the post takes the new label) with no request; a fence that ended re-reads
 * it (from the cache the ending fetch filled), since the shown copy predates that fetch.
 */
function repostOnFenceChange(
    fences: CiActionAccess["fences"],
    stopped: AbortSignal,
    repoKey: string,
    hash: string,
    view: {
        shown(): CommitCiDetail | undefined;
        post(detail: CommitCiDetail): void;
        /** Reads the detail again and posts it unless something newer was posted meanwhile. */
        refetch(): Promise<void>;
    },
): void {
    if (stopped.aborted) return;
    const changed = fences.onDidChange((change) => {
        const shown = view.shown();
        if (stopped.aborted || !shown || change.repoKey !== repoKey || change.hash !== hash) return;
        view.post(shown);
    });
    const ended = fences.onDidEnd(async (endedHash) => {
        if (stopped.aborted || endedHash !== hash) return;
        await view.refetch();
    });
    stopped.addEventListener(
        "abort",
        () => {
            changed.dispose();
            ended.dispose();
        },
        { once: true },
    );
}

/** `detail` with `actionFence` in place of the fence it carried; none removes it. */
function withFence(
    detail: CommitCiDetail,
    actionFence: CommitCiDetail["actionFence"],
): CommitCiDetail {
    const next = { ...detail };
    delete next.actionFence;
    if (actionFence) next.actionFence = actionFence;
    return next;
}

/**
 * What a reply says about its own request rather than the CI data it shows: a failed Refresh's
 * error and the sign-in host it routes to. Every other field (runs, checks, coverage, outcome,
 * the merge marks of the reply's own rule read) belongs to the data. Undefined when none.
 */
function requestOutcome(
    update: CommitCiDetail,
): Pick<CommitCiDetail, "refreshError" | "signInHost"> | undefined {
    if (update.refreshError === undefined) return undefined;
    return {
        refreshError: update.refreshError,
        ...(update.signInHost !== undefined && { signInHost: update.signInHost }),
    };
}

/** Whether a run is still looking for failed jobs past its page bound. */
function scanInProgress(detail: CommitCiDetail | undefined): boolean {
    return (
        detail?.runs.some(
            ({ failedScan }) => failedScan?.state === "running" || failedScan?.state === "paused",
        ) ?? false
    );
}

/** Opens the Settings editor on the commit-checks settings (the Checks tab's turned-off state). */
export async function openCommitChecksSettings(): Promise<void> {
    await vscode.commands.executeCommand(
        "workbench.action.openSettings",
        "intelligit.commitChecks",
    );
}
