// #473 item 2 (#469 case 3 ordering). A view whose forced Refresh failed keeps its hooks on the
// failed-Refresh list. When an action fence ends, the same request re-reads the detail and its new
// hooks become the scan's newest plain requester. A scan page then reaches that view twice under
// one snapshot number, as the failed-Refresh copy and as the plain copy, and the view keeps
// whichever arrives first. The coordinator's update wrapper reads the merge rule and the account
// before each post, so the order they arrive in is not the order they were sent. The worry was
// that a page sent while a sibling scan has no page loop shows that sibling "stopped" in one copy
// and "running" in the other, so the view's state would depend on that order.
//
// These tests run the real coordinator, detail service, view handler and fence store, wired as
// the extension wires them (the detail service gets the fence store too). They force the order by
// holding one wrapper's merge-rule read.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitOps } from "../../../src/git/operations";
import type {
    CommitChecksProvider,
    ProviderRepoRef,
} from "../../../src/services/commitChecks/types";
import type { CommitCiDetail, CommitCiDetailData } from "../../../src/types";

vi.mock("vscode", () => ({
    authentication: { getSession: vi.fn() },
    l10n: { t: (message: string) => message },
}));

import { setE2eControlChannelActive } from "../../../src/e2e/activationState";
import {
    ACTION_FENCE_NOT_SEEN_MS,
    CiActionFenceStore,
} from "../../../src/services/commitChecks/ciActionFence";
import { refreshCiDetail, runCiAction } from "../../../src/services/commitChecks/ciActions";
import { CiGenerations } from "../../../src/services/commitChecks/ciGenerations";
import { CommitChecksCoordinator } from "../../../src/services/commitChecks/coordinator";
import {
    CommitCiDetailService,
    snapshotOf,
    snapshotsSoFar,
    standInOf,
} from "../../../src/services/commitChecks/detailService";
import {
    CommitChecksRequestGateRegistry,
    gatedFetchWithMeta,
    tagCredential,
} from "../../../src/services/commitChecks/requestGate";
import { NO_CI_CAPABILITIES } from "../../../src/shared/ci/capabilities";
import { PENDING_CHECK_RETRY_DELAYS_MS } from "../../../src/shared/ci/pollSchedule";
import {
    answerCommitCiDetailRequest,
    CommitCiDetailLoops,
} from "../../../src/views/ciDetailHandler";

const HASH = "a".repeat(40);
const ref = { host: "github.com", owner: "octo", repo: "app" } as ProviderRepoRef;
const ACCOUNT_CHANGED = "The signed-in account changed during the request.";

/** Two runs stopped at the job page bound, so each gets a failed-job scan. */
function twoRuns(secondName = "CI 2"): CommitCiDetailData {
    const run = (id: string, name: string) => ({
        id,
        name,
        attempt: 1,
        state: "failure",
        jobs: [],
        jobsCoverage: { reason: "pageBound", shown: 1000 },
    });
    return {
        hash: HASH,
        provider: "github",
        complete: false,
        outcome: "failure",
        runs: [run("1", "CI 1"), run("2", secondName)],
        runsCoverage: "full",
        otherChecks: [],
        otherChecksCoverage: "full",
        scanCursors: [
            { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-11" },
            { runId: "2", runAttempt: 1, runName: secondName, url: "page-21" },
        ],
    } as unknown as CommitCiDetailData;
}

async function flush(): Promise<void> {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => (resolve = done));
    return { resolve, promise };
}

function setup() {
    let account = "reader";
    // The next account read waits on this, when set.
    let accountWait: Promise<void> | undefined;
    let refreshFails = false;
    let nextDetail: Promise<CommitCiDetailData> | undefined;
    // Merge-rule reads to hold, counted from the next one; each held read waits for the test.
    let holdReads = 0;
    const held: (() => void)[] = [];
    // `fail` rejects the page's request, as a request that timed out does.
    const pages: {
        runId: string;
        url: string;
        land: (page: object) => void;
        fail: (error: Error) => void;
    }[] = [];
    const continueFailedScan = vi.fn(
        (_ref: unknown, cursor: { runId: string; url: string }) =>
            new Promise<object>((resolve, reject) =>
                pages.push({ runId: cursor.runId, url: cursor.url, land: resolve, fail: reject }),
            ),
    );
    const provider = {
        id: "github",
        // The merge rule is read before every update; it fails, so it is never cached and each
        // update reads the default branch again: the point where one update is held.
        capabilities: { ...NO_CI_CAPABILITIES, requiredChecks: true },
        getRequiredChecks: vi.fn(async () => {
            throw new Error("rule unreachable");
        }),
        match: () => ref,
        keyFor: () => "github:github.com:octo/app",
        accountKey: async () => {
            const wait = accountWait;
            accountWait = undefined;
            await wait;
            return `account-${account}`;
        },
        getChecks: vi.fn(),
        getDetail: vi.fn(async () => {
            if (refreshFails) throw new Error("forge unreachable");
            const next = nextDetail;
            nextDetail = undefined;
            return next ?? twoRuns();
        }),
        continueFailedScan,
    } as unknown as CommitChecksProvider;
    const gitOps = {
        getRemotes: vi.fn(async () => ["origin"]),
        getRemoteUrl: vi.fn(async () => "https://github.com/octo/app.git"),
        readDefaultBranch: vi.fn(async () => {
            if (holdReads > 0) {
                holdReads -= 1;
                await new Promise<void>((release) => held.push(release));
            }
            return { name: "main" };
        }),
    } as unknown as GitOps;
    const generations = new CiGenerations();
    const fences = new CiActionFenceStore({
        get: () => undefined,
        keys: () => [],
        update: async () => {},
    });
    const detailService = new CommitCiDetailService({ fences });
    const coordinator = new CommitChecksCoordinator(
        gitOps,
        [provider],
        {},
        { generations, detailService },
    );
    // Every update the coordinator hands a view, before the view's own drop rule.
    const delivered: CommitCiDetail[] = [];
    // One counting wrapper per receiver, so each read of a request hands the coordinator the same
    // function, as the request handler does.
    const wrappers = new WeakMap<
        (detail: CommitCiDetail) => void,
        (detail: CommitCiDetail) => void
    >();
    const deliver = (update: (detail: CommitCiDetail) => void) => {
        let wrapper = wrappers.get(update);
        if (!wrapper) {
            wrapper = (detail: CommitCiDetail): void => {
                delivered.push(detail);
                update(detail);
            };
            wrappers.set(update, wrapper);
        }
        return wrapper;
    };
    const source = {
        generations,
        repoKey: () => "/repo",
        getDetail: (
            hash: string,
            options: { force?: boolean },
            ctx: never,
            update?: (detail: CommitCiDetail) => void,
        ) => coordinator.getDetail(hash, options, ctx, update && deliver(update)),
        actions: {
            fences,
            run: vi.fn(),
            // The real Refresh, so what it forwards to the coordinator is what the view gets.
            refresh: (
                hash: string,
                ctx: never,
                update?: (detail: CommitCiDetail) => void,
                onDiscarded?: () => void,
                view?: { isCurrent: () => boolean; viewer: object; order: number },
            ) =>
                refreshCiDetail(
                    { coordinator, fences },
                    hash,
                    ctx,
                    update && deliver(update),
                    onDiscarded,
                    view,
                ),
        },
    };
    // The same host without CI actions: its Refresh is a forced read of the coordinator (#527).
    const { actions: _actions, ...withoutActions } = source;
    const loops: CommitCiDetailLoops[] = [];
    return {
        pages,
        held,
        delivered,
        fences,
        gitOps,
        provider,
        loops,
        /** How many scan requesters the detail service keeps, per commit key. */
        requesterCounts: () => [...detailService["scanHooks"].values()].map((list) => list.length),
        /** How many failed-Refresh hooks the detail service lists, per commit key. */
        listedCounts: () =>
            [...detailService["failedRefreshHooks"].values()].map((list) => list.length),
        failRefresh: (fails: boolean) => (refreshFails = fails),
        /** Gives every view HEAD's annotations, as the extension does. */
        useAnnotations: (annotations: unknown) => Object.assign(source, { annotations }),
        // A provider reset, as a badge request does when it sees the checks cache was cleared.
        resetProviders: () => coordinator.clearProviderResolution(),
        // This window's own invalidate of the commit, so a read in flight reads it again.
        invalidate: () => coordinator.invalidate(HASH),
        // The HEAD monitor drops the detail before each read while HEAD is not known settled.
        invalidateDetail: () => coordinator.invalidateDetail(HASH),
        // The clear a sign-out or a CI settings change makes.
        clearCaches: () => detailService.clear(),
        /** The user's re-run or cancel of run 1, through the real action. */
        act: (action: "rerunFailed" | "cancel") =>
            runCiAction(
                { coordinator, fences },
                HASH,
                { action, runId: "1" },
                generations.capture("/repo"),
            ),
        // Another window clears the stored details, which outdates every answer fetched so far.
        clearElsewhere: () =>
            vi
                .spyOn(
                    detailService as unknown as { storeGeneration(): string | undefined },
                    "storeGeneration",
                )
                .mockReturnValue("cleared"),
        // This window's own sign-in change.
        signInHere: () => generations.bumpAuth(),
        holdNextReads: (count: number) => (holdReads = count),
        // Another window signs in as `next`; this window's sign-in generation does not move.
        signInElsewhere: (next: string) => (account = next),
        /** Holds the next account read until the returned function runs. */
        holdNextAccountRead: () => {
            const gate = deferred<void>();
            accountWait = gate.promise;
            return () => gate.resolve();
        },
        holdNextDetail: () => {
            const next = deferred<CommitCiDetailData>();
            nextDetail = next.promise;
            return next.resolve;
        },
        /** A read for `receiver`, outside any view, current while `isOpen` says so. */
        readFor: (receiver: (detail: CommitCiDetail) => void, isOpen: () => boolean) =>
            coordinator.getDetail(
                HASH,
                { force: false, isCurrent: isOpen },
                generations.capture("/repo"),
                receiver,
            ),
        /** A read outside any view, current while `isOpen` says so, told when it is discarded. */
        readNoticing: (isOpen: () => boolean, onDiscarded: () => void) =>
            coordinator.getDetail(
                HASH,
                { force: false, isCurrent: isOpen, onDiscarded },
                generations.capture("/repo"),
            ),
        /** A plain read naming `viewer` but no request rank, as a caller other than the view may. */
        viewerRead: (viewer: object) =>
            coordinator.getDetail(
                HASH,
                { force: false, isCurrent: () => true, viewer },
                generations.capture("/repo"),
                () => {},
            ),
        /** The HEAD monitor's timed read: forced, without a click on Refresh. */
        timedRead: () =>
            coordinator.getDetail(
                HASH,
                { force: true, keepStopped: true, isCurrent: () => true },
                generations.capture("/repo"),
            ),
        /** A forced read outside any view, current while `isOpen` says so. */
        refreshFor: (isOpen: () => boolean) =>
            coordinator.getDetail(
                HASH,
                { force: true, isCurrent: isOpen },
                generations.capture("/repo"),
                () => {},
            ),
        /** A reader outside any view, whose requests stop being current when `open` is false. */
        openReader: (isOpen: () => boolean) =>
            coordinator.getDetail(
                HASH,
                { force: false, isCurrent: isOpen },
                generations.capture("/repo"),
                () => {},
            ),
        view: (withActions = true) => {
            let id = 0;
            const requests = new CommitCiDetailLoops();
            loops.push(requests);
            const post = vi.fn();
            return {
                post,
                last: () => post.mock.calls.at(-1)?.[0]?.detail as CommitCiDetail | undefined,
                ask: (force: boolean, hash = HASH) =>
                    answerCommitCiDetailRequest(
                        (withActions ? source : withoutActions) as never,
                        { requestId: ++id, repoKey: "/repo", hash, force },
                        post,
                        requests,
                    ),
            };
        },
        /** Ends a fence on this commit; not awaited, as the end waits on the views' re-reads. */
        endFence: async () => {
            await fences.begin({
                repoKey: "/repo",
                hash: HASH,
                provider: "github",
                action: "rerunFailed",
                targetId: "9",
                runId: "9",
                before: { attempt: 1, state: "failure" },
                evidence: "runAttempt",
            });
            const effect = {
                ...twoRuns(),
                runs: [{ id: "9", name: "Other", attempt: 2, state: "queued", jobs: [] }],
            } as unknown as CommitCiDetailData;
            return fences.resolve("/repo", HASH, effect);
        },
    };
}

const states = (detail: CommitCiDetail | undefined) =>
    detail?.runs.map((run) => run.failedScan?.state);
const names = (detail: CommitCiDetail | undefined) => detail?.runs.map((run) => run.name);
type View = ReturnType<ReturnType<typeof setup>["view"]>;

/**
 * View A's forced Refresh fails while run 1's scan has no page loop (the idle sibling) and run 2's
 * page is in flight, so A's hooks are listed and A shows run 1 stopped.
 */
async function failedRefreshViewWithIdleSibling(c: ReturnType<typeof setup>) {
    let open = true;
    await c.openReader(() => open);
    await flush();
    expect(
        c.pages.map((page) => page.runId),
        "setup: both scans wait on a page",
    ).toEqual(["1", "2"]);
    // The reader goes away, so run 1's loop exits after its page: run 1 stays "running" in the
    // cache with no loop. Run 2's page is still in flight.
    open = false;
    c.pages[0]!.land({
        failed: [],
        next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
    });
    await flush();
    const a = c.view();
    c.failRefresh(true);
    await a.ask(true);
    await flush();
    c.failRefresh(false);
    expect(a.last()?.refreshError, "setup: A's Refresh failed").toBeDefined();
    expect(states(a.last()), "setup: A's failed Refresh shows the idle run 1 stopped").toEqual([
        "stopped",
        "running",
    ]);
    return a;
}

/** Then a fence on the commit ends, A re-reads, and the re-read's fetch lands. */
async function afterFenceEndReread(c: ReturnType<typeof setup>) {
    const a = await failedRefreshViewWithIdleSibling(c);
    const releaseReread = c.holdNextDetail();
    const fenceEnded = c.endFence();
    await flush();
    const oldPage = c.pages[1]!;
    const pagesBefore = c.pages.length;
    releaseReread(twoRuns("CI 2 re-read"));
    expect(await fenceEnded, "setup: the fence ended").toBe(true);
    await flush();
    expect(names(a.last()), "setup: A shows its re-read's reply").toEqual(["CI 1", "CI 2 re-read"]);
    return { a, oldPage, newPages: () => c.pages.slice(pagesBefore) };
}

