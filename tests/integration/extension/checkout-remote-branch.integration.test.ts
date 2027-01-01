import { execFileSync } from "node:child_process";
import fs, {
    existsSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";
import { withWindowsHeadroom } from "../../setup/platformTimeouts";
import type { Branch } from "../../../src/types";

/**
 * For every wait on Git or on fresh rows: a repository keeps its write lock for seconds after it
 * is opened when the machine is busy. A test waits several times, so it gets longer than that.
 */
const LONGEST_WAIT_MS = 30_000;
const TEST_TIMEOUT_MS = withWindowsHeadroom(4 * LONGEST_WAIT_MS);
vi.setConfig({ testTimeout: TEST_TIMEOUT_MS });

const host = vi.hoisted(() => ({
    commands: new Map<string, (...args: unknown[]) => unknown>(),
    folders: [] as { uri: unknown; name: string; index: number }[],
    posted: [] as (Record<string, unknown> & { type: string })[],
    receive: undefined as ((message: unknown) => unknown) | undefined,
    notices: [] as string[],
    /** Answers every question: the first button or choice, and a new name for each text. */
    agree: false,
    /** Happens once, while the next such question is open. */
    meanwhile: undefined as (() => void) | undefined,
    /** Answers a notice that is not modal; without it, such a notice is closed. */
    reply: undefined as ((message: string, buttons: string[]) => Promise<string>) | undefined,
    /** Folder of the running test's repositories. */
    scratch: "",
    /** VS Code's own commands, and the clipboard, as `name argument`. */
    ran: [] as string[],
    closeTab: undefined as (() => unknown) | undefined,
    changeFolders: undefined as (() => unknown) | undefined,
    openEditor: undefined as ((editor: unknown) => unknown) | undefined,
    changeTheme: undefined as (() => void) | undefined,
    views: new Map<string, { resolveWebviewView(...args: unknown[]): unknown }>(),
    trees: new Map<
        string,
        {
            rows(): { command: { arguments: unknown[] } }[];
            description?: string;
            badge?: { value: number };
        }
    >(),
    contexts: new Map<string, unknown>(),
}));

vi.mock("vscode", () => {
    const disposable = () => ({ dispose: () => undefined });
    const fill = (known: Record<string, unknown>) =>
        new Proxy(known, {
            get: (target, name: string) => {
                if (name in target) return target[name];
                if (/^(on|register)/.test(name)) return disposable;
                if (/^create/.test(name))
                    return () =>
                        new Proxy({} as Record<string, unknown>, {
                            get: (made, key: string) => (key in made ? made[key] : disposable),
                            set: (made, key: string, value) => ((made[key] = value), true),
                        });
                return undefined;
            },
        });
    class EventEmitter {
        private readonly listeners = new Set<(value: unknown) => unknown>();
        readonly event = (listener: (value: unknown) => unknown) => {
            this.listeners.add(listener);
            return { dispose: () => this.listeners.delete(listener) };
        };
        fire(value: unknown): void {
            for (const listener of [...this.listeners]) listener(value);
        }
        dispose(): void {
            this.listeners.clear();
        }
    }
    const uri = (fsPath: string, scheme = "file"): Record<string, unknown> => ({
        scheme,
        fsPath,
        path: fsPath,
        with: () => uri(fsPath, scheme),
        toString: () => `${scheme}://${fsPath}`,
    });
    const notice =
        (level: string) =>
        async (message: string, ...rest: (string | { modal?: boolean; detail?: string })[]) => {
            const buttons = rest.filter((item) => typeof item === "string");
            const options = rest.find((item) => typeof item === "object");
            const modal = options?.modal;
            const text = [message, options?.detail].filter(Boolean).join("\n");
            host.notices.push(`${modal ? "question" : level}: ${text}`);
            if (modal) {
                const happen = host.meanwhile;
                host.meanwhile = undefined;
                happen?.();
                return host.agree ? buttons[0] : undefined;
            }
            return buttons.length > 0 ? host.reply?.(message, buttons) : undefined;
        };
    const settings = new Map<string, unknown>();
    const theme = new EventEmitter();
    host.changeTheme = () => theme.fire({ kind: 1 });
    const panel = () => {
        const disposed = new EventEmitter();
        const received = new EventEmitter();
        host.receive = (message) => received.fire(message);
        host.closeTab = () => disposed.fire(undefined);
        return {
            title: "",
            visible: true,
            active: true,
            webview: {
                html: "",
                options: {},
                cspSource: "",
                asWebviewUri: (value: unknown) => value,
                onDidReceiveMessage: received.event,
                postMessage: async (message: never) => (host.posted.push(message), true),
            },
            reveal: () => undefined,
            onDidDispose: disposed.event,
            onDidChangeViewState: disposable,
            dispose: () => disposed.fire(undefined),
        };
    };
    return {
        window: fill({
            state: { focused: true },
            activeColorTheme: { kind: 2 },
            visibleTextEditors: [],
            tabGroups: fill({ all: [], close: async () => true }),
            createWebviewPanel: panel,
            onDidChangeActiveColorTheme: theme.event,
            showErrorMessage: notice("error"),
            showWarningMessage: notice("warning"),
            showInformationMessage: notice("info"),
            // Undocking asks where to: the first answer is a tab.
            showQuickPick: async (items: unknown[], options?: { placeHolder?: string }) => {
                host.notices.push(`pick: ${options?.placeHolder}`);
                return items[0];
            },
            showInputBox: async (options?: { prompt?: string; value?: string }) => {
                host.notices.push(`input: ${options?.prompt}`);
                return host.agree ? `${options?.value || "made"}-new` : undefined;
            },
            showOpenDialog: async (options?: { title?: string }) => {
                host.notices.push(`folder: ${options?.title}`);
                return host.agree ? [uri(mkdtempSync(path.join(host.scratch, "new-")))] : undefined;
            },
            showSaveDialog: async () => void host.notices.push("save"),
            withProgress: async (_options: unknown, task: (...args: unknown[]) => unknown) =>
                task(
                    { report: () => undefined },
                    { isCancellationRequested: false, onCancellationRequested: disposable },
                ),
            onDidChangeActiveTextEditor: (listener: never) => {
                host.openEditor = listener;
                return disposable();
            },
            createTreeView: (
                id: string,
                options: { treeDataProvider: { getChildren(): never } },
            ) => {
                const view = {
                    ...disposable(),
                    rows: () => options.treeDataProvider.getChildren(),
                };
                host.trees.set(id, view);
                return view;
            },
            registerWebviewViewProvider: (id: string, provider: never) => {
                host.views.set(id, provider);
                return disposable();
            },
        }),
        workspace: fill({
            get workspaceFolders() {
                return host.folders;
            },
            onDidChangeWorkspaceFolders: (listener: never) => {
                host.changeFolders = listener;
                return disposable();
            },
            textDocuments: [],
            notebookDocuments: [],
            fs: {},
            getConfiguration: (section = "") => ({
                get: (key: string, fallback?: unknown) =>
                    settings.has(`${section}.${key}`)
                        ? settings.get(`${section}.${key}`)
                        : fallback,
                update: async (key: string, value: unknown) =>
                    void settings.set(`${section}.${key}`, value),
                inspect: () => undefined,
                has: () => false,
            }),
        }),
        commands: {
            registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
                host.commands.set(id, handler);
                return disposable();
            },
            executeCommand: async (id: string, ...args: unknown[]) => {
                if (!host.commands.has(id)) host.ran.push(`${id} ${args[0]}`);
                if (id === "setContext") host.contexts.set(String(args[0]), args[1]);
                return host.commands.get(id)?.(...args);
            },
        },
        languages: fill({}),
        env: fill({
            language: "en",
            appName: "test",
            clipboard: { writeText: async (text: string) => void host.ran.push(`copy ${text}`) },
        }),
        extensions: fill({ all: [], getExtension: () => undefined }),
        authentication: fill({ getSession: async () => undefined }),
        l10n: {
            t: (message: string, values: Record<string, unknown> = {}) =>
                message.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? `{${key}}`)),
        },
        Uri: {
            // Like the real one, this writes a Windows drive letter small.
            file: (value: string) => uri(value.replace(/^[A-Z]:/, (drive) => drive.toLowerCase())),
            parse: (value: string) => uri(value, value.split(":")[0]),
            from: ({ scheme, path: value }: { scheme: string; path: string }) => uri(value, scheme),
            joinPath: (base: { fsPath: string }, ...parts: string[]) =>
                uri([base.fsPath, ...parts].join("/")),
        },
        EventEmitter,
        Disposable: class {
            constructor(readonly dispose: () => void) {}
        },
        RelativePattern: class {},
        ThemeIcon: class {},
        ThemeColor: class {},
        TreeItem: class {},
        MarkdownString: class {},
        Range: class {},
        TabInputCustom: class {},
        TabInputTextDiff: class {},
        TabInputWebview: class {},
        CancellationTokenSource: class {},
        ViewColumn: { Active: -1, One: 1 },
        ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
        DecorationRangeBehavior: { ClosedClosed: 1 },
        DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
        ExtensionKind: { UI: 1, Workspace: 2 },
        ExtensionMode: { Production: 1, Development: 2, Test: 3 },
        FileType: { Directory: 2, SymbolicLink: 64 },
        ProgressLocation: { Notification: 15 },
        StatusBarAlignment: { Left: 1 },
        TreeItemCollapsibleState: { None: 0 },
        EndOfLine: { CRLF: 2 },
    };
});

import { SELECTED_REPOSITORY_KEY } from "../../../src/activation/common";
import { CommitMessageGenerationCoordinator } from "../../../src/ai/commitMessageGenerationCoordinator";
import { activate } from "../../../src/extension";
import { GitExecutor } from "../../../src/git/executor";
import { GitOps } from "../../../src/git/operations";
import { WorktreeService } from "../../../src/services/worktreeService";
import { RepositoryMutationGate } from "../../../src/git/repositoryMutationGate";
import { publishRepositoryWorkingTreeChange } from "../../../src/services/repositoryChangeEvents";
import { HeadCiStatus } from "../../../src/services/commitChecks/headStatus";
import { ShelfService } from "../../../src/services/shelfService";
import { areSameRepositoryRoot } from "../../../src/utils/repositoryRoot";
import { CommitGraphViewProvider } from "../../../src/views/CommitGraphViewProvider";
import { CommitInfoViewProvider } from "../../../src/views/CommitInfoViewProvider";
import { CommitPanelViewProvider } from "../../../src/views/CommitPanelViewProvider";
import { MergeConflictsTreeProvider } from "../../../src/views/MergeConflictsTreeProvider";
import { RefreshService } from "../../../src/views/RefreshService";
import { IconThemeService } from "../../../src/views/shared/IconThemeService";
import {
    BRANCH_ACTION_VALUES,
    COMMIT_ACTION_VALUES,
} from "../../../src/webviews/protocol/commitGraphTypes";

const BRANCH = "game-store-epic-13-real-time-inventory";
const scratch: string[] = [];
const subscriptions: { dispose(): unknown }[] = [];

function git(cwd: string, ...args: string[]): string {
    return execFileSync(
        "git",
        [
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@example.com",
            "-c",
            "commit.gpgsign=false",
            ...args,
        ],
        { cwd, encoding: "utf8", stdio: "pipe" },
    ).trimEnd();
}

/** A bare origin with `branches`, the user's clone of it and a colleague's clone. */
function repositories(...branches: string[]): { mine: string; theirs: string } {
    const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ig-480-")));
    scratch.push(base);
    host.scratch = base;
    git(base, "init", "-q", "--bare", "-b", "main", "origin.git");
    // The extension's own commits need a name too, and a CI machine has none.
    const clone = ["clone", "-q", "-c", "user.name=T", "-c", "user.email=t@example.com"];
    git(base, ...clone, "origin.git", "theirs");
    const theirs = path.join(base, "theirs");
    writeFileSync(path.join(theirs, "file.txt"), "one\n");
    git(theirs, "checkout", "-q", "-B", "main");
    git(theirs, "add", ".");
    git(theirs, "commit", "-qm", "first");
    git(theirs, "push", "-q", "-u", "origin", "main");
    for (const branch of branches) pushBranch(theirs, branch);
    git(base, ...clone, "origin.git", "mine");
    return { theirs, mine: path.join(base, "mine") };
}

function pushBranch(theirs: string, branch: string): void {
    git(theirs, "checkout", "-q", "-b", branch, "main");
    writeFileSync(path.join(theirs, "file.txt"), `${branch}\n`);
    git(theirs, "commit", "-qam", branch);
    git(theirs, "push", "-q", "origin", branch);
}

/** VS Code's storage waits for this before it keeps the selected repository. */
let beforeSelectionIsSaved: (() => Promise<void>) | undefined;

/** Starts the real extension on `folders`, with the first one as the active repository. */
async function start(...folders: string[]): Promise<void> {
    const memento = (...entries: [string, unknown][]) => {
        const values = new Map(entries);
        return {
            get: (key: string, fallback?: unknown) =>
                values.has(key) ? values.get(key) : fallback,
            update: async (key: string, value: unknown) => {
                if (key === SELECTED_REPOSITORY_KEY) await beforeSelectionIsSaved?.();
                values.set(key, value);
            },
            keys: () => [...values.keys()],
            setKeysForSync: () => undefined,
        };
    };
    const vscode = await import("vscode");
    host.folders = folders.map((folder, index) => ({
        uri: vscode.Uri.file(folder),
        name: path.basename(folder),
        index,
    }));
    const storage = mkdtempSync(path.join(tmpdir(), "ig-480-store-"));
    scratch.push(storage);
    const opened = folders.filter((folder) => existsSync(path.join(folder, ".git"))).length;
    const opening = [
        vi.spyOn(ShelfService.prototype, "resumePendingRecovery"),
        vi.spyOn(ShelfService.prototype, "cleanUpExpiredGhosts"),
    ];
    await activate({
        subscriptions,
        extensionUri: vscode.Uri.file(process.cwd()),
        extensionPath: process.cwd(),
        extension: { id: "x", extensionKind: 2, packageJSON: { version: "0.0.0" } },
        extensionMode: 1,
        globalStorageUri: vscode.Uri.file(storage),
        storageUri: vscode.Uri.file(storage),
        logUri: vscode.Uri.file(storage),
        globalState: memento(),
        workspaceState: memento([SELECTED_REPOSITORY_KEY, folders[0]]),
        secrets: { get: async () => undefined, onDidChange: () => ({ dispose: () => undefined }) },
        asAbsolutePath: (value: string) => path.join(process.cwd(), value),
    } as never);
    // They lock each repository; a click during that time may only be told to try again.
    await vi.waitFor(
        () => {
            for (const { mock } of opening)
                expect(
                    mock.settledResults.filter(({ type }) => type === "fulfilled"),
                    "a repository is still being opened",
                ).toHaveLength(opened);
        },
        { timeout: LONGEST_WAIT_MS },
    );
}

/** Opens the undocked tab of the running extension. */
async function openTab(): Promise<void> {
    await host.commands.get("intelligit.openUndocked")?.();
    await vi.waitFor(() => expect(shown()).not.toEqual([]), { timeout: LONGEST_WAIT_MS });
}

/** Every branch list the tab was sent, oldest first. */
function shownLists(): string[][] {
    return host.posted
        .filter((message) => message.type === "setBranches")
        .map((message) => (message.branches as { name: string }[]).map((branch) => branch.name));
}

/** Branch names the tab shows now. */
function shown(): string[] {
    return shownLists().at(-1) ?? [];
}

async function untilShown(name: string): Promise<void> {
    await vi.waitFor(() => expect(shown()).toContain(name), { timeout: LONGEST_WAIT_MS });
}

/** The file watcher reports the same change; saying it here keeps the tests off its timing. */
function refsChanged(repoRoot: string): void {
    publishRepositoryWorkingTreeChange({ repoRoot, source: "git-refs" });
}

/** Sends a click from the tab and returns what the user is told first, or "nothing". */
async function click(message: Record<string, unknown>): Promise<string> {
    host.notices.length = 0;
    await host.receive?.(message);
    await vi
        .waitFor(() => expect(host.notices).not.toEqual([]), { timeout: LONGEST_WAIT_MS })
        .catch(() => undefined);
    return host.notices[0] ?? "nothing";
}

function checkout(branchName: string, repositoryRoot: string): Promise<string> {
    return click({
        type: "branchAction",
        action: "checkout",
        branchName,
        isRemote: branchName.startsWith("origin/"),
        repositoryRoot,
    });
}

const readBranches = GitOps.prototype.getBranches;
const readLog = GitOps.prototype.getLog;
const refreshPanels = RefreshService.prototype.refreshCommitPanels;

/**
 * Holds the next branch read of `repoRoot` after Git answered it, so its answer is older than
 * anything read before `release`. Git is asked only after `start`, as when all its process slots
 * are busy. With `all` later reads wait as well, so none of them can hide a wrong answer. With
 * `error` the held read ends with it.
 */
function holdNextBranchRead(
    repoRoot: string,
    {
        start = Promise.resolve(),
        all = false,
        error: failure,
    }: { start?: Promise<void>; all?: boolean; error?: Error } = {},
): { held: Promise<void>; release: () => void } {
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    let caught = (): void => undefined;
    let tooLate: NodeJS.Timeout | undefined;
    const held = new Promise<void>((resolve, reject) => {
        caught = resolve;
        const error = new Error(`No branch read of ${repoRoot} was caught`);
        tooLate = setTimeout(() => reject(error), LONGEST_WAIT_MS);
    });
    // Whoever awaits `held` gets the error; a test that failed before that needs no second one.
    held.catch(() => undefined);
    let waiting = true;
    let earlier = Promise.resolve(false);
    vi.spyOn(GitOps.prototype, "getBranches").mockImplementation(async function (this: GitOps) {
        const root = waiting ? this.getRepositoryRoot() : "";
        // In the order of the calls: a later read whose root is known sooner must not be taken.
        const mine = await (earlier = earlier.then(async () => {
            // Git prints `C:/...` on Windows, where Node says `C:\...`.
            const caughtIt = areSameRepositoryRoot(await root, repoRoot) && waiting;
            if (caughtIt) waiting = all;
            return caughtIt;
        }));
        if (mine) {
            clearTimeout(tooLate);
            await start;
        }
        const branches = await readBranches.call(this);
        if (mine) {
            caught();
            await released;
            if (failure) throw failure;
        }
        return branches;
    });
    return { held, release };
}

/** Holds the answer to the next worktree read, of one service or of any, until `release`. */
function holdNextWorktreeRead(service: WorktreeService = WorktreeService.prototype): {
    held: Promise<void>;
    release: () => void;
} {
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    const read = service.refresh;
    const held = new Promise<void>((caught) => {
        vi.spyOn(service, "refresh").mockImplementationOnce(async function (this: WorktreeService) {
            const worktrees = await read.call(this);
            caught();
            await released;
            return worktrees;
        });
    });
    return { held, release };
}

/** Time for a released or refused refresh to reach the tab, had it been going to. */
function settle(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 1_000));
}

const MISSING = "The selected branch is no longer available. Refresh the repository and try again.";

// `GitOps` takes VS Code from here for its warnings; without it they reach no user.
beforeAll(async () => {
    const vscode = await import("vscode");
    vi.stubGlobal("require", (id: string) => {
        if (id === "vscode") return vscode;
        throw new Error(`${id} is not there`);
    });
});

afterEach(async () => {
    vi.restoreAllMocks();
    for (const subscription of subscriptions.splice(0)) await subscription.dispose();
    host.commands.clear();
    host.views.clear();
    host.trees.clear();
    host.contexts.clear();
    host.posted.length = 0;
    host.notices.length = 0;
});

// Not after each test: its extension may still read them and would tell the next test of errors.
// On a busy machine, removing all of them takes longer than a hook normally gets.
afterAll(() => removeScratchDirectories(...scratch), TEST_TIMEOUT_MS);

