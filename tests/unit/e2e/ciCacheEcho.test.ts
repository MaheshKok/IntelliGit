// Tests for the CI cache slow-echo probe (src/e2e/ciCacheEcho.ts). The probe drives the real CI
// stores over the memento production picks; these tests hand it fake mementos that misbehave
// the way VS Code's echo does, so the probe's detector and its guards are proven here, not only
// in the E2E spec.

import type * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The probe shares helpers with the globalState echo probe, which uses `vscode` only in a spec.
vi.mock("vscode", () => ({}));
// Lets one test hand the real detail store a fixture it refuses (E9): the detail written under
// the named probe step ("base", "A", "B") is made incomplete.
// `fromCall` limits that to the named step's calls from the nth on (1-based; default: every call).
// `silent` makes the store refuse it without any memento update (an "unavailable" answer), instead
// of removing the entry the key already holds.
// `unavailableSnapshot` makes the snapshot written under the named step one the real snapshot
// store refuses without any memento update.
const fixtureOverride = vi.hoisted(() => ({
    incompleteDetail: undefined as string | undefined,
    fromCall: 1,
    silent: false,
    calls: {} as Record<string, number>,
    unavailableSnapshot: undefined as string | undefined,
}));
vi.mock("../../../src/e2e/ciCacheEchoFixtures", async (importOriginal) => {
    const real = await importOriginal<typeof import("../../../src/e2e/ciCacheEchoFixtures")>();
    return {
        ...real,
        noneSnapshot: (tag: string, name: string) => ({
            ...real.noneSnapshot(tag, name),
            ...(fixtureOverride.unavailableSnapshot === name && { state: "unavailable" as const }),
        }),
        completeDetail: (tag: string, name: string) => {
            const call = (fixtureOverride.calls[name] = (fixtureOverride.calls[name] ?? 0) + 1);
            return {
                ...real.completeDetail(tag, name),
                ...(fixtureOverride.incompleteDetail === name &&
                    call >= fixtureOverride.fromCall && {
                        complete: false,
                        ...(fixtureOverride.silent && { outcome: "unavailable" as const }),
                    }),
            };
        },
    };
});

// The snapshot store's `clear()` writes `randomUUID()` as its new generation; a test can replace it.
// One entry per clear, in order; once it runs out, a clear writes no generation at all.
const generationOverride = vi.hoisted(() => ({
    sequence: undefined as (string | undefined)[] | undefined,
}));
vi.mock("node:crypto", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:crypto")>();
    return {
        ...real,
        randomUUID: () =>
            generationOverride.sequence ? generationOverride.sequence.shift() : real.randomUUID(),
    };
});

import { runCiCacheEchoTrials } from "../../../src/e2e/ciCacheEcho";
import { ciCacheState } from "../../../src/services/commitChecks/ciCacheState";
import {
    CommitChecksPersistentCache,
    DEFAULT_STORAGE_KEY as SNAPSHOT_CACHE_KEY,
    clearGenerationKey,
} from "../../../src/services/commitChecks/persistentCache";
import {
    CiDetailPersistentCache,
    DEFAULT_STORAGE_KEY as DETAIL_CACHE_KEY,
} from "../../../src/services/commitChecks/detailPersistentCache";

const GENERATION_KEY = clearGenerationKey(SNAPSHOT_CACHE_KEY);
const DETAIL_GENERATION_KEY = clearGenerationKey(DETAIL_CACHE_KEY);
const SNAPSHOT_SET_REFUSED =
    `CI cache echo probe: snapshots.set did not take effect on ${SNAPSHOT_CACHE_KEY}; ` +
    "the probe's fixture is not persistable";
const SNAPSHOT_CLEAR_REFUSED =
    `CI cache echo probe: snapshots.clear did not take effect on ${GENERATION_KEY}; ` +
    "the probe's fixture is not persistable";
const CONFIG = { run: "u", delays: [200], perDelay: 2 };

type Transform = (key: string, value: unknown, values: Map<string, unknown>) => unknown;

/** Map-backed memento; `transform` returns the value a write really leaves behind. */
function fakeMemento(seed: Record<string, unknown> = {}, transform?: Transform) {
    const values = new Map<string, unknown>(Object.entries(seed));
    return {
        get: vi.fn((key: string) => values.get(key)),
        update: vi.fn(async (key: string, value: unknown) => {
            const stored = transform ? transform(key, value, values) : value;
            if (stored === undefined) values.delete(key);
            else values.set(key, stored);
        }),
        keys: () => [...values.keys()],
        setKeysForSync: () => undefined,
    };
}

