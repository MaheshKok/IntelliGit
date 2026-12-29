// What the Git log's User, Date and Paths filter buttons show, and the small conversions between
// what the user types and the filters the host applies. No React here, so it is tested directly.

import type { Commit } from "../../../types";
import {
    hasLogFilters,
    type CommitLogFilters,
    type LogAuthor,
    type LogDateFilter,
    type LogDatePreset,
} from "../../protocol/logFilters";
import { t } from "../shared/i18n";

/** Typed search text shorter than this is not sent to the host, except clearing it. */
const COMMIT_SEARCH_MIN_LENGTH = 3;

/** Whether typed search text is the kind the host searches with. */
export function isAppliedSearchText(text: string): boolean {
    return text.length === 0 || text.length >= COMMIT_SEARCH_MIN_LENGTH;
}

/** The word that stands for the user in the User filter's text field, as in JetBrains IDEs. */
const ME_TOKEN = "me";

/** Whether a typed entry is "me" or this locale's word for it. */
function isMeEntry(value: string): boolean {
    const key = value.toLowerCase();
    return key === ME_TOKEN || key === t("commit.filter.user.me").toLowerCase();
}

const PRESET_KEYS: Record<LogDatePreset, string> = {
    last24Hours: "commit.filter.date.last24Hours",
    last7Days: "commit.filter.date.last7Days",
    last30Days: "commit.filter.date.last30Days",
};

/** The localized name of a Date preset. */
export function datePresetLabel(preset: LogDatePreset): string {
    return t(PRESET_KEYS[preset]);
}

/** The users the User filter names, "me" first, as its button and text field show them. */
export function userFilterValues(filters: CommitLogFilters): string[] {
    return [...(filters.me ? [t("commit.filter.user.me")] : []), ...filters.authors];
}

/**
 * An author with a comma or a quote, or one named like the user's own word, is quoted, CSV style,
 * so that reading it back keeps it whole and an author.
 */
function quoteAuthorEntry(value: string): string {
    return /[",]/.test(value) || isMeEntry(value.trim()) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** The User filter as its text field holds it: names or emails separated by commas. */
export function formatUserFilterInput(filters: CommitLogFilters): string {
    const me = filters.me ? [t("commit.filter.user.me")] : [];
    return [...me, ...filters.authors.map(quoteAuthorEntry)].join(", ");
}

/**
 * Splits the User filter's text at the commas outside double quotes, unquoting the entries, and
 * says which held quotes.
 */
function splitUserEntries(text: string): { value: string; quoted: boolean }[] {
    const entries: { value: string; quoted: boolean }[] = [];
    let entry = "";
    let quoted = false;
    let hadQuotes = false;
    for (let index = 0; index < text.length; index++) {
        const char = text[index];
        if (char === '"' && quoted && text[index + 1] === '"') {
            entry += '"';
            index++;
        } else if (char === '"') {
            quoted = !quoted;
            hadQuotes = true;
        } else if (char === "," && !quoted) {
            entries.push({ value: entry, quoted: hadQuotes });
            entry = "";
            hadQuotes = false;
        } else {
            entry += char;
        }
    }
    entries.push({ value: entry, quoted: hadQuotes });
    return entries;
}

/**
 * Reads the User filter's text field: comma-separated names or emails, where an unquoted "me" (or
 * this locale's word for it) stands for the user and a name with a comma is in double quotes.
 * Blank entries and repeats are dropped.
 */
export function parseUserFilterInput(text: string): { authors: string[]; me: boolean } {
    const authors: string[] = [];
    let me = false;
    const seen = new Set<string>();
    for (const entry of splitUserEntries(text)) {
        const value = entry.value.trim();
        if (!value) continue;
        if (!entry.quoted && isMeEntry(value)) {
            me = true;
            continue;
        }
        const key = value.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        authors.push(value);
    }
    return { authors, me };
}

/** The text the User filter matches for a listed author: the name, or the email without one. */
export function authorFilterValue(author: LogAuthor): string {
    return author.name || author.email;
}

/** Whether a User filter entry names a listed author: their name or email, without case. */
export function namesAuthor(value: string, author: LogAuthor): boolean {
    const key = value.toLowerCase();
    return (
        (author.name !== "" && author.name.toLowerCase() === key) ||
        (author.email !== "" && author.email.toLowerCase() === key)
    );
}

/** Whether a listed author is one the User filter names. */
export function isFilteredAuthor(filters: CommitLogFilters, author: LogAuthor): boolean {
    return filters.authors.some((value) => namesAuthor(value, author));
}

function pad(value: number): string {
    return String(value).padStart(2, "0");
}

/** A calendar day in this webview's time zone, as `<input type="date">` writes it. */
export function formatLocalDay(instantMs: number): string {
    const date = new Date(instantMs);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function parseLocalDay(day: string): { year: number; month: number; date: number } | null {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    if (!match) return null;
    const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const probe = new Date(year, month - 1, date);
    if (probe.getFullYear() !== year || probe.getMonth() !== month - 1) return null;
    if (probe.getDate() !== date) return null;
    return { year, month, date };
}

/**
 * The first millisecond of a calendar day here, or `undefined` for anything but a valid day. It is
 * never before 1970, which the host refuses: 1 January 1970 starts before it east of UTC.
 */
export function localDayStart(day: string): number | undefined {
    const parts = parseLocalDay(day);
    return parts
        ? Math.max(0, new Date(parts.year, parts.month - 1, parts.date).getTime())
        : undefined;
}

/** The last millisecond of a calendar day here, so a range that ends on it includes all of it. */
export function localDayEnd(day: string): number | undefined {
    const parts = parseLocalDay(day);
    return parts ? new Date(parts.year, parts.month - 1, parts.date + 1).getTime() - 1 : undefined;
}

/** What the Date filter's button shows after "Date:". */
export function dateFilterValue(date: LogDateFilter): string {
    if (date.kind === "preset") return datePresetLabel(date.preset);
    const since = date.since === undefined ? undefined : formatLocalDay(date.since);
    const until = date.until === undefined ? undefined : formatLocalDay(date.until);
    if (since && until) return t("commit.filter.date.between", { since, until });
    if (since) return t("commit.filter.date.since", { date: since });
    return t("commit.filter.date.until", { date: until ?? "" });
}

/** Whether any of a filtered list's rows were left out: its search text or its log filters. */
export function listIsFiltered(filterText: string, filters: CommitLogFilters | undefined): boolean {
    return (
        filterText.length >= COMMIT_SEARCH_MIN_LENGTH || (filters ? hasLogFilters(filters) : false)
    );
}

/**
 * Parents the graph draws as short stubs. A filtered list leaves most parents out, and a lane run
 * to each would fill the graph with lines to nowhere; so there, a parent the list does not hold is
 * a stub, like a compared side's boundary. A parent on a page loaded later joins its lane then.
 */
export function graphStubParents(
    commits: readonly Pick<Commit, "hash" | "parentHashes">[],
    filtered: boolean,
    boundary: readonly string[] | undefined,
): ReadonlySet<string> | undefined {
    if (!filtered) return boundary?.length ? new Set(boundary) : undefined;
    const listed = new Set(commits.map((commit) => commit.hash));
    const stubs = new Set(boundary ?? []);
    for (const commit of commits) {
        for (const parent of commit.parentHashes) {
            if (!listed.has(parent)) stubs.add(parent);
        }
    }
    return stubs.size > 0 ? stubs : undefined;
}
