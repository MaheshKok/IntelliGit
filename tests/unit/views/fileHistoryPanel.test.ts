import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    panels: [] as Array<{
        messages: unknown[];
        receive: (v: unknown) => Promise<void>;
        close: () => void;
        reveal: ReturnType<typeof vi.fn>;
    }>,
    move: vi.fn().mockResolvedValue(undefined),
    html: vi.fn(() => "html"),
    warning: vi.fn(),
    history: vi.fn(),
    lineHistory: vi.fn(),
    folderHistory: vi.fn(),
    folderChanges: vi.fn(),
    load: vi.fn(),
    openDocument: vi.fn(),
    quickPick: vi.fn(),
    // Each branch names its own commit, so a page shows which branch it was read from.
    git: vi.fn(async (args: string[]) =>
        args.at(-1)?.startsWith("topic") ? "d".repeat(40) : "a".repeat(40),
    ),
}));
vi.mock("vscode", () => ({
    ViewColumn: { Active: -1 },
    Uri: { joinPath: (base: unknown) => base, file: (fsPath: string) => ({ fsPath }) },
    l10n: { t: (value: string) => value },
    commands: { executeCommand: mocks.move },
    extensions: { all: [] },
    workspace: {
        openTextDocument: mocks.openDocument,
        decode: async (bytes: Uint8Array, options: { encoding: string }) =>
            Buffer.from(bytes).toString(options.encoding === "windows1252" ? "latin1" : "utf8"),
    },
    window: {
        createWebviewPanel: () => {
            const state = {
                messages: [] as unknown[],
                receive: async (_v: unknown) => {},
                close: () => {},
                reveal: vi.fn(),
                /** Lets a test hold a post's delivery. */
                gate: async (_v: any): Promise<void> => {},
            };
            mocks.panels.push(state);
            return {
                title: "",
                reveal: state.reveal,
                onDidDispose: (fn: () => void) => {
                    state.close = fn;
                    return { dispose() {} };
                },
                webview: {
                    html: "",
                    onDidReceiveMessage: (fn: typeof state.receive) => {
                        state.receive = fn;
                        return { dispose() {} };
                    },
                    postMessage: async (v: unknown) => {
                        state.messages.push(v);
                        await state.gate(v);
                        return true;
                    },
                },
            };
        },
        showWarningMessage: mocks.warning,
        showQuickPick: mocks.quickPick,
    },
}));
vi.mock("../../../src/views/webviewHtml", () => ({ buildWebviewShellHtml: mocks.html }));
vi.mock("../../../src/e2e/webviewCapture", () => ({ captureWebview: (p: unknown) => p }));
vi.mock("../../../src/git/executor", () => ({
    GitExecutor: class {
        run = mocks.git;
    },
}));
vi.mock("../../../src/git/fileHistory", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/git/fileHistory")>()),
    getFileHistory: mocks.history,
    getFileHistoryParentPath: async (
        _executor: unknown,
        entry: { previousPath?: string; pathAtRevision: string },
    ) => entry.previousPath ?? entry.pathAtRevision,
}));
vi.mock("../../../src/git/lineHistory", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/git/lineHistory")>()),
    getLineHistory: mocks.lineHistory,
}));
vi.mock("../../../src/git/folderHistory", () => ({
    getFolderHistory: mocks.folderHistory,
    getFolderChanges: mocks.folderChanges,
}));
vi.mock("../../../src/diff/sideLoader", () => ({
    loadDiffSide: mocks.load,
    toViewerSide: (s: unknown) => s,
}));
import { FileHistoryPanel } from "../../../src/views/FileHistoryPanel";

const entry = {
    hash: "a".repeat(40),
    parents: ["b".repeat(40)],
    subject: "rename",
    authorName: "A",
    authorEmail: "a@test",
    authoredAt: "2026-01-01",
    committerName: "A",
    committerEmail: "a@test",
    committedAt: "2026-01-01",
    pathAtRevision: "new.txt",
    previousPath: "old.txt",
    status: "renamed",
};
const options = { extensionUri: {} as never, repoRoot: "/repo", filePath: "new.txt" };
afterEach(() => {
    mocks.panels.forEach((p) => p.close());
    mocks.panels.length = 0;
    vi.clearAllMocks();
});

