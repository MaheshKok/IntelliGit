import {
    link,
    mkdir,
    mkdtemp,
    readFile,
    realpath,
    rename,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitExecutor } from "../../../src/git/executor";
import { GitOps } from "../../../src/git/operations";
import { areSameRepositoryRoot } from "../../../src/utils/repositoryRoot";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const mocks = vi.hoisted(() => {
    class FileUri {
        readonly scheme = "file";
        constructor(readonly fsPath: string) {}
        static file(fsPath: string): FileUri {
            return new FileUri(fsPath);
        }
    }
    return {
        FileUri,
        textDocuments: [] as { isDirty: boolean; uri: FileUri }[],
        showErrorMessage: vi.fn(),
        showWarningMessage: vi.fn(),
        showQuickPick: vi.fn(),
        executeCommand: vi.fn(),
        showTimedInformationMessage: vi.fn(),
    };
});

vi.mock("vscode", () => ({
    Uri: mocks.FileUri,
    window: {
        activeTextEditor: undefined,
        showErrorMessage: mocks.showErrorMessage,
        showWarningMessage: mocks.showWarningMessage,
        showQuickPick: mocks.showQuickPick,
    },
    commands: { executeCommand: mocks.executeCommand },
    workspace: {
        get textDocuments() {
            return mocks.textDocuments;
        },
    },
    l10n: {
        t: (message: string, args?: Record<string, string | number>) =>
            Object.entries(args ?? {}).reduce(
                (rendered, [key, value]) => rendered.replace(`{${key}}`, String(value)),
                message,
            ),
    },
}));
vi.mock("../../../src/services/diffService", () => ({}));
vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: async (_title: string, task: () => Promise<void>) => task(),
    showTimedInformationMessage: mocks.showTimedInformationMessage,
    showTimedWarningMessage: vi.fn(),
}));

// A file system that reports no file id answers every bigint lstat with a zero device and inode.
// The flag stays off for every other test, which keeps the real implementation.
const fsMock = vi.hoisted(() => ({ zeroFileIds: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs/promises")>();
    const lstat = (async (
        filePath: Parameters<typeof actual.lstat>[0],
        options?: Parameters<typeof actual.lstat>[1],
    ) =>
        fsMock.zeroFileIds && options?.bigint
            ? {
                  dev: 0n,
                  ino: 0n,
                  isDirectory: () => false,
                  isFile: () => true,
                  isSymbolicLink: () => false,
              }
            : actual.lstat(filePath, options)) as unknown as typeof actual.lstat;
    return { ...actual, lstat };
});

import { addToGitignoreFromContext, openIgnoredPath } from "../../../src/commands/ignoreCommands";

const directories: string[] = [];
const posix = process.platform !== "win32";

interface PickItem {
    label: string;
    description: string;
    detail: string;
}

async function repository(): Promise<string> {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "intelligit-add-to-gitignore-")));
    directories.push(root);
    const git = new GitExecutor(root);
    await git.run(["init", "-q"]);
    await git.run(["config", "user.name", "Test"]);
    await git.run(["config", "user.email", "test@example.invalid"]);
    await writeFile(path.join(root, "tracked.txt"), "tracked\n");
    await git.run(["add", "tracked.txt"]);
    await git.run(["commit", "-qm", "base"]);
    return root;
}

async function touch(root: string, ...files: string[]): Promise<void> {
    for (const file of files) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), `${file}\n`);
    }
}

function deps(root: string, known: string[] = [root]) {
    const refresh = vi.fn(async (_root: string) => undefined);
    return {
        refresh,
        value: {
            gitOps: new GitOps(new GitExecutor(root)),
            isKnownRepositoryRoot: (candidate: string) => known.includes(candidate),
            refresh,
        },
    };
}

/** Picks the QuickPick item with this label and returns every offered item. */
function pickLabel(label: string | undefined): () => PickItem[] {
    let offered: PickItem[] = [];
    mocks.showQuickPick.mockImplementationOnce(async (items: PickItem[]) => {
        offered = items;
        return items.find((item) => item.label === label);
    });
    return () => offered;
}

const read = (file: string) => readFile(file, "utf8");

beforeEach(() => {
    // Reset, not clear: a one-time answer a failed test never used must not reach the next test.
    vi.resetAllMocks();
    mocks.textDocuments = [];
});
afterEach(async () => {
    await Promise.all(
        directories.splice(0).map((directory) => removeScratchDirectories(directory)),
    );
});

