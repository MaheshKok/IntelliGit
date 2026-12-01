import { constants } from "node:fs";
import { copyFile, link, open } from "node:fs/promises";

/**
 * Publishes a fully written temporary file under a new name without replacing an existing file.
 * The temporary file is left in place for the caller to remove.
 *
 * Hard links make the target appear atomically and are the primary path. Filesystems such as
 * WinFsp reject them with `ENOTSUP`, so those volumes copy with `COPYFILE_EXCL` instead: the
 * operating system refuses an existing target in the same step that creates it, so a file
 * another writer created is never replaced. Node has no no-replace rename, so the copy is the
 * price of that guarantee: it is not atomic, and a crash mid-copy can leave a partial target.
 */
export async function linkOrCopyExclusive(temporary: string, target: string): Promise<void> {
    try {
        await link(temporary, target);
        return;
    } catch (error) {
        if (!isHardLinkUnsupported(error)) throw error;
    }
    await copyFile(temporary, target, constants.COPYFILE_EXCL);
    const handle = await open(target, "r+");
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}

function isHardLinkUnsupported(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EPERM";
}
