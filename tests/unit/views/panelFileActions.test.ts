import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    createLinkedWorkspaceFolder,
    type LinkedWorkspaceFolder,
} from "../../helpers/linkedWorkspaceFolder";

const vscodeMock = vi.hoisted(() => {
    class FileSystemError extends Error {
        constructor(
            message: string,
            readonly code: string,
        ) {
            super(message);
        }
    }

    return {
        commands: { executeCommand: vi.fn(async () => undefined) },
        FileSystemError,
        Uri: {
            file: vi.fn((fsPath: string) => {
                const uri = {
                    scheme: "file",
                    fsPath,
                    toString: () => `file://${fsPath}`,
                    // Only empty queries and fragments reach this fake.
                    with: () => uri,
                };
                return uri;
            }),
            joinPath: vi.fn(
                (root: { scheme?: string; path?: string; fsPath?: string }, path: string) => ({
                    root,
                    path,
                    // Only the linked-folder suite gives its root an `fsPath`. The `/` is a
                    // Windows separator too, so the path comparisons under test still apply there.
                    ...(root.fsPath === undefined
                        ? {}
                        : { scheme: root.scheme, fsPath: `${root.fsPath}/${path}` }),
                    toString: () => `${root.scheme ?? "file"}://${root.path ?? ""}/${path}`,
                }),
            ),
        },
        l10n: {
            t: vi.fn((message: string, values?: Record<string, string>) =>
                message.replace(/\{(\w+)\}/g, (match, key: string) => values?.[key] ?? match),
            ),
        },
        workspace: {
            fs: { stat: vi.fn(async () => undefined) },
            openTextDocument: vi.fn(async () => ({ getText: () => "local file contents" })),
            textDocuments: [],
        },
    };
});
const createReadonlyDiffUri = vi.hoisted(() =>
    vi.fn((filePath: string, content: string, ref: string) => ({ filePath, content, ref })),
);
// panelFileActions.ts imports openUnifiedDiff cross-module from diffService.ts, so (unlike
// diffService.ts's own tests) it can be mocked directly here. The default beforeEach below makes
// it immediately invoke the native delegate it was given -- simulating the viewer declining --
// so every existing assertion on the exact prior git.openChange/vscode.diff fallback behavior
// stays valid unchanged, while dedicated tests assert on openUnifiedDiffMock's own call
// arguments to prove the funnel is actually being routed to with the correct SideSpec.
const openUnifiedDiffMock = vi.hoisted(() => vi.fn());
const openEditableDiffMock = vi.hoisted(() => vi.fn());
const beginEditableDiffSessionMock = vi.hoisted(() => vi.fn());

vi.mock("vscode", () => vscodeMock);
vi.mock("../../../src/services/diffService", () => ({
    beginEditableDiffSession: beginEditableDiffSessionMock,
    createReadonlyDiffUri,
    openUnifiedDiff: openUnifiedDiffMock,
}));
vi.mock("../../../src/diff/editableDiffOpener", () => ({
    openEditableDiff: openEditableDiffMock,
}));

import {
    publishBranchFromPanel,
    selectStashFromPanel,
    showDiffFromPanel,
    showStashDiffFromPanel,
} from "../../../src/views/panelFileActions";
import type { GitOps } from "../../../src/git/operations";
import type { WorkingFile } from "../../../src/types";

function makeGitOps(): GitOps {
    return {
        getStashFileContents: vi.fn(async () => ({ before: "base", after: "stash" })),
        getStashFiles: vi.fn(async () => [
            { path: "src/a.ts", status: "M", staged: false, additions: 1, deletions: 1 },
            { path: "new.txt", status: "?", staged: false, additions: 1, deletions: 0 },
        ]),
        // The single-file path resolves the stash by its stable commit hash (never
        // stash@{index}), so it reads through getFileContentAtRef instead of the index-based
        // getStashFileContents used by the still-native whole-stash overview.
        listStashes: vi.fn(async () => [{ index: 2, hash: "stash2hash" }]),
        getFileContentAtRef: vi.fn(async (_filePath: string, ref: string) =>
            ref === "stash2hash" ? "stash" : undefined,
        ),
    } as unknown as GitOps;
}

