// Git reads and the push behind the Push dialog: where a local branch pushes to, the commits the
// target lacks, the files one of them changes, and a push bound to what the dialog showed.

import type { Commit } from "../types";
import { getErrorMessage, sanitizeErrorMessage } from "../utils/errors";
import {
    assertValidBranchName,
    assertValidRemoteName,
    isValidBranchName,
    isValidRemoteName,
} from "../utils/gitRefs";
import { readRangeLog } from "./commitRange";
import type { GitExecutor } from "./executor";
import {
    COMMIT_LOG_FORMAT,
    parseCommitLog,
    parseCommitNameStatus,
    type CommitNameStatusRecord,
} from "./parsers";
import type { PushTagMode } from "./pushTypes";
import {
    findPushedTrackingRef,
    findServerBranchOfTrackingRef,
    findTrackingRefOfServerBranch,
    BRANCH_MAPPING_CONFIG_ARGS,
    parseBranchMappingConfig,
    readBranchMappingConfig,
    type BranchMappingConfig,
} from "./serverBranchMapping";

/** Commits the dialog lists per page: the commit graph's page size. */
const PUSH_COMMIT_PAGE_SIZE = 500;
/** Most changed files the dialog lists for one commit. */
const PUSH_COMMIT_FILE_LIMIT = 2000;
/** Bounds the file read of one commit, so a commit that touches every file cannot stall the host. */
const PUSH_COMMIT_FILES_MAX_BYTES = 4 * 1024 * 1024;

const HEADS = "refs/heads/";
const TAGS = "refs/tags/";
const HEAD_NAME = "HEAD";
const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BRANCH_FORMAT = [
    "%(refname)",
    "%(objectname)",
    "%(upstream:remotename)",
    "%(upstream:remoteref)",
    "%(push:remotename)",
    "%(push:remoteref)",
].join("%00");

/** A branch on a server: the remote and the branch name there. */
export interface PushServerBranch {
    readonly remote: string;
    readonly remoteBranch: string;
}

/** What the Push dialog knows about the local branch it pushes, read when it opens. */
export interface PushBranchState {
    readonly branch: string;
    /** The branch tip the dialog lists commits for; a push is refused once the branch moved. */
    readonly oid: string;
    /** Configured remotes IntelliGit passes to Git. */
    readonly remotes: readonly string[];
    /** The server branch the local branch tracks, when it tracks one on a configured remote. */
    readonly upstream?: PushServerBranch;
    /** Where the dialog points first; absent only without a remote. */
    readonly defaultTarget?: PushServerBranch;
    /** Fetch refspecs, which name the remote-tracking ref of each server branch. */
    readonly mapping: BranchMappingConfig;
    /** `push.followTags`, which `git push` follows unless told otherwise. */
    readonly followTags?: boolean;
    /** What a plain `git push` would do, when the push settings send more than one branch. */
    readonly gitPush?: GitPushPreview;
}

/** What a plain `git push` would update, for push settings the dialog cannot show as one branch. */
interface GitPushPreview {
    /** `<source>:<destination>` per ref, as `git push --dry-run --porcelain` names them. */
    readonly refs: readonly string[];
    /** Why the preview failed, when Git named no ref. */
    readonly error?: string;
    /** Whether the branch is checked out, so that Git's own push sends it. */
    readonly checkedOut: boolean;
    /** A ref Git would force-update or delete, which only a confirmed force push may do. */
    readonly forced?: boolean;
    /** The commit each ref's source names, in order, so Git's own push sends what was shown. */
    readonly sources: readonly string[];
    /** The URLs Git names as `To <url>`, so Git's own push goes where the notice was read. */
    readonly urls: readonly string[];
    /** The remote the preview was read for, whose push settings the push checks again. */
    readonly remote: string;
}

/** A push target and the remote-tracking tip IntelliGit read for it. */
export interface PushTargetState extends PushServerBranch {
    /** The remote-tracking ref fetch keeps for the server branch, when a fetch refspec maps it. */
    readonly trackingRef?: string;
    /** The commit that ref pointed at when IntelliGit read it; absent when it does not exist. */
    readonly trackingOid?: string;
    /** The remote-tracking ref the push itself updates, which skips negative fetch refspecs. */
    readonly pushedTrackingRef?: string;
    /** The remote pushes to a URL it does not fetch from. */
    readonly pushesElsewhere?: boolean;
    /**
     * Without a tracking tip: every remote-tracking tip as it was read, so each page of outgoing
     * commits excludes the same commits even when a fetch moves a ref in between.
     */
    readonly remoteTips?: readonly string[];
}

/** One page of the commits a push would send. */
export interface OutgoingCommitPage {
    readonly commits: Commit[];
    readonly hasMore: boolean;
    /** On the first page: how many commits the push sends in all, listed or not. */
    readonly total?: number;
}

/** The files one commit changes, against its first parent. */
export interface PushCommitFiles {
    readonly files: CommitNameStatusRecord[];
    /** True when the commit changes more files than the dialog lists. */
    readonly truncated: boolean;
}

/** A push of one local branch to one server branch. */
export interface PushToTargetRequest extends PushServerBranch {
    readonly branch: string;
    /** The branch tip the user reviewed; the push is refused once the branch points elsewhere. */
    readonly expectedOid: string;
    /** Makes the server branch the local branch's upstream, once the push landed there. */
    readonly setUpstream: boolean;
    /** The server branch's remote-tracking ref, which shows whether the push landed there. */
    readonly trackingRef?: string;
    /** The remote-tracking ref the push updates; checked again under the lock for a symbolic ref. */
    readonly pushedTrackingRef?: string;
    readonly tags: PushTagMode;
    /**
     * Where the server branch was when the commits were listed, `undefined` for a branch taken
     * for new. The server is read again right before the push, which is refused if it differs.
     */
    readonly serverOid: string | undefined;
    /**
     * Overwrites the server branch, but only while it is still at `expectedOid`: the
     * remote-tracking tip IntelliGit read, which must be `serverOid`. Never a plain `--force`.
     */
    readonly forceWithLease?: { readonly expectedOid: string };
}

/** What a push did per ref at one destination, as `git push --porcelain` reported it. */
export interface PushReport {
    /** The URL after Git's `To`; a remote with several push URLs reports each one. */
    readonly destination: string;
    /** `undefined` when Git reported nothing for the branch, as after a fatal error. */
    readonly branch: "landed" | "refused" | undefined;
    /** Tags the server took; tags it already had are left out. */
    readonly published: readonly string[];
    readonly refused: readonly string[];
}

/** A push that Git ended with an error, with what it reported per ref. */
export class PushRefsError extends Error {
    /** Keeps Git's message, and its per-ref lines, which say why a ref was refused. */
    constructor(
        cause: Error,
        refLines: readonly string[],
        readonly reports: readonly PushReport[],
        /** How many URLs the push went to; one that reported nothing failed. */
        readonly destinations: number,
    ) {
        super([cause.message, ...refLines].join("\n"), { cause });
        this.name = "PushRefsError";
    }
}

