import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { removeScratchDirectories } from "./scratchDirectories";

/**
 * Creating a symlink on Windows needs administrator rights or Developer Mode, which CI runners
 * and most machines do not grant, so suites built on {@link createLinkedWorkspaceFolder} skip
 * there rather than fail for a reason unrelated to what they measure.
 */
export const LINKS_NEED_ADMIN = process.platform === "win32";

/**
 * One repository folder reached two ways, plus a different folder whose path starts the same.
 *
 * VS Code keeps the spelling a document was opened through, so a workspace folder reached through
 * a link gives its documents link paths, while repository discovery hands the extension the
 * realpath. The decoy is a real folder, not a link, so a lookup that matches it is wrong.
 */
export interface LinkedWorkspaceFolder {
    /** The repository root as discovery reports it: the realpath. */
    readonly realRoot: string;
    /** The same folder spelled through a symlink, as VS Code reports its open documents. */
    readonly linkRoot: string;
    /** A different real folder named `<root>-copy` holding the same relative files. */
    readonly decoyRoot: string;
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
        await symlink(real, linkRoot, "dir");
        return {
            realRoot: await realpath(real),
            linkRoot,
            decoyRoot: await realpath(decoy),
            dispose: () => removeScratchDirectories(base),
        };
    } catch (error) {
        await removeScratchDirectories(base).catch(() => undefined);
        throw error;
    }
}