describe("Checkout on a remote branch in the undocked tab (#480)", () => {
    it("checks out a branch that was there when the tab opened", async () => {
        const { mine } = repositories(BRANCH);
        await start(mine);
        await openTab();

        expect(await checkout(`origin/${BRANCH}`, mine)).toContain(`Checked out ${BRANCH}`);
        expect(git(mine, "branch", "--show-current")).toBe(BRANCH);
        expect(git(mine, "rev-parse", "--abbrev-ref", "@{u}")).toBe(`origin/${BRANCH}`);
    });

    it.each([
        ["a fetch in a terminal", async (mine: string) => void git(mine, "fetch", "-q")],
        [
            "the tab's Fetch button",
            async (mine: string) => host.receive?.({ type: "fetch", repositoryRoot: mine }),
        ],
        [
            "a fetch in a terminal and the tab's Refresh button",
            async (mine: string) => {
                git(mine, "fetch", "-q");
                refsChanged(mine);
                await untilShown(`origin/${BRANCH}`);
                await host.receive?.({ type: "refresh", repositoryRoot: mine });
            },
        ],
    ])("checks out a branch that came with %s while the tab was open", async (_name, fetch) => {
        const { mine, theirs } = repositories();
        await start(mine);
        await openTab();
        pushBranch(theirs, BRANCH);
        await fetch(mine);
        refsChanged(mine);
        await untilShown(`origin/${BRANCH}`);

        expect(await checkout(`origin/${BRANCH}`, mine)).toContain(`Checked out ${BRANCH}`);
        expect(git(mine, "branch", "--show-current")).toBe(BRANCH);
        expect(git(mine, "rev-parse", "--abbrev-ref", "@{u}")).toBe(`origin/${BRANCH}`);
    });

    it("checks out a local branch made in a terminal while the tab was open", async () => {
        const { mine } = repositories();
        await start(mine);
        await openTab();
        git(mine, "branch", "made-later");
        refsChanged(mine);
        await untilShown("made-later");

        expect(await checkout("made-later", mine)).toContain("Checked out made-later");
        expect(git(mine, "branch", "--show-current")).toBe("made-later");
    });

    it("says why, for every branch action, when the branch is not in the repository", async () => {
        const { mine } = repositories();
        await start(mine);
        await openTab();
        const refs = git(mine, "for-each-ref");

        for (const action of BRANCH_ACTION_VALUES) {
            const told = await click({
                type: "branchAction",
                action,
                branchName: "origin/not-here",
                isRemote: true,
                repositoryRoot: mine,
            });
            expect(told, action).toBe(`error: Branch action failed: ${MISSING}`);
        }
        expect(git(mine, "for-each-ref")).toBe(refs);
        expect(git(mine, "branch", "--show-current")).toBe("main");
    });

    it("checks out once and says so when Checkout is clicked twice", async () => {
        const { mine } = repositories(BRANCH);
        await start(mine);
        await openTab();

        await Promise.all([checkout(`origin/${BRANCH}`, mine), checkout(`origin/${BRANCH}`, mine)]);
        await settle();

        expect(host.notices.join()).toContain(`Checked out ${BRANCH}`);
        expect(git(mine, "branch", "--show-current")).toBe(BRANCH);
        expect(git(mine, "rev-parse", BRANCH)).toBe(git(mine, "rev-parse", `origin/${BRANCH}`));
    });

    it("switches to an existing local branch without moving it", async () => {
        const { mine } = repositories(BRANCH);
        git(mine, "branch", "--no-track", BRANCH, "main");
        const before = git(mine, "rev-parse", BRANCH);
        await start(mine);
        await openTab();

        expect(await checkout(`origin/${BRANCH}`, mine)).toContain(`Checked out ${BRANCH}`);
        expect(git(mine, "branch", "--show-current")).toBe(BRANCH);
        expect(git(mine, "rev-parse", BRANCH)).toBe(before);
    });

    // #549: the local branch of the same name may follow nothing, or another branch.
    describe.each([
        ["has no upstream", ""],
        ["tracks another branch", "origin/main"],
    ])("when the existing local branch %s (#549)", (_state, upstream) => {
        const UNTRACKED = `${BRANCH} does not track origin/${BRANCH}, so it may hold other commits.`;

        /** A clone whose local branch `BRANCH` sits on main and does not follow `origin/BRANCH`. */
        const untrackedClone = (): string => {
            const { mine } = repositories(BRANCH);
            git(mine, "branch", "--no-track", BRANCH, "main");
            if (upstream) git(mine, "branch", "-q", "-u", upstream, BRANCH);
            return mine;
        };
        const upstreamOf = (repo: string): string =>
            git(repo, "for-each-ref", "--format=%(upstream:short)", `refs/heads/${BRANCH}`);

        it("Checkout says so, and only switches to it", async () => {
            const mine = untrackedClone();
            const before = git(mine, "rev-parse", BRANCH);
            await start(mine);
            await openTab();

            expect(await checkout(`origin/${BRANCH}`, mine)).toContain(
                `Checked out ${BRANCH}. It does not track origin/${BRANCH}, so it may hold other commits.`,
            );
            expect(git(mine, "branch", "--show-current")).toBe(BRANCH);
            expect(git(mine, "rev-parse", BRANCH), "the branch was moved").toBe(before);
            expect(upstreamOf(mine), "the branch's upstream was changed").toBe(upstream);
        });

        it("Checkout and Rebase says so", async () => {
            const mine = untrackedClone();
            await start(mine);
            await openTab();

            expect(
                await click({
                    type: "branchAction",
                    action: "checkoutAndRebase",
                    branchName: `origin/${BRANCH}`,
                    isRemote: true,
                    repositoryRoot: mine,
                    seenCurrentBranch: "main",
                }),
            ).toContain(`Checked out ${BRANCH} and rebased onto main. ${UNTRACKED}`);
            expect(git(mine, "branch", "--show-current")).toBe(BRANCH);
            expect(upstreamOf(mine), "the branch's upstream was changed").toBe(upstream);
        });
    });

    it("says only Checked out when the existing local branch tracks the remote branch (#549)", async () => {
        const { mine } = repositories(BRANCH);
        git(mine, "branch", "-q", "--track", BRANCH, `origin/${BRANCH}`);
        await start(mine);
        await openTab();

        const told = await checkout(`origin/${BRANCH}`, mine);
        expect(told).toMatch(new RegExp(String.raw`Checked out ${BRANCH}$`));
        expect(git(mine, "branch", "--show-current")).toBe(BRANCH);
    });

    it("keeps unsaved work and says why when Git refuses to switch", async () => {
        const { mine } = repositories(BRANCH);
        writeFileSync(path.join(mine, "file.txt"), "my work\n");
        await start(mine);
        await openTab();

        expect(await checkout(`origin/${BRANCH}`, mine)).toMatch(/^error: Checkout failed: /);
        expect(git(mine, "branch", "--show-current")).toBe("main");
        expect(readFileSync(path.join(mine, "file.txt"), "utf8")).toBe("my work\n");

        git(mine, "commit", "-qam", "my work");
        expect(await checkout(`origin/${BRANCH}`, mine)).toContain(`Checked out ${BRANCH}`);
        expect(git(mine, "branch", "--show-current")).toBe(BRANCH);
    });

    it.each(["file.txt", "origin/file.txt"])(
        "keeps unsaved work in file.txt when its branch %s is deleted during the checkout",
        async (branchName) => {
            const { mine } = repositories("file.txt");
            git(mine, "branch", "--no-track", "file.txt", "main");
            // Else Git makes the branch anew from the remote one.
            git(mine, "config", "checkout.guess", "false");
            writeFileSync(path.join(mine, "file.txt"), "my work\n");
            await start(mine);
            await openTab();
            await settle();
            const { held, release } = holdNextBranchRead(mine);
            const told = checkout(branchName, mine);
            await held;
            git(mine, "branch", "-D", "file.txt");
            release();

            expect(await told).toMatch(/^error: Checkout failed: /);
            expect(readFileSync(path.join(mine, "file.txt"), "utf8")).toBe("my work\n");
        },
    );

    it("offers to open a worktree that was added while the tab was open", async () => {
        const { mine } = repositories();
        await start(mine);
        await openTab();
        git(mine, "worktree", "add", "-q", "-b", "side", "../side");
        refsChanged(mine);
        await untilShown("side");
        const side = path.join(path.dirname(mine), "side");
        const open = { type: "worktreeAction", action: "open", repositoryRoot: mine };

        expect(await click({ ...open, path: side })).toBe("pick: Open worktree for side");
        expect(await click({ ...open, path: `${side}-gone` })).toBe(
            "error: The selected worktree is no longer available. Refresh the repository and try again.",
        );
    });

    // #548: a worktree row names its folder. A detached one has no branch, and the tab may show
    // another repository than the active one, so the row's own folder is what opens.
    describe("Open on a worktree row (#548)", () => {
        /** The folders VS Code was asked to open, written alike on every platform. */
        const openedFolders = () =>
            host.ran
                .filter((command) => command.startsWith("vscode.openFolder "))
                .map((command) => folderName(command.slice("vscode.openFolder file://".length)));
        const folderName = (folder: string) => folder.replaceAll("\\", "/").toLowerCase();

        it("opens a detached worktree from the tab", async () => {
            const { mine } = repositories();
            await start(mine);
            await openTab();
            const loose = path.join(path.dirname(mine), "loose");
            git(mine, "worktree", "add", "-q", "--detach", loose);
            refsChanged(mine);
            host.ran.length = 0;
            const open = { type: "worktreeAction", action: "open", repositoryRoot: mine };

            await vi.waitFor(
                async () =>
                    expect(await click({ ...open, path: loose })).toBe(
                        `pick: Open worktree for ${loose}`,
                    ),
                { timeout: LONGEST_WAIT_MS },
            );
            expect(openedFolders()).toEqual([folderName(loose)]);
        });

        it("opens a detached worktree from a docked view", async () => {
            const {
                mine,
                views: [graph],
            } = await viewsOnMine("intelligit.commitGraph");
            onTestFinished(() => {
                host.agree = false;
            });
            const loose = path.join(path.dirname(mine), "loose");
            git(mine, "worktree", "add", "-q", "--detach", loose);
            refsChanged(mine);
            const repositoryRoot = newest(graph, "setBranches")?.repoKey;

            await vi.waitFor(
                async () => {
                    host.notices.length = 0;
                    host.ran.length = 0;
                    await graph.send({
                        type: "worktreeAction",
                        action: "open",
                        repositoryRoot,
                        path: loose,
                    });
                    await vi.waitFor(() =>
                        expect(host.notices).toContain(`pick: Open worktree for ${loose}`),
                    );
                },
                { timeout: LONGEST_WAIT_MS },
            );
            await vi.waitFor(() => expect(openedFolders()).toEqual([folderName(loose)]));
        });

        it("opens the worktree of the repository the tab shows, not of the active one", async () => {
            const { mine, theirs } = twins();
            await start(mine, theirs);
            await openTab();
            await host.receive?.({ type: "selectRepository", repositoryRoot: theirs });
            await vi.waitFor(
                () =>
                    expect(
                        (
                            host.posted.findLast((row) => row.type === "setBranches")?.worktrees as
                                { path: string }[] | undefined
                        )?.map((worktree) => folderName(worktree.path)),
                        "control: the tab shows the second repository's worktrees",
                    ).toContain(folderName(`${theirs}-tree`)),
                { timeout: LONGEST_WAIT_MS },
            );
            host.ran.length = 0;

            expect(
                await click({
                    type: "worktreeAction",
                    action: "open",
                    repositoryRoot: theirs,
                    path: `${theirs}-tree`,
                }),
            ).toBe("pick: Open worktree for treed");
            await vi.waitFor(() =>
                expect(openedFolders(), "the shown repository's worktree must open").toEqual([
                    folderName(`${theirs}-tree`),
                ]),
            );
        });
    });
});

describe("The activity bar count with the undocked tab open (#610)", () => {
    const changedFiles = () => host.trees.get("intelligit.fileCountBadge")?.badge?.value;

    it("counts a collapsed repository's new files once the tab reloads it", async () => {
        const first = repositories();
        const second = repositories();
        writeFileSync(path.join(first.mine, "a.txt"), "a\n");
        await start(first.mine, second.mine);
        await vi.waitFor(
            () => expect(changedFiles(), "the control: A's one file, B clean").toBe(1),
            { timeout: LONGEST_WAIT_MS },
        );
        await openTab();
        await host.receive?.({ type: "selectRepository", repositoryRoot: second.mine });
        await settle();

        writeFileSync(path.join(second.mine, "b.txt"), "b\n");
        writeFileSync(path.join(second.mine, "c.txt"), "c\n");
        await host.commands.get("intelligit.refresh")?.();

        await vi.waitFor(
            () => expect(changedFiles(), "the total counts B's two new files").toBe(3),
            { timeout: LONGEST_WAIT_MS },
        );
    });
});

describe("The undocked tab's branch list (#480)", () => {
    it("stays with the selected repository when another one is fetched", async () => {
        const first = repositories();
        const second = repositories(BRANCH);
        await start(first.mine, second.mine);
        await openTab();
        await host.receive?.({ type: "selectRepository", repositoryRoot: second.mine });
        await untilShown(`origin/${BRANCH}`);
        const before = host.posted.length;
        pushBranch(first.theirs, "only-in-first");
        git(first.mine, "fetch", "-q");
        refsChanged(first.mine);
        await vi.waitFor(() => expect(host.posted.length).toBeGreaterThan(before), {
            timeout: LONGEST_WAIT_MS,
        });
        await settle();

        expect(shown()).toContain(`origin/${BRANCH}`);
        expect(shown()).not.toContain("origin/only-in-first");
    });

    it("ignores a refresh of the repository the user left while it was reading", async () => {
        const first = repositories("only-in-first");
        const second = repositories(BRANCH);
        await start(first.mine, second.mine);
        await openTab();
        const { held, release } = holdNextBranchRead(first.mine);
        refsChanged(first.mine);
        await held;
        await host.receive?.({ type: "selectRepository", repositoryRoot: second.mine });
        await untilShown(`origin/${BRANCH}`);
        release();
        await settle();

        expect(shown()).toContain(`origin/${BRANCH}`);
        expect(shown()).not.toContain("origin/only-in-first");
    });

    it.each([
        ["stays open", false],
        ["is left again", true],
    ])("ignores a refresh that read the repository of an editor that %s", async (_name, back) => {
        const first = repositories();
        const second = repositories(BRANCH);
        await start(first.mine, second.mine);
        await openTab();
        await settle();
        const { Uri } = await import("vscode");
        const edit = async (repoRoot: string): Promise<void> => {
            host.openEditor?.({ document: { uri: Uri.file(path.join(repoRoot, "file.txt")) } });
            await settle();
        };
        let switched = (): void => undefined;
        const { held, release } = holdNextBranchRead(first.mine, {
            start: new Promise((resolve) => (switched = resolve)),
        });
        const refreshed = host.commands.get("intelligit.refresh")?.();
        await settle();
        await edit(second.mine);
        git(first.mine, "branch", "made-later");
        switched();
        await held;
        // The new read of the first repository must not be over, or its answer wins by its age.
        const newer = back ? holdNextBranchRead(first.mine, { all: true }) : undefined;
        if (back) await edit(first.mine);
        await newer?.held;
        const before = shownLists().length;
        release();
        await settle();
        newer?.release();
        await refreshed;
        await settle();

        // The tab's own repository is read again every few seconds, the active one or not (#546).
        await untilShown("made-later");
        for (const list of shownLists().slice(before))
            expect(list).not.toContain(`origin/${BRANCH}`);
    });

    it("keeps the newer list when an older refresh ends after the tab was filled", async () => {
        const { mine } = repositories();
        await start(mine);
        // The start-up reads must be over, or the hold catches one of those.
        await settle();
        const { held, release } = holdNextBranchRead(mine);
        refsChanged(mine);
        await held;
        git(mine, "branch", "newer");
        await openTab();
        await untilShown("newer");
        const before = shownLists().length;
        release();
        await settle();

        // Every list, because the next refresh would hide a step back.
        for (const list of shownLists().slice(before)) expect(list).toContain("newer");
        expect(await checkout("newer", mine)).toContain("Checked out newer");
    });

    it("keeps the newer list when the opening tab's own read ends last", async () => {
        const { mine } = repositories();
        await start(mine);
        await settle();
        const { held, release } = holdNextBranchRead(mine);
        const opened = openTab();
        await held;
        git(mine, "branch", "newer");
        refsChanged(mine);
        await untilShown("newer");
        const before = shownLists().length;
        release();
        await opened;
        await settle();

        for (const list of shownLists().slice(before)) expect(list).toContain("newer");
        expect(shown()).toContain("newer");
    });

    it("ignores a refresh that began before the tab was closed and opened again", async () => {
        const { mine } = repositories();
        git(mine, "branch", "retired");
        await start(mine);
        await openTab();
        await settle();
        const refresh = holdNextBranchRead(mine);
        refsChanged(mine);
        await refresh.held;
        host.closeTab?.();
        host.posted.length = 0;
        git(mine, "branch", "-m", "retired", "renamed");
        const load = holdNextBranchRead(mine);
        const opened = openTab();
        await load.held;
        refresh.release();
        await settle();
        load.release();
        await opened;
        await untilShown("renamed");

        for (const list of shownLists()) expect(list).not.toContain("retired");
    });

    it("ignores a refresh after a checkout that read the repository selected meanwhile", async () => {
        const first = repositories("only-in-first");
        const second = repositories(BRANCH);
        await start(first.mine, second.mine);
        await openTab();
        const select = (repositoryRoot: string) =>
            host.receive?.({ type: "selectRepository", repositoryRoot });
        await select(second.mine);
        await untilShown(`origin/${BRANCH}`);
        await settle();
        const lookup = holdNextBranchRead(second.mine);
        const clicked = checkout(`origin/${BRANCH}`, second.mine);
        await lookup.held;
        let switched = (): void => undefined;
        const refresh = holdNextBranchRead(second.mine, {
            start: new Promise((resolve) => (switched = resolve)),
        });
        lookup.release();
        expect(await clicked).toContain(`Checked out ${BRANCH}`);
        await settle();
        await select(first.mine);
        await untilShown("origin/only-in-first");
        switched();
        await refresh.held;
        const load = holdNextBranchRead(second.mine);
        await select(second.mine);
        await load.held;
        const before = shownLists().length;
        refresh.release();
        await settle();
        load.release();
        await untilShown(`origin/${BRANCH}`);

        for (const list of shownLists().slice(before))
            expect(list).not.toContain("origin/only-in-first");
    });

    it("never shows the list of a repository removed from the workspace", async () => {
        const first = repositories();
        const second = repositories(BRANCH);
        await start(first.mine, second.mine);
        await openTab();
        await settle();
        const refresh = holdNextBranchRead(first.mine);
        refsChanged(first.mine);
        await refresh.held;
        await host.receive?.({ type: "selectRepository", repositoryRoot: second.mine });
        await untilShown(`origin/${BRANCH}`);
        const load = holdNextBranchRead(first.mine);
        host.folders = host.folders.slice(0, 1);
        await host.changeFolders?.();
        await load.held;
        const before = shownLists().length;
        refresh.release();
        await settle();
        load.release();
        await settle();

        for (const list of shownLists().slice(before))
            expect(list).not.toContain(`origin/${BRANCH}`);
        expect(shown()).toEqual(["main", "origin/main"]);
    });

    it("shows the newer list when the load of a selected repository ends last", async () => {
        const first = repositories();
        const second = repositories(BRANCH);
        await start(first.mine, second.mine);
        await openTab();
        await host.receive?.({ type: "selectRepository", repositoryRoot: second.mine });
        await untilShown(`origin/${BRANCH}`);
        const { held, release } = holdNextBranchRead(first.mine);
        const selected = host.receive?.({ type: "selectRepository", repositoryRoot: first.mine });
        await held;
        git(first.mine, "branch", "newer");
        refsChanged(first.mine);
        await untilShown("newer");
        const before = shownLists().length;
        release();
        await selected;
        await settle();

        for (const list of shownLists().slice(before)) expect(list).toContain("newer");
    });
});

describe("The undocked tab's branch list after switching back and forth (#480)", () => {
    it("never shows the other repository's branches", async () => {
        const first = repositories(BRANCH);
        const second = repositories("only-in-second");
        await start(first.mine, second.mine);
        await openTab();
        await settle();
        const refresh = holdNextBranchRead(first.mine);
        refsChanged(first.mine);
        await refresh.held;
        await host.receive?.({ type: "selectRepository", repositoryRoot: second.mine });
        await untilShown("origin/only-in-second");
        const load = holdNextBranchRead(first.mine);
        const selected = host.receive?.({ type: "selectRepository", repositoryRoot: first.mine });
        await load.held;
        const before = shownLists().length;
        refresh.release();
        await settle();
        load.release();
        await selected;
        await untilShown(`origin/${BRANCH}`);

        for (const list of shownLists().slice(before))
            expect(list).not.toContain("origin/only-in-second");
    });
});

describe("The undocked tab's branch list after leaving and coming back (#480)", () => {
    it("ignores a refresh older than the list shown before leaving", async () => {
        const first = repositories();
        const second = repositories(BRANCH);
        git(first.mine, "branch", "retired");
        await start(first.mine, second.mine);
        await openTab();
        await settle();
        const refresh = holdNextBranchRead(first.mine);
        refsChanged(first.mine);
        await refresh.held;
        git(first.mine, "branch", "-m", "retired", "renamed");
        refsChanged(first.mine);
        await untilShown("renamed");
        await host.receive?.({ type: "selectRepository", repositoryRoot: second.mine });
        await untilShown(`origin/${BRANCH}`);
        const load = holdNextBranchRead(first.mine);
        const selected = host.receive?.({ type: "selectRepository", repositoryRoot: first.mine });
        await load.held;
        const before = shownLists().length;
        refresh.release();
        await settle();
        load.release();
        await selected;
        await untilShown("renamed");

        for (const list of shownLists().slice(before)) {
            expect(list).not.toContain("retired");
            expect(list).not.toContain(`origin/${BRANCH}`);
        }
    });
});

describe("Checkout in the docked graph (#480)", () => {
    it("checks out a branch fetched later and says why for one that is not there", async () => {
        const { mine, theirs } = repositories();
        await start(mine);
        let receive: ((message: unknown) => unknown) | undefined;
        const on = () => ({ dispose: () => undefined });
        host.views.get("intelligit.commitGraph")?.resolveWebviewView(
            {
                visible: true,
                onDidDispose: on,
                onDidChangeVisibility: on,
                webview: {
                    asWebviewUri: (uri: unknown) => uri,
                    onDidReceiveMessage: (listener: typeof receive) => {
                        receive = listener;
                        return on();
                    },
                    postMessage: async () => true,
                },
            },
            {},
            {},
        );
        await receive?.({ type: "ready" });
        const send = async (branchName: string): Promise<string> => {
            host.receive = receive;
            return checkout(branchName, mine);
        };
        pushBranch(theirs, BRANCH);
        git(mine, "fetch", "-q");

        expect(await send("origin/not-here")).toBe(`error: Branch action failed: ${MISSING}`);
        expect(await send(`origin/${BRANCH}`)).toContain(`Checked out ${BRANCH}`);
        expect(git(mine, "branch", "--show-current")).toBe(BRANCH);
    });
});

/** Everything in a repository that an action of the graph could change. */
function stateOf(repoRoot: string): Record<string, string> {
    return {
        head: git(repoRoot, "rev-parse", "--symbolic-full-name", "HEAD"),
        refs: git(repoRoot, "for-each-ref", "--format=%(refname) %(objectname) %(upstream)"),
        reflog: git(repoRoot, "reflog", "--format=%H %gs"),
        status: git(repoRoot, "status", "--porcelain"),
        worktrees: git(repoRoot, "worktree", "list", "--porcelain"),
    };
}

/** Opens a docked view; `rows` are the messages it was sent. */
function dock(viewId: string): { rows: Record<string, unknown>[]; send(message: object): unknown } {
    const rows: Record<string, unknown>[] = [];
    let receive: ((message: unknown) => unknown) | undefined;
    const on = () => ({ dispose: () => undefined });
    host.views.get(viewId)?.resolveWebviewView(
        {
            visible: true,
            onDidDispose: on,
            onDidChangeVisibility: on,
            webview: {
                asWebviewUri: (uri: unknown) => uri,
                onDidReceiveMessage: (listener: typeof receive) => {
                    receive = listener;
                    return on();
                },
                postMessage: async (message: never) => (rows.push(message), true),
            },
        },
        {},
        {},
    );
    return { rows, send: (message) => receive?.(message) };
}

/**
 * Two clones of one origin with the same branches and commits, so every action could run in both:
 * `develop` is behind its upstream, `feature` has a commit to push, `treed` has a worktree, and
 * `main` has two commits that were never pushed, the second one built on the lines of the first.
 */
function twins(): { mine: string; theirs: string } {
    const { mine, theirs } = repositories("feature");
    git(theirs, "checkout", "-q", "main");
    const more = (repo: string, name: string): string =>
        git(repo, "commit-tree", "-p", name, "-m", "more", `${name}^{tree}`);
    git(mine, "push", "-q", "origin", "main:refs/heads/develop");
    for (const name of ["second", "third"]) {
        writeFileSync(path.join(mine, "more.txt"), `${name}\n`);
        git(mine, "add", ".");
        git(mine, "commit", "-qm", name);
    }
    git(theirs, "pull", "-q", "--ff-only", mine, "main");
    for (const repo of [mine, theirs]) {
        git(repo, "fetch", "-q");
        git(repo, "branch", "-q", "--track", "develop", "origin/develop");
        git(repo, "branch", "-q", "-f", "feature", more(repo, "origin/feature"));
        git(repo, "branch", "treed", "origin/main");
        git(repo, "worktree", "add", "-q", `${repo}-tree`, "treed");
    }
    git(mine, "push", "-q", "origin", `${more(mine, "develop")}:refs/heads/develop`);
    return { mine, theirs };
}

/** Opens docked views on `mine`, and answers yes to whatever their actions ask. */
async function viewsOnMine(
    ...viewIds: string[]
): Promise<{ mine: string; theirs: string; views: ReturnType<typeof dock>[] }> {
    const { mine, theirs } = twins();
    return { mine, theirs, views: await viewsOnFirst([mine, theirs], viewIds) };
}

/** Like `viewsOnMine`, but for clones that are there already. */
async function viewsOnFirst(
    folders: string[],
    viewIds: string[],
): Promise<ReturnType<typeof dock>[]> {
    await start(...folders);
    const views = viewIds.map((viewId) => dock(viewId));
    for (const view of views) await view.send({ type: "ready" });
    await vi.waitFor(
        () => {
            for (const view of views) {
                expect(JSON.stringify(newest(view, "setBranches"))).toContain("develop");
                expect(JSON.stringify(newest(view, "loadCommits"))).toContain("third");
            }
        },
        { timeout: LONGEST_WAIT_MS },
    );
    host.notices.length = 0;
    host.ran.length = 0;
    host.agree = true;
    return views;
}

