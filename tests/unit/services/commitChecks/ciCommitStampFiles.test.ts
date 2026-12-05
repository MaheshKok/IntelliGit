// Issue #425's follow-up: commit stamps in files, the held state a re-run or cancel begins with,
// and the review points left from #486. Windows here share one stamp folder (the extension's
// global storage folder) and one globalState map for the stores' own payloads.

import {
    existsSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommitChecksSnapshot, CommitCiDetailData } from "../../../../src/types";
import {
    ACTION_FENCE_NOT_SEEN_MS,
    COMMIT_STAMP_KEY_PREFIX,
    CiActionFenceStore,
    PERSISTED_MAX_AGE_MS,
    isHeldStamp,
    stampKeepAge,
    type CiActionFenceStart,
} from "../../../../src/services/commitChecks/ciActionFence";
import {
    CommitStampFiles,
    STAMP_LOCK_STALE_MS,
    STAMP_TEMP_STALE_MS,
    STAMP_WRITE_DEADLINE_MS,
    type CommitStampFileSystem,
} from "../../../../src/services/commitChecks/commitStampFiles";
import { CommitChecksPersistentCache } from "../../../../src/services/commitChecks/persistentCache";
import { CiDetailPersistentCache } from "../../../../src/services/commitChecks/detailPersistentCache";
import { CommitCiDetailService } from "../../../../src/services/commitChecks/detailService";
import { CommitChecksService } from "../../../../src/services/commitChecks/service";
import { NO_CI_CAPABILITIES } from "../../../../src/shared/ci/capabilities";
import { removeScratchDirectories } from "../../../helpers/scratchDirectories";

const HASH = "abc1234";
const REPO = "/repo";
const SNAPSHOT_KEY = `github:repo@${HASH}:-`;
const DETAIL_KEY = `${SNAPSHOT_KEY}#detail`;
const SERVE = { repoKey: REPO, capabilities: NO_CI_CAPABILITIES };
const HOUR_MS = 60 * 60 * 1000;
const TTL_MS = 30_000;

interface Memento {
    values: Map<string, unknown>;
    get<T>(key: string): T | undefined;
    keys(): readonly string[];
    update(key: string, value: unknown): Promise<void>;
}

function memento(values = new Map<string, unknown>()): Memento {
    return {
        values,
        get: <T>(key: string) => values.get(key) as T | undefined,
        keys: () => [...values.keys()],
        update: async (key, value) => {
            if (value === undefined) values.delete(key);
            else values.set(key, value);
        },
    };
}

function snapshot(state: "failure" | "success" | "pending"): CommitChecksSnapshot {
    const item = state === "pending" ? "pending" : state;
    return {
        hash: HASH,
        state,
        summary: state,
        items: [{ name: "test", description: "", state: item, source: "check-run" }],
    } as CommitChecksSnapshot;
}

function detail(outcome: "failure" | "success" | "pending"): CommitCiDetailData {
    const state = outcome === "pending" ? "running" : outcome;
    return {
        hash: HASH,
        provider: "github",
        complete: outcome !== "pending",
        outcome,
        runs: [
            {
                id: "77",
                name: "ci",
                state,
                attempt: 1,
                jobs: [
                    {
                        id: "100",
                        logicalId: "pipe\0test",
                        name: "test",
                        checkName: "test",
                        state,
                        steps: [],
                    },
                ],
                jobsCoverage: "full",
            },
        ],
        runsCoverage: "full",
        otherChecks: [],
        otherChecksCoverage: "full",
    };
}

function start(overrides: Partial<CiActionFenceStart> = {}): CiActionFenceStart {
    return {
        repoKey: REPO,
        hash: HASH,
        provider: "github",
        action: "rerunFailed",
        targetId: "77",
        runId: "77",
        before: { attempt: 1, state: "failure" },
        evidence: "runAttempt",
        ...overrides,
    };
}

const folders: string[] = [];
const stores: CiActionFenceStore[] = [];

function stampFolder(): string {
    const folder = mkdtempSync(join(tmpdir(), "intelligit-stamps-"));
    folders.push(folder);
    return folder;
}

function fenceStore(
    folder: string,
    options: {
        now?: () => number;
        keepMs?: () => number;
        stampLimit?: number;
        legacy?: Memento;
    } = {},
): CiActionFenceStore {
    const store = new CiActionFenceStore(memento(), {
        now: options.now,
        stamps: new CommitStampFiles(folder, { now: options.now }),
        stampKeepMs: options.keepMs ?? (() => 2 * PERSISTED_MAX_AGE_MS),
        stampLimit: options.stampLimit,
        legacyState: options.legacy,
    });
    stores.push(store);
    return store;
}

/** One window: its own fences, the shared stamp folder and globalState. */
function openWindow(folder: string, global: Memento, now: () => number = Date.now) {
    const fences = fenceStore(folder, { now });
    const snapshotStore = new CommitChecksPersistentCache(global, { fence: fences, now });
    const detailStore = new CiDetailPersistentCache(global, { fence: fences, now });
    return {
        fences,
        snapshotStore,
        detailStore,
        snapshots: new CommitChecksService({
            persistentCache: snapshotStore,
            fences,
            now,
            ttlMs: TTL_MS,
        }),
        details: new CommitCiDetailService({
            persistentCache: detailStore,
            fences,
            now,
            ttlMs: TTL_MS,
        }),
    };
}

/** A fence store's own folder view: what a window reads. */
function stampIn(folder: string, hash = HASH): string | undefined {
    const store = fenceStore(folder);
    return store.stampOf(hash);
}

afterEach(async () => {
    vi.restoreAllMocks();
    for (const store of stores.splice(0)) store.dispose();
    await removeScratchDirectories(...folders.splice(0));
});

describe("review point: an incomplete answer's delete checks the stamp and generation", () => {
    function fenceView(current: () => string | undefined) {
        return { isFenced: () => false, stampOf: () => current() };
    }

    it("snapshot store: a late incomplete answer from before a re-run does not delete the newer entry", async () => {
        const store = new CommitChecksPersistentCache(memento(), {
            fence: fenceView(() => "after"),
        });
        const generation = store.generation();
        await store.set(SNAPSHOT_KEY, snapshot("success"), undefined, {
            generation,
            stamp: "after",
        });
        await store.set(SNAPSHOT_KEY, snapshot("pending"), undefined, {
            generation,
            stamp: "before",
        });
        expect(
            (await store.get(SNAPSHOT_KEY))?.state,
            "an incomplete answer fetched before the re-run must not delete the entry saved after it",
        ).toBe("success");
    });

    it("snapshot store: a late incomplete answer from before a clear does not delete the newer entry", async () => {
        const store = new CommitChecksPersistentCache(memento(), { fence: fenceView(() => "s") });
        await store.set(SNAPSHOT_KEY, snapshot("success"), undefined, {
            generation: store.generation(),
            stamp: "s",
        });
        await store.set(SNAPSHOT_KEY, snapshot("pending"), undefined, {
            generation: "before the clear",
            stamp: "s",
        });
        expect(
            (await store.get(SNAPSHOT_KEY))?.state,
            "an incomplete answer fetched before a clear must not delete the entry saved after it",
        ).toBe("success");
    });

    it("detail store: a late incomplete answer from before a re-run does not delete the newer entry", async () => {
        const store = new CiDetailPersistentCache(memento(), { fence: fenceView(() => "after") });
        const generation = store.generation();
        await store.set(DETAIL_KEY, detail("success"), undefined, { generation, stamp: "after" });
        await store.set(DETAIL_KEY, detail("pending"), undefined, { generation, stamp: "before" });
        expect(
            (await store.get(DETAIL_KEY))?.outcome,
            "an incomplete answer fetched before the re-run must not delete the entry saved after it",
        ).toBe("success");
    });

    it("detail store: a late incomplete answer from before a clear does not delete the newer entry", async () => {
        const store = new CiDetailPersistentCache(memento(), { fence: fenceView(() => "s") });
        await store.set(DETAIL_KEY, detail("success"), undefined, {
            generation: store.generation(),
            stamp: "s",
        });
        await store.set(DETAIL_KEY, detail("pending"), undefined, {
            generation: "before the clear",
            stamp: "s",
        });
        expect(
            (await store.get(DETAIL_KEY))?.outcome,
            "an incomplete answer fetched before a clear must not delete the entry saved after it",
        ).toBe("success");
    });

    it("detail store: a session-only answer from before a re-run does not delete the newer entry", async () => {
        const store = new CiDetailPersistentCache(memento(), { fence: fenceView(() => "after") });
        const generation = store.generation();
        await store.set(DETAIL_KEY, detail("success"), undefined, { generation, stamp: "after" });
        await store.delete(DETAIL_KEY, undefined, { generation, stamp: "before" });
        expect(
            (await store.get(DETAIL_KEY))?.outcome,
            "a session-only answer fetched before a re-run must not delete the entry saved after it",
        ).toBe("success");
    });

    it("detail service: a session-only answer's delete carries the fetch's generation and stamp", async () => {
        const folder = stampFolder();
        // A known plain stamp, so the delete must carry exactly what the fetch saw.
        await new CommitStampFiles(folder).write(HASH, { token: "seen", at: Date.now() });
        const fences = fenceStore(folder);
        const store = new CiDetailPersistentCache(memento(), { fence: fences });
        const remove = vi.spyOn(store, "delete");
        const service = new CommitCiDetailService({ persistentCache: store, fences });
        await service.getOrFetch(
            DETAIL_KEY,
            async () => ({ ...detail("success"), sessionOnly: true as const }),
            SERVE,
            { hash: HASH },
        );
        expect(remove, "the delete is checked like a save").toHaveBeenCalledWith(
            DETAIL_KEY,
            undefined,
            expect.objectContaining({ generation: store.generation(), stamp: "seen" }),
        );
    });

    it("a current incomplete answer still deletes the entry it supersedes", async () => {
        const store = new CommitChecksPersistentCache(memento(), { fence: fenceView(() => "s") });
        const generation = store.generation();
        await store.set(SNAPSHOT_KEY, snapshot("success"), undefined, { generation, stamp: "s" });
        await store.set(SNAPSHOT_KEY, snapshot("pending"), undefined, { generation, stamp: "s" });
        expect(await store.get(SNAPSHOT_KEY), "a re-run of a settled commit removes it").toBe(
            undefined,
        );
    });
});

