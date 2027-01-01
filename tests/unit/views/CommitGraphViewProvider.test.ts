/**
 * Provider-level test for the redundant `setCommitDetail` post fix in
 * `src/views/CommitGraphViewProvider.ts`, pinning the ONE invariant `postCommitDetailState`'s
 * duplicate-post guard (`lastPostedPayload`, ~line 933) cannot see on its own: VS Code tears a
 * hidden `WebviewView`'s context down and reloads it on show. The bundle re-runs and re-announces
 * itself with a second `ready`, but `resolveWebviewView` -- and the `lastPostedPayload` reset it
 * performs -- does NOT run again for that reload; only the `ready` handler's OWN reset (~line 292,
 * immediately before `postCommitDetailState()`) stands between this and a suppressed repost.
 * Without it, a guard keyed purely on payload equality would treat the restored (but blank)
 * webview's first `setCommitDetail` as a no-op repeat of what the previous, now-dead context
 * already received, and the reloaded pane would render with no commit detail at all.
 *
 * Modeled directly on `tests/unit/views/CommitInfoViewProvider.test.ts`'s own third `it` block,
 * which pins the identical invariant for the sibling provider -- same shared duplicate-post guard
 * (`src/views/shared/postedPayload.ts`), same reload scenario, same shape of proof.
 *
 * **Observation seam.** Option (a), not (b): a small LOCAL inspectable `vscode.WebviewView` double
 * built in this file (`createInspectableFakeCommitGraphWebviewView`), mirroring
 * `CommitInfoViewProvider.test.ts`'s own `createInspectableFakeWebviewView` rather than
 * `commitInfoVscodeDouble.ts`'s `createFakeCommitGraphWebviewView` -- that function's `postMessage`
 * is fixed at `() => Promise.resolve(true)` with no capture hook, so it cannot answer "what was
 * posted, and how many times". The E2E capture seam (`captureWebviewViewProvider` /
 * `setE2eControlChannelActive`) the visual recorder uses is a heavier alternative built for
 * recording canonicalized fixtures across a process-wide sink; a provider-level unit test asserting
 * directly on posted messages needs neither the sink's global state nor the E2E gate, so this file
 * does not pull it in.
 *
 * **Construction.** Everything else is copied from the recorder that already builds a real
 * `CommitGraphViewProvider` end to end, `tests/visual/recorder/recordCommitGraphWebviewFixture.ts`:
 * a real `GitOps` over a real seeded git repository (`loadInitial()`'s `getLog` /
 * `getUnpushedCommitHashes` calls are never mocked), an inert `CredentialStore` over a
 * `throwingDouble`-backed `vscode.SecretStorage`, and `buildProviderOptions("card")` -- reused
 * directly rather than re-typed by hand -- to keep `commitChecksProviders: []`, so the constructor
 * never builds the four real HTTP-backed commit-check providers (see that function's own doc
 * comment on the commit-checks trap).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { gitSpellingOf } from "../../helpers/gitPathSpelling";

import { createCommitInfoVscodeDouble } from "../../visual/recorder/commitInfoVscodeDouble";

vi.mock("../../../src/services/updateStrategy", () => ({
    readPullUpdateStrategy: vi.fn(async () => "rebase"),
}));

// Hoisted above the imports below -- see `recordCommitInfoWebviewFixture.test.ts` (and
// `CommitInfoViewProvider.test.ts`, which this file otherwise mirrors) for why this must be a
// plain, non-mocked import ahead of the `vi.mock` call it feeds.
vi.mock("vscode", () => {
    const api = createCommitInfoVscodeDouble();
    Object.assign(api.window, { showWarningMessage: vi.fn() });
    Object.assign(api.commands, { registerCommand: vi.fn() });
    return api;
});

vi.mock("../../../src/utils/notifications", () => ({
    showTimedInformationMessage: vi.fn(),
    showTimedWarningMessage: vi.fn(),
    runWithNotificationProgress: vi.fn(async (_title, task) => task({ report: vi.fn() })),
}));

import type * as vscode from "vscode";
import * as vscodeRuntime from "vscode";
import { createFakeExtensionUri } from "../../visual/recorder/commitInfoVscodeDouble";
import { throwingDouble } from "../../visual/recorder/throwingDouble";
import { toGitEnvironment } from "../../visual/recorder/recordingGitEnvironment";
import { buildProviderOptions } from "../../visual/recorder/recordCommitGraphWebviewFixture";
import {
    isE2eControlChannelActive,
    setE2eControlChannelActive,
} from "../../../src/e2e/activationState";
import { GitExecutor } from "../../../src/git/executor";
import { GitOps } from "../../../src/git/operations";
import { CredentialStore } from "../../../src/services/commitChecks/credentialStore";
import { normalizeCommitChecksSettings } from "../../../src/services/commitChecks/settingsConfig";
import { CommitGraphViewProvider } from "../../../src/views/CommitGraphViewProvider";
import { IconThemeService } from "../../../src/views/shared/IconThemeService";
import type { CommitCompareInbound } from "../../../src/webviews/protocol/commitCompare";
import type { CommitDetail } from "../../../src/types";
import { FIXTURE_REFS, seedFixtureTemplate, type FixtureTemplate } from "../../fixtures/repo/seed";
import { createScratchWorkspaces } from "../fixtures/scratchWorkspaces";
import { registerRepositoryCommands } from "../../../src/activation/repositoryCommands";
import { UndockedViewProvider } from "../../../src/views/UndockedViewProvider";
import { CommitPanelViewProvider } from "../../../src/views/CommitPanelViewProvider";
import { createNoopNativeCommitInputBridge } from "../../helpers/nativeCommitInputBridgeDouble";
import { buildUndockedProviderConstructorArguments } from "../../visual/recorder/recordUndockedWebviewFixture";
import {
    getCreatedWebviewPanels,
    resetCreatedWebviewPanelsForTests,
} from "../../visual/recorder/webviewPanelDouble";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

/** A resolve-context/token stand-in `resolveWebviewView` never reads -- same reasoning as
 * `CommitInfoViewProvider.test.ts`'s own `INERT_CONTEXT`/`INERT_TOKEN`. */
const INERT_CONTEXT = {} as vscode.WebviewViewResolveContext;
const INERT_TOKEN = {} as vscode.CancellationToken;

/** Resolves once every microtask queued synchronously up to this call has drained -- see
 * `CommitInfoViewProvider.test.ts`'s own `flushMicrotasks` doc comment for why a single
 * `setImmediate` tick is sufficient to observe `decorateAndStoreCommitDetail`'s settled effects:
 * the shared `IconThemeService.decorateCommitDetailWithFolderIcons` call both providers' decoration
 * paths await has no real timer or I/O wait anywhere in its chain. */
