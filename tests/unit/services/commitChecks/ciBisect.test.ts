// "Find where CI broke" (PLAN.md §13, Phase 16): the bisect reads each selected commit's checks
// through the coordinator and the request gate, stops on cancel (before queueing, inside the gate
// and before progress), keeps to the loaded commits and names a break only on a first-parent chain.

import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({ l10n: { t: (message: string) => message } }));

import { runCiBisect, type CiBisectSource } from "../../../../src/services/commitChecks/ciBisect";
import { CommitChecksCoordinator } from "../../../../src/services/commitChecks/coordinator";
import { normalizeGithubChecks } from "../../../../src/services/commitChecks/githubProvider";
import { CommitChecksRequestGateRegistry } from "../../../../src/services/commitChecks/requestGate";
import { brokeAt } from "../../../../src/shared/ci/history";
import type {
    CiAttemptHistory,
    CommitCheckItem,
    CommitChecksSnapshot,
} from "../../../../src/types";

const API = "https://api.github.com/repos/o/r";
const h = (c: string): string => c.repeat(40);

type Items = Record<string, CommitCheckItem[]>;

function check(name: string, state: CommitCheckItem["state"], logicalId?: string): CommitCheckItem {
    return {
        name,
        description: "",
        state,
        source: "check-run",
        ...(logicalId === undefined ? {} : { logicalId }),
    };
}

/** A real coordinator over a provider whose every request goes through a real request gate. */
function harness(
    items: Items,
    options: {
        hold?: boolean;
        attempts?: Record<string, CiAttemptHistory[]>;
        /** While a flag is set the provider's requests of that kind fail; clear it to recover. */
        outage?: { checks?: boolean; attempts?: boolean };
    } = {},
) {
    const registry = new CommitChecksRequestGateRegistry("cooling down", () => 1_000);
    const sent: string[] = [];
    const attemptReads: string[] = [];
    const held: Array<() => void> = [];
    const hold = (): Promise<void> =>
        options.hold ? new Promise<void>((resolve) => held.push(resolve)) : Promise.resolve();
    const provider = {
        id: "github",
        capabilities: { attemptHistory: options.attempts !== undefined },
        match: () => ({ host: "github.com", owner: "o", repo: "r" }),
        keyFor: () => "github:github.com/o/r",
        // Like the real providers, a failed request becomes an unavailable snapshot.
        async getChecks(_ref: unknown, hash: string): Promise<CommitChecksSnapshot> {
            try {
                return await registry.run("github", `${API}/commits/${hash}`, async () => {
                    sent.push(hash);
                    await hold();
                    if (options.outage?.checks) throw new Error("provider outage");
                    const list = items[hash] ?? [];
                    return { hash, state: "success", summary: "", items: list };
                });
            } catch (err) {
                return { hash, state: "unavailable", summary: "", items: [], error: String(err) };
            }
        },
        async getAttemptHistory(_ref: unknown, hash: string): Promise<CiAttemptHistory[]> {
            return registry.run("github", `${API}/runs/${hash}`, async () => {
                attemptReads.push(hash);
                if (options.outage?.attempts) throw new Error("provider outage");
                return options.attempts?.[hash] ?? [];
            });
        },
    };
    const coordinator = new CommitChecksCoordinator(
        {
            getRemotes: async () => ["origin"],
            getRemoteUrl: async () => "https://github.com/o/r",
            readDefaultBranch: async () => null,
        } as never,
        [provider as never],
        {},
    );
    /** Occupies every slot of the bucket with other work until `release` runs. */
    const occupy = (): { release: () => void; done: Promise<unknown> } => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const done = Promise.all(
            Array.from({ length: 4 }, () => registry.run("github", `${API}/other`, () => gate)),
        );
        return { release, done };
    };
    return { coordinator, sent, attemptReads, held, occupy };
}

/** A first-parent chain, newest first: each commit's first parent is the next one. */
function chain(...hashes: string[]): { hash: string; parents: string[] }[] {
    return hashes.map((hash, index) => ({
        hash,
        parents: index + 1 < hashes.length ? [hashes[index + 1]] : [h("0")],
    }));
}

