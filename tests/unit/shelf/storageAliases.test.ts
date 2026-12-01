import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureShelfRoot, resolveShelfPaths } from "../../../src/shelf/paths";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const directories: string[] = [];

afterEach(async () => {
    await removeScratchDirectories(...directories.splice(0));
});

async function temporaryDirectory(): Promise<string> {
    const directory = await mkdtemp(path.join(tmpdir(), "intelligit-shelf-alias-"));
    directories.push(directory);
    return directory;
}

describe("shelf storage aliases", () => {
    it("resolves a trusted storage root through a directory link", async () => {
        const temporary = await temporaryDirectory();
        const target = path.join(temporary, "actual-code");
        const alias = path.join(temporary, "code");
        const storage = path.join(target, "User", "globalStorage");
        const repositoryRoot = path.join(temporary, "repository");
        await Promise.all([mkdir(storage, { recursive: true }), mkdir(repositoryRoot)]);
        await symlink(target, alias, process.platform === "win32" ? "junction" : "dir");

        const paths = await resolveShelfPaths({
            repositoryRoot,
            globalStoragePath: path.join(alias, "User", "globalStorage"),
            resolveStorageAliases: true,
        });

        expect(paths.scopeRoot).toBe(path.join(await realpath(target), "User", "globalStorage"));
        await ensureShelfRoot(paths);
        expect((await lstat(paths.root)).isDirectory()).toBe(true);
        expect(paths.repoId).toBe(
            createHash("sha256")
                .update(path.normalize(await realpath(repositoryRoot)))
                .digest("hex")
                .slice(0, 16),
        );
    });
});
