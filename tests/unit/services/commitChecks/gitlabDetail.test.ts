import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { interpolateL10n } from "../../../helpers/l10nTestHelper";
import pipelineFixture from "../../../fixtures/commitChecks/gitlab/pipeline.json";
import pipelinesFixture from "../../../fixtures/commitChecks/gitlab/pipelines.json";
import jobFixture from "../../../fixtures/commitChecks/gitlab/job.json";
import {
    HttpError,
    type FetchJson,
    type FetchJsonWithMeta,
    type FetchResponse,
} from "../../../../src/services/commitChecks/http";
import type { CredentialStore } from "../../../../src/services/commitChecks/credentialStore";
import type {
    CiFailedScanCursor,
    ProviderRepoRef,
} from "../../../../src/services/commitChecks/types";
import type { CiJob, CommitCiDetail } from "../../../../src/types";

vi.mock("vscode", () => ({
    l10n: { t: interpolateL10n },
}));

import { GitLabProvider } from "../../../../src/services/commitChecks/gitlabProvider";
import { RequestGateCooldownError } from "../../../../src/services/commitChecks/requestGate";
import {
    CommitCiDetailService,
    type CiFailedScanHooks,
} from "../../../../src/services/commitChecks/detailService";
import { CiDetailPersistentCache } from "../../../../src/services/commitChecks/detailPersistentCache";
import { NO_CI_CAPABILITIES } from "../../../../src/shared/ci/capabilities";
import { logicalCheckId } from "../../../../src/shared/ci/identity";

const SHA = pipelineFixture.sha;
const TOKEN = "gl-token";
const PIPELINE_ID = String(pipelineFixture.id);
const PROJECT = "https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab-runner";
const ref = { host: "gitlab.com", owner: "gitlab-org", repo: "gitlab-runner" } as ProviderRepoRef;
const KEY = `gitlab:repo@${SHA}:-#detail`;
const SERVE = { repoKey: "repo", capabilities: NO_CI_CAPABILITIES };
const REFUSED = "The provider's next-page link was refused.";
const CHANGED = "Remote data changed. Reload and try again.";
const UNVERIFIED =
    "This pipeline has no update time, so a retry during the scan cannot be ruled out.";
/** The fields GitLab's project pipeline list carries, as recorded; no user, no duration. */
const LIST_FIELDS = Object.keys(pipelinesFixture[0]);

type Json = Record<string, unknown>;

/** A job from the recorded fixture, renumbered; `id` doubles as its commit-status id. */
function job(id: number, status = "success", overrides: Json = {}): Json {
    return {
        ...jobFixture,
        id,
        name: `job ${id}`,
        stage: "test",
        status,
        web_url: `https://gitlab.com/gitlab-org/gitlab-runner/-/jobs/${id}`,
        ...overrides,
    };
}

function jobs(count: number, status = "success", from = 1): Json[] {
    return Array.from({ length: count }, (_, i) => job(from + i, status));
}

function pipeline(overrides: Json = {}): Json {
    return { ...pipelineFixture, ...overrides };
}

interface FakeGitLab {
    /** Each pipeline as the single-pipeline request returns it. */
    pipelines: Json[];
    jobsByPipeline: Map<string, Json[]>;
    /** `include_retried=true`: retried jobs too; defaults to `jobsByPipeline`. */
    retriedByPipeline?: Map<string, Json[]>;
    /** Commit statuses: GitLab lists every job as one too, under the job's id. */
    statuses: Json[];
    /** Throws for a URL the test wants to fail; consulted on every request. */
    fail?: (url: string) => Error | undefined;
    /** Overrides the `x-next-page` header of a list page. */
    nextPage?: (url: string, page: number) => string | undefined;
    onRequest?: (url: string) => void;
}

/** In-memory GitLab REST API v4: pipelines, one pipeline, its jobs and the commit statuses. */
function fakeGitLab(state: FakeGitLab) {
    const log: string[] = [];
    const headersSeen: Record<string, string>[] = [];
    const paged = (url: string, all: Json[], pick = (item: Json) => item): FetchResponse => {
        const parsed = new URL(url);
        const page = Number(parsed.searchParams.get("page") ?? "1");
        // GitLab's default page size, so a request that omits per_page gets fewer items.
        const perPage = Number(parsed.searchParams.get("per_page") ?? "20");
        const next =
            state.nextPage?.(url, page) ?? (page * perPage < all.length ? String(page + 1) : "");
        return {
            statusCode: 200,
            headers: {
                "x-page": String(page),
                "x-per-page": String(perPage),
                "x-next-page": next,
                "x-total": String(all.length),
            },
            body: all.slice((page - 1) * perPage, page * perPage).map(pick),
        };
    };
    const respond = (url: string, headers: Record<string, string>): FetchResponse => {
        log.push(url);
        headersSeen.push(headers);
        state.onRequest?.(url);
        const error = state.fail?.(url);
        if (error) throw error;
        const path = new URL(url).pathname;
        const project = "/api/v4/projects/gitlab-org%2Fgitlab-runner";
        if (path === `${project}/pipelines`) {
            return paged(url, state.pipelines, (p) =>
                Object.fromEntries(Object.entries(p).filter(([k]) => LIST_FIELDS.includes(k))),
            );
        }
        if (path === `${project}/repository/commits/${SHA}/statuses`) {
            return paged(url, state.statuses);
        }
        const one = new RegExp(`^${project}/pipelines/(\\d+)$`).exec(path);
        const found = one && state.pipelines.find((p) => String(p.id) === one[1]);
        if (found) return { statusCode: 200, headers: {}, body: found };
        const jobsMatch = new RegExp(`^${project}/pipelines/(\\d+)/jobs$`).exec(path);
        if (jobsMatch) {
            const scopes = new URL(url).searchParams.getAll("scope[]");
            const byPipeline =
                new URL(url).searchParams.get("include_retried") === "true"
                    ? (state.retriedByPipeline ?? state.jobsByPipeline)
                    : state.jobsByPipeline;
            const all = (byPipeline.get(jobsMatch[1]) ?? []).filter(
                (j) => scopes.length === 0 || scopes.includes(String(j.status)),
            );
            return paged(url, all);
        }
        throw new HttpError(404, `HTTP 404: ${url}`, {});
    };
    const fetchWithMeta: FetchJsonWithMeta = vi.fn(async (url: string, headers) =>
        respond(url, headers),
    );
    const fetchJson: FetchJson = vi.fn(async (url: string, headers) => respond(url, headers).body);
    return { log, headersSeen, fetchJson, fetchWithMeta };
}

function state(partial: Partial<FakeGitLab> = {}): FakeGitLab {
    return {
        pipelines: [pipeline({ status: "success" })],
        jobsByPipeline: new Map([[PIPELINE_ID, [jobFixture]]]),
        statuses: [],
        ...partial,
    };
}

