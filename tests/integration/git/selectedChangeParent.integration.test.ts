import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Cherry-pick and Revert Selected Change on a merge commit, against real Git: the change applied
// is the one against the parent the Changed Files list shows, without asking for a parent.

const showQuickPick = vi.hoisted(() => vi.fn());
vi.mock("vscode", () => ({
    l10n: { t: (message: string) => message },
    window: { showQuickPick },
}));

import { GitExecutor } from "../../../src/git/executor";
import { applyPatchTextToRepo } from "../../../src/git/patchApplication";
import { buildCommitFilePatch } from "../../../src/services/gitHelpers";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

let root: string;
let git: GitExecutor;
let merge: string;

async function write(file: string, text: string): Promise<void> {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
}

beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "intelligit-selected-change-"));
    git = new GitExecutor(root);
    await git.run(["init", "-q", "-b", "main"]);
    await git.run(["config", "user.name", "T"]);
    await git.run(["config", "user.email", "t@example.test"]);
    await git.run(["config", "commit.gpgsign", "false"]);
    await write("app.ts", "one\n");
    await git.run(["add", "-A"]);
    await git.run(["commit", "-qm", "base"]);
    await git.run(["checkout", "-q", "-b", "topic"]);
    await write("guide.md", "guide\n");
    await git.run(["add", "-A"]);
    await git.run(["commit", "-qm", "topic: add guide"]);
    await git.run(["checkout", "-q", "main"]);
    await write("app.ts", "one\ntwo\n");
    await git.run(["commit", "-qam", "edit app"]);
    await git.run(["merge", "-q", "--no-ff", "-m", "merge topic", "topic"]);
    merge = (await git.run(["rev-parse", "HEAD"])).trim();
    // The change is applied on the topic side, where app.ts still reads "one".
    await git.run(["checkout", "-q", "topic"]);
}, 60_000);

afterAll(async () => {
    await removeScratchDirectories(root);
});

describe("Cherry-pick Selected Change on a merge commit", () => {
    it("applies the change against Parent 2 when the list shows Parent 2", async () => {
        const patch = await buildCommitFilePatch(merge, "app.ts", "Cherry-pick", git, 2);
        expect(patch).toContain("+two");
        await applyPatchTextToRepo(patch!, false, git);
        expect(await readFile(path.join(root, "app.ts"), "utf8")).toBe("one\ntwo\n");
        expect((await git.run(["diff", "--cached", "--name-only"])).trim()).toBe("app.ts");
        expect(showQuickPick).not.toHaveBeenCalled();
    });

    it("finds no change to app.ts against Parent 1, which the merge left as it was", async () => {
        await expect(buildCommitFilePatch(merge, "app.ts", "Cherry-pick", git, 1)).resolves.toBe(
            "",
        );
        expect(showQuickPick).not.toHaveBeenCalled();
    });

    it("refuses a parent the merge does not have", async () => {
        await expect(buildCommitFilePatch(merge, "app.ts", "Cherry-pick", git, 3)).rejects.toThrow(
            "has no parent 3",
        );
    });
});
