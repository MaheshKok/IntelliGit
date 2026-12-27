import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { setOpenedFolders } from "../../src/utils/repositoryRoot";
import { removeScratchDirectories } from "./scratchDirectories";

/**
 * One repository folder reached two ways, plus a different folder whose path starts the same.
 *
 * VS Code keeps the spelling a document was opened through, so a workspace folder reached through
 * a link gives its documents link paths, while repository discovery hands the extension the real
 * path and records the opened folder (`setOpenedFolders`), as this helper does too. The decoy is a
 * real folder, not a link, so a lookup that matches it is wrong.
 */
export interface LinkedWorkspaceFolder {
    /** The repository root as discovery reports it: the real path. */
    readonly realRoot: string;
    /** The same folder spelled through the link, as VS Code reports its open documents. */
    readonly linkRoot: string;
    /** A second opened link to the same folder, opened after the first, so never its spelling. */
    readonly secondLinkRoot: string;
    /** A different real folder named `<root>-copy` holding the same relative files. */
    readonly decoyRoot: string;
    /** Forgets the opened folder and removes every file. */
    dispose(): Promise<void>;
}

/** Writes `files` (relative path to text) under the real root, and `decoy: <text>` under the decoy. */
export async function createLinkedWorkspaceFolder(
    files: Readonly<Record<string, string>>,
): Promise<LinkedWorkspaceFolder> {
    const base = await mkdtemp(path.join(os.tmpdir(), "intelligit-link-"));
    try {
        const real = path.join(base, "repo");
        const decoy = path.join(base, "repo-copy");
        for (const [relative, text] of Object.entries(files)) {
            for (const [root, content] of [
                [real, text],
                [decoy, `decoy: ${text}`],
            ] as const) {
                const file = path.join(root, relative);
                await mkdir(path.dirname(file), { recursive: true });
                await writeFile(file, content);
            }
        }
        const linkRoot = path.join(base, "linked-repo");
        const secondLinkRoot = path.join(base, "second-link");
        // A directory junction needs no administrator rights on Windows, unlike a symlink.
        const type = process.platform === "win32" ? "junction" : "dir";
        await symlink(real, linkRoot, type);
        await symlink(real, secondLinkRoot, type);
        const realRoot = await realpath(real);
        setOpenedFolders([
            [linkRoot, realRoot],
            [secondLinkRoot, realRoot],
        ]);
        return {
            realRoot,
            linkRoot,
            secondLinkRoot,
            decoyRoot: await realpath(decoy),
            dispose: () => {
                setOpenedFolders([]);
                return removeScratchDirectories(base);
            },
        };
    } catch (error) {
        await removeScratchDirectories(base).catch(() => undefined);
        throw error;
    }
}
