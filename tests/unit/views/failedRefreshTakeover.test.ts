// Repro (local only, never pushed): after a failed forced Refresh the Checks tab stops
// re-reading, and once a second view asks for the same commit the scan's pages go to that view
// only, so the first view keeps a scan state that is no longer true.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setE2eControlChannelActive } from "../../../src/e2e/activationState";
import {
    CiActionFenceStore,
    PERSISTED_MAX_AGE_MS,
    isHeldStamp,
} from "../../../src/services/commitChecks/ciActionFence";
import { CommitStampFiles } from "../../../src/services/commitChecks/commitStampFiles";
import {
    CiGenerations,
    type CiOperationContext,
} from "../../../src/services/commitChecks/ciGenerations";
import {
    CommitCiDetailService,
    type CommitCiDetailServiceOptions,
} from "../../../src/services/commitChecks/detailService";
import { NO_CI_CAPABILITIES } from "../../../src/shared/ci/capabilities";
import { PENDING_CHECK_RETRY_DELAYS_MS } from "../../../src/shared/ci/pollSchedule";
import type { CommitCiDetail } from "../../../src/types";
import {
    answerCommitCiDetailRequest,
    CommitCiDetailLoops,
} from "../../../src/views/ciDetailHandler";
import { removeScratchDirectoriesSync } from "../../helpers/scratchDirectories";

vi.mock("vscode", () => ({}));

const HASH = "a".repeat(40);

const running: CommitCiDetail = {
    hash: HASH,
    provider: "github",
    complete: false,
    outcome: "failure",
    runs: [
        {
            id: "1",
            name: "CI",
            state: "failure",
            jobs: [],
            jobsCoverage: { reason: "pageBound", shown: 1000 },
            failedScan: { state: "running", found: 0 },
        },
    ],
    runsCoverage: "full",
    otherChecks: [],
    otherChecksCoverage: "full",
    capabilities: NO_CI_CAPABILITIES,
    repoKey: "/repo",
};

beforeEach(() => setE2eControlChannelActive(true));
afterEach(() => setE2eControlChannelActive(false));

