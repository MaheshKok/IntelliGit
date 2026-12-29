import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitExecutor } from "../../../src/git/executor";
import { GitOps } from "../../../src/git/operations";
import { readFirstParentChain } from "../../../src/git/commitChanges";
import { EMPTY_TREE_HASH } from "../../../src/utils/constants";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

// Compare Versions, "Changes to Parents" and consecutive selected commits together, against real
// Git: which files each list holds, renames on both sides of a comparison, the per-row line
// counts, and selections that are not one line of history.

interface Seeded {
    readonly root: string;
    readonly git: GitExecutor;
    readonly ops: GitOps;
    /** Commit subject to full hash. */
    readonly hashes: Map<string, string>;
}

let repo: Seeded;
const roots: string[] = [];

const LINES = Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\n");

async function write(root: string, files: Record<string, string>): Promise<void> {
    for (const [file, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), content);
    }
}

beforeAll(async () => {
    const root = await mkdtemp(path.join(tmpdir(), "intelligit-commit-changes-"));
    roots.push(root);
    const git = new GitExecutor(root);
    await git.run(["init", "-q", "-b", "main"]);
    await git.run(["config", "user.name", "Fixture"]);
    await git.run(["config", "user.email", "fixture@example.invalid"]);
    await git.run(["config", "commit.gpgsign", "false"]);
    const hashes = new Map<string, string>();
    const commit = async (message: string): Promise<void> => {
        await git.run(["add", "-A"]);
        await git.run(["commit", "-qm", message]);
        hashes.set(message, (await git.run(["rev-parse", "HEAD"])).trim());
    };

    // main: base -> edit app -> rename lib -> (merge topic)
    await write(root, { "src/app.ts": "one\n", "src/lib.ts": `${LINES}\n`, "README.md": "r\n" });
    await commit("base");
    await write(root, { "src/app.ts": "one\ntwo\n" });
    await commit("edit app");
    await git.run(["checkout", "-q", "-b", "topic"]);
    await write(root, { "docs/guide.md": "guide\nmore\n" });
    await commit("topic: add guide");
    await git.run(["checkout", "-q", "main"]);
    await rename(path.join(root, "src", "lib.ts"), path.join(root, "src", "core.ts"));
    await write(root, { "src/core.ts": `${LINES}\nadded\n` });
    await commit("rename lib");
    await git.run(["merge", "-q", "--no-ff", "-m", "merge topic", "topic"]);
    hashes.set("merge topic", (await git.run(["rev-parse", "HEAD"])).trim());
    repo = { root, git, ops: new GitOps(git), hashes };
});

afterAll(async () => {
    await removeScratchDirectories(...roots.splice(0));
});

const hash = (subject: string): string => {
    const value = repo.hashes.get(subject);
    if (!value) throw new Error(`No commit "${subject}".`);
    return value;
};

