// Issue #425, the three rare cases PR #486 left open. VS Code keeps an extension's whole
// globalState as one value: each window holds a whole copy, writes the whole copy on every
// update and replaces its whole copy when another window's write arrives. So a stamp kept
// in globalState can come back old (case 1), be missed by a window that has not received it
// yet (case 2), and never end when the window that began a fence is gone (case 3).

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CiJob, CiRun, CommitChecksSnapshot, CommitCiDetailData } from "../../../../src/types";
import {
    CiActionFenceStore,
    PERSISTED_MAX_AGE_MS,
    type CiActionFenceStart,
} from "../../../../src/services/commitChecks/ciActionFence";
import { CommitStampFiles } from "../../../../src/services/commitChecks/commitStampFiles";
import { CommitChecksPersistentCache } from "../../../../src/services/commitChecks/persistentCache";
import { CiDetailPersistentCache } from "../../../../src/services/commitChecks/detailPersistentCache";
import { CommitCiDetailService } from "../../../../src/services/commitChecks/detailService";
import { CommitChecksService } from "../../../../src/services/commitChecks/service";
import { NO_CI_CAPABILITIES } from "../../../../src/shared/ci/capabilities";
import { removeScratchDirectories } from "../../../helpers/scratchDirectories";

const HASH = "abc1234";
const OTHER_HASH = "def5678";
const REPO = "/repo";
const SNAPSHOT_KEY = `github:repo@${HASH}:-`;
const OTHER_SNAPSHOT_KEY = `github:repo@${OTHER_HASH}:-`;
const DETAIL_KEY = `${SNAPSHOT_KEY}#detail`;
const SERVE = { repoKey: REPO, capabilities: NO_CI_CAPABILITIES };