describe("failed Refresh, then another view takes the scan", () => {
    it("the first view does not stay on a stale scan state", async () => {
        const service = new CommitCiDetailService({ now: () => Date.now() });
        const serve = { repoKey: "/repo", capabilities: NO_CI_CAPABILITIES };
        let releaseLastPage!: () => void;
        const lastPage = new Promise<void>((resolve) => (releaseLastPage = resolve));
        let fetches = 0;
        const fetchDetail = async () => {
            fetches += 1;
            if (fetches === 1) {
                return {
                    ...running,
                    scanCursors: [{ runId: "1", runAttempt: 1, runName: "CI", url: "page-11" }],
                } as never;
            }
            return { ...running, outcome: "unavailable", error: "HTTP 502" } as never;
        };
        const source = {
            repoKey: () => "/repo",
            generations: new CiGenerations(),
            getDetail: (
                _hash: string,
                options: { force?: boolean },
                _ctx: unknown,
                onScanUpdate?: (update: CommitCiDetail) => void,
            ) =>
                service.getOrFetch("snapshot#detail", fetchDetail, serve, options, undefined, {
                    continueScan: async () => {
                        await lastPage;
                        return { failed: [] };
                    },
                    isCurrent: () => true,
                    onUpdate: (update) => onScanUpdate?.(update),
                } as never),
        };
        const request = (requestId: number, force?: boolean) => ({
            type: "requestCommitCiDetail",
            requestId,
            repoKey: "/repo",
            hash: HASH,
            ...(force && { force }),
        });

        // First view: opens the tab, then its Refresh fails.
        const firstLoops = new CommitCiDetailLoops();
        const firstPost = vi.fn();
        const opened = answerCommitCiDetailRequest(
            source as never,
            request(1),
            firstPost,
            firstLoops,
        );
        await vi.waitFor(() => expect(firstPost).toHaveBeenCalled());
        await answerCommitCiDetailRequest(source as never, request(2, true), firstPost, firstLoops);
        await opened;
        expect(firstPost.mock.calls.at(-1)?.[0].detail.refreshError, "setup").toBe("HTTP 502");

        // Second view asks for the same commit and takes the scan's pages over.
        const secondLoops = new CommitCiDetailLoops();
        const secondPost = vi.fn();
        const second = answerCommitCiDetailRequest(
            source as never,
            request(3),
            secondPost,
            secondLoops,
        );
        await vi.waitFor(() => expect(secondPost).toHaveBeenCalled());
        releaseLastPage();
        await vi.waitFor(() =>
            expect(secondPost.mock.calls.at(-1)?.[0].detail.runs[0].failedScan.state).toBe("done"),
        );
        secondLoops.dispose();
        firstLoops.dispose();
        await second;

        expect(
            firstPost.mock.calls.at(-1)?.[0].detail.runs[0].failedScan.state,
            "the first view must not keep a scan state that is no longer true",
        ).toBe("done");
    });

    it("the first view learns a paused page and then the final page", async () => {
        vi.useFakeTimers();
        try {
            const service = new CommitCiDetailService({ now: () => Date.now() });
            const serve = { repoKey: "/repo", capabilities: NO_CI_CAPABILITIES };
            const cursor = { runId: "1", runAttempt: 1, runName: "CI", url: "page-11" };
            let releasePausedPage!: () => void;
            const pausedPage = new Promise<void>((resolve) => (releasePausedPage = resolve));
            let fetches = 0;
            let pages = 0;
            const fetchDetail = async () => {
                fetches += 1;
                if (fetches === 1) return { ...running, scanCursors: [cursor] } as never;
                return { ...running, outcome: "unavailable", error: "HTTP 502" } as never;
            };
            const source = {
                repoKey: () => "/repo",
                generations: new CiGenerations(),
                getDetail: (
                    _hash: string,
                    options: { force?: boolean },
                    _ctx: unknown,
                    onScanUpdate?: (update: CommitCiDetail) => void,
                ) =>
                    service.getOrFetch("snapshot#detail", fetchDetail, serve, options, undefined, {
                        continueScan: async () => {
                            pages += 1;
                            if (pages > 1) return { failed: [] };
                            await pausedPage;
                            // The request gate's cooldown: the scan pauses for a second.
                            return {
                                pausedUntil: Date.now() + 1_000,
                                next: { ...cursor, url: "page-12" },
                            };
                        },
                        isCurrent: () => true,
                        onUpdate: (update) => onScanUpdate?.(update),
                    } as never),
            };
            const request = (requestId: number, force?: boolean) => ({
                type: "requestCommitCiDetail",
                requestId,
                repoKey: "/repo",
                hash: HASH,
                ...(force && { force }),
            });

            const firstLoops = new CommitCiDetailLoops();
            const firstPost = vi.fn();
            const opened = answerCommitCiDetailRequest(
                source as never,
                request(1),
                firstPost,
                firstLoops,
            );
            await vi.advanceTimersByTimeAsync(0);
            await answerCommitCiDetailRequest(
                source as never,
                request(2, true),
                firstPost,
                firstLoops,
            );
            await opened;
            expect(firstPost.mock.calls.at(-1)?.[0].detail.refreshError, "setup").toBe("HTTP 502");

            const secondLoops = new CommitCiDetailLoops();
            const secondPost = vi.fn();
            const second = answerCommitCiDetailRequest(
                source as never,
                request(3),
                secondPost,
                secondLoops,
            );
            await vi.advanceTimersByTimeAsync(0);
            expect(secondPost, "setup: the second view is shown").toHaveBeenCalled();

            releasePausedPage();
            await vi.advanceTimersByTimeAsync(0);
            expect(
                firstPost.mock.calls.at(-1)?.[0].detail.runs[0].failedScan.state,
                "the first view learns the pause",
            ).toBe("paused");
            await vi.advanceTimersByTimeAsync(1_000);
            const last = firstPost.mock.calls.at(-1)?.[0].detail;
            secondLoops.dispose();
            firstLoops.dispose();
            await vi.advanceTimersByTimeAsync(0);
            await second;

            expect(
                last.runs[0].failedScan.state,
                "the first view learns the final page after the pause",
            ).toBe("done");
            expect(last.refreshError, "the failed Refresh's error stays shown").toBe("HTTP 502");
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("failed Refresh during a running scan: fix round 1", () => {
    const KEY = "snapshot#detail";
    const serve = { repoKey: "/repo", capabilities: NO_CI_CAPABILITIES };
    const cursor = { runId: "1", runAttempt: 1, runName: "CI", url: "page-11" };
    const terminal = { failed: [] };
    const loops: CommitCiDetailLoops[] = [];

    function deferred<T>() {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>((done) => (resolve = done));
        return { resolve, promise };
    }

    function fetched(attempt = 1, overflow = true) {
        return {
            hash: HASH,
            provider: "github" as const,
            outcome: "failure" as const,
            complete: !overflow,
            runsCoverage: "full" as const,
            otherChecksCoverage: "full" as const,
            otherChecks: [],
            runs: [
                {
                    id: "1",
                    name: "CI",
                    state: "failure" as const,
                    attempt,
                    jobs: [],
                    jobsCoverage: overflow
                        ? { reason: "pageBound" as const, shown: 1000 }
                        : ("full" as const),
                },
            ],
            ...(overflow && { scanCursors: [{ ...cursor, runAttempt: attempt }] }),
        };
    }

    function failed(error = "HTTP 502") {
        return {
            ...fetched(),
            outcome: "unavailable" as const,
            runs: [],
            error,
            signInHost: "github.com",
        };
    }

    function fixture(
        options: CommitCiDetailServiceOptions = {},
        fences?: CiActionFenceStore,
        confirm?: () => Promise<void>,
    ) {
        const service = new CommitCiDetailService({ ...options, fences });
        const generations = new CiGenerations();
        const fetch = vi.fn(
            async (): Promise<ReturnType<typeof fetched> | ReturnType<typeof failed>> => fetched(),
        );
        const page = vi.fn(async (_cursor: typeof cursor): Promise<object> => terminal);
        const deliver = vi.fn();
        // Lets a test hold a fan-out callback back, to see what a late callback does.
        let publish = (emit: () => void, _data: CommitCiDetail) => emit();
        const read = (
            hash: string,
            options: { force?: boolean },
            ctx: CiOperationContext,
            update?: (data: CommitCiDetail) => void,
        ) =>
            service.getOrFetch(KEY, fetch, serve, { ...options, hash }, confirm, {
                continueScan: page,
                isCurrent: () => generations.isCurrent(ctx, "/repo"),
                onUpdate: (data: CommitCiDetail) => {
                    deliver(update, data);
                    publish(() => update?.(data), data);
                },
            } as never);
        const source = {
            generations,
            repoKey: () => "/repo",
            getDetail: read,
            ...(fences && {
                actions: {
                    fences,
                    run: vi.fn(),
                    refresh: (h: string, ctx: CiOperationContext, update?: never) =>
                        read(h, { force: true }, ctx, update),
                },
            }),
        };
        // Reads the service's private list of failed-Refresh hooks, for the cleanup paths
        // (eviction, clear, invalidate, a closed request) that no public behaviour shows.
        const retained = () =>
            (service as unknown as { failedRefreshHooks: Map<string, unknown[]> })
                .failedRefreshHooks;
        return {
            source: source as never,
            getDetail: source,
            service,
            generations,
            fetch,
            deliver,
            interceptDelivery: (next: typeof publish) => {
                publish = next;
            },
            page,
            retained,
            read: vi.spyOn(source, "getDetail"),
        };
    }

    function view(source: never) {
        const requests = new CommitCiDetailLoops();
        loops.push(requests);
        const post = vi.fn();
        let id = 0;
        return {
            post,
            last: () => post.mock.calls.at(-1)?.[0]?.detail as CommitCiDetail | undefined,
            ask: (force = false) =>
                answerCommitCiDetailRequest(
                    source,
                    { requestId: ++id, repoKey: "/repo", hash: HASH, force },
                    post,
                    requests,
                ),
            hide: () => requests.cancel(id),
            close: () => requests.dispose(),
        };
    }

    const settle = () => vi.advanceTimersByTimeAsync(0);
    const state = (v: ReturnType<typeof view>) => v.last()?.runs[0]?.failedScan?.state;

    async function openAndFail(f: ReturnType<typeof fixture>) {
        const a = view(f.source);
        void a.ask();
        await settle();
        expect(state(a), "initial scan").toBe("running");
        f.fetch.mockResolvedValueOnce(failed());
        await a.ask(true);
        expect(a.last()?.refreshError, "initial failed Refresh").toBe("HTTP 502");
        return a;
    }

    /** Another window's store clear outdates the entry, so a failed read may replace it (#531). */
    const outdate = (f: ReturnType<typeof fixture>) =>
        vi
            .spyOn(
                f.service as unknown as { storeGeneration(): string | undefined },
                "storeGeneration",
            )
            .mockReturnValue("cleared");

    beforeEach(() => vi.useFakeTimers());
    afterEach(async () => {
        for (const loop of loops.splice(0)) loop.dispose();
        await settle();
        vi.useRealTimers();
    });

    // A Refresh whose failed reply lands after another view's Refresh served newer data: the
    // reply is dropped, and A shows the newer data with no refreshError.
    async function lateFailedReplyDropped(f: ReturnType<typeof fixture>, source: never = f.source) {
        const inFlightPage = deferred<object>();
        const failureCaptured = deferred<void>();
        const releaseFailure = deferred<void>();
        f.page.mockReturnValueOnce(inFlightPage.promise).mockReturnValue(new Promise(() => {}));
        const reader = source as typeof f.getDetail;
        const underlyingRead = reader.getDetail.bind(reader);
        reader.getDetail = async (...args) => {
            const reply = await underlyingRead(...args);
            if (reply?.refreshError) {
                failureCaptured.resolve();
                await releaseFailure.promise;
            }
            return reply;
        };
        const a = view(source);
        void a.ask();
        await settle();
        f.fetch.mockResolvedValueOnce(failed());
        void a.ask(true);
        await failureCaptured.promise;
        const b = view(f.source);
        f.fetch.mockResolvedValueOnce(fetched());
        void b.ask(true);
        await settle();
        inFlightPage.resolve({ failed: [], next: { ...cursor, url: "page-12" } });
        await settle();
        expect(state(a), "setup: the Refresh request gets the newer scan page").toBe("running");
        expect(f.fetch, "setup: the open and two presses").toHaveBeenCalledTimes(3);
        // The second view's own ladder is not under test: only the Refresh request's is.
        b.close();
        releaseFailure.resolve();
        await settle();
        expect(a.last()?.refreshError, "the newer data never shows the late error").toBeUndefined();
        return a;
    }

    // #519: a view whose Refresh failed re-checks only while a scan runs, never forcing a read.
    it("F1: a late failed reply dropped for newer data shows no error, and the ladder re-checks the running scan only with non-forced reads", async () => {
        const f = fixture({ ttlMs: 1000 });
        const a = await lateFailedReplyDropped(f);
        const reads = f.read.mock.calls.length;
        await vi.advanceTimersByTimeAsync(60_000);
        const ladderReads = f.read.mock.calls.slice(reads);
        expect(ladderReads.length, "the ladder re-checks the running scan").toBeGreaterThan(0);
        expect(
            ladderReads.filter((call) => (call[1] as { force?: boolean })?.force === true),
            "no ladder read is forced",
        ).toEqual([]);
        expect(a.last()?.refreshError, "the last post carries no error").toBeUndefined();
    });

    // cubic 4910233211: only a failed Refresh whose error stays shown keeps HEAD's annotations.
    // Newer data that dropped the failed reply is read for them as on main.
    it("F1: a Refresh whose late failed reply was dropped for newer data reads HEAD's annotations from that data", async () => {
        const f = fixture({ ttlMs: 1000 });
        const refresh = vi.fn(async () => undefined);
        const source = {
            ...(f.source as object),
            annotations: {
                viewFor: () => undefined,
                onDidChange: () => ({ dispose: () => undefined }),
                open: vi.fn(),
                refresh,
            },
        } as never;
        const a = await lateFailedReplyDropped(f, source);
        await settle();
        expect(refresh, "A's Refresh reads HEAD's annotations once").toHaveBeenCalledTimes(1);
        expect(refresh.mock.calls[0]?.[0]?.detail, "from the newer data A shows").toEqual(a.last());
    });

    it("F2: a terminal page landing while the failed reply settles reaches the first view", async () => {
        const f = fixture();
        const pending = deferred<object>();
        const failure = deferred<ReturnType<typeof failed>>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = view(f.source);
        void a.ask();
        await settle();
        f.fetch.mockReturnValueOnce(failure.promise);
        const refresh = a.ask(true);
        await settle();
        const b = view(f.source);
        void b.ask();
        await settle();
        failure.resolve(failed());
        pending.resolve(terminal);
        await refresh;
        await settle();
        expect(state(b), "setup: the newest requester saw the terminal page").toBe("done");
        expect(a.last()?.refreshError, "the first view keeps its Refresh error").toBe("HTTP 502");
        expect(state(a), "the first view shows the terminal page").toBe("done");
    });

    it("F3: a newer attempt without overflow retires the first view's running scan", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        const b = view(f.source);
        f.fetch.mockResolvedValueOnce(fetched(2, false));
        await b.ask(true);
        pending.resolve({ runChanged: true, error: "new attempt" });
        await settle();
        expect(b.last()?.runs[0].attempt, "setup: the second view shows attempt 2").toBe(2);
        expect(["running", "paused"], "the first view shows no live scan").not.toContain(state(a));
        expect(a.last()?.runs[0].attempt, "the first view shows attempt 2").toBe(2);
    });

    it("F4: an evicted key releases its failed-Refresh hooks", async () => {
        const f = fixture({ maxEntries: 1 });
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        await openAndFail(f);
        expect(f.retained().has(KEY), "setup: the failed Refresh is listed").toBe(true);
        await f.service.getOrFetch("other", async () => fetched(2, false), serve, {});
        expect(f.retained().has(KEY), "eviction releases the key's hooks").toBe(false);
        pending.resolve(terminal);
        await settle();
    });

    it("F4: a new failed Refresh drops listed hooks that are no longer current", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        await openAndFail(f);
        f.generations.bumpAuth();
        const b = view(f.source);
        f.fetch.mockResolvedValueOnce(failed("HTTP 503"));
        await b.ask(true);
        expect(f.retained().get(KEY), "only the live request stays listed").toHaveLength(1);
        pending.resolve(terminal);
        await settle();
    });

    /** This window's fences and another window's, sharing one stamp folder. */
    function twoWindows() {
        const folder = mkdtempSync(join(tmpdir(), "intelligit-stamps-"));
        const workspace = () => ({ get: () => undefined, keys: () => [], update: async () => {} });
        const open = () =>
            new CiActionFenceStore(workspace(), {
                stamps: new CommitStampFiles(folder),
                stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
            });
        const fences = open();
        const elsewhere = open();
        return {
            fences,
            elsewhere,
            close: () => {
                fences.dispose();
                elsewhere.dispose();
                removeScratchDirectoriesSync(folder);
            },
        };
    }

    const rerun = {
        repoKey: "/repo",
        hash: HASH,
        provider: "github" as const,
        action: "rerunFailed" as const,
        targetId: "1",
        runId: "1",
        before: { attempt: 1, state: "failure" as const },
        evidence: "runAttempt" as const,
    };

    it("F4: another window's re-run retires the running scan a failed Refresh shows (#425)", async () => {
        const w = twoWindows();
        try {
            const f = fixture({}, w.fences);
            const pending = deferred<object>();
            f.page.mockReturnValueOnce(pending.promise);
            const a = await openAndFail(f);
            await w.elsewhere.begin(rerun);
            // A page that would keep scanning, so only the re-run can stop the scan.
            pending.resolve({ failed: [], next: { ...cursor, url: "page-12" } });
            await settle();
            expect(f.page, "no page is read past another window's re-run").toHaveBeenCalledTimes(1);
            expect(
                ["running", "paused"],
                "A must not keep showing a scan whose pages another window's re-run stopped",
            ).not.toContain(state(a));
        } finally {
            w.close();
        }
    });

    it("F4: another window's re-run retires a paused scan a failed Refresh shows (#425)", async () => {
        const w = twoWindows();
        try {
            const f = fixture({}, w.fences);
            const pending = deferred<object>();
            f.page.mockReturnValueOnce(pending.promise);
            const a = await openAndFail(f);
            pending.resolve({
                pausedUntil: Date.now() + 5_000,
                next: { ...cursor, url: "page-12" },
            });
            await settle();
            expect(state(a), "setup: the gate paused the scan").toBe("paused");
            await w.elsewhere.begin(rerun);
            await vi.advanceTimersByTimeAsync(5_000);
            // #519: the ladder's re-read may fetch the re-run's new entry and start its own scan.
            expect(
                f.page.mock.calls.map(([asked]) => asked.url),
                "the pause does not resume past the re-run",
            ).not.toContain("page-12");
            expect(
                ["running", "paused"],
                "A must not keep showing a paused scan that another window's re-run stopped",
            ).not.toContain(state(a));
        } finally {
            w.close();
        }
    });

    it("Codex #8: a detail read while another window's re-run is starting reaches the view marked as possibly old (#490)", async () => {
        const w = twoWindows();
        try {
            const f = fixture({}, w.fences);
            await w.elsewhere.begin(rerun);
            expect(isHeldStamp(w.fences.stampOf(HASH)), "setup: the commit is held").toBe(true);
            const a = view(f.source);
            void a.ask();
            await settle();
            expect(a.last()?.outcome, "setup: the view got the detail").toBe("failure");
            expect(a.last()?.actionFence, "setup: this window began no action").toBeUndefined();
            expect(
                a.last(),
                "a detail read while another window's re-run is starting must say it may be old",
            ).toMatchObject({ mayBeOld: true });
        } finally {
            w.close();
        }
    });

    it("review round: a re-post after another window's re-run began is marked as possibly old (#490)", async () => {
        const w = twoWindows();
        try {
            const f = fixture({}, w.fences);
            let annotationsChanged: (() => void) | undefined;
            const source = {
                ...(f.source as object),
                annotations: {
                    viewFor: () => undefined,
                    onDidChange: (listener: () => void) => {
                        annotationsChanged = listener;
                        return { dispose: () => undefined };
                    },
                    open: vi.fn(),
                    refresh: vi.fn(async () => undefined),
                },
            } as never;
            const a = view(source);
            void a.ask();
            await settle();
            expect(a.last()?.outcome, "setup: the view got the detail").toBe("failure");
            expect(a.last()?.mayBeOld, "setup: the first post is current").toBeUndefined();
            await w.elsewhere.begin(rerun);
            const before = a.post.mock.calls.length;
            annotationsChanged?.();
            expect(
                a.post,
                "setup: the annotations change re-posts the shown detail",
            ).toHaveBeenCalledTimes(before + 1);
            expect(
                a.last(),
                "a re-post after another window's re-run began must say it may be old",
            ).toMatchObject({ mayBeOld: true });
        } finally {
            w.close();
        }
    });

    it("review round: this window's own re-run shows as waiting, not as possibly old (#490)", async () => {
        const w = twoWindows();
        try {
            const f = fixture({}, w.fences);
            await w.fences.begin(rerun);
            expect(isHeldStamp(w.fences.stampOf(HASH)), "setup: the commit is held").toBe(true);
            const a = view(f.source);
            void a.ask();
            await settle();
            expect(
                a.last()?.actionFence,
                "setup: this window's fence rides on the detail",
            ).toBeDefined();
            expect(
                a.last()?.mayBeOld,
                "this window's own re-run must not mark its own detail as possibly old",
            ).toBeUndefined();
        } finally {
            w.close();
        }
    });

    it("Codex #10: a paused scan retired by another window's finished re-run reaches the view marked as possibly old (#490)", async () => {
        const w = twoWindows();
        try {
            const f = fixture({}, w.fences);
            const pending = deferred<object>();
            f.page.mockReturnValueOnce(pending.promise);
            const a = await openAndFail(f);
            // Long enough that the fake-clock steps of the wait below cannot end the pause.
            const pauseMs = 10 * 60_000;
            pending.resolve({
                pausedUntil: Date.now() + pauseMs,
                next: { ...cursor, url: "page-12" },
            });
            await settle();
            expect(state(a), "setup: the gate paused the scan").toBe("paused");
            await w.elsewhere.begin(rerun);
            await w.elsewhere.fail("/repo", HASH, "1");
            // The end's stamp write is real disk work; switching clocks would drop the pause timer.
            await vi.waitFor(() => {
                const stamp = w.fences.stampOf(HASH);
                expect(stamp !== undefined && !isHeldStamp(stamp), "setup: the re-run ended").toBe(
                    true,
                );
            });
            const before = a.post.mock.calls.length;
            await vi.advanceTimersByTimeAsync(pauseMs);
            // #519: later posts are the ladder's re-read of the re-run's new entry.
            const retired = a.post.mock.calls[before]?.[0].detail as CommitCiDetail | undefined;
            expect(
                ["running", "paused", undefined],
                "setup: the retired pause posted its stopped scan",
            ).not.toContain(retired?.runs[0]?.failedScan?.state);
            expect(
                retired,
                "the job tree read before another window's re-run must not come back as current",
            ).toMatchObject({ mayBeOld: true });
        } finally {
            w.close();
        }
    });

    it("a page the old scan requested before another window's re-run never lands in the new entry (#425)", async () => {
        const w = twoWindows();
        try {
            const f = fixture({}, w.fences);
            const oldPage = deferred<object>();
            f.page.mockReturnValueOnce(oldPage.promise).mockReturnValue(new Promise(() => {}));
            const a = view(f.source);
            void a.ask();
            await settle();
            await w.elsewhere.begin(rerun);
            await w.elsewhere.fail("/repo", HASH, "1");
            // The end's stamp write is real disk work: wait for it on the real clock.
            vi.useRealTimers();
            await vi.waitFor(() => {
                const stamp = w.fences.stampOf(HASH);
                expect(stamp !== undefined && !isHeldStamp(stamp), "setup: the re-run ended").toBe(
                    true,
                );
            });
            vi.useFakeTimers();
            // The same attempt again: only the stamp tells the two scans apart.
            void a.ask(true);
            await settle();
            expect(f.fetch, "setup: the press read the detail again").toHaveBeenCalledTimes(2);
            oldPage.resolve({
                failed: [
                    {
                        id: "900",
                        logicalId: "CI\0old",
                        name: "old failure",
                        checkName: "old failure",
                        state: "failure",
                        steps: [],
                    },
                ],
                next: { ...cursor, url: "page-12" },
            });
            await settle();
            const shown = await f.service.getCached(KEY, serve);
            expect(
                shown?.runs[0].jobs.map((job) => job.id),
                "a failed job read before the re-run must not show in the entry read after it",
            ).not.toContain("900");
        } finally {
            w.close();
        }
    });

    it("F5: a fence-end re-read and the listed Refresh hooks post one page once", async () => {
        const fences = new CiActionFenceStore(
            { get: () => undefined, keys: () => [], update: async () => {} },
            () => Date.now(),
        );
        try {
            const f = fixture({}, fences);
            const oldPage = deferred<object>();
            const newPage = deferred<object>();
            f.page.mockReturnValueOnce(oldPage.promise).mockReturnValueOnce(newPage.promise);
            const a = await openAndFail(f);
            await fences.begin({
                repoKey: "/repo",
                hash: HASH,
                provider: "github",
                action: "rerunFailed",
                targetId: "1",
                runId: "1",
                before: { attempt: 1, state: "failure" },
                evidence: "runAttempt",
            });
            const b = view(f.source);
            f.fetch.mockResolvedValueOnce(fetched(2));
            void b.ask(true);
            await settle();
            expect(a.last()?.runs[0].attempt, "setup: the fence-end re-read shows attempt 2").toBe(
                2,
            );
            const before = a.post.mock.calls.length;
            oldPage.resolve(terminal);
            await settle();
            expect(a.post, "setup: the old attempt's page is dropped").toHaveBeenCalledTimes(
                before,
            );
            newPage.resolve(terminal);
            await settle();
            expect(state(a), "the new attempt's page reached the view").toBe("done");
            expect(a.post, "one post for the single new page").toHaveBeenCalledTimes(before + 1);
        } finally {
            fences.dispose();
        }
    });

    it("F7 M7: a failed Refresh while the scan is paused still gets the resumed final page", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = view(f.source);
        void a.ask();
        await settle();
        pending.resolve({ pausedUntil: Date.now() + 1000, next: cursor });
        await settle();
        expect(state(a), "setup: paused before the Refresh").toBe("paused");
        f.fetch.mockResolvedValueOnce(failed());
        await a.ask(true);
        const b = view(f.source);
        void b.ask();
        await settle();
        await vi.advanceTimersByTimeAsync(1000);
        expect(state(a), "the Refresh that failed while paused gets the final page").toBe("done");
        expect(a.last()?.refreshError).toBe("HTTP 502");
    });

    it("F7 M8: the newest requester, itself listed, gets one page once", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        const b = view(f.source);
        f.fetch.mockResolvedValueOnce(failed("HTTP 503"));
        await b.ask(true);
        const posts = [a, b].map((each) => each.post.mock.calls.length);
        f.deliver.mockClear();
        pending.resolve(terminal);
        await settle();
        expect(f.deliver, "one hook call per requester").toHaveBeenCalledTimes(2);
        expect(a.post, "the first view posts the page once").toHaveBeenCalledTimes(posts[0] + 1);
        expect(b.post, "the newest view posts the page once").toHaveBeenCalledTimes(posts[1] + 1);
    });

    it("F7 M9: a listed request that is no longer current gets no page", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        await openAndFail(f);
        const b = view(f.source);
        f.fetch.mockResolvedValueOnce(failed("HTTP 503"));
        await b.ask(true);
        expect(f.retained().get(KEY), "setup: both failed Refreshes are listed").toHaveLength(2);
        // Both listed requests go stale after they were listed; only the newest read is current.
        f.generations.bumpAuth();
        const c = view(f.source);
        void c.ask();
        await settle();
        pending.resolve(terminal);
        await settle();
        expect(f.deliver, "one hook call, none for the stale listed hooks").toHaveBeenCalledTimes(
            1,
        );
    });

    it("F7 M10: clear() releases the failed-Refresh hooks", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        const posts = a.post.mock.calls.length;
        f.generations.bumpAuth();
        f.service.clear();
        pending.resolve(terminal);
        await settle();
        expect(a.post, "a late page of the old account is not posted").toHaveBeenCalledTimes(posts);
        expect(f.retained().size, "clear releases the hooks").toBe(0);
    });

    it("F7 M11: invalidate() releases the failed-Refresh hooks", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        await openAndFail(f);
        await f.service.invalidate(KEY);
        expect(f.retained().has(KEY), "invalidation releases the key").toBe(false);
        pending.resolve(terminal);
        await settle();
    });

    it("F7 M12: a posted detail carries no internal symbol key", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        const b = view(f.source);
        void b.ask();
        await settle();
        pending.resolve(terminal);
        await settle();
        expect(state(a), "setup: the page reached the first view").toBe("done");
        for (const call of a.post.mock.calls) {
            const posted = call[0].detail as object;
            expect(Object.getOwnPropertySymbols(posted), "symbol keys on a posted detail").toEqual(
                [],
            );
        }
    });

    it("G1: a newest read without a page callback still fans out and cleans up", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        // An action or log read: it takes the scan hooks but has no onUpdate.
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => true,
        } as never);
        pending.resolve(terminal);
        await settle();
        expect(state(a), "the failed Refresh sees the terminal page").toBe("done");
        expect(f.retained().has(KEY), "the terminal page releases the hooks").toBe(false);
        expect(f.fetch, "the read hit L1 and the page made no extra fetch").toHaveBeenCalledTimes(
            2,
        );
    });

    it.each(["clear", "invalidate"] as const)(
        "G2: %s between building a failed reply and listing it keeps the key released",
        async (operation) => {
            const ref: { f?: ReturnType<typeof fixture> } = {};
            const f = fixture({
                trace: (event) => {
                    if (event.kind !== "detail" || event.outcome !== "failed") return;
                    queueMicrotask(() => {
                        ref.f?.generations.bumpAuth();
                        if (operation === "clear") ref.f?.service.clear();
                        else void ref.f?.service.invalidate(KEY);
                    });
                },
            });
            ref.f = f;
            const pending = deferred<object>();
            f.page.mockReturnValueOnce(pending.promise);
            const a = view(f.source);
            void a.ask();
            await settle();
            f.fetch.mockResolvedValueOnce(failed());
            await a.ask(true);
            pending.resolve(terminal);
            await settle();
            expect(a.last()?.refreshError, "the old request was dropped").toBeUndefined();
            expect(f.retained().has(KEY), "a late failed reply cannot list a cleared key").toBe(
                false,
            );
        },
    );

    it("G3: two listed failed views re-reading on one fence end post the replacement once each", async () => {
        const fences = new CiActionFenceStore(
            { get: () => undefined, keys: () => [], update: async () => {} },
            () => Date.now(),
        );
        try {
            const f = fixture({}, fences);
            const p1 = deferred<object>();
            const p2 = deferred<object>();
            f.page.mockReturnValueOnce(p1.promise).mockReturnValueOnce(p2.promise);
            const a = await openAndFail(f);
            const b = view(f.source);
            f.fetch.mockResolvedValueOnce(failed("HTTP 503"));
            await b.ask(true);
            await fences.begin({
                repoKey: "/repo",
                hash: HASH,
                provider: "github",
                action: "rerunFailed",
                targetId: "1",
                runId: "1",
                before: { attempt: 1, state: "failure" },
                evidence: "runAttempt",
            });
            const c = view(f.source);
            f.fetch.mockResolvedValueOnce(fetched(2));
            void c.ask(true);
            await settle();
            const attempt2Posts = (v: typeof a) =>
                v.post.mock.calls.filter(([msg]) => msg.detail?.runs[0]?.attempt === 2).length;
            expect(attempt2Posts(a), "the first failed view shows the replacement once").toBe(1);
            expect(attempt2Posts(b), "the second failed view shows the replacement once").toBe(1);
        } finally {
            fences.dispose();
        }
    });

    // #519: a ladder that joins a failed Refresh keeps re-checking the running scan, never forcing.
    it("a running ladder whose read joins another view's failed Refresh re-checks only with non-forced reads", async () => {
        const f = fixture({ ttlMs: 1 });
        const pendingPage = deferred<object>();
        const pendingRefresh = deferred<ReturnType<typeof failed>>();
        f.page.mockReturnValueOnce(pendingPage.promise);
        const a = view(f.source);
        void a.ask();
        await settle();
        expect(state(a), "setup: the first view's scan is running").toBe("running");
        const b = view(f.source);
        f.fetch.mockReturnValueOnce(pendingRefresh.promise);
        const forced = b.ask(true);
        await vi.advanceTimersByTimeAsync(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        expect(f.fetch, "setup: the open and the forced Refresh fetched").toHaveBeenCalledTimes(2);
        expect(f.read, "setup: both views and the ladder's first read").toHaveBeenCalledTimes(3);
        pendingRefresh.resolve(failed());
        await forced;
        await settle();
        expect(a.last()?.refreshError, "the ladder joined the failed forced Refresh").toBe(
            "HTTP 502",
        );
        await vi.advanceTimersByTimeAsync(PENDING_CHECK_RETRY_DELAYS_MS[1]);
        const laterReads = f.read.mock.calls.slice(3);
        expect(laterReads.length, "the ladder keeps re-checking the running scan").toBeGreaterThan(
            0,
        );
        expect(
            laterReads.filter((call) => (call[1] as { force?: boolean })?.force === true),
            "a ladder that joined a failed Refresh never forces a read",
        ).toEqual([]);
    });

    it("a shared replacement appears once when the callback trails the joined reply", async () => {
        const fences = new CiActionFenceStore(
            { get: () => undefined, keys: () => [], update: async () => {} },
            () => Date.now(),
        );
        try {
            const f = fixture({}, fences);
            f.page.mockReturnValue(new Promise(() => {}));
            const a = await openAndFail(f);
            const b = view(f.source);
            f.fetch.mockResolvedValueOnce(failed("HTTP 503"));
            await b.ask(true);
            // Hold back the fan-out callbacks that carry the replacement (attempt 2).
            const queued: Array<() => void> = [];
            f.interceptDelivery((emit, data) => {
                if (data.runs[0]?.attempt === 2) queued.push(emit);
                else emit();
            });
            await fences.begin({
                repoKey: "/repo",
                hash: HASH,
                provider: "github",
                action: "rerunFailed",
                targetId: "1",
                runId: "1",
                before: { attempt: 1, state: "failure" },
                evidence: "runAttempt",
            });
            const c = view(f.source);
            f.fetch.mockResolvedValueOnce(fetched(2));
            void c.ask(true);
            await settle();
            expect(queued, "setup: one held callback per failed view").toHaveLength(2);
            const attempt2Posts = (v: typeof a) =>
                v.post.mock.calls.filter(([msg]) => msg.detail?.runs[0]?.attempt === 2).length;
            expect(
                [a, b, c].map(attempt2Posts),
                "all three joined replies arrived before the two callbacks",
            ).toEqual([1, 1, 1]);
            for (const emit of queued) emit();
            await settle();
            expect(
                [a, b, c].map(attempt2Posts),
                "a late fan-out callback cannot repost the joined reply",
            ).toEqual([1, 1, 1]);
        } finally {
            fences.dispose();
        }
    });

    it("P3: another view's failed normal read never blanks a failed Refresh's tree", async () => {
        const f = fixture({ ttlMs: 1000 });
        f.page.mockReturnValueOnce(new Promise(() => {}));
        const a = await openAndFail(f);
        expect(state(a), "setup: A is on a running scan").toBe("running");
        vi.setSystemTime(Date.now() + 5_000); // past the entry's TTL, so B reads the provider
        outdate(f);
        const b = view(f.source);
        // A provider that is down gives no scan cursors.
        const { scanCursors: _none, ...down } = failed("HTTP 503");
        f.fetch.mockResolvedValueOnce(down as never);
        await b.ask();
        await settle();
        expect(b.last()?.outcome, "setup: B's normal read came back unavailable").toBe(
            "unavailable",
        );
        expect(
            [a.last()?.outcome, a.last()?.runs.length, a.last()?.refreshError],
            "A keeps its last data and its own Refresh error after B's failed read",
        ).toEqual(["failure", 1, "HTTP 502"]);
    });

    it("#531: another view's failed ordinary read leaves a failed Refresh's view its tree, its own error and its scan to the end", async () => {
        const f = fixture({ ttlMs: 1000 });
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        vi.setSystemTime(Date.now() + 5_000); // past the entry's TTL, so B reads the provider
        const b = view(f.source);
        f.fetch.mockResolvedValueOnce(down("HTTP 503") as never);
        await b.ask();
        await settle();
        expect(b.last()?.refreshError, "setup: B's ordinary read failed").toBe("HTTP 503");
        expect(
            [a.last()?.runs.length, a.last()?.refreshError, state(a)],
            "A keeps its tree, its own error and its running scan",
        ).toEqual([1, "HTTP 502", "running"]);
        pending.resolve(terminal);
        await settle();
        expect(
            [a.last()?.runs.length, a.last()?.refreshError, state(a)],
            "A sees the scan end, still with its own error",
        ).toEqual([1, "HTTP 502", "done"]);
        expect(f.page, "the page is read once").toHaveBeenCalledTimes(1);
    });

    // #463: the cache entry a failed-Refresh view was showing is replaced or dropped and its
    // scan ends, but nothing tells that view.
    it("P1a: invalidate leaves A on a running scan", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        await f.service.invalidate(KEY);
        pending.resolve(terminal);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(a.last()?.refreshError, "P1a: error still shown").toBe("HTTP 502");
        expect(state(a), "P1a: A's last post scan state after invalidate").toBe("stopped");
    });

    it("P1b: eviction leaves A on a running scan", async () => {
        const f = fixture({ maxEntries: 1 });
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        await f.service.getOrFetch("other", async () => fetched(2, false), serve, {});
        pending.resolve(terminal);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(a.last()?.refreshError, "P1b: error still shown").toBe("HTTP 502");
        expect(state(a), "P1b: A's last post scan state after eviction").toBe("stopped");
    });

    it("P2: Y's L2-awaiting read supersedes A, A never joined", async () => {
        const l2 = deferred<undefined>();
        const persistentCache = {
            getStamped: vi.fn(() => l2.promise),
            set: vi.fn(async () => {}),
            delete: vi.fn(async () => {}),
            deleteHash: vi.fn(async () => {}),
            clear: vi.fn(async () => {}),
            confirmWrite: vi.fn(async () => {}),
            generation: () => undefined,
        };
        const f = fixture({ ttlMs: 1000, persistentCache: persistentCache as never });
        // The open read also goes through the (held) L2 read: release it for this one only.
        persistentCache.getStamped.mockImplementationOnce(async () => undefined);
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = view(f.source);
        void a.ask();
        await settle();
        expect(state(a), "setup: scan running").toBe("running");
        // Entry now past its TTL (clock only; no ladder timer fires).
        vi.setSystemTime(Date.now() + 5_000);
        const y = view(f.source);
        void y.ask(); // non-forced, now waiting on the held L2 read
        await settle();
        expect(
            persistentCache.getStamped,
            "setup: Y is awaiting the stored read",
        ).toHaveBeenCalledTimes(2);
        f.fetch.mockResolvedValueOnce(failed());
        await a.ask(true); // A's forced Refresh fails fast; A is listed + newest scan requester
        expect(a.last()?.refreshError, "setup: A's Refresh failed").toBe("HTTP 502");
        f.fetch.mockResolvedValueOnce(fetched(2, false));
        l2.resolve(undefined);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(y.last()?.runs[0]?.attempt, "setup: Y shows the newer entry (attempt 2)").toBe(2);
        pending.resolve(terminal);
        await settle();
        expect(
            [a.last()?.runs[0]?.attempt, state(a)],
            "P2: A's last post [attempt, scan state]",
        ).toEqual([2, undefined]);
    });

    const down = (error: string, signInHost?: string) => {
        const { scanCursors: _, signInHost: _host, ...data } = failed(error);
        return { ...data, signInHost };
    };

    async function afterSkippedFailure(f: ReturnType<typeof fixture>) {
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        vi.setSystemTime(Date.now() + 5_000);
        outdate(f);
        const b = view(f.source);
        f.fetch.mockResolvedValueOnce(down("HTTP 503") as never);
        await b.ask();
        expect(b.last()?.outcome, "B received its own outage").toBe("unavailable");
        expect(
            [a.last()?.runs.length, a.last()?.refreshError],
            "A keeps its last tree and error",
        ).toEqual([1, "HTTP 502"]);
        return { a, b, pending };
    }

    it("R4 outage replacement retires an orphaned running scan", async () => {
        const f = fixture({ ttlMs: 1000, unavailableTtlMs: 1000 });
        const { a, pending } = await afterSkippedFailure(f);
        pending.resolve({ error: "HTTP 503" });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(f.fetch, "neither view has a scheduled provider retry").toHaveBeenCalledTimes(3);
        expect(f.page, "the only page request already settled").toHaveBeenCalledTimes(1);
        expect(
            await f.service.getCached(KEY, serve),
            "there is no fresh scan entry",
        ).toBeUndefined();
        expect(
            [a.last()?.runs.length, a.last()?.refreshError],
            "the tree and error remain",
        ).toEqual([1, "HTTP 502"]);
        expect(
            ["running", "paused"],
            "A must not promise progress after the only scan settled",
        ).not.toContain(state(a));
    });

    it("R4 then invalidate: the outage entry with no scan never reaches A", async () => {
        const f = fixture({ ttlMs: 1000, unavailableTtlMs: 60_000 });
        const { a } = await afterSkippedFailure(f);
        const posts = a.post.mock.calls.length;
        await f.service.invalidate(KEY);
        await settle();
        expect(
            [a.post.mock.calls.length, a.last()?.runs.length, a.last()?.refreshError],
            "invalidating the outage entry posts nothing to A, which keeps its tree and error",
        ).toEqual([posts, 1, "HTTP 502"]);
    });

    it("S1: a successful L2 read retires the scan it replaces", async () => {
        const l2 = deferred<ReturnType<typeof fetched>>();
        const persistentCache = {
            getStamped: vi
                .fn(async () => ({ data: await l2.promise, stamp: undefined }))
                .mockImplementationOnce(async () => undefined as never),
            set: vi.fn(async () => {}),
            delete: vi.fn(async () => {}),
            generation: () => undefined,
        };
        const f = fixture({ ttlMs: 1_000, persistentCache: persistentCache as never });
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        vi.setSystemTime(Date.now() + 5_000);
        const b = view(f.source);
        const read = b.ask();
        await settle();
        l2.resolve(fetched(2, false));
        await read;
        expect(b.last()?.runs[0]?.attempt, "B has the stored replacement").toBe(2);
        pending.resolve(terminal);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(f.fetch, "the failed Refresh stays idle").toHaveBeenCalledTimes(2);
        expect(
            ["running", "paused"],
            "A cannot show progress after an L2 hit replaces its scan",
        ).not.toContain(state(a));
    });

    it("S2: invalidate during confirmation of an outage still retires A", async () => {
        const confirmation = deferred<void>();
        const confirm = vi.fn(async () => {});
        const f = fixture({ ttlMs: 1_000 }, undefined, confirm);
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        vi.setSystemTime(Date.now() + 5_000);
        outdate(f);
        confirm.mockReturnValueOnce(confirmation.promise);
        f.fetch
            .mockResolvedValueOnce(down("HTTP 503") as never)
            .mockResolvedValueOnce(fetched(2, false));
        const b = view(f.source);
        const read = b.ask();
        await settle();
        expect(confirm, "B installed the outage and is still confirming it").toHaveBeenCalledTimes(
            2,
        );
        await f.service.invalidate(KEY);
        confirmation.resolve();
        pending.resolve(terminal);
        await read;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(b.last()?.runs[0]?.attempt, "B gets the new attempt").toBe(2);
        expect(f.fetch, "A never retries the provider").toHaveBeenCalledTimes(4);
        expect(
            [a.last()?.runs.length, a.last()?.refreshError],
            "A keeps its tree and its own error",
        ).toEqual([1, "HTTP 502"]);
        expect(
            ["running", "paused"],
            "A cannot show progress after invalidating an unconfirmed outage",
        ).not.toContain(state(a));
    });

    it("S3: invalidation before a failed reply subscribes cannot leave A running", async () => {
        const f = fixture({
            trace: ({ outcome }) => {
                if (outcome === "failed") queueMicrotask(() => void f.service.invalidate(KEY));
            },
        });
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        pending.resolve(terminal);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(f.fetch, "A never retries the provider").toHaveBeenCalledTimes(2);
        expect(
            ["running", "paused"],
            "A cannot show progress after losing its entry before subscription",
        ).not.toContain(state(a));
        expect(a.last()?.refreshError, "A keeps its own error").toBe("HTTP 502");
    });

    // #521: a page is dropped only when no view that wants it is open, so a newest requester that
    // leaves hands the scan to the failed-Refresh view still open instead of stopping it.
    it("S4 (#521): a newest requester that leaves while a page is read leaves the scan going for A, which sees it end", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        expect(state(a), "setup: A is on a running scan").toBe("running");
        // B has its own liveness flag; its normal read hits L1 and takes the scan hooks.
        let open = true;
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => open,
        } as never);
        expect(f.fetch, "setup: B's read hit L1").toHaveBeenCalledTimes(2);
        open = false;
        pending.resolve({ failed: [], next: { ...cursor, url: "page-12" } });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(f.fetch, "nothing re-reads the provider").toHaveBeenCalledTimes(2);
        expect(f.page, "A's hooks read the next page").toHaveBeenCalledTimes(2);
        expect(state(a), "A sees the scan end, not stop").toBe("done");
        expect(a.last()?.refreshError, "A keeps its own error").toBe("HTTP 502");
    });

    it("S5: two failed Refreshes on one paused scan get one retirement each", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        pending.resolve({ pausedUntil: Date.now() + 60_000, next: cursor });
        await settle();
        expect(state(a), "setup: the scan is paused").toBe("paused");
        const b = view(f.source);
        f.fetch.mockResolvedValueOnce(failed("HTTP 504"));
        await b.ask(true);
        const aCount = a.post.mock.calls.length;
        const bCount = b.post.mock.calls.length;
        await f.service.invalidate(KEY);
        await vi.advanceTimersByTimeAsync(120_000);
        expect([state(a), state(b)], "both paused views retire").toEqual(["stopped", "stopped"]);
        expect([a.last()?.refreshError, b.last()?.refreshError]).toEqual(["HTTP 502", "HTTP 504"]);
        expect(
            [a.post.mock.calls.length - aCount, b.post.mock.calls.length - bCount],
            "one retirement each",
        ).toEqual([1, 1]);
        expect(f.fetch).toHaveBeenCalledTimes(3);
        expect(f.page).toHaveBeenCalledTimes(1);
    });

    it("S6: a listed view that is no longer current gets no retired copy", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        f.generations.bumpAuth();
        const posts = a.post.mock.calls.length;
        // The view's handler drops a stale post itself, so the hook call is what counts.
        f.deliver.mockClear();
        await f.service.invalidate(KEY);
        await settle();
        expect(f.deliver, "a stale view's hook is not called").not.toHaveBeenCalled();
        expect(a.post, "a stale view is not posted to").toHaveBeenCalledTimes(posts);
        pending.resolve(terminal);
        await settle();
    });

    it("S7 (#521): a newest requester that leaves during a pause leaves the scan to resume for A", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        let open = true;
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => open,
        } as never);
        pending.resolve({ pausedUntil: Date.now() + 1_000, next: cursor });
        await settle();
        expect(state(a), "setup: A sees the pause").toBe("paused");
        open = false;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(f.page, "A's hooks read the page after the pause").toHaveBeenCalledTimes(2);
        expect(f.fetch, "nothing re-reads the provider").toHaveBeenCalledTimes(2);
        expect(state(a), "A sees the resumed scan end").toBe("done");
    });

    // #521, owner condition (a): a listed view gone stale (its sign-in changed) is never the one
    // whose hooks read a page, so no page is read under an account that is not the scan's.
    it("#521: a listed failed-Refresh view gone stale never reads a page; an open one does", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const plain = view(f.source);
        void plain.ask();
        await settle();
        const refresh = (continueScan: typeof f.page, isCurrent: () => boolean) => {
            f.fetch.mockResolvedValueOnce(failed());
            return f.service.getOrFetch(
                KEY,
                f.fetch,
                serve,
                { force: true, hash: HASH },
                undefined,
                { continueScan, isCurrent } as never,
            );
        };
        let staleOpen = true;
        const stalePage = vi.fn(async (_cursor: typeof cursor): Promise<object> => terminal);
        const openPage = vi.fn(async (_cursor: typeof cursor): Promise<object> => terminal);
        expect(
            (await refresh(stalePage, () => staleOpen)).refreshError,
            "setup: X's Refresh failed while the scan ran",
        ).toBe("HTTP 502");
        expect(
            (await refresh(openPage, () => true)).refreshError,
            "setup: Y's Refresh failed while the scan ran",
        ).toBe("HTTP 502");
        expect(f.retained().get(KEY), "setup: X and Y are both listed").toHaveLength(2);
        let newestOpen = true;
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => newestOpen,
        } as never);
        // X's sign-in changed, and the newest requester closed: only Y still wants the scan.
        staleOpen = false;
        newestOpen = false;
        pending.resolve({ failed: [], next: { ...cursor, url: "page-12" } });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(stalePage, "a listed view gone stale never reads a page").not.toHaveBeenCalled();
        expect(
            openPage.mock.calls.map(([read]) => read.url),
            "the open listed view reads the next page",
        ).toEqual(["page-12"]);
    });

    // #521, Codex review round 1: the newest requester reads the next page while it is open, and
    // closes during that read (its sign-in or gate wait). The cancelled read comes back as an
    // error page with no text; A, still open, reads the same page instead of being told the scan
    // stopped.
    it("#521: a newest requester that closes while reading a page hands that page to A", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        let bOpen = true;
        const bRead = deferred<object>();
        const bPage = vi.fn(async (_cursor: typeof cursor): Promise<object> => bRead.promise);
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: bPage,
            isCurrent: () => bOpen,
        } as never);
        pending.resolve({ failed: [], next: { ...cursor, url: "page-12" } });
        await settle();
        expect(
            [bPage.mock.calls.map(([read]) => read.url), f.page.mock.calls.length],
            "while both are open, the newest requester reads the next page",
        ).toEqual([["page-12"], 1]);
        const postsBefore = a.post.mock.calls.length;
        bOpen = false;
        bRead.resolve({ error: "" });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(
            f.page.mock.calls.slice(1).map(([read]) => read.url),
            "A reads the page the closed requester could not deliver",
        ).toEqual(["page-12"]);
        const shown = a.post.mock.calls
            .slice(postsBefore)
            .map(([reply]) => reply.detail?.runs[0]?.failedScan?.state);
        expect(shown, "A is never told the scan stopped").not.toContain("stopped");
        expect(state(a), "A sees the scan end").toBe("done");
    });

    // #521, Codex review round 2: the cancelled page carries the job count the scan's first page
    // froze (a number, or null when it was missing); A re-reads it under that same budget.
    it.each([1100, null])(
        "#521: a page re-read after its reader closed keeps the frozen job count (%s)",
        async (jobsTotal) => {
            const f = fixture();
            const pending = deferred<object>();
            f.page.mockReturnValueOnce(pending.promise);
            await openAndFail(f);
            let bOpen = true;
            const bRead = deferred<object>();
            await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
                continueScan: vi.fn(async () => bRead.promise),
                isCurrent: () => bOpen,
            } as never);
            pending.resolve({ failed: [], next: { ...cursor, url: "page-12" } });
            await settle();
            bOpen = false;
            bRead.resolve({ error: "", next: { ...cursor, url: "page-12", jobsTotal } });
            await vi.advanceTimersByTimeAsync(120_000);
            expect(
                f.page.mock.calls.slice(1).map(([read]) => [read.url, read.jobsTotal]),
                "A re-reads the page under the budget the cancelled page froze",
            ).toEqual([["page-12", jobsTotal]]);
        },
    );

    // #521, owner condition (c): a page read through a listed view's hooks comes back an error
    // while the newest requester is unchanged; it is shown, not read again, so the rule that
    // re-reads a replaced requester's error page cannot loop on the listed view.
    it("#521: an error page read through a listed view's hooks is not read again", async () => {
        const f = fixture();
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        let open = true;
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => open,
        } as never);
        open = false;
        // The listed view's read fails once; a second read would wait here, never in a loop.
        f.page
            .mockResolvedValueOnce({ error: "HTTP 500" })
            .mockReturnValueOnce(new Promise(() => undefined));
        pending.resolve({ failed: [], next: { ...cursor, url: "page-12" } });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(f.page, "the error page is read once, not again").toHaveBeenCalledTimes(2);
        expect(state(a), "A sees the scan stop on the error").toBe("stopped");
    });

    it("T1: a forced reply can arrive after the last requester left", async () => {
        const f = fixture();
        const page = deferred<object>();
        const failedReply = deferred<ReturnType<typeof failed>>();
        f.page.mockReturnValueOnce(page.promise);
        const a = view(f.source);
        void a.ask();
        await settle();
        expect(state(a), "the original page is pending").toBe("running");
        f.fetch.mockReturnValueOnce(failedReply.promise);
        const refresh = a.ask(true);
        await settle();
        let bOpen = true;
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => bOpen,
        } as never);
        bOpen = false;
        page.resolve({ failed: [], next: { ...cursor, url: "page-12" } });
        await settle();
        failedReply.resolve(failed());
        await refresh;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(f.page, "no requester reads the next page").toHaveBeenCalledTimes(1);
        expect(f.fetch, "failed Refresh does not re-read").toHaveBeenCalledTimes(2);
        expect(a.last()?.refreshError).toBe("HTTP 502");
        expect(state(a), "late failed reply must not advertise an ownerless scan").toBe("stopped");
        const posts = a.post.mock.calls.length;
        await f.service.invalidate(KEY);
        await settle();
        expect(
            a.post,
            "a reply with no scan left to read is not listed for a retirement",
        ).toHaveBeenCalledTimes(posts);
    });

    it("T2 (#521): a replacement confirmed after the newest requester left scans on for A", async () => {
        const confirmation = deferred<void>();
        const confirm = vi.fn(async () => {});
        const f = fixture({ ttlMs: 1_000 }, undefined, confirm);
        const oldPage = deferred<object>();
        f.page.mockReturnValueOnce(oldPage.promise);
        const a = await openAndFail(f);
        vi.setSystemTime(Date.now() + 5_000);
        confirm.mockReturnValueOnce(confirmation.promise);
        f.fetch.mockResolvedValueOnce(fetched(2));
        let bOpen = true;
        const b = f.service.getOrFetch(KEY, f.fetch, serve, {}, confirm, {
            continueScan: f.page,
            isCurrent: () => bOpen,
        } as never);
        await settle();
        expect(confirm, "B installed the replacement and is confirming it").toHaveBeenCalledTimes(
            2,
        );
        bOpen = false;
        confirmation.resolve();
        const reply = await b;
        expect(
            reply.runs[0]?.failedScan?.state,
            "the requester's reply shows the replacement's scan going for A",
        ).toBe("running");
        oldPage.resolve(terminal);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(f.page, "A's hooks read the replacement's page").toHaveBeenCalledTimes(2);
        expect(f.fetch, "no failed-Refresh retry").toHaveBeenCalledTimes(3);
        expect([a.last()?.runs[0]?.attempt, state(a)], "A sees the replacement's scan end").toEqual(
            [2, "done"],
        );
    });

    it("T3: terminal scan tracing can synchronously invalidate", async () => {
        const order: string[] = [];
        const f = fixture({
            trace: ({ kind, outcome }) => {
                if (kind !== "scan" || outcome !== "fetched") return;
                order.push("trace");
                void f.service.invalidate(KEY);
            },
        });
        const page = deferred<object>();
        f.page.mockReturnValueOnce(page.promise);
        const a = await openAndFail(f);
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => true,
            onUpdate: () => order.push("newest"),
        } as never);
        const count = a.post.mock.calls.length;
        page.resolve(terminal);
        await settle();
        expect(f.fetch, "nothing re-reads the provider").toHaveBeenCalledTimes(2);
        expect(a.post, "terminal transition should produce one final post").toHaveBeenCalledTimes(
            count + 1,
        );
        expect(state(a), "final post reflects the terminal page").toBe("done");
        expect(order, "the newest requester gets the page before the trace").toEqual([
            "newest",
            "trace",
        ]);
    });

    it("T4: a later retirement uses the replacement actually shown", async () => {
        const f = fixture({ ttlMs: 1_000 });
        const oldPage = deferred<object>();
        f.page.mockReturnValueOnce(oldPage.promise);
        const a = await openAndFail(f);
        const newPage = deferred<object>();
        f.page.mockReturnValueOnce(newPage.promise);
        vi.setSystemTime(Date.now() + 5_000);
        f.fetch.mockResolvedValueOnce(fetched(2));
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => true,
        } as never);
        expect([a.last()?.runs[0]?.attempt, state(a)], "A sees the newer running entry").toEqual([
            2,
            "running",
        ]);
        await f.service.invalidate(KEY);
        expect(
            [a.last()?.runs[0]?.attempt, state(a)],
            "retirement keeps the replacement tree",
        ).toEqual([2, "stopped"]);
        oldPage.resolve(terminal);
        newPage.resolve(terminal);
        await settle();
    });

    it("U1: a sibling run's page cannot revive a scan no page loop reads", async () => {
        const f = fixture();
        const firstPage = deferred<object>();
        const secondPage = deferred<object>();
        const failure = deferred<ReturnType<typeof failed>>();
        const secondCursor = { ...cursor, runId: "2", url: "page-21" };
        const detail = fetched();
        f.fetch.mockResolvedValueOnce({
            ...detail,
            runs: [detail.runs[0]!, { ...detail.runs[0]!, id: "2" }],
            scanCursors: [cursor, secondCursor],
        });
        f.page.mockReturnValueOnce(firstPage.promise).mockReturnValueOnce(secondPage.promise);
        const a = view(f.source);
        void a.ask();
        await settle();
        expect(f.page, "setup: both runs started").toHaveBeenCalledTimes(2);
        f.fetch.mockReturnValueOnce(failure.promise);
        const refresh = a.ask(true);
        await settle();
        let bOpen = true;
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => bOpen,
        } as never);
        bOpen = false;
        firstPage.resolve(terminal);
        await settle();
        const c = view(f.source);
        const joinedRefresh = c.ask(true);
        await settle();
        failure.resolve(failed());
        await Promise.all([refresh, joinedRefresh]);
        const states = (v: typeof a) => v.last()?.runs.map((run) => run.failedScan?.state);
        expect(states(a), "setup: the failed reply shows run 1 idle, run 2 read").toEqual([
            "stopped",
            "running",
        ]);
        secondPage.resolve(terminal);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(f.fetch, "neither failed Refresh re-reads").toHaveBeenCalledTimes(2);
        expect(f.page, "the idle scan was never restarted").toHaveBeenCalledTimes(2);
        expect(states(a), "run 2's last page cannot show idle run 1 as running").toEqual([
            "stopped",
            "done",
        ]);
    });

    it("U2: invalidation does not repost a replacement already shown ended", async () => {
        const confirmation = deferred<void>();
        const confirm = vi.fn(async () => {});
        const f = fixture({ ttlMs: 1_000 }, undefined, confirm);
        const oldPage = deferred<object>();
        f.page.mockReturnValueOnce(oldPage.promise);
        const a = await openAndFail(f);
        vi.setSystemTime(Date.now() + 5_000);
        confirm.mockReturnValueOnce(confirmation.promise);
        f.fetch.mockResolvedValueOnce(fetched(2));
        let bOpen = true;
        const b = f.service.getOrFetch(KEY, f.fetch, serve, {}, confirm, {
            continueScan: f.page,
            isCurrent: () => bOpen,
        } as never);
        await settle();
        bOpen = false;
        confirmation.resolve();
        await b;
        await settle();
        // #521: A is still open, so the replacement's scan reads on for it and ends.
        expect([a.last()?.runs[0]?.attempt, state(a)], "setup: replacement shown ended").toEqual([
            2,
            "done",
        ]);
        const posts = a.post.mock.calls.length;
        await f.service.invalidate(KEY);
        oldPage.resolve(terminal);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(f.fetch).toHaveBeenCalledTimes(3);
        expect(f.page).toHaveBeenCalledTimes(2);
        expect(a.post, "nothing shown running is left to retire").toHaveBeenCalledTimes(posts);
    });

    it("U3: a scan shown stopped to a failed Refresh stays restartable", async () => {
        const f = fixture();
        const pending = deferred<object>();
        const failure = deferred<ReturnType<typeof failed>>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = view(f.source);
        void a.ask();
        await settle();
        f.fetch.mockReturnValueOnce(failure.promise);
        const refresh = a.ask(true);
        await settle();
        let open = true;
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => open,
        } as never);
        open = false;
        pending.resolve(terminal);
        await settle();
        failure.resolve(failed());
        await refresh;
        expect(state(a), "setup: the late failed Refresh sees the idle scan stopped").toBe(
            "stopped",
        );
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => true,
        } as never);
        await settle();
        expect(f.page, "a normal read restarts the kept cursor").toHaveBeenCalledTimes(2);
        expect(f.fetch, "from the cache, with no provider read").toHaveBeenCalledTimes(2);
    });

    it("U4: a fetch with no failed Refresh listed keeps the ordinary reply", async () => {
        const f = fixture();
        const reply = await f.service.getOrFetch(KEY, f.fetch, serve);
        expect(f.page).not.toHaveBeenCalled();
        expect(
            reply.runs[0]?.failedScan?.state,
            "absent a failed Refresh the fetch replies with the cached scan state",
        ).toBe("running");
    });

    // PR #468 review (Codex probes I1, I2, I4 and CodeRabbit): what a failed-Refresh view is
    // shown when one of several scans ends, an entry is replaced, or a fence ends.
    function twoRuns() {
        const detail = fetched();
        return {
            ...detail,
            runs: [detail.runs[0]!, { ...detail.runs[0]!, id: "2" }],
            scanCursors: [cursor, { ...cursor, runId: "2", url: "page-21" }],
        };
    }

    it("W7: a replacement that carries a scan leaves it running and posts nothing early", async () => {
        const confirmation = deferred<void>();
        const confirm = vi.fn(async () => {});
        const f = fixture({ ttlMs: 1_000 }, undefined, confirm);
        const second = deferred<object>();
        f.fetch.mockResolvedValueOnce(twoRuns());
        f.page.mockResolvedValueOnce(terminal).mockReturnValueOnce(second.promise);
        const a = view(f.source);
        void a.ask();
        await settle();
        f.fetch.mockResolvedValueOnce(failed());
        await a.ask(true);
        await settle();
        const states = () => a.last()?.runs.map((run) => run.failedScan?.state);
        expect(states(), "setup: run 1 done, run 2 running").toEqual(["done", "running"]);
        // Run 1 has a new attempt (its done scan is displaced); run 2's scan is carried.
        vi.setSystemTime(Date.now() + 5_000);
        confirm.mockReturnValueOnce(confirmation.promise);
        const next = twoRuns();
        f.fetch.mockResolvedValueOnce({
            ...next,
            runs: [{ ...next.runs[0]!, attempt: 2 }, next.runs[1]!],
            scanCursors: [{ ...cursor, runAttempt: 2 }, next.scanCursors[1]!],
        });
        const posts = a.post.mock.calls.length;
        const b = f.service.getOrFetch(KEY, f.fetch, serve, {}, confirm);
        await settle();
        expect(confirm, "setup: the replacement is confirming its save").toHaveBeenCalledTimes(2);
        expect(
            [a.post.mock.calls.length - posts, states()],
            "nothing is retired while the replacement confirms",
        ).toEqual([0, ["done", "running"]]);
        confirmation.resolve();
        await b;
        second.resolve(terminal);
        await settle();
    });

    it("W8 (#521): a paused run resuming after the newest requester left resumes for A", async () => {
        const f = fixture();
        const first = deferred<object>();
        const second = deferred<object>();
        f.fetch.mockResolvedValueOnce(twoRuns());
        f.page.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        const a = await openAndFail(f);
        let open = true;
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => open,
        } as never);
        first.resolve({ pausedUntil: Date.now() + 1_000, next: cursor });
        await settle();
        const states = () => a.last()?.runs.map((run) => run.failedScan?.state);
        expect(states(), "setup: run 1 paused, run 2 reading").toEqual(["paused", "running"]);
        open = false;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(states(), "the resumed run ends for A; its sibling still reads").toEqual([
            "done",
            "running",
        ]);
        second.resolve(terminal);
        await settle();
        expect(states(), "the sibling's page reaches A too").toEqual(["done", "done"]);
    });

    it("W1 (#521): with the newest requester gone, each run's last page still reaches A", async () => {
        const f = fixture();
        const first = deferred<object>();
        const second = deferred<object>();
        f.fetch.mockResolvedValueOnce(twoRuns());
        f.page.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        const a = await openAndFail(f);
        let open = true;
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => open,
        } as never);
        open = false;
        first.resolve(terminal);
        await settle();
        const afterFirst = a.last()?.runs.map((run) => run.failedScan?.state);
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => true,
        } as never);
        second.resolve(terminal);
        await settle();
        expect(afterFirst, "run 1's last page reaches A while run 2 reads on").toEqual([
            "done",
            "running",
        ]);
        expect(a.last()?.runs[1]?.failedScan?.state, "the sibling's page reaches A").toBe("done");
    });

    it("W2: an ordinary requester's page keeps the cached scan states", async () => {
        const f = fixture({ ttlMs: 1_000 });
        const first = deferred<object>();
        const second = deferred<object>();
        const replacement = deferred<ReturnType<typeof fetched>>();
        f.fetch.mockResolvedValueOnce(twoRuns());
        f.page.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        let open = true;
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => open,
        } as never);
        open = false;
        first.resolve(terminal);
        await settle();
        vi.setSystemTime(Date.now() + 5_000);
        f.fetch.mockReturnValueOnce(replacement.promise);
        const onUpdate = vi.fn<(data: CommitCiDetail) => void>();
        const ordinary = f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: f.page,
            isCurrent: () => true,
            onUpdate,
        } as never);
        await settle();
        expect(f.retained().has(KEY), "setup: no failed Refresh is listed").toBe(false);
        second.resolve(terminal);
        await settle();
        expect(
            onUpdate,
            "setup: the ordinary requester got the sibling page",
        ).toHaveBeenCalledTimes(1);
        const states = onUpdate.mock.calls[0]?.[0].runs.map((run) => run.failedScan?.state);
        replacement.resolve(fetched(2, false));
        await ordinary;
        expect(states, "an ordinary page keeps the raw cached scan states").toEqual([
            "running",
            "done",
        ]);
    });

    it("W3: a replaced scan is shown stopped while the replacement still confirms", async () => {
        const confirmation = deferred<void>();
        const confirm = vi.fn(async () => {});
        const f = fixture({ ttlMs: 1_000 }, undefined, confirm);
        const oldPage = deferred<object>();
        const newPage = deferred<object>();
        f.page.mockReturnValueOnce(oldPage.promise).mockReturnValueOnce(newPage.promise);
        const a = await openAndFail(f);
        vi.setSystemTime(Date.now() + 5_000);
        confirm.mockReturnValueOnce(confirmation.promise);
        f.fetch.mockResolvedValueOnce(fetched(2));
        const b = f.service.getOrFetch(KEY, f.fetch, serve, {}, confirm, {
            continueScan: f.page,
            isCurrent: () => true,
        } as never);
        await settle();
        expect(confirm, "setup: the replacement is confirming its save").toHaveBeenCalledTimes(2);
        oldPage.resolve(terminal);
        await vi.advanceTimersByTimeAsync(120_000);
        const waiting = [a.last()?.runs[0]?.attempt, state(a), f.page.mock.calls.length];
        confirmation.resolve();
        await b;
        expect(
            [a.last()?.runs[0]?.attempt, state(a)],
            "the replacement after confirmation",
        ).toEqual([2, "running"]);
        newPage.resolve(terminal);
        await settle();
        expect(waiting, "the old run is shown stopped while the replacement confirms").toEqual([
            1,
            "stopped",
            1,
        ]);
    });

    it("W4: retirement keeps the error the view was shown", async () => {
        const confirmation = deferred<void>();
        const confirm = vi.fn(async () => {});
        const f = fixture({}, undefined, confirm);
        const second = deferred<object>();
        f.fetch.mockResolvedValueOnce(twoRuns());
        f.page
            .mockResolvedValueOnce({ failed: [], error: "boom" })
            .mockReturnValueOnce(second.promise);
        const a = view(f.source);
        void a.ask();
        await settle();
        f.fetch.mockResolvedValueOnce(failed());
        await a.ask(true);
        await settle();
        const shown = (v: typeof a) =>
            v.last()?.runs.map((run) => [run.failedScan?.state, run.failedScan?.error]);
        expect(shown(a), "setup: run 1 stopped with its error, run 2 running").toEqual([
            ["stopped", "boom"],
            ["running", undefined],
        ]);
        // A replacement carrying both scans resets run 1 before its save is confirmed.
        confirm.mockReturnValueOnce(confirmation.promise);
        f.fetch.mockResolvedValueOnce(twoRuns());
        void f.service.getOrFetch(KEY, f.fetch, serve, { force: true }, confirm);
        await settle();
        await f.service.invalidate(KEY);
        expect(shown(a), "the retirement keeps run 1's error").toEqual([
            ["stopped", "boom"],
            ["stopped", undefined],
        ]);
        confirmation.resolve();
        second.resolve(terminal);
        await settle();
    });

    it("W5: a fence end re-reads a failed-Refresh view instead of leaving its scan running", async () => {
        const fences = new CiActionFenceStore(
            { get: () => undefined, keys: () => [], update: async () => {} },
            () => Date.now(),
        );
        try {
            const f = fixture({}, fences);
            const pending = deferred<object>();
            f.page.mockReturnValueOnce(pending.promise);
            const a = await openAndFail(f);
            await fences.begin({
                repoKey: "/repo",
                hash: HASH,
                provider: "github",
                action: "rerunFailed",
                targetId: "1",
                runId: "1",
                before: { attempt: 1, state: "failure" },
                evidence: "runAttempt",
            });
            // Another view's read shows the re-run took effect, which ends the fence.
            expect(await fences.resolve("/repo", HASH, fetched(2) as never), "setup").toBe(true);
            pending.resolve(terminal);
            await vi.advanceTimersByTimeAsync(120_000);
            expect(
                [f.fetch.mock.calls.length, state(a), a.last()?.refreshError],
                "the fence end re-reads A, so its scan cannot stay running",
            ).toEqual([3, "done", undefined]);
        } finally {
            fences.dispose();
        }
    });

    it("W6: a newer requester rereads a page the replaced one could not deliver", async () => {
        const f = fixture();
        const oldPage = deferred<object>();
        f.page.mockReturnValueOnce(oldPage.promise);
        const a = view(f.source);
        void a.ask();
        await settle();
        const newPage = vi.fn(async (_cursor: typeof cursor): Promise<object> => terminal);
        const onUpdate = vi.fn<(data: CommitCiDetail) => void>();
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, {
            continueScan: newPage,
            isCurrent: () => true,
            onUpdate,
        } as never);
        // The old requester's page was read under a sign-in that has since changed.
        oldPage.resolve({ error: "The signed-in account changed during the request." });
        await settle();
        expect(newPage, "the newer requester reads the same cursor again").toHaveBeenCalledWith(
            cursor,
        );
        expect(
            onUpdate.mock.calls.at(-1)?.[0].runs[0]?.failedScan?.state,
            "the scan finishes for the newer requester",
        ).toBe("done");
    });

    // Issue #469 cases 4 and 5: a replacement that carries the running scan is still
    // confirming its save when that scan's page lands, or its confirmation is rejected.
    async function carryWhileConfirming(
        options: CommitCiDetailServiceOptions = {},
        replacementHooks?: object,
        beforeReplacement?: () => void,
    ) {
        const confirmation = deferred<void>();
        const confirm = vi.fn(async () => {});
        const f = fixture({ ttlMs: 1_000, ...options }, undefined, confirm);
        const inFlight = deferred<object>();
        const next = deferred<object>();
        f.page
            .mockReturnValueOnce(inFlight.promise)
            .mockReturnValueOnce(next.promise)
            .mockReturnValue(new Promise(() => {}));
        const a = await openAndFail(f);
        vi.setSystemTime(Date.now() + 5_000);
        confirm.mockReturnValueOnce(confirmation.promise);
        beforeReplacement?.();
        // The same attempt, so the replacement carries the running scan as the same object.
        f.fetch.mockResolvedValueOnce(fetched());
        const b = f.service.getOrFetch(KEY, f.fetch, serve, {}, confirm, replacementHooks as never);
        await settle();
        expect(confirm, "setup: the replacement is confirming its save").toHaveBeenCalledTimes(2);
        return { f, a, b, confirm, confirmation, inFlight, next };
    }

    it("X1: a carried scan's page waits for the replacement's confirmation, then reaches A once", async () => {
        const { f, a, b, confirmation, inFlight, next } = await carryWhileConfirming();
        const before = a.post.mock.calls.length;
        inFlight.resolve({ failed: [], next: { ...cursor, url: "page-12", jobsTotal: 7 } });
        await settle();
        const whileConfirming = a.post.mock.calls.length - before;
        confirmation.resolve();
        await b;
        await settle();
        const confirmed = [a.post.mock.calls.length - before, state(a)];
        next.resolve(terminal);
        await settle();
        expect(
            [whileConfirming, ...confirmed, state(a)],
            "A gets the replacement once, after its save is confirmed, then the later pages",
        ).toEqual([0, 1, "running", "done"]);
        expect(
            f.page.mock.calls.at(-1)?.[0],
            "the page held during the confirmation still moved the scan on",
        ).toMatchObject({ url: "page-12", jobsTotal: 7 });
    });

    it("X3: a carried scan's page that lands while the confirmed save is still being marked reaches A once", async () => {
        const written = deferred<void>();
        const persistentCache = {
            get: vi.fn(async () => undefined),
            set: vi.fn(async () => {}),
            delete: vi.fn(async () => {}),
            confirmWrite: vi.fn(async () => {}),
            generation: () => undefined,
        };
        const { a, b, confirmation, inFlight } = await carryWhileConfirming(
            { persistentCache: persistentCache as never },
            undefined,
            () => persistentCache.confirmWrite.mockReturnValueOnce(written.promise),
        );
        const before = a.post.mock.calls.length;
        confirmation.resolve();
        await settle();
        expect(
            persistentCache.confirmWrite,
            "setup: the save is being marked",
        ).toHaveBeenCalledTimes(2);
        inFlight.resolve({ failed: [], next: { ...cursor, url: "page-12" } });
        await settle();
        const whileMarking = a.post.mock.calls.length - before;
        written.resolve();
        await b;
        await settle();
        expect(
            [whileMarking, a.post.mock.calls.length - before],
            "A gets the confirmed replacement once, not the page and then the replacement",
        ).toEqual([0, 1]);
    });

    it("X4: a newest requester that is not a failed Refresh is not shown an unconfirmed replacement", async () => {
        const onUpdate = vi.fn<(data: CommitCiDetail) => void>();
        const page = vi.fn(async (_cursor: typeof cursor): Promise<object> => terminal);
        const { b, confirmation, inFlight } = await carryWhileConfirming(
            {},
            {
                continueScan: page,
                isCurrent: () => true,
                onUpdate,
            },
        );
        inFlight.resolve({ failed: [], next: { ...cursor, url: "page-12" } });
        await settle();
        const whileConfirming = onUpdate.mock.calls.length;
        confirmation.resolve(Promise.reject(new Error("account changed")) as never);
        await expect(b, "setup: the replacement's confirmation is rejected").rejects.toThrow(
            "account changed",
        );
        expect(whileConfirming, "B's view sees nothing of a save still confirming").toBe(0);
    });

    it("X5: a read while the replacement confirms waits for it instead of serving it early", async () => {
        const { f, b, confirm, confirmation } = await carryWhileConfirming();
        let early = false;
        const c = f.service.getOrFetch(KEY, f.fetch, serve, {}, confirm);
        void c.then(
            () => (early = true),
            () => {},
        );
        await settle();
        const servedEarly = early;
        confirmation.resolve(Promise.reject(new Error("account changed")) as never);
        await expect(b, "setup: the replacement's confirmation is rejected").rejects.toThrow(
            "account changed",
        );
        const outcome = await c.then(
            () => "served",
            () => "rejected",
        );
        expect(
            [servedEarly, outcome],
            "a read during the confirmation gets its outcome, never the unconfirmed entry",
        ).toEqual([false, "rejected"]);
    });

    it("X2: a rejected confirmation of a replacement that carried the scan stops A's scan", async () => {
        const { a, b, confirmation, inFlight } = await carryWhileConfirming();
        confirmation.resolve(Promise.reject(new Error("account changed")) as never);
        await expect(b, "setup: the replacement's confirmation is rejected").rejects.toThrow(
            "account changed",
        );
        inFlight.resolve({ failed: [], next: { ...cursor, url: "page-12" } });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(state(a), "a rejected replacement leaves no scan running on A").toBe("stopped");
    });

    it("X6: a newest requester that is not a failed Refresh gets the scan's end held during the confirmation", async () => {
        const confirmation = deferred<void>();
        const confirm = vi.fn(async () => {});
        const f = fixture({ ttlMs: 1_000 }, undefined, confirm);
        const inFlight = deferred<object>();
        f.page.mockReturnValueOnce(inFlight.promise);
        const onUpdate = vi.fn<(data: CommitCiDetail) => void>();
        const first = await f.service.getOrFetch(KEY, f.fetch, serve, {}, confirm, {
            continueScan: f.page,
            isCurrent: () => true,
            onUpdate,
        } as never);
        expect(first.runs[0]?.failedScan?.state, "setup: R's scan is running").toBe("running");
        vi.setSystemTime(Date.now() + 5_000);
        confirm.mockReturnValueOnce(confirmation.promise);
        // A read without scan hooks (a log or action read) leaves R the newest requester.
        f.fetch.mockResolvedValueOnce(fetched());
        const b = f.service.getOrFetch(KEY, f.fetch, serve, { force: true }, confirm);
        await settle();
        expect(confirm, "setup: the replacement is confirming its save").toHaveBeenCalledTimes(2);
        inFlight.resolve(terminal);
        await settle();
        confirmation.resolve();
        await b;
        await settle();
        expect(
            onUpdate.mock.calls.at(-1)?.[0].runs[0]?.failedScan?.state,
            "R is shown the scan's end that landed while the save confirmed",
        ).toBe("done");
    });

    // #473 item 3: another window clears the shared store while a scan is paused. The next read
    // fetches a new entry, which carries the same paused scan object.
    function storeClearedElsewhere() {
        let generation = "before";
        const persistentCache = {
            getStamped: vi.fn(async () => undefined),
            set: vi.fn(async () => {}),
            delete: vi.fn(async () => {}),
            deleteHash: vi.fn(async () => {}),
            clear: vi.fn(async () => {}),
            confirmWrite: vi.fn(async () => {}),
            generation: () => generation,
        };
        return {
            persistentCache: persistentCache as never,
            clear: () => {
                generation = "after";
            },
        };
    }

    async function pausedScan(f: ReturnType<typeof fixture>) {
        f.page.mockResolvedValueOnce({ pausedUntil: Date.now() + 1_000, next: cursor });
        const onUpdate = vi.fn<(data: CommitCiDetail) => void>();
        const hooks = { continueScan: f.page, isCurrent: () => true, onUpdate } as never;
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, hooks);
        await settle();
        const last = () => onUpdate.mock.calls.at(-1)?.[0].runs[0]?.failedScan?.state;
        expect(last(), "setup: the scan is paused").toBe("paused");
        return { hooks, last };
    }

    it("#473 item 3: a paused scan carried across a store change resumes when its pause ends", async () => {
        const store = storeClearedElsewhere();
        const f = fixture({ persistentCache: store.persistentCache });
        const { hooks, last } = await pausedScan(f);
        store.clear();
        const next = await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, hooks);
        expect(
            [f.fetch.mock.calls.length, f.page.mock.calls.length, next.runs[0]?.failedScan?.state],
            "a read during the cooldown carries the scan paused, with no page read early",
        ).toEqual([2, 1, "paused"]);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(
            [f.page.mock.calls.length, last()],
            "the carried scan resumes when its pause ends",
        ).toEqual([2, "done"]);
    });

    it("#473 item 3: a scan whose pause ended under a store change resumes on the next read", async () => {
        const store = storeClearedElsewhere();
        const f = fixture({ persistentCache: store.persistentCache });
        const { hooks, last } = await pausedScan(f);
        store.clear();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(
            f.page,
            "setup: the pause ended before a read under the new store",
        ).toHaveBeenCalledTimes(1);
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, hooks);
        await settle();
        expect(
            [f.page.mock.calls.length, last()],
            "the carried scan resumes on the next read",
        ).toEqual([2, "done"]);
    });

    it("#473 item 4: a fence end retires the scan of a failed Refresh not yet listening for it", async () => {
        const ends = new Set<(hash: string) => unknown>();
        // Only the parts the detail service and the handler call. An end with no fetch here is
        // what another window's end looks like to this one.
        const fences = {
            isFenced: () => false,
            fenceFor: () => undefined,
            resolve: async () => false,
            onDidEnd: (listener: (hash: string) => unknown) => {
                ends.add(listener);
                return { dispose: () => ends.delete(listener) };
            },
            onDidChange: () => ({ dispose: () => {} }),
            sequence: () => 0,
            stampOf: () => undefined,
            stamps: () => false,
        };
        const f = fixture({}, fences as never);
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = view(f.source);
        void a.ask();
        await settle();
        expect(state(a), "setup: A's scan is running").toBe("running");
        // The coordinator answers after the cache does (it also waits on the merge-rule read):
        // meanwhile A is listed for the scan's pages but not yet listening for fence ends.
        const actions = (
            f.getDetail as unknown as {
                actions: { refresh: (...args: never[]) => Promise<unknown> };
            }
        ).actions;
        const refresh = actions.refresh;
        const answered = deferred<void>();
        actions.refresh = async (...args: never[]) => {
            const reply = await refresh(...args);
            await answered.promise;
            return reply;
        };
        f.fetch.mockResolvedValueOnce(failed());
        const forced = a.ask(true);
        await settle();
        expect(f.retained().get(KEY), "setup: A's failed Refresh is listed").toHaveLength(1);
        const posts = a.post.mock.calls.length;
        for (const end of [...ends]) void end("b".repeat(40));
        expect(a.post.mock.calls.length, "another commit's fence end posts nothing to A").toBe(
            posts,
        );
        for (const end of [...ends]) void end(HASH);
        answered.resolve();
        await forced;
        pending.resolve(terminal);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(a.last()?.refreshError, "the Refresh error stays shown").toBe("HTTP 502");
        expect(state(a), "A is not left on the scan the fence end dropped").toBe("stopped");
        // A never re-reads on its own, so it learns newer data only from the next fetch's fan-out.
        f.fetch.mockResolvedValueOnce(fetched(2));
        await view(f.source).ask();
        await settle();
        expect(a.last()?.runs[0]?.attempt, "the next fetch after the fence end reaches A").toBe(2);
    });

    // #473 fix round (Codex and Fable R1): the running twin of item 3, and a stale pause timer.
    it("#473 fix round: a running scan's page landing after a store change retires a failed Refresh", async () => {
        const store = storeClearedElsewhere();
        const f = fixture({ persistentCache: store.persistentCache });
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        store.clear();
        pending.resolve(terminal);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(a.last()?.refreshError, "the Refresh error stays shown").toBe("HTTP 502");
        expect(state(a), "A is not left on a scan no page loop reads").toBe("stopped");
    });

    it("#473 fix round: a page landing in a replacement that carried its scan reaches a failed Refresh", async () => {
        const store = storeClearedElsewhere();
        const f = fixture({ persistentCache: store.persistentCache });
        const pending = deferred<object>();
        f.page.mockReturnValueOnce(pending.promise);
        const a = await openAndFail(f);
        store.clear();
        const b = view(f.source);
        void b.ask();
        await settle();
        expect(f.fetch, "setup: B fetched a replacement under the new store").toHaveBeenCalledTimes(
            3,
        );
        b.close();
        pending.resolve(terminal);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(
            ["running", "paused"],
            "A is not left on the carried scan once its reader closed",
        ).not.toContain(state(a));
    });

    it("#473 fix round: an earlier pause's timer does not wake a scan a later cooldown paused", async () => {
        const f = fixture();
        const start = Date.now();
        f.page
            .mockResolvedValueOnce({ pausedUntil: start + 1_000, next: cursor })
            .mockResolvedValueOnce({ pausedUntil: start + 10_000, next: cursor });
        const onUpdate = vi.fn<(data: CommitCiDetail) => void>();
        const hooks = { continueScan: f.page, isCurrent: () => true, onUpdate } as never;
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, hooks);
        await settle();
        // The wall clock passes the first cooldown before its timer runs (a clock step, say).
        vi.setSystemTime(start + 2_000);
        await f.service.getOrFetch(KEY, f.fetch, serve, {}, undefined, hooks);
        await settle();
        expect(
            f.page,
            "setup: the read resumed the scan into a second cooldown",
        ).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(
            f.page,
            "the first pause's timer reads no page in the second cooldown",
        ).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(
            onUpdate.mock.calls.at(-1)?.[0].runs[0]?.failedScan?.state,
            "the scan resumes when the second cooldown ends",
        ).toBe("done");
    });
});
