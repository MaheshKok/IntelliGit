// Git arguments and reads behind the Git log's User, Date and Paths filters. Git does the
// filtering: the host never reads more of the history than the page it shows.

import type { GitExecutor } from "./executor";

/** The User, Date and Paths filters as Git applies them, with "me" and date presets resolved. */
export interface LogQuery {
    /** Fixed text an author's `Name <email>` contains, compared without case; any one matches. */
    readonly authors?: readonly string[];
    /** Whole author names, compared without case; any one matches, as does any of `authors`. */
    readonly authorNames?: readonly string[];
    /** Unix time in seconds; commits committed before it are left out. */
    readonly since?: number;
    /** Unix time in seconds; commits committed after it are left out. */
    readonly until?: number;
    /** Repository-relative files or folders, taken literally; a commit that changed one is listed. */
    readonly paths?: readonly string[];
}

/** A query that lists nothing different from the unfiltered log is passed as no query at all. */
export function isEmptyLogQuery(query: LogQuery | undefined): boolean {
    return (
        !query ||
        (!query.authors?.length &&
            !query.authorNames?.length &&
            query.since === undefined &&
            query.until === undefined &&
            !query.paths?.length)
    );
}

/**
 * Git's raw `@<seconds> <offset>` date. Git misreads a calendar date in a far year (2100-01-01
 * comes back as January 2026), but reads the raw seconds exactly.
 */
function gitDate(seconds: number): string {
    if (!Number.isSafeInteger(seconds) || seconds < 0) {
        throw new Error("Invalid date filter received for git log.");
    }
    return `@${seconds} +0000`;
}

/** Escapes text so that an extended regular expression matches exactly that text. */
function escapeExtendedRegex(text: string): string {
    return text.replace(/[.[\\()*+?{|^$]/g, "\\$&");
}

/**
 * Revision-walk options for the message search and the query. They go before the revisions.
 *
 * `-i --fixed-strings` covers the message search and the authors alike, so neither is read as a
 * regular expression. A whole author name has to be anchored at the start of `Name <email>`,
 * which fixed strings cannot do; then every pattern is escaped into an extended regular
 * expression instead, which still matches only that text. Paths do not rewrite parents, so each
 * commit keeps its real parents and the graph draws the hidden ones as stubs.
 */
export function logQueryOptions(filterText: string | undefined, query?: LogQuery): string[] {
    const args: string[] = [];
    const names = query?.authorNames ?? [];
    const literal = names.length > 0 ? escapeExtendedRegex : (text: string) => text;
    if (filterText) args.push(`--grep=${literal(filterText)}`);
    for (const author of query?.authors ?? []) args.push(`--author=${literal(author)}`);
    for (const name of names) args.push(`--author=^${escapeExtendedRegex(name)} <`);
    // User input is only ever matched as literal text, so it cannot make Git's regex engine
    // backtrack (ReDoS).
    if (args.length > 0)
        args.push("-i", names.length > 0 ? "--extended-regexp" : "--fixed-strings");
    if (query?.since !== undefined) args.push(`--since=${gitDate(query.since)}`);
    if (query?.until !== undefined) args.push(`--until=${gitDate(query.until)}`);
    return args;
}

/**
 * Pathspecs for the query's paths, for after `--`. `top` reads each from the repository root and
 * `literal` keeps `*`, `?` and `[` in a file name from acting as wildcards.
 */
export function logQueryPathspecs(query?: LogQuery): string[] {
    return (query?.paths ?? []).map((path) => `:(top,literal)${path}`);
}

/** One author of the repository's recent commits. */
export interface RecentAuthor {
    readonly name: string;
    readonly email: string;
}

/** How many of the newest commits the User filter's list is read from. */
export const RECENT_AUTHOR_COMMITS = 1000;
/** Most people the User filter's list shows. */
export const MAX_RECENT_AUTHORS = 50;

/**
 * Lists the authors of the newest commits on every ref, newest first and one entry per name.
 *
 * The read is bounded by {@link RECENT_AUTHOR_COMMITS}, so its cost does not grow with the
 * history. Names and emails are the mailmapped ones that `git log --author` compares with.
 */
export async function readRecentAuthors(
    executor: Pick<GitExecutor, "runBinary">,
    signal?: AbortSignal,
): Promise<RecentAuthor[]> {
    const result = await executor.runBinary(
        [
            "log",
            "--all",
            `--max-count=${RECENT_AUTHOR_COMMITS}`,
            "--no-show-signature",
            "--format=%aN%x00%aE",
        ],
        { signal },
    );
    const authors: RecentAuthor[] = [];
    const seen = new Set<string>();
    for (const line of result.stdout.toString("utf8").split("\n")) {
        const separator = line.indexOf("\0");
        if (separator < 0) continue;
        const name = line.slice(0, separator).trim();
        const email = line.slice(separator + 1).trim();
        const key = (name || email).toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        authors.push({ name, email });
        if (authors.length >= MAX_RECENT_AUTHORS) break;
    }
    return authors;
}

/** The repository's own Git user; either field is empty when it is not configured. */
export interface GitUserIdentity {
    readonly name: string;
    readonly email: string;
}

/**
 * Reads `user.name` and `user.email` in one call. Git lists every scope from the widest to the
 * narrowest, so the last value of a key is the one Git itself uses. Returns `null` when neither
 * is set.
 */
export async function readUserIdentity(
    executor: Pick<GitExecutor, "runBinary">,
    signal?: AbortSignal,
): Promise<GitUserIdentity | null> {
    const result = await executor.runBinary(
        ["config", "-z", "--get-regexp", "^user\\.(name|email)$"],
        // Exit code 1 means that neither key is set.
        { signal, expectedExitCodes: [0, 1] },
    );
    let name = "";
    let email = "";
    for (const entry of result.stdout.toString("utf8").split("\0")) {
        const separator = entry.indexOf("\n");
        if (separator < 0) continue;
        const key = entry.slice(0, separator).toLowerCase();
        const value = entry.slice(separator + 1).trim();
        if (key === "user.name") name = value;
        else if (key === "user.email") email = value;
    }
    return name || email ? { name, email } : null;
}

/**
 * The author patterns that stand for the user: their whole name, so a longer name that merely
 * contains it is not listed, and their email in its brackets.
 */
export function userAuthorPatterns(
    identity: GitUserIdentity,
): Required<Pick<LogQuery, "authors" | "authorNames">> {
    return {
        authors: identity.email ? [`<${identity.email}>`] : [],
        authorNames: identity.name ? [identity.name] : [],
    };
}
