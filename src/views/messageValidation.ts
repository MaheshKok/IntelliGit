import * as vscode from "vscode";
import type { BranchSelection } from "../git/branchRefs";
import {
    isCommitId,
    MAX_COMBINED_COMMITS,
    MAX_FILE_STATS_PATHS,
    type CommitChangesRequest,
} from "../git/commitChanges";
import { isFullObjectId } from "../git/commitRange";
import { isValidGitHash } from "../services/gitHelpers";
import { assertRepoRelativePath } from "../utils/fileOps";
import { assertValidBranchName } from "../utils/gitRefs";
import { assertListedRepoRelativePath } from "../utils/repoRelativePath";
import { isBranchAction, type BranchActionRequest } from "../webviews/protocol/commitGraphTypes";
import type {
    CommitFileStatsRequestFile,
    OpenCommitFileDiffMessage,
} from "../webviews/protocol/commitChanges";

/** A validated `openCommitFileDiff` request, as the diff handlers receive it. */
export type CommitFileDiffRequest = Omit<OpenCommitFileDiffMessage, "type">;
import {
    isTagAction,
    MAX_TAG_FILTER_LENGTH,
    MAX_TAG_WINDOW,
    type TagActionRequest,
} from "../webviews/protocol/tags";
import {
    LOG_DATE_PRESETS,
    MAX_LOG_FILTER_AUTHOR_LENGTH,
    MAX_LOG_FILTER_AUTHORS,
    MAX_LOG_FILTER_PATHS,
    type CommitLogFilters,
    type LogDateFilter,
    type LogDatePreset,
} from "../webviews/protocol/logFilters";

/** Validates an untrusted payload field as an array containing only strings. */
export function assertStringArray(value: unknown, field: string): string[] {
    if (!Array.isArray(value)) {
        throw new Error(`Expected string[] for '${field}', got ${typeof value}`);
    }
    if (!value.every((item): item is string => typeof item === "string")) {
        throw new Error(`Expected all elements of '${field}' to be strings`);
    }
    return value;
}

/**
 * Validates a webview path array before any panel Git file operation consumes it.
 *
 * Every entry must be a string and must survive repository-relative path validation so a webview
 * payload cannot stage, rollback, or stash files outside the active repository.
 */
export function assertRepoPathArray(value: unknown, field: string): string[] {
    const strings = assertStringArray(value, field);
    return strings.map((s) => assertRepoRelativePath(s));
}

/**
 * Extracts a required string field from an untrusted webview payload without normalizing it.
 *
 * Callers decide whether trimming is appropriate so paths, branch names, and messages keep their
 * intended whitespace until a narrower validator applies its own rules.
 */
export function assertString(value: unknown, field: string): string {
    if (typeof value !== "string") {
        throw new Error(`Expected string for '${field}', got ${typeof value}`);
    }
    return value;
}

/** Extracts a required boolean field from an untrusted webview payload without coercion. */
export function assertBoolean(value: unknown, field: string): boolean {
    if (typeof value !== "boolean") {
        throw new Error(`Expected boolean for '${field}', got ${typeof value}`);
    }
    return value;
}

/**
 * Validates a `branchAction` webview message: a known action, a branch name and the branch kind,
 * and the current branch the menu showed when it sent one.
 *
 * The kind is required so a local branch named like a remote branch (`origin/main`) can never be
 * mistaken for it when the host looks the branch up again before dispatching.
 */
export function readBranchActionRequest(
    msg: Readonly<Record<string, unknown>>,
): BranchActionRequest {
    const action = assertString(msg.action, "action");
    if (!isBranchAction(action)) {
        throw new Error("Invalid branch action received from webview.");
    }
    return {
        action,
        branchName: assertString(msg.branchName, "branchName"),
        isRemote: assertBoolean(msg.isRemote, "isRemote"),
        seenHash: clickedHash(msg.seenHash),
        ...(msg.seenCurrentBranch === undefined
            ? {}
            : { seenCurrentBranch: assertString(msg.seenCurrentBranch, "seenCurrentBranch") }),
    };
}

/**
 * Validates one row of a bulk branch selection: a valid branch name and, when the row sent it,
 * its kind. Older payloads carry only the name.
 */
export function readBranchSelection(value: unknown, field: string): BranchSelection {
    if (!value || typeof value !== "object") {
        throw new Error(`Expected branch object for '${field}'.`);
    }
    const row = value as { name?: unknown; isRemote?: unknown; hash?: unknown };
    const name = assertString(row.name, `${field}.name`);
    assertValidBranchName(name);
    // The commit the row showed, which a delete on the server checks before it is used.
    const seenHash = clickedHash(row.hash);
    return {
        name,
        ...(row.isRemote === undefined
            ? {}
            : { isRemote: assertBoolean(row.isRemote, `${field}.isRemote`) }),
        ...(seenHash === undefined ? {} : { seenHash }),
    };
}

