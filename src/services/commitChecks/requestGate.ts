// Long-lived request gates for commit-check HTTP calls. Every provider/API-origin
// bucket caps concurrent automatic work and shares server-directed cooldowns.

import { AsyncLocalStorage } from "node:async_hooks";
import { getErrorMessage } from "../../utils/errors";
import {
    createConditionalRequest,
    HttpError,
    recoverBodylessNotModified,
    SECONDARY_RATE_LIMIT,
    type FetchJsonWithMeta,
    type HttpResponseMetadata,
} from "./http";
import type { ProviderId } from "./types";

type HttpHeaders = Record<string, string | string[] | undefined>;
const REQUEST_WINDOW_MS = 60 * 60 * 1000;
// Fallback ceiling for a bucket that has never observed a usable server quota pair. Once a bucket
// learns its real limit and remaining count, only the reserve-based cooldown and 429/Retry-After
// handling govern it; see ProviderRequestGate.hasObservedQuota.
const MAX_AUTOMATIC_REQUESTS_PER_WINDOW = 300;
/**
 * Absolute ceiling for a bucket that does report a usable quota.
 *
 * The server's advertised limit governs below this; the constant only stops a server that
 * advertises an implausible one from removing the client-side bound altogether.
 */
export const MAX_OBSERVED_REQUESTS_PER_WINDOW = 5_000;
// How far ahead a reset may sit and still be believed as this bucket's quota window. No provider's
// window runs longer than an hour, so a day of slack absorbs clock skew while still rejecting a
// value that would hold an earned cap bypass open forever: `seconds * 1000` overflows to Infinity
// for an absurd header, and every `> now()` test accepts Infinity. Cooldowns deliberately do not
// use this horizon -- see clampCooldown for why they must fail the other way.
const MAX_RESET_HORIZON_MS = 24 * 60 * 60 * 1000;
const MAX_CONCURRENT_REQUESTS = 4;
const MIN_PRIMARY_RESERVE = 100;
const PRIMARY_RESERVE_RATIO = 0.1;
// GitHub: with no usable wait time, "wait for at least one minute before retrying".
const FALLBACK_COOLDOWN_MS = 60_000;

/**
 * Registry of provider and API-origin request gates.
 *
 * Each `(providerId, URL origin)` pair receives independent concurrency, rolling-start, and
 * cooldown state. `cooldownMessage` is injected so this transport-only service stays independent
 * from VS Code and future localization wiring.
 */
export class CommitChecksRequestGateRegistry {
    private readonly gates = new Map<string, ProviderRequestGate>();

    /**
     * Creates a registry with a caller-owned cooldown message and optional test clock.
     *
     * @param cooldownMessage - Safe message used when no server response detail is available.
     * @param now - Injectable clock for cooldown and rolling-window calculations.
     */
    constructor(
        private readonly cooldownMessage: string,
        private readonly now: () => number = Date.now,
    ) {}

    /**
     * Runs an automatic request through the gate for its provider/API-origin bucket.
     *
     * @param providerId - Commit-check provider that owns the request.
     * @param url - Full API URL used to determine the origin-specific bucket.
     * @param task - HTTP task; never invoked while its bucket is blocked. It receives the bucket
     *   generation captured after acquiring capacity, which response observers use to reject stale
     *   metadata after a reset.
     * @param credential - The account key the request's headers were tagged with
     *   ({@link credentialOf}); inside a {@link withTokenAccount} scope a missing or different one
     *   is refused.
     * @returns The HTTP task result.
     * @throws HttpError with status 429 while the bucket is cooling down. A refusal another host
     *   sent (a signed log link a redirect led to) is that host's limit and never cools this bucket.
     */
    run<T>(
        providerId: ProviderId,
        url: string,
        task: (generation: number) => Promise<T>,
        credential?: string,
    ): Promise<T> {
        return this.gateFor(providerId, url).run(
            task,
            new URL(url).origin.toLowerCase(),
            credential,
        );
    }

