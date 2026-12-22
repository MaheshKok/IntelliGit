// Shared commit-check cache for all graph surfaces in one extension activation.
// Views still resolve their active repository, but snapshots and in-flight fetches
// are keyed globally so the same repo/SHA is fetched once.

import { randomUUID } from "node:crypto";
import { isCompleteSnapshot } from "../../shared/ci/completion";
import type { CommitChecksSnapshot, ProviderId } from "../../types";
import { PERSISTED_MAX_AGE_MS, isHeldStamp, type CiActionFenceStore } from "./ciActionFence";
import type { CiTrace, CiTraceOutcome } from "./ciTrace";
import type {
    CommitChecksPersistentCache,
    PersistentWrite,
    StampedSnapshot,
} from "./persistentCache";

/** One cached commit-check snapshot plus freshness bookkeeping. */
interface CacheEntry {
    snapshot: CommitChecksSnapshot;
    fetchedAt: number;
    /** The store's clear generation the entry was read or fetched under. */
    storeGeneration: string | undefined;
    /** The commit's stamp when the entry's fetch started. */
    stamp: string | undefined;
}

/**
 * A fetch names its commit, so its start stamp can be read before the answer is known; a
 * cache-only read never fetches.
 */
export type StampedFetchOptions = CommitChecksFetchOptions &
    ({ hash: string } | { cacheOnly: true; hash?: string });

/** What a fetch may receive from an untyped caller. */
export type FetchOptionsAtRuntime = CommitChecksFetchOptions & { hash?: string };

/** The fence store's part a cache service reads. */
type CacheFences = Pick<CiActionFenceStore, "isFenced" | "onDidEnd" | "stampOf" | "stamps">;

/** This service's clear count, the key's invalidate count and the store's clear generation. */
type Generation = readonly [number, number, string | undefined];

/** Runtime and persistent cache tuning. */
export interface CommitChecksServiceOptions {
    /** TTL for pending snapshots; preserved for existing callers. */
    ttlMs?: number;
    /** TTL for no-check snapshots before the provider is consulted again. */
    noneTtlMs?: number;
    /** TTL for unavailable snapshots before retrying a recoverable provider failure. */
    unavailableTtlMs?: number;
    /** Maximum in-memory entries retained across repository switches. */
    maxEntries?: number;
    /** Injectable clock for tests. */
    now?: () => number;
    /** Optional cross-session terminal and no-check snapshot cache. */
    persistentCache?: CommitChecksPersistentCache;
    /** Token-free diagnostic trace. */
    trace?: CiTrace;
    /**
     * Action fences: a fenced commit is served from L1 only, with the pending TTL, and
     * fetched again once its fence ends.
     */
    fences?: CacheFences;
}

/** Controls whether a commit-check request may use fresh cache snapshots. */
export interface CommitChecksFetchOptions {
    /** When true, bypasses fresh L1/L2 snapshots but retains in-flight de-duplication. */
    force?: boolean;
    /** A forced read without a click on Refresh: a stopped failed-job scan stays stopped (#529). */
    keepStopped?: true;
    /**
     * When true, a miss rejects before any fetch starts: nothing is put in the in-flight map for
     * a concurrent caller to join. Set by `getCached`, never by a caller that wants an answer.
     */
    cacheOnly?: true;
}

/** The fetcher of a cache-only read; `cacheOnly` stops before it can run. */
const neverFetched = (): Promise<never> => Promise.reject(new Error("not cached"));

/** Shared in-memory commit-check cache and in-flight request de-dupe. */
export class CommitChecksService {
    private readonly cache = new Map<string, CacheEntry>();
    private readonly inflight = new Map<string, Promise<CommitChecksSnapshot>>();
    private readonly pendingTtlMs: number;
    private readonly noneTtlMs: number;
    private readonly unavailableTtlMs: number;
    private readonly maxEntries: number;
    private readonly now: () => number;
    private readonly persistentCache?: CommitChecksPersistentCache;
    private readonly trace?: CiTrace;
    private readonly fences?: CommitChecksServiceOptions["fences"];
    // False once a clear() failed: the store may still hold another account's entries.
    private persistentReadable = Promise.resolve(true);
    private generation = 0;
    // Grows by one entry per invalidated key (a write action), never per fetch.
    private readonly keyGenerations = new Map<string, number>();
    // Keys whose saved copy invalidate() failed to delete: not read again until a window
    // reload, after which the old copy is readable again until the next save replaces it.
    private readonly undeletedSaves = new Set<string>();
    // Fence ends seen so far, and the count at each commit's latest end (one per action).
    private fenceEndCount = 0;
    private readonly fenceEnds = new Map<string, number>();
    // Commits whose stored entries may predate an ended action, with that end's count:
    // never read from the store until that end's removal succeeds.
    private readonly staleStored = new Map<string, number>();

