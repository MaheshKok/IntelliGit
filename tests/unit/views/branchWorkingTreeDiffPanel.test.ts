import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

type Listener = (event: { repoRoot: string; source: string; unsaved?: boolean }) => void;

const mocks = vi.hoisted(() => ({
    panels: [] as Array<{
        messages: Array<{ type: string } & Record<string, unknown>>;
        receive: (value: unknown) => Promise<void>;
        close: () => void;
        changeView: () => void;
        panel: { visible: boolean; reveal: ReturnType<typeof vi.fn> };
    }>,
    listeners: [] as Listener[],
    openDiff: vi.fn(async () => undefined),
    /** Runs before each branch ↔ index read; a test can make one wait. */
    revisionIndexReads: vi.fn(async () => undefined),
    /** Runs before each full line count; a test can make one fail or wait. */
    beforeFullCount: vi.fn(async () => undefined),
    /** Runs before each index-side line count; a test can make one fail. */
    beforeIndexSideCount: vi.fn(async () => undefined),
}));

vi.mock("vscode", () => ({
    ViewColumn: { Active: -1 },
    Uri: { joinPath: (base: unknown) => base, file: (fsPath: string) => ({ fsPath }) },
    l10n: {
        t: (value: string, args: Record<string, string> = {}) =>
            value.replace(/\{(\w+)\}/g, (match, name: string) => args[name] ?? match),
    },
    window: {
        createWebviewPanel: () => {
            const state = {
                messages: [] as Array<{ type: string } & Record<string, unknown>>,
                receive: async (_value: unknown) => {},
                close: () => {},
                changeView: () => {},
                panel: undefined as unknown as {
                    visible: boolean;
                    reveal: ReturnType<typeof vi.fn>;
                },
            };
            const panel = {
                title: "",
                visible: true,
                reveal: vi.fn(),
                onDidDispose: (fn: () => void) => {
                    state.close = fn;
                    return { dispose() {} };
                },
                onDidChangeViewState: (fn: () => void) => {
                    state.changeView = fn;
                    return { dispose() {} };
                },
                webview: {
                    html: "",
                    onDidReceiveMessage: (fn: typeof state.receive) => {
                        state.receive = fn;
                        return { dispose() {} };
                    },
                    postMessage: async (value: { type: string }) => {
                        state.messages.push(value);
                        return true;
                    },
                },
            };
            state.panel = panel;
            mocks.panels.push(state);
            return panel;
        },
    },
}));
vi.mock("../../../src/views/webviewHtml", () => ({ buildWebviewShellHtml: () => "html" }));
vi.mock("../../../src/views/shared/IconThemeService", () => ({
    IconThemeService: class {
        attachWebview(): void {}
        dispose(): void {}
        async initIconThemeData(): Promise<void> {}
        async decorateFilePaths<T>(items: T[]): Promise<T[]> {
            return items;
        }
        async getFolderIconsByPaths(): Promise<Record<string, never>> {
            return {};
        }
        getThemeData() {
            return { folderIcons: {}, iconFonts: [] };
        }
    },
}));
vi.mock("../../../src/services/diffService", () => ({
    openRevisionWorkingTreeFileDiff: mocks.openDiff,
}));
vi.mock("../../../src/services/repositoryChangeEvents", () => ({
    subscribeToRepositoryWorkingTreeChanges: (_root: string, listener: Listener) => {
        mocks.listeners.push(listener);
        return { dispose() {}, rebind() {} };
    },
}));
vi.mock("../../../src/git/branchWorkingTreeDiff", async () => {
    const actual = await vi.importActual<typeof import("../../../src/git/branchWorkingTreeDiff")>(
        "../../../src/git/branchWorkingTreeDiff",
    );
    return {
        ...actual,
        readRevisionIndexDiff: async (...args: Parameters<typeof actual.readRevisionIndexDiff>) => {
            await mocks.revisionIndexReads();
            return actual.readRevisionIndexDiff(...args);
        },
        readIndexSideDiffStats: async (
            ...args: Parameters<typeof actual.readIndexSideDiffStats>
        ) => {
            await mocks.beforeIndexSideCount();
            return actual.readIndexSideDiffStats(...args);
        },
        readAllWorkingTreeDiffStats: async (
            ...args: Parameters<typeof actual.readAllWorkingTreeDiffStats>
        ) => {
            await mocks.beforeFullCount();
            return actual.readAllWorkingTreeDiffStats(...args);
        },
    };
});

import { BranchWorkingTreeDiffPanel } from "../../../src/views/BranchWorkingTreeDiffPanel";

const execFileAsync = promisify(execFile);
const directories: string[] = [];

