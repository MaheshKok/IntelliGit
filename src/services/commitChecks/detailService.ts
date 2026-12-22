// Shared CI detail cache, a sibling of CommitChecksService with the same L1, in-flight,
// generation, per-key fence and persistence pattern. Kept separate on purpose so the
// persisted snapshot path does not move for one new consumer; the tests mirror the
// snapshot service's generation and in-flight tests so the two cannot drift silently.

import { randomUUID } from "node:crypto";
import type { ProviderCiCapabilities } from "../../shared/ci/capabilities";
import { hasUnfinishedWork, isCompleteDetail } from "../../shared/ci/completion";
import type { CiFailedScan, CiJob, CommitCiDetail, CommitCiDetailData } from "../../types";
import { PERSISTED_MAX_AGE_MS, isHeldStamp, type CiActionFenceStore } from "./ciActionFence";
import { UsualDurationCache } from "./ciTiming";
import type { CiTrace, CiTraceOutcome, CiTraceReason } from "./ciTrace";
import type { CiDetailPersistentCache, StampedDetail } from "./detailPersistentCache";
import type { PersistentWrite } from "./persistentCache";
import type {
    CommitChecksFetchOptions,
    FetchOptionsAtRuntime,
    StampedFetchOptions,
} from "./service";
import type { CiDetailFetch, CiFailedScanCursor, CiFailedScanPage } from "./types";

interface DetailEntry {
    data: CommitCiDetailData;
    fetchedAt: number;
    /** The store's clear generation the entry was read or fetched under. */
    storeGeneration: string | undefined;
    /** Its cache key and every generation it was read or fetched under; see isStillServable. */
    readUnder: { readonly key: string; readonly generation: Generation };
    /** The commit's stamp when the entry's fetch started. */
    stamp: string | undefined;
    /** Failed-job overflow scans by run id; in memory only, never persisted. */
    scans?: Map<string, ScanState>;
    /**
     * Set while the save's confirmation runs: every view waits for it. `"held"` once a scan page
     * arrived meanwhile and was not posted.
     */
    confirming?: true | "held";
}

/** Progress of one run's overflow scan; carried across refetches of the same run attempt. */
interface ScanState {
    cursor: CiFailedScanCursor;
    found: CiJob[];
    state: CiFailedScan["state"];
    error?: string;
    /** True while a page loop runs, so a refetch never starts a second one. */
    active: boolean;
    /** When the last gate cooldown ends; read once the scan is paused. */
    pausedUntil?: number;
    /** Another attempt's data was seen: the detail stays incomplete and the scan is never resumed. */
    remoteChanged?: true;
    /** A Refresh was clicked while the page now out was read: its error is read again (#529). */
    refreshed?: true;
}

/** How the detail service reads overflow-scan pages for a key and tells the view that watches. */
export interface CiFailedScanHooks {
    readonly continueScan: (cursor: CiFailedScanCursor) => Promise<CiFailedScanPage>;
    /** False once the operation that asked may no longer publish. */
    readonly isCurrent: () => boolean;
    /** Receives the detail again after every scan page. */
    readonly onUpdate?: (detail: CommitCiDetail) => void;
    /**
     * The view that asked: its newer request replaces this one as the key's requester (#526).
     * Hooks naming no view are replaced by any newer requester.
     */
    readonly viewer?: object;
    /** When the view's request began: its older request landing late replaces none (#527). */
    readonly order?: number;
}

/** A requester of a key: its scan hooks and where its detail is shown. */
interface ScanRequester {
    hooks: CiFailedScanHooks;
    serve: CiDetailServeContext;
}

/** This service's clear count, the key's invalidate count and the store's clear generation. */
type Generation = readonly [number, number, string | undefined];

/** The fetcher of a cache-only read; `cacheOnly` stops before it can run. */
const neverFetched = (): Promise<never> => Promise.reject(new Error("not cached"));

/**
 * When a served detail's snapshot was built, counted across the window. Every snapshot is of the
 * key's current entry, so a higher number never holds older data, whichever entry it came from.
 * A symbol key, so JSON never saves or posts it.
 */
const SNAPSHOT = Symbol("ciDetailSnapshot");
let snapshots = 0;

/**
 * The cache entry a served detail was built from: two copies with the same entry hold the same
 * CI data (scan progress aside), and another entry is newer data. A symbol key, like SNAPSHOT.
 */
const ENTRY = Symbol("ciDetailEntry");

/** What a read hands back before the read-time values are attached; never cached. */
type ServedDetailData = CommitCiDetailData &
    Pick<CommitCiDetail, "refreshError"> & {
        readonly [SNAPSHOT]?: number;
        readonly [ENTRY]?: DetailEntry;
    };

/** The snapshot number of a served detail or scan page; undefined when it was not served here. */
export function snapshotOf(detail: CommitCiDetail): number | undefined {
    return (detail as { readonly [SNAPSHOT]?: number })[SNAPSHOT];
}

/** The cache entry of a served detail or scan page; undefined when it was not served here. */
export function entryOf(detail: CommitCiDetail): unknown {
    return (detail as { readonly [ENTRY]?: unknown })[ENTRY];
}

/**
 * Says, when called, whether a re-run or cancel may have outdated a served detail since it was
 * read (see {@link CommitCiDetail.mayBeOld}). A symbol key, like SNAPSHOT: a view keeps it
 * beside the copy it shows and calls it at every post, since another window can act while a
 * reply waits or before a re-post.
 */
const OUTDATED = Symbol("ciDetailOutdated");

/** The outdated check of a served detail or scan page; undefined when it was not served here. */
export function outdatedCheckOf(detail: CommitCiDetail | undefined): (() => boolean) | undefined {
    return (detail as { readonly [OUTDATED]?: () => boolean } | undefined)?.[OUTDATED];
}

/**
 * The snapshot count when a read that ran out of account tries began: a view showing a copy
 * numbered higher shows newer data than the error. A symbol key, like SNAPSHOT.
 */
const STAND_IN = Symbol("ciDetailStandIn");

/** The mark on an out-of-tries error; see STAND_IN. */
export interface CiStandIn {
    readonly snapshot: number;
}

/** The snapshot count so far: every copy served from now on is numbered higher. */
export function snapshotsSoFar(): number {
    return snapshots;
}

/** `error` marked as standing in for whatever was served up to `asOf` (snapshotsSoFar). */
export function standingInAsOf(error: CommitCiDetail, asOf: number): CommitCiDetail {
    const standIn: CiStandIn = { snapshot: asOf };
    return { ...error, [STAND_IN]: standIn } as CommitCiDetail;
}

/** What a posted error stands in for; undefined when it is not such an error. */
export function standInOf(detail: CommitCiDetail): CiStandIn | undefined {
    return (detail as { readonly [STAND_IN]?: CiStandIn })[STAND_IN];
}

/** A copy of `detail` without its snapshot number, cache entry, outdated check and stand-in mark. */
export function withoutSnapshot(detail: CommitCiDetail): CommitCiDetail {
    const next: CommitCiDetail & {
        [SNAPSHOT]?: number;
        [ENTRY]?: unknown;
        [OUTDATED]?: unknown;
        [STAND_IN]?: unknown;
    } = { ...detail };
    delete next[SNAPSHOT];
    delete next[ENTRY];
    delete next[OUTDATED];
    delete next[STAND_IN];
    return next;
}

/** Values attached to every served detail at read time, never cached. */
export interface CiDetailServeContext {
    readonly repoKey: string;
    /** From the installed provider object. */
    readonly capabilities: ProviderCiCapabilities;
}

/** How long an incomplete detail stays fresh in memory, unless `ttlMs` overrides it. */
export const DETAIL_PENDING_TTL_MS = 30_000;

