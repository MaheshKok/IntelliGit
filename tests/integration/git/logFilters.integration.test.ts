import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitExecutor } from "../../../src/git/executor";
import { userAuthorPatterns } from "../../../src/git/logQuery";
import { GitOps } from "../../../src/git/operations";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

// The Git log's User, Date and Paths filters against real Git: what each filter lists, how they
// combine with the branch and the message search, and that paging over them stays exact.

const DAY = 24 * 60 * 60;
/** 2026-01-01T00:00:00Z. */
const START = 1_767_225_600;

interface Seeded {
    readonly root: string;
    readonly git: GitExecutor;
    readonly ops: GitOps;
    /** Commit subject to full hash. */
    readonly hashes: Map<string, string>;
}

let repo: Seeded;
const roots: string[] = [];

async function commitAs(
    git: GitExecutor,
    root: string,
    author: { name: string; email: string },
    day: number,
    message: string,
    files: Record<string, string>,
): Promise<string> {
    for (const [file, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), content);
    }
    await git.run(["add", "-A"]);
    const when = `@${START + day * DAY} +0000`;
    await git.run(["commit", "-qm", message], {
        env: {
            GIT_AUTHOR_NAME: author.name,
            GIT_AUTHOR_EMAIL: author.email,
            GIT_AUTHOR_DATE: when,
            GIT_COMMITTER_NAME: author.name,
            GIT_COMMITTER_EMAIL: author.email,
            GIT_COMMITTER_DATE: when,
        },
    });
    return (await git.run(["rev-parse", "HEAD"])).trim();
}

const JANE = { name: "Jane Doe", email: "jane@example.test" };
const JANET = { name: "Jane Doerr", email: "janet@example.test" };
const BOB = { name: "Bob Smith", email: "bob@example.test" };

beforeAll(async () => {
    const root = await mkdtemp(path.join(tmpdir(), "intelligit-log-filters-"));
    roots.push(root);
    const git = new GitExecutor(root);
    await git.run(["init", "-q", "-b", "main"]);
    await git.run(["config", "user.name", JANE.name]);
    await git.run(["config", "user.email", JANE.email]);
    await git.run(["config", "commit.gpgsign", "false"]);
    const hashes = new Map<string, string>();
    const add = async (
        author: typeof JANE,
        day: number,
        message: string,
        files: Record<string, string>,
    ) => hashes.set(message, await commitAs(git, root, author, day, message, files));

    await add(JANE, 0, "jane: add app", { "src/app.ts": "1\n", "README.md": "readme\n" });
    await add(BOB, 1, "bob: add docs", { "docs/guide.md": "guide\n" });
    await add(JANET, 2, "janet: change app", { "src/app.ts": "2\n" });
    await add(BOB, 3, "bob: add glob-named file", { "lib/[ab].ts": "glob\n" });
    await git.run(["checkout", "-q", "-b", "topic"]);
    await add(JANE, 4, "jane: fix app on topic", { "src/app.ts": "3\n" });
    await git.run(["checkout", "-q", "main"]);
    await add(BOB, 5, "bob: change docs", { "docs/guide.md": "guide 2\n" });
    // `lib/a.ts` is what `lib/[ab].ts` would match as a glob.
    await add(JANE, 6, "jane: page 0", { "pages/0.md": "0\n", "lib/a.ts": "a\n" });
    for (let index = 1; index < 6; index += 1) {
        await add(JANE, 6 + index, `jane: page ${index}`, { [`pages/${index}.md`]: `${index}\n` });
    }
    repo = { root, git, ops: new GitOps(git), hashes };
}, 60_000);

afterAll(async () => {
    await removeScratchDirectories(...roots);
});

function subjects(commits: readonly { message: string }[]): string[] {
    return commits.map((commit) => commit.message);
}

