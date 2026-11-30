// Issue #425: a re-run or cancel in one VS Code window must stop an old CI result coming
// back in another window, or after a restart. Two windows are two sets of services sharing
// one globalState, each with its own workspaceState (where its fences live).

import { afterEach, describe, expect, it, vi } from "vitest";
import type {
    CiJob,
    CiRun,
    CommitChecksSnapshot,
    CommitCiDetail,
    CommitCiDetailData,
} from "../../../../src/types";
import type { CiDetailFetch, CiFailedScanPage } from "../../../../src/services/commitChecks/types";
import {
    COMMIT_STAMP_KEY_PREFIX,
    CiActionFenceStore,
    PERSISTED_MAX_AGE_MS,
    type CiActionFenceStart,
} from "../../../../src/services/commitChecks/ciActionFence";
import {
    CommitChecksPersistentCache,
    type CommitChecksPersistentState,
} from "../../../../src/services/commitChecks/persistentCache";
import { CiDetailPersistentCache } from "../../../../src/services/commitChecks/detailPersistentCache";
import { CommitCiDetailService } from "../../../../src/services/commitChecks/detailService";
import { CommitChecksService } from "../../../../src/services/commitChecks/service";
import { NO_CI_CAPABILITIES } from "../../../../src/shared/ci/capabilities";

const HASH = "abc1234";
const REPO = "/repo";
const SNAPSHOT_KEY = `github:repo@${HASH}:-`;
const DETAIL_KEY = `${SNAPSHOT_KEY}#detail`;
const SERVE = { repoKey: REPO, capabilities: NO_CI_CAPABILITIES };

type Memento = CommitChecksPersistentState & {
    values: Map<string, unknown>;
    keys(): readonly string[];
};

