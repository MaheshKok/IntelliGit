import { describe, expect, it, vi } from "vitest";
import {
    MAX_COMPARE_FILE_STATS_PATHS,
    readCompareFiles,
    readCompareFileStats,
    readMergeBase,
} from "../../../src/git/compareFiles";

const BASE = "a".repeat(40);
const TIP = "b".repeat(40);

function executor(
    result: Partial<{ stdout: string; stderr: string; truncated: boolean; exitCode: number }> = {},
) {
    const runBinary = vi.fn(async (_args: string[], _options?: unknown) => ({
        stdout: Buffer.from(result.stdout ?? ""),
        stderr: Buffer.from(result.stderr ?? ""),
        truncated: result.truncated ?? false,
        exitCode: result.exitCode ?? 0,
    }));
    return { runBinary };
}

describe("compare file reads", () => {
    it("passes only full object IDs to Git", async () => {
        const git = executor();
        await expect(readMergeBase(git, "main", TIP)).rejects.toThrow(/object ID/);
        await expect(readCompareFiles(git, BASE, "--output=x")).rejects.toThrow(/object ID/);
        await expect(readCompareFileStats(git, "HEAD~1", TIP, [])).rejects.toThrow(/object ID/);
        expect(git.runBinary).not.toHaveBeenCalled();
    });

    it("reads the merge base, or none for unrelated history", async () => {
        const found = executor({ stdout: `${BASE}\n` });
        expect(await readMergeBase(found, TIP, BASE)).toBe(BASE);
        expect(found.runBinary).toHaveBeenCalledWith(
            ["merge-base", TIP, BASE],
            expect.objectContaining({ expectedExitCodes: [0, 1] }),
        );
        expect(await readMergeBase(executor({ exitCode: 1 }), TIP, BASE)).toBeUndefined();
        await expect(readMergeBase(executor({ stdout: "nonsense\n" }), TIP, BASE)).rejects.toThrow(
            /Unexpected/,
        );
    });

    it("lists tree to tree with renames, dropping a record a cut-off read may have cut", async () => {
        const git = executor({
            stdout: "M\0a.txt\0R087\0old.txt\0new.txt\0A\0cut-of",
            truncated: true,
            stderr: "warning: exhaustive rename detection was skipped due to too many files.\n",
        });
        const list = await readCompareFiles(git, BASE, TIP);
        expect(git.runBinary).toHaveBeenCalledWith(
            ["diff-tree", "-r", "--name-status", "-M", "-z", BASE, TIP, "--"],
            expect.objectContaining({ env: { LC_ALL: "C" } }),
        );
        expect(list).toEqual({
            files: [
                { path: "a.txt", status: "M" },
                { path: "new.txt", oldPath: "old.txt", status: "R" },
            ],
            truncated: true,
            renameDetectionSkipped: true,
        });
    });

    it("counts a renamed file between its two listed files and other files without rename detection", async () => {
        const git = executor();
        git.runBinary.mockImplementation(async (args: string[]) => ({
            stdout: Buffer.from(
                args.includes("diff") ? "3\t1\t\0old.txt\0new.txt\0" : "-\t-\timage.png\0",
            ),
            stderr: Buffer.alloc(0),
            truncated: false,
            exitCode: 0,
        }));
        const stats = await readCompareFileStats(git, BASE, TIP, [
            { path: "new.txt", oldPath: "old.txt", status: "R" },
            { path: "image.png", status: "M" },
        ]);
        expect(Object.fromEntries(stats)).toEqual({
            "new.txt": { additions: 3, deletions: 1 },
            "image.png": { additions: 0, deletions: 0 },
        });
        // Listed names go back byte for byte on every platform, macOS included.
        const raw = ["-c", "core.precomposeUnicode=false"];
        expect(git.runBinary).toHaveBeenCalledWith(
            [
                ...raw,
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--numstat",
                "-z",
                `${BASE}:old.txt`,
                `${TIP}:new.txt`,
            ],
            expect.anything(),
        );
        expect(git.runBinary).toHaveBeenCalledWith(
            [
                ...raw,
                "--literal-pathspecs",
                "diff-tree",
                "-r",
                "--numstat",
                "-z",
                BASE,
                TIP,
                "--",
                "image.png",
            ],
            expect.anything(),
        );
    });

    it("runs one Git line count at a time, and none after the read is stopped", async () => {
        const git = executor();
        let inFlight = 0;
        let mostInFlight = 0;
        const controller = new AbortController();
        let stopAfter = Infinity;
        git.runBinary.mockImplementation(async (args: string[]) => {
            inFlight += 1;
            mostInFlight = Math.max(mostInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 1));
            inFlight -= 1;
            if (git.runBinary.mock.calls.length >= stopAfter) controller.abort();
            const renamed = args.includes("diff") ? args.at(-1)!.slice(TIP.length + 1) : undefined;
            return {
                stdout: Buffer.from(
                    renamed === undefined
                        ? "1\t1\tplain.txt\0"
                        : `2\t0\t\0old-${renamed}\0${renamed}\0`,
                ),
                stderr: Buffer.alloc(0),
                truncated: false,
                exitCode: 0,
            };
        });
        const entries = [
            { path: "plain.txt", status: "M" as const },
            ...["a.txt", "b.txt", "c.txt"].map((path) => ({
                path,
                oldPath: `old-${path}`,
                status: "R" as const,
            })),
        ];
        const stats = await readCompareFileStats(git, BASE, TIP, entries, controller.signal);
        expect(mostInFlight, "most Git runs at once").toBe(1);
        // The plain files, the renames' tree entries, then one count per rename.
        expect(git.runBinary).toHaveBeenCalledTimes(5);
        expect(Object.fromEntries(stats)).toEqual({
            "plain.txt": { additions: 1, deletions: 1 },
            "a.txt": { additions: 2, deletions: 0 },
            "b.txt": { additions: 2, deletions: 0 },
            "c.txt": { additions: 2, deletions: 0 },
        });

        git.runBinary.mockClear();
        stopAfter = 1;
        await expect(
            readCompareFileStats(git, BASE, TIP, entries, controller.signal),
        ).rejects.toThrow();
        expect(git.runBinary, "Git runs once stopped").toHaveBeenCalledTimes(1);
    });

    it("refuses an oversized line-count request before running Git", async () => {
        const git = executor();
        const many = Array.from({ length: MAX_COMPARE_FILE_STATS_PATHS + 1 }, (_, index) => ({
            path: `f${index}`,
            status: "M" as const,
        }));
        await expect(readCompareFileStats(git, BASE, TIP, many)).rejects.toThrow(/Too many files/);
        const long = [
            { path: "x".repeat(9_000), status: "M" as const },
            { path: "y".repeat(9_000), status: "M" as const },
        ];
        await expect(readCompareFileStats(git, BASE, TIP, long)).rejects.toThrow(/path bytes/);
        expect(git.runBinary).not.toHaveBeenCalled();
    });
});