/** A failed push's error with its per-ref report, which Git writes to stdout under --porcelain. */
function withPushReport(caught: unknown, remoteBranch: string, destinations: number): unknown {
    const stdout = (caught as { stdout?: unknown } | undefined)?.stdout;
    const porcelain = Buffer.isBuffer(stdout) ? stdout.toString("utf8") : "";
    if (!(caught instanceof Error) || !porcelain) return caught;
    // Only the lines for the pushed branch and tags, which say why Git refused one; the rest of
    // stdout can be a hook's own output.
    const refLines = porcelain
        .split("\n")
        .filter((line) => isPushedRef(readRefLine(line)?.ref, remoteBranch));
    const reports = readPushReports(porcelain, remoteBranch);
    return new PushRefsError(caught, refLines, reports, destinations);
}

/** A `git push --porcelain` ref line: a flag, `<source>:<destination>`, and a summary. */
function readRefLine(line: string): { flag: string; ref: string } | undefined {
    const [flag, refs] = line.split("\t");
    const ref = refs?.slice(refs.lastIndexOf(":") + 1);
    return flag?.length === 1 && ref ? { flag, ref } : undefined;
}

function isPushedRef(ref: string | undefined, remoteBranch: string): boolean {
    return ref === `${HEADS}${remoteBranch}` || ref?.startsWith(TAGS) === true;
}

/** Reads `git push --porcelain` output, one report per `To <destination>` block. */
export function readPushReports(porcelain: string, remoteBranch: string): PushReport[] {
    const reports: Array<{
        destination: string;
        branch: PushReport["branch"];
        published: string[];
        refused: string[];
    }> = [];
    for (const line of porcelain.split("\n")) {
        if (line.startsWith("To ")) {
            reports.push({
                destination: line.slice(3),
                branch: undefined,
                published: [],
                refused: [],
            });
            continue;
        }
        const current = reports.at(-1);
        const row = readRefLine(line);
        if (!current || !row) continue;
        if (row.ref === `${HEADS}${remoteBranch}`) {
            current.branch = row.flag === "!" ? "refused" : "landed";
        } else if (row.ref.startsWith(TAGS)) {
            const tag = row.ref.slice(TAGS.length);
            if (row.flag === "!") current.refused.push(tag);
            else if (row.flag !== "=") current.published.push(tag);
        }
    }
    // A hook's own line can start with "To " too; only a block with ref lines is a destination.
    return reports.filter(
        (report) =>
            report.branch !== undefined || report.published.length + report.refused.length > 0,
    );
}

/** The server branch is not where it was when the dialog listed the commits; nothing is pushed. */
export class PushServerMovedError extends Error {
    /** Names the server branch that moved, and where the server has it, `undefined` for none. */
    constructor(
        target: PushServerBranch,
        readonly serverOid: string | undefined,
    ) {
        super(`${target.remote}/${target.remoteBranch} changed on the server since it was read.`);
        this.name = "PushServerMovedError";
    }
}

/** The push sent another commit than the dialog listed, or none: the branch changed meanwhile. */
export class PushedOtherCommitError extends Error {
    /** Names the branch that changed. */
    constructor(readonly branch: string) {
        super(`${branch} changed after its commits were listed, so the push did not send them.`);
        this.name = "PushedOtherCommitError";
    }
}

/** The local branch no longer points at the commit the dialog listed commits for. */
export class PushBranchMovedError extends Error {
    /** Names the branch that moved. */
    constructor(branch: string) {
        super(`Branch ${branch} moved since its commits were read.`);
        this.name = "PushBranchMovedError";
    }
}

/**
 * Git's output without its line end. `trim` would also drop a no-break space, which a branch name
 * may end in, and so name another branch.
 */
function withoutLineEnd(output: string): string {
    return output.replace(/\r?\n$/, "");
}

/** The checked-out local branch, or `undefined` for a detached HEAD. */
export async function readCheckedOutBranch(
    executor: Pick<GitExecutor, "runBinary">,
): Promise<string | undefined> {
    const result = await executor.runBinary(["symbolic-ref", "--quiet", "HEAD"], {
        expectedExitCodes: [0, 1],
    });
    const ref = withoutLineEnd(result.stdout.toString("utf8"));
    if (result.exitCode !== 0 || !ref.startsWith(HEADS)) return undefined;
    return ref.slice(HEADS.length);
}

/**
 * Rebases `branch` onto the server branch `target` while it is still the checked-out branch at
 * `reviewedOid`. The checks and the rebase share one turn of the repository lock, so nothing can
 * check another branch out or commit between them. Returns the rebased tip, or undefined, with
 * nothing changed, when another branch or a detached HEAD is checked out or the branch moved.
 */
export async function pullRebaseCheckedOut(
    executor: Pick<GitExecutor, "runWithinMutationGate">,
    branch: string,
    target: PushServerBranch,
    reviewedOid: string,
): Promise<string | undefined> {
    assertValidRemoteName(target.remote);
    assertValidBranchName(target.remoteBranch, "remote branch name");
    assertFullObjectId(reviewedOid);
    return executor.runWithinMutationGate(async (run) => {
        if (withoutLineEnd(await run(["branch", "--show-current"])) !== branch) return undefined;
        // A commit made while Rebase and Push was asked about was never reviewed.
        if ((await readExactRefCommit(run, `${HEADS}${branch}`)) !== reviewedOid) return undefined;
        // The server branch the push goes to, even if the branch's upstream changed meanwhile.
        // The full ref: a branch may be named like `refs/heads/other` itself.
        await run(["pull", "--rebase", target.remote, `${HEADS}${target.remoteBranch}`]);
        // Another Git client can commit while the pull fetches; the rebase then carries that commit
        // along, starting from it rather than from the reviewed tip.
        const rebasedFrom = await run(["rev-parse", "--verify", "--quiet", "ORIG_HEAD^{commit}"], {
            expectedExitCodes: [0, 1],
        });
        if (rebasedFrom.trim() !== reviewedOid) return undefined;
        // The rebased tip, read under the same lock: a commit made afterwards is not pushed.
        const tip = await readExactRefCommit(run, `${HEADS}${branch}`);
        if (!tip) return undefined;
        return tip;
    });
}

/**
 * Reads the branch tip, its upstream, Git's push remote and the remotes in three Git calls, or
 * `undefined` when the branch has no commit (unborn or deleted).
 *
 * The dialog points at the tracked branch, or without one at the same name on Git's push remote
 * (`branch.<name>.pushRemote`, `remote.pushDefault`, `branch.<name>.remote`), `origin` or the
 * first remote. A push remote configured apart from the upstream's remote wins, as it does for
 * `git push`.
 */