type FakeMemento = ReturnType<typeof fakeMemento>;
type ProbeContext = Pick<vscode.ExtensionContext, "globalState" | "workspaceState">;

/** Both scopes are the same fake, so the tests hold whichever scope `ciCacheState` picks. */
function contextOver(memento: FakeMemento): ProbeContext {
    return { globalState: memento, workspaceState: memento } as unknown as ProbeContext;
}

function entryKeys(value: unknown): string[] {
    return ((value as { entries?: { key: string }[] } | undefined)?.entries ?? []).map(
        (entry) => entry.key,
    );
}

/** Runs the probe to its end under fake timers, keeping a rejection for the caller. */
async function settle<T>(promise: Promise<T>): Promise<T> {
    const outcome = promise.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.runAllTimersAsync();
    const result = await outcome;
    if (!result.ok) throw result.error;
    return result.value;
}

beforeEach(() => {
    vi.useFakeTimers();
    fixtureOverride.incompleteDetail = undefined;
    fixtureOverride.fromCall = 1;
    fixtureOverride.silent = false;
    fixtureOverride.calls = {};
    fixtureOverride.unavailableSnapshot = undefined;
    generationOverride.sequence = undefined;
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe("runCiCacheEchoTrials", () => {
    it("runs perDelay trials per delay with zero losses on a faithful memento", async () => {
        const memento = fakeMemento();
        const summary = await settle(runCiCacheEchoTrials(contextOver(memento), CONFIG));

        expect(summary.trials).toBe(2);
        expect(summary.delayMs).toEqual([200]);
        expect(summary.staleAtC).toBe(0);
        expect(summary.losses).toEqual([]);
        // The probe writes through the memento production picks, and clears it when done.
        expect(memento.update).toHaveBeenCalledWith(DETAIL_CACHE_KEY, expect.anything());
        expect(ciCacheState(contextOver(memento)).get(SNAPSHOT_CACHE_KEY)).toBeUndefined();
        expect(ciCacheState(contextOver(memento)).get(DETAIL_CACHE_KEY)).toBeUndefined();
    });

    it("reports a rolled-back detail write", async () => {
        // Like the echo: the generation write after a detail write brings the older detail back.
        let rollback: { previous: unknown } | undefined;
        const memento = fakeMemento({}, (key, value, values) => {
            if (key === DETAIL_CACHE_KEY) rollback = { previous: values.get(DETAIL_CACHE_KEY) };
            if (key === GENERATION_KEY && rollback) {
                values.set(DETAIL_CACHE_KEY, rollback.previous);
                rollback = undefined;
            }
            return value;
        });

        const summary = await settle(runCiCacheEchoTrials(contextOver(memento), CONFIG));

        expect(summary.trials).toBe(2);
        expect(summary.losses).toEqual([
            expect.objectContaining({
                trial: "u:d200:0",
                delay: 200,
                key: "detail",
                expected: "u:d200:0:B",
                equals: "u:d200:0:base",
            }),
            expect.objectContaining({
                trial: "u:d200:1",
                delay: 200,
                key: "detail",
                expected: "u:d200:1:B",
                equals: "u:d200:1:base",
            }),
        ]);
        expect(summary.losses[0].gotEntryKeys).toEqual(["u:d200:0:base#detail"]);
        // Labels and entry keys only: a raw payload would copy cached CI data into test output.
        expect(JSON.stringify(summary.losses)).not.toContain("otherChecksCoverage");
    });

    it("a valid write whose read-back has already rolled back is a loss, not a fixture error", async () => {
        // B's write is accepted, then the memento already reads the value from before it.
        const memento = fakeMemento({}, (key, value, values) =>
            key === DETAIL_CACHE_KEY &&
            entryKeys(value).some((entry) => entry.endsWith(":B#detail"))
                ? values.get(DETAIL_CACHE_KEY)
                : value,
        );

        const summary = await settle(
            runCiCacheEchoTrials(contextOver(memento), { ...CONFIG, perDelay: 1 }),
        );

        expect(summary.staleAtC).toBe(1);
        expect(summary.losses).toEqual([
            expect.objectContaining({
                trial: "u:d200:0",
                key: "detail",
                expected: "u:d200:0:B",
                equals: "u:d200:0:base",
            }),
        ]);
    });

    it("keeps B as the intended value when the memento changes B's write argument in place", async () => {
        // The memento keeps the very object it was handed and then drops B's entry from it, so
        // only the recorder's own copy still says what B wrote.
        const memento = fakeMemento({}, (key, value) => {
            const payload = value as { entries?: { key: string }[] } | undefined;
            if (key === DETAIL_CACHE_KEY && payload?.entries) {
                payload.entries = payload.entries.filter(
                    (entry) => !entry.key.endsWith(":B#detail"),
                );
            }
            return value;
        });

        const summary = await settle(
            runCiCacheEchoTrials(contextOver(memento), { ...CONFIG, perDelay: 1 }),
        );

        expect(summary.losses).toEqual([
            expect.objectContaining({
                trial: "u:d200:0",
                key: "detail",
                expected: "u:d200:0:B",
                gotEntryKeys: ["u:d200:0:base#detail"],
            }),
        ]);
    });

    it("throws when a store refuses the fixture", async () => {
        fixtureOverride.incompleteDetail = "base";
        const memento = fakeMemento();

        await expect(settle(runCiCacheEchoTrials(contextOver(memento), CONFIG))).rejects.toThrow(
            `CI cache echo probe: details.set did not take effect on ${DETAIL_CACHE_KEY}; ` +
                "the probe's fixture is not persistable",
        );
    });

    it("rejects an unpersistable B fixture when a repeated delay reuses the entry key", async () => {
        // Two trials share the tag `u:d200:0`, so the second B's entry key is already in the payload
        // from the first; only a fresh update proves the second write took effect.
        fixtureOverride.incompleteDetail = "B";
        fixtureOverride.fromCall = 2;
        fixtureOverride.silent = true;
        const memento = fakeMemento();

        await expect(
            settle(
                runCiCacheEchoTrials(contextOver(memento), {
                    ...CONFIG,
                    delays: [200, 200],
                    perDelay: 1,
                }),
            ),
        ).rejects.toThrow(
            `CI cache echo probe: details.set did not take effect on ${DETAIL_CACHE_KEY}; ` +
                "the probe's fixture is not persistable",
        );
    });

    it.each<[string, (string | undefined)[]]>([
        ["the base clear leaves no generation behind", [undefined]],
        ["step C's clear leaves no generation behind", ["first", undefined]],
        ["step C's clear leaves the generation unchanged", ["same", "same"]],
    ])("throws when %s", async (_name, sequence) => {
        // The cleanup's two clears get valid generations, so only the trial's clear can refuse.
        generationOverride.sequence = [...sequence, "cleanup-snapshot", "cleanup-detail"];

        // One trial only: a second trial's base clear would throw whatever C's clear did.
        await expect(
            settle(runCiCacheEchoTrials(contextOver(fakeMemento()), { ...CONFIG, perDelay: 1 })),
        ).rejects.toThrow(
            `CI cache echo probe: snapshots.clear did not take effect on ${GENERATION_KEY}; ` +
                "the probe's fixture is not persistable",
        );
    });

    it("throws when the base clear writes a generation but never deletes the snapshot payload", async () => {
        // At baseline the recorded payload is already undefined, so only a fresh delete proves it.
        const realClear = CommitChecksPersistentCache.prototype.clear;
        let clears = 0;
        vi.spyOn(CommitChecksPersistentCache.prototype, "clear").mockImplementation(async function (
            this: CommitChecksPersistentCache,
        ) {
            if (++clears > 1) return realClear.call(this);
            const state = (this as unknown as { state: vscode.Memento }).state;
            await state.update(GENERATION_KEY, "generation-only");
        });

        await expect(
            settle(runCiCacheEchoTrials(contextOver(fakeMemento()), { ...CONFIG, perDelay: 1 })),
        ).rejects.toThrow(
            `CI cache echo probe: snapshots.clear did not take effect on ${GENERATION_KEY}; ` +
                "the probe's fixture is not persistable",
        );
    });

    it("attempts detail cleanup when snapshot cleanup itself fails after B throws", async () => {
        fixtureOverride.incompleteDetail = "B";
        let generationWrites = 0;
        const memento = fakeMemento({}, (key, value) => {
            // The first generation write is the trial's own clear; the next is the cleanup's.
            if (key === GENERATION_KEY && ++generationWrites > 1) throw new Error("clear failed");
            return value;
        });

        // The trial's own error is the one reported, not the cleanup's.
        await expect(settle(runCiCacheEchoTrials(contextOver(memento), CONFIG))).rejects.toThrow(
            `CI cache echo probe: details.set did not take effect on ${DETAIL_CACHE_KEY}`,
        );
        expect(memento.get(DETAIL_CACHE_KEY)).toBeUndefined();
    });

    it("reports a cleanup failure when the trials themselves succeeded", async () => {
        let generationWrites = 0;
        const memento = fakeMemento({}, (key, value) => {
            // Writes: the trial's base clear, its C clear, then the cleanup's.
            if (key === GENERATION_KEY && ++generationWrites > 2) throw new Error("clear failed");
            return value;
        });

        await expect(
            settle(runCiCacheEchoTrials(contextOver(memento), { ...CONFIG, perDelay: 1 })),
        ).rejects.toThrow("clear failed");
        expect(memento.get(DETAIL_CACHE_KEY)).toBeUndefined();
    });

    /** After cleanup deletes the detail payload, an echo 20 ms later brings the fixture back. */
    function restoreDetailAfterCleanup(transform?: Transform): Transform {
        return (key, value, values) => {
            const stored = transform ? transform(key, value, values) : value;
            // Only cleanup clears the detail store, so this delete is cleanup's.
            if (key === DETAIL_CACHE_KEY && value === undefined) {
                const fixture = values.get(DETAIL_CACHE_KEY);
                setTimeout(() => values.set(DETAIL_CACHE_KEY, fixture), 20);
            }
            return stored;
        };
    }

    it("reports a cleanup failure when an echo brings a fixture back after cleanup", async () => {
        const memento = fakeMemento({}, restoreDetailAfterCleanup());

        await expect(
            settle(runCiCacheEchoTrials(contextOver(memento), { ...CONFIG, perDelay: 1 })),
        ).rejects.toThrow(
            `CI cache echo probe: cleanup did not last; a probe payload came back on ${DETAIL_CACHE_KEY}`,
        );
    });

    /** After cleanup deletes the snapshot payload, an echo 20 ms later brings the last fixture back. */
    function restoreSnapshotAfterCleanup(): Transform {
        let deletes = 0;
        let fixture: unknown;
        return (key, value, values) => {
            if (key !== SNAPSHOT_CACHE_KEY) return value;
            // Step C's clear already deleted the payload, so the echo brings back the last one saved.
            if (value !== undefined) fixture = value;
            // With one trial the snapshot payload is deleted by the base clear, step C's clear,
            // then cleanup, so the third delete is cleanup's.
            else if (++deletes === 3) setTimeout(() => values.set(SNAPSHOT_CACHE_KEY, fixture), 20);
            return value;
        };
    }

    it("reports a cleanup failure when an echo brings only the snapshot fixture back after cleanup", async () => {
        const memento = fakeMemento({}, restoreSnapshotAfterCleanup());

        await expect(
            settle(runCiCacheEchoTrials(contextOver(memento), { ...CONFIG, perDelay: 1 })),
        ).rejects.toThrow(
            `CI cache echo probe: cleanup did not last; a probe payload came back on ${SNAPSHOT_CACHE_KEY}`,
        );
        expect(memento.get(DETAIL_CACHE_KEY)).toBeUndefined();
    });

    it("still reports the losses when an echo also brings a fixture back after cleanup", async () => {
        // The losses are what the run shows, so the cleanup failure comes with them, not instead.
        let rollback: { previous: unknown } | undefined;
        const memento = fakeMemento(
            {},
            restoreDetailAfterCleanup((key, value, values) => {
                if (key === DETAIL_CACHE_KEY && value !== undefined)
                    rollback = { previous: values.get(DETAIL_CACHE_KEY) };
                if (key === GENERATION_KEY && rollback) {
                    values.set(DETAIL_CACHE_KEY, rollback.previous);
                    rollback = undefined;
                }
                return value;
            }),
        );

        const summary = await settle(
            runCiCacheEchoTrials(contextOver(memento), { ...CONFIG, perDelay: 1 }),
        );

        expect(summary.losses).toEqual([
            expect.objectContaining({ key: "detail", expected: "u:d200:0:B" }),
        ]);
        expect(summary.cleanupFailure).toBe(
            `CI cache echo probe: cleanup did not last; a probe payload came back on ${DETAIL_CACHE_KEY}`,
        );
    });

    it("keeps faithful storage loss-free with two overlapping seed requests", async () => {
        const memento = fakeMemento();
        const context = contextOver(memento);

        const [first, second] = await settle(
            Promise.all([
                runCiCacheEchoTrials(context, { ...CONFIG, run: "p", perDelay: 1 }),
                runCiCacheEchoTrials(context, { ...CONFIG, run: "q", perDelay: 1 }),
            ]),
        );

        expect(first.losses).toEqual([]);
        expect(second.losses).toEqual([]);
        expect(first.trials + second.trials).toBe(2);
    });

    it("waits out each settle before the next write and the final read", async () => {
        const base = fakeMemento();
        const names: Record<string, string> = {
            [SNAPSHOT_CACHE_KEY]: "snapshot",
            [DETAIL_CACHE_KEY]: "detail",
            [GENERATION_KEY]: "generation",
        };
        const writes: string[] = [];
        const reads: string[] = [];
        const memento = {
            ...base,
            get: vi.fn((key: string) => {
                reads.push(`${names[key]}@${Date.now()}`);
                return base.get(key);
            }),
            update: vi.fn((key: string, value: unknown) => {
                writes.push(`${names[key]}@${Date.now()}`);
                return base.update(key, value);
            }),
        };
        const start = Date.now();

        await settle(runCiCacheEchoTrials(contextOver(memento), { ...CONFIG, perDelay: 1 }));

        const at = (log: string[], name: string) =>
            log
                .filter((line) => line.startsWith(`${name}@`))
                .map((line) => +line.split("@")[1] - start);
        // Baseline at 0; A after the 1500 ms settle; B `delay` later; C 40 ms after B.
        expect(at(writes, "detail").slice(0, 2)).toEqual([0, 1700]);
        expect(at(writes, "snapshot")).toContain(1500);
        expect(at(writes, "generation").slice(0, 2)).toEqual([0, 1740]);
        // The stale check reads at C's start; the loss check reads 1500 ms after C.
        expect(at(reads, "detail")).toEqual(expect.arrayContaining([1740, 3240]));
        expect(at(reads, "generation")).toContain(3240);
        expect(at(reads, "snapshot")).toContain(3240);
    });

    it("throws when the snapshot store refuses the fixture", async () => {
        fixtureOverride.unavailableSnapshot = "A";

        await expect(
            settle(runCiCacheEchoTrials(contextOver(fakeMemento()), CONFIG)),
        ).rejects.toThrow(SNAPSHOT_SET_REFUSED);
    });

    type SnapshotSet = CommitChecksPersistentCache["set"];

    /** Replaces the snapshot store's `set` for step A's key; every other key is the real set. */
    function overrideSnapshotSetA(
        override: (realSet: SnapshotSet, ...args: Parameters<SnapshotSet>) => Promise<void>,
        alsoAfterBase?: true,
    ) {
        const realSet = CommitChecksPersistentCache.prototype.set;
        vi.spyOn(CommitChecksPersistentCache.prototype, "set").mockImplementation(async function (
            this: CommitChecksPersistentCache,
            key,
            ...rest
        ) {
            const real: SnapshotSet = (...args) => realSet.apply(this, args);
            if (key.endsWith(":A")) return override(real, key, ...rest);
            await real(key, ...rest);
            if (alsoAfterBase && key.endsWith(":base"))
                await real(key.replace(/:base$/, ":A"), ...rest);
        });
    }

    it("throws when a snapshot set issues no update although the payload already names its key", async () => {
        // A store that skips a write it thinks it already made: the base write saved A's entry too.
        overrideSnapshotSetA(async () => undefined, true);

        await expect(
            settle(runCiCacheEchoTrials(contextOver(fakeMemento()), { ...CONFIG, perDelay: 1 })),
        ).rejects.toThrow(SNAPSHOT_SET_REFUSED);
    });

    it("throws when a snapshot set updates the payload without its key", async () => {
        overrideSnapshotSetA((real, key, ...rest) => real(`${key}:elsewhere`, ...rest));

        await expect(
            settle(runCiCacheEchoTrials(contextOver(fakeMemento()), { ...CONFIG, perDelay: 1 })),
        ).rejects.toThrow(SNAPSHOT_SET_REFUSED);
    });

    it("rejects a B detail the store removes instead of saving when a repeated delay reuses the entry key", async () => {
        // The second B's entry key is already saved, so the store's refusal is a fresh update that
        // removes it: only the entry-present check sees it.
        fixtureOverride.incompleteDetail = "B";
        fixtureOverride.fromCall = 2;
        const memento = fakeMemento();

        await expect(
            settle(
                runCiCacheEchoTrials(contextOver(memento), {
                    ...CONFIG,
                    delays: [200, 200],
                    perDelay: 1,
                }),
            ),
        ).rejects.toThrow(
            `CI cache echo probe: details.set did not take effect on ${DETAIL_CACHE_KEY}; ` +
                "the probe's fixture is not persistable",
        );
    });

    it("throws when the base clear writes an empty snapshot payload instead of deleting it", async () => {
        const realClear = CommitChecksPersistentCache.prototype.clear;
        let clears = 0;
        vi.spyOn(CommitChecksPersistentCache.prototype, "clear").mockImplementation(async function (
            this: CommitChecksPersistentCache,
        ) {
            if (++clears > 1) return realClear.call(this);
            const state = (this as unknown as { state: vscode.Memento }).state;
            await state.update(GENERATION_KEY, "fresh-generation");
            await state.update(SNAPSHOT_CACHE_KEY, { entries: [] });
        });

        await expect(
            settle(runCiCacheEchoTrials(contextOver(fakeMemento()), { ...CONFIG, perDelay: 1 })),
        ).rejects.toThrow(SNAPSHOT_CLEAR_REFUSED);
    });

    it("reports a rolled-back generation write as a loss with no entry keys", async () => {
        // The trial's second generation write is C's; the memento keeps the base clear's value.
        let generationWrites = 0;
        const memento = fakeMemento({}, (key, value, values) =>
            key === GENERATION_KEY && ++generationWrites === 2 ? values.get(GENERATION_KEY) : value,
        );

        const summary = await settle(
            runCiCacheEchoTrials(contextOver(memento), { ...CONFIG, perDelay: 1 }),
        );

        expect(summary.losses).toEqual([
            {
                trial: "u:d200:0",
                delay: 200,
                key: "generation",
                expected: "u:d200:0:C",
                equals: "u:d200:0:base",
                gotEntryKeys: [],
            },
        ]);
    });

    it("throws when the detail cleanup leaves the detail payload behind", async () => {
        // A clear that resolves without deleting anything would make the next seed refuse the cache.
        vi.spyOn(CiDetailPersistentCache.prototype, "clear").mockResolvedValue(undefined);
        const memento = fakeMemento();

        await expect(
            settle(runCiCacheEchoTrials(contextOver(memento), { ...CONFIG, perDelay: 1 })),
        ).rejects.toThrow(
            `CI cache echo probe: details.clear did not take effect on ${DETAIL_GENERATION_KEY}; ` +
                "the probe's fixture is not persistable",
        );
        expect(memento.get(DETAIL_CACHE_KEY)).toBeDefined();
    });

    it("throws when the snapshot cleanup issues no delete, and still clears the details", async () => {
        // Writes: the trial's base clear and its C clear are real; the cleanup's does nothing.
        const realClear = CommitChecksPersistentCache.prototype.clear;
        let clears = 0;
        vi.spyOn(CommitChecksPersistentCache.prototype, "clear").mockImplementation(async function (
            this: CommitChecksPersistentCache,
        ) {
            if (++clears <= 2) return realClear.call(this);
        });
        const memento = fakeMemento();

        await expect(
            settle(runCiCacheEchoTrials(contextOver(memento), { ...CONFIG, perDelay: 1 })),
        ).rejects.toThrow(SNAPSHOT_CLEAR_REFUSED);
        expect(clears).toBe(3);
        expect(memento.get(DETAIL_CACHE_KEY)).toBeUndefined();
    });

    it.each([
        ["snapshot", SNAPSHOT_CACHE_KEY],
        ["detail", DETAIL_CACHE_KEY],
    ])("refuses a CI store that holds only a %s payload", async (_name, key) => {
        const saved = { schemaVersion: 2, entries: [], unconfirmed: {}, generation: undefined };
        const memento = fakeMemento({ [key]: saved });

        await expect(settle(runCiCacheEchoTrials(contextOver(memento), CONFIG))).rejects.toThrow(
            "CI cache echo probe: the CI cache already holds data; run it only on a fresh E2E workspace",
        );
        expect(memento.update).not.toHaveBeenCalled();
        expect(memento.get(key)).toBe(saved);
    });
});
