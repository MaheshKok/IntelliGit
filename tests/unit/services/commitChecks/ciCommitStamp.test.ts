// Issue #425: a re-run or cancel in one VS Code window must stop an old CI result coming
// back in another window, or after a restart. Two windows are two sets of services sharing
// one globalState (where the caches live) and one stamp folder, each with its own
// workspaceState (where its fences live).

import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
    CiJob,
    CiRun,
    CommitChecksSnapshot,
    CommitCiDetail,
    CommitCiDetailData,
} from "../../../../src/types";
import type { GitOps } from "../../../../src/git/operations";
import type {
    CiDetailFetch,
    CiFailedScanPage,
    CommitChecksProvider,
} from "../../../../src/services/commitChecks/types";
import { CiGenerations } from "../../../../src/services/commitChecks/ciGenerations";
import { CommitChecksCoordinator } from "../../../../src/services/commitChecks/coordinator";
import type { RequiredChecks } from "../../../../src/services/commitChecks/requiredChecks";
import {
    CiActionFenceStore,
    PERSISTED_MAX_AGE_MS,
    type CiActionFenceStart,
} from "../../../../src/services/commitChecks/ciActionFence";
import {
    CommitStampFiles,
    type CommitStampFileSystem,
} from "../../../../src/services/commitChecks/commitStampFiles";
import {
    CommitChecksPersistentCache,
    type CommitChecksPersistentState,
} from "../../../../src/services/commitChecks/persistentCache";
import { CiDetailPersistentCache } from "../../../../src/services/commitChecks/detailPersistentCache";
import { CommitCiDetailService } from "../../../../src/services/commitChecks/detailService";
import { CommitChecksService } from "../../../../src/services/commitChecks/service";
import { NO_CI_CAPABILITIES } from "../../../../src/shared/ci/capabilities";
import { removeScratchDirectories } from "../../../helpers/scratchDirectories";

// The coordinator's messages go through VS Code's l10n.
vi.mock("vscode", () => ({
    l10n: { t: (message: string) => message },
}));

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

/** The real file system, for tests that hold or fail one of its calls. */
const nodeFileSystem: CommitStampFileSystem = {
    exists: (path) => existsSync(path),
    readText: (path) => readFileSync(path, "utf8"),
    mkdir: async (path) => {
        await mkdir(path, { recursive: true });
    },
    create: (path, text) => writeFile(path, text, { flag: "wx" }),
    rename: (from, to) => rename(from, to),
    remove: (path) => rm(path, { force: true }),
    list: (path) => readdir(path),
    modifiedAt: async (path) => (await stat(path)).mtimeMs,
};

/** The extension's global storage folder, shared by every window of one test. */
let folder: string;
const stampWork = new Set<Promise<void>>();

/** Stamp files whose writes and cleanups a test can wait for. */
class TrackedStampFiles extends CommitStampFiles {
    override write(...args: Parameters<CommitStampFiles["write"]>): Promise<void> {
        return tracked(super.write(...args));
    }

    override update(...args: Parameters<CommitStampFiles["update"]>): Promise<void> {
        return tracked(super.update(...args));
    }

    override cleanup(...args: Parameters<CommitStampFiles["cleanup"]>): Promise<void> {
        return tracked(super.cleanup(...args));
    }
}

function tracked(work: Promise<void>): Promise<void> {
    stampWork.add(work);
    const done = (): void => {
        stampWork.delete(work);
    };
    work.then(done, done);
    return work;
}

/**
 * Waits until every stamp write and cleanup any window started has reached the disk. A
 * fence's end stamps the commit without waiting for the file, so a test waits here before
 * it restarts a window or counts on another window reading that stamp.
 */
async function stampsSettled(): Promise<void> {
    do {
        await Promise.allSettled([...stampWork]);
        // A write's cleanup starts a few microtasks after the write settles.
        await new Promise((done) => setTimeout(done, 0));
    } while (stampWork.size > 0);
}

