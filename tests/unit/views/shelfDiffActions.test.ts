import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    createLinkedWorkspaceFolder,
    type LinkedWorkspaceFolder,
} from "../../helpers/linkedWorkspaceFolder";

const vscodeMock = vi.hoisted(() => ({
    commands: { executeCommand: vi.fn(async () => undefined) },
    Uri: {
        file: vi.fn((fsPath: string) => ({
            scheme: "file",
            fsPath,
            toString: () => `file://${fsPath}`,
        })),
        joinPath: vi.fn(
            (root: { scheme?: string; path?: string; fsPath?: string }, path: string) => ({
                root,
                path,
                // Only the linked-folder suite gives its root an `fsPath`. The `/` is a Windows
                // separator too, so the path comparisons under test still apply there.
                ...(root.fsPath === undefined
                    ? {}
                    : { scheme: root.scheme, fsPath: `${root.fsPath}/${path}` }),
                toString: () => `${root.scheme ?? "file"}://${root.path ?? ""}/${path}`,
            }),
        ),
    },
    workspace: {
        fs: { stat: vi.fn(async () => undefined) },
        openTextDocument: vi.fn(async () => ({ getText: () => "local file contents" })),
        textDocuments: [],
    },
}));
const createReadonlyDiffUri = vi.hoisted(() =>
    vi.fn((filePath: string, content: string, ref: string) => ({ filePath, content, ref })),
);
// shelfDiffActions.ts imports both diff openers cross-module, so they can be mocked directly here.
// The beforeEach below makes either opener immediately invoke its native delegate -- simulating a
// decline -- so existing fallback assertions stay valid while dedicated tests assert the selected
// opener and its request.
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

import { showShelfDiffFromPanel, type ShelfDiffReader } from "../../../src/views/shelfDiffActions";
import type { ShelfFileEntry } from "../../../src/shelf/model";

const shelfFiles = [
    {
        changeId: "change-1",
        worktreeBlock: { path: "src/a.ts", status: "M" },
        binary: false,
        untracked: false,
        baseAvailability: "full",
        exactReconstruction: true,
        lifecycle: "shelved",
    },
] as ShelfFileEntry[];

function reader(overrides: Partial<ShelfDiffReader> = {}): ShelfDiffReader {
    return {
        getShelfFiles: vi.fn(async () => shelfFiles),
        getShelfDiffContents: vi.fn(async () => ({
            path: "src/a.ts",
            binary: false,
            base: Buffer.from("base contents"),
            shelved: Buffer.from("shelved contents"),
        })),
        ...overrides,
    };
}

function deps(source: ShelfDiffReader) {
    return { shelfReader: source, getWorkspaceRoot: () => ({ scheme: "file", path: "/repo" }) };
}

