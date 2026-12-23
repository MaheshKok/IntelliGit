import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const host = vi.hoisted(() => ({
    commands: new Map<string, (...args: unknown[]) => unknown>(),
    folders: [] as { uri: unknown; name: string; index: number }[],
    posted: [] as (Record<string, unknown> & { type: string })[],
    receive: undefined as ((message: unknown) => unknown) | undefined,
    notices: [] as string[],
    views: new Map<string, { resolveWebviewView(...args: unknown[]): unknown }>(),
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
    const notice = (level: string) => async (message: string) => {
        host.notices.push(`${level}: ${message}`);
    };
    const settings = new Map<string, unknown>();
    const panel = () => {
        const disposed = new EventEmitter();
        const received = new EventEmitter();
        host.receive = (message) => received.fire(message);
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
            showErrorMessage: notice("error"),
            showWarningMessage: notice("warning"),
            showInformationMessage: notice("info"),
            // Undocking asks where to: the first answer is a tab.
            showQuickPick: async (items: unknown[], options?: { placeHolder?: string }) => {
                host.notices.push(`pick: ${options?.placeHolder}`);
                return items[0];
            },
            showInputBox: async () => void host.notices.push("input"),
            withProgress: async (_options: unknown, task: (...args: unknown[]) => unknown) =>
                task(
                    { report: () => undefined },
                    { isCancellationRequested: false, onCancellationRequested: disposable },
                ),
            registerWebviewViewProvider: (id: string, provider: never) => {
                host.views.set(id, provider);
                return disposable();
            },
        }),
        workspace: fill({
            get workspaceFolders() {
                return host.folders;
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
            executeCommand: async (id: string, ...args: unknown[]) =>
                host.commands.get(id)?.(...args),
        },
        languages: fill({}),
        env: fill({ language: "en", appName: "test", clipboard: {} }),
        extensions: fill({ all: [], getExtension: () => undefined }),
        authentication: fill({ getSession: async () => undefined }),
        l10n: {
            t: (message: string, values: Record<string, unknown> = {}) =>
                message.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? `{${key}}`)),
        },
        Uri: {
            file: (value: string) => uri(value),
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
import { activate } from "../../../src/extension";
import { GitOps } from "../../../src/git/operations";
import { publishRepositoryWorkingTreeChange } from "../../../src/services/repositoryChangeEvents";
import { BRANCH_ACTION_VALUES } from "../../../src/webviews/protocol/commitGraphTypes";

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
    git(base, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(base, "clone", "-q", "origin.git", "theirs");
    const theirs = path.join(base, "theirs");
    writeFileSync(path.join(theirs, "file.txt"), "one\n");
    git(theirs, "checkout", "-q", "-B", "main");
    git(theirs, "add", ".");
    git(theirs, "commit", "-qm", "first");
    git(theirs, "push", "-q", "-u", "origin", "main");
    for (const branch of branches) pushBranch(theirs, branch);
    git(base, "clone", "-q", "origin.git", "mine");
    return { theirs, mine: path.join(base, "mine") };
}

function pushBranch(theirs: string, branch: string): void {
    git(theirs, "checkout", "-q", "-b", branch, "main");
    writeFileSync(path.join(theirs, "file.txt"), `${branch}\n`);
    git(theirs, "commit", "-qam", branch);
    git(theirs, "push", "-q", "origin", branch);
}

/** Starts the real extension on `folders`, with the first one as the active repository. */
async function start(...folders: string[]): Promise<void> {
    const memento = (...entries: [string, unknown][]) => {
        const values = new Map(entries);
        return {
            get: (key: string, fallback?: unknown) =>
                values.has(key) ? values.get(key) : fallback,
            update: async (key: string, value: unknown) => void values.set(key, value),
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
}

/** Opens the undocked tab of the running extension. */
async function openTab(): Promise<void> {
    await host.commands.get("intelligit.openUndocked")?.();
    await vi.waitFor(() => expect(shown()).not.toEqual([]), { timeout: 10_000 });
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
    await vi.waitFor(() => expect(shown()).toContain(name), { timeout: 10_000 });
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
        .waitFor(() => expect(host.notices).not.toEqual([]), { timeout: 5_000 })
        .catch(() => undefined);
    return host.notices[0] ?? "nothing";
}

function checkout(branchName: string, repositoryRoot: string): Promise<string> {
    return click({ type: "branchAction", action: "checkout", branchName, repositoryRoot });
}

const readBranches = GitOps.prototype.getBranches;

/**
 * Holds the next branch read of `repoRoot` after Git answered it, so its answer is older than
 * anything read before `release`. `skip` lets that many reads pass first.
 */
function holdNextBranchRead(
    repoRoot: string,
    skip = 0,
): { held: Promise<void>; release: () => void } {
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    let caught = (): void => undefined;
    const held = new Promise<void>((resolve) => (caught = resolve));
    let waiting = skip + 1;
    vi.spyOn(GitOps.prototype, "getBranches").mockImplementation(async function (this: GitOps) {
        const mine =
            waiting > 0 && (await this.getRepositoryRoot()) === repoRoot && --waiting === 0;
        const branches = await readBranches.call(this);
        if (mine) {
            caught();
            await released;
        }
        return branches;
    });
    return { held, release };
}

/** Time for a released or refused refresh to reach the tab, had it been going to. */
function settle(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 1_000));
}

const MISSING = "The selected branch is no longer available. Refresh the repository and try again.";

afterEach(async () => {
    vi.restoreAllMocks();
    for (const subscription of subscriptions.splice(0)) await subscription.dispose();
    host.commands.clear();
    host.views.clear();
    host.posted.length = 0;
    host.notices.length = 0;
});

// Not after each test: its extension may still read them and would tell the next test of errors.
afterAll(() => removeScratchDirectories(...scratch));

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
                repositoryRoot: mine,
            });
            expect(told, action).toBe(`error: Branch action failed: ${MISSING}`);
        }
        expect(git(mine, "for-each-ref")).toBe(refs);
        expect(git(mine, "branch", "--show-current")).toBe("main");
    });

    it.each([
        ["the same branch: Git runs once", BRANCH, 1],
        ["another branch: it is checked out next", "other", 2],
    ])("takes a second click while Git works, %s", async (_name, second, gitRuns) => {
        const { mine } = repositories(BRANCH, "other");
        const log = path.join(path.dirname(mine), "checkouts.log");
        writeFileSync(log, "");
        // Git runs this at the end of a checkout and waits for it.
        writeFileSync(
            path.join(mine, ".git", "hooks", "post-checkout"),
            "#!/bin/sh\necho run >> ../checkouts.log\nsleep 1\n",
            { mode: 0o755 },
        );
        const runs = () => readFileSync(log, "utf8").split("\n").length - 1;
        await start(mine);
        await openTab();
        const run = (name: string) =>
            host.commands.get("intelligit.checkout")?.({ branch: { name }, repositoryRoot: mine });

        const first = run(`origin/${BRANCH}`);
        await vi.waitFor(() => expect(runs()).toBe(1), { timeout: 10_000 });
        await Promise.all([first, run(`origin/${second}`)]);

        expect(runs()).toBe(gitRuns);
        expect(git(mine, "branch", "--show-current")).toBe(second);
        expect(host.notices.filter((notice) => notice.startsWith("error"))).toEqual([]);
        expect(host.notices.join()).toContain(`Checked out ${second}`);
    });

    it("goes back to a branch while Git still works on its first checkout", async () => {
        const { mine } = repositories(BRANCH);
        await start(mine);
        await openTab();
        await settle();
        const { held, release } = holdNextBranchRead(mine);
        const first = checkout(`origin/${BRANCH}`, mine);
        await held;
        expect(await checkout("main", mine)).toContain("Checked out main");

        expect(await checkout(`origin/${BRANCH}`, mine)).toContain(`Checked out ${BRANCH}`);
        expect(git(mine, "branch", "--show-current")).toBe(BRANCH);
        release();
        await first;
    });

    it("goes back to a branch left in a terminal while the lists still refresh", async () => {
        const { mine } = repositories(BRANCH);
        await start(mine);
        await openTab();
        await settle();
        const { held, release } = holdNextBranchRead(mine, 1);
        expect(await checkout(`origin/${BRANCH}`, mine)).toContain(`Checked out ${BRANCH}`);
        await held;
        git(mine, "checkout", "-q", "main");

        expect(await checkout(`origin/${BRANCH}`, mine)).toContain(`Checked out ${BRANCH}`);
        expect(git(mine, "branch", "--show-current")).toBe(BRANCH);
        release();
    });

    it("starts one checkout for two clicks also when an older checkout ends between them", async () => {
        const { mine } = repositories(BRANCH, "other");
        await start(mine);
        await openTab();
        await settle();
        const run = (name: string) =>
            host.commands.get("intelligit.checkout")?.({ branch: { name }, repositoryRoot: mine });
        const refresh = holdNextBranchRead(mine, 1);
        const older = run(`origin/${BRANCH}`);
        await refresh.held;
        const newer = holdNextBranchRead(mine);
        const clicks = [run("origin/other")];
        await newer.held;
        refresh.release();
        await older;
        clicks.push(run("origin/other"));
        newer.release();
        await Promise.all(clicks);

        expect(host.notices.filter((notice) => notice.startsWith("error"))).toEqual([]);
        expect(git(mine, "branch", "--show-current")).toBe("other");
    });

    it("runs another action on a branch whose checkout still runs", async () => {
        const { mine } = repositories(BRANCH);
        await start(mine);
        const item = { branch: { name: `origin/${BRANCH}` }, repositoryRoot: mine };

        await Promise.all([
            host.commands.get("intelligit.checkout")?.(item),
            host.commands.get("intelligit.newBranchFrom")?.(item),
        ]);

        expect(host.notices).toContain("input");
    });

    it("runs checkouts of another branch and another repository beside a running one", async () => {
        const first = repositories(BRANCH);
        const second = repositories(BRANCH);
        await start(first.mine, second.mine);
        const run = (name: string, repositoryRoot: string) =>
            host.commands.get("intelligit.checkout")?.({ branch: { name }, repositoryRoot });

        const [missing] = await Promise.allSettled([
            run("origin/not-here", first.mine),
            run(`origin/${BRANCH}`, first.mine),
            run(`origin/${BRANCH}`, second.mine),
        ]);

        expect(missing.status).toBe("rejected");
        expect(git(first.mine, "branch", "--show-current")).toBe(BRANCH);
        expect(git(second.mine, "branch", "--show-current")).toBe(BRANCH);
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
            timeout: 10_000,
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
