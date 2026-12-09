/**
 * Reading a path that a revision lacks, through real Git. A comparison shows that side empty only
 * when the read is recognised as missing, so two things must hold on every platform:
 *
 * - A Git that translates its messages is still recognised. Under a Chinese locale Git reported
 *   the missing side in Chinese, which the matchers cannot read, so comparing an added file against
 *   that revision failed. Whether this machine's Git translates depends on its build and installed
 *   catalogs, so that case asks Git first and skips where it would prove nothing.
 * - Only Git's own diagnostic counts. The rejection also quotes the command, so a file named after
 *   Git's wording must not turn an unknown revision into a missing file.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

vi.mock("vscode", () => ({}));

import { loadDiffSide } from "../../../src/diff/sideLoader";
import { GitExecutor } from "../../../src/git/executor";
import {
    GitOps,
    isMissingGitPathError,
    isPathMissingAtRefError,
} from "../../../src/git/operations";
import { getErrorMessage } from "../../../src/utils/errors";

// `LANGUAGE` picks the translation and gettext honours it under any locale except C;
// en_US.UTF-8 is the non-C locale most machines have installed.
const CHINESE_GIT_ENV = { LANGUAGE: "zh_CN", LC_ALL: "en_US.UTF-8" };
const ADDED = "src/added.txt";
// Like the range-diff reader's cases, a name with edge spaces stays on POSIX: Windows drops
// trailing ones.
const itPosix = process.platform === "win32" ? it.skip : it;

let root: string;
let beforeAdd: string;

function git(...args: string[]): string {
    return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
    try {
        await promise;
    } catch (error) {
        return getErrorMessage(error);
    }
    throw new Error("Expected Git to reject the read.");
}

beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "intelligit-translated-git-"));
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("config", "commit.gpgsign", "false");
    await writeFile(path.join(root, "a.txt"), "a\n");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    beforeAdd = git("rev-parse", "HEAD");
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, ADDED), "added\n");
    git("add", "-A");
    git("commit", "-q", "-m", "add a file");
});

afterEach(async () => {
    await removeScratchDirectories(root);
});

describe("a file an older revision lacks, read through a translating Git", () => {
    it("is still recognised as missing on every read path", async (context) => {
        const executor = new GitExecutor(root, undefined, CHINESE_GIT_ENV);
        const asConfigured = await rejectionMessage(
            executor.run(["show", `${beforeAdd}:${ADDED}`]),
        );
        context.skip(
            isMissingGitPathError(asConfigured.toLowerCase()),
            "This Git does not translate its messages.",
        );

        const viaShow = await rejectionMessage(
            new GitOps(executor).getFileContentAtRef(ADDED, beforeAdd),
        );
        expect(isMissingGitPathError(viaShow.toLowerCase())).toBe(true);
        expect(isPathMissingAtRefError(viaShow, ADDED, beforeAdd)).toBe(true);
        await expect(
            loadDiffSide({
                repoRoot: root,
                filePath: ADDED,
                side: { kind: "ref", ref: beforeAdd },
                executor,
            }),
        ).resolves.toEqual({ status: "missing" });
    });
});

describe("Git's missing-path diagnostic for a revision", () => {
    it("is recognised whether or not the file is on disk", async () => {
        const ops = new GitOps(new GitExecutor(root));
        const onDisk = await rejectionMessage(ops.getFileContentAtRef(ADDED, beforeAdd));
        const nowhere = await rejectionMessage(ops.getFileContentAtRef("src/never.txt", beforeAdd));

        expect(onDisk).toContain("exists on disk, but not in");
        expect(isPathMissingAtRefError(onDisk, ADDED, beforeAdd)).toBe(true);
        expect(nowhere).toContain("does not exist in");
        expect(isPathMissingAtRefError(nowhere, "src/never.txt", beforeAdd)).toBe(true);
    });

    it("is not faked by a file named after its wording", async () => {
        const name = "does not exist in.txt";
        await writeFile(path.join(root, name), "named like the diagnostic\n");
        git("add", "-A");
        git("commit", "-q", "-m", "add a file named like the diagnostic");

        const message = await rejectionMessage(
            new GitOps(new GitExecutor(root)).getFileContentAtRef(name, "nope"),
        );

        expect(message).toContain(name);
        expect(isPathMissingAtRefError(message, name, "nope")).toBe(false);
    });

    itPosix("is matched for the exact name the read used, edge space included", async () => {
        const name = " lead.txt";
        await writeFile(path.join(root, name), "a name with a leading space\n");

        const message = await rejectionMessage(
            new GitOps(new GitExecutor(root)).getFileContentAtRef(name, beforeAdd, {
                listedName: true,
            }),
        );

        expect(isPathMissingAtRefError(message, name, beforeAdd)).toBe(true);
    });
});