/** A validated `requestTags` message: which window of which filtered tag list to send back. */
export interface TagListRequest {
    requestId: number;
    filter: string;
    limit: number;
}

/**
 * Validates a `requestTags` webview message: a numeric request ID, filter text no longer than the
 * host filters by, and a whole window size between 1 and {@link MAX_TAG_WINDOW}.
 */
export function readTagListRequest(msg: Readonly<Record<string, unknown>>): TagListRequest {
    const requestId = assertNumber(msg.requestId, "requestId");
    const filter = assertString(msg.filter, "filter");
    if (filter.length > MAX_TAG_FILTER_LENGTH) {
        throw new Error(`Expected at most ${MAX_TAG_FILTER_LENGTH} characters for 'filter'.`);
    }
    const limit = assertNumber(msg.limit, "limit");
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TAG_WINDOW) {
        throw new Error(`Expected a whole number from 1 to ${MAX_TAG_WINDOW} for 'limit'.`);
    }
    return { requestId, filter, limit };
}

/**
 * Validates a `tagAction` webview message: a known action, a valid tag name and, when the menu
 * sent it, the current branch it named. Whether the tag still exists is checked by the command,
 * right before it runs Git.
 */
export function readTagActionRequest(msg: Readonly<Record<string, unknown>>): TagActionRequest {
    const action = assertString(msg.action, "action");
    if (!isTagAction(action)) {
        throw new Error("Invalid tag action received from webview.");
    }
    return {
        action,
        tagName: assertValidBranchName(assertString(msg.tagName, "tagName"), "tag name"),
        ...(msg.seenCurrentBranch === undefined
            ? {}
            : { seenCurrentBranch: assertString(msg.seenCurrentBranch, "seenCurrentBranch") }),
        ...(msg.seenObjectHash === undefined
            ? {}
            : { seenObjectHash: readShownObjectId(msg.seenObjectHash) }),
    };
}

/** The whole object ID a tag row showed: 40 characters, or 64 in a SHA-256 repository. */
function readShownObjectId(value: unknown): string {
    const id = assertString(value, "seenObjectHash").toLowerCase();
    if (!isFullObjectId(id)) throw new Error("Invalid object ID for 'seenObjectHash'.");
    return id;
}

/**
 * Accepts the explicit `null` sentinel used by webviews to clear optional string state.
 *
 * Non-null values still pass through the required-string validator so branch filters and similar
 * fields cannot silently coerce arbitrary payloads.
 */
export function assertNullableString(value: unknown, field: string): string | null {
    if (value === null) return null;
    return assertString(value, field);
}

/**
 * Normalizes and validates a commit hash from webview selection or diff messages.
 *
 * The hash is trimmed for UI-originated whitespace, then rejected unless it matches the Git hash
 * policy shared with host-side command handlers.
 */
export function assertGitHash(value: unknown, field: string): string {
    const hash = assertString(value, field).trim();
    if (!isValidGitHash(hash)) {
        throw new Error(`Invalid git hash for '${field}'.`);
    }
    return hash;
}

/** The commit a clicked branch row showed; `deleteOnServer` checks it before it is used. */
function clickedHash(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

/**
 * Validates finite numeric fields used for stash indexes and persisted layout dimensions.
 *
 * Rejecting `NaN` and infinities keeps webview-originated state from reaching Git stash commands or
 * being written back into VS Code workspace storage.
 */
export function assertNumber(value: unknown, field: string): number {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`Expected number for '${field}', got ${typeof value}`);
    }
    return value;
}

/** Refuses a click on a row that came from another repository than `expected`, or from none. */
export function assertRowRepository(rowRepository: unknown, expected: string | undefined): void {
    if (rowRepository === expected) return;
    throw new Error(
        vscode.l10n.t(
            "The requested repository is no longer available. Select it again before running branch actions.",
        ),
    );
}

/** Validates a host-generated shelf identifier without accepting path-like values. */
export function assertShelfId(value: unknown, field: string): string {
    const id = assertString(value, field);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
        throw new Error(`Invalid shelf ID for '${field}'.`);
    }
    return id;
}

/** Validates a persisted logical shelf change identifier. */
export function assertShelfChangeId(value: unknown, field: string): string {
    const id = assertString(value, field);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
        throw new Error(`Invalid shelf change ID for '${field}'.`);
    }
    return id;
}

