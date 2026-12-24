// Issue #449 items 4-12: CodeRabbit's findings on the HEAD monitor (PR #448), each pinned by
// a test that fails on the code before its fix.

import { mkdtemp, mkdir, readdir, rmdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    NO_CI_CAPABILITIES,
    type ProviderCiCapabilities,
} from "../../../../src/shared/ci/capabilities";
import {
    HEAD_NONE_CHECK_RETRY_DELAYS_MS,
    headMonitorDelayMs,
} from "../../../../src/shared/ci/pollSchedule";
import type {
    CiState,
    CommitCheckItem,
    CommitCheckState,
    CommitChecksSnapshot,
    CommitCiDetail,
} from "../../../../src/types";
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
    HeadSettleToast,
    PENDING_OBSERVED_KEY,
    PendingObservedSet,
    type HeadCiStatusDeps,
    type HeadSettleToastDeps,
    type HeadSettledEvent,
    type HeadStatusMemento,
} from "../../../../src/services/commitChecks/headStatus";

const REPO = "/repo";
const HASH = "a".repeat(40);
const OTHER = "b".repeat(40);
const DAY_MS = 24 * 60 * 60 * 1000;
const RUNS_CAPS: ProviderCiCapabilities = {
    ...NO_CI_CAPABILITIES,
    runs: true,
    jobs: true,
    logs: true,
    rerunFailed: true,
};

function deferred<T>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
} {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((done, fail) => {
        resolve = done;
        reject = fail;
    });
    return { promise, resolve, reject };
}

function item(name: string, state: CommitCheckState): CommitCheckItem {
    return { name, description: "", state, source: "check-run" };
}

function snapshotOf(
    state: CommitCheckState,
    hash = HASH,
    items: CommitCheckItem[] = [item("check-0", state)],
): CommitChecksSnapshot {
    return { hash, state, summary: `summary:${state}`, items };
}

function detailOf(
    jobs: { name: string; state: CiState }[],
    options: { hash?: string; runState?: CiState; runsCoverage?: "full" | "partial" } = {},
): CommitCiDetail {
    return {
        hash: options.hash ?? HASH,
        provider: "github",
        complete: true,
        outcome: "success",
        runs: [
            {
                id: "run-1",
                name: "CI",
                state: options.runState ?? "success",
                jobs: jobs.map(({ name, state }, index) => ({
                    id: `job-${index}`,
                    logicalId: `ci/${name}`,
                    name,
                    checkName: name,
                    state,
                    steps: [],
                })),
                jobsCoverage: "full",
            },
        ],
        runsCoverage: options.runsCoverage ?? "full",
        otherChecks: [],
        otherChecksCoverage: "full",
        capabilities: RUNS_CAPS,
        repoKey: REPO,
    } as CommitCiDetail;
}

const passed = (hash = HASH) => detailOf([{ name: "job-0", state: "success" }], { hash });

/**
 * A memento over a map; `onUpdate` runs before each write is stored. With `storeFirst` the
 * value is readable before the write resolves, as in VS Code's `Memento.update`.
 */
function memento(
    observed: { repoKey: string; hash: string }[] = [{ repoKey: REPO, hash: HASH }],
    onUpdate?: (call: number) => Promise<void> | void,
    storeFirst = false,
): HeadStatusMemento & { store: Map<string, unknown> } {
    const store = new Map<string, unknown>([
        [PENDING_OBSERVED_KEY, observed.map((entry) => ({ ...entry, observedAt: Date.now() }))],
    ]);
    let calls = 0;
    return {
        store,
        get: <T>(key: string) => store.get(key) as T | undefined,
        update: async (key: string, value: unknown): Promise<void> => {
            if (storeFirst) store.set(key, value);
            await onUpdate?.(++calls);
            store.set(key, value);
        },
    };
}

/** A notification over a seen-running record for HASH, with stub buttons. */
function makeToast(overrides: Partial<HeadSettleToastDeps> = {}) {
    const show = vi.fn(async (_message: string, ..._buttons: string[]) => undefined);
    const toast = new HeadSettleToast({
        switchOn: () => true,
        settings: () => ({ statusBar: true, notifyOnSettle: true }),
        workspaceState: memento(),
        claimDir,
        focused: () => true,
        showInformationMessage: show,
        openChecks: vi.fn(),
        openLog: vi.fn(),
        rerunFailed: vi.fn(),
        ...overrides,
    });
    return { toast, show };
}

