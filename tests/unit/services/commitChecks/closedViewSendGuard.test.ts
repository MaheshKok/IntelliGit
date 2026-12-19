// #527: the paths #521 left open. A CI details view closed while a request waits for GitHub's
// sign-in sends that request on none of them: a forced Refresh, the snapshot read of a provider
// without its own detail, the merge-rule read and the usual-duration read. Each one's liveness
// check is asked inside the request gate, right before the request is sent. Every case runs the
// real GitHub provider behind the real request gate and coordinator, and has an open-view control
// so a guard that refused every read cannot pass it.

import { describe, expect, it, vi } from "vitest";
import type { FetchJson, FetchResponse } from "../../../../src/services/commitChecks/http";
import type {
    CommitChecksProvider,
    ProviderRepoRef,
} from "../../../../src/services/commitChecks/types";
import { NO_CI_CAPABILITIES } from "../../../../src/shared/ci/capabilities";
import type { CommitCiDetail, CommitCiDetailData } from "../../../../src/types";

const ui = vi.hoisted(() => ({ session: vi.fn() }));
vi.mock("vscode", () => ({
    authentication: { getSession: ui.session },
    l10n: {
        t: (message: string, ...args: unknown[]) =>
            message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])),
    },
    window: {},
    workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
}));

import { refreshCiDetail } from "../../../../src/services/commitChecks/ciActions";
import { CiGenerations } from "../../../../src/services/commitChecks/ciGenerations";
import { CommitChecksCoordinator } from "../../../../src/services/commitChecks/coordinator";
import { GitHubProvider } from "../../../../src/services/commitChecks/githubProvider";
import {
    CommitChecksRequestGateRegistry,
    gatedFetchWithMeta,
} from "../../../../src/services/commitChecks/requestGate";

const HASH = "f".repeat(40);
const REPO = "/repo";
const REF = { host: "github.com", owner: "o", repo: "r" } as ProviderRepoRef;

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => (resolve = done));
    return { promise, resolve };
}