/** Validates catalog and manifest generations used as literal compare-and-swap inputs. */
export function assertShelfGeneration(value: unknown, field: string): number {
    const generation = assertNumber(value, field);
    if (!Number.isSafeInteger(generation) || generation < 0) {
        throw new Error(`Invalid shelf generation for '${field}'.`);
    }
    return generation;
}

/** Validates an opaque idempotency or request token without modifying it. */
export function assertShelfToken(value: unknown, field: string): string {
    const token = assertString(value, field);
    if (token.length === 0 || token.length > 256 || token.includes("\0")) {
        throw new Error(`Invalid shelf token for '${field}'.`);
    }
    return token;
}

/** Rejects invalid shelf metadata names without trimming, replacing, or otherwise rewriting them. */
export function assertShelfName(value: unknown, field: string): string {
    const name = assertString(value, field);
    if (!name.trim() || name.length > 255 || name.includes("\0")) {
        throw new Error(`Invalid shelf name for '${field}'.`);
    }
    return name;
}

/** Validates a commit a webview names: a full SHA-1 or SHA-256 ID, or an abbreviation of 7+ digits. */
function assertCommitId(value: unknown, field: string): string {
    const id = assertString(value, field).trim();
    if (!isCommitId(id)) throw new Error(`Invalid commit ID for '${field}'.`);
    return id;
}

/** Validates a 1-based parent number of a merge commit; Git checks that the parent exists. */
function assertParentNumber(value: unknown, field: string): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new Error(`Invalid parent number for '${field}'.`);
    }
    return value;
}

/**
 * Reads `selectCommit.selection`: the selected rows when there are two or more distinct ones.
 * A selection longer than the combined view reads is no error; the clicked commit shows alone.
 */
export function readCommitSelection(value: unknown): string[] | undefined {
    if (value === undefined) return undefined;
    const entries = assertStringArray(value, "selection");
    if (entries.length > MAX_COMBINED_COMMITS) return undefined;
    const ids = [
        ...new Set(entries.map((entry, index) => assertCommitId(entry, `selection[${index}]`))),
    ];
    return ids.length >= 2 ? ids : undefined;
}

/** Validates a `selectCommit` message: the clicked row and, when several are selected, all of them. */
export function readSelectCommitRequest(msg: Readonly<Record<string, unknown>>): {
    hash: string;
    selection?: string[];
} {
    const hash = assertGitHash(msg.hash, "hash");
    const selection = readCommitSelection(msg.selection);
    return selection ? { hash, selection } : { hash };
}

/** Validates Compare Versions: the row the panes show and the two compared rows. */
export function readCompareVersionsRequest(
    msg: Readonly<Record<string, unknown>>,
): Extract<CommitChangesRequest, { kind: "versions" }> {
    const older = assertCommitId(msg.older, "older");
    const newer = assertCommitId(msg.newer, "newer");
    if (older === newer) throw new Error("Compare Versions needs two different commits.");
    return { kind: "versions", hash: assertCommitId(msg.hash, "hash"), older, newer };
}

/** Validates "Changes to Parents": a merge commit and the parent its files are compared with. */
export function readSelectCommitParentRequest(
    msg: Readonly<Record<string, unknown>>,
): Extract<CommitChangesRequest, { kind: "parent" }> {
    return {
        kind: "parent",
        hash: assertCommitId(msg.hash, "hash"),
        parent: assertParentNumber(msg.parent, "parent"),
    };
}

/**
 * Validates an `openCommitFileDiff` message. The left side is a merge parent's number or a
 * comparison's left revision, never both; every path must stay inside the repository.
 */
export function readOpenCommitFileDiffRequest(
    msg: Readonly<Record<string, unknown>>,
): CommitFileDiffRequest {
    const commitHash = assertCommitId(msg.commitHash, "commitHash");
    const filePath = assertRepoRelativePath(assertString(msg.filePath, "filePath"));
    if (msg.parentNumber !== undefined && msg.fromHash !== undefined) {
        throw new Error("A file diff names either a parent or a left revision, not both.");
    }
    return {
        commitHash,
        filePath,
        ...(msg.oldPath !== undefined && {
            oldPath: assertListedRepoRelativePath(assertString(msg.oldPath, "oldPath")),
        }),
        ...(msg.parentNumber !== undefined && {
            parentNumber: assertParentNumber(msg.parentNumber, "parentNumber"),
        }),
        ...(msg.fromHash !== undefined && { fromHash: assertCommitId(msg.fromHash, "fromHash") }),
    };
}

