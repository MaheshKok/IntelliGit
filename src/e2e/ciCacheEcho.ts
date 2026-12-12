// E2E-only regression probe for the CI caches' slow echo. VS Code can replace the extension
// host's whole globalState copy with an older one, and a write made in that window saves the old
// copy for good. Reached only through the E2E control channel (its three-gate check), so a
// shipped install never runs it. Unlike globalStateEcho.ts it deliberately writes the production
// CI keys, through real store instances over the memento production picks (ciCacheState).

import type * as vscode from "vscode";
import { ciCacheState } from "../services/commitChecks/ciCacheState";
import {
    CiDetailPersistentCache,
    DEFAULT_STORAGE_KEY as DETAIL_CACHE_KEY,
} from "../services/commitChecks/detailPersistentCache";
import {
    CommitChecksPersistentCache,
    DEFAULT_STORAGE_KEY as SNAPSHOT_CACHE_KEY,
    clearGenerationKey,
} from "../services/commitChecks/persistentCache";
import { CI_CACHE_ECHO_TRIGGER_KEY } from "./allowlist";
import { completeDetail, noneSnapshot } from "./ciCacheEchoFixtures";
import { readConfig, same, sleep } from "./globalStateEcho";

/** G9's settle: long enough for every echo of a trial to land before it is checked. */
const SETTLE_MS = 1500;
/** G9's gap between B and C, so C starts while B's echo may still be on its way. */
const GAP_BEFORE_C_MS = 40;
const GENERATION_KEY = clearGenerationKey(SNAPSHOT_CACHE_KEY);

/** Which of the three keys a trial writes lost its value. */
type ProbeKey = "detail" | "generation" | "snapshot";

const MEMENTO_KEYS: Readonly<Record<ProbeKey, string>> = {
    detail: DETAIL_CACHE_KEY,
    generation: GENERATION_KEY,
    snapshot: SNAPSHOT_CACHE_KEY,
};

/** One key whose value after a trial's settle is not the value the trial gave it last. */
interface CiCacheEchoLoss {
    trial: string;
    delay: number;
    key: ProbeKey;
    /** Label of the probe write whose value the key should hold. */
    expected: string;
    /** Label of the earlier probe write whose value the key holds (the echo's fingerprint), or "none". */
    equals: string;
    /** Entry keys of the payload the key holds; raw payloads are never returned. */
    gotEntryKeys: string[];
}

/** What one run of the trials saw. */
export interface CiCacheEchoSummary {
    trials: number;
    delayMs: number[];
    /** Trials whose detail write had already lost its value when C started. */
    staleAtC: number;
    losses: CiCacheEchoLoss[];
    /** Set when a probe payload came back after cleanup in a run that also lost values; with no losses that failure is thrown instead. */
    cleanupFailure?: string;
}

/**
 * Records every value a store hands the memento, as the store handed it. Expected values come
 * from here, never from reading the memento back: a read-back could already see an echo.
 */
class RecordingMemento {
    private readonly intended = new Map<string, unknown>();
    private readonly labelled = new Map<string, { label: string; value: unknown }[]>();
    private readonly updates = new Map<string, number>();

    constructor(private readonly memento: vscode.Memento) {}

    get<T>(key: string): T | undefined {
        return this.memento.get<T>(key);
    }

    update(key: string, value: unknown): Thenable<void> {
        this.intended.set(key, structuredClone(value));
        this.updates.set(key, this.updateCount(key) + 1);
        return this.memento.update(key, value);
    }

    intendedValue(key: string): unknown {
        return this.intended.get(key);
    }

    /** How many values a store has handed over for `key`; an entry key alone can survive from an earlier trial. */
    updateCount(key: string): number {
        return this.updates.get(key) ?? 0;
    }

    /** Names the value last handed over for `key`, so a later mismatch can say which write it is. */
    label(key: string, label: string): unknown {
        const value = this.intended.get(key);
        this.labelled.set(key, [...(this.labelled.get(key) ?? []), { label, value }]);
        return value;
    }

    labelOf(key: string, value: unknown): string {
        const match = [...(this.labelled.get(key) ?? [])]
            .reverse()
            .find((entry) => same(entry.value, value));
        return match?.label ?? "none";
    }
}

interface Probe {
    recorder: RecordingMemento;
    snapshots: CommitChecksPersistentCache;
    details: CiDetailPersistentCache;
}

