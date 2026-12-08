// Tests for the CI cache slow-echo probe (src/e2e/ciCacheEcho.ts). The probe drives the real CI
// stores over the memento production picks; these tests hand it fake mementos that misbehave
// the way VS Code's echo does, so the probe's detector and its guards are proven here, not only
// in the E2E spec.

import type * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The probe shares helpers with the globalState echo probe, which uses `vscode` only in a spec.
vi.mock("vscode", () => ({}));
// Lets one test hand the real detail store a fixture it refuses (E9).
const fixtureOverride = vi.hoisted(() => ({ incompleteDetail: false }));
vi.mock("../../../src/e2e/ciCacheEchoFixtures", async (importOriginal) => {
    const real = await importOriginal<typeof import("../../../src/e2e/ciCacheEchoFixtures")>();
    return {
        ...real,
        completeDetail: (tag: string, name: string) => ({
            ...real.completeDetail(tag, name),
            ...(fixtureOverride.incompleteDetail && { complete: false }),
        }),
    };
});

import { runCiCacheEchoTrials } from "../../../src/e2e/ciCacheEcho";
import { ciCacheState } from "../../../src/services/commitChecks/ciCacheState";
import {
    DEFAULT_STORAGE_KEY as SNAPSHOT_CACHE_KEY,
    clearGenerationKey,
} from "../../../src/services/commitChecks/persistentCache";
import { DEFAULT_STORAGE_KEY as DETAIL_CACHE_KEY } from "../../../src/services/commitChecks/detailPersistentCache";

const GENERATION_KEY = clearGenerationKey(SNAPSHOT_CACHE_KEY);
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
    fixtureOverride.incompleteDetail = false;
});

afterEach(() => {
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

    it("throws when a store refuses the fixture", async () => {
        fixtureOverride.incompleteDetail = true;
        const memento = fakeMemento();

        await expect(settle(runCiCacheEchoTrials(contextOver(memento), CONFIG))).rejects.toThrow(
            `CI cache echo probe: details.set did not take effect on ${DETAIL_CACHE_KEY}; ` +
                "the probe's fixture is not persistable",
        );
    });

    it("refuses a non-empty CI store", async () => {
        const saved = { schemaVersion: 2, entries: [], unconfirmed: {}, generation: undefined };
        const memento = fakeMemento({ [SNAPSHOT_CACHE_KEY]: saved });

        await expect(settle(runCiCacheEchoTrials(contextOver(memento), CONFIG))).rejects.toThrow(
            "CI cache echo probe: the CI cache already holds data; run it only on a fresh E2E workspace",
        );
        expect(memento.update).not.toHaveBeenCalled();
        expect(memento.get(SNAPSHOT_CACHE_KEY)).toBe(saved);
    });
});
