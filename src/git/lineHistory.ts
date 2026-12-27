import type { GitExecutor } from "./executor";
import {
    HISTORY_COMMIT_FIELDS,
    HISTORY_COMMIT_FORMAT,
    assertHistoryLimit,
    assertHistoryObjectId,
    assertHistoryPath,
    decorateHistoryRefs,
    readHistoryCommit,
} from "./fileHistory";
import type { FileHistoryEntry } from "./fileHistoryTypes";
import {
    assertLineRange,
    diffLineHunks,
    mapLineRangeToOlder,
    splitTextLines,
    type LineRange,
} from "./lineRangeMapping";

/**
 * Byte budget for one page of `git log -L` output. Line-level log prints the whole tracked range
 * for every listed commit, so a wide range over a long page is the only way to get near it.
 */
const MAX_LINE_HISTORY_BYTES = 64 * 1024 * 1024;

/** Separates records; a patch line never starts with it, so it can only open a commit line. */
const RECORD_MARK = "\x1e";

/** One page of line-level history. */
export interface LineHistoryPage {
    entries: FileHistoryEntry[];
    /** Raw range patch per listed commit, kept unparsed until that commit is previewed. */
    patches: Map<string, string>;
    hasMore: boolean;
    /** Git's output exceeded the byte budget, so the page ends early and cannot be extended. */
    truncated: boolean;
}

/** The selected range as it was before and after one commit. */
export interface LineRangeChange {
    before: string[];
    after: string[];
    /** Absent when the range did not exist in the parent, as in the commit that added it. */
    oldRange?: LineRange;
    newRange?: LineRange;
}

/** Where a saved-file range sits in the last commit, or why it has no history. */
export type CommittedLineRange =
    | { status: "found"; ref: string; range: LineRange; moved: boolean }
    | { status: "uncommitted-file" }
    | { status: "uncommitted-lines" };

/**
 * Finds the lines of the last commit that a range of the saved file came from.
 *
 * `git log -L` only accepts line numbers of its start revision, so local edits above or inside
 * the range are mapped by diffing `savedLines` (the caller's one snapshot of the saved file)
 * against the committed file in memory. Neither Git's diff settings nor diff attributes, nor a
 * save in the meantime, can change that answer. Lines that exist only locally are dropped; a
 * range made entirely of them has no history. The result is in Git's own line numbers.
 */
export async function resolveCommittedLineRange(
    executor: Pick<GitExecutor, "run" | "runBinary">,
    filePath: string,
    range: LineRange,
    savedLines: readonly string[],
): Promise<CommittedLineRange> {
    assertHistoryPath(filePath);
    assertLineRange(range);
    const head = await executor.runBinary(
        ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"],
        { expectedExitCodes: [0, 1] },
    );
    if (head.exitCode !== 0) return { status: "uncommitted-file" };
    const ref = assertHistoryObjectId(head.stdout.toString("utf8").trim());
    const tree = await executor.run([
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        "--full-tree",
        ref,
        "--",
        filePath,
    ]);
    const blob = tree.split("\0").find((record) => {
        const tab = record.indexOf("\t");
        return tab > 0 && record.slice(tab + 1) === filePath && record.split(" ")[1] === "blob";
    });
    if (!blob) return { status: "uncommitted-file" };
    const objectId = assertHistoryObjectId(blob.slice(0, blob.indexOf("\t")).split(" ")[2]);
    const committed = (await executor.runBinary(["cat-file", "blob", objectId])).stdout.toString(
        "utf8",
    );
    const mapped = mapLineRangeToOlder(diffLineHunks(splitTextLines(committed), savedLines), range);
    if (!mapped.range) return { status: "uncommitted-lines" };
    return {
        status: "found",
        ref,
        range: gitLineRange(committed, mapped.range),
        moved: mapped.changed,
    };
}

/**
 * Editors also end a line at a lone CR, but Git counts only LF. Translates an editor range of
 * `text` into Git's numbering, which differs only where a lone CR ends a line.
 */
function gitLineRange(text: string, range: LineRange): LineRange {
    if (!/\r(?!\n)/.test(text)) return range;
    const breaks = /\r\n|\r|\n/g;
    let gitLine = 1;
    let startLine = 1;
    // An editor line never spans a Git line break, so the Git line it starts on holds all of it.
    for (let editorLine = 1; ; editorLine++) {
        if (editorLine === range.startLine) startLine = gitLine;
        const match = editorLine === range.endLine ? null : breaks.exec(text);
        if (!match) return { startLine, endLine: gitLine };
        if (match[0] !== "\r") gitLine++;
    }
}