/** The most details kept in memory, unless `maxEntries` overrides it. */
export const MAX_DETAIL_ENTRIES = 1_000;

/** Runtime and persistent detail cache tuning. */
export interface CommitCiDetailServiceOptions {
    /** TTL for incomplete details (including an incomplete failure or unknown settlement). */
    ttlMs?: number;
    /** TTL for no-check details. */
    noneTtlMs?: number;
    /** TTL for unavailable details. */
    unavailableTtlMs?: number;
    /** Maximum in-memory entries. */
    maxEntries?: number;
    /** Injectable clock for tests. */
    now?: () => number;
    /** Cross-session store for complete, fully covered details. */
    persistentCache?: CiDetailPersistentCache;
    /** Token-free diagnostic trace. */
    trace?: CiTrace;
    /**
     * Action fences: a fenced commit is served from L1 only with the pending TTL, every
     * fetched detail is checked for the action's evidence, the fence is attached, and the
     * commit is fetched again once its fence ends.
     */
    fences?: Pick<
        CiActionFenceStore,
        "isFenced" | "fenceFor" | "resolve" | "onDidEnd" | "sequence" | "stampOf" | "stamps"
    >;
    /** K23 baselines of running runs; omitted = kept in memory only. */
    usualDurations?: UsualDurationCache;
}

/** Shared in-memory CI detail cache with in-flight de-dupe and a per-key fence. */
export class CommitCiDetailService {
    private readonly cache = new Map<string, DetailEntry>();
    private readonly inflight = new Map<string, Promise<ServedDetailData>>();
    // Each view's newest requester per key, newest last, so a scan page reaches a view still
    // open on it however many others asked since (#526). A requester joining drops the stale ones
    // and its own view's older one: at most one per open view, plus the newest if it names none.
    private readonly scanHooks = new Map<string, ScanRequester[]>();
    // Requesters whose read failed while a scan ran: every later page of the key reaches them
    // too, even after a newer requester takes the hooks.
    private readonly failedRefreshHooks = new Map<string, CiFailedScanHooks[]>();
    // The copy the listed hooks last got, so a drop retires the scans they were shown, whatever
    // entry the cache holds by then; kept only while it shows a scan still running or paused.
    private readonly failedRefreshShown = new Map<string, ServedDetailData>();
    // Grows by one entry per invalidated key (a write action), never per fetch.
    private readonly keyGenerations = new Map<string, number>();
    // Keys whose saved copy invalidate() failed to delete: not read again until a window
    // reload, after which the old copy is readable again until the next save replaces it.
    private readonly undeletedSaves = new Set<string>();
    private readonly pendingTtlMs: number;
    private readonly noneTtlMs: number;
    private readonly unavailableTtlMs: number;
    private readonly maxEntries: number;
    private readonly now: () => number;
    private readonly persistentCache?: CiDetailPersistentCache;
    private readonly trace?: CiTrace;
    private readonly fences?: CommitCiDetailServiceOptions["fences"];
    /** K23 baselines, cleared with the details. */
    readonly usualDurations: UsualDurationCache;
    // False once a clear() failed: the store may still hold another account's entries.
    private persistentReadable = Promise.resolve(true);
    private generation = 0;
    // Fence ends seen so far, and the count at each commit's latest end (one per action).
    private fenceEndCount = 0;
    private readonly fenceEnds = new Map<string, number>();
    // Commits whose stored entries may predate an ended action, with that end's count:
    // never read from the store until that end's removal succeeds.
    private readonly staleStored = new Map<string, number>();

