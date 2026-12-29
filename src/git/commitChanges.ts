// Reads the Changed Files lists that are not a commit against its first parent: a merge commit
// against another parent, Compare Versions of two commits, and consecutive selected commits
// together. Lists are bounded and carry no line counts; those are read per visible row.

import type { GitExecutor } from "./executor";
import type { Commit, CommitDetail, CommitFile, CommitSummary } from "../types";
import {
    compareFileStatsPathBytes,
    MAX_COMPARE_FILE_STATS_PATH_BYTES,
    MAX_COMPARE_FILE_STATS_PATHS,
    readCompareFiles,
    readCompareFileStats,
    type CompareFileEntry,
} from "./compareFiles";
import {
    COMMIT_DETAIL_FORMAT,
    COMMIT_LOG_FORMAT,
    parseCommitDetail,
    parseCommitLog,
} from "./parsers";
import { isFullObjectId } from "./commitRange";
import { readEmptyTreeOid } from "./emptyTree";
import { assertListedRepoRelativePath } from "../utils/repoRelativePath";
import type {
    CommitFileStatsReplyFile as CommitFileStats,
    CommitFileStatsRequestFile as CommitFileStatsPath,
} from "../webviews/protocol/commitChanges";

/** At most this many files are listed; the push dialog uses the same bound. */
export const COMMIT_CHANGES_FILE_LIMIT = 2000;
const COMMIT_CHANGES_MAX_BYTES = 4 * 1024 * 1024;
/** A longer selection keeps showing the clicked commit; the Git log pages by the same count. */
export const MAX_COMBINED_COMMITS = 500;
/** Bounds one line-count request before path expansion or a Git subprocess. */
export const MAX_FILE_STATS_PATHS = 128;
const MAX_FILE_STATS_PATH_BYTES = 64 * 1024;
const FILE_STATS_TIMEOUT_MS = 10_000;

/** A full SHA-1 or SHA-256 object ID, or an abbreviation of at least 7 hex digits. */
const COMMIT_ID = /^(?:[0-9a-fA-F]{7,40}|[0-9a-fA-F]{64})$/;

/** Whether a webview payload names a commit the way rows and details do. */
export function isCommitId(value: string): boolean {
    return COMMIT_ID.test(value);
}

/** What a Changed Files list should show instead of the selected commit's own changes. */
export type CommitChangesRequest =
    /** The merge commit `hash` against its parent number `parent` (1-based, 2 or more). */
    | { kind: "parent"; hash: string; parent: number }
    /** Compare Versions: `older` on the left, `newer` on the right; `hash` is the selected row. */
    | { kind: "versions"; hash: string; older: string; newer: string }
    /** The selected rows together, when they are one line of history; `hash` is the clicked row. */
    | { kind: "selection"; hash: string; hashes: readonly string[] };

type Executor = Pick<GitExecutor, "runBinary">;

/**
 * Reads the list a request asks for, or `undefined` for a selection that is not one line of
 * history: the caller then shows the clicked commit as before. A stopped `signal` rejects.
 */
export async function readCommitChanges(
    executor: Executor,
    request: CommitChangesRequest,
    signal?: AbortSignal,
): Promise<CommitDetail | undefined> {
    const detail = await readCommitHeader(executor, request.hash, signal);
    if (request.kind === "parent") {
        const from = detail.parentHashes[request.parent - 1];
        if (request.parent < 2 || from === undefined) {
            throw new Error(`Commit ${detail.shortHash} has no parent ${request.parent}.`);
        }
        const { files, truncated } = await readRevisionChanges(executor, from, detail.hash, signal);
        return {
            ...detail,
            files,
            scope: { kind: "parent", parent: request.parent, from, to: detail.hash, truncated },
        };
    }
    if (request.kind === "versions") {
        const [newer, older] = await readCommitSummaries(
            executor,
            [request.newer, request.older],
            signal,
        );
        if (!newer || !older || newer.hash === older.hash) {
            throw new Error("Compare Versions needs two different commits.");
        }
        const { files, truncated } = await readRevisionChanges(
            executor,
            older.hash,
            newer.hash,
            signal,
        );
        return {
            ...detail,
            files,
            scope: {
                kind: "versions",
                from: older.hash,
                to: newer.hash,
                commits: [summary(newer), summary(older)],
                truncated,
            },
        };
    }
    const chain = await readFirstParentChain(executor, request.hashes, signal);
    if (!chain) return undefined;
    const to = chain.commits[0].hash;
    const { files, truncated } = await readRevisionChanges(executor, chain.from, to, signal);
    return {
        ...detail,
        files,
        scope: { kind: "combined", from: chain.from, to, commits: chain.commits, truncated },
    };
}

function summary(commit: CommitSummary): CommitSummary {
    const { hash, shortHash, message, author, date } = commit;
    return { hash, shortHash, message, author, date };
}

/** The selected commit's own metadata, as a plain commit detail shows it, without its files. */
async function readCommitHeader(
    executor: Executor,
    hash: string,
    signal: AbortSignal | undefined,
): Promise<CommitDetail> {
    assertCommitId(hash);
    const result = await executor.runBinary(
        [
            "show",
            "--no-patch",
            "--no-show-signature",
            `--format=${COMMIT_DETAIL_FORMAT}`,
            "--end-of-options",
            hash,
            "--",
        ],
        { signal },
    );
    return parseCommitDetail(result.stdout.toString("utf8"), hash, []);
}

