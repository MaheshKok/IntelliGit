import { mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitExecutor } from "../../../src/git/executor";
import { GitOps } from "../../../src/git/operations";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

/**
 * Stages two files and leaves their stat information stale without changing their contents, so a
 * working-tree diff that may refresh the index rewrites it under index.lock.
 */
async function withStatDirtyIndex(
    run: (executor: GitExecutor, indexPath: string) => Promise<void>,
): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), "intelligit-refresh-reads-"));
    try {
        const executor = new GitExecutor(directory);
        await executor.run(["init", "--quiet"]);
        await executor.run(["config", "core.autocrlf", "false"]);
        for (const name of ["one.txt", "two.txt"]) {
            await writeFile(join(directory, name), `${name}\n`);
        }
        await executor.run(["add", "--", "one.txt", "two.txt"]);
        const oldTimestamp = new Date("2000-01-01T00:00:00.000Z");
        for (const name of ["one.txt", "two.txt"]) {
            await utimes(join(directory, name), oldTimestamp, oldTimestamp);
        }
        await run(executor, join(directory, ".git", "index"));
    } finally {
        await removeScratchDirectories(directory);
    }
}

/**
 * Adds a submodule whose two files have stale stat information, so a superproject diff that asks the
 * submodule for its status rewrites the submodule's index under its index.lock.
 */
async function withStatDirtySubmodule(
    run: (executor: GitExecutor, submoduleIndexPath: string) => Promise<void>,
): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), "intelligit-refresh-reads-sub-"));
    try {
        const identity = ["-c", "user.name=IntelliGit Test", "-c", "user.email=test@example.com"];
        const submodule = new GitExecutor(join(directory, "sub"));
        await new GitExecutor(directory).run(["init", "--quiet", "sub"]);
        await submodule.run(["config", "core.autocrlf", "false"]);
        for (const name of ["one.txt", "two.txt"]) {
            await writeFile(join(directory, "sub", name), `${name}\n`);
        }
        await submodule.run(["add", "--", "one.txt", "two.txt"]);
        await submodule.run([...identity, "commit", "--quiet", "-m", "init"]);
        const executor = new GitExecutor(join(directory, "super"));
        await new GitExecutor(directory).run(["init", "--quiet", "super"]);
        await executor.run([
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "--quiet",
            "../sub",
            "sub",
        ]);
        await executor.run([...identity, "commit", "--quiet", "-m", "add submodule"]);
        const checkedOut = join(directory, "super", "sub");
        const oldTimestamp = new Date("2000-01-01T00:00:00.000Z");
        for (const name of ["one.txt", "two.txt"]) {
            await utimes(join(checkedOut, name), oldTimestamp, oldTimestamp);
        }
        const gitDir = await new GitExecutor(checkedOut).run(["rev-parse", "--absolute-git-dir"]);
        await run(executor, join(gitDir.trim(), "index"));
    } finally {
        await removeScratchDirectories(directory);
    }
}

// A repository refresh runs while the next branch click changes the repository (#643), so none
// of its reads may take index.lock: the click's own Git command would fail on it.
describe("reads a repository refresh makes leave the index alone", () => {
    beforeEach(() => {
        vi.stubEnv("GIT_OPTIONAL_LOCKS", undefined);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("control: a plain working-tree diff rewrites a stat-dirty index", async () => {
        await withStatDirtyIndex(async (executor, indexPath) => {
            const before = await readFile(indexPath);
            await executor.run(["diff", "--numstat"]);
            expect(await readFile(indexPath), "the fixture cannot show an index write").not.toEqual(
                before,
            );
        });
    });

    it("reads line counts without rewriting the index", async () => {
        await withStatDirtyIndex(async (executor, indexPath) => {
            const before = await readFile(indexPath);
            await new GitOps(executor).getStatus({ withStats: true });
            expect(await readFile(indexPath), "the line counts rewrote the index").toEqual(before);
        });
    });

    it("lists conflicted files without rewriting the index", async () => {
        await withStatDirtyIndex(async (executor, indexPath) => {
            const before = await readFile(indexPath);
            expect(await new GitOps(executor).getConflictedFiles()).toEqual([]);
            expect(await readFile(indexPath), "the conflict list rewrote the index").toEqual(
                before,
            );
        });
    });

    // The diff asks a checked-out submodule for its status, which -c settings do not reach.
    it("control: a superproject diff rewrites a stat-dirty submodule's index", async () => {
        await withStatDirtySubmodule(async (executor, indexPath) => {
            const before = await readFile(indexPath);
            await executor.run(["-c", "diff.autoRefreshIndex=false", "diff", "--numstat"]);
            expect(await readFile(indexPath), "the fixture cannot show an index write").not.toEqual(
                before,
            );
        });
    });

    it("reads line counts without rewriting a submodule's index", async () => {
        await withStatDirtySubmodule(async (executor, indexPath) => {
            const before = await readFile(indexPath);
            await new GitOps(executor).getStatus({ withStats: true });
            expect(
                await readFile(indexPath),
                "the line counts rewrote the submodule's index",
            ).toEqual(before);
        });
    });

    it("lists conflicted files without rewriting a submodule's index", async () => {
        await withStatDirtySubmodule(async (executor, indexPath) => {
            const before = await readFile(indexPath);
            expect(await new GitOps(executor).getConflictedFiles()).toEqual([]);
            expect(
                await readFile(indexPath),
                "the conflict list rewrote the submodule's index",
            ).toEqual(before);
        });
    });
});