describe("standalone file history", () => {
    it("waits for the initial document handshake before moving and loads the destination once ready", async () => {
        mocks.history.mockResolvedValue({ entries: [entry], hasMore: false });
        await FileHistoryPanel.open(options);
        const panel = mocks.panels[0];
        expect(mocks.html).toHaveBeenCalledTimes(1);
        expect(
            mocks.move,
            "an initializing webview must not be transferred",
        ).not.toHaveBeenCalled();
        await panel.receive({ type: "historyReady" });
        expect(mocks.move).toHaveBeenCalledTimes(1);
        expect(panel.reveal).toHaveBeenCalledTimes(1);
        expect(panel.reveal.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.move.mock.invocationCallOrder[0]!,
        );
        expect(mocks.history, "load data only for the destination document").not.toHaveBeenCalled();
        await panel.receive({ type: "historyReady" });
        expect(mocks.history).toHaveBeenCalledTimes(1);
        await panel.receive({ type: "historyReady" });
        expect(mocks.move).toHaveBeenCalledTimes(1);
    });

    it("does not move a panel closed before its first handshake", async () => {
        await FileHistoryPanel.open(options);
        mocks.panels[0].close();
        await mocks.panels[0].receive({ type: "historyReady" });
        expect(mocks.move).not.toHaveBeenCalled();
    });

    it("does not load data for a panel closed during transfer", async () => {
        await FileHistoryPanel.open(options);
        let finishMove!: () => void;
        mocks.move.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finishMove = resolve;
                }),
        );
        const moving = mocks.panels[0].receive({ type: "historyReady" });
        await vi.waitFor(() => expect(finishMove).toBeDefined());
        mocks.panels[0].close();
        finishMove();
        await moving;
        await mocks.panels[0].receive({ type: "historyReady" });
        expect(mocks.history).not.toHaveBeenCalled();
    });

    it("loads the original document after a failed move without waiting for warning dismissal", async () => {
        mocks.history.mockResolvedValue({ entries: [entry], hasMore: false });
        await FileHistoryPanel.open(options);
        mocks.move.mockRejectedValueOnce(new Error("move failed"));
        let dismissWarning!: () => void;
        mocks.warning.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    dismissWarning = resolve;
                }),
        );
        const ready = mocks.panels[0].receive({ type: "historyReady" });
        await vi.waitFor(() => expect(mocks.history).toHaveBeenCalledTimes(1));
        dismissWarning();
        await ready;
        expect(mocks.panels[0].messages.at(-1)).toMatchObject({ type: "historyState" });
    });

    it("discards an old query failure after a newer branch has loaded", async () => {
        let rejectOld!: (error: Error) => void;
        mocks.history
            .mockImplementationOnce(
                () =>
                    new Promise((_resolve, reject) => {
                        rejectOld = reject;
                    }),
            )
            .mockResolvedValue({ entries: [entry], hasMore: false });
        await FileHistoryPanel.open(options);
        await mocks.panels[0].receive({ type: "historyReady" });
        const panel = mocks.panels[0];
        const old = panel.receive({ type: "historyReady" });
        await vi.waitFor(() => expect(rejectOld).toBeDefined());
        await panel.receive({ type: "historyRefresh", ref: "other" });
        rejectOld(new Error("stale failure"));
        await old;
        expect(panel.messages.at(-1)).toMatchObject({
            type: "historyState",
            state: { ref: "other" },
        });
        expect(panel.messages).not.toContainEqual({
            type: "historyError",
            message: "stale failure",
        });
    });

    it("goes back to the shown branch when a branch change is cancelled", async () => {
        mocks.history.mockResolvedValue({ entries: [entry], hasMore: true });
        const panel = await openLoaded(options);
        let finish!: () => void;
        mocks.history.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = () => resolve({ entries: [entry], hasMore: false });
                }),
        );
        const change = panel.receive({ type: "historyRefresh", ref: "topic" });
        await vi.waitFor(() => expect(finish).toBeDefined());
        await panel.receive({ type: "historyCancel" });
        finish();
        await change;
        expect(panel.messages.at(-1)).toEqual({
            type: "historyError",
            message: "History search cancelled.",
        });
        await panel.receive({ type: "historyMore" });
        expect(panel.messages.at(-1)).toMatchObject({
            type: "historyState",
            state: { ref: "HEAD" },
        });
    });

    it("goes back to the shown branch when a branch change fails", async () => {
        mocks.history.mockResolvedValue({ entries: [entry], hasMore: true });
        const panel = await openLoaded(options);
        mocks.history.mockRejectedValueOnce(new Error("fatal: topic is unreadable"));
        await panel.receive({ type: "historyRefresh", ref: "topic" });
        expect(panel.messages.at(-1)).toEqual({
            type: "historyError",
            message: "fatal: topic is unreadable",
        });
        await panel.receive({ type: "historyMore" });
        expect(panel.messages.at(-1), "more rows of the shown branch, labelled so").toMatchObject({
            type: "historyState",
            state: { ref: "HEAD" },
        });
        expect(mocks.history).toHaveBeenLastCalledWith(
            expect.anything(),
            "new.txt",
            expect.objectContaining({ limit: 200 }),
        );
    });

    it.each(["before", "after"])(
        "goes back to the shown branch when the document reloads %s a cancelled branch change settles",
        async (when) => {
            mocks.history.mockResolvedValue({ entries: [entry], hasMore: true });
            const panel = await openLoaded(options);
            let finish!: () => void;
            mocks.history.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        finish = () => resolve({ entries: [entry], hasMore: false });
                    }),
            );
            const change = panel.receive({ type: "historyRefresh", ref: "topic" });
            await vi.waitFor(() => expect(finish).toBeDefined());
            await panel.receive({ type: "historyCancel" });
            if (when === "after") {
                finish();
                await change;
            }
            await panel.receive({ type: "historyReady" });
            if (when === "before") {
                finish();
                await change;
            }
            expect(
                mocks.history,
                "the reloaded document reads the shown branch",
            ).toHaveBeenLastCalledWith(
                expect.anything(),
                "new.txt",
                expect.objectContaining({ ref: "a".repeat(40), limit: 100 }),
            );
            expect(
                panel.messages.filter((m: any) => m.type === "historyState").at(-1),
            ).toMatchObject({ state: { ref: "HEAD" } });
        },
    );

    it("previews only the newest document's request after a merge parent question outlives a reload", async () => {
        const merge = { ...entry, hash: "e".repeat(40), parents: ["b".repeat(40), "f".repeat(40)] };
        mocks.history.mockResolvedValue({ entries: [merge, entry], hasMore: false });
        mocks.load.mockResolvedValue(loaded);
        let dismiss!: () => void;
        mocks.quickPick.mockImplementationOnce(
            () => new Promise((resolve) => (dismiss = () => resolve(undefined))),
        );
        const panel = await openLoaded(options);
        const asked = panel.receive({ type: "historySelect", hashes: [merge.hash], requestId: 1 });
        await vi.waitFor(() => expect(dismiss).toBeDefined());
        // The reloaded document numbers its requests from the start again.
        await panel.receive({ type: "historyReady" });
        await panel.receive({ type: "historySelect", hashes: [entry.hash], requestId: 1 });
        const shownAt = panel.messages.length;
        expect(panel.messages.at(-1)).toMatchObject({
            type: "historyDiff",
            requestId: 1,
            data: {},
        });
        dismiss();
        await asked;
        expect(panel.messages.slice(shownAt), "the old question posts nothing").toEqual([]);
    });

    it("reads more of a branch being picked from that branch's own commit", async () => {
        mocks.history.mockResolvedValue({ entries: [entry], hasMore: true });
        const panel = await openLoaded(options);
        let finish!: () => void;
        mocks.history.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = () => resolve({ entries: [entry], hasMore: true });
                }),
        );
        const change = panel.receive({ type: "historyRefresh", ref: "topic" });
        await vi.waitFor(() => expect(finish).toBeDefined());
        await panel.receive({ type: "historyMore" });
        finish();
        await change;
        expect(mocks.history, "more of topic is read from topic's commit").toHaveBeenLastCalledWith(
            expect.anything(),
            "new.txt",
            expect.objectContaining({ ref: "d".repeat(40) }),
        );
        expect(panel.messages.at(-1)).toMatchObject({
            type: "historyState",
            state: { ref: "topic" },
        });
    });

    it("never sends a preview that finished after the panel closed", async () => {
        let resolveSide!: (value: unknown) => void;
        mocks.history.mockResolvedValue({ entries: [entry], hasMore: false });
        mocks.load
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveSide = resolve;
                    }),
            )
            .mockResolvedValue({
                status: "loaded",
                bytes: new Uint8Array(),
                text: "text\n",
                lineCount: 1,
            });
        await FileHistoryPanel.open(options);
        await mocks.panels[0].receive({ type: "historyReady" });
        const panel = mocks.panels[0];
        await panel.receive({ type: "historyReady" });
        const pending = panel.receive({
            type: "historySelect",
            hashes: [entry.hash],
            requestId: 8,
        });
        await vi.waitFor(() => expect(resolveSide).toBeDefined());
        panel.close();
        resolveSide({ status: "loaded", bytes: new Uint8Array(), text: "old\n", lineCount: 1 });
        await pending;
        expect(panel.messages.some((message: any) => message.type === "historyDiff")).toBe(false);
    });
    it("opens a new window and reveals the same root/file without duplicating it", async () => {
        await FileHistoryPanel.open(options);
        await mocks.panels[0].receive({ type: "historyReady" });
        expect(mocks.panels).toHaveLength(1);
        expect(mocks.move).toHaveBeenCalledWith("workbench.action.moveEditorToNewWindow");
        await FileHistoryPanel.open(options);
        await mocks.panels[0].receive({ type: "historyReady" });
        expect(mocks.panels).toHaveLength(1);
        expect(mocks.panels[0].reveal).toHaveBeenCalled();
    });

    it("loads each side of a rename from its historical path using the existing loader", async () => {
        mocks.history.mockResolvedValue({ entries: [entry], hasMore: false });
        mocks.load.mockResolvedValue({
            status: "loaded",
            bytes: new Uint8Array(),
            text: "text\n",
            lineCount: 1,
        });
        await FileHistoryPanel.open(options);
        await mocks.panels[0].receive({ type: "historyReady" });
        await mocks.panels[0].receive({ type: "historyReady" });
        await mocks.panels[0].receive({
            type: "historySelect",
            hashes: [entry.hash],
            requestId: 7,
        });
        expect(mocks.load).toHaveBeenCalledWith(
            expect.objectContaining({
                filePath: "old.txt",
                side: { kind: "ref", ref: "b".repeat(40) },
            }),
        );
        expect(mocks.load).toHaveBeenCalledWith(
            expect.objectContaining({
                filePath: "new.txt",
                side: { kind: "ref", ref: entry.hash },
            }),
        );
        expect(mocks.panels[0].messages.at(-1)).toMatchObject({
            type: "historyDiff",
            requestId: 7,
            data: { path: "new.txt" },
        });
    });

    it("does not accept hashes absent from the displayed history", async () => {
        mocks.history.mockResolvedValue({ entries: [entry], hasMore: false });
        await FileHistoryPanel.open(options);
        await mocks.panels[0].receive({ type: "historyReady" });
        await mocks.panels[0].receive({ type: "historyReady" });
        await mocks.panels[0].receive({
            type: "historySelect",
            hashes: ["c".repeat(40)],
            requestId: 1,
        });
        expect(mocks.load).not.toHaveBeenCalled();
    });
});