/** The latest instant a date filter may name: the last millisecond of the year 9999. */
const MAX_LOG_FILTER_INSTANT_MS = 253_402_300_799_999;

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates a line-count request: the two listed sides and a bounded batch of listed files. */
export function readCommitFileStatsRequest(msg: Readonly<Record<string, unknown>>): {
    from: string;
    to: string;
    files: CommitFileStatsRequestFile[];
} {
    const from = assertString(msg.from, "from");
    const to = assertString(msg.to, "to");
    if (!isFullObjectId(from) || !isFullObjectId(to)) {
        throw new Error("Invalid object ID for line counts.");
    }
    if (!Array.isArray(msg.files) || msg.files.length > MAX_FILE_STATS_PATHS) {
        throw new Error("Invalid file list for line counts.");
    }
    const files = msg.files.map((file: unknown, index): CommitFileStatsRequestFile => {
        if (!isPlainRecord(file)) throw new Error(`Expected an object for 'files[${index}]'.`);
        const path = assertListedRepoRelativePath(assertString(file.path, `files[${index}].path`));
        return file.oldPath === undefined
            ? { path }
            : {
                  path,
                  oldPath: assertListedRepoRelativePath(
                      assertString(file.oldPath, `files[${index}].oldPath`),
                  ),
              };
    });
    return { from, to, files };
}

/** Validates one end of a chosen date range: absent, or a whole millisecond instant. */
function readLogFilterInstant(value: unknown, field: string): number | undefined {
    if (value === undefined) return undefined;
    const instant = assertNumber(value, field);
    if (!Number.isSafeInteger(instant) || instant < 0 || instant > MAX_LOG_FILTER_INSTANT_MS) {
        throw new Error(`Invalid date for '${field}'.`);
    }
    return instant;
}

/** Validates the Date filter: none, a known preset, or a range with at least one end in order. */
function readLogDateFilter(value: unknown): LogDateFilter | null {
    if (value === null) return null;
    if (!isPlainRecord(value)) throw new Error("Expected an object or null for 'filters.date'.");
    if (value.kind === "preset") {
        const preset = assertString(value.preset, "filters.date.preset");
        if (!LOG_DATE_PRESETS.includes(preset as LogDatePreset)) {
            throw new Error("Invalid date preset received for git log.");
        }
        return { kind: "preset", preset: preset as LogDatePreset };
    }
    if (value.kind !== "range") throw new Error("Invalid date filter received for git log.");
    const since = readLogFilterInstant(value.since, "filters.date.since");
    const until = readLogFilterInstant(value.until, "filters.date.until");
    if (since === undefined && until === undefined) {
        throw new Error("A date range needs a start or an end.");
    }
    if (since !== undefined && until !== undefined && since > until) {
        throw new Error("A date range cannot end before it starts.");
    }
    return {
        kind: "range",
        ...(since !== undefined && { since }),
        ...(until !== undefined && { until }),
    };
}

/**
 * Validates the Git log's User, Date and Paths filters from a webview before any of them reaches
 * Git. Authors are trimmed and must be single-line text of bounded length; paths must stay inside
 * the repository; duplicates are dropped and both lists are capped.
 */
export function readCommitLogFilters(value: unknown): CommitLogFilters {
    if (!isPlainRecord(value)) throw new Error("Expected an object for 'filters'.");
    const unique = new Set<string>();
    for (const entry of assertStringArray(value.authors, "filters.authors")) {
        const author = entry.trim();
        if (author) unique.add(author);
    }
    const authors = [...unique];
    if (authors.length > MAX_LOG_FILTER_AUTHORS) {
        throw new Error(`A user filter can name at most ${MAX_LOG_FILTER_AUTHORS} authors.`);
    }
    for (const author of authors) {
        if (author.length > MAX_LOG_FILTER_AUTHOR_LENGTH || /[\0\r\n]/.test(author)) {
            throw new Error("Invalid author filter received for git log.");
        }
    }
    const paths = [...new Set(assertRepoPathArray(value.paths, "filters.paths"))];
    if (paths.length > MAX_LOG_FILTER_PATHS) {
        throw new Error(`A paths filter can name at most ${MAX_LOG_FILTER_PATHS} paths.`);
    }
    return {
        authors,
        me: assertBoolean(value.me, "filters.me"),
        date: readLogDateFilter(value.date),
        paths,
    };
}

/**
 * Validates the envelope shared by commit panel and undocked webview messages.
 *
 * The returned object still carries untrusted fields; callers must validate individual paths,
 * hashes, numbers, and strings before invoking Git operations or VS Code commands.
 *
 * @throws When the payload is not an object with a string `type` discriminator.
 */
export function assertMessage(msg: unknown): { type: string; [key: string]: unknown } {
    if (typeof msg === "object" && msg !== null && "type" in msg) {
        const typed = msg as { type?: unknown; [key: string]: unknown };
        if (typeof typed.type === "string") {
            return typed as { type: string; [key: string]: unknown };
        }
    }
    throw new Error("Invalid message received from webview.");
}
