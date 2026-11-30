// #467: another VS Code window switches the account A -> B -> A. This window never hears of it, so
// its own sign-in generation never moves; it learns of the switch only by reading the token again.
// The real providers read the token for each request on their own, apart from the coordinator's
// account reads, so a request can carry B's token while every account read sees A. Its answer
// (here a build only B can see) must never be returned, cached, or posted under A.

import { describe, expect, it, vi } from "vitest";
import type { GitOps } from "../../../../src/git/operations";
import type { CredentialStore } from "../../../../src/services/commitChecks/credentialStore";
import type {
    createConditionalRequest,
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
import { BitbucketServerProvider } from "../../../../src/services/commitChecks/bitbucketServerProvider";
import { CiGenerations } from "../../../../src/services/commitChecks/ciGenerations";
import { CommitChecksCoordinator } from "../../../../src/services/commitChecks/coordinator";
import { CiDetailPersistentCache } from "../../../../src/services/commitChecks/detailPersistentCache";
import { CommitCiDetailService } from "../../../../src/services/commitChecks/detailService";
import { GitHubProvider } from "../../../../src/services/commitChecks/githubProvider";
import { GitLabProvider } from "../../../../src/services/commitChecks/gitlabProvider";
import { CommitChecksPersistentCache } from "../../../../src/services/commitChecks/persistentCache";
import {
    CommitChecksRequestGateRegistry,
    credentialOf,
    gatedFetchWithMeta,
    tagCredential,
} from "../../../../src/services/commitChecks/requestGate";
import { CommitChecksService } from "../../../../src/services/commitChecks/service";

const HASH = "d".repeat(40);
const REPO = "/repo";
const CAPS = { ...NO_CI_CAPABILITIES, runs: true, jobs: true };
const PIPE = "{pipe-1}";
const FAILED_STATE = { name: "COMPLETED", result: { name: "FAILED" } };

type Who = "A" | "B";

/** What each account may see; only B can see B's build and job. */
const BUILD: Record<Who, string> = { A: "A build", B: "B-only build" };
const JOB: Record<Who, string> = { A: "A-job", B: "B-only-job" };

async function flush(): Promise<void> {
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * The sign-in every window shares. A is signed in; `switchForOneRead` makes exactly the next token
 * read see B, as if another window switched to B just before it and back to A just after it. The
 * other window switches once: a later call (a read asked again after a refusal calls the same
 * hook) is that same switch, already over.
 */
function signIn(initial: Who = "A") {
    let switched = false;
    const state = { current: initial, oneRead: undefined as Who | undefined, readsOfB: 0 };
    const read = (): Who => {
        const who = state.oneRead ?? state.current;
        state.oneRead = undefined;
        if (who === "B") state.readsOfB += 1;
        return who;
    };
    ui.session.mockImplementation(async () => {
        const who = read();
        return {
            id: `session-${who}`,
            accessToken: `token-${who}`,
            account: { id: who, label: who },
            scopes: ["repo"],
        };
    });
    const store = { get: async () => `token-${read()}` } as unknown as CredentialStore;
    return {
        store,
        state,
        switchForOneRead: (who: Who) => {
            if (switched) return;
            switched = true;
            state.oneRead = who;
        },
    };
}

/** Which account's token a request carried; the forge answers what that account may see. */
const sentBy = (headers: Record<string, string> | undefined): Who =>
    JSON.stringify(headers ?? {}).includes("token-B") ? "B" : "A";

const ok = (body: unknown): FetchResponse => ({ statusCode: 200, headers: {}, body });

interface Case {
    id: ProviderId;
    ref: ProviderRepoRef;
    /** The commit's statuses as `who` may see them. */
    checks(url: string, who: Who): unknown;
    /** For providers with a failed-jobs scan: its cursor and the forge's scan answers. */
    scan?: { cursor: CiFailedScanCursor; respond(url: string, who: Who): unknown };
    make(
        store: CredentialStore,
        json: FetchJson,
        meta: FetchJsonWithMeta,
    ): CommitChecksProvider & Required<Pick<CommitChecksProvider, "accountKey">>;
}

const CASES: Case[] = [
    {
        id: "github",
        ref: { host: "github.com", owner: "o", repo: "r" } as ProviderRepoRef,
        checks: (url, who) =>
            url.includes("/check-runs")
                ? {
                      total_count: 1,
                      check_runs: [
                          { name: BUILD[who], status: "completed", conclusion: "success" },
                      ],
                  }
                : { state: "success", total_count: 0, statuses: [] },
        scan: {
            cursor: {
                runId: "1",
                runAttempt: 1,
                runName: "CI",
                url: "https://api.github.com/repos/o/r/actions/runs/1/jobs?per_page=100&page=11",
            },
            respond: (url, who) =>
                url.includes("/jobs?")
                    ? {
                          total_count: 1,
                          jobs: [
                              {
                                  id: 901,
                                  name: JOB[who],
                                  status: "completed",
                                  conclusion: "failure",
                                  run_attempt: 1,
                                  steps: [],
                              },
                          ],
                      }
                    : url.endsWith("/actions/runs/1")
                      ? { id: 1, run_attempt: 1 }
                      : {},
        },
        make: (_store, json, meta) => new GitHubProvider(json, undefined, meta),
    },
    {
        id: "gitlab",
        ref: { host: "gitlab.com", owner: "group", repo: "app" } as ProviderRepoRef,
        checks: (_url, who) => [{ name: BUILD[who], status: "success" }],
        scan: {
            cursor: {
                runId: "7",
                runName: "Build",
                runVersion: "2026-11-29T01:00:00Z",
                url: "https://gitlab.com/api/v4/projects/group%2Fapp/pipelines/7/jobs?scope[]=failed&per_page=100&page=2",
            },
            respond: (url, who) =>
                url.includes("/jobs?")
                    ? [{ id: 901, name: JOB[who], status: "failed", stage: "test" }]
                    : { id: 7, status: "failed", updated_at: "2026-11-29T01:00:00Z" },
        },
        make: (store, json, meta) => new GitLabProvider(json, store, undefined, meta),
    },
    {
        id: "bitbucket-cloud",
        ref: { host: "bitbucket.org", workspace: "acme", repo: "app" } as ProviderRepoRef,
        checks: (_url, who) => ({
            values: [
                {
                    key: "CI",
                    name: BUILD[who],
                    state: "SUCCESSFUL",
                    url: "https://ci.test/1",
                    description: "",
                },
            ],
        }),
        scan: {
            cursor: {
                runId: PIPE,
                runAttempt: 1,
                runName: "CI",
                url: `https://api.bitbucket.org/2.0/repositories/acme/app/pipelines/${encodeURIComponent(PIPE)}/steps/?pagelen=100&page=2`,
            },
            respond: (url, who) =>
                url.includes("/steps/")
                    ? {
                          size: 1,
                          values: [
                              { uuid: "{s-1}", name: JOB[who], state: FAILED_STATE, run_number: 1 },
                          ],
                      }
                    : { uuid: PIPE, run_number: 1, state: FAILED_STATE },
        },
        make: (store, json, meta) => new BitbucketCloudProvider(json, store, meta),
    },
    {
        id: "bitbucket-server",
        ref: { host: "bb.acme.com" } as ProviderRepoRef,
        checks: (_url, who) => ({
            values: [{ key: "CI", name: BUILD[who], state: "SUCCESSFUL" }],
            isLastPage: true,
        }),
        make: (store, json, meta) => new BitbucketServerProvider(json, store, meta),
    },
];

/** Every value the extension saved to its global state, as one string. */
function memento() {
    const values = new Map<string, unknown>();
    return {
        get: <T>(key: string) => values.get(key) as T | undefined,
        update: async (key: string, value: unknown) => {
            if (value === undefined) values.delete(key);
            else values.set(key, value);
        },
        saved: () => JSON.stringify([...values.values()]),
    };
}

/**
 * One window: the real provider under the real coordinator, with saving caches. `onChecks` and
 * `onScanPage` run as the coordinator calls into the provider, before the provider reads its token.
 * Every request goes through the real request gate, wired as activation wires it; `send` reshapes
 * the provider's headers on the way there.
 */
function window(
    c: Case,
    auth: ReturnType<typeof signIn>,
    forge: (url: string, who: Who) => unknown,
    send: (headers: Record<string, string>) => Record<string, string> = (headers) => headers,
) {
    const requests: { url: string; who: Who }[] = [];
    const transport = async (url: string, headers?: Record<string, string>) => {
        const who = sentBy(headers);
        requests.push({ url, who });
        return ok(forge(url, who));
    };
    const registry = new CommitChecksRequestGateRegistry("paused");
    const gated = gatedFetchWithMeta(
        registry,
        c.id,
        (() => transport) as unknown as typeof createConditionalRequest,
    );
    const meta: FetchJsonWithMeta = (url, headers, conditional, beforeSend) =>
        gated(url, send(headers), conditional, beforeSend);
    const json: FetchJson = (url, headers) => {
        const sent = send(headers);
        return registry.run(
            c.id,
            url,
            async () => (await transport(url, sent)).body,
            credentialOf(sent),
        );
    };
    const real = c.make(auth.store, json, meta);
    const hooks = { onChecks: () => {}, onScanPage: () => {} };
    const provider = {
        id: c.id,
        capabilities: CAPS,
        match: () => c.ref,
        keyFor: () => `${c.id}:o/r`,
        accountKey: (ref: ProviderRepoRef) => real.accountKey(ref),
        getChecks: (ref: ProviderRepoRef, hash: string) => {
            hooks.onChecks();
            return real.getChecks(ref, hash);
        },
        getDetail: async (): Promise<CommitCiDetailData> => ({
            hash: HASH,
            provider: c.id,
            complete: true,
            outcome: "failure",
            runs: [
                {
                    id: c.scan?.cursor.runId ?? "1",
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
            scanCursors: c.scan ? [c.scan.cursor] : [],
        }),
        continueFailedScan: real.continueFailedScan
            ? (...args: Parameters<NonNullable<CommitChecksProvider["continueFailedScan"]>>) => {
                  hooks.onScanPage();
                  return real.continueFailedScan!(...args);
              }
            : undefined,
    } as CommitChecksProvider;
    const store = memento();
    const generations = new CiGenerations();
    const coordinator = new CommitChecksCoordinator(
        {
            getRemotes: async () => ["origin"],
            getRemoteUrl: async () => "https://forge.test/o/r.git",
        } as unknown as GitOps,
        [provider],
        {},
        {
            generations,
            service: new CommitChecksService({
                persistentCache: new CommitChecksPersistentCache(store),
            }),
            detailService: new CommitCiDetailService({
                persistentCache: new CiDetailPersistentCache(store),
            }),
        },
    );
    return { coordinator, generations, requests, hooks, saved: store.saved };
}

describe("a CI read is bound to the token it was sent with (#467)", () => {
    it.each(CASES.map((c) => [c.id, c] as const))(
        "%s control: with no switch the summary read shows and saves A's build",
        async (_id, c) => {
            const auth = signIn("A");
            const w = window(c, auth, c.checks);
            const shown = JSON.stringify(await w.coordinator.getChecks(HASH));
            expect(shown).toContain(BUILD.A);
            expect(w.saved()).toContain(BUILD.A);
        },
    );

    it.each(CASES.map((c) => [c.id, c] as const))(
        "%s (a) control: a read that starts under B and ends under A is asked again under A",
        async (_id, c) => {
            const auth = signIn("B");
            // The other window switches back to A while B's request is with the forge.
            const w = window(c, auth, (url, who) => {
                auth.state.current = "A";
                return c.checks(url, who);
            });
            const shown = JSON.stringify(await w.coordinator.getChecks(HASH));
            const again = JSON.stringify(await w.coordinator.getChecks(HASH));

            expect(w.requests.map((r) => r.who)).toContain("B");
            expect(shown, "A is shown A's build").toContain(BUILD.A);
            expect([shown, again, w.saved()].join(" ")).not.toContain(BUILD.B);
        },
    );

    it.each(CASES.map((c) => [c.id, c] as const))(
        "#467 %s (a): a summary request sent with B's token while every account read sees A is never shown or saved under A",
        async (_id, c) => {
            const auth = signIn("A");
            const w = window(c, auth, c.checks);
            // Another window switches to B just before this request reads its token and back to
            // A right after; this window's sign-in generation never moves.
            w.hooks.onChecks = () => auth.switchForOneRead("B");
            const shown = JSON.stringify(await w.coordinator.getChecks(HASH));
            w.hooks.onChecks = () => {};
            const again = JSON.stringify(await w.coordinator.getChecks(HASH));

            expect(auth.state.readsOfB, "control: the request's token read saw B").toBe(1);
            expect(
                [shown, again, w.saved()].join(" "),
                "A is never shown or saved the build only B can see",
            ).not.toContain(BUILD.B);
            expect(again, "A is shown A's own build").toContain(BUILD.A);
        },
    );

    it.each(CASES.filter((c) => c.scan).map((c) => [c.id, c] as const))(
        "#467 %s (b): a failed-jobs scan page sent with B's token while A is back before it lands is never posted or saved under A",
        async (_id, c) => {
            const auth = signIn("A");
            const w = window(c, auth, (url, who) => c.scan!.respond(url, who));
            // The detail is read under A; the scan's later page reads its token while the other
            // window has B signed in, and A is back before the page lands.
            w.hooks.onScanPage = () => auth.switchForOneRead("B");
            const posted: CommitCiDetail[] = [];
            const first = await w.coordinator.getDetail(
                HASH,
                {},
                w.generations.capture(REPO),
                (update) => posted.push(update),
            );
            await vi.waitFor(() =>
                expect(auth.state.readsOfB, "control: the scan page's token read saw B").toBe(1),
            );
            await flush();
            w.hooks.onScanPage = () => {};
            const again = await w.coordinator.getDetail(HASH, {}, w.generations.capture(REPO));

            expect(
                JSON.stringify([first, posted, again]) + w.saved(),
                "A's views and A's saved detail never hold the job only B can see",
            ).not.toContain(JOB.B);
        },
    );
});

describe("an account-bound read refuses a request whose credential carries no account key (#467)", () => {
    it.each(CASES.map((c) => [c.id, c] as const))(
        "#467 %s guard: a summary request sent without a key is refused, and nothing is shown or saved",
        async (_id, c) => {
            const w = window(c, signIn("A"), c.checks, () => ({}));
            const shown = JSON.stringify(await w.coordinator.getChecks(HASH));

            expect(w.requests, "the keyless request never reaches the forge").toEqual([]);
            expect(
                [shown, w.saved()].join(" "),
                "no answer to a keyless request is shown or saved",
            ).not.toContain(BUILD.A);
        },
    );

    it.each(CASES.map((c) => [c.id, c] as const))(
        "#467 %s guard: a summary request whose headers were copied is refused, and nothing is shown or saved",
        async (_id, c) => {
            const w = window(c, signIn("A"), c.checks, (headers) => ({ ...headers }));
            const shown = JSON.stringify(await w.coordinator.getChecks(HASH));

            expect(w.requests, "the copied-headers request never reaches the forge").toEqual([]);
            expect(
                [shown, w.saved()].join(" "),
                "no answer to a copied-headers request is shown or saved",
            ).not.toContain(BUILD.A);
        },
    );

    it.each(CASES.filter((c) => c.scan).map((c) => [c.id, c] as const))(
        "#467 %s guard: a scan page whose headers were copied is refused, and nothing is posted or saved",
        async (_id, c) => {
            const w = window(
                c,
                signIn("A"),
                (url, who) => c.scan!.respond(url, who),
                (headers) => ({ ...headers }),
            );
            let pages = 0;
            w.hooks.onScanPage = () => (pages += 1);
            const posted: CommitCiDetail[] = [];
            const first = await w.coordinator.getDetail(
                HASH,
                {},
                w.generations.capture(REPO),
                (update) => posted.push(update),
            );
            await vi.waitFor(() => expect(pages, "control: the scan asked for a page").toBe(1));
            await flush();

            expect(w.requests, "the copied-headers page never reaches the forge").toEqual([]);
            expect(
                JSON.stringify([first, posted]) + w.saved(),
                "no answer to a copied-headers page is posted or saved",
            ).not.toContain(JOB.A);
        },
    );
});

describe("a scan handed to a newer view keeps its pages bound to that view's read (#467)", () => {
    it.each(["returns", "throws"] as const)(
        "#467 a refused page under the newer view reports the account change, not the gate's text, when the provider %s the refusal",
        async (style) => {
            const registry = new CommitChecksRequestGateRegistry("paused");
            const firstPage = { land: (): void => {} };
            const pages: string[] = [];
            const provider = {
                id: "github",
                capabilities: CAPS,
                match: () => CASES[0].ref,
                keyFor: () => "github:o/r",
                accountKey: async () => "account-A",
                getChecks: vi.fn(),
                getDetail: async (): Promise<CommitCiDetailData> => ({
                    hash: HASH,
                    provider: "github",
                    complete: true,
                    outcome: "failure",
                    runs: [
                        {
                            id: "1",
                            attempt: 1,
                            name: "CI",
                            state: "failure",
                            jobs: [],
                            jobsCoverage: { reason: "pageBound", shown: 100 },
                        },
                    ],
                    runsCoverage: "full",
                    otherChecks: [],
                    otherChecksCoverage: "full",
                    scanCursors: [{ runId: "1", runAttempt: 1, runName: "CI", url: "page-1" }],
                }),
                continueFailedScan: async (_ref: ProviderRepoRef, cursor: CiFailedScanCursor) => {
                    pages.push(cursor.url);
                    if (cursor.url === "page-1") {
                        await new Promise<void>((resolve) => (firstPage.land = resolve));
                        return { failed: [], next: { ...cursor, url: "page-2" } };
                    }
                    // The page's token read saw B, which another window signed in for a moment.
                    const headers = tagCredential({ Authorization: "Bearer token-B" }, "account-B");
                    const send = registry.run(
                        "github",
                        "https://api.github.com/jobs",
                        async () => ({ failed: [] }),
                        credentialOf(headers),
                    );
                    if (style === "throws") return send;
                    return send.catch((err: unknown) => ({ error: (err as Error).message }));
                },
            } as unknown as CommitChecksProvider;
            const generations = new CiGenerations();
            const coordinator = new CommitChecksCoordinator(
                {
                    getRemotes: async () => ["origin"],
                    getRemoteUrl: async () => "https://github.com/o/r.git",
                } as unknown as GitOps,
                [provider],
                {},
                {
                    generations,
                    detailService: new CommitCiDetailService({
                        persistentCache: new CiDetailPersistentCache(memento()),
                    }),
                },
            );

            // View 1's read starts the scan; view 2 opens the same detail while page 1 is out,
            // so page 2 is read through view 2's hooks on the loop view 1's read started.
            await coordinator.getDetail(HASH, {}, generations.capture(REPO), () => {});
            await vi.waitFor(() => expect(pages).toEqual(["page-1"]));
            const posted: CommitCiDetail[] = [];
            await coordinator.getDetail(HASH, {}, generations.capture(REPO), (update) =>
                posted.push(update),
            );
            firstPage.land();
            await vi.waitFor(() =>
                expect(pages, "control: page 2 was asked for").toEqual(["page-1", "page-2"]),
            );
            await flush();
            // A view opened afterwards is served the scan's stored state.
            const later = await coordinator.getDetail(HASH, {}, generations.capture(REPO));

            const errors = posted.flatMap((each) => [
                each.error,
                ...each.runs.map((run) => run.failedScan?.error),
            ]);
            expect(errors, "control: view 2 was told the scan stopped").toContain(
                "The signed-in account changed during the request.",
            );
            expect(
                JSON.stringify([posted, later]),
                "the gate's internal refusal text never reaches a view",
            ).not.toContain("was not sent");
        },
    );
});
