// #496: before the Checks tab can Re-run and Cancel, every part of one CI answer must come from the
// one account it was asked for. Here the real GitHub provider runs over the real request gate as
// activation builds it, and `https` is the forge: it answers what the token's account may see.
//
// The GitHub provider reads its token once per provider call, so a switch "between two requests of
// one read" lands between the coordinator's account read and the provider's token read. The other
// window's switch is the #467 one: B for exactly one token read, A before and after, and this
// window's sign-in generation never moves.

import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitOps } from "../../../src/git/operations";
import type { ChangedSinceGreen } from "../../../src/services/commitChecks/changedSinceGreen";
import type { CredentialStore } from "../../../src/services/commitChecks/credentialStore";
import type {
    CiActionRequest,
    CommitChecksProvider,
    ProviderRepoRef,
} from "../../../src/services/commitChecks/types";
import type { CiState, CommitCiDetailData } from "../../../src/types";

const ui = vi.hoisted(() => ({ session: vi.fn(), httpsGet: vi.fn(), httpsRequest: vi.fn() }));
vi.mock("https", () => ({ get: ui.httpsGet, request: ui.httpsRequest }));
vi.mock("vscode", () => ({
    authentication: { getSession: ui.session },
    l10n: { t: (message: string) => message },
    window: {},
    workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
    // What the Problems panel entries of the CI diagnostics are built from.
    Diagnostic: class {
        source?: string;
        constructor(
            readonly range: unknown,
            readonly message: string,
        ) {}
    },
    Range: class {},
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
    Uri: { file: (fsPath: string) => ({ fsPath }) },
}));

import { createCommitChecksProviders } from "../../../src/activation/commitChecksProviders";
import { BitbucketCloudProvider } from "../../../src/services/commitChecks/bitbucketCloudProvider";
import { CiActionFenceStore } from "../../../src/services/commitChecks/ciActionFence";
import { runCiAction } from "../../../src/services/commitChecks/ciActions";
import { CiDiagnostics } from "../../../src/services/commitChecks/ciDiagnostics";
import { CiGenerations } from "../../../src/services/commitChecks/ciGenerations";
import { CiLogMemoryStore } from "../../../src/services/commitChecks/ciLogMemoryStore";
import {
    ACCOUNT_ATTEMPTS,
    ACCOUNT_CHANGED,
    CommitChecksCoordinator,
    detailAccount,
} from "../../../src/services/commitChecks/coordinator";
import { CiDetailPersistentCache } from "../../../src/services/commitChecks/detailPersistentCache";
import {
    CommitCiDetailService,
    DETAIL_PENDING_TTL_MS,
} from "../../../src/services/commitChecks/detailService";
import { GitHubProvider } from "../../../src/services/commitChecks/githubProvider";
import { GitLabProvider } from "../../../src/services/commitChecks/gitlabProvider";
import { CommitChecksPersistentCache } from "../../../src/services/commitChecks/persistentCache";
import {
    CommitChecksRequestGateRegistry,
    enclosingTokenAccount,
    withSendGuard,
    withTokenAccount,
} from "../../../src/services/commitChecks/requestGate";
import { CommitChecksService } from "../../../src/services/commitChecks/service";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

type Who = "A" | "B";

const REF = { host: "github.com", owner: "o", repo: "r" } as ProviderRepoRef;
const REPO = "/repo";
/** The commit the Checks tab shows, and its first parent. */
const SEL = "c".repeat(40);
const ANC = "a".repeat(40);
const RUN = "5";
const JOB_ID = "77";
const CHECK_RUN = "901";
const CHECK = "test";

/** What only that account may see: its re-run job names, annotation texts and log texts. */
const JOB: Record<Who, string> = { A: "a-only-job", B: "b-only-job" };
const NOTE: Record<Who, string> = { A: "a-only-note", B: "b-only-note" };
const LOG: Record<Who, string> = { A: "a-only-log", B: "b-only-log" };

/** The signed-in VS Code GitHub session every window shares; A is signed in. */
function signIn() {
    let switched = false;
    const state = { current: "A" as Who, oneRead: undefined as Who | undefined, readsOfB: 0 };
    ui.session.mockImplementation(async () => {
        const who = state.oneRead ?? state.current;
        state.oneRead = undefined;
        if (who === "B") state.readsOfB += 1;
        return {
            id: `session-${who}`,
            accessToken: `token-${who}`,
            account: { id: who, label: who },
            scopes: ["repo"],
        };
    });
    return {
        state,
        /** Another window has `who` signed in for exactly the next token read; once per test. */
        switchForOneRead: (who: Who) => {
            if (switched) return;
            switched = true;
            state.oneRead = who;
        },
    };
}

interface Answer {
    statusCode?: number;
    headers?: Record<string, string>;
    body?: unknown;
}

interface Sent {
    method: string;
    url: string;
    /** The account whose token the request carried, or undefined when it carried none. */
    who: Who | undefined;
    headers: Record<string, string>;
}

/** Stubs `https` with `route` as the forge and records every request that reaches it. */
function forge(route: (url: string, who: Who | undefined) => Answer): Sent[] {
    const sent: Sent[] = [];
    const respond = (
        method: string,
        url: string,
        headers: Record<string, string> = {},
        cb: (response: unknown) => void,
    ) => {
        const who = (["A", "B"] as const).find(
            (account) =>
                headers.Authorization === `Bearer token-${account}` ||
                headers["PRIVATE-TOKEN"] === `token-${account}`,
        );
        sent.push({ method, url, who, headers });
        const answer = route(url, who);
        const request = Object.assign(new EventEmitter(), {
            setTimeout: vi.fn(),
            destroy: vi.fn(),
            end: vi.fn(),
        });
        const response = Object.assign(new EventEmitter(), {
            statusCode: answer.statusCode ?? 200,
            headers: answer.headers ?? {},
            destroy: vi.fn(),
            resume: vi.fn(),
        });
        queueMicrotask(() => {
            cb(response);
            // A macrotask later, so a reader that awaits before listening still gets the body.
            setImmediate(() => {
                if (answer.body !== undefined) {
                    const body =
                        typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
                    response.emit("data", Buffer.from(body));
                }
                response.emit("end");
            });
        });
        return request;
    };
    ui.httpsGet.mockImplementation(
        (url: string, options: { headers?: Record<string, string> }, cb: () => void) =>
            respond("GET", url, options.headers, cb),
    );
    ui.httpsRequest.mockImplementation(
        (
            url: string,
            options: { method?: string; headers?: Record<string, string> },
            cb: () => void,
        ) => respond(options.method ?? "GET", url, options.headers, cb),
    );
    return sent;
}

/** GitHub's REST answers for the reads below, as `who` may see them; no token is a 401. */
function githubReads(url: string, who: Who | undefined): Answer {
    if (who === undefined) return { statusCode: 401, body: { message: "Requires authentication" } };
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/actions/runs") && searchParams.has("head_sha")) {
        return {
            body: {
                total_count: 1,
                workflow_runs: [
                    {
                        id: Number(RUN),
                        name: "CI",
                        run_attempt: 2,
                        status: "completed",
                        conclusion: "success",
                        repository: { id: 9 },
                    },
                ],
            },
        };
    }
    if (pathname.endsWith(`/actions/runs/${RUN}/jobs`)) {
        return {
            body: {
                total_count: 2,
                jobs: [1, 2].map((attempt) => ({
                    id: 700 + attempt,
                    name: JOB[who],
                    status: "completed",
                    conclusion: attempt === 1 ? "failure" : "success",
                    run_attempt: attempt,
                    steps: [],
                })),
            },
        };
    }
    if (/\/check-runs\/\d+\/annotations$/.test(pathname)) {
        return {
            body: [
                {
                    path: "src/a.ts",
                    start_line: 1,
                    end_line: 1,
                    annotation_level: "failure",
                    message: NOTE[who],
                },
            ],
        };
    }
    if (pathname.endsWith("/check-runs")) {
        // The job failed at the ancestor for A; B sees it pass there.
        return {
            body: {
                total_count: 1,
                check_runs: [
                    {
                        id: Number(CHECK_RUN),
                        name: CHECK,
                        status: "completed",
                        conclusion: who === "A" ? "failure" : "success",
                    },
                ],
            },
        };
    }
    return { body: { state: "success", total_count: 0, statuses: [] } };
}