describe("git log filters", () => {
    it("lists the commits of any named author, without case, on every branch", async () => {
        const commits = await repo.ops.getLog(500, undefined, undefined, 0, {
            query: { authors: ["BOB SMITH"] },
        });
        expect(subjects(commits)).toEqual([
            "bob: change docs",
            "bob: add glob-named file",
            "bob: add docs",
        ]);
    });

    it("reads author text literally rather than as a pattern", async () => {
        const commits = await repo.ops.getLog(500, undefined, undefined, 0, {
            query: { authors: ["B.b"] },
        });
        expect(commits).toEqual([]);
    });

    it("stands for the user by their name and email, not by a longer name that starts alike", async () => {
        const identity = await repo.ops.getUserIdentity();
        expect(identity).toEqual(JANE);
        const commits = await repo.ops.getLog(500, "refs/heads/main", undefined, 0, {
            query: userAuthorPatterns(identity!),
        });
        expect(subjects(commits)).toContain("jane: add app");
        expect(subjects(commits)).not.toContain("janet: change app");
        expect(subjects(commits).every((subject) => subject.startsWith("jane:"))).toBe(true);
    });

    it("stands for the user by the whole name, not by a longer name that ends alike", async () => {
        const root = await mkdtemp(path.join(tmpdir(), "intelligit-log-filters-me-"));
        roots.push(root);
        const git = new GitExecutor(root);
        await git.run(["init", "-q", "-b", "main"]);
        await git.run(["config", "commit.gpgsign", "false"]);
        const me = { name: "Li.Wu", email: "li@example.test" };
        await commitAs(git, root, me, 0, "mine", { "a.txt": "1\n" });
        await commitAs(git, root, { name: "Ali.Wu", email: "ali@example.test" }, 1, "longer", {
            "a.txt": "2\n",
        });
        await commitAs(git, root, { name: "LixWu", email: "lix@example.test" }, 2, "dot", {
            "a.txt": "3\n",
        });
        const ops = new GitOps(git);
        const query = userAuthorPatterns(me);
        expect(subjects(await ops.getLog(500, undefined, undefined, 0, { query }))).toEqual([
            "mine",
        ]);
        // The message search beside it is still literal text.
        expect(await ops.getLog(500, undefined, "m.ne", 0, { query })).toEqual([]);
        expect(subjects(await ops.getLog(500, undefined, "MIN", 0, { query }))).toEqual(["mine"]);
    });

    it("limits to a range of commit dates, both ends included", async () => {
        const commits = await repo.ops.getLog(500, undefined, undefined, 0, {
            query: { since: START + 1 * DAY, until: START + 3 * DAY },
        });
        expect(subjects(commits)).toEqual([
            "bob: add glob-named file",
            "janet: change app",
            "bob: add docs",
        ]);
    });

    it("reads a date bound exactly from 1970 to the year 2100", async () => {
        /** 2100-01-01T00:00:00Z, long after every seeded commit. */
        const year2100 = 4_102_444_800;
        const all = subjects(await repo.ops.getLog(500));
        const read = async (query: { since?: number; until?: number }) =>
            subjects(await repo.ops.getLog(500, undefined, undefined, 0, { query }));
        expect(await read({ since: 0 })).toEqual(all);
        expect(await read({ until: year2100 })).toEqual(all);
        expect(await read({ since: year2100 })).toEqual([]);
    });

    it("lists the commits that changed a folder or a file, with names taken literally", async () => {
        const folder = await repo.ops.getLog(500, undefined, undefined, 0, {
            query: { paths: ["docs"] },
        });
        expect(subjects(folder)).toEqual(["bob: change docs", "bob: add docs"]);

        // As a glob, `[ab]` would also match `lib/a.ts`, added by "jane: page 0".
        const literal = await repo.ops.getLog(500, undefined, undefined, 0, {
            query: { paths: ["lib/[ab].ts"] },
        });
        expect(subjects(literal)).toEqual(["bob: add glob-named file"]);
    });

    it("keeps each listed commit's real parents, even where they are not listed", async () => {
        const commits = await repo.ops.getLog(500, undefined, undefined, 0, {
            query: { paths: ["src/app.ts"] },
        });
        expect(subjects(commits)).toEqual([
            "jane: fix app on topic",
            "janet: change app",
            "jane: add app",
        ]);
        expect(commits[0]!.parentHashes).toEqual([repo.hashes.get("bob: add glob-named file")]);
        expect(commits[1]!.parentHashes).toEqual([repo.hashes.get("bob: add docs")]);
    });

    it("combines every filter with the branch and the message search", async () => {
        const commits = await repo.ops.getLog(500, "refs/heads/topic", "app", 0, {
            query: { authors: ["jane@example.test"], since: START, paths: ["src"] },
        });
        expect(subjects(commits)).toEqual(["jane: fix app on topic", "jane: add app"]);
    });

    it("pages a filtered log without repeating or skipping a commit", async () => {
        const query = { authors: [JANE.name] };
        const all = await repo.ops.getLog(500, undefined, undefined, 0, { query });
        const first = await repo.ops.getLog(3, undefined, undefined, 0, { query });
        const second = await repo.ops.getLog(3, undefined, undefined, first.length, { query });
        const third = await repo.ops.getLog(3, undefined, undefined, 6, { query });
        expect([...first, ...second, ...third].map((commit) => commit.hash)).toEqual(
            all.map((commit) => commit.hash),
        );
        expect(all.length).toBeGreaterThan(6);
    });

    it("stops a filtered read that is no longer wanted", async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(
            repo.ops.getLog(500, undefined, undefined, 0, {
                query: { paths: ["src"] },
                signal: controller.signal,
            }),
        ).rejects.toThrow();
    });

    it("applies the filters to the commits one branch has and another lacks", async () => {
        const topic = (await repo.git.run(["rev-parse", "refs/heads/topic"])).trim();
        const main = (await repo.git.run(["rev-parse", "refs/heads/main"])).trim();
        const commits = await repo.ops.getRangeLog(main, topic, {
            maxCount: 50,
            skip: 0,
            query: { authors: ["bob"], paths: ["docs"] },
        });
        expect(subjects(commits)).toEqual(["bob: change docs"]);
    });

    it("lists recent authors newest first, one entry per name", async () => {
        const authors = await repo.ops.getRecentAuthors();
        expect(authors).toEqual([JANE, BOB, JANET]);
    });
});