function settledEvent(isCurrent: () => boolean): HeadSettledEvent {
    return {
        repoKey: REPO,
        hash: HASH,
        ctx: new CiGenerations().capture(REPO),
        isCurrent,
        capabilities: RUNS_CAPS,
        snapshot: snapshotOf("success"),
        detail: passed(),
    };
}

interface Setup {
    deps: HeadCiStatusDeps;
    show: ReturnType<typeof vi.fn>;
    snapshot: ReturnType<typeof vi.fn>;
    detail: ReturnType<typeof vi.fn>;
    invalidate: ReturnType<typeof vi.fn>;
}

function setup(overrides: Partial<HeadCiStatusDeps> = {}): Setup {
    const show = vi.fn(async (_message: string, ..._buttons: string[]) => undefined);
    const snapshot = vi.fn(async (hash: string) => snapshotOf("success", hash));
    const detail = vi.fn(async (hash: string) => passed(hash));
    const invalidate = vi.fn(async (_hash: string) => undefined);
    const deps: HeadCiStatusDeps = {
        switchOn: () => true,
        enabled: () => true,
        settings: () => ({ statusBar: true, notifyOnSettle: true }),
        repoKey: () => REPO,
        headHash: async () => HASH,
        isUnpushed: async () => false,
        capabilities: async () => RUNS_CAPS,
        snapshot,
        detail,
        invalidateDetail: invalidate,
        cooldownUntil: () => 0,
        isFenced: () => false,
        fenceVersion: () => 0,
        generations: new CiGenerations(),
        workspaceState: memento(),
        claimDir,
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
        ...overrides,
    };
    return { deps, show, snapshot, detail, invalidate };
}

let tempDir: string;
let claimDir: string;
const live: HeadCiStatus[] = [];

function track(status: HeadCiStatus): HeadCiStatus {
    live.push(status);
    return status;
}

async function settle(): Promise<void> {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** A fence the test switches; its version moves on every switch, as the fence store's does. */
function fenceSwitch(held: boolean) {
    let version = 0;
    return {
        isFenced: () => held,
        fenceVersion: () => version,
        set(next: boolean): void {
            if (next === held) return;
            held = next;
            version += 1;
        },
    };
}

beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "intelligit-head-status-449-"));
    claimDir = path.join(tempDir, "ci-toast-claims");
});

afterEach(async () => {
    for (const status of live.splice(0)) status.dispose();
    vi.useRealTimers();
    await removeScratchDirectories(tempDir);
});

describe("issue #449 item 4: the seen-running record is dated by its latest sighting", () => {
    it("repeated sightings keep one stored entry per commit", async () => {
        let now = Date.UTC(2026, 10, 1);
        const state = memento([]);
        const set = new PendingObservedSet(state, () => now);

        await set.add(REPO, HASH);
        now += 6 * DAY_MS;
        await set.add(REPO, HASH);

        expect(state.store.get(PENDING_OBSERVED_KEY)).toHaveLength(1);
    });

    it("a commit still seen running on day 6 is announced on day 8", async () => {
        let now = Date.UTC(2026, 10, 1);
        const set = new PendingObservedSet(memento([]), () => now);

        await set.add(REPO, HASH);
        now += 6 * DAY_MS;
        await set.add(REPO, HASH);
        now += 2 * DAY_MS;

        expect(set.has(REPO, HASH)).toBe(true);
    });

    it("an unsaved sighting on day 6 also keeps the commit until day 13", async () => {
        let now = Date.UTC(2026, 10, 1);
        const failing: HeadStatusMemento = {
            get: () => undefined,
            update: async () => {
                throw new Error("memento disk full");
            },
        };
        const set = new PendingObservedSet(failing, () => now);

        await expect(set.add(REPO, HASH)).rejects.toThrow("memento disk full");
        now += 6 * DAY_MS;
        await expect(set.add(REPO, HASH)).rejects.toThrow("memento disk full");
        now += 2 * DAY_MS;

        expect(set.has(REPO, HASH)).toBe(true);
    });

    it("an older write that finishes late keeps the newer unsaved sighting", async () => {
        let now = Date.UTC(2026, 10, 1);
        const started = deferred<void>();
        const gate = deferred<void>();
        const state = memento([], async (call) => {
            if (call === 1) {
                started.resolve();
                await gate.promise;
            }
            if (call === 2) throw new Error("memento disk full");
        });
        const set = new PendingObservedSet(state, () => now);

        const first = set.add(REPO, HASH);
        await started.promise;
        now += 6 * DAY_MS;
        const second = set.add(REPO, HASH);
        gate.resolve();
        await first;
        await expect(second).rejects.toThrow("memento disk full");
        now += 2 * DAY_MS;

        expect(set.has(REPO, HASH)).toBe(true);
    });
});