/** A workspace or global state store. */
function memento() {
    const values = new Map<string, unknown>();
    return {
        keys: () => [...values.keys()],
        get: <T>(key: string) => values.get(key) as T | undefined,
        update: async (key: string, value: unknown) => {
            if (value === undefined) values.delete(key);
            else values.set(key, value);
        },
    };
}

/** The GitHub provider exactly as activation builds it, over one request gate. */
function githubOver(generations: CiGenerations) {
    const registry = new CommitChecksRequestGateRegistry("paused");
    const github = createCommitChecksProviders(
        registry,
        {} as CredentialStore,
        undefined,
        generations,
    ).find((provider): provider is GitHubProvider => provider instanceof GitHubProvider);
    if (!github) throw new Error("activation built no GitHub provider");
    return github;
}

/**
 * The selected commit's detail as A's read returned it: run 5 with job 77, failed. `annotated`
 * gives job 77 annotations and adds a second annotated failed job, for the Problems panel batch.
 */
function detailOf(hash: string, runState: CiState, annotated = false): CommitCiDetailData {
    const job = {
        id: JOB_ID,
        logicalId: "job:CI/test",
        name: CHECK,
        checkName: CHECK,
        checkRunId: CHECK_RUN,
        state: "failure" as const,
        steps: [],
    };
    return {
        hash,
        provider: "github",
        complete: true,
        outcome: "failure",
        runs: [
            {
                id: RUN,
                attempt: 1,
                name: "CI",
                state: runState,
                jobs: annotated
                    ? [
                          { ...job, annotationCount: 1 },
                          {
                              ...job,
                              id: "78",
                              logicalId: "job:CI/lint",
                              name: "lint",
                              checkName: "lint",
                              checkRunId: "902",
                              annotationCount: 1,
                          },
                      ]
                    : [job],
                jobsCoverage: "full",
            },
        ],
        runsCoverage: "full",
        otherChecks: [],
        otherChecksCoverage: "full",
        scanCursors: [],
    };
}

/**
 * One window: the coordinator over the activation-built GitHub provider. The detail is served
 * from `detailOf`; every other read is the real provider's. Hooks run as the coordinator calls
 * into the provider, before the provider reads its token.
 */
function windowOver(runState: CiState = "failure", annotated = false) {
    const generations = new CiGenerations();
    const github = githubOver(generations);
    const hooks = {
        onAccount: () => {},
        onAttemptHistory: () => {},
        onAnnotations: () => {},
        onAction: () => {},
    };
    /** Every provider read the coordinator started. */
    const reads: string[] = [];
    const provider = {
        id: github.id,
        capabilities: github.capabilities,
        match: () => REF,
        keyFor: (ref: ProviderRepoRef) => github.keyFor(ref),
        apiUrl: (ref: ProviderRepoRef) => github.apiUrl(ref),
        actionEvidence: (action: CiActionRequest["action"]) => github.actionEvidence(action),
        accountKey: async () => {
            hooks.onAccount();
            return github.accountKey();
        },
        getChecks: (ref: ProviderRepoRef, hash: string) => {
            reads.push(`getChecks ${hash}`);
            return github.getChecks(ref, hash);
        },
        getDetail: async (_ref: ProviderRepoRef, hash: string) => {
            reads.push(`getDetail ${hash}`);
            return detailOf(hash, runState, annotated);
        },
        getAttemptHistory: (ref: ProviderRepoRef, hash: string) => {
            reads.push(`getAttemptHistory ${hash}`);
            hooks.onAttemptHistory();
            return github.getAttemptHistory(ref, hash);
        },
        getAnnotations: (
            ref: ProviderRepoRef,
            checkRunId: string,
            isCurrent: () => boolean | Promise<boolean>,
        ) => {
            reads.push(`getAnnotations ${checkRunId}`);
            hooks.onAnnotations();
            return github.getAnnotations(ref, checkRunId, isCurrent);
        },
        getJobLog: github.getJobLog.bind(github),
        runAction: (
            ref: ProviderRepoRef,
            request: CiActionRequest,
            beforeSend: () => Promise<void>,
        ) => {
            hooks.onAction();
            return github.runAction(ref, request, beforeSend);
        },
    } as unknown as CommitChecksProvider;
    const coordinator = coordinatorOver(provider, generations);
    return { coordinator, generations, github, provider, hooks, reads };
}