const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("runCiBisect", () => {
    it("uses gate: with every gate slot busy the bisect sends nothing until a slot frees", async () => {
        const commits = chain(h("a"), h("b"));
        const { coordinator, sent, occupy } = harness({});
        const other = occupy();
        await flush();
        const running = runCiBisect(
            coordinator,
            commits,
            commits,
            new AbortController().signal,
            () => {},
        );
        await flush();
        expect(sent, "no bisect request may pass a full gate").toEqual([]);
        other.release();
        await running;
        expect([...sent].sort(), "every commit was read once the gate admitted it").toEqual(
            [h("a"), h("b")].sort(),
        );
    });

    it("cached commits cost no request", async () => {
        const commits = chain(h("a"), h("b"));
        const { coordinator, sent } = harness({ [h("a")]: [check("unit", "failure")] });
        await coordinator.getChecks(h("a"));
        expect(sent).toEqual([h("a")]);
        await runCiBisect(coordinator, commits, commits, new AbortController().signal, () => {});
        expect(sent, "the cached commit is not asked again").toEqual([h("a"), h("b")]);
    });

    it("cancel stops queued: commits not started when the token is cancelled are never read", async () => {
        const hashes = ["a", "b", "c", "d", "e", "f", "g", "i"].map(h);
        const commits = chain(...hashes);
        const { coordinator, sent, held } = harness({}, { hold: true });
        const controller = new AbortController();
        const running = runCiBisect(coordinator, commits, commits, controller.signal, () => {});
        await flush();
        expect(sent.length, "four reads run at once").toBe(4);
        controller.abort();
        for (const release of held.splice(0)) release();
        expect(await running, "a cancelled bisect has no result").toBeUndefined();
        await flush();
        expect(sent.length, "no queued commit started after the cancel").toBe(4);
    });

    it("cancel with all four gate slots busy sends nothing more", async () => {
        const commits = chain(h("a"), h("b"), h("c"));
        const { coordinator, sent, occupy } = harness({});
        const other = occupy();
        await flush();
        const controller = new AbortController();
        const progress: number[] = [];
        const running = runCiBisect(coordinator, commits, commits, controller.signal, (done) =>
            progress.push(done),
        );
        await flush();
        expect(sent, "the bisect's reads wait for a slot").toEqual([]);
        controller.abort();
        other.release();
        await other.done;
        expect(await running).toBeUndefined();
        await flush();
        expect(sent, "a read admitted after the cancel is never sent").toEqual([]);
        expect(progress, "no progress after the cancel").toEqual([]);
        // The refused reads were not cached as answers: a later read asks the provider.
        await coordinator.getChecks(h("a"));
        expect(sent).toEqual([h("a")]);
    });

    it("caps to loaded rows: a selected commit the host has not loaded is dropped", async () => {
        const loaded = chain(h("a"), h("b"));
        const selected = [...loaded, { hash: h("c"), parents: [h("d")] }];
        const { coordinator, sent } = harness({});
        const result = await runCiBisect(
            coordinator,
            selected,
            loaded,
            new AbortController().signal,
            () => {},
        );
        expect([...sent].sort(), "only loaded commits are read").toEqual([h("a"), h("b")].sort());
        expect(result?.limitedTo, "the cap note names the loaded commits read").toBe(2);
    });

    it("an uncapped selection carries no cap note", async () => {
        const commits = chain(h("a"), h("b"));
        const { coordinator } = harness({});
        const result = await runCiBisect(
            coordinator,
            commits,
            commits,
            new AbortController().signal,
            () => {},
        );
        expect(result?.limitedTo).toBeUndefined();
    });

    it("brokeAt only on a first-parent chain, whatever the list order", async () => {
        // Chain a <- b <- c <- d (d oldest); listed out of order.
        const [a, b, c, d] = ["a", "b", "c", "d"].map(h);
        const commits = chain(a, b, c, d);
        const listed = [commits[2], commits[0], commits[3], commits[1]];
        const items: Items = {
            [a]: [check("unit", "failure", "w/unit")],
            [b]: [check("unit", "failure", "w/unit")],
            [c]: [check("unit", "success", "w/unit")],
            [d]: [check("unit", "failure", "w/unit")],
        };
        const { coordinator } = harness(items);
        const result = await runCiBisect(
            coordinator,
            listed,
            commits,
            new AbortController().signal,
            () => {},
        );
        expect(result?.linear).toBe(true);
        expect(result?.jobs).toHaveLength(1);
        expect(result?.jobs[0].brokeAt, "the oldest red of the newest run after a green").toBe(b);
        expect(result?.jobs[0].states, "oldest to newest along the chain").toEqual([
            "failure",
            "success",
            "failure",
            "failure",
        ]);
        expect(result?.commits, "the commit of each square, oldest to newest").toEqual([
            d,
            c,
            b,
            a,
        ]);
    });

    it("non-linear selection gives linear false and brokeAt null", async () => {
        // m merges x into a; x is not on m's first-parent walk.
        const [m, a, x] = ["c", "a", "e"].map(h);
        const commits = [
            { hash: m, parents: [a, x] },
            { hash: x, parents: [h("0")] },
            { hash: a, parents: [h("0")] },
        ];
        const items: Items = {
            [m]: [check("unit", "failure", "w/unit")],
            [x]: [check("unit", "failure", "w/unit")],
            [a]: [check("unit", "success", "w/unit")],
        };
        const { coordinator } = harness(items);
        const result = await runCiBisect(
            coordinator,
            commits,
            commits,
            new AbortController().signal,
            () => {},
        );
        expect(result?.linear, "a merge's second parent is off the walk").toBe(false);
        expect(result?.jobs[0].brokeAt, "no break point off a straight line").toBeNull();
        expect(result?.jobs[0].states, "list order, oldest to newest").toEqual([
            "success",
            "failure",
            "failure",
        ]);
        expect(result?.commits).toEqual([a, x, m]);
    });

    it("walks the host's parents, not the parents the webview sent", async () => {
        // The host knows m merges x into a; a stale or forged message claims m <- x <- a.
        const [m, a, x] = ["c", "a", "e"].map(h);
        const loaded = [
            { hash: m, parents: [a, x] },
            { hash: x, parents: [h("0")] },
            { hash: a, parents: [h("0")] },
        ];
        const selected = [
            { hash: m, parents: [x] },
            { hash: x, parents: [a] },
            { hash: a, parents: [h("0")] },
        ];
        const { coordinator } = harness({
            [m]: [check("unit", "failure", "w/unit")],
            [x]: [check("unit", "failure", "w/unit")],
            [a]: [check("unit", "success", "w/unit")],
        });
        const result = await runCiBisect(
            coordinator,
            selected,
            loaded,
            new AbortController().signal,
            () => {},
        );
        expect(result?.linear, "the host's parents put x off m's first-parent walk").toBe(false);
        expect(result?.jobs[0].brokeAt, "no break point off a straight line").toBeNull();
    });

    it("progress posted per commit", async () => {
        const commits = chain(h("a"), h("b"), h("c"));
        const { coordinator } = harness({});
        const progress: Array<[number, number]> = [];
        await runCiBisect(coordinator, commits, commits, new AbortController().signal, (d, t) =>
            progress.push([d, t]),
        );
        expect(progress).toEqual([
            [1, 3],
            [2, 3],
            [3, 3],
        ]);
    });

    it("never has more reads in flight than its own bound (4), however many commits", async () => {
        // Eight commits, each read held open: a bisect bounded at 4 starts exactly four. The
        // gate admits four requests a bucket, so only this source-level count sees the bound.
        const hashes = ["a", "b", "c", "d", "e", "f", "g", "i"].map(h);
        const commits = chain(...hashes);
        let inFlight = 0;
        let peak = 0;
        const releases: Array<() => void> = [];
        const source: CiBisectSource = {
            capabilities: async () => undefined,
            attemptHistory: async () => [],
            getChecks: async (hash) => {
                inFlight += 1;
                peak = Math.max(peak, inFlight);
                await new Promise<void>((resolve) => releases.push(resolve));
                inFlight -= 1;
                return { hash, state: "success", summary: "", items: [] };
            },
        };
        const running = runCiBisect(
            source,
            commits,
            commits,
            new AbortController().signal,
            () => {},
        );
        await flush();
        expect(inFlight, "four reads start and wait; a fifth would be over the bound").toBe(4);
        while (releases.length > 0) {
            releases.shift()?.();
            await flush();
        }
        await running;
        expect(peak, "no moment had more than four reads in flight").toBe(4);
    });

    it("a cancelled bisect asks the source for no commit queued behind the first four", async () => {
        // Counts reads asked of the source, not requests sent: a read refused later by the gate's
        // send guard would still walk the cache and queue, so only this count sees the check.
        const hashes = ["a", "b", "c", "d", "e", "f", "g", "i"].map(h);
        const commits = chain(...hashes);
        const asked: string[] = [];
        const releases: Array<() => void> = [];
        const source: CiBisectSource = {
            capabilities: async () => undefined,
            attemptHistory: async () => [],
            getChecks: async (hash) => {
                asked.push(hash);
                if (asked.length <= 4) await new Promise<void>((resolve) => releases.push(resolve));
                return { hash, state: "success", summary: "", items: [] };
            },
        };
        const controller = new AbortController();
        const running = runCiBisect(source, commits, commits, controller.signal, () => {});
        await flush();
        expect(asked.length, "four reads start").toBe(4);
        controller.abort();
        for (const release of releases.splice(0)) release();
        expect(await running).toBeUndefined();
        await flush();
        expect(asked.length, "no commit is asked of the source after the cancel").toBe(4);
    });

    describe("an unread neighbour breaks an isolated red", () => {
        // Newest first: a green, b red, c not readable as this job, d green. Without c, b would be
        // an isolated red between greens; c may hold a red, so b is not counted as flaky.
        const [a, b, c, d] = ["a", "b", "c", "d"].map(h);
        const commits = chain(a, b, c, d);
        const run = (cRead: Omit<CommitChecksSnapshot, "hash" | "summary">) => {
            const items: Items = {
                [a]: [check("unit", "success")],
                [b]: [check("unit", "failure")],
                [d]: [check("unit", "success")],
            };
            const source: CiBisectSource = {
                capabilities: async () => undefined,
                attemptHistory: async () => [],
                getChecks: async (hash) =>
                    hash === c
                        ? { hash, summary: "", ...cRead }
                        : { hash, state: "success", summary: "", items: items[hash] ?? [] },
            };
            return runCiBisect(source, commits, commits, new AbortController().signal, () => {});
        };

        it("a commit whose checks could not be read", async () => {
            const result = await run({ state: "unavailable", items: [], error: "outage" });
            expect(result?.jobs.map((job) => job.checkName)).toEqual(["unit"]);
            expect(result?.jobs[0].states).toEqual(["success", null, "failure", "success"]);
            expect(result?.jobs[0].flaky, "b's red has an unread neighbour").toBeNull();
        });

        it("a partial read that matches the job by name only", async () => {
            const result = await run({
                state: "failure",
                items: [check("unit", "success")],
                partial: true,
            });
            expect(result?.jobs.map((job) => job.checkName)).toEqual(["unit"]);
            expect(result?.jobs[0].states).toEqual(["success", null, "failure", "success"]);
            expect(
                result?.jobs[0].flaky,
                "a name match in a partial read proves nothing",
            ).toBeNull();
        });
    });

    it("review: failed provider discovery finishes with a retryable result", async () => {
        const [a, b] = [h("a"), h("b")];
        const commits = chain(a, b);
        let remotesDown = true;
        const source: CiBisectSource = {
            capabilities: async () => {
                if (remotesDown) throw new Error("git remote unavailable");
                return undefined;
            },
            attemptHistory: async () => [],
            getChecks: async (hash) => ({
                hash,
                state: "success",
                summary: "",
                items: [check("unit", hash === a ? "failure" : "success", "w/unit")],
            }),
        };
        const signal = new AbortController().signal;
        const failed = await runCiBisect(source, commits, commits, signal, () => {});
        expect(failed?.failedReads, "every commit is unread: the view offers Retry").toBe(2);
        remotesDown = false;
        const retried = await runCiBisect(
            source,
            commits,
            commits,
            signal,
            () => {},
            undefined,
            true,
        );
        expect(retried?.failedReads, "Retry reads again once the remotes answer").toBeUndefined();
        expect(retried?.jobs[0].brokeAt).toBe(a);
    });

    it("a cancel during failed provider discovery still finishes with nothing", async () => {
        const [a, b] = [h("a"), h("b")];
        const commits = chain(a, b);
        const controller = new AbortController();
        const source: CiBisectSource = {
            capabilities: async () => {
                controller.abort();
                throw new Error("git remote unavailable");
            },
            attemptHistory: async () => [],
            getChecks: async (hash) => ({ hash, state: "success", summary: "", items: [] }),
        };
        await expect(
            runCiBisect(source, commits, commits, controller.signal, () => {}),
        ).resolves.toBeUndefined();
    });

    it("Retry after a provider outage reads the recovered provider, not the cached errors", async () => {
        const [a, b] = [h("a"), h("b")];
        const commits = chain(a, b);
        const outage = { checks: true };
        const { coordinator, sent } = harness(
            {
                [a]: [check("unit", "failure", "w/unit")],
                [b]: [check("unit", "success", "w/unit")],
            },
            { outage },
        );
        const signal = new AbortController().signal;
        const first = await runCiBisect(coordinator, commits, commits, signal, () => {});
        expect(first?.failedReads, "both reads failed during the outage").toBe(2);
        outage.checks = false;
        const ordinary = await runCiBisect(coordinator, commits, commits, signal, () => {});
        expect(ordinary?.failedReads, "an ordinary start is cache first: the errors stay").toBe(2);
        const sentBefore = sent.length;
        const retried = await runCiBisect(
            coordinator,
            commits,
            commits,
            signal,
            () => {},
            undefined,
            true,
        );
        expect(retried?.failedReads, "Retry reads the recovered provider").toBeUndefined();
        expect(retried?.jobs[0].brokeAt).toBe(a);
        expect(sent.length - sentBefore, "only the two failed commits were asked again").toBe(2);
    });

    it("Retry keeps cached good reads: only the failed commit is asked again", async () => {
        const [a, b] = [h("a"), h("b")];
        const commits = chain(a, b);
        const { coordinator, sent } = harness({
            [a]: [check("unit", "failure", "w/unit")],
            [b]: [check("unit", "success", "w/unit")],
        });
        await coordinator.getChecks(a);
        sent.length = 0;
        await runCiBisect(
            coordinator,
            commits,
            commits,
            new AbortController().signal,
            () => {},
            undefined,
            true,
        );
        expect(sent, "the cached good read is not asked again on Retry").toEqual([b]);
    });

    it("a failed attempt-history read stays observable, is not a clean 'no re-runs' and Retry reads it again", async () => {
        const [a, b, c] = ["a", "b", "c"].map(h);
        const commits = chain(a, b, c);
        const outage = { attempts: true };
        const { coordinator, attemptReads } = harness(
            {
                [a]: [check("unit", "success", "w/unit")],
                [b]: [check("unit", "failure", "w/unit")],
                [c]: [check("unit", "success", "w/unit")],
            },
            { attempts: {}, outage },
        );
        const signal = new AbortController().signal;
        const failed = await runCiBisect(coordinator, commits, commits, signal, () => {});
        expect(failed?.failedReads, "three commits whose re-runs could not be read").toBe(3);
        expect(
            failed?.jobs[0].flaky?.attemptsCounted,
            "re-runs were not counted, so the tag is an estimate",
        ).toBe(false);
        outage.attempts = false;
        const before = attemptReads.length;
        const retried = await runCiBisect(
            coordinator,
            commits,
            commits,
            signal,
            () => {},
            undefined,
            true,
        );
        expect(attemptReads.length - before, "Retry read each commit's re-runs again").toBe(3);
        expect(retried?.failedReads).toBeUndefined();
        expect(retried?.jobs[0].flaky?.attemptsCounted).toBe(true);
    });

    it("disposal cancels: an aborted run sends nothing and reports nothing", async () => {
        const commits = chain(h("a"), h("b"));
        const { coordinator, sent } = harness({});
        const controller = new AbortController();
        controller.abort();
        const progress: number[] = [];
        const result = await runCiBisect(coordinator, commits, commits, controller.signal, (d) =>
            progress.push(d),
        );
        expect(result).toBeUndefined();
        expect(sent).toEqual([]);
        expect(progress).toEqual([]);
    });

    it("flaky over the chain, with re-runs counted when the provider lists them", async () => {
        const [a, b, c, d] = ["a", "b", "c", "d"].map(h);
        const commits = chain(a, b, c, d);
        const items: Items = {
            [a]: [check("unit", "success", "w/unit")],
            [b]: [check("unit", "failure", "w/unit")],
            [c]: [check("unit", "success", "w/unit")],
            [d]: [check("unit", "success", "w/unit")],
        };
        const { coordinator, attemptReads } = harness(items, { attempts: {} });
        const result = await runCiBisect(
            coordinator,
            commits,
            commits,
            new AbortController().signal,
            () => {},
        );
        expect(result?.jobs[0].flaky).toEqual({ n: 1, m: 4, attemptsCounted: true });
        // §9 as written: the newest run of reds preceded by a green, even one fixed since.
        expect(result?.jobs[0].brokeAt).toBe(b);
        expect([...attemptReads].sort(), "re-runs read per commit").toEqual([a, b, c, d].sort());
    });

    it("flaky is estimated when the provider cannot list re-runs", async () => {
        const [a, b, c] = ["a", "b", "c"].map(h);
        const commits = chain(a, b, c);
        const items: Items = {
            [a]: [check("unit", "success")],
            [b]: [check("unit", "failure")],
            [c]: [check("unit", "success")],
        };
        const { coordinator, attemptReads } = harness(items);
        const result = await runCiBisect(
            coordinator,
            commits,
            commits,
            new AbortController().signal,
            () => {},
        );
        expect(result?.jobs[0]).toMatchObject({
            checkName: "unit",
            flaky: { n: 1, m: 3, attemptsCounted: false },
        });
        expect(attemptReads).toEqual([]);
    });

    it("a live caller joining a cancelled attempt read still gets the re-run history", async () => {
        const [a] = [h("a")];
        const history = [
            {
                runId: "1",
                logicalId: "job\0W\0unit",
                coverage: "full",
                attempts: [
                    { executionId: "1", attempt: 1, state: "failure" },
                    { executionId: "2", attempt: 2, state: "success" },
                ],
            },
        ] as CiAttemptHistory[];
        const { coordinator, occupy } = harness({}, { attempts: { [a]: history } });
        const other = occupy();
        await flush();
        let live = true;
        const first = coordinator.attemptHistory(a, () => live);
        await flush();
        live = false;
        const second = coordinator.attemptHistory(a, () => true);
        await flush();
        other.release();
        await other.done;
        await first;
        expect(await second, "a cancelled owner must not erase the live joiner history").toEqual(
            history,
        );
    });

    it("a cancelled caller alone still sends nothing once the gate admits its read", async () => {
        const [a] = [h("a")];
        const { coordinator, occupy, attemptReads } = harness({}, { attempts: { [a]: [] } });
        const other = occupy();
        await flush();
        let live = true;
        const only = coordinator.attemptHistory(a, () => live);
        await flush();
        live = false;
        other.release();
        await other.done;
        expect(await only).toBeNull();
        expect(attemptReads).toEqual([]);
    });

    /** The send guards each remembered attempt read still holds. */
    const guardCounts = (coordinator: CommitChecksCoordinator): number[] =>
        [
            ...(
                coordinator as unknown as {
                    attemptReads: Map<string, { guards: Set<() => boolean> }>;
                }
            ).attemptReads.values(),
        ].map((entry) => entry.guards.size);

    it("a settled attempt read keeps no send guards, and a cache hit on it adds none", async () => {
        const [a] = [h("a")];
        const { coordinator } = harness({}, { attempts: { [a]: [] } });
        await coordinator.attemptHistory(a, () => true);
        expect(guardCounts(coordinator), "the read settled: its guards are released").toEqual([0]);
        await coordinator.attemptHistory(a, () => true);
        expect(guardCounts(coordinator), "a settled cache hit adds no guard").toEqual([0]);
    });

    it("a partial attempt history is not reused: the next read asks the provider again", async () => {
        const [a] = [h("a")];
        const partial = {
            runId: "1",
            logicalId: "job\0W\0unit",
            coverage: { reason: "pageBound", shown: 1 },
            attempts: [{ executionId: "1", attempt: 1, state: "failure" }],
        } as CiAttemptHistory;
        const { coordinator, attemptReads } = harness({}, { attempts: { [a]: [partial] } });
        await coordinator.attemptHistory(a, () => true);
        await coordinator.attemptHistory(a, () => true);
        expect(attemptReads, "a Retry must read the partial history again").toEqual([a, a]);
    });

    it("a full attempt history is still reused within its time to live", async () => {
        const [a] = [h("a")];
        const { coordinator, attemptReads } = harness({}, { attempts: { [a]: [] } });
        await coordinator.attemptHistory(a, () => true);
        await coordinator.attemptHistory(a, () => true);
        expect(attemptReads, "the control: a full read is kept").toEqual([a]);
    });
});