export async function readPushBranchState(
    executor: Pick<GitExecutor, "runBinary">,
    branch: string,
): Promise<PushBranchState | undefined> {
    assertValidBranchName(branch);
    const ref = `${HEADS}${branch}`;
    const readConfig = async (key: string): Promise<string[]> =>
        (
            await executor.runBinary(["config", "--get-all", key], { expectedExitCodes: [0, 1] })
        ).stdout
            .toString("utf8")
            .split("\n")
            .filter(Boolean);
    const [refs, remoteList, mapping, branchPushRemote, pushDefault, followTags, head, pushMode] =
        await Promise.all([
            executor.runBinary(["for-each-ref", `--format=${BRANCH_FORMAT}`, ref]),
            executor.runBinary(["remote"]),
            readBranchMappingConfig(executor),
            readConfig(`branch.${branch}.pushRemote`),
            readConfig("remote.pushDefault"),
            executor.runBinary(["config", "--type=bool", "--get", "push.followTags"], {
                expectedExitCodes: [0, 1],
            }),
            executor.runBinary(["symbolic-ref", "-q", "HEAD"], { expectedExitCodes: [0, 1] }),
            readConfig("push.default"),
        ]);
    // The pattern also matches refs below `ref`, so only the exact row counts.
    const row = refs.stdout
        .toString("utf8")
        .split("\n")
        .map((line) => line.split("\0"))
        .find((fields) => fields[0] === ref);
    if (!row) return undefined;
    if (row.length !== 6 || !FULL_OID.test(row[1])) {
        throw new Error("Unexpected git for-each-ref output for a push.");
    }
    const [, oid, trackedRemote, trackedRef, pushRemote, pushRef] = row;
    const upstreamRemote = trackedRemote || mapping.remotes.get(branch) || "";
    const configured = remoteList.stdout
        .toString("utf8")
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter(Boolean);
    const remotes = configured.filter(isValidRemoteName);
    assertNamedPushRemotes(
        branch,
        remotes,
        // The raw setting: Git reports no upstream for a path or a missing remote, yet pushes there.
        [mapping.remotes.get(branch), upstreamRemote],
        branchPushRemote.at(-1) ?? pushDefault.at(-1),
    );
    const upstream = readUpstream(branch, upstreamRemote, trackedRef, mapping, remotes);
    const configuredPushRemote = remotes.includes(pushRemote) ? pushRemote : undefined;
    const fallbackRemote = remotes.includes("origin") ? "origin" : remotes[0];
    // The remote the dialog points at below; Git names no push remote for a branch without an
    // upstream, yet still applies that remote's push refspecs.
    const targetRemote = configuredPushRemote ?? upstream?.remote ?? fallbackRemote;
    const pushRefspecs = targetRemote ? await readConfig(`remote.${targetRemote}.push`) : [];
    let defaultTarget = plainTarget(
        pushMode.at(-1),
        branch,
        upstream,
        configuredPushRemote,
        pushRef,
        targetRemote,
        remotes,
    );
    let gitPush: GitPushPreview | undefined;
    // The dialog's push names its ref, which Git refuses for a mirror remote.
    const mirror = targetRemote ? await isMirrorRemote(executor, targetRemote) : false;
    if (targetRemote && (pushRefspecs.length > 0 || pushMode.at(-1) === "matching" || mirror)) {
        const followed = await followPushSettings(executor, {
            branch,
            remote: targetRemote,
            mirror,
            pushRef,
            pushRefspecs,
            remotes,
            checkedOut: withoutLineEnd(head.stdout.toString("utf8")) === ref,
        });
        if ("target" in followed) defaultTarget = followed.target;
        else gitPush = followed.gitPush;
    }
    return {
        branch,
        oid,
        remotes,
        ...(upstream ? { upstream } : {}),
        ...(defaultTarget ? { defaultTarget } : {}),
        mapping,
        ...(followTags.stdout.toString("utf8").trim() === "true" ? { followTags: true } : {}),
        ...(gitPush ? { gitPush } : {}),
    };
}

/**
 * The server branch the branch tracks. Git names none when no fetch refspec maps it, as in a
 * single-branch clone, so the configuration says where it pushes then. A tracked branch the
 * dialog cannot name, such as `+topic`, is refused: pointing elsewhere would push there.
 */
function readUpstream(
    branch: string,
    remote: string,
    trackedRef: string,
    mapping: BranchMappingConfig,
    remotes: readonly string[],
): PushServerBranch | undefined {
    const ref = trackedRef || mapping.merges.get(branch)?.at(-1) || "";
    const upstream = toServerBranch(remote, ref, remotes);
    if (!upstream && ref && remotes.includes(remote)) {
        throw new Error(`${branch} tracks ${ref} on ${remote}, which the Push dialog cannot name.`);
    }
    return upstream;
}

/**
 * Where `git push` sends the branch without push refspecs: a push remote apart from the upstream's
 * (to its push ref, else the same name), the upstream, or the same name on the remote.
 */
function plainTarget(
    pushDefault: string | undefined,
    branch: string,
    upstream: PushServerBranch | undefined,
    configuredPushRemote: string | undefined,
    pushRef: string,
    targetRemote: string | undefined,
    remotes: readonly string[],
): PushServerBranch | undefined {
    // `current` pushes to the same name whatever the upstream is called.
    if (pushDefault === "current" && targetRemote)
        return { remote: targetRemote, remoteBranch: branch };
    if (upstream && configuredPushRemote && configuredPushRemote !== upstream.remote) {
        return (
            toServerBranch(configuredPushRemote, pushRef, remotes) ?? {
                remote: configuredPushRemote,
                remoteBranch: branch,
            }
        );
    }
    return upstream ?? (targetRemote ? { remote: targetRemote, remoteBranch: branch } : undefined);
}

/**
 * Where the remote's push refspecs or `push.default=matching` send the branch, as `git push`
 * follows them, or what Git's own push would do when that is not exactly this one branch.
 */
async function followPushSettings(
    executor: Pick<GitExecutor, "runBinary">,
    settings: {
        branch: string;
        remote: string;
        mirror: boolean;
        pushRef: string;
        pushRefspecs: readonly string[];
        remotes: readonly string[];
        checkedOut: boolean;
    },
): Promise<{ target: PushServerBranch } | { gitPush: GitPushPreview }> {
    const { remote, pushRefspecs, checkedOut } = settings;
    // A mirror push, or a `+` refspec, forces whatever the dry run showed: a peer's push in
    // between would be overwritten without the confirmation a force push needs.
    if (settings.mirror || pushRefspecs.some((refspec) => refspec.startsWith("+"))) {
        const preview = await previewGitPush(executor, remote, checkedOut);
        if (settings.mirror) return { gitPush: { ...preview, forced: true } };
        const target = singleTarget(settings, preview);
        return target ? { target } : { gitPush: { ...preview, forced: true } };
    }
    const resolved = pushRefspecs.length === 1 ? refspecTarget(settings) : undefined;
    if (resolved) return { target: resolved };
    // Git's own answer, as for a short destination that may name a tag on the server.
    const preview = await previewGitPush(executor, remote, checkedOut);
    const target = singleTarget(settings, preview);
    return target ? { target } : { gitPush: preview };
}

