import { describe, expect, it, vi } from "vitest";
import { COMPARE_FILE_LIMIT, COMPARE_FILES_MAX_BYTES } from "../../../src/git/compareFiles";
import { getFolderChanges, getFolderHistory } from "../../../src/git/folderHistory";

const A = "a".repeat(40);
const B = "b".repeat(40);

/** A runBinary double that answers every call with `stdout`, cut off at the output cap or not. */
function binary(stdout: string, truncated = false) {
    return vi.fn().mockResolvedValue({
        stdout: Buffer.from(stdout),
        stderr: Buffer.alloc(0),
        exitCode: 0,
        truncated,
    });
}

describe("folder history Git arguments", () => {
    it("lists the whole repository without a pathspec and a folder as one literal pathspec", async () => {
        const runBinary = binary("");
        const run = vi.fn();
        await getFolderHistory({ run, runBinary }, "", { ref: A, limit: 100 });
        await getFolderHistory({ run, runBinary }, "src/[x]", { ref: A, limit: 100 });
        const [rootArgs] = runBinary.mock.calls[0];
        const [folderArgs] = runBinary.mock.calls[1];
        expect(rootArgs.at(-1)).toBe("--");
        expect(rootArgs).toContain("--max-count=101");
        expect(folderArgs[0]).toBe("--literal-pathspecs");
        expect(folderArgs.slice(-3)).toEqual([A, "--", "src/[x]/"]);
        expect(run, "no ref decoration for an empty page").not.toHaveBeenCalled();
    });

    it("rejects folders outside the repository and symbolic revisions before running Git", async () => {
        const runBinary = binary("");
        const run = vi.fn();
        await expect(
            getFolderHistory({ run, runBinary }, "../outside", { ref: A, limit: 1 }),
        ).rejects.toThrow();
        await expect(
            getFolderHistory({ run, runBinary }, "src", { ref: "--all", limit: 1 }),
        ).rejects.toThrow();
        await expect(getFolderChanges({ runBinary }, { folderPath: "src" })).rejects.toThrow();
        expect(runBinary).not.toHaveBeenCalled();
    });

    it("reads renamed and unmerged working-tree files", async () => {
        const runBinary = binary(
            ["R087", "src/old.ts", "src/new.ts", "U", "src/conflict.ts", ""].join("\0"),
        );
        await expect(
            getFolderChanges({ runBinary }, { folderPath: "src", base: B }),
        ).resolves.toEqual({
            files: [
                { path: "src/new.ts", previousPath: "src/old.ts", status: "renamed" },
                { path: "src/conflict.ts", status: "modified" },
            ],
            truncated: false,
        });
        const [args] = runBinary.mock.calls[0];
        expect(args).toEqual(
            expect.arrayContaining(["diff", "--no-ext-diff", "--name-status", B, "--", "src/"]),
        );
    });

    it("compares a root commit with the empty tree", async () => {
        const runBinary = binary(["A", "src/a.ts", ""].join("\0"));
        await getFolderChanges({ runBinary }, { folderPath: "src", target: A });
        const [args] = runBinary.mock.calls[0];
        expect(args).toEqual(expect.arrayContaining(["diff-tree", "--root", A, "--", "src/"]));
    });

    it("lists at most as many files as a branch comparison and bounds Git's output the same way", async () => {
        const records = Array.from({ length: COMPARE_FILE_LIMIT + 1 }, (_, index) =>
            ["A", `src/${String(index).padStart(5, "0")}.ts`].join("\0"),
        );
        const runBinary = binary(`${records.join("\0")}\0`);
        const changes = await getFolderChanges({ runBinary }, { folderPath: "src", target: A });
        expect(changes.files, "the first files by path").toHaveLength(COMPARE_FILE_LIMIT);
        expect(changes.files.at(-1)?.path).toBe("src/09999.ts");
        expect(changes.truncated, "the rest are counted as cut off").toBe(true);
        expect(runBinary.mock.calls[0][1]).toMatchObject({
            maxOutputBytes: COMPARE_FILES_MAX_BYTES,
        });
    });

    it.each([
        ["inside a path", ["M", "src/a.ts", "M", "src/b"].join("\0")],
        ["inside a rename", ["M", "src/a.ts", "R100", "src/old.ts"].join("\0")],
        ["after a status", ["M", "src/a.ts", "D", ""].join("\0")],
    ])("drops the last record of output cut off %s", async (_where, stdout) => {
        const runBinary = binary(stdout, true);
        await expect(
            getFolderChanges({ runBinary }, { folderPath: "src", target: A }),
        ).resolves.toEqual({
            files: [{ path: "src/a.ts", previousPath: undefined, status: "modified" }],
            truncated: true,
        });
    });
});