const loaded = { status: "loaded", bytes: new Uint8Array(), text: "text\n", lineCount: 1 };
const pinned = "c".repeat(40);
const selectionOptions = {
    kind: "selection" as const,
    extensionUri: {} as never,
    repoRoot: "/repo",
    filePath: "new.txt",
    selection: { ref: pinned, startLine: 3, endLine: 4, notices: ["Unsaved notice"] },
};
const folderOptions = {
    kind: "folder" as const,
    extensionUri: {} as never,
    repoRoot: "/repo",
    folderPath: "src",
};
const { pathAtRevision: _path, previousPath: _previous, status: _status, ...folderEntry } = entry;

/** Opens a window and completes its move handshake so the next ready loads history. */
async function openLoaded(options: Parameters<typeof FileHistoryPanel.open>[0]) {
    await FileHistoryPanel.open(options);
    const panel = mocks.panels.at(-1)!;
    await panel.receive({ type: "historyReady" });
    await panel.receive({ type: "historyReady" });
    return panel;
}

describe("selection history window", () => {
    it("reads from the pinned commit with cancellable progress and no branch listing", async () => {
        mocks.lineHistory.mockResolvedValue({
            entries: [entry],
            hasMore: false,
            patches: new Map([[entry.hash, "@@ -3,2 +3,2 @@\n-a\n+b\n c\n"]]),
            truncated: false,
        });
        const panel = await openLoaded(selectionOptions);
        const loading = panel.messages.findIndex((m: any) => m.type === "historyLoading");
        const state = panel.messages.findIndex((m: any) => m.type === "historyState");
        expect(loading).toBeGreaterThanOrEqual(0);
        expect(loading).toBeLessThan(state);
        expect(panel.messages[loading]).toMatchObject({ cancellable: true });
        expect(panel.messages[state]).toMatchObject({
            state: {
                path: "new.txt",
                ref: pinned,
                branches: [],
                scope: { kind: "selection", startLine: 3, endLine: 4, notices: ["Unsaved notice"] },
            },
        });
        expect(mocks.lineHistory).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                filePath: "new.txt",
                ref: pinned,
                limit: 100,
                range: expect.objectContaining({ startLine: 3, endLine: 4 }),
            }),
        );

        await panel.receive({ type: "historySelect", hashes: [entry.hash], requestId: 4 });
        expect(mocks.load, "the range diff comes from the line-log patch").not.toHaveBeenCalled();
        expect(panel.messages.at(-1)).toMatchObject({
            type: "historyDiff",
            requestId: 4,
            data: {
                path: "new.txt",
                leftLabel: `${"b".repeat(8)} old.txt:3–4`,
                rightLabel: `${"a".repeat(8)} new.txt:3–4`,
            },
        });

        await panel.receive({ type: "historyRefresh", ref: "other" });
        expect(mocks.lineHistory).toHaveBeenLastCalledWith(
            expect.anything(),
            expect.objectContaining({ ref: pinned }),
        );
    });

    it("falls back to the whole-file diff for a commit without a range patch", async () => {
        mocks.lineHistory.mockResolvedValue({
            entries: [entry],
            hasMore: false,
            patches: new Map([[entry.hash, ""]]),
            truncated: false,
        });
        mocks.load.mockResolvedValue(loaded);
        const panel = await openLoaded(selectionOptions);
        await panel.receive({ type: "historySelect", hashes: [entry.hash], requestId: 2 });
        expect(mocks.load).toHaveBeenCalledWith(expect.objectContaining({ filePath: "old.txt" }));
        expect(panel.messages.at(-1)).toMatchObject({ type: "historyDiff", requestId: 2 });
    });

    it("refuses a range preview over the diff viewer's size limit", async () => {
        const added = Array.from({ length: 6000 }, (_, index) => `+${index}`).join("\n");
        mocks.lineHistory.mockResolvedValue({
            entries: [entry],
            hasMore: false,
            patches: new Map([[entry.hash, `@@ -0,0 +1,6000 @@\n${added}\n`]]),
            truncated: false,
        });
        const panel = await openLoaded(selectionOptions);
        await panel.receive({ type: "historySelect", hashes: [entry.hash], requestId: 3 });
        expect(panel.messages.at(-1)).toEqual({
            type: "historyDiff",
            requestId: 3,
            error: "This file exceeds the diff viewer size limit.",
        });
        expect(mocks.load).not.toHaveBeenCalled();
    });

    it("shows a change that only adds or removes the last line break", async () => {
        const marker = "\\ No newline at end of file";
        const older = { ...entry, hash: "e".repeat(40), previousPath: undefined, status: "added" };
        mocks.lineHistory.mockResolvedValue({
            entries: [entry, older],
            hasMore: false,
            patches: new Map([
                [entry.hash, `@@ -1 +1 @@\n-before\n${marker}\n+before\n`],
                // The older commit left the line with its line break.
                [older.hash, `@@ -0,0 +1 @@\n+before\n`],
            ]),
            truncated: false,
        });
        const panel = await openLoaded(selectionOptions);
        await panel.receive({ type: "historySelect", hashes: [entry.hash], requestId: 5 });
        expect(panel.messages.at(-1), "one commit added the line break").toMatchObject({
            type: "historyDiff",
            data: {
                newlineDifference: true,
                left: { terminalNewline: false },
                right: { terminalNewline: true },
            },
        });
        await panel.receive({
            type: "historySelect",
            hashes: [entry.hash, older.hash],
            requestId: 6,
        });
        expect(
            panel.messages.at(-1),
            "two commits compare the range as each left it, line break included",
        ).toMatchObject({
            type: "historyDiff",
            requestId: 6,
            data: { newlineDifference: false, left: { terminalNewline: true } },
        });
    });

    it("drops a page whose reads finished after Cancel", async () => {
        mocks.lineHistory.mockResolvedValue({
            entries: [entry],
            hasMore: true,
            patches: new Map(),
            truncated: false,
        });
        const panel = await openLoaded(selectionOptions);
        let finish!: () => void;
        mocks.lineHistory.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    // Ref decoration takes no signal, so the read completes anyway.
                    finish = () =>
                        resolve({ entries: [entry, entry], hasMore: false, patches: new Map() });
                }),
        );
        const more = panel.receive({ type: "historyMore" });
        await vi.waitFor(() => expect(finish).toBeDefined());
        await panel.receive({ type: "historyCancel" });
        finish();
        await more;
        expect(panel.messages.at(-1)).toEqual({
            type: "historyError",
            message: "History search cancelled.",
        });
        expect(panel.messages.filter((m: any) => m.type === "historyState")).toHaveLength(1);
    });

    it("cancels a slow page, keeps the rows shown, and retries from the shown limit", async () => {
        mocks.lineHistory.mockResolvedValue({
            entries: [entry],
            hasMore: true,
            patches: new Map(),
            truncated: false,
        });
        const panel = await openLoaded(selectionOptions);
        let signal: AbortSignal | undefined;
        mocks.lineHistory.mockImplementationOnce(
            (_executor: unknown, options: { signal: AbortSignal }) =>
                new Promise((_resolve, reject) => {
                    signal = options.signal;
                    signal.addEventListener("abort", () => reject(new Error("killed")));
                }),
        );
        const more = panel.receive({ type: "historyMore" });
        await vi.waitFor(() => expect(signal).toBeDefined());
        await panel.receive({ type: "historyCancel" });
        await more;
        expect(signal?.aborted).toBe(true);
        expect(panel.messages.at(-1)).toEqual({
            type: "historyError",
            message: "History search cancelled.",
        });
        await panel.receive({ type: "historyMore" });
        expect(mocks.lineHistory).toHaveBeenLastCalledWith(
            expect.anything(),
            expect.objectContaining({ limit: 200 }),
        );
    });

    it("stops the Git walk when the window closes and tells the user about a cut-short page", async () => {
        mocks.lineHistory.mockResolvedValueOnce({
            entries: [entry],
            hasMore: false,
            patches: new Map(),
            truncated: true,
        });
        const panel = await openLoaded(selectionOptions);
        // The cut is part of the history, so a preview's own error cannot replace it.
        expect(panel.messages.at(-1), "the state carries the cut").toMatchObject({
            type: "historyState",
            state: {
                truncated: true,
                labels: {
                    truncated:
                        "The history of the selected lines is too large to load completely. Select fewer lines.",
                },
            },
        });
        expect(panel.messages.some((m) => (m as { type?: string }).type === "historyError")).toBe(
            false,
        );
        let signal: AbortSignal | undefined;
        mocks.lineHistory.mockImplementationOnce(
            (_executor: unknown, options: { signal: AbortSignal }) =>
                new Promise((_resolve, reject) => {
                    signal = options.signal;
                    signal.addEventListener("abort", () => reject(new Error("killed")));
                }),
        );
        const pending = panel.receive({ type: "historyRefresh" });
        await vi.waitFor(() => expect(signal).toBeDefined());
        panel.close();
        await pending;
        expect(signal?.aborted).toBe(true);
    });

    it("shows the notices of the same lines selected again without reading the history again", async () => {
        mocks.lineHistory.mockResolvedValue({
            entries: [entry],
            hasMore: true,
            patches: new Map(),
            truncated: false,
        });
        const panel = await openLoaded(selectionOptions);
        const reads = mocks.lineHistory.mock.calls.length;
        await FileHistoryPanel.open(selectionOptions);
        expect(mocks.lineHistory).toHaveBeenCalledTimes(reads);

        // Selected again while "Load more" still reads: the read and its progress go on.
        let signal: AbortSignal | undefined;
        let finish!: () => void;
        mocks.lineHistory.mockImplementationOnce(
            (_executor: unknown, request: { signal: AbortSignal }) =>
                new Promise((resolve) => {
                    signal = request.signal;
                    finish = () =>
                        resolve({
                            entries: [entry],
                            hasMore: false,
                            patches: new Map(),
                            truncated: false,
                        });
                }),
        );
        const more = panel.receive({ type: "historyMore" });
        await vi.waitFor(() => expect(signal).toBeDefined());
        const before = panel.messages.length;
        await FileHistoryPanel.open({
            ...selectionOptions,
            selection: { ...selectionOptions.selection, notices: [] },
        });

        expect(mocks.panels).toHaveLength(1);
        expect(signal?.aborted).toBe(false);
        expect(panel.messages.slice(before)).toEqual([
            {
                type: "historyScope",
                scope: { kind: "selection", startLine: 3, endLine: 4, notices: [] },
            },
        ]);
        finish();
        await more;
        expect(panel.messages.filter((m: any) => m.type === "historyState").at(-1)).toMatchObject({
            state: { scope: { kind: "selection", notices: [] } },
        });
    });

    it("reads a reselected range again in its encoding until such a read succeeds", async () => {
        mocks.lineHistory.mockResolvedValueOnce({
            entries: [entry],
            hasMore: false,
            patches: new Map(),
            truncated: false,
        });
        const panel = await openLoaded(selectionOptions);
        const encoded = {
            ...selectionOptions,
            selection: { ...selectionOptions.selection, notices: [], encoding: "windows1252" },
        };
        mocks.lineHistory.mockRejectedValueOnce(new Error("fatal: gone"));
        await FileHistoryPanel.open(encoded);

        const [, request] = mocks.lineHistory.mock.calls.at(-1) as [
            unknown,
            { decode?: (bytes: Uint8Array) => Promise<string> },
        ];
        await expect(request.decode?.(Buffer.from("caf\xe9", "latin1"))).resolves.toBe("café");
        expect(panel.messages.at(-1)).toMatchObject({ type: "historyError" });
        expect(panel.messages.filter((m: any) => m.type === "historyScope").at(-1)).toMatchObject({
            scope: { notices: [] },
        });

        const reads = mocks.lineHistory.mock.calls.length;
        mocks.lineHistory.mockResolvedValue({
            entries: [entry],
            hasMore: false,
            patches: new Map(),
            truncated: false,
        });
        await FileHistoryPanel.open(encoded);
        expect(mocks.lineHistory).toHaveBeenCalledTimes(reads + 1);
        await FileHistoryPanel.open(encoded);
        expect(mocks.lineHistory).toHaveBeenCalledTimes(reads + 1);
    });

    it.each([
        { failed: "windows1252", retried: undefined, bytes: Buffer.from("café", "utf8") },
        { failed: undefined, retried: "windows1252", bytes: Buffer.from("caf\xe9", "latin1") },
    ])(
        "retries a failed first search in the reopened range's encoding ($failed to $retried)",
        async ({ failed, retried, bytes }) => {
            const first = {
                ...selectionOptions,
                selection: { ...selectionOptions.selection, encoding: failed },
            };
            mocks.lineHistory.mockRejectedValueOnce(new Error("fatal: gone"));
            const panel = await openLoaded(first);
            expect(panel.messages.at(-1)).toMatchObject({ type: "historyError" });

            mocks.lineHistory.mockResolvedValueOnce({
                entries: [entry],
                hasMore: false,
                patches: new Map(),
                truncated: false,
            });
            await FileHistoryPanel.open({
                ...first,
                selection: { ...first.selection, encoding: retried },
            });
            expect(mocks.lineHistory, "the reopen reads once").toHaveBeenCalledTimes(2);
            const [, request] = mocks.lineHistory.mock.calls.at(-1) as [
                unknown,
                { decode?: (bytes: Uint8Array) => Promise<string> },
            ];
            // Without a decoder the line history reads UTF-8 itself.
            const text = request.decode
                ? await request.decode(bytes)
                : Buffer.from(bytes).toString("utf8");
            expect(text, "the retry decodes in the reopened encoding").toBe("café");
        },
    );

    it.each([
        { meanwhile: "the same range is reopened again", encoding: "windows1252", newest: true },
        {
            meanwhile: "the range is reopened in the shown encoding",
            encoding: undefined,
            newest: false,
        },
        { meanwhile: "the window reloads", encoding: null, newest: true },
    ])(
        "ends on the newest selection when $meanwhile while a reopen's notices post",
        async ({ encoding, newest }) => {
            mocks.lineHistory.mockResolvedValue({
                entries: [entry],
                hasMore: false,
                patches: new Map(),
                truncated: false,
            });
            const panel = await openLoaded(selectionOptions);
            let release!: () => void;
            const held = new Promise<void>((resolve) => (release = resolve));
            let holding = true;
            panel.gate = (v: { type?: string }) => {
                if (!holding || v.type !== "historyScope") return Promise.resolve();
                holding = false;
                return held;
            };
            const changed = {
                ...selectionOptions,
                selection: {
                    ...selectionOptions.selection,
                    notices: ["Newer notice"],
                    encoding: "windows1252",
                },
            };
            const first = FileHistoryPanel.open(changed);
            await vi.waitFor(() => expect(holding).toBe(false));
            if (encoding === null) await panel.receive({ type: "historyRefresh" });
            else
                await FileHistoryPanel.open({
                    ...changed,
                    selection: { ...changed.selection, encoding },
                });
            release();
            await first;
            // The page on screen is read in the newest selection's encoding, with its notices.
            const [, last] = mocks.lineHistory.mock.calls.at(-1) as [unknown, { decode?: unknown }];
            expect(last.decode !== undefined, "the last read decodes as the newest selection").toBe(
                newest,
            );
            expect(
                panel.messages.filter((m: any) => m.type === "historyState").at(-1),
            ).toMatchObject({ state: { scope: { notices: ["Newer notice"] } } });
            expect(
                mocks.lineHistory.mock.calls.length,
                "one read per change at most",
            ).toBeLessThanOrEqual(3);
        },
    );

    it("keeps a running read in the reselected range's encoding", async () => {
        mocks.lineHistory.mockResolvedValueOnce({
            entries: [entry],
            hasMore: false,
            patches: new Map(),
            truncated: false,
        });
        await openLoaded(selectionOptions);
        let signal: AbortSignal | undefined;
        let finish!: () => void;
        mocks.lineHistory.mockImplementationOnce(
            (_executor: unknown, request: { signal: AbortSignal }) =>
                new Promise((resolve) => {
                    signal = request.signal;
                    finish = () =>
                        resolve({
                            entries: [entry],
                            hasMore: false,
                            patches: new Map(),
                            truncated: false,
                        });
                }),
        );
        const encoded = {
            ...selectionOptions,
            selection: { ...selectionOptions.selection, encoding: "windows1252" },
        };
        const reading = FileHistoryPanel.open(encoded);
        await vi.waitFor(() => expect(signal).toBeDefined());
        const reads = mocks.lineHistory.mock.calls.length;
        await FileHistoryPanel.open({
            ...encoded,
            selection: { ...encoded.selection, notices: [] },
        });

        expect(mocks.lineHistory).toHaveBeenCalledTimes(reads);
        expect(signal?.aborted).toBe(false);
        finish();
        await reading;
    });

    it("keeps one window per selected range of a commit", async () => {
        await FileHistoryPanel.open(selectionOptions);
        await FileHistoryPanel.open(selectionOptions);
        await FileHistoryPanel.open({
            ...selectionOptions,
            selection: { ...selectionOptions.selection, endLine: 9 },
        });
        await FileHistoryPanel.open(options);
        expect(mocks.panels).toHaveLength(3);
    });
});

