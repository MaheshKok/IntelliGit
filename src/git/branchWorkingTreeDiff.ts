// Lists the files that differ between a revision and the working tree without the index write
// `git diff <rev>` performs. Plain `git diff <rev>` refreshes stat information and rewrites the
// index under index.lock -- even with GIT_OPTIONAL_LOCKS=0 on Git 2.39 -- so a background read
// could make the user's own commit fail. The answer is assembled from reads that never write:
//
//   revision ↔ working tree = (revision ↔ index) with the paths W whose working-tree content
//   differs from the index recomputed against the working tree.
//
// Outside W the working tree equals the index, so revision ↔ index is already the answer there.
// When every path in W is a plain edit of a file the revision ↔ index side does not pair, the
// answer follows from status alone. Otherwise the working-tree comparison is read once with
// `diff.autoRefreshIndex=false`, which never writes but reports stat-only changes as modified;
// the few results that can be stat-only are confirmed by hashing the working-tree file. Every add,
// delete, rename and copy is then recomputed together, so rename pairing sees exactly the
// candidates `git diff -M <rev>` would.
//
// No working-tree read is limited by pathspec: on Apple Git 2.39 a pathspec makes the working-tree
// diff of a 100,000-file index take up to 4 s even for one path (unpack_trees revisits the
// unmatched entries), while the whole comparison takes about 0.5 s.

import { readFile, readlink } from "node:fs/promises";
import path from "node:path";
import type { GitExecutor } from "./executor";
import { UNTRANSLATED_GIT_ENV } from "./operations";
import { parseNulNumstat } from "./workingFileStats";

/** Status of one file between a revision and the working tree, in Git's name-status letters. */
export type WorkingTreeDiffStatus = "A" | "C" | "D" | "M" | "R" | "T" | "U";

/** One file that differs between the revision and the working tree. */
export interface WorkingTreeDiffEntry {
    /** Working-tree path; the destination of a rename or copy. */
    readonly path: string;
    /** Revision-side path of a rename or copy. */
    readonly oldPath?: string;
    readonly status: WorkingTreeDiffStatus;
}

/** One `--raw` record: modes and objects of both sides plus the entry it describes. */
interface RawDiffRecord extends WorkingTreeDiffEntry {
    readonly srcMode: string;
    readonly dstMode: string;
    readonly srcOid: string;
    readonly dstOid: string;
}

/** Revision ↔ index comparison; reusable while neither the revision nor the index changes. */
export interface RevisionIndexDiff {
    readonly oid: string;
    readonly records: readonly RawDiffRecord[];
    readonly renameDetectionSkipped: boolean;
}

/** The assembled revision ↔ working tree list. */
export interface WorkingTreeDiffResult {
    readonly entries: WorkingTreeDiffEntry[];
    /** Git skipped inexact rename detection because too many files changed. */
    readonly renameDetectionSkipped: boolean;
    /** Paths whose working-tree content differs from the index when the list was read. */
    readonly workingTreePaths: WorkingTreeChanges;
}

/** How status saw a path whose working tree differs from the index. */
export type WorkingTreeChange = "modified" | "typechange" | "other";

/** Tracked paths whose working tree differs from the index, keyed by path. */
export type WorkingTreeChanges = ReadonlyMap<string, WorkingTreeChange>;

/** Line counts of one listed file; binary files count as zero lines. */
export interface WorkingTreeDiffStat {
    readonly additions: number;
    readonly deletions: number;
}

/** One statistics request reads at most this many listed files. */
export const MAX_WORKING_TREE_DIFF_STATS_PATHS = 32;
/** A listing whose raw Git output exceeds this is refused instead of shown incomplete. */
export const MAX_WORKING_TREE_DIFF_OUTPUT_BYTES = 64 * 1024 * 1024;

const NULL_OID = /^0+$/;
const RENAME_SKIPPED = /rename detection was skipped/i;

/** Raised when the list would exceed its output budget; the message is shown as is. */
export class WorkingTreeDiffTooLargeError extends Error {}