function flushMicrotasks(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

/** A `vscode.SecretStorage` double for `CredentialStore` -- every member throws by name (see
 * `throwingDouble.ts`). `buildProviderOptions("card")` always passes `commitChecksProviders: []`,
 * so no commit-check provider that could read a stored secret is ever constructed; a throw here
 * would mean a real secret read happened, which would be a finding, not an expected path. Mirrors
 * `recordCommitGraphWebviewFixture.ts`'s own `createInertSecretStorage`. */
function createInertSecretStorage(): vscode.SecretStorage {
    return throwingDouble<vscode.SecretStorage>("secretStorage", {});
}

/** A minimal local `vscode.WebviewView` double with an inspectable `posted` array -- see this
 * file's own doc comment for why this is the chosen observation seam. Same member set
 * `CommitInfoViewProvider.test.ts`'s own `createInspectableFakeWebviewView` implements, PLUS the
 * two members `CommitGraphViewProvider.resolveWebviewView` additionally reaches for: `visible`
 * (read synchronously inside the `ready` handler to post the webview's own initial
 * `setViewVisibility` message) and `onDidChangeVisibility` (registered unconditionally on every
 * resolution, to forward real host visibility into the webview) -- see `commitInfoVscodeDouble.ts`'s
 * own `createFakeCommitGraphWebviewView` doc comment for the same accounting against
 * `CommitInfoViewProvider`'s smaller member set. */
function createInspectableFakeCommitGraphWebviewView(): {
    readonly webviewView: vscode.WebviewView;
    readonly posted: unknown[];
    receiveMessage(message: unknown): Promise<void>;
    /** Closes the view as VS Code does: every `onDidDispose` listener runs once. */
    dispose(): void;
} {
    let messageHandler: ((message: unknown) => unknown) | undefined;
    const disposeListeners: (() => void)[] = [];
    const posted: unknown[] = [];

    const webview = {
        options: {} as vscode.WebviewOptions,
        html: "",
        cspSource: "vscode-webview://fake-commit-graph-provider-test",
        asWebviewUri: (uri: vscode.Uri) => uri,
        onDidReceiveMessage: (listener: (message: unknown) => unknown) => {
            messageHandler = listener;
            return { dispose(): void {} };
        },
        postMessage: (message: unknown) => {
            posted.push(message);
            return Promise.resolve(true);
        },
    };

    const webviewView = {
        webview,
        visible: true,
        onDidDispose: (listener: () => void) => {
            disposeListeners.push(listener);
            return { dispose(): void {} };
        },
        onDidChangeVisibility: () => ({ dispose(): void {} }),
    } as unknown as vscode.WebviewView;

    return {
        webviewView,
        posted,
        dispose: () => {
            for (const listener of disposeListeners.splice(0)) listener();
        },
        receiveMessage: async (message: unknown): Promise<void> => {
            if (!messageHandler) {
                throw new Error(
                    "createInspectableFakeCommitGraphWebviewView.receiveMessage: no message " +
                        "handler was registered yet -- resolveWebviewView() must run first.",
                );
            }
            await messageHandler(message);
        },
    };
}

/** A well-formed `CommitDetail` -- verbatim from `CommitInfoViewProvider.test.ts`'s own
 * `sampleDetail()`. Its exact field values are never asserted on here; what matters is that it has
 * real, decoratable production shape, not a minimal stub. */
function sampleDetail(): CommitDetail {
    return {
        hash: "b08ddf030532f359194329a212f0d9ba54bb6a02",
        shortHash: "b08ddf03",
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

function setDetailMessages(posted: readonly unknown[]): Record<string, unknown>[] {
    return posted.filter(
        (message): message is Record<string, unknown> =>
            isRecord(message) && message.type === "setCommitDetail",
    );
}

let parentDir: string;
let workspace: FixtureTemplate;
const scratch = createScratchWorkspaces();

beforeAll(async () => {
    parentDir = await mkdtemp(path.join(tmpdir(), "intelligit-commitgraph-provider-test-"));
    scratch.register(parentDir);
    // A single seeded root is enough: unlike the recorder's own byte-identical test, nothing
    // here compares two independently seeded workspaces. Both describes below only read it, so
    // one seed serves the whole file.
    workspace = await seedFixtureTemplate(path.join(parentDir, "root"));
    // `home` lives OUTSIDE `parentDir` (it is `mkdtemp`'d under the OS temp root by
    // `createSanitizedGitEnv`) -- see `scratchWorkspaces.ts`'s own doc comment for why it must
    // be registered explicitly rather than assumed to be removed along with `parentDir`.
    scratch.register(workspace.home);
}, 60_000);

afterAll(async () => {
    await scratch.removeAll();
});

describe("Pull provider root binding", () => {
    it.each([
        ["graph", "preparation"],
        ["graph", "consent"],
        ["undocked", "preparation"],
        ["undocked", "consent"],
        ["changes", "preparation"],
        ["changes", "consent"],
    ] as const)(
        "%s Pull keeps the same mutable executor switch during %s away from the approved repository",
        async (surface, pauseAt) => {
            const fixture = realpathSync(
                await mkdtemp(path.join(tmpdir(), "intelligit-provider-pull-")),
            );
            const env = {
                ...process.env,
                GIT_CONFIG_GLOBAL: "/dev/null",
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_TERMINAL_PROMPT: "0",
            };
            /** Uses local fixture remotes only; no user Git configuration or network is consulted. */
            const git = (root: string, ...args: string[]): string =>
                execFileSync("git", args, {
                    cwd: root,
                    env,
                    encoding: "utf8",
                    stdio: ["ignore", "pipe", "pipe"],
                }).trimEnd();
            const origin = path.join(fixture, "origin.git");
            const upstream = path.join(fixture, "upstream");
            const rootA = path.join(fixture, "a");
            const rootB = path.join(fixture, "b");
            let dispose: (() => void) | undefined;
            let resume!: () => void;
            try {
                git(fixture, "init", "--bare", "--initial-branch=main", origin);
                git(fixture, "clone", origin, upstream);
                git(upstream, "config", "user.name", "Fixture");
                git(upstream, "config", "user.email", "fixture@example.test");
                writeFileSync(path.join(upstream, "remote.txt"), "before\n");
                git(upstream, "add", ".");
                git(upstream, "commit", "-m", "base");
                git(upstream, "push", "-u", "origin", "main");
                for (const root of [rootA, rootB]) {
                    git(fixture, "clone", origin, root);
                    git(root, "config", "user.name", "Fixture");
                    git(root, "config", "user.email", "fixture@example.test");
                }
                writeFileSync(path.join(upstream, "remote.txt"), "incoming\n");
                git(upstream, "commit", "-am", "incoming");
                git(upstream, "push");
                if (pauseAt === "consent")
                    writeFileSync(path.join(rootA, "local.txt"), "owned A\n");
                const bRefs = git(rootB, "show-ref");
                const executor = new GitExecutor(rootA, undefined, env);
                const gitOps = new GitOps(executor);
                let activeRoot = rootA;
                let reached!: () => void;
                const blocked = new Promise<void>((resolve) => {
                    reached = resolve;
                });
                const paused = new Promise<void>((resolve) => {
                    resume = resolve;
                });
                const preparedRoots: string[] = [];
                const originalPrepare = GitOps.prototype.preparePullWithLocalChanges;
                vi.spyOn(GitOps.prototype, "preparePullWithLocalChanges").mockImplementation(
                    async function (this: GitOps) {
                        if (pauseAt === "preparation") {
                            reached();
                            await paused;
                        }
                        const prepared = await originalPrepare.call(this);
                        if (prepared.kind === "ready")
                            preparedRoots.push(prepared.context.repositoryRoot);
                        return prepared;
                    },
                );
                vi.mocked(vscodeRuntime.window.showWarningMessage).mockImplementation(async () => {
                    reached();
                    await paused;
                    return "Save Changes and Pull" as never;
                });
                vi.spyOn(vscodeRuntime.window, "showErrorMessage").mockResolvedValue(undefined);
                const handlers = new Map<string, (...args: unknown[]) => unknown>();
                vi.mocked(vscodeRuntime.commands.registerCommand).mockImplementation(
                    (id, handler) => {
                        handlers.set(id, handler);
                        return { dispose() {} };
                    },
                );
                vi.spyOn(vscodeRuntime.commands, "executeCommand").mockImplementation(
                    async (id, ...args) => {
                        const handler = handlers.get(id);
                        if (!handler) throw new Error(`Unregistered command ${id}`);
                        return (await handler(...args)) as never;
                    },
                );
                const refresh = vi.fn(async () => undefined);
                const refreshedRoots: string[] = [];
                registerRepositoryCommands({
                    context: { subscriptions: [], extensionUri: createFakeExtensionUri() },
                    executor,
                    gitOps,
                    getRepoRoot: () => activeRoot,
                    isKnownRepositoryRoot: (root: string) => [rootA, rootB].includes(root),
                    getCurrentBranches: () => [],
                    getCurrentBranchName: () => "main",
                    refreshActiveRepository: refresh,
                } as unknown as Parameters<typeof registerRepositoryCommands>[0]);
                let pull: () => Promise<void>;
                let switchProvider = (): void => {};
                if (surface === "graph") {
                    const provider = new CommitGraphViewProvider(
                        createFakeExtensionUri(),
                        gitOps,
                        new CredentialStore(createInertSecretStorage()),
                        buildProviderOptions("card"),
                    );
                    const view = createInspectableFakeCommitGraphWebviewView();
                    provider.resolveWebviewView(view.webviewView, INERT_CONTEXT, INERT_TOKEN);
                    vi.spyOn(provider, "refresh").mockImplementation(refresh);
                    pull = () => view.receiveMessage({ type: "pull" });
                    dispose = () => provider.dispose();
                } else if (surface === "undocked") {
                    const args: ConstructorParameters<typeof UndockedViewProvider> = [
                        ...buildUndockedProviderConstructorArguments({ repoRoot: rootA, gitOps }),
                    ];
                    args[7] = {
                        ...args[7],
                        executor,
                        nativeCommitInputBridgeFactory: createNoopNativeCommitInputBridge,
                        repositories: [
                            { root: rootA, label: "a" },
                            { root: rootB, label: "b" },
                        ],
                    };
                    const provider = new UndockedViewProvider(...args);
                    // B's own reload after the switch is not the late Pull refresh under test.
                    vi.spyOn(
                        provider as unknown as { reloadSelectedRepository(): Promise<void> },
                        "reloadSelectedRepository",
                    ).mockResolvedValue();
                    resetCreatedWebviewPanelsForTests();
                    provider.open();
                    const panel = getCreatedWebviewPanels().at(-1)!;
                    vi.spyOn(
                        provider as unknown as { refreshCommitPanelData(): Promise<void> },
                        "refreshCommitPanelData",
                    ).mockImplementation(refresh);
                    pull = () => panel.receiveMessage({ type: "pull" });
                    switchProvider = () => void provider.setActiveRepositoryRoot(rootB);
                    dispose = () => provider.dispose();
                } else {
                    const provider = new CommitPanelViewProvider(
                        createFakeExtensionUri(),
                        gitOps,
                        vscodeRuntime.Uri.file(rootA),
                        undefined,
                        undefined,
                        undefined,
                        true,
                        undefined,
                        undefined,
                        createNoopNativeCommitInputBridge,
                    );
                    provider.setRepositories(
                        [{ root: rootA, label: "a", kind: "repository" }],
                        rootA,
                    );
                    const view = createInspectableFakeCommitGraphWebviewView();
                    provider.resolveWebviewView(view.webviewView, INERT_CONTEXT, INERT_TOKEN);
                    vi.spyOn(provider, "refreshData").mockImplementation(
                        async (_notify, runtime) => {
                            if (runtime)
                                refreshedRoots.push(await runtime.gitOps.getRepositoryRoot());
                        },
                    );
                    vi.spyOn(
                        provider as unknown as { refreshGraphData(): Promise<void> },
                        "refreshGraphData",
                    ).mockResolvedValue();
                    pull = () => view.receiveMessage({ type: "pull", repositoryRoot: rootA });
                    dispose = () => provider.dispose();
                }
                const updating = pull();
                await Promise.race([
                    blocked,
                    updating.then(() => {
                        throw new Error("Pull returned before the preparation or consent barrier");
                    }),
                ]);
                // Mutate the original executor in place, exactly as active-repository switching does.
                activeRoot = rootB;
                executor.setRoot(rootB);
                switchProvider();
                resume();
                await updating;
                expect(
                    preparedRoots,
                    "preparation must stay on A even when the same executor switches to B",
                ).toEqual([path.resolve(gitSpellingOf(rootA))]);
                expect(
                    readFileSync(path.join(rootA, "remote.txt"), "utf8"),
                    "the originally approved A must receive the pull",
                ).toBe("incoming\n");
                expect(
                    readFileSync(path.join(rootB, "remote.txt"), "utf8"),
                    "B must remain untouched",
                ).toBe("before\n");
                expect(git(rootB, "show-ref"), "B must not even fetch new remote refs").toBe(bRefs);
                expect(git(rootB, "stash", "list")).toBe("");
                if (pauseAt === "consent") {
                    expect(readFileSync(path.join(rootA, "local.txt"), "utf8")).toBe("owned A\n");
                    expect(git(rootA, "stash", "list")).toContain("IntelliGit");
                }
                if (surface !== "changes")
                    expect(
                        refresh,
                        "late Pull refresh must not read the newly selected B",
                    ).not.toHaveBeenCalled();
                else
                    expect(
                        refreshedRoots,
                        "the original Changes runtime must refresh A after the shared executor switches to B",
                    ).toEqual([gitSpellingOf(rootA)]);
            } finally {
                resume?.();
                dispose?.();
                vi.restoreAllMocks();
                await removeScratchDirectories(fixture);
            }
        },
        15_000,
    );
});

describe("CommitGraphViewProvider redundant setCommitDetail post on webview reload", () => {
    it(
        "re-posts the currently selected commit detail when a torn-down webview sends a second " +
            "`ready` with no intervening resolveWebviewView, even though the payload is " +
            "byte-identical to what the previous (now dead) webview context received",
        async () => {
            const gitOps = new GitOps(
                new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
            );
            const credentialStore = new CredentialStore(createInertSecretStorage());
            const provider = new CommitGraphViewProvider(
                createFakeExtensionUri(),
                gitOps,
                credentialStore,
                buildProviderOptions("card"),
            );
            const { webviewView, posted, receiveMessage } =
                createInspectableFakeCommitGraphWebviewView();

            provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
            await receiveMessage({ type: "ready" });

            provider.setCommitDetail(sampleDetail());
            await flushMicrotasks();

            const beforeReload = setDetailMessages(posted);
            expect(
                beforeReload.length,
                "setCommitDetail() must post at least once before any reload is simulated",
            ).toBeGreaterThanOrEqual(1);
            const postedBeforeReload = beforeReload.length;

            // VS Code tears a hidden WebviewView's context down and reloads it on show. The
            // script re-runs and announces itself with a second `ready`, but the provider is
            // already resolved, so `resolveWebviewView` -- and its `lastPostedPayload` reset --
            // does NOT run again. The detail is byte-identical to the one posted before the
            // reload, so a duplicate guard keyed only on the payload would suppress it and leave
            // the restored pane empty. This is the regression the `ready` handler's OWN reset
            // (`src/views/CommitGraphViewProvider.ts`, ~line 292) prevents.
            await receiveMessage({ type: "ready" });
            await flushMicrotasks();

            const afterReload = setDetailMessages(posted);
            expect(
                afterReload.length,
                "the reloaded webview must receive a NEW setCommitDetail post -- it must not be " +
                    "suppressed as a duplicate of what the previous, now-dead webview context " +
                    "already received",
            ).toBeGreaterThan(postedBeforeReload);
            expect(
                afterReload[afterReload.length - 1],
                "the re-sent payload must be byte-identical to the last one the dead context " +
                    "received -- a guard keyed only on payload equality would have swallowed " +
                    "exactly this repost, which is the whole point of this test",
            ).toEqual(beforeReload[postedBeforeReload - 1]);
        },
    );
});

// The card's rows and commit detail arrive separately, so its "Find where CI broke" menu takes the
// repository from the page its rows came from: the replacing page must name it.
describe("CommitGraphViewProvider card page repository", () => {
    it("a replacing card page names the card's repository", async () => {
        const root = { current: "/A" };
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const getLog = gitOps.getLog.bind(gitOps);
        // The repository moves while A's log is still being read: the rows are still A's.
        vi.spyOn(gitOps, "getLog").mockImplementationOnce((...args) => {
            root.current = "/B";
            return getLog(...args);
        });
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            { ...buildProviderOptions("card"), ciRepoKey: () => root.current },
        );
        const { webviewView, posted, receiveMessage } =
            createInspectableFakeCommitGraphWebviewView();
        provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
        await receiveMessage({ type: "ready" });
        await vi.waitFor(() => expect(loadCommitsPages(posted).length).toBeGreaterThan(0));
        const pages = loadCommitsPages(posted);
        expect(pages[0], "the card page names the repository its log was read from").toMatchObject({
            append: false,
            repoKey: "/A",
        });
    });
});

/** Every `loadCommits` page the provider posted, in posted order. */
function loadCommitsPages(posted: readonly unknown[]): Record<string, unknown>[] {
    return posted.filter(
        (message): message is Record<string, unknown> =>
            isRecord(message) && message.type === "loadCommits",
    );
}

/** The commit hashes of the LAST `loadCommits` page the provider posted, in posted order. */
function loadedCommitHashes(posted: readonly unknown[]): string[] {
    const pages = loadCommitsPages(posted);
    const commits = pages.length === 0 ? [] : pages[pages.length - 1].commits;
    if (!Array.isArray(commits)) return [];
    return commits.map((commit) => (isRecord(commit) ? String(commit.hash) : String(commit)));
}

/** The branch the LAST `setSelectedBranch` message announced, or a readable stand-in when the
 * provider never announced one -- a bare `undefined` in a failure line reads like a message that
 * arrived carrying nothing, which is a different defect from one that never arrived. */
function lastAnnouncedBranch(posted: readonly unknown[]): unknown {
    const picks = posted.filter(
        (message): message is Record<string, unknown> =>
            isRecord(message) && message.type === "setSelectedBranch",
    );
    return picks.length === 0
        ? "<no setSelectedBranch message was ever posted>"
        : picks[picks.length - 1].branch;
}

/**
 * Regression cover for #226: which branch each graph draws.
 *
 * Both registrations in `src/activation/repositoryMode.ts` construct this same class, and each
 * instance holds its OWN `currentBranch` filter, defaulted to `null`, which `loadInitial` turns
 * into `--all` (`GitOps.getLog`). The bottom panel's graph is the one you browse with: it opens on
 * every branch and its branch column scopes it to the branch you click. The sidebar graph answers
 * "where am I": the compact bundle (`NativeCommitGraph.tsx`) has no branch picker, and its
 * `Branch: X` label sits directly above its rows, so it must always draw the branch HEAD is on --
 * moving with HEAD after a checkout and ignoring every branch picked anywhere else.
 *
 * `buildProviderOptions("compact")` spreads production's own `compactCommitGraphViewOptions()`,
 * the one place the sidebar's HEAD-following is switched on; `"card"` leaves it out, as the
 * bottom panel's registration does.
 *
 * The oracle is behavioural, over the real seeded repository, not a recorded `getLog` argument:
 * `feature/awesome`'s tip is reachable from that branch and from no other, and `main`'s tip (its
 * topic merge) is not reachable from `feature/awesome`. So a page scoped to either branch holds
 * exactly one of the two tips, and a page holding both ran unscoped.
 */
describe("CommitGraphViewProvider default branch scope (#226)", () => {
    async function resolveGraphOnSeededRepo(variant: "card" | "compact" = "compact"): Promise<{
        provider: CommitGraphViewProvider;
        gitOps: GitOps;
        posted: unknown[];
        receiveMessage(message: unknown): Promise<void>;
    }> {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            buildProviderOptions(variant),
        );
        const { webviewView, posted, receiveMessage } =
            createInspectableFakeCommitGraphWebviewView();

        // The host's own order (repositoryMode.ts:1351): branch data is handed to the provider,
        // then the webview announces itself and the provider draws its first page.
        provider.setBranches(await gitOps.getBranches());
        provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
        await receiveMessage({ type: "ready" });

        return { provider, gitOps, posted, receiveMessage };
    }

    it("draws only the checked-out branch's history on its first page, not every branch's", async () => {
        const { posted } = await resolveGraphOnSeededRepo();
        const hashes = loadedCommitHashes(posted);

        expect(
            hashes,
            "the control: the checked-out branch's own tip must be on the page, so an empty or " +
                "failed page can never be mistaken for a correctly scoped one",
        ).toContain(workspace.commits.mergeCommit);
        expect(
            hashes,
            "`feature/awesome`'s tip reached the page, and it is reachable from that branch and " +
                "from no other -- so the first page ran unscoped (`git log --all`) instead of " +
                "being scoped to the branch HEAD is on",
        ).not.toContain(workspace.commits.featureCommit3);
    });

    it("announces the checked-out branch so the graph's own `Branch:` label matches what it drew", async () => {
        const { posted } = await resolveGraphOnSeededRepo();

        expect(
            lastAnnouncedBranch(posted),
            "the webview was never told which branch its rows belong to, so its selected-branch " +
                "label cannot agree with the history underneath it",
        ).toBe(FIXTURE_REFS.main);
    });

    // The bottom graph keeps a branch picked through either entry point. Refreshes are automatic,
    // fired by the file watcher, so a refresh that re-scoped the graph -- onto HEAD's branch, the
    // sidebar's rule leaking into it -- would undo the user's click on the next file save.
    it.each([
        [
            "a branch clicked in the graph's own branch column",
            async (
                provider: CommitGraphViewProvider,
                receiveMessage: (message: unknown) => Promise<void>,
            ) => {
                void provider;
                await receiveMessage({ type: "filterBranch", branch: FIXTURE_REFS.feature });
            },
        ],
        [
            "a branch chosen through the host's filterByBranch command",
            async (
                provider: CommitGraphViewProvider,
                receiveMessage: (message: unknown) => Promise<void>,
            ) => {
                void receiveMessage;
                await provider.filterByBranch(FIXTURE_REFS.feature);
            },
        ],
    ])("keeps %s when the bottom graph is refreshed afterwards", async (_name, pick) => {
        const { provider, posted, receiveMessage } = await resolveGraphOnSeededRepo("card");

        await pick(provider, receiveMessage);
        await provider.refresh();
        const hashes = loadedCommitHashes(posted);

        expect(
            hashes,
            "the picked branch's own tip is not on the refreshed page, so the refresh dropped the " +
                "pick (an empty or failed page lands here too)",
        ).toContain(workspace.commits.featureCommit3);
        expect(
            hashes,
            "`main`'s tip is not reachable from the picked branch, so the refresh threw the " +
                "pick away and re-scoped the graph back onto the branch HEAD is on",
        ).not.toContain(workspace.commits.mergeCommit);
    });

    it("re-scopes itself when branch data reaches the provider only after the first page is drawn", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            buildProviderOptions("compact"),
        );
        const { webviewView, posted, receiveMessage } =
            createInspectableFakeCommitGraphWebviewView();

        // The OTHER host ordering: a view resolves and its bundle signals `ready` while
        // activation is still awaiting `getBranches()`, so the provider's first page is drawn
        // with no branch list to read HEAD from. Nothing calls `refresh()` after activation's own
        // `setBranches` (repositoryMode.ts:1351), so if that call does not reload, the graph
        // stays on every branch until some unrelated file change happens to fire the watcher.
        provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
        await receiveMessage({ type: "ready" });
        provider.setBranches(await gitOps.getBranches());

        // The reload `setBranches` starts is fire-and-forget and runs real `git log`, so poll for
        // the second page rather than assuming one microtask tick is enough.
        await vi.waitFor(() => {
            expect(
                loadCommitsPages(posted).length,
                "branch data arriving after the first page never triggered a second, scoped " +
                    "load, so the graph was left showing every branch",
            ).toBeGreaterThan(1);
        });
        const hashes = loadedCommitHashes(posted);

        expect(hashes, "the control: HEAD's own tip must be on the reloaded page").toContain(
            workspace.commits.mergeCommit,
        );
        expect(
            hashes,
            "the reload ran, but still unscoped -- `feature/awesome`'s tip is on the page",
        ).not.toContain(workspace.commits.featureCommit3);
    });

    it("keeps the sidebar on the checked-out branch when a branch pick reaches it", async () => {
        const { provider, posted } = await resolveGraphOnSeededRepo();

        await provider.filterByBranch(FIXTURE_REFS.feature);
        const hashes = loadedCommitHashes(posted);

        expect(
            hashes,
            "a branch pick moved the sidebar graph onto `feature/awesome` (its tip is on the " +
                "page), but the sidebar must always show the branch HEAD is on",
        ).not.toContain(workspace.commits.featureCommit3);
        expect(hashes, "the control: HEAD's own tip must be on the page").toContain(
            workspace.commits.mergeCommit,
        );
    });

    it("tells of a branch filter before it reloads the page, as a pick in the graph does (#605)", async () => {
        const { provider, posted } = await resolveGraphOnSeededRepo("card");
        const told: { branch: string | null; postedBefore: number }[] = [];
        provider.onBranchFilterChanged((branch) =>
            told.push({ branch, postedBefore: posted.length }),
        );

        await provider.filterByBranch(FIXTURE_REFS.feature);

        expect(
            told.map(({ branch }) => branch),
            "the details were not cleared",
        ).toEqual([FIXTURE_REFS.feature]);
        expect(
            loadedCommitHashes(posted.slice(told[0].postedBefore)),
            "the details were cleared after the new page arrived",
        ).not.toEqual([]);
    });

    it("moves the sidebar onto the new branch after a checkout", async () => {
        const { provider, gitOps, posted } = await resolveGraphOnSeededRepo();
        const branches = await gitOps.getBranches();

        // What the host hands every graph once the watcher sees a checkout: the same branch list
        // with HEAD moved, then a refresh.
        provider.setBranches(
            branches.map((branch) => ({
                ...branch,
                isCurrent: !branch.isRemote && branch.name === FIXTURE_REFS.feature,
            })),
        );
        await provider.refresh();
        const hashes = loadedCommitHashes(posted);

        expect(
            hashes,
            "the control: the newly checked-out branch's own tip must be on the page",
        ).toContain(workspace.commits.featureCommit3);
        expect(
            hashes,
            "`main`'s tip is still on the page, so the sidebar graph did not move to the branch " +
                "that was checked out",
        ).not.toContain(workspace.commits.mergeCommit);
    });

    it("opens the bottom graph on every branch, as it did before #226", async () => {
        const { posted } = await resolveGraphOnSeededRepo("card");
        const hashes = loadedCommitHashes(posted);

        expect(
            hashes,
            "the control: the checked-out branch's own tip must be on the page",
        ).toContain(workspace.commits.mergeCommit);
        expect(
            hashes,
            "the bottom graph opened scoped to the checked-out branch; it must open on every " +
                "branch until the user clicks one in its branch column",
        ).toContain(workspace.commits.featureCommit3);
    });
});