describe("review point: a synchronous throw from the stamp write", () => {
    it("goes through begin()'s rollback: no fence is left behind", async () => {
        const folder = stampFolder();
        const workspace = memento();
        const files = new CommitStampFiles(folder);
        vi.spyOn(files, "update").mockImplementation(() => {
            throw new Error("disk gone");
        });
        const fences = new CiActionFenceStore(workspace, {
            stamps: files,
            stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
        });
        stores.push(fences);
        await expect(fences.begin(start()), "the action must not be sent").rejects.toThrow(
            "disk gone",
        );
        expect(fences.isFenced(HASH), "the fence is rolled back in memory").toBe(false);
        expect(workspace.keys().length, "the fence is rolled back in storage").toBe(0);
    });

    it("a throw at the stamp call itself is rolled back too", async () => {
        const workspace = memento();
        const fences = new CiActionFenceStore(workspace, {
            stamps: new CommitStampFiles(stampFolder()),
            stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
        });
        stores.push(fences);
        // Thrown before any promise exists, so only begin()'s own try can catch it.
        vi.spyOn(
            fences as unknown as { renewStamp: () => Promise<void> },
            "renewStamp",
        ).mockImplementation(() => {
            throw new Error("disk gone");
        });
        await expect(fences.begin(start()), "the action must not be sent").rejects.toThrow(
            "disk gone",
        );
        expect(fences.isFenced(HASH), "a sync throw is rolled back in memory").toBe(false);
        await vi.waitFor(() =>
            expect(workspace.keys().length, "a sync throw is rolled back in storage").toBe(0),
        );
    });

    it("a fence write that fails after the stamp landed releases this begin's hold", async () => {
        const folder = stampFolder();
        const workspace = memento();
        const update = workspace.update;
        let refuse = true;
        workspace.update = async (key, value) => {
            if (refuse) {
                refuse = false;
                throw new Error("workspace full");
            }
            await update(key, value);
        };
        const fences = new CiActionFenceStore(workspace, {
            stamps: new CommitStampFiles(folder),
            stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
        });
        stores.push(fences);
        await expect(fences.begin(start()), "the action must not be sent").rejects.toThrow(
            "workspace full",
        );
        await vi.waitFor(() => {
            const stamp = stampIn(folder);
            expect(stamp, "the begin's stamp landed").toBeDefined();
            expect(
                isHeldStamp(stamp),
                "an action that was never sent must not keep other windows held",
            ).toBe(false);
        });
    });
});

describe("review point: the stamp cleanup age comes from the stores' max age", () => {
    it("deletes a stamp past the given keep age and keeps a younger one", async () => {
        const folder = stampFolder();
        const now = Date.now();
        const files = new CommitStampFiles(folder);
        await files.write("aaaa111", { token: "old", at: now - 3 * HOUR_MS });
        await files.write("bbbb222", { token: "young", at: now - HOUR_MS });
        // Stores whose max age is one hour keep stamps for two.
        const fences = fenceStore(folder, { keepMs: () => 2 * HOUR_MS, stampLimit: 1 });
        await fences.begin(start());
        await vi.waitFor(() =>
            expect(
                existsSync(join(folder, "aaaa111.json")),
                "a stamp older than twice the stores' max age is deleted",
            ).toBe(false),
        );
        expect(existsSync(join(folder, "bbbb222.json")), "a stamp younger than that is kept").toBe(
            true,
        );
    });

    it("the keep age follows the stores' own max age, not a fixed one (#490)", async () => {
        const folder = stampFolder();
        const now = Date.now();
        const files = new CommitStampFiles(folder);
        await files.write("aaaa111", { token: "old", at: now - 150 * HOUR_MS });
        await files.write("bbbb222", { token: "young", at: now - 100 * HOUR_MS });
        // A snapshot store keeping results 72 h and a detail store keeping them 24 h: 144 h.
        const global = memento();
        const longest = new CommitChecksPersistentCache(global, { maxAgeMs: 72 * HOUR_MS });
        const shorter = new CiDetailPersistentCache(global, { maxAgeMs: 24 * HOUR_MS });
        const cleanup = vi.spyOn(CommitStampFiles.prototype, "cleanup");
        const fences = fenceStore(folder, {
            keepMs: () => stampKeepAge([longest, shorter]),
            stampLimit: 1,
        });
        await fences.begin(start());
        await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
        await cleanup.mock.results[0]?.value;
        expect(
            existsSync(join(folder, "aaaa111.json")),
            "a stamp older than twice the longest store max age is deleted",
        ).toBe(false);
        expect(
            existsSync(join(folder, "bbbb222.json")),
            "a stamp younger than twice the longest store max age (144 h) is kept",
        ).toBe(true);
        expect(() => stampKeepAge([]), "no store, no keep age").toThrow();
    });

    it("each cleanup reads the keep age again", async () => {
        const folder = stampFolder();
        await new CommitStampFiles(folder).write("aaaa111", {
            token: "old",
            at: Date.now() - 3 * HOUR_MS,
        });
        const cleanup = vi.spyOn(CommitStampFiles.prototype, "cleanup");
        let keepMs = 4 * HOUR_MS;
        const fences = fenceStore(folder, { keepMs: () => keepMs, stampLimit: 1 });
        await fences.begin(start());
        await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
        await cleanup.mock.results[0]?.value;
        expect(existsSync(join(folder, "aaaa111.json")), "kept while the age is 4 h").toBe(true);
        // A store's max age changed after start.
        keepMs = 2 * HOUR_MS;
        await fences.fail(REPO, HASH, "77");
        await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(2));
        await cleanup.mock.results[1]?.value;
        expect(
            existsSync(join(folder, "aaaa111.json")),
            "a later cleanup uses the new keep age",
        ).toBe(false);
    });

    it("needs the keep age: stamp files without it fail at once", () => {
        expect(
            () =>
                new CiActionFenceStore(memento(), { stamps: new CommitStampFiles(stampFolder()) }),
        ).toThrow("keep age");
    });
});

describe("review point: complete entries get the max-age cap without a persistent cache", () => {
    it("snapshot: fetched again once older than a stored copy's max age", async () => {
        let now = 0;
        const service = new CommitChecksService({ now: () => now });
        const fetch = vi.fn(async () => snapshot("success"));
        await service.getOrFetch(SNAPSHOT_KEY, fetch, { hash: HASH });
        now += PERSISTED_MAX_AGE_MS + 1;
        await service.getOrFetch(SNAPSHOT_KEY, fetch, { hash: HASH });
        expect(fetch, "a complete snapshot past the max age is read again").toHaveBeenCalledTimes(
            2,
        );
    });

    it("detail: fetched again once older than a stored copy's max age", async () => {
        let now = 0;
        const service = new CommitCiDetailService({ now: () => now });
        const fetch = vi.fn(async () => detail("success"));
        await service.getOrFetch(DETAIL_KEY, fetch, SERVE, { hash: HASH });
        now += PERSISTED_MAX_AGE_MS + 1;
        await service.getOrFetch(DETAIL_KEY, fetch, SERVE, { hash: HASH });
        expect(fetch, "a complete detail past the max age is read again").toHaveBeenCalledTimes(2);
    });
});

