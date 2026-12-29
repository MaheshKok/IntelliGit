import { COMPARE_FILE_LIMIT, COMPARE_FILES_MAX_BYTES } from "./compareFiles";
import type { GitExecutor } from "./executor";
import {
    HISTORY_COMMIT_FIELDS,
    HISTORY_COMMIT_FORMAT,
    assertHistoryLimit,
    assertHistoryObjectId,
    assertHistoryPath,
    decorateHistoryRefs,
    readHistoryChange,
    readHistoryCommit,
} from "./fileHistory";
import type { HistoryChangedFile, HistoryCommit } from "./fileHistoryTypes";

/**
 * The pathspec for a folder; the repository root is written as no pathspec at all. The trailing
 * slash matches only a directory, so a file that once had the folder's name stays out.
 */
function folderPathspec(folderPath: string): string[] {
    if (!folderPath) return [];
    assertHistoryPath(folderPath);
    return [`${folderPath}/`];
}

/**
 * Reads newest-first commits that changed anything under a folder, or the whole repository for
 * an empty folder path. Git does the path filtering; changed files are not listed here, so a
 * page costs one walk and the files of a commit are read only when it is selected.
 */
export async function getFolderHistory(
    executor: Pick<GitExecutor, "run" | "runBinary">,
    folderPath: string,
    options: { ref: string; limit: number; signal?: AbortSignal },
): Promise<{ entries: HistoryCommit[]; hasMore: boolean }> {
    const pathspec = folderPathspec(folderPath);
    const ref = assertHistoryObjectId(options.ref);
    assertHistoryLimit(options.limit);
    const result = await executor.runBinary(
        [
            "--literal-pathspecs",
            "log",
            "-z",
            "--no-color",
            "--no-decorate",
            "--no-show-signature",
            "--encoding=UTF-8",
            `--format=${HISTORY_COMMIT_FORMAT}`,
            `--max-count=${options.limit + 1}`,
            ref,
            "--",
            ...pathspec,
        ],
        { signal: options.signal },
    );
    const fields = result.stdout.toString("utf8").split("\0");
    const history: HistoryCommit[] = [];
    for (
        let offset = 0;
        offset + HISTORY_COMMIT_FIELDS <= fields.length && fields[offset];
        offset += HISTORY_COMMIT_FIELDS
    ) {
        // `-z` separates commits with the same NUL as fields; no separator newline remains.
        history.push(readHistoryCommit(fields, offset));
    }
    const entries = history.slice(0, options.limit);
    await decorateHistoryRefs(executor, entries);
    return { entries, hasMore: history.length > options.limit };
}

/**
 * Lists files under a folder that differ between two revisions, or between a revision and the
 * working tree when `target` is absent. Without `base`, the target is a root commit compared
 * with the empty tree. Renames are detected only inside the folder, as Git limits the diff first.
 */
export async function getFolderChanges(
    executor: Pick<GitExecutor, "runBinary">,
    options: { folderPath: string; base?: string; target?: string; signal?: AbortSignal },
): Promise<{ files: HistoryChangedFile[]; truncated: boolean }> {
    const pathspec = folderPathspec(options.folderPath);
    const base = options.base === undefined ? undefined : assertHistoryObjectId(options.base);
    const target = options.target === undefined ? undefined : assertHistoryObjectId(options.target);
    const common = ["-z", "--name-status", "--find-renames", "--no-color"];
    let args: string[];
    if (target) {
        args = [
            "--literal-pathspecs",
            "diff-tree",
            "-r",
            "--no-commit-id",
            ...common,
            ...(base ? [base, target] : ["--root", target]),
            "--",
            ...pathspec,
        ];
    } else if (base) {
        args = ["--literal-pathspecs", "diff", "--no-ext-diff", ...common, base, "--", ...pathspec];
    } else {
        throw new Error("A folder comparison needs at least one revision.");
    }
    // The same bounds as a branch comparison's file list.
    const result = await executor.runBinary(args, {
        signal: options.signal,
        maxOutputBytes: COMPARE_FILES_MAX_BYTES,
    });
    const fields = result.stdout.toString("utf8").split("\0");
    const files: HistoryChangedFile[] = [];
    try {
        for (let offset = 0; offset < fields.length - 1;) {
            const token = fields[offset];
            if (token === "U") {
                // An unmerged working-tree path differs from the revision without a rename.
                files.push({ path: fields[offset + 1], status: "modified" });
                offset += 2;
                continue;
            }
            const change = readHistoryChange(fields, offset, token);
            files.push({
                path: change.pathAtRevision,
                previousPath: change.previousPath,
                status: change.status,
            });
            offset = change.nextOffset;
        }
        // The last record of a cut-off read may be cut off itself.
        if (result.truncated) files.pop();
    } catch (error) {
        // A read cut off inside a record ends there; the records before it are whole.
        if (!result.truncated) throw error;
    }
    return {
        files: files.slice(0, COMPARE_FILE_LIMIT),
        truncated: result.truncated || files.length > COMPARE_FILE_LIMIT,
    };
}
