import { link, lstat, rename } from "node:fs/promises";

/**
 * Publishes a fully written temporary file under a new name without replacing an existing file.
 *
 * Hard links make the target appear atomically and are the primary path. Filesystems such as
 * WinFsp reject them with `ENOTSUP` while still supporting rename, so those volumes fall back to
 * an existence check followed by rename. Callers must serialize publication with their repository
 * metadata lock: that check and the rename are not atomic against unrelated writers.
 *
 * @returns `true` when the target was hard-linked and the temporary file still exists, `false`
 * when the temporary file was renamed into place.
 */
export async function linkOrRenameExclusive(temporary: string, target: string): Promise<boolean> {
    try {
        await link(temporary, target);
        return true;
    } catch (error) {
        if (!isHardLinkUnsupported(error)) throw error;
    }
    try {
        await lstat(target);
    } catch (error) {
        if (!isNotFound(error)) throw error;
        await rename(temporary, target);
        return false;
    }
    throw Object.assign(new Error(`File already exists: ${target}`), { code: "EEXIST" });
}

function isHardLinkUnsupported(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EPERM";
}

function isNotFound(error: unknown): boolean {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}
