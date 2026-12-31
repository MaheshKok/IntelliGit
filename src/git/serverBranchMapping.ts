// Which branch on a server a remote-tracking branch or a local branch stands for. Git does not
// take it from the name in the list: a remote's fetch refspecs map server branches to
// remote-tracking branches (`+refs/heads/team/*:refs/remotes/origin/*` shows `team/topic` as
// `origin/topic`), and a local branch names the server branch it tracks in its own settings.

import type { GitExecutor } from "./executor";

/** The settings that map branch rows to branches on a server, as Git reported them. */
export interface BranchMappingConfig {
    /** Every `remote.<name>.fetch` value of each remote, in the order Git reads them. */
    readonly fetch: ReadonlyMap<string, readonly string[]>;
    /** `branch.<name>.remote` of each local branch; as in Git, the last value wins. */
    readonly remotes: ReadonlyMap<string, string>;
    /** Every `branch.<name>.merge` value of each local branch. */
    readonly merges: ReadonlyMap<string, readonly string[]>;
}

/** A branch on a server, or why no single one is meant. */
export type ServerBranchMatch =
    | { kind: "found"; remote: string; branch: string }
    /** The settings map nothing, or something other than a branch, to the name. */
    | { kind: "none" }
    | { kind: "ambiguous"; candidates: { remote: string; ref: string }[] };

/** What a local branch's tracking settings name. */
export type TrackingMatch =
    | { kind: "found"; remote: string; branch: string }
    /** The remote `.`, the repository itself: the branch tracks one local branch. */
    | { kind: "local"; branch: string }
    /** Git sees no upstream: the remote or the merge setting is missing. */
    | { kind: "untracked" }
    /** Several branches, or something other than a branch. */
    | { kind: "unclear" };

const MAPPING_KEYS = String.raw`^(remote\..+\.fetch|branch\..+\.(remote|merge))$`;
const HEADS = "refs/heads/";

/** The Git call that reads the mapping settings; it exits with 1 when none of them exists. */
export const BRANCH_MAPPING_CONFIG_ARGS: readonly string[] = [
    "config",
    "--null",
    "--get-regexp",
    "--",
    MAPPING_KEYS,
];

/** Reads every fetch refspec and branch tracking setting with one Git call. */
export async function readBranchMappingConfig(
    executor: Pick<GitExecutor, "runBinary">,
): Promise<BranchMappingConfig> {
    const { stdout } = await executor.runBinary([...BRANCH_MAPPING_CONFIG_ARGS], {
        expectedExitCodes: [0, 1],
    });
    return parseBranchMappingConfig(stdout.toString("utf8"));
}

/** Parses `git config --null --get-regexp` output: `key\nvalue` entries, each ending in NUL. */
export function parseBranchMappingConfig(output: string): BranchMappingConfig {
    const fetch = new Map<string, string[]>();
    const remotes = new Map<string, string>();
    const merges = new Map<string, string[]>();
    const append = (map: Map<string, string[]>, name: string, value: string): void => {
        map.set(name, [...(map.get(name) ?? []), value]);
    };
    for (const entry of output.split("\0")) {
        const newline = entry.indexOf("\n");
        // A key without a value, such as a bare `merge` line, names nothing.
        if (newline < 0) continue;
        const key = entry.slice(0, newline);
        const value = entry.slice(newline + 1);
        const remote = subsection(key, "remote.", ".fetch");
        if (remote !== undefined) append(fetch, remote, value);
        const tracked = subsection(key, "branch.", ".remote");
        if (tracked !== undefined) remotes.set(tracked, value);
        const merged = subsection(key, "branch.", ".merge");
        if (merged !== undefined) append(merges, merged, value);
    }
    return { fetch, remotes, merges };
}

/** The subsection of `<section>.<subsection>.<key>`; Git keeps its case and its dots. */
function subsection(key: string, prefix: string, suffix: string): string | undefined {
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) return undefined;
    const name = key.slice(prefix.length, key.length - suffix.length);
    return name || undefined;
}

interface FetchRefspec {
    src: string;
    dst?: string;
    negative: boolean;
}

/** Parses one fetch refspec. One Git refuses is left out: Git then refuses that remote anyway. */
function parseFetchRefspec(value: string): FetchRefspec | undefined {
    const negative = value.startsWith("^");
    const spec = negative || value.startsWith("+") ? value.slice(1) : value;
    const colon = spec.lastIndexOf(":");
    const src = colon < 0 ? spec : spec.slice(0, colon);
    const dst = colon < 0 ? "" : spec.slice(colon + 1);
    const stars = (text: string): number => text.split("*").length - 1;
    if (!src || stars(src) > 1 || stars(dst) > 1) return undefined;
    // A negative refspec only excludes server refs; it has no destination.
    if (negative) return dst ? undefined : { src, negative };
    if (dst && stars(src) !== stars(dst)) return undefined;
    return { src, dst: dst || undefined, negative };
}

