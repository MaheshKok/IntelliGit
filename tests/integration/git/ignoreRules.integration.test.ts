import { mkdir, mkdtemp, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitExecutor } from "../../../src/git/executor";
import {
    MAX_IGNORED_ENTRIES,
    appendIgnorePatterns,
    gitignorePattern,
} from "../../../src/git/ignoreRules";
import { GitOps } from "../../../src/git/operations";
import { FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS } from "../../helpers/platformCapabilities";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

// Add to .gitignore and the Ignored Files listing against real Git: an escaped rule ignores
// exactly the name it was written for, a repeated add writes nothing, and the listing keeps an
// ignored folder to one row while capping long lists.

const roots: string[] = [];

afterEach(async () => {
    await removeScratchDirectories(...roots.splice(0));
});

async function repository(): Promise<{ root: string; git: GitExecutor; ops: GitOps }> {
    const root = await mkdtemp(path.join(tmpdir(), "intelligit-ignore-"));
    roots.push(root);
    const git = new GitExecutor(root);
    await git.run(["init", "-q"]);
    await git.run(["config", "user.name", "Test"]);
    await git.run(["config", "user.email", "test@example.invalid"]);
    await writeFile(path.join(root, "README.md"), "base\n");
    await git.run(["add", "README.md"]);
    await git.run(["commit", "-qm", "base"]);
    return { root, git, ops: new GitOps(git) };
}

async function touch(root: string, ...files: string[]): Promise<void> {
    for (const file of files) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), `${file}\n`);
    }
}

/** Untracked, not ignored paths (one row per file) as Git lists them. */
async function untracked(git: GitExecutor): Promise<string[]> {
    const output = await git.run(["ls-files", "-z", "--others", "--exclude-standard"]);
    return output.split("\0").filter(Boolean).sort();
}

describe("Add to .gitignore rules", () => {
    it("ignores exactly the escaped names and leaves look-alikes untracked", async () => {
        const { root, git, ops } = await repository();
        const portable = ["#hash.txt", "!bang.txt", "[draft].md"];
        // Windows cannot create these (`*`, `?` and `\` are reserved there and a trailing space is
        // dropped), so only POSIX creates them; every platform still writes their rules and proves
        // the look-alikes stay untracked.
        const reserved = ["star*.log", "what?.md", "back\\slash", "trailing  "];
        const special = FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS
            ? [...portable, ...reserved]
            : portable;
        const lookAlikes = ["starX.log", "whatX.md", "d.md", "hash.txt", "bang.txt", "trailing"];
        await touch(root, ...special, ...lookAlikes);

        const gitignore = path.join(root, ".gitignore");
        await appendIgnorePatterns(
            gitignore,
            [...portable, ...reserved].map((name) => gitignorePattern(name, false)),
        );

        expect(await untracked(git)).toEqual([".gitignore", ...lookAlikes].sort());
        expect((await ops.findIgnoredPaths([...special, ...lookAlikes])).sort()).toEqual(
            [...special].sort(),
        );
    });

    it("anchors folder rules to the ignore file's folder and matches folders only", async () => {
        const { root, git } = await repository();
        await touch(root, "out/a.js", "nested/out/b.js", "pkg/gen/c.js", "gen/d.js");
        await writeFile(path.join(root, "pkg", ".gitignore"), "# package rules\n");
        await git.run(["add", "pkg/.gitignore"]);
        await git.run(["commit", "-qm", "pkg rules"]);

        await appendIgnorePatterns(path.join(root, ".gitignore"), [gitignorePattern("out", true)]);
        await appendIgnorePatterns(path.join(root, "pkg", ".gitignore"), [
            gitignorePattern("gen", true),
        ]);

        expect(await untracked(git)).toEqual([".gitignore", "gen/d.js", "nested/out/b.js"]);
        expect(await readFile(path.join(root, "pkg", ".gitignore"), "utf8")).toBe(
            "# package rules\n/gen/\n",
        );
    });

    it("never writes a rule twice", async () => {
        const { root } = await repository();
        const gitignore = path.join(root, ".gitignore");
        await writeFile(gitignore, "/keep.txt");

        const first = await appendIgnorePatterns(gitignore, ["/keep.txt", "/new.txt"]);
        const second = await appendIgnorePatterns(gitignore, ["/new.txt", "/keep.txt"]);

        expect(first).toEqual({ added: ["/new.txt"], present: ["/keep.txt"] });
        expect(second).toEqual({ added: [], present: ["/new.txt", "/keep.txt"] });
        expect(await readFile(gitignore, "utf8")).toBe("/keep.txt\n/new.txt\n");
    });

    it("writes info/exclude where a linked worktree reads it", async () => {
        const { root, git } = await repository();
        const linked = `${root}-linked`;
        roots.push(linked);
        await git.run(["worktree", "add", "-q", "-b", "side", linked]);
        await touch(linked, "local-only.txt", "shared.txt");
        const linkedOps = new GitOps(new GitExecutor(linked));

        const exclude = await linkedOps.getInfoExcludePath(linked);
        await appendIgnorePatterns(exclude, [gitignorePattern("local-only.txt", false)]);

        expect(
            path.relative(path.join(await realpath(root), ".git"), await realpath(exclude)),
        ).toBe(path.join("info", "exclude"));
        expect(await untracked(new GitExecutor(linked))).toEqual(["shared.txt"]);
    });

    it("finds tracked content under a selected folder and ignored paths through ignored parents", async () => {
        const { root, git, ops } = await repository();
        // A leading colon would be pathspec magic; Windows cannot create the name at all.
        const colon = FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS ? [":colon"] : [];
        await touch(root, "src/kept.ts", "src/new.ts", "fresh/x.ts", "cache/y.bin", ...colon);
        await git.run(["add", "src/kept.ts"]);
        await writeFile(path.join(root, ".gitignore"), "/cache/\n/:colon\n");

        expect(await ops.findTrackedPaths(["src", "src/new.ts", "fresh", "README.md"])).toEqual([
            "src",
            "README.md",
        ]);
        expect(await ops.findIgnoredPaths(["cache", "cache/y.bin", ...colon, "fresh"])).toEqual([
            "cache",
            "cache/y.bin",
            ...colon,
        ]);
    });
});