    /**
     * Runs `work` inside a slot the calling task holds on the bucket for `url`: the requests `work`
     * makes through this registry share that slot, one at a time, instead of queuing for another.
     * Each one is still admitted and counted like any request (cooldown, rolling budget, send
     * guard). The share ends when the holding task's slot is released, so work left running after
     * it queues like any other request. Only for work awaited by the holding task, such as a
     * write's admission check.
     *
     * @param providerId - Provider that owns the held bucket.
     * @param url - Any URL on the held bucket's API origin.
     * @param work - The reads to run in the held slot.
     * @throws When the caller holds no slot on that bucket.
     */
    holding<T>(providerId: ProviderId, url: string, work: () => Promise<T>): Promise<T> {
        const gate = this.gateFor(providerId, url);
        const lease = ownedSlots.getStore()?.find((slot) => slot.gate === gate && slot.active);
        if (!lease) {
            return Promise.reject(new Error("A held request slot is needed to share it."));
        }
        return sharedSlots.run([...(sharedSlots.getStore() ?? []), lease], work);
    }

    /**
     * Records token-free HTTP response metadata against the response's provider/API-origin bucket.
     *
     * @param providerId - Commit-check provider that received the response.
     * @param metadata - Response facts emitted by the shared HTTP helper.
     * @param generation - Optional task generation. Tagged production metadata is ignored when a
     *   reset has advanced the live bucket generation.
     */
    observeResponse(
        providerId: ProviderId,
        metadata: HttpResponseMetadata,
        generation?: number,
    ): void {
        const key = this.keyFor(providerId, metadata.url);
        const gate = this.gates.get(key);
        if (gate) {
            gate.observeResponse(metadata, generation);
            return;
        }
        // Legacy callers do not tag metadata, so preserve their ability to seed a bucket. Tagged
        // metadata is always from an already-started task and must not recreate a reset bucket.
        if (generation === undefined)
            this.gateFor(providerId, metadata.url).observeResponse(metadata);
    }

    /**
     * Read-only: when the provider/API-origin bucket for `url` accepts requests again.
     *
     * @param providerId - Commit-check provider that owns the bucket.
     * @param url - Any URL on the bucket's API origin.
     * @returns Epoch milliseconds of the cooldown end, or 0 when the bucket is not cooling down.
     */
    cooldownEnd(providerId: ProviderId, url: string): number {
        return this.gates.get(this.keyFor(providerId, url))?.cooldownEnd() ?? 0;
    }

    /**
     * Clears quota and cooldown state after a credential or configuration change.
     *
     * Idle buckets are discarded, while busy buckets retain their active tasks and waiters so a
     * reset cannot create a second concurrency pool for the same provider/API origin.
     */
    reset(): void {
        for (const [key, gate] of this.gates) {
            gate.reset();
            if (gate.isIdle()) this.gates.delete(key);
        }
    }

    private gateFor(providerId: ProviderId, url: string): ProviderRequestGate {
        const key = this.keyFor(providerId, url);
        let gate = this.gates.get(key);
        if (!gate) {
            gate = new ProviderRequestGate(
                providerId,
                MAX_CONCURRENT_REQUESTS,
                this.cooldownMessage,
                this.now,
            );
            this.gates.set(key, gate);
        }
        return gate;
    }

    private keyFor(providerId: ProviderId, url: string): string {
        return `${providerId}:${new URL(url).origin.toLowerCase()}`;
    }
}

/**
 * A metadata fetch whose every request runs through the registry's bucket for `providerId` and
 * reports its response to that bucket, like activation's gated `FetchJson`. The re-request after
 * a body-less 304 is a request of its own: the bucket admits and counts it, cooldown included.
 *
 * @param registry - The request gate registry shared by every provider.
 * @param providerId - Provider whose bucket gates and observes the requests.
 * @param create - Builds the transport for one request with the bucket's response observer.
 */
export function gatedFetchWithMeta(
    registry: CommitChecksRequestGateRegistry,
    providerId: ProviderId,
    create: typeof createConditionalRequest = createConditionalRequest,
): FetchJsonWithMeta {
    return recoverBodylessNotModified((url, headers, conditional, revalidate, beforeSend) =>
        registry.run(
            providerId,
            url,
            async (generation) => {
                // Admitted: only now does the caller's check run, after any wait in the queue.
                await beforeSend?.();
                return create((response) => {
                    registry.observeResponse(providerId, response, generation);
                })(url, headers, conditional, revalidate);
            },
            credentialOf(headers),
        ),
    );
}

