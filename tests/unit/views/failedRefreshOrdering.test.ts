// #473 item 2 (#469 case 3 ordering). A view whose forced Refresh failed keeps its hooks on the
// failed-Refresh list. When an action fence ends, the same request re-reads the detail and its new
// hooks become the scan's newest plain requester. A page of one scan, sent while another scan
// (its sibling) has no page loop, then reaches that view twice under one snapshot number: the
// failed-Refresh copy shows the idle sibling "stopped", the plain copy shows it "running", and the
// view keeps whichever arrives first. The coordinator's update wrapper reads the merge rule and
// the account before each post, so the order they arrive in is not the order they were sent.
//
// These tests force both orders through the real coordinator, detail service and view handler,
// holding one wrapper's merge-rule read. Either order only decides what the view shows while its
// own re-read is still loading. That re-read's reply is built later, after the idle sibling's loop
// restarts, under a larger snapshot number, so the view ends on the same reply either way.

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
import { CiActionFenceStore } from "../../../src/services/commitChecks/ciActionFence";
import { CiGenerations } from "../../../src/services/commitChecks/ciGenerations";
import { CommitChecksCoordinator } from "../../../src/services/commitChecks/coordinator";
import { CommitCiDetailService } from "../../../src/services/commitChecks/detailService";
import { NO_CI_CAPABILITIES } from "../../../src/shared/ci/capabilities";
import {
    answerCommitCiDetailRequest,
    CommitCiDetailLoops,
} from "../../../src/views/ciDetailHandler";

const HASH = "a".repeat(40);
const ref = { host: "github.com", owner: "octo", repo: "app" } as ProviderRepoRef;
const TTL_MS = 1_000;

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
    let clock = 1_000_000;
    let refreshFails = false;
    let nextDetail: Promise<CommitCiDetailData> | undefined;
    // Merge-rule reads to hold, counted from the next one; each held read waits for the test.
    let holdReads = 0;
    const held: (() => void)[] = [];
    const pages: { runId: string; land: (page: object) => void }[] = [];
    const continueFailedScan = vi.fn(
        (_ref: unknown, cursor: { runId: string }) =>
            new Promise<object>((resolve) => pages.push({ runId: cursor.runId, land: resolve })),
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
        accountKey: async () => "account-reader",
        getChecks: vi.fn(),
        getDetail: vi.fn(async () => {
            if (refreshFails) throw new Error("forge unreachable");
            const next = nextDetail;
            nextDetail = undefined;
            return next ?? twoRuns();
        }),
        continueFailedScan,
    } as unknown as CommitChecksProvider;
    const readDefaultBranch = vi.fn(async () => {
        if (holdReads > 0) {
            holdReads -= 1;
            await new Promise<void>((release) => held.push(release));
        }
        return { name: "main" };
    });
    const gitOps = {
        getRemotes: vi.fn(async () => ["origin"]),
        getRemoteUrl: vi.fn(async () => "https://github.com/octo/app.git"),
        readDefaultBranch,
    } as unknown as GitOps;
    const generations = new CiGenerations();
    const coordinator = new CommitChecksCoordinator(
        gitOps,
        [provider],
        {},
        {
            generations,
            detailService: new CommitCiDetailService({ ttlMs: TTL_MS, now: () => clock }),
        },
    );
    const fences = new CiActionFenceStore(
        { get: () => undefined, keys: () => [], update: async () => {} },
        { now: () => clock },
    );
    const source = {
        generations,
        repoKey: () => "/repo",
        getDetail: (
            hash: string,
            options: { force?: boolean },
            ctx: never,
            update?: (detail: CommitCiDetail) => void,
        ) => coordinator.getDetail(hash, options, ctx, update),
        actions: {
            fences,
            run: vi.fn(),
            refresh: (hash: string, ctx: never, update?: (detail: CommitCiDetail) => void) =>
                coordinator.getDetail(hash, { force: true }, ctx, update),
        },
    };
    const loops: CommitCiDetailLoops[] = [];
    return {
        pages,
        held,
        fences,
        provider,
        loops,
        failRefresh: (fails: boolean) => (refreshFails = fails),
        holdNextReads: (count: number) => (holdReads = count),
        expireCache: () => (clock += TTL_MS + 1),
        holdNextDetail: () => {
            const next = deferred<CommitCiDetailData>();
            nextDetail = next.promise;
            return next.resolve;
        },
        /** A reader outside any view, whose requests stop being current when `open` is false. */
        openReader: (isOpen: () => boolean) =>
            coordinator.getDetail(
                HASH,
                { force: false, isCurrent: isOpen },
                generations.capture("/repo"),
                () => {},
            ),
        view: () => {
            const requests = new CommitCiDetailLoops();
            loops.push(requests);
            const post = vi.fn();
            return {
                post,
                last: () => post.mock.calls.at(-1)?.[0]?.detail as CommitCiDetail | undefined,
                ask: (force: boolean) =>
                    answerCommitCiDetailRequest(
                        source as never,
                        { requestId: 1, repoKey: "/repo", hash: HASH, force },
                        post,
                        requests,
                    ),
            };
        },
    };
}

