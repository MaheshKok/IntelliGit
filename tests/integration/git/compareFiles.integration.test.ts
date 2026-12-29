import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
    window: { showInformationMessage: vi.fn(), showErrorMessage: vi.fn() },
    l10n: {
        t: (message: string, args?: Record<string, unknown>) =>
            message.replace(/\{(\w+)\}/g, (_match, key: string) => String(args?.[key] ?? "")),
    },
}));

import {
    readCompareFiles,
    readCompareFileStats,
    readMergeBase,
} from "../../../src/git/compareFiles";
import { GitExecutor } from "../../../src/git/executor";
import { GitOps } from "../../../src/git/operations";
import type { RevisionPairFileDiff } from "../../../src/services/diffService";
import type { Branch } from "../../../src/types";
import { CommitCompareFiles } from "../../../src/views/commitCompareFiles";
import {
    CommitCompareController,
    type CommitCompareHostGit,
} from "../../../src/views/commitCompareSession";
import type { CommitCompareInbound } from "../../../src/webviews/protocol/commitCompare";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

// The Files view of "Compare with Current" against real Git: the listed side's changes since the
// merge base, renames, a branch that is behind, unrelated histories, the output bounds and the
// line counts, and the host serving all of it the way the Git log asks for it.

const roots: string[] = [];
let root: string;
let git: GitExecutor;
let ops: GitOps;
const tips: Record<string, string> = {};
let tick = 0;

const LONG_FILE = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n") + "\n";

async function write(files: Record<string, string | null>): Promise<void> {
    for (const [file, content] of Object.entries(files)) {
        const target = path.join(root, file);
        if (content === null) await rm(target);
        else {
            await mkdir(path.dirname(target), { recursive: true });
            await writeFile(target, content);
        }
    }
}

async function commit(message: string, files: Record<string, string | null>): Promise<string> {
    await write(files);
    await git.run(["add", "-A"]);
    tick += 1;
    const when = `@${1_767_225_600 + tick * 60} +0000`;
    await git.run(["commit", "-qm", message], {
        env: { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
    });
    return (await git.run(["rev-parse", "HEAD"])).trim();
}

beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "intelligit-compare-files-"));
    roots.push(root);
    git = new GitExecutor(root);
    ops = new GitOps(git);
    await git.run(["init", "-q", "-b", "main"]);
    await git.run(["config", "user.name", "Compare Author"]);
    await git.run(["config", "user.email", "compare@example.test"]);
    await git.run(["config", "commit.gpgsign", "false"]);
    tips.base = await commit("base", {
        "a.txt": "a\n",
        "old-name.txt": LONG_FILE,
        "keep.txt": "keep\n",
        "del.txt": "delete me\n",
        "lib/[ab].ts": "glob\n",
    });
    await git.run(["branch", "behind"]);
    await git.run(["checkout", "-q", "-b", "feature"]);
    await git.run(["mv", "old-name.txt", "new-name.txt"]);
    await commit("feature: rename and edit", {
        "new-name.txt": `${LONG_FILE}one more line\n`,
        "a.txt": "a\nb\nc\n",
    });
    tips.feature = await commit("feature: add and delete", {
        "added.txt": "new\nfile\n",
        "del.txt": null,
        "lib/[ab].ts": "glob\nchanged\n",
    });
    await git.run(["checkout", "-q", "main"]);
    tips.main = await commit("main: keep changes", { "keep.txt": "keep\nmain only\n" });
    await git.run(["checkout", "-q", "--orphan", "orphan"]);
    await git.run(["rm", "-rfq", "."]);
    tips.orphan = await commit("orphan root", { "elsewhere.txt": "unrelated\n" });
    await git.run(["checkout", "-q", "main"]);
});

afterAll(async () => {
    await removeScratchDirectories(...roots);
});