/**
 * Backward-compatible GitHub-only facade until activation wiring moves to the provider registry.
 *
 * New callers should use `CommitChecksRequestGateRegistry` so self-hosted providers cannot share
 * rate state accidentally. This facade retains the existing constructor and observer boundary.
 */
export class GitHubRequestGate {
    private readonly gate: ProviderRequestGate;

    /**
     * Creates the legacy GitHub facade.
     *
     * @param limit - Maximum concurrent GitHub requests.
     * @param now - Injectable clock for tests.
     */
    constructor(limit: number, now: () => number = Date.now) {
        this.gate = new ProviderRequestGate(
            "github",
            limit,
            "GitHub rate limit cooldown is active.",
            now,
        );
    }

    /**
     * Runs one GitHub request through the compatibility gate.
     *
     * Legacy callers receive 403 only when this gate blocks before their task starts. HTTP errors
     * thrown by a started task retain their original status code for provider-level handling.
     */
    async run<T>(task: () => Promise<T>): Promise<T> {
        let taskStarted = false;
        try {
            return await this.gate.run(async () => {
                taskStarted = true;
                return task();
            });
        } catch (error) {
            if (!taskStarted && error instanceof HttpError && error.statusCode === 429) {
                throw new HttpError(403, error.message, error.headers);
            }
            throw error;
        }
    }

    /** Records GitHub response quota metadata through the compatibility gate. */
    observeResponse(metadata: HttpResponseMetadata): void {
        this.gate.observeResponse(metadata);
    }

    /** Clears the GitHub compatibility gate after an authentication change. */
    reset(): void {
        this.gate.reset();
    }
}

/**
 * The gate refused a request because its bucket is cooling down or out of budget, before or after
 * the task was queued. Still a 429 `HttpError` for existing callers; `until` is the cooldown end.
 */
export class RequestGateCooldownError extends HttpError {
    /**
     * Builds the refusal with the time the bucket accepts requests again.
     *
     * @param message - Token-free cooldown message.
     * @param until - Epoch milliseconds when the cooldown ends.
     */
    constructor(
        message: string,
        readonly until: number,
    ) {
        super(429, message, {});
    }
}

const sendGuards = new AsyncLocalStorage<() => boolean>();

/** The account key each credential-bearing header object was built for. */
const credentialAccounts = new WeakMap<object, string>();

/**
 * Records the account the credential in `headers` belongs to, read from the same sign-in the
 * token came from. Inside a {@link withTokenAccount} scope the gate refuses a request whose headers
 * carry no tag or another account's, so a token read after a switch in another window is never
 * sent for this account's read (#467). A copy of the headers (`{ ...headers }`) has no tag.
 *
 * @param headers - The header object that carries the credential.
 * @param accountKey - The provider's account key for that credential.
 * @returns `headers`, tagged.
 */
export function tagCredential<H extends object>(headers: H, accountKey: string): H {
    credentialAccounts.set(headers, accountKey);
    return headers;
}

/**
 * The account key `headers` was tagged with by {@link tagCredential}.
 *
 * @param headers - A request's header object, if any.
 * @returns The key, or undefined for untagged or missing headers.
 */
export function credentialOf(headers: object | undefined): string | undefined {
    return headers === undefined ? undefined : credentialAccounts.get(headers);
}

/** One account-bound read: the account its requests must carry, and whether one was refused. */
export interface TokenAccountScope {
    readonly account: string;
    refused: boolean;
}

const tokenAccounts = new AsyncLocalStorage<TokenAccountScope>();

/**
 * Runs `work` so that every request it starts through a request gate must carry a credential
 * tagged with `scope.account`. A request that does not is refused before it is sent or counted,
 * and `scope.refused` turns true, so the caller can throw the whole read away and ask again.
 * Outside a scope the gate checks nothing.
 *
 * @param scope - The account the read runs under; `refused` is set by the gate.
 * @param work - The reads to bind to that account.
 */
