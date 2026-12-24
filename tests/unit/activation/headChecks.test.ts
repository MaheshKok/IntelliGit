import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const vscodeMock = vi.hoisted(() => ({
    commands: new Map<string, (...args: unknown[]) => unknown>(),
    windowState: { focused: true },
    executeCommand: vi.fn(async (..._args: unknown[]) => undefined),
    showInformationMessage: vi.fn(
        async (..._args: unknown[]): Promise<string | undefined> => undefined,
    ),
    showErrorMessage: vi.fn(async (..._args: unknown[]) => undefined),
    answerCiLogMessage: vi.fn(),
    collection: { set: vi.fn(), clear: vi.fn(), dispose: vi.fn() },
    createDiagnosticCollection: vi.fn(),
}));

vi.mock("vscode", () => ({
    window: {
        state: vscodeMock.windowState,
        createStatusBarItem: () => ({
            show: () => undefined,
            hide: () => undefined,
            dispose: () => undefined,
        }),
        onDidChangeWindowState: () => ({ dispose: () => undefined }),
        showInformationMessage: vscodeMock.showInformationMessage,
        showErrorMessage: vscodeMock.showErrorMessage,
    },
    workspace: {
        getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
        onDidChangeConfiguration: () => ({ dispose: () => undefined }),
    },
    commands: {
        registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
            vscodeMock.commands.set(id, handler);
            return { dispose: () => undefined };
        },
        executeCommand: vscodeMock.executeCommand,
    },
    StatusBarAlignment: { Left: 1 },
    l10n: { t: (message: string) => message },
    languages: { createDiagnosticCollection: vscodeMock.createDiagnosticCollection },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
    Diagnostic: class {
        source?: string;
        constructor(
            public range: unknown,
            public message: string,
            public severity: number,
        ) {}
    },
    Range: class {
        constructor(
            public startLine: number,
            public startCharacter: number,
            public endLine: number,
            public endCharacter: number,
        ) {}
    },
    Uri: { file: (fsPath: string) => ({ fsPath }) },
}));

vi.mock("../../../src/e2e/activationState", () => ({ isE2eControlChannelActive: () => true }));
vi.mock("../../../src/views/ciLogHandler", () => ({
    answerCiLogMessage: vscodeMock.answerCiLogMessage,
}));

import {
    createCiDiagnostics,
    headCooldownEnd,
    registerHeadChecks,
} from "../../../src/activation/headChecks";
import { CiActionFenceStore } from "../../../src/services/commitChecks/ciActionFence";
import { CiGenerations } from "../../../src/services/commitChecks/ciGenerations";
import { HttpError } from "../../../src/services/commitChecks/http";
import {
    PENDING_OBSERVED_KEY,
    REFRESH_HEAD_CHECKS_COMMAND,
    SHOW_HEAD_CHECKS_COMMAND,
} from "../../../src/services/commitChecks/headStatus";
import { CommitChecksRequestGateRegistry } from "../../../src/services/commitChecks/requestGate";
import { NO_CI_CAPABILITIES } from "../../../src/shared/ci/capabilities";
import {
    HEAD_NONE_CHECK_RETRY_DELAYS_MS,
    headMonitorDelayMs,
} from "../../../src/shared/ci/pollSchedule";
import type { CommitCiDetail } from "../../../src/types";

const HASH = "a".repeat(40);

describe("headCooldownEnd", () => {
    it("a GitLab cooldown does not pause an unrelated healthy GitHub HEAD", async () => {
        const gates = new CommitChecksRequestGateRegistry("cooling down", () => 1_000);
        await expect(
            gates.run("gitlab", "https://gitlab.com/api/v4/projects/o%2Fr", async () => {
                throw new HttpError(429, "HTTP 429", { "retry-after": "60" });
            }),
        ).rejects.toThrow();
        const gitlab = {
            requestBucket: async () => ({
                providerId: "gitlab" as const,
                url: "https://gitlab.com/api/v4/x",
            }),
        };
        const github = {
            requestBucket: async () => ({
                providerId: "github" as const,
                url: "https://api.github.com",
            }),
        };
        await expect(headCooldownEnd(gitlab, gates, HASH)).resolves.toBe(61_000);
        await expect(headCooldownEnd(github, gates, HASH)).resolves.toBe(0);
    });

    it("is 0 when HEAD has no provider bucket", async () => {
        const gates = new CommitChecksRequestGateRegistry("cooling down", () => 1_000);
        const none = { requestBucket: vi.fn(async () => undefined) };
        await expect(headCooldownEnd(none, gates, HASH)).resolves.toBe(0);
        expect(none.requestBucket).toHaveBeenCalledWith(HASH);
    });
});

