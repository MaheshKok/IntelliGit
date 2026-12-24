import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
    combineWithWorkingTree,
    parseRawDiff,
    readAllWorkingTreeDiffStats,
    readRevisionIndexDiff,
    readIndexSideDiffStats,
    readWorkingTreeChangedPaths,
    type WorkingTreeDiffEntry,
    type WorkingTreeDiffResult,
} from "../../../src/git/branchWorkingTreeDiff";
import { GitExecutor } from "../../../src/git/executor";
import { FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS } from "../../helpers/platformCapabilities";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const execFileAsync = promisify(execFile);
const directories: string[] = [];

afterEach(async () => {
    await removeScratchDirectories(...directories.splice(0));
});

async function git(root: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync("git", args, {
        cwd: root,
        maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
}

async function write(root: string, file: string, content: string): Promise<void> {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
}

/** Body long enough for Git's similarity scoring to pair a lightly edited move. */
function body(name: string, extra = ""): string {
    return `${Array.from({ length: 40 }, (_, line) => `${name} line ${line}`).join("\n")}\n${extra}`;
}

async function repository(): Promise<{ root: string; oid: string }> {
    const root = await mkdtemp(path.join(tmpdir(), "intelligit-worktree-diff-"));
    directories.push(root);
    await git(root, ["init", "-q", "-b", "main"]);
    await git(root, ["config", "user.name", "Test User"]);
    await git(root, ["config", "user.email", "test@example.invalid"]);
    for (const name of [
        "kept.txt",
        "staged.txt",
        "unstaged.txt",
        "both.txt",
        "deleted-unstaged.txt",
        "deleted-staged.txt",
        "removed-cached.txt",
        "moved.txt",
        "cross-source.txt",
        "touched.txt",
        "reverted.txt",
        "dir/nested.txt",
    ])
        await write(root, name, body(name));
    await git(root, ["add", "-A"]);
    await git(root, ["commit", "-q", "-m", "base"]);
    const oid = (await git(root, ["rev-parse", "HEAD"])).trim();
    return { root, oid };
}

/** Every working-tree shape the decomposition has to agree with `git diff` on. */
async function makeLocalChanges(root: string): Promise<void> {
    await write(root, "staged.txt", body("staged.txt", "staged\n"));
    await git(root, ["add", "staged.txt"]);
    await write(root, "unstaged.txt", body("unstaged.txt", "unstaged\n"));
    await write(root, "both.txt", body("both.txt", "staged\n"));
    await git(root, ["add", "both.txt"]);
    await write(root, "both.txt", body("both.txt", "staged\nunstaged\n"));
    await rm(path.join(root, "deleted-unstaged.txt"));
    await git(root, ["rm", "-q", "deleted-staged.txt"]);
    await git(root, ["rm", "-q", "--cached", "removed-cached.txt"]);
    await write(root, "intent.txt", body("intent.txt"));
    await git(root, ["add", "-N", "intent.txt"]);
    await write(root, "new-staged.txt", body("new-staged.txt"));
    await git(root, ["add", "new-staged.txt"]);
    await git(root, ["mv", "moved.txt", "dir/moved-to.txt"]);
    await write(root, "dir/moved-to.txt", body("moved.txt", "after move\n"));
    // Source deleted only in the working tree, target staged as new: one rename across both sets.
    await rm(path.join(root, "cross-source.txt"));
    await write(root, "cross-target.txt", body("cross-source.txt", "edited\n"));
    await git(root, ["add", "cross-target.txt"]);
    // Staged change, then the working tree is put back to the revision's content.
    await write(root, "reverted.txt", body("reverted.txt", "staged then reverted\n"));
    await git(root, ["add", "reverted.txt"]);
    await write(root, "reverted.txt", body("reverted.txt"));
    // Only the timestamp changes.
    const future = new Date(Date.now() + 60_000);
    await utimes(path.join(root, "touched.txt"), future, future);
    await write(root, "untracked.txt", "never listed\n");
}

async function readList(
    root: string,
    oid: string,
    executor: Pick<GitExecutor, "runBinary"> = new GitExecutor(root),
) {
    const [revisionIndex, changed] = await Promise.all([
        readRevisionIndexDiff(executor, oid),
        readWorkingTreeChangedPaths(executor),
    ]);
    return combineWithWorkingTree(executor, root, revisionIndex, changed);
}

/** `git diff -M <rev>`'s own answer. It may rewrite the index, so it runs after our read. */
async function plainDiff(root: string, oid: string): Promise<WorkingTreeDiffEntry[]> {
    return parseRawDiff(await git(root, ["diff", "--raw", "-z", "-M", "--no-abbrev", oid, "--"]))
        .map(({ path: file, oldPath, status }) =>
            oldPath === undefined ? { path: file, status } : { path: file, oldPath, status },
        )
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** A real executor that records every Git argument list it runs. */
function recordingExecutor(root: string) {
    const calls: string[][] = [];
    const real = new GitExecutor(root);
    const executor = {
        runBinary: (args: string[], options?: Parameters<GitExecutor["runBinary"]>[1]) => {
            calls.push(args);
            return real.runBinary(args, options);
        },
    };
    return { executor, calls };
}

/** Listed files whose working tree equals the index, the ones index-side counts may serve. */
function unchangedInWorkingTree(result: WorkingTreeDiffResult): WorkingTreeDiffEntry[] {
    return result.entries.filter(
        (entry) =>
            !result.workingTreePaths.has(entry.path) &&
            !(entry.oldPath !== undefined && result.workingTreePaths.has(entry.oldPath)),
    );
}

async function indexFingerprint(root: string): Promise<string> {
    const info = await stat(path.join(root, ".git", "index"), { bigint: true });
    const bytes = await readFile(path.join(root, ".git", "index"));
    return `${info.ino}:${info.mtimeNs}:${bytes.toString("base64")}`;
}

describe("revision ↔ working tree file list", () => {
    it("matches git diff -M <rev> for every staged, unstaged and renamed shape", async () => {
        const { root, oid } = await repository();
        await makeLocalChanges(root);
        const result = await readList(root, oid);
        expect(result.entries).toEqual(await plainDiff(root, oid));
        expect(result.entries).toContainEqual({
            path: "cross-target.txt",
            oldPath: "cross-source.txt",
            status: "R",
        });
        expect(result.entries).toContainEqual({
            path: "dir/moved-to.txt",
            oldPath: "moved.txt",
            status: "R",
        });
        const listed = result.entries.map((entry) => entry.path);
        expect(listed).not.toContain("reverted.txt");
        expect(listed).not.toContain("touched.txt");
        expect(listed).not.toContain("untracked.txt");
    });

    it("matches git diff for a branch that also differs from HEAD", async () => {
        const { root } = await repository();
        await git(root, ["checkout", "-q", "-b", "other"]);
        await write(root, "kept.txt", body("kept.txt", "on other\n"));
        await write(root, "only-other.txt", body("only-other.txt"));
        await git(root, ["rm", "-q", "staged.txt"]);
        await git(root, ["add", "-A"]);
        await git(root, ["commit", "-q", "-m", "other"]);
        const other = (await git(root, ["rev-parse", "HEAD"])).trim();
        await git(root, ["checkout", "-q", "main"]);
        await makeLocalChanges(root);
        const result = await readList(root, other);
        expect(result.entries).toEqual(await plainDiff(root, other));
    });

    it("never writes the index, even when every file is only touched", async () => {
        const { root, oid } = await repository();
        await makeLocalChanges(root);
        await git(root, ["update-index", "--refresh"]).catch(() => "");
        const future = new Date(Date.now() + 120_000);
        for (const file of ["kept.txt", "staged.txt", "both.txt", "dir/nested.txt"])
            await utimes(path.join(root, file), future, future);
        const before = await indexFingerprint(root);
        const result = await readList(root, oid);
        await readIndexSideDiffStats(new GitExecutor(root), oid, unchangedInWorkingTree(result));
        await readAllWorkingTreeDiffStats(new GitExecutor(root), oid);
        expect(await indexFingerprint(root)).toBe(before);
        expect(result.entries.map((entry) => entry.path)).not.toContain("kept.txt");
    });

    it("lists only the revision ↔ index side when nothing differs from the index", async () => {
        const { root, oid } = await repository();
        await write(root, "staged.txt", body("staged.txt", "staged\n"));
        await git(root, ["add", "staged.txt"]);
        const executor = new GitExecutor(root);
        const changed = await readWorkingTreeChangedPaths(executor);
        expect(changed.size).toBe(0);
        const result = await readList(root, oid);
        expect(result.entries).toEqual([{ path: "staged.txt", status: "M" }]);
    });

    it("recomputes a large working-tree set with one full read and no pathspec", async () => {
        const { root, oid } = await repository();
        for (let index = 0; index < 40; index++)
            await write(root, `bulk/file-${index}.txt`, body(`bulk-${index}`));
        await git(root, ["add", "-A"]);
        await git(root, ["commit", "-q", "-m", "bulk"]);
        for (let index = 0; index < 40; index++)
            await write(root, `bulk/file-${index}.txt`, body(`bulk-${index}`, "changed\n"));
        await makeLocalChanges(root);
        const { executor, calls } = recordingExecutor(root);
        const result = await readList(root, oid, executor);
        expect(result.entries).toEqual(await plainDiff(root, oid));
        const workingTreeReads = calls.filter(
            (args) => args.includes("diff") && !args.includes("--cached"),
        );
        expect(workingTreeReads).toHaveLength(1);
        expect(workingTreeReads[0].at(-1)).toBe("--");
        expect(workingTreeReads[0]).not.toContain("--literal-pathspecs");
    });

    it("falls back to the full read for a submodule staged and moved again", async () => {
        const { root } = await repository();
        const library = await mkdtemp(path.join(tmpdir(), "intelligit-worktree-diff-sub-"));
        directories.push(library);
        await git(library, ["init", "-q", "-b", "main"]);
        await git(library, ["config", "user.name", "Test User"]);
        await git(library, ["config", "user.email", "test@example.invalid"]);
        await git(library, ["commit", "-q", "--allow-empty", "-m", "one"]);
        await git(root, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            library,
            "lib",
        ]);
        await git(root, ["commit", "-q", "-m", "add submodule"]);
        const base = (await git(root, ["rev-parse", "HEAD"])).trim();
        const sub = path.join(root, "lib");
        await git(sub, [
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@e.invalid",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "two",
        ]);
        await git(root, ["add", "lib"]);
        await git(sub, [
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@e.invalid",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "three",
        ]);
        const result = await readList(root, base);
        expect(result.entries).toEqual(await plainDiff(root, base));
        expect(result.entries).toContainEqual({ path: "lib", status: "M" });
    });

    it("reads line counts index-side for files the working tree leaves alone", async () => {
        const { root, oid } = await repository();
        await makeLocalChanges(root);
        const result = await readList(root, oid);
        const executor = new GitExecutor(root);
        const clean = unchangedInWorkingTree(result);
        expect(clean.map((entry) => entry.path)).toContain("new-staged.txt");
        const subset = await readIndexSideDiffStats(executor, oid, clean);
        const all = await readAllWorkingTreeDiffStats(executor, oid);
        expect(all.get("unstaged.txt")).toEqual({ additions: 1, deletions: 0 });
        expect(all.get("dir/moved-to.txt")).toEqual({ additions: 1, deletions: 0 });
        expect(all.get("deleted-unstaged.txt")).toEqual({ additions: 0, deletions: 40 });
        for (const entry of clean)
            expect(subset.get(entry.path), entry.path).toEqual(all.get(entry.path));
    });

    it("answers plain edits from status without reading the working-tree comparison", async () => {
        const { root, oid } = await repository();
        await write(root, "staged.txt", body("staged.txt", "staged\n"));
        await git(root, ["add", "staged.txt"]);
        await write(root, "staged.txt", body("staged.txt", "staged\nand edited\n"));
        await write(root, "unstaged.txt", body("unstaged.txt", "edited\n"));
        const { executor: recording, calls } = recordingExecutor(root);
        const [revisionIndex, changed] = await Promise.all([
            readRevisionIndexDiff(recording, oid),
            readWorkingTreeChangedPaths(recording),
        ]);
        const result = await combineWithWorkingTree(recording, root, revisionIndex, changed);
        expect(result.entries).toEqual(await plainDiff(root, oid));
        expect(calls.filter((args) => args.includes("diff") && !args.includes("--cached"))).toEqual(
            [],
        );
        expect(calls.some((args) => args[0] === "hash-object")).toBe(true);
    });

    it.skipIf(!FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS)(
        "hashes names that start with a quote or hold a line break",
        async () => {
            const { root } = await repository();
            const names = ['"quoted.txt', '"restored.txt', "line\nbreak.txt"];
            for (const name of names) await write(root, name, body(name));
            await git(root, ["add", "-A"]);
            await git(root, ["commit", "-q", "-m", "odd names"]);
            const oid = (await git(root, ["rev-parse", "HEAD"])).trim();
            // Staged, then edited again or put back: both need the working-tree file's hash.
            for (const name of names) {
                await write(root, name, body(name, "staged\n"));
                await git(root, ["add", "--", name]);
            }
            await write(root, '"quoted.txt', body('"quoted.txt', "edited\n"));
            await write(root, '"restored.txt', body('"restored.txt'));
            await write(root, "line\nbreak.txt", body("line\nbreak.txt"));
            const result = await readList(root, oid);
            expect(result.entries).toEqual(await plainDiff(root, oid));
            expect(result.entries.map((entry) => entry.path)).toEqual(['"quoted.txt']);
        },
    );

    it("hashes a link that core.symlinks=false checked out as a plain file", async () => {
        const { root } = await repository();
        await git(root, ["config", "core.symlinks", "false"]);
        const link = (target: string) =>
            `120000,${execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: target }).toString().trim()},link`;
        await git(root, ["update-index", "--add", "--cacheinfo", link("kept.txt")]);
        await write(root, "link", "kept.txt");
        await git(root, ["commit", "-q", "-m", "link"]);
        const oid = (await git(root, ["rev-parse", "HEAD"])).trim();
        // Retargeted in the index, then put back in the working tree.
        await git(root, ["update-index", "--cacheinfo", link("dir/nested.txt")]);
        const result = await readList(root, oid);
        expect(result.entries).toEqual(await plainDiff(root, oid));
        expect(result.entries.map((entry) => entry.path)).not.toContain("link");
    });

    it("refuses a statistics request above its path budget", async () => {
        const executor = new GitExecutor(tmpdir());
        const entries = Array.from({ length: 33 }, (_, index) => ({
            path: `f${index}`,
            status: "M" as const,
        }));
        await expect(readIndexSideDiffStats(executor, "0".repeat(40), entries)).rejects.toThrow(
            /Too many files/,
        );
    });

    it("parses rename records and rejects malformed output", () => {
        const oid = "a".repeat(40);
        const zero = "0".repeat(40);
        expect(
            parseRawDiff(
                `:100644 100644 ${oid} ${zero} R087\0old name\0new name\0:000000 100644 ${zero} ${zero} A\0added\0`,
            ).map(({ path: file, oldPath, status }) => ({ file, oldPath, status })),
        ).toEqual([
            { file: "new name", oldPath: "old name", status: "R" },
            { file: "added", oldPath: undefined, status: "A" },
        ]);
        expect(() => parseRawDiff("garbage\0path\0")).toThrow(/Invalid Git diff record/);
        expect(() => parseRawDiff(`:100644 100644 ${oid} ${zero} R100\0only-one\0`)).toThrow(
            /Incomplete/,
        );
    });
});