export function withTokenAccount<T>(scope: TokenAccountScope, work: () => Promise<T>): Promise<T> {
    return tokenAccounts.run(scope, work);
}

/** The {@link withTokenAccount} scope the caller runs in, if any. */
export function enclosingTokenAccount(): TokenAccountScope | undefined {
    return tokenAccounts.getStore();
}

/** Inside a {@link withTokenAccount} scope, a request's credential was not tagged for its account. */
class CredentialAccountError extends Error {}

/**
 * Before `headers` are sent (the first request, after its wait in the gate, or a redirect hop),
 * refuses them unless `current`, the account read right now, is still the one they were tagged
 * with: another window may have switched since the token was read. Flags the enclosing
 * {@link withTokenAccount} scope like a refusal in the gate.
 *
 * @param headers - The tagged headers the request would carry.
 * @param current - The signed-in account, read right before the request.
 * @param message - The user-facing (localized) failure text; this module has no l10n of its own.
 * @throws CredentialAccountError when the accounts differ or the headers carry no tag.
 */
export function requireSignedInAccount(
    headers: object,
    current: string | undefined,
    message: string,
): void {
    const credential = credentialOf(headers);
    if (credential !== undefined && credential === current) return;
    const scope = tokenAccounts.getStore();
    if (scope) scope.refused = true;
    throw new CredentialAccountError(message);
}

/** One admitted task's slot; `active` turns false when the slot is released. */
interface SlotLease {
    readonly gate: ProviderRequestGate;
    active: boolean;
    /**
     * Settles when the last request sharing this slot is done or has left it; the next one waits
     * for it.
     */
    tail: Promise<void>;
}

/** The slots the running task was admitted to. */
const ownedSlots = new AsyncLocalStorage<readonly SlotLease[]>();

/** The slots `holding` shares with the reads of the running work. */
const sharedSlots = new AsyncLocalStorage<readonly SlotLease[]>();

/** A request the gate admitted was refused by its caller's send guard (the caller was cancelled). */
class SendRefusedError extends Error {}

/**
 * Runs `work` so that every request it starts through a request gate asks `maySend` once the gate
 * admits it, right before it is sent: false refuses it with {@link SendRefusedError}, so a caller
 * cancelled while its requests waited for a slot sends nothing more. Providers need no change.
 *
 * @param maySend - Read after the queue wait, inside the gate.
 * @param work - The reads to guard.
 */
export function withSendGuard<T>(maySend: () => boolean, work: () => Promise<T>): Promise<T> {
    return sendGuards.run(maySend, work);
}

/** Whether `error` was sent by `origin`; an error that names no host, or a gate with none, is. */
function answeredFrom(error: unknown, origin: string | undefined): boolean {
    if (origin === undefined || !(error instanceof HttpError) || error.url === undefined) {
        return true;
    }
    return new URL(error.url).origin.toLowerCase() === origin;
}

/** One provider/API-origin bucket with policy-specific response handling. */
class ProviderRequestGate {
    private active = 0;
    private readonly waiters: Array<() => void> = [];
    private cooldownUntil = 0;
    private cooldownError = "";
    // The last pause a throttle without a usable wait time got, and when it ends.
    private fallbackMs = 0;
    private fallbackEnd = 0;
    private readonly startedAt: number[] = [];
    private generation = 0;
    private rateLimit = 0;
    private rateRemaining: number | undefined;
    private rateResetAt = 0;
    // Earned only by parsing a usable limit+remaining pair AND a future reset for this provider;
    // never granted by provider identity or by default. Providers that parse no such pair (or only
    // a boolean near-limit signal) can never set this, so they stay on the static fallback cap.
    //
    // The reset is part of the bargain, not a detail: surrendering the fallback cap leaves the
    // reserve cooldown as the sole guard, and that cooldown cannot arm without a future reset. A
    // reset beyond MAX_RESET_HORIZON_MS does not count as usable, because an out-of-horizon value
    // stays in the future forever.
    //
    // This flag alone does not bound the bypass, and must not be read as if it did. It is
    // re-evaluated per observation, but only when an observation arrives: a header-less response
    // leaves the sticky GitHub quota triple untouched, and a bucket whose requests all fail at the
    // transport layer is never observed at all. Liveness is therefore re-derived where it is used,
    // in automaticRequestCeiling, rather than trusted from here.
    private hasObservedQuota = false;

