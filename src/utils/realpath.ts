import { realpath as callbackRealpath } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

/** The callback `fs.realpath` is Node's JavaScript resolver; `fs.promises.realpath` is native. */
const portableRealpath = promisify(callbackRealpath);

/**
 * Resolves a path to its canonical filesystem form, keeping the lexical absolute path when
 * Windows does not recognize the volume.
 *
 * `fs.promises.realpath` uses the native resolver, which fails with `UNKNOWN` when a directory
 * is a junction onto a volume that is not registered with the Windows mount manager, such as a
 * WinFsp volume mounted through a directory junction. Node's portable resolver still walks
 * links there, but it can report the hidden mount target instead of the path the user opened,
 * so repository identity and containment checks stay on the lexical path. Missing paths and
 * permission failures still reject.
 */
export async function realpathOrResolve(target: string): Promise<string> {
    try {
        return await realpath(target);
    } catch (error) {
        if (!isUnrecognizedVolume(error)) throw error;
        return path.resolve(target);
    }
}

/**
 * Follows every link in a path. The native resolver also expands Windows short names such as
 * `RUNNER~1`; where Windows does not recognize the volume, Node's portable resolver still
 * follows each link `lstat` reports, though it keeps short names and volume mount points as
 * spelled. WinFsp volumes have no short names, so that loses nothing there.
 */
export async function realpathFollowingLinks(target: string): Promise<string> {
    try {
        return await realpath(target);
    } catch (error) {
        if (!isUnrecognizedVolume(error)) throw error;
        return portableRealpath(target);
    }
}

/**
 * Resolves a file that may no longer exist: its own canonical path, else its parent's joined
 * with its name, so a file deleted on disk keeps the identity its open editor still has.
 * Rejects only when the parent cannot be resolved either.
 */
export async function realpathOfFileOrParent(file: string): Promise<string> {
    try {
        return await realpathOrResolve(file);
    } catch {
        return path.join(await realpathOrResolve(path.dirname(file)), path.basename(file));
    }
}

function isUnrecognizedVolume(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === "UNKNOWN"
    );
}