function memento(values = new Map<string, unknown>()): Memento {
    return {
        values,
        get: vi.fn((key: string) => values.get(key)),
        keys: vi.fn(() => [...values.keys()]),
        update: vi.fn(async (key: string, value: unknown) => {
            if (value === undefined) values.delete(key);
            else values.set(key, value);
        }),
    };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function job(overrides: Partial<CiJob> = {}): CiJob {
    return {
        id: "100",
        logicalId: "pipe\0test",
        name: "test",
        checkName: "test",
        state: "failure",
        steps: [],
        ...overrides,
    };
}

function run(overrides: Partial<CiRun> = {}): CiRun {
    return {
        id: "77",
        name: "ci",
        state: "failure",
        attempt: 1,
        jobs: [job()],
        jobsCoverage: "full",
        ...overrides,
    };
}

function detail(runs: CiRun[], overrides: Partial<CommitCiDetailData> = {}) {
    return {
        hash: HASH,
        provider: "github",
        complete: true,
        outcome: "failure",
        runs,
        runsCoverage: "full",
        otherChecks: [],
        otherChecksCoverage: "full",
        ...overrides,
    } satisfies CommitCiDetailData;
}

/** The pre-action result: a complete failure. */
const OLD_DETAIL = detail([run()]);
/** What the provider shows once the re-run started: the fence's evidence. */
const RERUN_STARTED = detail([run({ attempt: 2, state: "running" })], {
    complete: false,
    outcome: "pending",
});
/** The re-run's result: a complete success. */
const NEW_DETAIL = detail(
    [run({ attempt: 2, state: "success", jobs: [job({ state: "success" })] })],
    {
        outcome: "success",
    },
);

function oldSnapshot(): CommitChecksSnapshot {
    return {
        hash: HASH,
        state: "failure",
        summary: "1 failed",
        items: [{ name: "test", description: "", state: "failure", source: "check-run" }],
    };
}

function newSnapshot(): CommitChecksSnapshot {
    return {
        hash: HASH,
        state: "success",
        summary: "1 passed",
        items: [{ name: "test", description: "", state: "success", source: "check-run" }],
    };
}

function start(): CiActionFenceStart {
    return {
        repoKey: REPO,
        hash: HASH,
        provider: "github",
        action: "rerunFailed",
        targetId: "77",
        runId: "77",
        before: { attempt: 1, state: "failure" },
        evidence: "runAttempt",
    };
}

/** One VS Code window: its own workspaceState and fences, the shared globalState. */
function openWindow(
    global: Memento,
    workspace: Memento = memento(),
    { now = Date.now, stampLimit }: { now?: () => number; stampLimit?: number } = {},
) {
    const fences = new CiActionFenceStore(workspace, { sharedState: global, now, stampLimit });
    const snapshotStore = new CommitChecksPersistentCache(global, { fence: fences, now });
    const detailStore = new CiDetailPersistentCache(global, { fence: fences, now });
    return {
        workspace,
        fences,
        snapshotStore,
        detailStore,
        snapshots: new CommitChecksService({ persistentCache: snapshotStore, fences, now }),
        details: new CommitCiDetailService({ persistentCache: detailStore, fences, now }),
    };
}

/**
 * Another window re-runs the commit from a fence store with no cache attached, so nothing
 * deletes the commit's saved entries: only the stamp changes, as when that delete fails.
 */
async function rerunElsewhere(global: Memento): Promise<void> {
    const fences = new CiActionFenceStore(memento(), { sharedState: global });
    await fences.begin(start());
    await fences.resolve(REPO, HASH, RERUN_STARTED);
    fences.dispose();
}

/**
 * One globalState seen by several windows. A window sees its own write at once; every write
 * reaches the shared copy and every window only when it lands, in the order the test picks,
 * since VS Code may deliver two windows' writes in either order.
 */
function delayedGlobal(): {
    window(): Memento;
    queued(): readonly { key: string; value: unknown }[];
    land(index: number): void;
    landAll(): void;
} {
    const shared = new Map<string, unknown>();
    const views: Map<string, unknown>[] = [];
    const queue: { key: string; value: unknown }[] = [];
    const apply = (values: Map<string, unknown>, key: string, value: unknown): void => {
        if (value === undefined) values.delete(key);
        else values.set(key, value);
    };
    return {
        window() {
            const state = memento(new Map(shared));
            views.push(state.values);
            state.update = vi.fn(async (key: string, value: unknown) => {
                apply(state.values, key, value);
                queue.push({ key, value });
            });
            return state;
        },
        queued: () => queue,
        land(index) {
            const [write] = queue.splice(index, 1);
            apply(shared, write.key, write.value);
            for (const view of views) apply(view, write.key, write.value);
        },
        landAll() {
            while (queue.length > 0) this.land(0);
        },
    };
}

const HOUR_MS = 60 * 60 * 1000;
const OTHER_HASH = "def5678";

/** Window A re-runs the commit: its fence begins, the provider shows the new run, it ends. */
async function rerunInWindow(window: ReturnType<typeof openWindow>): Promise<void> {
    await window.fences.begin(start());
    await window.fences.resolve(REPO, HASH, RERUN_STARTED);
}

const windows: ReturnType<typeof openWindow>[] = [];
function track(window: ReturnType<typeof openWindow>): ReturnType<typeof openWindow> {
    windows.push(window);
    return window;
}

afterEach(() => {
    for (const window of windows.splice(0)) window.fences.dispose();
});

describe("issue #425 case 1: a late save from another window, then a restart", () => {
    it("snapshot: window B's read that started before A's re-run never replaces A's newer copy", async () => {
        const global = memento();
        const a = track(openWindow(global));
        const b = track(openWindow(global));
        const gate = deferred();
        const fetchB = vi
            .fn<() => Promise<CommitChecksSnapshot>>()
            .mockImplementationOnce(async () => {
                await gate.promise;
                return oldSnapshot();
            })
            .mockResolvedValue(newSnapshot());

        const readB = b.snapshots.getOrFetch(SNAPSHOT_KEY, fetchB, { hash: HASH });
        await vi.waitFor(() => expect(fetchB).toHaveBeenCalledTimes(1));
        await rerunInWindow(a);
        await a.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), {
            hash: HASH,
        });
        gate.resolve();
        await readB;

        const restarted = track(openWindow(global, a.workspace));
        const shown = await restarted.snapshots.getCached(SNAPSHOT_KEY);
        expect(
            shown?.state,
            "after a restart, window A must show the re-run's result, not the old failure B saved late",
        ).toBe("success");
    });

    it("detail: window B's read that started before A's re-run never replaces A's newer copy", async () => {
        const global = memento();
        const a = track(openWindow(global));
        const b = track(openWindow(global));
        const gate = deferred();
        const fetchB = vi
            .fn<() => Promise<CommitCiDetailData>>()
            .mockImplementationOnce(async () => {
                await gate.promise;
                return OLD_DETAIL;
            })
            .mockResolvedValue(NEW_DETAIL);

        const readB = b.details.getOrFetch(DETAIL_KEY, fetchB, SERVE, { hash: HASH });
        await vi.waitFor(() => expect(fetchB).toHaveBeenCalledTimes(1));
        await rerunInWindow(a);
        await a.details.getOrFetch(DETAIL_KEY, async () => NEW_DETAIL, SERVE, {
            hash: HASH,
        });
        gate.resolve();
        await readB;

        const restarted = track(openWindow(global, a.workspace));
        const shown = await restarted.details.getCached(DETAIL_KEY, SERVE);
        expect(
            shown?.outcome,
            "after a restart, window A must show the re-run's detail, not the old failure B saved late",
        ).toBe("success");
    });
});

