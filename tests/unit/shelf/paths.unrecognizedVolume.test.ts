import { createHash } from "node:crypto";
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

            expect(await actual.readFile(written, "utf8")).toBe("{}");
        } finally {
            await removeScratchDirectories(scratch);
        }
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