/** The last message of this type the view was sent. */
function newest(view: ReturnType<typeof dock>, type: string): Record<string, unknown> | undefined {
    return view.rows.findLast((row) => row.type === type);
}

/** A file of `repo` gets the focus, but its rows do not arrive before `release`. */
async function focusWithoutRows(repo: string): Promise<() => void> {
    const { held, release } = holdNextBranchRead(repo);
    const { Uri } = await import("vscode");
    host.openEditor?.({ document: { uri: Uri.file(path.join(repo, "file.txt")) } });
    await held;
    return release;
}

const REFUSED =
    "The requested repository is no longer available. Select it again before running branch actions.";

/** Branch or commit each action is sent for. */
const TARGETS: Record<string, string> = {
    openWorktree: "treed",
    checkoutAndRebase: "feature",
    rebaseCurrentOnto: "feature",
    mergeIntoCurrent: "feature",
    pushBranch: "feature",
    cherryPick: "origin/feature",
    cherryPickToChangelist: "origin/feature",
    checkoutRevision: "main~1",
    resetCurrentToHere: "main~1",
    squashCommits: "main~1",
    interactiveRebaseFromHere: "main~1",
};

/** Asks for more commits until some come: a refresh that is still running rightly drops them. */
async function loadsMore(view: ReturnType<typeof dock>): Promise<void> {
    const rows = view.rows.length;
    await vi.waitFor(
        async () => {
            await view.send({ type: "loadMore" });
            expect(
                view.rows.slice(rows).some((row) => row.append),
                "no more commits were loaded",
            ).toBe(true);
        },
        { timeout: LONGEST_WAIT_MS },
    );
}

/** Puts files with a merge conflict into the index. */
function conflict(repo: string, ...files: string[]): void {
    const blob = git(repo, "rev-parse", "HEAD:file.txt");
    const stages = files.flatMap((file) =>
        [1, 2, 3].map((stage) => `100644 ${blob} ${stage}\t${file}\n`),
    );
    execFileSync("git", ["update-index", "--index-info"], { cwd: repo, input: stages.join("") });
}

const isPaused = (repo: string): boolean => existsSync(path.join(repo, ".git", "rebase-merge"));

/** Leaves `repo` in a rebase that stopped at a conflict, already solved if `solved`. */
function pauseRebase(repo: string, solved: boolean): void {
    const file = path.join(repo, "clash.txt");
    for (const name of ["left", "right"]) {
        git(repo, "checkout", "-q", "-b", name, "main");
        writeFileSync(file, `${name}\n`);
        git(repo, "add", ".");
        git(repo, "commit", "-qm", name);
    }
    expect(() => git(repo, "rebase", "left"), "control: no conflict").toThrow();
    if (solved) {
        writeFileSync(file, "both\n");
        git(repo, "add", ".");
    }
}

/** Starts a write in `repo` from the view; it keeps its lock on the repository until `release`. */
async function holdWrite(view: ReturnType<typeof dock>, repo: string): Promise<() => void> {
    const started = path.join(host.scratch, "started");
    const go = path.join(host.scratch, "go");
    git(repo, "branch", "extra");
    // Git runs this before it changes a branch, on every platform with its own `sh`.
    const posix = (file: string) => `'${file.replaceAll("\\", "/")}'`;
    const hook = [
        "#!/bin/sh",
        "grep -q refs/heads/extra || exit 0",
        `: > ${posix(started)}`,
        `while [ ! -e ${posix(go)} ]; do sleep 0.1; done`,
    ];
    writeFileSync(
        path.join(repo, ".git", "hooks", "reference-transaction"),
        `${hook.join("\n")}\n`,
        { mode: 0o755 },
    );
    const release = (): void => writeFileSync(go, "");
    // Also after a failed test, or the hook would run on beside the next one.
    onTestFinished(release);
    void view.send(rowClick(view, "branchAction", "deleteBranch", repo, "extra"));
    await vi.waitFor(() => expect(existsSync(started), "the write did not start").toBe(true), {
        timeout: LONGEST_WAIT_MS,
    });
    return release;
}

/** Opens the rebase dialog for the last two commits; returns the answer that drops `dropped`. */
async function dropCommit(
    view: ReturnType<typeof dock>,
    repo: string,
    dropped = "main",
): Promise<object> {
    const droppedHash = git(repo, "rev-parse", dropped);
    void view.send(rowClick(view, "commitAction", "interactiveRebaseFromHere", repo));
    await vi.waitFor(
        () => expect(newest(view, "showRebaseDialog"), "no rebase dialog").toBeDefined(),
        { timeout: LONGEST_WAIT_MS },
    );
    const { requestId, commits } = newest(view, "showRebaseDialog") as {
        requestId: string;
        commits: { hash: string }[];
    };
    return {
        type: "startInteractiveRebase",
        requestId,
        entries: commits.map(({ hash }) => ({
            hash,
            action: hash === droppedHash ? "drop" : "pick",
        })),
    };
}

/** Checks that the extension locked `repo` from now on, and nothing else. */
function onlyLocks(repo: string): () => void {
    const gate = vi.spyOn(RepositoryMutationGate.prototype, "run");
    return () => {
        const locked = gate.mock.calls.flatMap(([root, folder]) => [root, folder]);
        expect([...new Set(locked.map((file) => path.resolve(file)))], "what it locked").toEqual([
            repo,
            path.join(repo, ".git"),
        ]);
    };
}

const subjects = (repo: string): string[] =>
    git(repo, "log", "--format=%s", "main").split("\n").slice(0, 2);

/**
 * The click on a row of `repo`, named after the repository the view's rows came with. A branch
 * menu also sends the current branch it showed, as the webview does.
 */
function rowClick(
    view: ReturnType<typeof dock>,
    type: string,
    action: string,
    repo: string,
    branch = TARGETS[action] ?? "develop",
): object {
    const list = type === "commitAction" ? "loadCommits" : "setBranches";
    // A page of more commits carries no name: it belongs to the list it is added to.
    const rows = view.rows.findLast((row) => row.type === list && !row.append);
    const click = { type, action, repositoryRoot: rows?.repoKey };
    const shown = rows?.branches as Branch[] | undefined;
    const row = shown?.find((item) => item.name === branch);
    if (type === "deleteBranches") return { ...click, branches: [row] };
    if (type === "worktreeAction") return { ...click, path: `${repo}-tree` };
    if (type === "branchAction")
        return {
            ...click,
            branchName: branch,
            isRemote: branch.startsWith("origin/"),
            seenHash: row?.hash,
            seenCurrentBranch: shown?.find((item) => item.isCurrent)?.name ?? "",
        };
    return { ...click, hash: git(repo, "rev-parse", TARGETS[action] ?? "main") };
}

/** What an action did to a repository, or asked to do there. */
function trace(
    repo: string,
    before: Record<string, string>,
    views: ReturnType<typeof dock>[],
): string[] {
    const now = stateOf(repo);
    return [
        ...Object.keys(now).filter((key) => now[key] !== before[key]),
        // Git prints `C:/...` on Windows, where Node says `C:\\...`.
        ...host.ran.filter((command) =>
            command.replaceAll("\\", "/").includes(repo.replaceAll("\\", "/")),
        ),
        ...views
            .flatMap((view) => view.rows)
            .filter((row) => row.type === "showRebaseDialog")
            .map(() => "rebase dialog"),
    ];
}

describe("A docked action after another repository became active (#544)", () => {
    afterEach(() => {
        host.agree = false;
        host.reply = undefined;
        host.ran.length = 0;
    });

    /** Gives a file of `repo` the focus and waits until the view has the rows of `repo`. */
    const focus = async (view: ReturnType<typeof dock>, repo: string): Promise<void> => {
        const { Uri } = await import("vscode");
        host.openEditor?.({ document: { uri: Uri.file(path.join(repo, "file.txt")) } });
        await vi.waitFor(
            () =>
                expect(
                    areSameRepositoryRoot(String(newest(view, "setBranches")?.repoKey), repo),
                ).toBe(true),
            { timeout: LONGEST_WAIT_MS },
        );
    };

    const refusals = () => host.notices.filter((notice) => notice.includes(REFUSED)).length;

    /** Sends the click and expects the refusal once. */
    const expectRefused = async (
        view: ReturnType<typeof dock>,
        click: object,
        name: string,
    ): Promise<void> => {
        const told = refusals();
        await view.send(click);
        expect.soft(refusals() - told, `${name}: the user was not told`).toBe(1);
    };

    it("does not reach it, whatever the action, and says why", async () => {
        const ids = ["intelligit.commitGraph", "intelligit.sidebarGraph"];
        const { mine, theirs, views } = await viewsOnMine(...ids);
        const before = { mine: stateOf(mine), theirs: stateOf(theirs) };
        const release = await focusWithoutRows(theirs);

        const [graph] = views;
        for (const view of views)
            for (const type of ["setBranches", "loadCommits"])
                expect(newest(view, type)?.repoKey, `${type} names no repository`).toBeTruthy();
        for (const [index, view] of views.entries()) {
            const kinds = [
                ["deleteBranches", "deleteBranches"],
                ...BRANCH_ACTION_VALUES.map((action) => ["branchAction", action]),
                ...["open", "delete", "lock", "unlock", "move"].map((action) => [
                    "worktreeAction",
                    action,
                ]),
                ...COMMIT_ACTION_VALUES.map((action) => ["commitAction", action]),
            ];
            for (const [type, action] of kinds)
                await expectRefused(
                    view,
                    rowClick(view, type, action, mine),
                    `${ids[index]} ${type} ${action}`,
                );
        }
        const rows = graph.rows.length;
        const named = newest(graph, "setBranches")?.repoKey;
        await graph.send({ type: "loadMore" });
        await graph.send({ type: "ready" });
        await vi.waitFor(
            () => expect(graph.rows.slice(rows).map((row) => row.type)).toContain("setBranches"),
            { timeout: LONGEST_WAIT_MS },
        );
        await expectRefused(
            graph,
            rowClick(graph, "branchAction", "deleteBranch", mine),
            "the same rows, sent once more",
        );
        const resent = graph.rows.length;
        host.changeTheme?.();
        await vi.waitFor(
            () => expect(graph.rows.slice(resent).map((row) => row.type)).toContain("setBranches"),
            { timeout: LONGEST_WAIT_MS },
        );
        await expectRefused(
            graph,
            rowClick(graph, "branchAction", "deleteBranch", mine),
            "the same rows after a theme change",
        );
        expect(
            graph.rows
                .slice(rows)
                .filter((row) => row.type === "setBranches")
                .map((row) => row.repoKey),
            "the page or the theme was loaded again, and the rows lost their name",
        ).toEqual([named, named]);
        for (const type of ["branchAction", "deleteBranches"]) {
            const { repositoryRoot: _unnamed, ...unnamed } = rowClick(
                graph,
                type,
                "deleteBranch",
                mine,
            ) as Record<string, unknown>;
            await expectRefused(graph, unnamed, `${type}: a row that names no repository`);
        }
        await settle();
        release();

        expect(trace(theirs, before.theirs, views), "it ran in the other repository").toEqual([]);
        expect(stateOf(mine), "it ran in the repository the user saw").toEqual(before.mine);
        expect(
            graph.rows.slice(rows).filter((row) => row.append),
            "commits of one repository were added to the list of another",
        ).toEqual([]);
    });

    /** A click on a commit row, named after the page of commits the view was sent last. */
    const selectRow = (view: ReturnType<typeof dock>, hash: string) =>
        view.send({
            type: "selectCommit",
            hash,
            repositoryRoot: newest(view, "loadCommits")?.repoKey,
        });

    /** The commits whose details each view was sent after its first `from` messages. */
    const detailsSince = (views: ReturnType<typeof dock>[], from: number[]): unknown[][] =>
        views.map((view, index) => [
            // They are sent once more with the icons of the folders.
            ...new Set(
                view.rows
                    .slice(from[index])
                    .filter((row) => row.type === "setCommitDetail")
                    .map((row) => (row.detail as { hash: string }).hash),
            ),
        ]);

    it("drops a click on a commit of the rows still shown, and says nothing (#605)", async () => {
        const ids = ["intelligit.commitGraph", "intelligit.sidebarGraph"];
        const { mine, theirs, views } = await viewsOnMine(...ids);
        const hash = ownCommit(mine);
        const release = await focusWithoutRows(theirs);
        const from = views.map((view) => view.rows.length);
        for (const view of views) await selectRow(view, hash);
        await settle();
        release();

        expect({
            details: detailsSince(views, from),
            notices: host.notices.filter((notice) => notice.includes("Failed to load commit")),
        }).toEqual({ details: [[], []], notices: [] });

        // Control: once the rows of the other repository are there, a click on them in either
        // graph shows details.
        for (const [index, view] of views.entries()) {
            await vi.waitFor(
                () =>
                    expect(
                        areSameRepositoryRoot(String(newest(view, "loadCommits")?.repoKey), theirs),
                    ).toBe(true),
                { timeout: LONGEST_WAIT_MS },
            );
            const other = git(theirs, "rev-parse", `main~${index}`);
            const later = views.map((shown) => shown.rows.length);
            await selectRow(view, other);
            await vi.waitFor(
                () =>
                    expect(
                        detailsSince(views, later),
                        `a click in the rows ${ids[index]} shows`,
                    ).toEqual([[other], [other]]),
                { timeout: LONGEST_WAIT_MS },
            );
        }
    });

    // Its page draws no graph, so this message comes from no row and nobody waits for an answer.
    it("does not reach it from the commit panel", async () => {
        const { mine, theirs, views } = await viewsOnMine("intelligit.commitPanel");
        const before = stateOf(theirs);
        const release = await focusWithoutRows(theirs);

        await views[0].send(rowClick(views[0], "branchAction", "deleteBranch", mine));
        // It would ask first, and only then wait for the lock of the repository.
        const ran = () => [
            ...trace(theirs, before, views),
            ...host.notices.filter((notice) => notice.startsWith("question:")),
        ];
        await vi
            .waitFor(() => expect(ran()).not.toEqual([]), { timeout: 4_000, interval: 200 })
            .catch(() => undefined);
        release();

        expect(ran(), "it ran in the other repository").toEqual([]);
    });

    /** The rows of `repo` are still there, without those of the slow read, and clicks work. */
    const expectRowsOf = async (view: ReturnType<typeof dock>, repo: string): Promise<void> => {
        const rows = newest(view, "setBranches");
        expect(areSameRepositoryRoot(String(rows?.repoKey), repo), "other rows").toBe(true);
        expect(JSON.stringify(rows)).not.toContain("only-here");
        const open = { type: "worktreeAction", action: "open", repositoryRoot: rows?.repoKey };
        await view.send({ ...open, path: `${repo}-tree` });
        await vi.waitFor(() =>
            expect(host.notices.at(-1), "worktree").toBe("pick: Open worktree for treed"),
        );
        await view.send(rowClick(view, "branchAction", "deleteBranch", repo));
        await vi.waitFor(
            () => expect(stateOf(repo).refs, "stuck").not.toContain("refs/heads/develop "),
            { timeout: LONGEST_WAIT_MS },
        );
    };

    it("keeps the rows of the new repository, and they work, when a slow refresh ends", async () => {
        const { mine, theirs, views } = await viewsOnMine("intelligit.commitGraph");
        const [view] = views;
        git(mine, "branch", "only-here");
        const { held, release } = holdNextBranchRead(mine);
        const refreshed = host.commands.get("intelligit.refresh")?.();
        await held;
        await focus(view, theirs);
        release();
        await refreshed;
        await settle();

        await expectRowsOf(view, theirs);
    });

    it.each(["branches", "worktrees"])(
        "keeps the rows of the new repository, and they work, when a start with slow %s ends",
        async (slow) => {
            const { mine, theirs } = twins();
            git(mine, "branch", "only-here");
            const { held, release } =
                slow === "branches" ? holdNextBranchRead(mine) : holdNextWorktreeRead();
            const started = start(mine, theirs);
            await held;
            const view = dock("intelligit.commitGraph");
            await view.send({ type: "ready" });
            await focus(view, theirs);
            release();
            await started;
            await settle();
            host.agree = true;

            await expectRowsOf(view, theirs);
        },
    );

    /**
     * Holds the answers to the first of these Git commands, which `read` asks for. In the state
     * "waited for its turn" Git starts them only after `freeSlots`.
     */
    function holdAnswers(
        read: "getBranches" | "getConflictedFiles",
        gitCommands: string[],
        state: string,
    ) {
        let freeSlots = (): void => undefined;
        const slotsFree = new Promise<void>((resolve) => (freeSlots = resolve));
        let answer = (): void => undefined;
        const answered = new Promise<void>((resolve) => (answer = resolve));
        const unread = new Set(gitCommands);
        const runBinary = GitExecutor.prototype.runBinary;
        vi.spyOn(GitExecutor.prototype, "runBinary").mockImplementation(async function (
            this: GitExecutor,
            ...asked
        ) {
            if (asked[0][0] === "version") await slotsFree;
            // The command's first two words, after any `-c` settings it starts with.
            let at = 0;
            while (asked[0][at] === "-c") at += 2;
            const late = unread.delete(asked[0].slice(at, at + 2).join(" "));
            const result = await runBinary.apply(this, asked);
            if (late) await answered;
            return result;
        });
        const ask = GitOps.prototype[read] as (this: GitOps) => Promise<never>;
        vi.spyOn(GitOps.prototype, read).mockImplementationOnce(function (this: GitOps) {
            const { executor } = this as unknown as { executor: GitExecutor };
            if (state === "waited for its turn")
                for (let slot = 0; slot < 6; slot++) void executor.run(["version"]);
            return ask.call(this);
        });
        return { freeSlots, answer, unread };
    }

    it.each([
        ["1 merge conflict", "waited for its turn"],
        ["1 merge conflict", "had started"],
        ["no merge conflict", "had started"],
    ])(
        "keeps %s of the new repository when a read of the old one %s (#542)",
        async (own, state) => {
            const { mine, theirs, views } = await viewsOnMine("intelligit.commitGraph");
            conflict(mine, "mine-1.txt", "mine-2.txt");
            if (own === "1 merge conflict") conflict(theirs, "theirs.txt");
            const tree = host.trees.get("intelligit.mergeConflicts");
            // Windows can spell the folder in another way, so it is compared as a repository.
            const nameIn = (repo: string, file: string): string =>
                areSameRepositoryRoot(path.dirname(file), repo) ? path.basename(file) : file;
            const shownConflicts = () => ({
                files: tree
                    ?.rows()
                    .map((row) => (row.command.arguments[0] as { uri: { fsPath: string } }).uri)
                    .map((uri) => nameIn(theirs, uri.fsPath)),
                count: tree?.description,
                context: host.contexts.get("intelligit.hasMergeConflicts"),
            });
            const ofTheirs =
                own === "1 merge conflict"
                    ? { files: ["theirs.txt"], count: "1", context: true }
                    : { files: [], count: "", context: false };
            const { freeSlots, answer, unread } = holdAnswers(
                "getConflictedFiles",
                ["diff --name-only"],
                state,
            );

            const refreshed = host.commands.get("intelligit.refresh")?.();
            await settle();
            const { Uri } = await import("vscode");
            host.openEditor?.({ document: { uri: Uri.file(path.join(theirs, "file.txt")) } });
            freeSlots();
            await focus(views[0], theirs);
            await vi.waitFor(() => expect(shownConflicts()).toEqual(ofTheirs), {
                timeout: LONGEST_WAIT_MS,
            });
            answer();
            await refreshed;
            await settle();

            expect(unread, "no late read").toEqual(new Set());
            expect(shownConflicts()).toEqual(ofTheirs);
        },
    );

    // The lists of the repository that was left, asked for just before, are the last to arrive.
    it.each(["waited for its turn", "had started"])(
        "keeps the lists of the new repository when a read of the old one %s (#542)",
        async (state) => {
            const ids = [
                "intelligit.commitGraph",
                "intelligit.sidebarGraph",
                "intelligit.commitPanel",
            ];
            const { mine, theirs, views } = await viewsOnMine(...ids);
            git(mine, "branch", "only-here");
            const lists = ["branch -a", "worktree list"];
            const { freeSlots, answer, unread } = holdAnswers("getBranches", lists, state);
            const worktrees = vi.spyOn(WorktreeService.prototype, "refresh");

            const refreshed = host.commands.get("intelligit.refresh")?.();
            await settle();
            const { Uri } = await import("vscode");
            host.openEditor?.({ document: { uri: Uri.file(path.join(theirs, "file.txt")) } });
            freeSlots();
            await focus(views[0], theirs);
            answer();
            await refreshed;
            await settle();

            expect(unread, "no late read").toEqual(new Set());
            for (const [index, view] of views.entries())
                expect
                    .soft(JSON.stringify(newest(view, "setBranches")), ids[index])
                    .not.toContain("only-here");
            expect(
                (await worktrees.mock.contexts[0].listWorktrees()).map((tree) =>
                    path.basename(tree.path),
                ),
            ).toEqual([path.basename(theirs), `${path.basename(theirs)}-tree`]);
        },
    );

    it("keeps the rows of a repository that was left and opened again usable", async () => {
        const { mine, theirs, views } = await viewsOnMine("intelligit.commitGraph");
        const [view] = views;
        const { held, release } = holdNextBranchRead(mine);
        void host.commands.get("intelligit.refresh")?.();
        await held;
        await focus(view, theirs);
        await focus(view, mine);
        const before = stateOf(theirs);

        await view.send(rowClick(view, "branchAction", "deleteBranch", mine));
        await vi.waitFor(
            () =>
                expect(host.notices, "the fresh rows were refused").toContain(
                    "info: Deleted: develop",
                ),
            { timeout: LONGEST_WAIT_MS },
        );
        expect(stateOf(mine).refs).not.toContain("refs/heads/develop ");

        // The file watcher also refreshes after the delete; its newer rows would hide the old ones.
        onTestFinished(holdNextBranchRead(mine, { all: true }).release);
        await settle();
        // This read is older than the delete, so its rows still have the branch.
        const rows = view.rows.length;
        release();
        await settle();
        expect(
            view.rows.slice(rows).filter((row) => row.type === "setBranches"),
            "the rows read across two changes replaced the newer ones",
        ).toEqual([]);
        expect(stateOf(theirs), "it ran in the other repository").toEqual(before);
    });

    it.each([
        ["another repository became active", false],
        ["another repository was active in between", true],
    ])("adds no commits that were asked for before %s", async (_, back) => {
        const { mine, theirs, views } = await viewsOnMine("intelligit.commitGraph");
        const [view] = views;
        let asked = false;
        let answer = (): void => undefined;
        const answered = new Promise<void>((resolve) => (answer = resolve));
        // Git gets its turn only after the change, so it reads whatever is active then.
        vi.spyOn(GitOps.prototype, "getLog").mockImplementation(async function (
            this: GitOps,
            ...args: Parameters<GitOps["getLog"]>
        ) {
            if (args[3]) {
                asked = true;
                await answered;
            }
            return readLog.apply(this, args);
        });
        const more = view.send({ type: "loadMore" });
        await vi.waitFor(() => expect(asked).toBe(true), { timeout: LONGEST_WAIT_MS });
        const release = await focusWithoutRows(theirs);
        if (back) await focus(view, mine);
        const rows = view.rows.length;
        answer();
        await more;
        await settle();

        expect(view.rows.slice(rows).filter((row) => row.append)).toEqual([]);
        release();
    });

    it("loads more again after the other repository could not be read", async () => {
        const { mine, theirs, views } = await viewsOnMine("intelligit.commitGraph");
        const [view] = views;
        const { Uri } = await import("vscode");
        const read = vi
            .spyOn(GitOps.prototype, "getBranches")
            .mockRejectedValueOnce(new Error("unreadable"));
        host.openEditor?.({ document: { uri: Uri.file(path.join(theirs, "file.txt")) } });
        await vi.waitFor(() => expect(read).toHaveBeenCalled(), { timeout: LONGEST_WAIT_MS });
        await settle();
        const rows = view.rows.length;
        await view.send({ type: "loadMore" });
        expect(view.rows.slice(rows), "commits of the other one were added").toEqual([]);

        host.openEditor?.({ document: { uri: Uri.file(path.join(mine, "file.txt")) } });
        // A page that replaces the list also ends the wait of the view for more commits.
        await vi.waitFor(
            () =>
                expect(view.rows.slice(rows).filter((row) => row.type === "loadCommits")).toEqual([
                    expect.objectContaining({ append: false }),
                ]),
            { timeout: LONGEST_WAIT_MS },
        );
        await loadsMore(view);
    });

    it("control: works after the same repository was selected again during a refresh", async () => {
        const { mine, theirs, views } = await viewsOnMine("intelligit.commitGraph");
        const [view] = views;
        const { held, release } = holdNextBranchRead(mine);
        const refreshed = host.commands.get("intelligit.refresh")?.();
        await held;
        await host.commands.get("intelligit.selectRepository")?.();
        release();
        await refreshed;
        await settle();

        await view.send(rowClick(view, "branchAction", "deleteBranch", mine));
        await vi.waitFor(
            () =>
                expect(stateOf(mine).refs, "the click was refused").not.toContain(
                    "refs/heads/develop ",
                ),
            { timeout: LONGEST_WAIT_MS },
        );
        expect(stateOf(theirs).refs, "the other one was selected").toContain("refs/heads/develop ");
    });

    it.each(["abort", "continue"])(
        "%s of a rebase stays in its repository while another one becomes active (#560)",
        async (action) => {
            const { mine, theirs, views } = await viewsOnMine(
                "intelligit.commitGraph",
                "intelligit.commitPanel",
            );
            const [graph, panel] = views;
            // The write comes first: the view starts none in a repository that is in a rebase.
            const release = await holdWrite(graph, mine);
            for (const repo of [mine, theirs]) pauseRebase(repo, action === "continue");

            void panel.send({ type: `${action}Rebase`, repositoryRoot: mine });
            await focus(graph, theirs);
            release();
            await vi.waitFor(
                () => expect(isPaused(mine) && isPaused(theirs), "nothing happened").toBe(false),
                { timeout: LONGEST_WAIT_MS },
            );

            expect(isPaused(theirs), "it ran in the other repository").toBe(true);
            expect(isPaused(mine), "it did not run in its own repository").toBe(false);
            expect(
                [
                    git(mine, "show", "right:clash.txt"),
                    git(mine, "rev-parse", "--abbrev-ref", "HEAD"),
                    git(mine, "status", "--porcelain", "-uno"),
                ],
                `it did not ${action}`,
            ).toEqual([action === "continue" ? "both" : "right", "right", ""]);
        },
    );

    it.each(["abort", "continue"])(
        "%s of a rebase runs in the repository that was clicked, although another one is active (#560)",
        async (action) => {
            const { mine, theirs, views } = await viewsOnMine(
                "intelligit.commitGraph",
                "intelligit.commitPanel",
            );
            const [graph, panel] = views;
            for (const repo of [mine, theirs]) pauseRebase(repo, action === "continue");
            await focus(graph, theirs);
            const checkLocks = onlyLocks(mine);

            void panel.send({ type: `${action}Rebase`, repositoryRoot: mine });
            await vi.waitFor(
                () => expect(isPaused(mine) && isPaused(theirs), "nothing happened").toBe(false),
                { timeout: LONGEST_WAIT_MS },
            );

            expect(isPaused(theirs), "it ran in the other repository").toBe(true);
            expect(isPaused(mine), "it did not run in its own repository").toBe(false);
            checkLocks();
        },
    );

    it("an interactive rebase stays in its repository while another one becomes active (#560)", async () => {
        const { mine, theirs, views } = await viewsOnMine("intelligit.commitGraph");
        const [view] = views;
        const answer = await dropCommit(view, mine);
        const release = await holdWrite(view, mine);

        void view.send(answer);
        await focus(view, theirs);
        release();
        await vi.waitFor(
            () =>
                expect([subjects(mine), subjects(theirs)], "nothing happened").not.toEqual([
                    ["third", "second"],
                    ["third", "second"],
                ]),
            { timeout: LONGEST_WAIT_MS },
        );

        expect(subjects(theirs), "it ran in the other repository").toEqual(["third", "second"]);
        expect(subjects(mine), "it did not run in its own repository").toEqual(["second", "first"]);
    });

    it.each(["abort", "start"])(
        "%s of a rebase looks at its own repository when another one is active by then (#560)",
        async (action) => {
            const { mine, theirs, views } = await viewsOnMine(
                "intelligit.commitGraph",
                "intelligit.commitPanel",
            );
            const [graph, panel] = views;
            const answer = action === "start" ? await dropCommit(graph, mine) : undefined;
            // Only one of them is in a rebase, so a look at the other one gives the wrong answer.
            pauseRebase(answer ? theirs : mine, false);
            // The other one becomes active at the first question to Git, so every later one follows it.
            const first = answer ? "symbolic-ref" : "rev-parse";
            const run = GitExecutor.prototype.run;
            let release: Promise<() => void> | undefined;
            vi.spyOn(GitExecutor.prototype, "run").mockImplementation(async function (
                this: GitExecutor,
                ...asked
            ) {
                if (!release && asked[0][0] === first) await (release = focusWithoutRows(theirs));
                return run.apply(this, asked);
            });
            const checkLocks = onlyLocks(mine);

            if (answer) void graph.send(answer);
            else void panel.send({ type: "abortRebase", repositoryRoot: mine });
            await vi.waitFor(
                () =>
                    answer
                        ? expect(subjects(mine), "no rebase").toEqual(["second", "first"])
                        : expect(isPaused(mine), "still in a rebase").toBe(false),
                { timeout: LONGEST_WAIT_MS },
            );
            expect(release, "the other one never became active").toBeDefined();
            (await release)?.();
            checkLocks();
        },
    );

    it.each(["start", "continue"])(
        "the force push offered after %s of a rebase works when another repository is active (#560)",
        async (action) => {
            const { mine, theirs, views } = await viewsOnMine(
                "intelligit.commitGraph",
                "intelligit.commitPanel",
            );
            const [graph, panel] = views;
            git(mine, "push", "-q", "origin", "main");
            const before = stateOf(theirs);
            const checkLocks = onlyLocks(mine);
            host.reply = async (_message, [forcePush]) => {
                if (forcePush !== "Force Push") return "";
                await focus(graph, theirs);
                return forcePush;
            };

            // The newest commit does not fit without the one before it, so that rebase stops halfway.
            void graph.send(await dropCommit(graph, mine, action === "start" ? "main" : "main~1"));
            if (action === "continue") {
                await vi.waitFor(() => expect(host.notices.join("\n")).toMatch(/conflict/i), {
                    timeout: LONGEST_WAIT_MS,
                });
                writeFileSync(path.join(mine, "more.txt"), "solved\n");
                git(mine, "add", ".");
                void panel.send({ type: "continueRebase", repositoryRoot: mine });
            }
            await vi.waitFor(
                () => expect(host.notices.join("\n")).toMatch(/Force push|push manually/),
                { timeout: LONGEST_WAIT_MS },
            );

            expect(host.notices.at(-1)).toBe("info: Force push completed.");
            expect(git(mine, "ls-remote", "origin", "refs/heads/main")).toContain(
                git(mine, "rev-parse", "main"),
            );
            expect(stateOf(theirs)).toEqual(before);
            checkLocks();
        },
    );

    it("control: works while its repository stays active", async () => {
        const { mine, theirs, views } = await viewsOnMine("intelligit.commitGraph");
        const [view] = views;
        git(mine, "branch", "extra");
        const before = stateOf(theirs);
        const works = async (click: object, name: string, done: () => boolean): Promise<void> => {
            await view.send(click);
            await vi.waitFor(() => expect(done(), `${name} did nothing`).toBe(true), {
                timeout: LONGEST_WAIT_MS,
                interval: 200,
            });
        };
        const has = (branch: string) => stateOf(mine).refs.includes(`refs/heads/${branch} `);

        await works(
            rowClick(view, "branchAction", "deleteBranch", mine, "extra"),
            "branchAction on the first rows",
            () => !has("extra"),
        );
        await loadsMore(view);
        // The rows a file watcher refresh brings must name their repository too.
        git(mine, "branch", "watched");
        refsChanged(mine);
        await vi.waitFor(
            () => expect(JSON.stringify(newest(view, "setBranches"))).toContain("watched"),
            { timeout: LONGEST_WAIT_MS },
        );
        await works(
            rowClick(view, "branchAction", "deleteBranch", mine, "watched"),
            "branchAction",
            () => !has("watched"),
        );
        await works(
            rowClick(view, "deleteBranches", "deleteBranches", mine),
            "deleteBranches",
            () => !has("develop"),
        );
        await works(
            rowClick(view, "worktreeAction", "delete", mine),
            "worktreeAction",
            () => !stateOf(mine).worktrees.includes("-tree"),
        );
        await works(rowClick(view, "commitAction", "revertCommit", mine), "commitAction", () =>
            git(mine, "log", "-1", "--format=%s").startsWith("Revert"),
        );
        expect(stateOf(theirs)).toEqual(before);
    });
});

