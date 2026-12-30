import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitExecutor } from "../../../src/git/executor";
import {
    MAX_IGNORED_ENTRIES,
    appendIgnorePatterns,
    findIgnoredPaths,
    findTrackedPaths,
    gitignorePattern,
    listIgnoredEntries,
    parseIgnoredStatus,
} from "../../../src/git/ignoreRules";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const directories: string[] = [];

afterEach(async () => {
    await Promise.all(
        directories.splice(0).map((directory) => removeScratchDirectories(directory)),
    );
});

async function scratch(): Promise<string> {
    const directory = await mkdtemp(path.join(tmpdir(), "intelligit-ignore-rules-"));
    directories.push(directory);
    return directory;
}

function binaryExecutor(
    respond: (args: string[]) => { stdout: string; truncated?: boolean },
): GitExecutor & { runBinary: ReturnType<typeof vi.fn> } {
    return {
        runBinary: vi.fn(async (args: string[]) => {
            const { stdout, truncated = false } = respond(args);
            return { stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), exitCode: 0, truncated };
        }),
    } as unknown as GitExecutor & { runBinary: ReturnType<typeof vi.fn> };
}

describe("gitignorePattern", () => {
    it.each([
        ["notes.txt", false, "/notes.txt"],
        ["docs/build", true, "/docs/build/"],
        ["#hash.txt", false, "/#hash.txt"],
        ["!bang.txt", false, "/!bang.txt"],
        ["star*.log", false, "/star\\*.log"],
        ["what?.md", false, "/what\\?.md"],
        ["[draft].md", false, "/\\[draft].md"],
        ["back\\slash", false, "/back\\\\slash"],
        ["trailing  ", false, "/trailing\\ \\ "],
        ["dir with space ", true, "/dir with space /"],
        ["back\\ ", false, "/back\\\\\\ "],
        ["日本語/ファイル.txt", false, "/日本語/ファイル.txt"],
    ])("anchors and escapes %j", (relativePath, directory, expected) => {
        expect(gitignorePattern(relativePath, directory)).toBe(expected);
    });

    it("refuses names Git cannot express on one line and malformed paths", () => {
        expect(() => gitignorePattern("a\nb", false)).toThrow(/line break/);
        expect(() => gitignorePattern("a\rb", false)).toThrow(/line break/);
        expect(() => gitignorePattern("", false)).toThrow();
        expect(() => gitignorePattern("/abs", false)).toThrow();
        expect(() => gitignorePattern("dir/", true)).toThrow();
    });
});

describe("parseIgnoredStatus", () => {
    it("keeps only ignored records, strips the directory slash and skips rename sources", () => {
        const output = [
            "1 .M N... 100644 100644 100644 abc abc tracked.ts",
            "2 R. N... 100644 100644 100644 abc abc R100 new.ts",
            "! looks-ignored-but-is-a-rename-source",
            "? untracked/",
            "! build/",
            "! src/x.log",
            "",
        ].join("\0");

        expect(parseIgnoredStatus(output, true)).toEqual({
            entries: [
                { path: "build", directory: true },
                { path: "src/x.log", directory: false },
            ],
            truncated: false,
        });
    });

    it("caps the listing and reports that more exists", () => {
        const output = ["! a", "! b", "! c", ""].join("\0");
        expect(parseIgnoredStatus(output, true, 2)).toEqual({
            entries: [
                { path: "a", directory: false },
                { path: "b", directory: false },
            ],
            truncated: true,
        });
        expect(parseIgnoredStatus(["! a", "! b", ""].join("\0"), true, 2).truncated).toBe(false);
    });

    it("drops the partial record of output stopped at the byte budget", () => {
        expect(parseIgnoredStatus("! whole\0! part", false)).toEqual({
            entries: [{ path: "whole", directory: false }],
            truncated: true,
        });
    });
});

describe("listIgnoredEntries", () => {
    it("asks Git for pattern-matched ignored paths with collapsed untracked folders, bounded and cancellable", async () => {
        const executor = binaryExecutor(() => ({ stdout: "! node_modules/\0" }));
        const controller = new AbortController();

        await expect(listIgnoredEntries(executor, controller.signal)).resolves.toEqual({
            entries: [{ path: "node_modules", directory: true }],
            truncated: false,
        });
        const [args, options] = executor.runBinary.mock.calls[0] as [
            string[],
            { maxOutputBytes: number; signal: AbortSignal },
        ];
        expect(args).toEqual([
            "status",
            "--porcelain=v2",
            "-z",
            "--ignored=matching",
            "--untracked-files=normal",
            "--no-renames",
            "--ignore-submodules=all",
        ]);
        expect(args).not.toContain("-uall");
        expect(options.signal).toBe(controller.signal);
        expect(options.maxOutputBytes).toBeGreaterThan(0);
        expect(MAX_IGNORED_ENTRIES).toBe(1000);
    });
});