describe("CommitGraphViewProvider Checks tab history after a webview reload", () => {
    beforeEach(() => setE2eControlChannelActive(true));
    afterEach(() => setE2eControlChannelActive(false));

    it("a reload's ready drops a history reply that was asked in the retired webview context", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            { ...buildProviderOptions("card"), ciRepoKey: () => "/repo" },
        );
        const { webviewView, posted, receiveMessage } =
            createInspectableFakeCommitGraphWebviewView();
        provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
        await receiveMessage({ type: "ready" });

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
            repoKey: "/repo",
            hash: "a".repeat(40),
            parents: ["b".repeat(40)],
        };
        const first = receiveMessage(request);
        await flushMicrotasks();
        await receiveMessage({ type: "ready" });
        await receiveMessage(request);
        release({ parent: null, defaultBranch: null });
        await first;

        expect(ciHistory).toHaveBeenCalledTimes(2);
        const replies = posted.filter(
            (message) => isRecord(message) && message.type === "ciHistory",
        );
        expect(replies, "only the reloaded context's reply is posted").toHaveLength(1);
    });

    it("holds openChecksTab until the webview is ready, then posts it once", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            { ...buildProviderOptions("card"), ciRepoKey: () => "/repo" },
        );
        const { webviewView, posted, receiveMessage } =
            createInspectableFakeCommitGraphWebviewView();
        const opens = () =>
            posted.filter((message) => isRecord(message) && message.type === "openChecksTab");
        provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
        provider.openChecksTab("a".repeat(40));
        expect(opens()).toEqual([]);
        await receiveMessage({ type: "ready" });
        expect(opens()).toEqual([
            { type: "openChecksTab", repoKey: "/repo", hash: "a".repeat(40) },
        ]);
        await receiveMessage({ type: "ready" });
        expect(opens()).toHaveLength(1);
        provider.openChecksTab("b".repeat(40));
        expect(opens()).toHaveLength(2);
    });

    it("a repository switch before ready cannot relabel a held Checks request", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        let repo = "/repo";
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            { ...buildProviderOptions("card"), ciRepoKey: () => repo },
        );
        const { webviewView, posted, receiveMessage } =
            createInspectableFakeCommitGraphWebviewView();
        const opens = () =>
            posted.filter((message) => isRecord(message) && message.type === "openChecksTab");
        provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
        provider.openChecksTab("a".repeat(40));
        repo = "/other";
        await receiveMessage({ type: "ready" });
        expect(opens()).toEqual([]);
        provider.openChecksTab("b".repeat(40));
        expect(opens()).toEqual([
            { type: "openChecksTab", repoKey: "/other", hash: "b".repeat(40) },
        ]);
    });

    it("opens only a file its latest changed-since-green answer listed, until the webview is retired", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const read = vi.spyOn(gitOps, "getFileContentAtRef").mockResolvedValue("");
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            { ...buildProviderOptions("card"), ciRepoKey: () => "/repo" },
        );
        const { webviewView, receiveMessage } = createInspectableFakeCommitGraphWebviewView();
        provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
        await receiveMessage({ type: "ready" });
        vi.spyOn(
            (provider as unknown as { commitChecks: { changedSinceGreen: () => unknown } })
                .commitChecks,
            "changedSinceGreen",
        ).mockResolvedValue({
            lastGreen: "b".repeat(40),
            files: [{ path: "src/a.ts", status: "M", additions: 1, deletions: 0 }],
        } as never);
        const open = {
            type: "openCiRangeDiff",
            requestId: 3,
            repoKey: "/repo",
            fromRev: "b".repeat(40),
            toRev: "a".repeat(40),
            path: "src/a.ts",
            status: "M",
        };
        await receiveMessage({
            type: "requestChangedSinceGreen",
            requestId: 2,
            repoKey: "/repo",
            hash: "a".repeat(40),
            logicalCheckId: "job\0ci\0test",
            scopeName: "ci",
            checkName: "test",
            loaded: [],
        });
        // Only the Git reads matter: this test double has no diff editor to open them in.
        await receiveMessage(open).catch(() => undefined);
        expect(read, "the control: the listed file's two sides are read").toHaveBeenCalledTimes(2);

        await receiveMessage({ type: "ready" });
        await receiveMessage(open).catch(() => undefined);
        expect(read, "a reloaded webview cannot open the retired one's list").toHaveBeenCalledTimes(
            2,
        );
    });

    it("opens a clicked CI annotation through the placed list, and nothing while the Checks tab switch is off", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const open = vi.fn(async () => undefined);
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            {
                ...buildProviderOptions("card"),
                ciRepoKey: () => "/repo",
                ciAnnotations: {
                    viewFor: () => undefined,
                    onDidChange: () => ({ dispose: () => undefined }),
                    open,
                },
            },
        );
        const { webviewView, receiveMessage } = createInspectableFakeCommitGraphWebviewView();
        provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
        const click = {
            type: "openCiAnnotation",
            requestId: 4,
            repoKey: "/repo",
            hash: "a".repeat(40),
            path: "src/a.ts",
            line: 2,
        };
        const wasOn = isE2eControlChannelActive();
        try {
            setE2eControlChannelActive(false);
            await receiveMessage(click);
            expect(open, "the switch is off: nothing opens").not.toHaveBeenCalled();
            setE2eControlChannelActive(true);
            await receiveMessage(click);
            expect(open).toHaveBeenCalledWith("/repo", "a".repeat(40), "src/a.ts", 2);
        } finally {
            setE2eControlChannelActive(wasOn);
        }
    });

    /** A card graph whose coordinator answers a bisect's reads, and its posted bisect replies. */
    async function bisectHarness(hold = false) {
        let repo = "/repo";
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            { ...buildProviderOptions("card"), ciRepoKey: () => repo },
        );
        const { webviewView, posted, receiveMessage } =
            createInspectableFakeCommitGraphWebviewView();
        provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
        await receiveMessage({ type: "ready" });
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
        const commit = { hash: "a".repeat(40), parents: ["b".repeat(40)] };
        vi.spyOn(provider, "loadedCommits").mockReturnValue([commit]);
        const start = { type: "startCiBisect", requestId: 1, repoKey: "/repo", commits: [commit] };
        const bisectPosts = () =>
            posted.filter(
                (message) => isRecord(message) && String(message.type).startsWith("ciBisect"),
            );
        /** What repositoryMode.ts does on a repository switch. */
        const switchTo = (next: string): void => {
            repo = next;
            provider.resetFilters();
        };
        return {
            provider,
            receiveMessage,
            posted,
            getChecks,
            capabilities,
            reads,
            start,
            bisectPosts,
            switchTo,
        };
    }

    it("review: card A-B-A retires an active run before it can send", async () => {
        const h = await bisectHarness(true);
        void h.receiveMessage(h.start);
        await flushMicrotasks();
        expect(h.reads).toHaveLength(1);
        h.switchTo("/other");
        expect(h.reads[0].isCurrent(), "outside A the request is fenced").toBe(false);
        h.switchTo("/repo");
        expect(h.reads[0].isCurrent(), "returning to A must not revive the retired card run").toBe(
            false,
        );
    });

    it("review: a cleared card detail names the repository the pane belongs to now", async () => {
        const h = await bisectHarness();
        h.switchTo("/other");
        h.provider.clearCommitDetail({ loading: true });
        expect(
            h.posted,
            "the webview retires another repository's run on this message",
        ).toContainEqual({ type: "clearCommitDetail", loading: true, ciRepoKey: "/other" });
    });

    it("a malformed start posts nothing back while the Checks tab switch is off", async () => {
        const { receiveMessage, posted } = await bisectHarness();
        setE2eControlChannelActive(false);
        const before = posted.length;
        await receiveMessage({ type: "startCiBisect", requestId: 1, repoKey: "/repo" });
        await receiveMessage({ type: "startCiBisect", requestId: "x", commits: "nope" });
        expect(
            posted.slice(before),
            "a disabled bisect must post nothing, errors included",
        ).toEqual([]);
    });

    it("starts no bisect and sends no request while the Checks tab switch is off", async () => {
        const { receiveMessage, getChecks, capabilities, start, bisectPosts } =
            await bisectHarness();
        setE2eControlChannelActive(false);
        await receiveMessage(start);
        expect(getChecks, "no snapshot fetch, so no gate task").not.toHaveBeenCalled();
        expect(capabilities).not.toHaveBeenCalled();
        expect(bisectPosts(), "nothing posted while the switch is off").toEqual([]);

        setE2eControlChannelActive(true);
        await receiveMessage(start);
        expect(getChecks, "the control: with the switch on the bisect reads").toHaveBeenCalledTimes(
            1,
        );
        expect(bisectPosts().map((message) => (message as { type: string }).type)).toEqual([
            "ciBisectProgress",
            "ciBisectResult",
        ]);
    });

    it("cancelCiBisect does nothing while the Checks tab switch is off", async () => {
        const { receiveMessage, reads, start, bisectPosts } = await bisectHarness(true);
        void receiveMessage(start);
        await flushMicrotasks();
        expect(reads).toHaveLength(1);
        setE2eControlChannelActive(false);
        await receiveMessage({ type: "cancelCiBisect", requestId: 1 });
        expect(reads[0].isCurrent(), "the switch is off: the running bisect is not cancelled").toBe(
            true,
        );
        expect(bisectPosts()).toEqual([]);

        setE2eControlChannelActive(true);
        await receiveMessage({ type: "cancelCiBisect", requestId: 1 });
        expect(reads[0].isCurrent(), "the control: with the switch on the cancel stops it").toBe(
            false,
        );
    });

    // Owner 2026-11-24 "compact now": the sidebar graph has no Checks tab, so it hands the range on.
    it("the compact graph hands no range to the Checks tab while the Checks tab switch is off", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            { ...buildProviderOptions("compact"), relayRepoKey: () => "/repo" },
        );
        const { webviewView, posted, receiveMessage } =
            createInspectableFakeCommitGraphWebviewView();
        provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
        await receiveMessage({ type: "ready" });
        const relayed: unknown[] = [];
        provider.onFindCiBreakInChecks((commits) => relayed.push(commits));
        const commits = [
            { hash: "a".repeat(40), parents: ["b".repeat(40)] },
            { hash: "b".repeat(40), parents: [] },
        ];
        loadRows(provider, commits);
        const before = posted.length;

        setE2eControlChannelActive(false);
        await receiveMessage({ type: "findCiBreakInChecks", commits, repoKey: "/repo" });
        await receiveMessage({ type: "findCiBreakInChecks", commits: "nope", repoKey: "/repo" });
        expect(relayed, "the switch is off: nothing reaches the Checks tab").toEqual([]);
        expect(posted.slice(before), "and nothing, errors included, is posted").toEqual([]);

        setE2eControlChannelActive(true);
        await receiveMessage({ type: "findCiBreakInChecks", commits, repoKey: "/repo" });
        expect(relayed, "the control: with the switch on the range is handed on").toEqual([
            commits,
        ]);
    });

    /** Rows the compact graph has loaded, as a page load records them. */
    function loadRows(
        provider: CommitGraphViewProvider,
        rows: ReadonlyArray<{ hash: string; parents: string[] }>,
    ): void {
        const loaded = (provider as unknown as { loadedCommitHashes: Map<string, string[]> })
            .loadedCommitHashes;
        for (const { hash, parents } of rows) loaded.set(hash, parents);
    }

    /** A compact graph in repository `root.current`, and the ranges it hands to the Checks tab. */
    async function compactRelayHarness(root: { current: string }) {
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            new GitOps(new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env))),
            new CredentialStore(createInertSecretStorage()),
            { ...buildProviderOptions("compact"), relayRepoKey: () => root.current },
        );
        const { webviewView, posted, receiveMessage } =
            createInspectableFakeCommitGraphWebviewView();
        provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
        await receiveMessage({ type: "ready" });
        const relayed: unknown[] = [];
        provider.onFindCiBreakInChecks((commits) => relayed.push(commits));
        return { provider, posted, receiveMessage, relayed };
    }

    it("rejects a compact bisect click queued in A after the host switches to B", async () => {
        const root = { current: "/A" };
        const { provider, receiveMessage, relayed } = await compactRelayHarness(root);
        const rowsOfA = [
            { hash: "a".repeat(40), parents: ["b".repeat(40)] },
            { hash: "b".repeat(40), parents: [] },
        ];
        loadRows(provider, rowsOfA);
        const clickInA = { type: "findCiBreakInChecks", commits: rowsOfA, repoKey: "/A" };

        await receiveMessage(clickInA);
        expect(relayed, "the control: a click on A's rows relays in A").toEqual([rowsOfA]);

        relayed.length = 0;
        // What repositoryMode.ts does on a switch, before B's first page arrives.
        root.current = "/B";
        provider.resetFilters();
        await receiveMessage(clickInA);
        expect(relayed, "A's queued click must not start a bisect for B").toEqual([]);

        loadRows(provider, [{ hash: "c".repeat(40), parents: [] }]);
        await receiveMessage(clickInA);
        expect(relayed, "nor once B's rows are loaded").toEqual([]);
    });

    it("review: compact delayed click from A cannot be relayed in B with shared history", async () => {
        const root = { current: "/A" };
        const { provider, receiveMessage, relayed } = await compactRelayHarness(root);
        const rows = [
            { hash: "d".repeat(40), parents: ["c".repeat(40)] },
            { hash: "c".repeat(40), parents: [] },
        ];
        loadRows(provider, rows);
        const clickInA = { type: "findCiBreakInChecks", commits: rows, repoKey: "/A" };
        await receiveMessage(clickInA);
        expect(relayed, "the control: A's click relays in A").toEqual([rows]);

        root.current = "/B";
        provider.resetFilters();
        loadRows(provider, rows);
        await receiveMessage(clickInA);
        expect(relayed, "shared SHAs must not authorize an A click in B").toEqual([rows]);
    });

    it("a commit selected elsewhere names its repository to the compact graph (#544)", async () => {
        const { provider, posted } = await compactRelayHarness({ current: "/A" });
        provider.setCommitDetail({ hash: "d".repeat(40), files: [] } as never);
        await vi.waitFor(() =>
            expect(posted).toContainEqual(
                expect.objectContaining({ type: "setCommitDetail", ciRepoKey: "/A" }),
            ),
        );
    });

    it("a compact click that names no repository, or another one, is not relayed", async () => {
        const { provider, posted, receiveMessage, relayed } = await compactRelayHarness({
            current: "/A",
        });
        const rows = [{ hash: "d".repeat(40), parents: [] }];
        loadRows(provider, rows);
        const before = posted.length;
        await receiveMessage({ type: "findCiBreakInChecks", commits: rows });
        await receiveMessage({ type: "findCiBreakInChecks", commits: rows, repoKey: 7 });
        await receiveMessage({ type: "findCiBreakInChecks", commits: rows, repoKey: "/B" });
        expect(relayed).toEqual([]);
        expect(posted.slice(before), "a stale click is dropped, not reported").toEqual([]);
    });

    it("compact delayed click still relays after the same repository reloads the same rows", async () => {
        const { provider, receiveMessage, relayed } = await compactRelayHarness({ current: "/A" });
        const rows = [
            { hash: "d".repeat(40), parents: ["c".repeat(40)] },
            { hash: "c".repeat(40), parents: [] },
        ];
        loadRows(provider, rows);
        (
            provider as unknown as { clearCommitCheckHashScope: () => void }
        ).clearCommitCheckHashScope();
        loadRows(provider, rows);
        await receiveMessage({ type: "findCiBreakInChecks", commits: rows, repoKey: "/A" });
        expect(relayed).toEqual([rows]);
    });

    it("review: compact same-repository page replacement still hands off a range for capping", async () => {
        const { provider, receiveMessage, relayed } = await compactRelayHarness({ current: "/A" });
        const rows = [
            { hash: "d".repeat(40), parents: ["c".repeat(40)] },
            { hash: "c".repeat(40), parents: ["b".repeat(40)] },
            { hash: "b".repeat(40), parents: [] },
        ];
        loadRows(provider, rows);
        (
            provider as unknown as { clearCommitCheckHashScope: () => void }
        ).clearCommitCheckHashScope();
        loadRows(provider, rows.slice(1));
        await receiveMessage({ type: "findCiBreakInChecks", commits: rows, repoKey: "/A" });
        expect(
            relayed,
            "a live selection reaches the bisect whole, which caps it to the loaded rows",
        ).toEqual([rows]);
    });

    it("a compact click queued in a replaced view is not relayed as a current action", async () => {
        const {
            provider,
            receiveMessage: retiredReceive,
            relayed,
        } = await compactRelayHarness({
            current: "/A",
        });
        const rows = [{ hash: "d".repeat(40), parents: [] }];
        loadRows(provider, rows);
        const current = createInspectableFakeCommitGraphWebviewView();
        provider.resolveWebviewView(current.webviewView, INERT_CONTEXT, INERT_TOKEN);
        await current.receiveMessage({ type: "ready" });
        const click = { type: "findCiBreakInChecks", commits: rows, repoKey: "/A" };

        await current.receiveMessage(click);
        expect(relayed, "the control: the current view's click relays").toEqual([rows]);

        relayed.length = 0;
        await retiredReceive(click);
        expect(relayed, "the retired view's queued click is dropped").toEqual([]);
    });

    it("the compact graph's pages name their repository for the relay", async () => {
        const { posted } = await compactRelayHarness({ current: "/A" });
        await vi.waitFor(() => {
            expect(loadCommitsPages(posted).length, "ready loads a page").toBeGreaterThan(0);
        });
        for (const page of loadCommitsPages(posted)) expect(page).toMatchObject({ repoKey: "/A" });
    });

    it("a replaced view's late ready does not discard the current context's history reply", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            { ...buildProviderOptions("card"), ciRepoKey: () => "/repo" },
        );
        const retired = createInspectableFakeCommitGraphWebviewView();
        provider.resolveWebviewView(retired.webviewView, INERT_CONTEXT, INERT_TOKEN);
        const current = createInspectableFakeCommitGraphWebviewView();
        provider.resolveWebviewView(current.webviewView, INERT_CONTEXT, INERT_TOKEN);
        await current.receiveMessage({ type: "ready" });

        let release!: (history: unknown) => void;
        const pending = new Promise<unknown>((resolve) => (release = resolve));
        vi.spyOn(
            (provider as unknown as { commitChecks: { ciHistory: () => unknown } }).commitChecks,
            "ciHistory",
        ).mockReturnValue(pending as never);
        const asked = current.receiveMessage({
            type: "requestCiHistory",
            requestId: 1,
            repoKey: "/repo",
            hash: "a".repeat(40),
            parents: ["b".repeat(40)],
        });
        await flushMicrotasks();
        await retired.receiveMessage({ type: "ready" });
        release({ parent: null, defaultBranch: null });
        await asked;

        const replies = current.posted.filter(
            (message) => isRecord(message) && message.type === "ciHistory",
        );
        expect(
            replies,
            "current context must receive its valid history despite retired ready",
        ).toHaveLength(1);
    });
});