/** One window's copy of the extension's globalState. */
interface WindowState {
    value: Record<string, unknown>;
    get<T>(key: string): T | undefined;
    keys(): readonly string[];
    update(key: string, value: unknown): Promise<void>;
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * The extension's globalState as VS Code 1.107.0 keeps it (extHostMemento.ts): `update`
 * changes the window's whole copy (:78-87) and writes that whole copy (:46); a landed write
 * replaces every window's whole copy when its change event arrives (:37). The test picks
 * when a write lands and which windows have received it.
 */
function extensionGlobalState() {
    let stored: Record<string, unknown> = {};
    const windows: WindowState[] = [];
    const queue: Record<string, unknown>[] = [];
    return {
        window(): WindowState {
            const state: WindowState = {
                value: copy(stored),
                get: <T>(key: string) => state.value[key] as T | undefined,
                keys: () =>
                    Object.entries(state.value)
                        .filter(([, value]) => value !== undefined)
                        .map(([key]) => key),
                update: async (key, value) => {
                    state.value[key] =
                        value !== null && typeof value === "object" ? copy(value) : value;
                    queue.push(copy(state.value));
                },
            };
            windows.push(state);
            return state;
        },
        /** Lands every queued write in order; the windows in `notYet` do not receive them. */
        landAll(notYet: readonly WindowState[] = []): void {
            while (queue.length > 0) {
                stored = queue.shift() as Record<string, unknown>;
                for (const window of windows) {
                    if (!notYet.includes(window)) window.value = copy(stored);
                }
            }
        },
    };
}

/** workspaceState: one window's own store, written at once. */
function workspaceState(): WindowState {
    const state: WindowState = {
        value: {},
        get: <T>(key: string) => state.value[key] as T | undefined,
        keys: () => Object.keys(state.value),
        update: async (key, value) => {
            if (value === undefined) delete state.value[key];
            else state.value[key] = copy(value);
        },
    };
    return state;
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

function snapshot(hash: string, state: "failure" | "success"): CommitChecksSnapshot {
    return {
        hash,
        state,
        summary: state === "failure" ? "1 failed" : "1 passed",
        items: [{ name: "test", description: "", state, source: "check-run" }],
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

const folders: string[] = [];
const opened: CiActionFenceStore[] = [];

/** The extension's global storage folder, shared by every window. */
function globalStorageFolder(): string {
    const folder = mkdtempSync(join(tmpdir(), "intelligit-stamps-"));
    folders.push(folder);
    return folder;
}

/** One VS Code window: its own workspaceState and fences, the shared globalState and folder. */
function openWindow(global: WindowState, folder: string) {
    const workspace = workspaceState();
    const fences = new CiActionFenceStore(workspace, {
        stamps: new CommitStampFiles(folder),
        stampKeepMs: () => 2 * PERSISTED_MAX_AGE_MS,
    });
    opened.push(fences);
    const snapshotStore = new CommitChecksPersistentCache(global, { fence: fences });
    const detailStore = new CiDetailPersistentCache(global, { fence: fences });
    return {
        fences,
        snapshots: new CommitChecksService({ persistentCache: snapshotStore, fences }),
        details: new CommitCiDetailService({ persistentCache: detailStore, fences }),
    };
}

afterEach(async () => {
    for (const fences of opened.splice(0)) fences.dispose();
    await removeScratchDirectories(...folders.splice(0));
});

describe("issue #425 case 1: a window writing its whole stored state from an older copy", () => {
    it("puts back no old stamp: the result saved before window A's re-run is not shown after a restart", async () => {
        const global = extensionGlobalState();
        const folder = globalStorageFolder();
        const aState = global.window();
        const bState = global.window();
        const a = openWindow(aState, folder);
        const b = openWindow(bState, folder);
        await a.snapshots.getOrFetch(SNAPSHOT_KEY, async () => snapshot(HASH, "failure"), {
            hash: HASH,
        });
        global.landAll();

        // A re-runs; its writes land, but B has not received them yet.
        await a.fences.begin(start());
        await a.fences.resolve(REPO, HASH, RERUN_STARTED);
        global.landAll([bState]);
        // B saves another commit's result from its older whole copy, which then lands.
        await b.snapshots.getOrFetch(
            OTHER_SNAPSHOT_KEY,
            async () => snapshot(OTHER_HASH, "success"),
            {
                hash: OTHER_HASH,
            },
        );
        global.landAll();

        const restarted = openWindow(global.window(), folder);
        const shown = await restarted.snapshots.getCached(SNAPSHOT_KEY);
        expect(
            shown?.state,
            "after a restart, the failure saved before window A's re-run must not be shown again",
        ).toBeUndefined();
    });
});

describe("issue #425 case 2: a window that has not received another window's new stamp", () => {
    it("stops serving its old result once window A's re-run is stored", async () => {
        const global = extensionGlobalState();
        const folder = globalStorageFolder();
        const aState = global.window();
        const bState = global.window();
        const a = openWindow(aState, folder);
        const b = openWindow(bState, folder);
        await b.details.getOrFetch(DETAIL_KEY, async () => OLD_DETAIL, SERVE, { hash: HASH });
        global.landAll();

        await a.fences.begin(start());
        await a.fences.resolve(REPO, HASH, RERUN_STARTED);
        global.landAll([bState]);

        const shown = await b.details.getCached(DETAIL_KEY, SERVE);
        expect(
            shown?.outcome,
            "window B must not serve the failure it fetched before window A's re-run",
        ).toBeUndefined();
    });
});

describe("issue #425 case 3: the window that began a fence is gone before the fence ends", () => {
    it("snapshot: a result another window fetched while the fence stood is not saved", async () => {
        const global = extensionGlobalState();
        const folder = globalStorageFolder();
        const a = openWindow(global.window(), folder);
        const b = openWindow(global.window(), folder);
        await a.fences.begin(start());
        global.landAll();
        // A crashes: its fence never ends, so no end stamp is ever written.
        a.fences.dispose();

        await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => snapshot(HASH, "failure"), {
            hash: HASH,
        });
        global.landAll();

        const restarted = openWindow(global.window(), folder);
        const shown = await restarted.snapshots.getCached(SNAPSHOT_KEY);
        expect(
            shown?.state,
            "the pre-action failure window B fetched during window A's re-run must not be saved",
        ).toBeUndefined();
    });

    it("detail: a result another window fetched while the fence stood is not saved", async () => {
        const global = extensionGlobalState();
        const folder = globalStorageFolder();
        const a = openWindow(global.window(), folder);
        const b = openWindow(global.window(), folder);
        await a.fences.begin(start());
        global.landAll();
        a.fences.dispose();

        await b.details.getOrFetch(DETAIL_KEY, async () => OLD_DETAIL, SERVE, { hash: HASH });
        global.landAll();

        const restarted = openWindow(global.window(), folder);
        const shown = await restarted.details.getCached(DETAIL_KEY, SERVE);
        expect(
            shown?.outcome,
            "the pre-action failure window B fetched during window A's re-run must not be saved",
        ).toBeUndefined();
    });
});
