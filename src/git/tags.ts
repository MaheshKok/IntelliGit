// Local tags for the branch tree's Tags section and its actions. One `for-each-ref` reads them
// all, newest first, with the commit each one points to; Git does the sorting.

import type { GitExecutor } from "./executor";
import { isValidBranchName } from "../utils/gitRefs";

const TAG_NAMESPACE = "refs/tags/";
/** Fields of one tag row, NUL-separated: ref names cannot hold NUL or a line break. */
const TAG_FORMAT = [
    "%(refname)",
    "%(objectname)",
    "%(objecttype)",
    "%(*objectname)",
    "%(*objecttype)",
].join("%00");
/** Most bytes one tag list may take, about 30,000 tags; the newest are kept past it. */
export const MAX_TAG_LIST_BYTES = 4 * 1024 * 1024;

/** A local tag and what it points to. */
export interface GitTagRef {
    /** Name without `refs/tags/`. */
    readonly name: string;
    /** What the ref holds: an annotated tag's own object, else the commit it names. */
    readonly objectHash: string;
    /** The commit the tag points to: an annotated tag peeled once, else `objectHash`. */
    readonly hash: string;
    readonly annotated: boolean;
    /** What `hash` is when it is no commit, such as a tag of a tree; absent for a commit. */
    readonly targetType?: string;
}

/** The tags of one read, and whether the output budget cut the list short. */
export interface GitTagList {
    readonly tags: GitTagRef[];
    readonly truncated: boolean;
}

/** The full ref of a tag. Git reads it as nothing but that tag, whatever branches are called. */
export function tagRef(name: string): string {
    return `${TAG_NAMESPACE}${name}`;
}

/**
 * The tag a full ref names, such as a commit-history filter set from the Tags section, or
 * `undefined` for anything else.
 */
export function tagNameOfRef(ref: string): string | undefined {
    if (!ref.startsWith(TAG_NAMESPACE)) return undefined;
    const name = ref.slice(TAG_NAMESPACE.length);
    return isValidBranchName(name) ? name : undefined;
}

/**
 * Parses tag rows written with {@link TAG_FORMAT}. A tag whose name IntelliGit would refuse to
 * pass to Git (one Git's own commands cannot create either) is left out rather than shown with
 * actions that would all be refused.
 */
export function parseTagRefs(output: string): GitTagRef[] {
    const tags: GitTagRef[] = [];
    for (const row of output.split(/\r?\n/)) {
        if (row.length === 0) continue;
        const [refName, objectHash, objectType, peeledHash, peeledType] = row.split("\0");
        if (!refName?.startsWith(TAG_NAMESPACE) || !objectHash) {
            throw new Error("Unexpected git for-each-ref output for tags.");
        }
        const name = refName.slice(TAG_NAMESPACE.length);
        if (!isValidBranchName(name)) continue;
        const annotated = objectType === "tag";
        const targetType = annotated ? peeledType : objectType;
        tags.push({
            name,
            objectHash,
            hash: annotated && peeledHash ? peeledHash : objectHash,
            annotated,
            ...(targetType && targetType !== "commit" ? { targetType } : {}),
        });
    }
    return tags;
}

/**
 * Reads every local tag, newest first (the tagger date of an annotated tag, the commit date of a
 * lightweight one), then by name. A `signal` stops the Git process of a read nobody waits for.
 * Past {@link MAX_TAG_LIST_BYTES} Git is stopped and the newest tags read so far are kept.
 */
export async function readTagRefs(
    executor: Pick<GitExecutor, "runBinary">,
    signal?: AbortSignal,
): Promise<GitTagList> {
    const result = await executor.runBinary(
        [
            "for-each-ref",
            // The last key sorts first.
            "--sort=refname",
            "--sort=-creatordate",
            `--format=${TAG_FORMAT}`,
            TAG_NAMESPACE,
        ],
        { signal, maxOutputBytes: MAX_TAG_LIST_BYTES },
    );
    const output = result.stdout.toString("utf8");
    // A stopped stream ends inside a row, which is dropped with whatever it cut.
    const complete = result.truncated ? output.slice(0, output.lastIndexOf("\n") + 1) : output;
    return { tags: parseTagRefs(complete), truncated: result.truncated };
}

/** Reads one local tag by its exact name, or `undefined` when the repository has no such tag. */
export async function readTagRef(
    executor: Pick<GitExecutor, "runBinary">,
    name: string,
    signal?: AbortSignal,
): Promise<GitTagRef | undefined> {
    if (!isValidBranchName(name)) throw new Error(`Invalid tag name: ${name}`);
    // A pattern also matches the refs below it, `refs/tags/v1/...`; only the exact one counts.
    const result = await executor.runBinary(
        ["for-each-ref", `--format=${TAG_FORMAT}`, tagRef(name)],
        { signal },
    );
    return parseTagRefs(result.stdout.toString("utf8")).find((tag) => tag.name === name);
}