function tokenStore(token: string | null = TOKEN): CredentialStore {
    return { get: vi.fn(async () => token) } as unknown as CredentialStore;
}

function provider(
    gl: ReturnType<typeof fakeGitLab>,
    fetchWithMeta: FetchJsonWithMeta = gl.fetchWithMeta,
    cooldownEnd?: (url: string) => number,
): GitLabProvider {
    return new GitLabProvider(gl.fetchJson, tokenStore(), undefined, fetchWithMeta, cooldownEnd);
}

/** Pages requested of the failed-jobs collection, in order. */
function scanPages(log: readonly string[]): number[] {
    return log
        .filter((url) => new URL(url).searchParams.getAll("scope[]").includes("failed"))
        .map((url) => Number(new URL(url).searchParams.get("page") ?? "1"));
}

function jobPages(log: readonly string[]): number[] {
    return log
        .filter((url) => new URL(url).pathname.endsWith("/jobs"))
        .filter((url) => new URL(url).searchParams.getAll("scope[]").length === 0)
        .filter((url) => !new URL(url).searchParams.has("include_retried"))
        .map((url) => Number(new URL(url).searchParams.get("page") ?? "1"));
}

function isScanPage(url: string, page: number): boolean {
    const parsed = new URL(url);
    return (
        parsed.searchParams.getAll("scope[]").includes("failed") &&
        parsed.searchParams.get("page") === String(page)
    );
}

const failedNames = (detail: CommitCiDetail): string[] =>
    detail.runs[0].jobs.filter((j: CiJob) => j.state === "failure").map((j) => j.name);