describe("compare files with real Git", () => {
    it("lists what the selected branch changed since the merge base, renames paired", async () => {
        const base = await readMergeBase(git, tips.feature, tips.main);
        expect(base).toBe(tips.base);
        const list = await readCompareFiles(git, base!, tips.feature);
        expect(list).toEqual({
            files: [
                { path: "a.txt", status: "M" },
                { path: "added.txt", status: "A" },
                { path: "del.txt", status: "D" },
                { path: "lib/[ab].ts", status: "M" },
                { path: "new-name.txt", oldPath: "old-name.txt", status: "R" },
            ],
            truncated: false,
            renameDetectionSkipped: false,
        });
        // Main's own change is not part of the selected branch's changes.
        expect(list.files.map((file) => file.path)).not.toContain("keep.txt");
    });

    it("lists the current branch's changes for the swapped direction", async () => {
        const list = await readCompareFiles(git, tips.base, tips.main);
        expect(list.files).toEqual([{ path: "keep.txt", status: "M" }]);
    });

    it("takes a branch that is behind as its own merge base, and finds none for unrelated history", async () => {
        expect(await readMergeBase(git, tips.base, tips.main)).toBe(tips.base);
        expect(await readMergeBase(git, tips.orphan, tips.main)).toBeUndefined();
    });

    it("counts lines for renamed, glob-named and deleted files", async () => {
        const stats = await readCompareFileStats(git, tips.base, tips.feature, [
            { path: "new-name.txt", oldPath: "old-name.txt", status: "R" },
            { path: "lib/[ab].ts", status: "M" },
            { path: "del.txt", status: "D" },
            { path: "a.txt", status: "M" },
        ]);
        expect(Object.fromEntries(stats)).toEqual({
            "new-name.txt": { additions: 1, deletions: 0 },
            "lib/[ab].ts": { additions: 1, deletions: 0 },
            "del.txt": { additions: 0, deletions: 1 },
            "a.txt": { additions: 2, deletions: 0 },
        });
    });

    it("counts a listed rename between its own two files, whatever else a folder path holds", async () => {
        const shared = Array.from({ length: 20 }, (_, index) => `shared ${index}`).join("\n");
        await git.run(["checkout", "-q", "-b", "folder-to-file", tips.base]);
        const before = await commit("two files in a folder", {
            "foo/a": `${shared}\nonly a\n`,
            "foo/b": `${shared}\nonly b\n`,
        });
        await git.run(["rm", "-rq", "foo"]);
        const after = await commit("the folder becomes a file", {
            foo: `${shared}\nonly b\nadded\n`,
            x: `${shared}\nonly b\n`,
        });
        await git.run(["checkout", "-q", "main"]);
        const stats = await readCompareFileStats(git, before, after, [
            { path: "foo", oldPath: "foo/a", status: "R" },
        ]);
        expect(stats.get("foo")).toEqual({ additions: 2, deletions: 1 });
    });

    it("counts a renamed submodule as 0/0 without losing the other renames' counts", async () => {
        const shared = Array.from({ length: 20 }, (_, index) => `shared ${index}`).join("\n");
        // A submodule is only a gitlink entry here; its commit is not in this repository.
        const gitlink = "1".repeat(40);
        await git.run(["checkout", "-q", "-b", "submodule-rename", tips.base]);
        await write({ "reg-old": `${shared}\n` });
        await git.run(["add", "reg-old"]);
        await git.run(["update-index", "--add", "--cacheinfo", `160000,${gitlink},sub`]);
        await git.run(["commit", "-qm", "a submodule and a file"]);
        const before = (await git.run(["rev-parse", "HEAD"])).trim();
        await git.run(["rm", "-q", "--cached", "sub"]);
        await git.run(["update-index", "--add", "--cacheinfo", `160000,${gitlink},sub2`]);
        await git.run(["mv", "reg-old", "reg-new"]);
        await write({ "reg-new": `${shared}\nadded\n` });
        await git.run(["add", "reg-new"]);
        await git.run(["commit", "-qm", "rename both"]);
        const after = (await git.run(["rev-parse", "HEAD"])).trim();
        await git.run(["checkout", "-q", "main"]);

        const list = await readCompareFiles(git, before, after);
        expect(
            list.files.map(({ path: file, oldPath, status }) => [file, oldPath, status]),
        ).toEqual([
            ["reg-new", "reg-old", "R"],
            ["sub2", "sub", "R"],
        ]);
        const stats = await readCompareFileStats(git, before, after, list.files);
        expect(Object.fromEntries(stats)).toEqual({
            "reg-new": { additions: 1, deletions: 0 },
            sub2: { additions: 0, deletions: 0 },
        });
    });

    it("passes listed names back to Git byte for byte, even names stored decomposed", async () => {
        // Red only on macOS: Git there composes path arguments unless told not to; elsewhere it
        // never rewrites them, so this passes either way.
        const raw = ["-c", "core.precomposeUnicode=false"];
        const e = "e\u0301";
        const shared = Array.from({ length: 20 }, (_, index) => `shared ${index}`).join("\n");
        const blob = async (content: string): Promise<string> =>
            (
                await git.runBinary(["hash-object", "-w", "--stdin"], {
                    input: Buffer.from(content),
                })
            ).stdout
                .toString("utf8")
                .trim();
        const add = (mode: string, oid: string, name: string): Promise<string> =>
            git.run([...raw, "update-index", "--add", "--cacheinfo", `${mode},${oid},${name}`]);
        const gitlink = "1".repeat(40);
        await git.run(["checkout", "-q", "-b", "decomposed-names", tips.base]);
        await add("160000", gitlink, `sub-${e}`);
        await add("100644", await blob(`${shared}\n`), `old-${e}`);
        await add("100644", await blob("plain\n"), `plain-${e}`);
        await git.run([...raw, "commit", "-qm", "decomposed names"]);
        const before = (await git.run(["rev-parse", "HEAD"])).trim();
        await git.run([...raw, "update-index", "--force-remove", `sub-${e}`, `old-${e}`]);
        await add("160000", gitlink, `sub2-${e}`);
        await add("100644", await blob(`${shared}\nadded\n`), `new-${e}`);
        await add("100644", await blob("plain\nmore\n"), `plain-${e}`);
        await git.run([...raw, "commit", "-qm", "rename the decomposed names"]);
        const after = (await git.run(["rev-parse", "HEAD"])).trim();
        await git.run(["checkout", "-q", "-f", "main"]);

        const list = await readCompareFiles(git, before, after);
        expect(
            list.files.map(({ path: file, oldPath, status }) => [file, oldPath, status]),
        ).toEqual([
            [`new-${e}`, `old-${e}`, "R"],
            [`plain-${e}`, undefined, "M"],
            [`sub2-${e}`, `sub-${e}`, "R"],
        ]);
        const stats = await readCompareFileStats(git, before, after, list.files);
        expect(Object.fromEntries(stats)).toEqual({
            [`new-${e}`]: { additions: 1, deletions: 0 },
            [`plain-${e}`]: { additions: 1, deletions: 0 },
            [`sub2-${e}`]: { additions: 0, deletions: 0 },
        });
    });

    it("cuts a list off at its file limit and at its output budget, never mid-record", async () => {
        const limited = await readCompareFiles(git, tips.base, tips.feature, { limit: 2 });
        expect(limited.files.map((file) => file.path)).toEqual(["a.txt", "added.txt"]);
        expect(limited.truncated).toBe(true);
        const budget = await readCompareFiles(git, tips.base, tips.feature, { maxOutputBytes: 20 });
        expect(budget.truncated).toBe(true);
        for (const file of budget.files) {
            expect(["a.txt", "added.txt", "del.txt"]).toContain(file.path);
        }
    });

    it("reports skipped rename detection", async () => {
        await git.run(["checkout", "-q", "-b", "many-renames", tips.base]);
        const renamed: Record<string, string | null> = { "old-name.txt": null, "a.txt": null };
        renamed["renamed-long.txt"] = `${LONG_FILE}x\n`;
        renamed["renamed-a.txt"] = "a\nx\n";
        const tip = await commit("rename two files", renamed);
        await git.run(["checkout", "-q", "main"]);
        await git.run(["config", "diff.renameLimit", "1"]);
        try {
            const list = await readCompareFiles(git, tips.base, tip);
            expect(list.renameDetectionSkipped).toBe(true);
            expect(list.files.some((file) => file.status === "R")).toBe(false);
        } finally {
            await git.run(["config", "--unset", "diff.renameLimit"]);
        }
    });
});

