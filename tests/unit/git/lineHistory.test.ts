import { describe, expect, it, vi } from "vitest";
import {
    getLineHistory,
    parseLineHistory,
    parseLineRangePatch,
} from "../../../src/git/lineHistory";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

/** One line-log record as Git writes it for `--format=%x1e<fields>`. */
function record(hash: string, parents: string, subject: string, patch = ""): string {
    const fields = [
        hash,
        parents,
        "Author",
        "author@example.test",
        "2026-01-01T00:00:00Z",
        "Committer",
        "committer@example.test",
        "2026-01-01T00:00:00Z",
        subject,
    ].join("\0");
    // Git ends every patch line, so the next record always starts a line.
    return `\x1e${fields}\n${patch ? `\n${patch.endsWith("\n") ? patch : `${patch}\n`}` : ""}`;
}

const header = (from: string | null, to: string) =>
    [
        `diff --git a/${from ?? to} b/${to}`,
        from === null ? "--- /dev/null" : `--- a/${from}`,
        `+++ b/${to}`,
    ].join("\n");

describe("line history parsing", () => {
    it("reads names per record and keeps the newer name across a merge without a patch", () => {
        const output = [
            record(A, B, "edit", `${header("new.txt", "new.txt")}\n@@ -1,1 +1,1 @@\n-a\n+b\n`),
            record(B, `${C} ${C}`, "merge"),
            record(
                C,
                "",
                `rename \x1e ${"x"}`,
                `${header("old.txt", "new.txt")}\n@@ -2,1 +1,1 @@\n-a\n+a2\n`,
            ),
            record(
                "d".repeat(40),
                "",
                "create",
                `${header(null, "old.txt")}\n@@ -0,0 +2,1 @@\n+a\n`,
            ),
        ].join("");
        const { entries, patches } = parseLineHistory(output, "new.txt");
        expect(
            entries.map((entry) => [
                entry.subject,
                entry.pathAtRevision,
                entry.status,
                entry.previousPath,
            ]),
        ).toEqual([
            ["edit", "new.txt", "modified", undefined],
            ["merge", "new.txt", "modified", undefined],
            [`rename \x1e x`, "new.txt", "renamed", "old.txt"],
            ["create", "old.txt", "added", undefined],
        ]);
        expect(entries[1].parents).toEqual([C, C]);
        expect(patches.get(B)).toBe("");
        expect(parseLineRangePatch(patches.get(A)!)).toMatchObject({ before: ["a"], after: ["b"] });
    });

    it("drops the record a byte budget cut short", () => {
        const output =
            record(A, B, "kept", "@@ -1 +1 @@\n-a\n+b\n") + record(B, "", "cut", "@@ -1,9");
        const { entries } = parseLineHistory(output, "f.txt", true);
        expect(entries.map((entry) => entry.subject)).toEqual(["kept"]);
    });

    it("decodes quoted names and the tab Git adds after a name with a space", () => {
        const quoted = [
            'diff --git "a/t\\303\\244b\\tx.txt" "b/t\\303\\244b\\tx.txt"',
            '--- "a/t\\303\\244b\\tx.txt"',
            '+++ "b/t\\303\\244b\\tx.txt"',
            "@@ -1 +1 @@",
            "-a",
            "+b",
        ].join("\n");
        const spaced = ["--- a/sp ace.txt\t", "+++ b/sp ace.txt\t", "@@ -1 +1 @@", "-a", "+b"].join(
            "\n",
        );
        const output = record(A, B, "quoted", quoted) + record(B, "", "spaced", spaced);
        const { entries } = parseLineHistory(output, "täb\tx.txt");
        expect(entries.map((entry) => entry.pathAtRevision)).toEqual(["täb\tx.txt", "sp ace.txt"]);
    });

    it("keeps a character outside the BMP whole in a quoted name", () => {
        // With core.quotePath=false, Git quotes the tab but leaves the emoji as it is.
        const patch = [
            '--- "a/emoji😀\\t.txt"',
            '+++ "b/emoji😀\\t.txt"',
            "@@ -1 +1 @@",
            "-a",
            "+b",
        ];
        const { entries } = parseLineHistory(record(A, B, "emoji", patch.join("\n")), "x");
        expect(entries[0]?.pathAtRevision).toBe("emoji😀\t.txt");
    });

    it("rejects malformed metadata instead of returning an empty history", () => {
        expect(() => parseLineHistory("\x1enot-a-hash\0x\n", "f.txt")).toThrow(/Malformed/);
    });
});

