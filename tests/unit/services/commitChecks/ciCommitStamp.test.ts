// Issue #425: a re-run or cancel in one VS Code window must stop an old CI result coming
// back in another window, or after a restart. Two windows are two sets of services sharing
// one globalState, each with its own workspaceState (where its fences live).

import { afterEach, describe, expect, it, vi } from "vitest";
import type { CiJob, CiRun, CommitChecksSnapshot, CommitCiDetailData } from "../../../../src/types";
import {
    CiActionFenceStore,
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
function openWindow(global: Memento, workspace: Memento = memento()) {
    const fences = new CiActionFenceStore(workspace, { sharedState: global } as never);
    return {
        workspace,
        fences,
        snapshots: new CommitChecksService({
            persistentCache: new CommitChecksPersistentCache(global, { fence: fences }),
            fences,
        }),
        details: new CommitCiDetailService({
            persistentCache: new CiDetailPersistentCache(global, { fence: fences }),
            fences,
        }),
    };
}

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

        const readB = b.snapshots.getOrFetch(SNAPSHOT_KEY, fetchB, { hash: HASH } as never);
        await vi.waitFor(() => expect(fetchB).toHaveBeenCalledTimes(1));
        await rerunInWindow(a);
        await a.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), {
            hash: HASH,
        } as never);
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

        const readB = b.details.getOrFetch(DETAIL_KEY, fetchB, SERVE, { hash: HASH } as never);
        await vi.waitFor(() => expect(fetchB).toHaveBeenCalledTimes(1));
        await rerunInWindow(a);
        await a.details.getOrFetch(DETAIL_KEY, async () => NEW_DETAIL, SERVE, {
            hash: HASH,
        } as never);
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
        } as never);

        await rerunInWindow(a);
        await a.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), {
            hash: HASH,
        } as never);

        const shown = await b.snapshots.getOrFetch(SNAPSHOT_KEY, async () => newSnapshot(), {
            hash: HASH,
        } as never);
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
        } as never);

        await rerunInWindow(a);
        await a.details.getOrFetch(DETAIL_KEY, async () => NEW_DETAIL, SERVE, {
            hash: HASH,
        } as never);

        const shown = await b.details.getOrFetch(DETAIL_KEY, async () => NEW_DETAIL, SERVE, {
            hash: HASH,
        } as never);
        expect(
            shown.outcome,
            "window B must show the re-run's detail, not its in-memory copy of the old failure",
        ).toBe("success");
    });
});