afterEach(async () => {
    for (const hook of [
        mocks.revisionIndexReads,
        mocks.beforeFullCount,
        mocks.beforeIndexSideCount,
    ]) {
        hook.mockReset();
        hook.mockImplementation(async () => undefined);
    }
    mocks.panels.forEach((panel) => panel.close());
    mocks.panels.length = 0;
    mocks.listeners.length = 0;
    vi.clearAllMocks();
    await removeScratchDirectories(...directories.splice(0));
});

async function git(root: string, args: string[]): Promise<string> {
    return (await execFileAsync("git", args, { cwd: root })).stdout;
}

async function repository(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "intelligit-worktree-panel-"));
    directories.push(root);
    await git(root, ["init", "-q", "-b", "main"]);
    await git(root, ["config", "user.name", "Test User"]);
    await git(root, ["config", "user.email", "test@example.invalid"]);
    await writeFile(path.join(root, "a.txt"), "one\n");
    await writeFile(path.join(root, "b.txt"), "two\n");
    await git(root, ["add", "-A"]);
    await git(root, ["commit", "-q", "-m", "base"]);
    await git(root, ["branch", "feature"]);
    await writeFile(path.join(root, "a.txt"), "one\nmore\n");
    return root;
}

/** Edits enough tracked files that the host counts lines with one full read. */
async function editMany(root: string, count = 40): Promise<void> {
    for (let index = 0; index < count; index++)
        await writeFile(path.join(root, `bulk-${index}.txt`), `bulk ${index}\n`);
    await git(root, ["add", "-A"]);
    await git(root, ["commit", "-q", "-m", "bulk"]);
    await git(root, ["branch", "-f", "feature"]);
    for (let index = 0; index < count; index++)
        await writeFile(path.join(root, `bulk-${index}.txt`), `bulk ${index}\nedited\n`);
}

function statsResults(panel: (typeof mocks.panels)[number]) {
    return panel.messages.filter((message) => message.type === "worktreeDiffStatsResult") as Array<{
        generation: number;
        stats: Array<[string, number, number]>;
    }>;
}

/** Makes the next call of `hook` wait until the returned function is called. */
function holdNext(hook: ReturnType<typeof vi.fn>): () => void {
    let release: () => void = () => undefined;
    hook.mockImplementationOnce(
        () => new Promise<undefined>((resolve) => (release = () => resolve(undefined))),
    );
    return () => release();
}

