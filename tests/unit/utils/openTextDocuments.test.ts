import { beforeEach, describe, expect, it, vi } from "vitest";

// Windows spellings, reproduced on any host: `node:path` behaves as `node:path/win32`, and
// `realpath` answers from a table, as a Windows disk with a junction would.
const mocks = vi.hoisted(() => ({
    textDocuments: [] as Array<{ uri: { scheme: string; fsPath: string; toString(): string } }>,
    realpaths: new Map<string, string>(),
    realpath: vi.fn(),
}));

vi.mock("node:path", async () => {
    const actual = await vi.importActual<typeof import("node:path")>("node:path");
    return { ...actual.win32, default: actual.win32 };
});
vi.mock("node:fs/promises", () => ({ realpath: mocks.realpath }));
vi.mock("vscode", () => ({ workspace: { textDocuments: mocks.textDocuments } }));

import { findOpenTextDocument } from "../../../src/utils/openTextDocuments";

function uri(fsPath: string, scheme = "file") {
    return { scheme, fsPath, toString: () => `${scheme}:${fsPath}` };
}

function open(fsPath: string, scheme = "file") {
    const document = { uri: uri(fsPath, scheme) };
    mocks.textDocuments.push(document);
    return document;
}

const find = (fsPath: string, scheme = "file") =>
    findOpenTextDocument(uri(fsPath, scheme) as never);

describe("findOpenTextDocument with Windows spellings", () => {
    beforeEach(() => {
        mocks.textDocuments.length = 0;
        mocks.realpaths.clear();
        mocks.realpath.mockReset();
        mocks.realpath.mockImplementation(async (target: string) => {
            const resolved = mocks.realpaths.get(target);
            if (resolved === undefined)
                throw Object.assign(new Error(`ENOENT: ${target}`), { code: "ENOENT" });
            return resolved;
        });
    });

    /** Registers paths that exist on disk, each mapped to its canonical spelling. */
    function onDisk(entries: Record<string, string>): void {
        for (const [spelled, canonical] of Object.entries(entries))
            mocks.realpaths.set(spelled, canonical);
    }

    it("takes the exact address without reading the disk", async () => {
        const document = open("C:\\Repo\\src\\a.ts");

        await expect(find("C:\\Repo\\src\\a.ts")).resolves.toBe(document);
        expect(mocks.realpath).not.toHaveBeenCalled();
    });

    it("matches VS Code's lowercase drive letter and another letter case", async () => {
        onDisk({
            "c:\\repo\\SRC\\A.ts": "c:\\repo\\SRC\\A.ts",
            "C:\\Repo\\src\\a.ts": "C:\\Repo\\src\\a.ts",
        });
        const document = open("c:\\repo\\SRC\\A.ts");

        expect(
            await find("C:\\Repo\\src\\a.ts"),
            "two Windows spellings of one file were compared with their letter case",
        ).toBe(document);
    });

    it("matches a document opened through a junction", async () => {
        onDisk({ "D:\\Linked\\a.ts": "C:\\Repo\\a.ts", "C:\\Repo\\a.ts": "C:\\Repo\\a.ts" });
        const document = open("D:\\Linked\\a.ts");

        expect(await find("C:\\Repo\\a.ts")).toBe(document);
    });

    it("matches a deleted file's document through its parent folder", async () => {
        onDisk({ "D:\\Linked": "C:\\Repo", "C:\\Repo": "C:\\Repo" });
        const document = open("D:\\Linked\\gone.ts");

        expect(
            await find("C:\\Repo\\gone.ts"),
            "a file deleted on disk lost its identity because its parent folder was not resolved",
        ).toBe(document);
    });

    it("never matches a different folder with a similar path", async () => {
        onDisk({
            "C:\\Repo-copy\\a.ts": "C:\\Repo-copy\\a.ts",
            "C:\\Repo\\a.ts": "C:\\Repo\\a.ts",
        });
        open("C:\\Repo-copy\\a.ts");

        await expect(find("C:\\Repo\\a.ts")).resolves.toBeUndefined();
    });

    it("never matches a document that is not a file", async () => {
        onDisk({ "D:\\Linked\\a.ts": "C:\\Repo\\a.ts", "C:\\Repo\\a.ts": "C:\\Repo\\a.ts" });
        open("D:\\Linked\\a.ts", "untitled");

        expect(
            await find("C:\\Repo\\a.ts"),
            "a document that is not a file on disk was resolved as one",
        ).toBeUndefined();
    });

    it("never resolves a target that is not a file", async () => {
        open("C:\\Repo\\a.ts");

        await expect(find("C:\\Repo\\a.ts", "git")).resolves.toBeUndefined();
        expect(mocks.realpath).not.toHaveBeenCalled();
    });
});
