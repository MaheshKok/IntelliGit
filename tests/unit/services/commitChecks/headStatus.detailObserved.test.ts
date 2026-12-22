// #447 gap 1: a complete "failed" summary whose job details still show a running job (a re-run
// just started) must record the commit as seen running, durably and before the next check is
// scheduled, so the "finished" notification fires when that run ends, even after a restart.

import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    NO_CI_CAPABILITIES,
    type ProviderCiCapabilities,
} from "../../../../src/shared/ci/capabilities";
import type { CommitChecksSnapshot, CommitCiDetail } from "../../../../src/types";
import { removeScratchDirectories } from "../../../helpers/scratchDirectories";

vi.mock("vscode", () => ({
    l10n: {
        t: (message: string, ...args: unknown[]) =>
            message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])),
    },
}));

import { CiGenerations } from "../../../../src/services/commitChecks/ciGenerations";
import {
    HeadCiStatus,
    PENDING_OBSERVED_KEY,
    type HeadCiStatusDeps,
} from "../../../../src/services/commitChecks/headStatus";

const REPO = "/repo";
const HASH = "a".repeat(40);
const RUNS_CAPS: ProviderCiCapabilities = {
    ...NO_CI_CAPABILITIES,
    runs: true,
    jobs: true,
    logs: true,
    rerunFailed: true,
};

const FAILED_SNAPSHOT: CommitChecksSnapshot = {
    hash: HASH,
    state: "failure",
    summary: "summary:failure",
    items: [{ name: "unit", description: "", state: "failure", source: "check-run" }],
};