describe("CommitGraphViewProvider CI column flag", () => {
    /** The CI column flag of every `setBranches` message the card graph posts on its first `ready`. */
    async function postedColumnFlags(showCiColumn: boolean): Promise<unknown[]> {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            {
                ...buildProviderOptions("card"),
                settings: { ...normalizeCommitChecksSettings({}), showCiColumn },
            },
        );
        try {
            const { webviewView, posted, receiveMessage } =
                createInspectableFakeCommitGraphWebviewView();
            provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
            await receiveMessage({ type: "ready" });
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
    }

    it("the Git Log host posts the CI column as off while the Checks tab switch is off", async () => {
        const wasOn = isE2eControlChannelActive();
        try {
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
            expect(
                (await postedColumnFlags(false)).every((flag) => flag !== true),
                "the setting is off: the column stays off",
            ).toBe(true);
        } finally {
            setE2eControlChannelActive(wasOn);
        }
    });
});

/**
 * "Compare with Current" through the real provider and the seeded repository: the compared
 * branch's own commits replace the page, swapping lists the current branch's own commits, and
 * closing restores the graph's previous scope. The oracle is `git log X ^Y` over the same tips.
 */
describe("CommitGraphViewProvider Compare with Current", () => {
    function rangeHashes(include: string, exclude: string): string[] {
        return execFileSync("git", ["log", "--format=%H", include, `^${exclude}`], {
            cwd: workspace.root,
            env: { ...process.env, ...toGitEnvironment(workspace.env) },
            encoding: "utf8",
        })
            .split("\n")
            .filter(Boolean);
    }

    function compareMessages(posted: readonly unknown[]): Record<string, unknown>[] {
        return posted.filter(
            (message): message is Record<string, unknown> =>
                isRecord(message) && message.type === "setCompare",
        );
    }

    /** Holds a comparison read until it is aborted, as a long-running `git` process would. */
    function heldUntilAborted(signal: AbortSignal | undefined): Promise<never> {
        return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () =>
                reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            );
        });
    }

    /**
     * Opens a comparison whose listing never finishes, then starts a search whose first page never
     * arrives. Returns the two reads' signals and the search, which settles once they are stopped.
     */
    async function holdComparisonReads(
        gitOps: GitOps,
        receiveMessage: (message: unknown) => Promise<void>,
        repositoryRoot?: string,
    ) {
        const signals: { listing?: AbortSignal; page?: AbortSignal } = {};
        vi.spyOn(gitOps, "getSymmetricDifference").mockImplementation((_l, _r, options) => {
            signals.listing = options?.signal;
            return heldUntilAborted(options?.signal);
        });
        await receiveMessage({
            type: "compareWithCurrent",
            branchName: FIXTURE_REFS.feature,
            isRemote: false,
            repositoryRoot,
        });
        vi.spyOn(gitOps, "getRangeLog").mockImplementation((_i, _e, options) => {
            signals.page = options.signal;
            return heldUntilAborted(options.signal);
        });
        const search = receiveMessage({ type: "filterText", text: "fixture" });
        await vi.waitFor(() => expect(signals.page).toBeDefined());
        expect(signals.listing?.aborted).toBe(false);
        return { signals, search };
    }

    /** An IntelliGit tab over the seeded repository, with its posts recorded. */
    function openUndockedTab(gitOps: GitOps) {
        const args: ConstructorParameters<typeof UndockedViewProvider> = [
            ...buildUndockedProviderConstructorArguments({ repoRoot: workspace.root, gitOps }),
        ];
        args[7] = { ...args[7], nativeCommitInputBridgeFactory: createNoopNativeCommitInputBridge };
        const provider = new UndockedViewProvider(...args);
        resetCreatedWebviewPanelsForTests();
        provider.open();
        const panel = getCreatedWebviewPanels().at(-1)!;
        const post = vi.spyOn(
            provider as unknown as { postToWebview(message: unknown): void },
            "postToWebview",
        );
        const posted = () => post.mock.calls.map(([message]) => message);
        return { provider, panel, posted };
    }

    /**
     * Asks for more commits while a new search reads its first page (#565). The host must wait for
     * that page: read from offset 0 again, the newest commits would be added below the old rows.
     */
    async function loadMoreDuringFirstPage(
        gitOps: GitOps,
        send: (message: unknown) => Promise<void>,
        posted: () => readonly unknown[],
    ): Promise<void> {
        const readLog = gitOps.getLog.bind(gitOps);
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
            release = resolve;
        });
        const getLog = vi.spyOn(gitOps, "getLog").mockImplementationOnce(async (...args) => {
            await released;
            return readLog(...args);
        });
        const before = posted().length;
        const search = send({ type: "filterText", text: "a" });
        await vi.waitFor(() => expect(getLog).toHaveBeenCalledTimes(1));
        await send({ type: "loadMore" });
        release();
        await search;
        expect(getLog.mock.calls.map((call) => call[3])).toEqual([0]);
        const pages = posted()
            .slice(before)
            .filter((message) => isRecord(message) && message.type === "loadCommits");
        // A refused scroll may be answered with no rows; only the search's own first page has any.
        expect(
            pages.filter(
                (page) =>
                    isRecord(page) &&
                    page.append &&
                    Array.isArray(page.commits) &&
                    page.commits.length > 0,
            ),
        ).toEqual([]);
        expect(pages.at(-1)).toMatchObject({ append: false });
    }

    /** A Git log over the seeded repository; `repoKey` names it, as the active repository does. */
    async function resolveCardGraph(repoKey?: string) {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            { ...buildProviderOptions("card"), ...(repoKey && { ciRepoKey: () => repoKey }) },
        );
        const view = createInspectableFakeCommitGraphWebviewView();
        provider.setBranches(await gitOps.getBranches(), [], repoKey);
        provider.resolveWebviewView(view.webviewView, INERT_CONTEXT, INERT_TOKEN);
        await view.receiveMessage({ type: "ready" });
        return { provider, gitOps, ...view };
    }

    it("lists each side's own commits, counts both and restores the graph when closed", async () => {
        const { provider, posted, receiveMessage } = await resolveCardGraph();
        try {
            const unscoped = loadedCommitHashes(posted);
            await receiveMessage({
                type: "compareWithCurrent",
                branchName: FIXTURE_REFS.feature,
                isRemote: false,
            });
            expect(compareMessages(posted).at(0)).toMatchObject({
                reloads: true,
                compare: { selected: FIXTURE_REFS.feature, current: FIXTURE_REFS.main },
            });
            expect(loadedCommitHashes(posted)).toEqual(
                rangeHashes(FIXTURE_REFS.feature, FIXTURE_REFS.main),
            );
            await vi.waitFor(() =>
                expect(compareMessages(posted).at(-1)).toMatchObject({
                    compare: {
                        count: {
                            kind: "counted",
                            selected: rangeHashes(FIXTURE_REFS.feature, FIXTURE_REFS.main).length,
                            current: rangeHashes(FIXTURE_REFS.main, FIXTURE_REFS.feature).length,
                        },
                    },
                }),
            );

            await receiveMessage({ type: "swapCompare" });
            expect(compareMessages(posted).at(-1)).toMatchObject({
                reloads: true,
                compare: { direction: "current" },
            });
            expect(loadedCommitHashes(posted)).toEqual(
                rangeHashes(FIXTURE_REFS.main, FIXTURE_REFS.feature),
            );

            await receiveMessage({ type: "closeCompare" });
            expect(compareMessages(posted).at(-1)).toEqual({
                type: "setCompare",
                compare: null,
                reloads: true,
            });
            expect(loadedCommitHashes(posted)).toEqual(unscoped);
        } finally {
            provider.dispose();
        }
    });

    it("names the compared repository in each banner state, for Swap and Close to send back", async () => {
        const { provider, posted, receiveMessage } = await resolveCardGraph("/repo");
        try {
            await receiveMessage({
                type: "compareWithCurrent",
                branchName: FIXTURE_REFS.feature,
                isRemote: false,
                repositoryRoot: "/repo",
            });
            expect(compareMessages(posted).at(0)).toMatchObject({
                reloads: true,
                repoKey: "/repo",
            });
            await receiveMessage({ type: "swapCompare", repositoryRoot: "/repo" });
            expect(compareMessages(posted).at(-1)).toMatchObject({
                compare: { direction: "current" },
                repoKey: "/repo",
            });
            await receiveMessage({ type: "closeCompare", repositoryRoot: "/repo" });
            expect(compareMessages(posted).at(-1)).toMatchObject({ compare: null });
        } finally {
            provider.dispose();
        }
    });

    it("the undocked view compares only for the repository that rendered the branch row", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const args: ConstructorParameters<typeof UndockedViewProvider> = [
            ...buildUndockedProviderConstructorArguments({ repoRoot: workspace.root, gitOps }),
        ];
        args[7] = { ...args[7], nativeCommitInputBridgeFactory: createNoopNativeCommitInputBridge };
        const provider = new UndockedViewProvider(...args);
        const showErrorMessage = vi
            .spyOn(vscodeRuntime.window, "showErrorMessage")
            .mockResolvedValue(undefined);
        try {
            resetCreatedWebviewPanelsForTests();
            provider.open();
            const panel = getCreatedWebviewPanels().at(-1)!;
            const post = vi.spyOn(
                provider as unknown as { postToWebview(message: unknown): void },
                "postToWebview",
            );
            provider.setBranches(await gitOps.getBranches());
            const request = {
                type: "compareWithCurrent",
                branchName: FIXTURE_REFS.feature,
                isRemote: false,
            };
            await panel.receiveMessage({ ...request, repositoryRoot: "/elsewhere" });
            expect(showErrorMessage).toHaveBeenCalledWith(
                expect.stringContaining("no longer available"),
            );
            expect(compareMessages(post.mock.calls.map(([message]) => message))).toEqual([]);

            await panel.receiveMessage({ ...request, repositoryRoot: workspace.root });
            const posted = post.mock.calls.map(([message]) => message);
            expect(compareMessages(posted).at(0)).toMatchObject({
                compare: { selected: FIXTURE_REFS.feature, current: FIXTURE_REFS.main },
            });
            expect(loadedCommitHashes(posted)).toEqual(
                rangeHashes(FIXTURE_REFS.feature, FIXTURE_REFS.main),
            );

            // A late swap from another repository's view must not turn this comparison around.
            showErrorMessage.mockClear();
            await panel.receiveMessage({ type: "swapCompare", repositoryRoot: "/elsewhere" });
            expect(showErrorMessage).toHaveBeenCalledTimes(1);
            expect(
                compareMessages(post.mock.calls.map(([message]) => message)).at(-1),
            ).toMatchObject({ compare: { direction: "selected" } });
            await panel.receiveMessage({ type: "swapCompare", repositoryRoot: workspace.root });
            expect(
                compareMessages(post.mock.calls.map(([message]) => message)).at(-1),
            ).toMatchObject({ compare: { direction: "current" } });
        } finally {
            showErrorMessage.mockRestore();
            provider.dispose();
        }
    });

    /**
     * File icons that name the icon theme they were drawn from, and a theme change as VS Code
     * makes one: the setting changes and every configuration listener hears of it. Install it
     * before the view opens, so the view's listeners are among those it reaches.
     */
    function fakeIconTheme() {
        const theme = { name: "old" };
        const decorate = vi
            .spyOn(IconThemeService.prototype, "decorateFilePaths")
            .mockImplementation(async (items) =>
                items.map((item) => ({ ...item, icon: { glyph: theme.name } })),
            );
        const listeners: ((event: vscode.ConfigurationChangeEvent) => unknown)[] = [];
        const subscribe = vi
            .spyOn(vscodeRuntime.workspace, "onDidChangeConfiguration")
            .mockImplementation((listener) => {
                listeners.push(listener);
                return { dispose(): void {} };
            });
        return {
            change(name: string): void {
                theme.name = name;
                const event = {
                    affectsConfiguration: (section: string) => section === "workbench.iconTheme",
                };
                for (const listener of listeners) listener(event);
            },
            restore(): void {
                decorate.mockRestore();
                subscribe.mockRestore();
            },
        };
    }

    /** Waits until the Files tab's latest list is of `direction` and its file icons of `theme`. */
    async function expectFilesTabIcons(
        posted: () => readonly unknown[],
        direction: "selected" | "current",
        theme: string,
    ): Promise<void> {
        await vi.waitFor(() => {
            const last = posted()
                .filter((message) => isRecord(message) && message.type === "setCompareFiles")
                .at(-1) as Extract<CommitCompareInbound, { type: "setCompareFiles" }> | undefined;
            expect(last?.direction).toBe(direction);
            const files = last?.files;
            if (files?.kind !== "listed") throw new Error("the Files tab lists nothing yet");
            expect(files.files.length).toBeGreaterThan(0);
            const themes = files.files.map((file) =>
                file.iconIndex === undefined ? undefined : files.icons[file.iconIndex]?.glyph,
            );
            expect(new Set(themes)).toEqual(new Set([theme]));
        });
    }

    /**
     * Lists both sides in the Files tab, changes the icon theme with the selected side shown, and
     * expects the new theme's icons on the shown list and then on the other, cached one.
     */
    async function expectNewIconsAfterThemeChange(
        send: (message: unknown) => Promise<void>,
        posted: () => readonly unknown[],
        iconTheme: ReturnType<typeof fakeIconTheme>,
    ): Promise<void> {
        await send({
            type: "compareWithCurrent",
            branchName: FIXTURE_REFS.feature,
            isRemote: false,
        });
        await send({ type: "showCompareView", view: "files" });
        await send({ type: "requestCompareFiles" });
        await expectFilesTabIcons(posted, "selected", "old");
        await send({ type: "swapCompare" });
        await expectFilesTabIcons(posted, "current", "old");
        await send({ type: "swapCompare" });
        await expectFilesTabIcons(posted, "selected", "old");

        iconTheme.change("new");
        await expectFilesTabIcons(posted, "selected", "new");
        await send({ type: "swapCompare" });
        await expectFilesTabIcons(posted, "current", "new");
    }

    it("shows the new icon theme's file icons in the Git log's Files tab (#650)", async () => {
        const iconTheme = fakeIconTheme();
        const { provider, posted, receiveMessage } = await resolveCardGraph();
        try {
            await expectNewIconsAfterThemeChange(receiveMessage, () => posted, iconTheme);
        } finally {
            provider.dispose();
            iconTheme.restore();
        }
    });

    it("shows the new icon theme's file icons in the IntelliGit tab's Files tab (#650)", async () => {
        const iconTheme = fakeIconTheme();
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const { provider, panel, posted } = openUndockedTab(gitOps);
        try {
            provider.setBranches(await gitOps.getBranches());
            await expectNewIconsAfterThemeChange(
                (message) =>
                    panel.receiveMessage({
                        ...(message as object),
                        repositoryRoot: workspace.root,
                    }),
                posted,
                iconTheme,
            );
        } finally {
            provider.dispose();
            iconTheme.restore();
        }
    });

    it("stops a comparison's Git reads when the docked view closes, without an error", async () => {
        const { provider, gitOps, receiveMessage, dispose } = await resolveCardGraph();
        const showErrorMessage = vi
            .spyOn(vscodeRuntime.window, "showErrorMessage")
            .mockResolvedValue(undefined);
        try {
            const { signals, search } = await holdComparisonReads(gitOps, receiveMessage);
            dispose();
            expect(signals.listing?.aborted).toBe(true);
            expect(signals.page?.aborted).toBe(true);
            await search;
            expect(showErrorMessage).not.toHaveBeenCalled();
        } finally {
            showErrorMessage.mockRestore();
            provider.dispose();
        }
    });

    it("stops a comparison's Git reads when the IntelliGit tab closes, without an error", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const { provider, panel } = openUndockedTab(gitOps);
        const showErrorMessage = vi
            .spyOn(vscodeRuntime.window, "showErrorMessage")
            .mockResolvedValue(undefined);
        try {
            provider.setBranches(await gitOps.getBranches());
            const { signals, search } = await holdComparisonReads(
                gitOps,
                (message) => panel.receiveMessage(message),
                workspace.root,
            );
            panel.dispose();
            expect(signals.listing?.aborted).toBe(true);
            expect(signals.page?.aborted).toBe(true);
            await search;
            expect(showErrorMessage).not.toHaveBeenCalled();
        } finally {
            showErrorMessage.mockRestore();
            provider.dispose();
        }
    });

    it("the docked graph adds no commits while a first page loads (#565)", async () => {
        const { provider, gitOps, posted, receiveMessage } = await resolveCardGraph();
        try {
            await loadMoreDuringFirstPage(gitOps, receiveMessage, () => posted);
        } finally {
            provider.dispose();
        }
    });

    it("the IntelliGit tab adds no commits while a first page loads (#565)", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const { provider, panel, posted } = openUndockedTab(gitOps);
        try {
            await panel.receiveMessage({ type: "filterText", text: "" });
            await loadMoreDuringFirstPage(
                gitOps,
                (message) => panel.receiveMessage(message),
                posted,
            );
        } finally {
            provider.dispose();
        }
    });

    it("reports a log read that throws without leaving an unhandled rejection", async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on("unhandledRejection", onUnhandled);
        const showErrorMessage = vi
            .spyOn(vscodeRuntime.window, "showErrorMessage")
            .mockResolvedValue(undefined);
        // Both page reads throw synchronously, as a Git facade without them would: the first
        // read's rejection must still reach the provider's error handling.
        const brokenGitOps = {
            getLog: () => {
                throw new TypeError("getLog is not available");
            },
            getUnpushedCommitHashes: () => {
                throw new TypeError("getUnpushedCommitHashes is not available");
            },
        } as unknown as GitOps;
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            brokenGitOps,
            new CredentialStore(createInertSecretStorage()),
            buildProviderOptions("card"),
        );
        const { webviewView, posted, receiveMessage } =
            createInspectableFakeCommitGraphWebviewView();
        try {
            provider.resolveWebviewView(webviewView, INERT_CONTEXT, INERT_TOKEN);
            await receiveMessage({ type: "ready" });
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(posted).toContainEqual(expect.objectContaining({ type: "loadError" }));
            expect(unhandled).toEqual([]);
        } finally {
            process.off("unhandledRejection", onUnhandled);
            showErrorMessage.mockRestore();
            provider.dispose();
        }
    });

    it("refuses a branch the branch list does not have, without leaving the current view", async () => {
        const { provider, posted, receiveMessage } = await resolveCardGraph();
        const showErrorMessage = vi
            .spyOn(vscodeRuntime.window, "showErrorMessage")
            .mockResolvedValue(undefined);
        try {
            await receiveMessage({
                type: "compareWithCurrent",
                branchName: "gone",
                isRemote: false,
            });
            expect(showErrorMessage).toHaveBeenCalledTimes(1);
            expect(posted.at(-1)).toMatchObject({
                type: "error",
                message: expect.stringContaining("not in the branch list"),
            });
            expect(compareMessages(posted)).toEqual([]);
        } finally {
            showErrorMessage.mockRestore();
            provider.dispose();
        }
    });
});