describe("#473 item 2: the two copies of one scan page sent to a view that holds both hooks", () => {
    let c: ReturnType<typeof setup>;
    beforeEach(() => {
        setE2eControlChannelActive(true);
        c = setup();
    });
    afterEach(() => {
        for (const loop of c.loops) loop.dispose();
        c.fences.dispose();
        setE2eControlChannelActive(false);
    });

    it("#473 item 2: at a fence end no copy of the old entry's page reaches A, which ends on its re-read's reply", async () => {
        const a = await failedRefreshViewWithIdleSibling(c);
        const releaseReread = c.holdNextDetail();
        const fenceEnded = c.endFence();
        await flush();
        expect(states(a.last()), "setup: the fence end stopped the scans A was shown").toEqual([
            "stopped",
            "stopped",
        ]);

        // The idle sibling's case: run 2's page of the old entry lands while A's re-read loads.
        const deliveredBefore = c.delivered.length;
        const pagesBefore = c.pages.length;
        c.pages[1]!.land({ failed: [] });
        await flush();
        expect(
            c.delivered.slice(deliveredBefore).map(states),
            "no copy of the old entry's page reaches A while its re-read loads",
        ).toEqual([]);

        releaseReread(twoRuns("CI 2 re-read"));
        expect(await fenceEnded, "setup: the fence ended").toBe(true);
        await flush();
        expect(names(a.last()), "A ends on its re-read's reply").toEqual(["CI 1", "CI 2 re-read"]);
        expect(states(a.last()), "A shows both scans of the re-read running").toEqual([
            "running",
            "running",
        ]);
        expect(
            c.pages
                .slice(pagesBefore)
                .map((page) => page.runId)
                .sort(),
            "a page loop reads each scan A is shown running",
        ).toEqual(["1", "2"]);
    });

    it("#473 item 2: after the re-read both copies of a page are equal, so the order they arrive in changes nothing", async () => {
        const { a, newPages } = await afterFenceEndReread(c);
        const page = newPages().find((each) => each.runId === "2");
        expect(page, "setup: run 2 of the re-read waits on a page").toBeDefined();

        // The listed hook's update is sent first; holding its merge-rule read makes the plain
        // copy arrive first.
        c.holdNextReads(1);
        const deliveredBefore = c.delivered.length;
        page!.land({ failed: [] });
        await flush();
        expect(c.held, "setup: the listed copy's update is held").toHaveLength(1);
        const shownFirst = states(a.last());
        c.held[0]!();
        await flush();
        const copies = c.delivered.slice(deliveredBefore);
        expect(copies, "setup: both copies of the page reach A").toHaveLength(2);
        expect(snapshotOf(copies[1]!), "the two copies carry one snapshot number").toBe(
            snapshotOf(copies[0]!),
        );
        expect(copies[1]!.runs, "the copy that arrives second holds the first's runs").toEqual(
            copies[0]!.runs,
        );
        expect(states(copies[1]), "the copy that arrives second shows what the first did").toEqual(
            states(copies[0]),
        );
        expect(states(a.last()), "A keeps the states it was shown first").toEqual(shownFirst);
        expect(shownFirst, "A shows run 1 running and run 2 done").toEqual(["running", "done"]);
    });

    it("#473 item 2: when one copy of a page arrives and the other then fails its account check, A re-reads instead of showing the account-changed error", async () => {
        const { a, newPages } = await afterFenceEndReread(c);
        const page = newPages().find((each) => each.runId === "2");
        expect(page, "setup: run 2 of the re-read waits on a page").toBeDefined();

        // The listed copy waits on its merge-rule read while the plain copy reaches A.
        c.holdNextReads(1);
        page!.land({ failed: [] });
        await flush();
        expect(c.held, "setup: the listed copy's update is held").toHaveLength(1);
        expect(states(a.last()), "setup: the plain copy reached A").toEqual(["running", "done"]);

        // Another window signs in before the held copy checks its account.
        c.signInElsewhere("admin");
        c.held[0]!();
        await flush();
        // #504: the end now comes from the re-read the error starts, not from the error itself.
        expect(
            c.delivered.map((detail) => detail.error),
            "setup: the held copy reached A as the account-changed error",
        ).toContain(ACCOUNT_CHANGED);
        expect(a.last()?.error, "A re-reads instead of showing the error").toBeUndefined();
        expect(
            (await againstCache(a, "admin")).shownRunning,
            "A shows no scan running that admin's cache has stopped",
        ).toEqual([]);
    });

    /** Each #504 scenario runs its setup lines first; `bugCheck` holds the assertion #504 fixed. */
    const heldUpdateAfterNewerDetail = async (bugCheck: (a: View) => void) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            // A plain view's first read; run 2's page update to that read's hooks is held.
            const a = c.view();
            void a.ask(false);
            await flush();
            expect(
                c.pages.map((page) => page.runId),
                "setup: both scans of A's read wait on a page",
            ).toEqual(["1", "2"]);
            c.holdNextReads(1);
            c.pages[1]!.land({ failed: [] });
            await flush();
            expect(c.held, "setup: run 2's page update is held").toHaveLength(1);

            // A's ladder re-reads under the same account and shows a detail served after it.
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            expect(a.last()?.error, "setup: A shows the re-read").toBeUndefined();
            expect(states(a.last()), "setup: the re-read holds run 2's page").toEqual([
                "running",
                "done",
            ]);

            // Another window signs in, so the held update now fails its account check.
            c.signInElsewhere("admin");
            c.held[0]!();
            await flush();
            expect(
                c.delivered.map((each) => each.error),
                "setup: the held update reached A as the account-changed error",
            ).toContain(ACCOUNT_CHANGED);
            bugCheck(a);
        } finally {
            vi.useRealTimers();
        }
    };
    it("#473 item 2: a held update whose account check fails does not cover the newer detail A already shows", () =>
        heldUpdateAfterNewerDetail((a) => {
            expect(
                a.last()?.error,
                "A is not left on the account-changed error after it showed the newer detail",
            ).toBeUndefined();
        }));

    const oldScanStopsAfterLadderReread = async (bugCheck: (a: View) => void) => {
        // Only the ladder's wait is faked; flush() still runs on real setImmediate.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            // 1. A plain view shows the old account's detail; both of its scans wait on a page.
            const a = c.view();
            void a.ask(false);
            await flush();
            expect(
                c.pages.map((page) => page.runId),
                "setup: both scans of A's read wait on a page",
            ).toEqual(["1", "2"]);
            expect(states(a.last()), "setup: A shows the old account's scans running").toEqual([
                "running",
                "running",
            ]);
            expect(vi.getTimerCount(), "setup: only A's ladder waits on a timer").toBe(1);

            // 2. Another window signs in; 3. A's ladder re-read lands under the new account.
            c.signInElsewhere("admin");
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            expect(
                c.pages.map((page) => page.runId),
                "setup: the re-read's own scans wait on pages",
            ).toEqual(["1", "2", "1", "2"]);
            expect(
                a.last()?.error,
                "setup: A shows the re-read under the new account",
            ).toBeUndefined();
            expect(states(a.last()), "setup: A shows the re-read's scans running").toEqual([
                "running",
                "running",
            ]);

            // 4. The old account's page returns with more to read; 5. its account check stops the
            // scan, which publishes; 6. the wrapper fails its account check too.
            c.pages[0]!.land({
                failed: [],
                next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
            });
            await flush();
            expect(
                c.pages,
                "setup: the old account's scan stopped at its account check, asking no next page",
            ).toHaveLength(4);
            bugCheck(a);
        } finally {
            vi.useRealTimers();
        }
    };
    it("#473 item 2: a plain view whose ladder re-read showed the new account's detail keeps it when the old account's scan stops", () =>
        oldScanStopsAfterLadderReread((a) => {
            expect(
                a.last()?.error,
                "A keeps the re-read detail after the old account's scan stops",
            ).toBeUndefined();
            expect(states(a.last()), "A still shows the re-read's scans running").toEqual([
                "running",
                "running",
            ]);
        }));

    it("#473 item 2: the re-read served right after a stop update's account-changed error replaces it", async () => {
        await c.openReader(() => true);
        await flush();
        const a = c.view();
        c.failRefresh(true);
        await a.ask(true);
        await flush();
        c.failRefresh(false);
        expect(a.last()?.refreshError, "setup: A's Refresh failed").toBeDefined();

        // A scan page takes two snapshot numbers (its failed-Refresh copy and its plain copy), so
        // only a one-number update such as this stop can be followed by the very next number.
        // The fence end tells A its scans stopped and A re-reads; the stop update's merge-rule
        // read and the re-read's account read are both held.
        c.holdNextReads(1);
        const releaseAccount = c.holdNextAccountRead();
        const releaseReread = c.holdNextDetail();
        const fenceEnded = c.endFence();
        await flush();
        expect(c.held, "setup: the stop update is held").toHaveLength(1);

        // Another window signs in, so the stop update fails its account check while A's newest
        // read has not learnt its account yet.
        c.signInElsewhere("admin");
        c.held[0]!();
        await flush();
        // #504: the error is not shown; it starts a re-read, and the end comes from a re-read.
        expect(
            c.delivered.map((detail) => detail.error),
            "setup: the account-changed error reached A",
        ).toContain(ACCOUNT_CHANGED);

        // Then the re-read lands: the next detail served after the stop update.
        releaseAccount();
        releaseReread(twoRuns("CI 2 re-read"));
        expect(await fenceEnded, "setup: the fence ended").toBe(true);
        await flush();
        expect(a.last()?.error, "the re-read served after the error replaces it").toBeUndefined();
        expect(names(a.last()), "A shows the re-read's runs").toEqual(["CI 1", "CI 2 re-read"]);
    });

    it("#473 item 2: a view whose re-read under the new account brings nothing back is not left on the retired scans", async () => {
        await c.openReader(() => true);
        await flush();
        const a = c.view();
        c.failRefresh(true);
        await a.ask(true);
        await flush();
        c.failRefresh(false);
        expect(states(a.last()), "setup: A's failed Refresh shows both scans running").toEqual([
            "running",
            "running",
        ]);

        // Another window signs in. The fence end stops A's scans (that stop update waits on its
        // merge-rule read) and A re-reads under the new account (its fetch is held).
        c.signInElsewhere("admin");
        c.holdNextReads(1);
        const releaseReread = c.holdNextDetail();
        const fenceEnded = c.endFence();
        await flush();
        expect(c.held, "setup: the stop update is held").toHaveLength(1);

        // The stop update fails its account check; then a provider reset makes the re-read
        // return nothing, and A's failed Refresh starts no re-read ladder.
        c.held[0]!();
        await flush();
        c.resetProviders();
        releaseReread(twoRuns("CI 2 re-read"));
        expect(await fenceEnded, "setup: the fence ended").toBe(true);
        await flush();
        const shown = a.last();
        expect(
            names(shown)?.join() === "CI 1,CI 2" && states(shown)?.includes("running"),
            "A is not left showing the retired entry's scans running",
        ).toBe(false);
    });

    // Guards main: numbering the account-changed error (round 1's +0.5, reverted in 39b28fb9) turned this red; #504 must keep it green.
    it("#473 item 2: a re-read that brings a detail back after an old account's update waited on it keeps that detail", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const a = c.view();
            void a.ask(false);
            await flush();
            expect(
                c.pages.map((page) => page.runId),
                "setup: both scans of A's read wait on a page",
            ).toEqual(["1", "2"]);

            // Another window signs in; A's ladder re-read is served under the new account and
            // then waits on its merge-rule read.
            c.signInElsewhere("admin");
            c.holdNextReads(1);
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            expect(c.held, "setup: the re-read waits on its merge-rule read").toHaveLength(1);
            expect(c.pages, "setup: the re-read's own scans wait on pages").toHaveLength(4);

            // The old account's page lands; its update fails its account check while the re-read
            // is still out, so the error waits on that re-read.
            c.pages[0]!.land({
                failed: [],
                next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
            });
            await flush();

            // The re-read brings its detail back.
            c.held[0]!();
            await flush();
            expect(a.last()?.error, "A keeps the re-read's detail over the waiting error").toBe(
                undefined,
            );
            expect(states(a.last()), "A shows the re-read's scans running").toEqual([
                "running",
                "running",
            ]);
        } finally {
            vi.useRealTimers();
        }
    });

    // The case that sank the view-side rule in PR #503: a newer entry's scan error reaches the view
    // before that entry's own reply, while the view still shows the older entry's scans running.
    const newerEntryErrorBeforeItsReply = async (
        settle: "land" | "fail",
        bugCheck: (a: View) => Promise<void>,
    ) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            // 1. A plain view shows the old account's detail; both of its scans wait on a page.
            const a = c.view();
            void a.ask(false);
            await flush();
            expect(states(a.last()), "setup 1: A shows the old account's scans running").toEqual([
                "running",
                "running",
            ]);

            // 2. Another window signs in as admin. A's ladder re-read builds admin's entry, whose
            // scans start, and then waits on its merge-rule read.
            c.signInElsewhere("admin");
            c.holdNextReads(1);
            const readsBefore = reads.mock.calls.length;
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            expect(c.held, "setup 2: the re-read waits on its merge-rule read").toHaveLength(1);
            expect(c.pages, "setup 2: admin's entry's scans wait on pages").toHaveLength(4);

            // 3. The other window signs in as a third account. Admin's run-1 page lands with more
            // to read, so its account check stops that scan, and the update's account check fails.
            c.signInElsewhere("third");
            c.pages[2]!.land({
                failed: [],
                next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-22" },
            });
            await flush();
            // #504: the error starts a re-read under the third account, whose entry's two scans
            // ask a page each; admin's run-1 scan asks no next page.
            expect(
                c.pages.map((page) => page.runId),
                "setup 3: admin's run-1 scan stopped, and the third account's scans wait on pages",
            ).toEqual(["1", "2", "1", "2", "1", "2"]);
            expect(
                c.delivered.map((each) => each.error),
                "setup 3: admin's stopped scan reached A as the account-changed error",
            ).toContain(ACCOUNT_CHANGED);

            // 4. The other window signs back in as admin and the re-read's reply comes back. It was
            // built before the stop, so it still shows admin's run 1 running.
            c.signInElsewhere("admin");
            c.held[0]!();
            await flush();
            const reply = (await reads.mock.results[readsBefore]!.value) as
                CommitCiDetail | undefined;
            expect(states(reply), "setup 4: the re-read's reply shows run 1 running").toEqual([
                "running",
                "running",
            ]);
            // 5. The third account's two scan pages come back under admin, landing or failing as
            // a request that timed out does; each fails its account check.
            await settlePages(4, settle);
            await bugCheck(a);
        } finally {
            reads.mockRestore();
            vi.useRealTimers();
        }
    };
    const n1Check = async (a: View) => {
        expect(
            await stoppedButShownRunning(a, "admin"),
            "A does not show a scan running that admin's cache has stopped",
        ).toEqual([]);
        expect(states(a.last())?.[0], "A shows admin's run 1 stopped").toBe("stopped");
    };
    // #504: the end now comes from the re-read the third account's own scan errors start.
    it("#504: a newer entry's reply that lands after its own scan's account-changed error does not show the stopped scan running", () =>
        newerEntryErrorBeforeItsReply("land", n1Check));
    it("#504: a newer entry's reply after its scan's account-changed error does not show the stopped scan running when the other account's pages time out", () =>
        newerEntryErrorBeforeItsReply("fail", n1Check));

    // Problem 5 of #504: a read that reads again after an invalidate and then runs out of account
    // tries ranks its error from when the read began, not from when it read again.
    const outOfTriesAfterReadingAgain = async (bugCheck: (a: View) => void) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            // 1. A plain view shows its first read; both scans wait on a page.
            const a = c.view();
            void a.ask(false);
            await flush();

            // 2. A's ladder re-read serves the cached entry and waits on its merge-rule read.
            c.holdNextReads(1);
            const readsBefore = reads.mock.calls.length;
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            expect(c.held, "setup 2: the re-read waits on its merge-rule read").toHaveLength(1);

            // 3. Run 2's page reaches A meanwhile, served after the re-read began.
            c.pages[1]!.land({ failed: [] });
            await flush();
            expect(states(a.last()), "setup 3: A shows run 2's page").toEqual(["running", "done"]);

            // 4. This window invalidates the commit, so the re-read reads it again; the account
            // changes during each of that read's tries, so it runs out of tries.
            await c.invalidate();
            const firstTry = c.holdNextDetail();
            c.held[0]!();
            await flush();
            c.signInElsewhere("admin");
            const secondTry = c.holdNextDetail();
            firstTry(twoRuns("CI 2 old"));
            await flush();
            c.signInElsewhere("reader");
            secondTry(twoRuns("CI 2 admin"));
            await flush();
            // #504 E8 C1: the out-of-tries error, dropped for run 2's newer page, now rings the
            // doorbell, so A's end comes from one more read.
            expect(
                c.provider.getDetail,
                "setup 4: the first read, the second read's two tries and the dropped error's re-read each fetched",
            ).toHaveBeenCalledTimes(4);
            const reply = (await reads.mock.results[readsBefore]!.value) as
                CommitCiDetail | undefined;
            expect(reply?.error, "setup 4: the re-read returned the out-of-tries error").toBe(
                ACCOUNT_CHANGED,
            );
            bugCheck(a);
        } finally {
            reads.mockRestore();
            vi.useRealTimers();
        }
    };
    it("#504: a re-read that reads again and runs out of account tries does not cover a detail served after it began", () =>
        outOfTriesAfterReadingAgain((a) => {
            // #504 E8 C1: the end now comes from the re-read the dropped error rings: a fresh read
            // of the invalidated commit, whose two scans start again.
            expect(a.last()?.error, "A shows data, not the out-of-tries error").toBeUndefined();
            expect(states(a.last()), "A shows the re-read's fresh entry").toEqual([
                "running",
                "running",
            ]);
        }));

    // Fable R1 F-b of #504: a failed-Refresh view the doorbell moved onto admin's entry is listed
    // only on reader's, so an invalidate of admin's entry tells it nothing. A rerun or cancel
    // invalidates inside its fence, and the fence's end re-reads the view, so it heals there. The
    // HEAD monitor's invalidate has no fence: a known limit, tracked in #519.
    // The reply of a settle's forced read, kept because the ladder delays below outlast the
    // detail cache, so the cache read in the end check cannot tell the settle ran.
    let settledRead: CommitCiDetail | undefined;
    const doorbellEntryInvalidated = async (
        settle: () => Promise<unknown>,
        bugCheck: (a: View) => Promise<void>,
    ) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        settledRead = undefined;
        try {
            const a = c.view();
            await c.openReader(() => true);
            await flush();
            c.failRefresh(true);
            await a.ask(true);
            await flush();
            c.failRefresh(false);
            expect(a.last()?.refreshError, "setup 1: A's Refresh failed").toBeDefined();
            c.signInElsewhere("admin");
            c.holdNextDetail()({
                ...twoRuns("admin"),
                scanCursors: [
                    { runId: "1", runAttempt: 1, runName: "CI 1", url: "admin-11" },
                    { runId: "2", runAttempt: 1, runName: "admin", url: "admin-21" },
                ],
            } as unknown as CommitCiDetailData);
            const landed = new Set<number>();
            const landReader = async () => {
                const k = c.pages.findIndex(
                    (p, i) => !landed.has(i) && !p.url.startsWith("admin-"),
                );
                if (k < 0) return false;
                landed.add(k);
                c.pages[k]!.land({ failed: [] });
                await flush();
                return true;
            };
            for (let step = 0; step < 12 && names(a.last())?.[1] !== "admin"; step += 1) {
                if (!(await landReader())) break;
            }
            expect(names(a.last()), "setup 2: A's doorbell re-read shows admin's entry").toEqual([
                "CI 1",
                "admin",
            ]);
            for (let step = 0; step < 20 && (await landReader()); step += 1);
            expect(states(a.last()), "setup 3: A shows admin's scans running").toEqual([
                "running",
                "running",
            ]);
            await settle();
            await flush();
            for (let round = 0; round < 10; round += 1) {
                for (const [index, page] of c.pages.entries()) {
                    if (!landed.has(index)) {
                        landed.add(index);
                        page.land({ failed: [] });
                    }
                }
                await flush();
            }
            for (const delay of PENDING_CHECK_RETRY_DELAYS_MS) {
                vi.advanceTimersByTime(delay);
                await flush();
            }
            await bugCheck(a);
        } finally {
            vi.useRealTimers();
        }
    };
    const notLeftRunning = async (a: View) => {
        expect(a.last()?.error, "A shows data, not an error").toBeUndefined();
        expect(states(a.last()), "A is not left showing a scan running").toEqual(["done", "done"]);
        expect(names(a.last()), "A shows the fresh read's entry").toEqual(["CI 1", "CI 2"]);
    };
    it("#504 F-b: a failed-Refresh view shown admin's entry by a doorbell re-read is not left running once a fence that invalidated that entry ends", () =>
        doorbellEntryInvalidated(async () => {
            await c.invalidate();
            await c.endFence();
        }, notLeftRunning));
    // The HEAD monitor's settle (headStatus.ts:1053) invalidates the commit with no fence, then
    // reads it again forced, with no view's hooks.
    const headSettle = async () => {
        await c.invalidate();
        settledRead = await c.refreshFor(() => true);
    };
    const freshEntrySettled = async (a: View) => {
        expect(a.last()?.error, "setup: A still shows detail, not an error").toBeUndefined();
        expect(
            states(settledRead),
            "setup: the forced read after the invalidate built a fresh entry with its scans running",
        ).toEqual(["running", "running"]);
        const cached = await c.openReader(() => true);
        expect(names(cached), "setup: the cache holds the fresh read's entry").toEqual([
            "CI 1",
            "CI 2",
        ]);
        expect(states(cached), "setup: the cache's entry shows no scan running").toEqual([
            "done",
            "done",
        ]);
    };
    it("#519 F-b setup: after a HEAD settle's invalidate and forced read, the cache shows no scan running", () =>
        doorbellEntryInvalidated(headSettle, freshEntrySettled));
    // #519: the view's re-read joins the scan's watchers, so the settle's stop reaches it.
    it("#519 F-b: a failed-Refresh view shown admin's entry by a doorbell re-read is not left running after a HEAD settle invalidates that entry", () =>
        doorbellEntryInvalidated(headSettle, notLeftRunning));
    // Codex review of the Fable R1 round, R3: another view's Refresh during a fence
    // (refreshCiDetail, ciActions.ts:157-161) ends the fence first, whose end re-reads this view,
    // then invalidates the entry and reads it again forced, with no view's hooks. The steps
    // below follow that order.
    const otherViewsRefresh = async () => {
        expect(await c.endFence(), "setup: the fence ended").toBe(true);
        await flush();
        await c.invalidate();
        settledRead = await c.refreshFor(() => true);
    };
    it("#519 R3 setup: after another view's Refresh ends the fence and then invalidates, the cache shows no scan running", () =>
        doorbellEntryInvalidated(otherViewsRefresh, freshEntrySettled));
    // #519: the fence's re-read runs before the invalidate; the stop must still reach this view.
    it("#519 R3: a failed-Refresh view shown admin's entry by a doorbell re-read is not left running after another view's Refresh ends the fence and then invalidates that entry", () =>
        doorbellEntryInvalidated(otherViewsRefresh, notLeftRunning));
    // Codex review round 5 of #526 (probe rc5dual, #519 comment 7850219172): B opens the commit A
    // was moved to and stays open, so every scan page goes to B, the newest requester.
    let b: View | undefined;
    const otherViewOpens = async () => {
        b = c.view();
        void b.ask(false);
        await flush();
    };
    const bothEndDone = (check: (a: View) => void) => async (a: View) => {
        vi.advanceTimersByTime(10 * 60_000);
        await flush();
        expect(names(b!.last()), "setup: B shows admin's entry").toEqual(["CI 1", "admin"]);
        expect(states(b!.last()), "setup: B shows admin's scans ended").toEqual(["done", "done"]);
        check(a);
    };
    it("#519 rc5dual setup: two real views, A after failed refresh moves to admin and B stays open, and B sees both scans end", () =>
        doorbellEntryInvalidated(
            otherViewOpens,
            bothEndDone(() => {}),
        ));
    it("#519 rc5dual: two real views, A after failed refresh moves to admin and B stays open, and A is not left running", () =>
        doorbellEntryInvalidated(
            otherViewOpens,
            bothEndDone((a) =>
                expect(states(a.last()), "A shows admin's scans ended like B").toEqual([
                    "done",
                    "done",
                ]),
            ),
        ));

    // Fable R1 F-c of #504: an out-of-tries error dropped for newer data rings, and its re-read comes
    // back empty, so the view shows the error once. The rang copy carries no stand-in mark, so
    // showing it does not ring again.
    it("#504 F-c: an out-of-tries error whose re-read comes back empty is shown once and rings no second re-read", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            const a = c.view();
            void a.ask(false);
            await flush();
            c.holdNextReads(1);
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            expect(c.held, "setup 1: the ladder re-read waits on its merge-rule read").toHaveLength(
                1,
            );
            c.pages[1]!.land({ failed: [] });
            await flush();
            expect(states(a.last()), "setup 2: A shows run 2's page").toEqual(["running", "done"]);
            await c.invalidate();
            const firstTry = c.holdNextDetail();
            c.held[0]!();
            await flush();
            c.signInElsewhere("admin");
            const secondTry = c.holdNextDetail();
            firstTry(twoRuns("CI 2 old"));
            await flush();
            c.signInElsewhere("reader");
            const doorbell = c.holdNextDetail();
            const readsAtError = reads.mock.calls.length;
            secondTry(twoRuns("CI 2 admin"));
            await flush();
            expect(
                reads.mock.calls.length,
                "setup 3: the dropped out-of-tries error rang one re-read",
            ).toBe(readsAtError + 1);
            const postsBefore = a.post.mock.calls.length;
            c.resetProviders();
            doorbell(twoRuns("CI 2 later"));
            await flush();
            expect(
                await reads.mock.results[readsAtError]!.value,
                "setup 4: the doorbell re-read came back empty",
            ).toBeUndefined();
            expect(reads.mock.calls.length, "no further re-read starts").toBe(readsAtError + 1);
            expect(a.post.mock.calls.length, "A is posted once").toBe(postsBefore + 1);
            expect(a.last()?.error, "A shows the account-changed error").toBe(ACCOUNT_CHANGED);
        } finally {
            reads.mockRestore();
            vi.useRealTimers();
        }
    }, 10_000);

    // The account returns to one whose entry is still cached while the newer entry's scan error is
    // shown, so the error, and any later one from the newer entry, is older than what A then shows.
    const accountReturnsToCachedEntry = async (): Promise<View> => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            // 1. A plain view shows reader's entry; both of its scans wait on a page.
            const a = c.view();
            void a.ask(false);
            await flush();

            // 2. Another window signs in as admin; A's ladder re-read shows admin's entry.
            c.signInElsewhere("admin");
            c.holdNextDetail()(twoRuns("CI 2 admin"));
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            expect(names(a.last()), "setup 2: A shows admin's entry").toEqual([
                "CI 1",
                "CI 2 admin",
            ]);
            expect(c.pages, "setup 2: admin's entry's scans wait on pages").toHaveLength(4);

            // 3. The other window signs back in as reader. Admin's run-1 page lands with more to
            // read, so its account check stops that scan and its error reaches A.
            c.signInElsewhere("reader");
            c.pages[2]!.land({
                failed: [],
                next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-22" },
            });
            await flush();
            // #504: the error is not shown; it starts a re-read, and the end comes from a re-read.
            expect(
                c.delivered.map((each) => each.error),
                "setup 3: admin's scan error reached A",
            ).toContain(ACCOUNT_CHANGED);

            // 4. A's next ladder re-read serves reader's entry, still cached, under reader.
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[1]);
            await flush();
            expect(
                c.provider.getDetail,
                "setup 4: the re-read fetched nothing, so it served reader's cached entry",
            ).toHaveBeenCalledTimes(2);
            return a;
        } finally {
            vi.useRealTimers();
        }
    };

    it("#504: a re-read of a still-cached older entry served after the newer entry's scan error replaces it", async () => {
        const a = await accountReturnsToCachedEntry();
        expect(a.last()?.error, "A shows reader's entry, not admin's scan error").toBeUndefined();
        expect(names(a.last()), "A shows reader's runs").toEqual(["CI 1", "CI 2"]);
    });

    const lateErrorAfterCachedEntry = async (bugCheck: (a: View) => void) => {
        const a = await accountReturnsToCachedEntry();
        expect(names(a.last()), "setup 4: A shows reader's entry").toEqual(["CI 1", "CI 2"]);
        // 5. Admin's run-2 page lands under reader: its scan's error comes after A showed
        // reader's entry, so it is older news than what A shows.
        c.pages[3]!.land({
            failed: [],
            next: { runId: "2", runAttempt: 1, runName: "CI 2 admin", url: "page-23" },
        });
        await flush();
        expect(
            c.delivered.filter((each) => each.error === ACCOUNT_CHANGED),
            "setup 5: admin's run-2 scan error reached A too",
        ).toHaveLength(2);
        bugCheck(a);
    };
    it("#504: a newer entry's late scan error does not cover the still-cached older entry A shows", () =>
        lateErrorAfterCachedEntry((a) => {
            expect(
                a.last()?.error,
                "A keeps reader's entry over admin's late scan error",
            ).toBeUndefined();
        }));

    // #504 changed this done-criterion (design review, option A): the caller hears the error while
    // it is open, and nothing after it closes. The old wording needed the error held back.
    const callerClosesBeforeReadReturns = async (
        bugCheck: (receiver: ReturnType<typeof vi.fn>, sentBeforeClose: number) => void,
    ) => {
        let open = true;
        const receiver = vi.fn();
        await c.readFor(receiver, () => open);
        await flush();
        expect(
            c.pages.map((page) => page.runId),
            "setup: both scans of the first read wait on a page",
        ).toEqual(["1", "2"]);

        // Another window signs in; the caller's next read runs under that account (its fetch is
        // held), and the old account's page update fails its account check meanwhile.
        c.signInElsewhere("admin");
        const releaseRead = c.holdNextDetail();
        const read = c.readFor(receiver, () => open);
        await flush();
        c.pages[0]!.land({
            failed: [],
            next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
        });
        await flush();

        // The caller closes, so its newer read brings nothing back; then the old account's run-2
        // page lands, and its update fails its account check too.
        const sentBeforeClose = receiver.mock.calls.length;
        open = false;
        releaseRead(twoRuns("CI 2 admin"));
        expect(await read, "setup: the newer read brought nothing back").toBeUndefined();
        c.pages[1]!.land({
            failed: [],
            next: { runId: "2", runAttempt: 1, runName: "CI 2", url: "page-22" },
        });
        await flush();
        expect(c.pages, "setup: both old-account scans stopped, asking no next page").toHaveLength(
            2,
        );
        bugCheck(receiver, sentBeforeClose);
    };
    it("#473 item 2: the account-changed error reaches a caller while it is open, before its newer read comes back empty", () =>
        callerClosesBeforeReadReturns((receiver, sentBeforeClose) => {
            expect(
                receiver.mock.calls
                    .slice(0, sentBeforeClose)
                    .map(([detail]) => (detail as CommitCiDetail).error),
                "the open caller is told the old account's scan stopped",
            ).toEqual([ACCOUNT_CHANGED]);
        }));
    it("#473 item 2: no account-changed error is sent to a caller after it closed before its read came back empty", () =>
        callerClosesBeforeReadReturns((receiver, sentBeforeClose) => {
            expect(
                receiver.mock.calls.slice(sentBeforeClose),
                "a closed caller is sent nothing",
            ).toEqual([]);
        }));

    it("#473 item 2: a view is not left showing a stopped scan running after its fence re-read runs out of tries", async () => {
        // The ladder's wait is faked and never advanced, so no other read reaches A.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        const fetches = c.provider.getDetail as ReturnType<typeof vi.fn>;
        try {
            const a = c.view();
            void a.ask(false);
            await flush();
            expect(
                c.pages.map((page) => page.runId),
                "setup 0: both scans of A's first read wait on a page",
            ).toEqual(["1", "2"]);

            // 1. The fence end starts re-read R1; its try 1 caches the new entry and its
            // merge-rule read is held.
            c.holdNextReads(1);
            const readsBefore = reads.mock.calls.length;
            const fenceEnded = c.endFence();
            await flush();
            expect(reads.mock.calls.length, "setup 1: the fence end started one re-read").toBe(
                readsBefore + 1,
            );
            expect(
                c.pages.map((page) => page.runId),
                "setup 1: R1's try 1 cached the new entry, whose scans wait on pages",
            ).toEqual(["1", "2", "1", "2"]);
            expect(c.held, "setup 1: R1's try-1 merge-rule read is held").toHaveLength(1);
            const r1 = reads.mock.results[readsBefore]!.value as Promise<
                CommitCiDetail | undefined
            >;

            // 2. The new entry's run-2 page reaches A.
            c.pages[3]!.land({ failed: [] });
            await flush();
            expect(states(a.last()), "setup 2: A shows the run-2 page").toEqual([
                "running",
                "done",
            ]);

            // 3. Another window signs in; R1's try 1 fails its account check and try 2's fetch is
            // held.
            c.signInElsewhere("admin");
            const secondTry = c.holdNextDetail();
            c.held[0]!();
            await flush();
            expect(fetches, "setup 3: R1's try 2 fetched under admin").toHaveBeenCalledTimes(3);

            // 4. The new entry's run-1 page lands with more to read: its account check stops the
            // scan, and the update's account-changed error waits on R1.
            c.pages[2]!.land({
                failed: [],
                next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
            });
            await flush();
            expect(c.pages, "setup 4: the run-1 scan stopped, asking no next page").toHaveLength(4);

            // 5. Another window signs in again; try 2 fails its account check and R1 runs out of
            // tries while still live.
            c.signInElsewhere("third");
            secondTry(twoRuns());
            expect(await fenceEnded, "setup 5: the fence ended").toBe(true);
            await flush();
            expect((await r1)?.error, "setup 5: R1 returned the out-of-tries error").toBe(
                ACCOUNT_CHANGED,
            );

            // #504: the end now comes from the re-read the error started (admin's entry, pages 5
            // and 6), and, once admin's pages time out under the third account, from the
            // re-read their errors start under that account.
            await settlePages(4, "fail");
            // Read under the third account, still signed in.
            const cached = await c.openReader(() => true);
            expect(
                a.last()?.error,
                "A is not left on an error after its re-read runs out of tries",
            ).toBeUndefined();
            expect(
                states(a.last()),
                "A is not left showing a stopped scan running: it shows the scans as the signed-in account's cache holds them",
            ).toEqual(states(cached));
        } finally {
            reads.mockRestore();
            vi.useRealTimers();
        }
    });

    it("#473 item 2: a failed Refresh's view is not left showing a stopped scan running after its fence re-read runs out of tries", async () => {
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        const fetches = c.provider.getDetail as ReturnType<typeof vi.fn>;
        try {
            await c.openReader(() => true);
            await flush();
            const a = c.view();
            c.failRefresh(true);
            await a.ask(true);
            await flush();
            c.failRefresh(false);
            expect(a.last()?.refreshError, "setup 0: A's Refresh failed").toBeDefined();

            // 1. The fence end tells A its scans stopped and starts re-read R1; the stop update's
            // and R1's try-1 merge-rule reads are held, in that order.
            c.holdNextReads(2);
            const readsBefore = reads.mock.calls.length;
            const fenceEnded = c.endFence();
            await flush();
            expect(c.held, "setup 1: the stop update and R1's try 1 are held").toHaveLength(2);
            const r1 = reads.mock.results[readsBefore]!.value as Promise<
                CommitCiDetail | undefined
            >;
            c.held[0]!();
            await flush();
            expect(
                c.pages.map((page) => page.runId),
                "setup 1: R1's try 1 cached the new entry, whose scans wait on pages",
            ).toEqual(["1", "2", "1", "2"]);

            // 2. The new entry's run-2 page reaches A.
            c.pages[3]!.land({ failed: [] });
            await flush();
            expect(states(a.last()), "setup 2: A shows the run-2 page").toEqual([
                "running",
                "done",
            ]);

            // 3. Another window signs in; R1's try 1 fails its account check and try 2's fetch is
            // held.
            c.signInElsewhere("admin");
            const secondTry = c.holdNextDetail();
            c.held[1]!();
            await flush();
            // The reader's read, A's failed Refresh, then R1's two tries.
            expect(fetches, "setup 3: R1's try 2 fetched under admin").toHaveBeenCalledTimes(4);

            // 4. The new entry's run-1 page lands with more to read; its update's account-changed
            // error waits on R1.
            c.pages[2]!.land({
                failed: [],
                next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
            });
            await flush();
            expect(c.pages, "setup 4: the run-1 scan stopped, asking no next page").toHaveLength(4);

            // 5. Another window signs in again; R1 runs out of tries while still live.
            c.signInElsewhere("third");
            secondTry(twoRuns());
            expect(await fenceEnded, "setup 5: the fence ended").toBe(true);
            await flush();
            expect((await r1)?.error, "setup 5: R1 returned the out-of-tries error").toBe(
                ACCOUNT_CHANGED,
            );

            // #504: the end now comes from the re-read the error started, then from the one
            // admin's timed-out pages start under the third account.
            await settlePages(4, "fail");
            // Read under the third account, still signed in.
            const cached = await c.openReader(() => true);
            expect(
                a.last()?.error,
                "a failed Refresh's view is not left on an error after its re-read runs out of tries",
            ).toBeUndefined();
            expect(
                states(a.last()),
                "a failed Refresh's view is not left showing a stopped scan running: it shows the scans as the signed-in account's cache holds them",
            ).toEqual(states(cached));
        } finally {
            reads.mockRestore();
        }
    });

    const errorsOf = (receiver: ReturnType<typeof vi.fn>) =>
        receiver.mock.calls.map(([detail]) => (detail as CommitCiDetail).error);

    /**
     * What a view would show: the read's own `reply`, then every one of the receiver's updates in
     * the order they came, each through the real view handler's scan callback, so its drop rules
     * decide. A re-read the handler starts brings nothing back: the replay has no newer data.
     */
    const shownBy = async (
        receiver: ReturnType<typeof vi.fn>,
        reply: CommitCiDetail | undefined,
    ) => {
        const updates = (receiver.mock.calls as [CommitCiDetail][]).map(([detail]) => detail);
        const post = vi.fn();
        const requests = new CommitCiDetailLoops();
        let replayed = false;
        const replay = {
            repoKey: () => "/repo",
            getDetail: async (
                _hash: string,
                _options: unknown,
                _ctx: unknown,
                onScanUpdate?: (detail: CommitCiDetail) => void,
            ) => {
                if (replayed) return undefined;
                replayed = true;
                // Scan updates reach a view after its read's reply, as they do from the service.
                setImmediate(() => {
                    for (const update of updates) onScanUpdate?.(update);
                });
                return reply;
            },
        };
        void answerCommitCiDetailRequest(
            replay as never,
            { requestId: 1, repoKey: "/repo", hash: HASH, force: false },
            post,
            requests,
        );
        await flush();
        // Stops the re-read ladder a running scan would start.
        requests.dispose();
        await flush();
        return post.mock.calls.at(-1)?.[0]?.detail as CommitCiDetail | undefined;
    };

    it("#473 item 2: an account-changed error that comes after the caller's newer read ran out of tries goes out at once", async () => {
        const receiver = vi.fn();
        await c.readFor(receiver, () => true);
        await flush();
        expect(
            c.pages.map((page) => page.runId),
            "setup: both scans of the first read wait on a page",
        ).toEqual(["1", "2"]);

        // Another window signs in twice while the caller's newer read runs, so it runs out of tries.
        c.signInElsewhere("admin");
        const firstTry = c.holdNextDetail();
        const newer = c.readFor(receiver, () => true);
        await flush();
        c.signInElsewhere("third");
        const secondTry = c.holdNextDetail();
        firstTry(twoRuns("CI 2 admin"));
        await flush();
        c.signInElsewhere("fourth");
        secondTry(twoRuns("CI 2 third"));
        expect((await newer)?.error, "setup: the newer read ran out of tries").toBe(
            ACCOUNT_CHANGED,
        );
        await flush();

        // The first read's run-1 page lands only now, and its update fails its account check.
        c.pages[0]!.land({
            failed: [],
            next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
        });
        await flush();
        expect(c.pages, "setup: the first read's run-1 scan stopped").toHaveLength(2);
        expect(
            errorsOf(receiver),
            "the caller hears the account changed after its newer read ran out of tries",
        ).toContain(ACCOUNT_CHANGED);
    });

    it("#473 item 2: when an older update fails its account check after a newer one did, the caller ends on the account-changed error", async () => {
        const receiver = vi.fn();
        const first = await c.readFor(receiver, () => true);
        await flush();
        // Another window signs in; the caller's next read serves that account's entry.
        c.signInElsewhere("admin");
        await c.readFor(receiver, () => true);
        await flush();
        expect(
            c.pages.map((page) => page.runId),
            "setup: the scans of both reads wait on pages",
        ).toEqual(["1", "2", "1", "2"]);

        // The first read's run-1 page lands; its update waits on its merge-rule read.
        c.holdNextReads(1);
        c.pages[0]!.land({
            failed: [],
            next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
        });
        await flush();
        expect(c.held, "setup: the older update waits on its merge-rule read").toHaveLength(1);
        // The second read's run-2 page reaches the caller, numbered after that older update.
        c.pages[3]!.land({ failed: [] });
        await flush();
        expect(
            states(await shownBy(receiver, first)),
            "setup: the caller shows the run-2 page",
        ).toEqual(["running", "done"]);

        // Another window signs in again; the caller's newest read waits on its fetch.
        c.signInElsewhere("third");
        let open = true;
        const releaseFetch = c.holdNextDetail();
        const newest = c.readFor(receiver, () => open);
        await flush();
        // The second read's run-1 page lands and its update fails its account check; then the
        // older update fails too.
        c.pages[2]!.land({
            failed: [],
            next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-22" },
        });
        await flush();
        c.held[0]!();
        await flush();

        // The newest read closes, so it brings nothing back.
        open = false;
        releaseFetch(twoRuns("CI 2 third"));
        expect(await newest, "setup: the newest read brought nothing back").toBeUndefined();
        await flush();
        expect(
            (await shownBy(receiver, first))?.error,
            "the caller ends on the account-changed error, not a stopped scan shown running",
        ).toBe(ACCOUNT_CHANGED);
    });

    const rereadRunsOutAfterFreshDetail = async (bugCheck: (a: View) => void) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            // A plain view shows its first read; its ladder waits on a timer.
            const a = c.view();
            void a.ask(false);
            await flush();
            expect(states(a.last()), "setup: A shows both scans running").toEqual([
                "running",
                "running",
            ]);

            // A fence end re-reads A. Another window signs in during its first try's fetch, and its
            // second try's fetch under that account is held.
            const firstTry = c.holdNextDetail();
            const fenceEnded = c.endFence();
            await flush();
            c.signInElsewhere("admin");
            const secondTry = c.holdNextDetail();
            firstTry(twoRuns("CI 2 old"));
            await flush();

            // The other window signs back in, and A's ladder re-read shows a fresh detail.
            c.signInElsewhere("reader");
            c.holdNextDetail()(twoRuns("CI 2 fresh"));
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            expect(names(a.last()), "setup: A shows the ladder's fresh detail").toEqual([
                "CI 1",
                "CI 2 fresh",
            ]);

            // The second try's fetch lands; its account check fails and the tries run out.
            secondTry(twoRuns("CI 2 admin"));
            await fenceEnded;
            await flush();
            expect(
                c.provider.getDetail,
                "setup: the re-read's two tries and the ladder each fetched",
            ).toHaveBeenCalledTimes(4);
            bugCheck(a);
        } finally {
            vi.useRealTimers();
        }
    };
    it("#473 item 2: a re-read that runs out of account tries does not cover a newer detail of the same view", () =>
        rereadRunsOutAfterFreshDetail((a) => {
            expect(
                a.last()?.error,
                "A is not left on the out-of-tries error after its fresh detail",
            ).toBeUndefined();
            expect(names(a.last()), "A keeps the fresh detail").toEqual(["CI 1", "CI 2 fresh"]);
        }));

    it("#473 item 2: a re-read that runs out of account tries tells a view that holds only older data", async () => {
        // The ladder's wait is faked and never advanced, so no other read reaches A.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const a = c.view();
            void a.ask(false);
            await flush();
            expect(a.last()?.error, "setup: A shows its first read").toBeUndefined();

            // The fence end's re-read: the account changes during each try's fetch.
            const firstTry = c.holdNextDetail();
            const fenceEnded = c.endFence();
            await flush();
            c.signInElsewhere("admin");
            const secondTry = c.holdNextDetail();
            firstTry(twoRuns("CI 2 old"));
            await flush();
            c.signInElsewhere("reader");
            secondTry(twoRuns("CI 2 admin"));
            await fenceEnded;
            await flush();
            expect(
                c.provider.getDetail,
                "setup: the first read and the re-read's two tries each fetched",
            ).toHaveBeenCalledTimes(3);
            expect(a.last()?.error, "A hears the account changed during its re-read").toBe(
                ACCOUNT_CHANGED,
            );
        } finally {
            vi.useRealTimers();
        }
    });

    // Codex's review of the #504 fix (af52badc) found these orders; each test replays one probe
    // of that review step for step. Every one ends on the same question: does A show a scan
    // running that the cache has stopped?

    /** One run with a scan, under another name, as a fresh fetch under admin returns it. */
    const oneRun = (): CommitCiDetailData => {
        const data = twoRuns("admin");
        return { ...data, scanCursors: data.scanCursors!.slice(0, 1) } as CommitCiDetailData;
    };

    /** Replaces the provider's account read; the returned original keeps working. */
    const wrapAccountKey = (wrap: (original: () => Promise<string>) => Promise<string>): void => {
        const provider = c.provider as unknown as {
            accountKey: (...args: unknown[]) => Promise<string>;
        };
        const original = provider.accountKey;
        provider.accountKey = (...args) => wrap(() => original(...args));
    };

    /** A fails a forced Refresh under reader; another window then signs in as admin, and the next fetch returns one admin run. */
    const failedRefreshThenAdmin = async (): Promise<View> => {
        const a = c.view();
        await c.openReader(() => true);
        await flush();
        c.failRefresh(true);
        await a.ask(true);
        await flush();
        c.failRefresh(false);
        expect(a.last()?.refreshError, "setup: A's Refresh failed").toBeDefined();
        c.signInElsewhere("admin");
        c.holdNextDetail()(oneRun());
        return a;
    };

    // Risk (a) of the #504 design: a scan's last page reaches an entry whose save is still being
    // confirmed, so it posts nothing. Before #521 the other read's close then retired run 2 from
    // what the failed Refresh was last shown, the ended run still running. Now A is still open, so
    // nothing is retired and no stale copy is posted; the confirm's fan-out carries run 1's end.
    it("#521 risk (a): a closed other read retires nothing from a failed Refresh still open during a held save confirmation", async () => {
        await c.openReader(() => true);
        await flush();
        const a = c.view();
        c.failRefresh(true);
        await a.ask(true);
        await flush();
        c.failRefresh(false);
        expect(states(a.last()), "setup 1: A's failed Refresh shows both scans running").toEqual([
            "running",
            "running",
        ]);

        // 1. Another forced read fetches the next entry, which carries both scans; its save
        // confirmation waits.
        let resume: (() => void) | undefined;
        wrapAccountKey(async (original) => {
            if (!resume && new Error().stack?.includes("confirmSaved")) {
                await new Promise<void>((done) => (resume = done));
            }
            return original();
        });
        let open = true;
        const other = c.refreshFor(() => open);
        await flush();
        expect(resume, "setup 2: the new entry's save confirmation waits").toBeDefined();

        // 2. Run 1's last page lands: its scan ends, and the confirming entry posts nothing.
        const postsBefore = a.post.mock.calls.length;
        c.pages[0]!.land({ failed: [] });
        await flush();
        expect(a.post.mock.calls.length, "setup 3: nothing is posted while confirming").toBe(
            postsBefore,
        );

        // 3. The other read closes; A is still open, so run 2's page retires nothing and its
        // scan goes on through A.
        open = false;
        const pagesBefore = c.pages.length;
        c.pages[1]!.land({
            failed: [],
            next: { runId: "2", runAttempt: 1, runName: "CI 2", url: "page-22" },
        });
        await flush();
        expect(
            a.post.mock.calls.length,
            "no retire posts a stale copy to A while the save confirms",
        ).toBe(postsBefore);
        expect(c.pages.length, "run 2's scan asks its next page through A").toBe(pagesBefore + 1);

        // 4. The save confirmation passes; its fan-out carries run 1's end, and run 2 still runs.
        resume!();
        await other;
        await flush();
        expect(states(a.last()), "the confirm's fan-out ends run 1 and keeps run 2").toEqual([
            "done",
            "running",
        ]);
    });

    /**
     * Lands or fails, as a request that timed out does, every scan page from `from` on, and any
     * page a settled one asks next, until none is left open.
     */
    const settlePages = async (from: number, settle: "land" | "fail") => {
        for (let next = from; next < c.pages.length; next += 1) {
            if (settle === "land") c.pages[next]!.land({ failed: [] });
            else c.pages[next]!.fail(new Error("timed out"));
            await flush();
            expect(c.pages.length, "a bounded number of pages is asked").toBeLessThan(20);
        }
    };

    /** The scans A shows running that the cache, read again under `account`, has stopped. */
    const stoppedButShownRunning = async (a: View, account: string) => {
        const { stopped, shownRunning } = await againstCache(a, account);
        expect(stopped.size, "setup: the cache has a stopped scan").toBeGreaterThan(0);
        return shownRunning;
    };

    /** The cache's stopped scans under `account`, and the ones of them A shows running. */
    // #519: the stop never reaches the view, so only the view's own re-reads can show it.
    const withLadderTimers = async (run: () => Promise<void>) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            await run();
        } finally {
            vi.useRealTimers();
        }
    };
    const runLadder = async () => {
        for (const delay of PENDING_CHECK_RETRY_DELAYS_MS) {
            vi.advanceTimersByTime(delay);
            await flush();
        }
    };
    const againstCache = async (a: View, account: string) => {
        c.signInElsewhere(account);
        const cached = await c.openReader(() => true);
        const stopped = new Set(
            cached?.runs
                .filter((run) => run.failedScan?.state === "stopped")
                .map((run) => run.id) ?? [],
        );
        const shownRunning =
            a
                .last()
                ?.runs?.filter((run) => run.failedScan?.state === "running" && stopped.has(run.id))
                .map((run) => run.name) ?? [];
        return { stopped, shownRunning };
    };

    // Codex finding 1 (probe p3c): a second Refresh's entry carries run 1's scan over from the
    // entry A shows, and that entry's account-changed errors are the only news of run 1's stop.
    const carriedScanStops = async (bugCheck: (a: View) => Promise<void>) => {
        await c.openReader(() => true);
        await flush();
        const a = c.view();
        c.failRefresh(true);
        await a.ask(true);
        await flush();
        c.failRefresh(false);
        expect(a.last()?.refreshError, "setup 1: A's Refresh failed").toBeDefined();

        // B's Refresh makes the next entry; its third account read waits.
        let resume: (() => void) | undefined;
        let reads = 0;
        wrapAccountKey(async (original) => {
            reads += 1;
            if (reads === 3) await new Promise<void>((done) => (resume = done));
            return original();
        });
        c.holdNextReads(2);
        c.holdNextDetail()(oneRun());
        const b = c.view();
        void b.ask(true);
        await flush();
        c.held[1]!();
        await flush();
        expect(resume, "setup 2: B's read waits on an account read").toBeDefined();
        c.holdNextReads(1);
        resume!();
        await flush();
        expect(states(a.last()), "setup 3: A shows run 2 displaced by the new entry").toEqual([
            "running",
            "stopped",
        ]);
        c.held[0]!();
        await flush();
        // Another window signs in; the new entry's updates fail their account checks.
        c.signInElsewhere("third");
        c.held[2]!();
        await flush();
        c.pages[0]!.land({ failed: [] });
        await flush();
        // #504: the third account's scan errors start re-reads, whose entry's scans ask pages 4
        // and 5 (or 2 and 3 of them, by the order the errors come in).
        expect(
            c.pages.map((page) => page.runId),
            "setup 4: run 1's scan asks its page again",
        ).toEqual(["1", "2", "1", "2", "1"]);
        c.pages[2]!.land({ failed: [] });
        await flush();
        // #504: the error is not shown; it starts a re-read, and the end comes from a re-read.
        expect(
            c.delivered.map((detail) => detail.error),
            "setup 5: the account-changed error reached B",
        ).toContain(ACCOUNT_CHANGED);
        await bugCheck(a);
    };
    it("#504 codex F1 setup: a scan carried into a newer entry stops", () =>
        carriedScanStops(async () => {}));
    // Red on af52badc: Codex found this order in its review of the #504 fix. #504: the end now
    // comes from the re-read the error starts under the third account, signed in at the end, and
    // that account's cache has no stopped scan, so A is checked against it as a whole.
    it("#504 codex F1: A does not show a carried scan running after the newer entry's account check stopped it", () =>
        carriedScanStops(async (a) => {
            const shown = states(a.last());
            c.signInElsewhere("third");
            const cached = await c.openReader(() => true);
            expect(a.last()?.error, "A ends on a re-read's detail, not the error").toBeUndefined();
            expect(shown, "A shows the scans as the signed-in account's cache holds them").toEqual(
                states(cached),
            );
        }));

    // Codex finding 2 (probe p1): an older error arrives after a newer one, and the newer entry's
    // held reply then arrives.
    const olderErrorAfterNewer = async (bugCheck: (a: View) => Promise<void>) => {
        const a = await failedRefreshThenAdmin();
        // A fence ends: reader's stop update and admin's re-read reply each wait on the merge rule.
        c.holdNextReads(2);
        const fenceEnded = c.endFence();
        await flush();
        expect(c.held, "setup 1: two merge-rule reads wait").toHaveLength(2);
        // Another window signs in as a third account; admin's only scan stops.
        c.signInElsewhere("third");
        c.pages[2]!.land({
            failed: [],
            next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
        });
        await flush();
        // #504: the error is not shown; it starts a re-read, and the end comes from a re-read.
        expect(
            c.delivered.map((detail) => detail.error),
            "setup 2: admin's scan error reached A",
        ).toContain(ACCOUNT_CHANGED);
        // Reader's older stop fails its account check too.
        c.held[0]!();
        await flush();
        expect(
            c.delivered.filter((detail) => detail.error === ACCOUNT_CHANGED),
            "setup 3: both errors reached A",
        ).toHaveLength(2);
        // The other window signs back in as admin, and admin's held reply arrives.
        c.signInElsewhere("admin");
        c.held[1]!();
        expect(await fenceEnded, "setup 4: the fence ended").toBe(true);
        await flush();
        await bugCheck(a);
    };
    it("#504 codex F2 setup: an older error arrives after a newer one", () =>
        olderErrorAfterNewer(async () => {}));
    // Red on af52badc: Codex found this order in its review of the #504 fix. #504: the end now
    // comes from re-reads: admin's scan error started one under the third account (pages 4 and
    // 5), and those pages, back under admin, start one under admin.
    const f2Settled = (settle: "land" | "fail") =>
        olderErrorAfterNewer(async (a) => {
            expect(
                c.pages.map((page) => page.runId),
                "setup 5: the third account's scans wait on pages 4 and 5",
            ).toEqual(["1", "2", "1", "1", "2"]);
            await settlePages(3, settle);
            expect(
                await stoppedButShownRunning(a, "admin"),
                "A does not show a scan running that the cache has stopped",
            ).toEqual([]);
        });
    it("#504 codex F2: A does not show admin's stopped scan running after an older error arrived after admin's", () =>
        f2Settled("land"));
    it("#504 codex F2: A does not show admin's stopped scan running when the other account's pages time out", () =>
        f2Settled("fail"));

    // Codex finding 3 (probe p4): A accepts another entry's data while admin's stale reply is
    // still on its way.
    const unrelatedDataBeforeStaleReply = async (bugCheck: (a: View) => Promise<void>) => {
        const a = await failedRefreshThenAdmin();
        // Admin's save confirmation waits.
        let resume: (() => void) | undefined;
        wrapAccountKey(async (original) => {
            if (!resume && new Error().stack?.includes("confirmSaved")) {
                await new Promise<void>((done) => (resume = done));
            }
            return original();
        });
        c.holdNextReads(2);
        const fenceEnded = c.endFence();
        await flush();
        c.held[0]!();
        await flush();
        // Another reader fetch under reader makes a fresh entry; its delivery to A waits.
        c.signInElsewhere("reader");
        c.holdNextDetail()({ ...twoRuns("fresh reader"), scanCursors: [] } as CommitCiDetailData);
        c.holdNextReads(2);
        const other = c.openReader(() => true);
        await flush();
        c.held[2]!();
        await other;
        await flush();
        // Admin's save resumes; its reply waits on the merge rule.
        c.signInElsewhere("admin");
        expect(resume, "setup 1: admin's save confirmation waits").toBeDefined();
        resume!();
        await flush();
        // Under reader again, admin's scan stops.
        c.signInElsewhere("reader");
        c.pages[2]!.land({ failed: [] });
        await flush();
        // #504: the error is not shown; it starts a re-read, and the end comes from a re-read.
        expect(
            c.delivered.map((detail) => detail.error),
            "setup 2: admin's scan error reached A",
        ).toContain(ACCOUNT_CHANGED);
        c.held[3]!();
        await flush();
        expect(names(a.last()), "setup 3: A shows the fresh reader data").toEqual([
            "CI 1",
            "fresh reader",
        ]);
        // Back as admin, admin's reply from before the stop arrives.
        c.signInElsewhere("admin");
        c.held[1]!();
        expect(await fenceEnded, "setup 4: the fence ended").toBe(true);
        await flush();
        await bugCheck(a);
    };
    it("#504 codex F3 setup: A accepts other data while a stale reply is on its way", () =>
        unrelatedDataBeforeStaleReply(async () => {}));
    // Red on af52badc: Codex found this order in its review of the #504 fix.
    it("#504 codex F3: A does not show admin's stopped scan running after accepting unrelated data", () =>
        unrelatedDataBeforeStaleReply(async (a) => {
            expect(
                await stoppedButShownRunning(a, "admin"),
                "A does not show a scan running that the cache has stopped",
            ).toEqual([]);
        }));

    // Codex finding 4 (probe p2b): another caller takes over admin's scan updates.
    const otherCallerTakesUpdates = (bugCheck: (a: View) => Promise<void>) =>
        withLadderTimers(async () => {
            const a = await failedRefreshThenAdmin();
            expect(await c.endFence(), "setup 1: the fence ended").toBe(true);
            await flush();
            expect(names(a.last()), "setup 2: A shows admin's detail").toEqual(["CI 1", "admin"]);
            const other: CommitCiDetail[] = [];
            await c.readFor(
                (detail) => other.push(detail),
                () => true,
            );
            c.signInElsewhere("third");
            c.pages[2]!.land({
                failed: [],
                next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
            });
            await flush();
            c.pages[3]!.land({ failed: [] });
            await flush();
            // Back under admin, A's own re-reads reach the entry whose stop never reached A.
            c.signInElsewhere("admin");
            await runLadder();
            await bugCheck(a);
        });
    it("#473 codex F4 setup: another caller takes over admin's scan updates", () =>
        otherCallerTakesUpdates(async (a) => {
            expect(
                (await againstCache(a, "admin")).stopped.size,
                "setup: the cache has a stopped scan",
            ).toBeGreaterThan(0);
        }));
    // Codex found this order in its review of the #504 fix (#519 F4).
    it("#473 codex F4: A does not show admin's stopped scan running when another caller holds its updates", () =>
        otherCallerTakesUpdates(async (a) => {
            expect(
                (await againstCache(a, "admin")).shownRunning,
                "A does not show a scan running that the cache has stopped",
            ).toEqual([]);
        }));

    // Codex finding 5 (probe p5): a provider reset while the scan's last update reads the merge rule.
    const providerResetHidesStop = (bugCheck: (a: View) => Promise<void>) =>
        withLadderTimers(async () => {
            await c.openReader(() => true);
            await flush();
            const a = c.view();
            c.failRefresh(true);
            await a.ask(true);
            await flush();
            c.failRefresh(false);
            c.pages[1]!.land({ failed: [] });
            await flush();
            expect(states(a.last()), "setup 1: A shows run 1 running and run 2 done").toEqual([
                "running",
                "done",
            ]);
            c.holdNextReads(1);
            c.signInElsewhere("admin");
            c.pages[0]!.land({ failed: [] });
            await flush();
            // Run 1's scan asks its page again under admin, and that page ends the scan.
            expect(
                c.pages.map((page) => page.runId),
                "setup 2: run 1's scan asks its page again",
            ).toEqual(["1", "2", "1"]);
            c.pages[2]!.land({ failed: [] });
            await flush();
            expect(c.held, "setup 3: run 1's last update waits on the merge rule").toHaveLength(1);
            c.resetProviders();
            c.held[0]!();
            await flush();
            // Back under reader, A's own re-reads reach the entry whose stop the reset hid.
            c.signInElsewhere("reader");
            await runLadder();
            await bugCheck(a);
        });
    it("#473 codex F5 setup: a provider reset while the last update reads the merge rule", () =>
        providerResetHidesStop(async (a) => {
            expect(
                (await againstCache(a, "reader")).stopped.size,
                "setup: the cache has a stopped scan",
            ).toBeGreaterThan(0);
        }));
    // Codex found this order in its review of the #504 fix (#519 F5).
    it("#473 codex F5: A does not show run 1 running after a provider reset hid its stop", () =>
        providerResetHidesStop(async (a) => {
            expect(
                (await againstCache(a, "reader")).shownRunning,
                "A does not show a scan running that the cache has stopped",
            ).toEqual([]);
        }));

    // #504 doorbell rule (owner's decision, 12 Dec): a scan's account-changed error is never shown;
    // it makes the view re-read, and only that re-read's own failure is shown.
    const scanErrorWhileReplyHeld = async (
        bugCheck: (a: View, reReadsAtError: number) => Promise<void>,
    ) => {
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            // 1. A's forced Refresh fails over the cached detail, both scans waiting on a page.
            await c.openReader(() => true);
            await flush();
            const a = c.view();
            c.failRefresh(true);
            await a.ask(true);
            await flush();
            c.failRefresh(false);
            expect(a.last()?.refreshError, "setup 1: A's Refresh failed").toBeDefined();
            expect(states(a.last()), "setup 1: A shows both scans running").toEqual([
                "running",
                "running",
            ]);

            // 2. A fence end re-reads A (P1). Its fetch makes a new entry whose scans wait on pages
            // 3 and 4. Both copies of that fetch wait on a merge-rule read: the update to A's
            // listed hooks first, then P1's reply, each still showing run 1 running.
            c.holdNextReads(2);
            const fenceEnded = c.endFence();
            await flush();
            expect(c.held, "setup 2: two merge-rule reads wait").toHaveLength(2);
            expect(
                c.pages.map((page) => page.runId),
                "setup 2: P1's fetch made a new entry whose scans wait on pages 3 and 4",
            ).toEqual(["1", "2", "1", "2"]);
            const p1 = reads.mock.results.at(-1)!.value as Promise<CommitCiDetail | undefined>;
            let p1Back = false;
            void p1.then(() => (p1Back = true));
            expect(p1Back, "setup 2: P1's reply is still on its way").toBe(false);

            // 3. A third account signs in elsewhere; run 1's page lands and its account check
            // stops the scan in the cache, then its update's account check fails.
            c.signInElsewhere("third");
            const firstTry = c.holdNextDetail();
            const readsBefore = reads.mock.calls.length;
            c.pages[2]!.land({
                failed: [],
                next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
            });
            await flush();
            expect(
                c.delivered.some((detail) => detail.error === ACCOUNT_CHANGED),
                "setup 3: run 1's account-changed error reached A",
            ).toBe(true);
            // Both copies of run 1's update failed their account check; the second came while the
            // first one's re-read was out.
            expect(
                c.delivered.filter((detail) => detail.error === ACCOUNT_CHANGED),
                "setup 3: both copies of run 1's update reached A as the error",
            ).toHaveLength(2);
            const reReadsAtError = reads.mock.calls.length - readsBefore;

            // 4. Any re-read that started runs out of account tries.
            c.signInElsewhere("fourth");
            const secondTry = c.holdNextDetail();
            firstTry(twoRuns());
            await flush();
            c.signInElsewhere("reader");
            secondTry(twoRuns());
            await flush();

            // 5. Back as reader, both copies from before the stop arrive.
            c.held[0]!();
            await flush();
            c.held[1]!();
            await fenceEnded;
            await flush();
            expect(
                states((await p1) ?? undefined)?.[0],
                "setup 5: P1's reply shows run 1 running",
            ).toBe("running");
            await bugCheck(a, reReadsAtError);
        } finally {
            reads.mockRestore();
        }
    };
    it("#504 doorbell setup: a scan's account-changed error arrives while a reply from before the stop is held", () =>
        scanErrorWhileReplyHeld(async () => {}));
    // Red on dc55c0fb: the rule E8's owner decision asks for.
    it("#504 doorbell: a scan's account-changed error starts a re-read, and a reply held from before the stop does not show the scan running", () =>
        scanErrorWhileReplyHeld(async (a, reReadsAtError) => {
            expect(
                await stoppedButShownRunning(a, "reader"),
                "A does not show a scan running that the cache has stopped",
            ).toEqual([]);
            expect(
                reReadsAtError,
                "one re-read starts after the scan's account-changed error; the second error queues one",
            ).toBe(1);
            // The queued re-read runs after the first one ran out of tries, back under reader.
            expect(
                states(a.last()),
                "A ends on reader's cached detail: run 1 stopped, run 2 still on its page",
            ).toEqual(["stopped", "running"]);
        }));

    // Mutation D2's witness: the error refuses every copy served before it, so a reply built
    // before the stop cannot show the scan running while the re-read is still out.
    it("#504 doorbell: no copy from before the stop is shown while the re-read is out", async () => {
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            await c.openReader(() => true);
            await flush();
            const a = c.view();
            c.failRefresh(true);
            await a.ask(true);
            await flush();
            c.failRefresh(false);
            // Every copy of the fence-end re-read waits on its merge-rule read (three reads).
            c.holdNextReads(3);
            void c.endFence();
            await flush();
            c.signInElsewhere("third");
            const firstTry = c.holdNextDetail();
            c.pages[2]!.land({
                failed: [],
                next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
            });
            await flush();
            const postsAtError = a.post.mock.calls.length;
            c.signInElsewhere("reader");
            for (const release of [...c.held]) release();
            await flush();
            const between = a.post.mock.calls
                .slice(postsAtError)
                .map(([m]) => (m.detail?.error ? "ERR" : states(m.detail)));
            expect(
                between,
                "no copy from before the stop is shown while the re-read is out",
            ).toEqual([]);
            firstTry(twoRuns());
            await flush();
        } finally {
            reads.mockRestore();
        }
    });

    // Mutation D5's witness: the rule's second shown failure, a re-read that comes back empty
    // while the view is still current (here a provider reset during the re-read's fetch).
    it("#504 doorbell: a re-read that comes back empty while the view is still current shows the scan's account-changed error", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            const a = c.view();
            void a.ask(false);
            await flush();
            expect(
                c.pages.map((page) => page.runId),
                "setup 1: both scans of A's read wait on a page",
            ).toEqual(["1", "2"]);

            // 2. Another window signs in; run 1's page fails its account check, and the re-read
            // its error starts waits on its fetch under admin.
            c.signInElsewhere("admin");
            const release = c.holdNextDetail();
            const readsBefore = reads.mock.calls.length;
            c.pages[0]!.land({
                failed: [],
                next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
            });
            await flush();
            expect(reads.mock.calls.length, "setup 2: the error started one re-read").toBe(
                readsBefore + 1,
            );

            // 3. The providers are reset while the re-read's fetch is out, so it comes back empty.
            c.resetProviders();
            release(twoRuns("CI 2 admin"));
            await flush();
            expect(
                await reads.mock.results[readsBefore]!.value,
                "setup 3: the re-read came back empty",
            ).toBeUndefined();
            expect(
                a.last()?.error,
                "A shows the account-changed error once its re-read comes back empty",
            ).toBe(ACCOUNT_CHANGED);
        } finally {
            reads.mockRestore();
            vi.useRealTimers();
        }
    });

    // cubic review: an empty re-read does not cover a copy served after the error and shown
    // while that re-read was out.
    it("#504 doorbell: a re-read that comes back empty does not replace a newer copy shown while it was out", async () => {
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            const a = c.view();
            void a.ask(false);
            await flush();
            c.signInElsewhere("admin");
            const release = c.holdNextDetail();
            const readsBefore = reads.mock.calls.length;
            c.pages[0]!.land({
                failed: [],
                next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
            });
            await flush();
            expect(reads.mock.calls.length, "setup 1: the error started one re-read").toBe(
                readsBefore + 1,
            );

            // A fence re-read under another account shows a copy served after the error.
            c.signInElsewhere("third");
            await c.endFence();
            await flush();
            const newer = a.last();
            expect(newer?.error, "setup 2: A shows the fence re-read's copy").toBeUndefined();

            c.resetProviders();
            release(twoRuns("CI 2 admin"));
            await flush();
            expect(
                await reads.mock.results[readsBefore]!.value,
                "setup 3: the doorbell re-read came back empty",
            ).toBeUndefined();
            expect(
                a.last()?.error,
                "the empty re-read does not cover the newer copy with the error",
            ).toBeUndefined();
        } finally {
            reads.mockRestore();
        }
    });

    // Codex review of the doorbell build, P1: a re-read that rejects keeps the one queued
    // behind it, so the second error's re-read still runs.
    it("#504 doorbell: a re-read that rejects does not drop the re-read queued behind it", async () => {
        const a = c.view();
        await c.openReader(() => true);
        await flush();
        c.failRefresh(true);
        await a.ask(true);
        c.failRefresh(false);
        expect(a.last()?.refreshError, "setup 1: A's Refresh failed").toBeDefined();
        // Admin's entry is cached, with no scans.
        c.signInElsewhere("admin");
        c.holdNextDetail()({ ...twoRuns("admin"), scanCursors: [] } as CommitCiDetailData);
        expect(names(await c.openReader(() => true)), "setup 2: admin's entry is cached").toEqual([
            "CI 1",
            "admin",
        ]);
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            // The first re-read's account read waits, then rejects.
            const gate = deferred<void>();
            let rejected = false;
            wrapAccountKey(async (original) => {
                if (!rejected && reads.mock.calls.length === 1) {
                    rejected = true;
                    await gate.promise;
                    throw new Error("account read failed");
                }
                return original();
            });
            // Reader's two scans each end with an account-changed error: the first starts a
            // re-read, the second queues one.
            await settlePages(0, "land");
            expect(rejected, "setup 3: the first re-read's account read waits").toBe(true);
            expect(
                c.delivered.filter((detail) => detail.error === ACCOUNT_CHANGED),
                "setup 3: both scan errors reached A",
            ).toHaveLength(2);
            expect(reads, "setup 3: one re-read is out").toHaveBeenCalledTimes(1);
            gate.resolve();
            await flush();
            expect(reads, "the queued re-read runs after the first rejects").toHaveBeenCalledTimes(
                2,
            );
            expect(
                a.last()?.error,
                "A ends on admin's cached detail, not the error",
            ).toBeUndefined();
            expect(names(a.last()), "A shows admin's cached detail").toEqual(["CI 1", "admin"]);
        } finally {
            reads.mockRestore();
        }
    });

    // Fable R1 F-a of #504: a ladder reply waits on its merge-rule read while an old scan's error
    // rings and the doorbell's re-read fails. The ladder's reply is no newer than that error, so
    // it rings one fresh read, and that read's data replaces the error the failed re-read left.
    const ladderReplyAfterFailedReread = async (
        bugCheck: (a: View, readsAfterReply: number) => void,
        closeFirst = false,
    ) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            const a = c.view();
            void a.ask(false);
            await flush();
            expect(
                c.pages.map((page) => page.runId),
                "setup 1: both scans wait on a page",
            ).toEqual(["1", "2"]);
            c.signInElsewhere("admin");
            c.holdNextDetail()({ ...twoRuns("admin"), scanCursors: [] } as CommitCiDetailData);
            c.holdNextReads(1);
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            expect(c.held, "setup 2: the ladder re-read waits on its merge-rule read").toHaveLength(
                1,
            );
            const readsBefore = reads.mock.calls.length;
            let rejected = false;
            wrapAccountKey(async (original) => {
                if (!rejected && reads.mock.calls.length === readsBefore + 1) {
                    rejected = true;
                    throw new Error("account read failed");
                }
                return original();
            });
            c.pages[0]!.land({
                failed: [],
                next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
            });
            await flush();
            expect(rejected, "setup 3: the doorbell re-read's account read rejected").toBe(true);
            expect(a.last()?.error, "setup 3: A shows the error its failed re-read left").toBe(
                ACCOUNT_CHANGED,
            );
            if (closeFirst) {
                c.loops[0]!.dispose();
                await flush();
            }
            const readsBeforeReply = reads.mock.calls.length;
            c.held[0]!();
            await flush();
            for (const delay of PENDING_CHECK_RETRY_DELAYS_MS) {
                vi.advanceTimersByTime(delay);
                await flush();
            }
            bugCheck(a, reads.mock.calls.length - readsBeforeReply);
        } finally {
            reads.mockRestore();
            vi.useRealTimers();
        }
    };
    it("#504 F-a: a ladder reply that returns after a failed doorbell re-read rings one fresh read, which replaces the account-changed error", () =>
        ladderReplyAfterFailedReread((a, readsAfterReply) => {
            expect(readsAfterReply, "the ladder's reply rings one fresh read").toBe(1);
            expect(
                a.last()?.error,
                "A ends on the fresh read, not the account-changed error",
            ).toBeUndefined();
            expect(names(a.last()), "A shows admin's detail").toEqual(["CI 1", "admin"]);
        }));
    it("#504 F-a: a view closed before its ladder reply returns starts no fresh read", () =>
        ladderReplyAfterFailedReread((a, readsAfterReply) => {
            expect(readsAfterReply, "the closed view starts no read").toBe(0);
            expect(a.last()?.error, "the closed view still shows the error").toBe(ACCOUNT_CHANGED);
        }, true));

    // Codex review of F-a, finding 2: the doorbell's own re-read waits on its merge-rule read
    // while the ladder runs out of account tries and shows its error with the same mark. The
    // doorbell's reply is no newer than that mark, so it rings one fresh read, which replaces
    // the error.
    const doorbellReplyAfterLadderError = async (
        adminScans: CommitCiDetailData["scanCursors"],
        bugCheck: (a: View, readsAfterReply: number) => void,
    ) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            const a = c.view();
            const one = twoRuns("reader");
            c.holdNextDetail()({ ...one, scanCursors: one.scanCursors!.slice(0, 1) });
            void a.ask(false);
            await flush();
            c.signInElsewhere("admin");
            c.holdNextDetail()({
                ...twoRuns("admin"),
                scanCursors: adminScans,
            } as CommitCiDetailData);
            c.holdNextReads(2);
            c.pages[0]!.land({ failed: [] });
            await flush();
            c.held[0]!();
            await flush();
            c.signInElsewhere("third");
            const third = c.holdNextDetail();
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            c.signInElsewhere("fourth");
            const fourth = c.holdNextDetail();
            third(twoRuns());
            await flush();
            c.signInElsewhere("admin");
            fourth(twoRuns());
            await flush();
            expect(a.last()?.error, "setup 1: A shows the ladder's out-of-tries error").toBe(
                ACCOUNT_CHANGED,
            );
            expect(
                c.held,
                "setup 2: the doorbell's reply waits on its merge-rule read",
            ).toHaveLength(2);
            const readsBefore = reads.mock.calls.length;
            c.held[1]!();
            await flush();
            bugCheck(a, reads.mock.calls.length - readsBefore);
        } finally {
            reads.mockRestore();
            vi.useRealTimers();
        }
    };
    it("#504 F-a: a doorbell re-read's reply that returns after the ladder's out-of-tries error rings one fresh read, which replaces it", () =>
        doorbellReplyAfterLadderError([], (a, readsAfterReply) => {
            expect(readsAfterReply, "the doorbell's reply rings one fresh read").toBe(1);
            expect(
                a.last()?.error,
                "A ends on the fresh read, not the account-changed error",
            ).toBeUndefined();
            expect(names(a.last()), "A shows admin's detail").toEqual(["CI 1", "admin"]);
        }));
    it("#504 F-a: a doorbell reply with a scan running and the error's own mark rings exactly one fresh read", () =>
        doorbellReplyAfterLadderError(
            [{ runId: "1", runAttempt: 1, runName: "CI 1", url: "admin-11" }],
            (a, readsAfterReply) => {
                expect(states(a.last()), "A shows admin's scan running").toEqual([
                    "running",
                    undefined,
                ]);
                expect(readsAfterReply, "the doorbell's reply rings exactly one fresh read").toBe(
                    1,
                );
            },
        ));

    // Codex review of F-a, finding 1: a failed Refresh's reply, built while reader's scan still
    // ran, waits on its merge-rule read while that scan stops and the doorbell's re-read runs out
    // of tries. The reply is current for reader, so it replaces the error, but its scan may have
    // stopped since it was built, and a failed Refresh starts no ladder to find out.
    const failedRefreshWithheld = async (bugCheck: (a: View) => Promise<void>) => {
        const a = c.view();
        const one = twoRuns("reader");
        c.holdNextDetail()({ ...one, scanCursors: one.scanCursors!.slice(0, 1) });
        await c.openReader(() => true);
        await flush();
        c.holdNextReads(1);
        c.failRefresh(true);
        const refresh = a.ask(true);
        await flush();
        c.failRefresh(false);
        expect(c.held, "setup 1: the Refresh's reply waits on its merge-rule read").toHaveLength(1);
        c.pages[0]!.fail(new Error("timed out"));
        await flush();
        c.signInElsewhere("third");
        const third = c.holdNextDetail();
        c.pages[1]!.land({ failed: [] });
        await flush();
        c.signInElsewhere("fourth");
        const fourth = c.holdNextDetail();
        third(twoRuns());
        await flush();
        c.signInElsewhere("reader");
        fourth(twoRuns());
        await flush();
        expect(a.last()?.error, "setup 2: A shows the doorbell's out-of-tries error").toBe(
            ACCOUNT_CHANGED,
        );
        c.held[0]!();
        await refresh;
        await flush();
        expect(a.last()?.refreshError, "setup 3: A's Refresh failed").toBeDefined();
        await bugCheck(a);
    };
    it("#504 F-a: a failed Refresh's reply built before its scan stopped is not left showing that scan running", () =>
        failedRefreshWithheld(async (a) => {
            const cached = await c.openReader(() => true);
            expect(states(cached), "setup 4: the cache has reader's scan stopped").toEqual([
                "stopped",
                undefined,
            ]);
            expect(states(a.last()), "A shows reader's scan as the cache holds it").toEqual([
                "stopped",
                undefined,
            ]);
        }));
    // CodeRabbit 4909971362: a failed Refresh whose reply is withheld behind the account-changed
    // error keeps HEAD's annotations, as it does when its reply is shown with its refreshError.
    it("#504 F-a: a failed Refresh whose reply is withheld does not read HEAD's annotations again", async () => {
        const refresh = vi.fn(async () => {});
        c.useAnnotations({
            viewFor: () => undefined,
            onDidChange: () => ({ dispose: () => {} }),
            open: async () => {},
            refresh,
        });
        await failedRefreshWithheld(async () => {
            expect(refresh, "HEAD's annotations are not read again").not.toHaveBeenCalled();
        });
    });

    // Each post to `a` in order: "ERR" for the account-changed error, "null" for an empty post,
    // else its run names and scan states.
    const timeline = (a: View): string[] =>
        a.post.mock.calls.map((call) => {
            const d = call[0]?.detail as CommitCiDetail | null | undefined;
            if (!d) return "null";
            if (d.error !== undefined) return "ERR";
            return `${names(d)?.join("/")}:${states(d)?.join(",")}`;
        });
    // The ladder's second rung runs out of account tries: third, then fourth, then admin.
    const ladderOutOfTries = async (delay: number): Promise<void> => {
        c.signInElsewhere("third");
        const third = c.holdNextDetail();
        vi.advanceTimersByTime(delay);
        await flush();
        c.signInElsewhere("fourth");
        const fourth = c.holdNextDetail();
        third(twoRuns());
        await flush();
        c.signInElsewhere("admin");
        fourth(twoRuns());
        await flush();
    };

    // Codex pass 2 on #520, REQ1: the doorbell's admin reply waits on its merge-rule read while
    // another view's forced Refresh replaces the entry, A is shown that newer entry, and the
    // ladder then runs out of tries. The doorbell's reply is older than what A was shown.
    it("#504 REQ1: a doorbell reply older than the error does not bring back data A has seen replaced", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const a = c.view();
            const one = twoRuns("reader");
            c.holdNextDetail()({ ...one, scanCursors: one.scanCursors!.slice(0, 1) });
            void a.ask(false);
            await flush();
            c.signInElsewhere("admin");
            c.holdNextDetail()({ ...twoRuns("admin"), scanCursors: [] } as CommitCiDetailData);
            c.holdNextReads(2);
            c.pages[0]!.land({ failed: [] });
            await flush();
            c.held[0]!();
            await flush();
            expect(
                c.held,
                "setup 1: the doorbell's reply waits on its merge-rule read",
            ).toHaveLength(2);
            c.holdNextDetail()({
                ...twoRuns("admin newer"),
                scanCursors: [{ runId: "1", runAttempt: 1, runName: "CI 1", url: "newer-11" }],
            } as CommitCiDetailData);
            void c.view().ask(true);
            await flush();
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            expect(names(a.last()), "setup 2: A shows the other view's newer entry").toEqual([
                "CI 1",
                "admin newer",
            ]);
            await ladderOutOfTries(PENDING_CHECK_RETRY_DELAYS_MS[1]);
            expect(a.last()?.error, "setup 3: A shows the ladder's out-of-tries error").toBe(
                ACCOUNT_CHANGED,
            );
            c.held[1]!();
            await flush();
            expect(
                timeline(a).filter((post) => post.startsWith("CI 1/admin:")),
                "A never goes back to the doorbell's older reply",
            ).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    // Codex pass 2 on #520, REQ2: a reply older than a shown error rings a fresh read, and that
    // read's account read rejects. With no error rung before, nothing may blank the view.
    it("#504 REQ2: a fresh read that rejects after a withheld fence reply does not blank the view", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            const a = c.view();
            void a.ask(false);
            await flush();
            c.holdNextReads(1);
            const fenceEnded = c.endFence();
            await flush();
            expect(
                c.held,
                "setup 1: the fence re-read's reply waits on its merge-rule read",
            ).toHaveLength(1);
            await c.readFor(
                () => {},
                () => true,
            );
            await flush();
            c.signInElsewhere("admin");
            const firstTry = c.holdNextDetail();
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            c.signInElsewhere("third");
            const secondTry = c.holdNextDetail();
            firstTry(twoRuns());
            await flush();
            c.signInElsewhere("reader");
            secondTry(twoRuns());
            await flush();
            expect(a.last()?.error, "setup 2: A shows the out-of-tries error").toBe(
                ACCOUNT_CHANGED,
            );
            const readsBefore = reads.mock.calls.length;
            let rejected = false;
            wrapAccountKey(async (original) => {
                if (!rejected && reads.mock.calls.length === readsBefore + 1) {
                    rejected = true;
                    throw new Error("account read failed");
                }
                return original();
            });
            c.held[0]!();
            await fenceEnded;
            await flush();
            expect(rejected, "setup 3: the fresh read's account read rejected").toBe(true);
            expect(timeline(a), "A is never posted an empty detail").not.toContain("null");
        } finally {
            reads.mockRestore();
            vi.useRealTimers();
        }
    });

    // Codex pass 2 on #520, REQ2 and CodeRabbit 4906529880: a withheld reply's fresh read rejects
    // after another read moved the error's mark past that reply.
    const freshReadRejects = async (
        bugCheck: (a: View, errorShown: unknown, postsBefore: number) => void,
    ) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            const a = c.view();
            const one = twoRuns("reader");
            c.holdNextDetail()({ ...one, scanCursors: one.scanCursors!.slice(0, 1) });
            void a.ask(false);
            await flush();
            c.signInElsewhere("admin");
            c.holdNextDetail()({
                ...twoRuns("admin"),
                scanCursors: [{ runId: "1", runAttempt: 1, runName: "CI 1", url: "admin-11" }],
            } as CommitCiDetailData);
            c.holdNextReads(2);
            c.pages[0]!.land({ failed: [] });
            await flush();
            c.held[0]!();
            await flush();
            await c.readFor(
                () => {},
                () => true,
            );
            await flush();
            await ladderOutOfTries(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            const errorShown = a.last();
            expect(errorShown?.error, "setup: A shows the ladder's out-of-tries error").toBe(
                ACCOUNT_CHANGED,
            );
            const readsBefore = reads.mock.calls.length;
            const postsBefore = a.post.mock.calls.length;
            wrapAccountKey(async (original) => {
                if (reads.mock.calls.length === readsBefore + 1) {
                    throw new Error("account read failed");
                }
                return original();
            });
            c.held[1]!();
            await flush();
            expect(reads.mock.calls.length, "setup: one fresh read started").toBe(readsBefore + 1);
            bugCheck(a, errorShown, postsBefore);
        } finally {
            reads.mockRestore();
            vi.useRealTimers();
        }
    };
    // Owner rule (14 Dec 2026): a failed fresh read keeps the error A showed, not the withheld
    // reply's data and not a blank view.
    it("#504 REQ2: a fresh read that rejects shows again the error A showed, not an older one", () =>
        freshReadRejects((a, errorShown, postsBefore) => {
            expect(a.post.mock.calls.length, "the rejected fresh read posts once").toBe(
                postsBefore + 1,
            );
            expect(a.last(), "A shows the same error again").toEqual(errorShown);
        }));

    // CodeRabbit 4906529883: a ladder reply lands while an error is shown and a re-read is out;
    // that re-read then fails. The reply is withheld, so no error is posted over data.
    it("#504 CodeRabbit 4906529883: a reply landing while an error shows and a re-read is out is withheld, so that re-read's failure posts no error over data", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            let rejectNext = false;
            wrapAccountKey(async (original) => {
                if (rejectNext) {
                    rejectNext = false;
                    throw new Error("account read failed");
                }
                return original();
            });
            const a = c.view();
            void a.ask(false);
            await flush();
            c.holdNextReads(1);
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            expect(c.held, "setup 1: the ladder's reply waits on its merge-rule read").toHaveLength(
                1,
            );
            const landed = new Set<number>();
            // Under admin a page first asks for itself again; the second answer stops the scan.
            const stop = async (runId: string): Promise<void> => {
                for (let k = 0; k < 2; k += 1) {
                    const i = c.pages.findIndex((p, j) => p.runId === runId && !landed.has(j));
                    if (i < 0) return;
                    landed.add(i);
                    c.pages[i]!.land({ failed: [] });
                    await flush();
                }
            };
            c.signInElsewhere("admin");
            const release1 = c.holdNextDetail();
            await stop("1");
            rejectNext = true;
            release1(twoRuns("admin"));
            await flush();
            expect(a.last()?.error, "setup 2: A shows the error after re-read 1 failed").toBe(
                ACCOUNT_CHANGED,
            );
            const release2 = c.holdNextDetail();
            await stop("2");
            c.signInElsewhere("reader");
            c.held[0]!();
            await flush();
            expect(a.last()?.error, "the ladder's reply is withheld while the error shows").toBe(
                ACCOUNT_CHANGED,
            );
            rejectNext = true;
            release2(twoRuns("admin"));
            await flush();
            const posts = timeline(a);
            const firstError = posts.indexOf("ERR");
            const shownAgain = posts.findIndex((p, i) => i > firstError && p !== "ERR");
            expect(
                posts.slice(shownAgain),
                "no error is posted over data shown after the first error",
            ).not.toContain("ERR");
            expect(posts.at(-1), "A ends on reader's fresh read, its scans stopped").toBe(
                "CI 1/CI 2:stopped,stopped",
            );
        } finally {
            vi.useRealTimers();
        }
    });

    // Codex review of the doorbell build, P2: a view closed while its re-read's fetch is out
    // starts no more scan pages from that re-read.
    const closedDuringReread = async (pagesCheck?: () => void) => {
        const a = c.view();
        void a.ask(false);
        await flush();
        c.pages[1]!.land({ failed: [] });
        await flush();
        c.signInElsewhere("admin");
        const release = c.holdNextDetail();
        c.pages[0]!.land({ failed: [] });
        await flush();
        expect(
            c.provider.getDetail,
            "setup: the error's re-read fetches under admin",
        ).toHaveBeenCalledTimes(2);
        const posts = a.post.mock.calls.length;
        c.loops[0]!.dispose();
        await flush();
        release(twoRuns("admin"));
        await flush();
        await settlePages(2, "land");
        expect(a.post.mock.calls.length, "the closed view is posted nothing").toBe(posts);
        pagesCheck?.();
    };
    it("#504 doorbell: a view closed while its re-read is out is posted nothing", () =>
        closedDuringReread());
    it("#521 doorbell: a view closed while its re-read is out starts no scan pages from it", () =>
        closedDuringReread(() =>
            expect(
                c.pages.slice(2).map((page) => page.runId),
                "the closed view's re-read starts no scan pages",
            ).toEqual([]),
        ));

    // Codex review of the doorbell build, P7: a view closed while its re-read's reply is posted
    // does not start the re-read queued behind it.
    it("#504 doorbell: a view closed during a re-read's post does not start the queued re-read", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        c.signInElsewhere("admin");
        const release = c.holdNextDetail();
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            await settlePages(0, "land");
            expect(
                c.delivered.filter((detail) => detail.error === ACCOUNT_CHANGED),
                "setup: both scan errors reached A, so a re-read is out and one is queued",
            ).toHaveLength(2);
            a.post.mockImplementationOnce(() => {
                c.loops[0]!.dispose();
                c.signInElsewhere("third");
            });
            release({ ...twoRuns("admin"), scanCursors: [] } as CommitCiDetailData);
            await flush();
            expect(
                reads,
                "the queued re-read does not start after the view closed",
            ).toHaveBeenCalledTimes(1);
        } finally {
            reads.mockRestore();
        }
    });

    // Codex review of the doorbell build, P3: a view closed before a late scan error starts no
    // re-read for it.
    it("#504 doorbell: a view closed before a scan's account-changed error starts no re-read", async () => {
        // A forced Refresh: since #527 its read carries the view's isCurrent, so its hooks go stale
        // with the view and hear nothing of the scan; before, they still heard it.
        const a = c.view();
        void a.ask(true);
        await flush();
        c.signInElsewhere("admin");
        c.loops[0]!.dispose();
        await flush();
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            const posts = a.post.mock.calls.length;
            await settlePages(0, "land");
            expect(
                c.delivered.some((detail) => detail.error === ACCOUNT_CHANGED),
                "#527: the scan's error reaches none of the closed view's hooks",
            ).toBe(false);
            expect(a.post.mock.calls.length, "the closed view is posted nothing").toBe(posts);
            expect(reads, "no re-read starts for a closed view").not.toHaveBeenCalled();
        } finally {
            reads.mockRestore();
        }
    });

    // Codex review of the doorbell build, P4: a view closed while its re-read is out, with one
    // queued, is posted nothing and starts no queued re-read.
    it("#504 doorbell: a view closed while a re-read is out and one is queued is posted nothing", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        c.signInElsewhere("admin");
        const release = c.holdNextDetail();
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            await settlePages(0, "land");
            expect(
                c.delivered.filter((detail) => detail.error === ACCOUNT_CHANGED),
                "setup: both scan errors reached A",
            ).toHaveLength(2);
            const posts = a.post.mock.calls.length;
            c.loops[0]!.dispose();
            await flush();
            release({ ...twoRuns("admin"), scanCursors: [] } as CommitCiDetailData);
            await flush();
            expect(a.post.mock.calls.length, "the closed view is posted nothing").toBe(posts);
            expect(reads, "the queued re-read does not start").toHaveBeenCalledTimes(1);
        } finally {
            reads.mockRestore();
        }
    });

    // Codex review of the doorbell build, P8, reversed by #504 F-a: a fence reply built before a
    // shown out-of-tries error is no newer than it, so once it ends it rings one fresh read, whose
    // data replaces the error.
    it("#504 F-a: a fence reply built before a shown out-of-tries error rings one fresh read once it ends, which replaces the error", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            const a = c.view();
            void a.ask(false);
            await flush();
            c.holdNextReads(1);
            const fenceEnded = c.endFence();
            await flush();
            expect(
                c.held,
                "setup 1: the fence re-read's reply waits on its merge-rule read",
            ).toHaveLength(1);
            // The ladder's re-read runs out of account tries.
            c.signInElsewhere("admin");
            const firstTry = c.holdNextDetail();
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            c.signInElsewhere("third");
            const secondTry = c.holdNextDetail();
            firstTry(twoRuns());
            await flush();
            c.signInElsewhere("reader");
            secondTry(twoRuns());
            await flush();
            expect(a.last()?.error, "setup 2: A shows the out-of-tries error").toBe(
                ACCOUNT_CHANGED,
            );
            const readsBefore = reads.mock.calls.length;
            c.held[0]!();
            await fenceEnded;
            await flush();
            expect(reads.mock.calls.length, "the fence reply rings one fresh read").toBe(
                readsBefore + 1,
            );
            expect(a.last()?.error, "the fresh read replaces the error").toBeUndefined();
            expect(names(a.last()), "A shows the fresh read's runs").toEqual(["CI 1", "CI 2"]);
        } finally {
            reads.mockRestore();
            vi.useRealTimers();
        }
    });

    // Codex review of the doorbell build, P9: a caller that joined another's fetch which then
    // stopped keeps the snapshot count from when it began through its own retries.
    it("#504: a joined read whose fetch stopped keeps its first mark when it runs out of tries", async () => {
        const provider = c.provider as unknown as {
            capabilities: object;
            getUsualDuration?: () => Promise<number>;
            getDetail: ReturnType<typeof vi.fn>;
        };
        provider.capabilities = { ...provider.capabilities, usualDuration: true };
        provider.getUsualDuration = vi.fn(async () => 0);
        let open = true;
        const release = c.holdNextDetail();
        const owner = c.openReader(() => open);
        await flush();
        const mark = snapshotsSoFar();
        const joined = c.openReader(() => true);
        await flush();
        expect(
            provider.getDetail,
            "setup 1: the second read joined the first's fetch",
        ).toHaveBeenCalledTimes(1);
        // Another harness serves copies meanwhile, so the snapshot count moves past the mark.
        const other = setup();
        other.holdNextDetail()({ ...twoRuns(), scanCursors: [] } as CommitCiDetailData);
        await other.openReader(() => true);
        await flush();
        other.fences.dispose();
        expect(snapshotsSoFar(), "setup 2: copies were served after the mark").toBeGreaterThan(
            mark,
        );
        // The fetch's owner closes, so the joined read starts its own, which runs out of tries.
        open = false;
        const firstTry = c.holdNextDetail();
        const data = twoRuns();
        release({
            ...data,
            runs: data.runs.map((run) => ({ ...run, state: "running" })),
        } as CommitCiDetailData);
        await flush();
        expect(await owner, "setup 3: the closed owner brings nothing back").toBeUndefined();
        c.signInElsewhere("admin");
        const secondTry = c.holdNextDetail();
        firstTry(twoRuns());
        await flush();
        c.signInElsewhere("reader");
        secondTry(twoRuns());
        await flush();
        const answer = await joined;
        expect(answer?.error, "setup 4: the joined read ran out of tries").toBe(ACCOUNT_CHANGED);
        expect(
            standInOf(answer!)?.snapshot,
            "the joined read keeps the mark from when it began",
        ).toBe(mark);
    });

    // E8 review round of #520 (C1, C3, C4).
    it("#504 E8 C1: an out-of-tries ladder re-read dropped for newer data reads again instead of leaving A on the old account's rows", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            const a = c.view();
            void a.ask(false);
            await flush();
            c.holdNextReads(1);
            const readsBefore = reads.mock.calls.length;
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            expect(c.held, "setup 2: the ladder re-read waits on its merge-rule read").toHaveLength(
                1,
            );
            c.pages[0]!.land({ failed: [] });
            c.pages[1]!.land({ failed: [] });
            await flush();
            expect(states(a.last()), "setup 3: A shows both scans ended").toEqual(["done", "done"]);
            await c.invalidate();
            const firstTry = c.holdNextDetail();
            c.held[0]!();
            await flush();
            c.signInElsewhere("admin");
            const secondTry = c.holdNextDetail();
            firstTry(twoRuns("CI 2 old"));
            await flush();
            c.signInElsewhere("third");
            c.holdNextDetail()(twoRuns("third"));
            secondTry(twoRuns("CI 2 admin"));
            await flush();
            const reply = (await reads.mock.results[readsBefore]!.value) as
                CommitCiDetail | undefined;
            expect(reply?.error, "setup 4: the ladder re-read ran out of tries").toBe(
                ACCOUNT_CHANGED,
            );
            for (const delay of PENDING_CHECK_RETRY_DELAYS_MS) {
                vi.advanceTimersByTime(delay);
                await flush();
            }
            expect(
                { error: a.last()?.error, names: names(a.last()) },
                "A reads again and shows third's entry instead of staying on reader's rows",
            ).toEqual({ error: undefined, names: ["CI 1", "third"] });
        } finally {
            reads.mockRestore();
            vi.useRealTimers();
        }
    });

    // Lands one page with a next cursor for each scan from `from`, the way a scan asks its next.
    const landWithNext = (from: number, to?: number) => {
        for (const page of c.pages.slice(from, to)) {
            page.land({
                failed: [],
                next: {
                    runId: page.runId,
                    runAttempt: 1,
                    runName: `CI ${page.runId}`,
                    url: `page-${page.runId}9`,
                },
            });
        }
    };
    // A plain view rings and its re-read shows admin's entry; then it closes, before or after a
    // ladder tick, and admin's pages land. `checkStop` adds the stop check (#521).
    const c3 = async (ladderTick: boolean, checkStop = false) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const a = c.view();
            void a.ask(false);
            await flush();
            c.signInElsewhere("admin");
            c.pages[0]!.land({ failed: [] });
            await flush();
            expect(c.pages.length, "setup 1: the re-read's entry started its own scan pages").toBe(
                4,
            );
            expect(a.last()?.error, "setup 1: A shows the re-read's entry").toBeUndefined();
            if (ladderTick) {
                vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
                await flush();
            }
            c.loops[0]!.dispose();
            await flush();
            const before = c.pages.length;
            landWithNext(2);
            await flush();
            if (checkStop) {
                expect(
                    c.pages.length,
                    "a closed view's re-read entry asks no more scan pages",
                ).toBe(before);
            }
        } finally {
            vi.useRealTimers();
        }
    };
    it("#504 E8 C3 control setup: a plain view's re-read shows admin's entry, then it closes", () =>
        c3(false));
    it("#504 E8 C3 setup: a plain view's re-read shows admin's entry, a ladder tick, then it closes", () =>
        c3(true));
    it("#521 E8 C3 control: closed before any ladder tick, the re-read's scan stops", () =>
        c3(false, true));
    it("#521 E8 C3: closed after a ladder tick took the re-read's scan hooks, the scan stops", () =>
        c3(true, true));

    // A plain view is posted its first read and closes, before or after a ladder tick, and its
    // scan's pages land. `checkStop` adds the stop check (#521).
    const closedPlainView = async (ladderTick: boolean, checkStop = false) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const a = c.view();
            void a.ask(false);
            await flush();
            expect(a.post, "setup: A was posted its first read").toHaveBeenCalled();
            if (ladderTick) {
                vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
                await flush();
            }
            c.loops[0]!.dispose();
            await flush();
            const before = c.pages.length;
            expect(before, "setup: the scan waits on two pages").toBeGreaterThanOrEqual(2);
            landWithNext(0, 2);
            await flush();
            if (checkStop) {
                expect(c.pages.length, "a closed view's scan asks no more pages").toBe(before);
            }
        } finally {
            vi.useRealTimers();
        }
    };
    it("#504 E8 C3 base setup: a plain view is posted its first read, a ladder tick, then it closes", () =>
        closedPlainView(true));
    it("#504 E8 C3 first read setup: a plain view is posted its first read, then it closes", () =>
        closedPlainView(false));
    it("#521 E8 C3 base (main-runnable): a closed plain view's scan asks no more pages after a ladder tick", () =>
        closedPlainView(true, true));
    it("#521 E8 C3 first read: a plain view closed before its ladder ticks asks no more scan pages", () =>
        closedPlainView(false, true));

    // A failed-Refresh view that a scan error's re-read showed admin's entry, both scans running.
    // Admin's pages get their own urls, and reader's pages all settle before admin's scan ends,
    // so no later re-read can be what ends it.
    const followsRereadScan = (otherReaderTakesHooks: boolean, bugCheck?: (a: View) => void) =>
        withLadderTimers(() => followsRereadScanRun(otherReaderTakesHooks, bugCheck));
    const followsRereadScanRun = async (
        otherReaderTakesHooks: boolean,
        bugCheck?: (a: View) => void,
    ) => {
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            const a = c.view();
            await c.openReader(() => true);
            await flush();
            c.failRefresh(true);
            await a.ask(true);
            await flush();
            c.failRefresh(false);
            expect(a.last()?.refreshError, "setup 1: A's Refresh failed").toBeDefined();
            c.signInElsewhere("admin");
            c.holdNextDetail()({
                ...twoRuns("admin"),
                scanCursors: [
                    { runId: "1", runAttempt: 1, runName: "CI 1", url: "admin-11" },
                    { runId: "2", runAttempt: 1, runName: "admin", url: "admin-21" },
                ],
            } as unknown as CommitCiDetailData);
            const landed = new Set<number>();
            const isAdmin = (url: string) => url.startsWith("admin-");
            // Lands the first open page `which` accepts; false when none is open.
            const landNext = async (which: (url: string) => boolean): Promise<boolean> => {
                const k = c.pages.findIndex((page, index) => !landed.has(index) && which(page.url));
                if (k < 0) return false;
                landed.add(k);
                c.pages[k]!.land({ failed: [] });
                await flush();
                return true;
            };
            const readerPage = (url: string) => !isAdmin(url);
            // Reader's pages land one at a time until a scan error's re-read shows admin's entry.
            for (let step = 0; step < 12 && names(a.last())?.[1] !== "admin"; step += 1) {
                if (!(await landNext(readerPage))) break;
            }
            expect(names(a.last()), "setup 2: A shows admin's entry").toEqual(["CI 1", "admin"]);
            for (let step = 0; step < 20 && (await landNext(readerPage)); step += 1);
            expect(
                c.pages.filter((page, index) => !landed.has(index) && !isAdmin(page.url)),
                "setup 3: reader's pages have all settled",
            ).toEqual([]);
            expect(states(a.last()), "setup 3: A shows admin's two scans running").toEqual([
                "running",
                "running",
            ]);
            const readsAtSetup3 = reads.mock.calls.length;
            const seenByB: CommitCiDetail[] = [];
            if (otherReaderTakesHooks) {
                expect(
                    names(
                        await c.readFor(
                            (update) => seenByB.push(update),
                            () => true,
                        ),
                    ),
                    "setup 4: B reads admin's entry and takes the scan's hooks",
                ).toEqual(["CI 1", "admin"]);
                await flush();
            }
            const readsBefore = reads.mock.calls.length;
            expect(readsBefore - readsAtSetup3, "setup 4: B's read ran only when asked").toBe(
                otherReaderTakesHooks ? 1 : 0,
            );
            for (let step = 0; step < 20 && (await landNext(isAdmin)); step += 1);
            expect(
                reads,
                "setup 5: no re-read starts while admin's scan ends",
            ).toHaveBeenCalledTimes(readsBefore);
            if (otherReaderTakesHooks) {
                // B holds the hooks, so this tells a scan that ended apart from one that did not.
                expect(states(seenByB.at(-1)), "setup 5: B is shown admin's scans ended").toEqual([
                    "done",
                    "done",
                ]);
            }
            await runLadder();
            bugCheck?.(a);
        } finally {
            reads.mockRestore();
        }
    };
    const scanEnded = (a: View) =>
        expect(states(a.last()), "A shows admin's scans ended").toEqual(["done", "done"]);
    it("#504 E8 C4: a failed-Refresh view shown the re-read's entry with a scan running is not left running after that scan ends", () =>
        followsRereadScan(false, scanEnded));
    it("#504 E8 C4b setup: another reader takes the re-read entry's hooks, and admin's scan ends with no re-read", () =>
        followsRereadScan(true));
    // #519: another reader taking the doorbell re-read's hooks must not leave this view running.
    it("#519 C4b: with another reader taking the hooks, a failed-Refresh view shown the re-read's entry with a scan running is not left running after that scan ends", () =>
        followsRereadScan(true, scanEnded));

    // Lands every open scan page once, oldest first, until none is open.
    const landAll = async () => {
        const landed = new Set<number>();
        for (let step = 0; step < 20; step += 1) {
            const k = c.pages.findIndex((_, index) => !landed.has(index));
            if (k < 0) return;
            landed.add(k);
            c.pages[k]!.land({ failed: [] });
            await flush();
        }
    };
    // CodeRabbit comment 3: a plain view's read carries no isCurrent, so closing it does not stop
    // a scan a failed-Refresh view still watches (detailService.ts:891 checks only the newest).
    it("#504 E8 comment 3: a closed plain view that took the hooks does not stop the scan a failed-Refresh view still watches", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const a = c.view();
            await c.openReader(() => true);
            await flush();
            c.failRefresh(true);
            await a.ask(true);
            await flush();
            c.failRefresh(false);
            expect(a.last()?.refreshError, "setup: A's Refresh failed").toBeDefined();
            expect(states(a.last()), "setup: A shows the scans running").toEqual([
                "running",
                "running",
            ]);
            const b = c.view();
            void b.ask(false);
            await flush();
            expect(states(b.last()), "setup: B shows the scans running").toEqual([
                "running",
                "running",
            ]);
            c.loops[1]!.dispose();
            await flush();
            await landAll();
            expect(states(a.last()), "A sees the scans end").toEqual(["done", "done"]);
        } finally {
            vi.useRealTimers();
        }
    });
    // The doorbell re-read carries no isCurrent either: detailService.ts:891 asks only the newest
    // requester, so a closed view's re-read would stop a scan a failed-Refresh view still watches.
    it("#504 E8 doorbell: a closed plain view whose doorbell re-read took the hooks does not stop the scan a failed-Refresh view still watches", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const b = c.view();
            void b.ask(false);
            await flush();
            const readerPages = c.pages.length;
            expect(readerPages, "setup 1: B's read started reader's scan pages").toBeGreaterThan(0);
            c.signInElsewhere("admin");
            c.holdNextDetail()({
                ...twoRuns("admin"),
                scanCursors: [
                    { runId: "1", runAttempt: 1, runName: "CI 1", url: "admin-11" },
                    { runId: "2", runAttempt: 1, runName: "admin", url: "admin-21" },
                ],
            } as unknown as CommitCiDetailData);
            expect(names(await c.openReader(() => true)), "setup 2: admin's entry is read").toEqual(
                ["CI 1", "admin"],
            );
            await flush();
            const a = c.view();
            c.failRefresh(true);
            await a.ask(true);
            await flush();
            c.failRefresh(false);
            expect(a.last()?.refreshError, "setup 3: A's Refresh failed").toBeDefined();
            expect(states(a.last()), "setup 3: A shows admin's scans running").toEqual([
                "running",
                "running",
            ]);
            const landed = new Set<number>();
            for (let step = 0; step < 12 && names(b.last())?.[1] !== "admin"; step += 1) {
                const k = c.pages.findIndex(
                    (p, i) => !landed.has(i) && !p.url.startsWith("admin-"),
                );
                if (k < 0) break;
                landed.add(k);
                c.pages[k]!.land({ failed: [] });
                await flush();
            }
            expect(names(b.last()), "setup 4: B's doorbell re-read shows admin's entry").toEqual([
                "CI 1",
                "admin",
            ]);
            for (let step = 0; step < 20; step += 1) {
                const k = c.pages.findIndex(
                    (p, i) => !landed.has(i) && !p.url.startsWith("admin-"),
                );
                if (k < 0) break;
                landed.add(k);
                c.pages[k]!.land({ failed: [] });
                await flush();
            }
            c.loops[0]!.dispose();
            await flush();
            for (let step = 0; step < 20; step += 1) {
                const k = c.pages.findIndex((_, i) => !landed.has(i));
                if (k < 0) break;
                landed.add(k);
                c.pages[k]!.land({ failed: [] });
                await flush();
            }
            expect(states(a.last()), "A sees admin's scans end").toEqual(["done", "done"]);
        } finally {
            vi.useRealTimers();
        }
    });
    // CodeRabbit comment on ciDetailHandler.ts:294: a plain view whose ladder already ended is
    // shown a running scan by a late doorbell re-read, then another reader takes that scan's hooks.
    const ladderEndedThenRang = async (bugCheck?: (a: View) => void) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const a = c.view();
            void a.ask(false);
            await flush();
            expect(states(a.last()), "setup 1: A shows reader's scans running").toEqual([
                "running",
                "running",
            ]);
            const readerPages = c.pages.length;
            c.signInElsewhere("admin");
            c.holdNextDetail()({ ...twoRuns("admin"), scanCursors: [] } as CommitCiDetailData);
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            await flush();
            expect(names(a.last()), "setup 2: A's ladder read shows admin's entry").toEqual([
                "CI 1",
                "admin",
            ]);
            expect(states(a.last()), "setup 2: with no scan running, so the ladder ends").toEqual([
                undefined,
                undefined,
            ]);
            const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
            try {
                vi.advanceTimersByTime(60_000);
                await flush();
                expect(reads, "setup 2: A's ladder has ended").not.toHaveBeenCalled();
                c.signInElsewhere("third");
                c.holdNextDetail()({
                    ...twoRuns("third"),
                    scanCursors: [
                        { runId: "1", runAttempt: 1, runName: "CI 1", url: "third-11" },
                        { runId: "2", runAttempt: 1, runName: "third", url: "third-21" },
                    ],
                } as unknown as CommitCiDetailData);
                for (const page of c.pages.slice(0, readerPages)) {
                    page.land({ failed: [] });
                    await flush();
                }
                expect(names(a.last()), "setup 3: a late re-read shows third's entry").toEqual([
                    "CI 1",
                    "third",
                ]);
                expect(states(a.last()), "setup 3: with both scans running").toEqual([
                    "running",
                    "running",
                ]);
                const seenByB: CommitCiDetail[] = [];
                expect(
                    names(
                        await c.readFor(
                            (update) => seenByB.push(update),
                            () => true,
                        ),
                    ),
                    "setup 4: B reads third's entry and takes the scan's hooks",
                ).toEqual(["CI 1", "third"]);
                await flush();
                const readsBefore = reads.mock.calls.length;
                for (const page of c.pages.filter((p) => p.url.startsWith("third-"))) {
                    page.land({ failed: [] });
                    await flush();
                }
                expect(
                    reads,
                    "setup 5: no re-read starts while third's scan ends",
                ).toHaveBeenCalledTimes(readsBefore);
                expect(states(seenByB.at(-1)), "setup 5: B is shown third's scans ended").toEqual([
                    "done",
                    "done",
                ]);
                await runLadder();
                bugCheck?.(a);
            } finally {
                reads.mockRestore();
            }
        } finally {
            vi.useRealTimers();
        }
    };
    it("#504 E8 item 3 setup: a plain view whose ladder ended is shown a running scan by a late re-read, and another reader sees that scan end", () =>
        ladderEndedThenRang());
    // #519: the view's ladder has ended; another reader taking the late re-read's hooks must not
    // leave it running.
    it("#519 item 3: a plain view whose ladder ended, shown a running scan by a late re-read, is not left running after another reader takes the hooks", () =>
        ladderEndedThenRang((a) =>
            expect(states(a.last()), "A shows third's scans ended").toEqual(["done", "done"]),
        ));
});