/**
 * Reads revision ↔ index for a full commit object name the caller resolved. Never touches the
 * working tree or the index file.
 */
export async function readRevisionIndexDiff(
    executor: Pick<GitExecutor, "runBinary">,
    oid: string,
    signal?: AbortSignal,
): Promise<RevisionIndexDiff> {
    const { records, renameDetectionSkipped } = await readRawDiff(
        executor,
        ["diff", "--cached", ...RAW_DIFF_OPTIONS, "--end-of-options", oid, "--"],
        signal,
    );
    return { oid, records, renameDetectionSkipped };
}

/**
 * Reads the tracked paths whose working-tree content differs from the index.
 *
 * Status refreshes stat information in memory only (the executor runs it without optional
 * locks), so a file whose timestamp alone changed is not reported.
 */
export async function readWorkingTreeChangedPaths(
    executor: Pick<GitExecutor, "runBinary">,
    signal?: AbortSignal,
): Promise<Map<string, WorkingTreeChange>> {
    const result = await executor.runBinary(
        ["status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames"],
        { signal, maxOutputBytes: MAX_WORKING_TREE_DIFF_OUTPUT_BYTES },
    );
    if (result.truncated) throw tooLarge();
    const changed = new Map<string, WorkingTreeChange>();
    const fields = result.stdout.toString("utf8").split("\0");
    for (let index = 0; index < fields.length; index++) {
        const field = fields[index];
        if (!field) continue;
        if (field.length < 4 || field[2] !== " ") throw new Error("Invalid Git status record.");
        const indexState = field[0];
        const workTreeState = field[1];
        // Status is run without renames; a rename record would still carry its source next.
        if (indexState === "R" || indexState === "C") index++;
        const unmerged =
            indexState === "U" ||
            workTreeState === "U" ||
            (indexState === "A" && workTreeState === "A") ||
            (indexState === "D" && workTreeState === "D");
        if (workTreeState === " " && !unmerged) continue;
        changed.set(
            field.slice(3),
            unmerged
                ? "other"
                : workTreeState === "M"
                  ? "modified"
                  : workTreeState === "T"
                    ? "typechange"
                    : "other",
        );
    }
    return changed;
}

/**
 * Assembles revision ↔ working tree from a revision ↔ index read and the paths whose working
 * tree differs from the index. Reads only; never writes the index.
 */
export async function combineWithWorkingTree(
    executor: Pick<GitExecutor, "runBinary">,
    repoRoot: string,
    revisionIndex: RevisionIndexDiff,
    workingTreePaths: WorkingTreeChanges,
    signal?: AbortSignal,
): Promise<WorkingTreeDiffResult> {
    const done = (entries: WorkingTreeDiffEntry[], renameDetectionSkipped: boolean) => ({
        entries: sortEntries(entries.map(toEntry)),
        renameDetectionSkipped,
        workingTreePaths,
    });
    if (workingTreePaths.size === 0)
        return done([...revisionIndex.records], revisionIndex.renameDetectionSkipped);
    const edited = await editedWorkingTreeEntries(
        executor,
        repoRoot,
        revisionIndex,
        workingTreePaths,
        signal,
    );
    if (edited)
        return done(
            [
                ...revisionIndex.records.filter((record) => !workingTreePaths.has(record.path)),
                ...edited,
            ],
            revisionIndex.renameDetectionSkipped,
        );
    const indexChangedPaths = new Set<string>();
    const recomputed = new Set(workingTreePaths.keys());
    for (const record of revisionIndex.records) {
        indexChangedPaths.add(record.path);
        if (record.oldPath !== undefined) indexChangedPaths.add(record.oldPath);
        if (isPairingCandidate(record.status)) {
            recomputed.add(record.path);
            if (record.oldPath !== undefined) recomputed.add(record.oldPath);
        }
    }
    const worktree = await readRawDiff(
        executor,
        [
            // Else a stat-dirty path makes Git rewrite the whole index under index.lock.
            "-c",
            "diff.autoRefreshIndex=false",
            "diff",
            ...RAW_DIFF_OPTIONS,
            "--end-of-options",
            revisionIndex.oid,
            "--",
        ],
        signal,
    );
    const touches = (record: WorkingTreeDiffEntry): boolean =>
        recomputed.has(record.path) ||
        (record.oldPath !== undefined && recomputed.has(record.oldPath));
    const candidates = worktree.records.filter(
        (record) =>
            touches(record) &&
            // Outside W the working tree equals the index, and the index only differs from the
            // revision in rows not recomputed here, so a modification there is a timestamp
            // change that `diff.autoRefreshIndex=false` did not refresh away.
            !(isModification(record.status) && !workingTreePaths.has(record.path)),
    );
    const verified = await dropUnchangedWorkingTreeFiles(
        executor,
        repoRoot,
        candidates,
        (record) => workingTreePaths.has(record.path) && indexChangedPaths.has(record.path),
        signal,
    );
    return done(
        [...revisionIndex.records.filter((record) => !touches(record)), ...verified],
        revisionIndex.renameDetectionSkipped || worktree.renameDetectionSkipped,
    );
}

