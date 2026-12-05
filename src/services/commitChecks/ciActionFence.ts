// Durable action fence. A re-run or cancel is recorded in workspaceState before its
// request is sent, so until a fetched result shows the action took effect no result for
// that commit is kept across restarts; otherwise the pre-action failure could be cached
// again and shown as final. A fence ends only by the provider's evidence rule (stored
// with the fence), a definite failure of the request, or the user's Refresh once the
// fence reads "not seen yet". Nothing deletes a fence by age.
//
// The fence is visible only in its own window, so each begin and end also writes a new
// random token, the commit's stamp, to a file in the extension's global storage folder,
// which every window shares (commitStampFiles.ts). A cache entry carries the stamp its fetch
// started under; once the commit's stamp changed, any window refuses to save that entry and
// stops serving it. A begin's stamp is held: until its fence ends, or the fence's not-seen
// time passes (its window may have crashed), no window saves or serves the commit.

import { randomUUID } from "node:crypto";
import type {
    CiAction,
    CiActionEvidence,
    CiState,
    CommitCiDetail,
    CommitCiDetailData,
    ProviderId,
} from "../../types";
import type { CiTrace } from "./ciTrace";
import {
    isStampRecord,
    type CommitStampFiles,
    type CommitStampRead,
    type CommitStampRecord,
} from "./commitStampFiles";
import type { CommitChecksProvider } from "./types";

/**
 * Prefix of the per-fence Memento keys. Each fence is its own key, so a write from one
 * window (extension host) can neither drop nor bring back another window's fence:
 * workspaceState has no compare-and-swap, so a shared list would be last-writer-wins.
 */
export const ACTION_FENCE_KEY_PREFIX = "intelligit.ci.actionFence.v1:";

/** After this long without evidence, a fence reads "not seen yet — Refresh" (a design constant). */
export const ACTION_FENCE_NOT_SEEN_MS = 10 * 60 * 1000;