describe("issue #449 item 5: a newer poll queued while the record is put back is not lost", () => {
    it("shows the notification for the event queued during the restore write", async () => {
        const generations = new CiGenerations();
        let firstCurrent = true;
        const restoreStarted = deferred<void>();
        const restoreGate = deferred<void>();
        const state = memento(undefined, async (call) => {
            // Call 1 removes the record: the offering poll goes stale meanwhile.
            if (call === 1) firstCurrent = false;
            // Call 2 puts the record back: held while a newer poll confirms.
            if (call === 2) {
                restoreStarted.resolve();
                await restoreGate.promise;
            }
        });
        const show = vi.fn(async (_message: string, ..._buttons: string[]) => undefined);
        const toast = new HeadSettleToast({
            switchOn: () => true,
            settings: () => ({ statusBar: true, notifyOnSettle: true }),
            workspaceState: state,
            claimDir,
            focused: () => true,
            showInformationMessage: show,
            openChecks: vi.fn(),
            openLog: vi.fn(),
            rerunFailed: vi.fn(),
        });
        const event = (isCurrent: () => boolean): HeadSettledEvent => ({
            repoKey: REPO,
            hash: HASH,
            ctx: generations.capture(REPO),
            isCurrent,
            capabilities: RUNS_CAPS,
            snapshot: snapshotOf("success"),
            detail: passed(),
        });

        const first = toast.settled(event(() => firstCurrent));
        await restoreStarted.promise;
        await expect(toast.settled(event(() => true))).resolves.toBeUndefined();
        restoreGate.resolve();
        await first;
        await settle();

        expect(show).toHaveBeenCalledTimes(1);
    });

    it("a newer poll during the record's removal still gets the notification", async () => {
        const removeStarted = deferred<void>();
        const gate = deferred<void>();
        const state = memento(
            undefined,
            async (call) => {
                if (call === 1) {
                    removeStarted.resolve();
                    await gate.promise;
                }
            },
            true,
        );
        const s = setup({ workspaceState: state });
        const status = track(new HeadCiStatus(s.deps));

        const run = status.onRepositoryChanged();
        await removeStarted.promise;
        await status.refresh();
        gate.resolve();
        await run;
        await settle();

        expect(s.show).toHaveBeenCalledTimes(1);
        // The newer poll read the settled detail afresh too, not a cached one.
        expect(s.invalidate).toHaveBeenCalledTimes(2);
    });

    it("guard: a claimant gone stale during the removal puts the record back", async () => {
        let current = true;
        const t = makeToast({
            workspaceState: memento(undefined, (call) => {
                if (call === 1) current = false;
            }),
        });

        await t.toast.settled(settledEvent(() => current));

        expect(t.show).not.toHaveBeenCalled();
        expect(t.toast.pendingObserved.has(REPO, HASH)).toBe(true);
    });

    /**
     * The first event goes stale once the parent folder or the claim is made; a fresh event is
     * offered in the microtask right after the claimant's `hook`-th stale owner check.
     */
    function newerAfterCheck(staleAfter: "parent" | "claim", hook: number) {
        let current = true;
        let staleChecks = 0;
        const offered: Promise<unknown>[] = [];
        const t = makeToast({
            mkdir: async (target, options) => {
                const made = await mkdir(target, options);
                if ((staleAfter === "parent") === (options?.recursive === true)) current = false;
                return made;
            },
        });
        const fresh = settledEvent(() => true);
        const stale = settledEvent(() => {
            if (current) return true;
            if (++staleChecks === hook) queueMicrotask(() => offered.push(t.toast.settled(fresh)));
            return false;
        });
        return { ...t, stale, offered };
    }

    it("a newer poll queued just after the give-back's owner check is shown", async () => {
        const t = newerAfterCheck("claim", 2);

        await t.toast.settled(t.stale);
        await Promise.all(t.offered);
        await settle();

        expect(t.offered).toHaveLength(1);
        expect(t.show).toHaveBeenCalledTimes(1);
    });

    it("a newer poll queued just after the claim's owner check is shown", async () => {
        const t = newerAfterCheck("parent", 1);

        await t.toast.settled(t.stale);
        await Promise.all(t.offered);
        await settle();

        expect(t.offered).toHaveLength(1);
        expect(t.show).toHaveBeenCalledTimes(1);
    });
});

