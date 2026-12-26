import * as vscode from "vscode";
import type { BranchSelection } from "../git/branchRefs";
import { isValidGitHash } from "../services/gitHelpers";
import { assertRepoRelativePath } from "../utils/fileOps";
import { assertValidBranchName } from "../utils/gitRefs";
import { isBranchAction, type BranchActionRequest } from "../webviews/protocol/commitGraphTypes";
import {
    isTagAction,
    MAX_TAG_FILTER_LENGTH,
    MAX_TAG_WINDOW,
    type TagActionRequest,
} from "../webviews/protocol/tags";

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
    };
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
