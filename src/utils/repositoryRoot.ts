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

/** Opened workspace folders that lead somewhere else, such as a link, with the real path of each. */
let realPathByOpenedFolder = new Map<string, string>();

/**
 * Replaces what {@link realSpelling} knows by the current workspace folders and their real paths.
 *
 * A folder that is its own real path is left out, so paths below it keep their exact spelling.
 */
export function setOpenedFolders(folders: readonly (readonly [string, string])[]): void {
    realPathByOpenedFolder = new Map(
        folders.filter(([folder, realPath]) => !areSameRepositoryRoot(folder, realPath)),
    );
}

/**
 * Spells a path the way repository roots are spelled when it was reached through an opened
 * folder; any other path comes back unchanged. Reads no disk, so deleted files work too.
 */
export function realSpelling(filePath: string): string {
    let folder = "";
    for (const candidate of realPathByOpenedFolder.keys())
        if (candidate.length > folder.length && isInsideRepositoryRoot(candidate, filePath))
            folder = candidate;
    const realPath = realPathByOpenedFolder.get(folder);
    if (realPath === undefined) return filePath;
    const rules = isWindowsRepositoryRoot(folder) ? path.win32 : path;
    return rules.join(realPath, rules.relative(folder, filePath));
}

/**
 * The reverse of {@link realSpelling}: spells a real path through the opened folder that leads
 * to it, as VS Code names that folder's documents; any other path comes back unchanged. When two
 * opened folders lead to one place, the first one opened wins. Reads no disk.
 */
export function openedSpelling(filePath: string): string {
    let match: readonly [string, string] | undefined;
    for (const entry of realPathByOpenedFolder)
        if (
            (match === undefined || entry[1].length > match[1].length) &&
            isInsideRepositoryRoot(entry[1], filePath)
        )
            match = entry;
    if (match === undefined) return filePath;
    const [folder, realPath] = match;
    const rules = isWindowsRepositoryRoot(realPath) ? path.win32 : path;
    return rules.join(folder, rules.relative(realPath, filePath));
}