describe("folder history window", () => {
    it("previews only the newest document's comparison after a merge parent question outlives a reload", async () => {
        const merge = {
            ...folderEntry,
            hash: "e".repeat(40),
            parents: ["b".repeat(40), "f".repeat(40)],
        };
        mocks.folderHistory.mockResolvedValue({ entries: [merge, folderEntry], hasMore: false });
        mocks.folderChanges.mockResolvedValue({
            files: [{ path: "src/a.ts", status: "modified" }],
            truncated: false,
        });
        mocks.load.mockResolvedValue(loaded);
        let dismiss!: () => void;
        mocks.quickPick.mockImplementationOnce(
            () => new Promise((resolve) => (dismiss = () => resolve(undefined))),
        );
        const panel = await openLoaded(folderOptions);
        const asked = panel.receive({ type: "historySelect", hashes: [merge.hash], requestId: 1 });
        await vi.waitFor(() => expect(dismiss).toBeDefined());
        await panel.receive({ type: "historyReady" });
        await panel.receive({ type: "historySelect", hashes: [entry.hash], requestId: 1 });
        const shownAt = panel.messages.length;
        expect(panel.messages.at(-1)).toMatchObject({
            type: "historyDiff",
            requestId: 1,
            data: {},
        });
        dismiss();
        await asked;
        expect(panel.messages.slice(shownAt), "the old question posts nothing").toEqual([]);
    });

    it.each(["its Searching post is held", "its page is being read"])(
        "starts no Git call once the window closes while %s",
        async (point) => {
            mocks.folderHistory.mockResolvedValue({ entries: [folderEntry], hasMore: false });
            const panel = (await openLoaded(folderOptions)) as (typeof mocks.panels)[number] & {
                gate: (v: any) => Promise<void>;
            };
            let release!: () => void;
            const held = new Promise<void>((resolve) => (release = resolve));
            if (point === "its Searching post is held")
                panel.gate = (v: any) => (v.type === "historyLoading" ? held : Promise.resolve());
            else
                mocks.folderHistory.mockImplementationOnce(async () => {
                    await held;
                    return { entries: [folderEntry], hasMore: false };
                });
            const before = mocks.git.mock.calls.length;
            const reading = panel.receive({ type: "historyRefresh" });
            if (point === "its Searching post is held")
                await vi.waitFor(() =>
                    expect(panel.messages.at(-1)).toMatchObject({ type: "historyLoading" }),
                );
            else await vi.waitFor(() => expect(mocks.folderHistory).toHaveBeenCalledTimes(2));
            const started = mocks.git.mock.calls.slice(before);
            panel.close();
            release();
            await reading;
            expect(mocks.git.mock.calls.slice(before), "no Git call after close").toEqual(started);
        },
    );

    it("lists commits, then a commit's files under the folder, and previews only listed files", async () => {
        mocks.folderHistory.mockResolvedValue({ entries: [folderEntry], hasMore: false });
        mocks.folderChanges.mockResolvedValue({
            files: [
                { path: "src/a.ts", status: "modified" },
                { path: "src/b.ts", previousPath: "src/old.ts", status: "renamed" },
            ],
            truncated: true,
        });
        mocks.load.mockResolvedValue(loaded);
        const panel = await openLoaded(folderOptions);
        expect(mocks.folderHistory).toHaveBeenCalledWith(
            expect.anything(),
            "src",
            expect.objectContaining({ limit: 100 }),
        );
        expect(panel.messages.find((m: any) => m.type === "historyState")).toMatchObject({
            state: { path: "src", scope: { kind: "folder" } },
        });

        await panel.receive({ type: "historySelect", hashes: [entry.hash], requestId: 1 });
        expect(mocks.folderChanges).toHaveBeenCalledWith(expect.anything(), {
            folderPath: "src",
            base: "b".repeat(40),
            target: entry.hash,
            signal: expect.any(AbortSignal),
        });
        expect(panel.messages.at(-1)).toMatchObject({
            type: "historyDiff",
            requestId: 1,
            file: "src/a.ts",
            files: [{ path: "src/a.ts" }, { path: "src/b.ts" }],
            truncated: true,
            data: { path: "src/a.ts" },
        });

        mocks.load.mockClear();
        await panel.receive({
            type: "historySelect",
            hashes: [entry.hash],
            requestId: 2,
            file: "src/b.ts",
        });
        expect(
            mocks.folderChanges,
            "switching files reuses the listed comparison",
        ).toHaveBeenCalledTimes(1);
        expect(mocks.load).toHaveBeenCalledWith(
            expect.objectContaining({
                filePath: "src/old.ts",
                side: { kind: "ref", ref: "b".repeat(40) },
            }),
        );
        expect(mocks.load).toHaveBeenCalledWith(
            expect.objectContaining({
                filePath: "src/b.ts",
                side: { kind: "ref", ref: entry.hash },
            }),
        );
        expect(panel.messages.at(-1)).toMatchObject({ requestId: 2, file: "src/b.ts" });

        const count = panel.messages.length;
        await panel.receive({
            type: "historySelect",
            hashes: [entry.hash],
            requestId: 3,
            file: "src/unlisted.ts",
        });
        expect(panel.messages).toHaveLength(count);

        await panel.receive({
            type: "historySelect",
            hashes: [entry.hash],
            requestId: 4,
            local: true,
        });
        expect(mocks.folderChanges).toHaveBeenLastCalledWith(expect.anything(), {
            folderPath: "src",
            base: entry.hash,
            target: undefined,
            signal: expect.any(AbortSignal),
        });

        // Asking again compares with the working tree as it is now, not the list read before.
        await panel.receive({
            type: "historySelect",
            hashes: [entry.hash],
            requestId: 5,
            local: true,
        });
        expect(mocks.folderChanges).toHaveBeenCalledTimes(3);
    });

    it("keeps a commit comparison across a reload and lists a working-tree one again for a file click", async () => {
        mocks.folderHistory.mockResolvedValue({ entries: [folderEntry], hasMore: false });
        mocks.folderChanges.mockResolvedValue({
            files: [
                { path: "src/a.ts", status: "modified" },
                { path: "src/b.ts", status: "modified" },
            ],
            truncated: false,
        });
        mocks.load.mockResolvedValue(loaded);
        const panel = await openLoaded(folderOptions);
        await panel.receive({ type: "historySelect", hashes: [entry.hash], requestId: 1 });
        await panel.receive({ type: "historyRefresh" });
        await panel.receive({
            type: "historySelect",
            hashes: [entry.hash],
            requestId: 2,
            file: "src/b.ts",
        });
        expect(mocks.folderChanges).toHaveBeenCalledTimes(1);
        expect(panel.messages.at(-1)).toMatchObject({ requestId: 2, file: "src/b.ts" });

        await panel.receive({
            type: "historySelect",
            hashes: [entry.hash],
            requestId: 3,
            local: true,
        });
        await panel.receive({ type: "historyRefresh" });
        await panel.receive({
            type: "historySelect",
            hashes: [entry.hash],
            requestId: 4,
            local: true,
            file: "src/b.ts",
        });
        expect(mocks.folderChanges).toHaveBeenCalledTimes(3);
        expect(panel.messages.at(-1)).toMatchObject({ requestId: 4, file: "src/b.ts" });
    });

    it("reports a comparison without files under the folder", async () => {
        mocks.folderHistory.mockResolvedValue({ entries: [folderEntry], hasMore: false });
        mocks.folderChanges.mockResolvedValue({ files: [], truncated: false });
        const panel = await openLoaded(folderOptions);
        await panel.receive({ type: "historySelect", hashes: [entry.hash], requestId: 6 });
        expect(panel.messages.at(-1)).toEqual({
            type: "historyDiff",
            requestId: 6,
            files: [],
            truncated: false,
        });
    });

    it("stops a comparison's Git read when a newer selection or closing the window replaces it", async () => {
        mocks.folderHistory.mockResolvedValue({ entries: [folderEntry], hasMore: false });
        const signals: Array<AbortSignal | undefined> = [];
        const pending = (_executor: unknown, options: { signal?: AbortSignal }) => {
            signals.push(options.signal);
            return new Promise((_resolve, reject) => {
                options.signal?.addEventListener("abort", () => reject(options.signal?.reason));
            });
        };
        mocks.folderChanges
            .mockImplementationOnce(pending)
            .mockImplementationOnce(pending)
            .mockImplementationOnce(pending);
        const panel = await openLoaded(folderOptions);
        const first = panel.receive({ type: "historySelect", hashes: [entry.hash], requestId: 1 });
        await vi.waitFor(() => expect(signals).toHaveLength(1));
        const second = panel.receive({
            type: "historySelect",
            hashes: [entry.hash],
            requestId: 2,
            local: true,
        });
        await vi.waitFor(() => expect(signals).toHaveLength(2));
        expect(signals[0]?.aborted, "a newer selection stops the older listing").toBe(true);
        expect(signals[1]?.aborted).toBe(false);
        await panel.receive({ type: "historyRefresh" });
        expect(signals[1]?.aborted, "a reload stops the listing").toBe(true);
        const third = panel.receive({
            type: "historySelect",
            hashes: [entry.hash],
            requestId: 3,
            local: true,
        });
        await vi.waitFor(() => expect(signals).toHaveLength(3));
        panel.close();
        expect(signals[2]?.aborted, "closing the window stops the listing").toBe(true);
        await Promise.all([first, second, third]);
    });

    it.each([
        {
            kind: "folder",
            options: folderOptions,
            read: () => mocks.folderHistory,
            page: () => ({ entries: [folderEntry], hasMore: false }),
        },
        {
            kind: "selection",
            options: selectionOptions,
            read: () => mocks.lineHistory,
            page: () => ({
                entries: [entry],
                hasMore: false,
                patches: new Map(),
                truncated: false,
            }),
        },
    ])(
        "searches again when the $kind command reopens a window whose first search was cancelled",
        async ({ options: opened, read, page }) => {
            read().mockImplementationOnce(
                (...args: Array<{ signal?: AbortSignal } | undefined>) =>
                    new Promise((_resolve, reject) => {
                        const signal = args.find((arg) => arg?.signal)?.signal;
                        signal?.addEventListener("abort", () => reject(signal.reason));
                    }),
            );
            await FileHistoryPanel.open(opened);
            const panel = mocks.panels.at(-1)!;
            await panel.receive({ type: "historyReady" });
            const searching = panel.receive({ type: "historyReady" });
            await vi.waitFor(() => expect(read()).toHaveBeenCalledTimes(1));
            await panel.receive({ type: "historyCancel" });
            await searching;
            expect(panel.messages.at(-1)).toMatchObject({ message: "History search cancelled." });

            read().mockResolvedValue(page());
            await FileHistoryPanel.open(opened);
            expect(read(), "the reopened window searches again").toHaveBeenCalledTimes(2);
            expect(panel.messages.at(-1)).toMatchObject({ type: "historyState" });
            await FileHistoryPanel.open(opened);
            expect(read(), "a loaded window is only revealed").toHaveBeenCalledTimes(2);
        },
    );

    it("reads once when the selection command reopens a window without a page in another encoding", async () => {
        mocks.lineHistory.mockImplementationOnce(
            (_executor: unknown, options: { signal: AbortSignal }) =>
                new Promise((_resolve, reject) => {
                    options.signal.addEventListener("abort", () => reject(options.signal.reason));
                }),
        );
        await FileHistoryPanel.open(selectionOptions);
        const panel = mocks.panels.at(-1)!;
        await panel.receive({ type: "historyReady" });
        const searching = panel.receive({ type: "historyReady" });
        await vi.waitFor(() => expect(mocks.lineHistory).toHaveBeenCalledTimes(1));
        await panel.receive({ type: "historyCancel" });
        await searching;

        mocks.lineHistory.mockRejectedValueOnce(new Error("Unreadable range"));
        await FileHistoryPanel.open({
            ...selectionOptions,
            selection: { ...selectionOptions.selection, encoding: "windows1252" },
        });
        expect(mocks.lineHistory, "one reopen reads once").toHaveBeenCalledTimes(2);
        expect(panel.messages.at(-1)).toMatchObject({
            type: "historyError",
            message: "Unreadable range",
        });
    });

    it("neither opens a revision nor its diff for a folder row", async () => {
        mocks.folderHistory.mockResolvedValue({ entries: [folderEntry], hasMore: false });
        const panel = await openLoaded(folderOptions);
        await panel.receive({ type: "historyAction", action: "open", hash: entry.hash });
        await panel.receive({ type: "historyAction", action: "diff", hash: entry.hash });
        expect(mocks.load).not.toHaveBeenCalled();
        expect(mocks.openDocument).not.toHaveBeenCalled();
    });
});