describe("the comparison host serves the Files view from real Git", () => {
    function branch(name: string, extra: Partial<Branch> = {}): Branch {
        return {
            name,
            hash: "0",
            isRemote: false,
            isCurrent: false,
            ahead: 0,
            behind: 0,
            ...extra,
        };
    }

    async function filesOf(posted: CommitCompareInbound[], count: number) {
        await vi.waitFor(() => {
            const listed = posted.filter(
                (message) => message.type === "setCompareFiles" && message.files.kind !== "loading",
            );
            expect(listed.length).toBeGreaterThanOrEqual(count);
        });
        const last = posted.filter((message) => message.type === "setCompareFiles").at(-1);
        if (last?.type !== "setCompareFiles") throw new Error("no Files content");
        return last;
    }

    async function compare(name: string) {
        const posted: CommitCompareInbound[] = [];
        const controller = new CommitCompareController({
            git: () => ops as unknown as CommitCompareHostGit,
            branches: () => [branch("main", { isCurrent: true }), branch(name)],
            post: (message) => posted.push(message),
            reload: async () => {
                await controller.readPage(0, 50, "", async () => []);
            },
            invalidateDemand: () => undefined,
        });
        await controller.handleMessage({
            type: "compareWithCurrent",
            branchName: name,
            isRemote: false,
        });
        await controller.handleMessage({ type: "showCompareView", view: "files" });
        await controller.handleMessage({ type: "requestCompareFiles" });
        return { controller, posted };
    }

    it("lists, counts and swaps a diverged branch the way the Log view pages it", async () => {
        const { controller, posted } = await compare("feature");
        const selected = await filesOf(posted, 1);
        expect(selected.direction).toBe("selected");
        expect(
            selected.files.kind === "listed" && selected.files.files.map((file) => file.path),
        ).toEqual(["a.txt", "added.txt", "del.txt", "lib/[ab].ts", "new-name.txt"]);
        await controller.handleMessage({
            type: "requestCompareFileStats",
            generation: selected.generation,
            paths: ["new-name.txt"],
        });
        await vi.waitFor(() =>
            expect(posted.at(-1)).toEqual({
                type: "compareFileStats",
                generation: selected.generation,
                stats: [["new-name.txt", 1, 0]],
            }),
        );

        await controller.handleMessage({ type: "swapCompare" });
        const current = await filesOf(posted, 2);
        expect(current.direction).toBe("current");
        expect(current.files.kind === "listed" && current.files.files).toEqual([
            { path: "keep.txt", status: "M" },
        ]);
    });

    it("lists nothing for a branch that is behind, and the current branch's changes when swapped", async () => {
        const { controller, posted } = await compare("behind");
        const selected = await filesOf(posted, 1);
        expect(selected.files).toMatchObject({ kind: "listed", base: tips.base, files: [] });
        await controller.handleMessage({ type: "swapCompare" });
        const current = await filesOf(posted, 2);
        expect(current.files.kind === "listed" && current.files.files).toEqual([
            { path: "keep.txt", status: "M" },
        ]);
    });

    it("explains unrelated histories", async () => {
        const { posted } = await compare("orphan");
        expect((await filesOf(posted, 1)).files).toEqual({ kind: "unrelated" });
    });

    it("opens a renamed file's merge-base version against the branch tip", async () => {
        const posted: CommitCompareInbound[] = [];
        const opened: RevisionPairFileDiff[] = [];
        const files = new CommitCompareFiles({
            git: () => ops,
            post: (message) => posted.push(message),
            subject: () => ({
                selectedRef: "refs/heads/feature",
                selectedLabel: "feature",
                currentLabel: "main",
                direction: "selected",
            }),
            openDiff: async (request) => {
                opened.push(request);
            },
        });
        files.setOpen(true);
        files.request();
        const shown = await filesOf(posted, 1);
        await files.openFile(shown.generation, "new-name.txt");
        const [request] = opened;
        expect(request).toMatchObject({
            leftOid: tips.base,
            rightOid: tips.feature,
            rightLabel: "feature",
            file: { path: "new-name.txt", oldPath: "old-name.txt", status: "R" },
        });
        expect(path.resolve(request.repoRoot)).toBe(path.resolve(await realRoot()));
        expect(await ops.getFileContentAtRef("old-name.txt", request.leftOid)).toBe(LONG_FILE);
        expect(await ops.getFileContentAtRef("new-name.txt", request.rightOid)).toBe(
            `${LONG_FILE}one more line\n`,
        );
    });
});

async function realRoot(): Promise<string> {
    return (await git.run(["rev-parse", "--show-toplevel"])).trim();
}
