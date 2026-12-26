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

    it("counts renamed files with their source and other files without rename detection", async () => {
        const git = executor();
        git.runBinary.mockImplementation(async (args: string[]) => ({
            stdout: Buffer.from(
                args.includes("-M") ? "3\t1\t\0old.txt\0new.txt\0" : "-\t-\timage.png\0",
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
        expect(git.runBinary).toHaveBeenCalledWith(
            [
                "--literal-pathspecs",
                "diff-tree",
                "-r",
                "--numstat",
                "-z",
                "-M",
                BASE,
                TIP,
                "--",
                "old.txt",
                "new.txt",
            ],
            expect.anything(),
        );
        expect(git.runBinary).toHaveBeenCalledWith(
            [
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