describe("line range patches", () => {
    it("counts blank context lines written without a space and skips no-newline markers", () => {
        const patch = [
            "@@ -3,3 +3,3 @@",
            " keep",
            "",
            "-old",
            "\\ No newline at end of file",
            "+new",
            "\\ No newline at end of file",
            "trailing text outside the hunk",
        ].join("\n");
        expect(parseLineRangePatch(patch)).toEqual({
            before: ["keep", "", "old"],
            after: ["keep", "", "new"],
            oldRange: { startLine: 3, endLine: 5 },
            newRange: { startLine: 3, endLine: 5 },
        });
    });

    it("keeps which side ends the file without a line break when that is the only change", () => {
        const marker = "\\ No newline at end of file";
        const range = {
            oldRange: { startLine: 1, endLine: 1 },
            newRange: { startLine: 1, endLine: 1 },
        };
        expect(
            parseLineRangePatch(["@@ -1 +1 @@", "-before", marker, "+before", ""].join("\n")),
            "a line break added at the end",
        ).toEqual({ before: ["before"], after: ["before"], beforeNoFinalNewline: true, ...range });
        expect(
            parseLineRangePatch(["@@ -1 +1 @@", "-before", "+before", marker, ""].join("\n")),
            "the last line break removed",
        ).toEqual({ before: ["before"], after: ["before"], afterNoFinalNewline: true, ...range });
    });

    it("joins the hunks of a range that a commit split", () => {
        const patch = ["@@ -1,1 +1,1 @@", "-a", "+A", "@@ -9,1 +10,1 @@", " z"].join("\n");
        expect(parseLineRangePatch(patch)).toEqual({
            before: ["a", "z"],
            after: ["A", "z"],
            oldRange: { startLine: 1, endLine: 9 },
            newRange: { startLine: 1, endLine: 10 },
        });
        expect(parseLineRangePatch("")).toBeUndefined();
    });
});

describe("line history Git arguments", () => {
    it("pins the walk to one commit, keeps output bounded, and pages with one extra record", async () => {
        const output = record(A, B, "one", "@@ -1 +1 @@\n-a\n+b\n") + record(B, "", "two");
        const runBinary = vi.fn().mockResolvedValue({
            stdout: Buffer.from(output),
            stderr: Buffer.alloc(0),
            exitCode: 0,
            truncated: false,
        });
        const run = vi.fn().mockResolvedValue("");
        const page = await getLineHistory(
            { run, runBinary },
            { filePath: "-dir/a:b.txt", range: { startLine: 3, endLine: 7 }, ref: C, limit: 1 },
        );
        const [args, options] = runBinary.mock.calls[0];
        expect(args).toEqual(
            expect.arrayContaining([
                "log",
                "-L3,7:-dir/a:b.txt",
                "--find-renames",
                "--text",
                "--max-count=2",
            ]),
        );
        expect(args.slice(-3)).toEqual(["--end-of-options", C, "--"]);
        // The editor's spelling of a name need not be the tree's, so Git may compose it on macOS.
        expect(args, "path arguments keep Git's default composition").not.toContain(
            "core.precomposeUnicode=false",
        );
        expect(options.maxOutputBytes).toBeGreaterThan(0);
        expect(page).toMatchObject({ hasMore: true, truncated: false, entries: [{ hash: A }] });
    });

    it("stops the branch-name lookup when the search is cancelled", async () => {
        const controller = new AbortController();
        const runBinary = vi.fn(async (args: string[], options: { signal?: AbortSignal }) => {
            if (args[0] === "for-each-ref") {
                // Cancel arrives while Git lists the refs.
                controller.abort();
                options.signal?.throwIfAborted();
            }
            const stdout =
                args[0] === "for-each-ref" ? "" : record(A, B, "one", "@@ -1 +1 @@\n-a\n+b\n");
            return {
                stdout: Buffer.from(stdout),
                stderr: Buffer.alloc(0),
                exitCode: 0,
                truncated: false,
            };
        });
        const executor = { run: vi.fn().mockResolvedValue(""), runBinary };
        await expect(
            getLineHistory(executor, {
                filePath: "a.txt",
                range: { startLine: 1, endLine: 1 },
                ref: C,
                limit: 5,
                signal: controller.signal,
            }),
            "Cancel during the ref lookup ends the search",
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(executor.run).not.toHaveBeenCalled();
    });

    it("reports a page the byte budget cut short and validates its inputs", async () => {
        const runBinary = vi.fn().mockResolvedValue({
            stdout: Buffer.from(
                record(A, B, "one", "@@ -1 +1 @@\n-a\n+b\n") + record(B, "", "cut"),
            ),
            stderr: Buffer.alloc(0),
            exitCode: 0,
            truncated: true,
        });
        const run = vi.fn().mockResolvedValue("");
        await expect(
            getLineHistory(
                { run, runBinary },
                { filePath: "a.txt", range: { startLine: 1, endLine: 1 }, ref: C, limit: 5 },
            ),
        ).resolves.toMatchObject({ hasMore: false, truncated: true, entries: [{ hash: A }] });
        await expect(
            getLineHistory(
                { run, runBinary },
                { filePath: "../a.txt", range: { startLine: 1, endLine: 1 }, ref: C, limit: 5 },
            ),
        ).rejects.toThrow();
        await expect(
            getLineHistory(
                { run, runBinary },
                { filePath: "a.txt", range: { startLine: 1, endLine: 1 }, ref: "HEAD", limit: 5 },
            ),
        ).rejects.toThrow();
        expect(runBinary).toHaveBeenCalledTimes(1);
    });
});