/** What the `*` of `pattern` stands for in `name`, `""` for an equal name without one. */
function matchRefPattern(pattern: string, name: string): string | undefined {
    const star = pattern.indexOf("*");
    if (star < 0) return pattern === name ? "" : undefined;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (name.length < prefix.length + suffix.length) return undefined;
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) return undefined;
    return name.slice(prefix.length, name.length - suffix.length);
}

/** Puts `part` where `pattern` has its `*`. */
function expandRefPattern(pattern: string, part: string): string {
    const star = pattern.indexOf("*");
    return star < 0 ? pattern : pattern.slice(0, star) + part + pattern.slice(star + 1);
}

/**
 * Maps a remote-tracking ref such as `refs/remotes/origin/topic` back to the server branch that
 * fetch writes into it, through the fetch refspecs of every remote, as `git branch --track` does.
 * Sources that a negative refspec excludes are not fetched, so they do not count. Only exactly one
 * branch is an answer: several refspecs can write the same ref, and which server branch is in it
 * then depends on what the server has.
 */
export function findServerBranchOfTrackingRef(
    config: BranchMappingConfig,
    trackingRef: string,
): ServerBranchMatch {
    const candidates: { remote: string; ref: string }[] = [];
    for (const [remote, values] of config.fetch) {
        const specs = values.map(parseFetchRefspec).filter((spec) => spec !== undefined);
        const excluded = (ref: string): boolean =>
            specs.some((spec) => spec.negative && matchRefPattern(spec.src, ref) !== undefined);
        const sources = new Set<string>();
        for (const spec of specs) {
            if (spec.negative || spec.dst === undefined) continue;
            const part = matchRefPattern(spec.dst, trackingRef);
            if (part === undefined) continue;
            const source = expandRefPattern(spec.src, part);
            if (!excluded(source)) sources.add(source);
        }
        for (const ref of sources) candidates.push({ remote, ref });
    }
    if (candidates.length > 1) return { kind: "ambiguous", candidates };
    const [only] = candidates;
    if (!only?.ref.startsWith(HEADS)) return { kind: "none" };
    return { kind: "found", remote: only.remote, branch: only.ref.slice(HEADS.length) };
}

/**
 * The remote-tracking ref that fetch writes the server branch `branch` of `remote` into, found the
 * way Git finds it for upstream tracking and `push --force-with-lease`: the first fetch refspec of
 * that remote whose source matches, unless a negative refspec excludes the branch. `undefined`
 * when no refspec keeps a remote-tracking copy of it.
 */
export function findTrackingRefOfServerBranch(
    config: BranchMappingConfig,
    remote: string,
    branch: string,
): string | undefined {
    const source = `${HEADS}${branch}`;
    const specs = (config.fetch.get(remote) ?? [])
        .map(parseFetchRefspec)
        .filter((spec) => spec !== undefined);
    if (specs.some((spec) => spec.negative && matchRefPattern(spec.src, source) !== undefined)) {
        return undefined;
    }
    return findPushedTrackingRef(config, remote, branch);
}

/**
 * The remote-tracking ref a push to the server branch `branch` of `remote` updates: the first fetch
 * refspec of that remote whose source matches. Git's push skips the negative refspecs that
 * {@link findTrackingRefOfServerBranch} honours, so a branch fetch leaves alone still moves it.
 */
export function findPushedTrackingRef(
    config: BranchMappingConfig,
    remote: string,
    branch: string,
): string | undefined {
    const source = `${HEADS}${branch}`;
    const specs = (config.fetch.get(remote) ?? [])
        .map(parseFetchRefspec)
        .filter((spec) => spec !== undefined);
    for (const spec of specs) {
        if (spec.negative || spec.dst === undefined) continue;
        const part = matchRefPattern(spec.src, source);
        if (part === undefined) continue;
        const trackingRef = expandRefPattern(spec.dst, part);
        return trackingRef.startsWith("refs/") ? trackingRef : undefined;
    }
    return undefined;
}

/** The server branch a local branch's tracking settings name, as `git pull` reads them. */
export function findTrackedServerBranch(
    config: BranchMappingConfig,
    localBranch: string,
): TrackingMatch {
    const remote = config.remotes.get(localBranch);
    // The same branch written twice is still one branch.
    const merges = [...new Set(config.merges.get(localBranch))];
    if (remote === undefined || merges.length === 0) return { kind: "untracked" };
    const [merge] = merges;
    if (merges.length > 1 || !merge?.startsWith(HEADS)) return { kind: "unclear" };
    const branch = merge.slice(HEADS.length);
    return remote === "." ? { kind: "local", branch } : { kind: "found", remote, branch };
}