describe("issue #425 case 2: another window keeps showing the old copy", () => {
    it("snapshot: window B stops serving its in-memory copy once A re-ran the commit", async () => {
        const global = memento();
        const a = track(openWindow(global));
        const b = track(openWindow(global));
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => oldSnapshot(), {
            hash: HASH,
        });

        await rerunInWindow(a);
        await a.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), {
            hash: HASH,
        });

        const shown = await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), {
            hash: HASH,
        });
        expect(
            shown.state,
            "window B must show the re-run's result, not its in-memory copy of the old failure",
        ).toBe("success");
    });

    it("detail: window B stops serving its in-memory copy once A re-ran the commit", async () => {
        const global = memento();
        const a = track(openWindow(global));
        const b = track(openWindow(global));
        await b.details.getOrFetch(DETAIL_KEY, async () => OLD_DETAIL, SERVE, {
            hash: HASH,
        });

        await rerunInWindow(a);
        await a.details.getOrFetch(DETAIL_KEY, async () => NEW_DETAIL, SERVE, {
            hash: HASH,
        });

        const shown = await b.details.getOrFetch(DETAIL_KEY, async () => NEW_DETAIL, SERVE, {
            hash: HASH,
        });
        expect(
            shown.outcome,
            "window B must show the re-run's detail, not its in-memory copy of the old failure",
        ).toBe("success");
    });
});

const STAMP_KEY = `${COMMIT_STAMP_KEY_PREFIX}${HASH}`;
const OTHER_TARGET = { targetId: "88", runId: "88" };

describe("commit stamps: a fetch names its commit", () => {
    it("with stamps on, a snapshot or detail fetch that names no commit is refused", async () => {
        const window = track(openWindow(memento()));
        await expect(
            window.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), {} as never),
        ).rejects.toThrow("must name its commit");
        await expect(
            window.details.getOrFetch(DETAIL_KEY, async () => NEW_DETAIL, SERVE, {} as never),
        ).rejects.toThrow("must name its commit");
    });
});

describe("commit stamps: an unchanged commit stays cached", () => {
    it("after a re-run, the next answer is served from memory and, after a restart, from disk", async () => {
        const global = memento();
        const a = track(openWindow(global));
        await rerunInWindow(a);
        const fetchSnapshot = vi.fn(async () => newSnapshot());
        const fetchDetail = vi.fn(async () => NEW_DETAIL);
        await a.snapshots.getOrFetch(SNAPSHOT_KEY, fetchSnapshot, { hash: HASH });
        await a.details.getOrFetch(DETAIL_KEY, fetchDetail, SERVE, { hash: HASH });
        const snapshotDisk = vi.spyOn(a.snapshotStore, "getStamped");
        const detailDisk = vi.spyOn(a.detailStore, "getStamped");
        await a.snapshots.getOrFetch(SNAPSHOT_KEY, fetchSnapshot, { hash: HASH });
        await a.details.getOrFetch(DETAIL_KEY, fetchDetail, SERVE, { hash: HASH });
        expect(
            fetchSnapshot,
            "an unchanged commit's snapshot is not fetched again",
        ).toHaveBeenCalledTimes(1);
        expect(
            fetchDetail,
            "an unchanged commit's detail is not fetched again",
        ).toHaveBeenCalledTimes(1);
        expect(
            snapshotDisk,
            "an unchanged commit's snapshot is served from memory",
        ).not.toHaveBeenCalled();
        expect(
            detailDisk,
            "an unchanged commit's detail is served from memory",
        ).not.toHaveBeenCalled();

        const restarted = track(openWindow(global, a.workspace));
        expect(
            (await restarted.snapshots.getCached(SNAPSHOT_KEY))?.state,
            "an unchanged commit's saved snapshot is read back after a restart",
        ).toBe("success");
        expect(
            (await restarted.details.getCached(DETAIL_KEY, SERVE))?.outcome,
            "an unchanged commit's saved detail is read back after a restart",
        ).toBe("success");
    });
});

describe("commit stamps: a read during another window's fence", () => {
    it("snapshot: a read B started while A's fence stood and finished after its end is not saved", async () => {
        const global = memento();
        const a = track(openWindow(global));
        const b = track(openWindow(global));
        await a.fences.begin(start());
        const gate = deferred();
        const fetchB = vi
            .fn<() => Promise<CommitChecksSnapshot>>()
            .mockImplementationOnce(async () => {
                await gate.promise;
                return oldSnapshot();
            })
            .mockResolvedValue(newSnapshot());

        const readB = b.snapshots.getOrFetch(SNAPSHOT_KEY, fetchB, { hash: HASH });
        await vi.waitFor(() => expect(fetchB).toHaveBeenCalledTimes(1));
        await a.fences.resolve(REPO, HASH, RERUN_STARTED);
        gate.resolve();
        await readB;

        const restarted = track(openWindow(global));
        expect(
            (await restarted.snapshots.getCached(SNAPSHOT_KEY))?.state,
            "the old answer B read while A's fence stood must not be saved: the fence's end stamps the commit again",
        ).toBe("success");
    });
});