describe("issue #449 item 6: a claim taken while the monitor shuts down is recovered", () => {
    it("a window that gave its claim back claims again, so another window's claim wins", async () => {
        let firstCurrent = true;
        let claimTries = 0;
        const a = makeToast({
            mkdir: async (target, options) => {
                if (!options?.recursive) claimTries += 1;
                const made = await mkdir(target, options);
                if (!options?.recursive) firstCurrent = false;
                return made;
            },
        });
        const b = makeToast();

        // Window A claims, goes stale and gives the claim back; window B then claims and shows.
        await a.toast.settled(settledEvent(() => firstCurrent));
        await b.toast.settled(settledEvent(() => true));
        expect(b.show).toHaveBeenCalledTimes(1);
        // A's next confirming poll must find B's claim, not reuse the one it gave back.
        await a.toast.settled(settledEvent(() => true));

        expect(claimTries).toBe(2);
        expect(a.show).not.toHaveBeenCalled();
    });

    it("a later monitor on the same HEAD still shows the notification", async () => {
        const state = memento();
        const gate = deferred<void>();
        const started = deferred<void>();
        const held: HeadCiStatusDeps["mkdir"] = async (target, options) => {
            if (!options?.recursive) {
                started.resolve();
                await gate.promise;
            }
            return mkdir(target, options);
        };
        const s1 = setup({ workspaceState: state, mkdir: held });
        const first = new HeadCiStatus(s1.deps);

        const run = first.onRepositoryChanged();
        await started.promise;
        first.dispose();
        gate.resolve();
        await run;
        await settle();
        expect(s1.show).not.toHaveBeenCalled();

        const s2 = setup({ workspaceState: state });
        await track(new HeadCiStatus(s2.deps)).onRepositoryChanged();
        await settle();

        expect(s2.show).toHaveBeenCalledTimes(1);
    });

    /** A toast whose offering event goes stale while its claim `mkdir` runs. */
    function staleDuringClaim(rmdir: HeadCiStatusDeps["rmdir"]) {
        const generations = new CiGenerations();
        let firstCurrent = true;
        const show = vi.fn(async (_message: string, ..._buttons: string[]) => undefined);
        const toast = new HeadSettleToast({
            switchOn: () => true,
            settings: () => ({ statusBar: true, notifyOnSettle: true }),
            workspaceState: memento(),
            claimDir,
            mkdir: async (target, options) => {
                const made = await mkdir(target, options);
                if (!options?.recursive) firstCurrent = false;
                return made;
            },
            rmdir,
            focused: () => true,
            showInformationMessage: show,
            openChecks: vi.fn(),
            openLog: vi.fn(),
            rerunFailed: vi.fn(),
        });
        const event = (isCurrent: () => boolean): HeadSettledEvent => ({
            repoKey: REPO,
            hash: HASH,
            ctx: generations.capture(REPO),
            isCurrent,
            capabilities: RUNS_CAPS,
            snapshot: snapshotOf("success"),
            detail: passed(),
        });
        return { toast, show, stale: event(() => firstCurrent), fresh: event(() => true) };
    }

    it("a newer poll queued while the claim is given back still shows the notification", async () => {
        const started = deferred<void>();
        const gate = deferred<void>();
        const t = staleDuringClaim(async (target) => {
            started.resolve();
            await gate.promise;
            return rmdir(target);
        });

        const first = t.toast.settled(t.stale);
        // The give-back starts before the claimant ends (racing, so the old code fails, not hangs).
        await expect(
            Promise.race([started.promise.then(() => "give back"), first.then(() => "ended")]),
        ).resolves.toBe("give back");
        await expect(t.toast.settled(t.fresh)).resolves.toBeUndefined();
        gate.resolve();
        await first;

        expect(t.show).toHaveBeenCalledTimes(1);
    });

    it("a claim that cannot be given back is shown by the window's next confirming poll", async () => {
        const tried: string[] = [];
        const t = staleDuringClaim(async (target) => {
            tried.push(target);
            throw new Error("EBUSY");
        });

        await t.toast.settled(t.stale);
        expect(t.show).not.toHaveBeenCalled();
        // It tried to give back the very claim that is still on disk.
        expect(tried).toHaveLength(1);
        expect(await readdir(claimDir)).toEqual([path.basename(tried[0] ?? "")]);
        await t.toast.settled(t.fresh);

        expect(t.show).toHaveBeenCalledTimes(1);
    });
});