// #522: a provider reset discards a read in flight, and the discarded read comes back empty. It
// says nothing about the commit, so it must not blank what the view shows or stop the ladder.
describe("#522: a discarded read keeps what the view shows", () => {
    let c: ReturnType<typeof setup>;
    beforeEach(() => {
        setE2eControlChannelActive(true);
        c = setup();
    });
    afterEach(() => {
        for (const loop of c.loops) loop.dispose();
        c.fences.dispose();
        setE2eControlChannelActive(false);
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    /** A view's ladder re-read waits on its account read; `discard` resets providers, then frees it. */
    async function heldLadder() {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(states(a.last()), "setup: A shows both scans running").toEqual([
            "running",
            "running",
        ]);
        const initial = await reads.mock.results[0]!.value;
        const release = c.holdNextAccountRead();
        vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        await flush();
        expect(reads, "setup: the ladder's re-read started").toHaveBeenCalledTimes(2);
        const discard = async () => {
            c.resetProviders();
            release();
            await flush();
            expect(
                await reads.mock.results[1]!.value,
                "setup: the re-read was discarded",
            ).toBeUndefined();
        };
        return { a, reads, initial, discard };
    }

    /** Counts every call of the discard hooks the views hand to the coordinator. */
    function countDiscards() {
        const fired = vi.fn();
        const getDetail = CommitChecksCoordinator.prototype.getDetail;
        vi.spyOn(CommitChecksCoordinator.prototype, "getDetail").mockImplementation(function (
            this: CommitChecksCoordinator,
            hash,
            options,
            ctx,
            onScanUpdate,
        ) {
            const hook = options.onDiscarded;
            const counted = hook && { ...options, onDiscarded: () => (fired(), hook()) };
            return getDetail.call(this, hash, counted || options, ctx, onScanUpdate);
        });
        return fired;
    }

    // E9's Fable R1: readDetail runs itself again when a joined fetch stops; that run must keep
    // the caller's discard hook.
    it("a re-read that joined a fetch which stopped, then was discarded on its own, keeps the shown scans", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        // A fetch also asks the usual duration, a request its closed owner refuses: that stops it.
        const provider = c.provider as unknown as {
            capabilities: object;
            getUsualDuration?: () => Promise<number>;
        };
        provider.capabilities = { ...provider.capabilities, usualDuration: true };
        provider.getUsualDuration = vi.fn(async () => 0);
        const fired = countDiscards();
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(states(a.last()), "setup: A shows both scans running").toEqual([
            "running",
            "running",
        ]);
        await c.invalidate();
        const fetches = c.provider.getDetail.mock.calls.length;
        let open = true;
        const releaseFetch = c.holdNextDetail();
        void c.openReader(() => open);
        await flush();
        vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        await flush();
        expect(
            c.provider.getDetail,
            "setup: A's re-read joined the other reader's fetch",
        ).toHaveBeenCalledTimes(fetches + 1);
        // The fetch's owner closes, so A's re-read runs again on its own, and that run's fetch is
        // held.
        open = false;
        const runs = vi.spyOn(
            CommitChecksCoordinator.prototype as unknown as { readDetail: () => unknown },
            "readDetail",
        );
        const releaseOwnFetch = c.holdNextDetail();
        const data = twoRuns();
        const running = {
            ...data,
            runs: data.runs.map((run) => ({ ...run, state: "running" })),
        } as CommitCiDetailData;
        releaseFetch(running);
        await flush();
        expect(runs, "setup: A's re-read ran again on its own").toHaveBeenCalledTimes(1);
        expect(
            c.provider.getDetail,
            "setup: the run again fetches for itself",
        ).toHaveBeenCalledTimes(fetches + 2);
        expect(states(a.last()), "setup: nothing reached A yet").toEqual(["running", "running"]);
        c.resetProviders();
        releaseOwnFetch(running);
        await flush();
        expect(states(a.last()), "A keeps the running scans, not a blank").toEqual([
            "running",
            "running",
        ]);
        expect(fired, "the run started again reports its discard once").toHaveBeenCalledTimes(1);
    });

    // E9's Fable R1: readDetail also runs itself again when its detail went out of date while
    // the merge rule was read.
    it("a re-read whose detail went out of date, then was discarded on its own, keeps the shown scans", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const fired = countDiscards();
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(states(a.last()), "setup: A shows both scans running").toEqual([
            "running",
            "running",
        ]);
        c.holdNextReads(1);
        vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        await flush();
        const releaseRule = c.held.at(-1)!;
        const runs = vi.spyOn(
            CommitChecksCoordinator.prototype as unknown as { readDetail: () => unknown },
            "readDetail",
        );
        const fetches = c.provider.getDetail.mock.calls.length;
        const releaseOwnFetch = c.holdNextDetail();
        // This window's own invalidate lands while the re-read waits on its merge rule.
        await c.invalidate();
        releaseRule();
        await flush();
        expect(runs, "setup: A's re-read ran again on its own").toHaveBeenCalledTimes(1);
        expect(
            c.provider.getDetail,
            "setup: the run again fetches for itself",
        ).toHaveBeenCalledTimes(fetches + 1);
        expect(states(a.last()), "setup: nothing reached A yet").toEqual(["running", "running"]);
        c.resetProviders();
        const data = twoRuns();
        releaseOwnFetch({
            ...data,
            runs: data.runs.map((run) => ({ ...run, state: "running" })),
        } as CommitCiDetailData);
        await flush();
        expect(states(a.last()), "A keeps the running scans, not a blank").toEqual([
            "running",
            "running",
        ]);
        expect(fired, "the run started again reports its discard once").toHaveBeenCalledTimes(1);
    });

    it("a re-read discarded with nothing posted meanwhile keeps the shown scans and the ladder going", async () => {
        const { a, reads, discard } = await heldLadder();
        await discard();
        expect(states(a.last()), "A keeps the running scans, not a blank").toEqual([
            "running",
            "running",
        ]);
        vi.advanceTimersByTime(
            PENDING_CHECK_RETRY_DELAYS_MS[1] ?? PENDING_CHECK_RETRY_DELAYS_MS[0],
        );
        await flush();
        expect(reads, "the ladder keeps re-reading").toHaveBeenCalledTimes(3);
    });

    it("a re-read discarded while it resolved the provider keeps the shown scans", () =>
        rereadDiscardedWhileResolving(false));
    it("a re-read whose provider lookup fails after a reset keeps the shown scans", () =>
        rereadDiscardedWhileResolving(true));
    it("a re-read whose provider lookup fails with no reset posts null and stops", async () => {
        const { a, reads, remotes } = await rereadDuringLookup(true);
        remotes.resolve(["origin"]);
        await flush();
        expect(
            [a.last(), reads.mock.calls.length],
            "a failed lookup on a live read is an empty reply: it clears the view and stops the ladder",
        ).toEqual([null, 2]);
        vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS.at(-1)! * 2);
        await flush();
        expect(reads, "the empty reply stops the ladder").toHaveBeenCalledTimes(2);
    });

    /** A view showing running scans whose ladder re-read waits on the remote lookup. */
    async function rereadDuringLookup(fails: boolean) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(states(a.last()), "setup: A shows both scans running").toEqual([
            "running",
            "running",
        ]);
        // A first reset, so the ladder's re-read resolves the provider again.
        c.resetProviders();
        const remotes = deferred<string[]>();
        vi.mocked(c.gitOps.getRemotes).mockReturnValueOnce(
            fails
                ? remotes.promise.then(() => Promise.reject(new Error("git remote failed")))
                : remotes.promise,
        );
        vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        await flush();
        expect(reads, "setup: the ladder's re-read started").toHaveBeenCalledTimes(2);
        return { a, reads, remotes };
    }

    /** `fails` = the remote lookup throws once the reset has happened, instead of answering. */
    async function rereadDiscardedWhileResolving(fails: boolean) {
        const { a, reads, remotes } = await rereadDuringLookup(fails);
        c.resetProviders();
        remotes.resolve(["origin"]);
        await flush();
        expect(
            await reads.mock.results[1]!.value,
            "setup: the re-read was discarded",
        ).toBeUndefined();
        expect(states(a.last()), "A keeps the running scans, not a blank").toEqual([
            "running",
            "running",
        ]);
    }

    /** `force` = a Refresh. Its reply waits on its merge-rule read while its own scan page lands. */
    async function firstReadDiscardedAfterItsPage(force: boolean) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        const a = c.view();
        c.holdNextReads(1);
        void a.ask(force);
        await flush();
        expect(a.post, "setup: the reply waits on its merge-rule read").not.toHaveBeenCalled();
        c.pages[1]!.land({ failed: [] });
        await flush();
        expect(states(a.last()), "setup: A shows its own read's page").toEqual(["running", "done"]);
        c.resetProviders();
        c.held[0]!();
        await flush();
        expect(await reads.mock.results[0]!.value, "setup: the read was discarded").toBeUndefined();
        expect(states(a.last()), "A keeps its own read's page, not a blank").toEqual([
            "running",
            "done",
        ]);
    }

    // Codex round 5: a caller's own liveness check can turn true again (head status's fence
    // check does) while withAccount confirms the account after the read gave up.
    it("a read that gave up after its account read says so even if its caller is current again", async () => {
        const { read, onDiscarded } = await gaveUpThenCurrentAgain(false);
        expect(await read, "setup: the read gave up").toBeUndefined();
        expect(onDiscarded, "a read that gave up reports the discard").toHaveBeenCalledTimes(1);
    });
    it("an account switch after a read gave up lets the next attempt answer", async () => {
        const { read, onDiscarded } = await gaveUpThenCurrentAgain(true);
        expect(states(await read), "the next attempt's answer is served").toEqual([
            "running",
            "running",
        ]);
        expect(onDiscarded, "an answered read reports no discard").not.toHaveBeenCalled();
    });
    // Codex round 6: withAccount answers "account changed" itself once its attempts run out.
    it("a read whose account changes on every attempt answers the account change, not a discard", async () => {
        let open = true;
        const onDiscarded = vi.fn();
        const releaseFirst = c.holdNextAccountRead();
        const read = c.readNoticing(() => open, onDiscarded);
        await flush();
        open = false;
        const releaseFirstConfirm = c.holdNextAccountRead();
        releaseFirst();
        await flush();
        c.signInElsewhere("admin");
        const releaseSecond = c.holdNextAccountRead();
        releaseFirstConfirm();
        await flush();
        const releaseSecondConfirm = c.holdNextAccountRead();
        releaseSecond();
        await flush();
        open = true;
        c.signInElsewhere("reader");
        releaseSecondConfirm();
        expect((await read)?.error, "the read answers the account change").toEqual(
            expect.stringContaining("account changed"),
        );
        expect(onDiscarded, "an answered read reports no discard").not.toHaveBeenCalled();
    });

    /** `switches` = another window signs in while the account is confirmed, so it runs again. */
    async function gaveUpThenCurrentAgain(switches: boolean) {
        let open = true;
        const onDiscarded = vi.fn();
        const releaseFirst = c.holdNextAccountRead();
        const read = c.readNoticing(() => open, onDiscarded);
        await flush();
        open = false;
        const releaseConfirm = c.holdNextAccountRead();
        releaseFirst();
        await flush();
        open = true;
        if (switches) c.signInElsewhere("admin");
        releaseConfirm();
        return { read, onDiscarded };
    }

    it("a first read discarded with nothing shown yet still answers the view", async () => {
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        const a = c.view();
        const release = c.holdNextAccountRead();
        const answered = a.ask(false);
        await flush();
        expect(a.post, "setup: the reply waits on its account read").not.toHaveBeenCalled();
        c.resetProviders();
        release();
        await answered;
        expect(await reads.mock.results[0]!.value, "setup: the read was discarded").toBeUndefined();
        expect(
            a.post.mock.calls.map(([message]) => message.detail),
            "a view with nothing shown is answered, not left waiting",
        ).toEqual([null]);
    });

    it("a first read discarded after its own scan page keeps that page", () =>
        firstReadDiscardedAfterItsPage(false));

    it("a Refresh discarded after its own scan page keeps that page", () =>
        firstReadDiscardedAfterItsPage(true));

    it("a newer scan page shown while the re-read was in flight stays shown", async () => {
        const { a, discard } = await heldLadder();
        c.pages[1]!.land({ failed: [] });
        await flush();
        expect(states(a.last()), "setup: A shows run 2's scan done").toEqual(["running", "done"]);
        await discard();
        expect(states(a.last()), "A keeps the newer page, not a blank").toEqual([
            "running",
            "done",
        ]);
    });

    it("an account-changed error posted under the shown snapshot's number stays shown", async () => {
        const { a, reads, initial, discard } = await heldLadder();
        const first = c.holdNextDetail();
        const ended = c.endFence();
        await flush();
        c.signInElsewhere("admin");
        const second = c.holdNextDetail();
        first(twoRuns("old"));
        await flush();
        c.signInElsewhere("reader");
        second(twoRuns("admin"));
        await ended;
        await flush();
        const error = await reads.mock.results[2]!.value;
        expect(
            standInOf(error)?.snapshot,
            "setup: the error stands in for the shown snapshot",
        ).toBe(snapshotOf(initial));
        expect(a.last()?.error, "setup: A shows the account-changed error").toBe(ACCOUNT_CHANGED);
        await discard();
        expect(a.last()?.error, "A keeps the account-changed error, not a blank").toBe(
            ACCOUNT_CHANGED,
        );
    });

    it("an action fence posted while the re-read was in flight stays shown", async () => {
        const { a, discard } = await heldLadder();
        await c.fences.begin({
            repoKey: "/repo",
            hash: HASH,
            provider: "github",
            action: "rerunFailed",
            targetId: "9",
            runId: "9",
            before: { attempt: 1, state: "failure" },
            evidence: "runAttempt",
        });
        await flush();
        await vi.runOnlyPendingTimersAsync();
        expect(a.last()?.actionFence?.notSeen, "setup: A shows the fence").toBe(true);
        await discard();
        expect(a.last()?.actionFence, "A keeps the fence, not a blank").toBeDefined();
    });

    it("after an account change rang a fresh read, the discarded re-read leaves that read to answer", async () => {
        const { a, reads, initial, discard } = await heldLadder();
        c.signInElsewhere("admin");
        const finish = c.holdNextDetail();
        c.pages[0]!.land({
            failed: [],
            next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
        });
        await flush();
        expect(
            c.delivered.some((update) => update.error === ACCOUNT_CHANGED),
            "setup: a scan page carried the account-changed error",
        ).toBe(true);
        expect(reads, "setup: the error rang a fresh read").toHaveBeenCalledTimes(3);
        expect(snapshotsSoFar(), "setup: copies were served since the shown one").toBeGreaterThan(
            snapshotOf(initial)!,
        );
        await discard();
        expect(a.post, "the discarded re-read posts no blank").toHaveBeenCalledTimes(1);
        finish(twoRuns("admin"));
        await flush();
        expect(a.last()?.error, "the fresh read shows the account-changed error").toBe(
            ACCOUNT_CHANGED,
        );
    });
});