    constructor(
        private readonly providerId: ProviderId,
        private readonly limit: number,
        private readonly cooldownMessage: string,
        private readonly now: () => number,
    ) {}

    async run<T>(
        task: (generation: number) => Promise<T>,
        origin?: string,
        credential?: string,
    ): Promise<T> {
        // Inside `holding`, a read shares the slot its caller holds: queuing for another could
        // wait on that very slot.
        const shared = sharedSlots.getStore()?.find((slot) => slot.gate === this && slot.active);
        if (shared) return this.runShared(shared, task, origin, credential);
        this.pruneStartedAt();
        this.throwIfCoolingDown();
        this.throwIfRequestBudgetExhausted();
        await this.acquire();
        const lease: SlotLease = { gate: this, active: true, tail: Promise.resolve() };
        try {
            return await ownedSlots.run([...(ownedSlots.getStore() ?? []), lease], () =>
                this.start(task, origin, credential),
            );
        } finally {
            lease.active = false;
            // A shared request already sent in this slot keeps it occupied until it settles.
            await lease.tail;
            this.release();
        }
    }

    /** One request in a shared slot: after the slot's previous request, admitted like any other. */
    private async runShared<T>(
        lease: SlotLease,
        task: (generation: number) => Promise<T>,
        origin: string | undefined,
        credential: string | undefined,
    ): Promise<T> {
        const previous = lease.tail;
        let done!: () => void;
        lease.tail = new Promise<void>((resolve) => {
            done = resolve;
        });
        try {
            await previous;
            // Released while this request waited its turn: it leaves the released slot, which
            // no longer waits for it, and queues for a slot of its own.
            if (!lease.active) {
                done();
                return await this.run(task, origin, credential);
            }
            return await this.start(task, origin, credential);
        } finally {
            done();
        }
    }

    /** Admits and counts one request in a slot this task holds, then sends it. */
    private async start<T>(
        task: (generation: number) => Promise<T>,
        origin: string | undefined,
        credential: string | undefined,
    ): Promise<T> {
        let taskGeneration: number | undefined;
        try {
            this.pruneStartedAt();
            this.throwIfCoolingDown();
            this.throwIfRequestBudgetExhausted();
            // Before the start is counted: a refused request never reached the provider.
            if (sendGuards.getStore()?.() === false) {
                throw new SendRefusedError("The request was cancelled.");
            }
            const scope = tokenAccounts.getStore();
            if (scope && credential !== scope.account) {
                scope.refused = true;
                throw new CredentialAccountError(
                    credential === undefined
                        ? "The request had no account key bound to its credential (tagCredential), so it was not sent."
                        : "The request's credential is bound to another account than its read, so it was not sent.",
                );
            }
            const generation = this.generation;
            taskGeneration = generation;
            this.startedAt.push(this.now());
            return await task(generation);
        } catch (err) {
            if (taskGeneration === this.generation && answeredFrom(err, origin)) {
                this.rememberCooldown(err);
            }
            throw err;
        }
    }

    observeResponse(metadata: HttpResponseMetadata, generation?: number): void {
        if (generation !== undefined && generation !== this.generation) return;
        if (metadata.statusCode === 429) {
            const now = this.now();
            const until = readServerCooldownUntil(metadata, this.providerId, now);
            // The same pause the failed request's error records, so the end does not move.
            this.activateGenericCooldown(until > 0 ? until : this.fallbackUntil(now));
            return;
        }
        if (metadata.statusCode === 403 && this.providerId !== "github") return;

        switch (this.providerId) {
            case "github":
                this.observeGitHubResponse(metadata);
                return;
            case "gitlab":
                this.observeGitLabResponse(metadata);
                return;
            case "bitbucket-cloud":
                if (
                    headerValue(metadata.headers, "x-ratelimit-nearlimit")?.trim().toLowerCase() ===
                    "true"
                ) {
                    this.activateGenericCooldown(this.now() + REQUEST_WINDOW_MS);
                }
                return;
            case "bitbucket-server":
                return;
        }
    }