describe("issue #449 item 7: a cancelled run is not announced as passed", () => {
    it("a failed job outranks a cancelled one", async () => {
        const s = setup({
            snapshot: async () =>
                snapshotOf("failure", HASH, [
                    item("build", "failure"),
                    item("deploy", "cancelled"),
                ]),
            detail: async () =>
                detailOf(
                    [
                        { name: "build", state: "failure" },
                        { name: "deploy", state: "cancelled" },
                    ],
                    { runState: "failure" },
                ),
        });
        await track(new HeadCiStatus(s.deps)).onRepositoryChanged();
        await settle();

        expect(s.show.mock.calls[0]?.[0]).toBe(`CI failed on ${HASH.slice(0, 7)}: build`);
    });

    // Bitbucket: an errored or stopped pipeline whose steps never ran, with its own build
    // status left out of the other checks, so only the run's state tells what happened.
    it.each([
        ["failed", "failure", "CI failed on"],
        ["stopped", "cancelled", "CI cancelled on"],
    ] as const)(
        "names a %s run that has no failed or cancelled step",
        async (_label, runState, verb) => {
            const s = setup({
                snapshot: async () =>
                    snapshotOf("failure", HASH, [
                        item("pipeline", runState === "failure" ? "failure" : "cancelled"),
                    ]),
                detail: async () => detailOf([{ name: "build", state: "skipped" }], { runState }),
            });
            await track(new HeadCiStatus(s.deps)).onRepositoryChanged();
            await settle();

            expect(s.show.mock.calls[0]?.[0]).toBe(`${verb} ${HASH.slice(0, 7)}: CI`);
        },
    );

    it("names the cancelled job of the detail", async () => {
        const s = setup({
            snapshot: async () =>
                // The check is named apart from its job, so the message shows which one it read.
                snapshotOf("success", HASH, [
                    item("build", "success"),
                    item("CI / deploy", "cancelled"),
                ]),
            detail: async () =>
                detailOf(
                    [
                        { name: "build", state: "success" },
                        { name: "deploy", state: "cancelled" },
                    ],
                    { runState: "cancelled" },
                ),
        });
        await track(new HeadCiStatus(s.deps)).onRepositoryChanged();
        await settle();

        expect(s.show.mock.calls[0]?.[0]).toBe(`CI cancelled on ${HASH.slice(0, 7)}: deploy`);
    });

    it("names the cancelled check of a provider without runs", async () => {
        const s = setup({
            capabilities: async () => NO_CI_CAPABILITIES,
            snapshot: async () =>
                snapshotOf("success", HASH, [
                    item("build", "success"),
                    item("deploy", "cancelled"),
                ]),
        });
        await track(new HeadCiStatus(s.deps)).onRepositoryChanged();
        await settle();

        expect(s.show.mock.calls[0]?.[0]).toBe(`CI cancelled on ${HASH.slice(0, 7)}: deploy`);
    });

    it("the detail read after settlement outranks the snapshot read before it", async () => {
        const s = setup({
            snapshot: async () =>
                snapshotOf("failure", HASH, [item("build", "success"), item("deploy", "failure")]),
            detail: async () =>
                detailOf(
                    [
                        { name: "build", state: "success" },
                        { name: "deploy", state: "cancelled" },
                    ],
                    { runState: "cancelled" },
                ),
        });
        await track(new HeadCiStatus(s.deps)).onRepositoryChanged();
        await settle();

        expect(s.show.mock.calls[0]?.[0]).toBe(`CI cancelled on ${HASH.slice(0, 7)}: deploy`);
    });

    it("control: a run where every job passed still says CI passed", async () => {
        const s = setup();
        await track(new HeadCiStatus(s.deps)).onRepositoryChanged();
        await settle();

        expect(s.show.mock.calls[0]?.[0]).toBe(`CI passed on ${HASH.slice(0, 7)}`);
    });
});

