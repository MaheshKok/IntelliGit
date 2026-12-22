// The host side of the Checks tab: a detail request is answered only while the world it
// started in still exists (same repository, same sign-in, same CI settings).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setE2eControlChannelActive } from "../../../src/e2e/activationState";
import { CiGenerations } from "../../../src/services/commitChecks/ciGenerations";
import type { CiAnnotationsAccess } from "../../../src/services/commitChecks/ciDiagnostics";
import type { CiAnnotationsView, CiFailedScan, CommitCiDetail } from "../../../src/types";
import { NO_CI_CAPABILITIES } from "../../../src/shared/ci/capabilities";
import { CommitCiDetailService } from "../../../src/services/commitChecks/detailService";
import {
    answerCommitCiDetailRequest,
    CommitCiDetailLoops,
} from "../../../src/views/ciDetailHandler";

// The hash validator lives in a module that imports the VS Code API.
vi.mock("vscode", () => ({}));

const HASH = "a".repeat(40);

function detail(repoKey: string): CommitCiDetail {
    return {
        hash: HASH,
        provider: "github",
        complete: true,
        outcome: "success",
        runs: [],
        runsCoverage: "full",
        otherChecks: [],
        otherChecksCoverage: "full",
        capabilities: NO_CI_CAPABILITIES,
        repoKey,
    };
}

/** A failed run past the job bound whose overflow scan is at `state` with `found` jobs. */
function scanned(state: CiFailedScan["state"], found: number): CommitCiDetail {
    return {
        ...detail("/repo"),
        outcome: "failure",
        runs: [
            {
                id: "1",
                name: "CI",
                state: "failure",
                jobs: [],
                jobsCoverage: { reason: "pageBound", shown: 1000 },
                failedScan: { state, found },
            },
        ],
    };
}

/** `update` served by the detail service, so it carries the number of a snapshot built now. */
function snapshot(update: CommitCiDetail): Promise<CommitCiDetail> {
    return new CommitCiDetailService().getOrFetch("snapshot#detail", async () => update, {
        repoKey: update.repoKey,
        capabilities: update.capabilities,
    });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
}

/**
 * A running scan's last page lands while a forced Refresh of the same commit fetches, so the
 * old entry's page reaches the Refresh's hooks. `holdPage` holds that page, as the merge-rule
 * read and account check do, until the Refresh's reply was posted. Returns the Refresh's posts.
 */
async function forcedReadOverOldScan(holdPage: boolean): Promise<ReturnType<typeof vi.fn>> {
    const service = new CommitCiDetailService({ now: () => Date.now() });
    const serve = { repoKey: "/repo", capabilities: NO_CI_CAPABILITIES };
    const key = "snapshot#detail";
    const lastPage = deferred<void>();
    const fetched = deferred<void>();
    const held: (() => void)[] = [];
    let fetches = 0;
    const fetchDetail = async () => {
        fetches += 1;
        if (fetches === 1) {
            return {
                ...scanned("running", 0),
                complete: false,
                scanCursors: [{ runId: "1", runAttempt: 1, runName: "CI", url: "page-11" }],
            } as never;
        }
        await fetched.promise;
        return { ...detail("/repo"), outcome: "success" } as never;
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
            service.getOrFetch(key, fetchDetail, serve, options, undefined, {
                continueScan: async () => {
                    await lastPage.promise;
                    return { failed: [] };
                },
                isCurrent: () => true,
                onUpdate: (update) => {
                    if (holdPage && options.force) held.push(() => onScanUpdate?.(update));
                    else onScanUpdate?.(update);
                },
            } as never),
    };
    const loops = new CommitCiDetailLoops();
    const firstPost = vi.fn();
    const first = answerCommitCiDetailRequest(
        source as never,
        { type: "requestCommitCiDetail", requestId: 1, repoKey: "/repo", hash: HASH },
        firstPost,
        loops,
    );
    await vi.waitFor(() => expect(firstPost).toHaveBeenCalled());
    const post = vi.fn();
    const forced = answerCommitCiDetailRequest(
        source as never,
        { type: "requestCommitCiDetail", requestId: 2, repoKey: "/repo", hash: HASH, force: true },
        post,
        loops,
    );
    await vi.waitFor(() => expect(fetches).toBe(2));
    lastPage.resolve();
    if (holdPage) await vi.waitFor(() => expect(held).toHaveLength(1));
    else await vi.waitFor(() => expect(post).toHaveBeenCalled());
    fetched.resolve();
    await forced;
    for (const release of held) release();
    loops.dispose();
    await first;
    return post;
}

// The Checks tab switch is on only while the E2E control channel is; these tests turn it on.
beforeEach(() => setE2eControlChannelActive(true));
afterEach(() => setE2eControlChannelActive(false));