describe("CommitGraphViewProvider log filters", () => {
    /** The hashes `git log` itself lists for these arguments over the seeded repository. */
    function gitLogHashes(args: string[]): string[] {
        return execFileSync("git", ["log", "--format=%H", ...args], {
            cwd: workspace.root,
            env: { ...process.env, ...toGitEnvironment(workspace.env) },
            encoding: "utf8",
        })
            .split("\n")
            .filter(Boolean);
    }

    function filterMessages(posted: readonly unknown[]): Record<string, unknown>[] {
        return posted.filter(
            (message): message is Record<string, unknown> =>
                isRecord(message) && message.type === "logFilters",
        );
    }

    const none = { authors: [], me: false, date: null, paths: [] };

    /** `root`, when given, is the repository the host names as active, as repositoryMode.ts does. */
    async function resolveCardGraph(root?: { current: string }) {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            {
                ...buildProviderOptions("card"),
                ...(root && { relayRepoKey: () => root.current }),
            },
        );
        const view = createInspectableFakeCommitGraphWebviewView();
        provider.setBranches(await gitOps.getBranches(), []);
        provider.resolveWebviewView(view.webviewView, INERT_CONTEXT, INERT_TOKEN);
        await view.receiveMessage({ type: "ready" });
        return { provider, gitOps, ...view };
    }

    it("lists only the commits that changed a path, keeps the filter for a reloaded webview and clears it with the repository", async () => {
        const { provider, posted, receiveMessage } = await resolveCardGraph();
        try {
            // A webview learns the filters and their epoch on "ready", even with none set.
            expect(filterMessages(posted)).toEqual([
                { type: "logFilters", filters: none, epoch: 0 },
            ]);
            const filters = { ...none, paths: ["conflict.txt"] };
            await receiveMessage({ type: "setLogFilters", filters, epoch: 0 });
            expect(filterMessages(posted).at(-1)).toEqual({
                type: "logFilters",
                filters,
                epoch: 0,
            });
            const expected = gitLogHashes(["--all", "--", "conflict.txt"]);
            expect(expected.length).toBeGreaterThan(0);
            expect(loadedCommitHashes(posted)).toEqual(expected);

            // A webview that VS Code reloaded learns the filters before its first page.
            const before = posted.length;
            await receiveMessage({ type: "ready" });
            const afterReady = posted.slice(before);
            const filtersAt = afterReady.findIndex(
                (message) => isRecord(message) && message.type === "logFilters",
            );
            const pageAt = afterReady.findIndex(
                (message) => isRecord(message) && message.type === "loadCommits",
            );
            expect(afterReady[filtersAt]).toEqual({ type: "logFilters", filters, epoch: 0 });
            expect(filtersAt).toBeLessThan(pageAt);
            expect(loadedCommitHashes(posted)).toEqual(expected);

            provider.resetFilters();
            expect(filterMessages(posted).at(-1)).toEqual({
                type: "logFilters",
                filters: none,
                epoch: 1,
            });
        } finally {
            provider.dispose();
        }
    });

    it("combines authors and dates with the branch filter", async () => {
        const { provider, posted, receiveMessage } = await resolveCardGraph();
        try {
            await receiveMessage({
                type: "setLogFilters",
                epoch: 0,
                filters: { ...none, authors: ["intelligit FIXTURE"] },
            });
            expect(loadedCommitHashes(posted)).toEqual(gitLogHashes(["--all"]));

            await receiveMessage({
                type: "setLogFilters",
                epoch: 0,
                filters: { ...none, authors: ["someone else"] },
            });
            expect(loadedCommitHashes(posted)).toEqual([]);

            // The fixture's commits are dated in 2000.
            await receiveMessage({
                type: "setLogFilters",
                epoch: 0,
                filters: { ...none, date: { kind: "preset", preset: "last24Hours" } },
            });
            expect(loadedCommitHashes(posted)).toEqual([]);

            await receiveMessage({ type: "filterBranch", branch: FIXTURE_REFS.feature });
            await receiveMessage({
                type: "setLogFilters",
                epoch: 0,
                filters: { ...none, date: { kind: "range", until: Date.UTC(2001, 0, 1) } },
            });
            expect(loadedCommitHashes(posted)).toEqual(
                gitLogHashes([`refs/heads/${FIXTURE_REFS.feature}`]),
            );
        } finally {
            provider.dispose();
        }
    });

    it("refuses a path outside the repository before reading the log", async () => {
        const { provider, posted, receiveMessage, gitOps } = await resolveCardGraph();
        const showErrorMessage = vi
            .spyOn(vscodeRuntime.window, "showErrorMessage")
            .mockResolvedValue(undefined);
        const getLog = vi.spyOn(gitOps, "getLog");
        try {
            await receiveMessage({
                type: "setLogFilters",
                epoch: 0,
                filters: { ...none, paths: ["../x"] },
            });
            expect(getLog).not.toHaveBeenCalled();
            expect(posted.at(-1)).toMatchObject({ type: "error" });
            // The webview showed the refused filter; it is told that none holds.
            expect(filterMessages(posted).at(-1)).toEqual({
                type: "logFilters",
                filters: none,
                epoch: 0,
            });
        } finally {
            showErrorMessage.mockRestore();
            provider.dispose();
        }
    });

    it("refuses a filter request sent before a repository switch, without an error", async () => {
        const root = { current: workspace.root };
        const { provider, posted, receiveMessage, gitOps } = await resolveCardGraph(root);
        const getLog = vi.spyOn(gitOps, "getLog");
        // The picker starts by reading the repository it opens in.
        const getRepositoryRoot = vi.spyOn(gitOps, "getRepositoryRoot");
        try {
            const filters = { ...none, paths: ["conflict.txt"] };
            const inA = { type: "setLogFilters", filters, epoch: 0 };
            await receiveMessage(inA);
            expect(filterMessages(posted).at(-1), "the control: A's rows filter A").toEqual({
                type: "logFilters",
                filters,
                epoch: 0,
            });

            // What repositoryMode.ts does on a switch, before B's first page arrives.
            root.current = "/B";
            provider.resetFilters();
            getLog.mockClear();
            getRepositoryRoot.mockClear();
            const before = posted.length;
            await receiveMessage(inA);
            await receiveMessage({ type: "pickLogPaths", epoch: 0 });
            expect(getLog, "A's filter must not filter B").not.toHaveBeenCalled();
            expect(getRepositoryRoot, "nor open a picker for B").not.toHaveBeenCalled();
            // The refusals post what holds; the recording fails on any error toast.
            const held = { type: "logFilters", filters: none, epoch: 1 };
            expect(posted.slice(before)).toEqual([held, held]);
        } finally {
            provider.dispose();
        }
    });

    const loadErrors = (messages: readonly unknown[]) =>
        messages.filter((message) => isRecord(message) && message.type === "loadError");
    const loadCommitsPosts = (messages: readonly unknown[]) =>
        messages.filter((message) => isRecord(message) && message.type === "loadCommits");

    it("answers a scroll in the IntelliGit tab that comes before any first page", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const args: ConstructorParameters<typeof UndockedViewProvider> = [
            ...buildUndockedProviderConstructorArguments({ repoRoot: workspace.root, gitOps }),
        ];
        args[7] = { ...args[7], nativeCommitInputBridgeFactory: createNoopNativeCommitInputBridge };
        const provider = new UndockedViewProvider(...args);
        resetCreatedWebviewPanelsForTests();
        provider.open();
        const panel = getCreatedWebviewPanels().at(-1)!;
        const post = vi.spyOn(
            provider as unknown as { postToWebview(message: unknown): void },
            "postToWebview",
        );
        const posted = () => post.mock.calls.map(([message]) => message);
        const getLog = vi.spyOn(gitOps, "getLog");
        try {
            await panel.receiveMessage({ type: "loadMore" });
            expect(getLog).not.toHaveBeenCalled();
            expect(loadCommitsPosts(posted()), "the scroll is answered").toEqual([
                {
                    type: "loadCommits",
                    commits: [],
                    hasMore: false,
                    append: true,
                    unpushedHashes: [],
                },
            ]);

            await panel.receiveMessage({ type: "setLogFilters", filters: none, epoch: 0 });
            const loaded = posted().length;
            await panel.receiveMessage({ type: "loadMore" });
            expect(loadCommitsPosts(posted().slice(loaded))).toEqual([
                expect.objectContaining({ type: "loadCommits", append: true }),
            ]);
        } finally {
            getLog.mockRestore();
            provider.dispose();
        }
    });

    it("names the page a failed read was for, in the bottom log", async () => {
        const root = { current: workspace.root };
        const { provider, posted, receiveMessage, gitOps } = await resolveCardGraph(root);
        const getLog = vi.spyOn(gitOps, "getLog");
        const showErrorMessage = vi
            .spyOn(vscodeRuntime.window, "showErrorMessage")
            .mockResolvedValue(undefined);
        try {
            const filters = { ...none, authors: ["intelligit FIXTURE"] };
            await receiveMessage({ type: "setLogFilters", filters, epoch: 0 });
            getLog.mockRejectedValue(new Error("git log failed"));
            await receiveMessage({ type: "loadMore" });
            expect(loadErrors(posted)).toEqual([
                { type: "loadError", message: "git log failed", append: true },
            ]);
            await receiveMessage({ type: "setLogFilters", filters: none, epoch: 0 });
            expect(loadErrors(posted).at(-1)).toEqual({
                type: "loadError",
                message: "git log failed",
                append: false,
            });
        } finally {
            getLog.mockRestore();
            showErrorMessage.mockRestore();
            provider.dispose();
        }
    });

    it("names the page a failed read was for, in the IntelliGit tab", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const args: ConstructorParameters<typeof UndockedViewProvider> = [
            ...buildUndockedProviderConstructorArguments({ repoRoot: workspace.root, gitOps }),
        ];
        args[7] = { ...args[7], nativeCommitInputBridgeFactory: createNoopNativeCommitInputBridge };
        const provider = new UndockedViewProvider(...args);
        resetCreatedWebviewPanelsForTests();
        provider.open();
        const panel = getCreatedWebviewPanels().at(-1)!;
        const post = vi.spyOn(
            provider as unknown as { postToWebview(message: unknown): void },
            "postToWebview",
        );
        const posted = () => post.mock.calls.map(([message]) => message);
        const getLog = vi.spyOn(gitOps, "getLog");
        const showErrorMessage = vi
            .spyOn(vscodeRuntime.window, "showErrorMessage")
            .mockResolvedValue(undefined);
        try {
            const filters = { ...none, authors: ["intelligit FIXTURE"] };
            await panel.receiveMessage({ type: "setLogFilters", filters, epoch: 0 });
            expect(loadedCommitHashes(posted()).length).toBeGreaterThan(0);
            getLog.mockRejectedValue(new Error("git log failed"));
            await panel.receiveMessage({ type: "loadMore" });
            expect(loadErrors(posted())).toEqual([
                { type: "loadError", message: "git log failed", append: true },
            ]);
            await panel.receiveMessage({ type: "setLogFilters", filters: none, epoch: 0 });
            expect(loadErrors(posted()).at(-1)).toEqual({
                type: "loadError",
                message: "git log failed",
                append: false,
            });
        } finally {
            getLog.mockRestore();
            showErrorMessage.mockRestore();
            provider.dispose();
        }
    });

    it("adds no unfiltered page to a filtered list after A -> B -> A", async () => {
        const root = { current: workspace.root };
        const { provider, posted, receiveMessage, gitOps } = await resolveCardGraph(root);
        try {
            const filters = { ...none, authors: ["intelligit FIXTURE"] };
            await receiveMessage({ type: "setLogFilters", filters, epoch: 0 });
            expect(loadedCommitHashes(posted).length).toBeGreaterThan(0);
            // Both switches happen before either repository's first page is read again.
            root.current = "/B";
            provider.resetFilters();
            root.current = workspace.root;
            provider.resetFilters();
            // A's branch read fails, so no first page follows (repositoryMode.ts).
            const failed = posted.length;
            provider.clearCommitsOfOtherRepository();
            // The rows listed with the old filters go, which also ends the wait for more of them.
            expect(loadCommitsPosts(posted.slice(failed)), "stale rows kept").toEqual([
                expect.objectContaining({ commits: [], hasMore: false, append: false }),
            ]);
            const getLog = vi.spyOn(gitOps, "getLog");
            const before = posted.length;
            await receiveMessage({ type: "loadMore" });
            expect(
                getLog,
                "a page read without the filters it was listed with",
            ).not.toHaveBeenCalled();
            expect(loadCommitsPosts(posted.slice(before))).toEqual([]);

            // The next first page lets paging go on.
            // Two switches: the host's epoch is 2.
            await receiveMessage({ type: "setLogFilters", filters: none, epoch: 2 });
            const reloaded = posted.length;
            await receiveMessage({ type: "loadMore" });
            expect(getLog).toHaveBeenCalled();
            expect(loadCommitsPosts(posted.slice(reloaded))).toEqual([
                expect.objectContaining({ type: "loadCommits", append: true }),
            ]);
        } finally {
            provider.dispose();
        }
    });

    it("posts the filters before its first read, which may never finish", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            buildProviderOptions("card"),
        );
        const view = createInspectableFakeCommitGraphWebviewView();
        provider.setBranches(await gitOps.getBranches(), []);
        provider.resolveWebviewView(view.webviewView, INERT_CONTEXT, INERT_TOKEN);
        const getLog = vi.spyOn(gitOps, "getLog").mockReturnValueOnce(new Promise(() => {}));
        try {
            void view.receiveMessage({ type: "ready" });
            await vi.waitFor(() => expect(getLog).toHaveBeenCalled());
            expect(filterMessages(view.posted)).toEqual([
                { type: "logFilters", filters: none, epoch: 0 },
            ]);
            expect(
                view.posted.some((message) => isRecord(message) && message.type === "loadCommits"),
            ).toBe(false);

            const filters = { ...none, paths: ["conflict.txt"] };
            await view.receiveMessage({ type: "setLogFilters", filters, epoch: 0 });
            expect(filterMessages(view.posted).at(-1)).toEqual({
                type: "logFilters",
                filters,
                epoch: 0,
            });
            expect(loadedCommitHashes(view.posted)).toEqual(
                gitLogHashes(["--all", "--", "conflict.txt"]),
            );
        } finally {
            provider.dispose();
        }
    });

    it("tells a reloaded webview the filters it holds even when the first read fails", async () => {
        const { provider, posted, receiveMessage, gitOps } = await resolveCardGraph();
        const showErrorMessage = vi
            .spyOn(vscodeRuntime.window, "showErrorMessage")
            .mockResolvedValue(undefined);
        try {
            const filters = { ...none, paths: ["conflict.txt"] };
            await receiveMessage({ type: "setLogFilters", filters, epoch: 0 });
            vi.spyOn(gitOps, "getLog").mockRejectedValueOnce(new Error("index.lock busy"));
            const before = posted.length;
            await receiveMessage({ type: "ready" }).catch(() => undefined);
            const afterReady = posted.slice(before);
            expect(filterMessages(afterReady)).toEqual([{ type: "logFilters", filters, epoch: 0 }]);
            expect(
                afterReady.some((message) => isRecord(message) && message.type === "loadCommits"),
            ).toBe(false);
        } finally {
            showErrorMessage.mockRestore();
            provider.dispose();
        }
    });

    it("filters the IntelliGit tab's log too", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const args: ConstructorParameters<typeof UndockedViewProvider> = [
            ...buildUndockedProviderConstructorArguments({ repoRoot: workspace.root, gitOps }),
        ];
        args[7] = { ...args[7], nativeCommitInputBridgeFactory: createNoopNativeCommitInputBridge };
        const provider = new UndockedViewProvider(...args);
        resetCreatedWebviewPanelsForTests();
        provider.open();
        const panel = getCreatedWebviewPanels().at(-1)!;
        const post = vi.spyOn(
            provider as unknown as { postToWebview(message: unknown): void },
            "postToWebview",
        );
        const posted = () => post.mock.calls.map(([message]) => message);
        try {
            const filters = { ...none, paths: ["conflict.txt"] };
            await panel.receiveMessage({ type: "setLogFilters", filters, epoch: 0 });
            expect(filterMessages(posted()).at(-1)).toEqual({
                type: "logFilters",
                filters,
                epoch: 0,
            });
            expect(loadedCommitHashes(posted())).toEqual(
                gitLogHashes(["--all", "--", "conflict.txt"]),
            );
        } finally {
            provider.dispose();
        }
    });
});