describe("commit stamps: the detail that is itself the evidence", () => {
    it("is kept in memory and on disk when it ends this window's fence", async () => {
        const global = memento();
        const a = track(openWindow(global));
        await a.fences.begin(start());
        const fetchEvidence = vi.fn(async () => NEW_DETAIL);

        await a.details.getOrFetch(DETAIL_KEY, fetchEvidence, SERVE, { hash: HASH });
        expect(a.fences.isFenced(HASH), "the detail shows the re-run, so it ends the fence").toBe(
            false,
        );
        expect(
            fetchEvidence,
            "the evidence detail is kept, not refused because of the stamp its own end wrote",
        ).toHaveBeenCalledTimes(1);
        await a.details.getOrFetch(DETAIL_KEY, fetchEvidence, SERVE, { hash: HASH });
        expect(
            fetchEvidence,
            "the evidence detail is served from memory next time",
        ).toHaveBeenCalledTimes(1);

        const restarted = track(openWindow(global));
        expect(
            (await restarted.details.getCached(DETAIL_KEY, SERVE))?.outcome,
            "the evidence detail is read back from disk after a restart",
        ).toBe("success");
    });

    it("is refused when another window began a new action while it was read", async () => {
        const global = memento();
        const a = track(openWindow(global));
        const b = track(openWindow(global));
        await a.fences.begin(start());
        const gate = deferred();
        const fetchEvidence = vi
            .fn<() => Promise<CommitCiDetailData>>()
            .mockImplementationOnce(async () => {
                await gate.promise;
                return NEW_DETAIL;
            })
            .mockResolvedValue(NEW_DETAIL);

        const read = a.details.getOrFetch(DETAIL_KEY, fetchEvidence, SERVE, { hash: HASH });
        await vi.waitFor(() => expect(fetchEvidence).toHaveBeenCalledTimes(1));
        await b.fences.begin({ ...start(), ...OTHER_TARGET });
        gate.resolve();
        await read;

        expect(
            fetchEvidence,
            "a detail read before another window's new action must be fetched again, not kept",
        ).toHaveBeenCalledTimes(2);
    });
});

describe("commit stamp cleanup and size limit", () => {
    it("a stamp younger than the cleanup age is kept past the limit, so a long-open window never serves its old copy", async () => {
        let now = 0;
        const global = memento();
        const a = track(openWindow(global, memento(), { now: () => now, stampLimit: 1 }));
        const b = track(openWindow(global, memento(), { now: () => now }));
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => oldSnapshot(), { hash: HASH });
        await rerunInWindow(a);

        now += HOUR_MS;
        // A second commit's action passes the limit, which runs the cleanup.
        await a.fences.begin({ ...start(), hash: OTHER_HASH });
        expect(
            global.values.has(STAMP_KEY),
            "a stamp an hour old is kept even past the limit",
        ).toBe(true);
        const shown = await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), {
            hash: HASH,
        });
        expect(
            shown.state,
            "window B, open since before the re-run, must not serve its old copy after the cleanup",
        ).toBe("success");
    });

    it("once a stamp past the cleanup age is deleted, a window open since before it fetches again", async () => {
        let now = 0;
        const global = memento();
        const a = track(openWindow(global, memento(), { now: () => now, stampLimit: 1 }));
        const b = track(openWindow(global, memento(), { now: () => now }));
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => oldSnapshot(), { hash: HASH });
        await rerunInWindow(a);

        now += 2 * PERSISTED_MAX_AGE_MS + 1;
        await a.fences.begin({ ...start(), hash: OTHER_HASH });
        expect(
            global.values.has(STAMP_KEY),
            "past the limit, a stamp older than twice the store's max age is deleted",
        ).toBe(false);
        const shown = await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), {
            hash: HASH,
        });
        expect(
            shown.state,
            "B's copy from before the deleted stamp is past the store's max age, so it is fetched again",
        ).toBe("success");
    });

    it("keeps every stamp up to the limit however old, and past it deletes only those past the cleanup age", async () => {
        let now = 0;
        const global = memento();
        const a = track(openWindow(global, memento(), { now: () => now, stampLimit: 2 }));
        const stamps = (): string[] =>
            [...global.values.keys()].filter((key) => key.startsWith(COMMIT_STAMP_KEY_PREFIX));
        await a.fences.begin(start());

        now += 10 * PERSISTED_MAX_AGE_MS;
        await a.fences.begin({ ...start(), hash: OTHER_HASH });
        expect(stamps(), "up to the limit, no stamp is deleted, however old").toEqual([
            STAMP_KEY,
            `${COMMIT_STAMP_KEY_PREFIX}${OTHER_HASH}`,
        ]);
        await a.fences.begin({ ...start(), hash: "0a0a0a0" });
        expect(
            stamps(),
            "past the limit, only the stamps older than twice the store's max age are deleted",
        ).toEqual([`${COMMIT_STAMP_KEY_PREFIX}${OTHER_HASH}`, `${COMMIT_STAMP_KEY_PREFIX}0a0a0a0`]);
    });
});