describe("showShelfDiffFromPanel", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vscodeMock.workspace.textDocuments = [];
        vi.mocked(vscodeMock.workspace.fs.stat).mockResolvedValue(undefined);
        vi.mocked(vscodeMock.workspace.openTextDocument).mockResolvedValue({
            getText: () => "local file contents",
        });
        openUnifiedDiffMock.mockImplementation(async (_request: unknown, nativeDelegate: never) =>
            (
                nativeDelegate as (token: {
                    isCancellationRequested: boolean;
                    onCancellationRequested: () => { dispose(): void };
                }) => Promise<void>
            )({
                isCancellationRequested: false,
                onCancellationRequested: () => ({ dispose: () => undefined }),
            }),
        );
        openEditableDiffMock.mockImplementation(async (_request: unknown, nativeDelegate: never) =>
            (
                nativeDelegate as (token: {
                    isCancellationRequested: boolean;
                    onCancellationRequested: () => { dispose(): void };
                }) => Promise<void>
            )({
                isCancellationRequested: false,
                onCancellationRequested: () => ({ dispose: () => undefined }),
            }),
        );
    });

    it("shows the immutable base-to-shelved view with exact side labels", async () => {
        const source = reader();

        await showShelfDiffFromPanel(deps(source), "shelf-1", "change-1", "baseToShelved");

        expect(createReadonlyDiffUri).toHaveBeenCalledWith(
            "src/a.ts",
            "base contents",
            "Base (HEAD at shelve)",
        );
        expect(createReadonlyDiffUri).toHaveBeenCalledWith(
            "src/a.ts",
            "shelved contents",
            "Shelved",
        );
        expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            { filePath: "src/a.ts", content: "base contents", ref: "Base (HEAD at shelve)" },
            { filePath: "src/a.ts", content: "shelved contents", ref: "Shelved" },
            "src/a.ts (Base (HEAD at shelve) <-> Shelved)",
        );
    });

    it("opens a selected shelf diff in a non-preview editor tab when requested", async () => {
        const source = reader();

        await showShelfDiffFromPanel(deps(source), "shelf-1", "change-1", "baseToShelved", true);

        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            { filePath: "src/a.ts", content: "base contents", ref: "Base (HEAD at shelve)" },
            { filePath: "src/a.ts", content: "shelved contents", ref: "Shelved" },
            "src/a.ts (Base (HEAD at shelve) <-> Shelved)",
            { preview: false },
        );
    });

    it("uses an explicit unavailable-base document instead of current file history", async () => {
        const source = reader({
            getShelfDiffContents: vi.fn(async () => ({
                path: "src/a.ts",
                binary: false,
                base: undefined,
                shelved: Buffer.from("shelved contents"),
            })),
        });

        await showShelfDiffFromPanel(deps(source), "shelf-1", "change-1", "baseToShelved");

        expect(createReadonlyDiffUri).toHaveBeenCalledWith(
            "src/a.ts",
            "Base content is unavailable for this shelf entry.",
            "Base unavailable",
        );
        expect(createReadonlyDiffUri).not.toHaveBeenCalledWith(
            "src/a.ts",
            "local file contents",
            expect.any(String),
        );
        expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
    });

    it.each([
        ["baseToShelved", "Base (HEAD at shelve)", "Shelved"],
        ["shelvedToLocal", "Shelved", "Local"],
    ] as const)(
        "shows a placeholder on both sides for binary shelf entries without decoding bytes",
        async (mode, leftLabel, rightLabel) => {
            const base = Buffer.from([0, 255]);
            const shelved = Buffer.from([255, 0]);
            const source = reader({
                getShelfDiffContents: vi.fn(async () => ({
                    path: "images/logo.png",
                    binary: true,
                    base,
                    shelved,
                })),
            });
            const baseToString = vi.spyOn(base, "toString");
            const shelvedToString = vi.spyOn(shelved, "toString");

            await showShelfDiffFromPanel(deps(source), "shelf-1", "change-1", mode);

            expect(createReadonlyDiffUri).toHaveBeenNthCalledWith(
                1,
                "images/logo.png",
                "Binary file — text diff is unavailable.",
                leftLabel,
            );
            expect(createReadonlyDiffUri).toHaveBeenNthCalledWith(
                2,
                "images/logo.png",
                "Binary file — text diff is unavailable.",
                rightLabel,
            );
            expect(baseToString).not.toHaveBeenCalled();
            expect(shelvedToString).not.toHaveBeenCalled();
            expect(vscodeMock.workspace.openTextDocument).not.toHaveBeenCalled();
        },
    );

    it("compares shelved content with the current local file using read-only documents", async () => {
        const source = reader();

        await showShelfDiffFromPanel(deps(source), "shelf-1", "change-1", "shelvedToLocal");

        expect(createReadonlyDiffUri).toHaveBeenCalledWith(
            "src/a.ts",
            "shelved contents",
            "Shelved",
        );
        expect(createReadonlyDiffUri).toHaveBeenCalledWith(
            "src/a.ts",
            "local file contents",
            "Local",
        );
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            { filePath: "src/a.ts", content: "shelved contents", ref: "Shelved" },
            { filePath: "src/a.ts", content: "local file contents", ref: "Local" },
            "src/a.ts (Shelved <-> Local)",
        );
    });

    it("opens one pinned whole-shelf changes session when requested", async () => {
        const source = reader({
            getShelfFiles: vi.fn(async () => [
                ...shelfFiles,
                {
                    ...shelfFiles[0],
                    changeId: "change-2",
                    worktreeBlock: { path: "src/b.ts", status: "M" as const },
                },
            ]),
            getShelfDiffContents: vi.fn(async (_id, changeId) => ({
                path: changeId === "change-1" ? "src/a.ts" : "src/b.ts",
                binary: false,
                base: Buffer.from("base"),
                shelved: Buffer.from("shelved"),
            })),
        });

        await showShelfDiffFromPanel(deps(source), "shelf-1", undefined, "baseToShelved", true);

        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledTimes(2);
        expect(vscodeMock.commands.executeCommand).toHaveBeenNthCalledWith(
            1,
            "vscode.changes",
            "Shelf shelf-1",
            expect.arrayContaining([
                [
                    { filePath: "src/a.ts", content: "base", ref: "Base (HEAD at shelve)" },
                    { filePath: "src/a.ts", content: "base", ref: "Base (HEAD at shelve)" },
                    { filePath: "src/a.ts", content: "shelved", ref: "Shelved" },
                ],
                [
                    { filePath: "src/b.ts", content: "base", ref: "Base (HEAD at shelve)" },
                    { filePath: "src/b.ts", content: "base", ref: "Base (HEAD at shelve)" },
                    { filePath: "src/b.ts", content: "shelved", ref: "Shelved" },
                ],
            ]),
        );
        expect(vscodeMock.commands.executeCommand).toHaveBeenNthCalledWith(
            2,
            "workbench.action.keepEditor",
        );
    });

    it("opens a whole-shelf changes session with every shelf entry", async () => {
        const source = reader({
            getShelfFiles: vi.fn(async () => [
                ...shelfFiles,
                {
                    ...shelfFiles[0],
                    changeId: "change-2",
                    worktreeBlock: { path: "src/b.ts", status: "M" },
                },
            ]),
            getShelfDiffContents: vi.fn(async (_id, changeId) => ({
                path: changeId === "change-1" ? "src/a.ts" : "src/b.ts",
                binary: false,
                base: Buffer.from("base"),
                shelved: Buffer.from("shelved"),
            })),
        });

        await showShelfDiffFromPanel(deps(source), "shelf-1", undefined, "baseToShelved");

        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "vscode.changes",
            "Shelf shelf-1",
            expect.arrayContaining([
                [
                    { filePath: "src/a.ts", content: "base", ref: "Base (HEAD at shelve)" },
                    { filePath: "src/a.ts", content: "base", ref: "Base (HEAD at shelve)" },
                    { filePath: "src/a.ts", content: "shelved", ref: "Shelved" },
                ],
                [
                    { filePath: "src/b.ts", content: "base", ref: "Base (HEAD at shelve)" },
                    { filePath: "src/b.ts", content: "base", ref: "Base (HEAD at shelve)" },
                    { filePath: "src/b.ts", content: "shelved", ref: "Shelved" },
                ],
            ]),
        );
    });

    it("keeps row 5a baseToShelved diffs in the unified funnel without invoking its native delegate", async () => {
        const source = reader();
        openUnifiedDiffMock.mockResolvedValueOnce(undefined);

        await showShelfDiffFromPanel(deps(source), "shelf-1", "change-1", "baseToShelved");

        expect(openUnifiedDiffMock).toHaveBeenCalledWith(
            expect.objectContaining({
                path: "src/a.ts",
                left: expect.objectContaining({ kind: "provider", label: "Base (HEAD at shelve)" }),
                right: expect.objectContaining({ kind: "provider", label: "Shelved" }),
            }),
            expect.any(Function),
        );
        expect(openEditableDiffMock).not.toHaveBeenCalled();
        expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    });

    it("routes row 5b shelvedToLocal diffs through the editable funnel with the real local file URI on the right", async () => {
        const source = reader();
        openEditableDiffMock.mockResolvedValueOnce(undefined);

        await showShelfDiffFromPanel(deps(source), "shelf-1", "change-1", "shelvedToLocal");

        expect(openEditableDiffMock).toHaveBeenCalledWith(
            expect.objectContaining({
                path: "src/a.ts",
                left: expect.objectContaining({ kind: "provider", label: "Shelved" }),
                right: { kind: "worktree" },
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

    it("keeps binary shelvedToLocal diffs in the unified funnel without invoking its native delegate", async () => {
        const source = reader({
            getShelfDiffContents: vi.fn(async () => ({
                path: "images/logo.png",
                binary: true,
                base: Buffer.from([0, 255]),
                shelved: Buffer.from([255, 0]),
            })),
        });
        openUnifiedDiffMock.mockResolvedValueOnce(undefined);

        await showShelfDiffFromPanel(deps(source), "shelf-1", "change-1", "shelvedToLocal");

        expect(openUnifiedDiffMock).toHaveBeenCalledWith(
            expect.objectContaining({
                path: "images/logo.png",
                left: expect.objectContaining({ kind: "provider", label: "Shelved" }),
                right: expect.objectContaining({ kind: "provider", label: "Local" }),
            }),
            expect.any(Function),
        );
        expect(openEditableDiffMock).not.toHaveBeenCalled();
        expect(vscodeMock.commands.executeCommand).not.toHaveBeenCalled();
    });

    it("never routes the whole-shelf overview through the unified diff funnel", async () => {
        const source = reader();

        await showShelfDiffFromPanel(deps(source), "shelf-1", undefined, "baseToShelved");

        expect(openUnifiedDiffMock).not.toHaveBeenCalled();
        expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith(
            "vscode.changes",
            expect.any(String),
            expect.any(Array),
        );
    });
});

// Repository discovery reports the realpath, while VS Code names a document by the path it was
// opened through. The shelf comparison's local side must still use that document's unsaved text.
describe("showShelfDiffFromPanel with a workspace folder opened through a link", () => {
    let folder: LinkedWorkspaceFolder;

    beforeEach(async () => {
        vi.clearAllMocks();
        vscodeMock.workspace.textDocuments = [];
        vi.mocked(vscodeMock.workspace.fs.stat).mockResolvedValue(undefined);
        vi.mocked(vscodeMock.workspace.openTextDocument).mockResolvedValue({
            getText: () => "local file contents",
        });
        folder = await createLinkedWorkspaceFolder({ "src/a.ts": "saved\n" });
    });

    afterEach(() => folder.dispose());

    /** Opens the whole-shelf shelved-to-local overview with one dirty document. */
    async function localSideWithDocumentUnder(documentRoot: string): Promise<unknown> {
        const fsPath = path.join(documentRoot, "src", "a.ts");
        vscodeMock.workspace.textDocuments = [
            {
                isDirty: true,
                getText: () => "unsaved local content",
                uri: { scheme: "file", fsPath, toString: () => `file://${fsPath}` },
            },
        ] as never;
        const root = { scheme: "file", path: folder.realRoot, fsPath: folder.realRoot };

        await showShelfDiffFromPanel(
            { shelfReader: reader(), getWorkspaceRoot: () => root as never },
            "shelf-1",
            undefined,
            "shelvedToLocal",
        );

        return createReadonlyDiffUri.mock.calls.find(([, , ref]) => ref === "Local")?.[1];
    }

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

    // The editable diff edits the document it opens; opened by the real path, it would edit
    // a second document beside the one the user types in.
    it("opens the shelved-to-local diff on the document the user opened through the link", async () => {
        const fsPath = path.join(folder.linkRoot, "src", "a.ts");
        vscodeMock.workspace.textDocuments = [
            {
                isDirty: true,
                getText: () => "unsaved local content",
                uri: { scheme: "file", fsPath, toString: () => `file://${fsPath}` },
            },
        ] as never;
        const root = { scheme: "file", path: folder.realRoot, fsPath: folder.realRoot };

        await showShelfDiffFromPanel(
            { shelfReader: reader(), getWorkspaceRoot: () => root as never },
            "shelf-1",
            "change-1",
            "shelvedToLocal",
        );

        expect(
            String(
                (openEditableDiffMock.mock.calls[0]?.[0] as { fileUri?: unknown } | undefined)
                    ?.fileUri,
            ),
            "the shelf diff opened the real path, a second document beside the user's",
        ).toBe(`file://${fsPath}`);
    });

    // One file can be open twice, under two links. The second link is never the opened-folder
    // spelling, so only open-document selection can reach the document holding unsaved typing.
    it("uses and opens the linked document holding unsaved typing", async () => {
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
        const root = { scheme: "file", path: folder.realRoot, fsPath: folder.realRoot };
        const deps = { shelfReader: reader(), getWorkspaceRoot: () => root as never };

        await showShelfDiffFromPanel(deps, "shelf-1", undefined, "shelvedToLocal");
        await showShelfDiffFromPanel(deps, "shelf-1", "change-1", "shelvedToLocal");

        expect(
            createReadonlyDiffUri.mock.calls.find(([, , ref]) => ref === "Local")?.[1],
            "the shelf comparison took the clean document, not the one holding unsaved typing",
        ).toBe("typed in the second link");
        expect(
            String(
                (openEditableDiffMock.mock.calls[0]?.[0] as { fileUri?: unknown } | undefined)
                    ?.fileUri,
            ),
            "the shelf diff opened the clean document, not the one holding unsaved typing",
        ).toBe(`file://${typed}`);
    });
});
