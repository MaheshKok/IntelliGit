import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Windows spellings, reproduced on any host: `node:path` behaves as `node:path/win32`. The
// opened-folder map reads no disk, so the folders below need not exist.
const mocks = vi.hoisted(() => ({
    textDocuments: [] as Array<{
        uri: {
            scheme: string;
            fsPath: string;
            query?: string;
            fragment?: string;
            toString(): string;
        };
        isDirty: boolean;
    }>,
}));

vi.mock("node:path", async () => {
    const actual = await vi.importActual<typeof import("node:path")>("node:path");
    return { ...actual.win32, default: actual.win32 };
});
vi.mock("vscode", () => {
    interface FakeFileUri {
        scheme: string;
        fsPath: string;
        query: string;
        fragment: string;
        toString(): string;
        with(change: { query?: string; fragment?: string }): FakeFileUri;
    }
    const file = (fsPath: string, query = "", fragment = ""): FakeFileUri => ({
        scheme: "file",
        fsPath,
        query,
        fragment,
        toString: () =>
            `file:${fsPath}${query ? `?${query}` : ""}${fragment ? `#${fragment}` : ""}`,
        with: (change) => file(fsPath, change.query ?? query, change.fragment ?? fragment),
    });
    return {
        Uri: { file: (fsPath: string) => file(fsPath) },
        workspace: { textDocuments: mocks.textDocuments },
    };
});

import { editorUriFor, findOpenTextDocument } from "../../../src/utils/openTextDocuments";
import { setOpenedFolders } from "../../../src/utils/repositoryRoot";

// VS Code's URIs always carry a query and a fragment, empty when unused.
function uri(fsPath: string, scheme = "file") {
    return { scheme, fsPath, query: "", fragment: "", toString: () => `${scheme}:${fsPath}` };
}

function open(fsPath: string, scheme = "file", isDirty = false) {
    const document = { uri: uri(fsPath, scheme), isDirty };
    mocks.textDocuments.push(document);
    return document;
}

const target = (fsPath: string, scheme = "file") => uri(fsPath, scheme) as never;

// Some extensions open a file URI with a query or a fragment. VS Code keeps that as a separate
// document, so it is never the file's own document, however unsaved it is.
describe("a file URI with a query or a fragment", () => {
    beforeEach(() => {
        mocks.textDocuments.length = 0;
        setOpenedFolders([]);
    });

    it.each([
        ["a query", { query: "variant", fragment: "" }, "?variant"],
        ["a different fragment", { query: "", fragment: "L10" }, "#L10"],
    ])("never takes a dirty document with %s over the clean exact one", (_kind, parts, suffix) => {
        const exact = open("C:\\Repo\\a.ts");
        mocks.textDocuments.push({
            uri: {
                ...uri("C:\\Repo\\a.ts"),
                ...parts,
                toString: () => `file:C:\\Repo\\a.ts${suffix}`,
            },
            isDirty: true,
        });

        expect(
            findOpenTextDocument(target("C:\\Repo\\a.ts")),
            "a document opened with another query or fragment was taken for the file's own",
        ).toBe(exact);
    });
});

// One file can be open twice, under two spellings. The one holding unsaved typing is the one
// the user is working in, so it wins; with nothing unsaved, the exact address still wins.
describe("one file open under two spellings", () => {
    beforeEach(() => {
        mocks.textDocuments.length = 0;
        setOpenedFolders([
            ["d:\\Linked", "C:\\Repo"],
            ["e:\\Second", "C:\\Repo"],
        ]);
    });

    afterEach(() => setOpenedFolders([]));

    it("takes the alias holding unsaved typing over a clean one", () => {
        open("d:\\Linked\\a.ts");
        const typedIn = open("e:\\Second\\a.ts", "file", true);

        const unsaved = "the clean document was taken over the one holding unsaved typing";
        expect(findOpenTextDocument(target("C:\\Repo\\a.ts")), unsaved).toBe(typedIn);
        expect(editorUriFor(target("C:\\Repo\\a.ts")), unsaved).toBe(typedIn.uri);
    });

    it("takes an alias holding unsaved typing over a clean document at the exact address", () => {
        open("C:\\Repo\\a.ts");
        const typedIn = open("d:\\Linked\\a.ts", "file", true);

        expect(
            findOpenTextDocument(target("C:\\Repo\\a.ts")),
            "the clean document at the exact address was taken over the one holding unsaved typing",
        ).toBe(typedIn);
    });

    it("keeps the exact address when it holds unsaved typing too", () => {
        const exact = open("C:\\Repo\\a.ts", "file", true);
        open("d:\\Linked\\a.ts", "file", true);

        expect(
            findOpenTextDocument(target("C:\\Repo\\a.ts")),
            "the exact address lost to another spelling though both hold unsaved typing",
        ).toBe(exact);
    });
});

