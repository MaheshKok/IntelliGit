import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitExecutor } from "../../../src/git/executor";
import { getFolderChanges, getFolderHistory } from "../../../src/git/folderHistory";
import {
    getLineHistory,
    parseLineRangePatch,
    resolveCommittedLineRange,
} from "../../../src/git/lineHistory";
import { splitTextLines } from "../../../src/git/lineRangeMapping";
import { FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS } from "../../helpers/platformCapabilities";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

let root: string;
let git: GitExecutor;
let tick = 0;

beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "intelligit-line-history-"));
    git = new GitExecutor(root);
    tick = 0;
    await git.run(["init", "-q", "-b", "main"]);
    await git.run(["config", "user.name", "History Author"]);
    await git.run(["config", "user.email", "author@example.test"]);
});

afterEach(async () => {
    await removeScratchDirectories(root);
});

/** Writes a repository-relative file, creating its folder. */
async function write(file: string, text: string): Promise<void> {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
}

/** Commits everything with increasing dates so newest-first order is unambiguous. */
async function commit(subject: string): Promise<string> {
    tick += 1;
    const date = `2026-01-01T00:${String(tick).padStart(2, "0")}:00+00:00`;
    await git.run(["add", "--all"]);
    await git.run(["commit", "-q", "-m", subject], {
        env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    return (await git.run(["rev-parse", "HEAD"])).trim();
}

/** Reads committed bytes as UTF-8, as the editor does for these files. */
const utf8 = {
    encoding: "utf8",
    decode: async (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8"),
};

/** The saved file's lines as the editor numbers them. */
async function saved(file: string): Promise<string[]> {
    return splitTextLines(await readFile(path.join(root, file), "utf8"));
}

/** Numbered lines with an optional replacement per line number. */
function lines(count: number, replace: Record<number, string> = {}): string {
    return Array.from({ length: count }, (_, index) => replace[index + 1] ?? `line ${index + 1}`)
        .map((line) => `${line}\n`)
        .join("");
}

describe("line history with real Git", () => {
    it("follows a range that moved down the file and through a rename", async () => {
        await write("old name.ts", lines(10));
        const created = await commit("create");
        await write("old name.ts", `inserted a\ninserted b\n${lines(10)}`);
        await commit("insert above the range");
        await write("old name.ts", `inserted a\ninserted b\n${lines(10, { 5: "line 5 edited" })}`);
        const editedBeforeRename = await commit("edit inside the range");
        await rename(path.join(root, "old name.ts"), path.join(root, "src-new.ts"));
        await commit("rename");
        await write(
            "src-new.ts",
            `inserted a\ninserted b\n${lines(10, { 5: "line 5 edited", 6: "line 6 edited" })}`,
        );
        const editedAfterRename = await commit("edit after rename");
        const head = (await git.run(["rev-parse", "HEAD"])).trim();

        // Original lines 4-6 now sit at 6-8.
        const page = await getLineHistory(git, {
            filePath: "src-new.ts",
            range: { startLine: 6, endLine: 8 },
            ref: head,
            limit: 10,
        });

        expect(
            page.entries.map((entry) => [entry.hash, entry.pathAtRevision, entry.status]),
        ).toEqual([
            [editedAfterRename, "src-new.ts", "modified"],
            [editedBeforeRename, "old name.ts", "modified"],
            [created, "old name.ts", "added"],
        ]);
        expect(page.hasMore).toBe(false);
        expect(page.truncated).toBe(false);
        const latest = parseLineRangePatch(page.patches.get(editedAfterRename)!);
        expect(latest).toEqual({
            before: ["line 4", "line 5 edited", "line 6"],
            after: ["line 4", "line 5 edited", "line 6 edited"],
            oldRange: { startLine: 6, endLine: 8 },
            newRange: { startLine: 6, endLine: 8 },
        });
        const older = parseLineRangePatch(page.patches.get(editedBeforeRename)!);
        expect(older?.before).toEqual(["line 4", "line 5", "line 6"]);
        expect(older?.after).toEqual(["line 4", "line 5 edited", "line 6"]);
        const origin = parseLineRangePatch(page.patches.get(created)!);
        expect(origin?.oldRange).toBeUndefined();
        expect(origin?.after).toEqual(["line 4", "line 5", "line 6"]);
    });

    it("reports a renamed file when the rename commit also changed the range", async () => {
        await write("before.txt", lines(4));
        await commit("create");
        await rename(path.join(root, "before.txt"), path.join(root, "after.txt"));
        await write("after.txt", lines(4, { 2: "line 2 renamed" }));
        const renamed = await commit("rename and edit");
        const page = await getLineHistory(git, {
            filePath: "after.txt",
            range: { startLine: 1, endLine: 4 },
            ref: renamed,
            limit: 10,
        });
        expect(page.entries[0]).toMatchObject({
            hash: renamed,
            pathAtRevision: "after.txt",
            previousPath: "before.txt",
            status: "renamed",
        });
        expect(page.entries[1]).toMatchObject({ pathAtRevision: "before.txt", status: "added" });
    });

    it("pages from the same commit and stops when cancelled", async () => {
        await write("paged.txt", lines(3));
        await commit("one");
        for (let revision = 2; revision <= 4; revision++) {
            await write("paged.txt", lines(3, { 2: `line 2 v${revision}` }));
            await commit(`revision ${revision}`);
        }
        const head = (await git.run(["rev-parse", "HEAD"])).trim();
        const range = { startLine: 2, endLine: 2 };
        const first = await getLineHistory(git, {
            filePath: "paged.txt",
            range,
            ref: head,
            limit: 2,
        });
        expect(first.entries.map((entry) => entry.subject)).toEqual(["revision 4", "revision 3"]);
        expect(first.hasMore).toBe(true);
        const all = await getLineHistory(git, {
            filePath: "paged.txt",
            range,
            ref: head,
            limit: 4,
        });
        expect(all.entries.map((entry) => entry.subject)).toEqual([
            "revision 4",
            "revision 3",
            "revision 2",
            "one",
        ]);
        expect(all.hasMore).toBe(false);

        const controller = new AbortController();
        controller.abort();
        await expect(
            getLineHistory(git, {
                filePath: "paged.txt",
                range,
                ref: head,
                limit: 4,
                signal: controller.signal,
            }),
        ).rejects.toThrow();
    });

    it("maps saved local edits back to the last commit before asking Git", async () => {
        await write("mapped.txt", lines(8));
        const head = await commit("create");
        // Two saved lines above and one inside the range; lines 3-5 are now 5-8.
        await write("mapped.txt", `new 1\nnew 2\n${lines(8, { 4: "line 4\nlocal only" })}`);
        // Git's own diff settings play no part: this would merge nearby hunks into one.
        await git.run(["config", "diff.interHunkContext", "3"]);

        await expect(
            resolveCommittedLineRange(
                git,
                "mapped.txt",
                { startLine: 5, endLine: 8 },
                await saved("mapped.txt"),
                utf8,
            ),
        ).resolves.toEqual({
            status: "found",
            ref: head,
            range: { startLine: 3, endLine: 5 },
            moved: true,
            encoding: "utf8",
        });
        await expect(
            resolveCommittedLineRange(
                git,
                "mapped.txt",
                { startLine: 1, endLine: 2 },
                await saved("mapped.txt"),
                utf8,
            ),
        ).resolves.toEqual({ status: "uncommitted-lines" });
        await expect(
            resolveCommittedLineRange(
                git,
                "mapped.txt",
                { startLine: 10, endLine: 10 },
                await saved("mapped.txt"),
                utf8,
            ),
        ).resolves.toEqual({
            status: "found",
            ref: head,
            range: { startLine: 7, endLine: 7 },
            moved: true,
            encoding: "utf8",
        });
    });

    it("maps a line inserted between two edits as local only", async () => {
        await write("near.txt", "a\nb\nc\nd\ne\nf\n");
        await commit("create");
        await git.run(["config", "diff.interHunkContext", "3"]);
        await write("near.txt", "a\nlocal\nb\nc\nD\ne\nf\n");
        await expect(
            resolveCommittedLineRange(
                git,
                "near.txt",
                { startLine: 2, endLine: 2 },
                await saved("near.txt"),
                utf8,
            ),
        ).resolves.toEqual({ status: "uncommitted-lines" });
    });

    it("refuses a file whose lines end with a lone CR, which Git does not count", async () => {
        await write("mac.txt", "one\rtwo\rthree\r");
        await commit("create");
        await expect(
            resolveCommittedLineRange(
                git,
                "mac.txt",
                { startLine: 1, endLine: 1 },
                await saved("mac.txt"),
                utf8,
            ),
        ).resolves.toEqual({ status: "lone-cr" });
        await write("dos.txt", "one\r\ntwo\r\n");
        await commit("crlf");
        await expect(
            resolveCommittedLineRange(
                git,
                "dos.txt",
                { startLine: 2, endLine: 2 },
                await saved("dos.txt"),
                utf8,
            ),
        ).resolves.toMatchObject({ status: "found", range: { startLine: 2, endLine: 2 } });
    });

    it("refuses symbolic links and filtered files, whose stored text is not the editor's", async () => {
        await write("target.txt", lines(3));
        await commit("target");
        const linkText = (
            await git.runBinary(["hash-object", "-w", "--stdin"], {
                input: Buffer.from("target.txt"),
            })
        ).stdout
            .toString("utf8")
            .trim();
        await git.run(["update-index", "--add", "--cacheinfo", `120000,${linkText},link.txt`]);
        await git.run(["commit", "-q", "-m", "link"]);
        await expect(
            resolveCommittedLineRange(
                git,
                "link.txt",
                { startLine: 2, endLine: 2 },
                ["line 1", "line 2", "line 3"],
                utf8,
            ),
        ).resolves.toEqual({ status: "symlink" });

        await write(".gitattributes", "*.bin.txt filter=lfs\n");
        await write("big.bin.txt", lines(3));
        await commit("filtered");
        await expect(
            resolveCommittedLineRange(
                git,
                "big.bin.txt",
                { startLine: 1, endLine: 1 },
                await saved("big.bin.txt"),
                utf8,
            ),
        ).resolves.toEqual({ status: "filtered" });
    });

    it("reads a file Git stores as UTF-8 through working-tree-encoding, and refuses one stored as UTF-16", async () => {
        const utf16le = {
            encoding: "utf16le",
            decode: async (bytes: Uint8Array) => Buffer.from(bytes).toString("utf16le"),
        };
        await write(".gitattributes", "wte.txt working-tree-encoding=UTF-16LE\n");
        await writeFile(path.join(root, "wte.txt"), Buffer.from("alpha\nbeta\nGAMMA\n", "utf16le"));
        await writeFile(
            path.join(root, "raw.txt"),
            Buffer.from("first\n\u010asecond\nthird\n", "utf16le"),
        );
        await commit("utf-16");
        await expect(
            resolveCommittedLineRange(
                git,
                "wte.txt",
                { startLine: 2, endLine: 2 },
                ["alpha", "beta", "GAMMA"],
                utf16le,
            ),
        ).resolves.toMatchObject({
            status: "found",
            range: { startLine: 2, endLine: 2 },
            moved: false,
            encoding: "utf8",
        });
        await expect(
            resolveCommittedLineRange(
                git,
                "raw.txt",
                { startLine: 3, endLine: 3 },
                ["first", "\u010asecond", "third"],
                utf16le,
            ),
        ).resolves.toEqual({ status: "utf16" });
    });

    it("reads which side of a range ends the file without a line break", async () => {
        await write("last.txt", "before");
        await commit("no line break");
        await write("last.txt", "before\n");
        const added = await commit("add the line break");
        await write("last.txt", "before");
        const removed = await commit("remove the line break");
        const page = await getLineHistory(git, {
            filePath: "last.txt",
            range: { startLine: 1, endLine: 1 },
            ref: removed,
            limit: 10,
        });
        expect(parseLineRangePatch(page.patches.get(added) ?? "")).toEqual({
            before: ["before"],
            after: ["before"],
            beforeNoFinalNewline: true,
            oldRange: { startLine: 1, endLine: 1 },
            newRange: { startLine: 1, endLine: 1 },
        });
        expect(parseLineRangePatch(page.patches.get(removed) ?? "")).toEqual({
            before: ["before"],
            after: ["before"],
            afterNoFinalNewline: true,
            oldRange: { startLine: 1, endLine: 1 },
            newRange: { startLine: 1, endLine: 1 },
        });
    });

    it("reads a range patch of a Latin-1 file in its own encoding", async () => {
        await writeFile(path.join(root, "menu.txt"), Buffer.from("soup\ncaf\xe9\n", "latin1"));
        await commit("create");
        await writeFile(path.join(root, "menu.txt"), Buffer.from("soup\ncaf\xe8\n", "latin1"));
        const head = await commit("accent");
        const page = await getLineHistory(git, {
            filePath: "menu.txt",
            range: { startLine: 2, endLine: 2 },
            ref: head,
            limit: 10,
            decode: async (bytes) => Buffer.from(bytes).toString("latin1"),
        });
        expect(parseLineRangePatch(page.patches.get(head) ?? "")).toMatchObject({
            before: ["café"],
            after: ["cafè"],
        });
        expect(page.entries[0]).toMatchObject({ hash: head, pathAtRevision: "menu.txt" });
    });

    it("treats untracked files and unborn repositories as having no history", async () => {
        await writeFile(
            path.join(root, "latin1.txt"),
            Buffer.from("caf\xe9\nr\xe9vis\xe9\n", "latin1"),
        );
        await commit("latin1");
        // An editor reading the file as Latin-1 numbers the same lines as Git.
        const latin1 = {
            encoding: "iso88591",
            decode: async (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1"),
        };
        await expect(
            resolveCommittedLineRange(
                git,
                "latin1.txt",
                { startLine: 1, endLine: 1 },
                ["café", "révisé"],
                latin1,
            ),
        ).resolves.toMatchObject({
            status: "found",
            range: { startLine: 1, endLine: 1 },
            moved: false,
            encoding: "iso88591",
        });

        await write("untracked.txt", lines(2));
        await expect(
            resolveCommittedLineRange(git, "untracked.txt", { startLine: 1, endLine: 1 }, [], utf8),
        ).resolves.toEqual({ status: "uncommitted-file" });
        await write("tracked.txt", lines(2));
        await commit("tracked");
        await write("later.txt", lines(2));
        await git.run(["add", "later.txt"]);
        await expect(
            resolveCommittedLineRange(git, "later.txt", { startLine: 1, endLine: 1 }, [], utf8),
        ).resolves.toEqual({ status: "uncommitted-file" });
        await expect(
            resolveCommittedLineRange(
                git,
                "tracked.txt",
                { startLine: 1, endLine: 2 },
                await saved("tracked.txt"),
                utf8,
            ),
        ).resolves.toMatchObject({ status: "found", moved: false });
    });
});

describe("folder history with real Git", () => {
    it("lists only commits touching the folder and its changed files per comparison", async () => {
        await write("app/a.txt", lines(2));
        await write("other/b.txt", lines(2));
        const root1 = await commit("root");
        await write("other/b.txt", lines(2, { 1: "outside" }));
        await commit("outside only");
        await rename(path.join(root, "app/a.txt"), path.join(root, "app/renamed.txt"));
        await write("app/new.txt", lines(1));
        const moved = await commit("rename inside the folder");
        const head = moved;

        const page = await getFolderHistory(git, "app", { ref: head, limit: 10 });
        expect(page.entries.map((entry) => entry.subject)).toEqual([
            "rename inside the folder",
            "root",
        ]);
        expect(page.hasMore).toBe(false);
        const limited = await getFolderHistory(git, "app", { ref: head, limit: 1 });
        expect(limited).toMatchObject({ hasMore: true, entries: [{ hash: moved }] });
        const repository = await getFolderHistory(git, "", { ref: head, limit: 10 });
        expect(repository.entries).toHaveLength(3);

        await expect(
            getFolderChanges(git, { folderPath: "app", base: root1, target: moved }),
        ).resolves.toEqual({
            files: [
                { path: "app/new.txt", previousPath: undefined, status: "added" },
                { path: "app/renamed.txt", previousPath: "app/a.txt", status: "renamed" },
            ],
            truncated: false,
        });
        await expect(getFolderChanges(git, { folderPath: "app", target: root1 })).resolves.toEqual({
            files: [{ path: "app/a.txt", previousPath: undefined, status: "added" }],
            truncated: false,
        });

        await write("app/new.txt", lines(1, { 1: "local" }));
        await expect(getFolderChanges(git, { folderPath: "app", base: moved })).resolves.toEqual({
            files: [{ path: "app/new.txt", previousPath: undefined, status: "modified" }],
            truncated: false,
        });
    });

    /**
     * Commits a glob-like folder next to `lookAlike`, a path its pattern would match as a glob,
     * then changes only the look-alike: literal folder history must list the first commit alone.
     */
    async function readGlobLikeFolder(folder: string, lookAlike: string): Promise<void> {
        await write(`${folder}/x.txt`, lines(1));
        await write(lookAlike, lines(1));
        const head = await commit("glob-like folder");
        await write(lookAlike, lines(1, { 1: "look-alike only" }));
        const second = await commit("touch the look-alike");
        const page = await getFolderHistory(git, folder, { ref: second, limit: 10 });
        expect(page.entries.map((entry) => entry.hash)).toEqual([head]);
    }

    it("leaves out the commits of a file that once stood where the folder is", async () => {
        await write("src/config", lines(1));
        const fileAdded = await commit("config is a file");
        await write("src/config", lines(1, { 1: "edited" }));
        const fileEdited = await commit("edit the file");
        await git.run(["rm", "-q", "src/config"]);
        await write("src/config/a.txt", lines(1));
        const folderAdded = await commit("config becomes a folder");
        await write("src/config/a.txt", lines(1, { 1: "edited" }));
        const head = await commit("edit inside the folder");

        const page = await getFolderHistory(git, "src/config", { ref: head, limit: 10 });
        expect(page.entries.map((entry) => entry.subject)).toEqual([
            "edit inside the folder",
            "config becomes a folder",
        ]);
        await expect(
            getFolderChanges(git, {
                folderPath: "src/config",
                base: fileEdited,
                target: folderAdded,
            }),
        ).resolves.toEqual({
            files: [{ path: "src/config/a.txt", previousPath: undefined, status: "added" }],
            truncated: false,
        });
        await expect(
            getFolderChanges(git, {
                folderPath: "src/config",
                base: fileAdded,
                target: fileEdited,
            }),
        ).resolves.toEqual({ files: [], truncated: false });
        await expect(
            getFolderChanges(git, { folderPath: "src/config", base: fileEdited }),
        ).resolves.toEqual({
            files: [{ path: "src/config/a.txt", previousPath: undefined, status: "added" }],
            truncated: false,
        });
    });

    // As a glob, `[ab]` matches the file `a`; brackets are valid names on every platform.
    it("treats a folder name literally", async () => {
        await readGlobLikeFolder("[ab]", "a");
    });

    it.skipIf(!FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS)(
        "treats wildcard characters in a folder name literally",
        async () => {
            await readGlobLikeFolder("[ab]*?", "a/y.txt");
        },
    );
});
