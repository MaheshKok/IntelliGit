import * as path from "path";

/**
 * Detects Windows drive-letter and UNC roots without treating a POSIX root as Windows syntax.
 *
 * This deliberately excludes root-relative Windows paths because repository roots are absolute.
 */
function isWindowsRepositoryRoot(root: string): boolean {
    return /^[A-Za-z]:[\\/]/.test(root) || /^[/\\]{2}[^/\\]+[/\\][^/\\]+/.test(root);
}

/**
 * Compares absolute repository roots using the filesystem spelling rules implied by each path.
 *
 * Windows drive and UNC roots are normalized case-insensitively even when tests run on another
 * platform. POSIX roots retain case-sensitive native resolution so distinct repositories are not
 * collapsed merely because their letter case differs.
 */
export function areSameRepositoryRoot(left: string, right: string): boolean {
    const leftIsWindows = isWindowsRepositoryRoot(left);
    const rightIsWindows = isWindowsRepositoryRoot(right);
    if (leftIsWindows || rightIsWindows) {
        return (
            leftIsWindows &&
            rightIsWindows &&
            path.win32.resolve(left).toLowerCase() === path.win32.resolve(right).toLowerCase()
        );
    }
    return path.resolve(left) === path.resolve(right);
}

/** Whether a file is the root or lies below it, by the same spelling rules as {@link areSameRepositoryRoot}. */
export function isInsideRepositoryRoot(root: string, filePath: string): boolean {
    const rules = isWindowsRepositoryRoot(root) ? path.win32 : path;
    const relative = rules.relative(root, filePath);
    return (
        relative !== ".." && !relative.startsWith(`..${rules.sep}`) && !rules.isAbsolute(relative)
    );
}

/** Folder spellings that lead somewhere else, such as an opened link, with the real path of each. */
const realPathBySpelling = new Map<string, string>();

/**
 * Remembers where a folder really is, for {@link realSpelling}.
 *
 * Pairs outlive the folder's place in the workspace: a repository that VS Code closes afterwards
 * must still get the key it was opened with. Only a folder found to be its own real path, such as
 * one that replaced a link, loses its pair.
 */
export function rememberRealSpelling(folder: string, realPath: string): void {
    if (areSameRepositoryRoot(folder, realPath)) realPathBySpelling.delete(folder);
    else realPathBySpelling.set(folder, realPath);
}

/**
 * Spells a path the way repository roots are spelled when it was reached through a remembered
 * folder; any other path comes back unchanged. Reads no disk, so deleted files work too.
 */
export function realSpelling(filePath: string): string {
    let folder = "";
    for (const candidate of realPathBySpelling.keys())
        if (candidate.length > folder.length && isInsideRepositoryRoot(candidate, filePath))
            folder = candidate;
    const realPath = realPathBySpelling.get(folder);
    if (realPath === undefined) return filePath;
    const rules = isWindowsRepositoryRoot(folder) ? path.win32 : path;
    return rules.join(realPath, rules.relative(folder, filePath));
}