    reset(): void {
        this.generation += 1;
        this.startedAt.length = 0;
        this.rateLimit = 0;
        this.rateRemaining = undefined;
        this.rateResetAt = 0;
        this.hasObservedQuota = false;
        this.cooldownUntil = 0;
        this.cooldownError = "";
        this.fallbackMs = 0;
        this.fallbackEnd = 0;
    }

    /** The cooldown end in epoch milliseconds, or 0 when the bucket is not cooling down. */
    cooldownEnd(): number {
        return this.now() < this.cooldownUntil ? this.cooldownUntil : 0;
    }

    /** Returns whether this bucket has neither in-flight tasks nor queued waiters. */
    isIdle(): boolean {
        return this.active === 0 && this.waiters.length === 0;
    }

    private observeGitHubResponse(metadata: HttpResponseMetadata): void {
        const limit = readNonNegativeHeader(metadata.headers, "x-ratelimit-limit");
        if (limit !== undefined) this.rateLimit = limit;
        const remaining = readNonNegativeHeader(metadata.headers, "x-ratelimit-remaining");
        if (remaining !== undefined) this.rateRemaining = remaining;
        const resetAt = withinResetHorizon(
            readProviderResetAt(metadata.headers, "github"),
            this.now(),
        );
        if (resetAt > 0) this.rateResetAt = resetAt;
        // Judged on this response's own headers rather than the sticky fields, so a limit left
        // by one response cannot pair with a remaining and reset left by another into a budget
        // no server ever advertised -- which would lift the ceiling from the fallback cap to the
        // full advertised quota. observeGitLabResponse already reads its locals here.
        //
        // The reserve cooldown below keeps reading the sticky fields on purpose. A raised ceiling
        // is a permission and has to be earned outright; a cooldown is a brake, and a response
        // proving the quota is nearly spent must still be able to engage one even when it omits
        // the limit header.
        this.hasObservedQuota =
            limit !== undefined && limit > 0 && remaining !== undefined && resetAt > this.now();

        const reserve = Math.max(
            MIN_PRIMARY_RESERVE,
            Math.ceil(this.rateLimit * PRIMARY_RESERVE_RATIO),
        );
        if (
            this.rateRemaining !== undefined &&
            this.rateRemaining <= reserve &&
            this.rateResetAt > this.now()
        ) {
            this.activateGenericCooldown(clampCooldown(this.rateResetAt, this.now()));
        }
    }

    private observeGitLabResponse(metadata: HttpResponseMetadata): void {
        // Limit and reset are stored rather than kept local because automaticRequestCeiling reads
        // both to decide whether this bucket still holds a live quota; a provider that left either
        // unwritten would be judged against a field it never set. Remaining stays local: the
        // reserve check below is its only reader on this path.
        const limit = readNonNegativeHeader(metadata.headers, "ratelimit-limit");
        if (limit !== undefined) this.rateLimit = limit;
        const remaining = readNonNegativeHeader(metadata.headers, "ratelimit-remaining");
        const resetAt = withinResetHorizon(
            readProviderResetAt(metadata.headers, "gitlab"),
            this.now(),
        );
        if (resetAt > 0) this.rateResetAt = resetAt;
        this.hasObservedQuota =
            limit !== undefined && limit > 0 && remaining !== undefined && resetAt > this.now();
        if (
            limit !== undefined &&
            remaining !== undefined &&
            remaining <= Math.max(1, Math.ceil(limit * PRIMARY_RESERVE_RATIO)) &&
            resetAt > this.now()
        ) {
            this.activateGenericCooldown(clampCooldown(resetAt, this.now()));
        }
    }

    private async acquire(): Promise<void> {
        if (this.active < Math.max(1, this.limit)) {
            this.active += 1;
            return;
        }
        await new Promise<void>((resolve) => {
            this.waiters.push(resolve);
        });
    }

