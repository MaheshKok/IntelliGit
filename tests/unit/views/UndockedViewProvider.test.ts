import { ChangelistStore } from "../../../src/changes/changelistStore";
/**
 * Regression test for the `lastPostedPayload` reset inside `UndockedViewProvider`'s `ready` message
 * handler (`src/views/UndockedViewProvider.ts:949`, immediately before the `postCommitDetailState()`
 * call at `:950`).
 *
 * `postCommitDetailState()` (`:1908`) guards outgoing `setCommitDetail` posts against
 * `lastPostedPayload`, an exact-byte duplicate check (`src/views/shared/postedPayload.ts`).
 * `lastPostedPayload` is also reset when `open()` creates a brand new panel (`:688`) -- but that
 * branch does NOT run again just because the webview reloads. This panel sets
 * `retainContextWhenHidden: true` (`:683`), yet VS Code can still tear down and rebuild the
 * webview's OWN script context on a window/webview reload, which re-announces itself with a second
 * `ready` message while `this.panel` itself is untouched. Without the SECOND reset at `:949`, that
 * second `ready` would call `postCommitDetailState()` against a `lastPostedPayload` still holding
 * what the OLD, now-dead context received, so the identical-looking repost the reloaded context
 * actually needs would be wrongly suppressed as a duplicate -- and the restored pane would render
 * empty.
 *
 * Observation seam: option (a), a small local inspectable `postMessage`, in the style of
 * `createInspectableFakeWebviewView()` in the sibling
 * `tests/unit/views/CommitInfoViewProvider.test.ts` (which pins the identical invariant for the
 * `WebviewView`-based `CommitInfoViewProvider`). Unlike that provider, `UndockedViewProvider` owns a
 * `vscode.WebviewPanel` it creates ITSELF, internally, inside `open()` by calling
 * `vscode.window.createWebviewPanel(...)` -- there is no view object this test can build and hand in
 * directly. `webviewPanelDouble.ts`'s construction registry (`getCreatedWebviewPanels()`) is the only
 * way to reach that internally-created panel, and this test replaces its `webview.postMessage` --
 * which the shared double fixes at `() => Promise.resolve(true)` with no capture hook -- with a local
 * recorder. That plain property write always falls through to the real underlying webview object
 * (`throwingDouble.ts` has no `set` trap by design; see its own doc comment), so every later
 * `panel.webview.postMessage(...)` call -- including every one `UndockedViewProvider.postToWebview`
 * makes internally -- resolves to this recorder. The E2E control channel
 * (`setE2eControlChannelActive`, `getE2eWebviewCaptureSink`) is never touched: it defaults to
 * inactive, and `captureWebview` (`src/e2e/webviewCapture.ts`) returns the panel unwrapped and
 * identity-equal while it is -- which is exactly what makes the patched `postMessage` visible to
 * production code in the first place.
 *
 * A real seeded repository is used rather than a stub `GitOps`: the `ready` handler's own fan-out
 * (`sendBranches`, `loadInitial`, `refreshCommitPanelData`) calls real `GitOps` methods, matching the
 * construction recipe `tests/visual/recorder/recordUndockedWebviewFixture.ts` already uses to drive
 * this same provider through this same message.
 */

import { describe, expect, it, vi } from "vitest";

import { createCommitInfoVscodeDouble } from "../../visual/recorder/commitInfoVscodeDouble";

// Hoisted above the imports below -- see `CommitInfoViewProvider.test.ts` /
// `recordCommitInfoWebviewFixture.test.ts` for why this must be a plain, non-mocked import ahead of
// the `vi.mock` call it feeds.
vi.mock("vscode", () => createCommitInfoVscodeDouble());

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { CommitCiDetail, CommitDetail, WorkingFile } from "../../../src/types";
import { setE2eControlChannelActive } from "../../../src/e2e/activationState";
import { NO_CI_CAPABILITIES } from "../../../src/shared/ci/capabilities";
import type { WorkingFileStatsLoader } from "../../../src/views/workingFileStatsLoader";
import { GitExecutor } from "../../../src/git/executor";
import { RepositoryMutationCoordinator } from "../../../src/git/mutationCoordinator";
import { GitOps } from "../../../src/git/operations";
import { RepositoryLock } from "../../../src/git/repositoryLock";
import { RepositoryMutationGate } from "../../../src/git/repositoryMutationGate";
import { normalizeCommitChecksSettings } from "../../../src/services/commitChecks/settingsConfig";
import { ShelfService } from "../../../src/services/shelfService";
import { resolveShelfPaths } from "../../../src/shelf/paths";
import { ShelfStore } from "../../../src/shelf/store";
import { connectedChangelists } from "../../helpers/connectedChangelists";
import { UndockedViewProvider } from "../../../src/views/UndockedViewProvider";
import { seedFixtureTemplate } from "../../fixtures/repo/seed";
import { toGitEnvironment } from "../../visual/recorder/recordingGitEnvironment";
import {
    buildUndockedProviderConstructorArguments,
    buildUndockedWorkspaceConfiguration,
} from "../../visual/recorder/recordUndockedWebviewFixture";
import {
    type FakeWebviewPanel,
    getCreatedWebviewPanels,
    resetCreatedWebviewPanelsForTests,
} from "../../visual/recorder/webviewPanelDouble";
import {
    resetFakeWorkspaceConfigurationForTests,
    setFakeWorkspaceConfiguration,
} from "../../visual/recorder/workspaceConfigurationDouble";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";
import { createNoopNativeCommitInputBridge } from "../../helpers/nativeCommitInputBridgeDouble";
import type * as vscode from "vscode";
import * as vscodeRuntime from "vscode";
import type { NativeCommitInputBridgeOptions } from "../../../src/views/nativeCommitInputBridge";

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

/** Resolves once every microtask queued synchronously up to this call has drained -- same technique
 * (and same justification) as `CommitInfoViewProvider.test.ts`'s own `flushMicrotasks`: nothing in
 * this double's chain does real timer or I/O work, so a single `setImmediate` tick is enough to
 * observe `setCommitDetail`'s fire-and-forget decoration settle. */