describe("commit stamps across windows: writes landing in either order", () => {
    /** Lands the queued write to the commit's stamp key that `pick` selects, then the rest. */
    function landStampWrite(
        global: ReturnType<typeof delayedGlobal>,
        pick: (write: { key: string; value: unknown }) => boolean,
    ): void {
        const index = global.queued().findIndex((write) => write.key === STAMP_KEY && pick(write));
        expect(index, "the write to land first is queued").toBeGreaterThanOrEqual(0);
        global.land(index);
        global.landAll();
    }

    it.each([
        ["the cleanup's delete lands first", true],
        ["the new token lands first", false],
    ])(
        "A's cleanup deletes the old stamp while B stamps the commit again (%s): no window serves the old copy",
        async (_label, deleteFirst) => {
            let now = 0;
            const global = delayedGlobal();
            const a = track(
                openWindow(global.window(), memento(), { now: () => now, stampLimit: 1 }),
            );
            const b = track(openWindow(global.window(), memento(), { now: () => now }));
            const c = track(openWindow(global.window(), memento(), { now: () => now }));
            await rerunInWindow(a);
            global.landAll();
            // C reads the commit under the old stamp shortly before the stamp passes the cleanup age.
            now = 2 * PERSISTED_MAX_AGE_MS - HOUR_MS;
            await c.snapshots.getOrFetch(SNAPSHOT_KEY, async () => oldSnapshot(), { hash: HASH });
            global.landAll();

            now = 2 * PERSISTED_MAX_AGE_MS + HOUR_MS;
            await Promise.all([
                a.fences.begin({ ...start(), hash: OTHER_HASH }),
                b.fences.begin({ ...start(), ...OTHER_TARGET }),
            ]);
            expect(
                global.queued().filter((write) => write.key === STAMP_KEY),
                "the cleanup's delete and the new token are both in flight",
            ).toHaveLength(2);
            landStampWrite(global, (write) => (write.value === undefined) === deleteFirst);

            for (const [name, window] of [
                ["A", a],
                ["C", c],
            ] as const) {
                const shown = await window.snapshots.getOrFetch(
                    SNAPSHOT_KEY,
                    async () => newSnapshot(),
                    { hash: HASH },
                );
                expect(
                    shown.state,
                    `window ${name} must not serve the copy read before B's action`,
                ).toBe("success");
            }
            global.landAll();
            const restarted = track(openWindow(global.window()));
            expect(
                (await restarted.snapshots.getCached(SNAPSHOT_KEY))?.state,
                "after a restart the copy read before B's action is not read back",
            ).not.toBe("failure");
        },
    );

    it.each([
        ["A's token lands first", true],
        ["B's token lands first", false],
    ])(
        "two windows stamp the commit at once (%s): a third window never serves its old copy",
        async (_label, aFirst) => {
            const global = delayedGlobal();
            const a = track(openWindow(global.window()));
            const b = track(openWindow(global.window()));
            const c = track(openWindow(global.window()));
            await c.snapshots.getOrFetch(SNAPSHOT_KEY, async () => oldSnapshot(), { hash: HASH });
            global.landAll();

            await a.fences.begin(start());
            const tokenA = global.queued().find((write) => write.key === STAMP_KEY)?.value;
            await b.fences.begin({ ...start(), ...OTHER_TARGET });
            landStampWrite(global, (write) => (write.value === tokenA) === aFirst);

            const shown = await c.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), {
                hash: HASH,
            });
            expect(shown.state, "window C must not serve its copy from before either action").toBe(
                "success",
            );
            global.landAll();
            const restarted = track(openWindow(global.window()));
            expect(
                (await restarted.snapshots.getCached(SNAPSHOT_KEY))?.state,
                "after a restart the copy from before either action is not read back",
            ).not.toBe("failure");
        },
    );
});

describe("commit stamps: the stores themselves", () => {
    it("a snapshot or detail saved before another window's re-run reads as a miss", async () => {
        const global = memento();
        const b = track(openWindow(global));
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => oldSnapshot(), { hash: HASH });
        await b.details.getOrFetch(DETAIL_KEY, async () => OLD_DETAIL, SERVE, { hash: HASH });
        const snapshots = new CommitChecksPersistentCache(global, { fence: b.fences });
        const details = new CiDetailPersistentCache(global, { fence: b.fences });
        expect(
            await snapshots.get(SNAPSHOT_KEY),
            "the saved snapshot reads back before any action",
        ).toBeDefined();
        expect(
            await details.get(DETAIL_KEY),
            "the saved detail reads back before any action",
        ).toBeDefined();

        await rerunElsewhere(global);
        expect(
            await snapshots.get(SNAPSHOT_KEY),
            "the snapshot store must not hand out a copy saved before another window's re-run",
        ).toBeUndefined();
        expect(
            await details.get(DETAIL_KEY),
            "the detail store must not hand out a copy saved before another window's re-run",
        ).toBeUndefined();
    });
});

