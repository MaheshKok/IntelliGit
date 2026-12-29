import { describe, expect, it, vi } from "vitest";
import type { GitExecutor } from "../../../src/git/executor";
import {
    COMMIT_CHANGES_FILE_LIMIT,
    isCommitId,
    MAX_FILE_STATS_PATHS,
    readCommitChanges,
    readFirstParentChain,
    readRevisionChanges,
    readRevisionFileStats,
} from "../../../src/git/commitChanges";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

type RunBinary = GitExecutor["runBinary"];

/** What `hash-object -t tree --stdin` names for the empty tree in a SHA-1 repository. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function executor(
    respond: (args: string[], input?: string) => { stdout: string; truncated?: boolean },
): { runBinary: ReturnType<typeof vi.fn<RunBinary>> } {
    return {
        runBinary: vi.fn<RunBinary>(async (args, options) => {
            if (args[0] === "hash-object") {
                return {
                    stdout: Buffer.from(`${EMPTY_TREE}\n`),
                    stderr: Buffer.alloc(0),
                    exitCode: 0,
                    truncated: false,
                };
            }
            const { stdout, truncated = false } = respond(args, options?.input?.toString("utf8"));
            return { stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), exitCode: 0, truncated };
        }),
    };
}

/** A `git log -z` row in the commit-list format. */
const logRow = (hash: string, subject: string, parents: string[]): string =>
    [hash, hash.slice(0, 7), subject, "Ada", "ada@x", "2026-01-01T00:00:00Z", parents.join(" "), ""]
        .map((field) => `${field}\0`)
        .join("");

describe("isCommitId", () => {
    it("accepts abbreviations and full SHA-1 and SHA-256 IDs only", () => {
        expect(isCommitId("abc1234")).toBe(true);
        expect(isCommitId(A)).toBe(true);
        expect(isCommitId("e".repeat(64))).toBe(true);
        expect(isCommitId("abc123")).toBe(false);
        expect(isCommitId("e".repeat(41))).toBe(false);
        expect(isCommitId("e".repeat(65))).toBe(false);
        expect(isCommitId("HEAD~1")).toBe(false);
    });
});

describe("readRevisionChanges", () => {
    it("lists files with pending counts, keeping a rename's source", async () => {
        const git = executor(() => ({ stdout: "M\0a.ts\0R087\0old.ts\0new.ts\0" }));
        await expect(readRevisionChanges(git, A, B)).resolves.toEqual({
            files: [
                { path: "a.ts", status: "M", additions: 0, deletions: 0, statsState: "pending" },
                {
                    path: "new.ts",
                    oldPath: "old.ts",
                    status: "R",
                    additions: 0,
                    deletions: 0,
                    statsState: "pending",
                },
            ],
            truncated: false,
        });
        expect(git.runBinary.mock.calls[0][0]).toEqual([
            "diff-tree",
            "-r",
            "--name-status",
            "-M",
            "-z",
            A,
            B,
            "--",
        ]);
        expect(git.runBinary.mock.calls[0][1]).toMatchObject({ maxOutputBytes: 4 * 1024 * 1024 });
    });

    it("drops a record cut off by the output bound and says the list stopped", async () => {
        const git = executor(() => ({ stdout: "M\0a.ts\0M\0b.t", truncated: true }));
        await expect(readRevisionChanges(git, A, B)).resolves.toMatchObject({
            files: [{ path: "a.ts" }],
            truncated: true,
        });
    });

    it("stops at the file limit", async () => {
        const many = Array.from({ length: COMMIT_CHANGES_FILE_LIMIT + 1 }, (_, i) => `M\0f${i}\0`);
        const git = executor(() => ({ stdout: many.join("") }));
        const listed = await readRevisionChanges(git, A, B);
        expect(listed.files).toHaveLength(COMMIT_CHANGES_FILE_LIMIT);
        expect(listed.truncated).toBe(true);
    });

    it("compares only full object IDs", async () => {
        const git = executor(() => ({ stdout: "" }));
        await expect(readRevisionChanges(git, "abc1234", B)).rejects.toThrow("Invalid object ID");
        expect(git.runBinary).not.toHaveBeenCalled();
    });
});