/** A window's coordinator over `provider`, the only one, which serves the repository's remote. */
function coordinatorOver(provider: CommitChecksProvider, generations: CiGenerations) {
    const store = memento();
    return new CommitChecksCoordinator(
        {
            getRemotes: async () => ["origin"],
            getRemoteUrl: async () => "https://github.com/o/r.git",
            readDefaultBranch: async () => null,
            diffNameStatus: async () => "M\0src/a.ts\0",
            diffNumstat: async () => "1\t0\tsrc/a.ts\0",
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
}

const signal = () => new AbortController().signal;

describe("#496 item 1: every CI lookup the Checks tab makes answers from one account", () => {
    it("#496 item 1 (a) (attempt history) control: with no switch, A's read returns A's re-runs", async () => {
        signIn();
        forge(githubReads);
        const w = windowOver();

        const answer = await w.coordinator.attemptHistory(SEL, () => true);

        expect(JSON.stringify(answer)).toContain(JOB.A);
    });

    it("#496 item 1 (a) (attempt history): a switch to B after the read's account read never answers A with B's re-runs", async () => {
        const auth = signIn();
        const sent = forge(githubReads);
        const w = windowOver();
        w.hooks.onAttemptHistory = () => auth.switchForOneRead("B");

        const answer = await w.coordinator.attemptHistory(SEL, () => true);
        w.hooks.onAttemptHistory = () => {};
        const again = await w.coordinator.attemptHistory(SEL, () => true);

        expect(auth.state.readsOfB, "control: the provider's token read saw B").toBe(1);
        expect(
            JSON.stringify(answer),
            "A's read answers with A's re-runs (asked again) or unavailable (null), never B's",
        ).not.toContain(JOB.B);
        expect(JSON.stringify(again), "B's answer is not kept under A's key").not.toContain(JOB.B);
        expect(
            sent.map((request) => request.who),
            "B's token never reaches the forge for A's read",
        ).not.toContain("B");
    });

    it("#496 item 1 (b) (job logs): a switch to B between the listed job and its download never shows A B's log", async () => {
        const auth = signIn();
        const w = windowOver();
        const logsUrl = `${w.github.apiUrl(REF)}/repos/o/r/actions/jobs/${JOB_ID}/logs`;
        const sent = forge((url, who) =>
            url === logsUrl
                ? who
                    ? { body: LOG[who] }
                    : { statusCode: 401 }
                : githubReads(url, who),
        );
        const ctx = w.generations.capture(REPO);
        // The Checks tab lists the job from A's detail, then asks where its log lives.
        const detail = await w.coordinator.getDetail(SEL, {}, ctx);
        const job = detail?.runs[0]?.jobs[0];
        const target = await w.coordinator.ciLogTarget(
            SEL,
            { runId: RUN, jobId: job?.id ?? "", attempt: 1 },
            ctx,
        );
        expect(target?.source.ref, "control: the coordinator names a log target").toBeDefined();

        // The window's log store with the loader src/activation/repositoryMode.ts:329-340 gives it.
        const store = new CiLogMemoryStore({
            download: (source, abort) => w.provider.getJobLog!(source.ref!, source, abort),
        });

        // Another window has B signed in just as the download reads its token.
        auth.switchForOneRead("B");
        const log = await store
            .load(target!.key, target!.source)
            .catch((reason: unknown) => reason);

        expect(auth.state.readsOfB, "control: the download's token read saw B").toBe(1);
        expect(
            JSON.stringify(log),
            "A's job shows A's log (asked again) or an error, never B's",
        ).not.toContain(LOG.B);
        expect(
            sent.filter((request) => request.url === logsUrl).map((request) => request.who),
            "B's token never fetches the log of A's job",
        ).not.toContain("B");
    });

    it("#496 item 1 (c) (annotations) control: with no switch, A's read returns A's annotations", async () => {
        signIn();
        forge(githubReads);
        const w = windowOver();

        const answer = await w.coordinator.annotations(SEL, CHECK_RUN, () => true);

        expect(JSON.stringify(answer)).toContain(NOTE.A);
    });

    it("#496 item 1 (c) (annotations): a switch to B as the read starts never answers A with B's annotations", async () => {
        const auth = signIn();
        const sent = forge(githubReads);
        const w = windowOver();
        w.hooks.onAnnotations = () => auth.switchForOneRead("B");

        const answer = await w.coordinator
            .annotations(SEL, CHECK_RUN, () => true)
            .catch((reason: unknown) => reason);

        expect(auth.state.readsOfB, "control: the provider's token read saw B").toBe(1);
        expect(
            JSON.stringify(answer),
            "A's read answers with A's annotations (asked again) or fails, never B's",
        ).not.toContain(NOTE.B);
        expect(
            sent.map((request) => request.who),
            "B's token never reaches the forge for A's read",
        ).not.toContain("B");
    });

    it("#496 item 1 (d) (history): one history answer never joins A's parent checks with B's ancestor re-runs", async () => {
        const auth = signIn();
        const sent = forge(githubReads);
        const w = windowOver();
        // The parent snapshot is read under A (bound); the first-parent line's re-runs are read
        // after it, and the other window has B signed in for that read's token.
        w.hooks.onAttemptHistory = () => auth.switchForOneRead("B");

        const history = await w.coordinator.ciHistory([ANC], {
            hash: SEL,
            loaded: [
                { hash: SEL, parents: [ANC] },
                { hash: ANC, parents: [] },
            ],
        });

        expect(
            history.parent?.items?.map((item) => item.state),
            "control: the parent's checks are A's (B sees the job pass)",
        ).toEqual(["failure"]);
        expect(auth.state.readsOfB, "control: the ancestor re-run read's token saw B").toBe(1);
        expect(
            JSON.stringify(history.line),
            "the ancestor's re-runs are A's (asked again) or unavailable, never B's beside A's parent",
        ).not.toContain(JOB.B);
        expect(
            sent.map((request) => request.who),
            "B's token never reaches the forge for A's history",
        ).not.toContain("B");
    });

    it("#496 item 1 (a) (attempt history, bounded retry): with the account flipping on every read, the read is tried ACCOUNT_ATTEMPTS times, then answers unavailable", async () => {
        const auth = signIn();
        const sent = forge(githubReads);
        const w = windowOver();
        // Every provider read's token read sees B, so no attempt can finish under A.
        w.hooks.onAttemptHistory = () => {
            auth.state.oneRead = "B";
        };

        const answer = await w.coordinator.attemptHistory(SEL, () => true);

        expect(
            w.reads.filter((read) => read === `getAttemptHistory ${SEL}`).length,
            "the read is tried ACCOUNT_ATTEMPTS times, then stops",
        ).toBe(ACCOUNT_ATTEMPTS);
        expect(answer, "the read answers unavailable").toBeNull();
        expect(
            sent.map((request) => request.who),
            "B's token never reaches the forge",
        ).not.toContain("B");
    });

    it("#496 item 1 (c) (annotations, bounded retry): with the account flipping on every read, the read is tried ACCOUNT_ATTEMPTS times, then fails", async () => {
        const auth = signIn();
        const sent = forge(githubReads);
        const w = windowOver();
        w.hooks.onAnnotations = () => {
            auth.state.oneRead = "B";
        };

        const answer = await w.coordinator
            .annotations(SEL, CHECK_RUN, () => true)
            .catch((reason: unknown) => reason);

        expect(
            w.reads.filter((read) => read === `getAnnotations ${CHECK_RUN}`).length,
            "the read is tried ACCOUNT_ATTEMPTS times, then stops",
        ).toBe(ACCOUNT_ATTEMPTS);
        expect(answer, "the read fails with the account-changed reason").toEqual(
            new Error(ACCOUNT_CHANGED()),
        );
        expect(
            sent.map((request) => request.who),
            "B's token never reaches the forge",
        ).not.toContain("B");
    });

    /** The Checks tab's "changed since last green" ask for the failed job. */
    const sinceGreen = {
        hash: SEL,
        logicalCheckId: "job:CI/test",
        scopeName: "CI",
        checkName: CHECK,
        loaded: [
            { hash: SEL, parents: [ANC] },
            { hash: ANC, parents: [] },
        ],
    };

    it("#496 item 1 (e) (changed since green) evidence, not a bug: the walk sends no request and starts no provider read, even across a switch", async () => {
        const auth = signIn();
        const sent = forge(githubReads);
        const w = windowOver();
        await w.coordinator.getChecks(ANC);
        await w.coordinator.getDetail(SEL, {}, w.generations.capture(REPO));
        sent.length = 0;
        w.reads.length = 0;
        // A cache miss under B is what would tempt a walk to fetch.
        w.hooks.onAccount = () => auth.switchForOneRead("B");

        await w.coordinator.changedSinceGreen(sinceGreen, REPO).catch(() => undefined);

        expect(auth.state.readsOfB, "control: a walk account read saw B").toBe(1);
        expect(sent, "the walk reads caches and git only").toEqual([]);
        expect(w.reads, "the walk asks the provider nothing").toEqual([]);
    });

    it("#496 item 1 (e) (changed since green) control: B's own walk finds the ancestor where B sees the job pass", async () => {
        const auth = signIn();
        forge(githubReads);
        const w = windowOver();
        auth.state.current = "B";
        await w.coordinator.getChecks(ANC);
        await w.coordinator.getDetail(SEL, {}, w.generations.capture(REPO));

        const answer = await w.coordinator.changedSinceGreen(sinceGreen, REPO);

        expect(answer?.lastGreen).toBe(ANC);
    });

    it("#496 item 1 (e) (changed since green): a switch to B between the walk's cache reads never joins A's failed job with B's saved pass", async () => {
        const auth = signIn();
        forge(githubReads);
        const w = windowOver();
        // This window read both commits under both accounts earlier: each answer is saved under
        // its own account's key.
        for (const who of ["B", "A"] as const) {
            auth.state.current = who;
            await w.coordinator.getChecks(ANC);
            await w.coordinator.getDetail(SEL, {}, w.generations.capture(REPO));
        }
        auth.state.readsOfB = 0;
        // The other window has B signed in for the walk's second and third account reads, then A
        // again. A walk that reads the account once per cache read (7073c762) reads the selected
        // commit's detail and then the ancestor's checks; whichever of them lands on B, B's saved
        // pass is in reach.
        let accountReads = 0;
        w.hooks.onAccount = () => {
            accountReads += 1;
            if (accountReads === 2 || accountReads === 3) auth.state.oneRead = "B";
        };

        const answer = await w.coordinator
            .changedSinceGreen(sinceGreen, REPO)
            .catch((reason: unknown) => reason);

        expect(auth.state.readsOfB, "control: a walk account read saw B").toBeGreaterThan(0);
        expect(
            answer instanceof Error ? null : (answer as ChangedSinceGreen | undefined)?.lastGreen,
            "the job failed at the ancestor for A, so A has no last green (or the walk fails); B's saved pass must not answer",
        ).toBeNull();
    });

    it("#496 review 1 (history, persistent switch): another window switches to B and stays during an ancestor's re-run read; the history never holds B's re-runs beside A's parent", async () => {
        const auth = signIn();
        const sent = forge(githubReads);
        const w = windowOver();
        // B stays signed in from the ancestor's first token read on: the read's retry would be B's.
        w.hooks.onAttemptHistory = () => {
            auth.state.current = "B";
        };

        const history = await w.coordinator.ciHistory([ANC], {
            hash: SEL,
            loaded: [
                { hash: SEL, parents: [ANC] },
                { hash: ANC, parents: [] },
            ],
        });

        expect(auth.state.readsOfB, "control: a token read saw B").toBeGreaterThan(0);
        expect(
            JSON.stringify(history),
            "the history holds A's answers or unread ones, never B's re-runs",
        ).not.toContain(JOB.B);
        expect(
            sent.map((request) => request.who),
            "B's token never reaches the forge for A's history",
        ).not.toContain("B");
    });

    it("#496 review 2 (Problems panel batch, persistent switch): another window switches to B and stays between two jobs' annotation reads; the batch publishes none of B's annotations", async () => {
        const auth = signIn();
        const sent = forge(githubReads);
        const w = windowOver("failure", true);
        // The annotations are placed on a real file of the repository, as the Problems panel needs.
        const repo = await mkdtemp(join(tmpdir(), "intelligit-496-"));
        try {
            await mkdir(join(repo, "src"));
            await writeFile(join(repo, "src", "a.ts"), "export {};\n");
            const ctx = w.generations.capture(repo);
            const detail = await w.coordinator.getDetail(SEL, {}, ctx);
            let reads = 0;
            w.hooks.onAnnotations = () => {
                reads += 1;
                if (reads === 2) auth.state.current = "B";
            };
            const diagnostics = new CiDiagnostics({
                switchOn: () => true,
                enabled: () => true,
                repoKey: () => repo,
                headHash: async () => SEL,
                generations: w.generations,
                collection: { set: () => {}, clear: () => {} },
                annotations: (hash, checkRunId, isCurrent) =>
                    w.coordinator.annotations(hash, checkRunId, isCurrent),
            });

            await diagnostics.show({ repoKey: repo, hash: SEL, ctx, detail: detail! });

            expect(reads, "control: the second job's annotations were asked for").toBeGreaterThan(
                1,
            );
            expect(
                JSON.stringify(diagnostics.viewFor(repo, SEL)),
                "the batch holds A's annotations or none, never B's",
            ).not.toContain(NOTE.B);
            expect(
                sent.map((request) => request.who),
                "B's token never reaches the forge for A's batch",
            ).not.toContain("B");
        } finally {
            await removeScratchDirectories(repo);
        }
    });

    /** The forge for a log download of job 77; every other read is GitHub's. */
    const logRoutes =
        (logsUrl: string) =>
        (url: string, who: Who | undefined): Answer =>
            url === logsUrl
                ? who
                    ? { body: LOG[who] }
                    : { statusCode: 401 }
                : githubReads(url, who);

    it("#496 review 3 (job logs, persistent switch): another window switches to B and stays after A's detail listed the job; the log of A's job is never B's", async () => {
        const auth = signIn();
        const w = windowOver();
        const logsUrl = `${w.github.apiUrl(REF)}/repos/o/r/actions/jobs/${JOB_ID}/logs`;
        const sent = forge(logRoutes(logsUrl));
        const ctx = w.generations.capture(REPO);
        await w.coordinator.getDetail(SEL, {}, ctx);
        // B stays signed in from here on: the log is opened under B for a job only A listed.
        auth.state.current = "B";
        const store = new CiLogMemoryStore({
            download: (source, abort) => w.provider.getJobLog!(source.ref!, source, abort),
        });

        const target = await w.coordinator
            .ciLogTarget(SEL, { runId: RUN, jobId: JOB_ID, attempt: 1 }, ctx)
            .catch((reason: unknown) => reason);
        const log =
            target && typeof target === "object" && "source" in target
                ? await store
                      .load(target.key as string, target.source as never)
                      .catch((reason: unknown) => reason)
                : target;

        expect(
            JSON.stringify(log),
            "A's job shows no log (or an account change), never B's",
        ).not.toContain(LOG.B);
        expect(
            sent.filter((request) => request.url === logsUrl).map((request) => request.who),
            "B's token never fetches the log of a job only A listed",
        ).not.toContain("B");
    });

    it("#496 review 3 (log store): a log kept in memory for A is never served to B after a switch", async () => {
        const auth = signIn();
        const w = windowOver();
        const logsUrl = `${w.github.apiUrl(REF)}/repos/o/r/actions/jobs/${JOB_ID}/logs`;
        forge(logRoutes(logsUrl));
        const ctx = w.generations.capture(REPO);
        const job = { runId: RUN, jobId: JOB_ID, attempt: 1 };
        const store = new CiLogMemoryStore({
            download: (source, abort) => w.provider.getJobLog!(source.ref!, source, abort),
        });
        await w.coordinator.getDetail(SEL, {}, ctx);
        const targetA = await w.coordinator.ciLogTarget(SEL, job, ctx);
        expect(
            await store.load(targetA!.key, targetA!.source),
            "control: A's log is kept",
        ).toMatchObject({ text: LOG.A });

        // B stays signed in and lists the same job in B's own detail.
        auth.state.current = "B";
        await w.coordinator.getDetail(SEL, {}, ctx);
        const targetB = await w.coordinator.ciLogTarget(SEL, job, ctx);
        const logB = await store
            .load(targetB!.key, targetB!.source)
            .catch((reason: unknown) => reason);

        expect(JSON.stringify(logB), "B never gets the log kept for A").not.toContain(LOG.A);
    });

    it("#496 review 3 (job logs, no switch): A opens the log of A's running job after the pending TTL of its detail", async () => {
        // Before the window is built: the detail service keeps the clock it finds then.
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            signIn();
            forge(githubReads);
            const w = windowOver();
            // A running commit's detail is incomplete, so memory keeps it only for the pending TTL.
            w.provider.getDetail = async (_ref, hash) => ({
                ...detailOf(hash, "running"),
                complete: false,
            });
            const ctx = w.generations.capture(REPO);
            await w.coordinator.getDetail(SEL, {}, ctx);
            vi.setSystemTime(Date.now() + DETAIL_PENDING_TTL_MS);

            const target = await w.coordinator
                .ciLogTarget(SEL, { runId: RUN, jobId: JOB_ID, attempt: 1 }, ctx)
                .catch((reason: unknown) => reason);

            expect(target, "with no switch, A gets a log target for A's listed job").toMatchObject({
                source: { runId: RUN, jobId: JOB_ID },
            });
        } finally {
            vi.useRealTimers();
        }
    });

    it("#496 PR500 A (expired-link retry through the log store, persistent switch): the retry for a fresh link never fetches with B's token", async () => {
        const auth = signIn();
        const w = windowOver();
        const logsUrl = `${w.github.apiUrl(REF)}/repos/o/r/actions/jobs/${JOB_ID}/logs`;
        const signedLink = "https://results-receiver.actions.githubusercontent.com/logs/77?sig=abc";
        let asks = 0;
        const sent = forge((url, who) => {
            if (url === logsUrl) {
                asks += 1;
                if (asks === 1) return { statusCode: 302, headers: { location: signedLink } };
                return who ? { body: LOG[who] } : { statusCode: 401 };
            }
            if (url === signedLink) {
                // The signed link expired; B stays signed in from here on.
                auth.state.current = "B";
                return { statusCode: 410 };
            }
            return githubReads(url, who);
        });
        const ctx = w.generations.capture(REPO);
        await w.coordinator.getDetail(SEL, {}, ctx);
        const target = await w.coordinator.ciLogTarget(
            SEL,
            { runId: RUN, jobId: JOB_ID, attempt: 1 },
            ctx,
        );
        expect(target?.source.account, "control: the source is stamped with A's account").toBe(
            await w.github.accountKey(),
        );
        const store = new CiLogMemoryStore({
            download: (source, abort) => w.provider.getJobLog!(source.ref!, source, abort),
        });

        const log = await store
            .load(target!.key, target!.source)
            .catch((reason: unknown) => reason);

        expect(
            sent.filter((request) => request.url === signedLink).length,
            "control: the signed link was asked for and had expired",
        ).toBe(1);
        expect(
            sent.filter((request) => request.url === logsUrl).map((request) => request.who),
            "the retry for a fresh link never fetches with B's token",
        ).not.toContain("B");
        expect(JSON.stringify(log), "A's job never shows B's log").not.toContain(LOG.B);
    });

    it("#496 PR500 C (Problems panel batch, switch while the annotations are placed): nothing of A's is published once B is signed in", async () => {
        const auth = signIn();
        forge(githubReads);
        const w = windowOver("failure", true);
        const repo = await mkdtemp(join(tmpdir(), "intelligit-496-"));
        try {
            await mkdir(join(repo, "src"));
            await writeFile(join(repo, "src", "a.ts"), "export {};\n");
            const ctx = w.generations.capture(repo);
            const detail = await w.coordinator.getDetail(SEL, {}, ctx);
            const bound = detailAccount(detail!)!;
            const signedIn = bound.signedIn.bind(bound);
            let checks = 0;
            // The batch's end check still reads A; B is signed in from then on, while the files are placed.
            bound.signedIn = async () => {
                const who = await signedIn();
                checks += 1;
                if (checks === 1) auth.state.current = "B";
                return who;
            };
            const placed: string[] = [];
            const diagnostics = new CiDiagnostics({
                switchOn: () => true,
                enabled: () => true,
                repoKey: () => repo,
                headHash: async () => SEL,
                generations: w.generations,
                collection: {
                    set: (_uri: unknown, list: unknown) => placed.push(JSON.stringify(list)),
                    clear: () => {},
                },
                annotations: (hash, checkRunId, isCurrent) =>
                    w.coordinator.annotations(hash, checkRunId, isCurrent),
            });

            await diagnostics.show({ repoKey: repo, hash: SEL, ctx, detail: detail! });

            expect(checks, "control: the batch's end check ran").toBeGreaterThan(0);
            expect(
                JSON.stringify(placed),
                "the Problems panel gets none of A's annotations once B is signed in",
            ).not.toContain(NOTE.A);
            expect(
                diagnostics.viewFor(repo, SEL)?.unavailable,
                "the Checks tab shows the account change",
            ).toEqual({ reason: ACCOUNT_CHANGED() });
        } finally {
            await removeScratchDirectories(repo);
        }
    });

    it("#496 PR500 H (Problems panel batch, HEAD moves while the account is read last): nothing is published for the old HEAD", async () => {
        signIn();
        forge(githubReads);
        const w = windowOver("failure", true);
        const repo = await mkdtemp(join(tmpdir(), "intelligit-496-"));
        try {
            await mkdir(join(repo, "src"));
            await writeFile(join(repo, "src", "a.ts"), "export {};\n");
            const ctx = w.generations.capture(repo);
            const detail = await w.coordinator.getDetail(SEL, {}, ctx);
            const bound = detailAccount(detail!)!;
            const signedIn = bound.signedIn.bind(bound);
            let head = SEL;
            let checks = 0;
            // A stays signed in; HEAD moves to another commit while the last account check reads.
            bound.signedIn = async () => {
                const who = await signedIn();
                checks += 1;
                if (checks === 2) head = "f".repeat(40);
                return who;
            };
            const placed: string[] = [];
            const diagnostics = new CiDiagnostics({
                switchOn: () => true,
                enabled: () => true,
                repoKey: () => repo,
                headHash: async () => head,
                generations: w.generations,
                collection: {
                    set: (_uri: unknown, list: unknown) => placed.push(JSON.stringify(list)),
                    clear: () => {},
                },
                annotations: (hash, checkRunId, isCurrent) =>
                    w.coordinator.annotations(hash, checkRunId, isCurrent),
            });

            await diagnostics.show({ repoKey: repo, hash: SEL, ctx, detail: detail! });

            expect(checks, "control: the last account check ran").toBe(2);
            expect(placed, "nothing is published once HEAD moved to another commit").toEqual([]);
        } finally {
            await removeScratchDirectories(repo);
        }
    });

    it("#496 PR500 D (job logs, discarded tries): a refresh whose every try under B is thrown away leaves A's listed job openable by A", async () => {
        const auth = signIn();
        forge(githubReads);
        const w = windowOver();
        const ctx = w.generations.capture(REPO);
        await w.coordinator.getDetail(SEL, {}, ctx);
        const keyA = await w.github.accountKey();
        // Each try reads B as it starts and A as it confirms its answer (both outside the try's
        // account scope), so every try under B is thrown away.
        let outside = 0;
        w.hooks.onAccount = () => {
            if (enclosingTokenAccount()) return;
            outside += 1;
            auth.state.current = outside % 2 === 1 ? "B" : "A";
        };
        const refreshed = await w.coordinator.getDetail(SEL, { force: true }, ctx);
        w.hooks.onAccount = () => {};
        expect(JSON.stringify(refreshed), "control: every try was thrown away").toContain(
            ACCOUNT_CHANGED(),
        );

        const target = await w.coordinator
            .ciLogTarget(SEL, { runId: RUN, jobId: JOB_ID, attempt: 1 }, ctx)
            .catch((reason: unknown) => reason);

        expect(target, "A opens the log of the job A's detail listed, bound to A").toMatchObject({
            source: { runId: RUN, jobId: JOB_ID, account: keyA },
        });
    });

    it("#496 PR500 E (job logs, same commit in another repository): a fork's log opens under its own account after the commit was listed for A in the first repository", async () => {
        const auth = signIn();
        forge(githubReads);
        const w = windowOver();
        await w.coordinator.getDetail(SEL, {}, w.generations.capture(REPO));
        // The view switches to a fork that has the same commit, with B signed in by then.
        const fork = { ...REF, repo: "fork" } as ProviderRepoRef;
        w.provider.match = () => fork;
        w.coordinator.clearProviderResolution();
        auth.state.current = "B";
        const keyB = await w.github.accountKey();

        const target = await w.coordinator
            .ciLogTarget(
                SEL,
                { runId: RUN, jobId: JOB_ID, attempt: 1 },
                w.generations.capture("/fork"),
            )
            .catch((reason: unknown) => reason);

        expect(target, "the fork's job gets a log target bound to B").toMatchObject({
            source: { ref: fork, account: keyB },
        });
    });
});

describe("#496 item 2: a job-log download checks the account on every redirect hop", () => {
    const switches = [
        [
            "this window's sign-in changes",
            (auth: ReturnType<typeof signIn>, generations: CiGenerations) => {
                auth.state.current = "B";
                generations.bumpAuth();
            },
        ],
        [
            "another window switches the account",
            (auth: ReturnType<typeof signIn>, _generations: CiGenerations) => {
                auth.state.current = "B";
            },
        ],
    ] as const;
    const BLOB = "https://results-receiver.actions.githubusercontent.com/logs/77?sig=abc";

    function logOver() {
        const auth = signIn();
        const generations = new CiGenerations();
        const github = githubOver(generations);
        const logsUrl = `${github.apiUrl(REF)}/repos/o/r/actions/jobs/${JOB_ID}/logs`;
        const read = () =>
            github
                .getJobLog(REF, { runId: RUN, jobId: JOB_ID, attempt: 1 }, signal())
                .catch((reason: unknown) => reason);
        return { auth, generations, github, logsUrl, read };
    }

    it.each(switches)(
        "#496 item 2 (same-origin redirect, %s): the hop after the switch is not sent with A's token",
        async (_name, switchToB) => {
            const { auth, generations, github, logsUrl, read } = logOver();
            // Same origin, so the download keeps the credential for this hop.
            const moved = new URL(`/_moved/${JOB_ID}`, github.apiUrl(REF)).href;
            const sent = forge((url, who) => {
                if (url === logsUrl) {
                    // The switch lands while hop 1 is with the forge.
                    switchToB(auth, generations);
                    return { statusCode: 302, headers: { location: moved } };
                }
                if (url === moved) return who ? { body: LOG[who] } : { statusCode: 401 };
                throw new Error(`unexpected request ${url}`);
            });

            await read();

            expect(sent[0], "control: hop 1 went out with A's token").toMatchObject({
                url: logsUrl,
                who: "A",
            });
            expect(
                sent.filter((request) => request.url === moved).map((request) => request.who),
                "the hop after the switch never carries A's stale token",
            ).not.toContain("A");
        },
    );

    it("#496 item 2 (same-origin redirect) control: with no switch the hop is sent with A's token and the log downloads", async () => {
        const { github, logsUrl, read } = logOver();
        const moved = new URL(`/_moved/${JOB_ID}`, github.apiUrl(REF)).href;
        const sent = forge((url, who) => {
            if (url === logsUrl) return { statusCode: 302, headers: { location: moved } };
            if (url === moved) return who ? { body: LOG[who] } : { statusCode: 401 };
            throw new Error(`unexpected request ${url}`);
        });

        const log = await read();

        expect(log).toEqual({ text: LOG.A, truncated: false });
        expect(sent.map(({ url, who }) => ({ url, who }))).toEqual([
            { url: logsUrl, who: "A" },
            { url: moved, who: "A" },
        ]);
    });

    it("#496 item 2 (same-origin redirect, this window signs out and back in as A): the hop after the sign-in change is not sent", async () => {
        const { generations, github, logsUrl, read } = logOver();
        const moved = new URL(`/_moved/${JOB_ID}`, github.apiUrl(REF)).href;
        const sent = forge((url, who) => {
            if (url === logsUrl) {
                // The account stays A; only this window's sign-in generation moves.
                generations.bumpAuth();
                return { statusCode: 302, headers: { location: moved } };
            }
            if (url === moved) return who ? { body: LOG[who] } : { statusCode: 401 };
            throw new Error(`unexpected request ${url}`);
        });

        await read();

        expect(sent[0], "control: hop 1 went out with A's token").toMatchObject({
            url: logsUrl,
            who: "A",
        });
        expect(
            sent.filter((request) => request.url === moved),
            "the token read before the sign-in change is not carried to the next hop",
        ).toEqual([]);
    });

    /** The providers that read a stored token, built by activation over one store every window shares. */
    const tokenProviders = [
        [
            "GitLab",
            (provider: CommitChecksProvider) => provider instanceof GitLabProvider,
            { host: "gitlab.com", owner: "o", repo: "r" },
        ],
        [
            "Bitbucket Cloud",
            (provider: CommitChecksProvider) => provider instanceof BitbucketCloudProvider,
            { host: "bitbucket.org", workspace: "o", repo: "r" },
        ],
    ] as const;

    function tokenLogOver(isProvider: (provider: CommitChecksProvider) => boolean) {
        const stored = { current: "A" as Who };
        const store = { get: async () => `token-${stored.current}` } as unknown as CredentialStore;
        const provider = createCommitChecksProviders(
            new CommitChecksRequestGateRegistry("paused"),
            store,
            undefined,
            new CiGenerations(),
        ).find(isProvider);
        if (!provider?.getJobLog) throw new Error("activation built no such provider");
        return { stored, provider };
    }

    it.each(tokenProviders)(
        "#496 item 2 (%s, same-origin redirect) control: with no switch the hop is sent with A's token and the log downloads",
        async (_name, isProvider, ref) => {
            const { provider } = tokenLogOver(isProvider);
            let first: string | undefined;
            const sent = forge((url, who) => {
                first ??= url;
                if (url === first)
                    return { statusCode: 302, headers: { location: `${first}/moved` } };
                if (url === `${first}/moved`) return who ? { body: LOG[who] } : { statusCode: 401 };
                throw new Error(`unexpected request ${url}`);
            });

            const log = await provider.getJobLog!(
                ref as ProviderRepoRef,
                { runId: RUN, jobId: JOB_ID, attempt: 1 },
                signal(),
            );

            expect(log).toEqual({ text: LOG.A, truncated: false });
            expect(sent.map(({ who }) => who)).toEqual(["A", "A"]);
        },
    );

    it.each(tokenProviders)(
        "#496 item 2 (%s, same-origin redirect, another window stores another token): the hop after the switch is not sent with A's token",
        async (_name, isProvider, ref) => {
            const { stored, provider } = tokenLogOver(isProvider);
            let first: string | undefined;
            const sent = forge((url, who) => {
                first ??= url;
                if (url === first) {
                    stored.current = "B";
                    return { statusCode: 302, headers: { location: `${first}/moved` } };
                }
                if (url === `${first}/moved`) return who ? { body: LOG[who] } : { statusCode: 401 };
                throw new Error(`unexpected request ${url}`);
            });

            await provider.getJobLog!(
                ref as ProviderRepoRef,
                { runId: RUN, jobId: JOB_ID, attempt: 1 },
                signal(),
            ).catch((reason: unknown) => reason);

            expect(sent[0]?.who, "control: hop 1 went out with A's token").toBe("A");
            expect(
                sent
                    .filter((request) => request.url === `${first}/moved`)
                    .map((request) => request.who),
                "the hop after the switch never carries A's stale token",
            ).not.toContain("A");
        },
    );

    it.each(switches)(
        "#496 review 4 (first request, %s): a download the gate admits after the switch is not sent with A's token",
        async (_name, switchToB) => {
            const { auth, generations, logsUrl, read } = logOver();
            const sent = forge((url, who) =>
                url === logsUrl && who ? { body: LOG[who] } : { statusCode: 401 },
            );
            const readsBefore = ui.session.mock.calls.length;
            let tokenReads = 0;

            // The switch lands once the gate admits the download, after it read A's token.
            await withSendGuard(() => {
                tokenReads = ui.session.mock.calls.length - readsBefore;
                switchToB(auth, generations);
                return true;
            }, read);

            expect(tokenReads, "control: the token was read before the gate admitted it").toBe(1);
            expect(
                sent.map((request) => request.who),
                "the first request never carries A's stale token",
            ).not.toContain("A");
        },
    );

    it("#496 review 5a (two same-origin redirects, another window switches before the third request): the third request carries no stale token", async () => {
        const { auth, github, logsUrl, read } = logOver();
        const moved = (n: number) => new URL(`/_moved/${n}/${JOB_ID}`, github.apiUrl(REF)).href;
        const sent = forge((url, who) => {
            if (url === logsUrl) return { statusCode: 302, headers: { location: moved(1) } };
            if (url === moved(1)) {
                auth.state.current = "B";
                return { statusCode: 302, headers: { location: moved(2) } };
            }
            if (url === moved(2)) return who ? { body: LOG[who] } : { statusCode: 401 };
            throw new Error(`unexpected request ${url}`);
        });

        await read();

        expect(
            sent.slice(0, 2).map((request) => request.who),
            "control: the first two requests carried A's token",
        ).toEqual(["A", "A"]);
        expect(
            sent.filter((request) => request.url === moved(2)).map((request) => request.who),
            "the third request never carries A's stale token",
        ).not.toContain("A");
    });

    it.each(switches)(
        "#496 review 5b (cross-origin signed link, %s): a hop that carries no token is not refused after the switch, so the log downloads",
        async (_name, switchToB) => {
            const { auth, generations, logsUrl, read } = logOver();
            const sent = forge((url) => {
                if (url === logsUrl) {
                    switchToB(auth, generations);
                    return { statusCode: 302, headers: { location: BLOB } };
                }
                if (url === BLOB) return { body: "the log" };
                throw new Error(`unexpected request ${url}`);
            });

            const log = await read();

            expect(log).toEqual({ text: "the log", truncated: false });
            expect(sent.map(({ url, who }) => ({ url, who }))).toEqual([
                { url: logsUrl, who: "A" },
                { url: BLOB, who: undefined },
            ]);
        },
    );

    it("#496 review 5c (same-origin redirect in an account-bound read, another window switches): the refused hop marks the read refused", async () => {
        const auth = signIn();
        const github = githubOver(new CiGenerations());
        const keyA = await github.accountKey();
        const logsUrl = `${github.apiUrl(REF)}/repos/o/r/actions/jobs/${JOB_ID}/logs`;
        const moved = new URL(`/_moved/${JOB_ID}`, github.apiUrl(REF)).href;
        const sent = forge((url, who) => {
            if (url === logsUrl) {
                auth.state.current = "B";
                return { statusCode: 302, headers: { location: moved } };
            }
            if (url === moved) return who ? { body: LOG[who] } : { statusCode: 401 };
            throw new Error(`unexpected request ${url}`);
        });
        const scope = { account: keyA, refused: false };

        await withTokenAccount(scope, () =>
            github.getJobLog(REF, { runId: RUN, jobId: JOB_ID, attempt: 1 }, signal()),
        ).catch(() => undefined);

        expect(sent[0]?.who, "control: hop 1 went out with A's token").toBe("A");
        expect(scope.refused, "the hop refused for another account marks the read refused").toBe(
            true,
        );
    });

    it("#496 PR500 B (first request, this window's sign-in changes during the provider's own account read): nothing is sent", async () => {
        const { generations, logsUrl, read } = logOver();
        const sent = forge((url, who) =>
            url === logsUrl && who ? { body: LOG[who] } : { statusCode: 401 },
        );
        const session = ui.session.getMockImplementation()!;
        let reads = 0;
        ui.session.mockImplementation(async (...args: unknown[]) => {
            reads += 1;
            // Read 1 is the download's token; read 2 is the provider's own account read right
            // before the first request. The account stays A; only the sign-in generation moves.
            if (reads === 2) generations.bumpAuth();
            return session(...args);
        });

        await read();

        expect(reads, "control: the provider read the account again before the request").toBe(2);
        expect(sent, "nothing is sent with the token read before the sign-in change").toEqual([]);
    });

    it.each(switches)(
        "#496 item 2 (expired-link retry, %s): the retry after the switch is not sent with A's token",
        async (_name, switchToB) => {
            const { auth, generations, logsUrl, read } = logOver();
            let logsAsks = 0;
            const sent = forge((url, who) => {
                if (url === logsUrl) {
                    logsAsks += 1;
                    if (logsAsks === 1) return { statusCode: 302, headers: { location: BLOB } };
                    return who ? { body: LOG[who] } : { statusCode: 401 };
                }
                if (url === BLOB) {
                    // The signed link expired; the switch lands before the provider asks again.
                    switchToB(auth, generations);
                    return { statusCode: 410 };
                }
                throw new Error(`unexpected request ${url}`);
            });

            await read();

            const asks = sent.filter((request) => request.url === logsUrl);
            expect(asks[0]?.who, "control: the first ask went out with A's token").toBe("A");
            expect(
                asks.slice(1).map((request) => request.who),
                "the retry for a fresh link never carries A's stale token",
            ).not.toContain("A");
        },
    );

    it("#496 item 2 evidence, not a bug: a cross-origin redirect target never receives the token", async () => {
        const { logsUrl, read } = logOver();
        const sent = forge((url) => {
            if (url === logsUrl) return { statusCode: 302, headers: { location: BLOB } };
            if (url === BLOB) return { body: "the log" };
            throw new Error(`unexpected request ${url}`);
        });

        const log = await read();

        expect(log).toEqual({ text: "the log", truncated: false });
        expect(sent.map(({ url, who }) => ({ url, who }))).toEqual([
            { url: logsUrl, who: "A" },
            { url: BLOB, who: undefined },
        ]);
        expect(
            JSON.stringify(sent[1]?.headers),
            "no header to the signed host holds the token",
        ).not.toContain("token-A");
    });
});

describe("#496 item 5: writes and log downloads carry their account to the request gate", () => {
    const writes: readonly (readonly [string, CiActionRequest, CiState])[] = [
        ["Re-run", { action: "rerunFailed", runId: RUN, attempt: 1 }, "failure"],
        ["Cancel", { action: "cancel", runId: RUN, attempt: 1 }, "running"],
    ];

    /** The account keys the provider itself builds for A and B. */
    async function keysOf(auth: ReturnType<typeof signIn>, github: GitHubProvider) {
        const keyA = await github.accountKey();
        auth.state.current = "B";
        const keyB = await github.accountKey();
        auth.state.current = "A";
        return { keyA, keyB };
    }

    it.each(writes)(
        "#496 item 5 (%s): bound to the signed-in account the write is sent; bound to another it is refused unsent",
        async (_name, request) => {
            const auth = signIn();
            const github = githubOver(new CiGenerations());
            const { keyA, keyB } = await keysOf(auth, github);
            const sent = forge(() => ({ statusCode: 202, body: {} }));

            const own = { account: keyA, refused: false };
            const failure = await withTokenAccount(own, () =>
                github.runAction(REF, request, async () => {}),
            ).catch((reason: unknown) => reason);
            expect(own.refused, "the gate accepts the write's own account").toBe(false);
            expect(failure).toBeUndefined();
            expect(sent.map(({ method, who }) => [method, who])).toEqual([["POST", "A"]]);

            sent.length = 0;
            const other = { account: keyB, refused: false };
            await withTokenAccount(other, () =>
                github.runAction(REF, request, async () => {}),
            ).catch(() => undefined);
            expect(other.refused, "the gate saw A's account on the write and refused it").toBe(
                true,
            );
            expect(sent, "a write bound to B sends nothing with A's token").toEqual([]);
        },
    );

    it("#496 item 5 (log download): bound to the signed-in account the download is sent; bound to another it is refused unsent", async () => {
        const auth = signIn();
        const github = githubOver(new CiGenerations());
        const { keyA, keyB } = await keysOf(auth, github);
        const logsUrl = `${github.apiUrl(REF)}/repos/o/r/actions/jobs/${JOB_ID}/logs`;
        const sent = forge((url, who) =>
            url === logsUrl && who ? { body: LOG[who] } : { statusCode: 401 },
        );
        const job = { runId: RUN, jobId: JOB_ID, attempt: 1 };

        const own = { account: keyA, refused: false };
        const log = await withTokenAccount(own, () => github.getJobLog(REF, job, signal())).catch(
            (reason: unknown) => reason,
        );
        expect(own.refused, "the gate accepts the download's own account").toBe(false);
        expect(log).toEqual({ text: LOG.A, truncated: false });
        expect(sent.map(({ url, who }) => [url, who])).toEqual([[logsUrl, "A"]]);

        sent.length = 0;
        const other = { account: keyB, refused: false };
        await withTokenAccount(other, () => github.getJobLog(REF, job, signal())).catch(
            () => undefined,
        );
        expect(other.refused, "the gate saw A's account on the download and refused it").toBe(true);
        expect(sent, "a download bound to B sends nothing with A's token").toEqual([]);
    });

    const fenceStores: CiActionFenceStore[] = [];
    afterEach(() => {
        for (const fences of fenceStores.splice(0)) fences.dispose();
    });

    /** The forge for a write: the action endpoints accept it; every read is GitHub's. */
    const writeRoutes = (url: string, who: Who | undefined): Answer =>
        url.endsWith("/cancel") || url.endsWith("/rerun-failed-jobs")
            ? { statusCode: 202, body: {} }
            : githubReads(url, who);

    /** Runs the write from the Checks tab of `w`, with its own fence store. */
    function act(
        w: Pick<ReturnType<typeof windowOver>, "coordinator" | "generations">,
        request: CiActionRequest,
    ) {
        const fences = new CiActionFenceStore(memento());
        fenceStores.push(fences);
        return runCiAction(
            { coordinator: w.coordinator, fences },
            SEL,
            request,
            w.generations.capture(REPO),
        );
    }

    /** The writes of the providers that read a stored token, each from its own window. */
    const tokenWrites = [
        [
            "GitLab, Re-run",
            (provider: CommitChecksProvider) => provider instanceof GitLabProvider,
            { host: "gitlab.com", owner: "o", repo: "r" },
            { action: "rerunFailed", runId: RUN, attempt: 1 },
            "failure",
        ],
        [
            "Bitbucket Cloud, Cancel",
            (provider: CommitChecksProvider) => provider instanceof BitbucketCloudProvider,
            { host: "bitbucket.org", workspace: "o", repo: "r" },
            { action: "cancel", runId: RUN, attempt: 1 },
            "running",
        ],
    ] as const;

    it.each(tokenWrites)(
        "#496 review 6 (%s) evidence, not a bug: with no switch the write is sent once with A's token and reaches the caller as done",
        async (_name, isProvider, ref, request, runState) => {
            const generations = new CiGenerations();
            const store = { get: async () => "token-A" } as unknown as CredentialStore;
            const real = createCommitChecksProviders(
                new CommitChecksRequestGateRegistry("paused"),
                store,
                undefined,
                generations,
            ).find(isProvider);
            if (!real?.runAction) throw new Error("activation built no such provider");
            let attempts = 0;
            const provider = {
                id: real.id,
                capabilities: real.capabilities,
                match: () => ref,
                keyFor: (repoRef: ProviderRepoRef) => real.keyFor(repoRef),
                apiUrl: real.apiUrl?.bind(real),
                actionEvidence: real.actionEvidence?.bind(real),
                accountKey: real.accountKey?.bind(real),
                getChecks: real.getChecks.bind(real),
                getDetail: async (_ref: ProviderRepoRef, hash: string) => detailOf(hash, runState),
                runAction: (
                    repoRef: ProviderRepoRef,
                    action: CiActionRequest,
                    beforeSend: () => Promise<void>,
                ) => {
                    attempts += 1;
                    return real.runAction!(repoRef, action, beforeSend);
                },
            } as unknown as CommitChecksProvider;
            const sent = forge((url) => {
                const { pathname } = new URL(url);
                // Bitbucket Cloud reads the pipeline before its Stop: still running, the attempt shown.
                if (pathname.endsWith(`/pipelines/${RUN}`)) {
                    return { body: { uuid: RUN, state: { name: "IN_PROGRESS" }, run_number: 1 } };
                }
                if (pathname.endsWith("/retry") || pathname.endsWith("/stopPipeline")) {
                    return { statusCode: 202, body: {} };
                }
                return { statusCode: 404, body: {} };
            });

            const outcome = await act(
                { coordinator: coordinatorOver(provider, generations), generations },
                request as CiActionRequest,
            );

            expect(outcome).toEqual({ outcome: "ok" });
            expect(attempts, "the provider is asked once").toBe(1);
            expect(
                sent.filter((sentRequest) => sentRequest.method === "POST").map((post) => post.who),
            ).toEqual(["A"]);
        },
    );

    it.each(writes)(
        "#496 item 5 (%s) control: with no switch the write is sent once with A's token and reaches the caller as done",
        async (_name, request, runState) => {
            signIn();
            const sent = forge(writeRoutes);
            const w = windowOver(runState);

            const outcome = await act(w, request);

            expect(outcome).toEqual({ outcome: "ok" });
            expect(
                sent.filter((sentRequest) => sentRequest.method === "POST").map((post) => post.who),
            ).toEqual(["A"]);
        },
    );

    it.each(writes)(
        "#496 item 5 (%s, refused): a write refused for another account's token sends nothing, is not retried, and reaches the caller as a failure",
        async (_name, request, runState) => {
            const auth = signIn();
            const sent = forge(writeRoutes);
            const w = windowOver(runState);
            let attempts = 0;
            w.hooks.onAction = () => {
                attempts += 1;
                auth.switchForOneRead("B");
            };

            const outcome = await act(w, request);

            expect(auth.state.readsOfB, "control: the write's token read saw B").toBe(1);
            expect(attempts, "the refused write is attempted once, never again").toBe(1);
            expect(
                sent.filter((sentRequest) => sentRequest.method === "POST"),
                "the refused write sends nothing",
            ).toEqual([]);
            expect(outcome, "the user sees the refused write as a failure").toEqual({
                outcome: "failed",
                message: ACCOUNT_CHANGED(),
            });
        },
    );

    it.each(writes)(
        "#496 item 5 (%s, bug): a write confirmed under A is never sent with B's token when another window switches just before it reads its token",
        async (_name, request, runState) => {
            const auth = signIn();
            const sent = forge(writeRoutes);
            const w = windowOver(runState);
            w.hooks.onAction = () => auth.switchForOneRead("B");

            await act(w, request);

            expect(auth.state.readsOfB, "control: the write's token read saw B").toBe(1);
            expect(
                sent.filter((sentRequest) => sentRequest.method === "POST").map((post) => post.who),
                "the write the user confirmed under A is never sent with B's token",
            ).not.toContain("B");
        },
    );

    it.each(writes)(
        "#496 PR500 F (%s, A to B to A around the fresh read): an action whose fresh detail was read under B stops with the account change and sends nothing",
        async (_name, request, runState) => {
            const auth = signIn();
            const sent = forge(writeRoutes);
            const w = windowOver(runState);
            let accountReads = 0;
            // The action reads A; another window has B signed in from the fresh detail read on,
            // and A again by the time the write starts.
            w.hooks.onAccount = () => {
                accountReads += 1;
                if (accountReads === 2) auth.state.current = "B";
            };
            w.hooks.onAction = () => {
                auth.state.current = "A";
            };

            const outcome = await act(w, request);

            expect(
                auth.state.readsOfB,
                "control: the fresh detail was read under B",
            ).toBeGreaterThan(0);
            expect(
                sent.filter((sentRequest) => sentRequest.method === "POST"),
                "nothing is sent for a baseline read under B",
            ).toEqual([]);
            expect(outcome, "the user sees the account change").toEqual({
                outcome: "failed",
                message: ACCOUNT_CHANGED(),
            });
        },
    );

    it.each(writes)(
        "#496 PR500 G (%s, another window switches while the fence is written): nothing is sent, the action fails with the account change, and no fence is left",
        async (_name, request, runState) => {
            const auth = signIn();
            const sent = forge(writeRoutes);
            const w = windowOver(runState);
            const fences = new CiActionFenceStore(memento());
            fenceStores.push(fences);
            const begin = fences.begin.bind(fences);
            fences.begin = async (start) => {
                auth.state.current = "B";
                return begin(start);
            };

            const outcome = await runCiAction(
                { coordinator: w.coordinator, fences },
                SEL,
                request,
                w.generations.capture(REPO),
            );

            expect(
                sent.filter((sentRequest) => sentRequest.method === "POST"),
                "nothing is sent once B is signed in",
            ).toEqual([]);
            expect(outcome, "the user sees the account change").toEqual({
                outcome: "failed",
                message: ACCOUNT_CHANGED(),
            });
            expect(fences.fenceFor(REPO, SEL), "no fence is left behind").toBeUndefined();
        },
    );
});
