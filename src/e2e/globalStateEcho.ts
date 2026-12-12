// E2E-only regression probe for VS Code's globalState echo. VS Code replaces the
// extension host's whole globalState copy with each main-thread echo, so a write that starts
// before the previous write's echo lands can be rolled back to a value written earlier.
// Reached only through the E2E control channel (its three-gate check), so a shipped install
// never runs it. It writes only its own keys, never a production one.

import * as vscode from "vscode";
import { GLOBAL_STATE_ECHO_TRIGGER_KEY } from "./allowlist";

const KEY_PREFIX = `${GLOBAL_STATE_ECHO_TRIGGER_KEY}.`;
const THREE_KEYS = ["first", "second", "third"].map((name) => KEY_PREFIX + name);
const REFRESH_RACE_KEY = KEY_PREFIX + "refreshRace";
/** Long enough for every echo of a trial to reach the extension host before it is checked. */
const SETTLE_MS = 300;
/**
 * Quiet time before each globalState trial, so a slow echo of an earlier write (VS Code's two
 * 100 ms debounces, plus slack for slow CI machines) lands before the trial writes, not during it.
 */
const ECHO_QUIET_MS = 1500;

/** One key whose value after a trial is not the value the trial wrote last. */
interface EchoRevert {
    trial: string;
    key: string;
    expected: unknown;
    got: unknown;
    /** True when `got` is a value this probe wrote earlier: the echo's fingerprint. */
    earlierWrite: boolean;
}

/** What one run of the trials saw. */
export interface GlobalStateEchoSummary {
    trials: number;
    /** Reverts in globalState, the store VS Code echoes. */
    globalReverts: EchoRevert[];
    /** Reverts in workspaceState, which VS Code never echoes: the instrument's control. */
    workspaceReverts: EchoRevert[];
    refreshErrors: string[];
}

interface Config {
    run: string;
    delays: number[];
    perDelay: number;
}

/** Resolves after `ms` milliseconds. */
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Compares two stored values by their JSON form. */
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Reads a seeded `{ run, delays, perDelay }`.
 *
 * @param value - The seeded value.
 * @param triggerKey - The key it was seeded under, named in the error.
 * @throws When the value has another shape, so the spec fails loudly.
 */
export function readConfig(value: unknown, triggerKey = GLOBAL_STATE_ECHO_TRIGGER_KEY): Config {
    const { run, delays, perDelay } = (value ?? {}) as Partial<Config>;
    if (
        typeof run !== "string" ||
        !Array.isArray(delays) ||
        !delays.every((d) => Number.isInteger(d) && d >= 0) ||
        !Number.isInteger(perDelay) ||
        (perDelay as number) < 1
    ) {
        throw new Error(`The seeded ${triggerKey} value is not { run, delays, perDelay }.`);
    }
    return { run, delays, perDelay: perDelay as number };
}

/** Writes through one memento and remembers every value written, so a revert can be traced. */
class Recorder {
    private readonly written = new Map<string, unknown[]>();
    readonly reverts: EchoRevert[] = [];

    constructor(private readonly memento: vscode.Memento) {}

    write(key: string, value: unknown): Thenable<void> {
        this.written.set(key, [...(this.written.get(key) ?? []), value]);
        return this.memento.update(key, value);
    }

    check(trial: string, key: string, expected: unknown): void {
        const got = this.memento.get(key);
        if (same(got, expected)) return;
        const earlier = (this.written.get(key) ?? []).slice(0, -1);
        this.reverts.push({
            trial,
            key,
            expected,
            got,
            earlierWrite: earlier.some((v) => same(v, got)),
        });
    }
}

/** Three writes `delay` ms apart, so a later write can start before an earlier echo lands. */
async function threeWrites(recorder: Recorder, tag: string, delay: number): Promise<void> {
    const values = THREE_KEYS.map((key) => `${tag}:${key.slice(KEY_PREFIX.length)}`);
    const writes: Thenable<void>[] = [];
    for (const [index, key] of THREE_KEYS.entries()) {
        if (index > 0) await sleep(delay);
        writes.push(recorder.write(key, values[index]));
    }
    await Promise.all(writes);
    await sleep(SETTLE_MS);
    THREE_KEYS.forEach((key, index) => recorder.check(tag, key, values[index]));
}

/**
 * Runs the echo trials against the real mementos the extension holds and reports every key
 * that did not keep the value the probe wrote last.
 *
 * @param context - The context the extension's own code uses, so the trials see its wrapping.
 * @param value - The seeded `{ run, delays, perDelay }`.
 * @throws When the seeded value has another shape, so the spec fails loudly.
 */
export async function runGlobalStateEchoTrials(
    context: Pick<vscode.ExtensionContext, "globalState" | "workspaceState">,
    value: unknown,
): Promise<GlobalStateEchoSummary> {
    const { run, delays, perDelay } = readConfig(value);
    const global = new Recorder(context.globalState);
    const workspace = new Recorder(context.workspaceState);
    const refreshErrors: string[] = [];
    let trials = 0;
    // A baseline per key, so a rolled-back key shows a probe value, never "absent".
    await Promise.all(
        [...THREE_KEYS, REFRESH_RACE_KEY].map((key) => global.write(key, `${run}:baseline`)),
    );
    await Promise.all(THREE_KEYS.map((key) => workspace.write(key, `${run}:baseline`)));
    await sleep(ECHO_QUIET_MS);

    for (const delay of delays) {
        for (let i = 0; i < perDelay; i++) {
            const tag = `${run}:d${delay}:${i}`;
            await threeWrites(global, `${tag}:global`, delay);
            await sleep(ECHO_QUIET_MS);
            // The real refresh command fires its un-awaited cache clears while a write lands.
            const expected = `${tag}:refresh`;
            const refresh = vscode.commands
                .executeCommand("intelligit.commitChecks.refreshBadges")
                .then(
                    () => undefined,
                    (error: unknown) => {
                        refreshErrors.push(String(error));
                    },
                );
            await sleep(delay);
            await Promise.all([global.write(REFRESH_RACE_KEY, expected), refresh]);
            await sleep(SETTLE_MS);
            global.check(`${tag}:refresh`, REFRESH_RACE_KEY, expected);
            await threeWrites(workspace, `${tag}:workspace`, delay);
            await sleep(ECHO_QUIET_MS);
            trials += 3;
        }
    }
    return {
        trials,
        globalReverts: global.reverts,
        workspaceReverts: workspace.reverts,
        refreshErrors,
    };
}
