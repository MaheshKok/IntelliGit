// Git reads behind the Files view of "Compare with Current": the files the listed side changed
// since the two branches diverged. The listed tip is compared with the merge base, as
// `git diff <current>...<selected>` and a pull request's changed files are, so the list holds
// exactly what the Log view's commits changed. Every read compares two trees by object ID and
// never touches the index or the working tree.

import type { GitExecutor } from "./executor";
import { parseCommitNameStatus, type CommitNameStatusRecord } from "./parsers";
import { parseNulNumstat } from "./workingFileStats";

/** Most files one comparison lists; the rest are counted as cut off, never guessed at. */
export const COMPARE_FILE_LIMIT = 10_000;
/** Bounds the list's Git output, so a comparison that touches every file cannot stall the host. */
export const COMPARE_FILES_MAX_BYTES = 8 * 1024 * 1024;
/** Most listed files one line-count read covers. */
export const MAX_COMPARE_FILE_STATS_PATHS = 32;
/** Most pathspec bytes one line-count read passes, well inside every platform's argument limit. */
export const MAX_COMPARE_FILE_STATS_PATH_BYTES = 16 * 1024;
const COMPARE_FILE_STATS_MAX_BYTES = 1024 * 1024;

const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/**
 * Passes listed names back exactly as Git listed them: on macOS Git otherwise composes each path
 * argument, which then misses a name a tree stores decomposed.
 */
const LISTED_NAMES = ["-c", "core.precomposeUnicode=false"];
const RENAME_SKIPPED = /rename detection was skipped/i;

/** One file the listed side changed since the merge base. */
export type CompareFileEntry = CommitNameStatusRecord;

/** The files the listed side changed, at most {@link COMPARE_FILE_LIMIT} of them. */
export interface CompareFileList {
    readonly files: CompareFileEntry[];
    /** More files changed than the list holds. */
    readonly truncated: boolean;
    /** Git skipped inexact rename detection because too many files changed. */
    readonly renameDetectionSkipped: boolean;
}

/** Line counts of one listed file; a binary file counts zero lines. */
export interface CompareFileStat {
    readonly additions: number;
    readonly deletions: number;
}

/** Rejects anything but a full object ID before it reaches a Git argument list. */
function assertFullObjectId(value: string, label: string): void {
    if (!FULL_OID.test(value)) throw new Error(`Invalid ${label} object ID for a comparison.`);
}

/**
 * Resolves the merge base of two commits, or `undefined` when they share no history. With
 * several merge bases Git names one, and the list and every diff opened from it use that one.
 */
export async function readMergeBase(
    executor: Pick<GitExecutor, "runBinary">,
    left: string,
    right: string,
    signal?: AbortSignal,
): Promise<string | undefined> {
    assertFullObjectId(left, "left");
    assertFullObjectId(right, "right");
    const result = await executor.runBinary(["merge-base", left, right], {
        signal,
        expectedExitCodes: [0, 1],
        maxOutputBytes: 128,
    });
    if (result.exitCode === 1) return undefined;
    const id = result.stdout.toString("utf8").trim();
    if (!FULL_OID.test(id)) throw new Error("Unexpected git merge-base output for a comparison.");
    return id;
}

/**
 * Lists the files `tip` changed since `base`, renames detected. Bounded by output size and file
 * count; `signal` stops the read, which then rejects with an `AbortError`.
 */
export async function readCompareFiles(
    executor: Pick<GitExecutor, "runBinary">,
    base: string,
    tip: string,
    options: { signal?: AbortSignal; limit?: number; maxOutputBytes?: number } = {},
): Promise<CompareFileList> {
    assertFullObjectId(base, "merge base");
    assertFullObjectId(tip, "listed");
    const limit = options.limit ?? COMPARE_FILE_LIMIT;
    const result = await executor.runBinary(
        ["diff-tree", "-r", "--name-status", "-M", "-z", base, tip, "--"],
        {
            signal: options.signal,
            maxOutputBytes: options.maxOutputBytes ?? COMPARE_FILES_MAX_BYTES,
            // The rename warning is matched in English, as with `UNTRANSLATED_GIT_ENV`; this module
            // is imported by `operations.ts`, so it does not import that constant back.
            env: { LC_ALL: "C" },
        },
    );
    const records = parseCommitNameStatus(result.stdout.toString("utf8"));
    // The last record of a cut-off read may be cut off itself.
    if (result.truncated) records.pop();
    return {
        files: records.slice(0, limit),
        truncated: result.truncated || records.length > limit,
        renameDetectionSkipped: RENAME_SKIPPED.test(result.stderr.toString("utf8")),
    };
}

