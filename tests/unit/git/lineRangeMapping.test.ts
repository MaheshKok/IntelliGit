import { describe, expect, it } from "vitest";
import {
    diffLineHunks,
    mapLineRangeToOlder,
    parseZeroContextHunks,
    splitTextLines,
} from "../../../src/git/lineRangeMapping";

describe("line range mapping", () => {
    it("reads zero-context hunk headers, including omitted counts", () => {
        const diff = [
            "diff --git a/f b/f",
            "@@ -3 +3,2 @@ context",
            "-old",
            "+new",
            "+@@ -9,9 +9,9 @@ added content is not a header",
            "@@ -10,0 +12 @@",
            "+x",
        ].join("\n");
        expect(parseZeroContextHunks(diff)).toEqual([
            { oldStart: 3, oldCount: 1, newStart: 3, newCount: 2 },
            { oldStart: 10, oldCount: 0, newStart: 12, newCount: 1 },
        ]);
    });

    it("shifts a range past insertions and deletions above it", () => {
        const inserted = [{ oldStart: 1, oldCount: 0, newStart: 2, newCount: 2 }];
        expect(mapLineRangeToOlder(inserted, { startLine: 5, endLine: 6 })).toEqual({
            range: { startLine: 3, endLine: 4 },
            changed: true,
        });
        const deleted = [{ oldStart: 2, oldCount: 3, newStart: 1, newCount: 0 }];
        expect(mapLineRangeToOlder(deleted, { startLine: 2, endLine: 2 })).toEqual({
            range: { startLine: 5, endLine: 5 },
            changed: true,
        });
        expect(mapLineRangeToOlder([], { startLine: 4, endLine: 9 })).toEqual({
            range: { startLine: 4, endLine: 9 },
            changed: false,
        });
    });

    it("widens a changed line to its replaced block and drops lines that exist only locally", () => {
        const replaced = [{ oldStart: 4, oldCount: 2, newStart: 4, newCount: 3 }];
        expect(mapLineRangeToOlder(replaced, { startLine: 5, endLine: 5 })).toEqual({
            range: { startLine: 4, endLine: 5 },
            changed: true,
        });
        const sameSize = [{ oldStart: 2, oldCount: 1, newStart: 2, newCount: 1 }];
        expect(mapLineRangeToOlder(sameSize, { startLine: 1, endLine: 3 })).toEqual({
            range: { startLine: 1, endLine: 3 },
            changed: true,
        });
        const added = [{ oldStart: 3, oldCount: 0, newStart: 4, newCount: 2 }];
        expect(mapLineRangeToOlder(added, { startLine: 4, endLine: 5 })).toEqual({
            changed: true,
        });
        expect(mapLineRangeToOlder(added, { startLine: 3, endLine: 6 })).toEqual({
            range: { startLine: 3, endLine: 4 },
            changed: true,
        });
    });

    it("widens a range over committed lines deleted between selected lines", () => {
        const deleted = [{ oldStart: 3, oldCount: 1, newStart: 2, newCount: 0 }];
        expect(mapLineRangeToOlder(deleted, { startLine: 1, endLine: 3 })).toEqual({
            range: { startLine: 1, endLine: 4 },
            changed: true,
        });
        expect(mapLineRangeToOlder(deleted, { startLine: 1, endLine: 2 })).toEqual({
            range: { startLine: 1, endLine: 2 },
            changed: false,
        });
    });

    it("rejects ranges Git would refuse", () => {
        expect(() => mapLineRangeToOlder([], { startLine: 0, endLine: 1 })).toThrow();
        expect(() => mapLineRangeToOlder([], { startLine: 3, endLine: 2 })).toThrow();
    });

    it("diffs texts into the same hunks Git writes and maps through them", () => {
        const saved = splitTextLines("a\nb\nc\nd\ne\n");
        const buffer = splitTextLines("new\na\nb\nC\nd\ne\r\n");
        const hunks = diffLineHunks(saved, buffer);
        expect(hunks).toEqual([
            { oldStart: 0, oldCount: 0, newStart: 1, newCount: 1 },
            { oldStart: 3, oldCount: 1, newStart: 4, newCount: 1 },
        ]);
        expect(mapLineRangeToOlder(hunks, { startLine: 5, endLine: 6 }).range).toEqual({
            startLine: 4,
            endLine: 5,
        });
        expect(diffLineHunks(saved, saved)).toEqual([]);
    });

    it("splits every editor line ending and ignores the final newline", () => {
        expect(splitTextLines("a\r\nb\rc\nd")).toEqual(["a", "b", "c", "d"]);
        expect(splitTextLines("a\n")).toEqual(["a"]);
        expect(splitTextLines("")).toEqual([]);
    });
});
