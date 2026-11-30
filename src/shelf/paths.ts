import { createHash } from "node:crypto";
import { realpath as callbackRealpath } from "node:fs";
import { chmod, lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { realpathOrResolve } from "../utils/realpath";

/** The callback `fs.realpath` is Node's JavaScript resolver; `fs.promises.realpath` is native. */
const portableRealpath = promisify(callbackRealpath);

/** Inputs for resolving one repository's private shelf storage. */
export interface ResolveShelfPathsOptions {
    repositoryRoot: string;
    globalStoragePath: string;
    overridePath?: string;
    /**
     * Resolves existing directory links in the VS Code global storage path or configured
     * override before the shelf root's no-symlink walk. Activation sets this because VS Code
     * user data may live below a junction, such as a redirected `AppData\Roaming\Code`.
     */
    resolveStorageAliases?: boolean;
}

/** Resolved storage paths, all rooted under the stable repository identity. */
export interface ShelfPaths {
    repoId: string;
    root: string;
    scopeRoot: string;
    storageBase: string;
}

/** Raised when a shelf storage path is unsafe or escapes the shelf root. */
export class ShelfPathError extends Error {
    /** Creates a path error suitable for callers to surface directly. */
    constructor(message: string) {
        super(message);
        this.name = "ShelfPathError";
    }
}

/** Resolves the per-repository shelf root without creating it. */
export async function resolveShelfPaths(options: ResolveShelfPathsOptions): Promise<ShelfPaths> {
    const repositoryRoot = await resolveRepositoryIdentityPath(options.repositoryRoot);
    const repoId = createHash("sha256").update(repositoryRoot).digest("hex").slice(0, 16);
    const storageRoot = options.overridePath ?? options.globalStoragePath;
    const scopeRoot = options.resolveStorageAliases
        ? await resolveExistingPath(storageRoot)
        : path.resolve(storageRoot);
    const storageBase = options.overridePath ? scopeRoot : path.join(scopeRoot, "shelves");

    return {
        repoId,
        root: path.join(storageBase, repoId),
        scopeRoot,
        storageBase,
    };
}

/**
 * Keeps shelf identity on the path the user opened when the repository root cannot be
 * canonicalized, matching repository discovery. Windows reports an unrecognized volume for
 * a WinFsp mount even though the directory is usable. A missing root keeps its lexical id as
 * before; any other failure, such as a denied or looping path, still rejects.
 */
async function resolveRepositoryIdentityPath(repositoryRoot: string): Promise<string> {
    try {
        return path.normalize(await realpath(repositoryRoot));
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "UNKNOWN" && code !== "ENOENT") throw error;
        return path.resolve(repositoryRoot);
    }
}

/**
 * Resolves the longest existing prefix of a trusted storage path and appends any missing
 * suffix. VS Code may keep its user-data directory behind a junction, and the shelf root
 * walk intentionally refuses symlinked components; resolving the owned prefix first keeps
 * that protection for the shelf directories while accepting the host-provided location.
 */
async function resolveExistingPath(target: string): Promise<string> {
    const absolute = path.resolve(target);
    const missing: string[] = [];
    let current = absolute;
    for (;;) {
        try {
            const resolved = path.normalize(await resolveStorageAlias(current));
            return missing.length ? path.join(resolved, ...missing.reverse()) : resolved;
        } catch (error) {
            if (!isNotFound(error)) throw error;
            const parent = path.dirname(current);
            if (parent === current) return absolute;
            missing.push(path.basename(current));
            current = parent;
        }
    }
}

/**
 * Windows cannot natively canonicalize a path on an unrecognized volume such as WinFsp, but
 * the shelf root walk still refuses every link `lstat` reports. Node's portable resolver
 * follows exactly those links, so a storage alias resolves while a volume mount point that
 * `lstat` reports as a plain directory stays on the path the user configured.
 */
async function resolveStorageAlias(target: string): Promise<string> {
    try {
        return await realpath(target);
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "UNKNOWN") throw error;
        return portableRealpath(target);
    }
}

/** Creates the shelf root with owner-only permissions and rejects symlinked roots. */
export async function ensureShelfRoot(paths: ShelfPaths): Promise<void> {
    // Each nested root must be hardened before a child is created or checked.
    // react-doctor-disable-next-line react-doctor/async-parallel
    await ensurePrivateDirectory(paths.scopeRoot);
    await ensurePrivateDirectory(paths.storageBase);
    await ensurePrivateDirectory(paths.root);
}

/** Resolves one Phase-1 internal artifact and rejects paths outside the shelf root. */
export function resolveShelfInternalPath(paths: ShelfPaths, relativePath: string): string {
    if (!relativePath || path.isAbsolute(relativePath)) {
        throw new ShelfPathError("Shelf artifact path must be a non-empty relative path.");
    }
    const target = path.resolve(paths.root, relativePath);
    const relative = path.relative(paths.root, target);
    if (
        relative === "" ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
    ) {
        throw new ShelfPathError("Shelf artifact path escapes the shelf root.");
    }
    return target;
}