function flushMicrotasks(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

function sampleCommitDetail(): CommitDetail {
    return {
        hash: "a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
        shortHash: "a1b2c3d4",
        message: "Add conflict target",
        body: "",
        author: "IntelliGit Fixture Repo",
        email: "intelligit-fixture@example.invalid",
        date: "2000-01-01T01:00:00Z",
        parentHashes: ["70fa528600605d9b3f1fce7aa04ec799ed494ffd"],
        refs: [],
        files: [{ path: "conflict.txt", status: "A", additions: 3, deletions: 0 }],
    };
}

function setCommitDetailMessages(posted: readonly unknown[]): Record<string, unknown>[] {
    return posted.filter(
        (message): message is Record<string, unknown> =>
            isRecord(message) && message.type === "setCommitDetail",
    );
}

function pendingStatsFile(path: string): WorkingFile {
    return {
        path,
        status: "M",
        staged: false,
        additions: 0,
        deletions: 0,
        statsState: "pending",
    };
}

interface BridgeHarness {
    options?: NativeCommitInputBridgeOptions;
    attached: string[];
    detached: string[];
    visible: boolean[];
    setFromPanel: Array<{ root: string; message: string }>;
    disposed: boolean;
    throwOnSet: boolean;
    order: string[];
}

function createRecordingWorkspaceState(
    initial: Record<string, unknown> = {},
    order: string[] = [],
) {
    const values = new Map(Object.entries(initial));
    const events: string[] = [];
    return {
        values,
        events,
        state: {
            get: ((key: string, defaultValue?: unknown) =>
                values.has(key) ? values.get(key) : defaultValue) as vscode.Memento["get"],
            update: async (key: string, value: unknown): Promise<void> => {
                events.push(`persist:${key}:${String(value)}`);
                order.push("persist");
                if (value === undefined) values.delete(key);
                else values.set(key, value);
            },
            keys: (): readonly string[] => [...values.keys()],
        } as vscode.Memento,
    };
}

function createBridgeFactory(harness: BridgeHarness) {
    return (options: NativeCommitInputBridgeOptions) => {
        harness.options = options;
        return {
            attach: (root: string): void => harness.attached.push(root),
            detach: (root: string): void => harness.detached.push(root),
            setFromPanel: (root: string, message: string): void => {
                if (harness.throwOnSet) throw new Error("native setter failed");
                harness.setFromPanel.push({ root, message });
                harness.order.push("bridge");
            },
            setVisible: (visible: boolean): void => harness.visible.push(visible),
            dispose: (): void => {
                harness.disposed = true;
            },
        };
    };
}

function createTestUndockedViewProvider(
    ...args: ConstructorParameters<typeof UndockedViewProvider>
): UndockedViewProvider {
    const options = args[7];
    args[7] = {
        ...options,
        nativeCommitInputBridgeFactory:
            options?.nativeCommitInputBridgeFactory ?? createNoopNativeCommitInputBridge,
    };
    return new UndockedViewProvider(...args);
}

function createBridgeProvider(
    root = "/repo-a",
    repositories = [
        { root, label: root, kind: "repository" as const },
        { root: "/repo-b", label: "/repo-b", kind: "repository" as const },
    ],
) {
    const bridge: BridgeHarness = {
        attached: [],
        detached: [],
        visible: [],
        setFromPanel: [],
        disposed: false,
        throwOnSet: false,
        order: [],
    };
    const workspace = createRecordingWorkspaceState({}, bridge.order);
    const gitOps = new GitOps(new GitExecutor(root));
    const args = [
        ...buildUndockedProviderConstructorArguments({
            repoRoot: root,
            gitOps,
        }),
    ];
    args[4] = workspace.state;
    args[7] = {
        ...(args[7] as object),
        repositories,
        nativeCommitInputBridgeFactory: createBridgeFactory(bridge),
    };
    const provider = createTestUndockedViewProvider(...args);
    return { bridge, provider, workspace, root, repositories, gitOps };
}

function openTestPanel(provider: UndockedViewProvider): FakeWebviewPanel {
    resetCreatedWebviewPanelsForTests();
    provider.open();
    const panel = getCreatedWebviewPanels().at(-1);
    if (!panel) throw new Error("provider did not open a webview panel");
    return panel;
}

/**
 * Replaces `panel.webview.postMessage` -- which the shared double discards unconditionally -- with a
 * local recorder, and returns the array it appends to. See this file's own header for why the plain
 * property write is guaranteed to be seen by the provider's own later calls.
 */
function attachPostedMessageRecorder(panel: FakeWebviewPanel): unknown[] {
    const posted: unknown[] = [];
    panel.webview.postMessage = (message: unknown) => {
        posted.push(message);
        return Promise.resolve(true);
    };
    return posted;
}

describe("UndockedViewProvider addressed mutations", () => {
    it.each([
        { type: "push" },
        { type: "pull" },
        { type: "fetch" },
        { type: "sync" },
        { type: "publishBranch" },
        { type: "commitSelected", message: "late", paths: ["same.txt"], amend: false, push: false },
        { type: "worktreeAction", action: "lock", path: "/linked" },
        { type: "commitAction", action: "revertCommit", hash: "a".repeat(40) },
    ])("refuses stale $type requests instead of retargeting B", async (message) => {
        const { provider, gitOps } = createBridgeProvider("/repo-b", [
            { root: "/repo-a", label: "A", kind: "repository" },
            { root: "/repo-b", label: "B", kind: "repository" },
        ]);
        const mutation = vi.fn();
        const spy = vi.spyOn(gitOps, "deriveFor").mockReturnValue({
            push: mutation,
            pullRebase: mutation,
            fetch: mutation,
            commit: mutation,
        } as never);
        const panel = openTestPanel(provider);
        try {
            await expect(
                panel.receiveMessage({ ...message, repositoryRoot: "/repo-a" }),
            ).rejects.toThrow("The requested repository is no longer available.");
            expect(mutation).not.toHaveBeenCalled();
        } finally {
            spy.mockRestore();
            provider.dispose();
        }
    });

    it.each([
        { type: "setLogFilters", filters: { authors: [], me: false, date: null, paths: ["src"] } },
        { type: "pickLogPaths" },
    ])(
        "refuses a $type request sent before a repository switch, without an error",
        async (message) => {
            const { provider } = createBridgeProvider("/repo-a", [
                { root: "/repo-a", label: "A", kind: "repository" },
                { root: "/repo-b", label: "B", kind: "repository" },
            ]);
            const panel = openTestPanel(provider);
            const post = vi.spyOn(
                provider as unknown as { postToWebview(message: unknown): void },
                "postToWebview",
            );
            try {
                // The filters reset before the reload, which these made-up roots cannot read.
                await provider.setActiveRepositoryRoot("/repo-b").catch(() => undefined);
                const held = post.mock.calls
                    .map(([sent]) => sent as { type?: string })
                    .filter((sent) => sent.type === "logFilters")
                    .at(-1);
                expect(held, "the switch posts its new epoch").toMatchObject({ epoch: 1 });
                // The order undocked-log-filters.test.tsx replays into the webview.
                const types = post.mock.calls.map(([sent]) => (sent as { type?: string }).type);
                expect(types.indexOf("logFilters")).toBeLessThan(types.indexOf("repositories"));
                post.mockClear();
                await panel.receiveMessage({ ...message, epoch: 0 });
                expect(post.mock.calls.map(([sent]) => sent)).toEqual([held]);
            } finally {
                provider.dispose();
            }
        },
    );
});

describe("UndockedViewProvider commit-detail re-post on webview reload", () => {
    it(
        "re-posts the selected commit detail when `ready` fires again without a new panel, even " +
            "though the payload is byte-identical to what the previous webview context received",
        async () => {
            const parentDir = await mkdtemp(
                path.join(tmpdir(), "intelligit-undocked-provider-test-"),
            );
            resetCreatedWebviewPanelsForTests();
            resetFakeWorkspaceConfigurationForTests();
            try {
                const template = await seedFixtureTemplate(path.join(parentDir, "repo"), {
                    homeParent: parentDir,
                });
                const gitOps = new GitOps(
                    new GitExecutor(template.root, undefined, toGitEnvironment(template.env)),
                );
                setFakeWorkspaceConfiguration(buildUndockedWorkspaceConfiguration());

                const provider = createTestUndockedViewProvider(
                    ...buildUndockedProviderConstructorArguments({
                        repoRoot: template.root,
                        gitOps,
                    }),
                );

                provider.open();
                const createdPanels = getCreatedWebviewPanels();
                expect(
                    createdPanels.length,
                    "open() must create exactly one webview panel",
                ).toEqual(1);
                const [panel] = createdPanels;
                if (!panel) {
                    throw new Error("UndockedViewProvider.open() did not create a webview panel.");
                }
                const posted = attachPostedMessageRecorder(panel);

                await panel.receiveMessage({ type: "ready" });

                const detail = sampleCommitDetail();
                provider.setCommitDetail(detail);
                // setCommitDetail's own icon-theme decoration runs as a fire-and-forget async chain
                // (see UndockedViewProvider.ts:601); flush the microtask queue so its settled
                // effects -- including any second post it makes on top of the immediate one -- are
                // captured before reading the count below.
                await flushMicrotasks();

                const beforeReload = setCommitDetailMessages(posted);
                expect(
                    beforeReload.length,
                    "setCommitDetail must post the selected commit detail at least once before " +
                        "the reload",
                ).toBeGreaterThanOrEqual(1);
                const countBeforeReload = beforeReload.length;
                const lastPayloadBeforeReload = beforeReload[countBeforeReload - 1];

                // The point of this test: a second `ready` fires WITHOUT a second `open()` call, so
                // open()'s own create-panel reset (UndockedViewProvider.ts:688) never runs again --
                // only the reset inside the `ready` case itself (:949) can save this repost.
                await panel.receiveMessage({ type: "ready" });
                await flushMicrotasks();

                const afterReload = setCommitDetailMessages(posted);
                expect(
                    afterReload.length,
                    "the reloaded webview context must receive a fresh setCommitDetail post " +
                        "instead of being silently suppressed as a duplicate of what the " +
                        "previous, now-dead webview context already received",
                ).toBeGreaterThan(countBeforeReload);
                expect(
                    afterReload[afterReload.length - 1],
                    "the re-post must carry the exact same commit-detail payload as before the " +
                        "reload -- byte-identical is the whole point; a duplicate guard keyed only " +
                        "on the payload would have swallowed this post",
                ).toEqual(lastPayloadBeforeReload);
            } finally {
                for (const createdPanel of getCreatedWebviewPanels()) createdPanel.dispose();
                resetCreatedWebviewPanelsForTests();
                resetFakeWorkspaceConfigurationForTests();
                await removeScratchDirectories(parentDir);
            }
        },
    );
});

it.each(["before", "while", "again after"])(
    "reads the files again when its refresh began before a targeted operation ended, with changelists loaded %s that (#598)",
    async (loaded) => {
        const parentDir = await mkdtemp(path.join(tmpdir(), "intelligit-undocked-late-"));
        resetCreatedWebviewPanelsForTests();
        resetFakeWorkspaceConfigurationForTests();
        setFakeWorkspaceConfiguration(buildUndockedWorkspaceConfiguration());
        try {
            const { root, env } = await seedFixtureTemplate(path.join(parentDir, "repo"), {
                homeParent: parentDir,
            });
            const gitOps = new GitOps(new GitExecutor(root, undefined, toGitEnvironment(env)));
            const args = [...buildUndockedProviderConstructorArguments({ repoRoot: root, gitOps })];
            args[4] = createRecordingWorkspaceState().state;
            const provider = createTestUndockedViewProvider(...args);
            const panel = openTestPanel(provider);
            const host = provider as unknown as {
                refreshCommitPanelData(silent: boolean): Promise<void>;
                changeWorkflow(root: string): { settled(): Promise<void> };
            };
            const load = async () => {
                await panel.receiveMessage({ type: "loadChangelists", repositoryRoot: root });
                await host.changeWorkflow(root).settled();
            };
            const store = ChangelistStore.forStorage(args[4]);
            if (loaded !== "while") await load();
            else await store.connect(root, path.join(root, ".git"));
            const known = Object.keys(store.get(root).files);

            const read = GitOps.prototype.getStatus;
            const answer = Promise.withResolvers<void>();
            const begun = Promise.withResolvers<void>();
            vi.spyOn(GitOps.prototype, "getStatus").mockImplementationOnce(async function (
                this: GitOps,
                options,
            ) {
                const files = await read.call(this, options);
                begun.resolve();
                await answer.promise;
                return files;
            });
            const refresh = host.refreshCommitPanelData(true);
            await begun.promise;
            if (loaded === "again after") {
                answer.resolve();
                await refresh;
                await host.changeWorkflow(root).settled();
            }
            await writeFile(path.join(root, "late.txt"), "late\n");
            (await store.holdObservers(root))();
            if (loaded === "while") await load();
            else await store.reconcileFiles(root, [...known, "late.txt"]);
            expect(store.get(root).files, "control").toHaveProperty(["late.txt"]);
            const reconciled = vi.spyOn(store, "reconcileFiles");
            if (loaded === "again after") await load();
            answer.resolve();
            await refresh;

            await vi.waitFor(() =>
                expect(reconciled.mock.settledResults.map(({ type }) => type)).toContain(
                    "fulfilled",
                ),
            );
            expect(store.get(root).files, "the old refresh forgot the file").toHaveProperty([
                "late.txt",
            ]);
            provider.dispose();
        } finally {
            vi.restoreAllMocks();
            resetCreatedWebviewPanelsForTests();
            resetFakeWorkspaceConfigurationForTests();
            await removeScratchDirectories(parentDir);
        }
    },
);

describe("UndockedViewProvider CI column flag", () => {
    it("the Git Log host posts the CI column as off while the Checks tab switch is off", async () => {
        const parentDir = await mkdtemp(path.join(tmpdir(), "intelligit-undocked-ci-column-"));
        resetFakeWorkspaceConfigurationForTests();
        try {
            const template = await seedFixtureTemplate(path.join(parentDir, "repo"), {
                homeParent: parentDir,
            });
            const gitOps = new GitOps(
                new GitExecutor(template.root, undefined, toGitEnvironment(template.env)),
            );
            setFakeWorkspaceConfiguration(buildUndockedWorkspaceConfiguration());
            /** The CI column flag of every `setBranches` message one panel posts on `ready`. */
            const postedColumnFlags = async (showCiColumn: boolean): Promise<unknown[]> => {
                const args = buildUndockedProviderConstructorArguments({
                    repoRoot: template.root,
                    gitOps,
                });
                args[6] = { ...normalizeCommitChecksSettings({}), showCiColumn };
                const provider = createTestUndockedViewProvider(...args);
                try {
                    const panel = openTestPanel(provider);
                    const posted = attachPostedMessageRecorder(panel);
                    await panel.receiveMessage({ type: "ready" });
                    await flushMicrotasks();
                    const branches = posted.filter(
                        (message): message is Record<string, unknown> =>
                            isRecord(message) && message.type === "setBranches",
                    );
                    expect(branches.length, "ready posts the branches message").toBeGreaterThan(0);
                    return branches.map((message) => message.showCiColumn);
                } finally {
                    provider.dispose();
                }
            };
            setE2eControlChannelActive(false);
            expect(
                (await postedColumnFlags(true)).every((flag) => flag !== true),
                "the setting is on but the switch is off: the column stays off",
            ).toBe(true);
            setE2eControlChannelActive(true);
            expect(
                await postedColumnFlags(true),
                "the control: with the switch on the setting reaches the webview",
            ).toContain(true);
        } finally {
            setE2eControlChannelActive(false);
            for (const createdPanel of getCreatedWebviewPanels()) createdPanel.dispose();
            resetCreatedWebviewPanelsForTests();
            resetFakeWorkspaceConfigurationForTests();
            await removeScratchDirectories(parentDir);
        }
    });
});

describe("UndockedViewProvider native commit bridge wiring", () => {
    it("keeps a late amend reply from replacing a newer All draft", async () => {
        const { bridge, provider, workspace, root, gitOps } = createBridgeProvider();
        const reply = Promise.withResolvers<string>();
        const error = vi
            .spyOn(vscodeRuntime.window, "showErrorMessage")
            .mockResolvedValueOnce(undefined);
        vi.spyOn(gitOps, "deriveFor").mockReturnValue({
            getLastCommitMessage: () => reply.promise,
        } as GitOps);
        const panel = openTestPanel(provider);
        const request = panel.receiveMessage({ type: "getLastCommitMessage" });
        const store = ChangelistStore.forStorage(workspace.state);
        await store.saveDraft(root, "all", "", "newer user text");
        reply.resolve("old commit text");
        await request;
        expect(store.draft(root, "all")).toBe("newer user text");
        expect(error).toHaveBeenCalledWith(
            "The commit draft changed. Review the latest text before retrying.",
        );
        error.mockRestore();
        expect(bridge.setFromPanel).toEqual([]);
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });

    it("keeps a compatibility All save out of the focused named-list native mirror", async () => {
        const { bridge, provider, workspace, root } = createBridgeProvider();
        const store = ChangelistStore.forStorage(workspace.state);
        await store.saveDraft(root, "default", "", "named draft");
        store.selectDraft(root, "default");
        const panel = openTestPanel(provider);
        await panel.receiveMessage({
            type: "saveCommitDraft",
            repositoryRoot: root,
            message: "aggregate draft",
        });
        expect(store.draft(root, "all")).toBe("aggregate draft");
        expect(store.draft(root, "default")).toBe("named draft");
        expect(bridge.setFromPanel).toEqual([]);
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });

    it("saveCommitDraft calls setFromPanel before persistence", async () => {
        const { bridge, provider, workspace, root } = createBridgeProvider();
        const panel = openTestPanel(provider);

        await panel.receiveMessage({
            type: "saveCommitDraft",
            repositoryRoot: root,
            message: "panel",
        });

        expect(bridge.setFromPanel).toEqual([{ root, message: "panel" }]);
        expect(bridge.order).toEqual(["bridge", "persist"]);
        expect(ChangelistStore.forStorage(workspace.state).draft(root, "all")).toBe("panel");
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });

    it("native change posts restoreCommitDraft after persistence", async () => {
        const { bridge, provider, workspace, root } = createBridgeProvider();
        const panel = openTestPanel(provider);
        const posted: unknown[] = [];
        panel.webview.postMessage = (message: unknown) => {
            posted.push(message);
            return Promise.resolve(true);
        };
        const callbacks = bridge.options;
        if (!callbacks) throw new Error("bridge factory did not receive callbacks");

        callbacks.persistDraft(root, "native");
        callbacks.onNativeChange(root, "native");

        await vi.waitFor(() => expect(bridge.order).toEqual(["persist"]));
        await vi.waitFor(() =>
            expect(posted.at(-1)).toMatchObject({ type: "restoreCommitDraft", message: "native" }),
        );
        expect(ChangelistStore.forStorage(workspace.state).draft(root, "all")).toBe("native");
        expect(posted.at(-1)).toEqual({
            type: "restoreCommitDraft",
            repositoryRoot: root,
            message: "native",
        });
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });

    it("saveCommitDraft still persists when the bridge throws", async () => {
        const { bridge, provider, workspace, root } = createBridgeProvider();
        bridge.throwOnSet = true;
        const panel = openTestPanel(provider);

        await panel.receiveMessage({
            type: "saveCommitDraft",
            repositoryRoot: root,
            message: "safe",
        });

        expect(ChangelistStore.forStorage(workspace.state).draft(root, "all")).toBe("safe");
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });

    it("successful clear-on-commit clears native input while panel is hidden", async () => {
        setFakeWorkspaceConfiguration(buildUndockedWorkspaceConfiguration());
        const { bridge, provider, root, gitOps } = createBridgeProvider();
        const panel = openTestPanel(provider);
        panel.setVisible(false);
        vi.spyOn(gitOps, "deriveFor").mockReturnValue({
            commit: () => Promise.resolve(),
        } as GitOps);
        vi.spyOn(provider as never, "refreshCommitPanelData" as never).mockResolvedValue(undefined);
        const window = vscodeRuntime.window as unknown as Record<string, unknown>;
        const vscodeNamespace = vscodeRuntime as unknown as Record<string, unknown>;
        vscodeNamespace.ProgressLocation = { Notification: 15 };
        window.withProgress = async (
            _options: unknown,
            task: (progress: unknown) => Promise<void>,
        ) => task({ report: (): void => {} });
        window.showInformationMessage = (): undefined => undefined;
        await panel.receiveMessage({ type: "commit", message: "commit" });

        expect(bridge.setFromPanel).toContainEqual({ root, message: "" });
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
        delete window.withProgress;
        delete window.showInformationMessage;
        delete vscodeNamespace.ProgressLocation;
        resetFakeWorkspaceConfigurationForTests();
    });

    it("getLastCommitMessage mirrors loaded text to native input and store", async () => {
        const { bridge, provider, workspace, root, gitOps } = createBridgeProvider();
        vi.spyOn(gitOps, "deriveFor").mockReturnValue({
            getLastCommitMessage: () => Promise.resolve("last message"),
        } as GitOps);
        const panel = openTestPanel(provider);

        await panel.receiveMessage({ type: "getLastCommitMessage" });

        expect(bridge.setFromPanel).toContainEqual({ root, message: "last message" });
        expect(ChangelistStore.forStorage(workspace.state).draft(root, "all")).toBe("last message");
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });

    it("drops a last-message reply after A to B to A switch with newer draft", async () => {
        const rootA = "/repo-a";
        const rootB = "/repo-b";
        const { bridge, provider, workspace, repositories, gitOps } = createBridgeProvider(rootA);
        const panel = openTestPanel(provider);
        const posted: unknown[] = [];
        panel.webview.postMessage = (message: unknown) => {
            posted.push(message);
            return Promise.resolve(true);
        };
        const reply = Promise.withResolvers<string>();
        vi.spyOn(gitOps, "deriveFor").mockReturnValue({
            getLastCommitMessage: () => reply.promise,
        } as GitOps);
        const request = panel.receiveMessage({ type: "getLastCommitMessage" });
        vi.spyOn(provider as never, "reloadSelectedRepository" as never).mockResolvedValue(
            undefined,
        );
        provider.setRepositories(repositories, rootB);
        provider.setRepositories(repositories, rootA);
        await ChangelistStore.forStorage(workspace.state).saveDraft(
            rootA,
            "all",
            "",
            "newer draft",
        );
        reply.resolve("stale last message");
        await request;

        expect(bridge.setFromPanel).toEqual([]);
        expect(ChangelistStore.forStorage(workspace.state).draft(rootA, "all")).toBe("newer draft");
        expect(
            posted.filter((message) => isRecord(message) && message.type === "lastCommitMessage"),
        ).toEqual([]);
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });

    it("constructor and identical setRepositories attach every initial root", () => {
        const { bridge, provider, repositories } = createBridgeProvider();

        expect(bridge.attached).toEqual(repositories.map((repository) => repository.root));
        expect(bridge.detached).toEqual([]);

        provider.setRepositories(repositories, repositories[0]?.root);

        expect(bridge.detached).toEqual([]);
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });

    it("setRepositories detaches a removed root and attaches an added one", () => {
        const { bridge, provider, repositories } = createBridgeProvider();
        const repoC = { root: "/repo-c", label: "/repo-c", kind: "repository" as const };

        provider.setRepositories([...repositories.slice(0, 1), repoC]);

        expect(bridge.detached).toEqual(["/repo-b"]);
        expect(bridge.attached.slice(2)).toEqual(["/repo-a", "/repo-c"]);
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });

    it("visibility toggles and disposal reach the bridge", () => {
        const { bridge, provider } = createBridgeProvider();
        const panel = openTestPanel(provider);
        panel.setVisible(false);
        panel.setVisible(true);
        provider.dispose();

        expect(bridge.visible).toEqual([true, false, true, false]);
        expect(bridge.disposed).toBe(true);
        resetCreatedWebviewPanelsForTests();
    });

    it("closing the panel aborts queued working-file statistics", async () => {
        const { provider, root, gitOps } = createBridgeProvider();
        const panel = openTestPanel(provider);
        const posted = attachPostedMessageRecorder(panel);
        const privateProvider = provider as unknown as {
            fileStats: WorkingFileStatsLoader;
            files: WorkingFile[];
        };
        privateProvider.files = privateProvider.fileStats.reset([
            pendingStatsFile("first.txt"),
            pendingStatsFile("second.txt"),
        ]);
        const revision = privateProvider.files[0]?.statsRevision;
        let blockedSignal: AbortSignal | undefined;
        const read = vi.fn(
            (_files: readonly WorkingFile[], _paths: readonly string[], signal: AbortSignal) =>
                new Promise<WorkingFile[]>((resolve) => {
                    blockedSignal = signal;
                    signal.addEventListener("abort", () => resolve([]), { once: true });
                }),
        );
        const deriveFor = vi
            .spyOn(gitOps, "deriveFor")
            .mockReturnValue({ getWorkingFileStats: read } as GitOps);

        const first = panel.receiveMessage({
            type: "requestWorkingFileStats",
            repositoryRoot: root,
            revision,
            paths: ["first.txt"],
        });
        const second = panel.receiveMessage({
            type: "requestWorkingFileStats",
            repositoryRoot: root,
            revision,
            paths: ["second.txt"],
        });
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));

        panel.dispose();

        expect(
            blockedSignal?.aborted,
            "the registered panel-disposal callback must abort the active statistics read",
        ).toBe(true);
        await Promise.all([first, second]);
        expect(
            read,
            "the queued second read must never start after disposal",
        ).toHaveBeenCalledTimes(1);
        expect(
            posted.filter((message) => isRecord(message) && message.type === "workingFileStats"),
            "a closed panel must not receive a late statistics reply",
        ).toEqual([]);
        deriveFor.mockRestore();
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });
    it("reads ignored files only on request for the selected repository and stops on close", async () => {
        const { provider, root, gitOps } = createBridgeProvider();
        const panel = openTestPanel(provider);
        const posted = attachPostedMessageRecorder(panel);
        let blockedSignal: AbortSignal | undefined;
        const listIgnoredFiles = vi
            .fn()
            .mockResolvedValueOnce({
                entries: [{ path: "dist", directory: true }],
                truncated: false,
            })
            .mockImplementationOnce(
                (signal: AbortSignal) =>
                    new Promise((_resolve, reject) => {
                        blockedSignal = signal;
                        signal.addEventListener("abort", () => reject(new Error("aborted")), {
                            once: true,
                        });
                    }),
            );
        const deriveFor = vi
            .spyOn(gitOps, "deriveFor")
            .mockReturnValue({ listIgnoredFiles } as unknown as GitOps);

        await panel.receiveMessage({
            type: "loadIgnoredFiles",
            repositoryRoot: root,
            requestId: 1,
        });
        expect(listIgnoredFiles).toHaveBeenCalledTimes(1);
        expect(
            posted.filter((message) => isRecord(message) && message.type === "ignoredFiles"),
        ).toEqual([
            {
                type: "ignoredFiles",
                repositoryRoot: root,
                requestId: 1,
                files: [{ path: "dist", directory: true }],
                truncated: false,
            },
        ]);

        // A stale cancel from a retired repository is harmless rather than an error.
        await panel.receiveMessage({ type: "cancelIgnoredFiles", repositoryRoot: "/retired" });
        expect(posted.filter((message) => isRecord(message) && message.type === "error")).toEqual(
            [],
        );

        const running = panel.receiveMessage({
            type: "loadIgnoredFiles",
            repositoryRoot: root,
            requestId: 2,
        });
        await vi.waitFor(() => expect(listIgnoredFiles).toHaveBeenCalledTimes(2));
        panel.dispose();
        await running;
        expect(blockedSignal?.aborted).toBe(true);
        expect(
            posted.filter((message) => isRecord(message) && message.type === "ignoredFiles"),
        ).toHaveLength(1);
        deriveFor.mockRestore();
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });
    it("drops an ignored-files request still addressed to the repository just switched away from", async () => {
        const { provider, gitOps } = createBridgeProvider();
        const panel = openTestPanel(provider);
        const listIgnoredFiles = vi.fn();
        const deriveFor = vi
            .spyOn(gitOps, "deriveFor")
            .mockReturnValue({ listIgnoredFiles } as unknown as GitOps);
        // The webview resets and asks again before it learns the new root from the host.
        await provider.setActiveRepositoryRoot("/repo-b").catch(() => undefined);
        const posted = attachPostedMessageRecorder(panel);

        await panel.receiveMessage({
            type: "loadIgnoredFiles",
            repositoryRoot: "/repo-a",
            requestId: 3,
        });

        expect(posted.filter((message) => isRecord(message) && message.type === "error")).toEqual(
            [],
        );
        expect(listIgnoredFiles).not.toHaveBeenCalled();
        deriveFor.mockRestore();
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });
    it("drops an ignored-files request for a repository no longer in the panel", async () => {
        const { provider, root, gitOps } = createBridgeProvider();
        const panel = openTestPanel(provider);
        const listIgnoredFiles = vi.fn();
        const deriveFor = vi
            .spyOn(gitOps, "deriveFor")
            .mockReturnValue({ listIgnoredFiles } as unknown as GitOps);
        // With no repository left, the panel keeps its last root but no longer offers it.
        provider.setRepositories([]);

        await panel
            .receiveMessage({ type: "loadIgnoredFiles", repositoryRoot: root, requestId: 4 })
            .catch(() => undefined);

        expect(listIgnoredFiles).not.toHaveBeenCalled();
        deriveFor.mockRestore();
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });
    it("drops an ignored-files request naming no repository when none is left", async () => {
        const { provider, gitOps } = createBridgeProvider();
        const panel = openTestPanel(provider);
        const listIgnoredFiles = vi.fn();
        const deriveFor = vi
            .spyOn(gitOps, "deriveFor")
            .mockReturnValue({ listIgnoredFiles } as unknown as GitOps);
        provider.setRepositories([]);

        await panel
            .receiveMessage({ type: "loadIgnoredFiles", requestId: 5 })
            .catch(() => undefined);

        expect(listIgnoredFiles).not.toHaveBeenCalled();
        deriveFor.mockRestore();
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });
    it("numbers a repository switch that keeps the root, so the webview asks for ignored files again", () => {
        const { provider, repositories } = createBridgeProvider();
        const panel = openTestPanel(provider);
        const posted = attachPostedMessageRecorder(panel);
        const switches = () =>
            posted.flatMap((message) =>
                isRecord(message) && message.type === "repositories"
                    ? [message.repositorySwitch]
                    : [],
            );

        const workGuard = () =>
            (provider as unknown as { repositorySwitchSeq: number }).repositorySwitchSeq;

        provider.setRepositories(repositories);
        // Removing the last repository keeps the root but stops its listing; re-adding keeps it too.
        provider.setRepositories([]);
        const guardWhileRemoved = workGuard();
        provider.setRepositories(repositories);
        // Work started while removed, such as a stash refresh, still finishes after the re-add.
        expect(workGuard()).toBe(guardWhileRemoved);
        // A list refresh that keeps the root offered is no switch.
        provider.setRepositories(repositories);

        const [before, removed, readded, refreshed] = switches();
        expect(before).toEqual(expect.any(Number));
        expect(removed).toBeGreaterThan(before as number);
        // The webview's request while no repository was offered was dropped, so it must ask again.
        expect(readded).toBeGreaterThan(removed as number);
        expect(refreshed).toBe(readded);
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });
    it("stops a running ignored listing when a reloaded document sends ready", async () => {
        const { provider, root, gitOps } = createBridgeProvider();
        const panel = openTestPanel(provider);
        let blockedSignal: AbortSignal | undefined;
        const listIgnoredFiles = vi.fn(
            (signal: AbortSignal) =>
                new Promise((_resolve, reject) => {
                    blockedSignal = signal;
                    signal.addEventListener("abort", () => reject(new Error("aborted")), {
                        once: true,
                    });
                }),
        );
        const deriveFor = vi
            .spyOn(gitOps, "deriveFor")
            .mockReturnValue({ listIgnoredFiles } as unknown as GitOps);
        const running = panel.receiveMessage({
            type: "loadIgnoredFiles",
            repositoryRoot: root,
            requestId: 1,
        });
        await vi.waitFor(() => expect(listIgnoredFiles).toHaveBeenCalledTimes(1));
        setFakeWorkspaceConfiguration(buildUndockedWorkspaceConfiguration());

        // The reload's own Git reads fail on this fake root; only the stop before them matters.
        await panel.receiveMessage({ type: "ready" }).catch(() => undefined);

        expect(blockedSignal?.aborted).toBe(true);
        await running;
        deriveFor.mockRestore();
        provider.dispose();
        resetCreatedWebviewPanelsForTests();
    });
});