describe("readRevisionFileStats", () => {
    it("reads a rename between its listed sides and every other path without rename detection", async () => {
        const git = executor((args) => ({
            stdout: args.includes("diff") ? "1\t0\t\0old.ts\0new.ts\0" : "-\t-\tmode-only.sh\0",
        }));
        await expect(
            readRevisionFileStats(git, A, B, [
                { path: "new.ts", oldPath: "old.ts" },
                { path: "mode-only.sh" },
            ]),
        ).resolves.toEqual([
            { path: "new.ts", additions: 1, deletions: 0, statsState: "ready" },
            { path: "mode-only.sh", additions: 0, deletions: 0, statsState: "ready" },
        ]);
        const calls = git.runBinary.mock.calls.map(([args]) => args);
        // Listed names go back byte for byte on every platform, macOS included.
        const raw = ["-c", "core.precomposeUnicode=false"];
        expect(calls).toEqual([
            [
                ...raw,
                "--literal-pathspecs",
                "diff-tree",
                "-r",
                "--numstat",
                "-z",
                A,
                B,
                "--",
                "mode-only.sh",
            ],
            [...raw, "--literal-pathspecs", "ls-tree", "-z", "--full-tree", B, "--", "new.ts"],
            [
                ...raw,
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--numstat",
                "-z",
                `${A}:old.ts`,
                `${B}:new.ts`,
            ],
        ]);
    });

    it("splits a request into the batches the shared line-count reader takes", async () => {
        const git = executor((args) => ({
            stdout: args
                .slice(args.indexOf("--") + 1)
                .map((path) => `1\t2\t${path}\0`)
                .join(""),
        }));
        const files = Array.from({ length: 40 }, (_, i) => ({ path: `f${i}` }));
        const stats = await readRevisionFileStats(git, A, B, files);
        expect(stats).toHaveLength(40);
        expect(stats.every((file) => file.additions === 1 && file.deletions === 2)).toBe(true);
        expect(
            git.runBinary.mock.calls.map(([args]) => args.length - args.indexOf("--") - 1),
        ).toEqual([32, 8]);
    });

    it("gives each batch its own deadline, so a request longer than one deadline still counts", async () => {
        const deadlines: AbortController[] = [];
        const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
            const deadline = new AbortController();
            deadlines.push(deadline);
            return deadline.signal;
        });
        try {
            const git = executor((args) => {
                // The first batch takes the whole deadline: every deadline started so far expires.
                for (const deadline of deadlines) deadline.abort();
                return {
                    stdout: args
                        .slice(args.indexOf("--") + 1)
                        .map((path) => `1\t2\t${path}\0`)
                        .join(""),
                };
            });
            const files = Array.from({ length: 40 }, (_, i) => ({ path: `f${i}` }));
            const stats = await readRevisionFileStats(git, A, B, files);
            expect(stats.every((file) => file.additions === 1 && file.deletions === 2)).toBe(true);
            expect(timeout.mock.calls).toEqual([[10_000], [10_000]]);
        } finally {
            timeout.mockRestore();
        }
    });

    it("keeps a renamed file's counts when a deleted path became its folder", async () => {
        const git = executor((args) => ({
            stdout: args.includes("diff")
                ? "1\t0\t\0old.ts\0a/b.ts\0"
                : // The plain read of "a" also lists what is under the folder "a" now.
                  "0\t3\ta\0" + "5\t0\ta/b.ts\0",
        }));
        await expect(
            readRevisionFileStats(git, A, B, [
                { path: "a/b.ts", oldPath: "old.ts" },
                { path: "a" },
            ]),
        ).resolves.toEqual([
            { path: "a/b.ts", additions: 1, deletions: 0, statsState: "ready" },
            { path: "a", additions: 0, deletions: 3, statsState: "ready" },
        ]);
    });

    it("refuses an oversized batch or path budget before running Git", async () => {
        const git = executor(() => ({ stdout: "" }));
        const files = Array.from({ length: MAX_FILE_STATS_PATHS + 1 }, (_, i) => ({
            path: `f${i}`,
        }));
        await expect(readRevisionFileStats(git, A, B, files)).rejects.toThrow("Too many paths");
        await expect(
            readRevisionFileStats(git, A, B, [{ path: "x".repeat(70 * 1024) }]),
        ).rejects.toThrow("path byte budget");
        expect(git.runBinary).not.toHaveBeenCalled();
    });

    it("fails a read whose output exceeded its bound instead of guessing counts", async () => {
        const git = executor(() => ({ stdout: "1\t1\ta.ts\0", truncated: true }));
        await expect(readRevisionFileStats(git, A, B, [{ path: "a.ts" }])).rejects.toThrow(
            "output budget",
        );
    });
});