describe("CommitGraphViewProvider Compare Versions, parents and line counts", () => {
    async function resolveCardGraph() {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const provider = new CommitGraphViewProvider(
            createFakeExtensionUri(),
            gitOps,
            new CredentialStore(createInertSecretStorage()),
            buildProviderOptions("card"),
        );
        const view = createInspectableFakeCommitGraphWebviewView();
        provider.setBranches(await gitOps.getBranches(), []);
        provider.resolveWebviewView(view.webviewView, INERT_CONTEXT, INERT_TOKEN);
        await view.receiveMessage({ type: "ready" });
        const changes = vi.fn();
        const selected = vi.fn();
        provider.onCommitChangesRequested(changes);
        provider.onCommitSelected(selected);
        return { provider, gitOps, changes, selected, ...view };
    }

    it("hands several selected rows to the shared loader and one row to the plain selection", async () => {
        const { provider, posted, receiveMessage, changes, selected } = await resolveCardGraph();
        try {
            const [newest, older] = loadedCommitHashes(posted);
            await receiveMessage({ type: "selectCommit", hash: older, selection: [newest, older] });
            expect(changes).toHaveBeenCalledWith({
                kind: "selection",
                hash: older,
                hashes: [newest, older],
            });
            expect(selected).not.toHaveBeenCalled();

            await receiveMessage({ type: "selectCommit", hash: newest });
            expect(selected).toHaveBeenCalledWith(newest);

            await receiveMessage({ type: "compareVersions", hash: newest, older, newer: newest });
            expect(changes).toHaveBeenLastCalledWith({
                kind: "versions",
                hash: newest,
                older,
                newer: newest,
            });
            await receiveMessage({ type: "selectCommitParent", hash: newest, parent: 2 });
            expect(changes).toHaveBeenLastCalledWith({ kind: "parent", hash: newest, parent: 2 });
        } finally {
            provider.dispose();
        }
    });

    it("refuses Compare Versions from another repository's rows or with an unsafe revision", async () => {
        const { provider, posted, receiveMessage, changes } = await resolveCardGraph();
        const showErrorMessage = vi
            .spyOn(vscodeRuntime.window, "showErrorMessage")
            .mockResolvedValue(undefined);
        try {
            const [newest, older] = loadedCommitHashes(posted);
            await receiveMessage({
                type: "compareVersions",
                repositoryRoot: "/elsewhere",
                hash: newest,
                older,
                newer: newest,
            });
            await receiveMessage({
                type: "compareVersions",
                hash: newest,
                older: "--output=/tmp/x",
                newer: newest,
            });
            expect(changes).not.toHaveBeenCalled();
            expect(showErrorMessage).toHaveBeenCalledTimes(2);
        } finally {
            showErrorMessage.mockRestore();
            provider.dispose();
        }
    });

    it("answers a line-count request with Git's counts for the listed files", async () => {
        const { provider, posted, receiveMessage } = await resolveCardGraph();
        try {
            const hashes = loadedCommitHashes(posted);
            const from = hashes[hashes.length - 1];
            const to = hashes[0];
            const files = execFileSync("git", ["diff-tree", "-r", "--name-only", "-z", from, to], {
                cwd: workspace.root,
                env: { ...process.env, ...toGitEnvironment(workspace.env) },
                encoding: "utf8",
            })
                .split("\0")
                .filter(Boolean)
                .slice(0, 3);
            expect(files.length).toBeGreaterThan(0);
            await receiveMessage({
                type: "requestCommitFileStats",
                from,
                to,
                files: files.map((file) => ({ path: file })),
            });
            const reply = posted.filter(
                (message) => isRecord(message) && message.type === "commitFileStats",
            );
            expect(reply).toHaveLength(1);
            expect(reply[0]).toMatchObject({ type: "commitFileStats", from, to });
            const counted = (reply[0] as { files: Array<{ path: string; statsState: string }> })
                .files;
            expect(counted.map((file) => file.path)).toEqual(files);
            expect(counted.every((file) => file.statsState === "ready")).toBe(true);
        } finally {
            provider.dispose();
        }
    });
});
