import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    documents: [] as unknown[],
    realpath: vi.fn(async (target: string) => target),
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:fs/promises")>()),
    realpath: mocks.realpath,
}));
vi.mock("vscode", () => ({
    workspace: {
        get textDocuments() {
            return mocks.documents;
        },
        notebookDocuments: [],
    },
    l10n: { t: (message: string) => message },
}));

import { assertChangeBuffersSaved } from "../../../src/views/changeDirtyBuffers";

afterEach(() => {
    mocks.documents = [];
});

describe("assertChangeBuffersSaved", () => {
    // An unrecognized Windows volume leaves both paths lexical: Git's root keeps an uppercase
    // drive while VS Code reports a lowercase one for the same file.
    it("refuses a dirty buffer whose Windows path differs only in letter case", async () => {
        mocks.documents = [
            { uri: { scheme: "file", fsPath: "c:\\Repo\\file.txt" }, isDirty: true },
        ];

        await expect(assertChangeBuffersSaved("C:\\Repo", ["file.txt"])).rejects.toThrow(
            "Save the native editor before selecting partial changes.",
        );
    });

    it("allows a dirty buffer for another file", async () => {
        mocks.documents = [
            { uri: { scheme: "file", fsPath: "c:\\Repo\\other.txt" }, isDirty: true },
        ];

        await expect(assertChangeBuffersSaved("C:\\Repo", ["file.txt"])).resolves.toBeUndefined();
    });
});
