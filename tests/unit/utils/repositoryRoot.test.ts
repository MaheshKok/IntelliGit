import path from "node:path";
import { describe, expect, it } from "vitest";
import { isInsideRepositoryRoot } from "../../../src/utils/repositoryRoot";

describe("isInsideRepositoryRoot", () => {
    it.each([
        ["the root itself", "D:\\work\\Repo", "d:\\work\\Repo", true],
        ["a file, small drive letter", "D:\\work\\Repo", "d:\\work\\Repo\\src\\a.ts", true],
        ["a file, other case", "D:\\Work\\Repo", "d:\\work\\repo\\a.ts", true],
        ["a file on a share", "\\\\server\\share\\Repo", "\\\\Server\\share\\Repo\\a.ts", true],
        ["a folder that only starts alike", "D:\\work\\Repo", "d:\\work\\Repo2\\a.ts", false],
        ["the folder above", "D:\\work\\Repo", "d:\\work\\a.ts", false],
        ["another drive", "D:\\work\\Repo", "c:\\work\\Repo\\a.ts", false],
    ])("Windows: %s", (_name, root, file, inside) => {
        expect(isInsideRepositoryRoot(root, file)).toBe(inside);
    });

    it.each([
        ["a file", "repo/src/a.ts", true],
        ["a file whose name starts with two dots", "repo/..a", true],
        ["a folder that only starts alike", "repo2/a.ts", false],
        // Windows ignores case, so there it is the same folder.
        ["another case", "Repo/a.ts", process.platform === "win32"],
    ])("this system: %s", (_name, file, inside) => {
        expect(isInsideRepositoryRoot(path.resolve("repo"), path.resolve(file))).toBe(inside);
    });
});
