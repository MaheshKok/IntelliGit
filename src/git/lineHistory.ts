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
    /** Set when that side's last line ends the file without a line break. */
    beforeNoFinalNewline?: boolean;
    afterNoFinalNewline?: boolean;
    /** Absent when the range did not exist in the parent, as in the commit that added it. */
    oldRange?: LineRange;
    newRange?: LineRange;
}

/**
 * Where a saved-file range sits in the last commit, or why it has no history. `encoding` is the
 * one the committed text was read in, which the range patches are read in too.
 */
export type CommittedLineRange =
    | { status: "found"; ref: string; range: LineRange; moved: boolean; encoding: string }
    | { status: "uncommitted-file" }
    | { status: "uncommitted-lines" }
    | { status: "lone-cr" }
    | { status: "symlink" }
    | { status: "filtered" }
    | { status: "utf16" };

/** How the editor read the saved file: its encoding name and a decoder for it. */
export interface SavedTextEncoding {
    encoding: string;
    decode: (bytes: Uint8Array) => Promise<string>;
}

/** The value of a Git attribute for one path, or undefined when it is unspecified or unset. */
function attributeValue(output: string, attribute: string): string | undefined {
    const fields = output.split("\0");
    for (let index = 0; index + 2 < fields.length; index += 3) {
        if (fields[index + 1] !== attribute) continue;
        const value = fields[index + 2];
        return value === "unspecified" || value === "unset" ? undefined : value;
    }
    return undefined;
}

/**
 * Finds the lines of the last commit that a range of the saved file came from.
 *
 * `git log -L` only accepts line numbers of its start revision, so local edits above or inside
 * the range are mapped by diffing `savedLines` (the caller's one snapshot of the saved file)
 * against the committed file in memory. Neither Git's diff settings nor diff attributes, nor a
 * save in the meantime, can change that answer. Lines that exist only locally are dropped; a
 * range made entirely of them has no history. Editors also end a line at a lone CR, which Git
 * does not, so such a committed file has no line history Git could answer for.
 *
 * The committed bytes are read in the encoding the saved lines were read with, or as UTF-8 when
 * `working-tree-encoding` makes Git store them so. Git counts lines by the byte 0x0A, which a
 * file stored as UTF-16 can hold inside a character, and keeps the stored form of a file that a
 * filter (such as Git LFS) or a symbolic link stands for, so those have no line history that
 * matches the editor's lines.
 */
export async function resolveCommittedLineRange(
    executor: Pick<GitExecutor, "run" | "runBinary">,
    filePath: string,
    range: LineRange,
    savedLines: readonly string[],
    saved: SavedTextEncoding,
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
    const [mode, , id] = blob.slice(0, blob.indexOf("\t")).split(" ");
    if (mode === "120000") return { status: "symlink" };
    const attributes = await executor.run([
        "check-attr",
        "-z",
        "filter",
        "working-tree-encoding",
        "--",
        filePath,
    ]);
    if (attributeValue(attributes, "filter") !== undefined) return { status: "filtered" };
    const storedAsUtf8 = attributeValue(attributes, "working-tree-encoding") !== undefined;
    if (!storedAsUtf8 && /^utf16(le|be)$/i.test(saved.encoding)) return { status: "utf16" };
    const bytes = (await executor.runBinary(["cat-file", "blob", assertHistoryObjectId(id)]))
        .stdout;
    const committed = storedAsUtf8
        ? Buffer.from(bytes).toString("utf8")
        : await saved.decode(bytes);
    if (/\r(?!\n)/.test(committed)) return { status: "lone-cr" };
    const mapped = mapLineRangeToOlder(diffLineHunks(splitTextLines(committed), savedLines), range);
    if (!mapped.range) return { status: "uncommitted-lines" };
    return {
        status: "found",
        ref,
        range: mapped.range,
        moved: mapped.changed,
        encoding: storedAsUtf8 ? "utf8" : saved.encoding,
    };
}

/**
 * Reads newest-first commits that changed a line range, following the lines through edits
 * above them and through file renames.
 *
 * Git walks incrementally without parent rewriting, so `--max-count` stops the walk after the
 * page instead of after the whole history. A longer page reruns from the same immutable commit,
 * because the range of an older commit depends on every newer one. Patches stay raw text here;
 * only metadata and the file names of each record are read. `decode` reads the hunks of a file
 * not stored as UTF-8; commit fields and file names are UTF-8 either way.
 */
export async function getLineHistory(
    executor: Pick<GitExecutor, "runBinary">,
    options: {
        filePath: string;
        range: LineRange;
        ref: string;
        limit: number;
        signal?: AbortSignal;
        decode?: (bytes: Uint8Array) => Promise<string>;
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
    if (options.decode) await decodePatchHunks(result.stdout, parsed, options.decode);
    const entries = parsed.entries.slice(0, limit);
    await decorateHistoryRefs(executor, entries, options.signal);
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
 * Reads each record's hunks again from Git's bytes with `decode`, keeping its UTF-8 file header.
 * Records start at the same `\n` + mark bytes in both readings, and the entries are in record
 * order.
 */
async function decodePatchHunks(
    output: Buffer,
    parsed: { entries: FileHistoryEntry[]; patches: Map<string, string> },
    decode: (bytes: Uint8Array) => Promise<string>,
): Promise<void> {
    const mark = Buffer.from(`\n${RECORD_MARK}`, "utf8");
    const starts: number[] = output[0] === RECORD_MARK.charCodeAt(0) ? [0] : [];
    for (let index = output.indexOf(mark); index >= 0; index = output.indexOf(mark, index + 1)) {
        starts.push(index + 1);
    }
    for (const [index, entry] of parsed.entries.entries()) {
        const end = starts[index + 1] ?? output.length;
        const metadataEnd = output.indexOf(0x0a, starts[index]);
        if (metadataEnd < 0 || metadataEnd >= end) continue;
        const patch = output.subarray(metadataEnd + 1, end);
        const startsWithHunk = patch.subarray(0, 3).toString("utf8") === "@@ ";
        const hunks = startsWithHunk ? 0 : patch.indexOf("\n@@ ") + 1;
        if (!startsWithHunk && hunks === 0) continue;
        parsed.patches.set(
            entry.hash,
            patch.subarray(0, hunks).toString("utf8") + (await decode(patch.subarray(hunks))),
        );
    }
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
    sides: Omit<LineRangeChange, "oldRange" | "newRange">,
): number {
    let oldLeft = counts.old;
    let newLeft = counts.new;
    // A no-newline marker can follow the hunk's last counted line, so it is read too.
    while (
        index + 1 < lines.length &&
        (oldLeft > 0 || newLeft > 0 || lines[index + 1].startsWith("\\"))
    ) {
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
        } else if (marker === "\\") {
            // "\ No newline at end of file" follows the last line of each side that lacks one.
            const previous = lines[index][0];
            if (previous !== "+") sides.beforeNoFinalNewline = true;
            if (previous !== "-") sides.afterNoFinalNewline = true;
        } else {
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
    const sides: Omit<LineRangeChange, "oldRange" | "newRange"> = { before: [], after: [] };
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
