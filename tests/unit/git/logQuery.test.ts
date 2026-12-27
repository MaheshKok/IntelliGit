import { describe, expect, it, vi } from "vitest";
import type { GitBinaryRunOptions, GitExecutor } from "../../../src/git/executor";
import {
    isEmptyLogQuery,
    logQueryOptions,
    logQueryPathspecs,
    MAX_RECENT_AUTHORS,
    readRecentAuthors,
    readUserIdentity,
    RECENT_AUTHOR_COMMITS,
    userAuthorPatterns,
} from "../../../src/git/logQuery";

function binaryExecutor(stdout: string, exitCode = 0) {
    const runBinary = vi.fn(async (_args: string[], _options?: GitBinaryRunOptions) => ({
        stdout: Buffer.from(stdout, "utf8"),
        stderr: Buffer.alloc(0),
        exitCode,
        truncated: false,
    }));
    return { executor: { runBinary } as unknown as Pick<GitExecutor, "runBinary">, runBinary };
}

describe("log query arguments", () => {
    it("keeps the plain message search exactly as it was", () => {
        expect(logQueryOptions("fix bug")).toEqual(["--grep=fix bug", "-i", "--fixed-strings"]);
        expect(logQueryOptions(undefined)).toEqual([]);
        expect(logQueryOptions(undefined, {})).toEqual([]);
    });

    it("reads every author as fixed, case-insensitive text", () => {
        expect(logQueryOptions(undefined, { authors: ["[a-z]+", "Jane Doe <"] })).toEqual([
            "--author=[a-z]+",
            "--author=Jane Doe <",
            "-i",
            "--fixed-strings",
        ]);
    });

    it("writes dates in Git's own format with an explicit UTC offset", () => {
        expect(logQueryOptions(undefined, { since: 0, until: 1_700_000_000 })).toEqual([
            "--since=1970-01-01 00:00:00 +0000",
            "--until=2023-11-14 22:13:20 +0000",
        ]);
    });

    it("refuses a date that is not a whole, non-negative number of seconds", () => {
        expect(() => logQueryOptions(undefined, { since: 1.5 })).toThrow("Invalid date filter");
        expect(() => logQueryOptions(undefined, { until: -1 })).toThrow("Invalid date filter");
    });

    it("passes literal pathspecs from the root for paths and keeps the real parents", () => {
        const query = { paths: ["src/[id]/page.tsx", "docs"] };
        expect(logQueryOptions(undefined, query)).toEqual([]);
        expect(logQueryPathspecs(query)).toEqual([
            ":(top,literal)src/[id]/page.tsx",
            ":(top,literal)docs",
        ]);
        expect(logQueryPathspecs(undefined)).toEqual([]);
    });

    it("anchors a whole author name and escapes every other pattern to match only its text", () => {
        expect(
            logQueryOptions("fix (a|b)*", {
                authors: ["<j.doe+1@example.test>"],
                authorNames: ["Li [bot]"],
            }),
        ).toEqual([
            "--grep=fix \\(a\\|b\\)\\*",
            "--author=<j\\.doe\\+1@example\\.test>",
            "--author=^Li \\[bot] <",
            "-i",
            "--extended-regexp",
        ]);
        expect(isEmptyLogQuery({ authorNames: ["Li"] })).toBe(false);
    });

    it("treats a query without any filter as no query", () => {
        expect(isEmptyLogQuery(undefined)).toBe(true);
        expect(isEmptyLogQuery({ authors: [], paths: [] })).toBe(true);
        expect(isEmptyLogQuery({ since: 0 })).toBe(false);
        expect(isEmptyLogQuery({ paths: ["a"] })).toBe(false);
    });
});

describe("recent authors", () => {
    it("reads a bounded window of every ref and lists each name once, newest first", async () => {
        const { executor, runBinary } = binaryExecutor(
            [
                "Jane Doe\0jane@example.test",
                "Bob\0bob@example.test",
                "jane doe\0jane@work.example.test",
                "\0anonymous@example.test",
                "",
            ].join("\n"),
        );
        const signal = new AbortController().signal;

        const authors = await readRecentAuthors(executor, signal);

        expect(authors).toEqual([
            { name: "Jane Doe", email: "jane@example.test" },
            { name: "Bob", email: "bob@example.test" },
            { name: "", email: "anonymous@example.test" },
        ]);
        const [args, options] = runBinary.mock.calls[0]!;
        expect(args).toEqual(
            expect.arrayContaining(["log", "--all", `--max-count=${RECENT_AUTHOR_COMMITS}`]),
        );
        expect(options).toEqual({ signal });
    });

    it(`stops at ${MAX_RECENT_AUTHORS} people`, async () => {
        const lines = Array.from(
            { length: MAX_RECENT_AUTHORS + 5 },
            (_, index) => `Person ${index}\0p${index}@example.test`,
        );
        const { executor } = binaryExecutor(lines.join("\n"));
        expect(await readRecentAuthors(executor)).toHaveLength(MAX_RECENT_AUTHORS);
    });
});

describe("user identity", () => {
    it("takes the narrowest scope's value of each key", async () => {
        const { executor, runBinary } = binaryExecutor(
            "user.name\nGlobal Name\0user.email\nglobal@example.test\0user.name\nLocal Name\0",
        );
        expect(await readUserIdentity(executor)).toEqual({
            name: "Local Name",
            email: "global@example.test",
        });
        expect(runBinary.mock.calls[0]![1]).toEqual(
            expect.objectContaining({ expectedExitCodes: [0, 1] }),
        );
    });

    it("reports no identity when neither key is set", async () => {
        const { executor } = binaryExecutor("", 1);
        expect(await readUserIdentity(executor)).toBeNull();
    });

    it("stands for the user by the whole name and by the bracketed email", () => {
        expect(userAuthorPatterns({ name: "Jane", email: "jane@example.test" })).toEqual({
            authors: ["<jane@example.test>"],
            authorNames: ["Jane"],
        });
        expect(userAuthorPatterns({ name: "", email: "jane@example.test" })).toEqual({
            authors: ["<jane@example.test>"],
            authorNames: [],
        });
    });
});
