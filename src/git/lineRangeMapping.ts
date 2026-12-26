import { diffLinesFair } from "../mergeEditor/lineDiff";

/** One-based, inclusive line numbers of one file version. */
export interface LineRange {
    startLine: number;
    endLine: number;
}

/**
 * One changed region in unified-diff numbering. A zero count means an empty region placed
 * after the given line, exactly as `git diff -U0` writes it.
 */
export interface LineHunk {
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
}

/** Where one line of the newer version sits in the older version. */
type MappedLine =
    | { kind: "same"; line: number }
    | { kind: "changed"; startLine: number; endLine: number }
    | { kind: "inserted"; afterLine: number };

/** Rejects line ranges that Git's `-L` would refuse or that cannot come from an editor. */
export function assertLineRange(range: LineRange): void {
    if (
        !Number.isSafeInteger(range.startLine) ||
        !Number.isSafeInteger(range.endLine) ||
        range.startLine < 1 ||
        range.endLine < range.startLine
    ) {
        throw new Error(`Invalid line range: ${range.startLine}-${range.endLine}`);
    }
}

/** Reads only the hunk headers of a zero-context unified diff; content lines are skipped. */
export function parseZeroContextHunks(diff: string): LineHunk[] {
    const hunks: LineHunk[] = [];
    for (const match of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
        hunks.push({
            oldStart: Number(match[1]),
            oldCount: match[2] === undefined ? 1 : Number(match[2]),
            newStart: Number(match[3]),
            newCount: match[4] === undefined ? 1 : Number(match[4]),
        });
    }
    return hunks;
}

/** Splits text the way editors number lines: CRLF, CR and LF all end a line. */
export function splitTextLines(text: string): string[] {
    if (!text) return [];
    const lines = text.split(/\r\n|\r|\n/);
    if (lines.at(-1) === "") lines.pop();
    return lines;
}

/**
 * Line-diffs two versions into unified-diff hunks. Unchanged leading and trailing lines are
 * removed first, so the usual local edit costs only a scan of both texts.
 */
export function diffLineHunks(
    oldLines: readonly string[],
    newLines: readonly string[],
): LineHunk[] {
    let prefix = 0;
    const shortest = Math.min(oldLines.length, newLines.length);
    while (prefix < shortest && oldLines[prefix] === newLines[prefix]) prefix++;
    let suffix = 0;
    while (
        suffix < shortest - prefix &&
        oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
        suffix++;
    }
    const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
    const newMiddle = newLines.slice(prefix, newLines.length - suffix);
    const hunks: LineHunk[] = [];
    let oldCursor = 0;
    let newCursor = 0;
    const addGap = (oldEnd: number, newEnd: number) => {
        const oldCount = oldEnd - oldCursor;
        const newCount = newEnd - newCursor;
        if (oldCount === 0 && newCount === 0) return;
        hunks.push({
            oldStart: prefix + oldCursor + (oldCount > 0 ? 1 : 0),
            oldCount,
            newStart: prefix + newCursor + (newCount > 0 ? 1 : 0),
            newCount,
        });
    };
    for (const equal of diffLinesFair(oldMiddle, newMiddle)) {
        addGap(equal.start1, equal.start2);
        oldCursor = equal.end1;
        newCursor = equal.end2;
    }
    addGap(oldMiddle.length, newMiddle.length);
    return hunks;
}

/** Locates one newer-version line in the older version through ordered hunks. */
function mapLine(hunks: readonly LineHunk[], line: number): MappedLine {
    let delta = 0;
    for (const hunk of hunks) {
        const firstNew = hunk.newCount > 0 ? hunk.newStart : hunk.newStart + 1;
        if (line < firstNew) break;
        if (line < hunk.newStart + hunk.newCount) {
            return hunk.oldCount > 0
                ? {
                      kind: "changed",
                      startLine: hunk.oldStart,
                      endLine: hunk.oldStart + hunk.oldCount - 1,
                  }
                : { kind: "inserted", afterLine: hunk.oldStart };
        }
        const nextOld = hunk.oldCount > 0 ? hunk.oldStart + hunk.oldCount : hunk.oldStart + 1;
        const nextNew = hunk.newCount > 0 ? hunk.newStart + hunk.newCount : hunk.newStart + 1;
        delta = nextOld - nextNew;
    }
    return { kind: "same", line: line + delta };
}

/**
 * Maps a range of the newer version to the older version. A changed line widens the result to
 * its whole replaced region; lines that exist only in the newer version are dropped. `range` is
 * undefined when no selected line exists in the older version, and `changed` reports whether
 * any hunk touched or moved the range.
 */
export function mapLineRangeToOlder(
    hunks: readonly LineHunk[],
    range: LineRange,
): { range?: LineRange; changed: boolean } {
    assertLineRange(range);
    const start = mapLine(hunks, range.startLine);
    const end = mapLine(hunks, range.endLine);
    const startLine =
        start.kind === "same"
            ? start.line
            : start.kind === "changed"
              ? start.startLine
              : start.afterLine + 1;
    const endLine =
        end.kind === "same" ? end.line : end.kind === "changed" ? end.endLine : end.afterLine;
    // A deletion between selected lines always moves the end; an equal-sized edit moves nothing.
    const changed =
        startLine !== range.startLine ||
        endLine !== range.endLine ||
        hunks.some(
            (hunk) =>
                hunk.newCount > 0 &&
                hunk.newStart <= range.endLine &&
                hunk.newStart + hunk.newCount - 1 >= range.startLine,
        );
    return startLine <= endLine ? { range: { startLine, endLine }, changed } : { changed };
}
