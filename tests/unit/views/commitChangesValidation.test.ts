import { describe, expect, it, vi } from "vitest";

// messageValidation reaches gitHelpers, which imports the extension-host API at load time.
vi.mock("vscode", () => ({ l10n: { t: (message: string) => message } }));

import {
    readCommitFileStatsRequest,
    readCommitSelection,
    readCompareVersionsRequest,
    readOpenCommitFileDiffRequest,
    readSelectCommitParentRequest,
    readSelectCommitRequest,
} from "../../../src/views/messageValidation";
import { MAX_COMBINED_COMMITS, MAX_FILE_STATS_PATHS } from "../../../src/git/commitChanges";

const SHA1 = "a".repeat(40);
const SHA256 = "b".repeat(64);

describe("Compare Versions requests", () => {
    it("accepts full SHA-1 and SHA-256 IDs and abbreviations, trimmed", () => {
        expect(
            readCompareVersionsRequest({
                hash: ` ${SHA256} `,
                older: "abc1234",
                newer: SHA1,
            }),
        ).toEqual({ kind: "versions", hash: SHA256, older: "abc1234", newer: SHA1 });
    });

    it("refuses anything Git could read as an option, a name or a range", () => {
        for (const bad of ["--output=x", "HEAD", "abc12", "a".repeat(41), `${SHA1}..${SHA1}`]) {
            expect(() =>
                readCompareVersionsRequest({ hash: SHA1, older: bad, newer: SHA1 }),
            ).toThrow("Invalid commit ID for 'older'");
        }
        expect(() => readCompareVersionsRequest({ hash: SHA1, older: SHA1, newer: SHA1 })).toThrow(
            "two different commits",
        );
    });
});

describe("merge parent requests", () => {
    it("takes a whole parent number from one up", () => {
        expect(readSelectCommitParentRequest({ hash: SHA1, parent: 2 })).toEqual({
            kind: "parent",
            hash: SHA1,
            parent: 2,
        });
        // An octopus merge can have more parents than any fixed cap; Git checks that one exists.
        expect(readSelectCommitParentRequest({ hash: SHA1, parent: 65 })).toMatchObject({
            parent: 65,
        });
        for (const parent of [0, -1, 1.5, "2", Number.NaN]) {
            expect(() => readSelectCommitParentRequest({ hash: SHA1, parent })).toThrow(
                "Invalid parent number",
            );
        }
    });
});

describe("selections of several rows", () => {
    it("keeps two or more distinct rows and drops a lone one", () => {
        expect(readCommitSelection([SHA1, "c".repeat(40), SHA1])).toEqual([SHA1, "c".repeat(40)]);
        expect(readCommitSelection([SHA1, SHA1])).toBeUndefined();
        expect(readCommitSelection(undefined)).toBeUndefined();
    });

    it("shows the clicked row alone for a selection longer than the combined view reads", () => {
        const many = Array.from({ length: MAX_COMBINED_COMMITS + 1 }, (_, i) =>
            i.toString(16).padStart(40, "0"),
        );
        expect(readCommitSelection(many)).toBeUndefined();
        expect(readSelectCommitRequest({ hash: SHA1, selection: many })).toEqual({ hash: SHA1 });
    });

    it("rejects a selection with something that is not a commit ID", () => {
        expect(() => readCommitSelection([SHA1, "-p"])).toThrow("Invalid commit ID");
        expect(() => readCommitSelection("abc1234")).toThrow("Expected string[]");
    });
});

describe("commit file diff requests", () => {
    it("names the left side by a parent number or a revision, with a rename's source path", () => {
        expect(
            readOpenCommitFileDiffRequest({
                commitHash: SHA256,
                filePath: "src/new.ts",
                oldPath: "src/old.ts",
                fromHash: "abc1234",
            }),
        ).toEqual({
            commitHash: SHA256,
            filePath: "src/new.ts",
            oldPath: "src/old.ts",
            fromHash: "abc1234",
        });
        expect(
            readOpenCommitFileDiffRequest({ commitHash: SHA1, filePath: "a.ts", parentNumber: 2 }),
        ).toEqual({ commitHash: SHA1, filePath: "a.ts", parentNumber: 2 });
    });

    it("refuses both sides at once, paths outside the repository and a bad revision", () => {
        expect(() =>
            readOpenCommitFileDiffRequest({
                commitHash: SHA1,
                filePath: "a.ts",
                parentNumber: 1,
                fromHash: SHA1,
            }),
        ).toThrow("not both");
        expect(() =>
            readOpenCommitFileDiffRequest({ commitHash: SHA1, filePath: "a.ts", oldPath: "../x" }),
        ).toThrow();
        expect(() =>
            readOpenCommitFileDiffRequest({ commitHash: SHA1, filePath: "a.ts", fromHash: "-x" }),
        ).toThrow("Invalid commit ID for 'fromHash'");
    });
});

describe("line-count requests", () => {
    it("takes the two full sides and a bounded batch of listed files", () => {
        expect(
            readCommitFileStatsRequest({
                from: SHA1,
                to: SHA256,
                files: [{ path: "src/new.ts", oldPath: "src/old.ts" }, { path: "a b\tc.ts" }],
            }),
        ).toEqual({
            from: SHA1,
            to: SHA256,
            files: [{ path: "src/new.ts", oldPath: "src/old.ts" }, { path: "a b\tc.ts" }],
        });
    });

    it("refuses abbreviations, too many files and paths Git never lists", () => {
        expect(() =>
            readCommitFileStatsRequest({ from: "abc1234", to: SHA1, files: [{ path: "a" }] }),
        ).toThrow("Invalid object ID");
        expect(() =>
            readCommitFileStatsRequest({
                from: SHA1,
                to: SHA1,
                files: Array.from({ length: MAX_FILE_STATS_PATHS + 1 }, (_, i) => ({
                    path: `f${i}`,
                })),
            }),
        ).toThrow("Invalid file list");
        expect(() =>
            readCommitFileStatsRequest({ from: SHA1, to: SHA1, files: [{ path: "../etc" }] }),
        ).toThrow();
        expect(() => readCommitFileStatsRequest({ from: SHA1, to: SHA1, files: ["a.ts"] })).toThrow(
            "Expected an object",
        );
    });
});