    private release(): void {
        const next = this.waiters.shift();
        if (next) {
            next();
            return;
        }
        this.active -= 1;
    }

    private throwIfCoolingDown(): void {
        if (this.now() < this.cooldownUntil) {
            throw new RequestGateCooldownError(
                this.cooldownError || this.cooldownMessage,
                this.cooldownUntil,
            );
        }
    }

    private rememberCooldown(reason: unknown): void {
        if (!isCooldownError(reason, this.providerId)) return;
        const now = this.now();
        let until = readServerCooldownUntil(reason, this.providerId, now);
        if (until === 0 && isRateLimited(reason, this.providerId)) until = this.fallbackUntil(now);
        if (until < this.cooldownUntil || (until === this.cooldownUntil && this.cooldownError)) {
            return;
        }
        this.cooldownUntil = until;
        this.cooldownError = getErrorMessage(reason);
    }

    /**
     * The end of the pause for a throttle that gave no usable wait time: one minute. GitHub asks
     * for exponential backoff while the limit continues, so there a throttle that comes back
     * within one pause length of the last pause ending doubles it, up to one request window. A
     * throttle answered while that pause runs (a request already in flight) keeps the same end.
     */
    private fallbackUntil(now: number): number {
        if (now < this.fallbackEnd) return this.fallbackEnd;
        const continues =
            this.providerId === "github" &&
            this.fallbackMs > 0 &&
            now - this.fallbackEnd <= this.fallbackMs;
        this.fallbackMs = continues
            ? Math.min(this.fallbackMs * 2, REQUEST_WINDOW_MS)
            : FALLBACK_COOLDOWN_MS;
        this.fallbackEnd = now + this.fallbackMs;
        return this.fallbackEnd;
    }

    private pruneStartedAt(): void {
        const expiresAt = this.now() - REQUEST_WINDOW_MS;
        while (this.startedAt[0] !== undefined && this.startedAt[0] <= expiresAt) {
            this.startedAt.shift();
        }
    }

    private throwIfRequestBudgetExhausted(): void {
        if (this.startedAt.length < this.automaticRequestCeiling()) return;
        this.activateGenericCooldown(this.startedAt[0] + REQUEST_WINDOW_MS);
        this.throwIfCoolingDown();
    }

    /**
     * Requests this bucket may start per rolling window.
     *
     * A bucket reporting a live quota is governed by the reserve cooldown rather than the static
     * fallback, so its ceiling follows the advertised limit. It keeps a ceiling either way: that
     * cooldown is driven entirely by server-supplied numbers, so a server reporting plenty would
     * otherwise leave no client-side bound at all.
     *
     * Liveness is re-derived here rather than taken from hasObservedQuota, which only changes when
     * a response is observed. The cases most worth bounding are the ones where responses stop
     * arriving -- a connection that fails at the transport layer never reaches the observer -- so
     * reading the flag alone would let a bucket keep a raised ceiling for as long as it stayed
     * broken.
     *
     * The advertised limit can only raise the ceiling, never lower it. A provider whose window is
     * shorter than REQUEST_WINDOW_MS advertises a number smaller than this window's budget, and
     * honouring that literally would throttle a bucket below the fallback that governs one which
     * reported no quota at all.
     */
    private automaticRequestCeiling(): number {
        if (!this.hasObservedQuota || this.rateResetAt <= this.now()) {
            return MAX_AUTOMATIC_REQUESTS_PER_WINDOW;
        }
        return Math.max(
            MAX_AUTOMATIC_REQUESTS_PER_WINDOW,
            Math.min(this.rateLimit, MAX_OBSERVED_REQUESTS_PER_WINDOW),
        );
    }

    private activateGenericCooldown(until: number): void {
        if (until <= this.cooldownUntil) return;
        this.cooldownUntil = until;
        this.cooldownError = "";
    }
}

function isCooldownError(reason: unknown, providerId: ProviderId): reason is HttpError {
    return (
        reason instanceof HttpError &&
        (reason.statusCode === 429 || (providerId === "github" && reason.statusCode === 403))
    );
}