function entryKeys(value: unknown): string[] {
    const entries = (value as { entries?: unknown } | undefined)?.entries;
    if (!Array.isArray(entries)) return [];
    return entries
        .map((entry) => (entry as { key?: unknown }).key)
        .filter((key): key is string => typeof key === "string");
}

function notPersistable(operation: string, key: string): Error {
    return new Error(
        `CI cache echo probe: ${operation} did not take effect on ${key}; the probe's fixture is not persistable`,
    );
}

/** Saves one no-check snapshot and returns the payload value it was saved as. */
async function setSnapshot(probe: Probe, tag: string, name: string): Promise<unknown> {
    const key = `${tag}:${name}`;
    const before = probe.recorder.updateCount(SNAPSHOT_CACHE_KEY);
    await probe.snapshots.set(key, noneSnapshot(tag, name));
    if (
        probe.recorder.updateCount(SNAPSHOT_CACHE_KEY) === before ||
        !entryKeys(probe.recorder.intendedValue(SNAPSHOT_CACHE_KEY)).includes(key)
    ) {
        throw notPersistable("snapshots.set", SNAPSHOT_CACHE_KEY);
    }
    return probe.recorder.label(SNAPSHOT_CACHE_KEY, key);
}

/** Saves one complete detail and returns the payload value it was saved as. */
async function setDetail(probe: Probe, tag: string, name: string): Promise<unknown> {
    const key = `${tag}:${name}#detail`;
    const before = probe.recorder.updateCount(DETAIL_CACHE_KEY);
    await probe.details.set(key, completeDetail(tag, name));
    if (
        probe.recorder.updateCount(DETAIL_CACHE_KEY) === before ||
        !entryKeys(probe.recorder.intendedValue(DETAIL_CACHE_KEY)).includes(key)
    ) {
        throw notPersistable("details.set", DETAIL_CACHE_KEY);
    }
    return probe.recorder.label(DETAIL_CACHE_KEY, `${tag}:${name}`);
}

/** Clears one store and checks it wrote a new generation and a fresh delete of its payload. */
async function clearStore(
    probe: Probe,
    store: { clear(): Promise<void> },
    payloadKey: string,
    operation: string,
): Promise<void> {
    const generationKey = clearGenerationKey(payloadKey);
    const before = probe.recorder.intendedValue(generationKey);
    // At baseline the recorded payload is already undefined, so only a fresh delete proves it.
    const payloadUpdates = probe.recorder.updateCount(payloadKey);
    await store.clear();
    const generation = probe.recorder.intendedValue(generationKey);
    if (
        generation === undefined ||
        same(generation, before) ||
        probe.recorder.updateCount(payloadKey) === payloadUpdates ||
        probe.recorder.intendedValue(payloadKey) !== undefined
    ) {
        throw notPersistable(operation, generationKey);
    }
}

/** Clears the snapshot store and returns the new generation it wrote. */
async function clearSnapshots(probe: Probe, label: string): Promise<unknown> {
    await clearStore(probe, probe.snapshots, SNAPSHOT_CACHE_KEY, "snapshots.clear");
    probe.recorder.label(SNAPSHOT_CACHE_KEY, label);
    return probe.recorder.label(GENERATION_KEY, label);
}

/**
 * G9's trial through the real stores: A, B and C each write a different key (snapshot payload,
 * detail payload, snapshot generation) at 0, `delay` and `delay` + 40 ms.
 */
async function runTrial(probe: Probe, tag: string, delay: number) {
    await clearSnapshots(probe, `${tag}:base`);
    await setSnapshot(probe, tag, "base");
    await setDetail(probe, tag, "base");
    await sleep(SETTLE_MS);
    await setSnapshot(probe, tag, "A");
    await sleep(delay);
    const afterB = await setDetail(probe, tag, "B");
    await sleep(GAP_BEFORE_C_MS);
    const staleAtC = !same(probe.recorder.get(DETAIL_CACHE_KEY), afterB);
    const afterC = await clearSnapshots(probe, `${tag}:C`);
    await sleep(SETTLE_MS);
    const expectations: [ProbeKey, unknown, string][] = [
        ["detail", afterB, `${tag}:B`],
        ["generation", afterC, `${tag}:C`],
        ["snapshot", undefined, `${tag}:C`],
    ];
    const losses = expectations.flatMap(([key, expected, label]): CiCacheEchoLoss[] => {
        const got = probe.recorder.get(MEMENTO_KEYS[key]);
        if (same(got, expected)) return [];
        const equals = probe.recorder.labelOf(MEMENTO_KEYS[key], got);
        return [{ trial: tag, delay, key, expected: label, equals, gotEntryKeys: entryKeys(got) }];
    });
    return { staleAtC, losses };
}