describe("open documents through Windows workspace folders that are links", () => {
    beforeEach(() => {
        mocks.textDocuments.length = 0;
        // VS Code's lowercase drive letter on the opened junction; the real folder as Git says it.
        setOpenedFolders([["d:\\Linked", "C:\\Repo"]]);
    });

    afterEach(() => setOpenedFolders([]));

    it("takes the exact address first", () => {
        open("d:\\Linked\\a.ts");
        const exact = open("C:\\Repo\\a.ts");

        expect(
            findOpenTextDocument(target("C:\\Repo\\a.ts")),
            "a document under another spelling was taken before the one at the exact address",
        ).toBe(exact);
    });

    it("matches a document opened through the junction with another drive and folder case", () => {
        const document = open("d:\\linked\\src\\a.ts");

        expect(
            findOpenTextDocument(target("C:\\Repo\\src\\a.ts")),
            "the drive letter or the opened folder was compared with its letter case",
        ).toBe(document);
    });

    it("matches VS Code's lowercase drive letter on the real path", () => {
        const document = open("c:\\Repo\\src\\a.ts");

        expect(
            findOpenTextDocument(target("C:\\Repo\\src\\a.ts")),
            "the drive letter was compared with its letter case",
        ).toBe(document);
    });

    // A case-sensitive Windows folder (made by WSL, or by `fsutil setCaseSensitiveInfo`) can hold
    // both names; taking one's buffer for the other would show or edit the wrong file.
    it.each([
        ["at the real path", "C:\\Repo\\Makefile"],
        ["through the junction", "d:\\Linked\\Makefile"],
    ])("never takes Makefile's document for makefile %s", (_where, documentPath) => {
        open(documentPath);

        expect(
            findOpenTextDocument(target("C:\\Repo\\makefile")),
            "a file name below the folder was compared without its letter case",
        ).toBeUndefined();
    });

    it("never matches a different folder with a similar path", () => {
        open("d:\\Linked-copy\\a.ts");
        open("C:\\Repo-copy\\a.ts");

        expect(findOpenTextDocument(target("C:\\Repo\\a.ts"))).toBeUndefined();
    });

    it("never matches a document that is not a file", () => {
        open("d:\\Linked\\a.ts", "untitled");

        expect(
            findOpenTextDocument(target("C:\\Repo\\a.ts")),
            "a document that is not a file on disk was matched as one",
        ).toBeUndefined();
    });

    it("never matches for a target that is not a file", () => {
        open("d:\\Linked\\a.ts");

        expect(
            findOpenTextDocument(target("C:\\Repo\\a.ts", "git")),
            "a Git revision was matched to the working-tree document",
        ).toBeUndefined();
    });

    it("opens a file at the open document's own address", () => {
        const document = open("d:\\linked\\a.ts");

        expect(editorUriFor(target("C:\\Repo\\a.ts"))).toBe(document.uri);
    });

    it("opens a file nobody has open through the folder the user opened", () => {
        expect(
            String(editorUriFor(target("C:\\Repo\\src\\a.ts"))),
            "the file was opened by its real path, not through the folder the user opened",
        ).toBe("file:d:\\Linked\\src\\a.ts");
    });

    // The query or fragment names a separate document, so dropping it would open the plain file
    // that the open-document lookup had just refused to take for this address.
    it.each([
        ["a query", { query: "variant", fragment: "" }, "?variant"],
        ["a fragment", { query: "", fragment: "L10" }, "#L10"],
    ])(
        "keeps %s when it opens a file through the folder the user opened",
        (_kind, parts, suffix) => {
            const queried = { ...uri("C:\\Repo\\src\\a.ts"), ...parts } as never;

            expect(
                String(editorUriFor(queried)),
                "the query or fragment was dropped when the file was spelled through the opened folder",
            ).toBe(`file:d:\\Linked\\src\\a.ts${suffix}`);
        },
    );

    it("keeps any other address as it is", () => {
        const elsewhere = target("E:\\Other\\a.ts");
        const revision = target("C:\\Repo\\a.ts", "git");

        expect(editorUriFor(elsewhere)).toBe(elsewhere);
        expect(editorUriFor(revision)).toBe(revision);
    });
});