/**
 * One window's view of `global` (the same values): once `hold()` is called, its cache
 * writes wait until `release()`; stamp writes and other windows' writes never wait.
 */
function heldView(global: Memento) {
    const view = memento(global.values);
    const write = view.update;
    const held = vi.fn();
    let gate: ReturnType<typeof deferred> | undefined;
    view.update = vi.fn(async (key: string, value: unknown) => {
        await write(key, value);
        if (gate && !key.startsWith(COMMIT_STAMP_KEY_PREFIX)) {
            held();
            await gate.promise;
        }
    });
    return {
        view,
        held,
        hold: () => {
            gate = deferred();
        },
        release: () => gate?.resolve(),
    };
}

describe("commit stamps: a stamp that changes while the disk read waits", () => {
    it("snapshot: the copy read under the old stamp is not served", async () => {
        const global = memento();
        const a = track(openWindow(global));
        await track(openWindow(global)).snapshots.getOrFetch(
            SNAPSHOT_KEY,
            async () => oldSnapshot(),
            { hash: HASH },
        );
        const store = heldView(global);
        const b = track(openWindow(store.view));
        store.hold();
        const read = b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), {
            hash: HASH,
        });
        await vi.waitFor(() => expect(store.held).toHaveBeenCalled());
        await rerunInWindow(a);
        store.release();
        expect(
            (await read).state,
            "a snapshot read from disk as another window re-ran the commit must not be served",
        ).toBe("success");
    });

    it("detail: the copy read under the old stamp is not served", async () => {
        const global = memento();
        const a = track(openWindow(global));
        await track(openWindow(global)).details.getOrFetch(
            DETAIL_KEY,
            async () => OLD_DETAIL,
            SERVE,
            { hash: HASH },
        );
        const store = heldView(global);
        const b = track(openWindow(store.view));
        store.hold();
        const read = b.details.getOrFetch(DETAIL_KEY, async () => NEW_DETAIL, SERVE, {
            hash: HASH,
        });
        await vi.waitFor(() => expect(store.held).toHaveBeenCalled());
        await rerunInWindow(a);
        store.release();
        expect(
            (await read).outcome,
            "a detail read from disk as another window re-ran the commit must not be served",
        ).toBe("success");
    });
});

describe("commit stamps: a read that spans another window's re-run", () => {
    it("snapshot: the caller gets a fresh answer, not the one read before the re-run", async () => {
        const global = memento();
        const a = track(openWindow(global));
        const b = track(openWindow(global));
        const gate = deferred();
        const fetchB = vi
            .fn<() => Promise<CommitChecksSnapshot>>()
            .mockImplementationOnce(async () => {
                await gate.promise;
                return oldSnapshot();
            })
            .mockResolvedValue(newSnapshot());

        const readB = b.snapshots.getOrFetch(SNAPSHOT_KEY, fetchB, { hash: HASH });
        await vi.waitFor(() => expect(fetchB).toHaveBeenCalledTimes(1));
        await rerunInWindow(a);
        gate.resolve();
        expect(
            (await readB).state,
            "B's snapshot read that spanned A's re-run must hand back a fresh answer",
        ).toBe("success");
        expect(fetchB, "the spanning snapshot read is fetched again").toHaveBeenCalledTimes(2);
    });

    it("detail: the caller gets a fresh answer, not the one read before the re-run", async () => {
        const global = memento();
        const a = track(openWindow(global));
        const b = track(openWindow(global));
        const gate = deferred();
        const fetchB = vi
            .fn<() => Promise<CommitCiDetailData>>()
            .mockImplementationOnce(async () => {
                await gate.promise;
                return OLD_DETAIL;
            })
            .mockResolvedValue(NEW_DETAIL);

        const readB = b.details.getOrFetch(DETAIL_KEY, fetchB, SERVE, { hash: HASH });
        await vi.waitFor(() => expect(fetchB).toHaveBeenCalledTimes(1));
        await rerunInWindow(a);
        gate.resolve();
        expect(
            (await readB).outcome,
            "B's detail read that spanned A's re-run must hand back a fresh answer",
        ).toBe("success");
        expect(fetchB, "the spanning detail read is fetched again").toHaveBeenCalledTimes(2);
    });
});

