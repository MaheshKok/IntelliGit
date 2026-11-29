import { realpath } from "node:fs/promises";
import path from "node:path";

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

function isUnrecognizedVolume(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === "UNKNOWN"
    );
}