describe("held stamp: a re-run or cancel begun in another window", () => {
    it("reads as held in every window from the begin until the end", async () => {
        const folder = stampFolder();
        const a = fenceStore(folder);
        await a.begin(start());
        expect(isHeldStamp(stampIn(folder)), "held while the fence stands").toBe(true);
        await a.resolve(REPO, HASH, {
            ...detail("pending"),
            runs: [{ ...detail("pending").runs[0], attempt: 2 }],
        });
        await vi.waitFor(() =>
            expect(isHeldStamp(stampIn(folder)), "plain once the fence ended").toBe(false),
        );
        expect(stampIn(folder), "the end wrote a stamp").toBeDefined();
    });

    it("snapshot: a second ask in another window within the pending time does not fetch again", async () => {
        const folder = stampFolder();
        const global = memento();
        const a = openWindow(folder, global);
        const b = openWindow(folder, global);
        await a.fences.begin(start());
        const fetch = vi.fn(async () => snapshot("failure"));
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, fetch, { hash: HASH });
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, fetch, { hash: HASH });
        expect(
            fetch,
            "the held answer is kept in memory for the pending time",
        ).toHaveBeenCalledTimes(1);
    });

    it("detail: a second ask in another window within the pending time does not fetch again", async () => {
        const folder = stampFolder();
        const global = memento();
        const a = openWindow(folder, global);
        const b = openWindow(folder, global);
        await a.fences.begin(start());
        const fetch = vi.fn(async () => detail("failure"));
        await b.details.getOrFetch(DETAIL_KEY, fetch, SERVE, { hash: HASH });
        await b.details.getOrFetch(DETAIL_KEY, fetch, SERVE, { hash: HASH });
        expect(
            fetch,
            "the held answer is kept in memory for the pending time",
        ).toHaveBeenCalledTimes(1);
    });

    it("snapshot: the held memory copy is fetched again past the pending time", async () => {
        const folder = stampFolder();
        const global = memento();
        let now = Date.now();
        const clock = () => now;
        const a = openWindow(folder, global, clock);
        const b = openWindow(folder, global, clock);
        await a.fences.begin(start());
        const fetch = vi.fn(async () => snapshot("failure"));
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, fetch, { hash: HASH });
        now += TTL_MS;
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, fetch, { hash: HASH });
        expect(
            fetch,
            "a held copy lives only the pending time, even when complete",
        ).toHaveBeenCalledTimes(2);
    });

    it("the held memory copy is fetched again past the pending time", async () => {
        const folder = stampFolder();
        const global = memento();
        let now = Date.now();
        const clock = () => now;
        const a = openWindow(folder, global, clock);
        const b = openWindow(folder, global, clock);
        await a.fences.begin(start());
        const fetch = vi.fn(async () => detail("failure"));
        await b.details.getOrFetch(DETAIL_KEY, fetch, SERVE, { hash: HASH });
        now += TTL_MS;
        await b.details.getOrFetch(DETAIL_KEY, fetch, SERVE, { hash: HASH });
        expect(
            fetch,
            "a held copy lives only the pending time, even when complete",
        ).toHaveBeenCalledTimes(2);
    });

    it("a failed Refresh past the pending time does not bring back the held memory copy", async () => {
        const folder = stampFolder();
        const global = memento();
        let now = Date.now();
        const clock = () => now;
        const a = openWindow(folder, global, clock);
        const b = openWindow(folder, global, clock);
        await a.fences.begin(start());
        await b.details.getOrFetch(DETAIL_KEY, async () => detail("failure"), SERVE, {
            hash: HASH,
        });
        now += TTL_MS;
        const unavailable: CommitCiDetailData = {
            ...detail("failure"),
            complete: false,
            outcome: "unavailable",
            runs: [],
            error: "offline",
        };
        const shown = await b.details.getOrFetch(DETAIL_KEY, async () => unavailable, SERVE, {
            hash: HASH,
            force: true,
        });
        expect(
            shown.outcome,
            "a held copy past the pending time may be the old answer, even when a Refresh fails",
        ).toBe("unavailable");
    });

    it("the held memory copy is not served once the fence ended", async () => {
        const folder = stampFolder();
        const global = memento();
        const a = openWindow(folder, global);
        const b = openWindow(folder, global);
        await a.fences.begin(start());
        await b.details.getOrFetch(DETAIL_KEY, async () => detail("failure"), SERVE, {
            hash: HASH,
        });
        await a.fences.fail(REPO, HASH, "77");
        await vi.waitFor(() => expect(isHeldStamp(b.fences.stampOf(HASH))).toBe(false));
        expect(
            (await b.details.getCached(DETAIL_KEY, SERVE))?.outcome,
            "the answer fetched while the action was held must not be served after it ended",
        ).toBeUndefined();
    });

    it("the held memory copy is not served once the hold expired", async () => {
        const folder = stampFolder();
        const global = memento();
        let now = Date.now();
        const clock = () => now;
        const a = openWindow(folder, global, clock);
        // B keeps answers for longer than the hold, so only the stamp can retire its copy.
        const fences = fenceStore(folder, { now: clock });
        const b = new CommitCiDetailService({
            persistentCache: new CiDetailPersistentCache(global, { fence: fences, now: clock }),
            fences,
            now: clock,
            ttlMs: 2 * ACTION_FENCE_NOT_SEEN_MS,
        });
        await a.fences.begin(start());
        a.fences.dispose();
        await b.getOrFetch(DETAIL_KEY, async () => detail("failure"), SERVE, { hash: HASH });
        now += ACTION_FENCE_NOT_SEEN_MS;
        expect(
            (await b.getCached(DETAIL_KEY, SERVE))?.outcome,
            "the answer fetched while the action was held must not be served once the hold expired",
        ).toBeUndefined();
    });

    it("nothing fetched during a hold reaches either persistent store", async () => {
        const folder = stampFolder();
        const global = memento();
        const a = openWindow(folder, global);
        const b = openWindow(folder, global);
        const snapshotSet = vi.spyOn(b.snapshotStore, "set");
        const detailSet = vi.spyOn(b.detailStore, "set");
        await a.fences.begin(start());
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => snapshot("failure"), { hash: HASH });
        await b.details.getOrFetch(DETAIL_KEY, async () => detail("failure"), SERVE, {
            hash: HASH,
        });
        expect(snapshotSet, "no snapshot save is attempted during the hold").not.toHaveBeenCalled();
        expect(detailSet, "no detail save is attempted during the hold").not.toHaveBeenCalled();
    });

    it("both stores refuse a save while the commit is held, whatever the caller passes", async () => {
        const folder = stampFolder();
        const global = memento();
        const a = openWindow(folder, global);
        const b = openWindow(folder, global);
        await a.fences.begin(start());
        const held = b.fences.stampOf(HASH);
        await b.snapshotStore.set(SNAPSHOT_KEY, snapshot("failure"), undefined, {
            generation: b.snapshotStore.generation(),
            stamp: held,
        });
        await b.detailStore.set(DETAIL_KEY, detail("failure"), undefined, {
            generation: b.detailStore.generation(),
            stamp: held,
        });
        expect(global.values.size, "nothing is written").toBe(0);
    });

    it("a crashed window's hold expires after the not-seen time: saves work again", async () => {
        const folder = stampFolder();
        const global = memento();
        let now = Date.now();
        const clock = () => now;
        const a = openWindow(folder, global, clock);
        const b = openWindow(folder, global, clock);
        await a.fences.begin(start());
        a.fences.dispose();
        now += ACTION_FENCE_NOT_SEEN_MS;
        await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => snapshot("success"), { hash: HASH });
        const restarted = openWindow(folder, global, clock);
        expect(
            (await restarted.snapshots.getCached(SNAPSHOT_KEY))?.state,
            "once the hold expired, a fresh answer is saved and read back",
        ).toBe("success");
    });

    it("a fetch that started during the hold is never saved, even when it lands after the hold expired", async () => {
        const folder = stampFolder();
        const global = memento();
        let now = Date.now();
        const clock = () => now;
        const a = openWindow(folder, global, clock);
        const b = openWindow(folder, global, clock);
        await a.fences.begin(start());
        a.fences.dispose();
        const answers = [snapshot("failure"), snapshot("success")];
        const fetch = vi.fn(async () => {
            if (fetch.mock.calls.length === 1) now += ACTION_FENCE_NOT_SEEN_MS;
            return answers[fetch.mock.calls.length - 1];
        });
        const shown = await b.snapshots.getOrFetch(SNAPSHOT_KEY, fetch, { hash: HASH });
        expect(shown.state, "the answer read during the hold is read again after it").toBe(
            "success",
        );
        const restarted = openWindow(folder, global, clock);
        expect((await restarted.snapshots.getCached(SNAPSHOT_KEY))?.state).toBe("success");
    });

    it("an end keeps another fence's hold on the same commit", async () => {
        const folder = stampFolder();
        const a = fenceStore(folder);
        const b = fenceStore(folder);
        await a.begin(start({ targetId: "77" }));
        await b.begin(start({ targetId: "88", runId: "88" }));
        const beforeEnd = stampIn(folder);
        await a.fail(REPO, HASH, "77");
        await vi.waitFor(() =>
            expect(stampIn(folder), "A's end wrote a new token").not.toBe(beforeEnd),
        );
        expect(
            isHeldStamp(stampIn(folder)),
            "B's action is still running, so the commit stays held",
        ).toBe(true);
        const beforeLastEnd = stampIn(folder);
        await b.fail(REPO, HASH, "88");
        await vi.waitFor(() =>
            expect(stampIn(folder), "B's end wrote a new token").not.toBe(beforeLastEnd),
        );
        expect(
            isHeldStamp(stampIn(folder)),
            "once both actions ended, nothing holds the commit",
        ).toBe(false);
    });

    it("the later fence ending first keeps the earlier fence's hold", async () => {
        const folder = stampFolder();
        const a = fenceStore(folder);
        const b = fenceStore(folder);
        await a.begin(start({ targetId: "77" }));
        await b.begin(start({ targetId: "88", runId: "88" }));
        const beforeEnd = stampIn(folder);
        await b.fail(REPO, HASH, "88");
        await vi.waitFor(() =>
            expect(stampIn(folder), "B's end wrote a new token").not.toBe(beforeEnd),
        );
        expect(
            isHeldStamp(stampIn(folder)),
            "A's action is still running, so the commit stays held",
        ).toBe(true);
    });

    it("a fetch that started while held is not saved under a token another window wrote meanwhile", async () => {
        const folder = stampFolder();
        const global = memento();
        const fences = fenceStore(folder);
        // Another window holds the commit as the fetch starts; its end lands while the
        // answer is checked.
        const reads = vi.spyOn(fences, "stampOf");
        reads.mockReturnValueOnce("held:begin").mockReturnValueOnce("held:begin");
        reads.mockReturnValue("ended");
        const store = new CiDetailPersistentCache(global, { fence: fences });
        const saves = vi.spyOn(store, "set");
        const service = new CommitCiDetailService({ persistentCache: store, fences });
        // The first answer predates the other window's action; the fetch made after it is new.
        const fetch = vi
            .fn(async () => detail("success"))
            .mockImplementationOnce(async () => detail("failure"));
        await service.getOrFetch(DETAIL_KEY, fetch, SERVE, { hash: HASH });
        // Every save attempt, not only the last one: a later save could overwrite an earlier one.
        expect(
            saves.mock.calls.map(([, saved]) => saved.outcome),
            "the answer read while another window held the commit must not be saved",
        ).not.toContain("failure");
        expect(
            (await store.get(DETAIL_KEY))?.outcome,
            "the answer fetched after the other window's end is the one kept",
        ).toBe("success");
    });

    it("a window's stamp writes for one commit land in the order it made them, the retried one first", async () => {
        const folder = stampFolder();
        // An in-memory folder: every call settles within microtasks, so the only wait is the
        // end's retry, which the test holds open while the next action begins.
        const files = new Map<string, string>();
        const landed: string[] = [];
        const kind = (text: string): string =>
            "holds" in (JSON.parse(text) as object) ? "begin" : "end";
        // The end's first rename is refused once, as Windows does while another handle is open.
        let refuseEnd = true;
        const fileSystem: CommitStampFileSystem = {
            exists: (path) => files.has(path),
            readText: (path) => {
                const text = files.get(path);
                if (text === undefined) throw failure("ENOENT");
                return text;
            },
            mkdir: async () => {},
            create: async (path, text) => {
                if (files.has(path)) throw failure("EEXIST");
                files.set(path, text);
            },
            rename: async (from, to) => {
                const text = files.get(from) as string;
                // A lock moved aside on release is no stamp write.
                if (!to.endsWith(".json")) {
                    files.delete(from);
                    files.set(to, text);
                    return;
                }
                if (refuseEnd && kind(text) === "end") {
                    refuseEnd = false;
                    landed.push("end refused");
                    throw failure("EPERM");
                }
                files.delete(from);
                files.set(to, text);
                landed.push(kind(text));
            },
            remove: async (path) => {
                files.delete(path);
            },
            list: async () => [...files.keys()].map((path) => path.slice(folder.length + 1)),
            modifiedAt: async () => Date.now(),
        };
        let retrying!: () => void;
        const retried = new Promise<void>((done) => (retrying = done));
        let resume!: () => void;
        const resumed = new Promise<void>((done) => (resume = done));
        const a = new CiActionFenceStore(memento(), {
            stamps: new CommitStampFiles(folder, {
                fileSystem,
                sleep: async () => {
                    retrying();
                    await resumed;
                },
            }),
            stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
        });
        stores.push(a);
        await a.begin(start());
        await a.fail(REPO, HASH, "77");
        await retried;
        // The next action on the commit begins while the end's write waits to retry its rename.
        const next = a.begin(start());
        // A write not queued behind the end's lands within these turns: nothing here does real IO.
        for (let turn = 0; turn < 5; turn += 1) {
            // react-doctor-disable-next-line react-doctor/async-await-in-loop
            await new Promise((done) => setTimeout(done, 0));
        }
        resume();
        await next;
        await vi.waitFor(() => expect(landed).toHaveLength(4));
        expect(
            landed,
            "the end's retried rename must land before the next begin's write, which waits for it",
        ).toEqual(["begin", "end refused", "end", "begin"]);
        expect(
            isHeldStamp(a.stampOf(HASH)),
            "the new action's held stamp, written last, must be what other windows read",
        ).toBe(true);
    });

    it("an unreadable stamp file reads as held: nothing is saved on it", () => {
        const fileSystem = nodeLike({
            exists: () => true,
            readText: () => {
                throw Object.assign(new Error("busy"), { code: "EBUSY" });
            },
        });
        const store = new CiActionFenceStore(memento(), {
            stamps: new CommitStampFiles(stampFolder(), { fileSystem }),
            stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
        });
        stores.push(store);
        expect(isHeldStamp(store.stampOf(HASH))).toBe(true);
    });
});