// #522: a re-post of the same detail is not something newer. A ladder re-read that genuinely
// finds no provider still clears the view and stops the ladder at once.
describe("#522: an unchanged re-post does not hold back a genuinely empty ladder reply", () => {
    let c: ReturnType<typeof setup>;
    let annotationsChanged: () => void = () => {};
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        setE2eControlChannelActive(true);
        c = setup();
        c.useAnnotations({
            viewFor: () => undefined,
            onDidChange: (listener: () => void) => {
                annotationsChanged = listener;
                return { dispose() {} };
            },
            refresh: async () => {},
        });
    });
    afterEach(() => {
        for (const loop of c.loops) loop.dispose();
        c.fences.dispose();
        setE2eControlChannelActive(false);
        vi.restoreAllMocks();
        vi.useRealTimers();
    });
    const beginFence = (id: string) =>
        c.fences.begin({
            repoKey: "/repo",
            hash: HASH,
            provider: "github",
            action: "rerunFailed",
            targetId: id,
            runId: id,
            before: { attempt: 1, state: "failure" },
            evidence: "runAttempt",
        });
    const advance = async (ms: number) => {
        vi.advanceTimersByTime(ms);
        await flush();
    };

    /** `repost` re-posts the shown detail unchanged while the ladder's re-read finds no remote. */
    async function emptyLadderReplyAfter(repost: () => Promise<void>) {
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        const a = c.view();
        let finished = false;
        void a.ask(false).then(() => (finished = true));
        await flush();
        const shown = a.last();
        expect(states(shown), "setup: A shows both scans running").toEqual(["running", "running"]);
        const remotes = deferred<string[]>();
        c.resetProviders();
        vi.mocked(c.gitOps.getRemotes).mockReturnValueOnce(remotes.promise);
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        expect(reads, "setup: the ladder's re-read started").toHaveBeenCalledTimes(2);
        await repost();
        expect(a.post, "setup: the shown detail was re-posted").toHaveBeenCalledTimes(2);
        expect(a.last(), "setup: the re-post is unchanged").toEqual(shown);
        remotes.resolve([]);
        await flush();
        expect(await reads.mock.results[1]!.value, "setup: no provider serves it").toBeUndefined();
        expect(
            [a.last() ?? null, finished, reads.mock.calls.length],
            "the empty reply clears the view and stops the ladder",
        ).toEqual([null, true, 2]);
        // The request no longer awaits its ladder (#519), so only time shows the ladder ended.
        await advance(10 * 60_000);
        expect(reads, "the stopped ladder reads nothing more").toHaveBeenCalledTimes(2);
    }

    it("an unchanged annotations re-post", () =>
        emptyLadderReplyAfter(async () => {
            annotationsChanged();
            await flush();
        }));

    it("an older fence's timer re-posting the unchanged newest fence", async () => {
        const lag = PENDING_CHECK_RETRY_DELAYS_MS[0];
        await beginFence("8");
        await advance(ACTION_FENCE_NOT_SEEN_MS - lag - 10);
        await beginFence("9");
        await emptyLadderReplyAfter(() => advance(10));
    });
});

