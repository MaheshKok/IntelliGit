import { describe, expect, it, vi } from "vitest";
import { getFolderChanges, getFolderHistory } from "../../../src/git/folderHistory";

const A = "a".repeat(40);
const B = "b".repeat(40);

/** A runBinary double that answers every call with `stdout`. */
function binary(stdout: string) {
    return vi.fn().mockResolvedValue({
        stdout: Buffer.from(stdout),
        stderr: Buffer.alloc(0),
        exitCode: 0,
        truncated: false,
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
        // The folder name goes to Git as stored: macOS Git would otherwise compose it.
        expect(folderArgs.slice(0, 3)).toEqual([
            "-c",
            "core.precomposeUnicode=false",
            "--literal-pathspecs",
        ]);
        expect(folderArgs.slice(-3)).toEqual([A, "--", "src/[x]"]);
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
        ).resolves.toEqual([
            { path: "src/new.ts", previousPath: "src/old.ts", status: "renamed" },
            { path: "src/conflict.ts", status: "modified" },
        ]);
        const [args] = runBinary.mock.calls[0];
        expect(args).toEqual(
            expect.arrayContaining(["diff", "--no-ext-diff", "--name-status", B, "--", "src"]),
        );
        expect(args.slice(0, 2)).toEqual(["-c", "core.precomposeUnicode=false"]);
    });

    it("compares a root commit with the empty tree", async () => {
        const runBinary = binary(["A", "src/a.ts", ""].join("\0"));
        await getFolderChanges({ runBinary }, { folderPath: "src", target: A });
        const [args] = runBinary.mock.calls[0];
        expect(args).toEqual(expect.arrayContaining(["diff-tree", "--root", A, "--", "src"]));
        expect(args.slice(0, 2)).toEqual(["-c", "core.precomposeUnicode=false"]);
    });
});