/** Runs on the same memento wait for each other: interleaved runs would read each other's writes as losses. */
const runQueues = new WeakMap<object, Promise<unknown>>();

/** Clears both CI stores, each one even when the other fails; returns every error. */
async function cleanUp(probe: Probe): Promise<unknown[]> {
    const errors: unknown[] = [];
    for (const clear of [
        () => clearStore(probe, probe.snapshots, SNAPSHOT_CACHE_KEY, "snapshots.clear"),
        () => clearStore(probe, probe.details, DETAIL_CACHE_KEY, "details.clear"),
    ]) {
        try {
            await clear();
        } catch (error) {
            errors.push(error);
        }
    }
    return errors;
}

/**
 * Runs the slow-echo trials through real CI stores over the memento production picks and
 * reports every key that did not keep the value its trial gave it last.
 *
 * @param context - The context the extension's own code uses, so the trials see its wrapping.
 * @param value - The seeded `{ run, delays, perDelay }`.
 * @throws When the seeded value has another shape, when the CI cache already holds data (the
 *   probe's clears would wipe it), when a store refuses a probe write, or when a probe payload
 *   comes back after cleanup in a run with no losses.
 */
export async function runCiCacheEchoTrials(
    context: Pick<vscode.ExtensionContext, "globalState" | "workspaceState">,
    value: unknown,
): Promise<CiCacheEchoSummary> {
    const config = readConfig(value, CI_CACHE_ECHO_TRIGGER_KEY);
    const memento = ciCacheState(context);
    // The emptiness check runs inside the turn, after any earlier run has cleaned up.
    const turn = (runQueues.get(memento) ?? Promise.resolve()).then(() =>
        runExclusive(memento, config),
    );
    runQueues.set(
        memento,
        turn.catch(() => undefined),
    );
    return turn;
}

async function runExclusive(
    memento: vscode.Memento,
    { run, delays, perDelay }: ReturnType<typeof readConfig>,
): Promise<CiCacheEchoSummary> {
    // The E2E gate does not prove a throwaway profile, so never clear a CI cache with data in it.
    if (
        memento.get(SNAPSHOT_CACHE_KEY) !== undefined ||
        memento.get(DETAIL_CACHE_KEY) !== undefined
    ) {
        throw new Error(
            "CI cache echo probe: the CI cache already holds data; run it only on a fresh E2E workspace",
        );
    }
    const recorder = new RecordingMemento(memento);
    const probe: Probe = {
        recorder,
        snapshots: new CommitChecksPersistentCache(recorder),
        details: new CiDetailPersistentCache(recorder),
    };
    const summary: CiCacheEchoSummary = { trials: 0, delayMs: delays, staleAtC: 0, losses: [] };
    let trialError: { error: unknown } | undefined;
    try {
        for (const delay of delays) {
            for (let i = 0; i < perDelay; i++) {
                const trial = await runTrial(probe, `${run}:d${delay}:${i}`, delay);
                summary.trials += 1;
                if (trial.staleAtC) summary.staleAtC += 1;
                summary.losses.push(...trial.losses);
            }
        }
    } catch (error) {
        trialError = { error };
    }
    const cleanupErrors = await cleanUp(probe);
    // A cleanup failure never displaces the trial's own error.
    if (trialError) throw trialError.error;
    if (cleanupErrors.length > 0) throw cleanupErrors[0];
    // An echo can still bring a fixture back after cleanup; a later write would then save it.
    await sleep(SETTLE_MS);
    const restored = [SNAPSHOT_CACHE_KEY, DETAIL_CACHE_KEY].filter(
        (key) => memento.get(key) !== undefined,
    );
    if (restored.length === 0) return summary;
    const cleanupFailure = `CI cache echo probe: cleanup did not last; a probe payload came back on ${restored.join(", ")}`;
    // The losses are what the run shows, so the cleanup failure comes with them, never instead.
    if (summary.losses.length > 0) return { ...summary, cleanupFailure };
    throw new Error(cleanupFailure);
}