    /**
     * Creates the shared detail cache.
     *
     * @param options - TTL, capacity, clock, persistence and trace overrides.
     */
    constructor(options: CommitCiDetailServiceOptions = {}) {
        this.pendingTtlMs = options.ttlMs ?? DETAIL_PENDING_TTL_MS;
        this.noneTtlMs = options.noneTtlMs ?? 60 * 60 * 1000;
        this.unavailableTtlMs = options.unavailableTtlMs ?? 15 * 60 * 1000;
        this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? MAX_DETAIL_ENTRIES));
        this.now = options.now ?? Date.now;
        this.persistentCache = options.persistentCache;
        this.trace = options.trace;
        this.fences = options.fences;
        this.usualDurations = options.usualDurations ?? new UsualDurationCache({ now: this.now });
        this.fences?.onDidEnd((hash) => this.fenceEnded(hash));
    }

    /**
     * Returns a cached detail or runs one shared fetch for the key, with the read-time
     * values attached.
     *
     * @param key - Detail cache key (`<snapshot key>#detail`).
     * @param fetchDetail - Fetcher invoked only on cache and in-flight miss. A rejection
     *   caches nothing and reaches every caller sharing the fetch.
     * @param serve - Capabilities and repository attached to the served detail.
     * @param options - `force` bypasses L1 and L2 but still joins a post-fence fetch; `hash`
     *   names the commit.
     * @param confirm - Runs once a fetched detail is saved. A rejection removes exactly
     *   that saved detail from L1 and L2 (never a newer one) and reaches every caller
     *   sharing the fetch.
     * @param scan - Reads failed-job pages past the page bound for the cursors the fetch
     *   returns; the latest call's hooks receive every later scan page for the key, and so do
     *   the hooks of a call whose read failed while a scan ran, until the scans end.
     */
    getOrFetch(
        key: string,
        fetchDetail: () => Promise<CiDetailFetch>,
        serve: CiDetailServeContext,
        options: StampedFetchOptions,
        confirm?: () => Promise<void>,
        scan?: CiFailedScanHooks,
    ): Promise<CommitCiDetail>;
    // Untyped callers may omit the options; with stamps on, a fetch then throws.
    async getOrFetch(
        key: string,
        fetchDetail: () => Promise<CiDetailFetch>,
        serve: CiDetailServeContext,
        options: FetchOptionsAtRuntime = {},
        confirm?: () => Promise<void>,
        scan?: CiFailedScanHooks,
    ): Promise<CommitCiDetail> {
        const requesters = this.scanHooks.get(key) ?? [];
        if (scan && !requesters.some((each) => newerOfSameView(each.hooks, scan))) {
            // Hooks naming no view may stay current after their view closed, so any newer
            // requester replaces them, as before #526.
            const kept = requesters.filter(
                (each) =>
                    each.hooks.viewer !== undefined &&
                    each.hooks.viewer !== scan.viewer &&
                    each.hooks.isCurrent(),
            );
            this.scanHooks.set(key, [...kept, { hooks: scan, serve }]);
        }
        const retry = this.noteRefresh(key, options);
        let data = await this.getData(key, fetchDetail, serve, options, confirm, retry);
        if (scan && data.refreshError !== undefined) {
            // A page may have landed since the failed reply was built, before these hooks were
            // listed: a reply of the entry still cached is rebuilt from it in this same step.
            // A reply whose entry was cleared or replaced meanwhile lists nothing for the key,
            // and shows its scans stopped: no page of that entry will reach it.
            const entry = this.cache.get(key);
            if (entry && data[ENTRY] === entry) {
                data = failedRefreshCopy(entry, {
                    refreshError: data.refreshError,
                    ...(data.signInHost !== undefined && { signInHost: data.signInHost }),
                });
                const listed = this.failedRefreshHooks.get(key) ?? [];
                if (showsScanning(data) && !listed.some((each) => newerOfSameView(each, scan))) {
                    // A view's newer failed Refresh replaces its older one, which stays current.
                    const live = listed.filter(
                        (each) =>
                            (scan.viewer === undefined || each.viewer !== scan.viewer) &&
                            each.isCurrent(),
                    );
                    this.failedRefreshHooks.set(key, [...live, scan]);
                    this.failedRefreshShown.set(key, data);
                }
            } else {
                data = stopScans(data);
            }
        }
        return this.attachNow(data, serve);
    }

    /**
     * False once a store clear, this window's invalidate() or clear() of its key, or a re-run or
     * cancel in any window, came after the entry `detail` was served from was read; true for a
     * detail this service did not serve.
     *
     * @param detail - A detail this service served.
     */
    isStillServable(detail: CommitCiDetail): boolean {
        const entry = (detail as ServedDetailData)[ENTRY];
        return (
            entry === undefined ||
            (this.isServable(entry) &&
                this.isCurrentGeneration(entry.readUnder.key, entry.readUnder.generation))
        );
    }

    /**
     * {@link attach} with this window's fence for the commit, marked as possibly old while
     * another window's re-run or cancel is starting (a held stamp with no fence here) or once
     * the served entry is no longer servable.
     */
    private attachNow(data: ServedDetailData, serve: CiDetailServeContext): CommitCiDetail {
        const { hash } = data;
        const entry = data[ENTRY];
        const outdated = (): boolean =>
            (!this.fences?.fenceFor(serve.repoKey, hash) && isHeldStamp(this.stampOf(hash))) ||
            (entry !== undefined && !this.isServable(entry));
        const attached: CommitCiDetail & { [OUTDATED]: () => boolean } = {
            ...attach(data, serve, this.fences?.fenceFor(serve.repoKey, hash)),
            [OUTDATED]: outdated,
        };
        return outdated() ? { ...attached, mayBeOld: true } : attached;
    }

    private async getData(
        key: string,
        fetchDetail: () => Promise<CiDetailFetch>,
        serve: CiDetailServeContext,
        options: FetchOptionsAtRuntime,
        confirm: (() => Promise<void>) | undefined,
        retry: ReadonlyMap<string, ScanState> | undefined,
    ): Promise<ServedDetailData> {
        const cached = this.cache.get(key);
        // An entry still confirming its save is joined below, never served before it passes.
        if (
            !options.force &&
            cached &&
            !cached.confirming &&
            this.isFresh(cached) &&
            this.isServable(cached)
        ) {
            this.touch(key, cached);
            this.traceOutcome("hit-l1", cached.data, serve);
            this.startScans(key, cached);
            return served(cached);
        }
        const inflight = this.joinable(key, options);
        if (inflight) {
            // The fetch joined may be an ordinary one, which leaves a stopped scan stopped.
            return retry ? inflight.then((data) => this.retryScans(key, data, retry)) : inflight;
        }
        if (!options.force && this.persistentCache) {
            const readGeneration = this.captureGeneration(key);
            const readFenceEnds = this.fenceEndCount;
            const stored = await this.getPersisted(key);
            if (stored && this.isStoredReadCurrent(key, stored, readGeneration, readFenceEnds)) {
                const persisted = stored.data;
                // A forced refresh that started or finished during the read is newer than the
                // saved copy; one still confirming its save is joined, never served early.
                const running = this.joinable(key, options);
                if (running) return running;
                // Only a cache-only read gets here while a refresh runs: it takes the saved copy
                // as it was, never the refresh's answer.
                const newer = this.cache.get(key);
                if (newer && newer !== cached) {
                    if (!this.inflight.has(key) && this.isFresh(newer) && this.isServable(newer)) {
                        this.traceOutcome("hit-l1", newer.data, serve);
                        this.startScans(key, newer);
                        return served(newer);
                    }
                    // The newer entry expired while the read waited: fetch, never fall back.
                } else {
                    const entry: DetailEntry = {
                        data: persisted,
                        fetchedAt: this.now(),
                        storeGeneration: readGeneration[2],
                        readUnder: { key, generation: readGeneration },
                        stamp: stored.stamp,
                    };
                    this.keepStoredRead(key, entry);
                    this.traceOutcome("hit-l2", persisted, serve);
                    return served(entry);
                }
            }
        }
        const newerInflight = this.joinable(key, options);
        if (newerInflight) return newerInflight;
        if (options.cacheOnly) throw new Error("not cached");
        const generation = this.captureGeneration(key);
        let stamp = this.captureStamp(options);
        let fenceEnds = this.fenceEndCount;
        const fenceSequence = this.fences?.sequence();
        const startedAt = this.now();
        // A fence that ended during the fetch, or a re-run or cancel in any window, means the
        // answer may predate the action. A fetch older than a stored copy's lifetime is never
        // kept: the stamp cleanup may have deleted a newer stamp so that "none" matches again.
        const isCurrent = (data: CommitCiDetailData): boolean =>
            this.isCurrentGeneration(key, generation) &&
            !this.fenceEndedSince(data.hash, fenceEnds) &&
            this.stampOf(options.hash) === stamp &&
            this.now() - startedAt <= PERSISTED_MAX_AGE_MS;
        const request = fetchDetail()
            .then(async ({ scanCursors, sessionOnly, ...data }): Promise<ServedDetailData> => {
                if (isCurrent(data)) {
                    // Ends the fences this detail shows took effect before the save below
                    // is queued (they leave memory synchronously, and stamp the commit
                    // again); never rejects. This detail is the evidence, so the end it
                    // causes does not outdate it; the stamp was unchanged until here.
                    const endsBefore = this.fenceEndCount;
                    void this.fences?.resolve(serve.repoKey, data.hash, data, fenceSequence);
                    stamp = this.stampAfterResolve(options.hash, stamp, endsBefore);
                    fenceEnds = this.fenceEndCount;
                    const previous = this.cache.get(key);
                    if (
                        data.outcome === "unavailable" &&
                        previous &&
                        this.keepsOnFailedRefresh(previous, data, options.force) &&
                        previous.data.outcome !== "unavailable"
                    ) {
                        // A failed refresh must not blank the tree: keep the earlier entry as is.
                        this.traceOutcome("failed", data, serve);
                        // The sign-in host rides along so an action can route to sign-in.
                        return {
                            ...served(previous),
                            refreshError: data.error ?? "",
                            ...(data.signInHost === undefined
                                ? {}
                                : { signInHost: data.signInHost }),
                        };
                    }
                    const entry: DetailEntry = {
                        data,
                        fetchedAt: this.now(),
                        storeGeneration: generation[2],
                        readUnder: { key, generation },
                        stamp,
                        scans: carryScans(data, scanCursors, previous, stamp, retry),
                        ...(confirm && { confirming: true as const }),
                    };
                    this.cache.set(key, entry);
                    this.retireDisplacedScans(key, entry);
                    this.evictOldest();
                    this.traceOutcome(
                        isCompleteDetail(data) ? "fetched" : "incomplete",
                        data,
                        serve,
                    );
                    // The write is queued before any later delete or clear, so it cannot land
                    // after one; a fence during it already dropped the L1 entry set above.
                    // With `confirm`, the save stays unreadable until it passes, so a failed
                    // removal after a rejection still leaves nothing readable.
                    const writeId = confirm ? randomUUID() : undefined;
                    const storageFailed = (): void =>
                        this.traceOutcome("failed", data, serve, "storage");
                    await this.persist(
                        key,
                        data,
                        entry.fetchedAt,
                        { generation: generation[2], id: writeId, stamp },
                        storageFailed,
                        sessionOnly,
                    );
                    await this.confirmSaved(key, entry, confirm, writeId, storageFailed);
                    // Cleared in the same step as the fan-out below, so no scan page posts the
                    // entry in between and then the fan-out posts it again.
                    const held = entry.confirming === "held";
                    delete entry.confirming;
                    if (isCurrent(data)) {
                        // A scan that finds its run changed must start a new fetch, not join this one.
                        if (this.inflight.get(key) === request) this.inflight.delete(key);
                        this.startScans(key, entry);
                        // Read before the fan-out, which may drop the list.
                        const listed = this.failedRefreshHooks.get(key) ?? [];
                        const reply = this.fanOutFetched(key, entry, data, serve);
                        // The held pages reached no view, and a finished scan sends none later.
                        // The reply's snapshot, so a view that also gets the reply drops one.
                        if (held) this.tellRequesters(key, entry, reply[SNAPSHOT], listed);
                        return reply;
                    }
                }
                this.traceOutcome("discarded-generation", data, serve);
                // Another window's clear() leaves this request in the map; a retry must not join it.
                if (this.inflight.get(key) === request) this.inflight.delete(key);
                // invalidate() or clear() superseded this result: its callers get the newer one.
                return this.getData(key, fetchDetail, serve, options, confirm, retry);
            })
            .finally(() => {
                if (this.inflight.get(key) === request) this.inflight.delete(key);
            });
        this.inflight.set(key, request);
        return request;
    }

    /**
     * The reply of a fetch whose entry is now cached, after the listed hooks of failed Refreshes
     * are told. A failed Refresh's hooks would otherwise keep showing the entry this one replaced.
     * None is skipped: the newest requester may never have joined this fetch. The same served copy
     * is the reply, so a view that gets both drops one.
     * A failed normal read holds no data, so it must not blank their tree; they get their tree
     * with its orphaned scan stopped, and the list stays for the next entry that does hold data.
     */
    private fanOutFetched(
        key: string,
        entry: DetailEntry,
        data: CommitCiDetailData,
        serve: CiDetailServeContext,
    ): ServedDetailData {
        if (!this.failedRefreshHooks.has(key)) return served(entry);
        if (data.outcome === "unavailable") {
            this.retireFailedRefreshHooks(key);
            return served(entry);
        }
        const reply = failedRefreshCopy(entry);
        this.updateFailedRefreshHooks(key, reply, serve, undefined);
        return reply;
    }

    /**
     * A fresh cached detail (L1, then the persistent store) with the read-time values attached,
     * or `undefined` on a miss. Never starts a fetch, so a miss leaves the in-flight map as it was.
     *
     * @param key - Detail cache key (`<snapshot key>#detail`).
     * @param serve - Capabilities and repository attached to the served detail.
     */
    async getCached(key: string, serve: CiDetailServeContext): Promise<CommitCiDetail | undefined> {
        try {
            return await this.getOrFetch(key, neverFetched, serve, { cacheOnly: true });
        } catch {
            return undefined;
        }
    }

    /**
     * Drops one key from L1, the in-flight map and the persistent store. A fetch that
     * started before this call neither caches its result nor is joined by a later one.
     *
     * @param key - Detail cache key.
     * @param keepStopped - The HEAD monitor's drop, no re-run or cancel: a scan stopped on an
     *   error page stays stopped for the next fetch (#529).
     */
    async invalidate(key: string, keepStopped = false): Promise<void> {
        const dropped = this.cache.get(key);
        this.keyGenerations.set(key, (this.keyGenerations.get(key) ?? 0) + 1);
        this.retireFailedRefreshHooks(key);
        this.cache.delete(key);
        const scans = keepStopped ? stoppedScans(dropped) : undefined;
        if (dropped && scans?.size) {
            // Left as a failed fetch leaves it, already expired: never served, only carried from.
            const data = { ...dropped.data, outcome: "unavailable" as const };
            this.cache.set(key, { ...dropped, data, fetchedAt: -Infinity, scans });
        }
        this.inflight.delete(key);
        // An open view keeps its place: its older request may be the one that fetches next (#529).
        const open = (this.scanHooks.get(key) ?? []).filter((each) => each.hooks.isCurrent());
        if (open.length > 0) this.scanHooks.set(key, open);
        else this.scanHooks.delete(key);
        this.failedRefreshHooks.delete(key);
        this.failedRefreshShown.delete(key);
        try {
            await this.persistentCache?.delete(key);
        } catch (error) {
            this.undeletedSaves.add(key);
            throw error;
        }
    }

    /** Clears every detail after auth or settings changes; late results are dropped. */
    clear(): void {
        this.generation += 1;
        this.cache.clear();
        this.inflight.clear();
        this.scanHooks.clear();
        this.failedRefreshHooks.clear();
        this.failedRefreshShown.clear();
        this.usualDurations.clear();
        const clear = this.persistentCache?.clear();
        if (clear) {
            this.persistentReadable = clear.then(
                () => true,
                () => false,
            );
        }
    }

    /** Settles once the stored copy's latest `clear()` has finished writing, failed or not. */
    async whenClearSettled(): Promise<void> {
        await this.persistentReadable;
    }

    /**
     * A commit's fence ended: what was fetched or saved while it was fenced may be the
     * pre-action answer (also one another window saved), so it is dropped and fetched again.
     * Returns the stored entries' removal; a rejection keeps the fence stored.
     */
    private fenceEnded(hash: string): Promise<void> | undefined {
        this.fenceEndCount += 1;
        this.fenceEnds.set(hash, this.fenceEndCount);
        for (const [key, entry] of this.cache) {
            if (entry.data.hash !== hash) continue;
            // No page of the dropped entry reaches the listed views of failed Refreshes, and one
            // may not listen for this end yet. The list stays, so the next fetch reaches them.
            this.retireFailedRefreshHooks(key);
            this.cache.delete(key);
        }
        const end = this.fenceEndCount;
        this.staleStored.set(hash, end);
        return this.persistentCache?.deleteHash(hash).then(
            () => {
                if (this.staleStored.get(hash) === end) this.staleStored.delete(hash);
            },
            (error: unknown) => {
                this.trace?.({ kind: "detail", outcome: "failed", reason: "storage", hash });
                throw error;
            },
        );
    }

    private fenceEndedSince(hash: string, count: number): boolean {
        return (this.fenceEnds.get(hash) ?? 0) > count;
    }

    // A read queued before invalidate() or clear() still sees the old entry, and a fenced
    // commit's stored entry may predate the action, as may one whose commit was stamped
    // again while the read waited.
    private isStoredReadCurrent(
        key: string,
        stored: StampedDetail,
        readGeneration: Generation,
        readFenceEnds: number,
    ): boolean {
        const { hash } = stored.data;
        return (
            this.isCurrentGeneration(key, readGeneration) &&
            !this.fences?.isFenced(hash) &&
            !this.fenceEndedSince(hash, readFenceEnds) &&
            !this.staleStored.has(hash) &&
            stored.stamp === this.stampOf(hash)
        );
    }

    // Another window's clear() bumps only the store's shared generation, not this service's.
    private captureGeneration(key: string): Generation {
        return [this.generation, this.keyGenerations.get(key) ?? 0, this.storeGeneration()];
    }

    private isCurrentGeneration(key: string, captured: Generation): boolean {
        const current = this.captureGeneration(key);
        return current.every((part, index) => part === captured[index]);
    }

    private storeGeneration(): string | undefined {
        return this.persistentCache?.generation();
    }

    /**
     * False once a clear() or a re-run or cancel in any window, visible here, came after the
     * entry's fetch started.
     */
    private isServable(entry: DetailEntry): boolean {
        return (
            entry.storeGeneration === this.storeGeneration() &&
            entry.stamp === this.stampOf(entry.data.hash)
        );
    }

    /**
     * A held answer past the pending time may be the old one: a failed refresh drops it. A failed
     * read that is no refresh keeps the entry only while it has a running or paused scan, watched
     * or not (#531), and not when it asks for a sign-in, which the Checks tab offers only in place
     * of the tree.
     */
    private keepsOnFailedRefresh(
        entry: DetailEntry,
        failed: CommitCiDetailData,
        forced: boolean | undefined,
    ): boolean {
        return (
            (forced === true || (failed.signInHost === undefined && hasOpenScan(entry))) &&
            this.isServable(entry) &&
            (!isHeldStamp(entry.stamp) || this.isFresh(entry))
        );
    }

    private stampOf(hash: string | undefined): string | undefined {
        return hash === undefined ? undefined : this.fences?.stampOf(hash);
    }

    /**
     * The stamp to save a resolved detail under: read again only when the resolve ended a
     * fence in this window, whose new token this window's own pending write holds. Any other
     * change since the fetch started (another window's end, say) outdates the detail.
     */
    private stampAfterResolve(
        hash: string | undefined,
        captured: string | undefined,
        endsBefore: number,
    ): string | undefined {
        return this.fenceEndCount === endsBefore ? captured : this.stampOf(hash);
    }

    /** How long a complete detail lives: the store's max age, also with no store attached. */
    private maxAge(): number {
        return this.persistentCache?.maxAge() ?? PERSISTED_MAX_AGE_MS;
    }

    /** The commit's stamp as a fetch starts; with stamps on, an unnamed commit is a bug. */
    private captureStamp(options: FetchOptionsAtRuntime): string | undefined {
        if (options.hash === undefined && this.fences?.stamps()) {
            throw new Error("A CI detail fetch must name its commit.");
        }
        return this.stampOf(options.hash);
    }

    /**
     * The fetch running for `key`, to join. A cache-only read never joins one: it reads the
     * stored copy without waiting, or misses.
     */
    private joinable(
        key: string,
        options: CommitChecksFetchOptions,
    ): Promise<ServedDetailData> | undefined {
        return options.cacheOnly ? undefined : this.inflight.get(key);
    }

    /** Keeps an entry read from the store in L1, unless a refresh running for it fills L1. */
    private keepStoredRead(key: string, entry: DetailEntry): void {
        if (this.inflight.has(key)) return;
        // The stored copy replaces the entry the listed hooks were shown.
        const current = this.cache.get(key);
        if (current && current !== entry) this.retireFailedRefreshHooks(key);
        this.cache.set(key, entry);
        this.evictOldest();
    }

    private isFresh(entry: DetailEntry): boolean {
        const ageMs = this.now() - entry.fetchedAt;
        // A re-run or cancel the provider has not shown yet: any answer may be the old one.
        if (this.fences?.isFenced(entry.data.hash)) return ageMs < this.pendingTtlMs;
        // Fetched while another window's re-run or cancel is held: it may be the old answer.
        if (isHeldStamp(entry.stamp)) return ageMs < this.pendingTtlMs;
        // Judged on what is served: a scan can complete a detail whose stored data is not.
        // No older than a stored copy may be: a commit stamp is kept past that age, so an
        // entry fetched before a deleted stamp has expired by the time it could match again.
        if (isCompleteDetail(served(entry))) return ageMs <= this.maxAge();
        if (entry.data.outcome === "none") return ageMs < this.noneTtlMs;
        if (entry.data.outcome === "unavailable") return ageMs < this.unavailableTtlMs;
        return ageMs < this.pendingTtlMs;
    }

    private touch(key: string, entry: DetailEntry): void {
        this.cache.delete(key);
        this.cache.set(key, entry);
    }

    private evictOldest(): void {
        while (this.cache.size > this.maxEntries) {
            const oldest = this.cache.keys().next().value;
            if (!oldest) return;
            this.retireFailedRefreshHooks(oldest);
            this.cache.delete(oldest);
            // An open view whose own fetch for the key is still out keeps its place; with none out,
            // a view still open reads again to see the key and registers then.
            const open = this.inflight.has(oldest)
                ? (this.scanHooks.get(oldest) ?? []).filter((each) => each.hooks.isCurrent())
                : [];
            if (open.length > 0) this.scanHooks.set(oldest, open);
            else this.scanHooks.delete(oldest);
            this.failedRefreshHooks.delete(oldest);
            this.failedRefreshShown.delete(oldest);
        }
    }

    private async getPersisted(key: string): Promise<StampedDetail | undefined> {
        if (this.undeletedSaves.has(key)) return undefined;
        try {
            if (!(await this.persistentReadable)) return undefined;
            return await this.persistentCache?.getStamped(key);
        } catch {
            return undefined;
        }
    }

    private async persist(
        key: string,
        data: CommitCiDetailData,
        fetchedAt: number,
        write: PersistentWrite,
        storageFailed: () => void,
        sessionOnly?: true,
    ): Promise<void> {
        // Fetched while a re-run or cancel is held: memory only, never to disk.
        if (isHeldStamp(write.stamp)) return;
        try {
            // A detail kept for this session only still outdates an earlier saved one.
            await (sessionOnly
                ? this.persistentCache?.delete(key, undefined, write)
                : this.persistentCache?.set(key, data, fetchedAt, write));
        } catch {
            // A failed persistent write leaves the entry in L1 only. Whatever stayed saved is
            // older than that entry, so it is never read back.
            this.undeletedSaves.add(key);
            storageFailed();
        }
    }

    /**
     * Runs `confirm`. A pass makes the unconfirmed save readable; a rejection removes this
     * entry's own L1 and L2 writes and rethrows.
     */
    private async confirmSaved(
        key: string,
        entry: DetailEntry,
        confirm: (() => Promise<void>) | undefined,
        writeId: string | undefined,
        storageFailed: () => void,
    ): Promise<void> {
        if (!confirm || writeId === undefined) return;
        try {
            await confirm();
        } catch (error) {
            if (this.cache.get(key) === entry) {
                // A scan this entry carried may still be running on the listed views, and no page
                // of it will reach them once the entry is gone.
                this.retireFailedRefreshHooks(key);
                this.cache.delete(key);
            }
            try {
                await this.persistentCache?.delete(key, writeId);
            } catch {
                // The save stays unconfirmed, so it is never read.
            }
            throw error;
        }
        try {
            await this.persistentCache?.confirmWrite(key, writeId);
        } catch {
            // The save stays unconfirmed: a later fetch saves the detail again.
            storageFailed();
        }
    }

    /**
     * Starts a page loop for each scan left running with none (new, or its requester left), or
     * left paused past its cooldown (its timer fired while no current entry held it).
     */
    private startScans(key: string, entry: DetailEntry): void {
        for (const scan of entry.scans?.values() ?? []) {
            if (scan.active) continue;
            if (scan.state === "paused" && (scan.pausedUntil ?? Infinity) <= this.now()) {
                scan.state = "running";
            }
            if (scan.state === "running") void this.runScan(key, scan);
        }
    }

    /**
     * The scans a Refresh finds stopped, to read again once its fetch lands. One still reading a
     * page is marked instead, so that page is read again if it fails. Undefined for other reads.
     */
    private noteRefresh(
        key: string,
        options: CommitChecksFetchOptions,
    ): Map<string, ScanState> | undefined {
        if (!options.force || options.keepStopped) return undefined;
        const entry = this.cache.get(key);
        for (const scan of entry?.scans?.values() ?? []) scan.refreshed = true;
        return stoppedScans(entry);
    }

    /**
     * The reply of a fetch a Refresh joined, with the scans it found stopped started again. A
     * failed fetch retries nothing, and a changed run's scan starts over on the next fetch instead.
     */
    private retryScans(
        key: string,
        data: ServedDetailData,
        retry: ReadonlyMap<string, ScanState>,
    ): ServedDetailData {
        const entry = data[ENTRY];
        if (!entry || data.outcome === "unavailable" || data.refreshError !== undefined) {
            return data;
        }
        const again = [...stoppedScans(entry)].filter(([id, scan]) => retry.get(id) === scan);
        for (const [, scan] of again) retryScan(scan);
        this.startScans(key, entry);
        // The provider also marks a run stopped that has no scan: that one was not retried.
        const retried = data.runs.some(
            (run) =>
                run.failedScan?.state === "stopped" &&
                (entry.scans?.get(run.id)?.state ?? "stopped") !== "stopped",
        );
        // The fetch's own copy, so a view also posted it drops one of the two (#533); a page landed
        // since comes in its own post. Only another joined Refresh's retry makes it out of date.
        if (again.length === 0 && !retried) return data;
        const reply = served(entry);
        if (again.length === 0) return reply;
        // The view whose fetch this was got its reply before the retry: every requester sees
        // the scan running, so its own re-checks follow it. A view that gets both drops one.
        for (const { hooks, serve } of this.scanHooks.get(key) ?? []) {
            hooks.onUpdate?.(this.attachNow(reply, serve));
        }
        return reply;
    }

    /**
     * Reads one failed-job page at a time while the scan's entry, run attempt and requester stay
     * current. A gate cooldown pauses until it ends; a changed run or attempt stops for good; any
     * other failure stops with found jobs and the cursor kept, so a refresh resumes from there.
     * Judged under the key's generation at each step, as the pause timer is: another window's
     * store clear carries the scan, even mid-page, into the entry the next read fetches.
     */
    private async runScan(key: string, scan: ScanState): Promise<void> {
        scan.active = true;
        try {
            while (scan.state === "running") {
                const generation = this.captureGeneration(key);
                const live = this.isScanLive(key, scan, generation);
                const reader = this.watcher(key);
                delete scan.refreshed;
                if (!reader || !live) {
                    // Nothing reads the next page until another view asks, and failed Refreshes
                    // never re-read: the listed views must not wait for it.
                    if (this.isScanOwned(key, scan, generation)) {
                        this.retireFailedRefreshHooks(key, new Set([scan.cursor.runId]));
                    }
                    return;
                }
                // Serial by design: the gate paces the scan one page at a time (plan §3).
                // react-doctor-disable-next-line react-doctor/async-await-in-loop
                const page = await reader.hooks.continueScan(scan.cursor);
                // Read again: a request may have joined, or the reader's view closed, meanwhile.
                // A page no open view wants is dropped; the cursor stays for the next request
                // but keeps the budget the page froze, so a later page cannot raise it.
                const after = this.captureGeneration(key);
                const liveAfter = this.isScanLive(key, scan, after);
                const next = this.watcher(key);
                if (!next || !liveAfter) {
                    freezeBudget(scan, page);
                    // Nothing reads the next page until another view asks, and failed Refreshes
                    // never re-read: the listed views must not wait for it.
                    if (this.isScanOwned(key, scan, after)) {
                        this.retireFailedRefreshHooks(key, new Set([scan.cursor.runId]));
                    }
                    return;
                }
                // A page read through hooks that no longer watch (a newer request joined, or the
                // reader's view closed) is read again from the same cursor by the view that watches
                // now, not shown as a failure (#521). It keeps the budget the page froze.
                if (readsAgain(page, reader.hooks, next.hooks, scan.refreshed)) {
                    freezeBudget(scan, page);
                    continue;
                }
                const entry = this.cache.get(key) as DetailEntry;
                let outcome: CiTraceOutcome;
                if ("runChanged" in page) {
                    // No automatic refetch, which a run re-run before every page would repeat
                    // without bound; the detail stays incomplete, so its next read starts over.
                    scan.state = "stopped";
                    scan.error = page.error;
                    scan.remoteChanged = true;
                    outcome = "failed";
                } else if ("pausedUntil" in page) {
                    this.pauseScan(key, scan, page);
                    outcome = "paused";
                } else {
                    outcome = applyPage(scan, page);
                }
                // To the view that watches now, even when a closed view asked last (#526).
                this.publishScanPage(key, entry, next.hooks, next.serve);
                // After the updates: a trace sink may invalidate the key synchronously.
                this.traceScan(outcome, entry.data, reader.serve);
            }
        } finally {
            scan.active = false;
        }
    }

    /**
     * Who reads a scan's next page and is shown it: the newest requester whose view is open, else
     * a listed failed-Refresh view still open, shown where the newest requester's detail is
     * (#521, #526). Undefined when no view that wants the scan is open, so the scan stops without
     * telling an open view it stopped.
     */
    private watcher(key: string): ScanRequester | undefined {
        const open = this.newestOpen(key);
        if (open) return open;
        const listed = this.failedRefreshHooks.get(key)?.find((hooks) => hooks.isCurrent());
        const serve = this.scanHooks.get(key)?.at(-1)?.serve;
        return listed && serve && { hooks: listed, serve };
    }

    /** The newest requester of the key whose view is still open. */
    private newestOpen(key: string): ScanRequester | undefined {
        const requesters = this.scanHooks.get(key) ?? [];
        for (let i = requesters.length - 1; i >= 0; i--) {
            if (requesters[i].hooks.isCurrent()) return requesters[i];
        }
        return undefined;
    }

    /**
     * A gate cooldown: the scan pauses, then resumes while it is still live. Judged under the
     * key's generation when the cooldown ends: another window's store clear meanwhile carries the
     * paused scan into the entry the next read fetches, which then owns it. invalidate() and
     * clear() drop it, so no paused scan is carried past them.
     */
    private pauseScan(
        key: string,
        scan: ScanState,
        page: Extract<CiFailedScanPage, { pausedUntil: number }>,
    ): void {
        if (page.next) scan.cursor = page.next;
        scan.state = "paused";
        scan.pausedUntil = page.pausedUntil;
        setTimeout(
            () => {
                // A read may have resumed this pause early and a later page paused it again:
                // that pause has its own timer.
                if (scan.state !== "paused" || scan.pausedUntil !== page.pausedUntil) return;
                const generation = this.captureGeneration(key);
                if (!this.isScanLive(key, scan, generation)) {
                    // A re-run or cancel since stops the resume: the listed views of failed
                    // Refreshes never re-read, so they must not keep showing it paused.
                    if (this.isScanOwned(key, scan, generation)) {
                        this.retireFailedRefreshHooks(key, new Set([scan.cursor.runId]));
                    }
                    return;
                }
                scan.state = "running";
                void this.runScan(key, scan);
            },
            Math.max(0, page.pausedUntil - this.now()),
        );
    }

    /** Posts a scan page's entry to the listed hooks of failed Refreshes and to the requesters. */
    private publishScanPage(
        key: string,
        entry: DetailEntry,
        hooks: CiFailedScanHooks,
        serve: CiDetailServeContext,
    ): void {
        // A carried scan's page of a save still confirming: the fetch's reply and fan-out carry
        // the entry once it passes, and a rejection must leave no view on it.
        if (entry.confirming) {
            entry.confirming = "held";
            return;
        }
        // Read before the update, which may drop the list.
        const listed = this.failedRefreshHooks.get(key) ?? [];
        // Built before the optional call: a newest read without onUpdate (an action read)
        // would otherwise skip the listed hooks and their cleanup.
        const copy = failedRefreshCopy(entry);
        const update = this.updateFailedRefreshHooks(key, copy, serve, hooks);
        if (listed.includes(hooks)) hooks.onUpdate?.(update);
        this.tellRequesters(key, entry, copy[SNAPSHOT], listed);
    }

    /**
     * Posts the entry to the newest open requester. Once no scan of it is running or paused, every
     * other open one gets it too: a view resting on a stopped scan never re-reads, so only a post
     * can tell it how another view's Refresh ended (#533). Not sooner, since a view shown a
     * running scan starts its own re-checks.
     * `listed` were sent the failed-Refresh copy. The plain copy shares its `snapshot`, so a view
     * that also holds a listed hook keeps the copy it was posted first and drops this one.
     */
    private tellRequesters(
        key: string,
        entry: DetailEntry,
        snapshot: number | undefined,
        listed: readonly CiFailedScanHooks[],
    ): void {
        const newest = this.newestOpen(key);
        const plain = { ...served(entry), [SNAPSHOT]: snapshot };
        for (const each of this.scanHooks.get(key) ?? []) {
            if (each !== newest && (hasOpenScan(entry) || !each.hooks.isCurrent())) continue;
            if (!listed.includes(each.hooks)) {
                each.hooks.onUpdate?.(this.attachNow(plain, each.serve));
            }
        }
    }

    /**
     * Hands `data`, a failed-Refresh copy, to the listed hooks of failed Refreshes except `skip`
     * (whoever gets it another way), and drops that list once the copy shows no scan that can
     * send another page. Returns the update for the caller's own requester, so both share one
     * snapshot.
     */
    private updateFailedRefreshHooks(
        key: string,
        data: ServedDetailData,
        serve: CiDetailServeContext,
        skip: CiFailedScanHooks | undefined,
    ): CommitCiDetail {
        const update = this.attachNow(data, serve);
        for (const hooks of this.failedRefreshHooks.get(key) ?? []) {
            if (hooks !== skip && hooks.isCurrent()) hooks.onUpdate?.(update);
        }
        if (!showsScanning(data)) {
            this.failedRefreshHooks.delete(key);
            this.failedRefreshShown.delete(key);
        } else if (this.failedRefreshHooks.has(key)) {
            this.failedRefreshShown.set(key, data);
        }
        return update;
    }

    /**
     * The entry the listed hooks of failed Refreshes were last shown is leaving the cache, or no
     * page of it (or of the runs in `runIds`) will be read, with a scan they were shown still
     * running or paused: they never re-read on their own. They get the tree they were shown
     * with those scans stopped, which a Refresh resumes, once: a later drop posts nothing. The
     * list itself stays as the caller leaves it.
     */
    private retireFailedRefreshHooks(key: string, runIds?: ReadonlySet<string>): void {
        const listed = this.failedRefreshHooks.get(key);
        const shown = this.failedRefreshShown.get(key);
        const serve = this.scanHooks.get(key)?.at(-1)?.serve;
        if (!listed || !shown || !serve) return;
        const stops = (run: ServedDetailData["runs"][number]): boolean =>
            isScanning(run.failedScan?.state) && (!runIds || runIds.has(run.id));
        if (!shown.runs.some(stops)) return;
        // Each view keeps its own Refresh outcome, so the shown one's is not passed on. A new
        // snapshot: the view drops a post no newer than the copy it already holds.
        const data: ServedDetailData = { ...stopScans(shown, runIds), [SNAPSHOT]: ++snapshots };
        delete data.refreshError;
        delete data.signInHost;
        // Marked as possibly old when a re-run or cancel since is what stopped the scans.
        const update = this.attachNow(data, serve);
        for (const hooks of listed) {
            if (hooks.isCurrent()) hooks.onUpdate?.(update);
        }
        if (showsScanning(data)) this.failedRefreshShown.set(key, data);
        else this.failedRefreshShown.delete(key);
    }

    /**
     * The new entry for `key` does not carry some scans the listed views were shown: their page
     * loops can no longer publish, so the views see them stopped now, not after the new entry's
     * save is confirmed (which may never happen).
     */
    private retireDisplacedScans(key: string, entry: DetailEntry): void {
        const old = this.failedRefreshShown.get(key)?.[ENTRY];
        if (!old?.scans || old === entry) return;
        const displaced = [...old.scans]
            .filter(([runId, scan]) => entry.scans?.get(runId) !== scan)
            .map(([runId]) => runId);
        if (displaced.length > 0) this.retireFailedRefreshHooks(key, new Set(displaced));
    }

    /**
     * The scan still belongs to the current entry for the key, under the same generation, and
     * no window re-ran or cancelled the commit since the entry was read.
     */
    private isScanLive(key: string, scan: ScanState, generation: Generation): boolean {
        return (
            this.isScanOwned(key, scan, generation) &&
            this.isServable(this.cache.get(key) as DetailEntry)
        );
    }

    /**
     * The scan still belongs to the current entry for the key, under the same generation, even
     * if that entry may no longer be served: its loop may still retire what the views show.
     */
    private isScanOwned(key: string, scan: ScanState, generation: Generation): boolean {
        return (
            this.isCurrentGeneration(key, generation) &&
            this.cache.get(key)?.scans?.get(scan.cursor.runId) === scan
        );
    }

    private traceScan(
        outcome: CiTraceOutcome,
        data: CommitCiDetailData,
        serve: CiDetailServeContext,
    ): void {
        this.trace?.({
            kind: "scan",
            outcome,
            repoKey: serve.repoKey,
            provider: data.provider,
            hash: data.hash,
        });
    }

    private traceOutcome(
        outcome: "hit-l1" | "hit-l2" | "fetched" | "incomplete" | "discarded-generation" | "failed",
        data: CommitCiDetailData,
        serve: CiDetailServeContext,
        reason?: CiTraceReason,
    ): void {
        this.trace?.({
            kind: "detail",
            outcome,
            repoKey: serve.repoKey,
            provider: data.provider,
            hash: data.hash,
            ...(reason && { reason }),
        });
    }
}