/** A fresh, always-resolved cancellation token matching the funnel's native-delegate contract. */
function fakeCancellationToken() {
    return {
        isCancellationRequested: false,
        onCancellationRequested: () => ({ dispose: () => undefined }),
    };
}

function fileActionDeps(gitOps: GitOps) {
    return { gitOps, getWorkspaceRoot: () => ({ scheme: "file", path: "/repo" }) };
}

function stashSelectionDeps(
    postUpdate: (message: { selectedStashIndex: number }) => void | Promise<void>,
) {
    return {
        gitOps: {
            getStashFiles: vi.fn(async (index: number) => [
                {
                    path: `stash-${index}.ts`,
                    status: "M",
                    staged: false,
                    additions: 1,
                    deletions: 0,
                },
            ]),
        },
        iconTheme: {
            decorateWorkingFiles: vi.fn(async (files: WorkingFile[]) => files),
            getFolderIconsByPaths: vi.fn(async () => ({})),
            getThemeData: vi.fn(() => ({ folderIcons: {}, iconFonts: [] })),
        },
        getFiles: () => [],
        getStashes: () => [],
        getShelfFilePaths: () => [],
        currentBranchHasUpstream: vi.fn(async () => false),
        setStashState: vi.fn(),
        postUpdate,
    } as Parameters<typeof selectStashFromPanel>[0];
}

beforeEach(() => {
    // Runs before every nested describe's own beforeEach (and its vi.clearAllMocks(), which
    // clears call history but not this implementation) so the decline default is always active.
    openUnifiedDiffMock.mockImplementation(async (_request: unknown, nativeDelegate: never) =>
        (nativeDelegate as (token: ReturnType<typeof fakeCancellationToken>) => Promise<void>)(
            fakeCancellationToken(),
        ),
    );
    openEditableDiffMock.mockImplementation(async (_request: unknown, nativeDelegate: never) =>
        (nativeDelegate as (token: ReturnType<typeof fakeCancellationToken>) => Promise<void>)(
            fakeCancellationToken(),
        ),
    );
});

describe("publishBranchFromPanel", () => {
    it("forwards the clicked repository instead of relying on the global active root", async () => {
        vscodeMock.commands.executeCommand.mockClear();
        const refreshData = vi.fn(async () => undefined);
        const fireWorkingTreeChanged = vi.fn();
        await publishBranchFromPanel({
            gitOps: makeGitOps(),
            getWorkspaceRoot: () => ({ fsPath: "/repo-b" }) as never,
            refreshData,
            fireWorkingTreeChanged,
        });
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "intelligit.publishBranch",
            "/repo-b",
        );
        expect(refreshData).toHaveBeenCalledOnce();
    });
});