describe("#526 window: the page lands while the failing Refresh waits on its account read", () => {
    let c: ReturnType<typeof setup>;
    beforeEach(() => {
        setE2eControlChannelActive(true);
        c = setup();
    });
    afterEach(() => {
        for (const loop of c.loops) loop.dispose();
        c.fences.dispose();
        setE2eControlChannelActive(false);
    });

    it("#526 window: the open view's own scan goes on after its failed Refresh and reaches done", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(
            c.pages.map((page) => page.runId),
            "setup: both scans wait on a page",
        ).toEqual(["1", "2"]);

        // The Refresh stops the plain read's request at once, then waits on its account read,
        // before it registers its own hooks. Run 1's page lands and is handled in that window.
        c.failRefresh(true);
        const releaseAccount = c.holdNextAccountRead();
        const refreshed = a.ask(true);
        await flush();
        const pagesBeforeLanding = c.pages.length;
        c.pages[0]!.land({
            failed: [],
            next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
        });
        await flush();
        const askedInWindow = c.pages.length - pagesBeforeLanding;
        releaseAccount();
        await refreshed;
        await flush();
        c.failRefresh(false);
        expect(a.last()?.refreshError, "setup: the Refresh failed").toBeDefined();

        const next = c.pages.find((page) => page.url === "page-12");
        expect(
            { askedInWindow, asked: next !== undefined },
            "run 1's scan asks its next page for the still-open view",
        ).toEqual({ askedInWindow: 1, asked: true });
        next?.land({ failed: [] });
        c.pages[1]!.land({ failed: [] });
        await flush();
        expect(states(a.last()), "the open view sees both scans end").toEqual(["done", "done"]);
    });

    // The other side of the window test: a view that moved on to another commit no longer
    // watches the first one, so that commit's scan asks no more pages (#521).
    it("#526: a view that moved to another commit asks no more scan pages for the first", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(
            c.pages.map((page) => page.runId),
            "setup: both scans wait on a page",
        ).toEqual(["1", "2"]);
        // The other commit's read fails, so it starts no scans of its own.
        c.failRefresh(true);
        void a.ask(false, "b".repeat(40));
        await flush();
        c.failRefresh(false);
        const before = c.pages.length;
        c.pages[0]!.land({
            failed: [],
            next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
        });
        await flush();
        expect(c.pages.length, "the first commit's scan asks no more pages").toBe(before);
    });
});