describe("GitLabProvider.getDetail", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("a retry added during attempt read cannot certify the old tree complete (#443 gap 3)", async () => {
        const old = job(500, "failed", { name: "unit" });
        const next = job(501, "success", { name: "unit" });
        const st = state({
            pipelines: [pipeline({ status: "failed", updated_at: "2026-11-07T10:00:00Z" })],
            jobsByPipeline: new Map([[PIPELINE_ID, [old]]]),
            retriedByPipeline: new Map([[PIPELINE_ID, [old, next]]]),
        });
        let triggered = 0;
        st.onRequest = (url) => {
            // The retry starts while the retried jobs are being read.
            if (new URL(url).searchParams.has("include_retried") && triggered++ === 0) {
                st.pipelines = [
                    pipeline({ status: "success", updated_at: "2026-11-07T11:00:00Z" }),
                ];
                st.jobsByPipeline = new Map([[PIPELINE_ID, [next]]]);
            }
        };
        const gl = fakeGitLab(st);

        const d = await provider(gl).getDetail(ref, SHA);

        expect(triggered, "the retry started during the attempt read").toBeGreaterThan(0);
        expect(
            d.complete && d.runs[0]?.jobs[0]?.state === "failure",
            "retry during attempt read must restart or leave detail incomplete",
        ).toBe(false);
    });

    it("attempt requests carry per_page=100", async () => {
        // A retried job keeps its name; the retry has the higher id but is ordered by time.
        const retry = job(31, "success", { name: "unit", created_at: "2026-11-08T15:00:00Z" });
        const firstTry = job(42, "failed", { name: "unit", created_at: "2026-11-08T14:00:00Z" });
        const gl = fakeGitLab(
            state({
                jobsByPipeline: new Map([[PIPELINE_ID, [retry]]]),
                retriedByPipeline: new Map([[PIPELINE_ID, [retry, firstTry]]]),
            }),
        );
        const gitlab = provider(gl);

        const detail = await gitlab.getDetail(ref, SHA);

        const attemptUrls = gl.log.filter(
            (url) => new URL(url).searchParams.get("include_retried") === "true",
        );
        expect(attemptUrls).toHaveLength(1);
        expect(new URL(attemptUrls[0]).searchParams.get("per_page")).toBe("100");
        expect(gitlab.capabilities.attemptHistory).toBe(true);
        expect(detail.attemptHistory).toEqual([
            {
                runId: PIPELINE_ID,
                logicalId: logicalCheckId({ kind: "job", scope: "Build pipeline", name: "unit" }),
                attempts: [
                    expect.objectContaining({ attempt: 1, executionId: "42", state: "failure" }),
                    expect.objectContaining({ attempt: 2, executionId: "31", state: "success" }),
                ],
                coverage: "full",
            },
        ]);
    });

    it("getAttemptHistory answers the detail's histories without the detail's reads", async () => {
        const retry = job(31, "success", { name: "unit", created_at: "2026-11-08T15:00:00Z" });
        const firstTry = job(42, "failed", { name: "unit", created_at: "2026-11-08T14:00:00Z" });
        const gl = fakeGitLab(
            state({
                jobsByPipeline: new Map([[PIPELINE_ID, [retry]]]),
                retriedByPipeline: new Map([[PIPELINE_ID, [retry, firstTry]]]),
            }),
        );
        const gitlab = provider(gl);
        const inDetail = (await gitlab.getDetail(ref, SHA)).attemptHistory;
        gl.log.length = 0;

        const histories = await gitlab.getAttemptHistory(ref, SHA);

        expect(histories).toEqual(inDetail);
        expect(histories).toHaveLength(1);
        expect(gl.log.some((url) => url.includes("/statuses"))).toBe(false);
        expect(gl.log.some((url) => url.includes("scope[]"))).toBe(false);
    });

    it("getAttemptHistory is empty without a token", async () => {
        const gl = fakeGitLab(state());
        const gitlab = new GitLabProvider(
            gl.fetchJson,
            tokenStore(null),
            undefined,
            gl.fetchWithMeta,
        );

        await expect(gitlab.getAttemptHistory(ref, SHA)).resolves.toEqual([]);
        expect(gl.log).toEqual([]);
    });

    it("maps pipeline → jobs", async () => {
        // API order is not stage order: a retried build job has the highest id.
        const pipelineJobs = [
            job(13, "success", { stage: "test", name: "unit" }),
            job(14, "failed", { stage: "deploy", name: "pages", allow_failure: true }),
            job(11, "success", { stage: "build", name: "lint" }),
            job(15, "success", { stage: "build", name: "compile" }),
        ];
        const gl = fakeGitLab(
            state({
                pipelines: [pipeline()],
                jobsByPipeline: new Map([[PIPELINE_ID, pipelineJobs]]),
                statuses: pipelineJobs,
            }),
        );

        const detail = await provider(gl).getDetail(ref, SHA);

        expect(detail).toMatchObject({
            hash: SHA,
            provider: "gitlab",
            complete: true,
            outcome: "failure",
            runsCoverage: "full",
            otherChecks: [],
            otherChecksCoverage: "full",
        });
        expect(detail.scanCursors).toBeUndefined();
        const mapped = (id: number, name: string, extra: Json = {}) => ({
            id: String(id),
            logicalId: logicalCheckId({ kind: "job", scope: "Build pipeline", name }),
            name,
            checkName: name,
            state: "success",
            url: `https://gitlab.com/gitlab-org/gitlab-runner/-/jobs/${id}`,
            startedAt: jobFixture.started_at,
            completedAt: jobFixture.finished_at,
            steps: [],
            ...extra,
        });
        expect(detail.runs).toEqual([
            {
                id: PIPELINE_ID,
                name: "Build pipeline",
                url: pipelineFixture.web_url,
                state: "failure",
                event: "push",
                actor: "jdoe",
                ref: "main",
                runNumber: 312,
                createdAt: pipelineFixture.created_at,
                startedAt: pipelineFixture.started_at,
                completedAt: pipelineFixture.finished_at,
                jobsCoverage: "full",
                // Grouped by stage, stages in creation order, as GitLab's pipeline view shows.
                jobs: [
                    mapped(11, "lint"),
                    mapped(15, "compile"),
                    mapped(13, "unit"),
                    mapped(14, "pages", { state: "failure", optional: true }),
                ],
            },
        ]);
        expect(gl.headersSeen.every((h) => h["PRIVATE-TOKEN"] === TOKEN)).toBe(true);
    });

    it("allow_failure marks optional", async () => {
        const pipelineJobs = [
            job(21, "failed", { name: "flaky", allow_failure: true }),
            job(22, "failed", { name: "strict", allow_failure: false }),
            job(23, "success", { name: "plain" }),
        ];
        const gl = fakeGitLab(
            state({ jobsByPipeline: new Map([[PIPELINE_ID, pipelineJobs]]), statuses: [] }),
        );

        const detail = await provider(gl).getDetail(ref, SHA);

        expect(detail.runs[0].jobs.map((j) => [j.name, j.optional])).toEqual([
            ["flaky", true],
            ["strict", undefined],
            ["plain", undefined],
        ]);
        expect(provider(gl).capabilities.optionalJobs).toBe(true);
    });

    it("maps every GitLab pipeline and job status to its CI state", async () => {
        const cases: [string, string][] = [
            ["created", "queued"],
            ["waiting_for_resource", "queued"],
            ["preparing", "queued"],
            ["pending", "queued"],
            ["scheduled", "queued"],
            ["waiting_for_callback", "queued"],
            ["running", "running"],
            ["canceling", "running"],
            ["success", "success"],
            ["failed", "failure"],
            ["canceled", "cancelled"],
            ["skipped", "skipped"],
            ["manual", "neutral"],
            ["bogus", "unknown"],
        ];
        const gl = fakeGitLab(
            state({
                jobsByPipeline: new Map([
                    [PIPELINE_ID, cases.map(([status], i) => job(i + 1, status))],
                ]),
            }),
        );
        const detail = await provider(gl).getDetail(ref, SHA);
        expect(detail.runs[0].jobs.map((j) => j.state)).toEqual(cases.map(([, s]) => s));
        expect(detail.complete).toBe(false);
        expect(detail.outcome).toBe("failure");
        // Safe only while "manual" is the one status above that maps to neutral (#433).
        expect(
            provider(gl).capabilities.neutralBlocksMerge,
            "a required manual job must block the merge, so GitLab declares neutral as blocking",
        ).toBe(true);
    });

    it("a pipeline whose jobs all finished is complete; a running job keeps it incomplete", async () => {
        const done = await provider(fakeGitLab(state())).getDetail(ref, SHA);
        expect(done).toMatchObject({ complete: true, outcome: "success" });

        const running = await provider(
            fakeGitLab(
                state({
                    pipelines: [pipeline({ status: "running" })],
                    jobsByPipeline: new Map([[PIPELINE_ID, [job(1, "failed"), job(2, "running")]]]),
                }),
            ),
        ).getDetail(ref, SHA);
        expect(running).toMatchObject({ complete: false, outcome: "failure" });
    });

    it("header comes from the single-pipeline request", async () => {
        const gl = fakeGitLab(state({ pipelines: [pipeline()] }));
        const detail = await provider(gl).getDetail(ref, SHA);
        expect(detail.runs[0]).toMatchObject({
            actor: "jdoe",
            startedAt: pipelineFixture.started_at,
            completedAt: pipelineFixture.finished_at,
        });
        expect(gl.log).toContain(`${PROJECT}/pipelines/${PIPELINE_ID}`);
    });

    it("a pipeline with no name keeps an empty logical scope and shows its id", async () => {
        const gl = fakeGitLab(
            state({
                pipelines: [pipeline({ name: null })],
                jobsByPipeline: new Map([[PIPELINE_ID, [job(1, "success", { name: "unit" })]]]),
            }),
        );
        const detail = await provider(gl).getDetail(ref, SHA);
        expect(detail.runs[0].name).toBe(PIPELINE_ID);
        expect(detail.runs[0].jobs[0].logicalId).toBe(
            logicalCheckId({ kind: "job", scope: "", name: "unit" }),
        );
    });

    it("pages jobs by x-next-page", async () => {
        const gl = fakeGitLab(state({ jobsByPipeline: new Map([[PIPELINE_ID, jobs(150)]]) }));
        const detail = await provider(gl).getDetail(ref, SHA);
        expect(detail.runs[0].jobs).toHaveLength(150);
        expect(detail.runs[0].jobsCoverage).toBe("full");
        expect(jobPages(gl.log)).toEqual([1, 2]);
    });

    it("requests carry per_page=100", async () => {
        const gl = fakeGitLab(
            state({
                pipelines: Array.from({ length: 30 }, (_, i) =>
                    pipeline({ id: i + 1, status: "success" }),
                ),
                jobsByPipeline: new Map(
                    Array.from({ length: 30 }, (_, i) => [
                        String(i + 1),
                        jobs(1, "success", i + 1),
                    ]),
                ),
                statuses: jobs(30),
            }),
        );
        const detail = await provider(gl).getDetail(ref, SHA);
        expect(detail.runs).toHaveLength(30);
        const lists = gl.log.filter((url) => !/\/pipelines\/\d+$/.test(new URL(url).pathname));
        expect(lists.length).toBeGreaterThan(30);
        for (const url of lists) {
            expect(new URL(url).searchParams.get("per_page"), url).toBe("100");
        }
        expect(gl.log[0]).toBe(`${PROJECT}/pipelines?sha=${SHA}&per_page=100`);
    });

    it("second page fails → unavailable", async () => {
        const gl = fakeGitLab(
            state({
                jobsByPipeline: new Map([[PIPELINE_ID, jobs(250)]]),
                fail: (url) =>
                    url.includes("/jobs?") && new URL(url).searchParams.get("page") === "2"
                        ? new HttpError(500, "HTTP 500: boom", {})
                        : undefined,
            }),
        );
        const detail = await provider(gl).getDetail(ref, SHA);
        expect(detail).toMatchObject({ outcome: "unavailable", runs: [], complete: false });
        expect(detail.error).toBe("HTTP 500: boom");
    });

    it("final page fails → unavailable", async () => {
        const gl = fakeGitLab(
            state({
                jobsByPipeline: new Map([[PIPELINE_ID, jobs(250)]]),
                fail: (url) =>
                    url.includes("/jobs?") && new URL(url).searchParams.get("page") === "3"
                        ? new HttpError(502, "HTTP 502: bad gateway", {})
                        : undefined,
            }),
        );
        const detail = await provider(gl).getDetail(ref, SHA);
        expect(detail).toMatchObject({ outcome: "unavailable", runs: [], complete: false });
    });

    it("a malformed or backward x-next-page makes the detail unavailable, never a short full list", async () => {
        for (const next of ["abc", "1", "-2"]) {
            const gl = fakeGitLab(
                state({
                    jobsByPipeline: new Map([[PIPELINE_ID, jobs(150)]]),
                    nextPage: (url, page) =>
                        url.includes("/jobs?") && page === 1 ? next : undefined,
                }),
            );
            const detail = await provider(gl).getDetail(ref, SHA);
            expect(detail.outcome, next).toBe("unavailable");
            expect(detail.error, next).toBe("Malformed x-next-page header.");
        }
    });

    it("1 001+ items: 1 000 kept, coverage pageBound shown 1000", async () => {
        const gl = fakeGitLab(state({ jobsByPipeline: new Map([[PIPELINE_ID, jobs(1005)]]) }));
        const detail = await provider(gl).getDetail(ref, SHA);
        expect(detail.runs[0].jobs).toHaveLength(1000);
        expect(detail.runs[0].jobsCoverage).toEqual({ reason: "pageBound", shown: 1000 });
        expect(jobPages(gl.log)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        // A pipeline that did not fail has no overflow scan.
        expect(detail.scanCursors).toBeUndefined();
    });

    it.each([
        ["green", "success", "2026-11-11T10:00:00.000Z"],
        // Failed again: only the rewritten record tells the attempts apart.
        ["failed again", "failed", "2026-11-11T10:00:00.000Z"],
        // No update time on either read: only the status can.
        ["green, no update time", "success", null],
    ])(
        "a pipeline retried (%s) while its jobs are paged is never a settled tree",
        async (_case, status, updatedAt) => {
            const retried = pipeline({
                status: "failed",
                ...(updatedAt === null && { updated_at: null }),
            });
            const st = state({
                pipelines: [retried],
                jobsByPipeline: new Map([[PIPELINE_ID, jobs(150, "failed")]]),
            });
            // The retry finishes while job page 2 is in flight: new job ids and a rewritten
            // pipeline record.
            st.onRequest = (url) => {
                if (jobPages([url])[0] !== 2) return;
                retried.status = status;
                retried.updated_at = updatedAt;
                st.jobsByPipeline.set(PIPELINE_ID, jobs(150, status, 2001));
            };
            const gl = fakeGitLab(st);

            const detail = await provider(gl).getDetail(ref, SHA);

            expect(jobPages(gl.log)).toEqual([1, 2]);
            const ids = detail.runs[0].jobs.map((j: CiJob) => Number(j.id));
            expect(ids.filter((id) => id < 2000)).toHaveLength(100);
            expect(ids.filter((id) => id > 2000)).toHaveLength(50);
            expect(detail.complete, "a tree mixing two attempts is read again, never settled").toBe(
                false,
            );
        },
    );

    it("a pipeline over the job bound retried while its jobs are paged stops its scan", async () => {
        const retried = pipeline({ status: "failed" });
        const st = state({
            pipelines: [retried],
            jobsByPipeline: new Map([[PIPELINE_ID, [...jobs(1000), ...jobs(5, "failed", 1001)]]]),
        });
        // Failed again while job page 2 is in flight: only the update time changes.
        st.onRequest = (url) => {
            if (jobPages([url])[0] === 2) retried.updated_at = "2026-11-11T10:00:00.000Z";
        };
        const gitlab = provider(fakeGitLab(st));
        const posts: CommitCiDetail[] = [];
        await new CommitCiDetailService().getOrFetch(
            KEY,
            () => gitlab.getDetail(ref, SHA),
            SERVE,
            {},
            undefined,
            {
                continueScan: (cursor) => gitlab.continueFailedScan(ref, cursor),
                isCurrent: () => true,
                onUpdate: (d) => posts.push(d),
            },
        );
        await vi.waitFor(() =>
            expect(["stopped", "done"]).toContain(posts.at(-1)?.runs[0].failedScan?.state),
        );
        expect(
            posts.at(-1)?.runs[0].failedScan?.state,
            "the scan must check the version the jobs were read under, not the later header",
        ).toBe("stopped");
    });

    it("a pipeline id with path characters stays inside the project's API path", async () => {
        const gl = fakeGitLab(state({ pipelines: [pipeline({ id: "../../../../user" })] }));
        await provider(gl).getDetail(ref, SHA);
        const escaped = gl.log.filter(
            (url) =>
                !new URL(url).pathname.startsWith("/api/v4/projects/gitlab-org%2Fgitlab-runner/"),
        );
        expect(escaped, "a listed pipeline id must not leave the project path").toEqual([]);
    });

    /** A persistent detail cache over an in-memory store, shared by two service lifetimes. */
    function persistentStore(): CiDetailPersistentCache {
        const values = new Map<string, unknown>();
        return new CiDetailPersistentCache({
            get: <T>(key: string) => values.get(key) as T | undefined,
            update: async (key: string, value: unknown) => {
                values.set(key, value);
            },
        });
    }

    it("a pipeline with no update time read over several job pages is never saved", async () => {
        // Failed, retried and failed again while job page 2 was in flight: the status did not
        // change and there is no update time, so nothing shows the tree mixes two attempts.
        const retried = pipeline({ status: "failed", updated_at: null });
        const st = state({
            pipelines: [retried],
            jobsByPipeline: new Map([[PIPELINE_ID, jobs(150, "failed")]]),
        });
        st.onRequest = (url) => {
            if (jobPages([url])[0] === 2) {
                st.jobsByPipeline.set(PIPELINE_ID, jobs(150, "failed", 2001));
            }
        };
        const gitlab = provider(fakeGitLab(st));
        const persistent = persistentStore();

        const first = await new CommitCiDetailService({ persistentCache: persistent }).getOrFetch(
            KEY,
            () => gitlab.getDetail(ref, SHA),
            SERVE,
        );
        const restarted = new CommitCiDetailService({ persistentCache: persistent });
        const freshRead = vi.fn(() => gitlab.getDetail(ref, SHA));
        await restarted.getOrFetch(KEY, freshRead, SERVE);

        expect(first.complete, "settled for the session, so it is not polled").toBe(true);
        expect(
            freshRead,
            "a tree that may mix two attempts is read again after a restart",
        ).toHaveBeenCalledTimes(1);
    });

    it("a pipeline with no update time read on one job page is never saved", async () => {
        // Failed, retried and failed again between the jobs read and the header read: the
        // header is a second response, and with no update time nothing shows the two differ.
        const st = state({
            pipelines: [pipeline({ status: "failed", updated_at: null })],
            jobsByPipeline: new Map([[PIPELINE_ID, jobs(50, "failed")]]),
        });
        st.onRequest = (url) => {
            if (new URL(url).pathname.endsWith(`/pipelines/${PIPELINE_ID}`)) {
                st.jobsByPipeline.set(PIPELINE_ID, jobs(50, "failed", 2001));
            }
        };
        const gitlab = provider(fakeGitLab(st));
        const persistent = persistentStore();
        await new CommitCiDetailService({ persistentCache: persistent }).getOrFetch(
            KEY,
            () => gitlab.getDetail(ref, SHA),
            SERVE,
        );
        const freshRead = vi.fn(() => gitlab.getDetail(ref, SHA));
        await new CommitCiDetailService({ persistentCache: persistent }).getOrFetch(
            KEY,
            freshRead,
            SERVE,
        );
        expect(
            freshRead,
            "a one-page tree with no update time may mix two attempts, so it is read again after a restart",
        ).toHaveBeenCalledTimes(1);
    });

    it.each([["several job pages and an update time", 150, "2026-11-10T09:00:00.000Z"]])(
        "a pipeline read with %s is saved",
        async (_case, count, updatedAt) => {
            const gitlab = provider(
                fakeGitLab(
                    state({
                        pipelines: [pipeline({ status: "failed", updated_at: updatedAt })],
                        jobsByPipeline: new Map([[PIPELINE_ID, jobs(count, "failed")]]),
                    }),
                ),
            );
            const persistent = persistentStore();
            await new CommitCiDetailService({ persistentCache: persistent }).getOrFetch(
                KEY,
                () => gitlab.getDetail(ref, SHA),
                SERVE,
            );
            const freshRead = vi.fn(() => gitlab.getDetail(ref, SHA));
            await new CommitCiDetailService({ persistentCache: persistent }).getOrFetch(
                KEY,
                freshRead,
                SERVE,
            );
            expect(
                freshRead,
                "a read that cannot mix attempts is served from the store",
            ).not.toHaveBeenCalled();
        },
    );

    it("a session-only read drops the tree saved before it", async () => {
        const saved = await provider(fakeGitLab(state())).getDetail(ref, SHA);
        const persistent = persistentStore();
        const service = new CommitCiDetailService({ persistentCache: persistent });
        await service.getOrFetch(KEY, async () => saved, SERVE);
        await service.getOrFetch(KEY, async () => ({ ...saved, sessionOnly: true }), SERVE, {
            force: true,
        });
        const freshRead = vi.fn(async () => saved);
        await new CommitCiDetailService({ persistentCache: persistent }).getOrFetch(
            KEY,
            freshRead,
            SERVE,
        );
        expect(
            freshRead,
            "the older saved tree is outdated by the newer read",
        ).toHaveBeenCalledTimes(1);
    });

    it("a pipeline list entry without status or update time is not taken for a retry", async () => {
        const gl = fakeGitLab(state());
        // A list that names only the id: nothing to compare the header with.
        const gitlab = provider(gl, async (url, headers) => {
            const response = await gl.fetchWithMeta(url, headers);
            if (!new URL(url).pathname.endsWith("/pipelines")) return response;
            return { ...response, body: (response.body as Json[]).map(({ id }) => ({ id })) };
        });
        const detail = await gitlab.getDetail(ref, SHA);
        expect(detail.runs[0].state).toBe("success");
        expect(detail.complete, "a field the list left out is no sign of a retry").toBe(true);
    });

    it("statuses that belong to no pipeline go to other checks with their identity", async () => {
        const pipelineJobs = [job(1, "success", { name: "unit tests" })];
        const external = {
            id: 900,
            name: "jenkins build",
            status: "failed",
            description: "Build #41 failed",
            target_url: "https://ci.acme.com/job/41",
            allow_failure: false,
        };
        const bot = { id: 901, name: "coderabbit review", status: "success" };
        const gl = fakeGitLab(
            state({
                jobsByPipeline: new Map([[PIPELINE_ID, pipelineJobs]]),
                statuses: [...pipelineJobs, external, bot],
            }),
        );
        const detail = await provider(gl).getDetail(ref, SHA);
        expect(detail.otherChecks).toEqual([
            {
                id: "900",
                name: "jenkins build",
                description: "Build #41 failed",
                state: "failure",
                source: "status",
                url: "https://ci.acme.com/job/41",
            },
        ]);
        expect(detail.otherChecksCoverage).toBe("full");
        expect(detail.outcome).toBe("failure");
    });

    /** A pipeline with more jobs than the job bound; the five lowest ids land past it. */
    function cutPipeline(statuses: Json[]): FakeGitLab {
        const all = jobs(1005).map((j, i) => ({ ...j, name: `unit tests ${i + 1}` }));
        all[0] = job(1, "failed", { name: "unit tests 1" });
        // GitLab's commit-status entity exposes the pipeline each job status belongs to.
        const own = all.slice(0, 5).map((j) => ({
            id: j.id,
            name: j.name,
            status: j.status,
            pipeline_id: Number(PIPELINE_ID),
        }));
        return state({
            pipelines: [pipeline({ status: "failed" })],
            jobsByPipeline: new Map([[PIPELINE_ID, [...all].reverse()]]),
            statuses: [...own, ...statuses],
        });
    }

    it("job statuses of a pipeline cut at the job bound are not other checks", async () => {
        const detail = await provider(fakeGitLab(cutPipeline([]))).getDetail(ref, SHA);
        expect(
            detail.otherChecks,
            "statuses of the pipeline's own jobs past the bound must not become other checks",
        ).toEqual([]);
    });

    it("statuses of another pipeline or of none stay other checks when a pipeline is cut", async () => {
        const otherPipeline = {
            id: 5000,
            name: "jenkins build",
            status: "failed",
            pipeline_id: 424242,
        };
        const noPipeline = { id: 5001, name: "jenkins build arm", status: "failed" };
        const detail = await provider(
            fakeGitLab(cutPipeline([otherPipeline, noPipeline])),
        ).getDetail(ref, SHA);
        expect(
            detail.otherChecks.map((check) => check.id),
            "statuses outside the listed pipelines must stay other checks",
        ).toEqual(expect.arrayContaining(["5000", "5001"]));
    });

    it("an external status posted to a fully listed pipeline stays an other check", async () => {
        const pipelineJobs = [job(1, "success", { name: "unit tests" })];
        const posted = {
            id: 5000,
            name: "jenkins build",
            status: "failed",
            pipeline_id: Number(PIPELINE_ID),
        };
        const gl = fakeGitLab(
            state({
                jobsByPipeline: new Map([[PIPELINE_ID, pipelineJobs]]),
                statuses: [{ ...pipelineJobs[0], pipeline_id: Number(PIPELINE_ID) }, posted],
            }),
        );
        const detail = await provider(gl).getDetail(ref, SHA);
        expect(
            detail.otherChecks.map((check) => check.id),
            "a status the pipeline's job list does not hold must stay an other check",
        ).toEqual(["5000"]);
    });

    it("hostile next link: http, other host, other port, other path prefix", async () => {
        const gl = fakeGitLab(state());
        const gitlab = provider(gl);
        const hostile = [
            `http://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab-runner/pipelines/1/jobs?page=2`,
            `https://evil.example/api/v4/projects/gitlab-org%2Fgitlab-runner/pipelines/1/jobs?page=2`,
            `https://gitlab.com:8443/api/v4/projects/gitlab-org%2Fgitlab-runner/pipelines/1/jobs?page=2`,
            `https://gitlab.com/api/v4/projects/other%2Frepo/pipelines/1/jobs?page=2`,
            `https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab-runner/../other%2Frepo/jobs`,
        ];
        for (const url of hostile) {
            expect(gitlab.allowNext(ref, url), url).toBe(false);
            const page = await gitlab.continueFailedScan(ref, {
                runId: PIPELINE_ID,
                runName: "Build pipeline",
                url,
            });
            expect(page, url).toEqual({ error: REFUSED });
        }
        expect(gl.log, "a refused link is never requested").toEqual([]);
        expect(gitlab.allowNext(ref, `${PROJECT}/pipelines/1/jobs?page=2`)).toBe(true);
    });

    it("error → unavailable", async () => {
        const gl = fakeGitLab(
            state({ fail: () => new Error(`socket hang up near PRIVATE-TOKEN ${TOKEN}`) }),
        );
        const detail = await provider(gl).getDetail(ref, SHA);
        expect(detail).toMatchObject({
            provider: "gitlab",
            outcome: "unavailable",
            complete: false,
            runs: [],
            error: "socket hang up near PRIVATE-TOKEN ***",
        });
    });

    it("a refused token asks to sign in; no token sends nothing", async () => {
        const refused = fakeGitLab(
            state({ fail: () => new HttpError(401, "HTTP 401: Unauthorized", {}) }),
        );
        expect(await provider(refused).getDetail(ref, SHA)).toMatchObject({
            outcome: "unavailable",
            signInHost: "gitlab.com",
            error: "Sign in to gitlab.com to view commit checks.",
        });

        const gl = fakeGitLab(state());
        const signedOut = new GitLabProvider(
            gl.fetchJson,
            tokenStore(null),
            undefined,
            gl.fetchWithMeta,
        );
        expect(await signedOut.getDetail(ref, SHA)).toMatchObject({
            outcome: "unavailable",
            signInHost: "gitlab.com",
        });
        expect(gl.log).toEqual([]);
    });

    it("steps capability stays false", () => {
        const gitlab = provider(fakeGitLab(state()));
        expect(gitlab.capabilities).toMatchObject({
            runs: true,
            jobs: true,
            runHeader: true,
            steps: false,
        });
    });
});