describe("createCiDiagnostics", () => {
    it("creates the Problems collection on the first publish, not at activation", async () => {
        const root = await mkdtemp(path.join(os.tmpdir(), "intelligit-ci-diagnostics-"));
        try {
            await mkdir(path.join(root, "src"));
            await writeFile(path.join(root, "src", "app.ts"), "const a = 1;\n");
            vscodeMock.createDiagnosticCollection.mockReturnValue(vscodeMock.collection);
            const subscriptions: unknown[] = [];
            const generations = new CiGenerations();
            const diagnostics = createCiDiagnostics({
                context: { subscriptions } as never,
                executor: { run: async () => `${HASH}\n` } as never,
                repoRoot: () => root,
                generations,
                annotations: async () => ({
                    annotations: [
                        {
                            path: "src/app.ts",
                            startLine: 1,
                            endLine: 1,
                            level: "failure",
                            message: "boom",
                        },
                    ],
                    coverage: "full",
                }),
            });

            diagnostics.clear();
            expect(vscodeMock.createDiagnosticCollection).not.toHaveBeenCalled();

            const job = {
                id: "job-0",
                logicalId: "ci/job-0",
                name: "job-0",
                checkName: "job-0",
                state: "failure" as const,
                steps: [],
                checkRunId: "11",
                annotationCount: 1,
            };
            await diagnostics.show({
                repoKey: root,
                hash: HASH,
                ctx: generations.capture(root),
                detail: {
                    hash: HASH,
                    provider: "github",
                    complete: true,
                    outcome: "failure",
                    runs: [
                        {
                            id: "1",
                            name: "CI",
                            state: "failure",
                            jobs: [job],
                            jobsCoverage: "full",
                        },
                    ],
                    runsCoverage: "full",
                    otherChecks: [],
                    otherChecksCoverage: "full",
                    capabilities: {
                        ...NO_CI_CAPABILITIES,
                        runs: true,
                        jobs: true,
                        annotations: true,
                    },
                    repoKey: root,
                },
            });

            expect(vscodeMock.createDiagnosticCollection).toHaveBeenCalledExactlyOnceWith(
                "intelligit-ci",
            );
            expect(subscriptions).toEqual([vscodeMock.collection]);
            expect(vscodeMock.collection.set).toHaveBeenCalledTimes(1);
            // `show` clears the collection too, so only a new call proves the explicit clear.
            const clears = vscodeMock.collection.clear.mock.calls.length;
            diagnostics.clear();
            expect(
                vscodeMock.collection.clear,
                "clear() must empty the created collection",
            ).toHaveBeenCalledTimes(clears + 1);
        } finally {
            await removeScratchDirectories(root);
        }
    });
});