describe("#526 two views: an open view keeps its scan when another view that took it over closes", () => {
    let c: ReturnType<typeof setup>;
    beforeEach(() => {
        setE2eControlChannelActive(true);
        c = setup();
    });
    afterEach(() => {
        for (const loop of c.loops) loop.dispose();
        c.fences.dispose();
        setE2eControlChannelActive(false);
    });

    /** Lands run 1's next page and run 2's page, and returns what A ends on. */
    const finish = async (a: View) => {
        c.pages.find((page) => page.url === "page-12")?.land({ failed: [] });
        c.pages[1]!.land({ failed: [] });
        await flush();
        return {
            asked: c.pages.some((page) => page.url === "page-12"),
            states: states(a.last()),
        };
    };
    const landRun1 = async () => {
        c.pages[0]!.land({
            failed: [],
            next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
        });
        await flush();
    };

    // Codex round 4, blocker 2: A's Refresh waits on its account read while B, which took the
    // scan over from A's plain read, closes; run 1's page lands, then A's Refresh fails.
    it("#526 two views: B took A's scan over and closed while A's Refresh waited; A's scan ends done", async () => {
        const a = c.view();
        const b = c.view();
        void a.ask(false);
        await flush();
        void b.ask(false);
        await flush();
        expect(
            c.pages.map((page) => page.url),
            "setup: one page per scan",
        ).toEqual(["page-11", "page-21"]);
        c.failRefresh(true);
        const release = c.holdNextAccountRead();
        const refreshed = a.ask(true);
        await flush();
        c.loops[1]!.dispose();
        await landRun1();
        release();
        await refreshed;
        await flush();
        c.failRefresh(false);
        expect(a.last()?.refreshError, "setup: A's Refresh failed").toBeDefined();
        expect(await finish(a), "A, still open, reads run 1's next page and sees both end").toEqual(
            { asked: true, states: ["done", "done"] },
        );
    });

    // Codex round 4, blocker 1: B's first read, held at its account read, lands after B's own
    // Refresh and A's read; B closes, run 1's page lands, then A's Refresh fails.
    it("#526 two views: B's late first read took the scan over and B closed; A's scan ends done", async () => {
        const a = c.view();
        const b = c.view();
        const releaseB = c.holdNextAccountRead();
        void b.ask(false);
        await flush();
        void b.ask(true);
        await flush();
        void a.ask(false);
        await flush();
        releaseB();
        await flush();
        c.loops[1]!.dispose();
        await landRun1();
        c.failRefresh(true);
        await a.ask(true);
        await flush();
        c.failRefresh(false);
        expect(a.last()?.refreshError, "setup: A's Refresh failed").toBeDefined();
        expect(await finish(a), "A, still open, reads run 1's next page and sees both end").toEqual(
            { asked: true, states: ["done", "done"] },
        );
    });

    it("#526 two views: B took A's plain scan over and closed; A reads the next page and is shown it", async () => {
        const a = c.view();
        const b = c.view();
        void a.ask(false);
        await flush();
        void b.ask(false);
        await flush();
        c.loops[1]!.dispose();
        await landRun1();
        expect(await finish(a), "A, still open, reads run 1's next page and sees both end").toEqual(
            { asked: true, states: ["done", "done"] },
        );
    });

    it("#526 three views: B and C took A's scan over in turn and both closed; A's scan ends done", async () => {
        const a = c.view();
        const b = c.view();
        const third = c.view();
        void a.ask(false);
        await flush();
        c.failRefresh(true);
        await a.ask(true);
        await flush();
        c.failRefresh(false);
        expect(a.last()?.refreshError, "setup: A's Refresh failed").toBeDefined();
        void b.ask(false);
        await flush();
        void third.ask(false);
        await flush();
        c.loops[1]!.dispose();
        c.loops[2]!.dispose();
        await landRun1();
        expect(await finish(a), "A, still open, reads run 1's next page and sees both end").toEqual(
            { asked: true, states: ["done", "done"] },
        );
    });

    // No failed Refresh here, so A has no listed fallback: only the requester list keeps it.
    it("#526 three plain views: B and C took A's scan over in turn and both closed; A's scan ends done", async () => {
        const a = c.view();
        const b = c.view();
        const third = c.view();
        void a.ask(false);
        await flush();
        void b.ask(false);
        await flush();
        void third.ask(false);
        await flush();
        c.loops[1]!.dispose();
        c.loops[2]!.dispose();
        await landRun1();
        expect(await finish(a), "A, still open, reads run 1's next page and sees both end").toEqual(
            { asked: true, states: ["done", "done"] },
        );
    });

    it("#526 every view closed: no further scan page or detail request is sent", async () => {
        const a = c.view();
        const b = c.view();
        void a.ask(false);
        await flush();
        void b.ask(false);
        await flush();
        c.loops[0]!.dispose();
        c.loops[1]!.dispose();
        const sent = () => ({
            pages: c.pages.length,
            details: vi.mocked(c.provider.getDetail!).mock.calls.length,
        });
        const before = sent();
        await landRun1();
        expect(sent(), "no view is open, so nothing more is asked").toEqual(before);
    });

    // A Refresh's hooks name no view and stay current after it closes (#527), so they must not
    // outlive the view's own later read in the requester list.
    it("#526: a closed view's earlier Refresh does not keep its scan asking pages", async () => {
        const a = c.view();
        void a.ask(true);
        await flush();
        expect(
            c.pages.map((page) => page.url),
            "setup: the Refresh started both scans",
        ).toEqual(["page-11", "page-21"]);
        void a.ask(false);
        await flush();
        c.loops[0]!.dispose();
        await landRun1();
        expect(c.pages.length, "the closed view's scan asks no more pages").toBe(2);
    });

    it("#526 bound: the requester list keeps one entry per open view after many asks and closes", async () => {
        const a = c.view();
        for (let i = 0; i < 20; i++) {
            void a.ask(false);
            await flush();
        }
        for (let i = 0; i < 20; i++) {
            void c.view().ask(false);
            await flush();
            c.loops.at(-1)!.dispose();
        }
        void c.view().ask(false);
        await flush();
        expect(c.requesterCounts(), "A and the last view are open; the others closed").toEqual([2]);
    });
});

// #527: a forced Refresh carries the view's own liveness check and identity into the coordinator,
// as its ordinary reads do. So a closed view's Refresh hooks go stale and stop its scan, a view's
// Refreshes replace each other on the failed-Refresh list, and a view's older read that lands late
// replaces none of its newer requests' hooks.
describe("#527: a Refresh carries the view's liveness and identity", () => {
    let c: ReturnType<typeof setup>;
    beforeEach(() => {
        setE2eControlChannelActive(true);
        c = setup();
    });
    afterEach(() => {
        for (const loop of c.loops) loop.dispose();
        c.fences.dispose();
        vi.useRealTimers();
        setE2eControlChannelActive(false);
    });

    const urls = () => c.pages.map((page) => page.url);
    const landRun1 = async () => {
        c.pages[0]!.land({
            failed: [],
            next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
        });
        await flush();
    };
    /** A's plain read starts both scans, then A's Refresh fails while they run. */
    const failedRefreshWhileScanning = async (a: View) => {
        void a.ask(false);
        await flush();
        expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
        c.failRefresh(true);
        await a.ask(true);
        await flush();
        c.failRefresh(false);
        expect(a.last()?.refreshError, "setup: A's Refresh failed").toBeDefined();
    };

    // CodeRabbit on #526 (issue comment 7781055764).
    it("#527 item 4: a failed Refresh, an ordinary read and a close leave the scan asking no more pages", async () => {
        const a = c.view();
        await failedRefreshWhileScanning(a);
        void a.ask(false);
        await flush();
        c.loops[0]!.dispose();
        await landRun1();
        expect(urls(), "item 4: the closed view's listed Refresh asks no more pages").toEqual([
            "page-11",
            "page-21",
        ]);
    });

    // Codex round 5 case 1 (issue comment 7850218694): the probe's red line was
    // `expected [ 'page-11', 'page-21', 'page-12' ] to deeply equal [ 'page-11', 'page-21' ]`.
    it("#527 case 1: a failed Refresh plus a newer reader that goes stale, then A closes: no next page", async () => {
        const a = c.view();
        await failedRefreshWhileScanning(a);
        let open = true;
        await c.openReader(() => open);
        await flush();
        open = false;
        c.loops[0]!.dispose();
        await landRun1();
        expect(urls(), "case 1: nothing is open, so the scan asks no next page").toEqual([
            "page-11",
            "page-21",
        ]);
    });

    // Control for case 1 and item 4: A stays open, so its listed Refresh still reads the next page.
    it("#527 control: a failed Refresh's view that stays open reads the next page and sees both end", async () => {
        const a = c.view();
        await failedRefreshWhileScanning(a);
        await landRun1();
        expect(urls(), "control: the open view's scan asks the next page").toContain("page-12");
        c.pages.find((page) => page.url === "page-12")!.land({ failed: [] });
        c.pages[1]!.land({ failed: [] });
        await flush();
        expect(states(a.last()), "control: the open view sees both scans end").toEqual([
            "done",
            "done",
        ]);
    });

    // R1 review of the #527 fix: a scan page's merge-rule read joins another view's rule read,
    // whose view closes while it waits on the request gate. The refused read is no answer for A,
    // which then reads the rule on its own (issue comment 7765149827).
    it("#527 item 3: a scan update whose rule read joined a closed view's refused read still reaches A", async () => {
        const a = c.view();
        await failedRefreshWhileScanning(a);
        // The rule read waits, then sends through the real request gate, which asks the reader's
        // liveness right before the request.
        const forge = vi.fn(async () => ({ statusCode: 200, headers: {}, body: {} }));
        const send = gatedFetchWithMeta(
            new CommitChecksRequestGateRegistry("cooling down"),
            "github",
            (() => forge) as never,
        );
        const ruleWait = deferred<void>();
        vi.mocked(c.provider.getRequiredChecks!).mockImplementation(async () => {
            await ruleWait.promise;
            await send(
                "https://api.github.com/repos/octo/app/rules/branches/main",
                tagCredential({}, "account-reader"),
            );
            return { status: "known", names: [] };
        });
        // Counted from here: the setup's reads used the failing rule.
        vi.mocked(c.provider.getRequiredChecks!).mockClear();
        let open = true;
        void c.openReader(() => open);
        await flush();
        c.pages[0]!.land({ failed: [] });
        c.pages[1]!.land({ failed: [] });
        await flush();
        const rules = vi.mocked(c.provider.getRequiredChecks!);
        expect(rules, "setup: one rule read waits on the gate").toHaveBeenCalledTimes(1);
        open = false;
        ruleWait.resolve();
        await flush();
        expect(states(a.last()), "item 3: A sees both scans end").toEqual(["done", "done"]);
        expect(
            { reads: rules.mock.calls.length, sent: forge.mock.calls.length },
            "item 3: the closed reader's read is refused and A's own read sends the one request",
        ).toEqual({ reads: 2, sent: 1 });
        expect(a.last()?.requiredStatus, "item 3: A's last update has the merge rule").toBe(
            "known",
        );
    });

    // Codex round 5 case 3: the probe's red line was
    // `expected { listed: [ 20 ], updates: 20, … } to deeply equal { listed: [ 1 ], updates: 1, … }`.
    it("#527 case 3: twenty failed Refreshes in one view list one hook, and a page updates it once", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        c.failRefresh(true);
        for (let i = 0; i < 20; i++) {
            await a.ask(true);
            await flush();
        }
        c.failRefresh(false);
        const before = c.delivered.length;
        await landRun1();
        expect(
            { listed: c.listedCounts(), updates: c.delivered.length - before },
            "case 3: one view's Refreshes replace each other on the failed-Refresh list",
        ).toEqual({ listed: [1], updates: 1 });
    });

    // Concurrency review of #526 (issue comment 7850524089), on a host without CI actions, whose
    // Refresh is a forced read that names its view.
    it("#527 viewer order: a view's older read that lands after its Refresh leaves the scan to the Refresh, which ends done", async () => {
        // The detail service reads the clock it was built with, so it is built on the fake one.
        c.fences.dispose();
        vi.useFakeTimers({ toFake: ["Date"] });
        c = setup();
        const a = c.view(false);
        void a.ask(false);
        await flush();
        expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
        // The cached entry is past its pending TTL, so A's plain read joins the Refresh's fetch.
        vi.setSystemTime(Date.now() + 60_000);
        // 1. A's plain read waits on its account read.
        const releasePlain = c.holdNextAccountRead();
        void a.ask(false);
        await flush();
        // 2. A's Refresh registers its hooks; its request waits on the forge.
        let failForced!: (error: Error) => void;
        vi.mocked(c.provider.getDetail!).mockImplementationOnce(
            () => new Promise((_resolve, reject) => (failForced = reject)),
        );
        const refreshed = a.ask(true);
        await flush();
        // 3. The older plain read lands and registers last.
        releasePlain();
        await flush();
        // 4. The Refresh fails with the entry kept.
        failForced(new Error("forge unreachable"));
        await refreshed;
        await flush();
        expect(a.last()?.refreshError, "setup: A's Refresh failed").toBeDefined();
        // 5. Both scans end.
        await landRun1();
        c.pages.find((page) => page.url === "page-12")?.land({ failed: [] });
        c.pages[1]!.land({ failed: [] });
        await flush();
        expect(states(a.last()), "viewer order: A sees both scans end").toEqual(["done", "done"]);
    });

    // Codex review of the #527 fix, blocker 2: a view's older Refresh waits on its fence end while
    // the view's newer Refresh runs and fails; the older one then fails too. Its rank is taken when
    // its request began, so it replaces none of the newer request's hooks.
    it("#527 viewer order: an older Refresh held at its fence end ranks below the view's newer Refresh", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
        c.failRefresh(true);
        const fenceEnd = deferred<boolean>();
        vi.spyOn(c.fences, "fenceFor").mockReturnValueOnce({ targetId: "9" } as never);
        vi.spyOn(c.fences, "endByUserRefresh").mockImplementationOnce(() => fenceEnd.promise);
        const older = a.ask(true);
        await flush();
        await a.ask(true);
        await flush();
        fenceEnd.resolve(false);
        await older;
        await flush();
        c.failRefresh(false);
        expect(a.last()?.refreshError, "setup: A's newer Refresh failed").toBeDefined();
        c.pages[0]!.land({ failed: [] });
        c.pages[1]!.land({ failed: [] });
        await flush();
        expect(states(a.last()), "viewer order: A's newer Refresh sees both scans end").toEqual([
            "done",
            "done",
        ]);
    });

    // The requester list on its own: no Refresh fails, so only that list can lose A's newer read.
    it("#527 viewer order: a view's older plain read that lands after its newer one leaves the scan to the newer one", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
        const releaseOlder = c.holdNextAccountRead();
        void a.ask(false);
        await flush();
        void a.ask(false);
        await flush();
        releaseOlder();
        await flush();
        await landRun1();
        c.pages.find((page) => page.url === "page-12")?.land({ failed: [] });
        c.pages[1]!.land({ failed: [] });
        await flush();
        expect(states(a.last()), "viewer order: A's newest request sees both scans end").toEqual([
            "done",
            "done",
        ]);
    });

    // The failed-Refresh list on its own: another view B asks last, so A hears the scan only
    // through its listed Refresh hooks, which A's older read must not replace.
    it("#527 viewer order: with another view asking last, A's listed Refresh still hears the scan end", async () => {
        c.fences.dispose();
        vi.useFakeTimers({ toFake: ["Date"] });
        c = setup();
        const start = Date.now();
        const a = c.view(false);
        void a.ask(false);
        await flush();
        expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
        vi.setSystemTime(start + 60_000);
        const releasePlain = c.holdNextAccountRead();
        void a.ask(false);
        await flush();
        let failForced!: (error: Error) => void;
        vi.mocked(c.provider.getDetail!).mockImplementationOnce(
            () => new Promise((_resolve, reject) => (failForced = reject)),
        );
        const refreshed = a.ask(true);
        await flush();
        releasePlain();
        await flush();
        failForced(new Error("forge unreachable"));
        await refreshed;
        await flush();
        expect(a.last()?.refreshError, "setup: A's Refresh failed").toBeDefined();
        // B reads the entry while it is fresh again, so it joins the same scans.
        vi.setSystemTime(start);
        void c.view().ask(false);
        await flush();
        await landRun1();
        c.pages.find((page) => page.url === "page-12")?.land({ failed: [] });
        c.pages[1]!.land({ failed: [] });
        await flush();
        expect(states(a.last()), "viewer order: A's failed Refresh sees both scans end").toEqual([
            "done",
            "done",
        ]);
    });

    // Codex round 5 case 4: the probe's red line was `expected 'running' to deeply equal
    // 'stopped'` after 12 injected HTTP 500s and 13 reads of `page-11`.
    it("#527 case 4: one view's own ladder re-reads do not read an error page again", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
        for (let rung = 0; rung < 12; rung++) {
            const delays = PENDING_CHECK_RETRY_DELAYS_MS;
            // Each error lands after the next ladder tick's re-read took the scan's hooks.
            vi.advanceTimersByTime(delays[Math.min(rung, delays.length - 1)]);
            await flush();
            c.pages
                .filter((page) => page.runId === "1")
                .at(-1)!
                .fail(new Error("HTTP 500"));
            await flush();
        }
        expect(
            {
                reads: urls().filter((url) => url === "page-11").length,
                state: states(a.last())?.[0],
            },
            "case 4: the error page is read once and its scan shows stopped",
        ).toEqual({ reads: 1, state: "stopped" });
    });

    // Control for case 4: the view's older read went stale (a provider reset) while it read the
    // page, so the error is no answer and the view's newer read asks the page again (#521).
    it("#527 case 4 control: an error page read through a view's own read that went stale is read again", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
        c.resetProviders();
        vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        await flush();
        c.pages[0]!.fail(new Error("HTTP 500"));
        await flush();
        expect(
            urls().filter((url) => url === "page-11").length,
            "case 4 control: the stale read's error page is read again by the newer read",
        ).toBe(2);
    });

    // Codex review of the #527 fix, round 2 blocker: a separate Refresh of the same view is a new
    // request, not a ladder re-read, so an error page its older read brings back is read again.
    it("#527 case 4 control: an error page read through a view's older request is read again by its newer Refresh", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
        void a.ask(true);
        await flush();
        c.pages[0]!.fail(new Error("HTTP 500"));
        await flush();
        expect(
            urls().filter((url) => url === "page-11").length,
            "case 4 control: the older request's error page is read again by the Refresh",
        ).toBe(2);
        for (const page of c.pages.slice(1)) page.land({ failed: [] });
        await flush();
        expect(states(a.last()), "case 4 control: A's Refresh sees both scans end").toEqual([
            "done",
            "done",
        ]);
    });

    // Codex review of the #527 fix, round 2: the re-read an account-changed error rings keeps its
    // request's rank, so held until after the view's newer Refresh it replaces none of its hooks.
    it("#527 viewer order: an error's re-read held past the view's newer Refresh leaves the scan to the Refresh", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
        c.signInElsewhere("other");
        // The re-read registers its hooks after its account read, so that read is the one held:
        // the first one after the error reached A.
        const rereadAccount = deferred<void>();
        let holding = false;
        const accountKey = c.provider.accountKey.bind(c.provider);
        vi.spyOn(c.provider, "accountKey").mockImplementation(async (...args) => {
            if (!holding && c.delivered.some((detail) => detail.error === ACCOUNT_CHANGED)) {
                holding = true;
                await rereadAccount.promise;
            }
            return accountKey(...args);
        });
        await landRun1();
        expect(
            c.delivered.some((detail) => detail.error === ACCOUNT_CHANGED),
            "setup: the scan's account-changed error reached A",
        ).toBe(true);
        void a.ask(true);
        await flush();
        expect(holding, "setup: the re-read waits on its account read").toBe(true);
        rereadAccount.resolve();
        await flush();
        // Every page still out ends its scan (the first one, page-11 under reader, was landed).
        for (const page of c.pages.slice(2)) page.land({ failed: [] });
        c.pages[1]!.land({ failed: [] });
        await flush();
        expect(states(a.last()), "viewer order: A's Refresh sees both scans end").toEqual([
            "done",
            "done",
        ]);
    });

    // cubic on #528: hooks that name a view but carry no rank are not known to be one request, so
    // an error page read through the older of them is read again, as on main.
    it("#527 case 4 control: reads naming a view but no rank read an error page again", async () => {
        const viewer = {};
        void c.viewerRead(viewer);
        await flush();
        expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
        void c.viewerRead(viewer);
        await flush();
        c.pages[0]!.fail(new Error("HTTP 500"));
        await flush();
        expect(
            urls().filter((url) => url === "page-11").length,
            "case 4 control: the unranked older read's error page is read again",
        ).toBe(2);
    });
});

