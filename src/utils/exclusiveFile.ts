import { constants } from "node:fs";
import { link, lstat, open } from "node:fs/promises";
import { resolveNoFollowFlag } from "../shelf/noFollowFlag";

/**
 * Publishes a fully written temporary file under a new name without replacing an existing file.
 * The temporary file is left in place for the caller to remove.
 *
 * Hard links make the target appear atomically and are the primary path. Filesystems such as
 * WinFsp reject them with `ENOTSUP`, so those volumes create the target exclusively instead: the
 * operating system refuses an existing target in the same step that creates it, so a file
 * another writer created is never replaced. Node has no no-replace rename, so that copy is not
 * atomic. It writes in order from the start, so a crash leaves the start of the bytes, which
 * `completeInterruptedCopy` finishes on the next attempt.
 */
export async function linkOrCopyExclusive(temporary: string, target: string): Promise<void> {
    try {
        await link(temporary, target);
        return;
    } catch (error) {
        if (!isHardLinkUnsupported(error)) throw error;
    }
    const source = await open(temporary, "r");
    try {
        const mode = (await source.stat()).mode & 0o777;
        const handle = await open(target, "wx", mode);
        try {
            await handle.chmod(mode);
            await handle.writeFile(await source.readFile());
            await handle.sync();
        } finally {
            await handle.close();
        }
    } finally {
        await source.close();
    }
}

/**
 * Finishes a `linkOrCopyExclusive` fallback copy that a crash interrupted. Such a target is a
 * regular file holding a prefix of `bytes`; it is completed in place and true is returned.
 * Anything else (a link, a hard-linked file, other bytes, a longer file) is left untouched and
 * false is returned; a longer file is refused before it is read. A power cut can leave
 * zero-filled space at the end instead; that is not a prefix, so it stays for the user to review.
 * False is also returned when another writer grew the file while it was being finished.
 */
export async function completeInterruptedCopy(target: string, bytes: Uint8Array): Promise<boolean> {
    const checked = await lstat(target, { bigint: true });
    if (!checked.isFile()) return false;
    const handle = await open(target, constants.O_RDWR | resolveNoFollowFlag());
    try {
        const expected = Buffer.from(bytes);
        // Windows has no no-follow open, so the opened file must be the one just checked. A second
        // hard link would carry the change to another path.
        const opened = await handle.stat({ bigint: true });
        if (
            !opened.isFile() ||
            opened.dev !== checked.dev ||
            opened.ino !== checked.ino ||
            opened.nlink > 1n ||
            opened.size > BigInt(expected.length)
        )
            return false;
        // The read stops at the expected length; the size check below catches a file that grew.
        const existing = Buffer.alloc(expected.length);
        let length = 0;
        while (length < existing.length) {
            const { bytesRead } = await handle.read(
                existing,
                length,
                existing.length - length,
                length,
            );
            if (bytesRead === 0) break;
            length += bytesRead;
        }
        if (!expected.subarray(0, length).equals(existing.subarray(0, length))) return false;
        for (let at = length; at < expected.length;)
            at += (await handle.write(expected, at, expected.length - at, at)).bytesWritten;
        await handle.sync();
        // No portable lock keeps other writers out, so growth during the repair is reported.
        return (await handle.stat()).size === expected.length;
    } finally {
        await handle.close();
    }
}

function isHardLinkUnsupported(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EPERM";
}