/**
 * A page that is not applied leaves the cursor where it was, but keeps the job count the page
 * froze (a number, or null when the first count was missing), so a later page cannot raise it.
 */
function freezeBudget(scan: ScanState, page: CiFailedScanPage): void {
    const frozen = "next" in page ? page.next?.jobsTotal : undefined;
    if (scan.cursor.jobsTotal === undefined && frozen !== undefined) {
        scan.cursor = { ...scan.cursor, jobsTotal: frozen };
    }
}

/**
 * An error page read through hooks other than the ones that watch now: another request joined
 * while it was read, or the reader's view stopped watching. The watcher changes only on such an
 * event, and a view that stopped watching never turns current again (an aborted signal stays
 * aborted, generations only rise), so each re-read answers one event and the loop is bounded by
 * them. An error a view received while still current is every view's answer: ladder re-reads, polls
 * and other views replace hooks without any user action (#527), so only a Refresh asked since reads
 * the page again (#529), whoever watches by then. Hooks naming no rank, which only a view does,
 * read it once more, as before #521.
 */
function readsAgain(
    page: CiFailedScanPage,
    reader: CiFailedScanHooks,
    watcher: CiFailedScanHooks,
    refreshed: true | undefined,
): boolean {
    if (!("error" in page) || "runChanged" in page) return false;
    if (refreshed) return true;
    if (reader.order !== undefined && watcher.order !== undefined && reader.isCurrent()) {
        return false;
    }
    return reader !== watcher;
}