/** Pathspec bytes a line-count read passes for `entry`, its rename source included. */
export function compareFileStatsPathBytes(entry: CompareFileEntry): number {
    return (
        Buffer.byteLength(entry.path) +
        1 +
        (entry.oldPath === undefined ? 0 : Buffer.byteLength(entry.oldPath) + 1)
    );
}

/**
 * Reads line counts for at most {@link MAX_COMPARE_FILE_STATS_PATHS} listed files, keyed by
 * path. A renamed file is counted between exactly its listed source and destination, since rename
 * detection run again over paths that hold a folder can pick another source. Other files are read
 * together without rename detection, so two unrelated rows of one request are never paired.
 */
export async function readCompareFileStats(
    executor: Pick<GitExecutor, "runBinary">,
    base: string,
    tip: string,
    entries: readonly CompareFileEntry[],
    signal?: AbortSignal,
): Promise<Map<string, CompareFileStat>> {
    assertFullObjectId(base, "merge base");
    assertFullObjectId(tip, "listed");
    if (entries.length > MAX_COMPARE_FILE_STATS_PATHS)
        throw new Error("Too many files in one line-count request.");
    const bytes = entries.reduce((sum, entry) => sum + compareFileStatsPathBytes(entry), 0);
    if (bytes > MAX_COMPARE_FILE_STATS_PATH_BYTES && entries.length > 1)
        throw new Error("Too many path bytes in one line-count request.");
    const numstat = async (args: string[]): Promise<Map<string, CompareFileStat>> => {
        signal?.throwIfAborted();
        const result = await executor.runBinary(args, {
            signal,
            maxOutputBytes: COMPARE_FILE_STATS_MAX_BYTES,
        });
        if (result.truncated) throw new Error("Git line counts exceeded their output budget.");
        return parseNulNumstat(result.stdout.toString("utf8"));
    };
    // One Git run at a time: `runBinary` does not pass through the executor's process limit.
    const plainEntries = entries.filter((entry) => entry.oldPath === undefined);
    const plain = plainEntries.length
        ? await numstat([
              ...LISTED_NAMES,
              "--literal-pathspecs",
              "diff-tree",
              "-r",
              "--numstat",
              "-z",
              base,
              tip,
              "--",
              ...plainEntries.map((entry) => entry.path),
          ])
        : new Map<string, CompareFileStat>();
    const renamed = new Map<string, CompareFileStat>();
    const renamedEntries = entries.filter((entry) => entry.oldPath !== undefined);
    // A submodule has no file content to diff (Git refuses the blob read), so it counts 0/0. Git
    // pairs a rename only between two entries of one kind, so the listed side alone tells.
    const submodules = new Set<string>();
    if (renamedEntries.length) {
        signal?.throwIfAborted();
        const listed = await executor.runBinary(
            [
                ...LISTED_NAMES,
                "--literal-pathspecs",
                "ls-tree",
                "-z",
                "--full-tree",
                tip,
                "--",
                ...renamedEntries.map((entry) => entry.path),
            ],
            { signal, maxOutputBytes: COMPARE_FILE_STATS_MAX_BYTES },
        );
        if (listed.truncated) throw new Error("Git tree entries exceeded their output budget.");
        for (const record of listed.stdout.toString("utf8").split("\0")) {
            const tab = record.indexOf("\t");
            if (tab > 0 && record.startsWith("160000 commit "))
                submodules.add(record.slice(tab + 1));
        }
    }
    for (const entry of renamedEntries) {
        if (submodules.has(entry.path)) {
            renamed.set(entry.path, { additions: 0, deletions: 0 });
            continue;
        }
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        const counts = await numstat([
            ...LISTED_NAMES,
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--numstat",
            "-z",
            `${base}:${entry.oldPath}`,
            `${tip}:${entry.path}`,
        ]);
        for (const [path, counted] of counts) renamed.set(path, counted);
    }
    const stats = new Map<string, CompareFileStat>();
    for (const entry of entries) {
        const counted = (entry.oldPath === undefined ? plain : renamed).get(entry.path);
        stats.set(entry.path, counted ?? { additions: 0, deletions: 0 });
    }
    return stats;
}