/** A fence store's stamp options: the test's stamp folder, kept as long as the extension keeps it. */
function stampOptions(now: () => number = Date.now, fileSystem?: CommitStampFileSystem) {
    return {
        stamps: new TrackedStampFiles(folder, { now, fileSystem }),
        stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
    };
}

function stampFile(hash = HASH): string {
    return join(folder, `${hash}.json`);
}

/**
 * A real file system that, once armed, holds its next rename into or delete of the commit's
 * stamp file until `release`, so a test picks the order two windows' writes reach the disk in.
 */
function holdNextStampWrite() {
    let armed = false;
    let held: (() => Promise<void>) | undefined;
    let lockRefusals = 0;
    const hold = (path: string, operation: () => Promise<void>): Promise<void> => {
        if (!armed || basename(path) !== `${HASH}.json`) return operation();
        armed = false;
        return new Promise((resolve, reject) => {
            held = () => operation().then(resolve, reject);
        });
    };
    const fileSystem: CommitStampFileSystem = {
        ...nodeFileSystem,
        create: async (path, text) => {
            try {
                await nodeFileSystem.create(path, text);
            } catch (error) {
                if (basename(path) === `${HASH}.lock`) lockRefusals += 1;
                throw error;
            }
        },
        rename: (from, to) => hold(to, () => nodeFileSystem.rename(from, to)),
        remove: (path) => hold(path, () => nodeFileSystem.remove(path)),
    };
    const holder = {
        fileSystem,
        arm: () => {
            armed = true;
        },
        holding: () => held !== undefined,
        /** True once this window has found the commit's lock taken. */
        lockRefused: () => lockRefusals > 0,
        async release() {
            armed = false;
            const write = held;
            held = undefined;
            await write?.();
        },
    };
    holders.push(holder);
    return holder;
}

// Released after each test, so a test that fails while a write is held cannot leave it held.
const holders: { release(): Promise<void> }[] = [];

/** One VS Code window: its own workspaceState and fences, the shared globalState and stamp folder. */
function openWindow(
    global: Memento,
    workspace: Memento = memento(),
    {
        now = Date.now,
        stampLimit,
        fileSystem,
    }: { now?: () => number; stampLimit?: number; fileSystem?: CommitStampFileSystem } = {},
) {
    const fences = new CiActionFenceStore(workspace, {
        ...stampOptions(now, fileSystem),
        now,
        stampLimit,
    });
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
async function rerunElsewhere(): Promise<void> {
    const fences = new CiActionFenceStore(memento(), stampOptions());
    await fences.begin(start());
    await fences.resolve(REPO, HASH, RERUN_STARTED);
    fences.dispose();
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

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "intelligit-stamps-"));
});

afterEach(async () => {
    for (const window of windows.splice(0)) window.fences.dispose();
    for (const holder of holders.splice(0)) await holder.release();
    // A stamp write still in flight would create the folder again.
    await stampsSettled();
    await removeScratchDirectories(folder);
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

        await stampsSettled();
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

        await stampsSettled();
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

        await stampsSettled();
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
        // B's read finishes once A's end stamp is on disk.
        await stampsSettled();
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

        await stampsSettled();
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
        // The re-run's end lands before the clock jumps, as it would within milliseconds.
        await stampsSettled();

        now += HOUR_MS;
        // A second commit's action passes the limit, which runs the cleanup.
        await a.fences.begin({ ...start(), hash: OTHER_HASH });
        await stampsSettled();
        expect(existsSync(stampFile()), "a stamp an hour old is kept even past the limit").toBe(
            true,
        );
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
        // The re-run's end has landed before the clock jumps two days: this case is about the
        // cleanup of that expired stamp, not about a write the jump would put past its deadline.
        await stampsSettled();

        now += 2 * PERSISTED_MAX_AGE_MS + 1;
        await a.fences.begin({ ...start(), hash: OTHER_HASH });
        await stampsSettled();
        expect(
            existsSync(stampFile()),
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
        // Sorted: the file system lists a folder in no set order.
        const stamps = (): string[] =>
            readdirSync(folder)
                .filter((name) => name.endsWith(".json"))
                .sort();
        await a.fences.begin(start());

        now += 10 * PERSISTED_MAX_AGE_MS;
        await a.fences.begin({ ...start(), hash: OTHER_HASH });
        await stampsSettled();
        expect(stamps(), "up to the limit, no stamp is deleted, however old").toEqual([
            `${HASH}.json`,
            `${OTHER_HASH}.json`,
        ]);
        await a.fences.begin({ ...start(), hash: "0a0a0a0" });
        await stampsSettled();
        expect(
            stamps(),
            "past the limit, only the stamps older than twice the store's max age are deleted",
        ).toEqual(["0a0a0a0.json", `${OTHER_HASH}.json`]);
    });
});