describe("Deleting the branches selected in the graph (#551)", () => {
    afterEach(() => {
        host.agree = false;
    });

    const questions = () => host.notices.filter((notice) => notice.startsWith("question: "));

    /** Chooses Delete for `names`, and answers what is asked with Delete or with Cancel. */
    async function choose(names: string[], answer: "Delete" | "Cancel", made: string[] = []) {
        const { mine, views } = await viewsOnMine("intelligit.commitGraph");
        for (const name of made) git(mine, "branch", name);
        if (made.length > 0) refsChanged(mine);
        await vi.waitFor(
            () => {
                const rows = JSON.stringify(newest(views[0], "setBranches"));
                for (const name of made) expect(rows).toContain(`"${name}"`);
            },
            { timeout: LONGEST_WAIT_MS },
        );
        const branches = () => [stateOf(mine).refs, git(mine, "ls-remote", "origin")];
        const before = branches();
        host.agree = answer === "Delete";
        await views[0].send({
            ...rowClick(views[0], "deleteBranches", "deleteBranches", mine),
            branches: names.map(
                (name) =>
                    (newest(views[0], "setBranches")?.branches as Branch[]).find(
                        (row) => row.name === name,
                    ) ?? { name },
            ),
        });
        // The question is a notice too, so after a Delete only the final one says that it is done.
        const final =
            answer === "Delete" ? /Deleted \d+ branch|Cannot delete|at most/ : /^question: /;
        await vi.waitFor(() => expect(host.notices.join("\n")).toMatch(final), {
            timeout: LONGEST_WAIT_MS,
        });
        await settle();
        return { before, after: branches() };
    }

    it.each([
        [["develop", "origin/feature"], "Delete these branches?\ndevelop\norigin/feature"],
        [["develop"], "Delete branch develop?"],
        [["origin/feature"], "Delete branch origin/feature?"],
    ])("asks once for %j, and Cancel deletes nothing, also on the server", async (names, text) => {
        const { before, after } = await choose(names, "Cancel");
        expect(after, "deleted although nobody said Delete").toEqual(before);
        expect(questions()).toEqual([`question: ${text}`]);
    });

    it("deletes them all after one Delete", async () => {
        const { before, after } = await choose(["develop", "origin/feature"], "Delete");
        expect(before[0]).toContain("refs/heads/develop ");
        expect(before[1]).toContain("refs/heads/feature");
        expect(after[0]).not.toContain("refs/heads/develop ");
        expect(after[1]).not.toContain("refs/heads/feature");
        expect(questions()).toHaveLength(1);
    });

    it.each([
        [20, "question: Delete these branches?"],
        [21, "error: Delete Branches supports at most 20 branches at once."],
    ])("deletes %i branches only when one question can name them all", async (count, told) => {
        const old = Array.from({ length: count - 1 }, (_, index) => `old-${index + 1}`);
        const { before, after } = await choose(["origin/feature", ...old], "Delete", old);
        expect(host.notices[0]?.split("\n")[0]).toBe(told);
        if (count > 20) {
            expect(after, "deleted without a question that names them").toEqual(before);
            expect(questions()).toEqual([]);
        } else {
            expect(questions()).toEqual([`${told}\norigin/feature\n${old.join("\n")}`]);
            expect(after[0]).not.toContain("refs/heads/old-");
            expect(after[1]).not.toContain("refs/heads/feature");
        }
    });

    it.each([
        ["the current one", "main", "Cannot delete the current branch"],
        ["one with a worktree", "treed", "Cannot delete 'treed'"],
        ["one that is not merged", "feature", "Cannot delete unmerged branches: feature"],
    ])("asks nothing when the selection has %s", async (_, name, refusal) => {
        const { before, after } = await choose(["develop", name], "Delete");
        expect(after).toEqual(before);
        expect(questions()).toEqual([]);
        expect(host.notices.join("\n")).toContain(refusal);
    });
});