describe("a merge commit's changes", () => {
    it("lists its changes against the first parent by default, not against every parent", async () => {
        const detail = await repo.ops.getCommitDetail(hash("merge topic"));

        expect(detail.parentHashes).toEqual([hash("rename lib"), hash("topic: add guide")]);
        expect(detail.scope).toBeUndefined();
        expect(detail.files).toEqual([
            { path: "docs/guide.md", status: "A", additions: 2, deletions: 0 },
        ]);
    });

    it("lists its changes against the second parent, with the rename paired", async () => {
        const detail = await repo.ops.getCommitChanges({
            kind: "parent",
            hash: hash("merge topic"),
            parent: 2,
        });

        expect(detail.hash).toBe(hash("merge topic"));
        expect(detail.message).toBe("merge topic");
        expect(detail.scope).toEqual({
            kind: "parent",
            parent: 2,
            from: hash("topic: add guide"),
            to: hash("merge topic"),
            truncated: false,
        });
        expect(detail.files).toEqual([
            {
                path: "src/core.ts",
                oldPath: "src/lib.ts",
                status: "R",
                additions: 0,
                deletions: 0,
                statsState: "pending",
            },
        ]);
        const scope = detail.scope!;
        await expect(
            repo.ops.readCommitFileStats(scope.from, scope.to, [
                { path: "src/core.ts", oldPath: "src/lib.ts" },
            ]),
        ).resolves.toEqual([
            { path: "src/core.ts", additions: 1, deletions: 0, statsState: "ready" },
        ]);
    });

    it("reads the first parent as a plain commit detail and refuses a parent it does not have", async () => {
        const first = await repo.ops.getCommitChanges({
            kind: "parent",
            hash: hash("merge topic"),
            parent: 1,
        });
        expect(first.scope).toBeUndefined();
        expect(first.files.map((file) => file.path)).toEqual(["docs/guide.md"]);

        await expect(
            repo.ops.getCommitChanges({ kind: "parent", hash: hash("merge topic"), parent: 3 }),
        ).rejects.toThrow("has no parent 3");
    });

    it("lists a root commit's own files, which Git shows only against the empty tree", async () => {
        const root = await repo.ops.getCommitDetail(hash("base"));
        expect(root.parentHashes).toEqual([]);
        expect(root.files.map((file) => file.path).sort()).toEqual([
            "README.md",
            "src/app.ts",
            "src/lib.ts",
        ]);
        expect(root.files.every((file) => file.status === "A")).toBe(true);
    });

    it("stops the first parent's read too once its signal is stopped", async () => {
        const stopped = new AbortController();
        stopped.abort();
        await expect(
            repo.ops.getCommitChanges(
                { kind: "parent", hash: hash("merge topic"), parent: 1 },
                undefined,
                stopped.signal,
            ),
        ).rejects.toThrow();
    });
});

describe("Compare Versions", () => {
    it("lists the files between two commits, older on the left, and counts a rename's edit", async () => {
        const detail = await repo.ops.getCommitChanges({
            kind: "versions",
            hash: hash("merge topic"),
            older: hash("base"),
            newer: hash("merge topic"),
        });

        expect(detail.hash).toBe(hash("merge topic"));
        expect(detail.scope).toMatchObject({
            kind: "versions",
            from: hash("base"),
            to: hash("merge topic"),
            truncated: false,
        });
        expect(
            detail.scope?.kind === "versions" && detail.scope.commits.map((c) => c.message),
        ).toEqual(["merge topic", "base"]);
        expect(
            detail.files.map(({ path: file, oldPath, status }) => [file, oldPath, status]),
        ).toEqual([
            ["docs/guide.md", undefined, "A"],
            ["src/app.ts", undefined, "M"],
            ["src/core.ts", "src/lib.ts", "R"],
        ]);
        expect(detail.files.every((file) => file.statsState === "pending")).toBe(true);

        const stats = await repo.ops.readCommitFileStats(
            hash("base"),
            hash("merge topic"),
            detail.files.map(({ path: file, oldPath }) => ({ path: file, oldPath })),
        );
        expect(stats).toEqual([
            { path: "docs/guide.md", additions: 2, deletions: 0, statsState: "ready" },
            { path: "src/app.ts", additions: 1, deletions: 0, statsState: "ready" },
            { path: "src/core.ts", additions: 1, deletions: 0, statsState: "ready" },
        ]);
    });

    it("accepts abbreviated hashes and names the commits by their full ones", async () => {
        const detail = await repo.ops.getCommitChanges({
            kind: "versions",
            hash: hash("edit app").slice(0, 9),
            older: hash("base").slice(0, 7),
            newer: hash("edit app").slice(0, 10),
        });
        expect(detail.hash).toBe(hash("edit app"));
        expect(detail.scope).toMatchObject({ from: hash("base"), to: hash("edit app") });
        expect(detail.files.map((file) => file.path)).toEqual(["src/app.ts"]);
    });

    it("counts a rename between its listed source and destination, even where the source became a folder", async () => {
        const root = await mkdtemp(path.join(tmpdir(), "intelligit-commit-changes-pair-"));
        roots.push(root);
        const git = new GitExecutor(root);
        await git.run(["init", "-q", "-b", "main"]);
        await git.run(["config", "user.name", "Fixture"]);
        await git.run(["config", "user.email", "fixture@example.invalid"]);
        await git.run(["config", "commit.gpgsign", "false"]);
        const kept = Array.from({ length: 10 }, (_, index) => `kept ${index}`);
        await write(root, {
            old: `${kept.join("\n")}\n`,
            z: `${[...kept, "z1", "z2"].join("\n")}\n`,
        });
        await git.run(["add", "-A"]);
        await git.run(["commit", "-qm", "before"]);
        const before = (await git.run(["rev-parse", "HEAD"])).trim();
        await git.run(["rm", "-q", "old", "z"]);
        // `z` moves into the folder `old` took over; `old` itself is the edited `dir/new`.
        await write(root, {
            "old/x": `${[...kept, "z1", "z2"].join("\n")}\n`,
            "dir/new": `${[...kept.slice(0, 6), "n6", "n7", "n8", "n9"].join("\n")}\n`,
        });
        await git.run(["add", "-A"]);
        await git.run(["commit", "-qm", "after"]);
        const after = (await git.run(["rev-parse", "HEAD"])).trim();
        const ops = new GitOps(git);

        const detail = await ops.getCommitChanges({
            kind: "versions",
            hash: after,
            older: before,
            newer: after,
        });
        expect(
            detail.files.map(({ path: file, oldPath, status }) => [file, oldPath, status]),
        ).toEqual([
            ["dir/new", "old", "R"],
            ["old/x", "z", "R"],
        ]);

        await expect(
            ops.readCommitFileStats(before, after, [{ path: "dir/new", oldPath: "old" }]),
        ).resolves.toEqual([{ path: "dir/new", additions: 4, deletions: 4, statsState: "ready" }]);
    });

    it("rejects a commit Git cannot find", async () => {
        await expect(
            repo.ops.getCommitChanges({
                kind: "versions",
                hash: hash("base"),
                older: "deadbeefdeadbeef",
                newer: hash("base"),
            }),
        ).rejects.toThrow();
    });
});