async function until(check: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (!check()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

function lists(panel: (typeof mocks.panels)[number]) {
    return panel.messages.filter((message) => message.type === "worktreeDiffState") as Array<{
        state: {
            generation: number;
            branch: string;
            files: Array<{ path: string; status: string; additions?: number }>;
        };
    }>;
}

async function openReady(root: string) {
    await BranchWorkingTreeDiffPanel.open({
        extensionUri: {} as never,
        repoRoot: root,
        branch: { name: "feature", ref: "refs/heads/feature" },
    });
    const panel = mocks.panels.at(-1)!;
    await panel.receive({ type: "worktreeDiffReady" });
    await until(() => lists(panel).length > 0, "the first list");
    return panel;
}

describe("branch ↔ working-tree panel host", () => {
    it("lists the differences and their line counts once the webview is ready", async () => {
        const root = await repository();
        const panel = await openReady(root);
        const [first] = lists(panel);
        expect(first.state.branch).toBe("feature");
        expect(first.state.files.map(({ path: file, status }) => ({ file, status }))).toEqual([
            { file: "a.txt", status: "M" },
        ]);
        await until(
            () => panel.messages.some((message) => message.type === "worktreeDiffStatsResult"),
            "line counts",
        );
        expect(panel.messages.find((m) => m.type === "worktreeDiffStatsResult")).toMatchObject({
            generation: first.state.generation,
            stats: [["a.txt", 1, 0]],
        });
    });

    it("reuses branch ↔ index for a working-tree edit and re-reads it for an index change", async () => {
        const root = await repository();
        const panel = await openReady(root);
        expect(mocks.revisionIndexReads).toHaveBeenCalledTimes(1);
        await writeFile(path.join(root, "b.txt"), "two\nedited\n");
        mocks.listeners.forEach((listener) =>
            listener({ repoRoot: root, source: "workspace-file" }),
        );
        await until(() => lists(panel).length === 2, "the working-tree refresh");
        expect(lists(panel)[1].state.files.map((file) => file.path)).toEqual(["a.txt", "b.txt"]);
        expect(mocks.revisionIndexReads).toHaveBeenCalledTimes(1);
        await git(root, ["add", "b.txt"]);
        mocks.listeners.forEach((listener) => listener({ repoRoot: root, source: "git-index" }));
        await until(() => lists(panel).length === 3, "the index refresh");
        expect(mocks.revisionIndexReads).toHaveBeenCalledTimes(2);
    });

    it("still re-reads branch ↔ index when a working-tree edit supersedes an index refresh", async () => {
        const root = await repository();
        const panel = await openReady(root);
        const release = holdNext(mocks.revisionIndexReads);
        await writeFile(path.join(root, "b.txt"), "two\nstaged\n");
        await git(root, ["add", "b.txt"]);
        mocks.listeners.forEach((listener) => listener({ repoRoot: root, source: "git-index" }));
        await until(() => mocks.revisionIndexReads.mock.calls.length === 2, "the index refresh");
        mocks.listeners.forEach((listener) =>
            listener({ repoRoot: root, source: "workspace-file" }),
        );
        await until(() => lists(panel).length === 2, "the superseding refresh");
        release();
        expect(lists(panel)[1].state.files.map((file) => file.path)).toEqual(["a.txt", "b.txt"]);
        expect(mocks.revisionIndexReads).toHaveBeenCalledTimes(3);
    });

    it("opens files at the listed revision while a moved branch is re-read", async () => {
        const root = await repository();
        const panel = await openReady(root);
        const listed = (await git(root, ["rev-parse", "feature"])).trim();
        await git(root, ["commit", "-q", "--allow-empty", "-m", "moved"]);
        await git(root, ["branch", "-f", "feature"]);
        const release = holdNext(mocks.revisionIndexReads);
        await panel.receive({ type: "worktreeDiffRefresh" });
        await until(() => mocks.revisionIndexReads.mock.calls.length === 2, "the re-read");
        await panel.receive({
            type: "worktreeDiffOpen",
            generation: lists(panel)[0].state.generation,
            path: "a.txt",
            swapped: false,
        });
        expect(mocks.openDiff).toHaveBeenCalledWith(
            expect.objectContaining({ oid: listed }),
            expect.anything(),
        );
        release();
        await until(() => lists(panel).length === 2, "the moved branch's list");
    });

    it("ignores unsaved edits and waits while hidden", async () => {
        const root = await repository();
        const panel = await openReady(root);
        mocks.listeners.forEach((listener) =>
            listener({ repoRoot: root, source: "workspace-file", unsaved: true }),
        );
        panel.panel.visible = false;
        await writeFile(path.join(root, "b.txt"), "hidden edit\n");
        mocks.listeners.forEach((listener) =>
            listener({ repoRoot: root, source: "workspace-file" }),
        );
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(lists(panel)).toHaveLength(1);
        panel.panel.visible = true;
        panel.changeView();
        await until(() => lists(panel).length === 2, "the refresh after showing");
        expect(lists(panel)[1].state.files.map((file) => file.path)).toEqual(["a.txt", "b.txt"]);
    });

    it("keeps a full line count running across a webview reload of the same list", async () => {
        const root = await repository();
        await editMany(root);
        let release: () => void = () => undefined;
        mocks.beforeFullCount.mockImplementationOnce(
            () => new Promise<undefined>((resolve) => (release = () => resolve(undefined))),
        );
        const panel = await openReady(root);
        await until(() => mocks.beforeFullCount.mock.calls.length === 1, "the full count");
        await panel.receive({ type: "worktreeDiffReady" });
        await until(() => lists(panel).length >= 2, "the re-posted list");
        release();
        await until(() => statsResults(panel).length > 0, "the full count result");
        const latest = lists(panel).at(-1)!.state.generation;
        expect(statsResults(panel)[0].generation).toBe(latest);
        expect(statsResults(panel)[0].stats).toContainEqual(["bulk-0.txt", 1, 0]);
    });

    it("retries a failed full line count on the next request", async () => {
        const root = await repository();
        await editMany(root);
        mocks.beforeFullCount.mockRejectedValueOnce(new Error("count failed"));
        const panel = await openReady(root);
        await until(
            () => panel.messages.some((message) => message.type === "worktreeDiffError"),
            "the failed count",
        );
        expect(panel.messages.find((m) => m.type === "worktreeDiffError")).toEqual({
            type: "worktreeDiffError",
            message: "count failed",
            read: "full",
        });
        const generation = lists(panel).at(-1)!.state.generation;
        await panel.receive({ type: "worktreeDiffStats", generation, paths: ["bulk-1.txt"] });
        await until(() => statsResults(panel).length > 0, "the retried count");
        expect(mocks.beforeFullCount).toHaveBeenCalledTimes(2);
        expect(statsResults(panel)[0].stats).toContainEqual(["bulk-1.txt", 1, 0]);
    });

    it("retries a failed index-side batch before the next rows requested", async () => {
        const root = await repository();
        await writeFile(path.join(root, "b.txt"), "two\nstaged\n");
        await git(root, ["add", "a.txt", "b.txt"]);
        mocks.beforeIndexSideCount.mockRejectedValueOnce(new Error("count failed"));
        const panel = await openReady(root);
        await until(
            () => panel.messages.some((message) => message.type === "worktreeDiffError"),
            "the failed count",
        );
        expect(panel.messages.find((m) => m.type === "worktreeDiffError")).toEqual({
            type: "worktreeDiffError",
            message: "count failed",
            read: "index",
        });
        const generation = lists(panel).at(-1)!.state.generation;
        await panel.receive({ type: "worktreeDiffStats", generation, paths: ["b.txt"] });
        await until(() => statsResults(panel).length > 0, "the retried count");
        expect(statsResults(panel)[0]).toMatchObject({
            read: "index",
            stats: [
                ["a.txt", 1, 0],
                ["b.txt", 1, 0],
            ],
        });
    });

    it("opens only listed files, with the side order the webview shows", async () => {
        const root = await repository();
        const panel = await openReady(root);
        const oid = (await git(root, ["rev-parse", "feature"])).trim();
        const generation = lists(panel)[0].state.generation;
        await panel.receive({
            type: "worktreeDiffOpen",
            generation,
            path: "a.txt",
            swapped: true,
        });
        expect(mocks.openDiff).toHaveBeenCalledWith(
            {
                repoRoot: root,
                oid,
                revisionLabel: "feature",
                path: "a.txt",
                swapped: true,
            },
            expect.anything(),
        );
        await panel.receive({
            type: "worktreeDiffOpen",
            generation,
            path: "b.txt",
            swapped: false,
        });
        expect(mocks.openDiff).toHaveBeenCalledTimes(1);
        expect(panel.messages.at(-1)).toEqual({
            type: "worktreeDiffError",
            message: "The file list changed. Select the file again.",
        });
    });

    it("refuses a file opened from a list the host has since replaced", async () => {
        const root = await repository();
        const panel = await openReady(root);
        const shown = lists(panel)[0].state.generation;
        await writeFile(path.join(root, "b.txt"), "two\nedited\n");
        mocks.listeners.forEach((listener) =>
            listener({ repoRoot: root, source: "workspace-file" }),
        );
        await until(() => lists(panel).length === 2, "the replacing list");
        await panel.receive({
            type: "worktreeDiffOpen",
            generation: shown,
            path: "a.txt",
            swapped: false,
        });
        expect(mocks.openDiff).not.toHaveBeenCalled();
        expect(panel.messages.filter((m) => m.type === "worktreeDiffError")).toEqual([
            { type: "worktreeDiffError", message: "The file list changed. Select the file again." },
        ]);
    });

    it("refuses line-count requests for unlisted paths and ignores stale generations", async () => {
        const root = await repository();
        const panel = await openReady(root);
        const before = panel.messages.length;
        await panel.receive({ type: "worktreeDiffStats", generation: 999, paths: ["a.txt"] });
        expect(panel.messages).toHaveLength(before);
        const generation = lists(panel)[0].state.generation;
        await panel.receive({ type: "worktreeDiffStats", generation, paths: ["../outside"] });
        expect(panel.messages.at(-1)).toEqual({
            type: "worktreeDiffError",
            message: "Invalid line-count request from the comparison panel.",
        });
    });

    it("reports a branch that no longer exists", async () => {
        const root = await repository();
        const panel = await openReady(root);
        await git(root, ["branch", "-D", "feature"]);
        await panel.receive({ type: "worktreeDiffRefresh" });
        await until(
            () => panel.messages.some((message) => message.type === "worktreeDiffError"),
            "the missing-branch error",
        );
        expect(panel.messages.find((m) => m.type === "worktreeDiffError")).toEqual({
            type: "worktreeDiffError",
            message: "Branch feature no longer exists.",
        });
    });

    it("reveals the open panel for the same branch instead of opening another", async () => {
        const root = await repository();
        const panel = await openReady(root);
        await BranchWorkingTreeDiffPanel.open({
            extensionUri: {} as never,
            repoRoot: root,
            branch: { name: "feature", ref: "refs/heads/feature" },
        });
        expect(mocks.panels).toHaveLength(1);
        expect(panel.panel.reveal).toHaveBeenCalledTimes(1);
    });

    it("shows a reopened branch's last list before re-reading it", async () => {
        const root = await repository();
        const first = await openReady(root);
        first.close();
        await BranchWorkingTreeDiffPanel.open({
            extensionUri: {} as never,
            repoRoot: root,
            branch: { name: "feature", ref: "refs/heads/feature" },
        });
        const second = mocks.panels.at(-1)!;
        await second.receive({ type: "worktreeDiffReady" });
        await until(() => lists(second).length === 2, "the cached and re-read lists");
        expect(lists(second)[0].state.files).toEqual(lists(second)[1].state.files);
        expect(second.messages[0]).toEqual({ type: "worktreeDiffRefreshing", refreshing: true });
    });
});