/** A file system whose unlisted calls fail loudly. */
function nodeLike(overrides: Partial<CommitStampFileSystem>): CommitStampFileSystem {
    const unused = () => {
        throw new Error("not used in this test");
    };
    return {
        exists: unused,
        readText: unused,
        mkdir: async () => undefined,
        create: async () => undefined,
        rename: async () => undefined,
        remove: async () => undefined,
        list: async () => [],
        modifiedAt: async () => 0,
        ...overrides,
    };
}

function failure(code: string): Error {
    return Object.assign(new Error(code), { code });
}

/** The real file system, with some calls replaced. */
function realFs(overrides: Partial<CommitStampFileSystem>): CommitStampFileSystem {
    return {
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
        ...overrides,
    };
}

describe("stamp writes on Windows: a rename onto an open file", () => {
    function clock() {
        let now = 0;
        return {
            now: () => now,
            sleep: async (ms: number) => {
                now += ms;
            },
        };
    }

    it("retries EPERM and EACCES until the rename lands", async () => {
        const rename = vi
            .fn<CommitStampFileSystem["rename"]>()
            .mockRejectedValueOnce(failure("EPERM"))
            .mockRejectedValueOnce(failure("EACCES"))
            .mockResolvedValue(undefined);
        const files = new CommitStampFiles("/stamps", {
            fileSystem: nodeLike({ rename }),
            ...clock(),
        });
        await expect(files.write(HASH, { token: "t", at: 1 })).resolves.toBeUndefined();
        expect(rename, "two refusals, then the rename").toHaveBeenCalledTimes(3);
    });

    it("retries an exclusive create that answers EPERM", async () => {
        const create = vi
            .fn<CommitStampFileSystem["create"]>()
            .mockRejectedValueOnce(failure("EPERM"))
            .mockResolvedValue(undefined);
        const files = new CommitStampFiles("/stamps", {
            fileSystem: nodeLike({ create }),
            ...clock(),
        });
        await files.write(HASH, { token: "t", at: 1 });
        expect(create, "the create is tried again").toHaveBeenCalledTimes(2);
    });

    it("gives up at the deadline, not after a count, and removes its temp file", async () => {
        const time = clock();
        const remove = vi.fn<CommitStampFileSystem["remove"]>().mockResolvedValue(undefined);
        const rename = vi.fn<CommitStampFileSystem["rename"]>().mockRejectedValue(failure("EBUSY"));
        const files = new CommitStampFiles("/stamps", {
            fileSystem: nodeLike({ rename, remove }),
            ...time,
        });
        await expect(files.write(HASH, { token: "t", at: 1 })).rejects.toThrow("EBUSY");
        expect(time.now(), "it waited exactly to the deadline").toBe(STAMP_WRITE_DEADLINE_MS);
        expect(remove, "the temp file is removed").toHaveBeenCalledWith(
            expect.stringMatching(/abc1234\.[0-9a-f-]+\.tmp$/),
        );
    });

    it("never starts a retry at the deadline", async () => {
        const time = clock();
        // Refused until the deadline, then it would land: a write that late may cover a newer one.
        const rename = vi.fn<CommitStampFileSystem["rename"]>(async () => {
            if (time.now() < STAMP_WRITE_DEADLINE_MS) throw failure("EBUSY");
        });
        const files = new CommitStampFiles("/stamps", {
            fileSystem: nodeLike({ rename }),
            ...time,
        });
        await expect(
            files.write(HASH, { token: "t", at: 1 }),
            "no rename is started once the deadline is reached",
        ).rejects.toThrow("EBUSY");
    });

    it("fails at once on any other error", async () => {
        const rename = vi.fn<CommitStampFileSystem["rename"]>().mockRejectedValue(failure("EIO"));
        const files = new CommitStampFiles("/stamps", {
            fileSystem: nodeLike({ rename }),
            ...clock(),
        });
        await expect(files.write(HASH, { token: "t", at: 1 })).rejects.toThrow("EIO");
        expect(rename, "no retry").toHaveBeenCalledTimes(1);
    });
});