/** `each` is the same view's read begun after `hooks`' own, and is still current (#527). */
function newerOfSameView(each: CiFailedScanHooks, hooks: CiFailedScanHooks): boolean {
    return (
        hooks.viewer !== undefined &&
        each.viewer === hooks.viewer &&
        each.order !== undefined &&
        hooks.order !== undefined &&
        each.order > hooks.order &&
        each.isCurrent()
    );
}

/** Adds a read page's new failed jobs and next cursor to the scan; returns the trace outcome. */
function applyPage(
    scan: ScanState,
    page: Exclude<CiFailedScanPage, { pausedUntil: number } | { runChanged: true }>,
): CiTraceOutcome {
    if ("failed" in page) {
        const known = new Set(scan.found.map((job) => job.id));
        scan.found.push(...page.failed.filter((job) => !known.has(job.id)));
    }
    if (page.next) scan.cursor = page.next;
    if (page.error !== undefined) {
        scan.state = "stopped";
        scan.error = page.error;
        return "failed";
    }
    if (!("next" in page && page.next)) scan.state = "done";
    return "fetched";
}

/** Stopped on an error page, which a Refresh reads again; a changed run's scan is not. */
function isRetryable(scan: ScanState): boolean {
    return scan.state === "stopped" && !scan.remoteChanged;
}