describe("Add to .gitignore", () => {
    it("offers the root .gitignore and info/exclude, then appends an anchored rule and refreshes", async () => {
        const root = await repository();
        await touch(root, "notes/todo.txt");
        const { refresh, value } = deps(root);
        const offered = pickLabel(".gitignore");

        await addToGitignoreFromContext(
            new mocks.FileUri(path.join(root, "notes/todo.txt")),
            value,
        );

        expect(offered().map((item) => [item.label, item.detail])).toEqual([
            [".gitignore", "/notes/todo.txt"],
            [".git/info/exclude", "/notes/todo.txt"],
        ]);
        expect(await read(path.join(root, ".gitignore"))).toBe("/notes/todo.txt\n");
        expect(mocks.showTimedInformationMessage).toHaveBeenCalledWith(
            "Added /notes/todo.txt to .gitignore.",
        );
        // The root comes from `git rev-parse --show-toplevel`, which spells it with `/` on Windows.
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(areSameRepositoryRoot(refresh.mock.calls[0]?.[0] ?? "", root)).toBe(true);
        expect(mocks.showErrorMessage).not.toHaveBeenCalled();
    });

    it("offers an existing .gitignore in the file's folder with a rule relative to it", async () => {
        const root = await repository();
        await touch(root, "pkg/gen/out.js", "pkg/.gitignore");
        await writeFile(path.join(root, "pkg/.gitignore"), "# pkg");
        const { value } = deps(root);
        const offered = pickLabel("pkg/.gitignore");

        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "pkg/gen")), value);

        expect(offered().map((item) => [item.label, item.detail])).toEqual([
            [".gitignore", "/pkg/gen/"],
            ["pkg/.gitignore", "/gen/"],
            [".git/info/exclude", "/pkg/gen/"],
        ]);
        expect(await read(path.join(root, "pkg/.gitignore"))).toBe("# pkg\n/gen/\n");
        expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
    });

    it("writes .git/info/exclude without touching the shared .gitignore", async () => {
        const root = await repository();
        await touch(root, "scratch.txt");
        const { value } = deps(root);
        pickLabel(".git/info/exclude");

        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "scratch.txt")), value);

        expect(await read(path.join(root, ".git/info/exclude"))).toMatch(/\n?\/scratch\.txt\n$/);
        expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
    });

    it("explains that a rule won't untrack a tracked file and writes only on Add Anyway", async () => {
        const root = await repository();
        const { value } = deps(root);
        const target = new mocks.FileUri(path.join(root, "tracked.txt"));

        mocks.showWarningMessage.mockResolvedValueOnce(undefined);
        await addToGitignoreFromContext(target, value);
        expect(mocks.showWarningMessage).toHaveBeenCalledWith(
            "tracked.txt is tracked by Git, and an ignore rule won't untrack it.",
            expect.objectContaining({
                modal: true,
                detail: expect.stringContaining("git rm --cached"),
            }),
            "Add Anyway",
        );
        expect(mocks.showQuickPick).not.toHaveBeenCalled();
        expect(existsSync(path.join(root, ".gitignore"))).toBe(false);

        mocks.showWarningMessage.mockResolvedValueOnce("Add Anyway");
        pickLabel(".gitignore");
        await addToGitignoreFromContext(target, value);
        expect(await read(path.join(root, ".gitignore"))).toBe("/tracked.txt\n");
        // Nothing was removed from the index.
        expect(await new GitExecutor(root).run(["ls-files", "tracked.txt"])).toBe("tracked.txt\n");
    });

    // Only macOS Git composes the names it reads from disk; elsewhere it matches the bytes as stored.
    it.runIf(process.platform === "darwin")(
        "writes a decomposed name from the Explorer the way Git spells it, so the rule takes effect",
        async () => {
            const root = await repository();
            const decomposed = "cafe\u0301.txt";
            const composed = "caf\u00e9.txt";
            await touch(root, decomposed);
            const { value } = deps(root);
            pickLabel(".gitignore");

            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, decomposed)), value);

            expect(await read(path.join(root, ".gitignore"))).toBe(`/${composed}\n`);
            const status = await new GitExecutor(root).run(["status", "--porcelain=v1", "-z"]);
            expect(status.split("\0")).not.toContain(`?? ${composed}`);
            expect(mocks.showWarningMessage).not.toHaveBeenCalled();
        },
    );

    it.runIf(process.platform === "darwin")(
        "keeps a decomposed name as stored when core.precomposeUnicode is off",
        async () => {
            const root = await repository();
            await new GitExecutor(root).run(["config", "core.precomposeUnicode", "false"]);
            const decomposed = "cafe\u0301.txt";
            await touch(root, decomposed);
            const { value } = deps(root);
            pickLabel(".gitignore");

            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, decomposed)), value);

            expect(await read(path.join(root, ".gitignore"))).toBe(`/${decomposed}\n`);
            const status = await new GitExecutor(root).run(["status", "--porcelain=v1", "-z"]);
            expect(status.split("\0")).not.toContain(`?? ${decomposed}`);
        },
    );

    it.runIf(process.platform === "darwin").each([
        { precompose: "false", stored: "cafe\u0301.md", opened: "café.md", git: "cafe\u0301.md" },
        { precompose: "false", stored: "cafe\u0301.md", opened: "Café.md", git: "cafe\u0301.md" },
        { precompose: "false", stored: "cafe\u0301.md", opened: "CAFÉ.md", git: "cafe\u0301.md" },
        { precompose: "false", stored: "e\u0301.log", opened: "É.LOG", git: "e\u0301.log" },
        { precompose: "true", stored: "é.log", opened: "É.LOG", git: "é.log" },
        { precompose: "false", stored: "ς.md", opened: "Σ.md", git: "ς.md" },
        // Git composes decomposed letters only; NFC would also swap U+FA10 and U+212B for look-alikes.
        {
            precompose: "true",
            stored: "\ufa10\u672c.pdf",
            opened: "\ufa10\u672c.pdf",
            git: "\ufa10\u672c.pdf",
        },
        { precompose: "true", stored: "10\u212b.csv", opened: "10\u212b.csv", git: "10\u212b.csv" },
        {
            precompose: "true",
            stored: "\u0410\u0306.txt",
            opened: "\u0410\u0306.txt",
            git: "\u04d0.txt",
        },
    ])(
        "writes $git, the name Git reads for $stored on disk, when $opened opens it and core.precomposeUnicode is $precompose",
        async ({ precompose, stored, opened, git }) => {
            const root = await repository();
            await new GitExecutor(root).run(["config", "core.precomposeUnicode", precompose]);
            await touch(root, stored);
            const { value } = deps(root);
            pickLabel(".gitignore");

            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, opened)), value);

            expect(await read(path.join(root, ".gitignore"))).toBe(`/${git}\n`);
            const status = await new GitExecutor(root).run(["status", "--porcelain=v1", "-z"]);
            expect(status.split("\0")).not.toContain(`?? ${git}`);
        },
    );

    // A case-insensitive volume opens a file under any letter case of its stored name, but Git
    // matches ignore rules against the stored name and folds ASCII case only while
    // core.ignoreCase is on, so a rule written for the spelling an editor hands over misses the
    // file and the final check cannot see it.
    it.runIf(process.platform === "win32")(
        "writes the stored spelling when the editor opens a non-ASCII case alias of the file",
        async () => {
            const root = await repository();
            await touch(root, "é.log");
            const { value } = deps(root);
            pickLabel(".gitignore");

            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "É.LOG")), value);

            expect(await read(path.join(root, ".gitignore"))).toBe("/é.log\n");
            const status = await new GitExecutor(root).run(["status", "--porcelain=v1", "-z"]);
            expect(status.split("\0")).not.toContain("?? é.log");
            expect(mocks.showWarningMessage).not.toHaveBeenCalled();
        },
    );

    it.runIf(process.platform === "win32")(
        "writes the stored spelling for an ASCII case alias when core.ignoreCase is off",
        async () => {
            const root = await repository();
            const git = new GitExecutor(root);
            await git.run(["config", "core.ignoreCase", "false"]);
            await touch(root, "Kept.LOG");
            const { value } = deps(root);
            pickLabel(".gitignore");

            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "kept.log")), value);

            expect(await read(path.join(root, ".gitignore"))).toBe("/Kept.LOG\n");
            const status = await git.run(["status", "--porcelain=v1", "-z"]);
            expect(status.split("\0")).not.toContain("?? Kept.LOG");
            expect(mocks.showWarningMessage).not.toHaveBeenCalled();
        },
    );

    it.runIf(process.platform === "darwin" || process.platform === "win32")(
        "keeps the name given when the file system reports no device or inode id",
        async () => {
            const root = await repository();
            await touch(root, "é.log");
            const { value } = deps(root);
            pickLabel(".gitignore");
            fsMock.zeroFileIds = true;
            try {
                await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "É.LOG")), value);
            } finally {
                fsMock.zeroFileIds = false;
            }

            // With no reliable id no listed name can be proved to be the same entry, so the
            // editor's spelling is written as given instead of a look-alike from the listing.
            expect(await read(path.join(root, ".gitignore"))).toBe("/É.LOG\n");
        },
    );

    // The Windows cases above need a Windows runner. A macOS volume is case-insensitive too, so
    // reporting win32 here runs the same lookup on every developer's machine.
    it.runIf(process.platform === "darwin")(
        "looks up the stored spelling of a case alias when the platform is Windows",
        async () => {
            const root = await repository();
            await touch(root, "é.log");
            const { value } = deps(root);
            pickLabel(".gitignore");
            const platform = process.platform;
            Object.defineProperty(process, "platform", { value: "win32", configurable: true });
            try {
                await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "É.LOG")), value);
            } finally {
                Object.defineProperty(process, "platform", { value: platform, configurable: true });
            }

            expect(await read(path.join(root, ".gitignore"))).toBe("/é.log\n");
        },
    );

    it.runIf(process.platform === "win32")(
        "warns when an overriding rule keeps the stored spelling un-ignored",
        async () => {
            const root = await repository();
            await touch(root, "pkg/é.log");
            await writeFile(path.join(root, "pkg/.gitignore"), "!é.log\n");
            const { value } = deps(root);
            pickLabel(".gitignore");

            await addToGitignoreFromContext(
                new mocks.FileUri(path.join(root, "pkg", "É.LOG")),
                value,
            );

            expect(await read(path.join(root, ".gitignore"))).toBe("/pkg/é.log\n");
            expect(mocks.showWarningMessage).toHaveBeenCalledWith(
                "pkg/é.log is still not ignored: another ignore rule, such as a ! line in a deeper .gitignore, overrides the new one.",
            );
        },
    );

    it.runIf(process.platform === "darwin")(
        "writes the composed name Git reads for a decomposed folder that holds files",
        async () => {
            const root = await repository();
            await touch(root, "cafe\u0301/sub/notes.txt");
            const { value } = deps(root);
            pickLabel(".gitignore");

            await addToGitignoreFromContext(
                new mocks.FileUri(path.join(root, "cafe\u0301")),
                value,
            );

            expect(await read(path.join(root, ".gitignore"))).toBe("/café/\n");
            const status = await new GitExecutor(root).run(["status", "--porcelain=v1", "-z"]);
            expect(status.split("\0")).toEqual(["?? .gitignore", ""]);
        },
    );

    it.runIf(process.platform === "darwin")(
        "ignores what later lands in a decomposed folder that was empty when it was added",
        async () => {
            const root = await repository();
            await mkdir(path.join(root, "cafe\u0301"));
            const { value } = deps(root);
            pickLabel(".gitignore");

            await addToGitignoreFromContext(
                new mocks.FileUri(path.join(root, "cafe\u0301")),
                value,
            );
            await touch(root, "cafe\u0301/later.txt");

            const status = await new GitExecutor(root).run(["status", "--porcelain=v1", "-z"]);
            expect(status.split("\0")).toEqual(["?? .gitignore", ""]);
        },
    );

    it.runIf(process.platform === "darwin")(
        "ignores what later lands in a tracked decomposed folder renamed only in letter case",
        async () => {
            const root = await repository();
            const git = new GitExecutor(root);
            await touch(root, "cafe\u0301/kept.txt");
            await git.run(["add", "--", "cafe\u0301"]);
            await git.run(["commit", "-qm", "folder"]);
            await rename(path.join(root, "cafe\u0301"), path.join(root, "Cafe\u0301"));
            const { value } = deps(root);
            mocks.showWarningMessage.mockResolvedValueOnce("Add Anyway");
            pickLabel(".gitignore");

            await addToGitignoreFromContext(
                new mocks.FileUri(path.join(root, "Cafe\u0301")),
                value,
            );
            await touch(root, "Cafe\u0301/later.txt");

            const status = await git.run(["status", "--porcelain=v1", "-z", "-uall"]);
            expect(status.split("\0").filter((entry) => entry.startsWith("??"))).toEqual([
                "?? .gitignore",
            ]);
        },
    );

    it.runIf(process.platform === "darwin")(
        "asks Git once for the spelling of many decomposed selections",
        async () => {
            const root = await repository();
            const files = Array.from(
                { length: 30 },
                (_, index) => `re\u0301sume\u0301/${index}.txt`,
            );
            await touch(root, ...files);
            const { value } = deps(root);
            const runBinary = vi.spyOn(GitExecutor.prototype, "runBinary");
            pickLabel(".gitignore");

            await addToGitignoreFromContext({ repositoryRoot: root, filePaths: files }, value);

            const listings = runBinary.mock.calls.filter(([args]) => args.includes("--directory"));
            expect(listings).toHaveLength(1);
            expect((await read(path.join(root, ".gitignore"))).split("\n")[0]).toBe(
                "/résumé/0.txt",
            );
        },
    );

    // Windows file names can't hold `*`.
    it.runIf(posix)(
        "does not report a literal glob name as overridden when a tracked name matches the glob",
        async () => {
            const root = await repository();
            await touch(root, "abc", "a*");
            await new GitExecutor(root).run(["add", "abc"]);
            const { value } = deps(root);
            pickLabel(".gitignore");

            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "a*")), value);

            expect(await read(path.join(root, ".gitignore"))).toBe("/a\\*\n");
            const status = await new GitExecutor(root).run(["status", "--porcelain=v1", "-z"]);
            expect(status.split("\0")).not.toContain("?? a*");
            expect(mocks.showWarningMessage).not.toHaveBeenCalled();
        },
    );

    it("warns that a tracked file an existing rule matches stays tracked, not that it is ignored", async () => {
        const root = await repository();
        await touch(root, "kept.log");
        await new GitExecutor(root).run(["add", "kept.log"]);
        await writeFile(path.join(root, ".gitignore"), "*.log\n");
        const { value } = deps(root);
        mocks.showWarningMessage.mockResolvedValueOnce(undefined);

        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "kept.log")), value);

        expect(mocks.showWarningMessage.mock.calls[0]?.[0]).toBe(
            "kept.log is tracked by Git, and an ignore rule won't untrack it.",
        );
        expect(mocks.showTimedInformationMessage).not.toHaveBeenCalled();
    });

    // macOS volumes are case-insensitive by default, and `git init` there sets core.ignorecase.
    it.runIf(process.platform === "darwin")(
        "treats a tracked file renamed only in letter case as tracked, not as already ignored",
        async () => {
            const root = await repository();
            await touch(root, "Kept.LOG");
            await new GitExecutor(root).run(["add", "Kept.LOG"]);
            await writeFile(path.join(root, ".gitignore"), "*.log\n");
            await rename(path.join(root, "Kept.LOG"), path.join(root, "renaming"));
            await rename(path.join(root, "renaming"), path.join(root, "kept.log"));
            const { value } = deps(root);
            mocks.showWarningMessage.mockResolvedValueOnce(undefined);

            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "kept.log")), value);

            expect(mocks.showWarningMessage.mock.calls[0]?.[0]).toBe(
                "kept.log is tracked by Git, and an ignore rule won't untrack it.",
            );
            expect(mocks.showTimedInformationMessage).not.toHaveBeenCalled();
        },
    );

    // Git's case folding covers ASCII letters only; the volume folds É to é as well.
    it.runIf(process.platform === "darwin")(
        "warns that a file renamed only in the case of a non-English letter stays tracked under its old name",
        async () => {
            const root = await repository();
            const git = new GitExecutor(root);
            await touch(root, "É.LOG");
            await git.run(["add", "É.LOG"]);
            await git.run(["commit", "-qm", "accented"]);
            await rename(path.join(root, "É.LOG"), path.join(root, "renaming"));
            await rename(path.join(root, "renaming"), path.join(root, "é.log"));
            const { value } = deps(root);
            mocks.showWarningMessage.mockResolvedValueOnce(undefined);

            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "é.log")), value);

            expect(mocks.showWarningMessage.mock.calls[0]?.[0]).toBe(
                "É.LOG is tracked by Git, and an ignore rule won't untrack it.",
            );
            expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
            await writeFile(path.join(root, "é.log"), "changed\n");
            const status = await git.run(["status", "--porcelain=v1", "-z"]);
            expect(status.split("\0")).toContain(" M É.LOG");
        },
    );

    it.runIf(process.platform === "darwin")(
        "does not call a non-English case rename already ignored when a rule matches the new name",
        async () => {
            const root = await repository();
            const git = new GitExecutor(root);
            await touch(root, "É.LOG");
            await git.run(["add", "É.LOG"]);
            await writeFile(path.join(root, ".gitignore"), "*.log\n");
            await rename(path.join(root, "É.LOG"), path.join(root, "renaming"));
            await rename(path.join(root, "renaming"), path.join(root, "é.log"));
            const { value } = deps(root);
            mocks.showWarningMessage.mockResolvedValueOnce(undefined);

            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "é.log")), value);

            expect(mocks.showWarningMessage.mock.calls[0]?.[0]).toBe(
                "É.LOG is tracked by Git, and an ignore rule won't untrack it.",
            );
            expect(mocks.showTimedInformationMessage).not.toHaveBeenCalled();
        },
    );

    // Each case reaches the same file through a spelling Git does not match to the index name.
    it.runIf(process.platform === "darwin").each([
        { name: "final sigma", tracked: "Σ.md", renamed: "ς.md", config: [] },
        {
            name: "a plain-letter spelling",
            tracked: "Straße.txt",
            renamed: "Strasse.txt",
            config: [],
        },
        {
            name: "an ASCII case change with core.ignoreCase off",
            tracked: "Kept.LOG",
            renamed: "kept.log",
            config: [["core.ignoreCase", "false"]],
        },
        {
            name: "core.ignoreCase off",
            tracked: "É.LOG",
            renamed: "é.log",
            config: [["core.ignoreCase", "false"]],
        },
        {
            name: "a decomposed name with core.precomposeUnicode off",
            tracked: "É.LOG",
            renamed: "e\u0301.log",
            config: [["core.precomposeUnicode", "false"]],
        },
    ])(
        "warns that a file renamed to another spelling of the same name stays tracked: $name",
        async ({ tracked, renamed, config }) => {
            const root = await repository();
            const git = new GitExecutor(root);
            for (const [key, setting] of config) await git.run(["config", key!, setting!]);
            await touch(root, tracked);
            await git.run(["add", tracked]);
            await rename(path.join(root, tracked), path.join(root, "renaming"));
            await rename(path.join(root, "renaming"), path.join(root, renamed));
            const { value } = deps(root);
            mocks.showWarningMessage.mockResolvedValueOnce(undefined);

            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, renamed)), value);

            expect(mocks.showWarningMessage.mock.calls[0]?.[0]).toBe(
                `${tracked} is tracked by Git, and an ignore rule won't untrack it.`,
            );
            expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
        },
    );

    it.runIf(process.platform === "darwin")(
        "warns that a folder renamed only in the case of a non-English letter still holds tracked files",
        async () => {
            const root = await repository();
            const git = new GitExecutor(root);
            await touch(root, "Été/notes.txt");
            await git.run(["add", "Été/notes.txt"]);
            await rename(path.join(root, "Été"), path.join(root, "renaming"));
            await rename(path.join(root, "renaming"), path.join(root, "été"));
            const { value } = deps(root);
            mocks.showWarningMessage.mockResolvedValueOnce(undefined);

            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "été")), value);

            expect(mocks.showWarningMessage.mock.calls[0]?.[0]).toBe(
                "Été contains files tracked by Git, and an ignore rule won't untrack them.",
            );
            expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
        },
    );

    it.runIf(process.platform === "darwin")(
        "warns that a file inside a folder renamed only in letter case stays tracked under the old path",
        async () => {
            const root = await repository();
            const git = new GitExecutor(root);
            await touch(root, "Été/notes.txt");
            await git.run(["add", "Été/notes.txt"]);
            await rename(path.join(root, "Été"), path.join(root, "renaming"));
            await rename(path.join(root, "renaming"), path.join(root, "été"));
            const { value } = deps(root);
            mocks.showWarningMessage.mockResolvedValueOnce(undefined);

            await addToGitignoreFromContext(
                new mocks.FileUri(path.join(root, "été", "notes.txt")),
                value,
            );

            expect(mocks.showWarningMessage.mock.calls[0]?.[0]).toBe(
                "Été/notes.txt is tracked by Git, and an ignore rule won't untrack it.",
            );
            expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
        },
    );

    // Both directions, so the old spelling sorts before and after the new one in the index.
    it.runIf(process.platform === "darwin").each([
        { old: "Été", renamed: "été" },
        { old: "été", renamed: "Été" },
    ])(
        "follows every tracked spelling of a folder renamed from $old to $renamed, also after a file is staged under the new one",
        async ({ old, renamed }) => {
            const root = await repository();
            const git = new GitExecutor(root);
            await touch(root, `${old}/notes.txt`);
            await git.run(["add", `${old}/notes.txt`]);
            await rename(path.join(root, old), path.join(root, "renaming"));
            await rename(path.join(root, "renaming"), path.join(root, renamed));
            await touch(root, `${renamed}/new.txt`);
            await git.run(["add", `${renamed}/new.txt`]);
            const { value } = deps(root);
            mocks.showWarningMessage.mockResolvedValueOnce(undefined);

            await addToGitignoreFromContext(
                new mocks.FileUri(path.join(root, renamed, "notes.txt")),
                value,
            );

            expect(mocks.showWarningMessage.mock.calls[0]?.[0]).toBe(
                `${old}/notes.txt is tracked by Git, and an ignore rule won't untrack it.`,
            );
            expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
        },
    );

    it.runIf(process.platform === "darwin")(
        "finds the old spelling of a renamed file among many tracked names in its folder",
        async () => {
            const root = await repository();
            const git = new GitExecutor(root);
            const many = Array.from(
                { length: 400 },
                (_, index) => `a${"x".repeat(170)}${index}.log`,
            );
            await touch(root, ...many, "É.LOG");
            await git.run(["add", "--", ...many, "É.LOG"]);
            await writeFile(path.join(root, ".gitignore"), "*.log\n");
            await rename(path.join(root, "É.LOG"), path.join(root, "renaming"));
            await rename(path.join(root, "renaming"), path.join(root, "é.log"));
            const { value } = deps(root);
            mocks.showWarningMessage.mockResolvedValueOnce(undefined);

            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "é.log")), value);

            expect(mocks.showWarningMessage.mock.calls[0]?.[0]).toBe(
                "É.LOG is tracked by Git, and an ignore rule won't untrack it.",
            );
        },
    );

    it.runIf(process.platform === "darwin")(
        "asks again when the old spelling of a renamed file is staged again while the picker is open",
        async () => {
            const root = await repository();
            const git = new GitExecutor(root);
            await touch(root, "É.LOG");
            await git.run(["add", "É.LOG"]);
            await git.run(["commit", "-qm", "accented"]);
            await rename(path.join(root, "É.LOG"), path.join(root, "renaming"));
            await rename(path.join(root, "renaming"), path.join(root, "é.log"));
            await git.run(["rm", "--cached", "-q", "É.LOG"]);
            const { value } = deps(root);
            mocks.showQuickPick.mockImplementationOnce(async (items: PickItem[]) => {
                await git.run(["restore", "--staged", "É.LOG"]);
                return items.find((item) => item.label === ".gitignore");
            });
            mocks.showWarningMessage.mockResolvedValueOnce(undefined);

            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "é.log")), value);

            expect(mocks.showWarningMessage.mock.calls[0]?.[0]).toBe(
                "É.LOG is tracked by Git, and an ignore rule won't untrack it.",
            );
            expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
        },
    );

    // Only Linux can hold a composed and a decomposed name side by side.
    it.runIf(process.platform === "linux")(
        "does not swap in another file whose name differs only in Unicode form",
        async () => {
            const root = await repository();
            await touch(root, "cafe\u0301.md");
            const { value } = deps(root);

            await addToGitignoreFromContext({ repositoryRoot: root, filePath: "café.md" }, value);

            expect(mocks.showErrorMessage).toHaveBeenCalledWith(
                "Add to .gitignore failed: café.md no longer exists.",
            );
            expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
        },
    );

    it.runIf(process.platform === "linux")(
        "does not call a composed name tracked because a decomposed one beside it is",
        async () => {
            const root = await repository();
            const git = new GitExecutor(root);
            await touch(root, "cafe\u0301.md");
            await git.run(["add", "--", "cafe\u0301.md"]);
            await touch(root, "café.md");
            const { value } = deps(root);
            pickLabel(".gitignore");

            await addToGitignoreFromContext({ repositoryRoot: root, filePath: "café.md" }, value);

            expect(mocks.showWarningMessage).not.toHaveBeenCalled();
            expect(await read(path.join(root, ".gitignore"))).toBe("/café.md\n");
        },
    );

    it("asks again when a selected file is staged while the destination picker is open", async () => {
        const root = await repository();
        await touch(root, "draft.txt");
        const { value } = deps(root);
        mocks.showQuickPick.mockImplementationOnce(async (items: PickItem[]) => {
            await new GitExecutor(root).run(["add", "draft.txt"]);
            return items.find((item) => item.label === ".gitignore");
        });
        mocks.showWarningMessage.mockResolvedValueOnce(undefined);

        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "draft.txt")), value);

        expect(mocks.showWarningMessage.mock.calls[0]?.[0]).toBe(
            "draft.txt is tracked by Git, and an ignore rule won't untrack it.",
        );
        expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
    });

    it("asks about a file staged while the tracked-file question is open, and only once about each", async () => {
        const root = await repository();
        await touch(root, "a.txt", "b.txt");
        const git = new GitExecutor(root);
        const { value } = deps(root);
        mocks.showQuickPick.mockImplementationOnce(async (items: PickItem[]) => {
            await git.run(["add", "a.txt"]);
            return items.find((item) => item.label === ".gitignore");
        });
        mocks.showWarningMessage
            .mockImplementationOnce(async () => {
                await git.run(["add", "b.txt"]);
                return "Add Anyway";
            })
            .mockResolvedValueOnce(undefined);

        await addToGitignoreFromContext(
            { repositoryRoot: root, filePaths: ["a.txt", "b.txt"] },
            value,
        );

        expect(mocks.showWarningMessage.mock.calls.map(([message]) => message)).toEqual([
            "a.txt is tracked by Git, and an ignore rule won't untrack it.",
            "b.txt is tracked by Git, and an ignore rule won't untrack it.",
        ]);
        expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
    });

    it.runIf(process.platform === "darwin")(
        "warns that a decomposed name tracked as is stays tracked when it opens composed",
        async () => {
            const root = await repository();
            const git = new GitExecutor(root);
            const decomposed = "cafe\u0301.md";
            // A clone keeps the decomposed name a commit from elsewhere recorded.
            await git.run(["config", "core.precomposeUnicode", "false"]);
            await touch(root, decomposed);
            await git.run(["add", "--", decomposed]);
            await git.run(["commit", "-qm", "decomposed"]);
            await git.run(["config", "core.precomposeUnicode", "true"]);
            const { value } = deps(root);
            mocks.showWarningMessage.mockResolvedValueOnce(undefined);

            await addToGitignoreFromContext(
                new mocks.FileUri(path.join(root, decomposed.normalize("NFC"))),
                value,
            );

            expect(mocks.showWarningMessage.mock.calls[0]?.[0]).toBe(
                `${decomposed} is tracked by Git, and an ignore rule won't untrack it.`,
            );
            expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
        },
    );

    it.runIf(process.platform === "darwin").each([
        // Both names reach one file, so neither is the one meant; the name given stands.
        {
            kind: "a Changes row",
            tracked: "STRASSE.txt",
            renamed: "straße.txt",
            written: "STRASSE.txt",
        },
        {
            kind: "an editor",
            tracked: "STRASSE.txt",
            renamed: "straße.txt",
            written: "STRASSE.txt",
        },
        { kind: "a Changes row", tracked: "Σ.md", renamed: "ς.md", written: "Σ.md" },
        // A look-alike on the same file is still the name meant.
        { kind: "a Changes row", tracked: "Kept.LOG", renamed: "kept.log", written: "kept.log" },
    ])(
        "writes $written for $tracked from $kind when its renamed file $renamed has a hard link beside it",
        async ({ kind, tracked, renamed, written }) => {
            const root = await repository();
            const git = new GitExecutor(root);
            await touch(root, tracked);
            await git.run(["add", "--", tracked]);
            await git.run(["commit", "-qm", "tracked"]);
            await rename(path.join(root, tracked), path.join(root, renamed));
            await writeFile(path.join(root, renamed), "changed\n");
            await link(path.join(root, renamed), path.join(root, "backup.txt"));
            const { value } = deps(root);
            mocks.showWarningMessage.mockResolvedValueOnce("Add Anyway");
            pickLabel(".gitignore");

            await addToGitignoreFromContext(
                kind === "an editor"
                    ? new mocks.FileUri(path.join(root, tracked))
                    : { repositoryRoot: root, filePath: tracked },
                value,
            );

            expect(await read(path.join(root, ".gitignore"))).toBe(`/${written}\n`);
        },
    );

    it.runIf(posix)("does not call a new hard link to a tracked file tracked", async () => {
        const root = await repository();
        await link(path.join(root, "tracked.txt"), path.join(root, "copy.txt"));
        const { value } = deps(root);
        pickLabel(".gitignore");

        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "copy.txt")), value);

        expect(mocks.showWarningMessage).not.toHaveBeenCalled();
        expect(await read(path.join(root, ".gitignore"))).toBe("/copy.txt\n");
    });

    it("says when a rule still leaves a folder holding tracked files un-ignored", async () => {
        const root = await repository();
        await touch(root, "lib/kept.ts", "lib/new.ts");
        await new GitExecutor(root).run(["add", "lib/kept.ts"]);
        // A working-tree .gitignore outranks info/exclude.
        await writeFile(path.join(root, ".gitignore"), "!/lib/\n");
        const { value } = deps(root);
        mocks.showWarningMessage.mockResolvedValueOnce("Add Anyway");
        pickLabel(".git/info/exclude");

        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "lib")), value);

        expect(await read(path.join(root, ".git/info/exclude"))).toMatch(/\n?\/lib\/\n$/);
        expect(mocks.showWarningMessage.mock.calls[1]?.[0]).toBe(
            "lib is still not ignored: another ignore rule, such as a ! line in a deeper .gitignore, overrides the new one.",
        );
    });

    it("writes the rule to the chosen file when only another file holds the deciding rule", async () => {
        const root = await repository();
        await touch(root, "config.local");
        await new GitExecutor(root).run(["add", "config.local"]);
        await writeFile(path.join(root, ".git/info/exclude"), "/config.local\n");
        const { value } = deps(root);
        mocks.showWarningMessage.mockResolvedValueOnce("Add Anyway");
        pickLabel(".gitignore");

        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "config.local")), value);

        expect(await read(path.join(root, ".gitignore"))).toBe("/config.local\n");
    });

    it("adds a rule again when a later negation re-includes the path", async () => {
        const root = await repository();
        await touch(root, "config.local");
        await new GitExecutor(root).run(["add", "config.local"]);
        await writeFile(path.join(root, ".gitignore"), "/config.local\n!config.local\n");
        const { value } = deps(root);
        mocks.showWarningMessage.mockResolvedValueOnce("Add Anyway");
        pickLabel(".gitignore");

        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "config.local")), value);

        expect(await read(path.join(root, ".gitignore"))).toBe(
            "/config.local\n!config.local\n/config.local\n",
        );
    });

    it("does not call a working rule overridden for a folder holding tracked files", async () => {
        const root = await repository();
        await touch(root, "lib/kept.ts", "lib/new.ts");
        await new GitExecutor(root).run(["add", "lib/kept.ts"]);
        const { value } = deps(root);
        mocks.showWarningMessage.mockResolvedValueOnce("Add Anyway");
        pickLabel(".git/info/exclude");

        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "lib")), value);

        expect(await read(path.join(root, ".git/info/exclude"))).toMatch(/\n?\/lib\/\n$/);
        // Only the tracked-files notice; no claim that the new rule is overridden.
        expect(mocks.showWarningMessage).toHaveBeenCalledTimes(1);
    });

    it("ignores an untracked embedded repository, which Changes lists with a trailing slash", async () => {
        const root = await repository();
        await touch(root, "embedded/file.txt");
        await new GitExecutor(path.join(root, "embedded")).run(["init", "-q"]);
        const { value } = deps(root);
        pickLabel(".gitignore");

        await addToGitignoreFromContext({ repositoryRoot: root, filePath: "embedded/" }, value);

        expect(mocks.showErrorMessage).not.toHaveBeenCalled();
        expect(await read(path.join(root, ".gitignore"))).toBe("/embedded/\n");
    });

    it("says a folder holding tracked files keeps them tracked", async () => {
        const root = await repository();
        await touch(root, "lib/kept.ts", "lib/new.ts");
        await new GitExecutor(root).run(["add", "lib/kept.ts"]);
        const { value } = deps(root);
        mocks.showWarningMessage.mockResolvedValueOnce(undefined);

        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "lib")), value);

        expect(mocks.showWarningMessage.mock.calls[0]?.[0]).toBe(
            "lib contains files tracked by Git, and an ignore rule won't untrack them.",
        );
    });

    it("skips a path an existing rule already ignores", async () => {
        const root = await repository();
        await touch(root, "build/out.o");
        await writeFile(path.join(root, ".gitignore"), "build/\n");
        const { refresh, value } = deps(root);

        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "build/out.o")), value);

        expect(mocks.showTimedInformationMessage).toHaveBeenCalledWith(
            "build/out.o is already ignored.",
        );
        expect(mocks.showQuickPick).not.toHaveBeenCalled();
        expect(await read(path.join(root, ".gitignore"))).toBe("build/\n");
        expect(refresh).not.toHaveBeenCalled();
    });

    it("accepts a Changes row selection for a known repository and never duplicates a rule", async () => {
        const root = await repository();
        await touch(root, "a.tmp", "b.tmp");
        await writeFile(path.join(root, ".gitignore"), "/a.tmp\n");
        const { value } = deps(root);
        pickLabel(".gitignore");

        await addToGitignoreFromContext(
            {
                webviewSection: "file",
                repositoryRoot: root,
                filePath: "a.tmp",
                filePaths: ["a.tmp", "b.tmp"],
            },
            value,
        );

        // a.tmp is already ignored by its rule, so only b.tmp is offered and written.
        expect(await read(path.join(root, ".gitignore"))).toBe("/a.tmp\n/b.tmp\n");
    });

    it("accepts an unversioned folder row", async () => {
        const root = await repository();
        await touch(root, "drafts/one.md");
        const { value } = deps(root);
        pickLabel(".gitignore");

        await addToGitignoreFromContext(
            { webviewSection: "unversionedFolder", repositoryRoot: root, folderPath: "drafts" },
            value,
        );

        expect(await read(path.join(root, ".gitignore"))).toBe("/drafts/\n");
    });

    it("rejects rows from an unknown repository and paths that leave it", async () => {
        const root = await repository();
        await touch(root, "x.txt");
        const { value } = deps(root, []);

        await addToGitignoreFromContext({ repositoryRoot: root, filePath: "x.txt" }, value);
        await addToGitignoreFromContext(
            { repositoryRoot: root, filePath: "../outside.txt" },
            deps(root).value,
        );
        await addToGitignoreFromContext(
            { repositoryRoot: root, filePath: ".git/config" },
            deps(root).value,
        );

        expect(mocks.showErrorMessage).toHaveBeenCalledTimes(3);
        expect(mocks.showErrorMessage.mock.calls[0]?.[0]).toContain("no longer available");
        expect(mocks.showErrorMessage.mock.calls[2]?.[0]).toContain("Files inside .git");
        expect(mocks.showQuickPick).not.toHaveBeenCalled();
    });

    it("refuses the repository root and an ignore file with unsaved edits", async () => {
        const root = await repository();
        await touch(root, "y.txt");
        const { value } = deps(root);

        await addToGitignoreFromContext(new mocks.FileUri(root), value);
        expect(mocks.showErrorMessage.mock.calls[0]?.[0]).toContain(
            "A repository root can't be ignored.",
        );

        mocks.textDocuments = [
            { isDirty: true, uri: new mocks.FileUri(path.join(root, ".gitignore")) },
        ];
        pickLabel(".gitignore");
        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "y.txt")), value);
        expect(mocks.showErrorMessage.mock.calls[1]?.[0]).toContain("Save or revert .gitignore");
        expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
    });

    it.skipIf(!posix)("refuses names with line breaks and a symlinked ignore file", async () => {
        const root = await repository();
        await touch(root, "line\nbreak.txt", "z.txt", "elsewhere/.gitignore");
        const outside = await realpath(await mkdtemp(path.join(tmpdir(), "intelligit-outside-")));
        directories.push(outside);
        await writeFile(path.join(outside, "target"), "");
        await mkdir(path.join(root, "sub"));
        await touch(root, "sub/file.txt");
        await symlink(path.join(outside, "target"), path.join(root, "sub/.gitignore"));
        const { value } = deps(root);

        await addToGitignoreFromContext(
            { repositoryRoot: root, filePath: "line\nbreak.txt" },
            value,
        );
        expect(mocks.showErrorMessage.mock.calls[0]?.[0]).toContain("line break");

        // A symlinked folder .gitignore is not offered (Git does not read it either)...
        const offered = pickLabel(undefined);
        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "sub/file.txt")), value);
        expect(offered().map((item) => item.label)).toEqual([".gitignore", ".git/info/exclude"]);

        // ...and a symlinked root .gitignore is never written through.
        await symlink(path.join(outside, "target"), path.join(root, ".gitignore"));
        pickLabel(".gitignore");
        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "z.txt")), value);
        expect(mocks.showErrorMessage.mock.calls[1]?.[0]).toContain(
            "won't write to .gitignore because it is a symbolic link",
        );
        expect(await read(path.join(outside, "target"))).toBe("");
    });
});