describe("stamp files on disk", () => {
    it("a write is read back, and only the stamp file is left", async () => {
        const folder = stampFolder();
        const files = new CommitStampFiles(folder);
        await files.write(HASH, { token: "t", at: 5, holds: { b: 9 } });
        expect(files.read(HASH)).toEqual({
            kind: "record",
            record: { token: "t", at: 5, holds: { b: 9 } },
        });
        expect(readdirSync(folder)).toEqual([`${HASH}.json`]);
    });

    it("two spellings of one hash share one lowercase file", async () => {
        const folder = stampFolder();
        const files = new CommitStampFiles(folder);
        await files.write("ABC1234", { token: "upper", at: 1 });
        expect(readdirSync(folder), "the file name is lowercase").toEqual(["abc1234.json"]);
        expect(files.read("abc1234"), "the other spelling reads it").toEqual({
            kind: "record",
            record: { token: "upper", at: 1 },
        });
    });

    it("a value that is not a commit hash never becomes a path", async () => {
        const folder = stampFolder();
        const files = new CommitStampFiles(folder);
        expect(files.read("../escape")).toEqual({ kind: "unreadable" });
        await expect(files.write("../escape", { token: "t", at: 1 })).rejects.toThrow(
            "commit hash",
        );
    });

    it("a malformed file reads as malformed", () => {
        const folder = stampFolder();
        writeFileSync(join(folder, `${HASH}.json`), "{not json");
        expect(new CommitStampFiles(folder).read(HASH)).toEqual({ kind: "malformed" });
    });

    it("cleanup removes a temp file no write still owns and keeps one in flight", async () => {
        const folder = stampFolder();
        const fresh = join(folder, `${HASH}.fresh.tmp`);
        const stale = join(folder, `${HASH}.stale.tmp`);
        writeFileSync(fresh, "{}");
        writeFileSync(stale, "{}");
        const old = (Date.now() - STAMP_TEMP_STALE_MS - 1_000) / 1000;
        utimesSync(stale, old, old);
        await new CommitStampFiles(folder).cleanup(2 * PERSISTED_MAX_AGE_MS, 1_000);
        expect(
            existsSync(fresh),
            "a temp file younger than the write deadline plus a minute stays",
        ).toBe(true);
        expect(existsSync(stale), "an older one is removed").toBe(false);
    });
});