// A window on 0.43.50 or older cleans up without the commit's lock: to it the lock file is
// always free (a create succeeds without writing; the release finds it already gone).
function withoutCommitLock(fileSystem: CommitStampFileSystem): CommitStampFileSystem {
    const isLock = (path: string) => basename(path) === `${HASH}.lock`;
    return {
        ...fileSystem,
        create: async (path, text) => {
            if (!isLock(path)) await fileSystem.create(path, text);
        },
        rename: async (from, to) => {
            if (isLock(from)) throw Object.assign(new Error("gone"), { code: "ENOENT" });
            await fileSystem.rename(from, to);
        },
    };
}

describe("commit stamps across windows: writes landing in either order", () => {
    it.each([
        ["the cleanup's delete lands first", true],
        ["the new token lands first", false],
    ])(
        "an older window A's cleanup deletes the old stamp while B stamps the commit again (%s): no window serves the old copy",
        async (_label, deleteFirst) => {
            let now = 0;
            const global = memento();
            const diskA = holdNextStampWrite();
            const diskB = holdNextStampWrite();
            const a = track(
                openWindow(global, memento(), {
                    now: () => now,
                    stampLimit: 1,
                    fileSystem: withoutCommitLock(diskA.fileSystem),
                }),
            );
            const b = track(
                openWindow(global, memento(), { now: () => now, fileSystem: diskB.fileSystem }),
            );
            const c = track(openWindow(global, memento(), { now: () => now }));
            await rerunInWindow(a);
            await stampsSettled();
            // C reads the commit under the old stamp shortly before the stamp passes the cleanup age.
            now = 2 * PERSISTED_MAX_AGE_MS - HOUR_MS;
            await c.snapshots.getOrFetch(SNAPSHOT_KEY, async () => oldSnapshot(), { hash: HASH });

            now = 2 * PERSISTED_MAX_AGE_MS + HOUR_MS;
            diskA.arm();
            diskB.arm();
            const begun = Promise.all([
                a.fences.begin({ ...start(), hash: OTHER_HASH }),
                b.fences.begin({ ...start(), ...OTHER_TARGET }),
            ]);
            // Held after the cleanup read the old stamp, so either order can happen.
            await vi.waitFor(() =>
                expect(
                    [diskA.holding(), diskB.holding()],
                    "the cleanup's delete and the new token are both in flight",
                ).toEqual([true, true]),
            );
            const [first, second] = deleteFirst ? [diskA, diskB] : [diskB, diskA];
            await first.release();
            await second.release();
            await begun;
            await stampsSettled();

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
            const restarted = track(openWindow(global));
            expect(
                (await restarted.snapshots.getCached(SNAPSHOT_KEY))?.state,
                "after a restart the copy read before B's action is not read back",
            ).not.toBe("failure");
        },
    );

    it.each([
        ["the cleanup's delete lands first", true],
        ["the new token lands first", false],
    ])(
        "A's cleanup and B's new stamp both take the commit's lock (%s): no window serves the old copy",
        async (_label, deleteFirst) => {
            let now = 0;
            const global = memento();
            const diskA = holdNextStampWrite();
            const diskB = holdNextStampWrite();
            const a = track(
                openWindow(global, memento(), {
                    now: () => now,
                    stampLimit: 1,
                    fileSystem: diskA.fileSystem,
                }),
            );
            const b = track(
                openWindow(global, memento(), { now: () => now, fileSystem: diskB.fileSystem }),
            );
            const c = track(openWindow(global, memento(), { now: () => now }));
            await rerunInWindow(a);
            await stampsSettled();
            // C reads the commit under the old stamp shortly before the stamp passes the cleanup age.
            now = 2 * PERSISTED_MAX_AGE_MS - HOUR_MS;
            await c.snapshots.getOrFetch(SNAPSHOT_KEY, async () => oldSnapshot(), { hash: HASH });

            now = 2 * PERSISTED_MAX_AGE_MS + HOUR_MS;
            diskA.arm();
            diskB.arm();
            const cleanup = () => a.fences.begin({ ...start(), hash: OTHER_HASH });
            const stamp = () => b.fences.begin({ ...start(), ...OTHER_TARGET });
            // Both hold the commit's lock (#502), so the second waits on the first's lock:
            // A's cleanup at the delete, B's stamp at the rename onto the stamp file.
            const [first, firstWork, second, secondWork] = deleteFirst
                ? ([diskA, cleanup, diskB, stamp] as const)
                : ([diskB, stamp, diskA, cleanup] as const);
            const firstBegun = firstWork();
            await vi.waitFor(() =>
                expect(first.holding(), "the first write is in flight").toBe(true),
            );
            const secondBegun = secondWork();
            await vi.waitFor(() =>
                expect(second.lockRefused(), "the second finds the commit's lock taken").toBe(true),
            );
            await first.release();
            if (deleteFirst)
                await vi.waitFor(() =>
                    expect(diskB.holding(), "B's new token follows the delete").toBe(true),
                );
            await second.release();
            await Promise.all([firstBegun, secondBegun]);
            await stampsSettled();
            expect(existsSync(stampFile()), "B's new stamp is still on disk").toBe(true);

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
            const restarted = track(openWindow(global));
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
            const global = memento();
            const diskA = holdNextStampWrite();
            const diskB = holdNextStampWrite();
            const a = track(openWindow(global, memento(), { fileSystem: diskA.fileSystem }));
            const b = track(openWindow(global, memento(), { fileSystem: diskB.fileSystem }));
            const c = track(openWindow(global));
            await c.snapshots.getOrFetch(SNAPSHOT_KEY, async () => oldSnapshot(), { hash: HASH });

            diskA.arm();
            diskB.arm();
            // The first window's stamp is held on its way to the disk; the second waits on the
            // commit's lock until it lands, then writes its own.
            const [first, second] = aFirst ? [diskA, diskB] : [diskB, diskA];
            const beginA = () => a.fences.begin(start());
            const beginB = () => b.fences.begin({ ...start(), ...OTHER_TARGET });
            const firstBegun = aFirst ? beginA() : beginB();
            await vi.waitFor(() =>
                expect(first.holding(), "the first stamp is in flight").toBe(true),
            );
            const secondBegun = aFirst ? beginB() : beginA();
            await vi.waitFor(() =>
                expect(second.lockRefused(), "the second window found the commit locked").toBe(
                    true,
                ),
            );
            await first.release();
            await vi.waitFor(() =>
                expect(second.holding(), "the second stamp is in flight").toBe(true),
            );
            await second.release();
            const begun = Promise.all([firstBegun, secondBegun]);
            await begun;

            const shown = await c.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), {
                hash: HASH,
            });
            expect(shown.state, "window C must not serve its copy from before either action").toBe(
                "success",
            );
            await stampsSettled();
            const restarted = track(openWindow(global));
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

        await rerunElsewhere();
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
 * writes wait until `release()`; other windows' writes never wait.
 */
function heldView(global: Memento) {
    const view = memento(global.values);
    const write = view.update;
    const held = vi.fn();
    let gate: ReturnType<typeof deferred> | undefined;
    view.update = vi.fn(async (key: string, value: unknown) => {
        await write(key, value);
        if (gate) {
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

    it("Codex #9: a coordinator reply whose merge-rule read spans the re-run is read again (#490)", async () => {
        const global = memento();
        const a = track(openWindow(global));
        const b = track(openWindow(global));
        const rule = deferred();
        const getDetail = vi
            .fn<() => Promise<CommitCiDetailData>>()
            .mockResolvedValueOnce(OLD_DETAIL)
            .mockResolvedValue(NEW_DETAIL);
        const provider: CommitChecksProvider = {
            id: "github",
            capabilities: { ...NO_CI_CAPABILITIES, requiredChecks: true },
            match: () => ({ host: "github.com", owner: "o", repo: "r" }),
            keyFor: () => "github:github.com:o/r",
            getChecks: vi.fn(),
            getDetail,
            getRequiredChecks: vi.fn(async (): Promise<RequiredChecks> => {
                await rule.promise;
                return { status: "known", names: ["test"] };
            }),
        };
        const gitOps = {
            getRemotes: vi.fn(async () => ["origin"]),
            getRemoteUrl: vi.fn(async () => "https://github.com/o/r.git"),
            readDefaultBranch: vi.fn(async () => ({ name: "main" })),
        } as unknown as GitOps;
        const generations = new CiGenerations();
        const coordinator = new CommitChecksCoordinator(
            gitOps,
            [provider],
            {},
            {
                detailService: b.details,
                generations,
            },
        );
        // The detail read finishes before the re-run; only the merge-rule read spans it.
        const detailRead = deferred();
        const read = b.details.getOrFetch.bind(b.details);
        vi.spyOn(b.details, "getOrFetch").mockImplementation(async (...args) => {
            const served = await read(...args);
            detailRead.resolve();
            return served;
        });

        const reply = coordinator.getDetail(HASH, {}, generations.capture(REPO));
        await detailRead.promise;
        await rerunInWindow(a);
        await stampsSettled();
        rule.resolve();
        expect(
            (await reply)?.outcome,
            "a reply whose merge-rule read spanned another window's re-run must not carry the detail read before it",
        ).toBe("success");
        expect(getDetail, "the detail is fetched again after the re-run").toHaveBeenCalledTimes(2);
    });

    it("Codex #9: a re-read spanned by a second re-run is sent once, marked possibly old, and never stored marked (#490)", async () => {
        const global = memento();
        const a = track(openWindow(global));
        const b = track(openWindow(global));
        const firstRule = deferred();
        const secondRule = deferred();
        const getDetail = vi
            .fn<() => Promise<CommitCiDetailData>>()
            .mockResolvedValueOnce(OLD_DETAIL)
            .mockResolvedValue(NEW_DETAIL);
        const getRequiredChecks = vi
            .fn<() => Promise<RequiredChecks>>()
            // A failed rule read is not cached, so the re-read reads the rule again.
            .mockImplementationOnce(async () => {
                await firstRule.promise;
                throw new Error("rule read failed");
            })
            .mockImplementationOnce(async () => {
                await secondRule.promise;
                return { status: "known", names: ["test"] };
            })
            .mockResolvedValue({ status: "known", names: ["test"] });
        const provider: CommitChecksProvider = {
            id: "github",
            capabilities: { ...NO_CI_CAPABILITIES, requiredChecks: true },
            match: () => ({ host: "github.com", owner: "o", repo: "r" }),
            keyFor: () => "github:github.com:o/r",
            getChecks: vi.fn(),
            getDetail,
            getRequiredChecks,
        };
        const gitOps = {
            getRemotes: vi.fn(async () => ["origin"]),
            getRemoteUrl: vi.fn(async () => "https://github.com/o/r.git"),
            readDefaultBranch: vi.fn(async () => ({ name: "main" })),
        } as unknown as GitOps;
        const generations = new CiGenerations();
        const coordinator = new CommitChecksCoordinator(
            gitOps,
            [provider],
            {},
            { detailService: b.details, generations },
        );
        let reads = 0;
        const read = b.details.getOrFetch.bind(b.details);
        vi.spyOn(b.details, "getOrFetch").mockImplementation(async (...args) => {
            const served = await read(...args);
            reads += 1;
            return served;
        });
        const stored = (): string => JSON.stringify([...global.values.values()]);

        const reply = coordinator.getDetail(HASH, {}, generations.capture(REPO));
        await vi.waitFor(() => expect(reads).toBe(1));
        await rerunInWindow(a);
        await stampsSettled();
        firstRule.resolve();
        // The re-read's detail is current when read, so it is saved; its rule read then spans
        // a second re-run.
        await vi.waitFor(() => expect(reads).toBe(2));
        await vi.waitFor(() =>
            expect(stored(), "setup: the re-read's detail was saved").toContain('"success"'),
        );
        await rerunInWindow(a);
        await stampsSettled();
        secondRule.resolve();

        const sent = await reply;
        expect(
            getDetail,
            "a re-read spanned again is not read a third time: at most one extra read",
        ).toHaveBeenCalledTimes(2);
        expect(sent?.outcome, "the reply is the re-read's detail").toBe("success");
        expect(
            sent,
            "a re-read that a second re-run outdated is sent marked possibly old",
        ).toMatchObject({ mayBeOld: true });
        expect(stored(), "the possibly-old mark never reaches a store").not.toContain("mayBeOld");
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

        await stampsSettled();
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

        await stampsSettled();
        const restarted = track(openWindow(global, a.workspace));
        expect(
            (await restarted.details.getCached(DETAIL_KEY, SERVE))?.outcome,
            "the store must refuse B's detail save queued before A's re-run, keeping A's newer copy",
        ).toBe("success");
    });
});

describe("commit stamps: the stamp write itself", () => {
    it("an action whose stamp cannot be written is not started", async () => {
        // EIO, not a busy-handle code: those are retried for two seconds first.
        const fileSystem: CommitStampFileSystem = {
            ...nodeFileSystem,
            create: async () => {
                throw Object.assign(new Error("storage full"), { code: "EIO" });
            },
        };
        const a = track(openWindow(memento(), memento(), { fileSystem }));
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
        const global = memento();
        const disk = holdNextStampWrite();
        const a = track(
            openWindow(global, memento(), {
                now: () => now,
                stampLimit: 1,
                fileSystem: disk.fileSystem,
            }),
        );
        const b = track(openWindow(global, memento(), { now: () => now }));
        disk.arm();
        const begun = a.fences.begin(start());
        await vi.waitFor(() => expect(disk.holding(), "A's stamp write is in flight").toBe(true));
        // B reads the commit two hours later, before A's stamp has reached the disk.
        now = 2 * HOUR_MS;
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => oldSnapshot(), { hash: HASH });
        await disk.release();
        await begun;

        // Past the store's max age since A's stamp was dated, but under it since B's read.
        now = PERSISTED_MAX_AGE_MS + HOUR_MS;
        await a.fences.begin({ ...start(), hash: OTHER_HASH });
        await stampsSettled();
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
            // The re-run's end has landed before the clock jumps: a write the jump puts past its
            // deadline gives up, and the cleanup skips the stamp it still holds the lock of.
            await stampsSettled();
            // Two days on, a second commit's action deletes the first commit's stamp.
            now = 2 * PERSISTED_MAX_AGE_MS + HOUR_MS;
            await a.fences.begin({ ...start(), hash: OTHER_HASH });
            await stampsSettled();
            expect(existsSync(stampFile()), "the cleanup deleted the stamp").toBe(false);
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
        await stampsSettled();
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
        writeFileSync(stampFile(), JSON.stringify("not a stamp record"));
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