// #529: a scan that stopped on an error page, or that a fence end replaced, must reach the state
// it really has in every open view, without reading the error page again and again.
describe("#529: a stopped scan stays stopped, and a fence end keeps the newer Refresh's hooks", () => {
    let c: ReturnType<typeof setup>;
    beforeEach(() => {
        setE2eControlChannelActive(true);
        // The detail service keeps the clock it was built with, so it is built on the fake one.
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        c = setup();
    });
    afterEach(() => {
        for (const loop of c.loops) loop.dispose();
        c.fences.dispose();
        vi.useRealTimers();
        setE2eControlChannelActive(false);
    });

    const urls = () => c.pages.map((page) => page.url);
    type Asker = Pick<ReturnType<typeof c.view>, "ask">;
    const errorPageReads = () => urls().filter((url) => url === "page-11").length;
    const jobIds = (detail: CommitCiDetail | undefined) =>
        detail?.runs.flatMap((run) => run.jobs.map((job) => job.id));
    const advance = async (ms: number) => {
        vi.advanceTimersByTime(ms);
        await flush();
    };
    /** Fails the newest read of run 1's page; one that already ended keeps its answer. */
    const failErrorPage = async () => {
        c.pages
            .filter((page) => page.url === "page-11")
            .at(-1)!
            .fail(new Error("HTTP 500"));
        await flush();
    };
    const landRun2 = async () => {
        for (const page of c.pages.filter((each) => each.url === "page-21")) {
            page.land({ failed: [] });
        }
        await flush();
    };

    it("#529 case A: a stopped scan's error page is not read again when its entry expires between ladder rungs", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
        await failErrorPage();
        expect(
            states(a.last()),
            "setup: run 1's scan stopped, run 2's keeps the ladder on",
        ).toEqual(["stopped", "running"]);
        for (const delay of PENDING_CHECK_RETRY_DELAYS_MS) {
            await advance(delay);
            await failErrorPage();
        }
        expect(
            vi.mocked(c.provider.getDetail!).mock.calls.length,
            "setup: the entry expired, so a rung fetched the commit afresh",
        ).toBeGreaterThan(1);
        const reads = errorPageReads();
        await landRun2();
        expect(
            { reads, states: states(a.last()) },
            "case A: the error page is read once and its scan stays stopped",
        ).toEqual({ reads: 1, states: ["stopped", "done"] });
    });

    it("#529 case B: an older Refresh whose fence end returns true leaves the scan to the view's newer Refresh, which ends done", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
        const fenceEnd = deferred<boolean>();
        vi.spyOn(c.fences, "fenceFor").mockReturnValueOnce({ targetId: "9" } as never);
        vi.spyOn(c.fences, "endByUserRefresh").mockImplementationOnce(() => fenceEnd.promise);
        // 1. The older Refresh parks at its fence end.
        const older = a.ask(true);
        await flush();
        // 2. The newer Refresh fails while the scans run, so its hooks are listed.
        c.failRefresh(true);
        await a.ask(true);
        await flush();
        c.failRefresh(false);
        expect(a.last()?.refreshError, "setup: A's newer Refresh failed").toBeDefined();
        expect(c.listedCounts(), "setup: the newer Refresh's hooks are listed").toEqual([1]);
        // 3. The fence end drops the commit; the older Refresh then fetches it and starts its scans.
        const before = c.pages.length;
        fenceEnd.resolve(true);
        await older;
        await flush();
        const restarted = c.pages.slice(before);
        expect(
            restarted.map((page) => page.url),
            "setup: the older Refresh's fetch started both scans",
        ).toEqual(["page-11", "page-21"]);
        const delivered = c.delivered.length;
        for (const page of c.pages.slice(0, before)) page.land({ failed: [] });
        await flush();
        expect(
            c.delivered.slice(delivered).map(states),
            "case B: no page asked before the drop reaches A's kept hooks",
        ).toEqual([]);
        for (const page of restarted) page.land({ failed: [] });
        await flush();
        expect(states(a.last()), "case B: A sees both scans end").toEqual(["done", "done"]);
    });

    it.each([
        { first: "a ranked", then: "an unranked", ranked: true },
        { first: "an unranked", then: "a ranked", ranked: false },
    ])(
        "#529: an error page $first reader asked for is read again by $then one",
        async ({ ranked }) => {
            if (ranked) void c.view().ask(false);
            else await c.viewerRead({});
            await flush();
            if (ranked) await c.viewerRead({});
            else void c.view().ask(false);
            await flush();
            await failErrorPage();
            expect(errorPageReads(), "the newer reader reads the error page again").toBe(2);
        },
    );

    it.each([
        { action: "rerunFailed", evidence: "runAttempt", was: "failure", next: { attempt: 2 } },
        { action: "cancel", evidence: "cancelled", was: "running", next: { state: "cancelled" } },
    ] as const)(
        "#529 case B: after a $action, no page asked before it reaches the open view, which sees the new scans end",
        async ({ action, evidence, was, next }) => {
            const job = (id: string) => ({
                id,
                logicalId: id,
                name: id,
                checkName: id,
                state: "failure",
                steps: [],
            });
            let acted = false;
            vi.mocked(c.provider.getDetail!).mockImplementation(async () => {
                const detail = twoRuns() as CommitCiDetailData & {
                    scanCursors: { runAttempt: number }[];
                };
                Object.assign(detail.runs[0]!, { state: was }, acted && next);
                if (acted && "attempt" in next) detail.scanCursors[0]!.runAttempt = next.attempt;
                return detail;
            });
            Object.assign(c.provider, {
                capabilities: { ...c.provider.capabilities, [action]: true },
                actionEvidence: () => evidence,
                runAction: async (_ref: unknown, _request: unknown, send: () => Promise<void>) => {
                    await send();
                    acted = true;
                },
            });
            const a = c.view();
            void a.ask(false);
            await flush();
            expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
            expect(await c.act(action), "setup: the action was sent").toEqual({ outcome: "ok" });
            await flush();
            const asked = c.pages.slice(2);
            expect(
                asked.map((page) => page.url),
                "setup: the read after the action started both scans again",
            ).toEqual(["page-11", "page-21"]);
            const delivered = c.delivered.length;
            for (const page of c.pages.slice(0, 2)) page.land({ failed: [job("old")] });
            await flush();
            expect(
                c.delivered.slice(delivered).map(states),
                "case B: no page asked before the action reaches A",
            ).toEqual([]);
            for (const page of asked) page.land({ failed: [job(`new ${page.runId}`)] });
            await flush();
            await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            expect(
                { states: states(a.last()), jobs: jobIds(a.last()) },
                "case B: A sees the new scans end, with only their jobs",
            ).toEqual({ states: ["done", "done"], jobs: ["new 1", "new 2"] });
        },
    );

    // Codex review of #529, round 5: a page that landed before a re-run, whose post still waits on
    // the merge rule when the re-run drops the commit.
    it.each([
        { when: "before", late: false },
        { when: "after", late: true },
    ])(
        "#529 case B: a page landed before a re-run and posted $when the new scans end never replaces them",
        async ({ late }) => {
            const job = (id: string) => ({ id, logicalId: id, name: id, checkName: id });
            Object.assign(c.provider, {
                capabilities: { ...c.provider.capabilities, rerunFailed: true },
                actionEvidence: () => "runAttempt",
                runAction: (_ref: unknown, _request: unknown, send: () => Promise<void>) => send(),
            });
            const a = c.view();
            void a.ask(false);
            await flush();
            c.holdNextReads(1);
            c.pages[0]!.land({ failed: [job("old")] });
            await flush();
            expect(c.held.length, "setup: the old page's post waits").toBe(1);
            expect(await c.act("rerunFailed"), "setup: the re-run was sent").toEqual({
                outcome: "ok",
            });
            await flush();
            const postOld = async () => {
                const delivered = c.delivered.length;
                c.held[0]!();
                await flush();
                // After the new scans' end reached A (#533), the older post is dropped on its way.
                expect(c.delivered.length - delivered, "setup: the old page's post").toBe(
                    late ? 0 : 1,
                );
            };
            if (!late) await postOld();
            const asked = c.pages.slice(2);
            expect(asked.length, "setup: both scans started again").toBe(2);
            for (const page of asked) page.land({ failed: [job(`new ${page.runId}`)] });
            await flush();
            await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            if (late) await postOld();
            expect(
                { states: states(a.last()), jobs: jobIds(a.last()) },
                "case B: A ends on the new scans' jobs only",
            ).toEqual({ states: ["done", "done"], jobs: ["new 1", "new 2"] });
        },
    );

    it("#529 case B: an invalidation drops the hooks of closed views, so the list cannot grow", async () => {
        void c.view().ask(false);
        await flush();
        void c.view().ask(false);
        await flush();
        expect(c.requesterCounts(), "setup: both open views wait for pages").toEqual([2]);
        c.loops[1]!.dispose();
        await c.invalidate();
        expect(c.requesterCounts(), "only the open view's hooks are kept").toEqual([1]);
        c.loops[0]!.dispose();
        await c.invalidate();
        expect(c.requesterCounts(), "with no view open, the commit keeps no list").toEqual([]);
    });

    it("#529 case B: a sign-out or settings change still drops the hooks of open views too", async () => {
        void c.view().ask(false);
        await flush();
        expect(c.requesterCounts(), "setup: the open view waits for pages").toEqual([1]);
        c.clearCaches();
        expect(c.requesterCounts(), "a clear keeps no hooks").toEqual([]);
    });

    it("#529 case C: two open views' staggered ladders do not keep reading an error page", async () => {
        const a = c.view();
        const b = c.view();
        void a.ask(false);
        await flush();
        expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
        // B's ladder runs one second behind A's, so each error lands after the other view asked.
        await advance(1_000);
        void b.ask(false);
        await flush();
        await failErrorPage();
        // Rungs before the entry's 30 s expiry, so no fresh fetch (case A) plays a part.
        for (const delay of PENDING_CHECK_RETRY_DELAYS_MS.slice(0, 2)) {
            await advance(delay - 1_000);
            await failErrorPage();
            await advance(1_000);
            await failErrorPage();
        }
        const reads = errorPageReads();
        await landRun2();
        // The view that is not told of the last page learns it from its next rung.
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[2]);
        expect(
            vi.mocked(c.provider.getDetail!).mock.calls.length,
            "setup: every rung read the cached entry",
        ).toBe(1);
        expect(reads, "case C: the error page is read once for both views").toBe(1);
        expect(
            [states(a.last()), states(b.last())],
            "case C: both views show run 1's scan stopped and run 2's done",
        ).toEqual([
            ["stopped", "done"],
            ["stopped", "done"],
        ]);
    });

    it("#529 control: an explicit Refresh reads a stopped scan's error page again and sees it end", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await failErrorPage();
        expect(states(a.last()), "setup: run 1's scan stopped").toEqual(["stopped", "running"]);
        void a.ask(true);
        await flush();
        expect(errorPageReads(), "control: the Refresh reads the error page again").toBe(2);
        c.pages
            .filter((page) => page.url === "page-11")
            .at(-1)!
            .land({ failed: [] });
        await landRun2();
        expect(states(a.last()), "control: A sees both scans end").toEqual(["done", "done"]);
    });

    /** Advances A's ladder past the entry's 30 s expiry; `last` runs right before that rung. */
    const pastExpiry = async (last: () => void = () => {}) => {
        for (const delay of PENDING_CHECK_RETRY_DELAYS_MS.slice(0, 3)) await advance(delay);
        last();
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[3]);
    };
    const detailReads = () => vi.mocked(c.provider.getDetail!).mock.calls.length;

    it("#529 case A: views opened after the entry expired show the scan stopped and read no error page", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await failErrorPage();
        await landRun2();
        await advance(31_000);
        const landFetch = c.holdNextDetail();
        const later = [c.view(), c.view()];
        for (const view of later) {
            void view.ask(false);
            await flush();
        }
        landFetch(twoRuns());
        await flush();
        expect(detailReads(), "setup: the second view joined the first one's fetch").toBe(2);
        expect(
            { reads: errorPageReads(), states: later.map((view) => states(view.last())) },
            "case A: neither the fetch nor the view that joined it retries the scan",
        ).toEqual({
            reads: 1,
            states: [
                ["stopped", "done"],
                ["stopped", "done"],
            ],
        });
    });

    // Fable review of #529: the HEAD monitor's timer and the CI actions force their reads too.
    it("#529 case A: the read a re-run makes before it is sent leaves the scan stopped", async () => {
        const send = deferred<void>();
        Object.assign(c.provider, {
            capabilities: { ...c.provider.capabilities, rerunFailed: true },
            actionEvidence: () => "runAttempt",
            runAction: () => send.promise,
        });
        const a = c.view();
        void a.ask(false);
        await flush();
        await failErrorPage();
        const reads = detailReads();
        const rerun = c.act("rerunFailed");
        await flush();
        expect(detailReads(), "setup: the re-run read the detail first").toBe(reads + 1);
        expect(errorPageReads(), "case A: that read is no Refresh").toBe(1);
        send.resolve();
        await rerun;
    });

    // Codex review of #529, round 10: the read after a re-run waits on the account while B's read
    // fetches the new attempt, whose page fails.
    it("#529 case A: the read a re-run makes after it is sent leaves a scan stopped meanwhile", async () => {
        let sent = false;
        let accountReads = 0;
        const accountWait = deferred<void>();
        const accountKey = c.provider.accountKey!;
        Object.assign(c.provider, {
            capabilities: { ...c.provider.capabilities, rerunFailed: true },
            actionEvidence: () => "runAttempt",
            runAction: async (_ref: unknown, _request: unknown, send: () => Promise<void>) => {
                await send();
                sent = true;
            },
            // The first read after the send is the invalidation's; the next two are the re-reads'.
            accountKey: async (target: never) => {
                if (sent && ++accountReads > 1 && accountReads <= 3) await accountWait.promise;
                return accountKey(target);
            },
        });
        vi.mocked(c.provider.getDetail!).mockImplementation(async () => {
            const detail = twoRuns();
            const attempt = sent ? 2 : 1;
            Object.assign(detail.runs[0]!, { attempt });
            Object.assign((detail as unknown as { scanCursors: object[] }).scanCursors[0]!, {
                runAttempt: attempt,
            });
            return detail;
        });
        const a = c.view();
        void a.ask(false);
        await flush();
        const rerun = c.act("rerunFailed");
        await flush();
        expect(accountReads, "setup: the re-run's own reads wait").toBe(3);
        const b = c.view();
        void b.ask(false);
        await flush();
        await failErrorPage();
        await landRun2();
        const reads = errorPageReads();
        const fetches = detailReads();
        accountWait.resolve();
        await rerun;
        await flush();
        expect(detailReads(), "setup: the re-run read the detail again").toBe(fetches + 1);
        expect(errorPageReads(), "case A: that read is no Refresh").toBe(reads);
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        expect({ reads: errorPageReads(), states: states(b.last()) }).toEqual({
            reads,
            states: ["stopped", "done"],
        });
    });

    // Codex review of #529, round 8.
    it("#529 case A: the HEAD monitor's reads leave the scan stopped when they drop the detail first", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await failErrorPage();
        await landRun2();
        const reads = [];
        for (let poll = 0; poll < 3; poll += 1) {
            await c.invalidateDetail();
            await c.timedRead();
            await flush();
            reads.push(errorPageReads());
            await failErrorPage();
            await landRun2();
        }
        expect(reads, "case A: no poll reads the error page again").toEqual([1, 1, 1]);
        await c.invalidateDetail();
        void a.ask(true);
        await flush();
        expect(errorPageReads(), "the user's Refresh still does").toBe(2);
        await failErrorPage();
        await c.invalidate();
        void a.ask(false);
        await flush();
        expect(errorPageReads(), "a re-run's invalidation still starts over").toBe(3);
    });

    it("#529: a Refresh whose fetch the HEAD monitor drops still reads the error page again, once", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await failErrorPage();
        await landRun2();
        expect(
            { reads: errorPageReads(), states: states(a.last()) },
            "setup: run 1's scan stopped on its error page",
        ).toEqual({ reads: 1, states: ["stopped", "done"] });
        const landFetch = c.holdNextDetail();
        void a.ask(true);
        await flush();
        await c.invalidateDetail();
        landFetch(twoRuns());
        await flush();
        expect(detailReads(), "setup: the dropped fetch was asked again").toBe(3);
        expect(errorPageReads(), "the click is not lost").toBe(2);
        await failErrorPage();
        await landRun2();
        for (const delay of PENDING_CHECK_RETRY_DELAYS_MS) await advance(delay);
        expect(
            { reads: errorPageReads(), states: states(a.last()) },
            "one click reads it again once",
        ).toEqual({ reads: 2, states: ["stopped", "done"] });
    });

    it("#529: a view whose newer Refresh failed still sees the scans end after the HEAD monitor's drop", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        const fenceEnd = deferred<boolean>();
        vi.spyOn(c.fences, "fenceFor").mockReturnValueOnce({
            targetId: "9",
            action: "rerunFailed",
            notSeen: false,
        });
        vi.spyOn(c.fences, "endByUserRefresh").mockImplementationOnce(() => fenceEnd.promise);
        // The older Refresh parks at its fence end, and the newer one fails while the scans run.
        const older = a.ask(true);
        await flush();
        c.failRefresh(true);
        await a.ask(true);
        c.failRefresh(false);
        await c.invalidateDetail();
        await flush();
        expect(states(a.last()), "setup: the drop shows A its scans stopped").toEqual([
            "stopped",
            "stopped",
        ]);
        const before = c.pages.length;
        fenceEnd.resolve(false);
        await older;
        await flush();
        const restarted = c.pages.slice(before);
        expect(
            restarted.map((page) => page.url),
            "setup: the older Refresh's fetch started both scans",
        ).toEqual(["page-11", "page-21"]);
        for (const page of restarted) page.land({ failed: [] });
        await flush();
        for (const delay of PENDING_CHECK_RETRY_DELAYS_MS) await advance(delay);
        expect(states(a.last()), "A sees both scans end").toEqual(["done", "done"]);
    });

    // `drop`: the HEAD monitor drops the detail before B's Refresh, as it does before each timed read.
    it.each([false, true])(
        "#533: a view resting on a stopped scan sees another view's Refresh finish it (monitor drop: %s)",
        async (drop) => {
            const a = c.view();
            void a.ask(false);
            await flush();
            await failErrorPage();
            await landRun2();
            await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            expect(states(a.last()), "setup: A rests").toEqual(["stopped", "done"]);
            if (drop) await c.invalidateDetail();
            const b = c.view();
            void b.ask(true);
            await flush();
            for (const page of c.pages) page.land({ failed: [] });
            await flush();
            for (const delay of PENDING_CHECK_RETRY_DELAYS_MS) await advance(delay);
            expect(states(b.last()), "setup: B sees both scans end").toEqual(["done", "done"]);
            expect(states(a.last()), "A sees the scan end without asking").toEqual([
                "done",
                "done",
            ]);
        },
    );

    /** `a` rests: run 1's scan stopped on an error page, run 2's ended, and no re-check waits. */
    const rest = async (a: View, run2: "done" | "stopped" = "done") => {
        void a.ask(false);
        await flush();
        await failErrorPage();
        if (run2 === "done") await landRun2();
        else c.pages[1]!.fail(new Error("HTTP 500"));
        await flush();
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        expect(states(a.last()), "setup: A rests").toEqual(["stopped", run2]);
        a.post.mockClear();
    };
    const refreshBy = async (view: View) => {
        void view.ask(true);
        await flush();
    };
    /** Lands the newest page asked for a run. */
    const landNewest = async (runId: string, page: object = { failed: [] }) => {
        c.pages
            .filter((each) => each.runId === runId)
            .at(-1)!
            .land(page);
        await flush();
    };
    const nextPage = (url: string) => ({ runId: "1", runAttempt: 1, runName: "CI 1", url });
    /** Each update handed over reads the merge rule, which fails here and so is never cached. */
    const handedOver = () => vi.mocked(c.gitOps.readDefaultBranch).mock.calls.length;

    it("#533: a resting view is told once, at the end of another view's ten-page search, and asks for nothing", async () => {
        const a = c.view();
        await rest(a);
        const b = c.view();
        const reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
        try {
            await refreshBy(b);
            for (let n = 1; n <= 10; n += 1) {
                await advance(5_000);
                expect(a.post, `A hears nothing before page ${n}`).not.toHaveBeenCalled();
                await landNewest("1", {
                    failed: [],
                    ...(n < 10 && { next: nextPage(`page-1${n}-next`) }),
                });
            }
            for (const delay of PENDING_CHECK_RETRY_DELAYS_MS) await advance(delay);
            // Three detail reads: A's, B's Refresh, B's re-check past the entry's 30 s. The page
            // asked twice is the error page, which B's Refresh reads again.
            expect(
                {
                    posts: a.post.mock.calls.length,
                    states: states(a.last()),
                    readsByA: reads.mock.calls.filter(([, options]) => {
                        return (options as { viewer?: object }).viewer === c.loops[0];
                    }).length,
                    detailReads: detailReads(),
                    pages: urls().slice(2).length,
                    pagesAskedTwice: urls().length - new Set(urls()).size,
                },
                "A is told once; the requests are those main sends for B alone",
            ).toEqual({
                posts: 1,
                states: ["done", "done"],
                readsByA: 0,
                detailReads: 3,
                pages: 10,
                pagesAskedTwice: 1,
            });
        } finally {
            reads.mockRestore();
        }
    });

    it("#533: a resting view is told when another view's search stops on an error again, and no page is re-read", async () => {
        const a = c.view();
        await rest(a);
        await refreshBy(c.view());
        const job = { id: "new", logicalId: "new", name: "new", checkName: "new" };
        await landNewest("1", { failed: [job], next: nextPage("page-12") });
        c.pages.at(-1)!.fail(new Error("HTTP 502"));
        await flush();
        expect(
            [a.post.mock.calls.length, states(a.last()), jobIds(a.last())],
            "A is told where the search stopped",
        ).toEqual([1, ["stopped", "done"], ["new"]]);
        for (const delay of PENDING_CHECK_RETRY_DELAYS_MS) await advance(delay);
        expect(
            [a.post.mock.calls.length, urls().filter((url) => url === "page-12").length],
            "nothing reads the page again without a click",
        ).toEqual([1, 1]);
    });

    it.each(["running", "paused"])(
        "#533: with another search still %s, a resting view is told once, when the last one ends",
        async (second) => {
            const a = c.view();
            await rest(a, "stopped");
            const b = c.view();
            await refreshBy(b);
            if (second === "paused") {
                await landNewest("2", { pausedUntil: Date.now() + 10_000 });
            }
            await landNewest("1");
            expect(states(b.last()), "setup: only run 1's search ended").toEqual(["done", second]);
            expect(a.post, "A is not told at the first end").not.toHaveBeenCalled();
            await advance(10_000);
            await landNewest("2");
            for (const delay of PENDING_CHECK_RETRY_DELAYS_MS) await advance(delay);
            expect(
                [a.post.mock.calls.length, states(a.last())],
                "A is told once, at the last end",
            ).toEqual([1, ["done", "done"]]);
        },
    );

    it("#533: newer data clears a resting view's own failed-Refresh error", async () => {
        const a = c.view();
        await rest(a);
        c.failRefresh(true);
        await refreshBy(a);
        c.failRefresh(false);
        expect(a.last()?.refreshError, "setup: A shows its own error").toBe("forge unreachable");
        a.post.mockClear();
        await refreshBy(c.view());
        await landNewest("1");
        expect(
            [a.post.mock.calls.length, states(a.last()), a.last()?.refreshError],
            "A shows the newer data without the old error",
        ).toEqual([1, ["done", "done"], undefined]);
    });

    // A's failed Refresh is listed. With a re-check since, A also holds a plain requester.
    it.each([false, true])(
        "#533: a view told through its failed Refresh gets the last page once and keeps its error (re-check: %s)",
        async (recheck) => {
            const a = c.view();
            void a.ask(false);
            await flush();
            c.failRefresh(true);
            await refreshBy(a);
            c.failRefresh(false);
            if (recheck) await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            const b = c.view();
            void b.ask(false);
            await flush();
            await landNewest("1");
            a.post.mockClear();
            b.post.mockClear();
            const before = handedOver();
            await landNewest("2");
            expect(
                [a, b].map((view) => [
                    view.post.mock.calls.length,
                    states(view.last()),
                    view.last()?.refreshError,
                ]),
                "each view gets the page once, and A's error stays on the same data",
            ).toEqual([
                [1, ["done", "done"], "forge unreachable"],
                [1, ["done", "done"], undefined],
            ]);
            if (!recheck) expect(handedOver() - before, "one update for each view").toBe(2);
        },
    );

    it("#533: a resting view is told when the newest view is itself told through its failed Refresh", async () => {
        const a = c.view();
        await rest(a);
        const b = c.view();
        await refreshBy(b);
        c.failRefresh(true);
        await refreshBy(b);
        c.failRefresh(false);
        expect(c.listedCounts(), "setup: B's failed Refresh is listed").toEqual([1]);
        b.post.mockClear();
        await landNewest("1");
        expect(
            [a, b].map((view) => [
                view.post.mock.calls.length,
                states(view.last()),
                view.last()?.refreshError,
            ]),
            "each view gets the last page once, and only B shows B's error",
        ).toEqual([
            [1, ["done", "done"], undefined],
            [1, ["done", "done"], "forge unreachable"],
        ]);
    });

    it("#533: a closed view is not told that another view's search ended", async () => {
        const a = c.view();
        await rest(a);
        const b = c.view();
        await refreshBy(b);
        c.loops[0]!.dispose();
        b.post.mockClear();
        const before = handedOver();
        await landNewest("1");
        expect(
            [a.post.mock.calls.length, b.post.mock.calls.length, handedOver() - before],
            "only B gets the page, once",
        ).toEqual([0, 1, 1]);
    });

    /** `view`'s Refresh fetches a newer entry, whose save waits until the returned call. */
    const refreshWithSaveHeld = async (view: View) => {
        let resume: (() => void) | undefined;
        const provider = c.provider as unknown as { accountKey: () => Promise<string> };
        const accountKey = provider.accountKey;
        provider.accountKey = async () => {
            if (!resume && new Error().stack?.includes("confirmSaved")) {
                await new Promise<void>((done) => (resume = done));
            }
            return accountKey();
        };
        await refreshBy(view);
        expect(resume, "setup: the newer entry's save waits").toBeDefined();
        return resume!;
    };
    /** The posts that showed `view` run 1's scan at its end. */
    const ends = (view: View) =>
        view.post.mock.calls
            .map(([message]) => states(message.detail))
            .filter((shown) => shown?.[0] === "done");

    it.each([true, false])(
        "#533: a last page that lands during a save reaches a resting view only if the save passes (%s)",
        async (passes) => {
            const a = c.view();
            await rest(a);
            const b = c.view();
            await refreshBy(b);
            const resume = await refreshWithSaveHeld(b);
            await landNewest("1");
            expect(a.post, "nothing is posted while the save waits").not.toHaveBeenCalled();
            if (!passes) c.signInElsewhere("admin");
            // Both updates wait on the merge rule, so B's own reply is posted first.
            else c.holdNextReads(2);
            resume();
            await flush();
            for (const release of c.held) release();
            await flush();
            expect(ends(a), "A is told once the save passed, else not at all").toEqual(
                passes ? [["done", "done"]] : [],
            );
            if (passes) {
                expect(c.held.length, "setup: the updates to A and B waited").toBe(2);
                expect(ends(b), "B's reply and its update are one post").toEqual([
                    ["done", "done"],
                ]);
            }
        },
    );

    it.each(["before", "after"])(
        "#533: a Refresh that joined a save is shown the held last page once, its update arriving %s its reply",
        async (order) => {
            const a = c.view();
            await rest(a);
            const b = c.view();
            await refreshBy(b);
            const resume = await refreshWithSaveHeld(b);
            await refreshBy(a);
            const newest = c.view();
            void newest.ask(false);
            await flush();
            expect(detailReads(), "setup: A's Refresh joined B's fetch").toBe(3);
            await landNewest("1");
            if (order === "after") c.holdNextReads(3);
            resume();
            await flush();
            for (const release of c.held) release();
            await flush();
            expect([a, b, newest].map(ends), "each view is shown the end once").toEqual([
                [["done", "done"]],
                [["done", "done"]],
                [["done", "done"]],
            ]);
        },
    );

    // Both leave a run shown stopped that no Refresh retried.
    it.each([
        {
            last: "its run changed",
            page: { error: "changed", runChanged: true },
            end: ["stopped", "done"],
        },
        {
            last: "beside a run with no scan",
            page: { failed: [] },
            end: ["done", "stopped"],
        },
    ])(
        "#533: a Refresh that joined a save is shown a held last page once: $last",
        async ({ page, end }) => {
            const a = c.view();
            await rest(a);
            const b = c.view();
            await refreshBy(b);
            const next = twoRuns();
            if (end[1] === "stopped") {
                Object.assign(next.runs[1]!, { failedScan: { state: "stopped", found: 0 } });
                Object.assign(next, { scanCursors: next.scanCursors!.slice(0, 1) });
            }
            c.holdNextDetail()(next);
            const resume = await refreshWithSaveHeld(b);
            await refreshBy(a);
            void c.view().ask(false);
            await flush();
            await landNewest("1", page);
            resume();
            await flush();
            expect(
                a.post.mock.calls.map(([message]) => states(message.detail)),
                "A is shown the end once",
            ).toEqual([end]);
        },
    );

    // The last page lands 0 to 11 steps after the save passes, so also between the fetch's end and
    // the joined Refresh's reply.
    it.each(["the update", "the reply"])(
        "#533: a Refresh that joined a save shows a last page landing right after it once, %s held",
        async (held) => {
            for (let steps = 0; steps < 12; steps += 1) {
                for (const loop of c.loops) loop.dispose();
                c = setup();
                const a = c.view();
                void a.ask(false);
                await flush();
                await landRun2();
                const resume = await refreshWithSaveHeld(c.view());
                if (held === "the reply") c.holdNextReads(1);
                await refreshBy(a);
                expect(detailReads(), "setup: A's Refresh joined the fetch").toBe(2);
                void c.view().ask(false);
                await flush();
                if (held === "the update") c.holdNextReads(3);
                resume();
                for (let step = 0; step < steps; step += 1) await Promise.resolve();
                await landNewest("1");
                expect(c.held.length, "setup: a post waits").toBeGreaterThan(0);
                for (const release of c.held) release();
                await flush();
                expect(ends(a), `landed after ${steps} steps`).toEqual([["done", "done"]]);
            }
        },
    );

    it.each(["rerunFailed", "cancel", "sign-in"] as const)(
        "#533: a %s between the last page and its posts leaves no view on the old end as current",
        async (change) => {
            vi.mocked(c.provider.getDetail!).mockImplementation(async () => {
                const detail = twoRuns();
                // Only a run still going can be cancelled.
                if (change === "cancel") Object.assign(detail.runs[0]!, { state: "running" });
                return detail;
            });
            Object.assign(c.provider, {
                capabilities: { ...c.provider.capabilities, rerunFailed: true, cancel: true },
                actionEvidence: () => (change === "cancel" ? "cancelled" : "runAttempt"),
                runAction: (_ref: unknown, _request: unknown, send: () => Promise<void>) => send(),
            });
            const a = c.view();
            await rest(a);
            await refreshBy(c.view());
            c.holdNextReads(2);
            await landNewest("1");
            expect(c.held.length, "setup: the posts to A and B wait").toBe(2);
            if (change === "sign-in") {
                c.signInHere();
                c.clearCaches();
            } else {
                expect(await c.act(change), "setup: the action was sent").toEqual({
                    outcome: "ok",
                });
            }
            for (const release of c.held) release();
            await flush();
            expect(
                a.post.mock.calls
                    .map(([message]) => message.detail as CommitCiDetail)
                    .filter((detail) => states(detail)?.[0] === "done")
                    .filter((detail) => !detail.mayBeOld && !detail.actionFence),
                "A is not shown the old end as current",
            ).toEqual([]);
        },
    );

    // The monitor drops the detail to read it afresh, not because the commit changed: the end is
    // still the newest known, and no later post would bring it.
    it("#533: a monitor drop between the last page and its posts still tells both views of the end", async () => {
        const a = c.view();
        await rest(a);
        const b = c.view();
        await refreshBy(b);
        c.holdNextReads(2);
        await landNewest("1");
        await c.invalidateDetail();
        for (const release of c.held) release();
        await flush();
        expect([a, b].map((view) => states(view.last()))).toEqual([
            ["done", "done"],
            ["done", "done"],
        ]);
    });

    it("#529 case A: the HEAD monitor's timed reads leave the scan stopped", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await failErrorPage();
        await c.timedRead();
        const landFetch = c.holdNextDetail();
        void c.timedRead();
        void c.timedRead();
        await flush();
        landFetch(twoRuns());
        await flush();
        expect(detailReads(), "setup: each timed read fetched, and the last joined one").toBe(3);
        await landRun2();
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        expect(
            { reads: errorPageReads(), states: states(a.last()) },
            "case A: no timed read reads the error page again",
        ).toEqual({ reads: 1, states: ["stopped", "done"] });
        void a.ask(true);
        await flush();
        expect(errorPageReads(), "the user's Refresh still does").toBe(2);
    });

    it("#529 case A: a Refresh clicked while an ordinary fetch is out still retries the stopped scan", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await failErrorPage();
        let landFetch!: (detail: CommitCiDetailData) => void;
        await pastExpiry(() => (landFetch = c.holdNextDetail()));
        expect(detailReads(), "setup: a rung's ordinary fetch is out").toBe(2);
        void a.ask(true);
        await flush();
        landFetch(twoRuns());
        await flush();
        expect(detailReads(), "setup: the Refresh joined that fetch").toBe(2);
        expect(errorPageReads(), "case A: the Refresh reads the error page again").toBe(2);
        expect(states(a.last()), "case A: the Refresh shows the scan running again").toEqual([
            "running",
            "running",
        ]);
        c.pages.at(-1)!.land({ failed: [] });
        await landRun2();
        expect(states(a.last()), "case A: A sees both scans end").toEqual(["done", "done"]);
    });

    it("#529 case A: after Refreshes that fail, the error stays shown and no automatic re-check retries the scan", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await failErrorPage();
        // The second Refresh joins the first one's fetch, which fails for both.
        let failFetch!: (error: Error) => void;
        vi.mocked(c.provider.getDetail!).mockImplementationOnce(
            () => new Promise((_resolve, reject) => (failFetch = reject)),
        );
        void a.ask(true);
        await flush();
        void a.ask(true);
        await flush();
        failFetch(new Error("forge unreachable"));
        await flush();
        expect(detailReads(), "setup: both Refreshes shared one fetch").toBe(2);
        expect(states(a.last()), "case A: a Refresh that fails retries nothing").toEqual([
            "stopped",
            "running",
        ]);
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        expect(a.last()?.refreshError, "the failed Refresh's error stays shown").toBeDefined();
        for (const delay of PENDING_CHECK_RETRY_DELAYS_MS.slice(1, 4)) await advance(delay);
        expect(detailReads(), "setup: a rung fetched the commit afresh").toBe(3);
        await landRun2();
        const before = detailReads();
        await advance(10 * 60_000);
        expect(
            { reads: errorPageReads(), states: states(a.last()), more: detailReads() - before },
            "case A: the scan stays stopped, and nothing is read once no scan runs",
        ).toEqual({ reads: 1, states: ["stopped", "done"], more: 0 });
    });

    it.each([
        { what: "a re-run", end: { error: "HTTP 500" }, attempt: 2 },
        { what: "a run that changed", end: { runChanged: true, error: "changed" }, attempt: 1 },
    ])(
        "#529 case A: $what starts a new scan on the next fresh fetch, without a click",
        async ({ end, attempt }) => {
            const a = c.view();
            void a.ask(false);
            await flush();
            c.pages[0]!.land(end);
            await flush();
            expect(states(a.last()), "setup: run 1's scan stopped").toEqual(["stopped", "running"]);
            vi.mocked(c.provider.getDetail!).mockImplementation(async () => {
                const detail = twoRuns() as CommitCiDetailData & {
                    scanCursors: { runAttempt: number }[];
                };
                Object.assign(detail.runs[0]!, { attempt });
                detail.scanCursors[0]!.runAttempt = attempt;
                return detail;
            });
            await pastExpiry();
            expect(errorPageReads(), "case A: the new scan reads its first page").toBe(2);
            c.pages.at(-1)!.land({ failed: [] });
            await landRun2();
            expect(states(a.last()), "case A: A sees both scans end").toEqual(["done", "done"]);
        },
    );

    it("#529 case C: an error page cut off by its own view closing is read again by the open view", async () => {
        const a = c.view();
        const b = c.view();
        void a.ask(false);
        await flush();
        void b.ask(false);
        await flush();
        c.loops[0]!.dispose();
        await failErrorPage();
        expect(errorPageReads(), "case C: the open view reads the closed view's page").toBe(2);
        for (const page of c.pages) page.land({ failed: [] });
        await flush();
        expect(states(b.last()), "case C: the open view sees both scans end").toEqual([
            "done",
            "done",
        ]);
    });

    it("#529 case C: another view's Refresh clicked while an error page is read reads it again", async () => {
        const a = c.view();
        const b = c.view();
        void a.ask(false);
        await flush();
        void b.ask(true);
        await flush();
        await failErrorPage();
        expect(errorPageReads(), "case C: B's Refresh reads the error page again").toBe(2);
        // The Refresh's own read is its answer: an error there stops the scan.
        await failErrorPage();
        expect(
            { reads: errorPageReads(), states: states(b.last()) },
            "case C: an error on the Refresh's own read stops the scan",
        ).toEqual({ reads: 2, states: ["stopped", "running"] });
    });

    // Codex review of #529, round 1: what may ask between a Refresh and the end of the page that
    // was being read when it was clicked.
    it.each([
        {
            who: "the Refresh's own re-check",
            ask: () => advance(PENDING_CHECK_RETRY_DELAYS_MS[0]),
        },
        { who: "the view's next poll", ask: (a: Asker) => a.ask(false) },
        { who: "another view", ask: (_a: Asker, b: Asker) => b.ask(false) },
    ])(
        "#529: a Refresh clicked while an error page is read is not lost when $who asks before the page ends",
        async ({ ask }) => {
            const a = c.view();
            const b = c.view();
            void a.ask(false);
            await flush();
            void a.ask(true);
            await flush();
            void ask(a, b);
            await flush();
            await failErrorPage();
            expect(errorPageReads(), "the Refresh reads the error page again").toBe(2);
            void ask(a, b);
            await flush();
            await failErrorPage();
            expect(errorPageReads(), "the same Refresh does not read it a third time").toBe(2);
        },
    );

    it("#529: a view that closes after its Refresh is no new click for the view still reading", async () => {
        const a = c.view();
        const b = c.view();
        void a.ask(true);
        await flush();
        void b.ask(false);
        await flush();
        c.pages[0]!.land({
            failed: [],
            next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
        });
        await flush();
        c.loops[0]!.dispose();
        // B's re-check drops the closed view's Refresh from the list.
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        expect(c.requesterCounts(), "setup: only B is listed").toEqual([1]);
        c.pages.at(-1)!.fail(new Error("HTTP 500"));
        await flush();
        expect(urls(), "the failed page is read once").toEqual(["page-11", "page-21", "page-12"]);
    });

    // Fable review of #529: on main B's own fetch started the scan again, so B ended done too.
    it.each([
        { reply: "before", late: false },
        { reply: "after", late: true },
    ])(
        "#529: a view whose fetch another view's Refresh joined follows the retried scan to its end, its reply landing $reply the retry",
        async ({ late }) => {
            const a = c.view();
            const b = c.view();
            void a.ask(false);
            await flush();
            await failErrorPage();
            await landRun2();
            await pastExpiry();
            const landFetch = c.holdNextDetail();
            // B's reply waits on the merge rule, so the post of the retried scan reaches B first.
            if (late) c.holdNextReads(1);
            void b.ask(false);
            await flush();
            expect(c.held.length, "setup: B's reply is held").toBe(late ? 1 : 0);
            void a.ask(true);
            await flush();
            const posted = a.post.mock.calls.length;
            landFetch(twoRuns());
            await flush();
            expect(errorPageReads(), "setup: A's Refresh retries the scan").toBe(2);
            expect(a.post.mock.calls.length - posted, "A is posted its reply once").toBe(1);
            c.held[0]?.();
            await flush();
            expect(states(b.last()), "B sees the scan running").toEqual(["running", "done"]);
            c.pages.at(-1)!.land({ failed: [] });
            await flush();
            await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
            expect({ a: states(a.last()), b: states(b.last()) }, "both views end done").toEqual({
                a: ["done", "done"],
                b: ["done", "done"],
            });
            expect(errorPageReads(), "one click reads the page once").toBe(2);
        },
    );

    // Codex review of #529, round 11.
    it.each([
        { what: "has no scan", first: [], next: [] },
        { what: "starts a changed run's scan over", first: [1], next: [2] },
    ])(
        "#529: a joined Refresh that restarts no stopped scan posts nothing to a view with a failed Refresh ($what)",
        async ({ first, next }) => {
            /** Run 1 with a scan of the given attempt, or with none. */
            const fetched = ([runAttempt]: number[]) => {
                const { scanCursors, ...detail } = twoRuns() as CommitCiDetailData & {
                    scanCursors: object[];
                };
                return {
                    ...detail,
                    ...(runAttempt && { scanCursors: [{ ...scanCursors[0]!, runAttempt }] }),
                } as CommitCiDetailData;
            };
            const a = c.view();
            const b = c.view();
            c.holdNextDetail()(fetched(first));
            void a.ask(false);
            await flush();
            if (first.length > 0) await failErrorPage();
            c.failRefresh(true);
            void a.ask(true);
            await flush();
            c.failRefresh(false);
            expect(a.last()?.refreshError, "setup: A shows its failed Refresh").toBeDefined();
            const posts = a.post.mock.calls.length;
            await pastExpiry();
            const landFetch = c.holdNextDetail();
            void b.ask(false);
            await flush();
            void b.ask(true);
            await flush();
            landFetch(fetched(next));
            await flush();
            expect(a.post.mock.calls.length - posts, "A is posted nothing").toBe(0);
            expect(a.last()?.refreshError, "A keeps its error").toBeDefined();
        },
    );

    it("#529: a Refresh whose answer is outdated on its way reads the error page again once", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        c.holdNextReads(1);
        void a.ask(true);
        await flush();
        expect(c.held.length, "setup: the Refresh waits on its merge rule").toBe(1);
        await failErrorPage();
        expect(errorPageReads(), "setup: the click reads the error page again").toBe(2);
        c.clearElsewhere();
        const fetches = detailReads();
        c.held[0]!();
        await flush();
        expect(detailReads(), "setup: the Refresh reads the detail again").toBe(fetches + 1);
        await failErrorPage();
        expect(errorPageReads(), "its second read is no second click").toBe(2);
    });

    it.each([
        { shown: "the detail", earlier: false },
        { shown: "an earlier failed read", earlier: true },
    ])(
        "#529: a Refresh over $shown that failed and is outdated on its way retries the stopped scan when it reads again",
        async ({ earlier }) => {
            const a = c.view();
            void a.ask(false);
            await flush();
            await failErrorPage();
            if (earlier) {
                // Run 2's scan ends first: a failed read keeps the detail while one runs (#531).
                await landRun2();
                await advance(31_000);
                c.failRefresh(true);
                void a.ask(false);
                await flush();
                expect(a.last()?.outcome, "setup: the earlier read failed").toBe("unavailable");
            }
            c.holdNextReads(1);
            c.failRefresh(true);
            void a.ask(true);
            await flush();
            expect(c.held.length, "setup: the failed Refresh waits on its merge rule").toBe(1);
            c.failRefresh(false);
            c.clearElsewhere();
            const fetches = detailReads();
            c.held[0]!();
            await flush();
            expect(detailReads(), "setup: the Refresh reads the detail again").toBe(fetches + 1);
            expect(errorPageReads(), "the click is not lost").toBe(2);
        },
    );

    // Codex review of #529, round 12: the HEAD refresh command names no view and no rank.
    it("#529: a HEAD refresh clicked while an error page is read is not lost when a view opens before the page ends", async () => {
        const a = c.view();
        const b = c.view();
        void a.ask(false);
        await flush();
        await landRun2();
        await c.refreshFor(() => true);
        void b.ask(false);
        await flush();
        await failErrorPage();
        expect(errorPageReads(), "the click reads the error page again").toBe(2);
        await failErrorPage();
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        expect(
            { reads: errorPageReads(), states: states(b.last()) },
            "once: its failure is every view's answer",
        ).toEqual({ reads: 2, states: ["stopped", "done"] });
    });

    it.each([
        { fetch: "its own fetch", joins: false },
        { fetch: "an ordinary fetch it joined", joins: true },
    ])(
        "#529: a Refresh whose retry fails before $fetch lands reads the error page once",
        async ({ joins }) => {
            const a = c.view();
            void a.ask(false);
            await flush();
            let landFetch!: (detail: CommitCiDetailData) => void;
            if (joins) await pastExpiry(() => (landFetch = c.holdNextDetail()));
            else landFetch = c.holdNextDetail();
            void a.ask(true);
            await flush();
            expect(detailReads(), "setup: one fetch is out").toBe(2);
            await failErrorPage();
            expect(errorPageReads(), "setup: the Refresh reads the error page again").toBe(2);
            await failErrorPage();
            landFetch(twoRuns());
            await flush();
            expect(
                { reads: errorPageReads(), states: states(a.last()), fetches: detailReads() },
                "one Refresh reads the error page again once",
            ).toEqual({ reads: 2, states: ["stopped", "running"], fetches: 2 });
        },
    );

    it("#529: a stopped scan stays stopped after an ordinary fetch that a Refresh joined fails, until the next Refresh", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await failErrorPage();
        await landRun2();
        await advance(31_000);
        let failFetch!: (error: Error) => void;
        vi.mocked(c.provider.getDetail!).mockImplementationOnce(
            () => new Promise((_resolve, reject) => (failFetch = reject)),
        );
        const b = c.view();
        void b.ask(false);
        await flush();
        void a.ask(true);
        await flush();
        failFetch(new Error("forge unreachable"));
        await flush();
        expect(detailReads(), "setup: the Refresh joined the failed fetch").toBe(2);
        await advance(16 * 60_000);
        void b.ask(false);
        await flush();
        expect(detailReads(), "setup: the commit was fetched again").toBe(3);
        expect(
            { reads: errorPageReads(), states: states(b.last()) },
            "the scan stays stopped without a click",
        ).toEqual({ reads: 1, states: ["stopped", "running"] });
        void b.ask(true);
        await flush();
        expect(errorPageReads(), "the next Refresh reads the error page again").toBe(2);
    });

    it("#529: every Refresh that joins one ordinary fetch shows the retried scan, and a done scan stays done", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await failErrorPage();
        await landRun2();
        await advance(31_000);
        const landFetch = c.holdNextDetail();
        void a.ask(false);
        await flush();
        const b = c.view();
        void b.ask(true);
        await flush();
        void a.ask(true);
        await flush();
        landFetch(twoRuns());
        await flush();
        expect(detailReads(), "setup: both Refreshes joined the ordinary fetch").toBe(2);
        expect(
            [states(a.last()), states(b.last())],
            "both Refreshes show run 1's scan running and run 2's done",
        ).toEqual([
            ["running", "done"],
            ["running", "done"],
        ]);
        expect(urls(), "only the error page is read again").toEqual([
            "page-11",
            "page-21",
            "page-11",
        ]);
        c.pages.at(-1)!.land({ failed: [] });
        await flush();
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        expect([states(a.last()), states(b.last())], "both see the scan end").toEqual([
            ["done", "done"],
            ["done", "done"],
        ]);
    });

    /**
     * #531 gap 1: A watches both scans, run 1's on its second page, when B's ordinary read finds
     * the entry past its 30 s and the provider fails. A's own rungs run at 3, 8, 18 and 38 s, so
     * B's read at 31 s falls between two of them. The provider answers again afterwards.
     */
    const failedBackgroundRead = async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        c.pages[0]!.land({
            failed: [],
            next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
        });
        await flush();
        expect(urls(), "setup: run 1's scan is on its second page").toEqual([
            "page-11",
            "page-21",
            "page-12",
        ]);
        for (const delay of PENDING_CHECK_RETRY_DELAYS_MS.slice(0, 3)) await advance(delay);
        await advance(13_000);
        expect(detailReads(), "setup: A's re-checks read the cached entry").toBe(1);
        const b = c.view();
        c.failRefresh(true);
        void b.ask(false);
        await flush();
        c.failRefresh(false);
        expect(detailReads(), "setup: B's ordinary read asked the provider, which failed").toBe(2);
        expect(states(a.last()), "setup: A still shows both scans running").toEqual([
            "running",
            "running",
        ]);
        return { a, b };
    };
    /** Reads as the log handler does: naming no view and no rank, and taking no updates. */
    const logRead = () =>
        c.readNoticing(
            () => true,
            () => {},
        );
    const landLastPages = async () => {
        for (const page of c.pages.slice(1)) page.land({ failed: [] });
        await flush();
    };

    it("#531 gap 1: the pages after another view's failed background read still reach the watching view", async () => {
        const { a } = await failedBackgroundRead();
        await landLastPages();
        // B asked last, so A is told once the last scan ends (#533). Its rung at 38 s reads no page.
        await advance(7_000);
        expect(
            { states: states(a.last()), urls: urls() },
            "gap 1: A sees both scans end, and no page is read twice",
        ).toEqual({ states: ["done", "done"], urls: ["page-11", "page-21", "page-12"] });
    });

    it("#531 gap 1: the watching view's next re-check after another view's failed background read keeps the scan and its place", async () => {
        const { a } = await failedBackgroundRead();
        await advance(7_000);
        expect(states(a.last()), "gap 1: A's re-check still shows both scans running").toEqual([
            "running",
            "running",
        ]);
        await landLastPages();
        expect(
            { states: states(a.last()), urls: urls() },
            "gap 1: A sees both scans end, and no page is read twice",
        ).toEqual({ states: ["done", "done"], urls: ["page-11", "page-21", "page-12"] });
    });

    it("#531 gap 1: a view whose own re-check fails keeps its tree and scan under the error, which the next good read clears", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await pastExpiry(() => c.failRefresh(true));
        expect(detailReads(), "setup: A's re-check asked the provider, which failed").toBe(2);
        expect(
            [states(a.last()), a.last()?.refreshError, a.last()?.error],
            "gap 1: A keeps both running scans and shows the error",
        ).toEqual([["running", "running"], "forge unreachable", undefined]);
        c.failRefresh(false);
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[4]);
        expect(detailReads(), "setup: A's next re-check asked the provider").toBe(3);
        expect(
            [states(a.last()), a.last()?.refreshError, urls()],
            "gap 1: the good read clears the error and reads no page again",
        ).toEqual([["running", "running"], undefined, ["page-11", "page-21"]]);
    });

    it("#531 gap 1 control: once no scan runs, a failed background read is stored and not asked again", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await failErrorPage();
        await landRun2();
        expect(states(a.last()), "setup: one scan stopped, one done").toEqual(["stopped", "done"]);
        await advance(31_000);
        c.failRefresh(true);
        const b = c.view();
        for (let read = 0; read < 2; read += 1) {
            await b.ask(false);
            await flush();
            expect(
                [b.last()?.outcome, b.last()?.refreshError, detailReads()],
                "control: the failure replaces the detail and is served from the cache",
            ).toEqual(["unavailable", undefined, 2]);
            await advance(10 * 60_000);
        }
    });

    it.each([
        { what: "another window's re-run or cancel", outdate: () => stampAs("later") },
        { what: "another window's clear", outdate: () => c.clearElsewhere() },
        { what: "an invalidation", outdate: () => c.invalidate() },
        { what: "a sign-out or settings change", outdate: () => c.clearCaches() },
        { what: "a re-run held since before it was read", held: true, outdate: () => {} },
    ])(
        "#531 gap 1: a failed background read keeps no running scan outdated by $what",
        async ({ held, outdate }) => {
            if (held) stampAs("held:1");
            void c.view().ask(false);
            await flush();
            expect(urls(), "setup: both scans wait on a page").toEqual(["page-11", "page-21"]);
            // To 31 s, between A's rungs at 18 and 38 s, as in failedBackgroundRead.
            for (const delay of PENDING_CHECK_RETRY_DELAYS_MS.slice(0, 3)) await advance(delay);
            await advance(13_000);
            const fetches = detailReads();
            c.failRefresh(true);
            await outdate();
            const b = c.view();
            void b.ask(false);
            await flush();
            expect(detailReads(), "setup: B's read asked the provider").toBe(fetches + 1);
            expect(
                [b.last()?.outcome, b.last()?.refreshError],
                "gap 1: the outdated detail is not kept",
            ).toEqual(["unavailable", undefined]);
        },
    );
    const stampAs = (stamp: string) => vi.spyOn(c.fences, "stampOf").mockReturnValue(stamp);

    it("#531 gap 1: a stopped scan beside a running one stays stopped through failed and good re-checks, until a click", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await failErrorPage();
        await pastExpiry(() => c.failRefresh(true));
        expect(
            [states(a.last()), a.last()?.refreshError],
            "setup: A's re-check failed while run 2's scan ran",
        ).toEqual([["stopped", "running"], "forge unreachable"]);
        c.failRefresh(false);
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[4]);
        await landRun2();
        await advance(10 * 60_000);
        expect(
            { states: states(a.last()), urls: urls() },
            "gap 1: no page is read again without a click",
        ).toEqual({ states: ["stopped", "done"], urls: ["page-11", "page-21"] });
        void a.ask(true);
        await flush();
        expect(errorPageReads(), "the user's Refresh still reads the error page again").toBe(2);
    });

    it.each([
        { log: "is answered from the cache", fails: false },
        { log: "fails", fails: true },
    ])(
        "#531 gap 1: an error page is not read again because a log read that $log came between",
        async ({ fails }) => {
            const a = c.view();
            void a.ask(false);
            await flush();
            if (fails) {
                for (const delay of PENDING_CHECK_RETRY_DELAYS_MS.slice(0, 3)) await advance(delay);
                await advance(13_000);
            }
            c.failRefresh(fails);
            await logRead();
            c.failRefresh(false);
            expect(detailReads(), "setup: whether the log's read asked the provider").toBe(
                fails ? 2 : 1,
            );
            // Run 1's page was asked before the log's read, run 2's next one is asked after it.
            c.pages[1]!.land({
                failed: [],
                next: { runId: "2", runAttempt: 1, runName: "CI 2", url: "page-22" },
            });
            await flush();
            await failErrorPage();
            await advance(7_000);
            expect(states(a.last()), "setup: A re-checked and watches run 2's page").toEqual([
                "stopped",
                "running",
            ]);
            c.pages.at(-1)!.fail(new Error("HTTP 500"));
            await flush();
            await advance(10 * 60_000);
            expect(
                { states: states(a.last()), urls: urls() },
                "gap 1: both error pages were read once, without a click",
            ).toEqual({ states: ["stopped", "stopped"], urls: ["page-11", "page-21", "page-22"] });
        },
    );

    it("#531 gap 1: a view whose own re-check failed is shown the pages at once, also when another view asked last", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await pastExpiry(() => c.failRefresh(true));
        expect(a.last()?.refreshError, "setup: A's re-check failed").toBe("forge unreachable");
        c.failRefresh(false);
        void c.view().ask(false);
        await flush();
        for (const page of c.pages) page.land({ failed: [] });
        await flush();
        expect(states(a.last()), "gap 1: A sees the end without its next re-check").toEqual([
            "done",
            "done",
        ]);
    });

    it.each([
        { log: "is answered from the cache", fails: false, rechecks: false },
        { log: "fails", fails: true, rechecks: false },
        { log: "fails before the view's good re-check", fails: true, rechecks: true },
    ])(
        "#531 gap 1: a log read that $log does not keep the scan going once the last view closed, so reopening resumes it",
        async ({ fails, rechecks }) => {
            const a = c.view();
            void a.ask(false);
            await flush();
            c.pages[0]!.land({
                failed: [],
                next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
            });
            await landRun2();
            const asked = ["page-11", "page-21", "page-12"];
            expect(urls(), "setup: run 1's scan is on its second page").toEqual(asked);
            if (fails) {
                for (const delay of PENDING_CHECK_RETRY_DELAYS_MS.slice(0, 3)) await advance(delay);
                await advance(13_000);
            }
            c.failRefresh(fails);
            await logRead();
            c.failRefresh(false);
            if (rechecks) await advance(7_000);
            expect(detailReads(), "setup: which reads asked the provider").toBe(
                1 + Number(fails) + Number(rechecks),
            );
            c.loops[0]!.dispose();
            c.pages.at(-1)!.fail(new Error("aborted"));
            await flush();
            expect(urls(), "gap 1: no page is asked with every view closed").toEqual(asked);
            const reopened = c.view();
            void reopened.ask(false);
            await flush();
            expect(
                { states: states(reopened.last()), urls: urls() },
                "gap 1: the reopened view reads on from the page that was cut off",
            ).toEqual({ states: ["running", "done"], urls: [...asked, "page-12"] });
        },
    );

    it("#531 gap 1: a background read that asks for a sign-in replaces the tree, so the view can offer it", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        await pastExpiry(() =>
            vi.mocked(c.provider.getDetail!).mockResolvedValue({
                ...twoRuns(),
                outcome: "unavailable",
                runs: [],
                scanCursors: undefined,
                error: "Sign in to GitHub",
                signInHost: "github.com",
            } as never),
        );
        expect(detailReads(), "setup: A's re-check asked the provider").toBe(2);
        expect(
            [a.last()?.outcome, a.last()?.signInHost, a.last()?.refreshError],
            "gap 1: the Checks tab shows its sign-in button only for an unavailable detail",
        ).toEqual(["unavailable", "github.com", undefined]);
    });

    it("#531 gap 1: re-checks over a scan paused by a rate limit send nothing until the cooldown ends", async () => {
        const url = "https://api.github.com/repos/octo/app/commits";
        const forge = vi.fn(async () => ({ statusCode: 200, headers: {}, body: {} }));
        const registry = new CommitChecksRequestGateRegistry("cooling down");
        const send = gatedFetchWithMeta(registry, "github", (() => forge) as never);
        vi.mocked(c.provider.getDetail!).mockImplementation(async () => {
            await send(url, tagCredential({}, "account-reader"));
            return twoRuns();
        });
        const a = c.view();
        void a.ask(false);
        await flush();
        expect(forge, "setup: the first read sent one request").toHaveBeenCalledTimes(1);
        registry.observeResponse("github", {
            url,
            statusCode: 429,
            headers: { "retry-after": "300" },
        });
        const pausedUntil = registry.cooldownEnd("github", url);
        for (const page of c.pages) page.land({ pausedUntil });
        await flush();
        expect(states(a.last()), "setup: the cooldown paused both scans").toEqual([
            "paused",
            "paused",
        ]);
        // A's rungs up to 188 s; those past the entry's 30 s ask the provider, which is cooling.
        for (const delay of PENDING_CHECK_RETRY_DELAYS_MS.slice(0, 7)) await advance(delay);
        expect(
            { asked: detailReads(), sent: forge.mock.calls.length },
            "gap 1: the re-checks during the cooldown send no request",
        ).toEqual({ asked: 5, sent: 1 });
        expect(
            [states(a.last()), a.last()?.refreshError],
            "gap 1: A keeps its paused scans under the cooldown's message",
        ).toEqual([["paused", "paused"], "cooling down"]);
        await advance(pausedUntil - Date.now());
        expect(urls(), "the scans go on when the cooldown ends").toEqual([
            "page-11",
            "page-21",
            "page-11",
            "page-21",
        ]);
    });

    it("#531 gap 1: a failed read keeps scans cut off when their last view closed, and the next good read runs them", async () => {
        const a = c.view();
        void a.ask(false);
        await flush();
        c.loops[0]!.dispose();
        await failErrorPage();
        await landRun2();
        const before = urls();
        await advance(31_000);
        c.failRefresh(true);
        const b = c.view();
        void b.ask(false);
        await flush();
        expect(
            [states(b.last()), b.last()?.refreshError],
            "gap 1: B sees the kept tree, not running, with the error",
        ).toEqual([["stopped", "stopped"], "forge unreachable"]);
        await advance(10 * 60_000);
        expect(urls(), "gap 1: no page is asked for while the provider fails").toEqual(before);
        c.failRefresh(false);
        void b.ask(false);
        await flush();
        expect(urls(), "gap 1: each cut-off page is asked for once more").toEqual([
            ...before,
            "page-11",
            "page-21",
        ]);
        expect(states(b.last()), "gap 1: B sees both scans run again").toEqual([
            "running",
            "running",
        ]);
    });

    /** #531 gap 2: A's Refresh shows both scans running, then its annotations read is out. */
    const refreshWithAnnotationsOut = async () => {
        let reject!: (error: Error) => void;
        c.useAnnotations({
            refresh: () => new Promise((_resolve, fail) => (reject = fail)),
            onDidChange: () => ({ dispose: () => {} }),
            viewFor: () => undefined,
        });
        const a = c.view();
        const asked = a.ask(true);
        await flush();
        expect(states(a.last()), "setup: A's Refresh shows both scans running").toEqual([
            "running",
            "running",
        ]);
        return {
            a,
            fail: async () => {
                reject(new Error("annotations unreadable"));
                await expect(asked, "setup: A's request throws").rejects.toThrow(
                    "annotations unreadable",
                );
            },
        };
    };

    it("#531 gap 2: a view whose request throws after it showed a running scan still re-checks and sees it end", async () => {
        const { a, fail } = await refreshWithAnnotationsOut();
        await fail();
        // B asks last and run 2's scan stays open, so run 1's end is posted to B only (#533) and A
        // learns it from its re-check.
        void c.view().ask(false);
        await flush();
        await landNewest("1");
        expect(states(a.last()), "setup: the page reaches B only").toEqual(["running", "running"]);
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        expect(states(a.last()), "gap 2: A's re-check shows run 1's scan ended").toEqual([
            "done",
            "running",
        ]);
    });

    it("#531 gap 2: a view whose request threw with no scan running re-checks once a later post shows one", async () => {
        const { a, fail } = await refreshWithAnnotationsOut();
        await failErrorPage();
        c.pages.find((page) => page.url === "page-21")!.fail(new Error("HTTP 500"));
        await flush();
        const timers = vi.getTimerCount();
        await fail();
        expect(states(a.last()), "setup: no scan runs when A's request throws").toEqual([
            "stopped",
            "stopped",
        ]);
        expect(vi.getTimerCount(), "setup: so no re-check waits").toBe(timers);
        c.useAnnotations(undefined);
        // B's Refresh joins B's ordinary read, so every view is told the stopped scans run again.
        await advance(31_000);
        const landFetch = c.holdNextDetail();
        const b = c.view();
        void b.ask(false);
        await flush();
        void b.ask(true);
        await flush();
        landFetch(twoRuns());
        await flush();
        expect(states(a.last()), "setup: a late post shows A both scans running").toEqual([
            "running",
            "running",
        ]);
        // Run 2's scan stays open, so run 1's end is posted to B only (#533).
        await landNewest("1");
        expect([states(a.last()), states(b.last())], "setup: the page reaches B only").toEqual([
            ["running", "running"],
            ["done", "running"],
        ]);
        await advance(PENDING_CHECK_RETRY_DELAYS_MS[0]);
        expect(states(a.last()), "gap 2: A's re-check shows the scan ended").toEqual([
            "done",
            "running",
        ]);
    });

    it("#531 gap 2 control: a request whose first read throws before anything is shown starts no re-check", async () => {
        const reads = vi
            .spyOn(CommitChecksCoordinator.prototype, "getDetail")
            .mockRejectedValue(new Error("read failed"));
        try {
            const a = c.view();
            const timers = vi.getTimerCount();
            await expect(a.ask(false), "the error reaches the caller").rejects.toThrow(
                "read failed",
            );
            expect(vi.getTimerCount(), "gap 2: no re-check waits").toBe(timers);
            await advance(10 * 60_000);
            expect(reads, "gap 2: nothing is read again").toHaveBeenCalledTimes(1);
        } finally {
            reads.mockRestore();
        }
    });

    it("#531 gap 2 control: a request that throws after its view closed starts no re-check", async () => {
        const { fail } = await refreshWithAnnotationsOut();
        c.loops[0]!.dispose();
        const timers = vi.getTimerCount();
        await fail();
        await flush();
        expect(vi.getTimerCount(), "gap 2: no re-check waits for the closed view").toBe(timers);
    });
});

