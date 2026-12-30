import { appendFile, lstat, mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { GitExecutor } from "./executor";

/** Rows one Ignored Files listing returns; a directory Git reports whole counts once. */
export const MAX_IGNORED_ENTRIES = 1000;
/** Status output read for one listing before Git is stopped. */
const MAX_IGNORED_STATUS_BYTES = 8 * 1024 * 1024;
/** Tracked-path output read in one batch before falling back to one probe per path. */
const MAX_TRACKED_LISTING_BYTES = 64 * 1024;

/** One path Git reports as ignored; a directory stands for everything beneath it. */
interface IgnoredEntry {
    /** Repository-relative path without a trailing slash. */
    path: string;
    directory: boolean;
}

/** A capped listing; `truncated` says more ignored paths exist than were returned. */
export interface IgnoredListing {
    entries: IgnoredEntry[];
    truncated: boolean;
}

/**
 * Reads the `!` records of `git status --porcelain=v2 -z`, at most `limit` of them.
 *
 * An incomplete output (stopped at the byte cap) may end in a partial record, which is dropped.
 * Rename records carry their original path as an extra field, skipped so it is never mistaken
 * for a record of its own.
 */
export function parseIgnoredStatus(
    output: string,
    complete: boolean,
    limit = MAX_IGNORED_ENTRIES,
): IgnoredListing {
    const fields = output.split("\0");
    // The field after the last NUL is empty for complete output and partial otherwise.
    fields.pop();
    const entries: IgnoredEntry[] = [];
    let truncated = !complete;
    for (let index = 0; index < fields.length; index++) {
        const field = fields[index];
        if (field.startsWith("2 ")) {
            index++;
            continue;
        }
        if (!field.startsWith("! ")) continue;
        if (entries.length === limit) {
            truncated = true;
            break;
        }
        const listed = field.slice(2);
        const directory = listed.endsWith("/");
        const entryPath = directory ? listed.slice(0, -1) : listed;
        if (entryPath) entries.push({ path: entryPath, directory });
    }
    return { entries, truncated };
}

/**
 * Lists ignored paths the way Git matches them: a directory an ignore pattern names is one row
 * and is not descended into, so a large build or dependency folder costs one entry.
 *
 * Untracked directories stay collapsed (`-unormal`) and submodules are skipped to keep the walk
 * close to an ordinary status; the read is bounded and stops when `signal` aborts.
 */
export async function listIgnoredEntries(
    executor: GitExecutor,
    signal?: AbortSignal,
): Promise<IgnoredListing> {
    const result = await executor.runBinary(
        [
            "status",
            "--porcelain=v2",
            "-z",
            "--ignored=matching",
            "--untracked-files=normal",
            "--no-renames",
            "--ignore-submodules=all",
        ],
        { maxOutputBytes: MAX_IGNORED_STATUS_BYTES, signal },
    );
    return parseIgnoredStatus(result.stdout.toString("utf8"), !result.truncated);
}

/** Characters a gitignore pattern treats as glob syntax or as an escape. */
const GLOB_CHARACTERS = new Set(["\\", "*", "?", "["]);

/**
 * Builds the pattern that ignores exactly `relativePath` (relative to the ignore file's folder).
 *
 * The pattern is anchored with a leading `/`, so a name starting with `#` or `!` can never read
 * as a comment or a negation; glob characters and backslashes are escaped, and trailing spaces,
 * which Git would strip, are escaped one by one. A directory gets a trailing `/` so the rule
 * cannot match a file of the same name. Git has no escape for a line break, so such names throw.
 */
export function gitignorePattern(relativePath: string, directory: boolean): string {
    if (/[\r\n]/.test(relativePath)) {
        throw new Error("A path containing a line break cannot be written as an ignore pattern.");
    }
    if (!relativePath || relativePath.startsWith("/") || relativePath.endsWith("/")) {
        throw new Error(`Rejected ignore pattern path: ${relativePath}`);
    }
    let escaped = "";
    for (const character of relativePath) {
        escaped += GLOB_CHARACTERS.has(character) ? `\\${character}` : character;
    }
    if (!directory) {
        escaped = escaped.replace(/ +$/, (spaces) => "\\ ".repeat(spaces.length));
    }
    return `/${escaped}${directory ? "/" : ""}`;
}

/** Which requested patterns were appended and which the file already had, in request order. */
export interface AppendedIgnorePatterns {
    added: string[];
    present: string[];
}

/**
 * Appends the patterns the ignore file does not already list, one per line, creating the file
 * (and its folder, for `info/exclude`) when needed.
 *
 * An existing file keeps its bytes: a missing final newline is supplied first, and CRLF files get
 * CRLF lines. A pattern counts as present when a line after the file's last `!` line equals it
 * exactly: a negation can re-include what an earlier line ignored, so the rule is added again.
 */
export function appendIgnorePatterns(
    filePath: string,
    patterns: readonly string[],
): Promise<AppendedIgnorePatterns> {
    // One append at a time per file, so two overlapping requests never both add the same rule.
    const key = path.resolve(filePath);
    const previous = pendingAppends.get(key) ?? Promise.resolve();
    // A failed earlier append was reported to its own caller; this one still runs.
    const next = previous.then(
        () => appendNow(filePath, patterns),
        () => appendNow(filePath, patterns),
    );
    pendingAppends.set(key, next);
    const settle = () => {
        if (pendingAppends.get(key) === next) pendingAppends.delete(key);
    };
    next.then(settle, settle);
    return next;
}

/** The latest append per resolved ignore file, which the next one waits for. */
const pendingAppends = new Map<string, Promise<AppendedIgnorePatterns>>();

async function appendNow(
    filePath: string,
    patterns: readonly string[],
): Promise<AppendedIgnorePatterns> {
    let content = "";
    try {
        content = await readFile(filePath, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const allLines = content.split("\n").map((line) => line.replace(/\r$/, ""));
    let afterNegation = 0;
    allLines.forEach((line, index) => {
        if (line.startsWith("!")) afterNegation = index + 1;
    });
    const lines = new Set(allLines.slice(afterNegation));
    const added: string[] = [];
    const present: string[] = [];
    for (const pattern of new Set(patterns)) {
        (lines.has(pattern) ? present : added).push(pattern);
    }
    if (added.length === 0) return { added, present };
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    const separator = content.length > 0 && !content.endsWith("\n") ? eol : "";
    await mkdir(path.dirname(filePath), { recursive: true });
    await appendFile(filePath, `${separator}${added.join(eol)}${eol}`, "utf8");
    return { added, present };
}

/** Resolves the repository's `info/exclude`, which linked worktrees share with the main one. */
export async function readInfoExcludePath(executor: GitExecutor, root: string): Promise<string> {
    const output = (await executor.run(["rev-parse", "--git-path", "info/exclude"])).replace(
        /\r?\n$/,
        "",
    );
    if (!output) throw new Error("Git did not report the info/exclude path.");
    return path.resolve(root, output);
}

/**
 * Whether Git composes the names it reads from disk (NFD to NFC) before matching ignore rules.
 * Only macOS Git does, and only while `core.precomposeUnicode` is on.
 */
export async function readPrecomposesUnicode(executor: GitExecutor): Promise<boolean> {
    if (process.platform !== "darwin") return false;
    return readBooleanConfig(executor, "core.precomposeUnicode");
}

/**
 * The spelling Git reads for each on-disk path while `core.precomposeUnicode` is on, taken from its
 * own listing: it composes decomposed letters, but unlike `String.normalize("NFC")` it keeps
 * characters such as U+FA10 or the Ångström sign U+212B as they are. A path Git lists no entry
 * for is gone, which reading the selection reports next, so it is left out.
 */
export async function readComposedSpellings(
    executor: GitExecutor,
    paths: readonly string[],
): Promise<Map<string, string>> {
    const spellings = new Map<string, string>();
    if (paths.length === 0) return spellings;
    // A tracked folder renamed only in letter case lists under its index spelling.
    const ignoreCase = await readBooleanConfig(executor, "core.ignoreCase");
    const fold = (value: string) => {
        const composed = value.normalize("NFC");
        return ignoreCase ? foldAsciiCase(composed) : composed;
    };
    for (const batch of pathspecBatches(paths)) {
        const result = await executor.runBinary(
            ignoreCase
                ? ["ls-files", "-z", "--cached", "--others", "--directory", "--"].concat(
                      batch.map((selected) => `:(literal,icase)${selected}`),
                  )
                : [
                      "--literal-pathspecs",
                      "ls-files",
                      "-z",
                      "--cached",
                      "--others",
                      "--directory",
                      "--",
                      ...batch,
                  ],
        );
        const fields = result.stdout.toString("utf8").split("\0");
        fields.pop();
        // `--directory` lists an empty folder too, as `name/`.
        const byDepth = new Map<number, ListedPrefixes>();
        for (const selected of batch) {
            const depth = selected.split("/").length;
            let listed = byDepth.get(depth);
            if (!listed) {
                listed = listedPrefixes(fields, depth, fold);
                byDepth.set(depth, listed);
            }
            // An entry in the same letter case wins over one that differs only in case.
            const spelled =
                listed.composed.get(selected.normalize("NFC")) ?? listed.folded.get(fold(selected));
            if (spelled !== undefined) spellings.set(selected, spelled);
        }
    }
    return spellings;
}

interface ListedPrefixes {
    /** The first listed spelling of each composed (NFC) prefix. */
    composed: Map<string, string>;
    /** The first listed spelling of each prefix as `fold` reads it. */
    folded: Map<string, string>;
}

/** The first `depth` parts of each listed path, keyed as composed and as folded. */
function listedPrefixes(
    fields: readonly string[],
    depth: number,
    fold: (value: string) => string,
): ListedPrefixes {
    const listed: ListedPrefixes = { composed: new Map(), folded: new Map() };
    for (const field of fields) {
        const prefix = field.split("/").slice(0, depth).join("/");
        const composed = prefix.normalize("NFC");
        if (!listed.composed.has(composed)) listed.composed.set(composed, prefix);
        if (!listed.folded.has(fold(prefix))) listed.folded.set(fold(prefix), prefix);
    }
    return listed;
}

/** Lowercases ASCII letters only, as Git's `icase` pathspecs and `core.ignoreCase` do. */
function foldAsciiCase(value: string): string {
    return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** Reads a boolean Git setting; an unset one reads as off, as Git reads it. */
async function readBooleanConfig(executor: GitExecutor, key: string): Promise<boolean> {
    const result = await executor.runBinary(["config", "--type=bool", "--get", key], {
        // 1 means the setting is unset.
        expectedExitCodes: [0, 1],
    });
    return result.stdout.toString("utf8").trim() === "true";
}

/** Whether `listed` is `selected` or lies beneath it. */
function isAtOrBelow(listed: string, selected: string): boolean {
    return listed === selected || listed.startsWith(`${selected}/`);
}

/**
 * Returns the selected paths that are, or contain, files in the index.
 *
 * One literal-pathspec listing answers the usual case; when a tracked folder's listing exceeds
 * the byte budget, paths it did not prove tracked are probed one at a time for a single byte.
 * With `core.ignoreCase` on, the match ignores letter case as Git does, so a tracked `Kept.LOG`
 * renamed on disk to `kept.log` still counts.
 */
export async function findTrackedPaths(
    executor: GitExecutor,
    paths: readonly string[],
): Promise<string[]> {
    if (paths.length === 0) return [];
    const ignoreCase = await readBooleanConfig(executor, "core.ignoreCase");
    const fold = (value: string) => (ignoreCase ? foldAsciiCase(value) : value);
    const listFiles = (selected: readonly string[]) =>
        ignoreCase
            ? ["ls-files", "-z", "--cached", "--", ...selected.map((p) => `:(literal,icase)${p}`)]
            : ["--literal-pathspecs", "ls-files", "-z", "--cached", "--", ...selected];
    const tracked = new Set<string>();
    for (const batch of pathspecBatches(paths)) {
        const listing = await executor.runBinary(listFiles(batch), {
            maxOutputBytes: MAX_TRACKED_LISTING_BYTES,
        });
        const fields = listing.stdout.toString("utf8").split("\0");
        fields.pop();
        for (const selected of batch) {
            if (fields.some((listed) => isAtOrBelow(fold(listed), fold(selected)))) {
                tracked.add(selected);
            }
        }
        if (!listing.truncated) continue;
        for (const selected of batch) {
            if (tracked.has(selected)) continue;
            const probe = await executor.runBinary(listFiles([selected]), { maxOutputBytes: 1 });
            if (probe.stdout.length > 0) tracked.add(selected);
        }
    }
    return paths.filter((selected) => tracked.has(selected));
}

/**
 * Maps each selected path that Git does not track under its own spelling to the index spelling of
 * the same file or folder on disk, such as a tracked `É.LOG` renamed to `é.log`, or `Straße.txt`
 * to `Strasse.txt`, on a volume that folds names. Git compares such names byte for byte (its case
 * folding covers ASCII only), so it lists the new name as untracked while edits still show up as
 * changes to the old one. Tracked names are compared by device and inode, so no case or Unicode
 * rule of the volume is guessed.
 */
export async function findTrackedAliases(
    executor: GitExecutor,
    root: string,
    paths: readonly string[],
): Promise<Map<string, string>> {
    const aliases = new Map<string, string>();
    let index: Promise<string[]> | undefined;
    const namesByFolder = new Map<string, Promise<string[]>>();
    /** Tracked names directly in `folder`: files, and the folders tracked files sit in. */
    const trackedNamesIn = (folder: string) => {
        let names = namesByFolder.get(folder);
        if (!names) {
            // One index listing for the whole call, however many folders the selection spans;
            // each folder the walk reaches is then read from it in one pass.
            index ??= executor.runBinary(["ls-files", "-z", "--cached"]).then((result) => {
                const fields = result.stdout.toString("utf8").split("\0");
                fields.pop();
                return fields;
            });
            const prefix = folder ? `${folder}/` : "";
            names = index.then((fields) => {
                const found = new Set<string>();
                for (const listed of fields) {
                    if (!listed.startsWith(prefix)) continue;
                    const slash = listed.indexOf("/", prefix.length);
                    found.add(slash < 0 ? listed : listed.slice(0, slash));
                }
                return [...found];
            });
            namesByFolder.set(folder, names);
        }
        return names;
    };
    // lstat keeps a link a link; bigint keeps a 64-bit Windows file id exact.
    const fileId = async (relative: string) => {
        const entry = await lstat(path.join(root, relative), { bigint: true }).catch(
            () => undefined,
        );
        return entry && `${entry.dev}:${entry.ino}`;
    };
    interface TrackedEntries {
        /** Tracked names the folder's listing holds as is, by their last part composed (NFC). */
        listed: Map<string, string[]>;
        /** The other tracked names, grouped by the file id each one reaches on disk. */
        byFileId: Map<string, string[]>;
    }
    const entriesByFolder = new Map<string, Promise<TrackedEntries>>();
    const trackedEntriesIn = (folder: string) => {
        let entries = entriesByFolder.get(folder);
        if (!entries) {
            entries = Promise.all([
                trackedNamesIn(folder),
                readdir(path.join(root, folder)).catch(() => undefined),
            ]).then(async ([tracked, onDisk]) => {
                const listed = new Map<string, string[]>();
                // Nothing tracked under a folder spelling that is gone from disk is there.
                if (!onDisk) return { listed, byFileId: new Map<string, string[]>() };
                const names = new Set(onDisk);
                const others: string[] = [];
                for (const name of tracked) {
                    const last = path.posix.basename(name);
                    if (!names.has(last)) others.push(name);
                    else {
                        const key = last.normalize("NFC");
                        listed.set(key, [...(listed.get(key) ?? []), name]);
                    }
                }
                // A name the listing holds is its own entry, so only names missing from it, such
                // as an old spelling, are looked up on disk. A tracked file deleted has no id.
                const ids = await Promise.all(others.map(fileId));
                const byFileId = new Map<string, string[]>();
                others.forEach((name, index) => {
                    const id = ids[index];
                    if (id) byFileId.set(id, [...(byFileId.get(id) ?? []), name]);
                });
                return { listed, byFileId };
            });
            entriesByFolder.set(folder, entries);
        }
        return entries;
    };
    /** The tracked names in `folder` that are the same entry on disk as `onDisk`. */
    const sameEntriesIn = async (folder: string, onDisk: string) => {
        const [{ listed, byFileId }, id] = await Promise.all([
            trackedEntriesIn(folder),
            fileId(onDisk),
        ]);
        const name = path.posix.basename(onDisk);
        // The selection can be composed while the listing and the index keep a decomposed name, as
        // in a clone of a commit made elsewhere; only the same file id makes that name this entry.
        const listedAs = await Promise.all(
            (listed.get(name.normalize("NFC")) ?? []).map(async (tracked) =>
                path.posix.basename(tracked) === name || (id && (await fileId(tracked)) === id)
                    ? [tracked]
                    : [],
            ),
        );
        return [...listedAs.flat(), ...((id && byFileId.get(id)) || [])];
    };
    const trackedAsIs = new Set(await findTrackedPaths(executor, paths));
    for (const selected of paths.filter((candidate) => !trackedAsIs.has(candidate))) {
        // One part at a time, following every tracked spelling of each folder on the way: a folder
        // renamed in letter case can hold files under its old and its new name at once.
        const parts = selected.split("/");
        let spellings = [""];
        for (let index = 0; index < parts.length && spellings.length > 0; index++) {
            const onDisk = parts.slice(0, index + 1).join("/");
            const found = await Promise.all(
                spellings.map((folder) => sameEntriesIn(folder, onDisk)),
            );
            spellings = [...new Set(found.flat())];
        }
        const alias = spellings.find((spelling) => spelling !== selected);
        if (alias !== undefined) aliases.set(selected, alias);
    }
    return aliases;
}

// Windows caps a whole command line at 32,767 characters; the rest is left for Git's own path.
const MAX_PATHSPEC_CHARS = 24_000;

/** Splits paths so that each `ls-files` command line stays under the Windows length cap. */
function pathspecBatches(paths: readonly string[]): string[][] {
    const batches: string[][] = [];
    let batch: string[] = [];
    let length = 0;
    for (const selected of paths) {
        // `:(literal,icase)`, quotes and a separating space come on top of the path.
        const cost = selected.length + 20;
        if (batch.length > 0 && length + cost > MAX_PATHSPEC_CHARS) {
            batches.push(batch);
            batch = [];
            length = 0;
        }
        batch.push(selected);
        length += cost;
    }
    if (batch.length > 0) batches.push(batch);
    return batches;
}

/**
 * Returns the selected paths whose last matching ignore rule ignores them, tracked or not,
 * including through an ignored parent.
 *
 * `check-ignore` parses its arguments as pathspecs and refuses `--literal-pathspecs`, so each path
 * is sent as `./path`: a name starting with `:` then cannot be read as pathspec magic. It runs with
 * `--no-index`, because its own tracked-path check reads `*`, `?` and `[` in a name as globs.
 */
export async function findRuleMatchedPaths(
    executor: GitExecutor,
    paths: readonly string[],
): Promise<string[]> {
    if (paths.length === 0) return [];
    const result = await executor.runBinary(["check-ignore", "--no-index", "-z", "--stdin"], {
        input: Buffer.from(paths.map((selected) => `./${selected}\0`).join(""), "utf8"),
        // 1 means none of the paths is ignored.
        expectedExitCodes: [0, 1],
    });
    const fields = result.stdout.toString("utf8").split("\0");
    fields.pop();
    const ignored = new Set(fields.map((field) => field.replace(/^\.\//, "")));
    return paths.filter((selected) => ignored.has(selected));
}

/**
 * Returns the selected paths Git ignores: a rule covers them and they neither are nor contain a
 * tracked file, which is the rule `git check-ignore` applies, with names read literally.
 */
export async function findIgnoredPaths(
    executor: GitExecutor,
    paths: readonly string[],
): Promise<string[]> {
    const candidates = await findRuleMatchedPaths(executor, paths);
    const tracked = new Set(await findTrackedPaths(executor, candidates));
    return candidates.filter((selected) => !tracked.has(selected));
}
