import { appendFile, mkdir, readFile } from "node:fs/promises";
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
 * `effective` names patterns Git found still deciding their path, which count as present too.
 */
export function appendIgnorePatterns(
    filePath: string,
    patterns: readonly string[],
    effective: ReadonlySet<string> = new Set(),
): Promise<AppendedIgnorePatterns> {
    // One append at a time per file, so two overlapping requests never both add the same rule.
    const key = path.resolve(filePath);
    const previous = pendingAppends.get(key) ?? Promise.resolve();
    // A failed earlier append was reported to its own caller; this one still runs.
    const next = previous.then(
        () => appendNow(filePath, patterns, effective),
        () => appendNow(filePath, patterns, effective),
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
    effective: ReadonlySet<string>,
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
        (lines.has(pattern) || (effective.has(pattern) && allLines.includes(pattern))
            ? present
            : added
        ).push(pattern);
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
    const fold = (value: string) => (ignoreCase ? value.toLowerCase() : value);
    const listFiles = (selected: readonly string[]) =>
        ignoreCase
            ? ["ls-files", "-z", "--cached", "--", ...selected.map((p) => `:(literal,icase)${p}`)]
            : ["--literal-pathspecs", "ls-files", "-z", "--cached", "--", ...selected];
    const listing = await executor.runBinary(listFiles(paths), {
        maxOutputBytes: MAX_TRACKED_LISTING_BYTES,
    });
    const fields = listing.stdout.toString("utf8").split("\0");
    fields.pop();
    const tracked = new Set(
        paths.filter((selected) =>
            fields.some((listed) => isAtOrBelow(fold(listed), fold(selected))),
        ),
    );
    if (listing.truncated) {
        for (const selected of paths) {
            if (tracked.has(selected)) continue;
            const probe = await executor.runBinary(listFiles([selected]), { maxOutputBytes: 1 });
            if (probe.stdout.length > 0) tracked.add(selected);
        }
    }
    return paths.filter((selected) => tracked.has(selected));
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
 * Returns, per selected path, the text of the last rule that matches it in the ignore files alone,
 * a `!` rule included, which is the rule Git goes by.
 */
export async function findDecidingRules(
    executor: GitExecutor,
    paths: readonly string[],
): Promise<Map<string, string>> {
    const rules = new Map<string, string>();
    if (paths.length === 0) return rules;
    const result = await executor.runBinary(["check-ignore", "--no-index", "-v", "-z", "--stdin"], {
        input: Buffer.from(paths.map((selected) => `./${selected}\0`).join(""), "utf8"),
        // 1 means no rule matches any of the paths.
        expectedExitCodes: [0, 1],
    });
    // Each match is four fields: source, line number, pattern, path.
    const fields = result.stdout.toString("utf8").split("\0");
    for (let index = 0; index + 3 < fields.length; index += 4) {
        rules.set(fields[index + 3].replace(/^\.\//, ""), fields[index + 2]);
    }
    return rules;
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