/**
 * Answers W from status alone when every path is a plain edit no rename can involve: a modified
 * or retyped file that is neither added, deleted nor renamed on the revision ↔ index side.
 * Returns `undefined` when the working-tree comparison has to be read instead.
 */
async function editedWorkingTreeEntries(
    executor: Pick<GitExecutor, "runBinary">,
    repoRoot: string,
    revisionIndex: RevisionIndexDiff,
    workingTreePaths: WorkingTreeChanges,
    signal: AbortSignal | undefined,
): Promise<RawDiffRecord[] | WorkingTreeDiffEntry[] | undefined> {
    const indexChanges = new Map<string, RawDiffRecord>();
    for (const record of revisionIndex.records) {
        indexChanges.set(record.path, record);
        if (record.oldPath !== undefined) indexChanges.set(record.oldPath, record);
    }
    const entries: Array<RawDiffRecord | WorkingTreeDiffEntry> = [];
    const overlapping: RawDiffRecord[] = [];
    for (const [file, change] of workingTreePaths) {
        if (change === "other") return undefined;
        const indexChange = indexChanges.get(file);
        if (!indexChange) {
            // The index matches the revision here, so the edit is the whole difference.
            entries.push({ path: file, status: change === "typechange" ? "T" : "M" });
            continue;
        }
        if (
            change !== "modified" ||
            indexChange.status !== "M" ||
            // Links and submodules are not files hash-object can read.
            indexChange.srcMode === "120000" ||
            indexChange.srcMode === "160000" ||
            indexChange.srcMode !== indexChange.dstMode ||
            /[\r\n]/.test(file)
        )
            return undefined;
        overlapping.push(indexChange);
    }
    if (overlapping.length) {
        // Staged and then edited again: the edit may have restored the revision's content.
        const hashes = await hashWorkingTreeFiles(executor, repoRoot, overlapping, signal);
        if (overlapping.some((record) => hashes.get(record) === record.srcOid)) return undefined;
        entries.push(...overlapping);
    }
    return entries;
}

/**
 * Reads line counts for at most `MAX_WORKING_TREE_DIFF_STATS_PATHS` listed files whose working
 * tree equals the index, keyed by working-tree path. For those files revision ↔ index is the
 * same comparison, and Git reads it quickly for a few paths; a working-tree read limited to a
 * few paths does not (see the top of this file). Renamed files are read together with their
 * source so Git pairs them again; other files are read without rename detection so two unrelated
 * rows in one request are never paired.
 */