describe("Deleting a branch on the server (#563)", () => {
    const UNSEEN =
        "The branch has commits on the server that you may not have seen, so it was not deleted. Fetch and check them first.";

    afterEach(() => {
        host.agree = false;
        host.meanwhile = undefined;
        host.reply = undefined;
        vi.unstubAllEnvs();
    });

    /** Presses this button on the message about a deleted branch. */
    const press = (name: string): void => {
        host.reply = async (_message, buttons) => buttons.find((button) => button === name) ?? "";
    };
    /** A colleague adds a commit to `branch` on the server; returns that commit. */
    const colleaguePushes = (theirs: string, branch: string): string => {
        git(theirs, "fetch", "-q");
        const tip = `origin/${branch}`;
        const commit = git(theirs, "commit-tree", "-p", tip, "-m", "colleague", `${tip}^{tree}`);
        git(theirs, "push", "-q", "origin", `${commit}:refs/heads/${branch}`);
        return commit;
    };
    const onServer = (repo: string, branch: string): string =>
        git(repo, "ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0];
    /** Waits for the last word about a delete and returns it. */
    const told = async (): Promise<string> => {
        const last = () =>
            host.notices.findLast((notice) => /^(error|info): (?!Deleted: )/.test(notice));
        await vi.waitFor(() => expect(last(), "nothing was said").toBeDefined(), {
            timeout: LONGEST_WAIT_MS,
        });
        return (last() ?? "").replace("IntelliGit: ", "");
    };

    /** Names a tag like the short hash of `commit`; Git then reads that short hash as the tag. */
    const hideBehindTag = (repo: string, commit: string, tip: string): string =>
        git(repo, "tag", git(repo, "rev-parse", "--short", commit), tip);

    it.each(["nobody has fetched", "a terminal has fetched", "a tag hides"])(
        "keeps a colleague's new commit that %s",
        async (state) => {
            const { mine, theirs, views } = await viewsOnMine("intelligit.commitGraph");
            const commit = colleaguePushes(theirs, "feature");
            const seen = git(mine, "rev-parse", "origin/feature");
            if (state !== "nobody has fetched") git(mine, "fetch", "-q");
            if (state === "a tag hides") hideBehindTag(mine, seen, commit);

            await views[0].send(
                rowClick(views[0], "branchAction", "deleteBranch", mine, "origin/feature"),
            );

            expect(await told()).toBe(`error: Delete failed: ${UNSEEN}`);
            expect(onServer(mine, "feature")).toBe(commit);
        },
    );

    it.each([
        ["docked graph", "branchAction"],
        ["docked graph", "deleteBranches"],
        ["undocked tab", "branchAction"],
        ["undocked tab", "deleteBranches"],
    ])("goes by the row that was clicked, not by a newer list: %s, %s", async (place, type) => {
        const { mine, theirs, views } = await viewsOnMine("intelligit.commitGraph");
        const [view] = views;
        const docked = place === "docked graph";
        if (!docked) await openTab();
        const lists = docked ? view.rows : host.posted;
        const rowOf = (): Branch | undefined =>
            (
                lists.findLast((message) => message.type === "setBranches")?.branches as Branch[]
            ).find((row) => row.name === "origin/feature");
        const seen = rowOf();
        const commit = colleaguePushes(theirs, "feature");
        git(mine, "fetch", "-q");
        refsChanged(mine);
        await vi.waitFor(() => expect(commit.startsWith(rowOf()?.hash ?? "-")).toBe(true), {
            timeout: LONGEST_WAIT_MS,
        });
        await settle();
        host.notices.length = 0;

        const click = {
            ...rowClick(view, type, "deleteBranch", mine, "origin/feature"),
            ...(type === "branchAction" ? { seenHash: seen?.hash } : { branches: [seen] }),
        };
        if (docked) await view.send(click);
        else await host.receive?.({ ...click, repositoryRoot: mine });

        expect(await told()).toContain(UNSEEN);
        expect(onServer(mine, "feature")).toBe(commit);
    });

    it.each(["branchAction", "deleteBranches"])(
        "deletes a branch that is as it was shown: %s",
        async (type) => {
            const { mine, views } = await viewsOnMine("intelligit.commitGraph");
            await views[0].send(rowClick(views[0], type, "deleteBranch", mine, "origin/feature"));

            expect(await told()).toMatch(/^info: Deleted/);
            expect(onServer(mine, "feature")).toBe("");
        },
    );

    it("deletes it also when Git is set to shorter hashes", async () => {
        const { mine } = twins();
        git(mine, "config", "core.abbrev", "4");
        await start(mine);
        const view = dock("intelligit.commitGraph");
        await view.send({ type: "ready" });
        await vi.waitFor(
            () => expect(JSON.stringify(newest(view, "setBranches"))).toContain("origin/feature"),
            { timeout: LONGEST_WAIT_MS },
        );
        host.notices.length = 0;
        host.agree = true;
        await view.send(rowClick(view, "branchAction", "deleteBranch", mine, "origin/feature"));

        expect(await told()).toBe("info: Deleted origin/feature");
        expect(onServer(mine, "feature")).toBe("");
    });

    it.each(["first", "second"])(
        "does not say that nothing was deleted when only the %s of two push addresses refuses",
        async (moved) => {
            const { mine, theirs, views } = await viewsOnMine("intelligit.commitGraph");
            const origin = git(mine, "remote", "get-url", "origin");
            const mirror = `${mine}-mirror.git`;
            git(mine, "clone", "-q", "--bare", origin, mirror);
            for (const address of moved === "first" ? [origin, mirror] : [mirror, origin])
                git(mine, "remote", "set-url", "--add", "--push", "origin", address);
            const commit = colleaguePushes(theirs, "feature");

            await views[0].send(
                rowClick(views[0], "branchAction", "deleteBranch", mine, "origin/feature"),
            );

            const message = await told();
            expect(message).not.toContain(UNSEEN);
            expect(message).toMatch(/- \[deleted\] +feature/);
            expect(message).toContain("(stale info)");
            expect(onServer(mine, "feature")).toBe(commit);
            expect(git(mine, "ls-remote", mirror, "refs/heads/feature"), "control").toBe("");
        },
    );

    it("deletes several branches, each at its own commit", async () => {
        const { mine, views } = await viewsOnMine("intelligit.commitGraph");
        const rows = newest(views[0], "setBranches")?.branches as Branch[];
        await views[0].send({
            ...rowClick(views[0], "deleteBranches", "deleteBranches", mine),
            branches: ["origin/feature", "origin/develop"].map((name) =>
                rows.find((row) => row.name === name),
            ),
        });

        expect(await told()).toMatch(/^info: Deleted 2 /);
        expect([onServer(mine, "feature"), onServer(mine, "develop")]).toEqual(["", ""]);
    });

    it("deletes the branch, not the tag that has the same name", async () => {
        const { mine, views } = await viewsOnMine("intelligit.commitGraph");
        git(mine, "push", "-q", "origin", "main:refs/tags/feature");
        await views[0].send(
            rowClick(views[0], "branchAction", "deleteBranch", mine, "origin/feature"),
        );

        expect(await told()).toBe("info: Deleted origin/feature");
        expect(onServer(mine, "feature")).toBe("");
        expect(git(mine, "ls-remote", "origin", "refs/tags/feature")).not.toBe("");
    });

    it.each([undefined, "", "main", "--all", "ffffeeee1234"])(
        "deletes nothing when the click does not say which commit was shown: %j",
        async (seenHash) => {
            const { mine, views } = await viewsOnMine("intelligit.commitGraph");
            const before = onServer(mine, "feature");
            await views[0].send({
                ...rowClick(views[0], "branchAction", "deleteBranch", mine, "origin/feature"),
                seenHash,
            });

            expect(await told()).toBe(`error: Delete failed: ${MISSING}`);
            expect(onServer(mine, "feature")).toBe(before);
        },
    );

    it.each([
        ["docked graph", { branches: [{ name: "origin/feature" }] }],
        ["docked graph", { branchNames: ["origin/feature"] }],
        ["undocked tab", { branches: [{ name: "origin/feature" }] }],
        ["undocked tab", { branchNames: ["origin/feature"] }],
    ])(
        "deletes no selected branch without the commit its row showed: %s, %j",
        async (place, rows) => {
            const { mine, views } = await viewsOnMine("intelligit.commitGraph");
            const before = onServer(mine, "feature");
            const click = { type: "deleteBranches", repositoryRoot: mine, ...rows };
            if (place === "docked graph") await views[0].send(click);
            else {
                await openTab();
                host.notices.length = 0;
                await host.receive?.(click);
            }

            expect(await told()).toBe(`error: failed to delete origin/feature: ${MISSING}`);
            expect(onServer(mine, "feature")).toBe(before);
        },
    );

    it("after a local delete without the commit its row showed: Restore", async () => {
        const { mine, views } = await viewsOnMine("intelligit.commitGraph");
        const before = onServer(mine, "develop");
        press("Restore");
        await views[0].send({
            ...rowClick(views[0], "branchAction", "deleteBranch", mine),
            seenHash: undefined,
        });

        expect(await told()).toBe("info: Restored develop");
        expect(onServer(mine, "develop")).toBe(before);
    });

    // Delete Tracked Branch leases on the commit the row showed, so it is not offered without one (#548).
    it("offers no Delete Tracked Branch after a local delete without the commit its row showed", async () => {
        const { mine, views } = await viewsOnMine("intelligit.commitGraph");
        const before = onServer(mine, "develop");
        const offered: string[][] = [];
        host.reply = async (_message, buttons) => (offered.push(buttons), "");
        await views[0].send({
            ...rowClick(views[0], "branchAction", "deleteBranch", mine),
            seenHash: undefined,
        });

        await vi.waitFor(() => expect(offered).toEqual([["Restore"]]), {
            timeout: LONGEST_WAIT_MS,
        });
        expect(onServer(mine, "develop")).toBe(before);
    });

    it("shows Git's own words when the server refuses for another reason", async () => {
        const { mine, views } = await viewsOnMine("intelligit.commitGraph");
        // The words Git uses for a moved branch, here only in the address of the server.
        const server = path.join(path.dirname(mine), "(stale info).git");
        git(mine, "clone", "-q", "--bare", path.join(path.dirname(mine), "origin.git"), server);
        git(server, "config", "receive.denyDeletes", "true");
        git(mine, "remote", "set-url", "--push", "origin", server);
        const before = git(server, "rev-parse", "refs/heads/feature");
        await views[0].send(
            rowClick(views[0], "branchAction", "deleteBranch", mine, "origin/feature"),
        );

        expect(await told()).toMatch(/^error: Delete failed: [^]*deletion prohibited/);
        expect(git(server, "rev-parse", "refs/heads/feature")).toBe(before);
    });

    it("stops at the branch that moved, names it and shows what is left", async () => {
        const { mine, theirs, views } = await viewsOnMine("intelligit.commitGraph");
        const [view] = views;
        const develop = onServer(mine, "develop");
        const rows = newest(view, "setBranches")?.branches as Branch[];
        const commit = colleaguePushes(theirs, "feature");

        await view.send({
            ...rowClick(view, "deleteBranches", "deleteBranches", mine),
            branches: ["develop", "origin/feature", "origin/develop"].map((name) =>
                rows.find((row) => row.name === name),
            ),
        });

        expect(await told()).toBe(
            `error: partially deleted 1 branch(es), but failed to delete origin/feature: ${UNSEEN}`,
        );
        expect(stateOf(mine).refs).not.toContain("refs/heads/develop ");
        expect(onServer(mine, "feature")).toBe(commit);
        expect(onServer(mine, "develop")).toBe(develop);
        const names = (newest(view, "setBranches")?.branches as Branch[]).map((row) => row.name);
        expect(names, "the list was not refreshed").not.toContain("develop");
        expect(names).toEqual(expect.arrayContaining(["origin/feature", "origin/develop"]));
    });

    it.each([
        ["has commits the deleted branch never had", "ahead", false],
        ["has such commits, but a tag hides them", "hidden", false],
        ["has less than the deleted branch", "behind", true],
        ["got a colleague's commit meanwhile", "moved", false],
        ["got a colleague's commit that a terminal put in the deleted one too", "pulled", false],
        ["has nothing more than the deleted branch", "same", true],
    ])("Delete Tracked Branch, when it %s", async (_, state, deletes) => {
        const { mine, theirs } = twins();
        if (state === "hidden") hideBehindTag(mine, "develop", "origin/develop");
        else if (state !== "ahead") git(mine, "branch", "-q", "-f", "develop", "origin/develop");
        if (state === "behind") {
            const tip = git(mine, "commit-tree", "-p", "develop", "-m", "mine", "develop^{tree}");
            git(mine, "branch", "-q", "-f", "develop", tip);
        }
        await start(mine);
        const view = dock("intelligit.commitGraph");
        await view.send({ type: "ready" });
        await vi.waitFor(
            () => expect(JSON.stringify(newest(view, "setBranches"))).toContain("origin/develop"),
            { timeout: LONGEST_WAIT_MS },
        );
        if (state === "moved" || state === "pulled") colleaguePushes(theirs, "develop");
        if (state === "pulled") git(mine, "fetch", "-q", "origin", "develop:develop");
        const before = onServer(mine, "develop");
        host.notices.length = 0;
        host.agree = true;
        press("Delete Tracked Branch");
        await view.send(rowClick(view, "branchAction", "deleteBranch", mine, "develop"));

        expect(await told()).toBe(
            deletes
                ? "info: Deleted tracked branch origin/develop"
                : `error: Delete tracked branch failed: ${UNSEEN}`,
        );
        expect(onServer(mine, "develop")).toBe(deletes ? "" : before);
        expect(stateOf(mine).refs).not.toContain("refs/heads/develop ");
    });

    it.each([
        ["short", hideBehindTag],
        ["full", (repo: string, commit: string, tip: string) => git(repo, "tag", commit, tip)],
    ])(
        "Restore brings the deleted commit back, not a tag named like its %s hash",
        async (_, hide) => {
            const { mine, views } = await viewsOnMine("intelligit.commitGraph");
            const deleted = git(mine, "rev-parse", "develop");
            hide(mine, deleted, "main");
            press("Restore");
            await views[0].send(rowClick(views[0], "branchAction", "deleteBranch", mine));

            expect(await told()).toBe("info: Restored develop");
            expect(git(mine, "rev-parse", "refs/heads/develop")).toBe(deleted);
        },
    );

    /** Adds a commit to `branch` without checking it out, as a terminal or another window could. */
    const grow = (repo: string, branch: string): void => {
        const commit = git(repo, "commit-tree", "-p", branch, "-m", "new", `${branch}^{tree}`);
        git(repo, "branch", "-q", "-f", branch, commit);
    };

    it.each([
        ["the question is open", "sha1"],
        ["the question is open", "sha256"],
        ["the delete waits for the lock", "sha1"],
    ])(
        "Restore brings back the commit the branch got while %s (%s, #564)",
        async (when, format) => {
            vi.stubEnv("GIT_DEFAULT_HASH", format);
            const { mine, views } = await viewsOnMine("intelligit.commitGraph");
            const newer = git(mine, "rev-parse", "origin/develop");
            expect(git(mine, "rev-parse", "develop"), "control").not.toBe(newer);
            const move = vi.fn(() => {
                git(mine, "branch", "-q", "-f", "develop", newer);
                // Without `refs/heads/`, Git would read this tag.
                git(mine, "tag", "develop", "main");
            });
            host.meanwhile = () => {
                if (when === "the question is open") return move();
                const run = RepositoryMutationGate.prototype.run;
                vi.spyOn(RepositoryMutationGate.prototype, "run").mockImplementationOnce(function (
                    this: RepositoryMutationGate,
                    ...args
                ) {
                    move();
                    return run.apply(this, args) as never;
                });
            };
            press("Restore");
            await views[0].send(rowClick(views[0], "branchAction", "deleteBranch", mine));

            expect(await told()).toBe("info: Restored develop");
            expect(move, "control").toHaveBeenCalledOnce();
            expect(git(mine, "rev-parse", "refs/heads/develop")).toBe(newer);
        },
    );

    it("Restore after Delete Anyway brings back the commit the branch got last (#564)", async () => {
        const { mine, views } = await viewsOnMine("intelligit.commitGraph");
        let last = "";
        // Git refuses the first delete because of the first new commit, so there is a second question.
        host.meanwhile = () => {
            grow(mine, "develop");
            host.meanwhile = () => {
                grow(mine, "develop");
                last = git(mine, "rev-parse", "develop");
            };
        };
        press("Restore");
        await views[0].send(rowClick(views[0], "branchAction", "deleteBranch", mine));

        expect(await told()).toBe("info: Restored develop");
        expect(last, "control: there was no second question").not.toBe("");
        expect(git(mine, "rev-parse", "refs/heads/develop")).toBe(last);
    });

    it("Restore brings back each of several branches at its own last commit (#564)", async () => {
        const { mine, views } = await viewsOnMine("intelligit.commitGraph");
        git(mine, "branch", "extra", "develop");
        refsChanged(mine);
        await vi.waitFor(
            () => expect(JSON.stringify(newest(views[0], "setBranches"))).toContain('"extra"'),
            { timeout: LONGEST_WAIT_MS },
        );
        const rows = newest(views[0], "setBranches")?.branches as Branch[];
        const [ofDevelop, ofExtra] = ["origin/develop", "main"].map((name) =>
            git(mine, "rev-parse", name),
        );
        host.meanwhile = () => {
            git(mine, "branch", "-q", "-f", "develop", ofDevelop);
            git(mine, "branch", "-q", "-f", "extra", ofExtra);
        };
        press("Restore");
        await views[0].send({
            ...rowClick(views[0], "deleteBranches", "deleteBranches", mine),
            branches: rows.filter((row) => ["develop", "extra"].includes(row.name)),
        });

        await vi.waitFor(
            () => {
                const notices = host.notices.join("\n");
                expect(notices).toContain("Restored develop");
                expect(notices).toContain("Restored extra");
                expect(notices, "it still runs").toContain("Deleted 2 branch(es).");
            },
            { timeout: LONGEST_WAIT_MS },
        );
        expect(git(mine, "rev-parse", "refs/heads/develop")).toBe(ofDevelop);
        expect(git(mine, "rev-parse", "refs/heads/extra")).toBe(ofExtra);
    });

    it("does not offer Restore when the deleted commit could not be read (#586)", async () => {
        const { mine, views } = await viewsOnMine("intelligit.commitGraph");
        const run = GitExecutor.prototype.runBinary;
        vi.spyOn(GitExecutor.prototype, "runBinary").mockImplementation(function (
            this: GitExecutor,
            args,
            ...rest
        ) {
            if (args[0] === "rev-parse" && args.includes("refs/heads/develop"))
                return Promise.reject(new Error("cannot read"));
            return run.call(this, args, ...rest);
        });
        const offers: string[][] = [];
        host.reply = async (message, buttons) => (offers.push([message, ...buttons]), "");
        await views[0].send(rowClick(views[0], "branchAction", "deleteBranch", mine));

        await vi.waitFor(() => expect(offers, "nothing was offered").not.toEqual([]), {
            timeout: LONGEST_WAIT_MS,
        });
        expect(offers).toEqual([
            [
                "Deleted: develop. Restore is not available, because its commit could not be read.",
                "Delete Tracked Branch",
            ],
        ]);
        expect(stateOf(mine).refs, "the delete did not run").not.toContain("refs/heads/develop ");
    });

    it("Restore of a branch that points to another one brings back an ordinary branch (#564)", async () => {
        const { mine, views } = await viewsOnMine("intelligit.commitGraph");
        git(mine, "symbolic-ref", "refs/heads/alias", "refs/heads/develop");
        const commit = git(mine, "rev-parse", "develop");
        press("Restore");
        await views[0].send({
            ...rowClick(views[0], "branchAction", "deleteBranch", mine),
            branchName: "alias",
        });

        expect(await told()).toBe("info: Restored alias");
        expect(
            git(mine, "for-each-ref", "--format=%(objectname) %(symref)", "refs/heads/alias"),
        ).toBe(`${commit} `.trimEnd());
    });

    it("shows Git's own words when the branch is gone before the delete (#564)", async () => {
        const { mine, views } = await viewsOnMine("intelligit.commitGraph");
        host.meanwhile = () => {
            git(mine, "branch", "-q", "-D", "develop");
        };
        await views[0].send(rowClick(views[0], "branchAction", "deleteBranch", mine));

        expect(await told()).toMatch(/^error: Delete failed: [^]*branch 'develop' not found/);
    });

    it("deletes on the server and restores in a repository with 64-digit hashes", async () => {
        vi.stubEnv("GIT_DEFAULT_HASH", "sha256");
        const { mine, views } = await viewsOnMine("intelligit.commitGraph");
        const deleted = git(mine, "rev-parse", "develop");
        expect(deleted, "control").toHaveLength(64);
        await views[0].send(
            rowClick(views[0], "branchAction", "deleteBranch", mine, "origin/feature"),
        );
        expect(await told()).toBe("info: Deleted origin/feature");
        expect(onServer(mine, "feature")).toBe("");

        host.notices.length = 0;
        press("Restore");
        await views[0].send(rowClick(views[0], "branchAction", "deleteBranch", mine));
        expect(await told()).toBe("info: Restored develop");
        expect(git(mine, "rev-parse", "refs/heads/develop")).toBe(deleted);
    });
});

describe("Merging a branch of the graph into the current one", () => {
    afterEach(() => {
        host.agree = false;
    });

    it.each([
        ["a local branch", "feature", "refs/heads/feature", "branch 'feature'"],
        [
            "a remote branch",
            "origin/feature",
            "refs/remotes/origin/feature",
            "remote-tracking branch 'origin/feature'",
        ],
        [
            "a branch with a tag of its name",
            "feature",
            "refs/heads/feature",
            "branch 'heads/feature'",
        ],
    ])("merges %s and names it as Git does", async (kind, name, ref, named) => {
        const { mine, views } = await viewsOnMine("intelligit.commitGraph");
        if (kind.includes("tag")) git(mine, "tag", "feature", "origin/develop");
        const before = git(mine, "rev-parse", "main");

        await views[0].send(rowClick(views[0], "branchAction", "mergeIntoCurrent", mine, name));
        await vi.waitFor(() => expect(host.notices.join("\n")).toContain(`Merged ${name}`), {
            timeout: LONGEST_WAIT_MS,
        });

        expect(git(mine, "log", "-1", "--format=%P").split(" ")).toEqual([
            before,
            git(mine, "rev-parse", ref),
        ]);
        expect(git(mine, "log", "-1", "--format=%s")).toContain(`Merge ${named}`);
    });
});

describe("Merge, Rebase and Pull into on the current branch the menu named (#591)", () => {
    const MOVED =
        "warning: IntelliGit: 'develop' is checked out now, not 'main' as the menu showed, so nothing was changed.";

    afterEach(() => {
        host.agree = false;
        host.meanwhile = undefined;
    });

    /** Every ref, and whether Git has a merge or rebase going. */
    const refsOf = (repo: string): string =>
        [
            git(repo, "for-each-ref", "--format=%(refname) %(objectname)"),
            existsSync(path.join(repo, ".git", "MERGE_HEAD")),
            isPaused(repo),
        ].join("\n");

    it.each(["mergeIntoCurrent", "rebaseCurrentOnto"])(
        "%s changes nothing once a terminal has checked out another branch",
        async (action) => {
            const { mine, views } = await viewsOnMine("intelligit.commitGraph");
            const click = rowClick(views[0], "branchAction", action, mine);
            git(mine, "checkout", "-q", "develop");
            const before = refsOf(mine);

            await views[0].send(click);
            await vi.waitFor(() => expect(host.notices).toContain(MOVED), {
                timeout: LONGEST_WAIT_MS,
            });

            expect(host.notices.filter((notice) => notice.startsWith("question:"))).toEqual([]);
            expect(refsOf(mine)).toBe(before);
        },
    );

    it.each(["mergeIntoCurrent", "rebaseCurrentOnto"])(
        "%s changes nothing when a terminal checks out another branch while it asks",
        async (action) => {
            const { mine, views } = await viewsOnMine("intelligit.commitGraph");
            const before = refsOf(mine);
            host.meanwhile = () => git(mine, "checkout", "-q", "develop");

            await views[0].send(rowClick(views[0], "branchAction", action, mine));
            await vi.waitFor(() => expect(host.notices).toContain(MOVED), {
                timeout: LONGEST_WAIT_MS,
            });

            expect(host.notices[0]).toMatch(/^question: /);
            expect(git(mine, "branch", "--show-current"), "control").toBe("develop");
            expect(refsOf(mine)).toBe(before);
        },
    );

    it.each(["pullIntoCurrentWithRebase", "pullIntoCurrentWithMerge"])(
        "%s from the tab pulls only into the branch the menu named",
        async (action) => {
            const { mine, theirs } = repositories("feature");
            git(mine, "branch", "-q", "develop");
            git(theirs, "commit", "-q", "--allow-empty", "-m", "later");
            git(theirs, "push", "-q", "origin", "feature");
            await start(mine);
            await openTab();
            git(mine, "checkout", "-q", "develop");
            const before = refsOf(mine);
            const pull = (seenCurrentBranch: string) =>
                click({
                    type: "branchAction",
                    action,
                    branchName: "origin/feature",
                    isRemote: true,
                    seenCurrentBranch,
                    repositoryRoot: mine,
                });

            // Named like Merge and Rebase do, not as a generic change.
            expect(await pull("main")).toBe(MOVED);
            expect(refsOf(mine), "it fetched or pulled").toBe(before);

            await pull("develop");
            // `develop` has no commit of its own, so both strategies fast-forward it.
            await vi.waitFor(
                () =>
                    expect(git(mine, "log", "-1", "--format=%s", "develop"), "control").toBe(
                        "later",
                    ),
                { timeout: LONGEST_WAIT_MS },
            );
            expect(git(mine, "rev-parse", "main")).toBe(git(mine, "rev-parse", "origin/main"));
        },
    );
});

describe("Checkout and Update of a branch whose remote was rewritten", () => {
    it.each(["with", "without"])(
        "does not bring back a commit removed there, %s a reflog",
        async (reflog) => {
            const { mine, theirs } = repositories("topic");
            writeFileSync(path.join(theirs, "removed.txt"), "removed\n");
            git(theirs, "add", ".");
            git(theirs, "commit", "-qm", "removed");
            git(theirs, "push", "-q", "origin", "topic");
            git(mine, "fetch", "-q", "origin");
            git(mine, "checkout", "-q", "topic");
            writeFileSync(path.join(mine, "own.txt"), "own\n");
            git(mine, "add", ".");
            git(mine, "commit", "-qm", "own");
            git(mine, "checkout", "-q", "main");
            if (reflog === "without") {
                git(mine, "config", "core.logAllRefUpdates", "false");
                await removeScratchDirectories(path.join(mine, ".git", "logs"));
            }
            git(theirs, "reset", "-q", "--hard", "HEAD~1");
            git(theirs, "commit", "-q", "--allow-empty", "-m", "rewritten");
            git(theirs, "push", "-q", "--force", "origin", "topic");
            await start(mine);
            await openTab();
            await untilShown("topic");

            await click({
                type: "branchAction",
                action: "checkoutAndUpdate",
                branchName: "topic",
                isRemote: false,
                repositoryRoot: mine,
            });

            expect(git(mine, "log", "--format=%s", "topic").split("\n")).toEqual([
                "own",
                "rewritten",
                "topic",
                "first",
            ]);
            expect(git(mine, "branch", "--show-current")).toBe("topic");
        },
    );
});

describe("Two refreshes at the same time (#580, #547)", () => {
    const DOCKED = ["intelligit.commitGraph", "intelligit.sidebarGraph", "intelligit.commitPanel"];
    const begin: Record<string, (repo: string) => unknown> = {
        command: () => host.commands.get("intelligit.refresh")?.(),
        watcher: refsChanged,
    };
    const ORDERS = [
        ["command", "command"],
        ["command", "watcher"],
        ["watcher", "command"],
        ["watcher", "watcher"],
    ];

    afterEach(() => {
        host.agree = false;
    });

    /** Like `holdNextWorktreeRead`, but the service itself still waits for Git's answer. */
    function holdNextWorktreeList(service: WorktreeService = WorktreeService.prototype) {
        let release = (): void => undefined;
        const released = new Promise<void>((resolve) => (release = resolve));
        const read = service.refresh;
        const held = new Promise<void>((caught) => {
            vi.spyOn(service, "refresh").mockImplementationOnce(function (this: WorktreeService) {
                const { executor } = this as unknown as { executor: GitExecutor };
                const run = executor.run;
                vi.spyOn(executor, "run").mockImplementationOnce(async (...asked) => {
                    const answer = await run.apply(executor, asked);
                    caught();
                    await released;
                    return answer;
                });
                return read.call(this);
            });
        });
        return { held, release };
    }

    /** Begins a refresh that has read everything from Git, but does not get the last answer. */
    async function beginAndHold(
        start: () => unknown,
        { held, release } = holdNextWorktreeRead(),
    ): Promise<() => Promise<void>> {
        const reads = vi.spyOn(GitOps.prototype, "getBranches");
        void start();
        await held;
        await vi.waitFor(
            () =>
                expect(reads.mock.settledResults.map(({ type }) => type)).not.toContain(
                    "incomplete",
                ),
            { timeout: LONGEST_WAIT_MS },
        );
        return async () => {
            release();
            // Nothing else is missing, so the lists are stored or dropped before the next macrotask.
            await new Promise((resolve) => setImmediate(resolve));
        };
    }

    /** The folder of each branch's worktree, as the page is told when it is loaded again. */
    async function shownBranches(
        view: Pick<ReturnType<typeof dock>, "rows" | "send">,
    ): Promise<Record<string, string>> {
        const sent = view.rows.length;
        void view.send({ type: "ready" });
        const row = await vi.waitFor(
            () => {
                const last = view.rows.slice(sent).findLast(({ type }) => type === "setBranches");
                expect(last, "no branches were sent").toBeDefined();
                return last;
            },
            { timeout: LONGEST_WAIT_MS },
        );
        return Object.fromEntries(
            (row?.branches as Branch[]).map(({ name, worktreePath }) => [
                name,
                worktreePath ? path.basename(worktreePath) : "no worktree",
            ]),
        );
    }

    /** Every docked view shows exactly these of the two branches, with these worktrees. */
    async function expectShown(
        views: ReturnType<typeof dock>[],
        expected: Record<string, string>,
    ): Promise<void> {
        for (const [index, view] of views.entries())
            expect.soft(await shownBranches(view), DOCKED[index]).toMatchObject(expected);
    }

    const untilNewest = (views: ReturnType<typeof dock>[], text: string) =>
        vi.waitFor(
            () => {
                for (const view of views)
                    expect(JSON.stringify(newest(view, "setBranches"))).toContain(text);
            },
            { timeout: LONGEST_WAIT_MS },
        );

    const addNewer = (repo: string) =>
        git(repo, "worktree", "add", "-q", "-b", "newer", `${repo}-newer`, "main");

    it.each(ORDERS)(
        "keeps the lists of the newer one when the older, by %s, ends after it, by %s",
        async (older, newer) => {
            const { mine, views } = await viewsOnMine(...DOCKED);
            const endOlder = await beginAndHold(() => begin[older](mine));
            addNewer(mine);
            void begin[newer](mine);
            await untilNewest(views, "mine-newer");
            await endOlder();

            await expectShown(views, { newer: "mine-newer", treed: "mine-tree" });
        },
    );

    it.each(ORDERS)(
        "shows the older one, by %s, when the newer, by %s, could not read Git",
        async (older, newer) => {
            const { mine, views } = await viewsOnMine(...DOCKED);
            addNewer(mine);
            const endOlder = await beginAndHold(() => begin[older](mine));
            const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
            const read = vi
                .spyOn(GitOps.prototype, "getBranches")
                .mockRejectedValue(new Error("unreadable"));
            const failed = begin[newer](mine);
            if (newer === "command") await expect(failed).rejects.toThrow("unreadable");
            else
                await vi.waitFor(
                    () =>
                        expect(log).toHaveBeenCalledWith(
                            "[IntelliGit] Full refresh failed:",
                            expect.objectContaining({ message: "unreadable" }),
                        ),
                    { timeout: LONGEST_WAIT_MS },
                );
            read.mockImplementation(readBranches);
            await endOlder();

            await expectShown(views, { newer: "mine-newer", treed: "mine-tree" });
        },
    );

    it.each(ORDERS)(
        "shows the worktrees of the older one, by %s, while the newer, by %s, still reads",
        async (older, newer) => {
            const { mine, views } = await viewsOnMine(...DOCKED);
            addNewer(mine);
            const endOlder = await beginAndHold(() => begin[older](mine));
            const endNewer = await beginAndHold(() => begin[newer](mine), holdNextWorktreeList());
            await endOlder();
            await expectShown(views, { newer: "mine-newer", treed: "mine-tree" });

            await endNewer();
            await expectShown(views, { newer: "mine-newer", treed: "mine-tree" });
        },
    );

    it.each(["branches", "worktrees"])(
        "keeps the lists of a refresh that ended before a start with slow %s did",
        async (slow) => {
            const { mine, theirs } = twins();
            const { held, release } =
                slow === "branches" ? holdNextBranchRead(mine) : holdNextWorktreeRead();
            const started = start(mine, theirs);
            await held;
            const views = DOCKED.map((id) => dock(id));
            for (const view of views) await view.send({ type: "ready" });
            addNewer(mine);
            await begin.command(mine);
            await untilNewest(views, "mine-newer");
            release();
            await started;

            await expectShown(views, { newer: "mine-newer", treed: "mine-tree" });
        },
    );

    /**
     * Leaves `refsChanged` as the only report of a change. The one macOS sends also covers changes
     * made shortly before anybody listened, which other systems do not report.
     */
    function withoutFileWatcher(): void {
        const watch = vi.spyOn(fs, "watch").mockImplementation(() => {
            throw new Error("not watched");
        });
        syncBuiltinESMExports();
        onTestFinished(() => {
            watch.mockRestore();
            syncBuiltinESMExports();
        });
    }

    it.each([
        ["branches", "after a refresh"],
        ["worktrees", "after a refresh"],
        ["branches", "without one"],
        ["worktrees", "without one"],
    ])("shows a branch made outside during a start with slow %s, %s", async (slow, when) => {
        withoutFileWatcher();
        const { mine, theirs } = twins();
        const { held, release } =
            slow === "branches" ? holdNextBranchRead(mine) : holdNextWorktreeRead();
        const started = start(mine, theirs);
        await held;
        const views = DOCKED.map((id) => dock(id));
        for (const view of views) await view.send({ type: "ready" });
        if (when === "after a refresh") await begin.command(mine);
        git(mine, "branch", "latest", "main");
        refsChanged(mine);
        release();
        await started;

        await untilNewest(views, '"latest"');
        await expectShown(views, { latest: "no worktree", treed: "mine-tree" });
    });

    it("keeps the newer lists when an older refresh by watcher gets its branches last", async () => {
        // Its refresh for the new branch would hide a step back.
        withoutFileWatcher();
        const { mine, views } = await viewsOnMine(...DOCKED);
        const { held, release } = holdNextBranchRead(mine);
        begin.watcher(mine);
        await held;
        addNewer(mine);
        await begin.command(mine);
        const worktrees = vi.spyOn(WorktreeService.prototype, "refresh");
        release();
        await vi.waitFor(
            () =>
                expect(worktrees.mock.settledResults.map(({ type }) => type)).toEqual([
                    "fulfilled",
                ]),
            { timeout: LONGEST_WAIT_MS },
        );
        await new Promise((resolve) => setImmediate(resolve));

        await expectShown(views, { newer: "mine-newer", treed: "mine-tree" });
    });

    it("still loads the commits again when the lists of an older command are dropped", async () => {
        const { mine, views } = await viewsOnMine(
            "intelligit.commitGraph",
            "intelligit.sidebarGraph",
        );
        let older: unknown;
        const endOlder = await beginAndHold(() => (older = begin.command(mine)));
        await begin.command(mine);
        const sent = views.map((view) => view.rows.length);
        await endOlder();
        await older;

        for (const [index, view] of views.entries())
            expect
                .soft(
                    view.rows.slice(sent[index]).map(({ type }) => type),
                    DOCKED[index],
                )
                .toContain("loadCommits");
    });

    it.each([
        ["command", "is still open", false],
        ["watcher", "is still open", false],
        ["command", "was left again", true],
        ["watcher", "was left again", true],
    ])(
        "drops a refresh by %s that began before another repository, which %s",
        async (older, _state, back) => {
            const { mine, theirs, views } = await viewsOnMine(...DOCKED);
            const { Uri } = await import("vscode");
            const edit = async (repo: string, name: string): Promise<void> => {
                host.openEditor?.({ document: { uri: Uri.file(path.join(repo, "file.txt")) } });
                await untilNewest(views, name);
            };
            const endOlder = await beginAndHold(() => begin[older](mine));
            addNewer(mine);
            await edit(theirs, "theirs-tree");
            if (back) await edit(mine, "mine-newer");
            await endOlder();

            await expectShown(
                views,
                back ? { newer: "mine-newer", treed: "mine-tree" } : { treed: "theirs-tree" },
            );
        },
    );

    it("shows the worktrees of the tab's older read while its newer one still reads", async () => {
        const { mine, theirs } = twins();
        await start(mine, theirs);
        await openTab();
        const reads = vi.spyOn(WorktreeService.prototype, "refresh");
        void host.receive?.({ type: "selectRepository", repositoryRoot: theirs });
        await vi.waitFor(() => expect(reads).toHaveBeenCalled(), { timeout: LONGEST_WAIT_MS });
        const service = reads.mock.contexts[0] as WorktreeService;
        // Else a hold on this service would be one on all of them.
        reads.mockRestore();
        const tab = { rows: host.posted, send: (message: object) => host.receive?.(message) };
        await vi.waitFor(
            async () =>
                expect(await shownBranches(tab), "control").toMatchObject({ treed: "theirs-tree" }),
            { timeout: LONGEST_WAIT_MS },
        );
        host.agree = true;

        // The tab reads its repository again after an action, and that one is not the active one.
        const endOlder = await beginAndHold(
            () => checkout("develop", theirs),
            holdNextWorktreeRead(service),
        );
        const endNewer = await beginAndHold(
            () => checkout("feature", theirs),
            holdNextWorktreeList(service),
        );
        await endOlder();
        expect(await shownBranches(tab)).toMatchObject({ treed: "theirs-tree" });

        await endNewer();
        expect(await shownBranches(tab)).toMatchObject({ treed: "theirs-tree" });
    });
});

const DOCKED_LISTS = [
    "intelligit.commitGraph",
    "intelligit.sidebarGraph",
    "intelligit.commitPanel",
];

/** A file of `repo` gets the focus. */
async function focusFileOf(repo: string): Promise<void> {
    const { Uri } = await import("vscode");
    host.openEditor?.({ document: { uri: Uri.file(path.join(repo, "file.txt")) } });
}

/** Like `focusFileOf`, but ends when both graphs were sent the branches of `repo`. */
async function changeTo(repo: string, views: ReturnType<typeof dock>[]): Promise<void> {
    await focusFileOf(repo);
    await vi.waitFor(
        () => {
            // The commit panel does not name the repository of its lists.
            for (const view of views.slice(0, 2))
                expect(
                    areSameRepositoryRoot(String(newest(view, "setBranches")?.repoKey), repo),
                ).toBe(true);
        },
        { timeout: LONGEST_WAIT_MS },
    );
}

describe("Commit details that load while the repository changes (#574)", () => {
    afterEach(() => {
        host.agree = false;
    });

    const PLACES = ["docked views", "tab"];
    /** An option that only this one of the three Git commands for the details has. */
    const COMMANDS = ["--no-patch", "--name-status", "--numstat"];
    const EACH_COMMAND = PLACES.flatMap((place) => COMMANDS.map((command) => [place, command]));

    /** Opens every page that shows details, on `mine`. */
    async function open(place: string) {
        const docked = place === "docked views";
        const { mine, theirs, views } = docked
            ? await viewsOnMine(...DOCKED_LISTS)
            : { ...twins(), views: [] };
        if (docked) {
            views.push(dock("intelligit.commitFiles"));
            await views.at(-1)?.send({ type: "ready" });
        } else {
            await start(mine, theirs);
            await openTab();
        }
        const pages = docked ? views : [{ rows: host.posted, send: host.receive }];
        const goTo = async (repo: string): Promise<void> => {
            if (docked) return changeTo(repo, views);
            const sent = host.posted.length;
            void host.receive?.({ type: "selectRepository", repositoryRoot: repo });
            await vi.waitFor(
                () =>
                    expect(
                        host.posted.slice(sent).findLast((row) => row.type === "repositories"),
                    ).toMatchObject({ selectedRepositoryRoot: repo }),
                { timeout: LONGEST_WAIT_MS },
            );
        };
        /** Selects the repository that is selected already. */
        const selectAgain = async (): Promise<void> => {
            if (docked) await host.commands.get("intelligit.selectRepository")?.();
            else await goTo(mine);
        };
        /** A click on a commit of `repo`, named as the docked rows of `repo` name it (#605). */
        const select = (hash: string, repo = mine): void => {
            if (!docked) return void pages[0].send?.({ type: "selectCommit", hash });
            void vi
                .waitFor(
                    () => {
                        const repositoryRoot = newest(views[0], "loadCommits")?.repoKey;
                        expect(areSameRepositoryRoot(String(repositoryRoot), repo)).toBe(true);
                        return repositoryRoot;
                    },
                    { timeout: LONGEST_WAIT_MS },
                )
                .then((repositoryRoot) =>
                    views[0].send({ type: "selectCommit", hash, repositoryRoot }),
                );
        };
        return { mine, theirs, pages, goTo, selectAgain, select };
    }

    /** Holds the answer to one Git command for the details of `hash`, or its error if it `fails`. */
    function holdDetails(hash: string, command: string, fails = false) {
        const reads = vi.spyOn(GitOps.prototype, "getCommitDetail");
        let release = (): void => undefined;
        const released = new Promise<void>((resolve) => (release = resolve));
        const runBinary = GitExecutor.prototype.runBinary;
        let waiting = true;
        /** The repositories whose Git was asked about the commit. */
        const roots = new Set<string>();
        const held = new Promise<void>((caught) => {
            vi.spyOn(GitExecutor.prototype, "runBinary").mockImplementation(async function (
                this: GitExecutor,
                ...asked
            ) {
                if (asked[0].includes(hash)) roots.add(String(asked[2]));
                const late = waiting && asked[0].includes(command) && asked[0].includes(hash);
                if (late) waiting = false;
                const result = await runBinary.apply(this, asked);
                if (!late) return result;
                caught();
                await released;
                if (fails) throw new Error("too late");
                return result;
            });
        });
        const end = async (): Promise<void> => {
            const read = reads.mock.calls.findIndex(([asked]) => asked === hash);
            release();
            await vi.waitFor(
                () => expect(reads.mock.settledResults[read].type).not.toBe("incomplete"),
                { timeout: LONGEST_WAIT_MS },
            );
            // Its answer or error is used or dropped before the next macrotask.
            await new Promise((resolve) => setImmediate(resolve));
        };
        return { held, end, roots };
    }

    type Pages = Awaited<ReturnType<typeof open>>["pages"];

    /** Which details each page was sent after its first `from` messages, with the line counts. */
    const shownDetails = (pages: Pages, from = pages.map(() => 0)): string[][] =>
        pages.map(({ rows }, index) => {
            const details = rows
                .slice(from[index])
                .filter((row) => row.type === "setCommitDetail")
                .map((row) => {
                    const { hash, files } = row.detail as {
                        hash: string;
                        files: { path: string; additions: number; deletions: number }[];
                    };
                    const counts = files.map(
                        (file) => `${file.path} +${file.additions} -${file.deletions}`,
                    );
                    return [hash, ...counts].join(" ");
                });
            // They are sent once more with the icons of the folders.
            return [...new Set(details)];
        });

    const untilShownIn = (pages: Pages, hash: string) =>
        vi.waitFor(
            () => {
                for (const page of shownDetails(pages)) expect(page.join("\n")).toContain(hash);
            },
            { timeout: LONGEST_WAIT_MS },
        );

    /** Lets the held read end; no page may get details from it, and nobody may be told. */
    async function expectDropped(pages: Pages, end: () => Promise<void>): Promise<void> {
        const from = pages.map(({ rows }) => rows.length);
        host.notices.length = 0;
        await end();
        expect({ details: shownDetails(pages, from), notices: host.notices }).toEqual({
            details: pages.map(() => []),
            notices: [],
        });
    }

    it.each(EACH_COMMAND)(
        "%s: do not appear after a change to another repository during %s",
        async (place, command) => {
            const { mine, theirs, pages, goTo, select } = await open(place);
            const hash = ownCommit(mine);
            const { held, end, roots } = holdDetails(hash, command);
            select(hash);
            await held;
            await goTo(theirs);

            await expectDropped(pages, end);
            expect(
                [...roots].filter((root) => !areSameRepositoryRoot(root, mine)),
                "another repository was asked for the commit",
            ).toEqual([]);
        },
    );

    it.each(EACH_COMMAND)(
        "%s: do not appear when the first repository is back after a change during %s",
        async (place, command) => {
            const { mine, theirs, pages, goTo, select } = await open(place);
            const hash = ownCommit(mine);
            const { held, end } = holdDetails(hash, command);
            select(hash);
            await held;
            await goTo(theirs);
            await goTo(mine);

            await expectDropped(pages, end);
        },
    );

    it.each(EACH_COMMAND)(
        "%s: an error of %s is not told after the change",
        async (place, command) => {
            const { mine, theirs, pages, goTo, select } = await open(place);
            const hash = ownCommit(mine);
            const { held, end } = holdDetails(hash, command, true);
            select(hash);
            await held;
            await goTo(theirs);

            await expectDropped(pages, end);
        },
    );

    it.each(PLACES)("%s, control: missing line counts are told without a change", async (place) => {
        const { mine, pages, select } = await open(place);
        const hash = ownCommit(mine);
        const { held, end } = holdDetails(hash, "--numstat", true);
        select(hash);
        await held;
        host.notices.length = 0;
        await end();

        expect(host.notices.join()).toContain("Some commit change stats may be unavailable.");
        expect(shownDetails(pages)).toEqual(pages.map(() => [`${hash} own.txt +0 -0`]));
    });

    it.each(PLACES.flatMap((place) => [false, true].map((fails) => [place, fails] as const)))(
        "%s: do not replace those of a commit selected later (the read fails: %s)",
        async (place, fails) => {
            const { mine, pages, select } = await open(place);
            const hash = ownCommit(mine);
            const later = git(mine, "rev-parse", "main~1");
            const { held, end } = holdDetails(hash, "--no-patch", fails);
            select(hash);
            await held;
            select(later);
            await untilShownIn(pages, later);

            await expectDropped(pages, end);
        },
    );

    it.each(PLACES)(
        "%s: do not replace those of a commit selected in the other repository",
        async (place) => {
            const { mine, theirs, pages, goTo, select } = await open(place);
            const hash = ownCommit(mine);
            const { held, end } = holdDetails(hash, "--no-patch");
            select(hash);
            await held;
            await goTo(theirs);
            const other = git(theirs, "rev-parse", "main");
            select(other, theirs);
            await untilShownIn(pages, other);

            await expectDropped(pages, end);
        },
    );

    it.each(PLACES)("%s, control: appear with their line counts", async (place) => {
        const { mine, pages, select } = await open(place);
        const hash = ownCommit(mine);
        select(hash);
        await untilShownIn(pages, hash);

        expect(shownDetails(pages)).toEqual(pages.map(() => [`${hash} own.txt +2 -0`]));
    });

    it.each(PLACES)(
        "%s, control: appear when the same repository was selected again",
        async (place) => {
            const { mine, pages, select, selectAgain } = await open(place);
            const hash = ownCommit(mine);
            const { held, end } = holdDetails(hash, "--name-status");
            select(hash);
            await held;
            await selectAgain();
            await end();

            expect(shownDetails(pages)).toEqual(pages.map(() => [`${hash} own.txt +2 -0`]));
        },
    );

    it.each(COMMANDS)(
        "docked views: stay cleared after Filter by Branch from the Command Palette during %s (#605)",
        async (command) => {
            const { mine, pages, select } = await open("docked views");
            const hash = ownCommit(mine);
            const { held, end } = holdDetails(hash, command);
            select(hash);
            await held;
            await host.commands.get("intelligit.filterByBranch")?.("develop");

            await expectDropped(pages, end);
        },
    );
});

describe("A repository that cannot be read when it becomes active (#552)", () => {
    afterEach(() => {
        host.agree = false;
        beforeSelectionIsSaved = undefined;
    });

    type Views = ReturnType<typeof dock>[];

    const told = () =>
        host.notices.filter((notice) => notice.includes("Repository views could not be refreshed"));
    const because = (reason: string): string =>
        `error: Repository views could not be refreshed: ${reason}`;
    const message = (repo: string): string => because(`cannot read ${path.basename(repo)}`);
    const untilTold = (repo: string) =>
        vi.waitFor(() => expect(told()).toEqual([message(repo)]), { timeout: LONGEST_WAIT_MS });

    const cannotRead = (repo: string) => new Error(`cannot read ${path.basename(repo)}`);

    /** Reading the branches of these repositories fails, each time only after its promise. */
    function failBranches(...failing: [repo: string, after?: Promise<void>][]) {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        return vi.spyOn(GitOps.prototype, "getBranches").mockImplementation(async function (
            this: GitOps,
        ) {
            const root = await this.getRepositoryRoot();
            const found = failing.find(([repo]) => areSameRepositoryRoot(root, repo));
            if (!found) return readBranches.call(this);
            await found[1];
            throw cannotRead(found[0]);
        });
    }

    /** Waits until the change to `repo` ended with its error, told or not. */
    const untilFailed = (repo: string) =>
        vi.waitFor(
            () =>
                expect(console.error).toHaveBeenCalledWith(
                    "[IntelliGit] Failed to read the selected repository:",
                    cannotRead(repo),
                ),
            { timeout: LONGEST_WAIT_MS },
        );

    /** Names of the branches a view lists now, and for a graph the subjects of the commits. */
    const listed = (views: Views) =>
        views.map((view, index) => {
            const branches = newest(view, "setBranches")?.branches as Branch[];
            const commits = newest(view, "loadCommits")?.commits as { message: string }[];
            return {
                view: DOCKED_LISTS[index],
                branches: branches.map(({ name }) => name),
                commits: index < 2 ? commits.map((commit) => commit.message) : "none here",
            };
        });

    async function expectEmpty(views: Views): Promise<void> {
        await vi.waitFor(
            () =>
                expect(listed(views)).toEqual(
                    DOCKED_LISTS.map((view, index) => ({
                        view,
                        branches: [],
                        commits: index < 2 ? [] : "none here",
                    })),
                ),
            { timeout: LONGEST_WAIT_MS },
        );
        // Added to its rows, an empty page would leave the old ones there.
        for (const [index, view] of views.slice(0, 2).entries())
            expect(
                newest(view, "loadCommits"),
                `${DOCKED_LISTS[index]} replaces its rows and waits for no more`,
            ).toMatchObject({ append: false, hasMore: false });
    }

    /** Waits until these graphs show commits of `repo`; its branches come before them. */
    const untilCommitsOf = (graphs: Views, repo: string) =>
        vi.waitFor(
            () => {
                for (const graph of graphs) {
                    const page = newest(graph, "loadCommits");
                    expect(areSameRepositoryRoot(String(page?.repoKey), repo)).toBe(true);
                    expect(page?.commits).not.toEqual([]);
                }
            },
            { timeout: LONGEST_WAIT_MS },
        );

    /** From now on: which lists the views were sent empty. */
    function emptiedFromNow(views: Views): () => string[] {
        const sent = views.map(({ rows }) => rows.length);
        return () =>
            views.flatMap(({ rows }, index) =>
                rows
                    .slice(sent[index])
                    .filter(({ type, branches, commits }) => {
                        const list = type === "setBranches" ? branches : commits;
                        return Array.isArray(list) && list.length === 0;
                    })
                    .map(({ type }) => `${DOCKED_LISTS[index]} ${type}`),
            );
    }

    it("empties the lists of the one before, says so once, and recovers", async () => {
        const { theirs, views } = await viewsOnMine(...DOCKED_LISTS);
        const read = failBranches([theirs]);
        const log = vi.spyOn(GitOps.prototype, "getLog");
        await focusFileOf(theirs);
        await untilTold(theirs);

        await expectEmpty(views);
        expect(log, "an emptied list was loaded").not.toHaveBeenCalled();
        expect(host.notices).toEqual([message(theirs)]);
        for (const view of views.slice(0, 2))
            for (const type of ["setBranches", "loadCommits"])
                expect(
                    areSameRepositoryRoot(String(newest(view, type)?.repoKey), theirs),
                    `${type} names the one before`,
                ).toBe(true);

        read.mockImplementation(readBranches);
        await host.commands.get("intelligit.refresh")?.();
        for (const { view, branches, commits } of listed(views)) {
            expect.soft(branches, view).toContain("develop");
            if (commits !== "none here") expect.soft(commits, view).toContain("third");
        }
        expect(told()).toEqual([message(theirs)]);
    });

    it("does not run a click on a row of the one before in it", async () => {
        const { mine, theirs, views } = await viewsOnMine(...DOCKED_LISTS);
        const [graph] = views;
        const branch = rowClick(graph, "deleteBranches", "deleteBranches", mine);
        const worktree = rowClick(graph, "worktreeAction", "open", mine);
        failBranches([theirs]);
        await focusFileOf(theirs);
        await untilTold(theirs);
        const repositoryRoot = newest(graph, "setBranches")?.repoKey;
        host.notices.length = 0;
        host.ran.length = 0;
        await graph.send({ ...branch, repositoryRoot });
        await graph.send({ ...worktree, repositoryRoot });

        expect(host.notices).toEqual([
            "error: Branch action error: Unknown branch name(s) for 'branches': develop",
        ]);
        expect(host.ran.filter((command) => command.startsWith("vscode.openFolder"))).toEqual([]);
    });

    it("loads no more commits into the emptied list when the first one fails as well", async () => {
        const { mine, theirs, views } = await viewsOnMine(...DOCKED_LISTS);
        failBranches([theirs], [mine]);
        await focusFileOf(theirs);
        await untilTold(theirs);
        await focusFileOf(mine);
        await vi.waitFor(() => expect(told()).toEqual([message(theirs), message(mine)]), {
            timeout: LONGEST_WAIT_MS,
        });
        for (const view of views.slice(0, 2)) {
            const sent = view.rows.length;
            await view.send({ type: "loadMore" });
            expect(view.rows.slice(sent)).toEqual([]);
            for (const type of ["setBranches", "loadCommits"])
                expect(
                    areSameRepositoryRoot(String(newest(view, type)?.repoKey), mine),
                    `${type} names the other one`,
                ).toBe(true);
        }
        await expectEmpty(views);
    });

    it("says so once when it was selected with the command", async () => {
        const { mine, theirs, views } = await viewsOnMine(...DOCKED_LISTS);
        await changeTo(theirs, views);
        // Until then the graphs show commits of the first one, which it would keep.
        await untilCommitsOf(views.slice(0, 2), theirs);
        failBranches([mine]);
        // It picks the first repository. VS Code would tell of an error of the command as well.
        await expect(host.commands.get("intelligit.selectRepository")?.()).resolves.toBeUndefined();

        expect(told()).toEqual([message(mine)]);
        await expectEmpty(views);
    });

    it("keeps its own commits when it is back before those of the other one came", async () => {
        const { mine, theirs, views } = await viewsOnMine(...DOCKED_LISTS);
        const before = listed(views);
        let arrive = (): void => undefined;
        const late = new Promise<void>((resolve) => (arrive = resolve));
        onTestFinished(() => arrive());
        const read = vi.fn();
        const log = vi.spyOn(GitOps.prototype, "getLog").mockImplementation(async function (
            this: GitOps,
            ...args: Parameters<GitOps["getLog"]>
        ) {
            const page = await readLog.apply(this, args);
            read();
            await late;
            return page;
        });
        await changeTo(theirs, views);
        await vi.waitFor(() => expect(read).toHaveBeenCalled(), { timeout: LONGEST_WAIT_MS });
        failBranches([mine]);
        await host.commands.get("intelligit.selectRepository")?.();
        arrive();
        await Promise.all(log.mock.results.map(({ value }) => value));
        await new Promise((resolve) => setImmediate(resolve));

        expect(listed(views)).toEqual(before.map((lists) => ({ ...lists, branches: [] })));
        for (const graph of views.slice(0, 2))
            expect(areSameRepositoryRoot(String(newest(graph, "loadCommits")?.repoKey), mine)).toBe(
                true,
            );
        expect(told()).toEqual([message(mine)]);
    });

    it("says it only for the latest of two, and keeps the lists that are its own", async () => {
        const { mine, theirs, views } = await viewsOnMine(...DOCKED_LISTS);
        const before = listed(views);
        let release = (): void => undefined;
        const late = new Promise<void>((resolve) => (release = resolve));
        const read = failBranches([theirs, late], [mine]);
        await focusFileOf(theirs);
        await vi.waitFor(() => expect(read).toHaveBeenCalled(), { timeout: LONGEST_WAIT_MS });
        await focusFileOf(mine);
        await untilTold(mine);
        release();
        await vi.waitFor(
            () =>
                expect(read.mock.settledResults.map(({ type }) => type)).not.toContain(
                    "incomplete",
                ),
            { timeout: LONGEST_WAIT_MS },
        );
        await new Promise((resolve) => setImmediate(resolve));

        expect(told()).toEqual([message(mine)]);
        expect(listed(views)).toEqual(before);
    });

    it("keeps its own lists when a refresh already brought them", async () => {
        const { theirs, views } = await viewsOnMine(...DOCKED_LISTS);
        const [graph] = views;
        let release = (): void => undefined;
        const late = new Promise<void>((resolve) => (release = resolve));
        const read = failBranches([theirs, late]);
        const sent = graph.rows.length;
        const since = (type: string) => graph.rows.slice(sent).filter((row) => row.type === type);
        await focusFileOf(theirs);
        await vi.waitFor(() => expect(read).toHaveBeenCalled(), { timeout: LONGEST_WAIT_MS });
        read.mockImplementation(readBranches);
        refsChanged(theirs);
        await vi.waitFor(() => expect(since("loadCommits")).not.toEqual([]), {
            timeout: LONGEST_WAIT_MS,
        });
        release();
        await untilTold(theirs);
        await new Promise((resolve) => setImmediate(resolve));

        for (const row of [...since("loadCommits"), ...since("setBranches")]) {
            expect(row.commits ?? row.branches, `${row.type} was emptied`).not.toEqual([]);
            expect(areSameRepositoryRoot(String(row.repoKey), theirs), "other rows").toBe(true);
        }
    });

    it("says it only for the last of three", async () => {
        const { mine, theirs } = twins();
        const third = path.join(path.dirname(mine), "third");
        git(mine, "clone", "-q", mine, third);
        const views = await viewsOnFirst([mine, theirs, third], DOCKED_LISTS);
        let release = (): void => undefined;
        const late = new Promise<void>((resolve) => (release = resolve));
        const read = failBranches([theirs, late], [third]);
        await focusFileOf(theirs);
        await vi.waitFor(() => expect(read).toHaveBeenCalled(), { timeout: LONGEST_WAIT_MS });
        await focusFileOf(third);
        await untilTold(third);
        release();
        await untilFailed(theirs);

        expect(told()).toEqual([message(third)]);
        await expectEmpty(views);
        for (const view of views.slice(0, 2))
            expect(areSameRepositoryRoot(String(newest(view, "setBranches")?.repoKey), third)).toBe(
                true,
            );
    });

    it("says nothing when the first one is back before the error", async () => {
        const { mine, theirs, views } = await viewsOnMine(...DOCKED_LISTS);
        const before = listed(views);
        let release = (): void => undefined;
        const late = new Promise<void>((resolve) => (release = resolve));
        const read = failBranches([theirs, late]);
        const emptied = emptiedFromNow(views);
        await focusFileOf(theirs);
        await vi.waitFor(() => expect(read).toHaveBeenCalled(), { timeout: LONGEST_WAIT_MS });
        await focusFileOf(mine);
        release();
        await untilFailed(theirs);

        expect(told()).toEqual([]);
        expect(emptied()).toEqual([]);
        await vi.waitFor(() => expect(listed(views)).toEqual(before), {
            timeout: LONGEST_WAIT_MS,
        });
    });

    /** Selects the first repository again; the write of the choice waits, and then may fail. */
    async function selectWithSlowSave(fails: boolean) {
        let end = (): void => undefined;
        const ended = new Promise<void>((resolve) => (end = resolve));
        let selected: unknown;
        await new Promise<void>((asked) => {
            beforeSelectionIsSaved = async () => {
                asked();
                await ended;
                if (fails) throw new Error("cannot save");
            };
            selected = host.commands.get("intelligit.selectRepository")?.();
        });
        return async (): Promise<void> => {
            end();
            await selected;
        };
    }

    it.each([
        ["the choice cannot be saved", true],
        ["its branches cannot be read then", false],
    ])(
        "keeps its own lists when they came before the switch asked for them: %s",
        async (_, save) => {
            const { mine, theirs, views } = await viewsOnMine(...DOCKED_LISTS);
            const graphs = views.slice(0, 2);
            await focusFileOf(theirs);
            await untilCommitsOf(graphs, theirs);
            const end = await selectWithSlowSave(save);
            refsChanged(mine);
            await untilCommitsOf(graphs, mine);
            const emptied = emptiedFromNow(views);
            failBranches([mine]);
            await end();

            expect(told()).toEqual([save ? because("cannot save") : message(mine)]);
            await new Promise((resolve) => setImmediate(resolve));
            expect(emptied()).toEqual([]);
            await untilCommitsOf(graphs, mine);
        },
    );

    it("empties the lists of the one before when the choice cannot be saved", async () => {
        const { mine, theirs, views } = await viewsOnMine(...DOCKED_LISTS);
        const graphs = views.slice(0, 2);
        await focusFileOf(theirs);
        await untilCommitsOf(graphs, theirs);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const end = await selectWithSlowSave(true);
        await end();

        expect(host.notices.filter((notice) => notice.startsWith("error"))).toEqual([
            because("cannot save"),
        ]);
        await expectEmpty(views);
        await host.commands.get("intelligit.refresh")?.();
        await untilCommitsOf(graphs, mine);
    });

    it("fills its emptied lists from a read that began before the error", async () => {
        const { mine, theirs, views } = await viewsOnMine(...DOCKED_LISTS);
        await focusFileOf(theirs);
        await untilCommitsOf(views.slice(0, 2), theirs);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const end = await selectWithSlowSave(true);
        const { held, release } = holdNextBranchRead(mine, { all: true });
        refsChanged(mine);
        await held;
        await end();
        await expectEmpty(views);
        release();

        await vi.waitFor(
            () => {
                for (const { view, branches } of listed(views))
                    expect(branches, view).toContain("develop");
            },
            { timeout: LONGEST_WAIT_MS },
        );
        await untilCommitsOf(views.slice(0, 2), mine);
    });

    it("keeps its branches when the choice cannot be saved after they came", async () => {
        const { theirs, views } = await viewsOnMine(...DOCKED_LISTS);
        const [graph] = views;
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        beforeSelectionIsSaved = () => Promise.reject(new Error("cannot save"));
        const emptied = emptiedFromNow(views);
        await changeTo(theirs, views);
        await vi.waitFor(() => expect(told()).toEqual([because("cannot save")]), {
            timeout: LONGEST_WAIT_MS,
        });

        expect(emptied().filter((list) => list.endsWith("setBranches"))).toEqual([]);
        expect(listed([graph])[0].commits, "commits of the one before").toEqual([]);
        await host.commands.get("intelligit.refresh")?.();
        await untilCommitsOf(views.slice(0, 2), theirs);
    });

    it("keeps its lists when only a later step fails", async () => {
        const { theirs, views } = await viewsOnMine(...DOCKED_LISTS);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const emptied = emptiedFromNow(views);
        vi.spyOn(RefreshService.prototype, "refreshMergeConflicts").mockImplementation(async () => {
            await untilCommitsOf(views.slice(0, 2), theirs);
            throw new Error("cannot read conflicts");
        });
        await focusFileOf(theirs);
        await vi.waitFor(() => expect(told()).toEqual([because("cannot read conflicts")]), {
            timeout: LONGEST_WAIT_MS,
        });
        await new Promise((resolve) => setImmediate(resolve));

        expect(emptied()).toEqual([]);
        await untilCommitsOf(views.slice(0, 2), theirs);
    });

    it("control: a failed refresh of the same repository keeps its lists", async () => {
        const { mine, views } = await viewsOnMine(...DOCKED_LISTS);
        const before = listed(views);
        failBranches([mine]);
        await expect(host.commands.get("intelligit.refresh")?.()).rejects.toThrow("cannot read");
        await new Promise((resolve) => setImmediate(resolve));

        expect(listed(views)).toEqual(before);
        expect(told()).toEqual([]);
    });

    // The page itself keeps its rows on this error while it waits for more of them.
    it("empties the commits when only they cannot be read while more were asked for", async () => {
        const { theirs, views } = await viewsOnMine(...DOCKED_LISTS);
        const [graph] = views;
        let answer = (): void => undefined;
        const answered = new Promise<void>((resolve) => (answer = resolve));
        onTestFinished(() => answer());
        const log = vi.spyOn(GitOps.prototype, "getLog").mockImplementation(async function (
            this: GitOps,
            ...args: Parameters<GitOps["getLog"]>
        ) {
            if (!args[3]) throw new Error("cannot read commits");
            await answered;
            return readLog.apply(this, args);
        });
        void graph.send({ type: "loadMore" });
        await vi.waitFor(() => expect(log).toHaveBeenCalled(), { timeout: LONGEST_WAIT_MS });
        await changeTo(theirs, views);
        await vi.waitFor(() => expect(newest(graph, "loadError")).toBeDefined(), {
            timeout: LONGEST_WAIT_MS,
        });

        expect(listed([graph])[0].commits).toEqual([]);
    });

    describe("because IntelliGit starts (#604)", () => {
        const AT_ONCE = "on a repository";
        const LATER = "in a folder that becomes one";
        const STARTS = [AT_ONCE, LATER];

        const errorOf = (work: unknown): Promise<unknown> =>
            Promise.resolve(work).then(
                () => undefined,
                (error: unknown) => error,
            );

        /** Starts in the folder `repo` while it is no repository yet. */
        async function startBefore(repo: string): Promise<void> {
            renameSync(path.join(repo, ".git"), `${repo}-git`);
            await start(repo);
            renameSync(`${repo}-git`, path.join(repo, ".git"));
        }

        /** Starts IntelliGit on `repo`. Returns the error VS Code would get, if any. */
        async function startOn(how: string, repo: string): Promise<unknown> {
            if (how === AT_ONCE) return errorOf(start(repo));
            await startBefore(repo);
            return selectWith(host.commands.get("intelligit.selectRepository"));
        }

        /** Runs the command, and waits like `start` until the repository it found is opened. */
        async function selectWith(command: (() => unknown) | undefined): Promise<unknown> {
            const last = vi.spyOn(ShelfService.prototype, "cleanUpExpiredGhosts");
            const error = await errorOf(command?.());
            await vi.waitFor(
                () => expect(last.mock.settledResults.at(-1)?.type).toBe("fulfilled"),
                { timeout: LONGEST_WAIT_MS },
            );
            return error;
        }

        async function open(): Promise<Views> {
            const views = DOCKED_LISTS.map((id) => dock(id));
            for (const view of views) await view.send({ type: "ready" });
            return views;
        }

        const untilFilled = (views: Views) =>
            vi.waitFor(
                () => {
                    for (const view of views)
                        expect(JSON.stringify(newest(view, "setBranches"))).toContain("develop");
                    for (const graph of views.slice(0, 2))
                        expect(JSON.stringify(newest(graph, "loadCommits"))).toContain("third");
                },
                { timeout: LONGEST_WAIT_MS },
            );

        it.each(STARTS.flatMap((how) => ["change", "refresh"].map((next) => [how, next])))(
            "%s: says so once, and the next %s fills the views",
            async (how, next) => {
                const { mine } = twins();
                const read = failBranches([mine]);
                expect.soft(await startOn(how, mine), "the start failed").toBeUndefined();
                expect.soft(told()).toEqual([message(mine)]);

                const views = await open();
                read.mockImplementation(readBranches);
                if (next === "change") refsChanged(mine);
                else await host.commands.get("intelligit.refresh")?.();
                await untilFilled(views);
                expect.soft(told()).toEqual([message(mine)]);
            },
        );

        it.each(STARTS)("%s: still reads changed files, conflicts and CI checks", async (how) => {
            const { mine } = twins();
            conflict(mine, "file.txt");
            // Without these, only the start itself can have read them.
            vi.spyOn(RefreshService.prototype, "registerFileWatchers").mockReturnValue();
            const checks = vi.spyOn(HeadCiStatus.prototype, "onRepositoryChanged");
            failBranches([mine]);
            await startOn(how, mine);

            await vi.waitFor(
                () =>
                    expect({
                        changedFiles: host.trees.get("intelligit.fileCountBadge")?.badge?.value,
                        conflicts: host.trees.get("intelligit.mergeConflicts")?.description,
                        conflictsShown: host.contexts.get("intelligit.hasMergeConflicts"),
                        checks: checks.mock.calls.length,
                    }).toEqual({
                        changedFiles: 1,
                        conflicts: "1",
                        conflictsShown: true,
                        checks: 1,
                    }),
                { timeout: LONGEST_WAIT_MS },
            );
        });

        it.each(STARTS)("%s: everything is disposed at shutdown", async (how) => {
            const { mine } = twins();
            failBranches([mine]);
            await startOn(how, mine);
            const badge = host.trees.get("intelligit.fileCountBadge");
            const disposals = {
                badge: vi.spyOn(badge as { dispose(): void }, "dispose"),
                commitGraph: vi.spyOn(CommitGraphViewProvider.prototype, "dispose"),
                commitInfo: vi.spyOn(CommitInfoViewProvider.prototype, "dispose"),
                commitPanel: vi.spyOn(CommitPanelViewProvider.prototype, "dispose"),
                messages: vi.spyOn(CommitMessageGenerationCoordinator.prototype, "dispose"),
                conflicts: vi.spyOn(MergeConflictsTreeProvider.prototype, "dispose"),
                worktrees: vi.spyOn(WorktreeService.prototype, "dispose"),
            };
            for (const subscription of subscriptions.splice(0)) await subscription.dispose();

            // Counted per object: disposing one of the two graphs twice would not do.
            const disposed = Object.entries(disposals).map(([name, { mock }]) => [
                name,
                new Set(mock.contexts).size,
            ]);
            expect(Object.fromEntries(disposed)).toEqual({
                badge: 1,
                commitGraph: 2,
                commitInfo: 1,
                commitPanel: 1,
                messages: 1,
                conflicts: 1,
                worktrees: 1,
            });
        });

        it.each(STARTS)("%s: a newer read keeps its lists when the first fails", async (how) => {
            const { mine } = twins();
            vi.spyOn(console, "error").mockImplementation(() => undefined);
            const { held, release } = holdNextBranchRead(mine, { error: cannotRead(mine) });
            const started = startOn(how, mine);
            await held;
            const views = await open();
            await host.commands.get("intelligit.refresh")?.();
            await untilFilled(views);
            // The refresh may still be sending pages, so this asks what the start sends, not a snapshot.
            const emptied = emptiedFromNow(views);
            release();

            expect.soft(await started, "the start failed").toBeUndefined();
            await settle();
            expect.soft(emptied(), "the start empties no list").toEqual([]);
            expect.soft(told(), "the views are up to date").toEqual([]);
            await untilFilled(views);
        });

        it("says nothing when another repository became active before the error", async () => {
            const { mine, theirs } = twins();
            vi.spyOn(console, "error").mockImplementation(() => undefined);
            const { held, release } = holdNextBranchRead(mine, { error: cannotRead(mine) });
            const started = errorOf(start(mine, theirs));
            await held;
            const views = await open();
            await changeTo(theirs, views);
            await untilFilled(views);
            // The switch may still be sending pages, so this asks what the start sends, not a snapshot.
            const emptied = emptiedFromNow(views);
            release();

            expect.soft(await started, "the start failed").toBeUndefined();
            await settle();
            expect.soft(emptied(), "the start empties no list").toEqual([]);
            expect.soft(told()).toEqual([]);
            await untilCommitsOf(views.slice(0, 2), theirs);
            await untilFilled(views);
        });

        it("says nothing while another repository that became active is still read", async () => {
            const { mine, theirs } = twins();
            vi.spyOn(console, "error").mockImplementation(() => undefined);
            const first = holdNextBranchRead(mine, { error: cannotRead(mine) });
            const started = errorOf(start(mine, theirs));
            await first.held;
            const views = await open();
            const second = holdNextBranchRead(theirs);
            await focusFileOf(theirs);
            await second.held;
            first.release();

            expect.soft(await started, "the start failed").toBeUndefined();
            expect.soft(told(), "the switch tells of its own errors").toEqual([]);
            second.release();
            await untilCommitsOf(views.slice(0, 2), theirs);
            await untilFilled(views);
            expect.soft(told()).toEqual([]);
        });

        it("says it once when the open file's repository cannot be read either time", async () => {
            const { mine, theirs } = twins();
            const vscode = await import("vscode");
            const uri = vscode.Uri.file(path.join(theirs, "file.txt"));
            Object.assign(vscode.window, { activeTextEditor: { document: { uri } } });
            onTestFinished(() => {
                Object.assign(vscode.window, { activeTextEditor: undefined });
            });
            failBranches([theirs]);

            expect.soft(await errorOf(start(mine, theirs)), "the start failed").toBeUndefined();
            // The commit panel reads the branches too, so only these lines prove whose read failed.
            expect(console.error, "control: the switch read it").toHaveBeenCalledWith(
                "[IntelliGit] Failed to read the selected repository:",
                cannotRead(theirs),
            );
            expect(console.error, "control: the start read it").toHaveBeenCalledWith(
                "Initial branches refresh failed:",
                cannotRead(theirs),
            );
            expect(told()).toEqual([message(theirs)]);
        });

        it.each(STARTS)("%s: ends with an error that is not Git's", async (how) => {
            const { mine } = twins();
            vi.spyOn(console, "error").mockImplementation(() => undefined);
            const broken = new Error("cannot show the branches");
            vi.spyOn(WorktreeService.prototype, "decorateBranches").mockImplementation(() => {
                throw broken;
            });
            const ghosts = vi.spyOn(ShelfService.prototype, "cleanUpExpiredGhosts");

            expect.soft(await startOn(how, mine)).toBe(broken);
            // A failed `start` waits for nothing; its repository must not be opened in the next test.
            await vi.waitFor(
                () =>
                    expect(ghosts.mock.settledResults.map(({ type }) => type)).toEqual([
                        "fulfilled",
                    ]),
                { timeout: LONGEST_WAIT_MS },
            );
        });

        it.each(["works", "fails"])(
            "when another repository became active while the worktrees were read, and the start's read then %s",
            async (then) => {
                const { mine, theirs } = twins();
                vi.spyOn(console, "error").mockImplementation(() => undefined);
                const shown = vi.spyOn(CommitGraphViewProvider.prototype, "setBranches");
                const worktrees = holdNextWorktreeRead();
                const started = errorOf(start(mine, theirs));
                await worktrees.held;
                const views = await open();
                // The switch's read waits; the next read of `theirs` is the start's.
                let reads = 0;
                let releaseSwitch = (): void => undefined;
                const switchReleased = new Promise<void>((resolve) => (releaseSwitch = resolve));
                let switchCaught = (): void => undefined;
                const switchHeld = new Promise<void>((resolve) => (switchCaught = resolve));
                vi.spyOn(GitOps.prototype, "getBranches").mockImplementation(async function (
                    this: GitOps,
                ) {
                    const root = await this.getRepositoryRoot();
                    if (!areSameRepositoryRoot(root, theirs)) return readBranches.call(this);
                    const read = ++reads;
                    if (read === 2 && then === "fails") throw cannotRead(theirs);
                    const branches = await readBranches.call(this);
                    if (read === 1) {
                        switchCaught();
                        await switchReleased;
                    }
                    return branches;
                });
                await focusFileOf(theirs);
                await switchHeld;
                worktrees.release();

                expect.soft(await started, "the start failed").toBeUndefined();
                if (then === "fails")
                    expect(console.error, "control: the start read theirs").toHaveBeenCalledWith(
                        "Initial branches refresh failed:",
                        cannotRead(theirs),
                    );
                else expect(reads, "control: the start read theirs").toBeGreaterThanOrEqual(2);
                expect
                    .soft(told(), "the start read for a repository it no longer shows")
                    .toEqual([]);
                const mixed = shown.mock.calls.filter(
                    ([branches, worktreesShown, repoKey]) =>
                        areSameRepositoryRoot(String(repoKey), theirs) &&
                        (worktreesShown.some(({ path: shownPath }) =>
                            areSameRepositoryRoot(shownPath, mine),
                        ) ||
                            branches.some(
                                ({ worktreePath }) =>
                                    !!worktreePath && areSameRepositoryRoot(worktreePath, mine),
                            )),
                );
                expect.soft(mixed, "branches of theirs with the worktrees of mine").toEqual([]);
                releaseSwitch();
                await untilCommitsOf(views.slice(0, 2), theirs);
                await untilFilled(views);
                expect.soft(told()).toEqual([]);
            },
        );

        it("a command that was still looking for repositories gets the error of the start", async () => {
            const { mine } = twins();
            const { commands } = await import("vscode");
            // Like VS Code, which knows each command once, until it is disposed.
            const register = vi
                .spyOn(commands, "registerCommand")
                .mockImplementation((id, handler) => {
                    if (host.commands.has(id)) throw new Error(`command '${id}' already exists`);
                    host.commands.set(id, handler);
                    return { dispose: () => host.commands.delete(id) };
                });
            await startBefore(mine);
            const select = host.commands.get("intelligit.selectRepository");
            // Not a read: that one no longer ends a start.
            const broken = new Error("cannot watch");
            vi.spyOn(RefreshService.prototype, "registerFileWatchers").mockImplementation(() => {
                throw broken;
            });
            expect(await selectWith(select), "control: the start failed").toBe(broken);
            const registered = register.mock.calls.length;

            expect.soft(await selectWith(select)).toBe(broken);
            expect(register, "nothing is registered again").toHaveBeenCalledTimes(registered);
        });

        it("a command run while the start is still going gets its error too", async () => {
            const { mine } = twins();
            const { commands } = await import("vscode");
            // Like VS Code, which knows each command once, until it is disposed.
            const register = vi
                .spyOn(commands, "registerCommand")
                .mockImplementation((id, handler) => {
                    if (host.commands.has(id)) throw new Error(`command '${id}' already exists`);
                    host.commands.set(id, handler);
                    return { dispose: () => host.commands.delete(id) };
                });
            await startBefore(mine);
            const select = host.commands.get("intelligit.selectRepository");
            const last = vi.spyOn(ShelfService.prototype, "cleanUpExpiredGhosts");
            // The first read waits, so the start is still going; then the branches cannot be shown.
            const { held, release } = holdNextBranchRead(mine);
            const first = errorOf(select?.());
            await held;
            const registered = register.mock.calls.length;
            const discovery = vi.spyOn(GitOps.prototype, "getGitDirectories");
            const second = errorOf(select?.());
            await vi.waitFor(
                () => {
                    expect(discovery).toHaveBeenCalled();
                    expect(
                        discovery.mock.settledResults.every(({ type }) => type !== "incomplete"),
                    ).toBe(true);
                },
                { timeout: LONGEST_WAIT_MS },
            );
            // Time for the second command to reach the start that is still going.
            await settle();
            const broken = new Error("cannot show the branches");
            vi.spyOn(WorktreeService.prototype, "decorateBranches").mockImplementation(() => {
                throw broken;
            });
            release();

            expect.soft(await first, "control: the start failed").toBe(broken);
            expect.soft(await second).toBe(broken);
            expect(register, "nothing is registered again").toHaveBeenCalledTimes(registered);
            await vi.waitFor(
                () => expect(last.mock.settledResults.at(-1)?.type).toBe("fulfilled"),
                { timeout: LONGEST_WAIT_MS },
            );
        });

        /** The views the onboarding hands over to the repository once there is one. */
        const ONBOARDING_VIEWS = [
            "intelligit.commitGraph",
            "intelligit.sidebarGraph",
            "intelligit.commitPanel",
        ];

        /**
         * Shows the view `viewId` like VS Code does. Once closed, as by its menu's Hide, it fires
         * `onDidDispose` and then throws on use, as VS Code's own view does.
         */
        function shown(viewId: string): { close(): void; html: string[] } {
            const html: string[] = [];
            const closing = new Set<() => void>();
            const on = () => ({ dispose: () => undefined });
            let closed = false;
            const check = () => {
                if (closed) throw new Error("Webview is disposed");
            };
            const webview = {
                asWebviewUri: (uri: unknown) => uri,
                onDidReceiveMessage: on,
                postMessage: async () => !closed,
                set options(_: unknown) {
                    check();
                },
                set html(value: string) {
                    check();
                    html.push(value);
                },
            };
            host.views.get(viewId)?.resolveWebviewView(
                {
                    visible: true,
                    onDidDispose: (listener: () => void) => {
                        closing.add(listener);
                        return { dispose: () => closing.delete(listener) };
                    },
                    onDidChangeVisibility: on,
                    webview,
                    set description(_: string) {
                        check();
                    },
                    set title(_: string) {
                        check();
                    },
                },
                {},
                {},
            );
            return {
                html,
                close: () => {
                    closed = true;
                    for (const listener of [...closing]) listener();
                },
            };
        }

        it.each(ONBOARDING_VIEWS)(
            "starts when the onboarding view %s was closed",
            async (viewId) => {
                const { mine } = twins();
                await startBefore(mine);
                shown(viewId).close();

                const error = await selectWith(host.commands.get("intelligit.selectRepository"));
                expect.soft(error, "the start failed").toBeUndefined();
                expect.soft(host.commands.has("intelligit.refresh"), "refresh is there").toBe(true);
            },
        );

        // VS Code shows a view again in a new object; which arrives first is not promised.
        it.each(
            ONBOARDING_VIEWS.flatMap((viewId) => ["before", "after"].map((when) => [viewId, when])),
        )("takes over %s shown again, closed %s it was shown again", async (viewId, when) => {
            const { mine } = twins();
            await startBefore(mine);
            const first = shown(viewId);
            if (when === "before") first.close();
            const again = shown(viewId);
            if (when === "after") first.close();
            const onboarding = again.html.length;

            const error = await selectWith(host.commands.get("intelligit.selectRepository"));
            expect.soft(error, "the start failed").toBeUndefined();
            expect(again.html.length, "the repository renders the view").toBeGreaterThan(
                onboarding,
            );
            expect(again.html.at(-1), "no onboarding page is left").not.toContain(
                "onboarding-shell",
            );
        });

        it.each(ONBOARDING_VIEWS)(
            "shows the repository in %s when it is shown again after the start",
            async (viewId) => {
                const { mine } = twins();
                await startBefore(mine);
                shown(viewId).close();

                const error = await selectWith(host.commands.get("intelligit.selectRepository"));
                expect.soft(error, "the start failed").toBeUndefined();
                const again = shown(viewId);
                expect(again.html, "the view is rendered").not.toEqual([]);
                expect(again.html.at(-1), "the repository renders it").not.toContain(
                    "onboarding-shell",
                );
            },
        );

        it.each(ONBOARDING_VIEWS)(
            "starts when %s was shown twice and both views were closed",
            async (viewId) => {
                const { mine } = twins();
                await startBefore(mine);
                const first = shown(viewId);
                const second = shown(viewId);
                first.close();
                second.close();

                const error = await selectWith(host.commands.get("intelligit.selectRepository"));
                expect.soft(error, "the start failed").toBeUndefined();
                expect.soft(host.commands.has("intelligit.refresh"), "refresh is there").toBe(true);
            },
        );
    });
});

describe("The undocked tab on another repository than the active one (#546)", () => {
    type Message = (typeof host.posted)[number];

    /** Subjects of the commits the tab shows now. */
    const shownCommits = (): string[] =>
        (
            (host.posted.findLast((row) => row.type === "loadCommits")?.commits ?? []) as {
                message: string;
            }[]
        ).map((commit) => commit.message);

    /** The refresh that comes every five seconds. */
    const polls = () => vi.spyOn(RefreshService.prototype, "refreshCommitPanels");

    /** Waits for the next poll and returns what it sent the tab and asked Git for. */
    function onePoll() {
        return new Promise<{ messages: Message[]; branchReads: number; worktreeReads: number }>(
            (resolve, reject) => {
                polls().mockImplementationOnce(async function (this: RefreshService) {
                    // Counted from its first step on, or the first message could be missed.
                    const branchReads = vi.spyOn(GitOps.prototype, "getBranches").mockClear();
                    const worktreeReads = vi.spyOn(WorktreeService.prototype, "refresh");
                    worktreeReads.mockClear();
                    const sent = host.posted.length;
                    await refreshPanels.call(this).catch(reject);
                    resolve({
                        messages: host.posted.slice(sent),
                        branchReads: branchReads.mock.calls.length,
                        worktreeReads: worktreeReads.mock.calls.length,
                    });
                });
            },
        );
    }

    /** The first repository is the active one, which the graph shows; the tab shows the second. */
    async function openOnSecond(
        prepare: (mine: string) => void = () => undefined,
        ...others: string[]
    ) {
        const first = repositories();
        const second = repositories("there-before");
        git(second.mine, "branch", "own-branch");
        prepare(second.mine);
        await start(first.mine, second.mine, ...others);
        const graph = dock("intelligit.commitGraph");
        await graph.send({ type: "ready" });
        await openTab();
        await host.receive?.({ type: "selectRepository", repositoryRoot: second.mine });
        await untilShown("own-branch");
        await vi.waitFor(
            () => {
                expect(shownCommits()).toContain("there-before");
                expect(newest(graph, "loadCommits")).toBeDefined();
            },
            { timeout: LONGEST_WAIT_MS },
        );
        return { first, second, graph };
    }

    /** The next poll has read the lists of the tab, but gets no answer before `release`. */
    async function holdPoll(): Promise<() => void> {
        const reads = vi.spyOn(GitOps.prototype, "getBranches");
        const { held, release } = holdNextWorktreeRead();
        let caught = false;
        void held.then(() => (caught = true));
        await vi.waitFor(() => expect(caught, "a poll reads the tab's lists").toBe(true), {
            timeout: LONGEST_WAIT_MS,
        });
        await vi.waitFor(
            () =>
                expect(reads.mock.settledResults.map(({ type }) => type)).not.toContain(
                    "incomplete",
                ),
            { timeout: LONGEST_WAIT_MS },
        );
        // Another poll would hide what the held one does.
        polls().mockResolvedValue();
        return release;
    }

    it("shows two fetches and their commits without a click, and only there", async () => {
        const { second, graph } = await openOnSecond();
        const docked = graph.rows.length;
        for (const branch of ["fetched-first", "fetched-later"]) {
            pushBranch(second.theirs, branch);
            git(second.mine, "fetch", "-q");
        }

        await vi.waitFor(
            () => {
                expect(shown(), "the branches").toEqual(
                    expect.arrayContaining(["origin/fetched-first", "origin/fetched-later"]),
                );
                expect(shownCommits(), "the newest commit").toContain("fetched-later");
            },
            { timeout: LONGEST_WAIT_MS },
        );
        expect(graph.rows.slice(docked), "messages to the docked graph").toEqual([]);
    });

    it("drops a deleted branch that was packed", async () => {
        const { second } = await openOnSecond((mine) => git(mine, "pack-refs", "--all"));
        git(second.mine, "branch", "-q", "-D", "own-branch");

        await vi.waitFor(() => expect(shown(), "the branch").not.toContain("own-branch"), {
            timeout: LONGEST_WAIT_MS,
        });
    });

    it("shows a fetch made right before another repository became the active one", async () => {
        const { first, second, graph } = await openOnSecond();
        await changeTo(second.mine, [graph]);
        pushBranch(second.theirs, "fetched-later");
        git(second.mine, "fetch", "-q");
        await changeTo(first.mine, [graph]);

        await untilShown("origin/fetched-later");
    });

    it("costs nothing more than on the active repository when nothing changed", async () => {
        const { first, second } = await openOnSecond();
        const types = ({ messages }: { messages: { type: string }[] }) =>
            messages.map(({ type }) => type);
        await onePoll();
        const other = await onePoll();
        const again = await onePoll();
        expect(again.messages, "the page is sent the same once more").toEqual(other.messages);
        expect(shown()).toContain("own-branch");

        await host.receive?.({ type: "selectRepository", repositoryRoot: first.mine });
        await vi.waitFor(() => expect(shown()).toEqual(["main", "origin/main"]), {
            timeout: LONGEST_WAIT_MS,
        });
        await onePoll();
        const active = await onePoll();
        expect(types(other)).toEqual(types(active));
        expect(other.branchReads, "branch reads").toBe(active.branchReads);
        expect([other.worktreeReads, active.worktreeReads], "worktree reads").toEqual([1, 0]);
        await host.receive?.({ type: "selectRepository", repositoryRoot: second.mine });
        await untilShown("own-branch");
    });

    it("sends the branches of a poll before its commits", async () => {
        const { second } = await openOnSecond();
        const release = await holdPoll();
        const before = host.posted.length;
        await settle();
        expect(
            host.posted.slice(before).map(({ type }) => type),
            "sent while the branches are read",
        ).toEqual([]);
        pushBranch(second.theirs, "fetched-later");
        git(second.mine, "fetch", "-q");
        release();
        await vi.waitFor(() => expect(shownCommits()).toContain("fetched-later"), {
            timeout: LONGEST_WAIT_MS,
        });

        expect(host.posted.slice(before).map(({ type }) => type)).toEqual(
            expect.arrayContaining(["setBranches", "loadCommits"]),
        );
        expect(host.posted[before].type).toBe("setBranches");
    });

    it.each([
        [
            "another one is selected",
            (first: string) => host.receive?.({ type: "selectRepository", repositoryRoot: first }),
        ],
        [
            "it leaves the workspace",
            () => {
                host.folders = host.folders.slice(0, 1);
                return host.changeFolders?.();
            },
        ],
    ])("sends nothing late of its repository when %s during a poll", async (_name, leave) => {
        const { first } = await openOnSecond();
        const release = await holdPoll();
        // All of them: the docked views read it as well, and may do so before the tab.
        const load = holdNextBranchRead(first.mine, { all: true });
        void leave(first.mine);
        await vi.waitFor(
            () =>
                expect(
                    host.posted.findLast(({ type }) => type === "repositories")
                        ?.selectedRepositoryRoot,
                ).toBe(first.mine),
            { timeout: LONGEST_WAIT_MS },
        );
        await load.held;
        const before = shownLists().length;
        release();
        await settle();
        expect(shownLists().slice(before), "lists sent before the new one is there").toEqual([]);
        load.release();
        await vi.waitFor(() => expect(shown()).toEqual(["main", "origin/main"]), {
            timeout: LONGEST_WAIT_MS,
        });
        await settle();

        for (const list of shownLists().slice(before))
            expect(list).toEqual(["main", "origin/main"]);
    });

    it("ignores a poll that began before the tab was closed and opened again", async () => {
        const { second } = await openOnSecond();
        const release = await holdPoll();
        git(second.mine, "branch", "-m", "own-branch", "renamed");
        host.closeTab?.();
        host.posted.length = 0;
        const pages = vi.spyOn(GitOps.prototype, "getLog").mockClear();
        release();
        await settle();
        expect(pages.mock.calls, "commits read for a closed tab").toEqual([]);
        await openTab();
        await untilShown("renamed");
    });

    it("keeps the list of a new tab when a poll for the closed one ends later", async () => {
        const { second } = await openOnSecond();
        const release = await holdPoll();
        git(second.mine, "branch", "-m", "own-branch", "renamed");
        host.closeTab?.();
        host.posted.length = 0;
        await openTab();
        await untilShown("renamed");
        release();
        await settle();

        for (const list of shownLists()) expect(list).not.toContain("own-branch");
        expect(await checkout("renamed", second.mine)).toContain("Checked out renamed");
    });

    it("keeps the newer list when an older poll ends after it", async () => {
        const { second, graph } = await openOnSecond();
        const release = await holdPoll();
        git(second.mine, "branch", "newer");
        await changeTo(second.mine, [graph]);
        await untilShown("newer");
        const before = shownLists().length;
        release();
        await vi.waitFor(() => expect(shownLists().length).toBeGreaterThan(before), {
            timeout: LONGEST_WAIT_MS,
        });
        await settle();

        for (const list of shownLists().slice(before))
            expect(list, "a list sent after the newer one").toContain("newer");
        expect(await checkout("newer", second.mine)).toContain("Checked out newer");
    });

    it("keeps the list when it cannot be read once, and the commits still come", async () => {
        const { second } = await openOnSecond();
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await onePoll();
        pushBranch(second.theirs, "fetched-later");
        git(second.mine, "fetch", "-q");
        host.notices.length = 0;
        const before = host.posted.length;
        const refused = Promise.reject(new Error("cannot read branches"));
        refused.catch(() => undefined);
        holdNextBranchRead(second.mine, { start: refused });
        await untilShown("origin/fetched-later");

        const sent = host.posted.slice(before);
        const lists = sent.filter(({ type }) => type === "setBranches");
        expect(JSON.stringify(lists[0].branches), "the old list").toContain("own-branch");
        expect(JSON.stringify(lists[0].branches), "the list of the refused read").not.toContain(
            "fetched-later",
        );
        const commits = sent.findIndex(
            (row) =>
                row.type === "loadCommits" && JSON.stringify(row.commits).includes("fetched-later"),
        );
        const branches = sent.findIndex(
            (row) =>
                row.type === "setBranches" &&
                JSON.stringify(row.branches).includes("fetched-later"),
        );
        expect(commits, "the commits come before the next read of the branches").toBeLessThan(
            branches,
        );
        expect(host.notices).toEqual([]);
        expect(log.mock.calls.flat().map(String)).toContain("Error: cannot read branches");
    });

    /** The next poll waits for the branches of `repo`, which it cannot read once this is called. */
    async function pollThatFailsLater(repo: string): Promise<() => void> {
        await onePoll();
        let refuse = (_error: Error): void => undefined;
        const refused = new Promise<void>((_, reject) => (refuse = reject));
        // It may be refused before the read that waits for it listens.
        refused.catch(() => undefined);
        const worktreeReads = vi.spyOn(WorktreeService.prototype, "refresh").mockClear();
        holdNextBranchRead(repo, { start: refused });
        await vi.waitFor(() => expect(worktreeReads).toHaveBeenCalled(), {
            timeout: LONGEST_WAIT_MS,
        });
        polls().mockResolvedValue();
        return () => refuse(new Error("cannot read branches"));
    }

    it("reads nothing more for a tab that was closed before its poll failed", async () => {
        const { second } = await openOnSecond();
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const refuse = await pollThatFailsLater(second.mine);
        host.closeTab?.();
        const pages = vi.spyOn(GitOps.prototype, "getLog").mockClear();
        refuse();
        await settle();

        expect(log.mock.calls.flat().map(String)).toContain("Error: cannot read branches");
        expect(pages.mock.calls, "commits read for a closed tab").toEqual([]);
    });

    it("sends nothing for the poll that cannot read while another repository loads", async () => {
        const { first, second } = await openOnSecond();
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const refuse = await pollThatFailsLater(second.mine);
        // Only this one: a wrong list would come after a read of its own.
        const load = holdNextBranchRead(first.mine);
        void host.receive?.({ type: "selectRepository", repositoryRoot: first.mine });
        await load.held;
        const before = shownLists().length;
        refuse();
        await settle();

        expect(log.mock.calls.flat().map(String)).toContain("Error: cannot read branches");
        expect(shownLists().slice(before), "lists sent before the new one is there").toEqual([]);
        load.release();
        await vi.waitFor(() => expect(shown()).toEqual(["main", "origin/main"]), {
            timeout: LONGEST_WAIT_MS,
        });
    });

    /** Folders of the worktrees in every message that lists `branch`. */
    const worktreesWith = (branch: string, messages: Message[] = host.posted) =>
        messages
            .filter(
                ({ type, branches }) =>
                    type === "setBranches" &&
                    (branches as Branch[]).some(({ name }) => name === branch),
            )
            .map(({ worktrees }) =>
                (worktrees as { path: string }[]).map((tree) => path.basename(tree.path)),
            );
    const addWorktree = (mine: string) =>
        void git(mine, "worktree", "add", "-q", "-b", "side", "../side");
    const refuseNextWorktreeRead = () =>
        vi
            .spyOn(WorktreeService.prototype, "refresh")
            .mockRejectedValueOnce(new Error("cannot read worktrees"));

    it("keeps the worktrees when they cannot be read once, and still shows a branch", async () => {
        const { second } = await openOnSecond(addWorktree);
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await onePoll();
        git(second.mine, "branch", "made-later");
        host.notices.length = 0;
        refuseNextWorktreeRead();
        const { messages } = await onePoll();

        expect(log.mock.calls.flat().map(String)).toContain("Error: cannot read worktrees");
        expect(worktreesWith("made-later", messages), "worktrees").toEqual([["mine", "side"]]);
        const sent = messages.find(({ type }) => type === "setBranches")?.branches as Branch[];
        expect(sent.find(({ name }) => name === "side")?.isCheckedOutInWorktree).toBe(true);
        expect(host.notices).toEqual([]);
    });

    it("shows a new worktree, also when a later poll could not read them", async () => {
        const { second } = await openOnSecond();
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const poll = polls();
        await onePoll();
        addWorktree(second.mine);
        const release = await holdPoll();
        const later = holdNextBranchRead(second.mine);
        refuseNextWorktreeRead();
        const refreshed = refreshPanels.call(poll.mock.contexts.at(-1) as RefreshService);
        await later.held;
        release();
        await untilShown("side");
        expect(worktreesWith("side").at(-1), "worktrees of the first").toEqual(["mine", "side"]);
        later.release();
        await refreshed;

        expect(worktreesWith("side").at(-1), "worktrees after both").toEqual(["mine", "side"]);
    });

    it("does not keep the worktrees of the repository that was selected before", async () => {
        const third = repositories("only-in-third");
        await openOnSecond(addWorktree, third.mine);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        await onePoll();
        const load = holdNextBranchRead(third.mine);
        void host.receive?.({ type: "selectRepository", repositoryRoot: third.mine });
        await load.held;
        refuseNextWorktreeRead();
        await untilShown("origin/only-in-third");
        load.release();
        await settle();

        for (const worktrees of worktreesWith("origin/only-in-third"))
            expect(["", "mine"], "worktrees").toContain(worktrees.join());
    });

    it("keeps a newer list that comes while a poll prepares to send its own", async () => {
        const { second, graph } = await openOnSecond();
        const release = await holdPoll();
        const prepare = IconThemeService.prototype.initIconThemeData;
        let goOn = (): void => undefined;
        const wait = new Promise<void>((resolve) => (goOn = resolve));
        const prepared = vi
            .spyOn(IconThemeService.prototype, "initIconThemeData")
            .mockImplementationOnce(async function (this: IconThemeService) {
                await wait;
                return prepare.call(this);
            });
        prepared.mockClear();
        release();
        await vi.waitFor(() => expect(prepared).toHaveBeenCalled(), { timeout: LONGEST_WAIT_MS });
        git(second.mine, "branch", "newer");
        await changeTo(second.mine, [graph]);
        await untilShown("newer");
        const before = shownLists().length;
        goOn();
        await settle();

        for (const list of shownLists().slice(before))
            expect(list, "a list sent after the newer one").toContain("newer");
        await host.receive?.({ type: "refresh", repositoryRoot: second.mine });
        await settle();
        expect(shown(), "the list the tab keeps").toContain("newer");
    });

    it("never names the current branch of the repository that was selected before", async () => {
        const { first } = await openOnSecond((mine) => git(mine, "checkout", "-q", "own-branch"));
        const release = await holdPoll();
        const readRemotes = GitOps.prototype.getRemotes;
        let goOn = (): void => undefined;
        const wait = new Promise<void>((resolve) => (goOn = resolve));
        const remotes = vi.spyOn(GitOps.prototype, "getRemotes").mockClear();
        remotes.mockImplementationOnce(async function (this: GitOps) {
            const names = await readRemotes.call(this);
            await wait;
            return names;
        });
        release();
        await vi.waitFor(() => expect(remotes).toHaveBeenCalled(), { timeout: LONGEST_WAIT_MS });
        await host.receive?.({ type: "selectRepository", repositoryRoot: first.mine });
        await vi.waitFor(() => expect(shown()).toEqual(["main", "origin/main"]), {
            timeout: LONGEST_WAIT_MS,
        });
        const before = host.posted.length;
        goOn();
        await settle();

        const named = host.posted
            .slice(before)
            .filter(({ type }) => type === "setBranches")
            .map(({ currentBranchName }) => currentBranchName);
        expect(named, "current branch next to the new list").not.toContain("own-branch");
    });

    it("tells an open comparison of a renamed current branch, and of nothing else", async () => {
        const { second } = await openOnSecond();
        const banner = () =>
            host.posted.findLast(({ type }) => type === "setCompare")?.compare as
                { current: string } | undefined;
        await host.receive?.({
            type: "compareWithCurrent",
            branchName: "own-branch",
            isRemote: false,
            repositoryRoot: second.mine,
        });
        expect(banner()?.current).toBe("main");
        await onePoll();
        const { messages } = await onePoll();
        expect(messages.map(({ type }) => type)).toContain("setBranches");
        expect(
            messages.map(({ type }) => type),
            "messages of a poll that found nothing new",
        ).not.toContain("setCompare");
        git(second.mine, "branch", "-m", "main", "renamed");

        await vi.waitFor(() => expect(banner()?.current, "the banner").toBe("renamed"), {
            timeout: LONGEST_WAIT_MS,
        });
    });
});

/** Adds a commit that only `repo` has. */
function ownCommit(repo: string): string {
    writeFileSync(path.join(repo, "own.txt"), "a\nb\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "own");
    return git(repo, "rev-parse", "HEAD");
}