describe("runCiBisect job identity and coverage", () => {
    const quiet = (): [AbortSignal, () => void] => [new AbortController().signal, () => {}];

    /** A source with fixed snapshots, no gate: only what the join and the coverage rules see. */
    function stub(
        items: Items,
        extra: Partial<CommitChecksSnapshot> & { partialOn?: string } = {},
        attempts: CiAttemptHistory[] = [],
    ): CiBisectSource {
        const { partialOn, ...rest } = extra;
        return {
            capabilities: async () => ({ attemptHistory: attempts.length > 0 }) as never,
            getChecks: async (hash) => ({
                hash,
                state: "success",
                summary: "",
                items: items[hash] ?? [],
                ...rest,
                ...(hash === partialOn ? { partial: true } : {}),
            }),
            attemptHistory: async () => attempts,
        };
    }

    it("unique name fallback joins identified and unlabelled snapshots into one job", async () => {
        const [a, b] = ["a", "b"].map(h);
        const commits = chain(a, b);
        const source = stub({
            [a]: [check("unit-tests", "failure", "job\0CI\0unit-tests")],
            [b]: [check("unit-tests", "success")],
        });
        const result = await runCiBisect(source, commits, commits, ...quiet());
        expect(result?.jobs, "one logical check across both commits").toHaveLength(1);
        expect(result?.jobs[0].states).toEqual(["success", "failure"]);
        expect(result?.jobs[0].brokeAt).toBe(a);
    });

    it("two same-named identified jobs stay two jobs, and a flat check of that name proves neither", async () => {
        const [a, b] = ["a", "b"].map(h);
        const commits = chain(a, b);
        const source = stub({
            [a]: [
                check("unit", "failure", "job\0W1\0unit"),
                check("unit", "failure", "job\0W2\0unit"),
            ],
            [b]: [check("unit", "success")],
        });
        const result = await runCiBisect(source, commits, commits, ...quiet());
        expect(result?.jobs).toHaveLength(3);
        expect(result?.jobs.map((job) => job.brokeAt)).toEqual([null, null, null]);
    });

    it("a partial snapshot cannot prove a unique-name green baseline", async () => {
        const [a, b] = ["a", "b"].map(h);
        const commits = chain(a, b);
        const source = stub(
            { [a]: [check("unit", "failure")], [b]: [check("unit", "success")] },
            { partialOn: b },
        );
        const result = await runCiBisect(source, commits, commits, ...quiet());
        expect(result?.jobs).toHaveLength(1);
        expect(
            result?.jobs[0].brokeAt,
            "an incomplete population cannot prove the preceding green",
        ).toBeNull();
        expect(result?.jobs[0].states).toEqual([null, "failure"]);
    });

    it("a partial snapshot still proves a match by logical id", async () => {
        const [a, b] = ["a", "b"].map(h);
        const commits = chain(a, b);
        const source = stub(
            {
                [a]: [check("unit", "failure", "job\0W\0unit")],
                [b]: [check("unit", "success", "job\0W\0unit")],
            },
            { partialOn: b },
        );
        const result = await runCiBisect(source, commits, commits, ...quiet());
        expect(result?.jobs[0].brokeAt).toBe(a);
    });

    it("a GitHub re-run from failed to passed is counted in bisect", async () => {
        const [a] = [h("a")];
        const snapshot = normalizeGithubChecks(
            a,
            {
                check_runs: [
                    { id: 10, name: "unit-tests", status: "completed", conclusion: "success" },
                ],
            },
            [],
        );
        expect(
            snapshot.items[0].logicalId,
            "a GitHub snapshot check has no logical id",
        ).toBeUndefined();
        const attempts = [
            {
                runId: "77",
                logicalId: "job\0CI\0unit-tests",
                coverage: "full",
                attempts: [
                    { executionId: "9", attempt: 1, state: "failure" },
                    { executionId: "10", attempt: 2, state: "success" },
                ],
            },
        ] as CiAttemptHistory[];
        const source: CiBisectSource = {
            ...stub({}, {}, attempts),
            getChecks: async () => snapshot,
        };
        const result = await runCiBisect(source, chain(a), chain(a), ...quiet());
        expect(result?.jobs[0].flaky, "the provider proved a failed then passed attempt").toEqual({
            n: 1,
            m: 1,
            attemptsCounted: true,
        });
    });

    it("a page-bounded attempt history is an incomplete read that still keeps the attempts it proves", async () => {
        const [a, b] = ["a", "b"].map(h);
        const commits = chain(a, b);
        const partial = {
            runId: "77",
            logicalId: "job\0CI\0unit",
            coverage: { reason: "pageBound", shown: 2 },
            attempts: [
                { executionId: "9", attempt: 1, state: "failure" },
                { executionId: "10", attempt: 2, state: "success" },
            ],
        } as CiAttemptHistory;
        const full = { ...partial, coverage: "full" } as CiAttemptHistory;
        const items: Items = {
            [a]: [check("unit", "success", "job\0CI\0unit")],
            [b]: [check("unit", "success", "job\0CI\0unit")],
        };
        const bounded = await runCiBisect(stub(items, {}, [partial]), commits, commits, ...quiet());
        expect(bounded?.failedReads, "both commits' histories were read only in part").toBe(2);
        expect(bounded?.jobs[0].flaky, "the failed-then-passed it did show still counts").toEqual({
            n: 2,
            m: 2,
            attemptsCounted: false,
        });
        const complete = await runCiBisect(stub(items, {}, [full]), commits, commits, ...quiet());
        expect(
            complete?.failedReads,
            "the control: a full history is a complete read",
        ).toBeUndefined();
        expect(complete?.jobs[0].flaky?.attemptsCounted).toBe(true);
    });

    it("a name shared by two workflows' jobs is not resolved to either's re-runs", async () => {
        const [a] = [h("a")];
        const history = (workflow: string): CiAttemptHistory =>
            ({
                runId: workflow,
                logicalId: `job\0${workflow}\0unit-tests`,
                coverage: "full",
                attempts: [
                    { executionId: `${workflow}1`, attempt: 1, state: "failure" },
                    { executionId: `${workflow}2`, attempt: 2, state: "success" },
                ],
            }) as CiAttemptHistory;
        const source = stub({ [a]: [check("unit-tests", "success")] }, {}, [
            history("W1"),
            history("W2"),
        ]);
        const result = await runCiBisect(source, chain(a), chain(a), ...quiet());
        expect(result?.jobs[0].flaky).toBeNull();
    });

    it("does not merge two known workflow identities through an unlabelled middle commit", async () => {
        const [a, b, c] = ["a", "b", "c"].map(h);
        const commits = chain(a, b, c);
        const source = stub({
            [a]: [check("unit", "failure", "job\0W1\0unit")],
            [b]: [check("unit", "success")],
            [c]: [check("unit", "success", "job\0W2\0unit")],
        });
        const result = await runCiBisect(source, commits, commits, ...quiet());
        expect(result?.jobs, "different known logical ids must retain separate rows").toHaveLength(
            2,
        );
        // The unlabelled middle fits both names, so neither identity proves it.
        expect(result?.jobs.map((job) => job.states)).toEqual([
            [null, null, "failure"],
            ["success", null, null],
        ]);
    });

    it("an unlabelled middle check that fits two identities proves neither's baseline", async () => {
        const [a, b, c] = ["a", "b", "c"].map(h);
        const commits = chain(a, b, c);
        const unitX = "job\0W1\0unit";
        const lintY = "job\0W2\0lint";
        const source = stub({
            [a]: [check("unit", "failure", unitX), check("lint", "success", lintY)],
            [b]: [check("unit", "success")],
            // The job later named lint was called unit here: the middle `unit` fits both.
            [c]: [check("unit", "success", lintY)],
        });
        const result = await runCiBisect(source, commits, commits, ...quiet());
        const unit = result?.jobs.find((job) => job.checkName === "unit");
        expect(unit?.brokeAt, "the ambiguous green cannot prove X broke on the newest commit").toBe(
            null,
        );
        expect(unit?.states, "the middle state stays unknown").toEqual([null, null, "failure"]);
    });

    it("a check one job's join took is unknown to the other job its name also fits", async () => {
        const [z, a, b, c] = ["z", "a", "b", "c"].map(h);
        const commits = chain(z, a, b, c);
        const unitX = "job\0W1\0unit";
        const lintY = "job\0W2\0lint";
        const source = stub({
            [z]: [check("lint", "success", lintY)],
            [a]: [check("unit", "success", lintY)],
            [b]: [check("unit", "failure", unitX)],
            // Joins Y (named unit at a) first; it fits X by name too.
            [c]: [check("unit", "success")],
        });
        const result = await runCiBisect(source, commits, commits, ...quiet());
        const unit = result?.jobs.find((job) => job.checkName === "unit");
        expect(unit?.brokeAt, "Y's green at c cannot date X's break").toBe(null);
    });

    it("a contested green does not date the break of the job its name also fits", async () => {
        const [a, b, c, d] = ["a", "b", "c", "d"].map(h);
        const commits = chain(a, b, c, d);
        const x = "job\0W1\0unit";
        const y = "job\0W2\0unit";
        const source = stub({
            [a]: [check("new", "failure", x)],
            [b]: [check("unit", "failure", x)],
            [c]: [check("unit", "failure", y)],
            [d]: [check("unit", "success")],
        });
        const result = await runCiBisect(source, commits, commits, ...quiet());
        const unit = result?.jobs.find((job) => job.checkName === "unit");
        expect(unit?.brokeAt, "d fits X and Y, so it is no baseline for Y").toBe(null);
    });

    it("an exact logical id match outranks a second item the join put in the job", async () => {
        const [a, b] = ["a", "b"].map(h);
        const commits = chain(a, b);
        const x = "job\0W\0test";
        const source = stub({
            [a]: [check("test", "failure", x), check("old", "success")],
            [b]: [check("old", "success", x)],
        });
        const result = await runCiBisect(source, commits, commits, ...quiet());
        const test = result?.jobs.find((job) => job.checkName === "test");
        expect(test?.brokeAt, "a's own X is red over b's green X").toBe(a);
    });

    it("the join's match under an earlier name outranks a display name two jobs share", async () => {
        const [a, b, c] = ["a", "b", "c"].map(h);
        const commits = chain(a, b, c);
        const x = "job\0W1\0x";
        const y = "job\0W2\0y";
        const source = stub({
            [a]: [check("new", "failure", x), check("new", "success", y)],
            [b]: [check("old", "failure", x)],
            [c]: [check("old", "success"), check("new", "success")],
        });
        const result = await runCiBisect(source, commits, commits, ...quiet());
        const jobX = result?.jobs.find((job) => job.states.at(-1) === "failure");
        expect(jobX?.brokeAt, "X was green as old at c, red as old at b").toBe(b);
    });

    it("a result matched under an earlier job name is kept after the job is renamed", async () => {
        const [a, b, c] = ["a", "b", "c"].map(h);
        const commits = chain(a, b, c);
        const id = "job\0W\0test";
        const source = stub({
            [a]: [check("test-v2", "failure", id)],
            [b]: [check("test", "failure", id)],
            [c]: [check("test", "success")],
        });
        const result = await runCiBisect(source, commits, commits, ...quiet());
        expect(result?.jobs, "one job across the rename").toHaveLength(1);
        expect(result?.jobs[0].brokeAt, "the green under the old name dates the break").toBe(b);
        expect(result?.jobs[0].states, "the oldest commit's success is not discarded").toEqual([
            "success",
            "failure",
            "failure",
        ]);
    });

    it("reports the commits whose checks could not be read", async () => {
        const [a, b, c] = ["a", "b", "c"].map(h);
        const commits = chain(a, b, c);
        const source: CiBisectSource = {
            ...stub({}),
            getChecks: async (hash) =>
                hash === b
                    ? { hash, state: "unavailable", summary: "", items: [], error: "timed out" }
                    : { hash, state: "success", summary: "", items: [check("unit", "success")] },
        };
        const some = await runCiBisect(source, commits, commits, ...quiet());
        expect(some?.failedReads, "one unread commit of three").toBe(1);
        const none = await runCiBisect(stub({}), commits, commits, ...quiet());
        expect(none?.failedReads, "a successful empty read is not a failure").toBeUndefined();
        const every: CiBisectSource = {
            ...stub({}),
            getChecks: async (hash) => ({
                hash,
                state: "unavailable",
                summary: "",
                items: [],
                error: "timed out",
            }),
        };
        const all = await runCiBisect(every, commits, commits, ...quiet());
        expect(all?.jobs).toEqual([]);
        expect(all?.failedReads, "every read failed").toBe(3);
    });

    describe("cost of the join", () => {
        const hashes = Array.from({ length: 20 }, (_, index) => h(String.fromCharCode(97 + index)));
        const ITEMS = 200;
        interface Counter {
            reads: number;
            limit: number;
            hit: () => void;
        }

        /** An item whose name counts every read of it: the join's work, measured without a clock. */
        function counted(name: string, counter: Counter): CommitCheckItem {
            const item = check(name, "success");
            Object.defineProperty(item, "name", {
                enumerable: true,
                get: () => {
                    counter.reads += 1;
                    if (counter.reads === counter.limit) counter.hit();
                    return name;
                },
            });
            return item;
        }

        const sourceOf = (counter: Counter): CiBisectSource => ({
            ...stub({}),
            getChecks: async (hash) => ({
                hash,
                state: "success",
                summary: "",
                // Half the names every commit shares, half only this commit has: the lookups
                // of the second half miss, so a scan on a miss is counted too.
                items: Array.from({ length: ITEMS }, (_, index) =>
                    counted(index < ITEMS / 2 ? `job-${index}` : `job-${hash}-${index}`, counter),
                ),
            }),
        });

        it("a lookup reads the names of its own bucket, never a commit's whole check list", async () => {
            const counter: Counter = { reads: 0, limit: -1, hit: () => {} };
            const commits = chain(...hashes);
            const result = await runCiBisect(sourceOf(counter), commits, commits, ...quiet());
            expect(result?.jobs).toHaveLength(ITEMS / 2 + (hashes.length * ITEMS) / 2);
            const lookups = (hashes.length * (hashes.length - 1) * ITEMS) / 2;
            // A scan per lookup reads about ITEMS names each; a bucket holds one item of the name.
            expect(
                counter.reads / lookups,
                `name reads per pairwise lookup (a list scan would read about ${ITEMS})`,
            ).toBeLessThan(ITEMS / 10);
        });

        it("stops joining once cancelled instead of running to the end", async () => {
            const commits = chain(...hashes);
            const full: Counter = { reads: 0, limit: -1, hit: () => {} };
            await runCiBisect(sourceOf(full), commits, commits, ...quiet());
            const controller = new AbortController();
            const cut: Counter = {
                reads: 0,
                limit: Math.floor(full.reads / 4),
                hit: () => controller.abort(),
            };
            const result = await runCiBisect(
                sourceOf(cut),
                commits,
                commits,
                controller.signal,
                () => {},
            );
            expect(result, "a cancel during the join returns nothing").toBeUndefined();
            expect(cut.reads, "the join stopped early").toBeLessThan(full.reads / 2);
        });
    });
});

describe("brokeAt", () => {
    const line = (...states: Array<"failure" | "success" | null>) =>
        states.map((state, index) => ({ hash: String(index), state }));

    it("names the oldest red of the newest run that a green precedes", () => {
        expect(brokeAt(line("failure", "failure", "success", "failure"))).toBe("1");
    });

    it("is null without a preceding green", () => {
        expect(brokeAt(line("failure", "failure"))).toBeNull();
        expect(brokeAt(line("failure", null, "success"))).toBeNull();
    });

    it("is null with no red", () => {
        expect(brokeAt(line("success", "success"))).toBeNull();
    });
});
