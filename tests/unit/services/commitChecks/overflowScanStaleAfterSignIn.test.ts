// #447 gap 2: the coordinator checks that a failed-jobs overflow scan is still wanted only before
// it calls the provider. Each provider then waits for its sign-in, so a repository close or a
// HEAD change during that wait must still stop the scan before its first request.

import { describe, expect, it, vi } from "vitest";
import {
    type CredentialStore,
    tokenAccountKey,
} from "../../../../src/services/commitChecks/credentialStore";
import type {
    FetchJson,
    FetchJsonWithMeta,
    FetchResponse,
} from "../../../../src/services/commitChecks/http";
import type {
    CiFailedScanCursor,
    CommitChecksProvider,
    ProviderRepoRef,
} from "../../../../src/services/commitChecks/types";
import { NO_CI_CAPABILITIES } from "../../../../src/shared/ci/capabilities";
import type { CommitCiDetail, CommitCiDetailData, ProviderId } from "../../../../src/types";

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

import { BitbucketCloudProvider } from "../../../../src/services/commitChecks/bitbucketCloudProvider";
import { CiGenerations } from "../../../../src/services/commitChecks/ciGenerations";
import { CommitChecksCoordinator } from "../../../../src/services/commitChecks/coordinator";
import { GitHubProvider } from "../../../../src/services/commitChecks/githubProvider";
import { GitLabProvider } from "../../../../src/services/commitChecks/gitlabProvider";
import {
    CommitChecksRequestGateRegistry,
    gatedFetchWithMeta,
} from "../../../../src/services/commitChecks/requestGate";

const HASH = "d".repeat(40);
const REPO = "/repo";
const CAPS = { ...NO_CI_CAPABILITIES, runs: true, jobs: true };
const PIPE = "{pipe-1}";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => (resolve = done));
    return { promise, resolve };
}

