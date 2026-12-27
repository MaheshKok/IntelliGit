import path from "node:path";
import { describe, expect, it } from "vitest";
import {
    isInsideRepositoryRoot,
    openedSpelling,
    realSpelling,
    setOpenedFolders,
} from "../../../src/utils/repositoryRoot";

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

describe("realSpelling", () => {
    it.each([
        ["the folder itself", "S:\\one", "D:\\work\\one", "s:\\one", "D:\\work\\one"],
        ["small drive letter", "S:\\two", "D:\\work", "s:\\two\\src\\A.ts", "D:\\work\\src\\A.ts"],
        ["other case", "S:\\Three", "D:\\work", "s:\\three\\a.ts", "D:\\work\\a.ts"],
        ["forward slashes", "S:\\four", "D:\\work", "S:/four/src/a.ts", "D:\\work\\src\\a.ts"],
        ["a mapped share", "Y:\\", "\\\\server\\share", "y:\\a.ts", "\\\\server\\share\\a.ts"],
    ])("Windows: %s", (_name, folder, realPath, file, expected) => {
        setOpenedFolders([[folder, realPath]]);
        expect(realSpelling(file)).toBe(expected);
    });

    it("leaves a folder that only starts alike", () => {
        setOpenedFolders([[path.resolve("/w/opened"), path.resolve("/far/away/real")]]);
        const sibling = path.resolve("/w/opened-2/a.ts");
        expect(realSpelling(sibling)).toBe(sibling);
    });

    it("follows the deepest opened folder", () => {
        // The deepest folder goes in second, so taking the first or the last match fails here.
        setOpenedFolders([
            [path.resolve("/deep"), path.resolve("/top")],
            [path.resolve("/deep/link/inner"), path.resolve("/elsewhere")],
            [path.resolve("/deep/link"), path.resolve("/deep/real")],
        ]);
        expect(realSpelling(path.resolve("/deep/link/inner/a.ts"))).toBe(
            path.resolve("/elsewhere/a.ts"),
        );
        expect(realSpelling(path.resolve("/deep/link/a.ts"))).toBe(path.resolve("/deep/real/a.ts"));
    });

    it("keeps a path that is already real character for character", () => {
        setOpenedFolders([
            ["S:\\five", "D:\\Work\\Five"],
            ["d:\\work\\six", "D:\\Work\\Six"],
        ]);
        expect(realSpelling("d:\\Work/Five\\a.ts")).toBe("d:\\Work/Five\\a.ts");
        expect(realSpelling("d:\\work\\six\\a.ts")).toBe("d:\\work\\six\\a.ts");
    });

    it("follows a link to its new target, and forgets it once other folders are open", () => {
        const link = path.resolve("/swap/link");
        const file = path.join(link, "a.ts");
        setOpenedFolders([[link, path.resolve("/swap/old")]]);
        setOpenedFolders([[link, path.resolve("/swap/new")]]);
        expect(realSpelling(file)).toBe(path.resolve("/swap/new/a.ts"));
        setOpenedFolders([[path.resolve("/swap/other"), path.resolve("/swap/new")]]);
        expect(realSpelling(file)).toBe(file);
    });
});

describe("openedSpelling", () => {
    it.each([
        ["Windows, other case", "s:\\two", "D:\\Work", "d:\\work\\src\\A.ts", "s:\\two\\src\\A.ts"],
        [
            "Windows, a mapped share",
            "y:\\",
            "\\\\server\\share",
            "\\\\Server\\share\\a.ts",
            "y:\\a.ts",
        ],
    ])("%s", (_name, folder, realPath, file, expected) => {
        setOpenedFolders([[folder, realPath]]);
        expect(openedSpelling(file)).toBe(expected);
    });

    it("leaves a real path no opened folder leads to", () => {
        setOpenedFolders([[path.resolve("/w/opened"), path.resolve("/far/real")]]);
        const sibling = path.resolve("/far/real-2/a.ts");
        expect(openedSpelling(sibling)).toBe(sibling);
    });

    it("takes the opened folder leading deepest, and the first one opened on a tie", () => {
        setOpenedFolders([
            [path.resolve("/open/top"), path.resolve("/real")],
            [path.resolve("/open/first"), path.resolve("/real/inner")],
            [path.resolve("/open/second"), path.resolve("/real/inner")],
        ]);
        expect(openedSpelling(path.resolve("/real/inner/a.ts"))).toBe(
            path.resolve("/open/first/a.ts"),
        );
        expect(openedSpelling(path.resolve("/real/b.ts"))).toBe(path.resolve("/open/top/b.ts"));
    });
});