it("targeted host Abort retains its captured repository and never falls through after cancellation", async () => {
    const control = vi
        .spyOn(GitOps.prototype, "controlTargetHistory")
        .mockResolvedValue({ status: "cancelled", id: "pending" });
    const abort = vi.spyOn(GitOps.prototype, "abortMerge").mockResolvedValue();
    const { provider, workspace, root } = createBridgeProvider();
    try {
        await (
            provider as unknown as { handleMessage(message: { type: "abortMerge" }): Promise<void> }
        ).handleMessage({ type: "abortMerge" });
        expect(
            control,
            "host must consult authoritative targeted recovery before ordinary abort",
        ).toHaveBeenCalledWith(
            root,
            ChangelistStore.forStorage(workspace.state),
            "abort",
            expect.any(Function),
        );
        expect(
            abort,
            "cancelled pending target must never fall through to native abort/reset",
        ).not.toHaveBeenCalled();
    } finally {
        control.mockRestore();
        abort.mockRestore();
    }
});

/** Same race as the docked provider test of the same name: the panel must be re-sent a rewrite. */
describe("UndockedViewProvider shelf listing after a host-side rewrite", () => {
    it("re-sends the Shelf tab the generation a history-base rewrite published", async () => {
        const parentDir = await mkdtemp(path.join(tmpdir(), "intelligit-undocked-shelf-"));
        resetCreatedWebviewPanelsForTests();
        resetFakeWorkspaceConfigurationForTests();
        try {
            const template = await seedFixtureTemplate(path.join(parentDir, "repo"), {
                homeParent: parentDir,
            });
            const env = toGitEnvironment(template.env);
            const changelists = await connectedChangelists(template.root);
            const store = new ShelfStore(
                await resolveShelfPaths({
                    repositoryRoot: template.root,
                    globalStoragePath: path.join(parentDir, "shelf-storage"),
                }),
            );
            const service = new ShelfService({
                changelists,
                repositoryRoot: template.root,
                executor: new GitExecutor(template.root, undefined, env),
                store,
                gate: new RepositoryMutationGate(
                    new RepositoryMutationCoordinator(),
                    new RepositoryLock(),
                ),
            });
            const shelfId = (
                await service.shelve({
                    name: "scenario-seeded-shelf",
                    paths: ["untracked.txt"],
                    silent: true,
                    keepLocal: false,
                })
            ).shelfId!;
            const lease = await changelists.acquireTargetOperationLease(template.root);
            setFakeWorkspaceConfiguration(buildUndockedWorkspaceConfiguration());
            const args = [
                ...buildUndockedProviderConstructorArguments({
                    repoRoot: template.root,
                    gitOps: new GitOps(new GitExecutor(template.root, undefined, env)),
                }),
            ];
            args[7] = { ...(args[7] as object), shelfServiceForRepository: () => service };
            const provider = createTestUndockedViewProvider(...args);
            try {
                const panel = openTestPanel(provider);
                const posted = attachPostedMessageRecorder(panel);
                const listed = () =>
                    (
                        posted
                            .filter(
                                (message): message is Record<string, unknown> =>
                                    isRecord(message) && message.type === "update",
                            )
                            .at(-1)?.shelves as
                            readonly { id: string; generation: number }[] | undefined
                    )?.find((shelf) => shelf.id === shelfId)?.generation;
                await panel.receiveMessage({ type: "ready" });
                await vi.waitFor(() =>
                    expect(
                        listed(),
                        "the startup listing ran while the lease refused the rewrite",
                    ).toBe(1),
                );
                await lease.release();

                await service.listShelves();
                const { generation } = await store.readCurrentShelfManifest(shelfId);
                expect(generation, "the history-base downgrade publishes a new generation").toBe(2);
                await vi.waitFor(
                    () =>
                        expect(
                            listed(),
                            "the Shelf tab must be re-sent the generation the store now holds",
                        ).toBe(generation),
                    { timeout: 5_000 },
                );
            } finally {
                provider.dispose();
            }
        } finally {
            for (const createdPanel of getCreatedWebviewPanels()) createdPanel.dispose();
            resetCreatedWebviewPanelsForTests();
            resetFakeWorkspaceConfigurationForTests();
            await removeScratchDirectories(parentDir);
        }
    }, 30_000);
});

