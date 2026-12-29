// Git reads behind "Compare with Current": the commits one ref has and another lacks.
//
// A range such as `X ^Y` makes Git walk both sides' unique history before it prints the first
// commit, so its cost follows the size of the divergence, not the page size, and `--skip` repeats
// the whole walk for every page. The comparison therefore lists both sides once with `rev-list`
// and reads later pages by object ID, which costs the same few milliseconds at any depth.

import { access } from "node:fs/promises";
import type { Commit } from "../types";
import type { GitExecutor } from "./executor";
import { logQueryOptions, logQueryPathspecs, type LogQuery } from "./logQuery";
import { COMMIT_LOG_FORMAT, parseCommitLog } from "./parsers";

/**
 * Most `rev-list` lines a comparison lists before it gives up on the list and pages with `--skip`.
 *
 * Half a million SHA-1 lines are 21 MB of Git output and about 10 MB packed; far beyond any
 * comparison a person reads, but still within one bounded read.
 */
export const COMMIT_RANGE_LIST_LIMIT = 500_000;

const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LINE_FEED = 0x0a;
const LEFT_MARKER = 0x3c; // "<"
const RIGHT_MARKER = 0x3e; // ">"
const BOUNDARY_MARKER = 0x2d; // "-"

/** Whether a value is a full SHA-1 or SHA-256 object ID in Git's lowercase spelling. */
export function isFullObjectId(value: string): boolean {
    return FULL_OID.test(value);
}

/** Rejects anything but a full object ID before it reaches a Git argument list. */
function assertFullObjectId(value: string, label: string): void {
    if (!isFullObjectId(value)) throw new Error(`Invalid ${label} object ID for a comparison.`);
}

/** Object IDs held as packed bytes: a quarter of the memory of an array of hex strings. */
export class PackedObjectIds {
    /** Wraps `bytes`, which holds whole object IDs of `idBytes` bytes each, without copying. */
    constructor(
        private readonly bytes: Buffer,
        private readonly idBytes: number,
    ) {}

    /** Number of object IDs in the list. */
    get length(): number {
        return this.bytes.length / this.idBytes;
    }

    /** Hex object IDs at `[start, end)`, clamped to the list. */
    slice(start: number, end: number): string[] {
        const from = Math.max(0, start);
        const to = Math.min(this.length, end);
        const ids: string[] = [];
        for (let index = from; index < to; index += 1) {
            ids.push(this.bytes.toString("hex", index * this.idBytes, (index + 1) * this.idBytes));
        }
        return ids;
    }
}

/** The commits unique to each side of `left...right`, in Git's walk order. */
export interface SymmetricDifference {
    /** Commits reachable from `left` but not from `right`. */
    readonly left: PackedObjectIds;
    /** Commits reachable from `right` but not from `left`. */
    readonly right: PackedObjectIds;
    /**
     * Commits on neither side that a listed commit has as a parent: where each side's own history
     * stops. A parent of a one-side commit is either on that side or here, never on the other side.
     */
    readonly boundary: readonly string[];
}

/** A finished listing, or the knowledge that it would exceed {@link COMMIT_RANGE_LIST_LIMIT}. */
export type SymmetricDifferenceRead =
    | { readonly kind: "listed"; readonly difference: SymmetricDifference }
    | { readonly kind: "overLimit" };

/**
 * Parses `git rev-list --left-right --boundary` output: one fixed-width line per commit, a side
 * marker, the object ID and a line feed.
 *
 * @throws When a line is not in that shape, so a format change cannot be read as an empty side.
 */
export function parseSymmetricDifference(output: Buffer, hexLength: number): SymmetricDifference {
    const lineLength = hexLength + 2;
    if (output.length % lineLength !== 0) {
        throw new Error("Unexpected git rev-list output for a comparison.");
    }
    const lineCount = output.length / lineLength;
    let leftCount = 0;
    let rightCount = 0;
    for (let line = 0; line < lineCount; line += 1) {
        const start = line * lineLength;
        const marker = output[start];
        if (output[start + lineLength - 1] !== LINE_FEED) {
            throw new Error("Unexpected git rev-list output for a comparison.");
        }
        if (marker === LEFT_MARKER) leftCount += 1;
        else if (marker === RIGHT_MARKER) rightCount += 1;
        else if (marker !== BOUNDARY_MARKER) {
            throw new Error("Unexpected git rev-list output for a comparison.");
        }
    }
    const idBytes = hexLength / 2;
    const left = Buffer.allocUnsafe(leftCount * idBytes);
    const right = Buffer.allocUnsafe(rightCount * idBytes);
    const boundary: string[] = [];
    let leftOffset = 0;
    let rightOffset = 0;
    for (let line = 0; line < lineCount; line += 1) {
        const start = line * lineLength;
        const hex = output.toString("latin1", start + 1, start + 1 + hexLength);
        if (!isFullObjectId(hex)) {
            throw new Error("Unexpected git rev-list output for a comparison.");
        }
        const marker = output[start];
        if (marker === LEFT_MARKER) leftOffset += left.write(hex, leftOffset, "hex");
        else if (marker === RIGHT_MARKER) rightOffset += right.write(hex, rightOffset, "hex");
        else boundary.push(hex);
    }
    return {
        left: new PackedObjectIds(left, idBytes),
        right: new PackedObjectIds(right, idBytes),
        boundary,
    };
}