describe("readFirstParentChain", () => {
    it("orders a first-parent line newest first, whatever order the rows came in", async () => {
        const git = executor(() => ({
            stdout: logRow(B, "middle", [A]) + logRow(C, "newest", [B]) + logRow(A, "root", []),
        }));
        const chain = await readFirstParentChain(git, [B, C, A]);
        // The root commit is compared with the empty tree Git names for this repository's format.
        expect(git.runBinary.mock.calls.at(-1)?.[0]).toEqual([
            "hash-object",
            "-t",
            "tree",
            "--stdin",
        ]);
        expect(chain?.commits.map((commit) => commit.message)).toEqual([
            "newest",
            "middle",
            "root",
        ]);
        expect(chain?.from).toBe(EMPTY_TREE);
        expect(git.runBinary.mock.calls[0][0]).toContain("--stdin");
        expect(git.runBinary.mock.calls[0][1]?.input?.toString("utf8")).toBe(`${B}\n${C}\n${A}\n`);
    });

    it("is no line when a row is a second parent, a gap is left, or two rows start it", async () => {
        const D = "d".repeat(40);
        // C merges D as its second parent.
        const merged = executor(() => ({
            stdout: logRow(C, "merge", [B, D]) + logRow(D, "topic", [A]),
        }));
        await expect(readFirstParentChain(merged, [C, D])).resolves.toBeUndefined();
        // Two siblings of A.
        const siblings = executor(() => ({
            stdout: logRow(B, "one", [A]) + logRow(D, "two", [A]),
        }));
        await expect(readFirstParentChain(siblings, [B, D])).resolves.toBeUndefined();
    });

    it("reads nothing for one row or more rows than it combines", async () => {
        const git = executor(() => ({ stdout: "" }));
        await expect(readFirstParentChain(git, [A])).resolves.toBeUndefined();
        expect(git.runBinary).not.toHaveBeenCalled();
    });
});

describe("readCommitChanges", () => {
    const header = [
        C,
        "ccccccc",
        "Merge",
        "",
        "Ada",
        "a@x",
        "2026-01-01T00:00:00Z",
        `${A} ${B}`,
        "",
    ].join("\0");

    it("compares a merge commit with the parent it names", async () => {
        const git = executor((args) =>
            args[0] === "show" ? { stdout: header } : { stdout: "A\0topic.ts\0" },
        );
        const detail = await readCommitChanges(git, { kind: "parent", hash: C, parent: 2 });
        expect(detail?.scope).toEqual({
            kind: "parent",
            parent: 2,
            from: B,
            to: C,
            truncated: false,
        });
        expect(detail?.files.map((file) => file.path)).toEqual(["topic.ts"]);
        expect(git.runBinary.mock.calls[0][0]).toEqual([
            "show",
            "--no-patch",
            "--no-show-signature",
            expect.stringMatching(/^--format=/),
            "--end-of-options",
            C,
            "--",
        ]);
    });

    it("refuses a parent the merge commit does not have", async () => {
        const git = executor(() => ({ stdout: header }));
        await expect(
            readCommitChanges(git, { kind: "parent", hash: C, parent: 3 }),
        ).rejects.toThrow("has no parent 3");
    });

    it("passes the stop signal to every Git read", async () => {
        const git = executor((args) =>
            args[0] === "show"
                ? { stdout: header }
                : args[0] === "log"
                  ? { stdout: logRow(B, "newer", [A]) + logRow(A, "older", []) }
                  : { stdout: "" },
        );
        const controller = new AbortController();
        await readCommitChanges(
            git,
            { kind: "versions", hash: C, older: A, newer: B },
            controller.signal,
        );
        expect(git.runBinary).toHaveBeenCalledTimes(3);
        for (const [, options] of git.runBinary.mock.calls) {
            expect(options?.signal).toBe(controller.signal);
        }
    });
});