describe("UndockedViewProvider Checks tab loops", () => {
    const HASH_A = "a".repeat(40);
    const HASH_B = "b".repeat(40);

    /** A detail whose overflow scan never ends, so the request's loop keeps re-reading. */
    function runningScan(hash: string): CommitCiDetail {
        return {
            hash,
            provider: "github",
            complete: true,
            outcome: "failure",
            runs: [
                {
                    id: "1",
                    name: "CI",
                    state: "failure",
                    jobs: [],
                    jobsCoverage: { reason: "pageBound", shown: 1000 },
                    failedScan: { state: "running", found: 0 },
                },
            ],
            runsCoverage: "full",
            otherChecks: [],
            otherChecksCoverage: "full",
            capabilities: NO_CI_CAPABILITIES,
            repoKey: "/repo-a",
        };
    }

    async function withLoopHarness(
        body: (harness: {
            provider: UndockedViewProvider;
            getDetail: ReturnType<typeof vi.fn>;
        }) => Promise<void>,
    ): Promise<void> {
        setE2eControlChannelActive(true);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { provider } = createBridgeProvider();
        const getDetail = vi
            .spyOn(
                (provider as unknown as { commitChecks: { getDetail: () => unknown } })
                    .commitChecks,
                "getDetail",
            )
            .mockImplementation(async (hash: unknown) => runningScan(hash as string));
        try {
            await body({ provider, getDetail: getDetail as unknown as ReturnType<typeof vi.fn> });
        } finally {
            provider.dispose();
            vi.useRealTimers();
            setE2eControlChannelActive(false);
        }
    }

    it("a closed panel's late Checks tab messages leave its successor's loop running", async () => {
        await withLoopHarness(async ({ provider, getDetail }) => {
            const retired = openTestPanel(provider);
            retired.dispose();
            const current = openTestPanel(provider);
            attachPostedMessageRecorder(current);
            // Neither request is awaited: a loop that is never stopped would never settle.
            void current.receiveMessage({
                type: "requestCommitCiDetail",
                requestId: 1,
                repoKey: "/repo-a",
                hash: HASH_A,
            });
            await vi.advanceTimersByTimeAsync(0);

            // Request ids restart per panel, so the retired panel's id 1 names the current loop too.
            await retired.receiveMessage({ type: "cancelCommitCiDetail", requestId: 1 });
            void retired.receiveMessage({
                type: "requestCommitCiDetail",
                requestId: 2,
                repoKey: "/repo-a",
                hash: HASH_B,
            });
            await vi.advanceTimersByTimeAsync(10 * 60_000);

            const hashes = getDetail.mock.calls.map(([hash]) => hash);
            expect(hashes, "the retired panel's request started a fetch").not.toContain(HASH_B);
            expect(
                hashes.length,
                "the current panel's loop kept re-reading after the retired panel's cancel",
            ).toBeGreaterThan(1);
        });
    });

    it("a panel reload stops its previous context's Checks tab loop; a closed panel's late ready does not", async () => {
        await withLoopHarness(async ({ provider, getDetail }) => {
            // Only the loop matters here: ready's repository startup needs a real workspace.
            const host = provider as unknown as { handleMessage: (msg: unknown) => Promise<void> };
            const handleMessage = host.handleMessage.bind(provider);
            vi.spyOn(host, "handleMessage").mockImplementation(async (msg) =>
                (msg as { type: string }).type === "ready" ? undefined : handleMessage(msg),
            );
            const retired = openTestPanel(provider);
            retired.dispose();
            const current = openTestPanel(provider);
            attachPostedMessageRecorder(current);
            void current.receiveMessage({
                type: "requestCommitCiDetail",
                requestId: 1,
                repoKey: "/repo-a",
                hash: HASH_A,
            });
            await vi.advanceTimersByTimeAsync(0);

            void retired.receiveMessage({ type: "ready" });
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            const beforeReload = getDetail.mock.calls.length;
            expect(
                beforeReload,
                "the current panel's loop kept re-reading after a closed panel's late ready",
            ).toBeGreaterThan(1);

            // A window reload sends ready again without reopening the panel.
            void current.receiveMessage({ type: "ready" });
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(getDetail, "fetches after the panel reloaded").toHaveBeenCalledTimes(
                beforeReload,
            );
        });
    });

    it("a panel reload drops a history reply that was asked in the retired webview context", async () => {
        await withLoopHarness(async ({ provider }) => {
            const panel = openTestPanel(provider);
            const posted = attachPostedMessageRecorder(panel);
            let release!: (history: unknown) => void;
            const retired = new Promise<unknown>((resolve) => (release = resolve));
            const ciHistory = vi
                .spyOn(
                    (provider as unknown as { commitChecks: { ciHistory: () => unknown } })
                        .commitChecks,
                    "ciHistory",
                )
                .mockReturnValueOnce(retired as never)
                .mockResolvedValue({ parent: null, defaultBranch: null } as never);
            // Request ids restart at 1 in a reloaded webview, so both requests carry the same id.
            const request = {
                type: "requestCiHistory",
                requestId: 1,
                repoKey: "/repo-a",
                hash: HASH_A,
                parents: [HASH_B],
            };
            const first = panel.receiveMessage(request);
            await vi.advanceTimersByTimeAsync(0);
            // Only the generation matters here: ready's repository startup needs a real workspace.
            await panel.receiveMessage({ type: "ready" }).catch(() => undefined);
            await panel.receiveMessage(request);
            release({ parent: null, defaultBranch: null });
            await first;

            expect(ciHistory).toHaveBeenCalledTimes(2);
            const replies = posted.filter(
                (message) => (message as { type?: string }).type === "ciHistory",
            );
            expect(replies, "only the reloaded context's reply is posted").toHaveLength(1);
        });
    });

    /** The panel's coordinator answering a bisect's reads, and the bisect replies it posts. */
    function bisectHarness(provider: UndockedViewProvider, hold = false) {
        const panel = openTestPanel(provider);
        const posted = attachPostedMessageRecorder(panel);
        const coordinator = (
            provider as unknown as {
                commitChecks: { getChecks: () => unknown; capabilities: () => unknown };
            }
        ).commitChecks;
        const reads: Array<{ isCurrent: () => boolean }> = [];
        const getChecks = vi
            .spyOn(coordinator, "getChecks")
            .mockImplementation(async (hash: unknown, options: unknown) => {
                reads.push(options as { isCurrent: () => boolean });
                if (hold) await new Promise(() => undefined);
                return {
                    hash,
                    state: "failure",
                    summary: "",
                    items: [
                        { name: "unit", description: "", state: "failure", source: "check-run" },
                    ],
                } as never;
            });
        const capabilities = vi
            .spyOn(coordinator, "capabilities")
            .mockResolvedValue(undefined as never);
        const commit = { hash: HASH_A, parents: [HASH_B] };
        vi.spyOn(
            provider as unknown as { loadedCommits: () => unknown },
            "loadedCommits",
        ).mockReturnValue([commit]);
        const start = {
            type: "startCiBisect",
            requestId: 1,
            repoKey: "/repo-a",
            commits: [commit],
        };
        const bisectPosts = () =>
            posted.filter((message) =>
                String((message as { type?: string }).type).startsWith("ciBisect"),
            );
        return { panel, posted, getChecks, capabilities, reads, start, bisectPosts };
    }

    it("a malformed start posts nothing back while the Checks tab switch is off", async () => {
        await withLoopHarness(async ({ provider }) => {
            const { panel, posted } = bisectHarness(provider);
            setE2eControlChannelActive(false);
            const before = posted.length;
            await panel.receiveMessage({ type: "startCiBisect", requestId: 1, repoKey: "/repo-a" });
            await panel.receiveMessage({ type: "startCiBisect", requestId: "x", commits: "nope" });
            expect(
                posted.slice(before),
                "a disabled bisect must post nothing, errors included",
            ).toEqual([]);
        });
    });

    it("starts no bisect and sends no request while the Checks tab switch is off", async () => {
        await withLoopHarness(async ({ provider }) => {
            const { panel, getChecks, capabilities, start, bisectPosts } = bisectHarness(provider);
            setE2eControlChannelActive(false);
            await panel.receiveMessage(start);
            expect(getChecks, "no snapshot fetch, so no gate task").not.toHaveBeenCalled();
            expect(capabilities).not.toHaveBeenCalled();
            expect(bisectPosts(), "nothing posted while the switch is off").toEqual([]);

            setE2eControlChannelActive(true);
            await panel.receiveMessage(start);
            expect(
                getChecks,
                "the control: with the switch on the bisect reads",
            ).toHaveBeenCalledTimes(1);
            expect(bisectPosts().map((message) => (message as { type: string }).type)).toEqual([
                "ciBisectProgress",
                "ciBisectResult",
            ]);
        });
    });

    it("cancelCiBisect does nothing while the Checks tab switch is off", async () => {
        await withLoopHarness(async ({ provider }) => {
            const { panel, reads, start, bisectPosts } = bisectHarness(provider, true);
            void panel.receiveMessage(start);
            await vi.advanceTimersByTimeAsync(0);
            expect(reads).toHaveLength(1);
            setE2eControlChannelActive(false);
            await panel.receiveMessage({ type: "cancelCiBisect", requestId: 1 });
            expect(
                reads[0].isCurrent(),
                "the switch is off: the running bisect is not cancelled",
            ).toBe(true);
            expect(bisectPosts()).toEqual([]);

            setE2eControlChannelActive(true);
            await panel.receiveMessage({ type: "cancelCiBisect", requestId: 1 });
            expect(
                reads[0].isCurrent(),
                "the control: with the switch on the cancel stops it",
            ).toBe(false);
        });
    });

    it("review: undocked A-B-A retires an active run before it can send", async () => {
        await withLoopHarness(async ({ provider }) => {
            const h = bisectHarness(provider, true);
            void h.panel.receiveMessage(h.start);
            await vi.advanceTimersByTimeAsync(0);
            expect(h.reads).toHaveLength(1);
            vi.spyOn(
                provider as unknown as { reloadSelectedRepository: () => Promise<void> },
                "reloadSelectedRepository",
            ).mockResolvedValue(undefined);
            const repos = ["/repo-a", "/repo-b"].map((root) => ({
                root,
                label: root,
                kind: "repository" as const,
            }));
            provider.setRepositories(repos, "/repo-b");
            expect(h.reads[0].isCurrent(), "outside A the request is fenced").toBe(false);
            provider.setRepositories(repos, "/repo-a");
            expect(
                h.reads[0].isCurrent(),
                "returning to A must not revive the retired undocked run",
            ).toBe(false);
        });
    });

    it("a closed panel's late ready does not discard the current panel's history reply", async () => {
        await withLoopHarness(async ({ provider }) => {
            const retired = openTestPanel(provider);
            retired.dispose();
            const panel = openTestPanel(provider);
            const posted = attachPostedMessageRecorder(panel);
            let release!: (history: unknown) => void;
            const pending = new Promise<unknown>((resolve) => (release = resolve));
            vi.spyOn(
                (provider as unknown as { commitChecks: { ciHistory: () => unknown } })
                    .commitChecks,
                "ciHistory",
            ).mockReturnValue(pending as never);
            const asked = panel.receiveMessage({
                type: "requestCiHistory",
                requestId: 1,
                repoKey: "/repo-a",
                hash: HASH_A,
                parents: [HASH_B],
            });
            await vi.advanceTimersByTimeAsync(0);
            // Only the generation matters here: ready's repository startup needs a real workspace.
            await retired.receiveMessage({ type: "ready" }).catch(() => undefined);
            release({ parent: null, defaultBranch: null });
            await asked;

            const replies = posted.filter(
                (message) => (message as { type?: string }).type === "ciHistory",
            );
            expect(
                replies,
                "current context must receive its valid history despite retired ready",
            ).toHaveLength(1);
        });
    });

    it("a panel opens only a file its latest changed-since-green answer listed, until it is retired", async () => {
        await withLoopHarness(async ({ provider }) => {
            const read = vi
                .spyOn(
                    (provider as unknown as { gitOps: { getFileContentAtRef: () => unknown } })
                        .gitOps,
                    "getFileContentAtRef",
                )
                .mockResolvedValue("" as never);
            vi.spyOn(
                (provider as unknown as { commitChecks: { changedSinceGreen: () => unknown } })
                    .commitChecks,
                "changedSinceGreen",
            ).mockResolvedValue({
                lastGreen: HASH_B,
                files: [{ path: "src/a.ts", status: "M", additions: 1, deletions: 0 }],
            } as never);
            const panel = openTestPanel(provider);
            attachPostedMessageRecorder(panel);
            const open = {
                type: "openCiRangeDiff",
                requestId: 3,
                repoKey: "/repo-a",
                fromRev: HASH_B,
                toRev: HASH_A,
                path: "src/a.ts",
                status: "M",
            };
            await panel.receiveMessage({
                type: "requestChangedSinceGreen",
                requestId: 2,
                repoKey: "/repo-a",
                hash: HASH_A,
                logicalCheckId: "job\0ci\0test",
                scopeName: "ci",
                checkName: "test",
                loaded: [],
            });
            await panel.receiveMessage(open).catch(() => undefined);
            expect(read, "the control: the listed file's two sides are read").toHaveBeenCalledTimes(
                2,
            );

            // Only the generation matters here: ready's repository startup needs a real workspace.
            await panel.receiveMessage({ type: "ready" }).catch(() => undefined);
            await panel.receiveMessage(open).catch(() => undefined);
            expect(
                read,
                "a reloaded panel cannot open the retired context's list",
            ).toHaveBeenCalledTimes(2);
        });
    });

    it("a panel opens a clicked CI annotation through the placed list, and nothing while the Checks tab switch is off", async () => {
        await withLoopHarness(async ({ provider }) => {
            const open = vi.fn(async () => undefined);
            (provider as unknown as { ciAnnotations: unknown }).ciAnnotations = {
                viewFor: () => undefined,
                onDidChange: () => ({ dispose: () => undefined }),
                open,
            };
            const panel = openTestPanel(provider);
            const click = {
                type: "openCiAnnotation",
                requestId: 4,
                repoKey: "/repo-a",
                hash: HASH_A,
                path: "src/a.ts",
                line: 2,
            };
            setE2eControlChannelActive(false);
            await panel.receiveMessage(click);
            expect(open, "the switch is off: nothing opens").not.toHaveBeenCalled();
            setE2eControlChannelActive(true);
            await panel.receiveMessage(click);
            expect(open).toHaveBeenCalledWith("/repo-a", HASH_A, "src/a.ts", 2);
        });
    });

    it("closing the panel stops its Checks tab loop", async () => {
        await withLoopHarness(async ({ provider, getDetail }) => {
            const panel = openTestPanel(provider);
            attachPostedMessageRecorder(panel);
            const answered = panel.receiveMessage({
                type: "requestCommitCiDetail",
                requestId: 1,
                repoKey: "/repo-a",
                hash: HASH_A,
            });
            await vi.advanceTimersByTimeAsync(0);
            expect(getDetail).toHaveBeenCalledTimes(1);

            panel.dispose();
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(getDetail, "fetches after the panel was closed").toHaveBeenCalledTimes(1);
            await answered;
        });
    });

    it("each overflow-scan page reaches the panel under the request's id", async () => {
        await withLoopHarness(async ({ provider, getDetail }) => {
            // The page that ends the scan: a page newer than its read's reply stays shown, so a
            // running one would keep the ladder re-reading.
            const running = runningScan(HASH_A);
            const page: CommitCiDetail = {
                ...running,
                runs: [{ ...running.runs[0], failedScan: { state: "done", found: 1 } }],
            };
            getDetail.mockImplementation(
                async (
                    _hash: string,
                    _options: unknown,
                    _ctx: unknown,
                    onScanUpdate?: (detail: CommitCiDetail) => void,
                ) => {
                    onScanUpdate?.(page);
                    return undefined;
                },
            );
            const panel = openTestPanel(provider);
            const posted = attachPostedMessageRecorder(panel);
            await panel.receiveMessage({
                type: "requestCommitCiDetail",
                requestId: 3,
                repoKey: "/repo-a",
                hash: HASH_A,
            });
            expect(posted, "the scan page posted to the panel").toContainEqual({
                type: "commitCiDetail",
                requestId: 3,
                repoKey: "/repo-a",
                hash: HASH_A,
                detail: page,
            });
        });
    });
});