/** The one branch Git's dry run names, from this branch to a `refs/heads/` destination. */
function singleTarget(
    settings: {
        branch: string;
        remote: string;
        pushRefspecs: readonly string[];
        remotes: readonly string[];
        checkedOut: boolean;
    },
    preview: GitPushPreview,
): PushServerBranch | undefined {
    const { branch, remote, pushRefspecs, remotes, checkedOut } = settings;
    const only = preview.refs.length === 1 && pushRefspecs.length <= 1 ? preview.refs[0] : "";
    const [source, destination = ""] = only.split(":");
    return branchSources(branch, checkedOut).includes(source)
        ? toServerBranch(remote, destination, remotes)
        : undefined;
}

/**
 * The destination one push refspec names for the branch: `HEAD` (for the checked-out branch) or
 * the branch name, alone for the same name or with a full `refs/heads/` destination. A negative
 * refspec, or anything else, is left to Git's own answer.
 */
function refspecTarget(settings: {
    branch: string;
    remote: string;
    pushRef: string;
    pushRefspecs: readonly string[];
    remotes: readonly string[];
    checkedOut: boolean;
}): PushServerBranch | undefined {
    const { branch, remote, pushRef, pushRefspecs, remotes, checkedOut } = settings;
    // A negative refspec, or a wildcard that can send other branches too, is left to Git's answer.
    if (pushRefspecs.some((refspec) => refspec.startsWith("^") || refspec.includes("*"))) {
        return undefined;
    }
    const [source, destination] = (pushRefspecs[0] ?? "").replace(/^\+/, "").split(":");
    const named = branchSources(branch, checkedOut).includes(source)
        ? (destination ?? `${HEADS}${branch}`)
        : undefined;
    const ref = pushRef || named;
    return ref ? toServerBranch(remote, ref, remotes) : undefined;
}

/** Whether `remote.<name>.mirror` makes a plain push mirror every ref. */
async function isMirrorRemote(
    executor: Pick<GitExecutor, "runBinary">,
    remote: string,
): Promise<boolean> {
    const result = await executor.runBinary(
        ["config", "--type=bool", "--get", `remote.${remote}.mirror`],
        { expectedExitCodes: [0, 1] },
    );
    return result.stdout.toString("utf8").trim() === "true";
}

/** The names a refspec can give the branch as its source. */
function branchSources(branch: string, checkedOut: boolean): string[] {
    return [branch, `${HEADS}${branch}`, ...(checkedOut ? [HEAD_NAME] : [])];
}

/** What a plain `git push` to the remote would update, by Git's own dry run without hooks. */
async function previewGitPush(
    executor: Pick<GitExecutor, "runBinary">,
    remote: string,
    checkedOut: boolean,
): Promise<GitPushPreview> {
    try {
        const result = await executor.runBinary(
            ["push", "--no-verify", "--porcelain", "--dry-run", "--end-of-options", remote],
            { expectedExitCodes: [0, 1] },
        );
        const { refs, forced, urls } = readDryRunRefs(result.stdout.toString("utf8"));
        const sources = await readSourceCommits(
            async (args) => (await executor.runBinary(args)).stdout.toString("utf8"),
            refs,
        );
        const stderr = sanitizeErrorMessage(result.stderr.toString("utf8").trim());
        const error = result.exitCode !== 0 && refs.length === 0 ? stderr : "";
        return {
            refs,
            checkedOut,
            sources,
            urls,
            remote,
            ...(forced ? { forced } : {}),
            ...(error ? { error } : {}),
        };
    } catch (error) {
        return {
            refs: [],
            checkedOut,
            sources: [],
            urls: [],
            remote,
            error: getErrorMessage(error),
        };
    }
}

/** The refs `git push --porcelain --dry-run` names, and whether it would force or delete one. */
function readDryRunRefs(stdout: string): { refs: string[]; forced: boolean; urls: string[] } {
    const text = stdout.split("\n");
    const lines = text
        .map((line) => line.split("\t"))
        .filter((fields) => fields.length >= 2 && fields[0]?.length === 1);
    return {
        refs: lines.map((fields) => fields[1] ?? ""),
        forced: lines.some(([flag]) => flag === "+" || flag === "-"),
        urls: text.filter((line) => line.startsWith("To ")),
    };
}

/** The commit each ref's source names, in order; a deleted ref has no source. */
async function readSourceCommits(
    run: (args: string[]) => Promise<string>,
    refs: readonly string[],
): Promise<string[]> {
    const sources = refs.map((ref) => ref.split(":")[0] ?? "").filter(Boolean);
    if (sources.length === 0) return [];
    return (await run(["rev-parse", "--end-of-options", ...sources])).split("\n").filter(Boolean);
}

/**
 * Refuses a destination the branch is set to push to but the dialog cannot name, such as a remote
 * name IntelliGit refuses, a repository path or a deleted remote: the dialog would otherwise point
 * at another remote without a word. `.`, the repository itself, is allowed as a local upstream
 * only: as a push remote, `git push` stays in the repository.
 */
function assertNamedPushRemotes(
    branch: string,
    remotes: readonly string[],
    tracking: readonly (string | undefined)[],
    push: string | undefined,
): void {
    for (const remote of [...tracking.filter((name) => name !== "."), push]) {
        if (remote && !remotes.includes(remote)) {
            throw new Error(
                `IntelliGit cannot push to '${remote}', where ${branch} is set to push.`,
            );
        }
    }
}

/** A configured remote and a `refs/heads/` ref on it, or `undefined`. */
function toServerBranch(
    remote: string,
    remoteRef: string,
    remotes: readonly string[],
): PushServerBranch | undefined {
    if (!remotes.includes(remote) || !remoteRef.startsWith(HEADS)) return undefined;
    const remoteBranch = remoteRef.slice(HEADS.length);
    return isValidBranchName(remoteBranch) ? { remote, remoteBranch } : undefined;
}

/**
 * Resolves the remote-tracking tip of a target through the remote's fetch refspecs, as Git does
 * for `--force-with-lease`. A target without one is a branch the remote is not known to have.
 */