/** Exactly these commits, in this order; a name Git cannot resolve rejects. */
async function readCommitSummaries(
    executor: Executor,
    ids: readonly string[],
    signal: AbortSignal | undefined,
): Promise<Commit[]> {
    for (const id of ids) assertCommitId(id);
    const result = await executor.runBinary(
        [
            "log",
            "-z",
            "--no-walk=unsorted",
            "--no-show-signature",
            "--stdin",
            `--pretty=format:${COMMIT_LOG_FORMAT}`,
        ],
        { input: Buffer.from(`${ids.join("\n")}\n`, "utf8"), signal },
    );
    return parseCommitLog(result.stdout.toString("utf8"));
}

/**
 * The selected commits as one first-parent line, newest first, and the first parent of the
 * oldest one (the empty tree for a root commit); `undefined` when they are not one such line.
 * Read from Git, not from the rows, whose parents a Paths filter rewrites.
 */
export async function readFirstParentChain(
    executor: Executor,
    ids: readonly string[],
    signal?: AbortSignal,
): Promise<{ commits: CommitSummary[]; from: string } | undefined> {
    if (ids.length < 2 || ids.length > MAX_COMBINED_COMMITS) return undefined;
    const commits = await readCommitSummaries(executor, ids, signal);
    const byHash = new Map(commits.map((commit) => [commit.hash, commit]));
    if (byHash.size !== ids.length) return undefined;
    const firstParents = new Set(commits.map((commit) => commit.parentHashes[0]));
    const newest = commits.filter((commit) => !firstParents.has(commit.hash));
    if (newest.length !== 1) return undefined;
    const line: Commit[] = [];
    let commit: Commit | undefined = newest[0];
    while (commit) {
        line.push(commit);
        const parent: string | undefined = commit.parentHashes[0];
        commit = parent === undefined ? undefined : byHash.get(parent);
    }
    if (line.length !== byHash.size) return undefined;
    const oldest = line[line.length - 1];
    return {
        commits: line.map(summary),
        from: oldest.parentHashes[0] ?? (await readEmptyTreeOid(executor)),
    };
}

/**
 * Files changed from `from` to `to` (`git diff-tree -r --name-status -M`), at most
 * {@link COMMIT_CHANGES_FILE_LIMIT} and 4 MB of output; their line counts are still to load.
 */
export async function readRevisionChanges(
    executor: Executor,
    from: string,
    to: string,
    signal?: AbortSignal,
): Promise<{ files: CommitFile[]; truncated: boolean }> {
    assertSide(from);
    assertSide(to);
    const listed = await readCompareFiles(executor, from, to, {
        signal,
        limit: COMMIT_CHANGES_FILE_LIMIT,
        maxOutputBytes: COMMIT_CHANGES_MAX_BYTES,
    });
    return {
        files: listed.files.map((record) => ({
            ...record,
            additions: 0,
            deletions: 0,
            statsState: "pending",
        })),
        truncated: listed.truncated,
    };
}

/**
 * Line counts of listed files from `from` to `to`, read for these paths only, as Compare with
 * Current's Files view reads them: a rename between exactly its listed source and destination,
 * every other file without rename detection. A file Git reports no counts for (a mode change)
 * reads as 0/0.
 */
export async function readRevisionFileStats(
    executor: Executor,
    from: string,
    to: string,
    files: readonly CommitFileStatsPath[],
    signal?: AbortSignal,
): Promise<CommitFileStats[]> {
    assertSide(from);
    assertSide(to);
    if (files.length > MAX_FILE_STATS_PATHS) {
        throw new Error("Too many paths in a line-count request.");
    }
    if (files.length === 0) return [];
    const entries: CompareFileEntry[] = files.map((file) => ({
        path: assertListedRepoRelativePath(file.path),
        status: file.oldPath === undefined ? "M" : "R",
        ...(file.oldPath === undefined
            ? {}
            : { oldPath: assertListedRepoRelativePath(file.oldPath) }),
    }));
    const pathBytes = entries.reduce((sum, entry) => sum + compareFileStatsPathBytes(entry), 0);
    if (pathBytes > MAX_FILE_STATS_PATH_BYTES) {
        throw new Error("A line-count request exceeds the path byte budget.");
    }
    // Batches the shared reader accepts; it runs one Git process at a time, so these do too.
    const counts = new Map<string, { additions: number; deletions: number }>();
    let batch: CompareFileEntry[] = [];
    let batchBytes = 0;
    const flush = async (): Promise<void> => {
        if (batch.length === 0) return;
        // Per batch: one rename is one Git run, so a whole request can outlast a single deadline.
        const deadline = AbortSignal.timeout(FILE_STATS_TIMEOUT_MS);
        const stopped = signal ? AbortSignal.any([signal, deadline]) : deadline;
        const read = await readCompareFileStats(executor, from, to, batch, stopped);
        for (const [path, counted] of read) counts.set(path, counted);
        batch = [];
        batchBytes = 0;
    };
    for (const entry of entries) {
        const bytes = compareFileStatsPathBytes(entry);
        if (
            batch.length === MAX_COMPARE_FILE_STATS_PATHS ||
            (batch.length > 0 && batchBytes + bytes > MAX_COMPARE_FILE_STATS_PATH_BYTES)
        ) {
            // react-doctor-disable-next-line react-doctor/async-await-in-loop
            await flush();
        }
        batch.push(entry);
        batchBytes += bytes;
    }
    await flush();
    return files.map((file) => ({
        path: file.path,
        additions: counts.get(file.path)?.additions ?? 0,
        deletions: counts.get(file.path)?.deletions ?? 0,
        statsState: "ready",
    }));
}

function assertCommitId(value: string): void {
    if (!isCommitId(value)) throw new Error("Invalid commit ID for a comparison.");
}

/** A side is a commit Git named in full, or the empty tree a root commit is compared with. */
function assertSide(value: string): void {
    if (!isFullObjectId(value)) throw new Error("Invalid object ID for a comparison.");
}