describe("showStashDiffFromPanel", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vscodeMock.workspace.textDocuments = [];
        vi.mocked(vscodeMock.workspace.fs.stat).mockResolvedValue(undefined);
        vi.mocked(vscodeMock.workspace.openTextDocument).mockResolvedValue({
            getText: () => "local file contents",
        });
    });

    it("opens one stash file with Local File on the left and Stash 2 on the right", async () => {
        const gitOps = makeGitOps();

        await showStashDiffFromPanel(fileActionDeps(gitOps), 2, "src/a.ts", false);

        expect(gitOps.listStashes).toHaveBeenCalled();
        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("src/a.ts", "stash2hash");
        expect(gitOps.getStashFileContents).not.toHaveBeenCalled();
        expect(createReadonlyDiffUri).toHaveBeenCalledWith("src/a.ts", "stash", "Stash {2}");
        expect(createReadonlyDiffUri).toHaveBeenCalledWith(
            "src/a.ts",
            "local file contents",
            "Local File",
        );
        expect(createReadonlyDiffUri).not.toHaveBeenCalledWith(
            "src/a.ts",
            "base",
            expect.any(String),
        );
        expect(vscodeMock.workspace.fs.stat).toHaveBeenCalledWith(
            expect.objectContaining({ path: "src/a.ts" }),
        );
        expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith(
            expect.objectContaining({ path: "src/a.ts" }),
        );
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            { filePath: "src/a.ts", content: "local file contents", ref: "Local File" },
            { filePath: "src/a.ts", content: "stash", ref: "Stash {2}" },
            "src/a.ts (Local File <-> Stash {2})",
            { preview: false },
        );
    });

    it("routes row 4 stash diffs through the editable funnel with the real local file URI on the left", async () => {
        const gitOps = makeGitOps();
        openEditableDiffMock.mockResolvedValueOnce(undefined);

        await showStashDiffFromPanel(fileActionDeps(gitOps), 2, "src/a.ts", false);

        expect(openEditableDiffMock).toHaveBeenCalledWith(
            expect.objectContaining({
                path: "src/a.ts",
                left: { kind: "worktree" },
                right: expect.objectContaining({
                    kind: "provider",
                    identity: "stash2hash",
                    label: "Stash {2}",
                }),
                fileUri: expect.objectContaining({
                    root: { scheme: "file", path: "/repo" },
                    path: "src/a.ts",
                }),
            }),
            expect.any(Function),
            beginEditableDiffSessionMock,
        );
        expect(openUnifiedDiffMock).not.toHaveBeenCalled();
        expect(createReadonlyDiffUri).not.toHaveBeenCalled();
    });

    it("throws when the requested stash index is no longer present at that position", async () => {
        const gitOps = makeGitOps();
        vi.mocked(gitOps.listStashes).mockResolvedValueOnce([]);

        await expect(showStashDiffFromPanel(fileActionDeps(gitOps), 2, "src/a.ts")).rejects.toThrow(
            "Stash entry changed at index 2; refresh and try again.",
        );
        expect(gitOps.getFileContentAtRef).not.toHaveBeenCalled();
        expect(openUnifiedDiffMock).not.toHaveBeenCalled();
    });

    it("uses an explicitly labeled empty virtual document when the stashed side is absent", async () => {
        const gitOps = makeGitOps();
        const missingPathError = new Error("fatal: path 'src/a.ts' does not exist in 'stash2hash'");
        vi.mocked(gitOps.getFileContentAtRef).mockRejectedValue(missingPathError);

        await showStashDiffFromPanel(fileActionDeps(gitOps), 2, "src/a.ts");

        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("src/a.ts", "stash2hash");
        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("src/a.ts", "stash2hash^3");
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            { filePath: "src/a.ts", content: "local file contents", ref: "Local File" },
            {
                filePath: "src/a.ts",
                content: "",
                ref: "Empty stashed file (missing: Stash {2})",
            },
            "src/a.ts (Local File <-> Stash {2})",
            { preview: true },
        );
    });

    it("shows a missing local file as an empty original before the stashed addition", async () => {
        const gitOps = makeGitOps();
        const missingFileError = new Error(
            "Unable to resolve nonexistent file 'file:///repo/src/a.ts'",
        );
        vi.mocked(vscodeMock.workspace.fs.stat).mockRejectedValueOnce(missingFileError);

        await showStashDiffFromPanel(fileActionDeps(gitOps), 2, "src/a.ts");

        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            { filePath: "src/a.ts", content: "", ref: "Empty local file (missing)" },
            { filePath: "src/a.ts", content: "stash", ref: "Stash {2}" },
            "src/a.ts (Local File <-> Stash {2})",
            { preview: true },
        );
        expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    });

    it("treats the observed generic open error as a missing local file", async () => {
        const gitOps = makeGitOps();
        const missingFileError = new Error(
            "Unable to read file 'file:///repo/src/a.ts' (Error: Unable to resolve nonexistent file 'file:///repo/src/a.ts')",
        );
        vi.mocked(vscodeMock.workspace.openTextDocument).mockRejectedValueOnce(missingFileError);

        await showStashDiffFromPanel(fileActionDeps(gitOps), 2, "src/a.ts");

        expect(vscodeMock.workspace.fs.stat).toHaveBeenCalledWith(
            expect.objectContaining({ path: "src/a.ts" }),
        );
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            { filePath: "src/a.ts", content: "", ref: "Empty local file (missing)" },
            { filePath: "src/a.ts", content: "stash", ref: "Stash {2}" },
            "src/a.ts (Local File <-> Stash {2})",
            { preview: true },
        );
    });

    it("propagates unrelated local stat errors", async () => {
        const gitOps = makeGitOps();
        const permissionError = new vscodeMock.FileSystemError(
            "Permission denied",
            "NoPermissions",
        );
        vi.mocked(vscodeMock.workspace.fs.stat).mockRejectedValueOnce(permissionError);

        await expect(showStashDiffFromPanel(fileActionDeps(gitOps), 2, "src/a.ts")).rejects.toBe(
            permissionError,
        );
        expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
        expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    });

    it("propagates unrelated local open errors", async () => {
        const gitOps = makeGitOps();
        const permissionError = new vscodeMock.FileSystemError(
            "Permission denied",
            "NoPermissions",
        );
        vi.mocked(vscodeMock.workspace.openTextDocument).mockRejectedValueOnce(permissionError);

        await expect(showStashDiffFromPanel(fileActionDeps(gitOps), 2, "src/a.ts")).rejects.toBe(
            permissionError,
        );
        expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    });

    it("opens every stash file from its snapshot to the current local document and keeps only a new tab", async () => {
        const gitOps = makeGitOps();
        const started: string[] = [];
        const resolvers = new Map<
            string,
            (contents: { before: string | undefined; after: string | undefined }) => void
        >();
        vi.mocked(gitOps.getStashFileContents).mockImplementation(
            async (_index, filePath) =>
                new Promise((resolve) => {
                    started.push(filePath);
                    resolvers.set(filePath, resolve);
                }),
        );

        const showDiff = showStashDiffFromPanel(fileActionDeps(gitOps), 2, undefined, false);

        await vi.waitFor(() => expect(started).toEqual(["src/a.ts", "new.txt"]));
        resolvers.get("new.txt")?.({ before: undefined, after: "new" });
        resolvers.get("src/a.ts")?.({ before: "base", after: "stash" });
        await showDiff;

        expect(gitOps.getStashFiles).toHaveBeenCalledWith(2);
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "vscode.changes",
            "Stash {2}",
            [
                [
                    { filePath: "src/a.ts", content: "stash", ref: "Stash {2}" },
                    { filePath: "src/a.ts", content: "local file contents", ref: "Local File" },
                    { filePath: "src/a.ts", content: "stash", ref: "Stash {2}" },
                ],
                [
                    { filePath: "new.txt", content: "new", ref: "Stash {2}" },
                    { filePath: "new.txt", content: "local file contents", ref: "Local File" },
                    { filePath: "new.txt", content: "new", ref: "Stash {2}" },
                ],
            ],
        );
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "workbench.action.keepEditor",
        );
    });

    it("uses labeled empty documents for missing stash and local sides in stash-wide diffs", async () => {
        const gitOps = makeGitOps();
        vi.mocked(gitOps.getStashFiles).mockResolvedValueOnce([
            { path: "gone.txt", status: "D", staged: false, additions: 0, deletions: 1 },
        ]);
        vi.mocked(gitOps.getStashFileContents).mockResolvedValueOnce({
            before: "must not be used",
            after: undefined,
        });
        vi.mocked(vscodeMock.workspace.fs.stat).mockRejectedValueOnce({
            code: "FileNotFound",
        });

        await showStashDiffFromPanel(fileActionDeps(gitOps), 2, undefined);

        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "vscode.changes",
            "Stash {2}",
            [
                [
                    {
                        filePath: "gone.txt",
                        content: "",
                        ref: "Empty stashed file (missing: Stash {2})",
                    },
                    {
                        filePath: "gone.txt",
                        content: "",
                        ref: "Empty local file (missing)",
                    },
                    {
                        filePath: "gone.txt",
                        content: "",
                        ref: "Empty stashed file (missing: Stash {2})",
                    },
                ],
            ],
        );
        expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalledWith(
            "workbench.action.keepEditor",
        );
    });

    it("uses matching dirty local document text before stat or open for stash-wide diffs", async () => {
        const gitOps = makeGitOps();
        vi.mocked(gitOps.getStashFiles).mockResolvedValueOnce([
            { path: "src/a.ts", status: "M", staged: false, additions: 1, deletions: 1 },
        ]);
        vscodeMock.workspace.textDocuments = [
            {
                isDirty: true,
                getText: () => "unsaved local content",
                uri: { toString: () => "file:///repo/src/a.ts" },
            },
        ];

        await showStashDiffFromPanel(fileActionDeps(gitOps), 2, undefined);

        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "vscode.changes",
            "Stash {2}",
            [
                [
                    { filePath: "src/a.ts", content: "stash", ref: "Stash {2}" },
                    { filePath: "src/a.ts", content: "unsaved local content", ref: "Local File" },
                    { filePath: "src/a.ts", content: "stash", ref: "Stash {2}" },
                ],
            ],
        );
        expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalledWith(
            "workbench.action.keepEditor",
        );
        expect(vscodeMock.workspace.fs.stat).not.toHaveBeenCalled();
        expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    });

    it("propagates unrelated local-file errors without opening stash-wide changes", async () => {
        const gitOps = makeGitOps();
        vi.mocked(gitOps.getStashFiles).mockResolvedValueOnce([
            { path: "src/a.ts", status: "M", staged: false, additions: 1, deletions: 1 },
        ]);
        const permissionError = new vscodeMock.FileSystemError(
            "Permission denied",
            "NoPermissions",
        );
        vi.mocked(vscodeMock.workspace.openTextDocument).mockRejectedValueOnce(permissionError);

        await expect(showStashDiffFromPanel(fileActionDeps(gitOps), 2, undefined)).rejects.toBe(
            permissionError,
        );
        expect(createReadonlyDiffUri).not.toHaveBeenCalled();
        expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    });

    it("does not register wide diff URIs when a later local read fails", async () => {
        const gitOps = makeGitOps();
        let finishFirstRead!: () => void;
        const firstRead = new Promise<void>((resolve) => {
            finishFirstRead = resolve;
        });
        let rejectSecondRead!: (error: unknown) => void;
        const secondRead = new Promise<never>((_resolve, reject) => {
            rejectSecondRead = reject;
        });
        vi.mocked(vscodeMock.workspace.openTextDocument)
            .mockResolvedValueOnce({
                getText: () => {
                    finishFirstRead();
                    return "first local content";
                },
            })
            .mockReturnValueOnce(secondRead);
        const permissionError = new vscodeMock.FileSystemError(
            "Permission denied",
            "NoPermissions",
        );

        const showDiff = showStashDiffFromPanel(fileActionDeps(gitOps), 2, undefined);
        await firstRead;
        rejectSecondRead(permissionError);

        await expect(showDiff).rejects.toBe(permissionError);
        expect(createReadonlyDiffUri).not.toHaveBeenCalled();
        expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    });

    it("never routes the whole-stash overview through the unified diff funnel", async () => {
        const gitOps = makeGitOps();

        await showStashDiffFromPanel(fileActionDeps(gitOps), 2, undefined);

        expect(openUnifiedDiffMock).not.toHaveBeenCalled();
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "vscode.changes",
            expect.any(String),
            expect.any(Array),
        );
    });
});