export async function readPushTarget(
    executor: GitExecutor,
    mapping: BranchMappingConfig,
    target: PushServerBranch,
    /** Where the server had the branch right before a refused push, which fetch may not map. */
    serverTip?: { readonly oid: string | undefined },
): Promise<PushTargetState> {
    assertValidRemoteName(target.remote);
    assertValidBranchName(target.remoteBranch, "remote branch name");
    const { remote, remoteBranch } = target;
    const trackingRef = findTrackingRefOfServerBranch(mapping, remote, remoteBranch);
    const pushedTrackingRef = findPushedTrackingRef(mapping, remote, remoteBranch);
    const read = (args: string[]) => executor.run(args);
    if (pushedTrackingRef) {
        await assertNotSymbolicTrackingRef(
            async (args, options) =>
                (await executor.runBinary(args, options)).stdout.toString("utf8"),
            target,
            pushedTrackingRef,
        );
    }
    // A push URL apart from the fetch URL: a pull, as Rebase and Push runs, reads another server.
    const [fetchUrls, pushUrls] = await Promise.all([
        executor.run(["remote", "get-url", "--all", remote]),
        executor.run(["remote", "get-url", "--push", "--all", remote]),
    ]);
    const pushed = {
        ...(pushedTrackingRef ? { pushedTrackingRef } : {}),
        ...(fetchUrls === pushUrls ? {} : { pushesElsewhere: true }),
    };
    if (serverTip?.oid) {
        const present = await executor.runBinary(["cat-file", "-e", `${serverTip.oid}^{commit}`], {
            expectedExitCodes: [0, 1, 128],
        });
        if (present.exitCode !== 0) {
            throw new Error(
                `The server has ${remote}/${remoteBranch} at ${serverTip.oid.slice(0, 8)}, a commit this repository does not have. Fetch it, then push again.`,
            );
        }
        const tracked = trackingRef ? { trackingRef } : {};
        return { remote, remoteBranch, ...tracked, trackingOid: serverTip.oid, ...pushed };
    }
    const trackingOid =
        trackingRef && !serverTip ? await readExactRefCommit(read, trackingRef) : undefined;
    if (trackingRef && trackingOid) {
        return { remote, remoteBranch, trackingRef, trackingOid, ...pushed };
    }
    // Only this remote's tips: a commit another remote has is still sent to this one.
    const remoteTips = await readRemoteTips(executor, (ref) => {
        const match = findServerBranchOfTrackingRef(mapping, ref);
        return match.kind === "found" && match.remote === remote;
    });
    return { remote, remoteBranch, ...(trackingRef ? { trackingRef } : {}), ...pushed, remoteTips };
}

/**
 * The commit a full ref name points at, read by exactly that name, or `undefined` when no such ref
 * exists. `rev-parse` would fall back to a ref named like a missing one, such as a tag
 * `refs/remotes/origin/x` or a branch `refs/heads/x` (stored as `refs/heads/refs/heads/x`).
 */
async function readExactRefCommit(
    read: (args: string[]) => Promise<string>,
    ref: string,
): Promise<string | undefined> {
    const output = await read([
        "for-each-ref",
        "--format=%(refname)%00%(objecttype)%00%(objectname)",
        ref,
    ]);
    // The pattern also matches refs below `ref`, so only the exact row counts.
    const row = output
        .split("\n")
        .map((line) => line.split("\0"))
        .find((fields) => fields[0] === ref);
    if (!row) return undefined;
    if (row[1] !== "commit" || !FULL_OID.test(row[2] ?? "")) {
        throw new Error(`${ref} does not point at a commit.`);
    }
    return row[2];
}

/**
 * Refuses a symbolic remote-tracking ref, such as origin/HEAD in any spelling a case-insensitive
 * disk accepts: the push's tracking update would move the branch it points at.
 */
async function assertNotSymbolicTrackingRef(
    run: (args: string[], options: { expectedExitCodes: number[] }) => Promise<string>,
    target: PushServerBranch,
    ref: string,
): Promise<void> {
    const pointsAt = await run(["symbolic-ref", "-q", ref], { expectedExitCodes: [0, 1] });
    if (pointsAt.trim()) {
        throw new Error(
            `${target.remote}/${target.remoteBranch} is a symbolic ref; push to its branch instead.`,
        );
    }
}

/**
 * The distinct commits the remote-tracking refs point at, those `keep` accepts when given. A
 * symbolic one is left out: `origin/HEAD` can point at another remote's branch.
 */
async function readRemoteTips(
    executor: GitExecutor,
    keep: (ref: string) => boolean = () => true,
): Promise<string[]> {
    const output = await executor.run([
        "for-each-ref",
        "--format=%(objectname)%00%(symref)%00%(refname)",
        "refs/remotes",
    ]);
    const tips = output.split("\n").flatMap((line) => {
        const [oid = "", symref, ref = ""] = line.split("\0");
        return FULL_OID.test(oid) && !symref && keep(ref) ? [oid] : [];
    });
    return [...new Set(tips)];
}

/**
 * Reads one page of the commits a push would send: those `branchOid` has and the target's
 * remote-tracking tip lacks, or without a tip those on no remote-tracking branch at all, the
 * graph's rule for unpushed commits. One extra row tells whether another page follows.
 */
export async function readOutgoingCommits(
    executor: GitExecutor,
    branchOid: string,
    trackingOid: string | undefined,
    skip: number,
    options: {
        pageSize?: number;
        signal?: AbortSignal;
        /** Without a tracking tip, the remote-tracking tips the target was read with. */
        remoteTips?: readonly string[];
    } = {},
): Promise<OutgoingCommitPage> {
    assertFullObjectId(branchOid);
    if (!Number.isSafeInteger(skip) || skip < 0) throw new Error("Invalid commit page offset.");
    const pageSize = options.pageSize ?? PUSH_COMMIT_PAGE_SIZE;
    let commits: Commit[];
    let excluded: readonly string[];
    if (trackingOid) {
        excluded = [trackingOid];
        commits = await readRangeLog(executor, branchOid, trackingOid, {
            maxCount: pageSize + 1,
            skip,
            signal: options.signal,
        });
    } else {
        const args = ["log", "-z", `--max-count=${pageSize + 1}`];
        args.push(`--pretty=format:${COMMIT_LOG_FORMAT}`);
        if (skip > 0) args.push(`--skip=${skip}`);
        excluded = options.remoteTips ?? (await readRemoteTips(executor));
        excluded.forEach(assertFullObjectId);
        // On stdin, so any number of remote-tracking tips fits.
        args.push("--stdin", "--");
        const input = revisionInput(branchOid, excluded);
        const result = await executor.runBinary(args, { signal: options.signal, input });
        commits = parseCommitLog(result.stdout.toString("utf8"));
    }
    const page = { commits: commits.slice(0, pageSize), hasMore: commits.length > pageSize };
    if (skip > 0) return page;
    // The push sends every one of them, so the dialog names the total, not only the listed page.
    const total = page.hasMore
        ? await countCommits(executor, branchOid, excluded, options.signal)
        : commits.length;
    return { ...page, total };
}