describe("GitLab failed-job overflow scan", () => {
    const FAILED = pipeline({ status: "failed" });

    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    /** The coordinator's wiring: scan pages read by the provider, posts to the requester. */
    function scanning(gitlab: GitLabProvider) {
        const service = new CommitCiDetailService();
        const posts: CommitCiDetail[] = [];
        const hooks: CiFailedScanHooks = {
            continueScan: (cursor) => gitlab.continueFailedScan(ref, cursor),
            isCurrent: () => true,
            onUpdate: (detail) => posts.push(detail),
        };
        const get = (force = false) =>
            service.getOrFetch(
                KEY,
                () => gitlab.getDetail(ref, SHA),
                SERVE,
                { force },
                undefined,
                hooks,
            );
        const last = () => posts[posts.length - 1];
        return { get, last };
    }

    it("scope[]=failed filtered pages add failed jobs past the bound without duplicates", async () => {
        // 1 200 jobs: one failed inside the first 1 000, two past it.
        const all = jobs(1200);
        all[4] = job(5, "failed");
        all[1049] = job(1050, "failed");
        all[1149] = job(1150, "failed");
        const gl = fakeGitLab(
            state({ pipelines: [FAILED], jobsByPipeline: new Map([[PIPELINE_ID, all]]) }),
        );
        const { get, last } = scanning(provider(gl));

        const first = await get();
        expect(first.runs[0].jobs).toHaveLength(1000);
        expect(first.runs[0].failedScan).toEqual({ state: "running", found: 0 });

        await vi.waitFor(() => expect(last()?.runs[0].failedScan?.state).toBe("done"));
        expect(failedNames(last())).toEqual(["job 5", "job 1050", "job 1150"]);
        expect(last().runs[0].failedScan).toEqual({ state: "done", found: 2 });
        expect(last().runs[0].jobsCoverage).toEqual({ reason: "pageBound", shown: 1000 });
        // The filtered collection is read from its first page; the first 1 000 are not re-read.
        expect(scanPages(gl.log)).toEqual([1]);
        expect(jobPages(gl.log)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    });

    it("failed jobs past 1 000 survive a cooldown pause and a failed page, and resume from the saved cursor", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        let cooldownOnce = true;
        let failOnce = true;
        const gl = fakeGitLab(
            state({
                pipelines: [FAILED],
                jobsByPipeline: new Map([
                    [PIPELINE_ID, [...jobs(1000), ...jobs(250, "failed", 1001)]],
                ]),
            }),
        );
        // The gate refuses scan page 2 once (cooldown); scan page 3 fails once with a 500.
        const fetchWithMeta: FetchJsonWithMeta = async (url, headers) => {
            if (isScanPage(url, 2) && cooldownOnce) {
                cooldownOnce = false;
                throw new RequestGateCooldownError("paused", Date.now() + 30_000);
            }
            if (isScanPage(url, 3) && failOnce) {
                failOnce = false;
                throw new HttpError(500, "HTTP 500: boom", {});
            }
            return gl.fetchWithMeta(url, headers);
        };
        const { get, last } = scanning(provider(gl, fetchWithMeta));

        await get();
        await vi.waitFor(() => expect(last()?.runs[0].failedScan?.state).toBe("paused"));
        expect(last().runs[0].failedScan).toEqual({ state: "paused", found: 100 });

        await vi.advanceTimersByTimeAsync(30_000);
        await vi.waitFor(() => expect(last()?.runs[0].failedScan?.state).toBe("stopped"));
        expect(last().runs[0].failedScan).toEqual({
            state: "stopped",
            found: 200,
            error: "HTTP 500: boom",
        });

        const refreshed = await get(true);
        expect(failedNames(refreshed)).toHaveLength(200);
        await vi.waitFor(() => expect(last()?.runs[0].failedScan?.state).toBe("done"));
        expect(last().runs[0].failedScan).toEqual({ state: "done", found: 250 });
        expect(new Set(failedNames(last())).size).toBe(250);
        // Each scan page reached the API once: the refresh resumed at page 3.
        expect(scanPages(gl.log)).toEqual([1, 2, 3]);
    });

    it("a 429 that starts a gate cooldown pauses the scan; a 403 stops it", async () => {
        const cursor: CiFailedScanCursor = {
            runId: PIPELINE_ID,
            runVersion: pipelineFixture.updated_at,
            runName: "Build pipeline",
            url: `${PROJECT}/pipelines/${PIPELINE_ID}/jobs?scope%5B%5D=failed&per_page=100`,
        };
        const st = state({ pipelines: [FAILED] });
        const rateLimited = fakeGitLab({
            ...st,
            fail: (url) =>
                url === cursor.url ? new HttpError(429, "HTTP 429: slow down", {}) : undefined,
        });
        expect(
            await provider(rateLimited, rateLimited.fetchWithMeta, () => 12_345).continueFailedScan(
                ref,
                cursor,
            ),
        ).toEqual({ pausedUntil: 12_345 });

        const forbidden = fakeGitLab({
            ...st,
            fail: (url) =>
                url === cursor.url ? new HttpError(403, "HTTP 403: Forbidden", {}) : undefined,
        });
        expect(
            await provider(forbidden, forbidden.fetchWithMeta, () => 12_345).continueFailedScan(
                ref,
                cursor,
            ),
        ).toEqual({ error: "Sign in to gitlab.com to view commit checks." });
    });

    it("a pipeline retried before a scan page stops the scan without reading it", async () => {
        const cursor: CiFailedScanCursor = {
            runId: PIPELINE_ID,
            runVersion: pipelineFixture.updated_at,
            runName: "Build pipeline",
            url: `${PROJECT}/pipelines/${PIPELINE_ID}/jobs?scope%5B%5D=failed&per_page=100`,
        };
        const before = fakeGitLab(
            state({
                pipelines: [pipeline({ status: "running" })],
                jobsByPipeline: new Map([[PIPELINE_ID, jobs(3, "failed")]]),
            }),
        );
        expect(await provider(before).continueFailedScan(ref, cursor)).toEqual({
            runChanged: true,
            error: CHANGED,
        });
        expect(scanPages(before.log), "nothing is read of a retried pipeline").toEqual([]);
    });

    it("a pipeline retried during a scan page discards the page it read", async () => {
        const cursor: CiFailedScanCursor = {
            runId: PIPELINE_ID,
            runVersion: pipelineFixture.updated_at,
            runName: "Build pipeline",
            url: `${PROJECT}/pipelines/${PIPELINE_ID}/jobs?scope%5B%5D=failed&per_page=100`,
        };
        const retried = pipeline({ status: "failed" });
        const during = fakeGitLab(
            state({
                pipelines: [retried],
                jobsByPipeline: new Map([[PIPELINE_ID, jobs(3, "failed")]]),
                onRequest: (url) => {
                    if (url === cursor.url) retried.status = "pending";
                },
            }),
        );
        // No `failed` key: the three jobs the page returned are dropped.
        expect(await provider(during).continueFailedScan(ref, cursor)).toEqual({
            runChanged: true,
            error: CHANGED,
        });
        expect(scanPages(during.log), "the page itself was requested").toEqual([1]);
        expect(retried.status, "the retry happened while the page was read").toBe("pending");
    });

    it("a scan stops once it has read the failed-job count its first page named", async () => {
        const gl = fakeGitLab(
            state({
                pipelines: [FAILED],
                jobsByPipeline: new Map([[PIPELINE_ID, jobs(250, "failed")]]),
                // A server that always names another page.
                nextPage: (url, page) => (url.includes("scope") ? String(page + 1) : undefined),
            }),
        );
        // And a failed-job count that grows on every page.
        let total = 150;
        const gitlab = provider(gl, async (url, headers) => {
            const response = await gl.fetchWithMeta(url, headers);
            if (!url.includes("scope")) return response;
            const answer = {
                ...response,
                headers: { ...response.headers, "x-total": String(total) },
            };
            total += 1000;
            return answer;
        });
        let cursor: CiFailedScanCursor | undefined = {
            runId: PIPELINE_ID,
            runVersion: pipelineFixture.updated_at,
            runName: "Build pipeline",
            url: `${PROJECT}/pipelines/${PIPELINE_ID}/jobs?scope%5B%5D=failed&per_page=100`,
        };
        const pages = [];
        while (cursor) {
            const page = await gitlab.continueFailedScan(ref, cursor);
            pages.push(page);
            cursor = "failed" in page && !page.error ? page.next : undefined;
        }
        expect(scanPages(gl.log)).toEqual([1, 2]);
        expect(pages[1]).toMatchObject({ error: REFUSED, next: { jobsTotal: 150 } });
    });

    it("a scan whose pages name no x-total still reads every failed page", async () => {
        const gl = fakeGitLab(
            state({
                pipelines: [FAILED],
                jobsByPipeline: new Map([
                    [PIPELINE_ID, [...jobs(1000), ...jobs(101, "failed", 1001)]],
                ]),
            }),
        );
        // GitLab leaves out x-total on very large collections.
        const gitlab = provider(gl, async (url, headers) => {
            const response = await gl.fetchWithMeta(url, headers);
            const { "x-total": _total, ...rest } = response.headers;
            return { ...response, headers: rest };
        });
        const { get, last } = scanning(gitlab);

        await get();
        await vi.waitFor(() =>
            expect(["stopped", "done"]).toContain(last()?.runs[0].failedScan?.state),
        );
        expect(last().runs[0].failedScan, "no total header is no next-link refusal").toEqual({
            state: "done",
            found: 101,
        });
        expect(scanPages(gl.log)).toEqual([1, 2]);
    });

    it("a pipeline retried and failed again between scan pages never mixes old and new jobs", async () => {
        const retried = pipeline({ status: "failed" });
        const st = state({
            pipelines: [retried],
            jobsByPipeline: new Map([[PIPELINE_ID, [...jobs(1000), ...jobs(250, "failed", 1001)]]]),
        });
        // The retry finishes, failed again, while scan page 2 is in flight: new job ids, the
        // same status, and a pipeline record GitLab rewrote.
        st.onRequest = (url) => {
            if (!isScanPage(url, 2) || retried.updated_at === "2026-11-11T10:00:00.000Z") return;
            st.jobsByPipeline.set(PIPELINE_ID, [...jobs(1000), ...jobs(250, "failed", 2001)]);
            retried.updated_at = "2026-11-11T10:00:00.000Z";
        };
        const { get, last } = scanning(provider(fakeGitLab(st)));

        await get();
        await vi.waitFor(() =>
            expect(["stopped", "done"]).toContain(last()?.runs[0].failedScan?.state),
        );
        expect(last().runs[0].failedScan?.state, "the status stayed failed across the retry").toBe(
            "stopped",
        );
        expect(last().runs[0].failedScan?.error).toBe(CHANGED);
        expect(last().complete).toBe(false);

        // A read from scratch shows only the new attempt's failed jobs.
        await get(true);
        await vi.waitFor(() => expect(last()?.runs[0].failedScan?.state).toBe("done"));
        const shown = last().runs[0].jobs.map((j: CiJob) => Number(j.id));
        expect(shown.filter((id) => id > 1000 && id < 2000)).toEqual([]);
        expect(shown.filter((id) => id > 2000)).toHaveLength(250);
    });

    it("a refresh after the pipeline was retried rescans instead of keeping the old attempt's jobs", async () => {
        const retried = pipeline({ status: "failed" });
        const st = state({
            pipelines: [retried],
            jobsByPipeline: new Map([[PIPELINE_ID, [...jobs(1000), ...jobs(50, "failed", 1001)]]]),
        });
        const { get, last } = scanning(provider(fakeGitLab(st)));
        await get();
        await vi.waitFor(() => expect(last()?.runs[0].failedScan?.state).toBe("done"));

        st.jobsByPipeline.set(PIPELINE_ID, [...jobs(1000), ...jobs(50, "failed", 2001)]);
        retried.updated_at = "2026-11-11T10:00:00.000Z";
        const refreshed = await get(true);
        const ids = refreshed.runs[0].jobs.map((j: CiJob) => Number(j.id));
        expect(
            ids.filter((id) => id > 1000 && id < 2000),
            "the old attempt's failed jobs are not carried",
        ).toEqual([]);
        await vi.waitFor(() => expect(last()?.runs[0].failedScan?.state).toBe("done"));
        expect(last().runs[0].jobs.filter((j: CiJob) => Number(j.id) > 2000)).toHaveLength(50);
    });

    it("a refresh of a pipeline with no updated_at rescans instead of keeping the old attempt's jobs", async () => {
        const st = state({
            pipelines: [pipeline({ status: "failed", updated_at: null })],
            jobsByPipeline: new Map([[PIPELINE_ID, [...jobs(1000), ...jobs(50, "failed", 1001)]]]),
        });
        const { get, last } = scanning(provider(fakeGitLab(st)));
        await get();
        await vi.waitFor(() => expect(last()?.runs[0].failedScan?.state).toBe("stopped"));

        // A retry that failed again; with no version GitLab gives nothing else to compare.
        st.jobsByPipeline.set(PIPELINE_ID, [...jobs(1000), ...jobs(50, "failed", 2001)]);
        const refreshed = await get(true);
        expect(
            refreshed.runs[0].jobs.filter((j: CiJob) => Number(j.id) > 1000 && Number(j.id) < 2001),
            "unknown version must not reuse old-attempt jobs",
        ).toEqual([]);
        await vi.waitFor(() => expect(last()?.runs[0].failedScan?.state).toBe("stopped"));
        expect(last().runs[0].jobs.filter((j: CiJob) => Number(j.id) > 2000)).toHaveLength(50);
    });

    it("a scan with no update time to compare ends stopped, never done", async () => {
        const st = state({
            pipelines: [pipeline({ status: "failed", updated_at: null })],
            jobsByPipeline: new Map([[PIPELINE_ID, [...jobs(1000), ...jobs(250, "failed", 1001)]]]),
        });
        // A retry that fails again while scan page 2 is in flight; the record GitLab returns
        // stays the same, so nothing shows the switch.
        st.onRequest = (url) => {
            if (!isScanPage(url, 2)) return;
            st.jobsByPipeline.set(PIPELINE_ID, [...jobs(1000), ...jobs(250, "failed", 2001)]);
        };
        const gl = fakeGitLab(st);
        const { get, last } = scanning(provider(gl));

        await get();
        await vi.waitFor(() =>
            expect(["stopped", "done"]).toContain(last()?.runs[0].failedScan?.state),
        );
        expect(scanPages(gl.log)).toEqual([1, 2, 3]);
        expect(
            last().runs[0].failedScan,
            "with no retry identity the scan reports it, keeping the failed jobs it found",
        ).toEqual({ state: "stopped", found: 250, error: UNVERIFIED });
    });

    it("a scan started with no updated_at stops once the pipeline names one", async () => {
        const cursor: CiFailedScanCursor = {
            runId: PIPELINE_ID,
            runName: "Build pipeline",
            url: `${PROJECT}/pipelines/${PIPELINE_ID}/jobs?scope%5B%5D=failed&per_page=100`,
        };
        const gl = fakeGitLab(
            state({
                pipelines: [pipeline({ status: "failed", updated_at: "2026-11-11T10:00:00.000Z" })],
                jobsByPipeline: new Map([[PIPELINE_ID, jobs(3, "failed")]]),
            }),
        );
        expect(await provider(gl).continueFailedScan(ref, cursor)).toEqual({
            runChanged: true,
            error: CHANGED,
        });
    });

    it("a status whose job the scan finds past the bound leaves other checks", async () => {
        const all = jobs(1200);
        all[1049] = job(1050, "failed", { name: "unit tests" });
        const external = { id: 9001, name: "external/ci", status: "success" };
        const gl = fakeGitLab(
            state({
                pipelines: [FAILED],
                jobsByPipeline: new Map([[PIPELINE_ID, all]]),
                statuses: [all[1049], external],
            }),
        );
        const { get, last } = scanning(provider(gl));

        const first = await get();
        expect(first.otherChecks.map((c) => c.id)).toEqual(["1050", "9001"]);
        await vi.waitFor(() => expect(last()?.runs[0].failedScan?.state).toBe("done"));
        expect(last().runs[0].jobs.some((j: CiJob) => j.id === "1050")).toBe(true);
        expect(
            last().otherChecks.map((c) => c.id),
            "this status belongs to the job the scan found",
        ).toEqual(["9001"]);
    });
});