describe("showDiffFromPanel", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    function deps() {
        return { getWorkspaceRoot: () => ({ scheme: "file", path: "/repo" }) };
    }

    it("opens an editable diff comparing HEAD to the working tree, never git.openChange's index-aware pair", async () => {
        await showDiffFromPanel(deps(), "src/a.ts");

        expect(openEditableDiffMock).toHaveBeenCalledWith(
            expect.objectContaining({
                path: "src/a.ts",
                left: { kind: "ref", ref: "HEAD" },
                right: { kind: "worktree" },
                fileUri: expect.objectContaining({ path: "src/a.ts" }),
            }),
            expect.any(Function),
            expect.any(Function),
        );
    });

    it("falls back to the exact prior git.openChange behavior when the viewer declines", async () => {
        await showDiffFromPanel(deps(), "src/a.ts");

        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "git.openChange",
            expect.objectContaining({ path: "src/a.ts" }),
        );
    });
});

describe("selectStashFromPanel", () => {
    it("does not resolve until its asynchronous panel update has been posted", async () => {
        const posted = Promise.withResolvers<void>();
        const postUpdate = vi.fn(() => posted.promise);
        const selection = selectStashFromPanel(stashSelectionDeps(postUpdate), 3);

        await vi.waitFor(() => expect(postUpdate).toHaveBeenCalledOnce());
        let resolved = false;
        void selection.then(() => {
            resolved = true;
        });
        await Promise.resolve();
        expect(resolved).toBe(false);
        posted.resolve();
        await selection;
        expect(resolved).toBe(true);
    });

    it("keeps two sequential awaited stash selections in post order", async () => {
        const firstPost = Promise.withResolvers<void>();
        const secondPost = Promise.withResolvers<void>();
        const order: number[] = [];
        const postUpdate = vi.fn((message: { selectedStashIndex: number }) => {
            order.push(message.selectedStashIndex);
            return message.selectedStashIndex === 1 ? firstPost.promise : secondPost.promise;
        });
        const deps = stashSelectionDeps(postUpdate);
        const selections = (async () => {
            await selectStashFromPanel(deps, 1);
            await selectStashFromPanel(deps, 2);
        })();

        await vi.waitFor(() => expect(order).toEqual([1]));
        firstPost.resolve();
        await vi.waitFor(() => expect(order).toEqual([1, 2]));
        secondPost.resolve();
        await selections;
        expect(order).toEqual([1, 2]);
    });

    it("propagates a rejected post update without a later stale post", async () => {
        const rejection = new Error("whole-index predicate failed");
        const postUpdate = vi.fn(() => Promise.reject(rejection));

        await expect(selectStashFromPanel(stashSelectionDeps(postUpdate), 5)).rejects.toBe(
            rejection,
        );
        expect(postUpdate).toHaveBeenCalledOnce();
    });
});