describe("registerHeadChecks commands", () => {
    function register(
        fences?: unknown,
        extra: {
            storage?: string;
            workspaceState?: unknown;
            source?: unknown;
            executor?: unknown;
            repoRoot?: () => string;
        } = {},
    ) {
        vscodeMock.commands.clear();
        vscodeMock.executeCommand.mockClear();
        const checks = {
            getChecks: vi.fn(),
            getDetail: vi.fn(),
            invalidateDetail: vi.fn(),
            capabilities: vi.fn(),
            requestBucket: vi.fn(async () => undefined),
        };
        const commitGraph = {
            ciDetailSource: () => extra.source ?? {},
            headChecksSource: () => checks,
            openChecksTab: vi.fn(),
        };
        const monitor = registerHeadChecks({
            context: {
                subscriptions: [],
                globalStorageUri: { fsPath: extra.storage ?? "/storage" },
                workspaceState: extra.workspaceState ?? {
                    get: () => undefined,
                    update: async () => undefined,
                },
            } as never,
            commitGraph: commitGraph as never,
            gitOps: { getUnpushedCommitHashes: async () => [] } as never,
            executor: (extra.executor ?? { run: async () => `${HASH}\n` }) as never,
            repoRoot: extra.repoRoot ?? (() => "/repo"),
            generations: new CiGenerations(),
            requestGates: new CommitChecksRequestGateRegistry("cooling down"),
            fences: fences as never,
            trace: () => undefined,
        });
        return { checks, commitGraph, monitor };
    }

    it("a new HEAD action fence wakes a monitor that already stopped on a settled HEAD", async () => {
        let onFence: ((change: { repoKey: string; hash: string }) => void) | undefined;
        const disposeListener = vi.fn();
        const { checks, monitor } = register({
            isFenced: () => false,
            fenceFor: () => undefined,
            fenceVersion: () => 0,
            onDidBegin: (listener: typeof onFence) => {
                onFence = listener;
                return { dispose: disposeListener };
            },
        });
        checks.capabilities.mockResolvedValue({ runs: true, jobs: true });
        checks.getChecks.mockResolvedValue({
            hash: HASH,
            state: "success",
            summary: "",
            items: [],
        });
        await monitor?.onRepositoryChanged();
        await new Promise((resolve) => setImmediate(resolve));
        expect(monitor?.isPolling(), "a settled HEAD stops the monitor").toBe(false);
        const before = checks.getChecks.mock.calls.length;
        onFence?.({ repoKey: "/repo", hash: HASH });
        await new Promise((resolve) => setImmediate(resolve));
        expect(
            checks.getChecks.mock.calls.length,
            "a new HEAD action fence must wake the settled monitor",
        ).toBeGreaterThan(before);
        monitor?.dispose();
    });

    it("real fence begin wakes a monitor that already stopped on a settled HEAD", async () => {
        const values = new Map<string, unknown>();
        const fences = new CiActionFenceStore({
            get: <T>(key: string) => values.get(key) as T | undefined,
            keys: () => [...values.keys()],
            update: async (key, value) => {
                values.set(key, value);
            },
        });
        const { checks, monitor } = register(fences);
        checks.capabilities.mockResolvedValue({ runs: true, jobs: true });
        checks.getChecks.mockResolvedValue({
            hash: HASH,
            state: "success",
            summary: "",
            items: [],
        });
        await monitor?.onRepositoryChanged();
        await new Promise((resolve) => setImmediate(resolve));
        expect(monitor?.isPolling(), "a settled HEAD stops the monitor").toBe(false);
        const before = checks.getChecks.mock.calls.length;
        await fences.begin({
            repoKey: "/repo",
            hash: HASH,
            provider: "github",
            action: "rerunFailed",
            targetId: "77",
            runId: "77",
            before: { attempt: 1, state: "failure" },
            evidence: "runAttempt",
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(
            checks.getChecks.mock.calls.length,
            "a new HEAD action fence on the real store must wake the settled monitor",
        ).toBeGreaterThan(before);
        monitor?.dispose();
        fences.dispose();
    });

    it("Show HEAD checks opens the Git Log and posts openChecksTab for HEAD", async () => {
        const { commitGraph, monitor } = register();
        await vscodeMock.commands.get(SHOW_HEAD_CHECKS_COMMAND)?.();
        expect(
            vscodeMock.executeCommand,
            "Show HEAD checks opens the Git Log first",
        ).toHaveBeenCalledWith("intelligit.showGitLog");
        expect(
            commitGraph.openChecksTab,
            "Show HEAD checks posts openChecksTab with HEAD's hash",
        ).toHaveBeenCalledWith(HASH);
        monitor?.dispose();
    });

    it("Show HEAD checks is not a refresh: it sends no CI request", async () => {
        const { checks, commitGraph, monitor } = register();
        const refresh = vi.spyOn(monitor!, "refresh");
        await vscodeMock.commands.get(SHOW_HEAD_CHECKS_COMMAND)?.();
        expect(refresh, "Show HEAD checks must not run the refresh command").not.toHaveBeenCalled();
        expect(checks.getChecks).not.toHaveBeenCalled();
        expect(
            commitGraph.openChecksTab,
            "Show HEAD checks opens the Checks tab",
        ).toHaveBeenCalledTimes(1);
        await vscodeMock.commands.get(REFRESH_HEAD_CHECKS_COMMAND)?.();
        expect(refresh, "Refresh HEAD checks runs the refresh").toHaveBeenCalledTimes(1);
        monitor?.dispose();
    });

    describe("a repository switch during a wait (#449)", () => {
        const HASH_A = "1".repeat(40);
        const HASH_B = "2".repeat(40);

        /**
         * A Git executor whose first HEAD lookup waits until `release`, answering for the
         * repository it started in, as `GitExecutor.run` does after `setRoot` moves it.
         */
        function switchingRepository() {
            let root = "/repo-a";
            let release: () => void = () => undefined;
            let held: Promise<void> | undefined = new Promise<void>((resolve) => {
                release = resolve;
            });
            const run = vi.fn(async () => {
                const startedIn = root;
                const wait = held;
                held = undefined;
                if (wait) await wait;
                return `${startedIn === "/repo-a" ? HASH_A : HASH_B}\n`;
            });
            return {
                executor: { run },
                repoRoot: () => root,
                switchTo: (next: string) => {
                    root = next;
                },
                release: () => release(),
            };
        }

        it.each(["onRepositoryChanged", "restart"] as const)(
            "%s does not poll the new repository with the old repository's HEAD (item 1)",
            async (method) => {
                const repo = switchingRepository();
                const { checks, monitor } = register(undefined, {
                    executor: repo.executor,
                    repoRoot: repo.repoRoot,
                });
                checks.capabilities.mockResolvedValue({ runs: true, jobs: true });
                checks.getChecks.mockImplementation(async (hash: string) => ({
                    hash,
                    state: "success",
                    summary: "",
                    items: [],
                }));
                const lookup = monitor![method]();
                repo.switchTo("/repo-b");
                repo.release();
                await lookup;
                for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
                const polled = checks.getChecks.mock.calls.map((call) => call[0]);
                expect(polled, `${method} must not poll /repo-b with /repo-a's HEAD`).not.toContain(
                    HASH_A,
                );
                expect(polled, `${method} must poll /repo-b's own HEAD`).toContain(HASH_B);
                monitor?.dispose();
            },
        );

        it("reads HEAD again until a lookup ends in the repository it started in (item 1)", async () => {
            const HASH_C = "3".repeat(40);
            const hashes: Record<string, string> = {
                "/repo-a": HASH_A,
                "/repo-b": HASH_B,
                "/repo-c": HASH_C,
            };
            let root = "/repo-a";
            // The first lookup and its re-read each see a switch before they answer.
            const switches = ["/repo-b", "/repo-c"];
            const run = vi.fn(async () => {
                const startedIn = root;
                const next = switches.shift();
                if (next) root = next;
                return `${hashes[startedIn]}\n`;
            });
            const { checks, monitor } = register(undefined, {
                executor: { run },
                repoRoot: () => root,
            });
            checks.capabilities.mockResolvedValue({ runs: true, jobs: true });
            checks.getChecks.mockImplementation(async (hash: string) => ({
                hash,
                state: "success",
                summary: "",
                items: [],
            }));
            await monitor?.onRepositoryChanged();
            for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
            const polled = checks.getChecks.mock.calls.map((call) => call[0]);
            expect(polled, "no HEAD read before the last switch may be polled").not.toContain(
                HASH_B,
            );
            expect(polled, "the HEAD of the repository shown now must be polled").toContain(HASH_C);
            monitor?.dispose();
        });

        it("Show HEAD checks drops the request when the repository changes while the Git Log opens (item 2)", async () => {
            let root = "/repo-a";
            const { commitGraph, monitor } = register(undefined, { repoRoot: () => root });
            vscodeMock.executeCommand.mockImplementationOnce(async () => {
                root = "/repo-b";
            });
            await vscodeMock.commands.get(SHOW_HEAD_CHECKS_COMMAND)?.();
            expect(
                commitGraph.openChecksTab,
                "a HEAD hash read in /repo-a must not open the Checks tab of /repo-b",
            ).not.toHaveBeenCalled();
            monitor?.dispose();
        });
    });

    describe("the re-run fence and the HEAD notification (#485)", () => {
        const CAPS = { ...NO_CI_CAPABILITIES, runs: true, jobs: true, rerunFailed: true };

        function deferred<T = void>() {
            let resolve!: (value: T) => void;
            const promise = new Promise<T>((done) => {
                resolve = done;
            });
            return { promise, resolve };
        }

        async function pump(): Promise<void> {
            for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
        }

        /** Turns the event loop until `done` (the claim's folder writes are real disk I/O), at most 10 seconds. */
        async function until(done: () => boolean): Promise<void> {
            const end = Date.now() + 10_000;
            while (Date.now() < end && !done()) {
                await new Promise((r) => setImmediate(r));
            }
        }

        /** Until the poll ended: it showed the notification or scheduled the next poll. */
        function pollEnded(monitor: { isPolling(): boolean } | undefined): Promise<void> {
            return until(
                () =>
                    vscodeMock.showInformationMessage.mock.calls.length > 0 ||
                    monitor?.isPolling() === true,
            );
        }

        /** A fence store over memory; its writes fail while `writes.fail` is set. */
        function fenceStore(writes = { fail: false }): CiActionFenceStore {
            const values = new Map<string, unknown>();
            return new CiActionFenceStore({
                get: <T>(key: string) => values.get(key) as T | undefined,
                keys: () => [...values.keys()],
                update: async (key, value) => {
                    if (writes.fail) throw new Error("disk full");
                    values.set(key, value);
                },
            });
        }

        /** A re-run of run-1 (attempt 1, failed) in `repoKey`. */
        function rerun(repoKey: string) {
            return {
                repoKey,
                hash: HASH,
                provider: "github" as const,
                action: "rerunFailed" as const,
                targetId: "run-1",
                runId: "run-1",
                before: { attempt: 1, state: "failure" as const },
                evidence: "runAttempt" as const,
            };
        }

        /** HEAD's detail: run-1 failed on attempt 1; attempt 2 queued, or passed when `finished`. */
        function detailOf(attempt: 1 | 2, finished = attempt === 1): CommitCiDetail {
            const state = !finished ? "queued" : attempt === 1 ? "failure" : "success";
            return {
                hash: HASH,
                provider: "github",
                complete: finished,
                outcome: finished ? state : "pending",
                runs: [
                    {
                        id: "run-1",
                        name: "CI",
                        state,
                        attempt,
                        jobs: [
                            {
                                id: `job-${attempt}`,
                                logicalId: "ci/build",
                                name: "build",
                                checkName: "build",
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
                capabilities: CAPS,
                repoKey: "/repo",
            } as CommitCiDetail;
        }

        /**
         * `/repo` settles HEAD as failed after it was seen running. The first update of the
         * seen-running record (its removal before the notification) waits for `removal`.
         */
        async function failedHead(
            fences: CiActionFenceStore,
            removal?: { reached: () => void; gate: Promise<void> },
            executor?: unknown,
        ) {
            const storage = await mkdtemp(path.join(os.tmpdir(), "intelligit-head-fence-"));
            const values = new Map<string, unknown>([
                [PENDING_OBSERVED_KEY, [{ repoKey: "/repo", hash: HASH, observedAt: Date.now() }]],
            ]);
            let held = removal;
            const workspaceState = {
                get: (key: string) => values.get(key),
                update: async (key: string, value: unknown) => {
                    const wait = key === PENDING_OBSERVED_KEY ? held : undefined;
                    held = undefined;
                    if (wait) {
                        wait.reached();
                        await wait.gate;
                    }
                    values.set(key, value);
                },
            };
            vscodeMock.showInformationMessage.mockClear();
            const registered = register(fences, {
                storage,
                workspaceState,
                ...(executor !== undefined && { executor }),
            });
            registered.checks.capabilities.mockResolvedValue(CAPS);
            registered.checks.getChecks.mockResolvedValue({
                hash: HASH,
                state: "failure",
                summary: "",
                items: [{ name: "build", description: "", state: "failure", source: "check-run" }],
            });
            registered.checks.getDetail.mockResolvedValue(detailOf(1));
            registered.checks.invalidateDetail.mockResolvedValue(undefined);
            return { ...registered, storage };
        }

        it("item 1: a re-run that begins and is confirmed while the notification is claimed holds the pre-re-run notification", async () => {
            const fences = fenceStore();
            const removalReached = deferred();
            const removalGate = deferred();
            // The first HEAD read answers at once; the restart's read waits, as a slow `git rev-parse` does.
            const lookupGate = deferred();
            let lookups = 0;
            const executor = {
                run: vi.fn(async () => {
                    lookups += 1;
                    if (lookups > 1) await lookupGate.promise;
                    return `${HASH}\n`;
                }),
            };
            const { monitor, storage } = await failedHead(
                fences,
                { reached: removalReached.resolve, gate: removalGate.promise },
                executor,
            );
            try {
                void monitor?.onRepositoryChanged();
                await removalReached.promise;
                // Re-run failed from the Checks tab: its fence begins (waking the monitor, whose
                // HEAD read now waits), and the Checks tab's next detail shows attempt 2 queued.
                await fences.begin(rerun("/repo"));
                expect(lookups, "setup: the fence's begin restarted the monitor").toBe(2);
                await fences.resolve("/repo", HASH, detailOf(2));
                expect(
                    fences.isFenced(HASH),
                    "setup: the re-run's own evidence ended the fence",
                ).toBe(false);
                removalGate.resolve();
                await pump();
                expect(
                    vscodeMock.showInformationMessage,
                    "a re-run fence begun after the poll started must hold that poll's pre-re-run notification",
                ).not.toHaveBeenCalled();
            } finally {
                removalGate.resolve();
                lookupGate.resolve();
                await pump();
                monitor?.dispose();
                fences.dispose();
                await removeScratchDirectories(storage);
            }
        });

        it("item 1 control: with no re-run, the claimed notification is shown", async () => {
            const fences = fenceStore();
            const removalReached = deferred();
            const removalGate = deferred();
            const { monitor, storage } = await failedHead(fences, {
                reached: removalReached.resolve,
                gate: removalGate.promise,
            });
            try {
                void monitor?.onRepositoryChanged();
                await removalReached.promise;
                removalGate.resolve();
                await pump();
                expect(
                    vscodeMock.showInformationMessage,
                    "a claimed notification with no re-run must be shown",
                ).toHaveBeenCalledTimes(1);
            } finally {
                monitor?.dispose();
                fences.dispose();
                await removeScratchDirectories(storage);
            }
        });

        it("item 1, fence held at the start: a fence that ends while the poll's detail read is out holds that read's pre-re-run notification", async () => {
            const fences = fenceStore();
            await fences.begin(rerun("/repo"));
            const { checks, monitor, storage } = await failedHead(fences);
            const readStarted = deferred();
            const readGate = deferred();
            // The poll's own read lags: it answers with attempt 1 after the Checks tab saw attempt 2.
            checks.getDetail.mockImplementationOnce(async () => {
                readStarted.resolve();
                await readGate.promise;
                return detailOf(1);
            });
            try {
                void monitor?.onRepositoryChanged();
                await readStarted.promise;
                await fences.resolve("/repo", HASH, detailOf(2));
                expect(fences.isFenced(HASH), "setup: the Checks tab's read ended the fence").toBe(
                    false,
                );
                readGate.resolve();
                await pollEnded(monitor);
                expect(
                    [vscodeMock.showInformationMessage.mock.calls.length, monitor?.isPolling()],
                    "a fence that ended while the poll's detail read was out must hold that read's pre-re-run notification and keep the ladder polling",
                ).toEqual([0, true]);
            } finally {
                readGate.resolve();
                monitor?.dispose();
                fences.dispose();
                await removeScratchDirectories(storage);
            }
        });

        it("item 1 control: a fence ended by the poll's own detail read is announced by the next ladder poll", async () => {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            const fences = fenceStore();
            await fences.begin(rerun("/repo"));
            const { checks, monitor, storage } = await failedHead(fences);
            checks.getChecks.mockResolvedValue({
                hash: HASH,
                state: "success",
                summary: "",
                items: [{ name: "build", description: "", state: "success", source: "check-run" }],
            });
            // The detail service ends the fence with the read it serves: attempt 2 already passed.
            checks.getDetail.mockImplementation(async () => {
                await fences.resolve("/repo", HASH, detailOf(2, true));
                return detailOf(2, true);
            });
            try {
                await monitor?.onRepositoryChanged();
                await pollEnded(monitor);
                await vi.advanceTimersByTimeAsync(headMonitorDelayMs(0));
                await until(() => vscodeMock.showInformationMessage.mock.calls.length > 0);
                await pump();
                expect(
                    [
                        vscodeMock.showInformationMessage.mock.calls.map((call) => call[0]),
                        monitor?.isPolling(),
                    ],
                    "the re-run's own result must be announced once, and then the monitor stops",
                ).toEqual([["CI passed on {0}"], false]);
            } finally {
                vi.useRealTimers();
                monitor?.dispose();
                fences.dispose();
                await removeScratchDirectories(storage);
            }
        });

        it("item 1, held for focus: a re-run whose start failed while the notification waited for focus does not lose it", async () => {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            const writes = { fail: false };
            const fences = fenceStore(writes);
            const { monitor, storage } = await failedHead(fences);
            vscodeMock.windowState.focused = false;
            try {
                await monitor?.onRepositoryChanged();
                expect(
                    [vscodeMock.showInformationMessage.mock.calls.length, monitor?.isPolling()],
                    "setup: the settled notification waits for focus with no poll scheduled",
                ).toEqual([0, false]);
                // The re-run's fence cannot be stored: begin adds it and takes it back, and no re-run is sent.
                writes.fail = true;
                await expect(fences.begin(rerun("/repo"))).rejects.toThrow("disk full");
                writes.fail = false;
                expect(fences.isFenced(HASH), "setup: the failed begin left no fence").toBe(false);
                vscodeMock.windowState.focused = true;
                await monitor?.onWindowFocused();
                await vi.advanceTimersByTimeAsync(headMonitorDelayMs(0));
                await until(() => vscodeMock.showInformationMessage.mock.calls.length > 0);
                await pump();
                expect(
                    [vscodeMock.showInformationMessage.mock.calls.length, monitor?.isPolling()],
                    "a notification held for focus while a re-run's start failed must be decided again and shown",
                ).toEqual([1, false]);
            } finally {
                vscodeMock.windowState.focused = true;
                vi.useRealTimers();
                monitor?.dispose();
                fences.dispose();
                await removeScratchDirectories(storage);
            }
        });

        it("item 2: another repository's re-run fence on the same commit does not hold this repository", async () => {
            const fences = fenceStore();
            await fences.begin(rerun("/repo-a"));
            const { monitor, storage } = await failedHead(fences);
            try {
                await monitor?.onRepositoryChanged();
                await pollEnded(monitor);
                expect(
                    [vscodeMock.showInformationMessage.mock.calls.length, monitor?.isPolling()],
                    "/repo-a's fence on the same commit must neither hold /repo's notification nor keep /repo polling",
                ).toEqual([1, false]);
            } finally {
                monitor?.dispose();
                fences.dispose();
                await removeScratchDirectories(storage);
            }
        });

        it("item 2: another repository's re-run fence does not make this settled HEAD fetch its detail", async () => {
            const fences = fenceStore();
            await fences.begin(rerun("/repo-a"));
            // Never seen running here: a passed HEAD needs no detail unless its own fence holds.
            const { checks, monitor } = register(fences);
            checks.capabilities.mockResolvedValue(CAPS);
            checks.getChecks.mockResolvedValue({
                hash: HASH,
                state: "success",
                summary: "",
                items: [{ name: "build", description: "", state: "success", source: "check-run" }],
            });
            checks.getDetail.mockResolvedValue(detailOf(2, true));
            try {
                await monitor?.onRepositoryChanged();
                await pump();
                expect(
                    [checks.getDetail.mock.calls.length, monitor?.isPolling()],
                    "/repo-a's fence on the same commit must not make /repo fetch its detail or keep polling",
                ).toEqual([0, false]);
            } finally {
                monitor?.dispose();
                fences.dispose();
            }
        });

        it("item 2: another repository's re-run fence does not keep a HEAD with no checks polling past its retries", async () => {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            const fences = fenceStore();
            await fences.begin(rerun("/repo-a"));
            const { checks, monitor } = register(fences);
            checks.capabilities.mockResolvedValue(CAPS);
            checks.getChecks.mockResolvedValue({
                hash: HASH,
                state: "none",
                summary: "",
                items: [],
            });
            try {
                await monitor?.onRepositoryChanged();
                await pump();
                for (const delay of HEAD_NONE_CHECK_RETRY_DELAYS_MS) {
                    await vi.advanceTimersByTimeAsync(delay);
                    await pump();
                }
                expect(
                    [checks.getChecks.mock.calls.length, monitor?.isPolling()],
                    "/repo-a's fence on the same commit must not keep /repo's no-checks HEAD polling",
                ).toEqual([HEAD_NONE_CHECK_RETRY_DELAYS_MS.length + 1, false]);
            } finally {
                vi.useRealTimers();
                monitor?.dispose();
                fences.dispose();
            }
        });

        it("item 2 control: this repository's own re-run fence still holds it", async () => {
            const fences = fenceStore();
            await fences.begin(rerun("/repo"));
            const { monitor, storage } = await failedHead(fences);
            try {
                await monitor?.onRepositoryChanged();
                await pollEnded(monitor);
                expect(
                    [vscodeMock.showInformationMessage.mock.calls.length, monitor?.isPolling()],
                    "/repo's own fence must hold its notification and keep it polling",
                ).toEqual([0, true]);
            } finally {
                monitor?.dispose();
                fences.dispose();
                await removeScratchDirectories(storage);
            }
        });
    });

    describe("forge text in error notifications", () => {
        // VS Code turns "[label](command:...)" in a notification into a link that runs the command.
        const LINK = "[Open Checks](command:workbench.action.terminal.new)";
        const PLAIN = "Open Checks(command:workbench.action.terminal.new)";

        function failedDetail(): CommitCiDetail {
            return {
                hash: HASH,
                provider: "github",
                complete: true,
                outcome: "failure",
                runs: [
                    {
                        id: "run-1",
                        name: "CI",
                        state: "failure",
                        jobs: [
                            {
                                id: "job-0",
                                logicalId: "ci/job-0",
                                name: "job-0",
                                checkName: "job-0",
                                state: "failure",
                                steps: [],
                            },
                        ],
                        jobsCoverage: "full",
                    },
                ],
                runsCoverage: "full",
                otherChecks: [],
                otherChecksCoverage: "full",
                capabilities: {
                    ...NO_CI_CAPABILITIES,
                    runs: true,
                    jobs: true,
                    logs: true,
                    rerunFailed: true,
                },
                repoKey: "/repo",
            };
        }

        /** Settles HEAD as failed, the user picks `choice` on the toast, and returns the error texts shown. */
        async function chooseOnFailedToast(choice: string, source: unknown): Promise<unknown[]> {
            const storage = await mkdtemp(path.join(os.tmpdir(), "intelligit-head-checks-"));
            try {
                const values = new Map<string, unknown>([
                    [
                        PENDING_OBSERVED_KEY,
                        [{ repoKey: "/repo", hash: HASH, observedAt: Date.now() }],
                    ],
                ]);
                const workspaceState = {
                    get: (key: string) => values.get(key),
                    update: async (key: string, value: unknown) => {
                        values.set(key, value);
                    },
                };
                vscodeMock.showErrorMessage.mockClear();
                vscodeMock.showInformationMessage.mockClear();
                vscodeMock.showInformationMessage.mockResolvedValueOnce(choice);
                const { checks, monitor } = register(undefined, {
                    storage,
                    workspaceState,
                    source,
                });
                checks.capabilities.mockResolvedValue(failedDetail().capabilities);
                checks.getChecks.mockResolvedValue({
                    hash: HASH,
                    state: "failure",
                    summary: "",
                    items: [
                        { name: "job-0", description: "", state: "failure", source: "check-run" },
                    ],
                });
                checks.getDetail.mockResolvedValue(failedDetail());
                await monitor?.onRepositoryChanged();
                for (let i = 0; i < 10; i += 1)
                    await new Promise((resolve) => setImmediate(resolve));
                expect(
                    vscodeMock.showInformationMessage,
                    "the failed HEAD must show its settle toast",
                ).toHaveBeenCalledTimes(1);
                monitor?.dispose();
                return vscodeMock.showErrorMessage.mock.calls.map((call) => call[0]);
            } finally {
                await removeScratchDirectories(storage);
            }
        }

        it("a log-open error holding a command link is shown without brackets", async () => {
            vscodeMock.answerCiLogMessage.mockImplementationOnce(
                async (_source: unknown, _message: unknown, reply: (r: unknown) => void) => {
                    reply({ outcome: "failed", message: LINK });
                },
            );
            const shown = await chooseOnFailedToast("Open log", {});
            expect(
                shown,
                "headChecks openLog reply.message must reach the error notification as plain text",
            ).toEqual([PLAIN]);
        });

        it.each(["failed", "signedOut"])(
            "a %s re-run error holding a command link is shown without brackets",
            async (outcome) => {
                const source = {
                    actions: { run: vi.fn(async () => ({ outcome, message: LINK })) },
                };
                const shown = await chooseOnFailedToast("Re-run failed", source);
                expect(
                    shown,
                    "headChecks rerunFailed result.message must reach the error notification as plain text",
                ).toEqual([PLAIN]);
            },
        );
    });
});