/**
 * Reads newest-first commits that changed a line range, following the lines through edits
 * above them and through file renames.
 *
 * Git walks incrementally without parent rewriting, so `--max-count` stops the walk after the
 * page instead of after the whole history. A longer page reruns from the same immutable commit,
 * because the range of an older commit depends on every newer one. Patches stay raw text here;
 * only metadata and the file names of each record are read.
 */
export async function getLineHistory(
    executor: Pick<GitExecutor, "run" | "runBinary">,
    options: {
        filePath: string;
        range: LineRange;
        ref: string;
        limit: number;
        signal?: AbortSignal;
    },
): Promise<LineHistoryPage> {
    const { filePath, range, limit } = options;
    assertHistoryPath(filePath);
    assertLineRange(range);
    assertHistoryLimit(limit);
    const ref = assertHistoryObjectId(options.ref);
    const result = await executor.runBinary(
        [
            "log",
            `-L${range.startLine},${range.endLine}:${filePath}`,
            "--find-renames",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            // A `-diff` attribute must not turn the range patches into "Binary files differ".
            "--text",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--no-decorate",
            "--no-show-signature",
            "--encoding=UTF-8",
            `--format=${RECORD_MARK}${HISTORY_COMMIT_FORMAT}`,
            `--max-count=${limit + 1}`,
            "--end-of-options",
            ref,
            // An empty pathspec list keeps a file named like the revision from making it ambiguous.
            "--",
        ],
        { signal: options.signal, maxOutputBytes: MAX_LINE_HISTORY_BYTES },
    );
    const parsed = parseLineHistory(result.stdout.toString("utf8"), filePath, result.truncated);
    const entries = parsed.entries.slice(0, limit);
    await decorateHistoryRefs(executor, entries);
    return {
        entries,
        patches: parsed.patches,
        hasMore: parsed.entries.length > limit,
        truncated: result.truncated && parsed.entries.length <= limit,
    };
}

/**
 * Splits line-log output into commit records. A truncated stream drops its last record, whose
 * patch or metadata may be cut. Merges that only carry the range from a parent have no patch;
 * they keep the newer record's name, as file history does between renames.
 */
export function parseLineHistory(
    output: string,
    filePath: string,
    truncated = false,
): { entries: FileHistoryEntry[]; patches: Map<string, string> } {
    const starts: number[] = [];
    if (output.startsWith(RECORD_MARK)) starts.push(0);
    for (
        let index = output.indexOf(`\n${RECORD_MARK}`);
        index >= 0;
        index = output.indexOf(`\n${RECORD_MARK}`, index + 1)
    ) {
        starts.push(index + 1);
    }
    const count = truncated ? starts.length - 1 : starts.length;
    const entries: FileHistoryEntry[] = [];
    const patches = new Map<string, string>();
    let historicalPath = filePath;
    for (let index = 0; index < count; index++) {
        const start = starts[index];
        const recordEnd = starts[index + 1] ?? output.length;
        const metadataEnd = output.indexOf("\n", start);
        const hasPatch = metadataEnd >= 0 && metadataEnd < recordEnd;
        const fields = output
            .slice(start + RECORD_MARK.length, hasPatch ? metadataEnd : recordEnd)
            .split("\0");
        if (fields.length !== HISTORY_COMMIT_FIELDS) {
            throw new Error("Malformed Git line history metadata");
        }
        const commit = readHistoryCommit(fields, 0);
        const patch = hasPatch ? output.slice(metadataEnd + 1, recordEnd) : "";
        const paths = readPatchPaths(patch);
        const pathAtRevision = paths?.newPath ?? historicalPath;
        const entry: FileHistoryEntry = {
            ...commit,
            pathAtRevision,
            status:
                paths?.oldPath === null
                    ? "added"
                    : paths?.oldPath !== undefined && paths.oldPath !== pathAtRevision
                      ? "renamed"
                      : "modified",
        };
        if (entry.status === "renamed") entry.previousPath = paths?.oldPath ?? undefined;
        entries.push(entry);
        patches.set(commit.hash, patch);
        historicalPath = entry.previousPath ?? pathAtRevision;
    }
    return { entries, patches };
}

/**
 * Reads the file names of the first file header before its hunks. `oldPath` is null for
 * `/dev/null`. Older Git writes these names raw; newer diff output may C-quote them and adds a
 * tab after a name with a space.
 */