describe("Add to .gitignore through links", () => {
    it.skipIf(!posix)(
        "refuses an ignore file with unsaved edits opened through a linked folder",
        async () => {
            const root = await repository();
            await touch(root, "y.txt", ".gitignore");
            const linkParent = await realpath(
                await mkdtemp(path.join(tmpdir(), "intelligit-link-")),
            );
            directories.push(linkParent);
            const linked = path.join(linkParent, "project");
            await symlink(root, linked);
            const { value } = deps(root);
            mocks.textDocuments = [
                { isDirty: true, uri: new mocks.FileUri(path.join(linked, ".gitignore")) },
            ];

            pickLabel(".gitignore");
            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "y.txt")), value);

            expect(mocks.showErrorMessage.mock.calls[0]?.[0]).toContain(
                "Save or revert .gitignore",
            );
            expect(await read(path.join(root, ".gitignore"))).toBe(".gitignore\n");
        },
    );

    it.skipIf(!posix)(
        "refuses an unsaved ignore file not on disk yet, opened through a linked folder",
        async () => {
            const root = await repository();
            await touch(root, "y.txt");
            const linkParent = await realpath(
                await mkdtemp(path.join(tmpdir(), "intelligit-link-")),
            );
            directories.push(linkParent);
            const linked = path.join(linkParent, "project");
            await symlink(root, linked);
            const { value } = deps(root);
            mocks.textDocuments = [
                { isDirty: true, uri: new mocks.FileUri(path.join(linked, ".gitignore")) },
            ];

            pickLabel(".gitignore");
            await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "y.txt")), value);

            expect(mocks.showErrorMessage.mock.calls[0]?.[0]).toContain(
                "Save or revert .gitignore",
            );
            expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
        },
    );

    it.skipIf(!posix)("never writes through a linked info/exclude or info folder", async () => {
        const root = await repository();
        await touch(root, "y.txt");
        const outside = await realpath(await mkdtemp(path.join(tmpdir(), "intelligit-outside-")));
        directories.push(outside);
        await writeFile(path.join(outside, "exclude"), "");
        const exclude = path.join(root, ".git", "info", "exclude");
        await mkdir(path.dirname(exclude), { recursive: true });
        await rm(exclude, { force: true });
        await symlink(path.join(outside, "exclude"), exclude);
        const { value } = deps(root);

        pickLabel(".git/info/exclude");
        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "y.txt")), value);
        expect(mocks.showErrorMessage.mock.calls[0]?.[0]).toContain(
            "won't write to .git/info/exclude because it is a symbolic link",
        );

        await rename(exclude, path.join(outside, "unlinked"));
        await rename(path.join(root, ".git", "info"), path.join(outside, "info"));
        await symlink(path.join(outside, "info"), path.join(root, ".git", "info"));
        pickLabel(".git/info/exclude");
        await addToGitignoreFromContext(new mocks.FileUri(path.join(root, "y.txt")), value);
        expect(mocks.showErrorMessage.mock.calls[1]?.[0]).toContain(
            "won't write to .git/info/exclude because it is a symbolic link",
        );
        expect(await read(path.join(outside, "exclude"))).toBe("");
        expect(existsSync(path.join(outside, "info", "exclude"))).toBe(false);
    });
});