describe("issue #449 item 8: a poll never pairs the old HEAD with a new repository", () => {
    it("a timer that fires after the repository changed sends no request", async () => {
        vi.useFakeTimers();
        let repo = REPO;
        const state = memento([]);
        const s = setup({
            repoKey: () => repo,
            workspaceState: state,
            snapshot: vi.fn(async (hash: string) => snapshotOf("pending", hash)),
            detail: vi.fn(async () => detailOf([{ name: "job-0", state: "running" }])),
        });
        const status = track(new HeadCiStatus(s.deps));
        await status.onRepositoryChanged();
        expect(s.deps.snapshot).toHaveBeenCalledTimes(1);

        repo = "/other";
        await vi.advanceTimersByTimeAsync(3_000);

        expect(s.deps.snapshot).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(state.store.get(PENDING_OBSERVED_KEY))).not.toContain("/other");
    });
});

describe("issue #449 item 9: no notification while a re-run's fence holds", () => {
    it("the fence is read for the HEAD commit, not for the repository", async () => {
        const s = setup({ isFenced: (key: string) => key === HASH });
        const status = track(new HeadCiStatus(s.deps));
        await status.onRepositoryChanged();
        await settle();

        expect(s.show).not.toHaveBeenCalled();
    });

    it("waits while the fence holds after the detail read", async () => {
        const s = setup({ isFenced: () => true });
        const status = track(new HeadCiStatus(s.deps));
        await status.onRepositoryChanged();
        await settle();

        expect(s.show).not.toHaveBeenCalled();
        expect(status.isPolling()).toBe(true);
    });

    it("a fence that starts while the claim is made holds the notification", async () => {
        const fence = fenceSwitch(false);
        const s = setup({
            isFenced: fence.isFenced,
            fenceVersion: fence.fenceVersion,
            mkdir: async (target, options) => {
                const made = await mkdir(target, options);
                if (!options?.recursive) fence.set(true);
                return made;
            },
        });
        const status = track(new HeadCiStatus(s.deps));
        await status.onRepositoryChanged();
        await settle();

        expect(s.show).not.toHaveBeenCalled();
        expect(status.isPolling()).toBe(true);
    });

    it("control: a detail read that clears the fence notifies on the next ladder poll", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const fence = fenceSwitch(true);
        const s = setup({
            isFenced: fence.isFenced,
            fenceVersion: fence.fenceVersion,
            detail: vi.fn(async () => {
                fence.set(false);
                return passed();
            }),
        });
        const status = track(new HeadCiStatus(s.deps));
        await status.onRepositoryChanged();
        await settle();
        expect(
            [s.show.mock.calls.length, status.isPolling()],
            "the poll whose detail read cleared the fence may hold reads from before the re-run: no notification, one more poll",
        ).toEqual([0, true]);

        await vi.advanceTimersByTimeAsync(headMonitorDelayMs(0));
        // The claim's folder writes are real disk I/O: turn the loop until the notification, at most 10 seconds.
        const end = Date.now() + 10_000;
        while (Date.now() < end && s.show.mock.calls.length === 0) await settle();
        expect(
            [s.show.mock.calls.length, status.isPolling()],
            "the next ladder poll reads after the cleared fence and notifies once",
        ).toEqual([1, false]);
    });
});

describe("issue #449 item 10: a cut-short list from a provider without runs is not finished", () => {
    it("keeps polling and does not notify", async () => {
        const s = setup({
            capabilities: async () => NO_CI_CAPABILITIES,
            snapshot: async () => ({ ...snapshotOf("success"), partial: true }),
        });
        const status = track(new HeadCiStatus(s.deps));
        await status.onRepositoryChanged();
        await settle();

        expect(s.show).not.toHaveBeenCalled();
        expect(status.isPolling()).toBe(true);
    });

    it("an empty cut-short list keeps polling after the no-checks retries", async () => {
        vi.useFakeTimers();
        const s = setup({
            capabilities: async () => NO_CI_CAPABILITIES,
            snapshot: vi.fn(async (hash: string) => ({
                ...snapshotOf("none", hash, []),
                partial: true,
            })),
        });
        const status = track(new HeadCiStatus(s.deps));
        await status.onRepositoryChanged();
        await vi.advanceTimersByTimeAsync(
            HEAD_NONE_CHECK_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0),
        );

        expect(status.isPolling()).toBe(true);
    });

    it("control: a full list from a provider without runs notifies and stops", async () => {
        const s = setup({ capabilities: async () => NO_CI_CAPABILITIES });
        const status = track(new HeadCiStatus(s.deps));
        await status.onRepositoryChanged();
        await settle();

        expect(s.show).toHaveBeenCalledTimes(1);
        expect(status.isPolling()).toBe(false);
    });
});