async function flush(): Promise<void> {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** A commit whose one run is still going, so its usual duration is looked up. */
function runningDetail(): CommitCiDetailData {
    return {
        hash: HASH,
        provider: "github",
        complete: false,
        outcome: "pending",
        runs: [
            {
                id: "1",
                name: "CI",
                attempt: 1,
                state: "running",
                jobs: [],
                workflowId: "7",
                ref: "main",
                createdAt: "2026-12-01T00:00:00Z",
            },
        ],
        runsCoverage: "full",
        otherChecks: [],
        otherChecksCoverage: "full",
    } as unknown as CommitCiDetailData;
}

type Path = "refresh" | "snapshot" | "rules" | "usual";

/**
 * The real GitHub provider behind the real request gate and coordinator; its sign-in waits. Only
 * the path under test reaches the forge: the others read nothing or are switched off.
 */
function setup(path: Path, swallowFailures = false) {
    const signIn = deferred();
    const entered = deferred();
    // A read refused while its view is open would retry without end; the sign-in gives up after
    // 20 reads so such a test ends on its assertion instead of hanging.
    let sessionReads = 0;
    // Sign-in reads wait on this; `holdNextSignIn` swaps in a new wait for the reads after it.
    let signInWait = signIn.promise;
    let enteredAgain: (() => void) | undefined;
    ui.session.mockImplementation(async () => {
        if (++sessionReads > 20) throw new Error("sign-in read without end");
        entered.resolve();
        const wait = signInWait;
        enteredAgain?.();
        await wait;
        return {
            id: "session",
            accessToken: "gh-token",
            account: { id: "account", label: "GitHub User" },
            scopes: ["repo"],
        };
    });
    // The forge: every request that reaches it is recorded. Nothing runs and nothing is required;
    // the running run's workflow last succeeded in five minutes.
    const requests = vi.fn(async (url: string): Promise<FetchResponse> => ({
        statusCode: 200,
        headers: {},
        body: url.includes("/actions/workflows/7/runs?")
            ? {
                  total_count: 1,
                  workflow_runs: [
                      {
                          id: 99,
                          name: "CI",
                          run_started_at: "2026-11-30T00:00:00Z",
                          updated_at: "2026-11-30T00:05:00Z",
                      },
                  ],
              }
            : {
                  total_count: 0,
                  workflow_runs: [],
                  jobs: [],
                  check_runs: [],
                  statuses: [],
                  contexts: [],
                  checks: [],
              },
    }));
    const meta = gatedFetchWithMeta(
        new CommitChecksRequestGateRegistry("cooling down"),
        "github",
        (() => requests) as never,
    );
    const json: FetchJson = async (url, headers) => (await meta(url, headers)).body;
    const real = new GitHubProvider(json, undefined, meta);
    const provider = {
        id: "github",
        capabilities: {
            ...NO_CI_CAPABILITIES,
            runs: true,
            jobs: true,
            requiredChecks: path === "rules",
            usualDuration: path === "usual",
        },
        match: () => REF,
        keyFor: () => "github:o/r",
        accountKey: async () => "account-account",
        getChecks:
            path === "snapshot"
                ? real.getChecks.bind(real)
                : async () => ({ hash: HASH, state: "none", summary: "", items: [] }),
        // The snapshot path is a provider without its own detail; the others read theirs locally.
        ...(path === "refresh" && { getDetail: real.getDetail.bind(real) }),
        ...((path === "rules" || path === "usual") && { getDetail: async () => runningDetail() }),
        ...(path === "rules" && { getRequiredChecks: real.getRequiredChecks.bind(real) }),
        // A provider may turn a failed request into an answer; a refused one must still not count.
        ...(path === "usual" && {
            getUsualDuration: swallowFailures
                ? (ref: ProviderRepoRef, run: never) =>
                      real.getUsualDuration(ref, run).catch(() => null)
                : real.getUsualDuration.bind(real),
        }),
    } as CommitChecksProvider;
    const generations = new CiGenerations();
    const coordinator = new CommitChecksCoordinator(
        {
            getRemotes: async () => ["origin"],
            getRemoteUrl: async () => "https://github.com/o/r.git",
            readDefaultBranch: async () => ({ name: "main" }),
        } as never,
        [provider],
        {},
        { generations },
    );
    const fences = { fenceFor: () => undefined } as never;
    const read = (isCurrent: () => boolean): Promise<CommitCiDetail | undefined> =>
        path === "refresh"
            ? refreshCiDetail(
                  { coordinator, fences },
                  HASH,
                  generations.capture(REPO),
                  undefined,
                  undefined,
                  { isCurrent, viewer: {}, order: 1 },
              )
            : coordinator.getDetail(HASH, { isCurrent }, generations.capture(REPO));
    return {
        signIn,
        entered,
        read,
        sent: () => requests.mock.calls.length,
        sessionReads: () => sessionReads,
        /** Holds the sign-in reads from the next one on, until `release`. */
        holdNextSignIn: () => {
            const held = deferred();
            const next = deferred();
            signInWait = held.promise;
            enteredAgain = () => next.resolve();
            return { entered: next.promise, release: () => held.resolve() };
        },
    };
}

const PATHS: { path: Path; name: string }[] = [
    { path: "refresh", name: "a forced Refresh" },
    { path: "snapshot", name: "the snapshot read of a provider without its own detail" },
    { path: "rules", name: "the merge-rule read" },
    { path: "usual", name: "the usual-duration read" },
];

describe.each(PATHS)("#527 $name: a closed view's request after the sign-in wait", ({ path }) => {
    it(`#527 ${path}: a view closed during the sign-in wait sends no GitHub request`, async () => {
        const s = setup(path);
        let open = true;
        const reply = s.read(() => open);
        await s.entered.promise;
        open = false;
        s.signIn.resolve();
        await reply;
        await flush();

        expect(s.sent(), `${path}: a closed view sends no GitHub request`).toBe(0);
    });

    it(`#527 ${path} control: an open view sends its request and answers`, async () => {
        const s = setup(path);
        const reply = s.read(() => true);
        await s.entered.promise;
        s.signIn.resolve();
        const answered = await reply;

        expect(s.sent(), `${path}: an open view sends its request`).toBeGreaterThan(0);
        expect(answered?.error, `${path}: an open view gets an answer, not an error`).toBe(
            undefined,
        );
    });
});

// A second view that joined the first view's read is still open when the first one closes: the
// refused request is not its answer, and it reads on its own (#521's recovery, kept on each path).
describe("#527 a view that joined a read whose starter closed still gets its own answer", () => {
    it("#527 snapshot: the joined view gets the commit's checks", async () => {
        const s = setup("snapshot");
        let firstOpen = true;
        const first = s.read(() => firstOpen);
        await s.entered.promise;
        const second = s.read(() => true);
        await flush();
        expect(s.sessionReads(), "setup: the second view joined the first view's read").toBe(1);
        firstOpen = false;
        s.signIn.resolve();

        const joined = await second;
        expect(joined?.error, "the joined view gets the checks, not an error").toBe(undefined);
        expect(joined, "the joined view gets an answer").toBeDefined();
        expect(await first, "the closed starter answers nothing").toBeUndefined();
    });

    it("#527 rules: the joined view gets the default branch's merge rule", async () => {
        const s = setup("rules");
        let firstOpen = true;
        const first = s.read(() => firstOpen);
        await s.entered.promise;
        const second = s.read(() => true);
        await flush();
        expect(s.sessionReads(), "setup: the second view joined the first view's rule read").toBe(
            1,
        );
        firstOpen = false;
        s.signIn.resolve();

        const joined = await second;
        expect(
            { status: joined?.requiredStatus, branch: joined?.defaultBranch },
            "the joined view gets main's merge rule",
        ).toEqual({ status: "known", branch: "main" });
        expect(await first, "the closed starter answers nothing").toBeUndefined();
    });

    // Codex round 3 on the #527 fix: the joined view's own read is guarded by its own liveness.
    it("#527 rules: a joined view closed during its own read's sign-in wait sends no GitHub request", async () => {
        const s = setup("rules");
        let firstOpen = true;
        let secondOpen = true;
        const first = s.read(() => firstOpen);
        await s.entered.promise;
        const second = s.read(() => secondOpen);
        await flush();
        expect(s.sessionReads(), "setup: the second view joined the first view's rule read").toBe(
            1,
        );
        const again = s.holdNextSignIn();
        firstOpen = false;
        s.signIn.resolve();
        await again.entered;
        secondOpen = false;
        again.release();
        await Promise.allSettled([first, second]);
        await flush();

        expect(s.sent(), "rules: neither closed view sends a GitHub request").toBe(0);
    });

    it("#527 usual: the joined view gets the run's usual duration, even from a provider that answers a refused request", async () => {
        const s = setup("usual", true);
        let firstOpen = true;
        const first = s.read(() => firstOpen);
        await s.entered.promise;
        const second = s.read(() => true);
        await flush();
        expect(s.sessionReads(), "setup: the second view joined the first view's read").toBe(1);
        firstOpen = false;
        s.signIn.resolve();

        const joined = await second;
        expect(
            joined?.runs[0]?.usualDurationMs,
            "the joined view gets the run's usual duration of five minutes",
        ).toBe(300_000);
        expect(await first, "the closed starter answers nothing").toBeUndefined();
    });
});