/** The job details: a re-run still running, or the same run once it failed again. */
function detailOf(running: boolean): CommitCiDetail {
    const state = running ? "running" : "failure";
    return {
        hash: HASH,
        provider: "github",
        complete: !running,
        outcome: running ? "pending" : "failure",
        runs: [
            {
                id: "run-1",
                name: "CI",
                state,
                attempt: 2,
                jobs: [
                    {
                        id: "job-1",
                        logicalId: "CI/unit",
                        name: "unit",
                        checkName: "unit",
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
        capabilities: RUNS_CAPS,
        repoKey: REPO,
    };
}

/** A run list cut short at the page bound: its settlement is unknown. */
const PARTIAL = { reason: "pageBound", shown: 100 } as const;

/** workspaceState: `get` sees a write at once, `update` settles when the write is stored. */
function memento() {
    const store = new Map<string, unknown>();
    let saved: Promise<void> = Promise.resolve();
    const update = vi.fn((key: string, value: unknown): Promise<void> => {
        store.set(key, value);
        return saved;
    });
    return {
        store,
        update,
        state: { get: <T>(key: string) => store.get(key) as T | undefined, update },
        holdSaves(gate: Promise<void>) {
            saved = gate;
        },
    };
}

let tempDir: string;
const live: HeadCiStatus[] = [];

function monitor(state: ReturnType<typeof memento>["state"], detail: () => CommitCiDetail) {
    const show = vi.fn(async (_message: string, ..._buttons: string[]) => undefined);
    const deps: HeadCiStatusDeps = {
        switchOn: () => true,
        enabled: () => true,
        settings: () => ({ statusBar: true, notifyOnSettle: true }),
        repoKey: () => REPO,
        headHash: async () => HASH,
        isUnpushed: async () => false,
        capabilities: async () => RUNS_CAPS,
        snapshot: async () => FAILED_SNAPSHOT,
        detail: vi.fn(async () => detail()),
        invalidateDetail: async () => undefined,
        cooldownUntil: () => 0,
        isFenced: () => false,
        fenceVersion: () => 0,
        generations: new CiGenerations(),
        workspaceState: state,
        claimDir: path.join(tempDir, "ci-toast-claims"),
        focused: () => true,
        createStatusBarItem: () => ({
            text: "",
            tooltip: undefined,
            command: undefined,
            show: () => undefined,
            hide: () => undefined,
            dispose: () => undefined,
        }),
        showInformationMessage: show,
        openChecks: vi.fn(async () => undefined),
        openLog: vi.fn(async () => undefined),
        rerunFailed: vi.fn(async () => undefined),
    };
    const status = new HeadCiStatus(deps);
    live.push(status);
    return { status, show, deps };
}

async function settle(): Promise<void> {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "intelligit-head-detail-observed-"));
});

afterEach(async () => {
    for (const status of live.splice(0)) status.dispose();
    await removeScratchDirectories(tempDir);
});

describe("HEAD monitor: a running job seen only in the job details (#447 gap 1)", () => {
    it("records the commit as seen running and announces it once the run finishes", async () => {
        const m = memento();
        let running = true;
        const { status, show } = monitor(m.state, () => detailOf(running));

        await status.onRepositoryChanged();

        expect(status.isPolling(), "a running job in the details keeps the monitor checking").toBe(
            true,
        );
        // Soft, so the missing notification below is reported too.
        expect
            .soft(
                m.store.get(PENDING_OBSERVED_KEY),
                "a commit seen running only in its job details is saved as seen running",
            )
            .toEqual([{ repoKey: REPO, hash: HASH, observedAt: expect.any(Number) }]);

        running = false;
        await status.refresh();

        expect(show, "the finished notification fires once the re-run ends").toHaveBeenCalledTimes(
            1,
        );
    });

    it("announces the finished run after a restart", async () => {
        const m = memento();
        let running = true;
        const before = monitor(m.state, () => detailOf(running));
        await before.status.onRepositoryChanged();
        before.status.dispose();

        running = false;
        const after = monitor(m.state, () => detailOf(running));
        await after.status.onRepositoryChanged();

        expect(
            after.show,
            "the seen-running record survives a restart, so the finish is still announced",
        ).toHaveBeenCalledTimes(1);
    });

    it("waits for the seen-running record to be saved before scheduling the next check", async () => {
        const m = memento();
        let release!: () => void;
        m.holdSaves(new Promise<void>((done) => (release = done)));
        const { status } = monitor(m.state, () => detailOf(true));

        const run = status.onRepositoryChanged();
        await settle();

        expect(
            m.update,
            "the seen-running record is written while the job details show the run",
        ).toHaveBeenCalledWith(PENDING_OBSERVED_KEY, [
            { repoKey: REPO, hash: HASH, observedAt: expect.any(Number) },
        ]);
        expect(status.isPolling(), "no next check is scheduled before the record is saved").toBe(
            false,
        );

        release();
        await run;

        expect(status.isPolling(), "the next check is scheduled once the record is saved").toBe(
            true,
        );
    });

    it("records a running job shown in a run list not read in full and announces its finish", async () => {
        const m = memento();
        let detail: CommitCiDetail = { ...detailOf(true), runsCoverage: PARTIAL };
        const { status, show } = monitor(m.state, () => detail);

        await status.onRepositoryChanged();
        expect
            .soft(
                m.store.get(PENDING_OBSERVED_KEY),
                "a running job is seen running even when not every run was read",
            )
            .toEqual([{ repoKey: REPO, hash: HASH, observedAt: expect.any(Number) }]);
        detail = detailOf(false);
        await status.refresh();

        expect(show, "the job seen running is announced once it finishes").toHaveBeenCalledTimes(1);
    });

    // Controls: only a queued or running job in the details counts as seen running. A commit
    // first seen with every job finished is never announced, however its details were read.
    it.each([
        ["already finished", detailOf(false)],
        ["finished in a run list not read in full", { ...detailOf(false), runsCoverage: PARTIAL }],
        // A failed read of a job's failure text leaves the details incomplete with every job done.
        [
            "finished but with its details marked incomplete",
            { ...detailOf(false), complete: false },
        ],
    ] as const)(
        "records and announces nothing for a commit first seen %s",
        async (_label, first) => {
            const m = memento();
            let detail: CommitCiDetail = first;
            const { status, show } = monitor(m.state, () => detail);

            await status.onRepositoryChanged();
            detail = detailOf(false);
            await status.refresh();

            expect(
                m.store.get(PENDING_OBSERVED_KEY),
                "a commit not seen running in its details is not saved as seen running",
            ).toBeUndefined();
            expect(
                show,
                "a commit never seen running gets no finished notification",
            ).not.toHaveBeenCalled();
        },
    );
});

describe("HEAD monitor: only a Refresh retries a stopped failed-job scan (#529)", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("the timer's read of a settled HEAD still waiting on a re-run keeps it stopped", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { status, deps } = monitor(memento().state, () => detailOf(false));
        deps.isFenced = () => true;
        deps.invalidateDetail = vi.fn(async () => undefined);
        await status.onRepositoryChanged();
        await settle();
        const before = vi.mocked(deps.detail).mock.calls.length;

        await vi.advanceTimersByTimeAsync(10 * 60_000);
        await settle();

        expect(vi.mocked(deps.detail).mock.calls.length).toBeGreaterThan(before);
        expect(deps.invalidateDetail, "setup: read as settled").not.toHaveBeenCalled();
        expect(vi.mocked(deps.detail).mock.calls.at(-1)![1]).toMatchObject({
            force: true,
            keepStopped: true,
        });
    });

    it.each([
        ["a failed", FAILED_SNAPSHOT],
        [
            "an incomplete",
            {
                ...FAILED_SNAPSHOT,
                state: "pending",
                items: [{ ...FAILED_SNAPSHOT.items[0]!, state: "pending" }],
            },
        ],
    ] as const)(
        "the timer's read of %s HEAD keeps it stopped, the command's does not",
        async (_label, snapshot) => {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            const { status, deps } = monitor(memento().state, () => ({
                ...detailOf(true),
                runsCoverage: PARTIAL,
            }));
            deps.snapshot = async () => snapshot as CommitChecksSnapshot;
            const last = () => vi.mocked(deps.detail).mock.calls.at(-1)![1];
            await status.onRepositoryChanged();
            await settle();
            // HEAD was seen running, so the first read after coming back to it is forced when it failed.
            deps.headHash = async () => "b".repeat(40);
            await status.onRepositoryChanged();
            deps.headHash = async () => HASH;
            await status.onRepositoryChanged();
            await settle();
            expect(vi.mocked(deps.detail).mock.calls.at(-1)![0]).toBe(HASH);
            expect(last().force, "setup: forced once HEAD failed").toBe(
                snapshot === FAILED_SNAPSHOT ? true : undefined,
            );
            expect(last().keepStopped, "coming back to HEAD is no click").toBe(true);
            const before = vi.mocked(deps.detail).mock.calls.length;

            await vi.advanceTimersByTimeAsync(10 * 60_000);
            await settle();
            expect(
                vi.mocked(deps.detail).mock.calls.length,
                "setup: the timer read",
            ).toBeGreaterThan(before);
            expect(last(), "the timer is no click").toMatchObject({
                force: true,
                keepStopped: true,
            });

            await status.refresh();
            await settle();
            expect(last().force).toBe(true);
            expect(last().keepStopped, "the command is a click").toBeUndefined();
        },
    );
});