/**
 * Lists both sides of `left...right` in one walk, or reports that the listing is over its limit.
 * `options.signal` stops the walk, which then rejects with an `AbortError`; `options.limit` is the
 * most lines to read, {@link COMMIT_RANGE_LIST_LIMIT} by default.
 */
export async function readSymmetricDifference(
    executor: GitExecutor,
    left: string,
    right: string,
    options: { signal?: AbortSignal; limit?: number } = {},
): Promise<SymmetricDifferenceRead> {
    assertFullObjectId(left, "left");
    assertFullObjectId(right, "right");
    if (left.length !== right.length) throw new Error("Mixed object ID formats in a comparison.");
    const limit = options.limit ?? COMMIT_RANGE_LIST_LIMIT;
    const result = await executor.runBinary(
        ["rev-list", "--left-right", "--boundary", `${left}...${right}`, "--"],
        { signal: options.signal, maxOutputBytes: limit * (left.length + 2) },
    );
    if (result.truncated) return { kind: "overLimit" };
    return { kind: "listed", difference: parseSymmetricDifference(result.stdout, left.length) };
}

/** Paging and search options for {@link readRangeLog}. */
export interface RangeLogOptions {
    readonly maxCount: number;
    readonly skip: number;
    /** Literal, case-insensitive message search, as in the graph's normal search. */
    readonly filterText?: string;
    /** The Git log's User, Date and Paths filters, as in the graph's normal log. */
    readonly query?: LogQuery;
    readonly signal?: AbortSignal;
}

/** Reads one page of `git log <include> ^<exclude>` in the graph's commit format. */
export async function readRangeLog(
    executor: GitExecutor,
    include: string,
    exclude: string,
    options: RangeLogOptions,
): Promise<Commit[]> {
    assertFullObjectId(include, "included");
    assertFullObjectId(exclude, "excluded");
    const args = [
        "log",
        "-z",
        `--max-count=${options.maxCount}`,
        `--pretty=format:${COMMIT_LOG_FORMAT}`,
    ];
    if (options.skip > 0) args.push(`--skip=${options.skip}`);
    args.push(...logQueryOptions(options.filterText, options.query));
    // `--` keeps a file named like a full object ID from making the revisions ambiguous.
    args.push(
        "--end-of-options",
        include,
        `^${exclude}`,
        "--",
        ...logQueryPathspecs(options.query),
    );
    const result = await executor.runBinary(args, { signal: options.signal });
    return parseCommitLog(result.stdout.toString("utf8"));
}

/** Reads exactly these commits, in this order, in the graph's commit format. */
export async function readCommitsByObjectId(
    executor: GitExecutor,
    ids: readonly string[],
    signal?: AbortSignal,
): Promise<Commit[]> {
    if (ids.length === 0) return [];
    for (const id of ids) assertFullObjectId(id, "listed");
    const result = await executor.runBinary(
        ["log", "-z", "--no-walk=unsorted", "--stdin", `--pretty=format:${COMMIT_LOG_FORMAT}`],
        { input: Buffer.from(`${ids.join("\n")}\n`, "latin1"), signal },
    );
    return parseCommitLog(result.stdout.toString("utf8"));
}

/**
 * Resolves a full ref name or `HEAD` to the commit it points at, or `undefined` when it does not
 * exist. Callers pass `refs/...` names they built from the branch list, never user text.
 */
export async function resolveCommitObjectId(
    executor: GitExecutor,
    ref: string,
): Promise<string | undefined> {
    if (ref !== "HEAD" && !ref.startsWith("refs/")) {
        throw new Error("Only full ref names can be resolved for a comparison.");
    }
    const result = await executor.runBinary(
        ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
        {
            expectedExitCodes: [0, 1],
        },
    );
    if (result.exitCode === 1) return undefined;
    const id = result.stdout.toString("utf8").trim();
    if (!isFullObjectId(id)) throw new Error("Unexpected git rev-parse output for a comparison.");
    return id;
}

/** Whether Git can use a commit-graph file here, has none, or was told not to use one. */
export type CommitGraphState = "present" | "absent" | "disabled";

/** Checks for the single-file or split commit-graph Git reads, and `core.commitGraph=false`. */
export async function readCommitGraphState(executor: GitExecutor): Promise<CommitGraphState> {
    const config = await executor.runBinary(
        ["config", "--type=bool", "--get", "core.commitGraph"],
        { expectedExitCodes: [0, 1] },
    );
    if (config.exitCode === 0 && config.stdout.toString("utf8").trim() === "false") {
        return "disabled";
    }
    const paths = (
        await executor.runBinary([
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "objects/info/commit-graph",
            "--git-path",
            "objects/info/commit-graphs/commit-graph-chain",
        ])
    ).stdout
        .toString("utf8")
        .split(/\r?\n/)
        .filter((line) => line.length > 0);
    const found = await Promise.all(paths.map(fileExists));
    return found.includes(true) ? "present" : "absent";
}

async function fileExists(file: string): Promise<boolean> {
    try {
        await access(file);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
    }
}

/**
 * Writes a commit-graph for every reachable commit; only ever run when the user asks for it.
 * It holds the repository mutation gate, so it cannot overlap another IntelliGit Git mutation.
 */
export async function writeCommitGraph(executor: GitExecutor): Promise<void> {
    await executor.runWithinMutationGate((run) => run(["commit-graph", "write", "--reachable"]));
}