function readPatchPaths(patch: string): { oldPath?: string | null; newPath?: string } | undefined {
    const hunk = patch.search(/^@@ /m);
    const header = (hunk < 0 ? patch : patch.slice(0, hunk)).split("\n");
    let oldPath: string | null | undefined;
    let newPath: string | undefined;
    for (const line of header) {
        if (line === "--- /dev/null") oldPath = null;
        else if (line.startsWith("--- ")) oldPath = decodeDiffPath(line.slice(4), "a/");
        else if (line.startsWith("+++ ")) newPath = decodeDiffPath(line.slice(4), "b/");
    }
    return oldPath === undefined && newPath === undefined ? undefined : { oldPath, newPath };
}

/** Removes Git's side prefix from a raw or C-quoted diff header name. */
function decodeDiffPath(raw: string, prefix: string): string | undefined {
    let name = raw;
    if (name.startsWith('"')) name = unquoteCStyle(name);
    else if (name.endsWith("\t") && name.includes(" ")) name = name.slice(0, -1);
    return name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
}

/** Decodes Git's C-style quoting, including octal escapes of UTF-8 bytes. */
function unquoteCStyle(quoted: string): string {
    const escapes: Record<string, number> = {
        a: 7,
        b: 8,
        t: 9,
        n: 10,
        v: 11,
        f: 12,
        r: 13,
        '"': 34,
        "\\": 92,
    };
    const bytes: number[] = [];
    const body = quoted.endsWith('"') ? quoted.slice(1, -1) : quoted.slice(1);
    for (let index = 0; index < body.length; index++) {
        // A whole code point, so an unescaped character outside the BMP keeps both halves.
        const char = String.fromCodePoint(body.codePointAt(index) ?? 0);
        if (char !== "\\") {
            bytes.push(...Buffer.from(char, "utf8"));
            index += char.length - 1;
            continue;
        }
        const next = body[index + 1] ?? "";
        const octal = /^[0-3][0-7]{2}/.exec(body.slice(index + 1, index + 4));
        if (octal) {
            bytes.push(Number.parseInt(octal[0], 8));
            index += 3;
        } else {
            bytes.push(escapes[next] ?? next.charCodeAt(0));
            index += 1;
        }
    }
    return Buffer.from(bytes).toString("utf8");
}

/**
 * Copies one hunk's lines into the two sides, starting after its header at `index`. Hunk counts
 * decide where content ends, so blank context lines written without their leading space still
 * count. Returns the index of the hunk's last line.
 */
function readHunkLines(
    lines: readonly string[],
    index: number,
    counts: { old: number; new: number },
    sides: { before: string[]; after: string[] },
): number {
    let oldLeft = counts.old;
    let newLeft = counts.new;
    while ((oldLeft > 0 || newLeft > 0) && index + 1 < lines.length) {
        const line = lines[index + 1];
        const marker = line[0];
        const context = (marker === " " || line === "") && oldLeft > 0 && newLeft > 0;
        if (marker === "-" && oldLeft > 0) {
            sides.before.push(line.slice(1));
            oldLeft--;
        } else if (marker === "+" && newLeft > 0) {
            sides.after.push(line.slice(1));
            newLeft--;
        } else if (context) {
            sides.before.push(line.slice(1));
            sides.after.push(line.slice(1));
            oldLeft--;
            newLeft--;
        } else if (marker !== "\\") {
            break;
        }
        index++;
    }
    return index;
}

/** Widens a range to cover a hunk side that starts at `start` and spans `count` lines. */
function extendRange(range: LineRange | undefined, start: number, count: number) {
    if (count <= 0) return range;
    return { startLine: range?.startLine ?? start, endLine: start + count - 1 };
}

/**
 * Rebuilds the range before and after one commit from its line-log patch, joining hunks when
 * a commit split the range. Returns undefined for a record without hunks, such as a merge.
 */
export function parseLineRangePatch(patch: string): LineRangeChange | undefined {
    const lines = patch.split("\n");
    const sides = { before: [] as string[], after: [] as string[] };
    let oldRange: LineRange | undefined;
    let newRange: LineRange | undefined;
    let found = false;
    for (let index = 0; index < lines.length; index++) {
        const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[index]);
        if (!header) continue;
        found = true;
        const counts = {
            old: header[2] === undefined ? 1 : Number(header[2]),
            new: header[4] === undefined ? 1 : Number(header[4]),
        };
        oldRange = extendRange(oldRange, Number(header[1]), counts.old);
        newRange = extendRange(newRange, Number(header[3]), counts.new);
        index = readHunkLines(lines, index, counts, sides);
    }
    return found ? { ...sides, oldRange, newRange } : undefined;
}