/** `tip` and `^` before each excluded commit, one per line, for a `--stdin` revision walk. */
function revisionInput(tip: string, excluded: readonly string[]): Buffer {
    return Buffer.from([tip, ...excluded.map((oid) => `^${oid}`)].join("\n") + "\n", "utf8");
}

/** How many commits `tip` has that none of `excluded` has. */
async function countCommits(
    executor: Pick<GitExecutor, "runBinary">,
    tip: string,
    excluded: readonly string[],
    signal?: AbortSignal,
): Promise<number> {
    const result = await executor.runBinary(["rev-list", "--count", "--stdin", "--"], {
        signal,
        input: revisionInput(tip, excluded),
    });
    const total = Number(result.stdout.toString("utf8").trim());
    if (!Number.isSafeInteger(total) || total < 0) {
        throw new Error("Unexpected git rev-list output for a push.");
    }
    return total;
}

/** The commits a force push removes from the server branch, at most one page of them. */
export interface RemovedCommits {
    readonly commits: Commit[];
    /** True when more commits than listed would be removed. */
    readonly hasMore: boolean;
    /** How many commits the force push removes in all, listed or not. */
    readonly total: number;
    /** A shallow clone lacks history, so it may not see every commit the push removes. */
    readonly shallow: boolean;
}

/**
 * The commits on the server branch's remote-tracking tip that the pushed branch tip does not
 * contain (`<branch>..<tracking tip>`): what a force push would remove from the server. Bounded to
 * one page; `hasMore` says when there are more.
 */
export async function readRemovedCommits(
    executor: GitExecutor,
    branchOid: string,
    trackingOid: string,
    signal?: AbortSignal,
): Promise<RemovedCommits> {
    assertFullObjectId(branchOid);
    assertFullObjectId(trackingOid);
    const [commits, shallow] = await Promise.all([
        readRangeLog(executor, trackingOid, branchOid, {
            maxCount: PUSH_COMMIT_PAGE_SIZE + 1,
            skip: 0,
            signal,
        }),
        executor.run(["rev-parse", "--is-shallow-repository"]),
    ]);
    const hasMore = commits.length > PUSH_COMMIT_PAGE_SIZE;
    return {
        commits: commits.slice(0, PUSH_COMMIT_PAGE_SIZE),
        hasMore,
        total: hasMore
            ? await countCommits(executor, trackingOid, [branchOid], signal)
            : commits.length,
        shallow: shallow.trim() === "true",
    };
}

/**
 * Lists the files a commit changes against its first parent, the way a merge's own changes read,
 * or against nothing for a root commit. The read is bounded; a cut-off last record is dropped.
 */
export async function readPushCommitFiles(
    executor: Pick<GitExecutor, "runBinary">,
    commit: Pick<Commit, "hash" | "parentHashes">,
    signal?: AbortSignal,
): Promise<PushCommitFiles> {
    assertFullObjectId(commit.hash);
    const [firstParent] = commit.parentHashes;
    if (firstParent !== undefined) assertFullObjectId(firstParent);
    const trees = firstParent
        ? [firstParent, commit.hash]
        : ["--root", "--no-commit-id", commit.hash];
    const args = ["diff-tree", "-r", "--name-status", "-M", "-z", ...trees, "--"];
    const result = await executor.runBinary(args, {
        signal,
        maxOutputBytes: PUSH_COMMIT_FILES_MAX_BYTES,
    });
    const records = parseCommitNameStatus(result.stdout.toString("utf8"));
    if (result.truncated) records.pop();
    return {
        files: records.slice(0, PUSH_COMMIT_FILE_LIMIT),
        truncated: result.truncated || records.length > PUSH_COMMIT_FILE_LIMIT,
    };
}

/**
 * The `git push` arguments for a request. The source is the commit the user reviewed, so a branch
 * moved by another program meanwhile pushes nothing new; only `--set-upstream` needs the branch's
 * full ref there, which the push checks right before (see {@link pushToTarget}). A force push
 * leases exactly the target ref at the tip IntelliGit read, so tags pushed with it are never forced
 * and a moved server branch makes Git refuse the push. Unchecked Push tags also overrides a
 * configured `push.followTags`.
 */
export function buildPushArguments(request: PushToTargetRequest): string[] {
    // Porcelain: one line per ref, so the dialog can say which tags the server took.
    const args = ["push", "--porcelain"];
    if (request.tags === "follow") args.push("--follow-tags");
    else if (request.tags === "all") args.push("--tags");
    else args.push("--no-follow-tags");
    if (request.forceWithLease) {
        args.push(
            `--force-with-lease=${HEADS}${request.remoteBranch}:${request.forceWithLease.expectedOid}`,
        );
    }
    // The branch by its full name, as `git push` names it to pre-push hooks; pushToTarget checks
    // under the mutation gate that it is at the reviewed commit right before.
    args.push(
        "--end-of-options",
        request.remote,
        `${HEADS}${request.branch}:${HEADS}${request.remoteBranch}`,
    );
    return args;
}

/**
 * The submodule half of a push under `push.recurseSubmodules=on-demand` or `only`: Git pushes the
 * submodules with the superproject's refspec, and an object ID names no ref in them, so this step
 * names `source`: `HEAD` for the checked-out branch, as `git push` does, so a detached submodule is
 * refused rather than having its same-named branch pushed, or else the branch, which
 * {@link pushToTarget} has just checked is at the reviewed commit. The superproject is left
 * alone; the lease only keeps a force push from being refused here.
 */
function buildSubmodulePushArguments(request: PushToTargetRequest, source: string): string[] {
    const args = ["push", "--recurse-submodules=only"];
    if (request.forceWithLease) {
        args.push(
            `--force-with-lease=${HEADS}${request.remoteBranch}:${request.forceWithLease.expectedOid}`,
        );
    }
    args.push("--end-of-options", request.remote, `${source}:${HEADS}${request.remoteBranch}`);
    return args;
}

/**
 * Whether Git would push the submodules first (`on-demand`, also what `submodule.recurse=true`
 * means for push) or only the submodules (`only`); `undefined` for `check`, `no` or unset.
 */
async function readSubmodulePushMode(
    run: (args: string[], options: { expectedExitCodes: number[] }) => Promise<string>,
): Promise<"on-demand" | "only" | undefined> {
    const read = async (args: string[]) => (await run(args, { expectedExitCodes: [0, 1] })).trim();
    const configured = await read(["config", "--get", "push.recurseSubmodules"]);
    const mode =
        configured ||
        ((await read(["config", "--type=bool", "--get", "submodule.recurse"])) === "true"
            ? "on-demand"
            : "");
    return mode === "on-demand" || mode === "only" ? mode : undefined;
}