const states = (detail: CommitCiDetail | undefined) =>
    detail?.runs.map((run) => run.failedScan?.state);

/**
 * Builds the case: view A's forced Refresh fails while run 1's scan has no page loop and run 2's
 * page is in flight, then an action fence ends, so A re-reads and its re-read's fetch is held.
 * Returns the view, the release of that fetch, and the fence end, which settles after it.
 */
async function failedRefreshViewHoldingBothHooks(c: ReturnType<typeof setup>) {
    // A reader opens the detail: both scans start, each waiting on its first page.
    let open = true;
    await c.openReader(() => open);
    await flush();
    expect(
        c.pages.map((page) => page.runId),
        "setup: both scans wait on a page",
    ).toEqual(["1", "2"]);

    // The reader goes away, so run 1's loop exits after its page: run 1 stays "running" in the
    // cache with no loop (the idle sibling). Run 2's page is still in flight.
    open = false;
    c.pages[0]!.land({
        failed: [],
        next: { runId: "1", runAttempt: 1, runName: "CI 1", url: "page-12" },
    });
    await flush();

    // View A's forced Refresh fails: its hooks are listed, and its copy shows run 1 stopped.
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

    // The cached entry expires and a fence on this commit ends, so A re-reads: its new hooks
    // become the newest plain requester while its fetch is held.
    c.expireCache();
    const releaseReread = c.holdNextDetail();
    const fetches = vi.mocked(c.provider.getDetail!).mock.calls.length;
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
    const effect = {
        ...twoRuns(),
        runs: [{ id: "9", name: "Other", attempt: 2, state: "queued", jobs: [] }],
    } as unknown as CommitCiDetailData;
    // Not awaited here: the fence end waits on its listeners, A's re-read among them.
    const fenceEnded = c.fences.resolve("/repo", HASH, effect);
    await flush();
    expect(
        vi.mocked(c.provider.getDetail!).mock.calls.length,
        "setup: A's fence-end re-read is fetching",
    ).toBe(fetches + 1);
    return { a, releaseReread, fenceEnded };
}

describe("#473 item 2: the two copies of one scan page sent to a view that holds both hooks", () => {
    beforeEach(() => setE2eControlChannelActive(true));
    afterEach(() => setE2eControlChannelActive(false));

    let c: ReturnType<typeof setup>;
    beforeEach(() => {
        c = setup();
    });
    afterEach(() => {
        for (const loop of c.loops) loop.dispose();
        c.fences.dispose();
    });

    it("#473 item 2: with the plain copy arriving first, A ends on its re-read's reply with run 1's loop running", async () => {
        const { a, releaseReread, fenceEnded } = await failedRefreshViewHoldingBothHooks(c);

        // Run 2's last page lands. The listed hook's update is sent first but its merge-rule
        // read is held, so the plain copy reaches A first and the listed copy comes second.
        c.holdNextReads(1);
        c.pages[1]!.land({ failed: [] });
        await flush();
        expect(c.held, "setup: the listed copy's update is held").toHaveLength(1);
        expect(states(a.last()), "setup: the plain copy reached A first").toEqual([
            "running",
            "done",
        ]);
        const posts = a.post.mock.calls.length;
        c.held[0]!();
        await flush();
        expect(a.post, "setup: A drops the listed copy that came second").toHaveBeenCalledTimes(
            posts,
        );

        // A's re-read lands.
        const loopsBefore = c.pages.length;
        releaseReread(twoRuns("CI 2 re-read"));
        expect(await fenceEnded, "setup: the fence ended").toBe(true);
        await flush();

        expect(
            a.last()?.runs.map((run) => run.name),
            "A ends on its re-read's reply, whatever order the page's copies came in",
        ).toEqual(["CI 1", "CI 2 re-read"]);
        expect(states(a.last())?.[0], "A shows run 1 running").toBe("running");
        expect(
            c.pages.slice(loopsBefore).map((page) => page.runId),
            "a page loop reads run 1 again, so A's running run 1 is backed by a loop",
        ).toContain("1");
    });

    it("#473 item 2: with the copies arriving in the order they were sent, A ends on the same reply", async () => {
        const { a, releaseReread, fenceEnded } = await failedRefreshViewHoldingBothHooks(c);

        c.pages[1]!.land({ failed: [] });
        await flush();
        expect(states(a.last()), "setup: the listed copy reached A first").toEqual([
            "stopped",
            "done",
        ]);

        const loopsBefore = c.pages.length;
        releaseReread(twoRuns("CI 2 re-read"));
        expect(await fenceEnded, "setup: the fence ended").toBe(true);
        await flush();

        expect(
            a.last()?.runs.map((run) => run.name),
            "A ends on its re-read's reply, whatever order the page's copies came in",
        ).toEqual(["CI 1", "CI 2 re-read"]);
        expect(states(a.last())?.[0], "A shows run 1 running").toBe("running");
        expect(
            c.pages.slice(loopsBefore).map((page) => page.runId),
            "a page loop reads run 1 again, so A's running run 1 is backed by a loop",
        ).toContain("1");
    });
});
