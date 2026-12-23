import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const host = vi.hoisted(() => ({
    commands: new Map<string, (...args: unknown[]) => unknown>(),
    folders: [] as { uri: unknown; name: string; index: number }[],
    posted: [] as (Record<string, unknown> & { type: string })[],
    receive: undefined as ((message: unknown) => unknown) | undefined,
    notices: [] as string[],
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
            // The only pick these tests reach asks where to undock; the first answer is a tab.
            showQuickPick: async (items: unknown[]) => items[0],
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

import { activate } from "../../../src/extension";
import { publishRepositoryWorkingTreeChange } from "../../../src/services/repositoryChangeEvents";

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

/** Starts the real extension on `folders` and opens the undocked tab. */
async function openTab(...folders: string[]): Promise<void> {
    const memento = () => {
        const values = new Map<string, unknown>();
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
        workspaceState: memento(),
        secrets: { get: async () => undefined, onDidChange: () => ({ dispose: () => undefined }) },
        asAbsolutePath: (value: string) => path.join(process.cwd(), value),
    } as never);
    await host.commands.get("intelligit.openUndocked")?.();
    await vi.waitFor(() => expect(shown()).not.toEqual([]), 10_000);
    host.notices.length = 0;
}

/** Branch names the tab shows now. */
function shown(): string[] {
    const last = host.posted.findLast((message) => message.type === "setBranches");
    return ((last?.branches ?? []) as { name: string }[]).map((branch) => branch.name);
}

/** A colleague pushes `branch` and the user fetches it while the tab is open. */
function fetchNewBranch({ mine, theirs }: { mine: string; theirs: string }, branch: string): void {
    pushBranch(theirs, branch);
    git(mine, "fetch", "-q");
    // The file watcher reports the same change; saying it here keeps the test off its timing.
    publishRepositoryWorkingTreeChange({ repoRoot: mine, source: "git-refs" });
}

/** Clicks Checkout in the tab and returns what the user is told, or "nothing". */
async function checkout(branchName: string, repositoryRoot: string): Promise<string> {
    host.notices.length = 0;
    await host.receive?.({ type: "branchAction", action: "checkout", branchName, repositoryRoot });
    await vi
        .waitFor(() => expect(host.notices).not.toEqual([]), { timeout: 5_000 })
        .catch(() => undefined);
    return host.notices[0] ?? "nothing";
}

afterEach(async () => {
    for (const subscription of subscriptions.splice(0)) await subscription.dispose();
    host.commands.clear();
    host.posted.length = 0;
    await removeScratchDirectories(...scratch.splice(0));
});

describe("Checkout on a remote branch in the undocked tab (#480)", () => {
    it("checks out a branch that was there when the tab opened", async () => {
        const { mine } = repositories(BRANCH);
        await openTab(mine);

        expect(await checkout(`origin/${BRANCH}`, mine)).toContain(`Checked out ${BRANCH}`);
        expect(git(mine, "branch", "--show-current")).toBe(BRANCH);
        expect(git(mine, "rev-parse", "--abbrev-ref", "@{u}")).toBe(`origin/${BRANCH}`);
    });

    it("checks out a branch that a fetch brought in while the tab was open", async () => {
        const clones = repositories();
        await openTab(clones.mine);
        fetchNewBranch(clones, BRANCH);
        await vi.waitFor(() => expect(shown()).toContain(`origin/${BRANCH}`), { timeout: 10_000 });

        expect(await checkout(`origin/${BRANCH}`, clones.mine)).toContain(`Checked out ${BRANCH}`);
        expect(git(clones.mine, "branch", "--show-current")).toBe(BRANCH);
        expect(git(clones.mine, "rev-parse", "--abbrev-ref", "@{u}")).toBe(`origin/${BRANCH}`);
    });

    it("says why when the clicked branch is not in the selected repository", async () => {
        const { mine } = repositories();
        await openTab(mine);

        expect(await checkout("origin/not-here", mine)).toMatch(/^error: /);
        expect(git(mine, "branch", "--show-current")).toBe("main");
    });

    it("keeps showing the selected repository's branches when another one is fetched", async () => {
        const first = repositories();
        const second = repositories(BRANCH);
        await openTab(first.mine, second.mine);
        await host.receive?.({ type: "selectRepository", repositoryRoot: second.mine });
        await vi.waitFor(() => expect(shown()).toContain(`origin/${BRANCH}`), { timeout: 10_000 });
        const before = host.posted.length;
        fetchNewBranch(first, "only-in-first");
        // Long enough for the 500 ms refresh delay and the Git reads behind it.
        await vi
            .waitFor(() => expect(shown()).toContain("origin/only-in-first"), { timeout: 4_000 })
            .catch(() => undefined);

        expect(host.posted.length).toBeGreaterThan(before);
        expect(shown()).toContain(`origin/${BRANCH}`);
        expect(shown()).not.toContain("origin/only-in-first");
    });
});