const SUBMODULES_ONLY =
    "push.recurseSubmodules is set to only, which pushes the submodules alone. Push from a terminal.";

/**
 * Runs a plain `git push`, as the dialog's notice describes it, while the branch is still checked
 * out at the commit the dialog listed and Git would still update the refs the notice listed, from
 * the same commits. The checks and the push share the repository mutation gate.
 *
 * @throws PushBranchMovedError when HEAD, the branch or Git's push changed; nothing is pushed then.
 */
export async function pushAsGit(
    executor: GitExecutor,
    reviewed: {
        readonly branch: string;
        readonly oid: string;
        readonly refs: readonly string[];
        readonly sources: readonly string[];
        readonly urls: readonly string[];
        readonly remote: string;
    },
): Promise<string> {
    assertValidBranchName(reviewed.branch);
    assertFullObjectId(reviewed.oid);
    return executor.runWithinMutationGate(async (run) => {
        const head = await run(["symbolic-ref", "-q", "HEAD"], { expectedExitCodes: [0, 1] });
        const tip = await readExactRefCommit(run, `${HEADS}${reviewed.branch}`);
        if (withoutLineEnd(head) !== `${HEADS}${reviewed.branch}` || tip !== reviewed.oid) {
            throw new PushBranchMovedError(reviewed.branch);
        }
        if ((await readSubmodulePushMode(run)) === "only") throw new Error(SUBMODULES_ONLY);
        if (await pushSettingsForce(run, reviewed.remote)) {
            throw new PushBranchMovedError(reviewed.branch);
        }
        const now = readDryRunRefs(
            await run(["push", "--no-verify", "--porcelain", "--dry-run"], {
                expectedExitCodes: [0, 1],
            }),
        );
        const sources = await readSourceCommits(run, now.refs);
        if (
            now.forced ||
            now.refs.join("\n") !== reviewed.refs.join("\n") ||
            now.urls.join("\n") !== reviewed.urls.join("\n") ||
            sources.join("\n") !== reviewed.sources.join("\n")
        ) {
            throw new PushBranchMovedError(reviewed.branch);
        }
        return run(["push"], { expectedExitCodes: [0] });
    });
}

/** The push landed, but the branch could not be set to track the server branch. */
export class PushUpstreamNotSetError extends Error {
    /**
     * Names the pushed branch and keeps Git's error as the cause. `pushError` is the push's own
     * failure, such as a rejected tag, when the branch landed anyway; it stays the main failure.
     */
    constructor(
        branch: string,
        cause: unknown,
        readonly pushError?: unknown,
    ) {
        super(`Pushed ${branch}, but its upstream could not be set: ${getErrorMessage(cause)}`, {
            cause,
        });
        this.name = "PushUpstreamNotSetError";
    }
}

/**
 * Pushes the branch while it still points at the commit the user reviewed. The check and the push
 * share the repository mutation gate, so no IntelliGit operation moves the branch in between.
 *
 * @throws PushBranchMovedError when the branch points elsewhere; nothing is pushed then.
 */
export async function pushToTarget(
    executor: GitExecutor,
    request: PushToTargetRequest,
): Promise<string> {
    assertValidBranchName(request.branch);
    assertValidRemoteName(request.remote);
    assertValidBranchName(request.remoteBranch, "remote branch name");
    assertFullObjectId(request.expectedOid);
    if (request.serverOid !== undefined) assertFullObjectId(request.serverOid);
    // The lease is the tip the server check below confirms, so Git itself refuses the push if
    // the server branch moves between the check and the push.
    if (request.forceWithLease && request.forceWithLease.expectedOid !== request.serverOid) {
        throw new Error("A force push's lease must be the server tip the push checks.");
    }
    for (const ref of [request.trackingRef, request.pushedTrackingRef]) {
        // Git refuses control characters and ASCII spaces in a ref; `\s` would also refuse a
        // no-break space, which a branch name may hold.
        if (ref !== undefined && !/^refs\/[^\0-\x20\x7f]+$/.test(ref)) {
            throw new Error("Invalid remote-tracking ref for a push.");
        }
    }
    const args = buildPushArguments(request);
    return executor.runWithinMutationGate(async (run) => {
        const tip = await readExactRefCommit(run, `${HEADS}${request.branch}`);
        if (tip !== request.expectedOid) throw new PushBranchMovedError(request.branch);
        // The fetch refspecs decide which tracking refs the push moves; changed since the review,
        // the dialog reads the target again.
        const mapping = parseBranchMappingConfig(
            await run([...BRANCH_MAPPING_CONFIG_ARGS], { expectedExitCodes: [0, 1] }),
        );
        if (
            findTrackingRefOfServerBranch(mapping, request.remote, request.remoteBranch) !==
                request.trackingRef ||
            findPushedTrackingRef(mapping, request.remote, request.remoteBranch) !==
                request.pushedTrackingRef
        ) {
            throw new PushBranchMovedError(request.branch);
        }
        // A symbolic ref can appear after the dialog read the target.
        if (request.pushedTrackingRef) {
            await assertNotSymbolicTrackingRef(run, request, request.pushedTrackingRef);
        }
        // The server branch right before the push, with the push's own credentials: a branch that
        // moved, appeared or vanished since the commits were listed would take other commits.
        const serverRef = `${HEADS}${request.remoteBranch}`;
        const fetchUrls = await run(["remote", "get-url", "--all", request.remote]);
        const pushUrls = await run(["remote", "get-url", "--push", "--all", request.remote]);
        // Every URL the push goes to. By the remote's name when it pushes where it fetches, so
        // its own settings, such as remote.<name>.uploadpack, apply.
        const urls = pushUrls.split("\n").filter(Boolean);
        // ls-remote by name reads only the first of several URLs.
        const servers = pushUrls === fetchUrls && urls.length === 1 ? [request.remote] : urls;
        const tips = new Set<string | undefined>();
        for (const server of servers) {
            tips.add(await readServerTip(run, request.remote, server, serverRef));
        }
        if (tips.size > 1) {
            throw new Error(
                `The push URLs of ${request.remote} have ${serverRef} at different commits.`,
            );
        }
        const [onServer] = tips;
        if (onServer !== request.serverOid) throw new PushServerMovedError(request, onServer);
        // Whether the server branch now has the reviewed commit. A push can fail for a rejected
        // tag after the branch landed, or succeed without it under push.recurseSubmodules=only.
        const landed = async (pushed: boolean): Promise<boolean> => {
            if (!request.trackingRef) return pushed;
            return (await readExactRefCommit(run, request.trackingRef)) === request.expectedOid;
        };
        // What `--set-upstream` would configure; an object ID source does not set it.
        const setUpstream = async (pushError?: unknown): Promise<void> => {
            // An upstream on a local branch (`remote = .`), or one set while the dialog was open,
            // stays: the push only names a server branch for a branch that tracks none.
            const merge = await run(["config", "--get", `branch.${request.branch}.merge`], {
                expectedExitCodes: [0, 1],
            });
            if (merge.trim()) return;
            try {
                await run(["config", `branch.${request.branch}.remote`, request.remote]);
                await run([
                    "config",
                    `branch.${request.branch}.merge`,
                    `${HEADS}${request.remoteBranch}`,
                ]);
            } catch (error) {
                throw new PushUpstreamNotSetError(request.branch, error, pushError);
            }
        };
        const submodules = await readSubmodulePushMode(run);
        // `only` leaves the branch unpushed, which the dialog's Push cannot do.
        if (submodules === "only") throw new Error(SUBMODULES_ONLY);
        // A failed push proves the branch landed only if its tracking ref moved onto the commit;
        // one already there says nothing about this push.
        const trackedBefore = request.trackingRef
            ? await readExactRefCommit(run, request.trackingRef)
            : undefined;
        let output = "";
        try {
            if (submodules) {
                const head = await run(["symbolic-ref", "-q", "HEAD"], {
                    expectedExitCodes: [0, 1],
                });
                const branchRef = `${HEADS}${request.branch}`;
                // As main's push did: `HEAD:<server branch>` for a force push or another server
                // branch name, where Git refuses a submodule not on the same-named branch, and
                // the branch for a plain push to the same name.
                const named = request.forceWithLease || request.remoteBranch !== request.branch;
                const source = named && withoutLineEnd(head) === branchRef ? "HEAD" : branchRef;
                output = await run(buildSubmodulePushArguments(request, source));
            }
            // The reviewed branch follows, under `only` too, which the click on Push asked for.
            // After the submodule step, `check` still refuses a pushed tag whose submodule
            // commit the server lacks, and it needs no ref name.
            const pushed = await run(
                submodules ? ["push", "--recurse-submodules=check", ...args.slice(1)] : args,
            );
            output += pushed;
            await assertPushedReviewed(run, request, pushed);
        } catch (caught) {
            await assertFailedPushSentReviewed(run, request, caught);
            const error = withPushReport(caught, request.remoteBranch, urls.length);
            if (
                request.setUpstream &&
                trackedBefore !== request.expectedOid &&
                (await landed(false))
            ) {
                await setUpstream(error);
            }
            throw error;
        }
        if (request.setUpstream && (await landed(true))) await setUpstream();
        return output;
    });
}