// #519 (owner's decision, 20 Dec): a view whose Refresh failed keeps the error shown and
// re-checks only while a scan runs.
describe("#519: a failed-Refresh view re-checks only while a scan runs", () => {
    let c: ReturnType<typeof setup>;
    let reads: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
        setE2eControlChannelActive(true);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        c = setup();
        reads = vi.spyOn(CommitChecksCoordinator.prototype, "getDetail");
    });
    afterEach(() => {
        reads.mockRestore();
        for (const loop of c.loops) loop.dispose();
        c.fences.dispose();
        vi.useRealTimers();
        setE2eControlChannelActive(false);
    });

    /** A's forced Refresh fails over the cached detail, both scans still running. */
    const failedRefresh = async () => {
        await c.openReader(() => true);
        await flush();
        const a = c.view();
        c.failRefresh(true);
        await a.ask(true);
        await flush();
        c.failRefresh(false);
        expect(a.last()?.refreshError, "setup: A's Refresh failed").toBeDefined();
        expect(states(a.last()), "setup: A shows both scans running").toEqual([
            "running",
            "running",
        ]);
        return a;
    };
    const rung = async (index: number) => {
        vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[index]!);
        await flush();
    };
    const optionsOf = (call: unknown[]) =>
        call[1] as { force?: boolean; isCurrent?: () => boolean; viewer?: unknown };

    it("#519 condition 1: the ladder of a failed-Refresh view makes only non-forced reads", async () => {
        await failedRefresh();
        const before = reads.mock.calls.length;
        for (let index = 0; index < 3; index += 1) await rung(index);
        const ladderReads = reads.mock.calls.slice(before).map(optionsOf);
        expect(ladderReads.length, "setup: the ladder read three times").toBe(3);
        expect(
            ladderReads.map((options) => options.force === true),
            "the ladder never forces a read",
        ).toEqual([false, false, false]);
        expect(
            reads.mock.calls.filter((call) => optionsOf(call).force === true),
            "the user's own Refresh is the only forced read",
        ).toHaveLength(1);
    });

    // Codex review of #519, finding 3: a post that shows a scan running while a rung's read is out
    // asks for the ladder, which is busy; that read's rejection must not drop the ask.
    it("#519: a scan shown running while a rung's read is out keeps the ladder going after that read rejects", async () => {
        const a = await failedRefresh();
        let rejectRead: ((reason: Error) => void) | undefined;
        reads.mockImplementationOnce(
            () => new Promise((_, reject) => (rejectRead = reject)) as never,
        );
        await rung(0);
        expect(rejectRead, "setup: the rung's read is out").toBeDefined();
        c.pages[0]!.land({
            failed: [],
            next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
        });
        await flush();
        expect(states(a.last()), "setup: a page shows both scans still running").toEqual([
            "running",
            "running",
        ]);
        rejectRead!(new Error("ladder read failed"));
        await flush();
        const after = reads.mock.calls.length;
        await rung(1);
        expect(
            reads.mock.calls.length - after,
            "the ladder re-checks the scan shown running during the rejected read, once",
        ).toBe(1);
    });

    it("#519 condition 2: a ladder rung that reads the same entry keeps the failed Refresh's error shown", async () => {
        const a = await failedRefresh();
        const before = reads.mock.calls.length;
        await rung(0);
        expect(reads.mock.calls.length - before, "setup: one ladder rung read").toBe(1);
        expect(names(a.last()), "setup: the rung read the same entry").toEqual(["CI 1", "CI 2"]);
        expect(a.last()?.refreshError, "the failed Refresh's error stays shown").toBeDefined();
    });

    it("#519 condition 3: once both scans end, the ladder makes no more reads", async () => {
        const a = await failedRefresh();
        await rung(0);
        c.pages[0]!.land({ failed: [] });
        c.pages[1]!.land({ failed: [] });
        await flush();
        await rung(1);
        expect(states(a.last()), "setup: A shows both scans ended").toEqual(["done", "done"]);
        const after = reads.mock.calls.length;
        vi.advanceTimersByTime(10 * 60_000);
        await flush();
        expect(reads.mock.calls.length - after, "no read once no scan runs").toBe(0);
    });

    it("#519 condition 3: the ladder ends on a shown plain error", async () => {
        const a = await failedRefresh();
        c.invalidate();
        c.failRefresh(true);
        await rung(0);
        expect(a.last()?.error, "setup: A shows the ladder read's error").toBeDefined();
        const after = reads.mock.calls.length;
        vi.advanceTimersByTime(10 * 60_000);
        await flush();
        expect(reads.mock.calls.length - after, "no read after a shown error").toBe(0);
    });

    // Fable R1 of #519: a rejected read says nothing about the commit, like a discarded one (#522),
    // so the ladder goes on while the scan is shown; with no post since, it is the only way the
    // view can learn the scan ended. The request no longer awaits the ladder, so the rejection
    // has no caller to reach either.
    it("#519: a rejected ladder read keeps the ladder going while the scan is shown and is not left unhandled", async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        try {
            await failedRefresh();
            reads.mockImplementationOnce(() => Promise.reject(new Error("ladder read failed")));
            const before = reads.mock.calls.length;
            await rung(0);
            await new Promise((done) => setImmediate(done));
            expect(reads.mock.calls.length - before, "setup: the rung's read was made").toBe(1);
            expect(unhandled, "a rejected ladder read is not left unhandled").toEqual([]);
            vi.advanceTimersByTime(PENDING_CHECK_RETRY_DELAYS_MS[1]! - 1);
            await flush();
            expect(
                reads.mock.calls.length - before,
                "the wait after a rejected read is the next rung's, not the first's again",
            ).toBe(1);
            vi.advanceTimersByTime(1);
            await flush();
            expect(
                reads.mock.calls.length - before,
                "the next rung reads again after a rejected read",
            ).toBe(2);
        } finally {
            process.off("unhandledRejection", onUnhandled);
        }
    });

    it("#519 condition 4: a closed failed-Refresh view's ladder stops, and every ladder read carries its liveness and viewer", async () => {
        await failedRefresh();
        const aLoops = c.loops.at(-1)!;
        const before = reads.mock.calls.length;
        await rung(0);
        await rung(1);
        const ladderReads = reads.mock.calls.slice(before).map(optionsOf);
        expect(ladderReads.length, "setup: the ladder read twice").toBe(2);
        expect(
            ladderReads.map((options) => options.viewer === aLoops),
            "each ladder read names A as its viewer",
        ).toEqual([true, true]);
        expect(
            ladderReads.map((options) => options.isCurrent?.()),
            "each ladder read is live while A is open",
        ).toEqual([true, true]);
        aLoops.dispose();
        expect(
            ladderReads.map((options) => options.isCurrent?.()),
            "each ladder read is dead once A closes",
        ).toEqual([false, false]);
        const after = reads.mock.calls.length;
        vi.advanceTimersByTime(10 * 60_000);
        await flush();
        expect(reads.mock.calls.length - after, "a closed view's ladder reads nothing").toBe(0);
    });
});