describe("answerCommitCiDetailRequest", () => {
    it("answers no request while the Checks tab switch is off", async () => {
        setE2eControlChannelActive(false);
        const getDetail = vi.fn(async () => detail("/repo"));
        const post = vi.fn();
        await answerCommitCiDetailRequest(
            { repoKey: () => "/repo", generations: new CiGenerations(), getDetail },
            { type: "requestCommitCiDetail", requestId: 1, repoKey: "/repo", hash: HASH },
            post,
            new CommitCiDetailLoops(),
        );
        expect(getDetail, "no CI detail is fetched").not.toHaveBeenCalled();
        expect(post, "no reply is posted").not.toHaveBeenCalled();
    });

    it("attaches HEAD's annotations to the reply and re-posts when they change, until stopped", async () => {
        const view: CiAnnotationsView = { items: [], rejected: 2, coverage: "full" };
        let published: CiAnnotationsView | undefined;
        const listeners = new Set<() => void>();
        const annotations: CiAnnotationsAccess = {
            viewFor: (repoKey, hash) =>
                repoKey === "/repo" && hash === HASH ? published : undefined,
            onDidChange: (listener) => {
                listeners.add(listener);
                return { dispose: () => listeners.delete(listener) };
            },
            open: vi.fn(),
        };
        const post = vi.fn();
        const loops = new CommitCiDetailLoops();
        await answerCommitCiDetailRequest(
            {
                repoKey: () => "/repo",
                generations: new CiGenerations(),
                getDetail: async () => detail("/repo"),
                annotations,
            },
            { type: "requestCommitCiDetail", requestId: 1, repoKey: "/repo", hash: HASH },
            post,
            loops,
        );
        expect(post.mock.calls[0][0].detail, "nothing published yet").not.toHaveProperty(
            "annotations",
        );
        published = view;
        for (const listener of listeners) listener();
        expect(post).toHaveBeenCalledTimes(2);
        expect(post.mock.calls[1][0]).toMatchObject({
            requestId: 1,
            detail: { annotations: view },
        });
        loops.dispose();
        expect(listeners.size, "a stopped request stops listening").toBe(0);
    });

    it("re-posts annotations published right after the first reply", async () => {
        const view: CiAnnotationsView = { items: [], rejected: 1, coverage: "full" };
        let published: CiAnnotationsView | undefined;
        const listeners = new Set<() => void>();
        const annotations: CiAnnotationsAccess = {
            viewFor: (repoKey, hash) =>
                repoKey === "/repo" && hash === HASH ? published : undefined,
            onDidChange: (listener) => {
                listeners.add(listener);
                return { dispose: () => listeners.delete(listener) };
            },
            open: vi.fn(),
            refresh: vi.fn(),
        };
        // The publication lands in the microtask right after the first reply is posted.
        const post = vi.fn(() => {
            if (post.mock.calls.length !== 1) return;
            queueMicrotask(() => {
                published = view;
                for (const listener of listeners) listener();
            });
        });
        const loops = new CommitCiDetailLoops();
        await answerCommitCiDetailRequest(
            {
                repoKey: () => "/repo",
                generations: new CiGenerations(),
                getDetail: async () => detail("/repo"),
                annotations,
            },
            { type: "requestCommitCiDetail", requestId: 1, repoKey: "/repo", hash: HASH },
            post,
            loops,
        );
        expect(
            post.mock.calls.at(-1)?.[0].detail.annotations,
            "a publication right after the first reply must be re-posted",
        ).toEqual(view);
        loops.dispose();
    });

    // #519: a view whose Refresh failed keeps the error shown and re-checks only while a scan runs.
    // E9 decision (option A): a newer provider failure is newer data, as for a plain view on main.
    it("a failed forced Refresh of a running overflow scan is re-checked only with non-forced reads, and once its entry expires the provider's failure is shown and the ladder reads no more", async () => {
        vi.useFakeTimers();
        try {
            const forcedFlags: boolean[] = [];
            const service = new CommitCiDetailService({ now: () => Date.now() });
            const serve = { repoKey: "/repo", capabilities: NO_CI_CAPABILITIES };
            const key = "snapshot#detail";
            await service.getOrFetch(
                key,
                async () => ({ ...scanned("running", 1), complete: false }),
                serve,
            );
            const fetchProvider = vi.fn(async () => ({
                ...detail("/repo"),
                complete: false,
                outcome: "unavailable" as const,
                error: "HTTP 502",
            }));
            const loops = new CommitCiDetailLoops();
            const post = vi.fn();
            const answered = answerCommitCiDetailRequest(
                {
                    repoKey: () => "/repo",
                    generations: new CiGenerations(),
                    getDetail: (_hash, options) => {
                        forcedFlags.push(options.force === true);
                        return service.getOrFetch(key, fetchProvider, serve, options);
                    },
                },
                {
                    type: "requestCommitCiDetail",
                    requestId: 1,
                    repoKey: "/repo",
                    hash: HASH,
                    force: true,
                },
                post,
                loops,
            );
            // Long enough for the pending cache entry to expire and the ladder to re-read it.
            await vi.advanceTimersByTimeAsync(60_000);
            await answered;
            const errors = post.mock.calls.map((call) => call[0].detail);
            expect(errors[0]?.refreshError).toBe("HTTP 502");
            expect(forcedFlags[0], "the user's Refresh is forced").toBe(true);
            expect(forcedFlags.slice(1).filter(Boolean), "the ladder never forces a read").toEqual(
                [],
            );
            expect(forcedFlags.length, "the ladder re-checked the running scan").toBeGreaterThan(1);
            expect(
                errors.slice(0, -1).map((shown) => shown.refreshError),
                "the failure stays shown over the cached entry",
            ).toEqual(errors.slice(0, -1).map(() => "HTTP 502"));
            expect(
                errors.at(-1)?.error,
                "the expired entry's re-check fails and shows the error",
            ).toBe("HTTP 502");
            const readsAtError = forcedFlags.length;
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(forcedFlags.length, "the ladder ends on the shown error").toBe(readsAtError);
            loops.dispose();
        } finally {
            vi.useRealTimers();
        }
    });

    it("a failed Refresh's error held past a newer scan page is still shown", async () => {
        const service = new CommitCiDetailService({ now: () => Date.now() });
        const serve = { repoKey: "/repo", capabilities: NO_CI_CAPABILITIES };
        const cursor = { runId: "1", runAttempt: 1, runName: "CI", url: "page-11" };
        const lastPage = deferred<void>();
        const replyHeld = deferred<void>();
        let fetches = 0;
        const fetchDetail = async () => {
            fetches += 1;
            if (fetches === 1) {
                return {
                    ...scanned("running", 0),
                    complete: false,
                    scanCursors: [cursor],
                } as never;
            }
            return {
                ...detail("/repo"),
                complete: false,
                outcome: "unavailable",
                error: "HTTP 502",
                signInHost: "github.com",
            } as never;
        };
        const source = {
            repoKey: () => "/repo",
            generations: new CiGenerations(),
            getDetail: async (
                _hash: string,
                options: { force?: boolean },
                _ctx: unknown,
                onScanUpdate?: (update: CommitCiDetail) => void,
            ) => {
                const reply = await service.getOrFetch(
                    "snapshot#detail",
                    fetchDetail,
                    serve,
                    options,
                    undefined,
                    {
                        continueScan: async () => {
                            await lastPage.promise;
                            return { failed: [] };
                        },
                        isCurrent: () => true,
                        onUpdate: (update) => onScanUpdate?.(update),
                    } as never,
                );
                // The merge-rule read holds the Refresh's reply, as a cold rule cache does.
                if (options.force) await replyHeld.promise;
                return reply;
            },
        };
        const loops = new CommitCiDetailLoops();
        const firstPost = vi.fn();
        const first = answerCommitCiDetailRequest(
            source as never,
            { type: "requestCommitCiDetail", requestId: 1, repoKey: "/repo", hash: HASH },
            firstPost,
            loops,
        );
        await vi.waitFor(() => expect(firstPost).toHaveBeenCalled());
        const post = vi.fn();
        const forced = answerCommitCiDetailRequest(
            source as never,
            {
                type: "requestCommitCiDetail",
                requestId: 2,
                repoKey: "/repo",
                hash: HASH,
                force: true,
            },
            post,
            loops,
        );
        await vi.waitFor(() => expect(fetches).toBe(2));
        // The old scan's page is built after the failed reply and posts while it is held.
        lastPage.resolve();
        await vi.waitFor(() => expect(post).toHaveBeenCalled());
        replyHeld.resolve();
        await forced;
        loops.dispose();
        await first;

        expect(
            post.mock.calls.at(-1)?.[0].detail?.refreshError,
            "the failed Refresh's error must be shown",
        ).toBe("HTTP 502");
        expect(
            post.mock.calls.at(-1)?.[0].detail?.signInHost,
            "the failed Refresh's sign-in route must be shown",
        ).toBe("github.com");
    });

    // #519: the ladder re-checks the running scan without forcing, and the error stays shown.
    it("a failed Refresh held past a running scan page shows its error on that page and is re-checked only with non-forced reads", async () => {
        vi.useFakeTimers();
        try {
            const forcedFlags: boolean[] = [];
            const service = new CommitCiDetailService({ now: () => Date.now() });
            const serve = { repoKey: "/repo", capabilities: NO_CI_CAPABILITIES };
            const cursor = { runId: "1", runAttempt: 1, runName: "CI", url: "page-11" };
            const firstPage = deferred<void>();
            const secondPage = deferred<object>();
            const replyHeld = deferred<void>();
            const lastFetchHeld = deferred<void>();
            let fetches = 0;
            let pages = 0;
            const fetchDetail = async () => {
                fetches += 1;
                if (fetches === 4) await lastFetchHeld.promise;
                if (fetches === 1) {
                    return {
                        ...scanned("running", 0),
                        complete: false,
                        scanCursors: [cursor],
                    } as never;
                }
                return {
                    ...detail("/repo"),
                    complete: false,
                    outcome: "unavailable",
                    error: "HTTP 502",
                } as never;
            };
            const source = {
                repoKey: () => "/repo",
                generations: new CiGenerations(),
                getDetail: async (
                    _hash: string,
                    options: { force?: boolean },
                    _ctx: unknown,
                    onScanUpdate?: (update: CommitCiDetail) => void,
                ) => {
                    forcedFlags.push(options.force === true);
                    const reply = await service.getOrFetch(
                        "snapshot#detail",
                        fetchDetail,
                        serve,
                        options,
                        undefined,
                        {
                            continueScan: async () => {
                                pages += 1;
                                // One page that leaves the scan running, then one the test ends.
                                if (pages > 1) return secondPage.promise;
                                await firstPage.promise;
                                return { failed: [], next: { ...cursor, url: "page-12" } };
                            },
                            isCurrent: () => true,
                            onUpdate: (update) => onScanUpdate?.(update),
                        } as never,
                    );
                    if (options.force) await replyHeld.promise;
                    return reply;
                },
            };
            const loops = new CommitCiDetailLoops();
            const first = answerCommitCiDetailRequest(
                source as never,
                { type: "requestCommitCiDetail", requestId: 1, repoKey: "/repo", hash: HASH },
                vi.fn(),
                loops,
            );
            await vi.advanceTimersByTimeAsync(0);
            const post = vi.fn();
            const forced = answerCommitCiDetailRequest(
                source as never,
                {
                    type: "requestCommitCiDetail",
                    requestId: 2,
                    repoKey: "/repo",
                    hash: HASH,
                    force: true,
                },
                post,
                loops,
            );
            await vi.advanceTimersByTimeAsync(0);
            firstPage.resolve();
            await vi.advanceTimersByTimeAsync(0);
            expect(post, "the running page posts while the reply is held").toHaveBeenCalledTimes(1);
            replyHeld.resolve();
            await vi.advanceTimersByTimeAsync(0);
            await Promise.all([forced, first]);
            expect(post.mock.calls[1]?.[0].detail?.refreshError).toBe("HTTP 502");
            expect(
                post.mock.calls[1]?.[0].detail?.runs[0].failedScan.state,
                "the error shows on the newer running page's data",
            ).toBe("running");
            // Long enough for the pending cache entry to expire and the ladder to re-read it.
            await vi.advanceTimersByTimeAsync(60_000);
            expect(fetches, "the expired entry's re-check reaches the provider").toBe(3);
            expect(
                forcedFlags.filter(Boolean),
                "the user's Refresh is the only forced read",
            ).toEqual([true]);
            // While a scan runs, a re-check that fails keeps the tree and shows its error (#531).
            const kept = post.mock.calls.at(-1)?.[0].detail;
            expect(
                [kept?.refreshError, kept?.error, kept?.runs[0].failedScan.state],
                "the failed re-check's error is shown over the running scan",
            ).toEqual(["HTTP 502", undefined, "running"]);
            // The scan ends while the next re-check's read is out: no scan is left to keep.
            await vi.advanceTimersByTimeAsync(30_000);
            expect(fetches, "the re-checks go on while the scan runs").toBe(4);
            secondPage.resolve({ failed: [] });
            await vi.advanceTimersByTimeAsync(0);
            lastFetchHeld.resolve();
            await vi.advanceTimersByTimeAsync(0);
            expect(forcedFlags.filter(Boolean), "no re-check is forced").toEqual([true]);
            expect(
                post.mock.calls.at(-1)?.[0].detail?.error,
                "the re-check's failure is shown",
            ).toBe("HTTP 502");
            const readsAtError = forcedFlags.length;
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(forcedFlags.length, "the ladder ends on the shown error").toBe(readsAtError);
            loops.dispose();
        } finally {
            vi.useRealTimers();
        }
    });

    it("an old scan's page landing during a forced read does not hide the fetched reply", async () => {
        const post = await forcedReadOverOldScan(false);

        expect(
            post.mock.calls.at(-1)?.[0].detail?.outcome,
            "the forced read's fetched reply must replace the old scan's page",
        ).toBe("success");
    });

    it("an old scan's page held past a forced read's reply is dropped", async () => {
        const post = await forcedReadOverOldScan(true);

        expect(
            post.mock.calls.map(([reply]) => reply.detail?.outcome),
            "the old scan's page must not replace the forced read's newer reply",
        ).toEqual(["success"]);
    });

    it("an old scan's page built after a forced read's reply shows the forced read's data", async () => {
        const service = new CommitCiDetailService({ now: () => Date.now() });
        const serve = { repoKey: "/repo", capabilities: NO_CI_CAPABILITIES };
        const cursor = { runId: "1", runAttempt: 1, runName: "CI", url: "page-11" };
        const lastPage = deferred<void>();
        let fetches = 0;
        const fetchDetail = async () => {
            fetches += 1;
            const base = scanned("running", 0);
            // The Refresh reads the same run attempt again, so its entry carries the running scan.
            const runs = fetches === 1 ? base.runs : [{ ...base.runs[0], name: "CI (refreshed)" }];
            return { ...base, runs, complete: false, scanCursors: [cursor] } as never;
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
                        await lastPage.promise;
                        return { failed: [] };
                    },
                    isCurrent: () => true,
                    onUpdate: (update) => onScanUpdate?.(update),
                } as never),
        };
        const loops = new CommitCiDetailLoops();
        const firstPost = vi.fn();
        const first = answerCommitCiDetailRequest(
            source as never,
            { type: "requestCommitCiDetail", requestId: 1, repoKey: "/repo", hash: HASH },
            firstPost,
            loops,
        );
        await vi.waitFor(() => expect(firstPost).toHaveBeenCalled());
        const post = vi.fn();
        const forced = answerCommitCiDetailRequest(
            source as never,
            {
                type: "requestCommitCiDetail",
                requestId: 2,
                repoKey: "/repo",
                hash: HASH,
                force: true,
            },
            post,
            loops,
        );
        await vi.waitFor(() => expect(post).toHaveBeenCalled());
        // The old scan's page is read and built only now, after the Refresh's reply.
        lastPage.resolve();
        await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
        loops.dispose();
        await Promise.all([forced, first]);

        expect(
            post.mock.calls.map(([reply]) => [
                reply.detail?.runs[0].name,
                reply.detail?.runs[0].failedScan.state,
            ]),
            "the old scan's late page must show the forced read's data",
        ).toEqual([
            ["CI (refreshed)", "running"],
            ["CI (refreshed)", "done"],
        ]);
    });

    it("posts the detail with the request's id, repository and hash", async () => {
        const generations = new CiGenerations();
        const post = vi.fn();
        const getDetail = vi.fn(async () => detail("/repo"));
        const loops = new CommitCiDetailLoops();
        await answerCommitCiDetailRequest(
            { repoKey: () => "/repo", generations, getDetail },
            {
                type: "requestCommitCiDetail",
                requestId: 7,
                repoKey: "/repo",
                hash: HASH,
                force: true,
            },
            post,
            loops,
        );
        expect(getDetail).toHaveBeenCalledWith(
            HASH,
            {
                force: true,
                onDiscarded: expect.any(Function),
                isCurrent: expect.any(Function),
                // The asking view, so its newer read replaces this one as the scan's requester.
                viewer: loops,
                // The request's rank, taken when it began (#527).
                order: expect.any(Number),
            },
            expect.objectContaining({ repoKey: "/repo" }),
            expect.any(Function),
        );
        expect(post).toHaveBeenCalledWith({
            type: "commitCiDetail",
            requestId: 7,
            repoKey: "/repo",
            hash: HASH,
            detail: detail("/repo"),
        });
    });

    it("posts null when no provider serves the repository", async () => {
        const post = vi.fn();
        await answerCommitCiDetailRequest(
            {
                repoKey: () => "/repo",
                generations: new CiGenerations(),
                getDetail: async () => undefined,
            },
            { type: "requestCommitCiDetail", requestId: 1, repoKey: "/repo", hash: HASH },
            post,
            new CommitCiDetailLoops(),
        );
        expect(post).toHaveBeenCalledWith(expect.objectContaining({ requestId: 1, detail: null }));
    });

    it("host drops a reply after a generation bump", async () => {
        const generations = new CiGenerations();
        const post = vi.fn();
        const pending = deferred<CommitCiDetail | undefined>();
        const answered = answerCommitCiDetailRequest(
            { repoKey: () => "/repo", generations, getDetail: () => pending.promise },
            { type: "requestCommitCiDetail", requestId: 3, repoKey: "/repo", hash: HASH },
            post,
            new CommitCiDetailLoops(),
        );
        generations.bumpAuth();
        pending.resolve(detail("/repo"));
        await answered;
        expect(post).not.toHaveBeenCalled();
    });

    it("re-posts overflow-scan progress under the same request id until the scan finishes", async () => {
        vi.useFakeTimers();
        try {
            const steps = [
                scanned("running", 0),
                scanned("paused", 1),
                scanned("running", 2),
                scanned("done", 3),
            ];
            const getDetail = vi.fn(async () => steps.shift());
            const post = vi.fn();
            const loops = new CommitCiDetailLoops();
            const answered = answerCommitCiDetailRequest(
                { repoKey: () => "/repo", generations: new CiGenerations(), getDetail },
                { type: "requestCommitCiDetail", requestId: 9, repoKey: "/repo", hash: HASH },
                post,
                loops,
            );
            await vi.runAllTimersAsync();
            await answered;

            const posted = post.mock.calls.map(([reply]) => reply);
            expect(posted.map((reply) => reply.requestId)).toEqual([9, 9, 9, 9]);
            expect(posted.map((reply) => reply.detail.runs[0].failedScan)).toEqual([
                { state: "running", found: 0 },
                { state: "paused", found: 1 },
                { state: "running", found: 2 },
                { state: "done", found: 3 },
            ]);
            // Re-reads join the scan's cached progress; they never force a new fetch.
            const reread = {
                force: false,
                onDiscarded: expect.any(Function),
                isCurrent: expect.any(Function),
                viewer: loops,
                // Re-reads keep the rank the request took when it began (#527).
                order: getDetail.mock.calls[0]![1].order,
            };
            expect(getDetail.mock.calls.slice(1).map(([, options]) => options)).toEqual([
                reread,
                reread,
                reread,
            ]);
        } finally {
            vi.useRealTimers();
        }
    });

    it("each scan page re-posts the detail with the same requestId", async () => {
        vi.useFakeTimers();
        try {
            let onScanUpdate: ((update: CommitCiDetail) => void) | undefined;
            const loops = new CommitCiDetailLoops();
            const post = vi.fn();
            const answered = answerCommitCiDetailRequest(
                {
                    repoKey: () => "/repo",
                    generations: new CiGenerations(),
                    getDetail: async (_hash, _options, _ctx, onUpdate) => {
                        onScanUpdate = onUpdate;
                        return scanned("running", 0);
                    },
                },
                { type: "requestCommitCiDetail", requestId: 6, repoKey: "/repo", hash: HASH },
                post,
                loops,
            );
            await vi.advanceTimersByTimeAsync(0);
            expect(post).toHaveBeenCalledTimes(1);

            // Two pages arrive before the ladder's first re-read.
            onScanUpdate?.(scanned("running", 1));
            onScanUpdate?.(scanned("running", 2));
            expect(
                post.mock.calls.map(([reply]) => [
                    reply.requestId,
                    reply.detail.runs[0].failedScan,
                ]),
                "each scan page reaches the webview under the request's id",
            ).toEqual([
                [6, { state: "running", found: 0 }],
                [6, { state: "running", found: 1 }],
                [6, { state: "running", found: 2 }],
            ]);

            loops.dispose();
            onScanUpdate?.(scanned("done", 3));
            await vi.advanceTimersByTimeAsync(LONG_MS);
            await answered;
            expect(
                post,
                "a scan page after the loop was stopped posts nothing",
            ).toHaveBeenCalledTimes(3);
        } finally {
            vi.useRealTimers();
        }
    });

    it("a scan page that arrives after the repository switched is not posted", async () => {
        let current = "/repo";
        let onScanUpdate: ((update: CommitCiDetail) => void) | undefined;
        const post = vi.fn();
        const pending = deferred<CommitCiDetail | undefined>();
        const answered = answerCommitCiDetailRequest(
            {
                repoKey: () => current,
                generations: new CiGenerations(),
                getDetail: (_hash, _options, _ctx, onUpdate) => {
                    onScanUpdate = onUpdate;
                    return pending.promise;
                },
            },
            { type: "requestCommitCiDetail", requestId: 2, repoKey: "/repo", hash: HASH },
            post,
            new CommitCiDetailLoops(),
        );
        current = "/other";
        onScanUpdate?.(scanned("running", 1));
        expect(post, "a scan page posted for a repository no longer shown").not.toHaveBeenCalled();
        pending.resolve(undefined);
        await answered;
    });

    it("a scan page delivered during a ladder re-read is posted under the request's id", async () => {
        vi.useFakeTimers();
        try {
            let reads = 0;
            const post = vi.fn();
            const answered = answerCommitCiDetailRequest(
                {
                    repoKey: () => "/repo",
                    generations: new CiGenerations(),
                    getDetail: async (_hash, _options, _ctx, onUpdate) => {
                        reads += 1;
                        if (reads === 1) return snapshot(scanned("running", 0));
                        // As in the coordinator: a read's reply is the snapshot taken before
                        // the pages it starts, so its own page is newer than the reply.
                        const reply = await snapshot(scanned("running", 1));
                        onUpdate?.(await snapshot(scanned("done", 2)));
                        return reply;
                    },
                },
                { type: "requestCommitCiDetail", requestId: 8, repoKey: "/repo", hash: HASH },
                post,
                new CommitCiDetailLoops(),
            );
            await vi.runAllTimersAsync();
            await answered;
            expect(
                post.mock.calls.map(([reply]) => [
                    reply.requestId,
                    reply.detail.runs[0].failedScan,
                ]),
                "the page from the ladder's re-read reaches the webview",
            ).toEqual([
                [8, { state: "running", found: 0 }],
                [8, { state: "done", found: 2 }],
            ]);
        } finally {
            vi.useRealTimers();
        }
    });

    // #522: a provider reset discards a read in flight; the discarded read says so, then returns undefined.
    it("a ladder re-read discarded after a newer page was shown keeps that page", async () => {
        vi.useFakeTimers();
        try {
            let reads = 0;
            const post = vi.fn();
            const answered = answerCommitCiDetailRequest(
                {
                    repoKey: () => "/repo",
                    generations: new CiGenerations(),
                    getDetail: async (_hash, options, _ctx, onUpdate) => {
                        reads += 1;
                        if (reads === 1) return snapshot(scanned("running", 0));
                        if (reads > 2) return snapshot(scanned("done", 2));
                        onUpdate?.(await snapshot(scanned("running", 1)));
                        options.onDiscarded?.();
                        return undefined;
                    },
                },
                { type: "requestCommitCiDetail", requestId: 11, repoKey: "/repo", hash: HASH },
                post,
                new CommitCiDetailLoops(),
            );
            await vi.runAllTimersAsync();
            await answered;
            expect(
                post.mock.calls.map(([reply]) => reply.detail?.runs[0].failedScan.found ?? null),
                "a discarded read keeps the newer page, not a blank",
            ).toEqual([0, 1, 2]);
        } finally {
            vi.useRealTimers();
        }
    });

    it("a ladder re-read that comes back empty with nothing newer shown posts null and stops", async () => {
        vi.useFakeTimers();
        try {
            let reads = 0;
            const post = vi.fn();
            const loops = new CommitCiDetailLoops();
            const answered = answerCommitCiDetailRequest(
                {
                    repoKey: () => "/repo",
                    generations: new CiGenerations(),
                    getDetail: async () => {
                        reads += 1;
                        return reads === 1 ? snapshot(scanned("running", 0)) : undefined;
                    },
                },
                { type: "requestCommitCiDetail", requestId: 12, repoKey: "/repo", hash: HASH },
                post,
                loops,
            );
            await vi.advanceTimersByTimeAsync(LONG_MS);
            loops.dispose();
            await answered;
            expect(
                post.mock.calls.map(([reply]) => reply.detail?.runs[0].failedScan.found ?? null),
                "a genuinely empty reply still posts null",
            ).toEqual([0, null]);
            expect(reads, "the empty reply stops the ladder").toBe(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it("a reply that arrives after its own read's scan page does not overwrite it", async () => {
        const post = vi.fn();
        await answerCommitCiDetailRequest(
            {
                repoKey: () => "/repo",
                generations: new CiGenerations(),
                getDetail: async (_hash, _options, _ctx, onUpdate) => {
                    // The reply waited on the merge-rule read while the scan found a page.
                    const reply = await snapshot(scanned("done", 1));
                    onUpdate?.(await snapshot(scanned("done", 2)));
                    return reply;
                },
            },
            { type: "requestCommitCiDetail", requestId: 9, repoKey: "/repo", hash: HASH },
            post,
            new CommitCiDetailLoops(),
        );

        expect(
            post.mock.calls.at(-1)?.[0].detail.runs[0].failedScan.found,
            "the older reply must not replace the newer scan page",
        ).toBe(2);
    });

    it("a scan page from an earlier read that lands after a newer reply is dropped", async () => {
        vi.useFakeTimers();
        try {
            let firstOnUpdate: ((update: CommitCiDetail) => void) | undefined;
            let latePage: CommitCiDetail | undefined;
            let reads = 0;
            const post = vi.fn();
            const answered = answerCommitCiDetailRequest(
                {
                    repoKey: () => "/repo",
                    generations: new CiGenerations(),
                    getDetail: async (_hash, _options, _ctx, onUpdate) => {
                        reads += 1;
                        if (reads > 1) return snapshot(scanned("done", 2));
                        const reply = await snapshot(scanned("running", 0));
                        latePage = await snapshot(scanned("running", 1));
                        firstOnUpdate = onUpdate;
                        return reply;
                    },
                },
                { type: "requestCommitCiDetail", requestId: 10, repoKey: "/repo", hash: HASH },
                post,
                new CommitCiDetailLoops(),
            );
            await vi.runAllTimersAsync();
            await answered;

            // The first read's page was decorated slowly and lands after the re-read's reply.
            if (latePage) firstOnUpdate?.(latePage);

            expect(
                post.mock.calls.map(([reply]) => reply.detail.runs[0].failedScan.found),
                "a late page from an older read must not replace the newer reply",
            ).toEqual([0, 2]);
        } finally {
            vi.useRealTimers();
        }
    });

    it("stops re-posting scan progress when the scan stops or the sign-in changes", async () => {
        vi.useFakeTimers();
        try {
            const stopped = vi.fn();
            const steps = [scanned("running", 0), scanned("stopped", 1), scanned("done", 2)];
            const answeredStopped = answerCommitCiDetailRequest(
                {
                    repoKey: () => "/repo",
                    generations: new CiGenerations(),
                    getDetail: async () => steps.shift(),
                },
                { type: "requestCommitCiDetail", requestId: 4, repoKey: "/repo", hash: HASH },
                stopped,
                new CommitCiDetailLoops(),
            );
            await vi.runAllTimersAsync();
            await answeredStopped;
            expect(
                stopped.mock.calls.map(([reply]) => reply.detail.runs[0].failedScan.state),
            ).toEqual(["running", "stopped"]);

            const generations = new CiGenerations();
            const signedOut = vi.fn((reply) => {
                if (reply.detail.runs[0].failedScan.found === 0) generations.bumpAuth();
            });
            const answered = answerCommitCiDetailRequest(
                {
                    repoKey: () => "/repo",
                    generations,
                    getDetail: async () => scanned("running", signedOut.mock.calls.length),
                },
                { type: "requestCommitCiDetail", requestId: 5, repoKey: "/repo", hash: HASH },
                signedOut,
                new CommitCiDetailLoops(),
            );
            await vi.runAllTimersAsync();
            await answered;
            expect(signedOut).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    // #519 condition 3, pinned on its own: the reply's error ends the ladder even when the same
    // reply still shows a scan running.
    it("a shown error ends the ladder even beside a scan shown running", async () => {
        vi.useFakeTimers();
        try {
            const getDetail = vi.fn(async () => ({
                ...scanned("running", 0),
                error: "HTTP 502",
            }));
            const answered = answerCommitCiDetailRequest(
                { repoKey: () => "/repo", generations: new CiGenerations(), getDetail },
                { type: "requestCommitCiDetail", requestId: 1, repoKey: "/repo", hash: HASH },
                vi.fn(),
                new CommitCiDetailLoops(),
            );
            await answered;
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(getDetail, "no ladder read after a shown error").toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    /** Starts request `requestId` on `loops` against a scan that never ends. */
    function endlessScan(loops: CommitCiDetailLoops, requestId: number, post: Post) {
        return answerCommitCiDetailRequest(
            {
                repoKey: () => "/repo",
                generations: new CiGenerations(),
                getDetail: async () => scanned("running", 0),
            },
            { type: "requestCommitCiDetail", requestId, repoKey: "/repo", hash: HASH },
            post,
            loops,
        );
    }
    type Post = (reply: { requestId: number }) => void;
    const LONG_MS = 10 * 60_000;

    it("repeated Refresh keeps only the newest request's re-post loop running", async () => {
        vi.useFakeTimers();
        try {
            const loops = new CommitCiDetailLoops();
            const post = vi.fn<Post>();
            const answered = [1, 2, 3].map((id) => endlessScan(loops, id, post));
            await vi.advanceTimersByTimeAsync(0);
            post.mockClear();

            await vi.advanceTimersByTimeAsync(LONG_MS);
            const ids = post.mock.calls.map(([reply]) => reply.requestId);
            expect(ids.length, "the newest loop keeps posting").toBeGreaterThan(1);
            expect(new Set(ids), "re-posts after replacement").toEqual(new Set([3]));
            // Replaced loops have finished, not merely gone quiet: only the newest one still waits.
            await Promise.all(answered.slice(0, 2));
            expect(vi.getTimerCount(), "only the newest loop's wait is pending").toBe(1);
            loops.dispose();
            await vi.advanceTimersByTimeAsync(0);
            await Promise.all(answered);
            expect(vi.getTimerCount(), "timers left after dispose").toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it("hiding the tab stops its loop at once; showing it again starts a new one", async () => {
        vi.useFakeTimers();
        try {
            const loops = new CommitCiDetailLoops();
            const post = vi.fn<Post>();
            const hidden = endlessScan(loops, 1, post);
            await vi.advanceTimersByTimeAsync(0);
            expect(post).toHaveBeenCalledTimes(1);

            loops.cancel(1);
            expect(vi.getTimerCount(), "re-post timer left after hide").toBe(0);
            await vi.advanceTimersByTimeAsync(LONG_MS);
            expect(post, "posts after hide").toHaveBeenCalledTimes(1);
            await hidden;

            const shown = endlessScan(loops, 2, post);
            await vi.advanceTimersByTimeAsync(LONG_MS);
            const ids = post.mock.calls.slice(1).map(([reply]) => reply.requestId);
            expect(ids.length, "the re-shown loop posts").toBeGreaterThan(1);
            expect(new Set(ids)).toEqual(new Set([2]));

            // A late cancel for the hidden request must not stop the re-shown one.
            loops.cancel(1);
            post.mockClear();
            await vi.advanceTimersByTimeAsync(LONG_MS);
            expect(post, "re-shown loop after a stale cancel").toHaveBeenCalled();
            loops.cancel(2);
            await shown;
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([
        ["the tab is hidden", (loops: CommitCiDetailLoops) => loops.cancel(1)],
        ["a newer request starts", (loops: CommitCiDetailLoops) => void loops.start(2)],
        ["the view is disposed", (loops: CommitCiDetailLoops) => loops.dispose()],
    ])("a loop stopped during its wait fetches nothing more when %s", async (_, stop) => {
        vi.useFakeTimers();
        try {
            const loops = new CommitCiDetailLoops();
            const getDetail = vi.fn(async () => scanned("running", 0));
            const answered = answerCommitCiDetailRequest(
                { repoKey: () => "/repo", generations: new CiGenerations(), getDetail },
                { type: "requestCommitCiDetail", requestId: 1, repoKey: "/repo", hash: HASH },
                vi.fn(),
                loops,
            );
            await vi.advanceTimersByTimeAsync(0);
            expect(getDetail).toHaveBeenCalledTimes(1);

            stop(loops);
            await vi.advanceTimersByTimeAsync(LONG_MS);
            await answered;
            expect(getDetail, "detail fetches after the loop stopped").toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([1.5, "1", undefined])("rejects a malformed cancel id %o", (requestId) => {
        expect(() => new CommitCiDetailLoops().cancel(requestId)).toThrow();
    });

    it("drops a reply when the host switched repository while fetching", async () => {
        let current = "/repo";
        const post = vi.fn();
        const pending = deferred<CommitCiDetail | undefined>();
        const answered = answerCommitCiDetailRequest(
            {
                repoKey: () => current,
                generations: new CiGenerations(),
                getDetail: () => pending.promise,
            },
            { type: "requestCommitCiDetail", requestId: 3, repoKey: "/repo", hash: HASH },
            post,
            new CommitCiDetailLoops(),
        );
        current = "/other";
        pending.resolve(detail("/repo"));
        await answered;
        expect(post).not.toHaveBeenCalled();
    });

    // Not answered at all: every host re-sends its repository after a switch (see the host
    // tests), and the tab then asks again under the new key, so it never waits on this one.
    it("ignores a request for a repository the host no longer shows", async () => {
        const getDetail = vi.fn(async () => detail("/repo"));
        const post = vi.fn();
        await answerCommitCiDetailRequest(
            { repoKey: () => "/repo", generations: new CiGenerations(), getDetail },
            { type: "requestCommitCiDetail", requestId: 3, repoKey: "/old", hash: HASH },
            post,
            new CommitCiDetailLoops(),
        );
        expect(getDetail).not.toHaveBeenCalled();
        expect(post).not.toHaveBeenCalled();
    });

    it.each([
        { requestId: 1.5, repoKey: "/repo", hash: HASH },
        { requestId: 1, repoKey: 4, hash: HASH },
        { requestId: 1, repoKey: "/repo", hash: "--upload-pack=x" },
        { requestId: 1, repoKey: "/repo", hash: HASH, force: "yes" },
    ])("rejects a malformed request %o", async (fields) => {
        await expect(
            answerCommitCiDetailRequest(
                {
                    repoKey: () => "/repo",
                    generations: new CiGenerations(),
                    getDetail: async () => undefined,
                },
                { type: "requestCommitCiDetail", ...fields },
                vi.fn(),
                new CommitCiDetailLoops(),
            ),
        ).rejects.toThrow();
    });
});