/**
 * The commit a server has the branch at, read with the push's own credentials. ls-remote matches
 * the pattern's tail, as in refs/heads/refs/heads/x, so only the exact name counts.
 */
async function readServerTip(
    run: (args: string[]) => Promise<string>,
    remote: string,
    server: string,
    serverRef: string,
): Promise<string | undefined> {
    const rows = (await run(["ls-remote", "--end-of-options", server, serverRef]))
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("\t"));
    const onServer = rows.find((fields) => fields[1] === serverRef)?.[0];
    // Without the exact branch, Git's push updates such a tail match instead of creating it.
    const lookalike = onServer === undefined ? rows[0]?.[1] : undefined;
    if (lookalike) {
        throw new Error(
            `${remote} has ${lookalike}, which Git would update instead of creating ${serverRef}.`,
        );
    }
    return onServer;
}

/**
 * Refuses a push whose branch line in Git's porcelain report shows another commit than the one
 * the dialog listed: `old..new` or `old...new` with another `new`, or a new branch or "up to
 * date" while the local branch no longer points at the commit.
 * Each happens when the branch is reset or amended between the check and the push.
 *
 * @throws PushedOtherCommitError then; a refused or missing branch line is left to the caller.
 */
async function assertPushedReviewed(
    run: (args: string[], options?: { expectedExitCodes: number[] }) => Promise<string>,
    request: PushToTargetRequest,
    porcelain: string,
): Promise<void> {
    const destination = `${HEADS}${request.remoteBranch}`;
    const lines = porcelain
        .replace(ANSI_COLOR, "")
        .split("\n")
        .map((line) => line.split("\t"))
        .filter(
            ([flag, ref]) =>
                flag?.length === 1 && flag !== "!" && ref?.split(":")[1] === destination,
        );
    let tip: string | undefined;
    for (const [flag, , summary = ""] of lines) {
        const pushedTo = /\.\.\.?([0-9a-f]+)/.exec(summary)?.[1];
        let sent: boolean;
        // "Up to date" and a new branch name no commit: the branch, still at the listed commit
        // under the gate, says what the server now has.
        if (flag !== "=" && pushedTo) sent = request.expectedOid.startsWith(pushedTo);
        else {
            tip ??= await readExactRefCommit(run, `${HEADS}${request.branch}`);
            sent = tip === request.expectedOid;
        }
        if (!sent) throw new PushedOtherCommitError(request.branch);
    }
}

/** The same check on a push Git failed for another ref, such as a tag, but reported on. */
async function assertFailedPushSentReviewed(
    run: (args: string[], options?: { expectedExitCodes: number[] }) => Promise<string>,
    request: PushToTargetRequest,
    caught: unknown,
): Promise<void> {
    if (caught instanceof PushedOtherCommitError) throw caught;
    const stdout = (caught as { stdout?: unknown } | undefined)?.stdout;
    if (Buffer.isBuffer(stdout)) await assertPushedReviewed(run, request, stdout.toString("utf8"));
}

/** Whether the remote's push settings force: a `+` push refspec, or `remote.<name>.mirror`. */
async function pushSettingsForce(
    run: (args: string[], options?: { expectedExitCodes: number[] }) => Promise<string>,
    remote: string,
): Promise<boolean> {
    assertValidRemoteName(remote);
    const refspecs = await run(["config", "--get-all", `remote.${remote}.push`], {
        expectedExitCodes: [0, 1],
    });
    const mirror = await run(["config", "--type=bool", "--get", `remote.${remote}.mirror`], {
        expectedExitCodes: [0, 1],
    });
    return (
        refspecs.split("\n").some((refspec) => refspec.startsWith("+")) || mirror.trim() === "true"
    );
}

/** Whether Git refused a force-with-lease push because the server branch was not at the lease. */
export function isStaleLeaseRejection(error: unknown): boolean {
    // Git's line about the ref starts with "!" and may be translated, except for these words. A
    // configured color.transport colors it, so the color codes go first.
    const message = getErrorMessage(error).replace(ANSI_COLOR, "");
    return /^ *!.*\(stale info\)$/m.test(message);
}

/** The SGR color sequences Git writes with `color.transport`. */
const ANSI_COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function assertFullObjectId(value: string): void {
    if (!FULL_OID.test(value)) throw new Error("Invalid object ID for a push.");
}
