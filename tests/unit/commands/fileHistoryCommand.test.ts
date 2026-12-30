import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    run: vi.fn(),
    open: vi.fn(),
    error: vi.fn(),
    realpath: vi.fn(async (value: string) => value),
    readFile: vi.fn(),
    stat: vi.fn(async () => ({ isDirectory: () => true })),
    committed: vi.fn(),
    decode: vi.fn(async (bytes: Uint8Array, options: { encoding: string }) =>
        Buffer.from(bytes).toString(options.encoding === "latin1" ? "latin1" : "utf8"),
    ),
    active: { uri: { scheme: "file", fsPath: "/active/other.txt" } } as Record<string, unknown>,
    selection: undefined as unknown,
}));
vi.mock("node:fs/promises", () => ({
    realpath: mocks.realpath,
    readFile: mocks.readFile,
    stat: mocks.stat,
}));
vi.mock("vscode", () => ({
    window: {
        get activeTextEditor() {
            return { document: mocks.active, selection: mocks.selection };
        },
        showErrorMessage: mocks.error,
    },
    workspace: { decode: mocks.decode },
    l10n: {
        t: (value: string, args?: Record<string, unknown>) =>
            value.replace(/\{(\w+)\}/g, (match, key: string) =>
                args && key in args ? String(args[key]) : match,
            ),
    },
}));
vi.mock("../../../src/git/executor", () => ({
    GitExecutor: class {
        run = mocks.run;
    },
}));
// The real window key, so commands are matched to windows as the panel matches them.
vi.mock("../../../src/views/FileHistoryPanel", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../src/views/FileHistoryPanel")>()),
    FileHistoryPanel: { open: mocks.open },
}));
vi.mock("../../../src/git/lineHistory", () => ({ resolveCommittedLineRange: mocks.committed }));
import {
    showFileHistory,
    showFolderHistory,
    showSelectionHistory,
} from "../../../src/commands/fileHistoryCommand";
const initialActive = mocks.active;
afterEach(() => {
    vi.clearAllMocks();
    mocks.active = initialActive;
    mocks.selection = undefined;
});

describe("file history command target", () => {
    it("normalizes a symlinked parent directory without resolving the file itself", async () => {
        mocks.realpath.mockResolvedValueOnce("/private/tmp/repo/src");
        mocks.run.mockResolvedValue("/private/tmp/repo\n");
        await showFileHistory(
            {} as never,
            { scheme: "file", fsPath: "/tmp/repo/src/file.ts" } as never,
        );
        expect(mocks.open).toHaveBeenCalledWith(
            expect.objectContaining({ repoRoot: "/private/tmp/repo", filePath: "src/file.ts" }),
        );
    });
    it("uses the clicked inactive tab URI and its own repository root", async () => {
        mocks.run.mockResolvedValue("/nested/repo\n");
        await showFileHistory(
            {} as never,
            { scheme: "file", fsPath: "/nested/repo/src/file.ts" } as never,
        );
        expect(mocks.open).toHaveBeenCalledWith({
            extensionUri: {},
            repoRoot: "/nested/repo",
            filePath: "src/file.ts",
        });
    });
    it("falls back to active editor only when no explicit URI is supplied", async () => {
        mocks.run.mockResolvedValue("/active\n");
        await showFileHistory({} as never);
        expect(mocks.open).toHaveBeenCalledWith(
            expect.objectContaining({ repoRoot: "/active", filePath: "other.txt" }),
        );
    });
    it("rejects an explicit unsupported URI instead of opening active editor history", async () => {
        await showFileHistory({} as never, { scheme: "untitled", fsPath: "scratch" } as never);
        expect(mocks.run).not.toHaveBeenCalled();
        expect(mocks.open).not.toHaveBeenCalled();
        expect(mocks.error).toHaveBeenCalled();
    });
});

const commit = "c".repeat(40);
const fileUri = {
    scheme: "file",
    fsPath: "/repo/src/file.ts",
    toString: () => "file:///repo/src/file.ts",
};

/** Makes the active editor show `text` with a selection between two zero-based positions. */
function editor(
    text: string,
    start: [number, number],
    end: [number, number] = start,
    isDirty = false,
): void {
    mocks.active = { uri: fileUri, isDirty, encoding: "utf8", getText: () => text };
    mocks.selection = {
        start: { line: start[0], character: start[1] },
        end: { line: end[0], character: end[1] },
        isEmpty: start[0] === end[0] && start[1] === end[1],
    };
}

