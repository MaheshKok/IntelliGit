import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const actual = vi.hoisted(() => ({
    realpath: undefined as unknown as typeof import("node:fs/promises").realpath,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
    const original = await importOriginal<typeof import("node:fs/promises")>();
    actual.realpath = original.realpath;
    return { ...original, realpath: vi.fn(original.realpath) };
});
import { GitExecutor } from "../../../src/git/executor";
import {
    PartialChangesUnsupportedError,
    readPartialSnapshot,
} from "../../../src/git/partialSnapshot";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

let root: string;

afterEach(async () => {
    vi.mocked(realpath).mockImplementation(actual.realpath);
    await removeScratchDirectories(root);
});

async function repository(objectFormat: "sha1" | "sha256"): Promise<GitExecutor> {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "intelligit-partial-snapshot-")));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("init", "-q", `--object-format=${objectFormat}`);
    git("config", "user.name", "Snapshot Test");
    git("config", "user.email", "snapshot@example.invalid");
    git("config", "commit.gpgSign", "false");
    await writeFile(path.join(root, "text.txt"), "base\n");
    git("add", ".");
    git("commit", "-qm", "base");
    return new GitExecutor(root);
}

// The unfiltered hash is computed without Git, so it must follow the repository's object format.
it("reads a working change in a SHA-256 repository", async () => {
    const executor = await repository("sha256");
    await writeFile(path.join(root, "text.txt"), "base\nworking\n");
    const snapshot = await readPartialSnapshot(executor, root, "text.txt", "working");
    expect(snapshot.head).toMatch(/^[a-f0-9]{64}$/);
    expect(snapshot.working).toBe("base\nworking\n");
    expect(snapshot.view.blocks).toHaveLength(1);
});

it("reads a staged blob that differs from HEAD", async () => {
    const executor = await repository("sha1");
    await writeFile(path.join(root, "text.txt"), "base\nstaged\n");
    execFileSync("git", ["add", "text.txt"], { cwd: root });
    await writeFile(path.join(root, "text.txt"), "base\nstaged\nworking\n");
    const snapshot = await readPartialSnapshot(executor, root, "text.txt", "index");
    expect(snapshot.indexed).toBe("base\nstaged\n");
    expect(snapshot.view.base).toBe("base\n");
});

// Only Windows paths ignore letter case; a lexical root keeps whatever case its caller used.
it.runIf(process.platform === "win32")(
    "accepts the repository root in another letter case when realpath reports an unrecognized volume",
    async () => {
        const executor = await repository("sha1");
        await writeFile(path.join(root, "text.txt"), "base\nworking\n");
        const top = path.resolve(
            execFileSync("git", ["rev-parse", "--show-toplevel"], {
                cwd: root,
                encoding: "utf8",
            }).trim(),
        );
        const drive = top[0];
        const respelled =
            (drive === drive.toLowerCase() ? drive.toUpperCase() : drive.toLowerCase()) +
            top.slice(1);
        vi.mocked(realpath).mockRejectedValue(
            Object.assign(new Error("unrecognized volume"), { code: "UNKNOWN" }),
        );

        const snapshot = await readPartialSnapshot(executor, respelled, "text.txt", "working");

        expect(snapshot.working).toBe("base\nworking\n");
    },
);

it("refuses an assume-unchanged file", async () => {
    const executor = await repository("sha1");
    execFileSync("git", ["update-index", "--assume-unchanged", "text.txt"], { cwd: root });
    await expect(readPartialSnapshot(executor, root, "text.txt", "working")).rejects.toBeInstanceOf(
        PartialChangesUnsupportedError,
    );
});
