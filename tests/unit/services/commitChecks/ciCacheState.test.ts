import { describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";
import {
    ciCacheState,
    deleteGlobalCiCaches,
} from "../../../../src/services/commitChecks/ciCacheState";
import {
    CommitChecksPersistentCache,
    DEFAULT_STORAGE_KEY as SNAPSHOT_CACHE_KEY,
    clearGenerationKey,
} from "../../../../src/services/commitChecks/persistentCache";
import {
    CiDetailPersistentCache,
    DEFAULT_STORAGE_KEY as DETAIL_CACHE_KEY,
} from "../../../../src/services/commitChecks/detailPersistentCache";
import {
    EPOCH_KEY as USUAL_DURATIONS_EPOCH_KEY,
    STORE_KEY as USUAL_DURATIONS_KEY,
    UsualDurationCache,
} from "../../../../src/services/commitChecks/ciTiming";
import { completeDetail, noneSnapshot } from "../../../../src/e2e/ciCacheEchoFixtures";

const PAYLOAD_KEYS = [SNAPSHOT_CACHE_KEY, DETAIL_CACHE_KEY, USUAL_DURATIONS_KEY];
const MARKER_KEYS = [
    clearGenerationKey(SNAPSHOT_CACHE_KEY),
    clearGenerationKey(DETAIL_CACHE_KEY),
    USUAL_DURATIONS_EPOCH_KEY,
];
const SENTINEL_KEY = "intelligit.reviewPrompt.status";

/** A Map-backed memento that records every update call. */
function recordingMemento(initial: Record<string, unknown> = {}) {
    const values = new Map<string, unknown>(Object.entries(initial));
    return {
        values,
        keys: () => [...values.keys()],
        get: vi.fn(<T>(key: string): T | undefined => values.get(key) as T | undefined),
        update: vi.fn(async (key: string, value: unknown) => {
            if (value === undefined) values.delete(key);
            else values.set(key, value);
        }),
    };
}

/** A memento whose every call throws, naming the call, so any use of it fails the test. */
function throwingMemento(): vscode.Memento {
    const refuse = (call: string) => () => {
        throw new Error(`globalState.${call} was used by a CI store`);
    };
    return {
        keys: refuse("keys"),
        get: refuse("get"),
        update: refuse("update"),
    } as unknown as vscode.Memento;
}

function updatedKeys(memento: ReturnType<typeof recordingMemento>): string[] {
    return memento.update.mock.calls.map(([key]) => key);
}

describe("ciCacheState", () => {
    it("puts all three CI stores in workspaceState and never touches globalState", async () => {
        const workspace = recordingMemento();
        const context = { workspaceState: workspace, globalState: throwingMemento() };
        const memento = ciCacheState(context as unknown as vscode.ExtensionContext);
        const snapshots = new CommitChecksPersistentCache(memento);
        const details = new CiDetailPersistentCache(memento);
        const usual = new UsualDurationCache({ store: memento });

        await snapshots.set("snapshot-key", noneSnapshot("t", "s"));
        await details.set("detail-key#detail", completeDetail("t", "d"));
        expect(updatedKeys(workspace)).toContain(SNAPSHOT_CACHE_KEY);
        expect(updatedKeys(workspace)).toContain(DETAIL_CACHE_KEY);

        await usual.get("usual-key", async () => ({ baselineRunId: "1", runMs: 10, jobMs: {} }));
        await vi.waitFor(() => expect(updatedKeys(workspace)).toContain(USUAL_DURATIONS_KEY));

        workspace.update.mockClear();
        await snapshots.clear();
        await details.clear();
        usual.clear();
        // Asserted on the update calls, not on the contents: a clear deletes its payload.
        expect(updatedKeys(workspace)).toContain(clearGenerationKey(SNAPSHOT_CACHE_KEY));
        expect(updatedKeys(workspace)).toContain(clearGenerationKey(DETAIL_CACHE_KEY));
        expect(updatedKeys(workspace)).toContain(USUAL_DURATIONS_EPOCH_KEY);
    });
});

describe("deleteGlobalCiCaches", () => {
    function seededGlobal() {
        return recordingMemento({
            ...Object.fromEntries([...PAYLOAD_KEYS, ...MARKER_KEYS].map((key) => [key, "old"])),
            [SENTINEL_KEY]: "kept",
        });
    }

    it("deletes the old global CI payloads and leaves the markers and other keys", async () => {
        const global = seededGlobal();

        await deleteGlobalCiCaches(global);

        expect(global.get(SNAPSHOT_CACHE_KEY)).toBeUndefined();
        expect(global.get(DETAIL_CACHE_KEY)).toBeUndefined();
        expect(global.get(USUAL_DURATIONS_KEY)).toBeUndefined();
        expect([...global.values.keys()].sort()).toEqual([...MARKER_KEYS, SENTINEL_KEY].sort());
    });

    it("writes nothing when no old key is present", async () => {
        const global = recordingMemento({ [SENTINEL_KEY]: "kept" });

        await deleteGlobalCiCaches(global);

        expect(global.update).not.toHaveBeenCalled();
    });

    it("keeps deleting after one delete fails, and the next activation deletes what was left", async () => {
        const global = seededGlobal();
        const update = global.update.getMockImplementation()!;
        global.update.mockImplementation(async (key: string, value: unknown) => {
            if (key === SNAPSHOT_CACHE_KEY) throw new Error("storage unavailable");
            await update(key, value);
        });

        await expect(deleteGlobalCiCaches(global)).resolves.toBeUndefined();

        expect(global.get(SNAPSHOT_CACHE_KEY)).toBe("old");
        expect(global.get(DETAIL_CACHE_KEY)).toBeUndefined();
        expect(global.get(USUAL_DURATIONS_KEY)).toBeUndefined();
        for (const marker of MARKER_KEYS) expect(global.get(marker)).toBe("old");

        global.update.mockImplementation(update);
        await deleteGlobalCiCaches(global);

        expect(global.get(SNAPSHOT_CACHE_KEY)).toBeUndefined();
        expect([...global.values.keys()].sort()).toEqual([...MARKER_KEYS, SENTINEL_KEY].sort());
    });
});