describe("commit stamps: a save that waits in the store's queue", () => {
    const OTHER_SNAPSHOT_KEY = `github:repo@${OTHER_HASH}:-`;
    const flush = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

    it("snapshot: a save queued before another window's re-run never replaces that window's newer copy", async () => {
        const global = memento();
        const a = track(openWindow(global));
        const store = heldView(global);
        const b = track(openWindow(store.view));
        store.hold();
        // B's save of another commit holds B's store queue, so the next save waits behind it.
        const other = b.snapshots.getOrFetch(
            OTHER_SNAPSHOT_KEY,
            async () => ({ ...oldSnapshot(), hash: OTHER_HASH }),
            { hash: OTHER_HASH },
        );
        await vi.waitFor(() => expect(store.held).toHaveBeenCalled());
        const fetchB = vi
            .fn<() => Promise<CommitChecksSnapshot>>()
            .mockResolvedValueOnce(oldSnapshot())
            .mockRejectedValue(new Error("offline"));
        const readB = b.snapshots
            .getOrFetch(SNAPSHOT_KEY, fetchB, { hash: HASH, force: true })
            .catch(() => undefined);
        await vi.waitFor(() => expect(fetchB).toHaveBeenCalledTimes(1));
        await flush();

        await rerunInWindow(a);
        await a.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), { hash: HASH });
        store.release();
        await Promise.all([other, readB]);

        const restarted = track(openWindow(global, a.workspace));
        expect(
            (await restarted.snapshots.getCached(SNAPSHOT_KEY))?.state,
            "the store must refuse B's snapshot save queued before A's re-run, keeping A's newer copy",
        ).toBe("success");
    });

    it("detail: a save queued before another window's re-run never replaces that window's newer copy", async () => {
        const global = memento();
        const a = track(openWindow(global));
        const store = heldView(global);
        const b = track(openWindow(store.view));
        store.hold();
        const other = b.details.getOrFetch(
            `${OTHER_SNAPSHOT_KEY}#detail`,
            async () => ({ ...OLD_DETAIL, hash: OTHER_HASH }),
            SERVE,
            { hash: OTHER_HASH },
        );
        await vi.waitFor(() => expect(store.held).toHaveBeenCalled());
        const fetchB = vi
            .fn<() => Promise<CommitCiDetailData>>()
            .mockResolvedValueOnce(OLD_DETAIL)
            .mockRejectedValue(new Error("offline"));
        const readB = b.details
            .getOrFetch(DETAIL_KEY, fetchB, SERVE, { hash: HASH, force: true })
            .catch(() => undefined);
        await vi.waitFor(() => expect(fetchB).toHaveBeenCalledTimes(1));
        await flush();

        await rerunInWindow(a);
        await a.details.getOrFetch(DETAIL_KEY, async () => NEW_DETAIL, SERVE, { hash: HASH });
        store.release();
        await Promise.all([other, readB]);

        const restarted = track(openWindow(global, a.workspace));
        expect(
            (await restarted.details.getCached(DETAIL_KEY, SERVE))?.outcome,
            "the store must refuse B's detail save queued before A's re-run, keeping A's newer copy",
        ).toBe("success");
    });
});

describe("commit stamps: the stamp write itself", () => {
    it("an action whose stamp cannot be written is not started", async () => {
        const global = memento();
        const write = global.update;
        global.update = vi.fn(async (key: string, value: unknown) => {
            if (key.startsWith(COMMIT_STAMP_KEY_PREFIX)) throw new Error("storage full");
            return write(key, value);
        });
        const a = track(openWindow(global));
        const outcome = await a.fences.begin(start()).then(
            () => "sent",
            (error: Error) => error.message,
        );
        expect(outcome, "the action waits for its stamp write and is not sent when it fails").toBe(
            "storage full",
        );
        expect(a.fences.isFenced(HASH), "the fence of an action never sent is removed").toBe(false);
    });

    it("a stamp that reached a window late is not deleted while that window's copy from before it is fresh", async () => {
        let now = 0;
        const global = delayedGlobal();
        const a = track(openWindow(global.window(), memento(), { now: () => now, stampLimit: 1 }));
        const b = track(openWindow(global.window(), memento(), { now: () => now }));
        await rerunInWindow(a);
        // B reads the commit two hours later, before A's stamp has reached it.
        now = 2 * HOUR_MS;
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => oldSnapshot(), { hash: HASH });
        global.landAll();

        // Past the store's max age since A's stamp, but under it since B's read.
        now = PERSISTED_MAX_AGE_MS + HOUR_MS;
        await a.fences.begin({ ...start(), hash: OTHER_HASH });
        global.landAll();
        const shown = await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), {
            hash: HASH,
        });
        expect(
            shown.state,
            "window B must not serve the copy it read before A's stamp reached it",
        ).toBe("success");
    });
});