describe("consecutive selected commits together", () => {
    it("shows a first-parent line from the oldest commit's parent to the newest", async () => {
        const detail = await repo.ops.getCommitChanges({
            kind: "selection",
            hash: hash("rename lib"),
            hashes: [hash("merge topic"), hash("rename lib")],
        });

        expect(detail.hash).toBe(hash("rename lib"));
        expect(detail.scope).toMatchObject({
            kind: "combined",
            from: hash("edit app"),
            to: hash("merge topic"),
        });
        expect(detail.files.map((file) => file.path)).toEqual(["docs/guide.md", "src/core.ts"]);
    });

    it("starts from the empty tree when the oldest selected commit is the root", async () => {
        const chain = await readFirstParentChain(repo.git, [hash("edit app"), hash("base")]);
        expect(chain?.from).toBe(EMPTY_TREE_HASH);
        expect(chain?.commits.map((commit) => commit.message)).toEqual(["edit app", "base"]);

        const detail = await repo.ops.getCommitChanges({
            kind: "selection",
            hash: hash("base"),
            hashes: [hash("base"), hash("edit app")],
        });
        expect(detail.scope).toMatchObject({ kind: "combined", from: EMPTY_TREE_HASH });
        expect(detail.files.map((file) => file.path)).toEqual([
            "README.md",
            "src/app.ts",
            "src/lib.ts",
        ]);
    });

    it("keeps showing the clicked commit for a selection that is not one line of history", async () => {
        // The topic commit is the merge's second parent, not on its first-parent line.
        const detail = await repo.ops.getCommitChanges({
            kind: "selection",
            hash: hash("topic: add guide"),
            hashes: [hash("merge topic"), hash("topic: add guide")],
        });
        expect(detail.scope).toBeUndefined();
        expect(detail.hash).toBe(hash("topic: add guide"));
        expect(detail.files.map((file) => file.path)).toEqual(["docs/guide.md"]);

        // A gap in the line: "edit app" is left out between the two.
        await expect(
            readFirstParentChain(repo.git, [hash("rename lib"), hash("base")]),
        ).resolves.toBeUndefined();
    });

    it("stops its Git reads when the selection is superseded", async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(
            repo.ops.getCommitChanges(
                {
                    kind: "versions",
                    hash: hash("base"),
                    older: hash("base"),
                    newer: hash("edit app"),
                },
                () => false,
                controller.signal,
            ),
        ).rejects.toThrow();
    });
});
