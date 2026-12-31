import { describe, expect, it, vi } from "vitest";
import { localPath } from "../../../src/commands/tagCommands";

vi.mock("vscode", () => ({}));

// Git's parse_connect_url (connect.c) decides which folder a push to a file URL opens; Delete on
// Server checks that same folder, so it must read the URL the way Git does on each platform.
describe("localPath", () => {
    it.each([
        ["file://host/srv/repo.git", "/srv/repo.git"],
        ["file:///srv/repo.git", "/srv/repo.git"],
        ["file://C:/projects/repo", "/projects/repo"],
        ["/srv/repo.git", "/srv/repo.git"],
        ["host:repo.git", undefined],
    ])("reads %s as Git does elsewhere than Windows: %s", (address, folder) => {
        expect(localPath(address, "linux")).toBe(folder);
    });

    it.each([
        // Git for Windows keeps a drive right after file://.
        ["file://C:/projects/repo", "C:/projects/repo"],
        ["file://c:%5Cprojects%5Crepo", "c:\\projects\\repo"],
        // Any other host names a network share, \\host\share.
        ["file://host/share/repo.git", "//host/share/repo.git"],
        ["file://host\\share\\repo.git", "//host\\share\\repo.git"],
        // An empty host leaves the path as written.
        ["file:///C:/projects/repo", "/C:/projects/repo"],
        ["C:\\projects\\repo", "C:\\projects\\repo"],
        ["host:repo.git", undefined],
    ])("reads %s as Git for Windows does: %s", (address, folder) => {
        expect(localPath(address, "win32")).toBe(folder);
    });
});