/** Creates and verifies an internal artifact parent without traversing shelf symlinks. */
export async function ensureShelfInternalParent(
    paths: ShelfPaths,
    relativePath: string,
): Promise<string> {
    const target = resolveShelfInternalPath(paths, relativePath);
    await ensureShelfRoot(paths);
    await verifyInternalParent(paths.root, path.dirname(target), true);
    return target;
}

/** Verifies an existing internal artifact parent without following shelf symlinks. */
export async function assertShelfInternalParent(
    paths: ShelfPaths,
    relativePath: string,
): Promise<string> {
    const target = resolveShelfInternalPath(paths, relativePath);
    await ensureShelfRoot(paths);
    await verifyInternalParent(paths.root, path.dirname(target), false);
    return target;
}

/** Writes an owner-only internal shelf artifact after resolving its containment. */
export async function writePrivateShelfFile(
    paths: ShelfPaths,
    relativePath: string,
    contents: string | Uint8Array,
): Promise<string> {
    const target = await ensureShelfInternalParent(paths, relativePath);
    await rejectSymlinkIfPresent(target);
    await writeFile(target, contents, { mode: 0o600 });
    await chmod(target, 0o600);
    return target;
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
    const absolute = path.resolve(directory);
    const parsed = path.parse(absolute);
    const parts = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
    if (parts.length === 0)
        throw new ShelfPathError("Shelf storage root cannot be the filesystem root.");
    let current = parsed.root;
    for (const part of parts) {
        const candidate = path.join(current, part);
        let details: Awaited<ReturnType<typeof lstat>>;
        try {
            // Ancestor validation and creation are an ordered no-symlink walk.
            // react-doctor-disable-next-line react-doctor/async-await-in-loop
            details = await lstat(candidate);
        } catch (error) {
            if (!isNotFound(error)) throw error;
            details = await createDirectoryAfterMiss(candidate);
        }
        if (details.isSymbolicLink()) {
            if (isTrustedSystemAlias(candidate)) {
                current = await realpath(candidate);
                continue;
            }
            throw new ShelfPathError(`Shelf storage root is not a real directory: ${candidate}`);
        }
        if (!details.isDirectory()) {
            throw new ShelfPathError(`Shelf storage root is not a real directory: ${candidate}`);
        }
        current = candidate;
    }
    await chmod(absolute, 0o700);
}

async function verifyInternalParent(
    rootPath: string,
    directory: string,
    createMissing: boolean,
): Promise<void> {
    const rootLexical = path.resolve(rootPath);
    const parentLexical = path.resolve(directory);
    const relative = path.relative(rootLexical, parentLexical);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new ShelfPathError("Shelf artifact path escapes the shelf root.");
    }
    // Revalidate the root before the direct-child fast path; it closes a symlink substitution window.
    // react-doctor-disable-next-line react-doctor/async-defer-await
    const root = await realpathOrResolve(rootPath);
    if (relative === "") return;
    let current = root;
    for (const part of relative.split(path.sep)) {
        const candidate = path.join(current, part);
        let details: Awaited<ReturnType<typeof lstat>>;
        try {
            // Ancestor validation and creation are an ordered no-symlink walk.
            // react-doctor-disable-next-line react-doctor/async-await-in-loop
            details = await lstat(candidate);
        } catch (error) {
            if (!isNotFound(error)) throw error;
            if (!createMissing) throw error;
            details = await createDirectoryAfterMiss(candidate);
        }
        if (details.isSymbolicLink() || !details.isDirectory()) {
            throw new ShelfPathError(`Shelf artifact parent is not a real directory: ${candidate}`);
        }
        current = await realpathOrResolve(candidate);
        assertContained(root, current);
    }
}

/** A sibling store may win mkdir; callers still validate the resulting inode and path. */
async function createDirectoryAfterMiss(
    directory: string,
): Promise<Awaited<ReturnType<typeof lstat>>> {
    try {
        await mkdir(directory, { mode: 0o700 });
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }
    return lstat(directory);
}

function assertContained(root: string, candidate: string): void {
    const relative = path.relative(root, candidate);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new ShelfPathError("Shelf artifact path escapes the shelf root.");
    }
}

function isTrustedSystemAlias(candidate: string): boolean {
    // macOS exposes its writable temporary tree through these immutable root aliases.
    // Other symlink components remain fail-closed; Node has no openat-family primitive
    // to eliminate a hostile rename race after this lstat/realpath bracket.
    return process.platform === "darwin" && (candidate === "/tmp" || candidate === "/var");
}

async function rejectSymlinkIfPresent(target: string): Promise<void> {
    try {
        if ((await lstat(target)).isSymbolicLink()) {
            throw new ShelfPathError(`Shelf artifact cannot replace a symbolic link: ${target}`);
        }
    } catch (error) {
        if (isNotFound(error)) return;
        throw error;
    }
}

function isNotFound(error: unknown): boolean {
    return (
        typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
    );
}