describe("findTrackedPaths", () => {
    it("matches a selected folder by any tracked file beneath it, never by name prefix", async () => {
        const executor = binaryExecutor(() => ({ stdout: "docs/a.md\0docsy.txt\0" }));

        await expect(findTrackedPaths(executor, ["docs", "doc", "docsy.txt"])).resolves.toEqual([
            "docs",
            "docsy.txt",
        ]);
        // The first call reads core.ignoreCase, which this executor answers as unset.
        expect(executor.runBinary.mock.calls[1]?.[0]).toEqual([
            "--literal-pathspecs",
            "ls-files",
            "-z",
            "--cached",
            "--",
            "docs",
            "doc",
            "docsy.txt",
        ]);
    });

    it("probes each unproven path when the batch listing hits its budget", async () => {
        const executor = binaryExecutor((args) =>
            args.length > 6
                ? { stdout: "big/a\0big/b\0big/c", truncated: true }
                : { stdout: args[5] === "late.txt" ? "l" : "", truncated: args[5] === "late.txt" },
        );

        await expect(findTrackedPaths(executor, ["big", "late.txt", "free.txt"])).resolves.toEqual([
            "big",
            "late.txt",
        ]);
        // core.ignoreCase, the batch listing and two single-path probes.
        expect(executor.runBinary).toHaveBeenCalledTimes(4);
    });

    it("lists a long selection in batches a Windows command line can hold", async () => {
        const paths = Array.from(
            { length: 1500 },
            (_, index) => `folder/${"n".repeat(60)}-${index}.txt`,
        );
        // Every pathspec on a listing's command line is a tracked file.
        const executor = binaryExecutor((args) => ({
            stdout: args.includes("ls-files")
                ? args
                      .slice(args.indexOf("--") + 1)
                      .map((listed) => `${listed}\0`)
                      .join("")
                : "",
        }));

        await expect(findTrackedPaths(executor, paths)).resolves.toEqual(paths);
        const listings = executor.runBinary.mock.calls
            .map(([args]) => args as string[])
            .filter((args) => args.includes("ls-files"));
        expect(listings.length).toBeGreaterThan(1);
        // Windows caps a whole command line at 32,767 characters.
        for (const args of listings) expect(args.join(" ").length).toBeLessThan(32_767);
    });
});

describe("findIgnoredPaths", () => {
    it("sends ./-prefixed paths on stdin so a leading colon is never pathspec magic", async () => {
        const executor = binaryExecutor(() => ({ stdout: "./:odd\0" }));

        await expect(findIgnoredPaths(executor, [":odd", "plain"])).resolves.toEqual([":odd"]);
        const [args, options] = executor.runBinary.mock.calls[0] as [
            string[],
            { input: Buffer; expectedExitCodes: number[] },
        ];
        expect(args).toEqual(["check-ignore", "--no-index", "-z", "--stdin"]);
        expect(options.input.toString()).toBe("./:odd\0./plain\0");
        expect(options.expectedExitCodes).toEqual([0, 1]);
    });
});

describe("appendIgnorePatterns", () => {
    it("creates the file and its folder", async () => {
        const directory = await scratch();
        const file = path.join(directory, "info", "exclude");

        await expect(appendIgnorePatterns(file, ["/a", "/b/"])).resolves.toEqual({
            added: ["/a", "/b/"],
            present: [],
        });
        expect(await readFile(file, "utf8")).toBe("/a\n/b/\n");
    });

    it("supplies a missing final newline, keeps CRLF files CRLF and never duplicates a rule", async () => {
        const directory = await scratch();
        const plain = path.join(directory, "plain");
        const crlf = path.join(directory, "crlf");
        await writeFile(plain, "# keep\n/a");
        await writeFile(crlf, "/a\r\n");

        await expect(appendIgnorePatterns(plain, ["/a", "/b", "/b"])).resolves.toEqual({
            added: ["/b"],
            present: ["/a"],
        });
        await expect(appendIgnorePatterns(crlf, ["/a", "/c"])).resolves.toEqual({
            added: ["/c"],
            present: ["/a"],
        });
        await expect(appendIgnorePatterns(plain, ["/b"])).resolves.toEqual({
            added: [],
            present: ["/b"],
        });

        expect(await readFile(plain, "utf8")).toBe("# keep\n/a\n/b\n");
        expect(await readFile(crlf, "utf8")).toBe("/a\r\n/c\r\n");
    });

    it("writes a rule once when two appends to the same file overlap", async () => {
        const directory = await scratch();
        const file = path.join(directory, ".gitignore");

        const results = await Promise.all([
            appendIgnorePatterns(file, ["/a"]),
            appendIgnorePatterns(path.join(directory, ".", ".gitignore"), ["/a", "/b"]),
        ]);

        expect(results).toEqual([
            { added: ["/a"], present: [] },
            { added: ["/b"], present: ["/a"] },
        ]);
        expect(await readFile(file, "utf8")).toBe("/a\n/b\n");
    });

    it("adds a rule again after a negation that overrides it", async () => {
        const directory = await scratch();
        const file = path.join(directory, ".gitignore");
        await writeFile(file, "/foo\n!/foo\n/bar\n");

        await expect(appendIgnorePatterns(file, ["/foo", "/bar"])).resolves.toEqual({
            added: ["/foo"],
            present: ["/bar"],
        });
        expect(await readFile(file, "utf8")).toBe("/foo\n!/foo\n/bar\n/foo\n");
    });
});