describe("selection reads interleaved with reopens, reloads and held posts", () => {
    /** One line-history read the test settles; its rows name the encoding it decoded in. */
    interface Read {
        encoding: string;
        signal: AbortSignal;
        done: boolean;
        resolve: () => void;
        reject: (error?: unknown) => void;
    }
    type Panel = (typeof mocks.panels)[number] & { gate: (v: any) => Promise<void> };
    const encodingOf = (encoding: string | undefined) => encoding ?? "utf8";
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    afterEach(() => mocks.lineHistory.mockReset());

    function deferReads(): Read[] {
        const reads: Read[] = [];
        mocks.lineHistory.mockImplementation(
            (_executor: unknown, request: { signal: AbortSignal; decode?: unknown }) =>
                new Promise((resolve, reject) => {
                    const encoding = request.decode ? "windows1252" : "utf8";
                    const read: Read = {
                        encoding,
                        signal: request.signal,
                        done: false,
                        resolve: () => {
                            read.done = true;
                            resolve({
                                entries: [{ ...entry, subject: encoding }],
                                hasMore: true,
                                patches: new Map(),
                                truncated: false,
                            });
                        },
                        reject: (error = request.signal.reason) => {
                            read.done = true;
                            reject(error);
                        },
                    };
                    reads.push(read);
                }),
        );
        return reads;
    }

    /** Holds the next post `hold` matches until `release`; later posts go through. */
    function holdPosts(panel: Panel) {
        const held: Array<() => void> = [];
        let match: ((v: any) => boolean) | undefined;
        panel.gate = (v: any) => {
            if (!match?.(v)) return Promise.resolve();
            match = undefined;
            return new Promise<void>((resolve) => held.push(resolve));
        };
        return {
            hold: (type: string) => (match = (v: any) => v.type === type),
            release: () => held.splice(0).forEach((resolve) => resolve()),
            pending: () => held.length,
        };
    }

    /** What the webview shows after these messages: the last history with later notices. */
    function shown(messages: unknown[]): any {
        let state: any;
        for (const m of messages as any[]) {
            if (m.type === "historyState") state = m.state;
            else if (m.type === "historyScope" && state) state = { ...state, scope: m.scope };
        }
        return state;
    }

    /** Lets every held post through and settles every read until nothing is left. */
    async function drain(reads: Read[], posts: ReturnType<typeof holdPosts>) {
        for (let round = 0; round < 20; round++) {
            await tick();
            const open = reads.filter((read) => !read.done);
            if (!open.length && !posts.pending()) return;
            posts.release();
            open.forEach((read) => (read.signal.aborted ? read.reject() : read.resolve()));
        }
        throw new Error("the window never settled");
    }

    function selected(
        selection: Partial<typeof selectionOptions.selection> & { encoding?: string },
    ) {
        return {
            ...selectionOptions,
            selection: { ...selectionOptions.selection, notices: ["N0"], ...selection },
        };
    }

    /** Opens a selection window and settles its first read, or leaves it to the caller. */
    async function openWindow(settleFirst = true) {
        const reads = deferReads();
        await FileHistoryPanel.open(selected({}));
        const panel = mocks.panels.at(-1)! as Panel;
        const posts = holdPosts(panel);
        await panel.receive({ type: "historyReady" });
        const first = panel.receive({ type: "historyReady" });
        await vi.waitFor(() => expect(reads).toHaveLength(1));
        if (settleFirst) {
            reads[0].resolve();
            await first;
        }
        return { panel, reads, posts, first };
    }

    const holdPoints = [
        "historyLoading",
        "historyScope",
        "historyState",
        "failure historyError",
        "cancel historyError",
        "read pending",
        "cancel sent, read not yet rejected",
    ] as const;
    const events = [
        "reopen same encoding",
        "reopen other encoding",
        "reopen other notices",
        "Refresh",
        "Load More",
        "close",
    ] as const;

    it.each(holdPoints.flatMap((point) => events.map((event) => ({ point, event }))))(
        "shows the newest selection after $event at $point",
        async ({ point, event }) => {
            const { panel, reads, posts } = await openWindow();
            let newest = selected({}).selection;
            const running: Promise<unknown>[] = [];
            const refreshRead = async () => {
                running.push(panel.receive({ type: "historyRefresh" }));
                await vi.waitFor(() => expect(reads).toHaveLength(2));
            };
            if (point === "historyLoading") {
                posts.hold("historyLoading");
                running.push(panel.receive({ type: "historyRefresh" }));
            } else if (point === "historyScope") {
                posts.hold("historyScope");
                newest = selected({ notices: ["N1"] }).selection;
                running.push(FileHistoryPanel.open({ ...selectionOptions, selection: newest }));
            } else {
                await refreshRead();
                if (point === "historyState") {
                    posts.hold("historyState");
                    reads[1].resolve();
                } else if (point === "failure historyError") {
                    posts.hold("historyError");
                    reads[1].reject(new Error("fatal: unreadable"));
                } else if (point === "cancel historyError") {
                    posts.hold("historyError");
                    await panel.receive({ type: "historyCancel" });
                    reads[1].reject();
                } else if (point === "cancel sent, read not yet rejected") {
                    await panel.receive({ type: "historyCancel" });
                }
            }
            if (point !== "read pending" && point !== "cancel sent, read not yet rejected")
                await vi.waitFor(() => expect(posts.pending()).toBe(1));
            const baseline = reads.length;

            let closedAt: number | undefined;
            if (event === "close") {
                panel.close();
                closedAt = panel.messages.length;
            } else if (event === "Refresh") running.push(panel.receive({ type: "historyRefresh" }));
            else if (event === "Load More") running.push(panel.receive({ type: "historyMore" }));
            else {
                if (event === "reopen other encoding")
                    newest = { ...newest, encoding: "windows1252" };
                if (event === "reopen other notices") newest = { ...newest, notices: ["N2"] };
                running.push(FileHistoryPanel.open({ ...selectionOptions, selection: newest }));
            }
            await drain(reads, posts);
            await Promise.all(running);
            await drain(reads, posts);

            expect(reads.length, "at most one read for the event").toBeLessThanOrEqual(
                baseline + 1,
            );
            if (closedAt !== undefined) {
                expect(panel.messages, "nothing posted after close").toHaveLength(closedAt);
                return;
            }
            const state = shown(panel.messages);
            expect(state.entries[0].subject, "rows in the newest encoding").toBe(
                encodingOf((newest as { encoding?: string }).encoding),
            );
            expect(state.scope.notices, "the newest notices").toEqual(newest.notices);
        },
    );

    it("reads a page in the encoding its read started with, even after a cancel and a reopen", async () => {
        const { panel, reads, posts } = await openWindow();
        posts.hold("historyLoading");
        const reading = FileHistoryPanel.open(selected({ encoding: "windows1252" }));
        await vi.waitFor(() => expect(posts.pending()).toBe(1));
        await panel.receive({ type: "historyCancel" });
        // Back to the shown encoding: the cancelled read is the only one, and nothing is wanted.
        const back = FileHistoryPanel.open(selected({}));
        await tick();
        posts.release();
        await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2));
        expect(reads[1].encoding, "the read keeps the encoding it started with").toBe(
            "windows1252",
        );
        await drain(reads, posts);
        await Promise.all([reading, back]);
        expect(reads).toHaveLength(2);
    });

    it("reads the page size on screen when a reopen in another encoding follows a cancelled Load More", async () => {
        const { panel, reads, posts } = await openWindow();
        const more = panel.receive({ type: "historyMore" });
        await vi.waitFor(() => expect(reads).toHaveLength(2));
        await panel.receive({ type: "historyCancel" });
        const reopen = FileHistoryPanel.open(selected({ encoding: "windows1252" }));
        await vi.waitFor(() => expect(reads).toHaveLength(3));
        const [first, , last] = mocks.lineHistory.mock.calls.map(
            ([, request]) => (request as { limit: number }).limit,
        );
        expect(last, "the reopen reads as many rows as are shown").toBe(first);
        await drain(reads, posts);
        await Promise.all([more, reopen]);
    });

    it.each(["cancel", "failure"])(
        "reads again on a reopen after a reloaded window's first search ends in a %s",
        async (outcome) => {
            const { panel, reads, posts } = await openWindow();
            // A moved window loads a new document, which shows nothing until it gets a page.
            const reload = panel.receive({ type: "historyReady" });
            await vi.waitFor(() => expect(reads).toHaveLength(2));
            if (outcome === "cancel") await panel.receive({ type: "historyCancel" });
            reads[1].reject(outcome === "cancel" ? undefined : new Error("fatal: unreadable"));
            await reload;
            const reopen = FileHistoryPanel.open(selected({}));
            await tick();
            expect(reads, "the empty reloaded window searches again").toHaveLength(3);
            await drain(reads, posts);
            await reopen;
            expect(shown(panel.messages.slice(panel.messages.length - 2))).toBeDefined();
        },
    );

    it.each([
        { terminal: "historyState", shownBefore: true, encoding: undefined, extra: 0 },
        { terminal: "historyState", shownBefore: true, encoding: "windows1252", extra: 1 },
        { terminal: "failure", shownBefore: true, encoding: undefined, extra: 0 },
        { terminal: "failure", shownBefore: true, encoding: "windows1252", extra: 1 },
        { terminal: "failure", shownBefore: false, encoding: undefined, extra: 1 },
        { terminal: "cancel", shownBefore: true, encoding: undefined, extra: 0 },
        { terminal: "cancel", shownBefore: false, encoding: undefined, extra: 1 },
        { terminal: "cancel, not yet rejected", shownBefore: false, encoding: undefined, extra: 1 },
    ])(
        "decides a reopen at once while a $terminal outcome is still being posted (shown before: $shownBefore, encoding: $encoding)",
        async ({ terminal, shownBefore, encoding, extra }) => {
            const { panel, reads, posts, first } = await openWindow(shownBefore);
            const running: Promise<unknown>[] = [first];
            if (shownBefore) {
                running.push(panel.receive({ type: "historyRefresh" }));
                await vi.waitFor(() => expect(reads).toHaveLength(2));
            }
            const read = reads.at(-1)!;
            if (terminal === "historyState") {
                posts.hold("historyState");
                read.resolve();
            } else if (terminal === "failure") {
                posts.hold("historyError");
                read.reject(new Error("fatal: unreadable"));
            } else if (terminal === "cancel") {
                posts.hold("historyError");
                await panel.receive({ type: "historyCancel" });
                read.reject();
            } else await panel.receive({ type: "historyCancel" });
            if (terminal !== "cancel, not yet rejected")
                await vi.waitFor(() => expect(posts.pending()).toBe(1));
            const baseline = reads.length;

            running.push(FileHistoryPanel.open(selected({ encoding })));
            await tick();
            expect(reads, "the reopen decides without waiting for the post").toHaveLength(
                baseline + extra,
            );
            running.push(FileHistoryPanel.open(selected({ encoding })));
            await tick();
            expect(reads, "a second reopen adds none").toHaveLength(baseline + extra);
            await drain(reads, posts);
            await Promise.all(running);
        },
    );
});