describe("issue #449 item 11: only the current poll writes the unknown-coverage flag", () => {
    it("an old HEAD's settled detail does not clear the new HEAD's unknown coverage", async () => {
        vi.useFakeTimers();
        let head = HASH;
        const oldDetail = deferred<CommitCiDetail>();
        const s = setup({
            headHash: async () => head,
            snapshot: vi.fn(async (hash: string) =>
                snapshotOf(hash === HASH ? "success" : "failure", hash),
            ),
            detail: vi.fn((hash: string) =>
                hash === HASH
                    ? oldDetail.promise
                    : Promise.resolve(
                          detailOf([{ name: "job-0", state: "failure" }], {
                              hash,
                              runsCoverage: "partial",
                          }),
                      ),
            ),
        });
        const status = track(new HeadCiStatus(s.deps));
        void status.onRepositoryChanged();
        await vi.waitFor(() => expect(s.deps.detail).toHaveBeenCalledTimes(1));

        head = OTHER;
        await status.onRepositoryChanged();
        oldDetail.resolve(passed());
        await vi.advanceTimersByTimeAsync(0);
        s.invalidate.mockClear();
        await vi.advanceTimersByTimeAsync(3_000);

        expect(s.invalidate).toHaveBeenCalledWith(OTHER);
    });

    it("an old HEAD's failed detail does not mark the new HEAD's coverage unknown", async () => {
        let head = HASH;
        const oldDetail = deferred<CommitCiDetail>();
        const s = setup({
            headHash: async () => head,
            detail: vi.fn((hash: string) =>
                hash === HASH ? oldDetail.promise : Promise.resolve(passed(hash)),
            ),
        });
        const status = track(new HeadCiStatus(s.deps));
        void status.onRepositoryChanged();
        await vi.waitFor(() => expect(s.deps.detail).toHaveBeenCalledTimes(1));

        head = OTHER;
        await status.onRepositoryChanged();
        oldDetail.reject(new Error("old HEAD detail failed"));
        await settle();
        await status.refresh();

        expect(s.deps.detail).not.toHaveBeenCalledWith(OTHER, expect.anything(), expect.anything());
    });
});

describe("issue #449 item 12: a fenced HEAD with no checks keeps being checked", () => {
    const ladderMs = HEAD_NONE_CHECK_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);

    it("keeps polling after the no-checks retries while the fence holds", async () => {
        vi.useFakeTimers();
        const s = setup({
            isFenced: () => true,
            snapshot: vi.fn(async (hash: string) => snapshotOf("none", hash, [])),
        });
        const status = track(new HeadCiStatus(s.deps));
        await status.onRepositoryChanged();
        await vi.advanceTimersByTimeAsync(ladderMs);

        expect(status.isPolling()).toBe(true);
    });

    it("a fenced HEAD with no checks follows the pending ladder (K26)", async () => {
        vi.useFakeTimers();
        const at: number[] = [];
        const s = setup({
            isFenced: () => true,
            snapshot: vi.fn(async (hash: string) => {
                at.push(Date.now());
                return snapshotOf("none", hash, []);
            }),
        });
        const status = track(new HeadCiStatus(s.deps));
        await status.onRepositoryChanged();
        const expected = [0, 1, 2, 3, 4].map(headMonitorDelayMs);
        await vi.advanceTimersByTimeAsync(expected.reduce((sum, delay) => sum + delay, 0));

        expect(at.slice(1).map((time, index) => time - (at[index] ?? 0))).toEqual(expected);
    });

    it("control: an unfenced HEAD with no checks stops after the retries", async () => {
        vi.useFakeTimers();
        const s = setup({
            snapshot: vi.fn(async (hash: string) => snapshotOf("none", hash, [])),
        });
        const status = track(new HeadCiStatus(s.deps));
        await status.onRepositoryChanged();
        await vi.advanceTimersByTimeAsync(ladderMs);

        expect(status.isPolling()).toBe(false);
    });
});