describe("0.43.36's globalState stamp keys", () => {
    it("are moved to stamp files with a fresh token and deleted", async () => {
        const folder = stampFolder();
        const legacy = memento(
            new Map<string, unknown>([
                [`${COMMIT_STAMP_KEY_PREFIX}${HASH}`, { token: "old", at: 7 }],
            ]),
        );
        fenceStore(folder, { legacy });
        await vi.waitFor(() => expect(legacy.keys(), "the old key is deleted").toEqual([]));
        const read = new CommitStampFiles(folder).read(HASH);
        expect(read.kind === "record" && read.record.at, "the old age is kept").toBe(7);
        expect(read.kind === "record" && read.record.token, "with a fresh token").not.toBe("old");
    });

    it("leave a stamp file that already exists as it is", async () => {
        const folder = stampFolder();
        await new CommitStampFiles(folder).write(HASH, { token: "current", at: 9 });
        const legacy = memento(
            new Map<string, unknown>([
                [`${COMMIT_STAMP_KEY_PREFIX}${HASH}`, { token: "old", at: 7 }],
            ]),
        );
        fenceStore(folder, { legacy });
        await vi.waitFor(() => expect(legacy.keys()).toEqual([]));
        expect(new CommitStampFiles(folder).read(HASH)).toEqual({
            kind: "record",
            record: { token: "current", at: 9 },
        });
    });

    it("an entry saved under an old globalState stamp is not served after the move", async () => {
        const folder = stampFolder();
        const global = memento(
            new Map<string, unknown>([
                [`${COMMIT_STAMP_KEY_PREFIX}${HASH}`, { token: "old", at: 7 }],
            ]),
        );
        const oldView = { isFenced: () => false, stampOf: () => "old" };
        const before = new CommitChecksPersistentCache(global, { fence: oldView });
        await before.set(SNAPSHOT_KEY, snapshot("failure"), undefined, {
            generation: before.generation(),
            stamp: "old",
        });
        const fences = fenceStore(folder, { legacy: global });
        await vi.waitFor(() =>
            expect(global.keys().some((key) => key.startsWith(COMMIT_STAMP_KEY_PREFIX))).toBe(
                false,
            ),
        );
        const after = new CommitChecksService({
            persistentCache: new CommitChecksPersistentCache(global, { fence: fences }),
            fences,
        });
        expect(
            await after.getCached(SNAPSHOT_KEY),
            "a refetch, not the old stamp's copy",
        ).toBeUndefined();
    });

    it("a move does not replace a stamp another window wrote after this window looked", async () => {
        const folder = stampFolder();
        const now = Date.now();
        const held = { token: "b", at: now, holds: { b: now + ACTION_FENCE_NOT_SEEN_MS } };
        await new CommitStampFiles(folder).write(HASH, held);
        // This window looked before the other window's held stamp landed.
        vi.spyOn(CommitStampFiles.prototype, "read").mockReturnValueOnce({ kind: "none" });
        const legacy = memento(
            new Map<string, unknown>([
                [`${COMMIT_STAMP_KEY_PREFIX}${HASH}`, { token: "old", at: 7 }],
            ]),
        );
        fenceStore(folder, { legacy });
        await vi.waitFor(() => expect(legacy.keys()).toEqual([]));
        expect(
            new CommitStampFiles(folder).read(HASH),
            "the other window's re-run must keep the commit held",
        ).toEqual({ kind: "record", record: held });
    });

    it("a move that cannot write still keeps an entry saved before any stamp from being served", async () => {
        const folder = stampFolder();
        const global = memento(
            new Map<string, unknown>([
                [`${COMMIT_STAMP_KEY_PREFIX}${HASH}`, { token: "old", at: 7 }],
            ]),
        );
        // Saved by a window that had not seen the re-run's stamp yet.
        const unstamped = new CommitChecksPersistentCache(global, {
            fence: { isFenced: () => false, stampOf: () => undefined },
        });
        await unstamped.set(SNAPSHOT_KEY, snapshot("failure"), undefined, {
            generation: unstamped.generation(),
        });
        const create = vi.fn<CommitStampFileSystem["create"]>(async () =>
            Promise.reject(failure("ENOSPC")),
        );
        const full = realFs({ create });
        const fences = new CiActionFenceStore(memento(), {
            stamps: new CommitStampFiles(folder, { fileSystem: full }),
            stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
            legacyState: global,
        });
        stores.push(fences);
        // Settled: the write was refused and its pending overlay is gone, so only the token the
        // failed move keeps can make the entry miss.
        await vi.waitFor(() => expect(create).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(
            new CommitStampFiles(folder).read(HASH),
            "the refused move wrote no stamp file",
        ).toEqual({ kind: "none" });
        expect(
            fences.stampOf(HASH),
            "with no file, the failed move's token still stamps the commit",
        ).toEqual(expect.any(String));
        const after = new CommitChecksService({
            persistentCache: new CommitChecksPersistentCache(global, { fence: fences }),
            fences,
        });
        expect(
            await after.getCached(SNAPSHOT_KEY),
            "the old key still outdates the unstamped entry",
        ).toBeUndefined();
    });
});

describe("an end that cannot read the stamp file", () => {
    it("keeps the commit held: the file may hold another window's re-run", async () => {
        const folder = stampFolder();
        const b = fenceStore(folder);
        await b.begin(start({ targetId: "88", runId: "88" }));
        let busy = false;
        const fileSystem = realFs({
            readText: (path) => {
                if (busy) {
                    busy = false;
                    throw failure("EBUSY");
                }
                return readFileSync(path, "utf8");
            },
        });
        const a = new CiActionFenceStore(memento(), {
            stamps: new CommitStampFiles(folder, { fileSystem }),
            stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
        });
        stores.push(a);
        await a.begin(start());
        const beforeEnd = stampIn(folder);
        busy = true;
        await a.fail(REPO, HASH, "77");
        await vi.waitFor(() =>
            expect(stampIn(folder), "A's end wrote a new token").not.toBe(beforeEnd),
        );
        expect(
            isHeldStamp(stampIn(folder)),
            "B's re-run is still waiting, so the commit stays held",
        ).toBe(true);
    });
});

/**
 * A stamp folder in memory on a test clock: each file keeps the time it was created, and a
 * test can pause the next create whose path matches until it releases it.
 */
function memoryDisk() {
    let now = 0;
    const files = new Map<string, { text: string; at: number }>();
    const pauses: {
        match: (path: string) => boolean;
        reach: () => void;
        released: Promise<void>;
    }[] = [];
    const read = (path: string) => {
        const file = files.get(path);
        if (!file) throw failure("ENOENT");
        return file;
    };
    const fileSystem: CommitStampFileSystem = {
        exists: (path) => files.has(path),
        readText: (path) => read(path).text,
        mkdir: async () => undefined,
        create: async (path, text) => {
            const pause = pauses.find((each) => each.match(path));
            if (pause) {
                pauses.splice(pauses.indexOf(pause), 1);
                pause.reach();
                await pause.released;
            }
            if (files.has(path)) throw failure("EEXIST");
            files.set(path, { text, at: now });
        },
        rename: async (from, to) => {
            const file = read(from);
            files.delete(from);
            files.set(to, file);
        },
        remove: async (path) => {
            files.delete(path);
        },
        list: async (folder) =>
            [...files.keys()]
                .filter((path) => dirname(path) === folder)
                .map((path) => basename(path)),
        modifiedAt: async (path) => read(path).at,
    };
    return {
        files,
        fileSystem,
        now: () => now,
        sleep: async (ms: number) => {
            now += ms;
        },
        advance(ms: number) {
            now += ms;
        },
        /** Pauses the next create whose path matches; `reached` once it is waiting. */
        pauseNext(match: (path: string) => boolean) {
            let reach!: () => void;
            const reached = new Promise<void>((resolve) => (reach = resolve));
            let release!: () => void;
            const released = new Promise<void>((resolve) => (release = resolve));
            pauses.push({ match, reach, released });
            return { reached, release };
        },
    };
}

describe("issue #499 item 1: the commit's lock around a stamp update", () => {
    const FOLDER = join(tmpdir(), "stamps");
    const LOCK = join(FOLDER, `${HASH}.lock`);
    const STAMP = join(FOLDER, `${HASH}.json`);
    const isTemp = (path: string) => path.endsWith(".tmp");
    const tokenOn = (disk: ReturnType<typeof memoryDisk>) =>
        (JSON.parse(disk.files.get(STAMP)?.text ?? "{}") as { token?: string }).token;
    // Settled to a value, so a failing check names its own message (`.rejects` drops it).
    const outcome = (work: Promise<unknown>): Promise<string> =>
        work.then(
            () => "done",
            (error: unknown) => String(error),
        );

    it("takes over a lock older than the stale age", async () => {
        const disk = memoryDisk();
        disk.files.set(LOCK, { text: "crashed", at: 0 });
        disk.advance(STAMP_LOCK_STALE_MS + 1);
        await new CommitStampFiles(FOLDER, disk).update(HASH, () => ({ token: "new", at: 1 }));
        expect(tokenOn(disk), "a lock left by a crashed window is taken over").toBe("new");
        expect(disk.files.has(LOCK), "the update removes its own lock").toBe(false);
    });

    it("waits on a live lock and updates once its holder releases it", async () => {
        const disk = memoryDisk();
        disk.files.set(LOCK, { text: "other", at: 0 });
        const files = new CommitStampFiles(FOLDER, {
            ...disk,
            sleep: async (ms) => {
                disk.advance(ms);
                disk.files.delete(LOCK);
            },
        });
        await files.update(HASH, () => ({ token: "mine", at: 1 }));
        expect(tokenOn(disk), "the update lands once the lock is free").toBe("mine");
    });

    it("never takes over a live lock: at the deadline the update rejects and writes nothing", async () => {
        const disk = memoryDisk();
        disk.files.set(LOCK, { text: "other", at: 0 });
        const result = await outcome(
            new CommitStampFiles(FOLDER, disk).update(HASH, () => ({ token: "mine", at: 1 })),
        );
        expect(disk.files.get(LOCK)?.text, "a live lock is left to its holder").toBe("other");
        expect(disk.files.has(STAMP), "nothing is written without the lock").toBe(false);
        expect(result, "an update that cannot take the lock by its deadline fails").toContain(
            "EEXIST",
        );
    });

    it("leaves a lock taken over from it to the new holder", async () => {
        const disk = memoryDisk();
        const aPaused = disk.pauseNext(isTemp);
        const aUpdate = new CommitStampFiles(FOLDER, disk).update(HASH, () => ({
            token: "a",
            at: 1,
        }));
        await aPaused.reached;
        // A stalls mid-update past the stale age; B takes its lock over and is writing.
        disk.advance(STAMP_LOCK_STALE_MS + 1);
        const bPaused = disk.pauseNext(isTemp);
        const bUpdate = new CommitStampFiles(FOLDER, disk).update(HASH, () => ({
            token: "b",
            at: 1,
        }));
        await bPaused.reached;
        const bLock = disk.files.get(LOCK)?.text;

        aPaused.release();
        const aResult = await outcome(aUpdate);
        expect(
            disk.files.get(LOCK)?.text,
            "window A must not remove the lock window B took over from it",
        ).toBe(bLock);
        expect(aResult, "A's write is past its deadline and refused").toContain("deadline");
        bPaused.release();
        await bUpdate;
        expect(tokenOn(disk), "B's update lands").toBe("b");
        expect(disk.files.has(LOCK), "B removes its own lock").toBe(false);
    });

    it("a holder past its deadline never writes over the stamp written after it", async () => {
        const disk = memoryDisk();
        const aPaused = disk.pauseNext(isTemp);
        const aUpdate = new CommitStampFiles(FOLDER, disk).update(HASH, () => ({
            token: "a",
            at: 1,
        }));
        await aPaused.reached;
        disk.advance(STAMP_LOCK_STALE_MS + 1);
        await new CommitStampFiles(FOLDER, disk).update(HASH, () => ({ token: "b", at: 1 }));

        aPaused.release();
        const aResult = await outcome(aUpdate);
        expect(
            tokenOn(disk),
            "window A, late past its deadline, must not write over window B's newer stamp",
        ).toBe("b");
        expect(aResult, "A's write is past its deadline and refused").toContain("deadline");
    });

    it("cleanup removes only locks past the stale age", async () => {
        const disk = memoryDisk();
        const old = join(FOLDER, "def5678.lock");
        const atStaleAge = join(FOLDER, "0123abc.lock");
        disk.files.set(old, { text: "crashed", at: 0 });
        disk.files.set(atStaleAge, { text: "slow", at: 1 });
        disk.files.set(LOCK, { text: "live", at: STAMP_LOCK_STALE_MS });
        disk.advance(STAMP_LOCK_STALE_MS + 1);
        await new CommitStampFiles(FOLDER, disk).cleanup(2 * PERSISTED_MAX_AGE_MS, 1_000);
        expect(disk.files.has(old), "a lock past the stale age is removed").toBe(false);
        expect(disk.files.has(atStaleAge), "a lock just at the stale age is kept").toBe(true);
        expect(disk.files.has(LOCK), "a live lock is kept").toBe(true);
    });

    it("a re-run whose stamp cannot take the commit's lock by the deadline is not sent", async () => {
        const disk = memoryDisk();
        disk.files.set(LOCK, { text: "other", at: 0 });
        const fences = new CiActionFenceStore(memento(), {
            stamps: new CommitStampFiles(FOLDER, disk),
            stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
        });
        stores.push(fences);
        expect(
            await outcome(fences.begin(start())),
            "the action must not be sent while another window holds the commit's lock",
        ).toContain("EEXIST");
        expect(fences.isFenced(HASH), "the fence is rolled back").toBe(false);
    });

    it("waits on a lock younger than twice the write deadline", async () => {
        const disk = memoryDisk();
        disk.files.set(LOCK, { text: "other", at: 0 });
        disk.advance(STAMP_WRITE_DEADLINE_MS + 1);
        let lockAtFirstWait: string | undefined | null = null;
        const files = new CommitStampFiles(FOLDER, {
            ...disk,
            sleep: async (ms) => {
                if (lockAtFirstWait === null) lockAtFirstWait = disk.files.get(LOCK)?.text;
                disk.advance(ms);
            },
        });
        await outcome(files.update(HASH, () => ({ token: "mine", at: 1 })));
        expect(
            lockAtFirstWait,
            "a lock just past one deadline is still its holder's: twice the deadline is the margin",
        ).toBe("other");
    });

    it.each([
        ["move aside", "rename"],
        ["read", "readText"],
        ["removal", "remove"],
    ] as const)(
        "removes its own lock when the release's %s is refused once by an open handle",
        async (_what, call) => {
            const disk = memoryDisk();
            let releasing = false;
            let refused = false;
            const real = disk.fileSystem[call] as (...args: string[]) => unknown;
            const fileSystem: CommitStampFileSystem = {
                ...disk.fileSystem,
                [call]: (...args: string[]) => {
                    if (releasing && !refused) {
                        refused = true;
                        throw failure("EBUSY");
                    }
                    return real(...args);
                },
                rename: async (from, to) => {
                    if (call === "rename" && releasing && !refused) {
                        refused = true;
                        throw failure("EBUSY");
                    }
                    await disk.fileSystem.rename(from, to);
                    // The stamp is in place: what follows is the release.
                    if (to === STAMP) releasing = true;
                },
            };
            await new CommitStampFiles(FOLDER, { ...disk, fileSystem }).update(HASH, () => ({
                token: "mine",
                at: 1,
            }));
            expect(refused, "the lock's file call was refused once").toBe(true);
            expect(
                disk.files.has(LOCK),
                "a busy lock file is retried, not left to block the commit's next write",
            ).toBe(false);
            // A refused removal leaves the moved-aside file behind; cleanup sweeps it once old.
            disk.advance(STAMP_TEMP_STALE_MS + 1);
            await new CommitStampFiles(FOLDER, disk).cleanup(2 * PERSISTED_MAX_AGE_MS, 1_000);
            expect(
                [...disk.files.keys()].filter(isTemp),
                "no moved-aside lock file outlives cleanup",
            ).toEqual([]);
            expect(tokenOn(disk), "cleanup keeps the stamp itself").toBe("mine");
        },
    );

    /** Window B's re-run begun on `disk`, and window A, whose reads of the stamp file under the lock fail `times` times. */
    async function busyUnderLock(disk: ReturnType<typeof memoryDisk>, times: number) {
        const b = new CiActionFenceStore(memento(), {
            stamps: new CommitStampFiles(FOLDER, disk),
            stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
        });
        stores.push(b);
        await b.begin(start({ targetId: "88", runId: "88" }));
        const bToken = tokenOn(disk);
        let refusals = 0;
        const fileSystem: CommitStampFileSystem = {
            ...disk.fileSystem,
            readText: (path) => {
                if (path === STAMP && disk.files.has(LOCK) && refusals < times) {
                    refusals += 1;
                    throw failure("EBUSY");
                }
                return disk.fileSystem.readText(path);
            },
        };
        const a = new CiActionFenceStore(memento(), {
            stamps: new CommitStampFiles(FOLDER, { ...disk, fileSystem }),
            stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
        });
        stores.push(a);
        const holds = (): string[] =>
            Object.keys(
                (JSON.parse(disk.files.get(STAMP)?.text ?? "{}") as { holds?: object }).holds ?? {},
            );
        return { a, b, bToken, holds };
    }

    it("reads the stamp again under the lock when an open handle refuses it once", async () => {
        const disk = memoryDisk();
        const { a, bToken, holds } = await busyUnderLock(disk, 1);
        await a.begin(start());
        expect(holds(), "window B's re-run keeps its own hold, so B can end it").toContain(bToken);
    });

    it("writes nothing when the stamp under the lock stays unreadable to the deadline", async () => {
        const disk = memoryDisk();
        const { a, bToken, holds } = await busyUnderLock(disk, Number.POSITIVE_INFINITY);
        const begun = await outcome(a.begin(start()));
        expect(holds(), "a stamp never read is never replaced: B's hold is kept").toContain(bToken);
        expect(begun, "a re-run whose stamp cannot be read under the lock is not sent").toContain(
            "could not be read",
        );
    });

    it.each([
        ["", false],
        [", even when putting it back is refused once", true],
    ])(
        "keeps another window's lock that replaced the stale one cleanup saw%s",
        async (_, refuse) => {
            const disk = memoryDisk();
            disk.files.set(LOCK, { text: "crashed", at: 0 });
            disk.advance(STAMP_LOCK_STALE_MS + 1);
            let judged!: () => void;
            const cleanupJudged = new Promise<void>((resolve) => (judged = resolve));
            let resume!: () => void;
            const cleanupResumes = new Promise<void>((resolve) => (resume = resolve));
            let refused = !refuse;
            const cleaner = new CommitStampFiles(FOLDER, {
                ...disk,
                fileSystem: {
                    ...disk.fileSystem,
                    // Windows refuses the create while the moved-aside file's handle closes.
                    create: async (path, text) => {
                        if (path === LOCK && !refused) {
                            refused = true;
                            throw failure("EBUSY");
                        }
                        await disk.fileSystem.create(path, text);
                    },
                    // Cleanup has judged the crashed lock stale and waits before acting on it.
                    modifiedAt: async (path) => {
                        const at = await disk.fileSystem.modifiedAt(path);
                        if (path === LOCK && at === 0) {
                            judged();
                            await cleanupResumes;
                        }
                        return at;
                    },
                },
            });
            const cleanup = cleaner.cleanup(2 * PERSISTED_MAX_AGE_MS, 1_000);
            await cleanupJudged;
            // Window B takes the crashed lock over and is writing.
            const bPaused = disk.pauseNext(isTemp);
            const bUpdate = new CommitStampFiles(FOLDER, disk).update(HASH, () => ({
                token: "b",
                at: 1,
            }));
            await bPaused.reached;
            const bLock = disk.files.get(LOCK)?.text;
            resume();
            await cleanup;
            expect(refused, "the put-back was refused when the case says so").toBe(true);
            expect(
                disk.files.get(LOCK)?.text,
                "cleanup must not delete window B's live lock in place of the crashed one it judged",
            ).toBe(bLock);
            bPaused.release();
            await bUpdate;
        },
    );

    it("never removes a lock taken over from it while its release was under way", async () => {
        const disk = memoryDisk();
        let releasing!: () => void;
        const aReleasing = new Promise<void>((resolve) => (releasing = resolve));
        let resume!: () => void;
        const aResumes = new Promise<void>((resolve) => (resume = resolve));
        let wrote = false;
        // A's release has read its own token from the lock and waits before acting on it.
        const gate = async (path: string) => {
            if (wrote && path === LOCK) {
                wrote = false;
                releasing();
                await aResumes;
            }
        };
        const aFiles = new CommitStampFiles(FOLDER, {
            ...disk,
            fileSystem: {
                ...disk.fileSystem,
                rename: async (from, to) => {
                    await gate(from);
                    await disk.fileSystem.rename(from, to);
                    if (to === STAMP) wrote = true;
                },
                remove: async (path) => {
                    await gate(path);
                    await disk.fileSystem.remove(path);
                },
            },
        });
        const aUpdate = aFiles.update(HASH, () => ({ token: "a", at: 1 }));
        await aReleasing;
        // A stalls there past the stale age; B takes its lock over and is writing.
        disk.advance(STAMP_LOCK_STALE_MS + 1);
        const bPaused = disk.pauseNext(isTemp);
        const bUpdate = new CommitStampFiles(FOLDER, disk).update(HASH, () => ({
            token: "b",
            at: 1,
        }));
        await bPaused.reached;
        const bLock = disk.files.get(LOCK)?.text;
        resume();
        await aUpdate;
        expect(
            disk.files.get(LOCK)?.text,
            "window A's late release must leave the lock window B took over from it",
        ).toBe(bLock);
        bPaused.release();
        await bUpdate;
    });

    it.each(["EPERM", "EACCES", "EBUSY"])(
        "takes the lock after an open handle refuses its create once with %s",
        async (code) => {
            const disk = memoryDisk();
            let refused = false;
            const fileSystem: CommitStampFileSystem = {
                ...disk.fileSystem,
                create: async (path, text) => {
                    if (path === LOCK && !refused) {
                        refused = true;
                        throw failure(code);
                    }
                    await disk.fileSystem.create(path, text);
                },
            };
            const result = await outcome(
                new CommitStampFiles(FOLDER, { ...disk, fileSystem }).update(HASH, () => ({
                    token: "mine",
                    at: 1,
                })),
            );
            expect(result, "the refused create is tried again").toBe("done");
            expect(tokenOn(disk), "the update lands").toBe("mine");
        },
    );

    it("does not take over a live lock whose age cannot be read", async () => {
        const disk = memoryDisk();
        disk.files.set(LOCK, { text: "other", at: 0 });
        const fileSystem: CommitStampFileSystem = {
            ...disk.fileSystem,
            modifiedAt: async () => {
                throw failure("EBUSY");
            },
        };
        await outcome(
            new CommitStampFiles(FOLDER, { ...disk, fileSystem }).update(HASH, () => ({
                token: "mine",
                at: 1,
            })),
        );
        expect(disk.files.get(LOCK)?.text, "a lock of unknown age is left to its holder").toBe(
            "other",
        );
    });

    it("serves a detail marked possibly old while its own end waits and another window's re-run has landed", async () => {
        const disk = memoryDisk();
        const stampKeepMs = () => 2 * PERSISTED_MAX_AGE_MS;
        const local = new CiActionFenceStore(memento(), {
            stamps: new CommitStampFiles(FOLDER, disk),
            stampKeepMs,
        });
        const remote = new CiActionFenceStore(memento(), {
            stamps: new CommitStampFiles(FOLDER, disk),
            stampKeepMs,
        });
        stores.push(local, remote);
        await local.begin(start());
        // The local end waits at the lock while the remote re-run lands.
        const endPaused = disk.pauseNext((path) => path === LOCK);
        await local.fail(REPO, HASH, "77");
        await endPaused.reached;
        await remote.begin(start({ targetId: "88", runId: "88" }));
        const served = await new CommitCiDetailService({ fences: local }).getOrFetch(
            DETAIL_KEY,
            async () => detail("failure"),
            SERVE,
            { hash: HASH },
        );
        endPaused.release();
        expect(
            served.mayBeOld,
            "this window's pending end must not hide the other window's re-run that already landed",
        ).toBe(true);
    });

    it("gives window A's end its own stamp when window B's hold landed after A last looked", async () => {
        const disk = memoryDisk();
        let aWaiting!: () => void;
        const aWaits = new Promise<void>((resolve) => (aWaiting = resolve));
        let bLanded!: () => void;
        const bDone = new Promise<void>((resolve) => (bLanded = resolve));
        const window = (sleep: (ms: number) => Promise<void>) => {
            const fences = new CiActionFenceStore(memento(), {
                stamps: new CommitStampFiles(FOLDER, { ...disk, sleep }),
                stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
            });
            stores.push(fences);
            return fences;
        };
        const a = window(async (ms) => {
            disk.advance(ms);
            aWaiting();
            await bDone;
        });
        const b = window(disk.sleep);
        await a.begin(start());

        // B re-runs job 88 and is writing its hold under the lock.
        const bPaused = disk.pauseNext(isTemp);
        const bBegun = b.begin(start({ targetId: "88", runId: "88" }));
        await bPaused.reached;
        // A's re-run fails meanwhile: A's own view of the commit has no hold at all.
        const aEnded = a.fail(REPO, HASH, "77");
        await aWaits;
        const aView = a.stampOf(HASH);
        expect(isHeldStamp(aView), "A's own view, made before B's hold landed").toBe(false);
        bPaused.release();
        await bBegun;
        const bToken = tokenOn(disk);
        bLanded();
        await aEnded;
        await vi.waitFor(() => expect(tokenOn(disk), "A's end landed").not.toBe(bToken));
        await vi.waitFor(() => expect(disk.files.has(LOCK), "A released its lock").toBe(false));

        expect(isHeldStamp(b.stampOf(HASH)), "B's re-run is still starting").toBe(true);
        expect(
            tokenOn(disk),
            "a detail A saved under its own view, which lacked B's hold, must not match the stamp once B's hold expires",
        ).not.toBe(aView);
    });
});

describe("issue #502 item 1: stamp cleanup and a stamp another window renews", () => {
    const FOLDER = join(tmpdir(), "stamps");
    const STAMP = join(FOLDER, `${HASH}.json`);
    const LOCK = join(FOLDER, `${HASH}.lock`);
    const OTHER = join(FOLDER, "def5678.json");
    const KEEP_MS = 1_000;
    const tokenOn = (disk: ReturnType<typeof memoryDisk>) =>
        (JSON.parse(disk.files.get(STAMP)?.text ?? "{}") as { token?: string }).token;
    // Two stamps past the keep age, so with a limit of one cleanup deletes old stamps.
    const oldStamps = () => {
        const disk = memoryDisk();
        disk.files.set(STAMP, { text: JSON.stringify({ token: "old", at: 0 }), at: 0 });
        disk.files.set(OTHER, { text: JSON.stringify({ token: "other", at: 0 }), at: 0 });
        disk.advance(KEEP_MS + 1);
        return disk;
    };
    const deferred = () => {
        let resolve!: () => void;
        const promise = new Promise<void>((done) => (resolve = done));
        return { promise, resolve };
    };
    // Window B re-runs the commit: its update renews the stamp.
    const renew = (disk: ReturnType<typeof memoryDisk>, sleep = disk.sleep) =>
        new CommitStampFiles(FOLDER, { ...disk, sleep }).update(HASH, () => ({
            token: "renewed",
            at: disk.now(),
        }));

    it("keeps a stamp another window renewed after cleanup read it", async () => {
        const disk = oldStamps();
        const paused = deferred();
        const resumes = deferred();
        let readStamp = false;
        // Cleanup's next step on this commit after it read the stamp waits for the renewal.
        const gate = async (path: string) => {
            if (!readStamp || !basename(path).startsWith(HASH)) return;
            readStamp = false;
            paused.resolve();
            await resumes.promise;
        };
        let gated = false;
        const cleaner = new CommitStampFiles(FOLDER, {
            ...disk,
            fileSystem: {
                ...disk.fileSystem,
                readText: (path) => {
                    const text = disk.fileSystem.readText(path);
                    if (path === STAMP && !gated) readStamp = gated = true;
                    return text;
                },
                create: async (path, text) => {
                    await gate(path);
                    await disk.fileSystem.create(path, text);
                },
                rename: async (from, to) => {
                    await gate(from);
                    await disk.fileSystem.rename(from, to);
                },
                remove: async (path) => {
                    await gate(path);
                    await disk.fileSystem.remove(path);
                },
            },
        });
        const cleanup = cleaner.cleanup(KEEP_MS, 1);
        await paused.promise;
        await renew(disk);
        resumes.resolve();
        await cleanup;
        expect(disk.files.has(OTHER), "cleanup still deletes an old stamp nobody renewed").toBe(
            false,
        );
        expect(
            tokenOn(disk),
            "a stamp another window renewed after cleanup read it must not be deleted",
        ).toBe("renewed");
        expect(disk.files.has(LOCK), "cleanup leaves no lock behind").toBe(false);
    });

    it("keeps a stamp another window renews while cleanup is deleting it", async () => {
        const disk = oldStamps();
        const paused = deferred();
        const resumes = deferred();
        const cleaned = deferred();
        const bWaits = deferred();
        const cleaner = new CommitStampFiles(FOLDER, {
            ...disk,
            fileSystem: {
                ...disk.fileSystem,
                // Cleanup is about to delete the stamp and waits there.
                remove: async (path) => {
                    if (path === STAMP) {
                        paused.resolve();
                        await resumes.promise;
                    }
                    await disk.fileSystem.remove(path);
                },
            },
        });
        const cleanup = cleaner.cleanup(KEEP_MS, 1);
        await paused.promise;
        // A lock B finds held is waited on until cleanup has ended.
        const renewal = renew(disk, async (ms) => {
            disk.advance(ms);
            bWaits.resolve();
            await cleaned.promise;
        });
        await Promise.race([renewal, bWaits.promise]);
        resumes.resolve();
        await cleanup;
        cleaned.resolve();
        await renewal;
        expect(disk.files.has(OTHER), "cleanup still deletes an old stamp nobody renewed").toBe(
            false,
        );
        expect(
            tokenOn(disk),
            "a stamp another window renews while cleanup deletes it must survive",
        ).toBe("renewed");
    });

    it("leaves an old stamp alone while another window holds its lock", async () => {
        const disk = oldStamps();
        disk.files.set(LOCK, { text: "window-b", at: disk.now() });
        await new CommitStampFiles(FOLDER, disk).cleanup(KEEP_MS, 1);
        expect(disk.files.has(OTHER), "cleanup still deletes an old stamp nobody renewed").toBe(
            false,
        );
        expect(
            tokenOn(disk),
            "a stamp whose lock another window holds may be mid-renewal and must be kept",
        ).toBe("old");
        expect(disk.files.get(LOCK)?.text, "the other window's live lock is left").toBe("window-b");
    });

    it("removes a lock cleanup left behind once it is stale, with no later update of that commit", async () => {
        const disk = oldStamps();
        // The release can never move the lock, as when a window stops before releasing it.
        await new CommitStampFiles(FOLDER, {
            ...disk,
            fileSystem: {
                ...disk.fileSystem,
                rename: async (from, to) => {
                    if (from === LOCK) throw failure("EBUSY");
                    await disk.fileSystem.rename(from, to);
                },
            },
        }).cleanup(KEEP_MS, 1);
        expect(disk.files.has(LOCK), "the first cleanup left its lock behind").toBe(true);
        disk.advance(STAMP_LOCK_STALE_MS + 1);
        await new CommitStampFiles(FOLDER, disk).cleanup(KEEP_MS, 1_000);
        expect(disk.files.has(LOCK), "a later cleanup removes cleanup's own stale lock").toBe(
            false,
        );
    });

    it("releases the lock and goes on when the delete under it fails", async () => {
        const disk = oldStamps();
        const result = await new CommitStampFiles(FOLDER, {
            ...disk,
            fileSystem: {
                ...disk.fileSystem,
                remove: async (path) => {
                    if (path === STAMP) throw failure("EBUSY");
                    await disk.fileSystem.remove(path);
                },
            },
        })
            .cleanup(KEEP_MS, 1)
            .then(
                () => "done",
                (error: unknown) => String(error),
            );
        expect(result, "a failed delete does not fail the cleanup").toBe("done");
        expect(tokenOn(disk), "the stamp whose delete failed is still there").toBe("old");
        expect(disk.files.has(OTHER), "the other old stamp is still deleted").toBe(false);
        expect(disk.files.has(LOCK), "the lock is released after the failed delete").toBe(false);
    });

    // Codex review of #508: cleanup's stale-lock sweep moves B's fresh replacement lock aside to
    // judge it, Windows refuses both ways of putting it back, and cleanup then takes the empty
    // lock path itself while B is still writing.
    it("keeps a stamp renewed by a window whose lock cleanup moved aside and could not put back", async () => {
        const disk = oldStamps();
        disk.files.set(LOCK, { text: "abandoned", at: disk.now() - STAMP_LOCK_STALE_MS - 1 });
        const sweepReached = deferred();
        const sweepMoves = deferred();
        const renewalReached = deferred();
        const renewalLands = deferred();
        const deleteReached = deferred();
        const deleteLands = deferred();
        let aside: string | undefined;
        let refusedCreate = false;
        const a = new CommitStampFiles(FOLDER, {
            ...disk,
            fileSystem: {
                ...disk.fileSystem,
                // A has judged the abandoned lock stale and waits before moving it aside.
                rename: async (from, to) => {
                    if (from === LOCK && aside === undefined) {
                        aside = to;
                        sweepReached.resolve();
                        await sweepMoves.promise;
                    }
                    if (from === aside && to === LOCK) throw failure("EPERM");
                    await disk.fileSystem.rename(from, to);
                },
                create: async (path, text) => {
                    if (path === LOCK && aside && disk.files.has(aside) && !refusedCreate) {
                        refusedCreate = true;
                        throw failure("EBUSY");
                    }
                    await disk.fileSystem.create(path, text);
                },
                remove: async (path) => {
                    if (path === STAMP) {
                        deleteReached.resolve();
                        await deleteLands.promise;
                    }
                    await disk.fileSystem.remove(path);
                },
            },
        });
        const b = new CommitStampFiles(FOLDER, {
            ...disk,
            fileSystem: {
                ...disk.fileSystem,
                rename: async (from, to) => {
                    if (to === STAMP) {
                        renewalReached.resolve();
                        await renewalLands.promise;
                    }
                    await disk.fileSystem.rename(from, to);
                },
            },
        });
        const cleanup = a.cleanup(KEEP_MS, 1);
        await sweepReached.promise;
        // B takes the abandoned lock over and is writing its re-run's stamp.
        const renewal = b.update(HASH, () => ({ token: "renewed", at: disk.now() }));
        await renewalReached.promise;
        sweepMoves.resolve();
        // Either cleanup's delete is waiting, or cleanup ended without one.
        await Promise.race([deleteReached.promise, cleanup]);
        renewalLands.resolve();
        await renewal;
        deleteLands.resolve();
        await cleanup;
        expect(aside, "cleanup moved B's lock aside").toBeDefined();
        expect(
            tokenOn(disk),
            "a stamp renewed under a lock cleanup moved aside must not be deleted",
        ).toBe("renewed");
    });
});