/**
 * Marks a stopped scan to be read again from its saved cursor. One a newer Refresh already read
 * again since this one found it stopped is left as it is.
 */
function retryScan(scan: ScanState): void {
    if (!isRetryable(scan)) return;
    scan.state = "running";
    delete scan.error;
}

/** An entry's scans a Refresh would read again, by run id. */
function stoppedScans(entry: DetailEntry | undefined): Map<string, ScanState> {
    return new Map([...(entry?.scans ?? [])].filter(([, scan]) => isRetryable(scan)));
}

/**
 * The cursors of stopped scans whose run GitHub caught mid-change: it shows such a run without a
 * cursor, which must not make the next whole read start the scan again without a click (#529).
 */
function heldCursors(
    data: CommitCiDetailData,
    previous: DetailEntry | undefined,
    stamp: string | undefined,
): CiFailedScanCursor[] {
    if (previous?.stamp !== stamp) return [];
    return [...stoppedScans(previous).values()]
        .map((scan) => scan.cursor)
        .filter((cursor) =>
            data.runs.some(
                (run) =>
                    run.id === cursor.runId && run.failedScan && run.attempt === cursor.runAttempt,
            ),
        );
}

/**
 * One scan per cursor. A scan of the same run id and attempt in the previous entry is carried
 * as the same object, keeping its found jobs and saved cursor; any other run starts afresh.
 * Never across a stamp change: a page the old scan requested shows the commit as it was
 * before the re-run or cancel. A scan stopped on an error page stays stopped, also past a failed
 * fetch, unless it is in `retry`: the ones a user's Refresh asks to read again (#529).
 */