/**
 * Whether GitHub answered "slow down" rather than "no access": a 429, or a 403 with a
 * `retry-after`, no quota left, or a body that names a secondary rate limit.
 */
export function isGitHubRateLimit(
    error: Pick<HttpError, "statusCode" | "headers" | "message" | "namesSecondaryRateLimit">,
): boolean {
    if (error.statusCode === 429) return true;
    return (
        error.statusCode === 403 &&
        (headerValue(error.headers, "retry-after") !== undefined ||
            headerValue(error.headers, "x-ratelimit-remaining") === "0" ||
            error.namesSecondaryRateLimit === true ||
            SECONDARY_RATE_LIMIT.test(error.message))
    );
}

/** Whether `error` asks this bucket to slow down, so it gets a pause even with no wait time. */
function isRateLimited(error: HttpError, providerId: ProviderId): boolean {
    return error.statusCode === 429 || (providerId === "github" && isGitHubRateLimit(error));
}

/**
 * The pause the server asked for (`retry-after`, or a reset once no quota is left), or 0. A
 * GitHub 429 with quota left is a secondary limit, whose reset time says nothing about it.
 */
function readServerCooldownUntil(
    metadata: Pick<HttpResponseMetadata, "statusCode" | "headers">,
    providerId: ProviderId,
    now: number,
): number {
    const retryAfter = clampCooldown(
        readRetryAfter(headerValue(metadata.headers, "retry-after"), now),
        now,
    );
    if (retryAfter > now) return retryAfter;

    const resetAt = clampCooldown(readProviderResetAt(metadata.headers, providerId), now);
    if (
        resetAt > now &&
        ((metadata.statusCode === 429 && providerId !== "github") ||
            headerValue(metadata.headers, "x-ratelimit-remaining") === "0")
    ) {
        return resetAt;
    }
    return 0;
}

/**
 * Parses a provider reset header into an absolute instant, or 0 when it carries no usable value.
 *
 * The instant is returned unbounded, Infinity included: callers decide what an implausible value
 * means, and the two callers need opposite answers.
 */
function readProviderResetAt(headers: HttpHeaders, providerId: ProviderId): number {
    const name = providerId === "gitlab" ? "ratelimit-reset" : "x-ratelimit-reset";
    const value = headerValue(headers, name);
    if (!value?.trim()) return 0;

    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const dateMs = Date.parse(value);
    return Number.isFinite(dateMs) ? dateMs : 0;
}

/**
 * Returns an instant only when it could be a real provider reset, and 0 otherwise.
 *
 * For decisions an out-of-horizon value should *withhold*: the cap bypass requires a future reset,
 * so discarding the value denies the bypass. Cooldowns need the opposite; see clampCooldown.
 */
function withinResetHorizon(instant: number, now: number): number {
    return Number.isFinite(instant) && instant <= now + MAX_RESET_HORIZON_MS ? instant : 0;
}

/**
 * Bounds a server-directed cooldown to one request window.
 *
 * Cooldowns cannot share withinResetHorizon, because they fail safe in the opposite direction.
 * Discarding an out-of-horizon value withholds a permission there; here it would discard the
 * backoff itself, drop to the 60-second fallback, and resume knocking on a server that asked for a
 * day. Clamping instead honours as much of the demand as any real window can justify, and a
 * provider that still wants more re-arms this from its next response.
 */
function clampCooldown(instant: number, now: number): number {
    if (Number.isNaN(instant) || instant <= now) return 0;
    return Math.min(instant, now + REQUEST_WINDOW_MS);
}

function headerValue(headers: HttpHeaders, name: string): string | undefined {
    const value = headers[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : value;
}

function readNonNegativeHeader(headers: HttpHeaders, name: string): number | undefined {
    const value = headerValue(headers, name);
    if (!value?.trim()) return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function readRetryAfter(value: string | undefined, now: number): number {
    if (!value) return 0;
    const seconds = Number(value);
    if (Number.isInteger(seconds) && seconds >= 0) return now + seconds * 1000;
    const dateMs = Date.parse(value);
    return Number.isFinite(dateMs) ? dateMs : 0;
}