    /**
     * Creates the shared runtime cache.
     *
     * @param options - TTL, capacity, and clock overrides.
     */
    constructor(options: CommitChecksServiceOptions = {}) {
        this.pendingTtlMs = options.ttlMs ?? 30_000;
        this.noneTtlMs = options.noneTtlMs ?? 60 * 60 * 1000;
        this.unavailableTtlMs = options.unavailableTtlMs ?? 15 * 60 * 1000;
        this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? 1_000));
        this.now = options.now ?? Date.now;
        this.persistentCache = options.persistentCache;
        this.trace = options.trace;
        this.fences = options.fences;
        this.fences?.onDidEnd((hash) => this.fenceEnded(hash));
    }

    /**
     * Returns a cached snapshot or runs one shared fetch for the key.
     *
     * @param key - Provider/repo/settings/commit cache key.
     * @param fetchSnapshot - Fetcher invoked only on cache and in-flight miss.
     * @param options - Cache refresh controls, including forced L1/L2 bypasses, and the commit.
     * @param provider - Provider id written to the diagnostic trace.
     * @param confirm - Runs once a fetched snapshot is saved. A rejection removes exactly
     *   that saved snapshot from L1 and L2 (never a newer one) and reaches every caller
     *   sharing the fetch.
     * @returns The cached or freshly fetched snapshot.
     */
    getOrFetch(
        key: string,
        fetchSnapshot: () => Promise<CommitChecksSnapshot>,
        options: StampedFetchOptions,
        provider?: ProviderId,
        confirm?: () => Promise<void>,
    ): Promise<CommitChecksSnapshot>;
    // Untyped callers may omit the options; with stamps on, a fetch then throws.
    async getOrFetch(
        key: string,
        fetchSnapshot: () => Promise<CommitChecksSnapshot>,
        options: FetchOptionsAtRuntime = {},
        provider?: ProviderId,
        confirm?: () => Promise<void>,
    ): Promise<CommitChecksSnapshot> {
        const trace = (outcome: CiTraceOutcome, hash: string, ms?: number): void =>
            this.trace?.({ kind: "snapshot", outcome, provider, hash, ms });
        const cached = this.cache.get(key);
        if (!options.force && cached && this.isFresh(cached) && this.isServable(cached)) {
            this.touch(key, cached);
            trace("hit-l1", cached.snapshot.hash);
            return cached.snapshot;
        }
        const inflight = this.joinable(key, options);
        if (inflight) return inflight;
        if (!options.force && this.persistentCache) {
            const readGeneration = this.captureGeneration(key);
            const readFenceEnds = this.fenceEndCount;
            const stored = await this.getPersisted(key);
            if (stored && this.isStoredReadCurrent(key, stored, readGeneration, readFenceEnds)) {
                const persisted = stored.snapshot;
                // A forced refresh that started or finished during the read is newer than the
                // saved copy; one still confirming its save is joined, never served early.
                const running = this.joinable(key, options);
                if (running) return running;
                // Only a cache-only read gets here while a refresh runs: it takes the saved copy
                // as it was, never the refresh's answer.
                const newer = this.cache.get(key);
                if (newer && newer !== cached) {
                    if (!this.inflight.has(key) && this.isFresh(newer) && this.isServable(newer)) {
                        trace("hit-l1", newer.snapshot.hash);
                        return newer.snapshot;
                    }
                    // The newer entry expired while the read waited: fetch, never fall back.
                } else {
                    this.keepStoredRead(key, {
                        snapshot: persisted,
                        fetchedAt: this.now(),
                        storeGeneration: readGeneration[2],
                        stamp: stored.stamp,
                    });
                    trace("hit-l2", persisted.hash);
                    return persisted;
                }
            }
        }
        const newerInflight = this.joinable(key, options);
        if (newerInflight) return newerInflight;
        if (options.cacheOnly) throw new Error("not cached");
        const generation = this.captureGeneration(key);
        const stamp = this.captureStamp(options);
        const fenceEnds = this.fenceEndCount;
        const startedAt = this.now();
        // A fence that ended during the fetch, or a re-run or cancel in any window, means the
        // answer may predate the action. A fetch older than a stored copy's lifetime is never
        // kept: the stamp cleanup may have deleted a newer stamp so that "none" matches again.
        const isCurrent = (snapshot: CommitChecksSnapshot): boolean =>
            this.isCurrentGeneration(key, generation) &&
            !this.fenceEndedSince(snapshot.hash, fenceEnds) &&
            this.stampOf(options.hash) === stamp &&
            this.now() - startedAt <= PERSISTED_MAX_AGE_MS;
        const request = fetchSnapshot()
            .then(async (snapshot): Promise<CommitChecksSnapshot> => {
                const ms = this.now() - startedAt;
                if (isCurrent(snapshot)) {
                    const entry: CacheEntry = {
                        snapshot,
                        fetchedAt: this.now(),
                        storeGeneration: generation[2],
                        stamp,
                    };
                    this.cache.set(key, entry);
                    this.evictOldest();
                    trace(
                        isCompleteSnapshot(snapshot) ? "fetched" : "incomplete",
                        snapshot.hash,
                        ms,
                    );
                    // The write is queued before any later delete or clear, so it cannot land
                    // after one; a fence during it already dropped the L1 entry set above.
                    // With `confirm`, the save stays unreadable until it passes, so a failed
                    // removal after a rejection still leaves nothing readable.
                    const writeId = confirm ? randomUUID() : undefined;
                    const storageFailed = (): void =>
                        this.trace?.({
                            kind: "snapshot",
                            outcome: "failed",
                            reason: "storage",
                            provider,
                            hash: snapshot.hash,
                        });
                    // Fetched while a re-run or cancel is held: memory only, never to disk.
                    if (!isHeldStamp(stamp)) {
                        await this.persist(
                            key,
                            snapshot,
                            entry.fetchedAt,
                            { generation: generation[2], id: writeId, stamp },
                            storageFailed,
                        );
                    }
                    await this.confirmSaved(key, entry, confirm, writeId, storageFailed);
                    if (isCurrent(snapshot)) return snapshot;
                }
                trace("discarded-generation", snapshot.hash, ms);
                // Another window's clear() leaves this request in the map; a retry must not join it.
                if (this.inflight.get(key) === request) this.inflight.delete(key);
                // invalidate() or clear() superseded this result: its callers get the newer one.
                return this.getOrFetch(
                    key,
                    fetchSnapshot,
                    options as StampedFetchOptions,
                    provider,
                    confirm,
                );
            })
            .finally(() => {
                if (this.inflight.get(key) === request) {
                    this.inflight.delete(key);
                }
            });
        this.inflight.set(key, request);
        return request;
    }

    /**
     * A fresh cached snapshot (L1, then the persistent store), or `undefined` on a miss. Never
     * starts a fetch, so a miss leaves the in-flight map as it was.
     *
     * @param key - Provider/repo/settings/commit cache key.
     */
    async getCached(key: string): Promise<CommitChecksSnapshot | undefined> {
        try {
            return await this.getOrFetch(key, neverFetched, { cacheOnly: true });
        } catch {
            return undefined;
        }
    }

    /**
     * Drops one key from L1, the in-flight map and the persistent store. A fetch that
     * started before this call neither caches its result nor is joined by a later one.
     *
     * @param key - Provider/repo/settings/commit cache key.
     */
    async invalidate(key: string): Promise<void> {
        this.keyGenerations.set(key, (this.keyGenerations.get(key) ?? 0) + 1);
        this.cache.delete(key);
        this.inflight.delete(key);
        try {
            await this.persistentCache?.delete(key);
        } catch (error) {
            this.undeletedSaves.add(key);
            throw error;
        }
    }

    /** Clears runtime snapshots and in-flight fetches after auth/settings changes. */
    clear(): void {
        this.generation += 1;
        this.cache.clear();
        this.inflight.clear();
        const clear = this.persistentCache?.clear();
        if (clear) {
            this.persistentReadable = Promise.resolve(clear).then(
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
            if (entry.snapshot.hash === hash) this.cache.delete(key);
        }
        const end = this.fenceEndCount;
        this.staleStored.set(hash, end);
        return this.persistentCache?.deleteHash(hash).then(
            () => {
                if (this.staleStored.get(hash) === end) this.staleStored.delete(hash);
            },
            (error: unknown) => {
                this.trace?.({ kind: "snapshot", outcome: "failed", reason: "storage", hash });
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
        stored: StampedSnapshot,
        readGeneration: Generation,
        readFenceEnds: number,
    ): boolean {
        const { hash } = stored.snapshot;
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
    private isServable(entry: CacheEntry): boolean {
        return (
            entry.storeGeneration === this.storeGeneration() &&
            entry.stamp === this.stampOf(entry.snapshot.hash)
        );
    }

    private stampOf(hash: string | undefined): string | undefined {
        return hash === undefined ? undefined : this.fences?.stampOf(hash);
    }

    /** How long a complete snapshot lives: the store's max age, also with no store attached. */
    private maxAge(): number {
        return this.persistentCache?.maxAge() ?? PERSISTED_MAX_AGE_MS;
    }

    /** The commit's stamp as a fetch starts; with stamps on, an unnamed commit is a bug. */
    private captureStamp(options: FetchOptionsAtRuntime): string | undefined {
        if (options.hash === undefined && this.fences?.stamps()) {
            throw new Error("A commit-check fetch must name its commit.");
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
    ): Promise<CommitChecksSnapshot> | undefined {
        return options.cacheOnly ? undefined : this.inflight.get(key);
    }

    /** Keeps an entry read from the store in L1, unless a refresh running for it fills L1. */
    private keepStoredRead(key: string, entry: CacheEntry): void {
        if (this.inflight.has(key)) return;
        this.cache.set(key, entry);
        this.evictOldest();
    }

    private isFresh(entry: CacheEntry): boolean {
        const ageMs = this.now() - entry.fetchedAt;
        // A re-run or cancel the provider has not shown yet: any answer may be the old one.
        if (this.fences?.isFenced(entry.snapshot.hash)) return ageMs < this.pendingTtlMs;
        // Fetched while another window's re-run or cancel is held: it may be the old answer.
        if (isHeldStamp(entry.stamp)) return ageMs < this.pendingTtlMs;
        // A list read in part is read again, so a recovered provider can make it whole.
        if (entry.snapshot.partial) return ageMs < this.pendingTtlMs;
        // No older than a stored copy may be: a commit stamp is kept past that age, so an
        // entry fetched before a deleted stamp has expired by the time it could match again.
        if (isCompleteSnapshot(entry.snapshot)) return ageMs <= this.maxAge();
        const { state } = entry.snapshot;
        if (state === "none") return ageMs < this.noneTtlMs;
        if (state === "unavailable") return ageMs < this.unavailableTtlMs;
        // Pending, including a failure whose other checks are still running.
        return ageMs < this.pendingTtlMs;
    }

    private touch(key: string, entry: CacheEntry): void {
        this.cache.delete(key);
        this.cache.set(key, entry);
    }

    private evictOldest(): void {
        while (this.cache.size > this.maxEntries) {
            const oldest = this.cache.keys().next().value;
            if (!oldest) return;
            this.cache.delete(oldest);
        }
    }

    private async getPersisted(key: string): Promise<StampedSnapshot | undefined> {
        if (!this.persistentCache || this.undeletedSaves.has(key)) return undefined;
        try {
            if (!(await this.persistentReadable)) return undefined;
            return await this.persistentCache.getStamped(key);
        } catch {
            return undefined;
        }
    }

    private async persist(
        key: string,
        snapshot: CommitChecksSnapshot,
        fetchedAt: number,
        write: PersistentWrite,
        storageFailed: () => void,
    ): Promise<void> {
        try {
            await this.persistentCache?.set(key, snapshot, fetchedAt, write);
        } catch {
            // Persistent cache failure must not break commit-check badges.
            storageFailed();
        }
    }

    /**
     * Runs `confirm`. A pass makes the unconfirmed save readable; a rejection removes this
     * entry's own L1 and L2 writes and rethrows.
     */
    private async confirmSaved(
        key: string,
        entry: CacheEntry,
        confirm: (() => Promise<void>) | undefined,
        writeId: string | undefined,
        storageFailed: () => void,
    ): Promise<void> {
        if (!confirm || writeId === undefined) return;
        try {
            await confirm();
        } catch (error) {
            if (this.cache.get(key) === entry) this.cache.delete(key);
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
            // The save stays unconfirmed: a later fetch saves the answer again.
            storageFailed();
        }
    }
}
