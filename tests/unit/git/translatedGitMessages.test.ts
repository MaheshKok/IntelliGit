/**
 * A file that an older revision lacks, read through a Git that translates its messages. Under a
 * Chinese locale Git reports that missing side in Chinese, which `isMissingGitPathError` cannot
 * read, so comparing an added file against that revision failed instead of showing it empty.
 * Whether this machine's Git translates depends on its build and installed catalogs, so the case
 * asks Git first and skips where it would prove nothing.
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
import { GitOps, isMissingGitPathError } from "../../../src/git/operations";
import { getErrorMessage } from "../../../src/utils/errors";

// `LANGUAGE` picks the translation and gettext honours it under any locale except C;
// en_US.UTF-8 is the non-C locale most machines have installed.
const CHINESE_GIT_ENV = { LANGUAGE: "zh_CN", LC_ALL: "en_US.UTF-8" };
const ADDED = "src/added.txt";

let root: string;
let beforeAdd: string;

function git(...args: string[]): string {
    return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
    try {
        await promise;
    } catch (error) {
        return getErrorMessage(error).toLowerCase();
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
    it("is still recognised as missing on both read paths", async (context) => {
        const executor = new GitExecutor(root, undefined, CHINESE_GIT_ENV);
        const asConfigured = await rejectionMessage(
            executor.run(["show", `${beforeAdd}:${ADDED}`]),
        );
        context.skip(
            isMissingGitPathError(asConfigured),
            "This Git does not translate its messages.",
        );

        const viaShow = await rejectionMessage(
            new GitOps(executor).getFileContentAtRef(ADDED, beforeAdd),
        );
        expect(isMissingGitPathError(viaShow)).toBe(true);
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