/** Default max age of a stored CI result (snapshot and detail stores). */
export const PERSISTED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Prefix of the per-commit stamp keys 0.43.36 kept in globalState. Read only to move them to
 * stamp files and delete them: VS Code writes the whole globalState object on every update,
 * so a window writing from an older copy could put back an old stamp there (#425).
 */
export const COMMIT_STAMP_KEY_PREFIX = "intelligit.ci.commitStamp.v1:";

/**
 * How many stamps are kept before old ones are deleted (a design constant). Soft: only a stamp
 * past the cleanup age is ever deleted, since deleting a younger one could serve an old result
 * again; the count passes it only with more re-runs and cancels than this within that age.
 */
const COMMIT_STAMP_LIMIT = 1_000;

/** The stamp a present but malformed record reads as: it matches no entry saved before it. */
const MALFORMED_STAMP = "malformed";

/** Starts every held stamp; tokens are UUIDs, so no plain stamp starts with it. */
const HELD_PREFIX = "held:";

/** The held stamp an unreadable stamp file reads as: nothing is saved on it. */
const UNREADABLE_STAMP = `${HELD_PREFIX}unreadable`;

/**
 * True for a held stamp: a re-run or cancel began in some window and has not ended. Nothing
 * fetched under it may be saved to disk; it is kept in memory only, and a held stamp's memory
 * copy stops matching once the hold ends (the stamp changes or loses its prefix).
 *
 * @param stamp - A stamp from {@link CiActionFenceView.stampOf}.
 */
export function isHeldStamp(stamp: string | undefined): boolean {
    return stamp?.startsWith(HELD_PREFIX) === true;
}

/**
 * How long a stamp is kept: twice the longest max age of the stores, read now, so every entry
 * saved before a stamp is past its own max age before that stamp can be deleted.
 *
 * @param stores - The stores whose entries carry stamps; at least one.
 * @throws Error when no store is given, since no keep age can be read then.
 */
export function stampKeepAge(stores: readonly { maxAge(): number }[]): number {
    if (stores.length === 0) throw new Error("stampKeepAge needs at least one store");
    return 2 * Math.max(...stores.map((store) => store.maxAge()));
}

/** The target's state when the user clicked; the evidence rules compare against it. */
interface CiActionFenceBefore {
    readonly attempt?: number;
    readonly state: CiState;
    /** The retried job's id (GitLab job retry). */
    readonly jobId?: string;
    /** The highest job id in the pipeline (GitLab pipeline retry). */
    readonly maxJobId?: string;
    /** The retried job's logical id (GitLab job retry). */
    readonly logicalId?: string;
}

/** One stored fence. */
export interface CiActionFenceRecord {
    readonly repoKey: string;
    readonly hash: string;
    readonly provider: ProviderId;
    readonly action: CiAction;
    /** Run id for `rerunFailed` and `cancel`; job id for `rerunJob`. */
    readonly targetId: string;
    /** The target's run or pipeline id. */
    readonly runId: string;
    /** When the fence was written (epoch ms); the not-seen timer is armed from it. */
    readonly at: number;
    readonly before: CiActionFenceBefore;
    readonly evidence: CiActionEvidence;
}

/** What the caller supplies to start a fence; the store stamps `at`. */
export type CiActionFenceStart = Omit<CiActionFenceRecord, "at">;

/** The part of the fence store the persistent caches read inside their write queue. */
export interface CiActionFenceView {
    /** True while any fence exists for the commit, in any repository. */
    isFenced(hash: string): boolean;
    /**
     * The commit's stamp in the shared stamp files, read fresh on every call, or undefined
     * when it has none (or no stamp files are set). Changes at every fence begin and end in
     * any window; held (see {@link isHeldStamp}) from a begin until its end or expiry.
     */
    stampOf(hash: string): string | undefined;
}

/** Minimal workspaceState shape the store uses. */
export interface CiActionFenceState {
    get<T>(key: string): T | undefined;
    keys(): readonly string[];
    update(key: string, value: unknown): Thenable<void> | Promise<void> | void;
}

/** Store tuning. */
export interface CiActionFenceStoreOptions {
    /** Injectable clock for tests. */
    now?: () => number;
    /** Token-free diagnostic trace. */
    trace?: CiTrace;
    /** The commit stamp files, shared by every window. */
    stamps?: CommitStampFiles;
    /**
     * How long a stamp is kept, read at each cleanup; required with `stamps`. Twice the
     * stores' longest max age: every entry saved before a stamp is past its own max age, in
     * memory and on disk, before that stamp can be deleted.
     */
    stampKeepMs?: () => number;
    /** globalState, whose 0.43.36 stamp keys are moved to stamp files and deleted. */
    legacyState?: CiActionFenceState;
    /** Stamps kept before old ones are deleted; tests lower it. */
    stampLimit?: number;
}

/** Which commit a change event is about. */
export interface CiActionFenceChange {
    readonly repoKey: string;
    readonly hash: string;
}

/**
 * The evidence rule for an action: the provider's declared rule, `cancelled` for a
 * cancel when the provider declares none, else undefined (the re-run must not start).
 *
 * @param provider - The installed provider.
 * @param action - The action about to start.
 */
export function evidenceFor(
    provider: Pick<CommitChecksProvider, "actionEvidence">,
    action: CiAction,
): CiActionEvidence | undefined {
    return provider.actionEvidence?.(action) ?? (action === "cancel" ? "cancelled" : undefined);
}

/**
 * Whether a fetched detail shows the fenced action took effect for its target, by the
 * fence's stored evidence rule. Any other result leaves the fence in place.
 *
 * @param fence - The stored run id, click-time state and evidence rule.
 * @param detail - A freshly fetched detail for the fenced commit.
 */
function showsActionEffect(
    fence: Pick<CiActionFenceRecord, "runId" | "before" | "evidence">,
    detail: CommitCiDetailData,
): boolean {
    const run = detail.runs.find((candidate) => candidate.id === fence.runId);
    if (!run) return false;
    const { before } = fence;
    // A lagging read of an earlier attempt shows nothing about the clicked one.
    const olderAttempt =
        run.attempt !== undefined && before.attempt !== undefined && run.attempt < before.attempt;
    switch (fence.evidence) {
        case "runAttempt": {
            const attemptRose =
                run.attempt !== undefined &&
                before.attempt !== undefined &&
                run.attempt > before.attempt;
            const restarted =
                !olderAttempt &&
                run.state !== before.state &&
                (run.state === "queued" || run.state === "running");
            return attemptRose || restarted;
        }
        case "newerJobSameLogicalId":
            return run.jobs.some(
                (job) => job.logicalId === before.logicalId && isNewerId(job.id, before.jobId),
            );
        case "newerJobInPipeline":
            return run.jobs.some((job) => isNewerId(job.id, before.maxJobId));
        case "cancelled":
            return !olderAttempt && CANCEL_ENDED_STATES.has(run.state);
    }
}

// `cancelled` or complete; `queued`, `running` and `unknown` show neither.
const CANCEL_ENDED_STATES: ReadonlySet<CiState> = new Set<CiState>([
    "cancelled",
    "success",
    "failure",
    "skipped",
    "neutral",
]);

/** Fences for CI write actions, mirrored in memory and stored in workspaceState. */
export class CiActionFenceStore implements CiActionFenceView {
    private fences: readonly CiActionFenceRecord[];
    // Keyed by record, not target: an ended fence's late removal must not touch the timer
    // of a newer fence on the same target.
    private readonly timers = new Map<CiActionFenceRecord, ReturnType<typeof setTimeout>>();
    // Fences whose not-seen timer fired; read with the clock so either one switches the label.
    private readonly notSeenFired = new Set<CiActionFenceRecord>();
    private readonly listeners = new Set<(change: CiActionFenceChange) => void>();
    private readonly beginListeners = new Set<(change: CiActionFenceChange) => void>();
    private readonly endListeners = new Set<(hash: string) => unknown>();
    // Fences whose begin write has not settled: their action is not sent yet, so no
    // fetched detail can show it.
    private readonly unsettled = new Set<CiActionFenceRecord>();
    // Ended fences kept in storage until every cache removed what it stored for the
    // commit, so after a restart they apply again instead of the old result being read.
    private readonly retained = new Set<CiActionFenceRecord>();
    // Fences `fail` is removing from storage; they stay in memory until that write succeeds.
    private readonly removing = new Set<CiActionFenceRecord>();
    // The order fences began in this window, in memory only: a fence loaded from storage
    // began before anything this window fetches.
    private readonly begunAt = new WeakMap<CiActionFenceRecord, number>();
    private begun = 0;
    // Per repository and commit, how often a fence was added or removed in this window; kept
    // after the fences end. One entry per commit a CI action ran on.
    private readonly versions = new Map<string, number>();
    private writes: Promise<void> = Promise.resolve();
    private readonly now: () => number;
    private readonly trace?: CiTrace;
    private readonly stampFiles?: CommitStampFiles;
    private readonly stampKeepMs?: () => number;
    private readonly stampLimit: number;
    // This window's stamp writes not yet on disk, by lowercase hash: read before the file, so
    // this window sees its own begin and end at once, as it did when stamps were in a Memento.
    private readonly pendingStamps = new Map<string, CommitStampRecord>();
    // A pending write's change, applied to the file as it is now.
    private readonly pendingViews = new Map<
        string,
        (current: CommitStampRecord | undefined) => CommitStampRecord
    >();
    // Each commit's last stamp write, which the next one waits for.
    private readonly stampWrites = new Map<string, Promise<void>>();
    // A 0.43.36 stamp whose file could not be written: its token stands in while the commit
    // has no file, so an entry saved before any stamp stays outdated.
    private readonly unmovedStamps = new Map<string, string>();
    // The token each fence's begin wrote, so its end keeps only another fence's hold.
    private readonly beginTokens = new WeakMap<CiActionFenceRecord, string>();

    /**
     * Loads the stored fences, so they apply before the first fetch, and arms each
     * not-seen timer from its stored time.
     *
     * @param state - VS Code workspaceState-compatible storage.
     * @param options - Clock, trace and the shared stamp files.
     */
    constructor(
        private readonly state: CiActionFenceState,
        options: CiActionFenceStoreOptions = {},
    ) {
        this.now = options.now ?? Date.now;
        this.trace = options.trace;
        this.stampFiles = options.stamps;
        this.stampKeepMs = options.stampKeepMs;
        if (this.stampFiles && !this.stampKeepMs) {
            throw new Error("Commit stamp files need the stores' keep age.");
        }
        this.stampLimit = options.stampLimit ?? COMMIT_STAMP_LIMIT;
        if (options.legacyState) this.moveLegacyStamps(options.legacyState);
        // A malformed record, or one stored under another fence's key, is dropped; the
        // rest still apply.
        this.fences = state
            .keys()
            .filter((key) => key.startsWith(ACTION_FENCE_KEY_PREFIX))
            .map((key) => [key, state.get<unknown>(key)] as const)
            .filter(([key, value]) => isFenceRecord(value) && storageKey(value) === key)
            .map(([, value]) => value as CiActionFenceRecord);
        for (const fence of this.fences) this.arm(fence);
    }

    /**
     * Writes a fence and waits for the write. It applies in memory at once, so results
     * already in flight are not persisted. A failed write removes it again, also from
     * storage (a write may store and still reject), and rejects: the action must not be
     * sent. A target that already has a fence in the repository rejects at once and keeps
     * that fence: the earlier action must end first, since the evidence of one could end
     * the other's fence. A fence the user's Refresh ended, or `fail` started removing,
     * before its write finished also rejects. None of these rejections needs `fail`.
     *
     * @param start - The target, its click-time state and the provider's evidence rule.
     */
    async begin(start: CiActionFenceStart): Promise<void> {
        const record: CiActionFenceRecord = { ...start, at: this.now() };
        const id = fenceId(record);
        if (this.fences.some((fence) => fenceId(fence) === id)) {
            throw new Error("An earlier action on this target is still waiting.");
        }
        this.replaceFences([...this.fences, record]);
        this.unsettled.add(record);
        this.arm(record);
        try {
            // A held stamp in the same step as the fence: no other window saves or serves the
            // commit from here until the fence ends or its hold expires. Inside the try, so a
            // throw from the write is rolled back like a rejection.
            await Promise.all([this.persist(record), this.renewStamp(record.hash, [], record)]);
        } catch (error) {
            if (this.fences.includes(record)) {
                this.disarm(record);
                this.replaceFences(this.fences.filter((fence) => fence !== record));
                // The stamp write may have landed while the fence write failed: drop this
                // begin's hold, or other windows stay held for an action never sent.
                this.renewStamp(record.hash, [record]).catch(() =>
                    this.traceFence("failed", record),
                );
                try {
                    await this.persist(record);
                } catch {
                    // Stored anyway, it reads "not seen yet" after 10 min and Refresh ends it.
                    this.traceFence("failed", record);
                }
            }
            throw error;
        } finally {
            this.unsettled.delete(record);
        }
        // Refresh may end the fence while its write is still pending (it reads "not seen
        // yet" after 10 min), and `fail` may be removing it; with no fence stored, the
        // action must not be sent.
        if (!this.fences.includes(record) || this.removing.has(record)) {
            throw new Error("The action's fence was ended before it was sent.");
        }
        // Numbered once its write settled: a fetch started during the write predates the send.
        this.begunAt.set(record, ++this.begun);
        this.traceFence("fenced", record);
        this.emit(this.beginListeners, { repoKey: record.repoKey, hash: record.hash });
    }

    /**
     * Ends a fence after a definite failure of its request (forbidden, another HTTP
     * error, or not sent). The fence stays in memory until its removal is stored, so this
     * window matches what a restart would load; a failed removal write rejects, and a
     * later call retries it.
     *
     * @param repoKey - Repository the action ran in.
     * @param hash - Fenced commit.
     * @param targetId - The action's target id.
     */
    async fail(repoKey: string, hash: string, targetId: string): Promise<void> {
        const id = fenceId({ repoKey, hash, targetId });
        const failed = this.fences.filter((fence) => fenceId(fence) === id);
        if (failed.length === 0) return;
        // The action never ran, so nothing fetched meanwhile predates it: no end event. The
        // commit is still stamped again, as at every fence end, so no save made under the
        // begin stamp outlives the fence.
        for (const fence of failed) this.removing.add(fence);
        try {
            await Promise.all(failed.map((fence) => this.persist(fence)));
        } catch (error) {
            for (const fence of failed) this.traceFence("failed", fence);
            throw error;
        } finally {
            for (const fence of failed) this.removing.delete(fence);
        }
        for (const fence of failed) this.disarm(fence);
        this.replaceFences(this.fences.filter((fence) => !failed.includes(fence)));
        this.renewStamp(hash, failed).catch(() => this.traceFence("failed", failed[0]));
    }

    /**
     * How many fences began in this window. Capture it when a fetch starts and pass it to
     * `resolve`, so a fetch already in flight when a fence began never ends that fence.
     */
    sequence(): number {
        return this.begun;
    }

    /**
     * Ends every fence of the commit in that repository that the fetched detail shows took
     * effect; another repository's fence for the same commit stays. The fences leave memory
     * before this returns its promise, so a write queued right after sees them gone.
     *
     * @param repoKey - Repository the detail was fetched for.
     * @param hash - The detail's commit.
     * @param detail - A freshly fetched detail.
     * @param fetchStarted - `sequence()` when the fetch started; fences begun after it stay.
     * @returns True when at least one fence ended.
     */
    async resolve(
        repoKey: string,
        hash: string,
        detail: CommitCiDetailData,
        fetchStarted?: number,
    ): Promise<boolean> {
        const ended = this.fences.filter(
            (fence) =>
                fence.repoKey === repoKey &&
                fence.hash === hash &&
                fence.provider === detail.provider &&
                !this.unsettled.has(fence) &&
                (fetchStarted === undefined || (this.begunAt.get(fence) ?? 0) <= fetchStarted) &&
                showsActionEffect(fence, detail),
        );
        await this.end(ended);
        return ended.length > 0;
    }

    /**
     * The user's Refresh on a target: ends its fence only once it reads "not seen yet";
     * while it still reads "Waiting…" the fence stays.
     *
     * @param repoKey - Repository the action ran in.
     * @param hash - Fenced commit.
     * @param targetId - The action's target id.
     * @returns True when the fence ended.
     */
    async endByUserRefresh(repoKey: string, hash: string, targetId: string): Promise<boolean> {
        const id = fenceId({ repoKey, hash, targetId });
        const ended = this.fences.filter((fence) => fenceId(fence) === id && this.notSeen(fence));
        await this.end(ended);
        return ended.length > 0;
    }

    /**
     * True while any fence exists for the commit. Repository-blind on purpose: the same
     * SHA in another repository only loses cross-restart caching, never correctness.
     *
     * @param hash - Commit hash.
     */
    isFenced(hash: string): boolean {
        return this.fences.some((fence) => fence.hash === hash);
    }

    /**
     * Moves each time a fence of the commit in the repository begins or ends in this window,
     * from the moment it is added (before its write settles) or removed; 0 when none did. Two
     * equal reads mean no fence of that commit began or ended in between.
     *
     * @param repoKey - Repository the action ran in.
     * @param hash - Commit hash.
     */
    fenceVersion(repoKey: string, hash: string): number {
        return this.versions.get(`${repoKey}\0${hash}`) ?? 0;
    }

    /**
     * The commit's stamp; see {@link CiActionFenceView.stampOf}.
     *
     * @param hash - Commit hash.
     */
    stampOf(hash: string): string | undefined {
        if (!this.stampFiles) return undefined;
        const key = hash.toLowerCase();
        const pending = this.pendingStamps.get(key);
        const onDisk = this.pendingViews.get(key);
        // The file may already hold another window's re-run that this window's pending write
        // has not read yet: that counts as held too.
        if (pending && onDisk && !this.isHeld(pending)) {
            const disk = onDisk(this.recordOf(this.stampFiles.read(hash)));
            if (this.isHeld(disk)) return `${HELD_PREFIX}${pending.token}`;
        }
        const read = pending
            ? { kind: "record" as const, record: pending }
            : this.stampFiles.read(hash);
        switch (read.kind) {
            case "none":
                return this.unmovedStamps.get(hash.toLowerCase());
            case "malformed":
                return MALFORMED_STAMP;
            case "unreadable":
                return UNREADABLE_STAMP;
            case "record":
                return this.isHeld(read.record)
                    ? `${HELD_PREFIX}${read.record.token}`
                    : read.record.token;
        }
    }

    /** True when the commit stamps are kept in shared files, so fetches must name a commit. */
    stamps(): boolean {
        return this.stampFiles !== undefined;
    }

    /**
     * The newest fence of the commit in the repository, as the served detail carries it.
     *
     * @param repoKey - Repository the detail is served for.
     * @param hash - Commit hash.
     */
    fenceFor(repoKey: string, hash: string): CommitCiDetail["actionFence"] {
        const newest = this.fences
            .filter((fence) => fence.repoKey === repoKey && fence.hash === hash)
            .reduce<CiActionFenceRecord | undefined>(
                (latest, fence) => (latest && latest.at > fence.at ? latest : fence),
                undefined,
            );
        if (!newest) return undefined;
        return { targetId: newest.targetId, action: newest.action, notSeen: this.notSeen(newest) };
    }

    /**
     * Listens for a fence switching to "not seen yet"; the host re-posts the detail with
     * no fetch.
     *
     * @param listener - Called with the fenced commit.
     * @returns A disposable that removes the listener.
     */
    onDidChange(listener: (change: CiActionFenceChange) => void): { dispose(): void } {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
    }

    /**
     * Listens for a fence beginning, once its write settled and just before its action is
     * sent; the HEAD monitor, stopped on a settled HEAD, wakes on it.
     *
     * @param listener - Called with the fenced commit.
     * @returns A disposable that removes the listener.
     */
    onDidBegin(listener: (change: CiActionFenceChange) => void): { dispose(): void } {
        this.beginListeners.add(listener);
        return { dispose: () => this.beginListeners.delete(listener) };
    }

    /**
     * Listens for a commit's fence ending by evidence or the user's Refresh (not by a
     * definite failure). Called synchronously, before the end is stored, so the caches
     * drop what they hold for the commit before any later write. The end is stored only
     * once every promise the listeners return resolves; a rejection keeps the fence
     * stored, so it applies again after a restart.
     *
     * @param listener - Called with the commit whose fence ended; may return the removal
     *   of what a cache stored for it.
     * @returns A disposable that removes the listener.
     */
    onDidEnd(listener: (hash: string) => unknown): { dispose(): void } {
        this.endListeners.add(listener);
        return { dispose: () => this.endListeners.delete(listener) };
    }

    /** Clears every timer and listener; the stored fences stay. */
    dispose(): void {
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear();
        this.listeners.clear();
        this.beginListeners.clear();
        this.endListeners.clear();
    }

    // Every add and removal after loading goes through here, so `fenceVersion` sees each one.
    private replaceFences(next: readonly CiActionFenceRecord[]): void {
        const changed = [
            ...next.filter((fence) => !this.fences.includes(fence)),
            ...this.fences.filter((fence) => !next.includes(fence)),
        ];
        this.fences = next;
        for (const key of new Set(changed.map((fence) => `${fence.repoKey}\0${fence.hash}`))) {
            this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
        }
    }

    private notSeen(fence: CiActionFenceRecord): boolean {
        return this.notSeenFired.has(fence) || this.now() - fence.at >= ACTION_FENCE_NOT_SEEN_MS;
    }

    private async end(ended: readonly CiActionFenceRecord[]): Promise<void> {
        if (ended.length === 0) return;
        for (const fence of ended) this.disarm(fence);
        this.replaceFences(this.fences.filter((fence) => !ended.includes(fence)));
        for (const fence of ended) this.retained.add(fence);
        // Before the end listeners run: what any window fetched while the fence stood may be
        // the pre-action answer. A failed write leaves other windows on the begin's stamp.
        for (const fence of new Map(ended.map((each) => [each.hash, each])).values()) {
            const endedOfCommit = ended.filter((each) => each.hash === fence.hash);
            this.renewStamp(fence.hash, endedOfCommit).catch(() =>
                this.traceFence("failed", fence),
            );
        }
        // Every fence whose key is rewritten: the ended ones, plus earlier retained fences a
        // removal here covered, which may sit under another target's key.
        const rewrite = new Set(ended);
        const removals = [...new Set(ended.map((fence) => fence.hash))].map(async (hash) => {
            // A removal covers every fence of the commit retained when it starts, earlier
            // ends included; a fence retained later waits for its own removal.
            const covered = [...this.retained].filter((fence) => fence.hash === hash);
            if (!(await this.emitEnd(hash))) return;
            for (const fence of covered) {
                this.retained.delete(fence);
                rewrite.add(fence);
            }
        });
        await Promise.all(removals);
        for (const fence of ended) if (this.retained.has(fence)) this.traceFence("failed", fence);
        try {
            await Promise.all([...rewrite].map((fence) => this.persist(fence)));
        } catch {
            // The fence is gone for this window; after a restart it applies again until a
            // fetch shows the action or the user refreshes, which costs caching only.
            for (const fence of ended) this.traceFence("failed", fence);
        }
    }

    // Writes only the key of the fence's target, with this window's value for it when the
    // write runs (writes run in order): the live fence unless it is being removed, else an
    // ended fence still retained, else nothing (the key is removed).
    private persist(target: CiActionFenceRecord): Promise<void> {
        const id = fenceId(target);
        const write = this.writes.then(() => {
            const value =
                this.fences.find((fence) => fenceId(fence) === id && !this.removing.has(fence)) ??
                [...this.retained].find((fence) => fenceId(fence) === id);
            return this.state.update(storageKey(target), value);
        });
        this.writes = write.then(
            () => undefined,
            () => undefined,
        );
        return write;
    }

    /**
     * Writes a new token for the commit (this window reads it at once, before the file lands),
     * then deletes old stamps once there are too many. A begin adds a hold under its token,
     * until the fence's not-seen time; an end removes the holds of the fences it ends. Every
     * other unexpired hold is kept: another fence on the commit, in any window, has not ended
     * yet. The file is read and written under the commit's lock, so two windows writing
     * together keep both holds; a window of an older version takes no lock and can still drop
     * one.
     *
     * @param hash - The commit.
     * @param ended - The commit's fences this write ends.
     * @param begun - The fence this write begins.
     */
    private async renewStamp(
        hash: string,
        ended: readonly CiActionFenceRecord[],
        begun?: CiActionFenceRecord,
    ): Promise<void> {
        const files = this.stampFiles;
        if (!files) return;
        const now = this.now();
        const token = randomUUID();
        const ours = new Set(ended.map((fence) => this.beginTokens.get(fence)));
        if (begun) this.beginTokens.set(begun, token);
        const renewed = (
            current: CommitStampRecord | undefined,
            stamp: string,
        ): CommitStampRecord => {
            const holds: Record<string, number> = Object.fromEntries(
                Object.entries(current?.holds ?? {}).filter(
                    ([held, until]) => now < until && !ours.has(held),
                ),
            );
            if (begun) holds[token] = begun.at + ACTION_FENCE_NOT_SEEN_MS;
            return Object.keys(holds).length > 0
                ? { token: stamp, at: now, holds }
                : { token: stamp, at: now };
        };
        // This window reads its own view at once; the file gets the change of what is on disk.
        // When another window wrote in between, the file gets a token of its own, so nothing
        // saved under this window's view, which lacked that write, matches the file.
        const seen = this.currentRecord(hash);
        await this.writeStamp(
            files,
            hash,
            renewed(seen, token),
            () =>
                files.update(hash, (read) => {
                    const current = this.recordOf(read);
                    const same = JSON.stringify(current) === JSON.stringify(seen);
                    return renewed(current, same ? token : randomUUID());
                }),
            (current) => renewed(current, token),
        );
        // The keep age is read now, so a store's max age set after start still counts.
        Promise.resolve()
            .then(() => files.cleanup((this.stampKeepMs as () => number)(), this.stampLimit))
            .catch(() => {
                // A later write cleans up again.
            });
    }

    // This window reads the record at once; once the write settles the file is the truth:
    // written, or left as it was when the write failed.
    private async writeStamp(
        files: CommitStampFiles,
        hash: string,
        record: CommitStampRecord,
        run: () => Promise<void>,
        onDisk?: (current: CommitStampRecord | undefined) => CommitStampRecord,
    ): Promise<void> {
        const key = hash.toLowerCase();
        this.pendingStamps.set(key, record);
        if (onDisk) this.pendingViews.set(key, onDisk);
        else this.pendingViews.delete(key);
        // In call order: an earlier write still retrying must not land over a later one.
        const previous = this.stampWrites.get(key);
        const write = previous ? previous.then(run, run) : run();
        this.stampWrites.set(key, write);
        try {
            await write;
        } finally {
            if (this.pendingStamps.get(key) === record) {
                this.pendingStamps.delete(key);
                this.pendingViews.delete(key);
            }
            if (this.stampWrites.get(key) === write) this.stampWrites.delete(key);
        }
    }

    // The commit's record as this window sees it: its own pending write, else the file. A file
    // that cannot be read may hold another window's re-run, so it counts as held until a re-run
    // would read "not seen yet" (caching cost only).
    private currentRecord(hash: string): CommitStampRecord | undefined {
        const pending = this.pendingStamps.get(hash.toLowerCase());
        if (pending) return pending;
        return this.recordOf(this.stampFiles?.read(hash));
    }

    private recordOf(read: CommitStampRead | undefined): CommitStampRecord | undefined {
        if (read?.kind === "unreadable") {
            const now = this.now();
            return {
                token: "unreadable",
                at: now,
                holds: { unreadable: now + ACTION_FENCE_NOT_SEEN_MS },
            };
        }
        return read?.kind === "record" ? read.record : undefined;
    }

    private isHeld(record: CommitStampRecord): boolean {
        const now = this.now();
        return Object.values(record.holds ?? {}).some((until) => now < until);
    }

    /**
     * Moves 0.43.36's globalState stamps to stamp files, each with a fresh token, so no entry
     * saved under an old stamp, or before any stamp, becomes servable again; a commit that
     * already has a stamp file keeps it. Each key is deleted once its file is written; a key
     * left by a failure, or put back by an old window, is moved at the next start.
     */
    private moveLegacyStamps(legacy: CiActionFenceState): void {
        const files = this.stampFiles;
        for (const key of legacy
            .keys()
            .filter((each) => each.startsWith(COMMIT_STAMP_KEY_PREFIX))) {
            const hash = key.slice(COMMIT_STAMP_KEY_PREFIX.length);
            const value = legacy.get<unknown>(key);
            const record: CommitStampRecord = {
                token: randomUUID(),
                at: isStampRecord(value) ? value.at : this.now(),
            };
            // Only when still absent: another window may have stamped the commit since.
            const move =
                files &&
                files.read(hash).kind === "none" &&
                !this.pendingStamps.has(hash.toLowerCase())
                    ? this.writeStamp(files, hash, record, () =>
                          files.createIfAbsent(hash, record),
                      ).catch((error: unknown) => {
                          this.unmovedStamps.set(hash.toLowerCase(), record.token);
                          throw error;
                      })
                    : Promise.resolve();
            move.then(() => legacy.update(key, undefined)).catch(() => {
                // Kept for the next start.
            });
        }
    }

    private arm(fence: CiActionFenceRecord): void {
        const delay = Math.max(0, fence.at + ACTION_FENCE_NOT_SEEN_MS - this.now());
        const timer = setTimeout(() => {
            this.timers.delete(fence);
            this.notSeenFired.add(fence);
            this.emit(this.listeners, { repoKey: fence.repoKey, hash: fence.hash });
        }, delay);
        this.timers.set(fence, timer);
    }

    private disarm(fence: CiActionFenceRecord): void {
        const timer = this.timers.get(fence);
        if (timer !== undefined) clearTimeout(timer);
        this.timers.delete(fence);
        this.notSeenFired.delete(fence);
    }

    private emit<T>(listeners: ReadonlySet<(value: T) => void>, value: T): void {
        for (const listener of listeners) {
            try {
                listener(value);
            } catch {
                // One listener's failure must not stop the others.
            }
        }
    }

    // Calls every end listener synchronously; true once every removal they return succeeded.
    private async emitEnd(hash: string): Promise<boolean> {
        let threw = false;
        const removals: unknown[] = [];
        for (const listener of this.endListeners) {
            try {
                removals.push(listener(hash));
            } catch {
                threw = true;
            }
        }
        const settled = await Promise.allSettled(removals);
        return !threw && settled.every((result) => result.status === "fulfilled");
    }

    private traceFence(outcome: "fenced" | "failed", fence: CiActionFenceRecord): void {
        this.trace?.({
            kind: "fence",
            outcome,
            repoKey: fence.repoKey,
            provider: fence.provider,
            hash: fence.hash,
            ...(outcome === "failed" && { reason: "storage" as const }),
        });
    }
}

function fenceId(fence: Pick<CiActionFenceRecord, "repoKey" | "hash" | "targetId">): string {
    return `${fence.repoKey}\0${fence.hash}\0${fence.targetId}`;
}

// The fence's own Memento key; one target in one repository has at most one fence.
function storageKey(fence: Pick<CiActionFenceRecord, "repoKey" | "hash" | "targetId">): string {
    return `${ACTION_FENCE_KEY_PREFIX}${encodeURIComponent(fence.repoKey)}/${fence.hash}/${encodeURIComponent(fence.targetId)}`;
}

// Provider job ids are decimal integers; anything else cannot be ordered, so it never
// counts as newer.
function isNewerId(id: string, than: string | undefined): boolean {
    if (than === undefined || !/^\d+$/.test(id) || !/^\d+$/.test(than)) return false;
    return BigInt(id) > BigInt(than);
}

const PROVIDERS: ReadonlySet<string> = new Set<ProviderId>([
    "github",
    "gitlab",
    "bitbucket-cloud",
    "bitbucket-server",
]);
const ACTIONS: ReadonlySet<string> = new Set<CiAction>(["rerunFailed", "rerunJob", "cancel"]);
const EVIDENCE: ReadonlySet<string> = new Set<CiActionEvidence>([
    "runAttempt",
    "newerJobSameLogicalId",
    "newerJobInPipeline",
    "cancelled",
]);
const STATES: ReadonlySet<string> = new Set<CiState>([
    "queued",
    "running",
    "success",
    "failure",
    "cancelled",
    "skipped",
    "neutral",
    "unknown",
]);

function isOptional(value: unknown, type: "string" | "number"): boolean {
    return value === undefined || typeof value === type;
}

function isFenceRecord(value: unknown): value is CiActionFenceRecord {
    if (!value || typeof value !== "object") return false;
    const fence = value as Partial<Record<keyof CiActionFenceRecord, unknown>>;
    const before = fence.before as Partial<Record<keyof CiActionFenceBefore, unknown>> | null;
    return (
        typeof fence.repoKey === "string" &&
        typeof fence.hash === "string" &&
        typeof fence.provider === "string" &&
        PROVIDERS.has(fence.provider) &&
        typeof fence.action === "string" &&
        ACTIONS.has(fence.action) &&
        typeof fence.targetId === "string" &&
        typeof fence.runId === "string" &&
        typeof fence.at === "number" &&
        Number.isFinite(fence.at) &&
        typeof fence.evidence === "string" &&
        EVIDENCE.has(fence.evidence) &&
        !!before &&
        typeof before === "object" &&
        typeof before.state === "string" &&
        STATES.has(before.state) &&
        isOptional(before.attempt, "number") &&
        isOptional(before.jobId, "string") &&
        isOptional(before.maxJobId, "string") &&
        isOptional(before.logicalId, "string")
    );
}
