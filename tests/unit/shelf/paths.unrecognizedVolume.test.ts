import { createHash } from "node:crypto";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ realpath: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:fs/promises")>()),
    realpath: mocks.realpath,
}));

import { resolveShelfPaths } from "../../../src/shelf/paths";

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
});
