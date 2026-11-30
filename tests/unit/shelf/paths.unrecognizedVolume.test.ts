import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const mocks = vi.hoisted(() => ({ realpath: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:fs/promises")>()),
    realpath: mocks.realpath,
}));

import { resolveShelfPaths, writePrivateShelfFile } from "../../../src/shelf/paths";

describe("resolveShelfPaths on an unrecognized volume", () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it("derives a stable repository id from the lexical path the user opened", async () => {
        mocks.realpath.mockRejectedValue(
            Object.assign(new Error("unrecognized volume"), { code: "UNKNOWN" }),
        );
        const root = path.parse(process.cwd()).root;
        const repositoryRoot = path.join(root, "projects", "mounted-repository");
        const globalStoragePath = path.join(root, "storage");

        const paths = await resolveShelfPaths({ repositoryRoot, globalStoragePath });

        const expected = createHash("sha256")
            .update(path.normalize(repositoryRoot))
            .digest("hex")
            .slice(0, 16);
        expect(paths.repoId).toBe(expected);
        expect(paths.root).toBe(path.join(globalStoragePath, "shelves", expected));
    });

    it("keeps a configured shelf directory on its lexical path when storage aliases are resolved", async () => {
        mocks.realpath.mockRejectedValue(
            Object.assign(new Error("unrecognized volume"), { code: "UNKNOWN" }),
        );
        const root = path.parse(process.cwd()).root;
        const overridePath = path.join(root, "vault", "shelves");

        const paths = await resolveShelfPaths({
            repositoryRoot: path.join(root, "projects", "mounted-repository"),
            globalStoragePath: path.join(root, "storage"),
            overridePath,
            resolveStorageAliases: true,
        });

        expect(paths.scopeRoot).toBe(overridePath);
        expect(paths.root).toBe(path.join(overridePath, paths.repoId));
    });

    it("writes a shelf file under a configured shelf directory on the volume", async () => {
        const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        const scratch = await actual.mkdtemp(path.join(tmpdir(), "intelligit-shelf-volume-"));
        try {
            mocks.realpath.mockImplementation(async (target: string) => {
                if (target === scratch || target.startsWith(`${scratch}${path.sep}`))
                    throw Object.assign(new Error("unrecognized volume"), { code: "UNKNOWN" });
                return actual.realpath(target);
            });
            const paths = await resolveShelfPaths({
                repositoryRoot: path.join(scratch, "repository"),
                globalStoragePath: path.join(scratch, "storage"),
                overridePath: path.join(scratch, "shelves"),
                resolveStorageAliases: true,
            });

            const written = await writePrivateShelfFile(paths, "nested/entry.json", "{}");

            // Storage aliases resolve through Node's portable resolver, such as macOS /var to /private/var.
            const expected = path.join(
                realpathSync(scratch),
                "shelves",
                paths.repoId,
                "nested",
                "entry.json",
            );
            expect(written).toBe(expected);
            expect(await actual.readFile(expected, "utf8")).toBe("{}");
        } finally {
            await removeScratchDirectories(scratch);
        }
    });

    it("resolves a storage alias junction on the volume before creating the shelf root", async () => {
        const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        const scratch = await actual.mkdtemp(path.join(tmpdir(), "intelligit-shelf-alias-"));
        try {
            const shelves = path.join(scratch, "mount", "shelves");
            const alias = path.join(scratch, "shelf-alias");
            await actual.mkdir(shelves, { recursive: true });
            await actual.symlink(shelves, alias, "junction");
            mocks.realpath.mockImplementation(async (target: string) => {
                if (target === alias || target.startsWith(`${alias}${path.sep}`))
                    throw Object.assign(new Error("unrecognized volume"), { code: "UNKNOWN" });
                return actual.realpath(target);
            });
            const paths = await resolveShelfPaths({
                repositoryRoot: path.join(scratch, "repository"),
                globalStoragePath: path.join(scratch, "storage"),
                overridePath: alias,
                resolveStorageAliases: true,
            });

            await writePrivateShelfFile(paths, "entry.json", "{}");

            expect(
                await actual.readFile(path.join(shelves, paths.repoId, "entry.json"), "utf8"),
            ).toBe("{}");
        } finally {
            await removeScratchDirectories(scratch);
        }
    });

    it("still rejects a repository root that realpath cannot read", async () => {
        const denied = Object.assign(new Error("denied"), { code: "EACCES" });
        mocks.realpath.mockRejectedValue(denied);
        const root = path.parse(process.cwd()).root;

        await expect(
            resolveShelfPaths({
                repositoryRoot: path.join(root, "projects", "mounted-repository"),
                globalStoragePath: path.join(root, "storage"),
            }),
        ).rejects.toBe(denied);
    });

    it("still rejects a storage path that realpath cannot read", async () => {
        const denied = Object.assign(new Error("denied"), { code: "EACCES" });
        mocks.realpath.mockRejectedValue(denied);
        const root = path.parse(process.cwd()).root;

        await expect(
            resolveShelfPaths({
                repositoryRoot: path.join(root, "projects", "mounted-repository"),
                globalStoragePath: path.join(root, "storage"),
                resolveStorageAliases: true,
            }),
        ).rejects.toBe(denied);
    });
});