// Repository discovery reports the realpath, while VS Code names a document by the path it was
// opened through. The stash comparison's local side must still use that document's unsaved text.
describe("panel diffs with a workspace folder opened through a link", () => {
    let folder: LinkedWorkspaceFolder;

    beforeEach(async () => {
        vi.clearAllMocks();
        vscodeMock.workspace.textDocuments = [];
        vi.mocked(vscodeMock.workspace.fs.stat).mockResolvedValue(undefined);
        vi.mocked(vscodeMock.workspace.openTextDocument).mockResolvedValue({
            getText: () => "local file contents",
        });
        // The viewer declines, so each test also sees what the native fallback opens.
        openEditableDiffMock.mockImplementation(
            async (_request: unknown, nativeDelegate: (token: unknown) => Promise<void>) =>
                nativeDelegate({
                    isCancellationRequested: false,
                    onCancellationRequested: () => ({ dispose: () => undefined }),
                }),
        );
        folder = await createLinkedWorkspaceFolder({ "src/a.ts": "saved\n" });
    });

    afterEach(() => folder.dispose());

    const root = () => ({ scheme: "file", path: folder.realRoot, fsPath: folder.realRoot });

    /** Opens one dirty document for `src/a.ts` under `documentRoot` and returns its address. */
    function openDocumentUnder(documentRoot: string): string {
        const fsPath = path.join(documentRoot, "src", "a.ts");
        vscodeMock.workspace.textDocuments = [
            {
                isDirty: true,
                getText: () => "unsaved local content",
                uri: { scheme: "file", fsPath, toString: () => `file://${fsPath}` },
            },
        ] as never;
        return `file://${fsPath}`;
    }

    /** The address the editable diff was asked to open. */
    const editableAddress = () =>
        String(
            (openEditableDiffMock.mock.calls[0]?.[0] as { fileUri?: unknown } | undefined)?.fileUri,
        );

    /** Opens the stash-wide comparison with one dirty document and returns its local text. */
    async function localSideWithDocumentUnder(documentRoot: string): Promise<unknown> {
        const gitOps = makeGitOps();
        vi.mocked(gitOps.getStashFiles).mockResolvedValueOnce([
            { path: "src/a.ts", status: "M", staged: false, additions: 1, deletions: 1 },
        ]);
        openDocumentUnder(documentRoot);

        await showStashDiffFromPanel({ gitOps, getWorkspaceRoot: () => root() }, 2, undefined);

        return createReadonlyDiffUri.mock.calls.find(([, , ref]) => ref === "Local File")?.[1];
    }

    // The editable diff edits the document it opens. Opened by the real path, VS Code would
    // hold a second document beside the one the user types in, and the diff would edit that.
    it("opens the changed-file diff on the document the user opened through the link", async () => {
        const address = openDocumentUnder(folder.linkRoot);

        await showDiffFromPanel(
            { ...fileActionDeps(makeGitOps()), getWorkspaceRoot: () => root() },
            "src/a.ts",
        );

        expect(
            editableAddress(),
            "the editable diff opened the real path, a second document beside the user's",
        ).toBe(address);
        // VS Code's Git extension finds its change by the exact address Git reports, the real
        // path, so the built-in command must keep that address or it silently does nothing.
        expect(
            String(vi.mocked(vscodeMock.commands.executeCommand).mock.calls[0]?.[1]),
            "the native fallback was handed the link spelling, which VS Code's Git does not know",
        ).toBe(String(vscodeMock.Uri.joinPath(root(), "src/a.ts")));
    });

    // One file can be open twice, under two links. The one holding unsaved typing is the one the
    // user works in; the second link is never the opened-folder spelling, so only open-document
    // selection can reach it.
    function openCleanAndTypedDocuments(): string {
        const clean = path.join(folder.linkRoot, "src", "a.ts");
        const typed = path.join(folder.secondLinkRoot, "src", "a.ts");
        vscodeMock.workspace.textDocuments = [
            {
                isDirty: false,
                getText: () => "clean editor text",
                uri: { scheme: "file", fsPath: clean, toString: () => `file://${clean}` },
            },
            {
                isDirty: true,
                getText: () => "typed in the second link",
                uri: { scheme: "file", fsPath: typed, toString: () => `file://${typed}` },
            },
        ] as never;
        return `file://${typed}`;
    }

    it("opens the changed-file diff on the linked document holding unsaved typing", async () => {
        const typed = openCleanAndTypedDocuments();

        await showDiffFromPanel(
            { ...fileActionDeps(makeGitOps()), getWorkspaceRoot: () => root() },
            "src/a.ts",
        );

        expect(
            editableAddress(),
            "the editable diff opened the clean document, not the one holding unsaved typing",
        ).toBe(typed);
    });

    it("uses the unsaved text of the linked document holding unsaved typing", async () => {
        const gitOps = makeGitOps();
        vi.mocked(gitOps.getStashFiles).mockResolvedValueOnce([
            { path: "src/a.ts", status: "M", staged: false, additions: 1, deletions: 1 },
        ]);
        openCleanAndTypedDocuments();

        await showStashDiffFromPanel({ gitOps, getWorkspaceRoot: () => root() }, 2, undefined);

        expect(
            createReadonlyDiffUri.mock.calls.find(([, , ref]) => ref === "Local File")?.[1],
            "the stash comparison took the clean document, not the one holding unsaved typing",
        ).toBe("typed in the second link");
    });

    it("opens a file nobody has open through the workspace folder the user opened", async () => {
        await showDiffFromPanel(
            { ...fileActionDeps(makeGitOps()), getWorkspaceRoot: () => root() },
            "src/a.ts",
        );

        expect(
            editableAddress(),
            "the editable diff opened the real path, not the folder the user opened",
        ).toBe(`file://${path.join(folder.linkRoot, "src", "a.ts")}`);
    });

    it("opens the single-file stash diff on the document the user opened through the link", async () => {
        const address = openDocumentUnder(folder.linkRoot);

        await showStashDiffFromPanel(
            { gitOps: makeGitOps(), getWorkspaceRoot: () => root() },
            2,
            "src/a.ts",
            false,
        );

        expect(
            editableAddress(),
            "the stash diff opened the real path, a second document beside the user's",
        ).toBe(address);
    });

    it("opens the single-file stash diff on the linked document holding unsaved typing", async () => {
        const typed = openCleanAndTypedDocuments();

        await showStashDiffFromPanel(
            { gitOps: makeGitOps(), getWorkspaceRoot: () => root() },
            2,
            "src/a.ts",
            false,
        );

        expect(
            editableAddress(),
            "the stash diff opened the clean document, not the one holding unsaved typing",
        ).toBe(typed);
    });

    it("uses the unsaved text of a document opened through the link", async () => {
        expect(
            await localSideWithDocumentUnder(folder.linkRoot),
            "the document opened through the link was missed, so the saved file was shown",
        ).toBe("unsaved local content");
    });

    it("never takes the text of a document in a different folder with a similar path", async () => {
        expect(
            await localSideWithDocumentUnder(folder.decoyRoot),
            "a document in <root>-copy was taken for the repository's file",
        ).toBe("local file contents");
    });
});