describe("selection history command", () => {
    it("maps the selected lines to the last commit and opens a window pinned to it", async () => {
        editor("1\n2\n3\n4\n5\n", [1, 0], [3, 0]);
        mocks.run.mockResolvedValue("/repo\n");
        mocks.committed.mockResolvedValue({
            status: "found",
            ref: commit,
            range: { startLine: 2, endLine: 3 },
            moved: false,
            encoding: "utf8",
        });
        await showSelectionHistory({} as never, fileUri as never);
        expect(
            mocks.committed,
            "a selection ending at column 0 excludes that line",
        ).toHaveBeenCalledWith(
            expect.anything(),
            "src/file.ts",
            { startLine: 2, endLine: 3 },
            ["1", "2", "3", "4", "5"],
            { encoding: "utf8", decode: expect.any(Function) },
        );
        expect(mocks.open).toHaveBeenCalledWith({
            kind: "selection",
            extensionUri: {},
            repoRoot: "/repo",
            filePath: "src/file.ts",
            selection: { ref: commit, startLine: 2, endLine: 3, notices: [] },
        });
        expect(mocks.error).not.toHaveBeenCalled();
    });

    it("uses the caret's line without a selection, never the empty line after the last newline", async () => {
        editor("a\nb\n", [2, 0]);
        mocks.run.mockResolvedValue("/repo\n");
        mocks.committed.mockResolvedValue({
            status: "found",
            ref: commit,
            range: { startLine: 2, endLine: 2 },
            moved: false,
            encoding: "utf8",
        });
        await showSelectionHistory({} as never);
        expect(mocks.committed).toHaveBeenCalledWith(
            expect.anything(),
            "src/file.ts",
            { startLine: 2, endLine: 2 },
            ["a", "b"],
            { encoding: "utf8", decode: expect.any(Function) },
        );
    });

    it("maps unsaved edits through the saved file and says what the history leaves out", async () => {
        editor("unsaved\na\nb\nc\n", [2, 0], [3, 1], true);
        mocks.readFile.mockResolvedValue(Buffer.from("a\nb\nc\n"));
        mocks.run.mockResolvedValue("/repo\n");
        mocks.committed.mockResolvedValue({
            status: "found",
            ref: commit,
            range: { startLine: 2, endLine: 3 },
            moved: false,
            encoding: "utf8",
        });
        await showSelectionHistory({} as never, fileUri as never);
        expect(mocks.readFile).toHaveBeenCalledWith("/repo/src/file.ts");
        expect(mocks.decode).toHaveBeenCalledWith(expect.any(Uint8Array), { encoding: "utf8" });
        // The one read of the saved file is what the last commit is mapped from as well.
        expect(mocks.readFile).toHaveBeenCalledTimes(1);
        expect(mocks.committed).toHaveBeenCalledWith(
            expect.anything(),
            "src/file.ts",
            { startLine: 2, endLine: 3 },
            ["a", "b", "c"],
            { encoding: "utf8", decode: expect.any(Function) },
        );
        expect(mocks.open.mock.calls[0][0].selection.notices).toEqual([
            "This file has unsaved changes. History uses the saved file.",
            "Local changes affected the selected lines. History follows lines 2–3 of the last commit.",
        ]);
    });

    it("tells the user when the file or the lines are not committed", async () => {
        editor("a\n", [0, 0]);
        mocks.run.mockResolvedValue("/repo\n");
        mocks.committed.mockResolvedValue({ status: "uncommitted-file" });
        await showSelectionHistory({} as never);
        expect(mocks.error).toHaveBeenLastCalledWith(
            "Unable to show Git history: This file is not committed yet, so it has no history.",
        );
        editor("only unsaved\na\n", [0, 0], [0, 4], true);
        mocks.readFile.mockResolvedValue(Buffer.from("a\n"));
        mocks.committed.mockClear();
        await showSelectionHistory({} as never);
        expect(
            mocks.committed,
            "lines that exist only unsaved never reach Git",
        ).not.toHaveBeenCalled();
        expect(mocks.open).not.toHaveBeenCalled();
        expect(mocks.error).toHaveBeenCalledTimes(2);
    });

    it("says why a file whose lines end with a lone CR has no line history", async () => {
        editor("a\rb\r", [0, 0]);
        mocks.run.mockResolvedValue("/repo\n");
        mocks.committed.mockResolvedValue({ status: "lone-cr" });
        await showSelectionHistory({} as never);
        expect(mocks.open).not.toHaveBeenCalled();
        expect(mocks.error).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["symlink", "Git stores this file as a symbolic link"],
        ["filtered", "Git stores this file through a filter such as Git LFS"],
        ["utf16", "Git can't follow the lines of a file stored as UTF-16"],
    ])("says why a %s file has no line history", async (status, message) => {
        editor("a\nb\n", [0, 0]);
        mocks.run.mockResolvedValue("/repo\n");
        mocks.committed.mockResolvedValue({ status });
        await showSelectionHistory({} as never);
        expect(mocks.open).not.toHaveBeenCalled();
        expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining(message));
    });

    it("passes on the encoding of committed text that isn't UTF-8", async () => {
        editor("caf\u00e9\n", [0, 0]);
        mocks.run.mockResolvedValue("/repo\n");
        mocks.committed.mockResolvedValue({
            status: "found",
            ref: commit,
            range: { startLine: 1, endLine: 1 },
            moved: false,
            encoding: "windows1252",
        });
        await showSelectionHistory({} as never);
        expect(mocks.open).toHaveBeenCalledWith(
            expect.objectContaining({
                selection: {
                    ref: commit,
                    startLine: 1,
                    endLine: 1,
                    notices: [],
                    encoding: "windows1252",
                },
            }),
        );
    });

    it.each([
        { second: "the same lines", line: 0, file: "file.ts", oneWindow: false, opens: 1 },
        {
            second: "other lines that map to the same window",
            line: 1,
            file: "file.ts",
            oneWindow: true,
            opens: 1,
        },
        { second: "other lines", line: 1, file: "file.ts", oneWindow: false, opens: 2 },
        {
            second: "the same lines of another file",
            line: 0,
            file: "b.ts",
            oneWindow: false,
            opens: 2,
        },
    ])(
        "keeps the newer command when it finishes before an older one on $second",
        async ({ line, file, oneWindow, opens }) => {
            mocks.run.mockResolvedValue("/repo\n");
            mocks.committed.mockImplementation(
                async (
                    _executor: unknown,
                    _path: string,
                    range: { startLine: number },
                    _s,
                    request,
                ) => {
                    const startLine = oneWindow ? 1 : range.startLine;
                    return {
                        status: "found",
                        ref: commit,
                        range: { startLine, endLine: startLine },
                        moved: false,
                        encoding: (request as { encoding: string }).encoding,
                    };
                },
            );
            // The older command, on a dirty Windows-1252 document, is held at its first await.
            let release!: () => void;
            mocks.realpath.mockImplementationOnce(
                (value: string) => new Promise((resolve) => (release = () => resolve(value))),
            );
            mocks.readFile.mockResolvedValueOnce(Buffer.from("cafe\nx\n"));
            mocks.active = {
                uri: fileUri,
                isDirty: true,
                encoding: "windows1252",
                getText: () => "cafe\nx\n",
            };
            mocks.selection = {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 0 },
                isEmpty: true,
            };
            const older = showSelectionHistory({} as never, fileUri as never);
            await vi.waitFor(() => expect(release).toBeDefined());
            editor("caf\u00e9\nx\n", [line, 0]);
            const uri = {
                scheme: "file",
                fsPath: `/repo/src/${file}`,
                toString: () => `file:///repo/src/${file}`,
            };
            mocks.active = { ...mocks.active, uri };
            await showSelectionHistory({} as never, uri as never);
            release();
            await older;
            expect(
                mocks.open,
                "the older command opens nothing over the newer",
            ).toHaveBeenCalledTimes(opens);
            const newerLine = oneWindow ? 1 : line + 1;
            expect(mocks.open.mock.calls[0][0]).toMatchObject({
                filePath: `src/${file}`,
                selection: { ref: commit, startLine: newerLine, endLine: newerLine, notices: [] },
            });
            expect(mocks.open.mock.calls[0][0].selection.encoding).toBeUndefined();
            expect(mocks.error).not.toHaveBeenCalled();
        },
    );

    it("rejects a resource that is not the active editor's document", async () => {
        editor("a\n", [0, 0]);
        await showSelectionHistory(
            {} as never,
            {
                scheme: "file",
                fsPath: "/repo/other.ts",
                toString: () => "file:///repo/other.ts",
            } as never,
        );
        expect(mocks.run).not.toHaveBeenCalled();
        expect(mocks.error).toHaveBeenCalled();
    });
});