describe("Tracked spellings of selected paths", () => {
    it("reads the index once for a selection spread over many tracked folders", async () => {
        const { root, git, ops } = await repository();
        const folders = Array.from({ length: 40 }, (_, index) => `pkg${index}`);
        await touch(root, ...folders.map((folder) => `${folder}/kept.ts`));
        await git.run(["add", "--", ...folders]);
        await touch(root, ...folders.map((folder) => `${folder}/generated.ts`));
        const runBinary = vi.spyOn(git, "runBinary");

        const aliases = await ops.findTrackedAliases(
            root,
            folders.map((folder) => `${folder}/generated.ts`),
        );

        expect(aliases.size).toBe(0);
        const listings = runBinary.mock.calls.filter(([args]) => args.includes("ls-files"));
        // One listing for the selection's own spellings (one batch), one for the whole index.
        expect(listings.length).toBeLessThanOrEqual(2);
    });
});

describe("Git's spelling of composed selections", () => {
    it.runIf(process.platform === "darwin")(
        "keeps an exact composed match ahead of one that differs only in letter case",
        async () => {
            const { root, git, ops } = await repository();
            await git.run(["config", "core.precomposeUnicode", "true"]);
            await git.run(["config", "core.ignoreCase", "true"]);
            await touch(root, "E\u0301.log");
            await git.run(["add", "--", "E\u0301.log"]);
            await git.run(["commit", "-qm", "upper"]);
            await rename(path.join(root, "E\u0301.log"), path.join(root, "e\u0301.log"));

            const spellings = await ops.composedSpellings(["E\u0301.log", "e\u0301.log"]);

            expect(spellings.get("E\u0301.log")).toBe("É.log");
            expect(spellings.get("e\u0301.log")).toBe("é.log");
        },
    );

    it("folds only ASCII letter case, as Git's icase pathspecs do", async () => {
        const { root, git, ops } = await repository();
        await git.run(["config", "core.ignoreCase", "true"]);
        await touch(root, "é.txt");

        // `É.txt` is not on disk; only `é.txt`'s own pathspec lists anything.
        const spellings = await ops.composedSpellings(["É.txt", "é.txt"]);

        expect(spellings.get("é.txt")).toBe("é.txt");
        expect(spellings.has("É.txt"), "É and é are different names to Git").toBe(false);
    });

    it("calls only an ASCII case variant of a tracked name tracked", async () => {
        const { root, git, ops } = await repository();
        await git.run(["config", "core.ignoreCase", "true"]);
        await touch(root, "é.txt");
        await git.run(["add", "--", "é.txt"]);
        await git.run(["commit", "-qm", "tracked"]);

        expect(await ops.findTrackedPaths(["É.txt", "é.txt"])).toEqual(["é.txt"]);
    });
});

describe("Ignored Files listing", () => {
    it("lists an ignored folder once, matched files one by one, and nothing tracked or untracked", async () => {
        const { root, git, ops } = await repository();
        await writeFile(path.join(root, ".gitignore"), "node_modules/\n*.log\n");
        await git.run(["add", ".gitignore"]);
        await git.run(["commit", "-qm", "rules"]);
        await touch(
            root,
            "node_modules/a/index.js",
            "node_modules/b/index.js",
            "src/app.log",
            "src/app.ts",
            "new.txt",
        );

        await expect(ops.listIgnoredFiles()).resolves.toEqual({
            entries: [
                { path: "node_modules", directory: true },
                { path: "src/app.log", directory: false },
            ],
            truncated: false,
        });
    });

    it("caps a long listing and says it did", async () => {
        const { root, ops } = await repository();
        await writeFile(path.join(root, ".gitignore"), "*.log\n");
        const names = Array.from({ length: MAX_IGNORED_ENTRIES + 5 }, (_, index) =>
            path.join("logs", `${String(index).padStart(5, "0")}.log`),
        );
        await mkdir(path.join(root, "logs"));
        await Promise.all(names.map((name) => writeFile(path.join(root, name), "")));

        const listing = await ops.listIgnoredFiles();

        expect(listing.truncated).toBe(true);
        expect(listing.entries).toHaveLength(MAX_IGNORED_ENTRIES);
    });

    it("stops when cancelled", async () => {
        const { ops } = await repository();
        const controller = new AbortController();
        controller.abort();

        await expect(ops.listIgnoredFiles(controller.signal)).rejects.toThrow();
    });
});