export async function readIndexSideDiffStats(
    executor: Pick<GitExecutor, "runBinary">,
    oid: string,
    entries: readonly WorkingTreeDiffEntry[],
    signal?: AbortSignal,
): Promise<Map<string, WorkingTreeDiffStat>> {
    if (entries.length > MAX_WORKING_TREE_DIFF_STATS_PATHS)
        throw new Error("Too many files in one statistics request.");
    const renamed = entries.filter((entry) => entry.oldPath !== undefined);
    const plain = entries.filter((entry) => entry.oldPath === undefined);
    const read = async (group: readonly WorkingTreeDiffEntry[], renames: boolean) => {
        if (!group.length) return new Map<string, WorkingTreeDiffStat>();
        const paths = new Set(
            group.flatMap((entry) => [
                entry.path,
                ...(entry.oldPath === undefined ? [] : [entry.oldPath]),
            ]),
        );
        return readNumstat(
            executor,
            [
                "--literal-pathspecs",
                "diff",
                "--cached",
                ...NUMSTAT_OPTIONS,
                renames ? "-M" : "--no-renames",
                "--end-of-options",
                oid,
                "--",
                ...paths,
            ],
            signal,
        );
    };
    const [renamedStats, plainStats] = await Promise.all([read(renamed, true), read(plain, false)]);
    const stats = new Map<string, WorkingTreeDiffStat>();
    for (const entry of entries) {
        const value = (entry.oldPath === undefined ? plainStats : renamedStats).get(entry.path);
        stats.set(entry.path, value ?? { additions: 0, deletions: 0 });
    }
    return stats;
}

/**
 * Reads line counts for every file in one Git run, keyed by working-tree path. Pairing matches
 * the list: the same candidates take part in rename detection.
 */
export function readAllWorkingTreeDiffStats(
    executor: Pick<GitExecutor, "runBinary">,
    oid: string,
    signal?: AbortSignal,
): Promise<Map<string, WorkingTreeDiffStat>> {
    return readNumstat(
        executor,
        [
            "-c",
            "diff.autoRefreshIndex=false",
            "diff",
            ...NUMSTAT_OPTIONS,
            "-M",
            "--end-of-options",
            oid,
            "--",
        ],
        signal,
    );
}

const RAW_DIFF_OPTIONS = ["--raw", "-z", "-M", "--no-abbrev", "--no-relative", "--no-ext-diff"];
const NUMSTAT_OPTIONS = ["--numstat", "-z", "--no-relative", "--no-ext-diff", "--no-textconv"];

async function readNumstat(
    executor: Pick<GitExecutor, "runBinary">,
    args: string[],
    signal: AbortSignal | undefined,
): Promise<Map<string, WorkingTreeDiffStat>> {
    const result = await executor.runBinary(args, {
        signal,
        maxOutputBytes: MAX_WORKING_TREE_DIFF_OUTPUT_BYTES,
    });
    if (result.truncated) throw tooLarge();
    return parseNulNumstat(result.stdout.toString("utf8"));
}

async function readRawDiff(
    executor: Pick<GitExecutor, "runBinary">,
    args: string[],
    signal: AbortSignal | undefined,
): Promise<{ records: RawDiffRecord[]; renameDetectionSkipped: boolean }> {
    const result = await executor.runBinary(args, {
        signal,
        maxOutputBytes: MAX_WORKING_TREE_DIFF_OUTPUT_BYTES,
        // The rename warning is matched in English.
        env: UNTRANSLATED_GIT_ENV,
    });
    if (result.truncated) throw tooLarge();
    return {
        records: parseRawDiff(result.stdout.toString("utf8")),
        renameDetectionSkipped: RENAME_SKIPPED.test(result.stderr.toString("utf8")),
    };
}

/** Parses `git diff --raw -z --no-abbrev` output. */
export function parseRawDiff(output: string): RawDiffRecord[] {
    const records: RawDiffRecord[] = [];
    const fields = output.split("\0");
    for (let index = 0; index < fields.length; index++) {
        const header = fields[index];
        if (!header) continue;
        const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([ACDMRTU])\d*$/.exec(header);
        if (!match) throw new Error("Invalid Git diff record.");
        const [, srcMode, dstMode, srcOid, dstOid, status] = match;
        const first = fields[++index];
        if (!first) throw new Error("Incomplete Git diff record.");
        if (status === "R" || status === "C") {
            const second = fields[++index];
            if (!second) throw new Error("Incomplete Git rename record.");
            records.push({
                srcMode,
                dstMode,
                srcOid,
                dstOid,
                status,
                path: second,
                oldPath: first,
            });
        } else {
            records.push({
                srcMode,
                dstMode,
                srcOid,
                dstOid,
                status: status as WorkingTreeDiffStatus,
                path: first,
            });
        }
    }
    return records;
}

