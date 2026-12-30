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
    /** The commit the tag points to: an annotated tag peeled to its end, else `objectHash`. */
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
    return {
        tags: await peeledFully(executor, parseTagRefs(complete), signal),
        truncated: result.truncated,
    };
}

/**
 * `tags` with each tag of a tag peeled to the object at its end. Git before 2.44 peels such a tag
 * only once for `%(*objecttype)`, which leaves "tag" as its target. One `cat-file` reads them all;
 * a tag whose end Git cannot name keeps "tag", so the commit actions still refuse it.
 */
async function peeledFully(
    executor: Pick<GitExecutor, "runBinary">,
    tags: GitTagRef[],
    signal?: AbortSignal,
): Promise<GitTagRef[]> {
    const nested = tags.filter((tag) => tag.targetType === "tag");
    if (nested.length === 0) return tags;
    const result = await executor.runBinary(
        ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
        { input: Buffer.from(nested.map((tag) => `${tag.objectHash}^{}\n`).join("")), signal },
    );
    const lines = result.stdout.toString("utf8").split("\n");
    const ends = new Map(nested.map((tag, index) => [tag, lines[index]?.split(" ") ?? []]));
    return tags.map((tag) => {
        const [hash, type] = ends.get(tag) ?? [];
        if (!hash || !type || type === "missing") return tag;
        return {
            name: tag.name,
            objectHash: tag.objectHash,
            hash,
            annotated: tag.annotated,
            ...(type !== "commit" ? { targetType: type } : {}),
        };
    });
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
    const tag = parseTagRefs(result.stdout.toString("utf8")).find((found) => found.name === name);
    return tag && (await peeledFully(executor, [tag], signal))[0];
}