describe("UndockedViewProvider Compare Versions, parents and line counts", () => {
    const OLDER = "b".repeat(40);
    const NEWER = "c".repeat(64);

    it("hands Compare Versions and several rows to the loader, only for the tab's repository", async () => {
        const { provider } = createBridgeProvider("/repo-b", [
            { root: "/repo-a", label: "A", kind: "repository" },
            { root: "/repo-b", label: "B", kind: "repository" },
        ]);
        const changes = vi.fn();
        const selected = vi.fn();
        provider.onCommitChangesRequested(changes);
        provider.onCommitSelected(selected);
        const panel = openTestPanel(provider);
        try {
            const versions = { type: "compareVersions", hash: NEWER, older: OLDER, newer: NEWER };
            await expect(
                panel.receiveMessage({ ...versions, repositoryRoot: "/repo-a" }),
            ).rejects.toThrow("The requested repository is no longer available.");
            await expect(panel.receiveMessage(versions)).rejects.toThrow(
                "The requested repository is no longer available.",
            );
            expect(changes).not.toHaveBeenCalled();

            await panel.receiveMessage({ ...versions, repositoryRoot: "/repo-b" });
            expect(changes).toHaveBeenCalledWith({
                kind: "versions",
                hash: NEWER,
                older: OLDER,
                newer: NEWER,
            });
            await panel.receiveMessage({
                type: "selectCommit",
                hash: OLDER,
                selection: [NEWER, OLDER],
            });
            expect(changes).toHaveBeenLastCalledWith({
                kind: "selection",
                hash: OLDER,
                hashes: [NEWER, OLDER],
            });
            await panel.receiveMessage({ type: "selectCommitParent", hash: OLDER, parent: 2 });
            expect(changes).toHaveBeenLastCalledWith({ kind: "parent", hash: OLDER, parent: 2 });
            await panel.receiveMessage({ type: "selectCommit", hash: OLDER });
            expect(selected).toHaveBeenCalledWith(OLDER);
        } finally {
            provider.dispose();
        }
    });

    it("answers line counts with the tab repository's Git and posts them back", async () => {
        const { provider, gitOps } = createBridgeProvider("/repo-b");
        const counts = vi.fn(async () => [
            { path: "a.ts", additions: 3, deletions: 1, statsState: "ready" as const },
        ]);
        const spy = vi
            .spyOn(gitOps, "deriveFor")
            .mockReturnValue({ readCommitFileStats: counts } as never);
        const panel = openTestPanel(provider);
        const posted = attachPostedMessageRecorder(panel);
        try {
            await panel.receiveMessage({
                type: "requestCommitFileStats",
                from: OLDER,
                to: NEWER,
                files: [{ path: "a.ts" }],
            });
            expect(spy).toHaveBeenCalledWith("/repo-b");
            expect(counts).toHaveBeenCalledWith(
                OLDER,
                NEWER,
                [{ path: "a.ts" }],
                expect.any(AbortSignal),
            );
            expect(posted).toContainEqual({
                type: "commitFileStats",
                from: OLDER,
                to: NEWER,
                files: [{ path: "a.ts", additions: 3, deletions: 1, statsState: "ready" }],
            });
        } finally {
            spy.mockRestore();
            provider.dispose();
        }
    });

    it("stops a comparison's line-count read when the tab switches repository", async () => {
        const { provider, gitOps } = createBridgeProvider("/repo-a", [
            { root: "/repo-a", label: "A", kind: "repository" },
            { root: "/repo-b", label: "B", kind: "repository" },
        ]);
        let readSignal: AbortSignal | undefined;
        const counts = vi.fn(
            (_from: string, _to: string, _files: unknown, signal: AbortSignal) =>
                new Promise<never>((_resolve, reject) => {
                    readSignal = signal;
                    signal.addEventListener("abort", () => reject(signal.reason));
                }),
        );
        const spy = vi
            .spyOn(gitOps, "deriveFor")
            .mockReturnValue({ readCommitFileStats: counts } as never);
        const panel = openTestPanel(provider);
        try {
            void panel.receiveMessage({
                type: "requestCommitFileStats",
                from: OLDER,
                to: NEWER,
                files: [{ path: "a.ts" }],
            });
            await vi.waitFor(() => expect(counts).toHaveBeenCalled());
            expect(readSignal?.aborted).toBe(false);
            // These made-up roots cannot reload, so the switch itself may reject.
            await provider.setActiveRepositoryRoot("/repo-b").catch(() => undefined);
            expect(readSignal?.aborted, "the old repository's Git read is stopped").toBe(true);
        } finally {
            spy.mockRestore();
            provider.dispose();
        }
    });
});