/**
 * Drops modifications whose working-tree file hashes to the revision's object with the same
 * mode. Only rows `needsCheck` selects can be such a false positive: their index differs from
 * the revision and their working tree differs from the index, so the working tree may be back
 * at the revision's content.
 */
async function dropUnchangedWorkingTreeFiles(
    executor: Pick<GitExecutor, "runBinary">,
    repoRoot: string,
    records: RawDiffRecord[],
    needsCheck: (record: RawDiffRecord) => boolean,
    signal: AbortSignal | undefined,
): Promise<RawDiffRecord[]> {
    const checked = records.filter(
        (record) =>
            isModification(record.status) &&
            record.srcMode === record.dstMode &&
            record.dstMode !== "160000" &&
            NULL_OID.test(record.dstOid) &&
            needsCheck(record),
    );
    if (!checked.length) return records;
    const hashes = await hashWorkingTreeFiles(executor, repoRoot, checked, signal);
    return records.filter((record) => {
        const hash = hashes.get(record);
        return hash === undefined || hash !== record.srcOid;
    });
}

/** Hashes working-tree files the way Git compares them: through clean filters, links unfollowed. */
async function hashWorkingTreeFiles(
    executor: Pick<GitExecutor, "runBinary">,
    repoRoot: string,
    records: readonly RawDiffRecord[],
    signal: AbortSignal | undefined,
): Promise<Map<RawDiffRecord, string>> {
    const hashes = new Map<RawDiffRecord, string>();
    const links = records.filter((record) => record.dstMode === "120000");
    // `--stdin-paths` takes one path per line, so a name with a line break is hashed alone.
    const batch = records.filter(
        (record) => record.dstMode !== "120000" && !/[\r\n]/.test(record.path),
    );
    const single = records.filter(
        (record) => record.dstMode !== "120000" && /[\r\n]/.test(record.path),
    );
    if (batch.length) {
        const output = await executor.runBinary(["hash-object", "--stdin-paths"], {
            input: Buffer.from(batch.map((record) => `${record.path}\n`).join("")),
            signal,
        });
        const lines = output.stdout.toString("utf8").trim().split("\n");
        if (lines.length !== batch.length) throw new Error("Git returned incomplete hashes.");
        batch.forEach((record, index) => hashes.set(record, lines[index]));
    }
    for (const record of single) {
        // A handful at most; each reads one file through its path's filters.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        const output = await executor.runBinary(
            ["hash-object", `--path=${record.path}`, "--stdin"],
            {
                input: await readFile(path.join(repoRoot, record.path)),
                signal,
            },
        );
        hashes.set(record, output.stdout.toString("utf8").trim());
    }
    for (const record of links) {
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        const target = await readlink(path.join(repoRoot, record.path), { encoding: "buffer" });
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        const output = await executor.runBinary(["hash-object", "--no-filters", "--stdin"], {
            input: target,
            signal,
        });
        hashes.set(record, output.stdout.toString("utf8").trim());
    }
    return hashes;
}

function isPairingCandidate(status: WorkingTreeDiffStatus): boolean {
    return status === "A" || status === "D" || status === "R" || status === "C";
}

function isModification(status: WorkingTreeDiffStatus): boolean {
    return status === "M" || status === "T";
}

function toEntry(record: WorkingTreeDiffEntry): WorkingTreeDiffEntry {
    return record.oldPath === undefined
        ? { path: record.path, status: record.status }
        : { path: record.path, oldPath: record.oldPath, status: record.status };
}

function sortEntries(entries: WorkingTreeDiffEntry[]): WorkingTreeDiffEntry[] {
    return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function tooLarge(): WorkingTreeDiffTooLargeError {
    return new WorkingTreeDiffTooLargeError(
        "Too many differences to list. Compare a branch closer to the working tree.",
    );
}