describe("folder history command", () => {
    it("opens the clicked folder in its own repository, with the root as the whole repository", async () => {
        mocks.run.mockResolvedValue("/repo\n");
        await showFolderHistory({} as never, { scheme: "file", fsPath: "/repo/src/app" } as never);
        expect(mocks.open).toHaveBeenLastCalledWith({
            kind: "folder",
            extensionUri: {},
            repoRoot: "/repo",
            folderPath: "src/app",
        });
        await showFolderHistory({} as never, { scheme: "file", fsPath: "/repo" } as never);
        expect(mocks.open).toHaveBeenLastCalledWith(expect.objectContaining({ folderPath: "" }));
    });

    it("uses the active repository from the Command Palette", async () => {
        mocks.run.mockResolvedValue("/active-repo\n");
        await showFolderHistory({} as never, undefined, "/active-repo");
        expect(mocks.realpath).toHaveBeenCalledWith("/active-repo");
        expect(mocks.open).toHaveBeenCalledWith(
            expect.objectContaining({ repoRoot: "/active-repo", folderPath: "" }),
        );
    });

    it("rejects files, other schemes and folders outside the repository", async () => {
        mocks.stat.mockResolvedValueOnce({ isDirectory: () => false });
        await showFolderHistory({} as never, { scheme: "file", fsPath: "/repo/a.txt" } as never);
        await showFolderHistory({} as never, { scheme: "untitled", fsPath: "x" } as never);
        mocks.run.mockResolvedValue("/repo/nested\n");
        await showFolderHistory({} as never, { scheme: "file", fsPath: "/repo" } as never);
        expect(mocks.open).not.toHaveBeenCalled();
        expect(mocks.error).toHaveBeenCalledTimes(3);
    });
});
