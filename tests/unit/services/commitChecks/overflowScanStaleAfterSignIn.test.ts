// #447 gap 2: the coordinator checks that a failed-jobs overflow scan is still wanted only before
// it calls the provider. Each provider then waits for its sign-in, so a repository close or a
// HEAD change during that wait must still stop the scan before its first request.

import { describe, expect, it, vi } from "vitest";
import type { CredentialStore } from "../../../../src/services/commitChecks/credentialStore";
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
        make: (signIn, entered, json, meta) =>
            new BitbucketCloudProvider(json, heldStore(signIn, entered, "bb-token"), meta),
    },
];

const STALE = ["the repository closes", "HEAD changes"] as const;

/** Reads a bound detail through the real coordinator; `during` runs inside the sign-in wait. */
async function scan(c: Case, during: (go: { close(): void; moveHead(): void }) => void) {
    const signIn = deferred<void>();
    const entered = deferred<void>();
    const json: FetchJson = vi.fn(async (url: string) => c.respond(url).body);
    const meta: FetchJsonWithMeta = vi.fn(async (url: string) => c.respond(url));
    const real = c.make(signIn.promise, () => entered.resolve(), json, meta);
    const provider = {
        id: c.id,
        capabilities: CAPS,
        match: () => c.ref,
        keyFor: () => `${c.id}:o/r`,
        accountKey: async () => "account",
        getChecks: async () => ({ hash: HASH, state: "failure", summary: "", items: [] }),
        getDetail: async () => ({
            ...boundDetail(c.id, c.cursor.runId),
            scanCursors: [c.cursor],
        }),
        continueFailedScan: real.continueFailedScan?.bind(real),
    } as CommitChecksProvider;
    const generations = new CiGenerations();
    const coordinator = new CommitChecksCoordinator(
        {
            getRemotes: async () => ["origin"],
            getRemoteUrl: async () => "https://forge.test/o/r.git",
        } as never,
        [provider],
        {},
        { generations },
    );
    let headCurrent = true;
    const updates: CommitCiDetail[] = [];

    const detail = coordinator.getDetail(
        HASH,
        { isCurrent: () => headCurrent },
        generations.capture(REPO),
        (update) => updates.push(update),
    );
    await entered.promise;
    during({ close: () => generations.bumpLifecycle(), moveHead: () => (headCurrent = false) });
    signIn.resolve();
    await detail;
    await flush();
    return { json, meta, updates };
}

describe("failed-jobs overflow scan after the sign-in wait (#447 gap 2)", () => {
    it.each(CASES.flatMap((c) => STALE.map((how) => [c.id, how, c] as const)))(
        "%s sends no scan request when %s during the sign-in wait",
        async (_id, how, c) => {
            const { json, meta } = await scan(c, (go) =>
                how === "the repository closes" ? go.close() : go.moveHead(),
            );

            const sent = [...vi.mocked(json).mock.calls, ...vi.mocked(meta).mock.calls];
            expect(
                sent,
                "a scan whose caller went stale during the sign-in wait sends no request",
            ).toEqual([]);
        },
    );

    // Control: the same fixture with a caller that stays current, so a fix that stopped every
    // scan cannot pass the tests above.
    it.each(CASES.map((c) => [c.id, c] as const))(
        "%s still reads the overflow page and shows its failed job while the caller stays current",
        async (_id, c) => {
            const { meta, updates } = await scan(c, () => undefined);

            expect(
                vi.mocked(meta).mock.calls.map(([url]) => url),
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