function carryScans(
    data: CommitCiDetailData,
    cursors: readonly CiFailedScanCursor[] | undefined,
    previous: DetailEntry | undefined,
    stamp: string | undefined,
    retry: ReadonlyMap<string, ScanState> | undefined,
): Map<string, ScanState> | undefined {
    if (data.outcome === "unavailable" && previous?.stamp === stamp) return stoppedScans(previous);
    const all = [...(cursors ?? []), ...heldCursors(data, previous, stamp)];
    if (all.length === 0) return undefined;
    const scans = new Map<string, ScanState>();
    for (const cursor of all) {
        if (!data.runs.some((run) => run.id === cursor.runId)) continue;
        const carried = previous?.stamp === stamp ? previous?.scans?.get(cursor.runId) : undefined;
        if (
            carried &&
            !carried.remoteChanged &&
            carried.cursor.runAttempt === cursor.runAttempt &&
            carried.cursor.runVersion === cursor.runVersion &&
            // A GitLab pipeline has no attempt, so without its version a retry cannot be told
            // apart and the scan starts again.
            (data.provider !== "gitlab" || cursor.runVersion !== undefined) &&
            // Nor can a re-run of a Bitbucket Cloud pipeline without run_number: only the steps
            // first read name an attempt, and a re-run past them changes none of those (#460).
            (data.provider !== "bitbucket-cloud" || cursor.runAttempt !== undefined)
        ) {
            if (retry?.get(cursor.runId) === carried) retryScan(carried);
            scans.set(cursor.runId, carried);
        } else {
            scans.set(cursor.runId, { cursor, found: [], state: "running", active: false });
        }
    }
    return scans;
}

