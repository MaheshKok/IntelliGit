import { mkdir, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const mocks = vi.hoisted(() => ({ realpath: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:fs/promises")>()),
    realpath: mocks.realpath,
}));

import { assertContainedParent } from "../../../src/shelf/recoveryPaths";
import { RecoverySafetyError } from "../../../src/shelf/recoveryGit";

const directories: string[] = [];

async function scratch(prefix: string): Promise<string> {
    const directory = await mkdtemp(path.join(tmpdir(), prefix));
    directories.push(directory);
    return directory;
}

describe("assertContainedParent on an unrecognized volume", () => {
    beforeEach(() => {
        mocks.realpath.mockRejectedValue(
            Object.assign(new Error("unrecognized volume"), { code: "UNKNOWN" }),
        );
    });

    afterEach(async () => {
        vi.resetAllMocks();
        await removeScratchDirectories(...directories.splice(0));
    });

    it("rejects a parent reached through a link inside the repository", async () => {
        const repository = await scratch("intelligit-recovery-repo-");
        const outside = await scratch("intelligit-recovery-outside-");
        await symlink(
            outside,
            path.join(repository, "linked"),
            process.platform === "win32" ? "junction" : "dir",
        );

        await expect(
            assertContainedParent(repository, path.join(repository, "linked", "file.txt")),
        ).rejects.toBeInstanceOf(RecoverySafetyError);
    });

    it("accepts a plain nested parent", async () => {
        const repository = await scratch("intelligit-recovery-repo-");
        await mkdir(path.join(repository, "nested", "deeper"), { recursive: true });

        await expect(
            assertContainedParent(
                repository,
                path.join(repository, "nested", "deeper", "file.txt"),
            ),
        ).resolves.toBeUndefined();
    });
});
