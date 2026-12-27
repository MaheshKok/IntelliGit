import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Windows path rules on any host: the folder spellings below are Windows paths, and a CI run on
// Windows must agree with this one on which open document the loader picks.
vi.mock("node:path", async () => {
    const actual = await vi.importActual<typeof import("node:path")>("node:path");
    return { ...actual.win32, default: actual.win32 };
});

const mocks = vi.hoisted(() => {
    const fileUri = (fsPath: string) => ({
        scheme: "file",
        fsPath,
        toString: () => `file://${fsPath}`,
    });
    return {
        stat: vi.fn(),
        readFile: vi.fn(),
        textDocuments: [] as Array<{
            uri: ReturnType<typeof fileUri>;
            getText(): string;
            isDirty: boolean;
        }>,
        fileUri,
        joinUri: (root: { fsPath: string }, filePath: string) =>
            fileUri(`${root.fsPath}\\${filePath}`),
    };
});

vi.mock("vscode", () => ({
    FileType: { File: 1, Directory: 2, SymbolicLink: 64 },
    Uri: { file: mocks.fileUri, joinPath: mocks.joinUri },
    workspace: {
        fs: { stat: mocks.stat, readFile: mocks.readFile },
        textDocuments: mocks.textDocuments,
    },
}));

import { loadDiffSide } from "../../../src/diff/sideLoader";
import { setOpenedFolders } from "../../../src/utils/repositoryRoot";

function open(fsPath: string, text: string, isDirty = false) {
    mocks.textDocuments.push({ uri: mocks.fileUri(fsPath), getText: () => text, isDirty });
}

const worktreeSide = () =>
    loadDiffSide({
        repoRoot: "C:\\Repo",
        filePath: "file.txt",
        side: { kind: "worktree" },
        maxBytes: 64,
        executor: {} as never,
    });

describe("loadDiffSide with Windows spellings of one file", () => {
    beforeEach(() => {
        mocks.textDocuments.length = 0;
        mocks.stat.mockResolvedValue({ type: 1, size: 5 });
        mocks.readFile.mockResolvedValue(Buffer.from("disk\n"));
        setOpenedFolders([["d:\\Linked", "C:\\Repo"]]);
    });

    afterEach(() => setOpenedFolders([]));

    it("prefers the document at the exact address over one opened through the junction", async () => {
        open("d:\\Linked\\file.txt", "linked buffer\n");
        open("C:\\Repo\\file.txt", "exact buffer\n");

        expect(
            await worktreeSide(),
            "a document under another spelling was taken before the one at the exact address",
        ).toMatchObject({ status: "loaded", text: "exact buffer\n" });
    });

    it("takes the junction document holding unsaved typing over a clean exact one", async () => {
        open("C:\\Repo\\file.txt", "exact saved\n");
        open("d:\\Linked\\file.txt", "typed through junction\n", true);

        expect(
            await worktreeSide(),
            "the clean document was taken over the one holding unsaved typing",
        ).toMatchObject({ status: "loaded", text: "typed through junction\n" });
    });
});