/**
 * The entry's detail with each scan's found jobs appended and its `failedScan` progress; a
 * found job's own flat check leaves the flat checks, so each job is shown once: its check run
 * (GitHub), or the commit status listed under the job's own id (GitLab only: a GitHub status
 * context that happens to equal a job id is a separate check).
 */
function served(entry: DetailEntry): ServedDetailData {
    const scans = entry.scans;
    if (!scans) return { ...entry.data, [SNAPSHOT]: ++snapshots, [ENTRY]: entry };
    const gitlab = entry.data.provider === "gitlab";
    const foundOwnChecks = new Set(
        [...scans.values()].flatMap((scan) =>
            scan.found.flatMap((job) => {
                if (job.checkRunId !== undefined) return [`check-run:${job.checkRunId}`];
                return gitlab ? [`status:${job.id}`] : [];
            }),
        ),
    );
    const otherChecks = entry.data.otherChecks.filter(
        (check) => check.id === undefined || !foundOwnChecks.has(`${check.source}:${check.id}`),
    );
    const runs = entry.data.runs.map((run) => {
        const scan = scans.get(run.id);
        if (!scan) return run;
        const shown = new Set(run.jobs.map((job) => job.id));
        const failedScan: CiFailedScan = {
            state: scan.state,
            found: scan.found.length,
            ...(scan.error !== undefined && { error: scan.error }),
        };
        return {
            ...run,
            jobs: [...run.jobs, ...scan.found.filter((job) => !shown.has(job.id))],
            failedScan,
        };
    });
    // A scan exists only for a failed run, so the failure-wins outcome cannot change. The
    // provider's own reason for an incomplete read (a re-run seen mid-read) still holds.
    return {
        ...entry.data,
        complete:
            entry.data.complete &&
            !hasUnfinishedWork(runs, otherChecks) &&
            ![...scans.values()].some((scan) => scan.remoteChanged),
        otherChecks,
        runs,
        [SNAPSHOT]: ++snapshots,
        [ENTRY]: entry,
    };
}

/** The served detail with each scan still running or paused (of `runIds`, if given) shown as stopped. */
function stopScans(data: ServedDetailData, runIds?: ReadonlySet<string>): ServedDetailData {
    const runs = data.runs.map((run) =>
        run.failedScan && isScanning(run.failedScan.state) && (!runIds || runIds.has(run.id))
            ? { ...run, failedScan: { ...run.failedScan, state: "stopped" as const } }
            : run,
    );
    return { ...data, runs };
}

/**
 * The copy of `entry` every failed-Refresh view is shown, and the only builder of one: a scan
 * marked running with no page loop shows stopped, since no page of it will reach them. The
 * cached scan keeps its state, so a later read restarts it.
 */
function failedRefreshCopy(
    entry: DetailEntry,
    extra: Pick<ServedDetailData, "refreshError" | "signInHost"> = {},
): ServedDetailData {
    const data = { ...served(entry), ...extra };
    const runs = data.runs.map((run) =>
        run.failedScan?.state === "running" && entry.scans?.get(run.id)?.active === false
            ? { ...run, failedScan: { ...run.failedScan, state: "stopped" as const } }
            : run,
    );
    return { ...data, runs };
}

/** Whether an overflow scan in this state may still send pages. */
function isScanning(state: CiFailedScan["state"] | undefined): boolean {
    return state === "running" || state === "paused";
}

/** Whether an entry holds a scan that has neither ended nor stopped. */
function hasOpenScan(entry: DetailEntry): boolean {
    return [...(entry.scans?.values() ?? [])].some((scan) => isScanning(scan.state));
}

/** Whether a served copy shows a scan that may still send pages. */
function showsScanning(data: CommitCiDetailData): boolean {
    return data.runs.some((run) => isScanning(run.failedScan?.state));
}

/**
 * Attaches the read-time values; the cached object itself never carries them.
 *
 * @param data - The cached or fetched detail.
 * @param serve - Capabilities and repository.
 * @param actionFence - The commit's action fence in that repository, if any.
 */
export function attach(
    data: ServedDetailData,
    serve: CiDetailServeContext,
    actionFence?: CommitCiDetail["actionFence"],
): CommitCiDetail {
    return {
        ...data,
        capabilities: serve.capabilities,
        repoKey: serve.repoKey,
        ...(actionFence && { actionFence }),
    };
}