describe("commit stamps: review round (#425)", () => {
    const flush = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

    it.each([
        ["after another window re-ran the commit is not posted", true],
        ["with the stamp unchanged is posted (control)", false],
    ])("a failed-job scan page that arrives %s", async (_label, rerun) => {
        const global = memento();
        const a = track(openWindow(global));
        const b = track(openWindow(global));
        const capped = (): CiDetailFetch => ({
            ...detail([run({ jobsCoverage: { reason: "pageBound", shown: 1000 } })]),
            scanCursors: [{ runId: "77", runAttempt: 1, runName: "ci", url: "page-2" }],
        });
        let deliver!: (page: CiFailedScanPage) => void;
        const page = new Promise<CiFailedScanPage>((done) => {
            deliver = done;
        });
        const posts: CommitCiDetail[] = [];
        const continueScan = vi.fn(() => page);
        await b.details.getOrFetch(
            DETAIL_KEY,
            async () => capped(),
            SERVE,
            { hash: HASH },
            undefined,
            {
                continueScan,
                isCurrent: () => true,
                onUpdate: (served) => posts.push(served),
            },
        );
        await flush();
        expect(continueScan, "setup: the scan asked for its next page").toHaveBeenCalledTimes(1);

        if (rerun) await rerunInWindow(a);
        deliver({ failed: [job({ id: "1900", name: "job 1900" })] });
        await flush();
        const posted = posts.flatMap((served) => served.runs.flatMap((each) => each.jobs));
        expect(
            posted.some((each) => each.id === "1900"),
            rerun
                ? "a scan page read for the old run must not be posted once another window re-ran the commit"
                : "with the stamp unchanged the same page is posted",
        ).toBe(!rerun);
    });

    it.each(["snapshot", "detail"] as const)(
        "%s: a fetch that ran longer than a stored copy may live is not kept, since its start stamp may have been deleted",
        async (kind) => {
            let now = 0;
            const global = memento();
            const a = track(openWindow(global, memento(), { now: () => now, stampLimit: 1 }));
            const b = track(openWindow(global, memento(), { now: () => now }));
            const gate = deferred();
            const stalled = async <T>(value: T): Promise<T> => {
                await gate.promise;
                return value;
            };
            const read =
                kind === "snapshot"
                    ? b.snapshots
                          .getOrFetch(
                              SNAPSHOT_KEY,
                              vi
                                  .fn<() => Promise<CommitChecksSnapshot>>()
                                  .mockImplementationOnce(() => stalled(oldSnapshot()))
                                  .mockResolvedValue(newSnapshot()),
                              { hash: HASH },
                          )
                          .then((shown) => shown.state)
                    : b.details
                          .getOrFetch(
                              DETAIL_KEY,
                              vi
                                  .fn<() => Promise<CommitCiDetailData>>()
                                  .mockImplementationOnce(() => stalled(OLD_DETAIL))
                                  .mockResolvedValue(NEW_DETAIL),
                              SERVE,
                              { hash: HASH },
                          )
                          .then((shown) => shown.outcome);
            await flush();
            await rerunInWindow(a);
            // Two days on, a second commit's action deletes the first commit's stamp.
            now = 2 * PERSISTED_MAX_AGE_MS + HOUR_MS;
            await a.fences.begin({ ...start(), hash: OTHER_HASH });
            expect(global.values.has(STAMP_KEY), "the cleanup deleted the stamp").toBe(false);
            gate.resolve();
            expect(
                await read,
                `B's ${kind} read that started before A's re-run must not be kept after its stamp was deleted`,
            ).toBe("success");
        },
    );

    it("an action that fails before it ran still stamps the commit again", async () => {
        const global = memento();
        const a = track(openWindow(global));
        const b = track(openWindow(global));
        await a.fences.begin(start());
        const fetchB = vi.fn(async () => oldSnapshot());
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, fetchB, { hash: HASH });
        await a.fences.fail(REPO, HASH, "77");
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, fetchB, { hash: HASH });
        expect(
            fetchB,
            "every fence end, a failed action's too, stamps the commit again, so B fetches again",
        ).toHaveBeenCalledTimes(2);
    });

    it("a malformed stamp record makes an entry saved with no stamp a miss", async () => {
        const global = memento();
        const w = track(openWindow(global));
        await w.snapshots.getOrFetch(SNAPSHOT_KEY, async () => oldSnapshot(), { hash: HASH });
        await w.details.getOrFetch(DETAIL_KEY, async () => OLD_DETAIL, SERVE, { hash: HASH });
        global.values.set(STAMP_KEY, "not a stamp record");
        expect(
            await w.snapshotStore.get(SNAPSHOT_KEY),
            "an unreadable stamp must not match a snapshot saved with no stamp",
        ).toBeUndefined();
        expect(
            await w.detailStore.get(DETAIL_KEY),
            "an unreadable stamp must not match a detail saved with no stamp",
        ).toBeUndefined();
    });
});