async function flush(): Promise<void> {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** A failed run whose job list hit the page bound, so the scan reads past it. */
function boundDetail(provider: ProviderId, runId: string): CommitCiDetailData {
    return {
        hash: HASH,
        provider,
        complete: true,
        outcome: "failure",
        runs: [
            {
                id: runId,
                attempt: 1,
                name: "CI",
                state: "failure",
                jobs: [{ id: "j", logicalId: "j", name: "job", state: "failure", steps: [] }],
                jobsCoverage: { reason: "pageBound", shown: 100 },
            },
        ],
        runsCoverage: "full",
        otherChecks: [],
        otherChecksCoverage: "full",
    };
}

/** The failed job the overflow page holds, past the page bound. */
const OVERFLOW_JOB = "overflow-failed";
const FAILED_STATE = { name: "COMPLETED", result: { name: "FAILED" } };

const ok = (body: unknown): FetchResponse => ({ statusCode: 200, headers: {}, body });

interface Case {
    id: ProviderId;
    ref: ProviderRepoRef;
    cursor: CiFailedScanCursor;
    /** The account key the real provider reports for its token, which its headers are tagged with. */
    accountKey(): Promise<string>;
    /** The forge's answers: the run is unchanged and the overflow page holds one failed job. */
    respond(url: string): FetchResponse;
    /** The real provider; its sign-in waits on `signIn`, its requests go to `json` and `meta`. */
    make(
        signIn: Promise<void>,
        entered: () => void,
        json: FetchJson,
        meta: FetchJsonWithMeta,
    ): {
        continueFailedScan: CommitChecksProvider["continueFailedScan"];
    };
}

/** GitLab and Bitbucket Cloud read their token from the credential store. */
function heldStore(signIn: Promise<void>, entered: () => void, token: string): CredentialStore {
    return {
        get: async () => {
            entered();
            await signIn;
            return token;
        },
    } as unknown as CredentialStore;
}

const CASES: Case[] = [
    {
        id: "github",
        ref: { host: "github.com", owner: "o", repo: "r" } as ProviderRepoRef,
        cursor: {
            runId: "1",
            runAttempt: 1,
            runName: "CI",
            url: "https://api.github.com/repos/o/r/actions/runs/1/jobs?per_page=100&page=11",
        },
        respond: (url) =>
            url.includes("/jobs?")
                ? ok({
                      total_count: 1,
                      jobs: [
                          {
                              id: 901,
                              name: OVERFLOW_JOB,
                              status: "completed",
                              conclusion: "failure",
                              run_attempt: 1,
                              steps: [],
                          },
                      ],
                  })
                : url.endsWith("/actions/runs/1")
                  ? ok({ id: 1, run_attempt: 1 })
                  : ok({}),
        // The session below: GitHub keys an account by its id.
        accountKey: async () => "account-account",
        make: (signIn, entered, json, meta) => {
            ui.session.mockImplementation(async () => {
                entered();
                await signIn;
                return {
                    id: "session",
                    accessToken: "gh-token",
                    account: { id: "account", label: "GitHub User" },
                    scopes: ["repo"],
                };
            });
            return new GitHubProvider(json, undefined, meta);
        },
    },
    {
        id: "gitlab",
        ref: { host: "gitlab.com", owner: "group", repo: "app" } as ProviderRepoRef,
        cursor: {
            runId: "7",
            runName: "Build",
            runVersion: "2026-11-29T01:00:00Z",
            url: "https://gitlab.com/api/v4/projects/group%2Fapp/pipelines/7/jobs?scope[]=failed&per_page=100&page=2",
        },
        respond: (url) =>
            url.includes("/jobs?")
                ? ok([{ id: 901, name: OVERFLOW_JOB, status: "failed", stage: "test" }])
                : ok({ id: 7, status: "failed", updated_at: "2026-11-29T01:00:00Z" }),
        accountKey: () => tokenAccountKey(async () => "glpat-token"),
        make: (signIn, entered, json, meta) =>
            new GitLabProvider(json, heldStore(signIn, entered, "glpat-token"), undefined, meta),
    },
    {
        id: "bitbucket-cloud",
        ref: { host: "bitbucket.org", workspace: "acme", repo: "app" } as ProviderRepoRef,
        cursor: {
            runId: PIPE,
            runAttempt: 1,
            runName: "CI",
            url: `https://api.bitbucket.org/2.0/repositories/acme/app/pipelines/${encodeURIComponent(PIPE)}/steps/?pagelen=100&page=2`,
        },
        respond: (url) =>
            url.includes("/steps/")
                ? ok({
                      size: 1,
                      values: [
                          { uuid: "{s-1}", name: OVERFLOW_JOB, state: FAILED_STATE, run_number: 1 },
                      ],
                  })
                : ok({ uuid: PIPE, run_number: 1, state: FAILED_STATE }),
        accountKey: () => tokenAccountKey(async () => "bb-token"),
        make: (signIn, entered, json, meta) =>
            new BitbucketCloudProvider(json, heldStore(signIn, entered, "bb-token"), meta),
    },
];

const STALE = ["the repository closes", "HEAD changes"] as const;

interface Go {
    close(): void;
    moveHead(): void;
}

/**
 * Reads a bound detail through the real coordinator; `during` runs inside the sign-in wait,
 * `afterFirstAnswer` once the forge answers the scan's first request. `gated` sends every request
 * through the real request gate, as activation wires the providers.
 */
async function scan(
    c: Case,
    during: (go: Go) => void,
    options: { gated?: boolean; afterFirstAnswer?: (go: Go) => void } = {},
) {
    const signIn = deferred<void>();
    const entered = deferred<void>();
    const generations = new CiGenerations();
    let headCurrent = true;
    const go: Go = {
        close: () => generations.bumpLifecycle(),
        moveHead: () => (headCurrent = false),
    };
    let answered = 0;
    // The forge: every request that reaches it is recorded here.
    const requests = vi.fn(async (url: string): Promise<FetchResponse> => {
        const response = c.respond(url);
        if (answered++ === 0) options.afterFirstAnswer?.(go);
        return response;
    });
    const meta: FetchJsonWithMeta = options.gated
        ? gatedFetchWithMeta(
              new CommitChecksRequestGateRegistry("cooling down"),
              c.id,
              (() => requests) as never,
          )
        : requests;
    const json: FetchJson = async (url, headers) => (await meta(url, headers)).body;
    const real = c.make(signIn.promise, () => entered.resolve(), json, meta);
    const provider = {
        id: c.id,
        capabilities: CAPS,
        match: () => c.ref,
        keyFor: () => `${c.id}:o/r`,
        accountKey: c.accountKey,
        getChecks: async () => ({ hash: HASH, state: "failure", summary: "", items: [] }),
        getDetail: async () => ({
            ...boundDetail(c.id, c.cursor.runId),
            scanCursors: [c.cursor],
        }),
        continueFailedScan: real.continueFailedScan?.bind(real),
    } as CommitChecksProvider;
    const coordinator = new CommitChecksCoordinator(
        {
            getRemotes: async () => ["origin"],
            getRemoteUrl: async () => "https://forge.test/o/r.git",
        } as never,
        [provider],
        {},
        { generations },
    );
    const updates: CommitCiDetail[] = [];

    const detail = coordinator.getDetail(
        HASH,
        { isCurrent: () => headCurrent },
        generations.capture(REPO),
        (update) => updates.push(update),
    );
    await entered.promise;
    during(go);
    signIn.resolve();
    await detail;
    await flush();
    return { requests, updates };
}

const sentUrls = (requests: { mock: { calls: [string][] } }) =>
    requests.mock.calls.map(([url]) => url);

describe("failed-jobs overflow scan after the sign-in wait (#447 gap 2)", () => {
    it.each(CASES.flatMap((c) => STALE.map((how) => [c.id, how, c] as const)))(
        "%s sends no scan request when %s during the sign-in wait",
        async (_id, how, c) => {
            const { requests } = await scan(c, (go) =>
                how === "the repository closes" ? go.close() : go.moveHead(),
            );

            expect(
                sentUrls(requests),
                "a scan whose caller went stale during the sign-in wait sends no request",
            ).toEqual([]);
        },
    );

    // The sign-in wait is not the only wait: each later request waits for the one before it and
    // for a free slot at the request gate.
    it.each(CASES.flatMap((c) => STALE.map((how) => [c.id, how, c] as const)))(
        "%s sends no further scan request once %s while the first request is answered",
        async (_id, how, c) => {
            const { requests } = await scan(c, () => undefined, {
                gated: true,
                afterFirstAnswer: (go) =>
                    how === "the repository closes" ? go.close() : go.moveHead(),
            });

            expect(
                sentUrls(requests),
                "a scan whose caller went stale sends nothing after the request in flight",
            ).toHaveLength(1);
        },
    );

    // An error page, not an empty `failed` list: detailService reads an error page again under a
    // newer requester, while an empty list would mark the scan done with its jobs missing.
    it.each(CASES.map((c) => [c.id, c] as const))(
        "%s answers a caller gone stale during the sign-in wait with an error page that has no text",
        async (_id, c) => {
            const signIn = deferred<void>();
            const json: FetchJson = vi.fn(async (url: string) => c.respond(url).body);
            const meta: FetchJsonWithMeta = vi.fn(async (url: string) => c.respond(url));
            const real = c.make(signIn.promise, () => undefined, json, meta);
            let current = true;

            const page = real.continueFailedScan?.(
                c.ref,
                c.cursor,
                new CiGenerations().capture(REPO),
                () => current,
            );
            current = false;
            signIn.resolve();

            expect(await page, "a stale caller's page is an error page with no text").toEqual({
                error: "",
            });
        },
    );

    // Control: the same fixture with a caller that stays current, so a fix that stopped every
    // scan cannot pass the tests above.
    it.each(CASES.map((c) => [c.id, c] as const))(
        "%s still reads the overflow page and shows its failed job while the caller stays current",
        async (_id, c) => {
            const { requests, updates } = await scan(c, () => undefined, { gated: true });

            expect(
                sentUrls(requests),
                "a current caller's scan requests the overflow page",
            ).toContain(c.cursor.url);
            await vi.waitFor(() =>
                expect(
                    updates.flatMap((update) =>
                        update.runs.flatMap((run) => run.jobs.map((job) => job.name)),
                    ),
                    "the overflow page's failed job reaches the shown detail",
                ).toContain(OVERFLOW_JOB),
            );
        },
    );
});