describe("Add to .gitignore and the rules Git reads after it", () => {
    it("says when a deeper .gitignore still keeps the path in", async () => {
        const root = await repository();
        await touch(root, "pkg/file.txt");
        await writeFile(path.join(root, "pkg", ".gitignore"), "!file.txt\n");
        const { value } = deps(root);

        pickLabel(".gitignore");
        await addToGitignoreFromContext(
            new mocks.FileUri(path.join(root, "pkg", "file.txt")),
            value,
        );

        expect(await read(path.join(root, ".gitignore"))).toBe("/pkg/file.txt\n");
        expect(mocks.showWarningMessage).toHaveBeenCalledWith(
            "pkg/file.txt is still not ignored: another ignore rule, such as a ! line in a deeper .gitignore, overrides the new one.",
        );
    });
});

describe("Ignored Files row actions", () => {
    it("opens a file in its default editor and reveals a folder", async () => {
        const root = await repository();
        await touch(root, "dist/app.js");

        await openIgnoredPath(root, "dist/app.js", "open");
        await openIgnoredPath(root, "dist", "open");
        await openIgnoredPath(root, "dist/app.js", "reveal");

        expect(
            mocks.executeCommand.mock.calls.map(([command, uri]) => [command, uri.fsPath]),
        ).toEqual([
            ["vscode.open", path.join(root, "dist/app.js")],
            ["revealInExplorer", path.join(root, "dist")],
            ["revealInExplorer", path.join(root, "dist/app.js")],
        ]);
    });

    it("rejects paths outside the repository and paths that are gone", async () => {
        const root = await repository();

        await expect(openIgnoredPath(root, "../x", "open")).rejects.toThrow();
        await expect(openIgnoredPath(root, 42, "open")).rejects.toThrow();
        await expect(openIgnoredPath(root, "gone.txt", "open")).rejects.toThrow(
            "gone.txt no longer exists.",
        );
        expect(mocks.executeCommand).not.toHaveBeenCalled();
    });

    it.skipIf(!posix)("opens a listed name that holds a line break", async () => {
        const root = await repository();
        await touch(root, "line\nbreak.log");

        await openIgnoredPath(root, "line\nbreak.log", "open");

        expect(
            mocks.executeCommand.mock.calls.map(([command, uri]) => [command, uri.fsPath]),
        ).toEqual([["vscode.open", path.join(root, "line\nbreak.log")]]);
    });
});
