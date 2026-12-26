import { randomUUID } from "node:crypto";
import { lstat, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertValidBranchName, assertValidRemoteName } from "../utils/gitRefs";
import type { GitExecutor } from "./executor";
import { WHOLE_INDEX_OPERATION_MARKERS } from "./wholeIndexOperationWatcher";

type RunGit = Parameters<Parameters<GitExecutor["runWithinMutationGate"]>[0]>[0];

/** The repository identity approved before a dialog; HEAD changes invalidate that approval. */
export interface PullUpdateContext {
    repositoryRoot: string;
    branch: string;
    head: string;
    upstream: string;
    dirty: boolean;
}

/** A retained recovery copy. Only its immutable object ID is ever used for restoration. */
interface PullUpdateBackup {
    oid: string;
    message: string;
}

/** Unsupported starting states are refused without saving or integrating anything. */
export type PullUpdateRefusal =
    | "detached"
    | "unborn"
    | "no-upstream"
    | "upstream-gone"
    | "active-operation"
    | "unmerged"
    | "unsupported-submodule"
    | "nested-repository"
    | "context-changed";

/**
 * Another branch is checked out than the one Pull is for. When `fromMenu`, `expected` is the branch
 * the branch menu showed as current, empty for a detached HEAD; otherwise it is the branch the caller
 * bound Pull to or the one checked out when Pull was prepared.
 */
export interface PullBranchChange {
    checkedOut: string;
    expected: string;
    fromMenu: boolean;
}

/** A refused Pull; one refused because another branch is checked out names that branch. */
type PullUpdateRefused =
    | { kind: "refused"; reason: PullUpdateRefusal }
    | { kind: "refused"; reason: "context-changed"; branchChange: PullBranchChange };

/** Failures retain diagnostics and distinguish restored work from uncertain partial mutations. */
interface PullUpdateFailure {
    kind: "failed";
    phase: "preflight" | "save" | "pull" | "restore";
    error: unknown;
    localChanges: "untouched" | "restored" | "saved" | "uncertain";
    backup?: PullUpdateBackup;
    /** A save can create a recoverable entry even when reading its identity subsequently fails. */
    backupName?: string;
}

/** Read-only preparation captures the command's repository ownership before user consent. */
export type PullUpdatePreparation =
    { kind: "ready"; context: PullUpdateContext } | PullUpdateRefused | PullUpdateFailure;

/** Git outcomes are returned before UI work; neither conflicts nor failures trigger a retry. */
export type PullUpdateResult =
    | { kind: "complete"; backup?: PullUpdateBackup }
    | { kind: "confirmation-required"; context: PullUpdateContext }
    | PullUpdateRefused
    | {
          kind: "integration-conflict";
          error: unknown;
          backup?: PullUpdateBackup;
          hasUnmergedPaths: boolean;
      }
    | {
          kind: "restore-failed";
          integration: "succeeded" | "failed";
          integrationError?: unknown;
          error: unknown;
          backup: PullUpdateBackup;
          hasUnmergedPaths: boolean;
      }
    | PullUpdateFailure;

/** Selects how incoming commits are integrated after local work has been saved. */
export type PullUpdateStrategy = "rebase" | "merge";

/**
 * Where the incoming commits come from.
 *
 * - `upstream`: Pull fetches and integrates the current branch's upstream (plain `git pull`). A
 *   caller that names `branch` is refused once another branch is checked out.
 * - `remoteBranch`: Pull fetches only this remote branch and integrates it, so the current branch
 *   needs no upstream of its own (Pull into … Using Rebase/Merge). A caller that names `into`, the
 *   branch the menu showed as current, is refused once another branch is checked out.
 * - `fetchedUpstream`: integrates the upstream commit `tip` that the caller fetched a moment ago,
 *   without fetching again (Checkout and Update on a diverged branch). It is refused unless `branch`
 *   is still checked out and its upstream still points at `tip`, checked again right before the
 *   integration starts. `forkPoint` is the commit the branch forked from its upstream at, read
 *   before that fetch; without one, a rebase replays every commit that `tip` does not contain.
 */
export type PullUpdateSource =
    | { kind: "upstream"; branch?: string }
    | { kind: "remoteBranch"; remote: string; branch: string; into?: string }
    | { kind: "fetchedUpstream"; branch: string; tip: string; forkPoint?: string };

const UPSTREAM_SOURCE: PullUpdateSource = { kind: "upstream" };

const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Consent permits saving Git-reported on-disk changes, excluding ignored files and editor buffers. */
export interface PullUpdateOptions {
    expected: PullUpdateContext;
    saveLocalChanges: boolean;
    /** Captured before consent; Git configuration cannot override this integration choice. */
    strategy: PullUpdateStrategy;
    /** Defaults to the current branch's upstream. */
    source?: PullUpdateSource;
    onProgress?: (phase: "saving" | "pulling" | "restoring") => void;
}

interface UpdateState extends PullUpdateContext {
    activeOperation: boolean;
    hasUnmergedPaths: boolean;
    unsupportedSubmodule: boolean;
    nestedRepository: boolean;
    /** Tracking is configured, but Git has no remote-tracking ref for it (deleted on the remote). */
    upstreamGone: boolean;
}

/** Distinguishes absent metadata from inaccessible metadata; inspection errors must stop mutation. */
async function exists(file: string): Promise<boolean> {
    try {
        await lstat(file);
        return true;
    } catch (error) {
        if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
            return false;
        throw error;
    }
}

/** Reads NUL-delimited status so whitespace and Unicode paths do not change preflight meaning. */
async function readState(run: RunGit): Promise<UpdateState> {
    const [root, gitDir, output] = await Promise.all([
        run(["rev-parse", "--show-toplevel"]),
        run(["rev-parse", "--absolute-git-dir"]),
        run([
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=all",
            "--ignore-submodules=none",
            "-z",
        ]),
    ]);
    const records = output.split("\0");
    const header = (name: string): string =>
        records.find((entry) => entry.startsWith(`# branch.${name} `))?.slice(name.length + 10) ??
        "";
    const branch = header("head");
    const head = header("oid");
    if (!branch || !head) throw new Error("Git did not report branch ownership.");
    const repositoryRoot = path.resolve(root.trim());
    const entries: string[] = [];
    for (let index = 0; index < records.length; index++) {
        const record = records[index];
        if (!record || record.startsWith("# ")) continue;
        entries.push(record);
        if (record.startsWith("2 ")) index++;
    }
    let nestedRepository = false;
    for (const entry of entries.filter((record) => record.startsWith("? "))) {
        const parts = entry.slice(2).split("/").filter(Boolean);
        const directoryCount = entry.endsWith("/") ? parts.length : parts.length - 1;
        for (let length = 1; length <= directoryCount; length++) {
            if (await exists(path.join(repositoryRoot, ...parts.slice(0, length), ".git"))) {
                nestedRepository = true;
                break;
            }
        }
    }
    const markers = await Promise.all(
        WHOLE_INDEX_OPERATION_MARKERS.map((marker) => exists(path.join(gitDir.trim(), marker))),
    );
    // Git prints `branch.ab` only when the configured upstream ref exists; resolving a gone upstream
    // fails, and a source that does not use the upstream must still be able to read the state.
    const upstreamConfigured = header("upstream") !== "";
    const upstreamGone =
        upstreamConfigured && !records.some((entry) => entry.startsWith("# branch.ab "));
    return {
        repositoryRoot,
        branch,
        head,
        upstream:
            upstreamConfigured && !upstreamGone
                ? (await run(["rev-parse", "--symbolic-full-name", "@{upstream}"])).trim()
                : "",
        dirty: entries.length > 0,
        activeOperation: markers.some(Boolean),
        hasUnmergedPaths: entries.some((entry) => entry.startsWith("u ")),
        unsupportedSubmodule: entries.some((entry) => {
            const fields = entry.split(" ");
            return (
                (fields[0] === "1" || fields[0] === "2") &&
                (fields[2].startsWith("S") || fields.slice(3, 6).includes("160000"))
            );
        }),
        nestedRepository,
        upstreamGone,
    };
}

/** Refuses only unsupported states; ordinary dirty files instead require explicit consent. */
function refusal(state: UpdateState, source: PullUpdateSource): PullUpdateRefusal | undefined {
    if (state.branch === "(detached)") return "detached";
    if (state.head === "(initial)") return "unborn";
    if (state.activeOperation) return "active-operation";
    if (state.hasUnmergedPaths) return "unmerged";
    if (source.kind !== "remoteBranch") {
        if (state.upstreamGone) return "upstream-gone";
        if (!state.upstream) return "no-upstream";
    }
    if (state.unsupportedSubmodule) return "unsupported-submodule";
    if (state.nestedRepository) return "nested-repository";
    return undefined;
}

/**
 * Compares the approved repository, branch and tracking ref; callers choose whether HEAD may move.
 * A `remoteBranch` source does not use the tracking ref, and its own fetch can bring back a missing one.
 */
function sameContext(
    actual: PullUpdateContext,
    expected: PullUpdateContext,
    source: PullUpdateSource,
    compareHead: boolean,
): boolean {
    return (
        actual.repositoryRoot === expected.repositoryRoot &&
        actual.branch === expected.branch &&
        (source.kind === "remoteBranch" || actual.upstream === expected.upstream) &&
        (!compareHead || actual.head === expected.head)
    );
}

/**
 * Adds to `refusal` the checks of what the caller named: a source no longer applies once another
 * branch was checked out after the caller chose it, and a fetched-upstream source also once another
 * fetch moved the upstream away from the commit the caller fetched.
 */
async function readRefusal(
    run: RunGit,
    state: UpdateState,
    source: PullUpdateSource,
): Promise<PullUpdateRefused | undefined> {
    const reason = refusal(state, source);
    if (reason) return { kind: "refused", reason };
    const named = source.kind === "remoteBranch" ? source.into : source.branch;
    if (named !== undefined && state.branch !== named)
        return branchChanged(state, named, source.kind === "remoteBranch");
    if (source.kind !== "fetchedUpstream") return undefined;
    const tip = (await run(["rev-parse", "--verify", "@{upstream}^{commit}"])).trim();
    return tip === source.tip ? undefined : { kind: "refused", reason: "context-changed" };
}

/**
 * The refusal for `state` having another branch checked out than `expected`, naming the one it has.
 * `refusal` has already refused a detached HEAD, so that branch is a real one.
 */
function branchChanged(state: UpdateState, expected: string, fromMenu: boolean): PullUpdateRefused {
    return {
        kind: "refused",
        reason: "context-changed",
        branchChange: { checkedOut: state.branch, expected, fromMenu },
    };
}

/**
 * Refuses a Pull whose approved repository, branch, tracking ref or HEAD changed since it was
 * prepared; when another branch of the same repository is checked out, the refusal names it.
 */
function contextRefusal(
    state: UpdateState,
    expected: PullUpdateContext,
    source: PullUpdateSource,
): PullUpdateRefused | undefined {
    if (sameContext(state, expected, source, true)) return undefined;
    return state.repositoryRoot === expected.repositoryRoot && state.branch !== expected.branch
        ? branchChanged(state, expected.branch, false)
        : { kind: "refused", reason: "context-changed" };
}

/** Performs no mutations and propagates read failures as explicit preflight outcomes. */
export async function preparePullUpdate(
    run: RunGit,
    source: PullUpdateSource = UPSTREAM_SOURCE,
): Promise<PullUpdatePreparation> {
    try {
        const state = await readState(run);
        const refused = await readRefusal(run, state, source);
        if (refused) return refused;
        const { repositoryRoot, branch, head, upstream, dirty } = state;
        return { kind: "ready", context: { repositoryRoot, branch, head, upstream, dirty } };
    } catch (error) {
        return { kind: "failed", phase: "preflight", error, localChanges: "untouched" };
    }
}

/**
 * Builds the one integration command for a source. Every form disables Git's own autostash so the
 * named backup stays the only copy of local work; `--ff` and `--no-edit` keep merge.ff and editor
 * configuration from changing the selected merge into a refusal or a prompt.
 */
function integrationArgs(strategy: PullUpdateStrategy, source: PullUpdateSource): string[] {
    if (source.kind === "fetchedUpstream") {
        if (!FULL_OBJECT_ID.test(source.tip)) throw new Error("Invalid fetched commit for Pull.");
        if (source.forkPoint !== undefined && !FULL_OBJECT_ID.test(source.forkPoint))
            throw new Error("Invalid fork point for Pull.");
        // The fetched commit itself is integrated, so a later fetch cannot change what is pulled.
        // `resolveFetchedArgs` adds the rebase's replay boundary and the merge message.
        return strategy === "rebase"
            ? ["rebase", "--no-autostash", "--onto", source.tip]
            : ["merge", "--no-autostash", "--no-edit", "--ff", "--no-log", source.tip];
    }
    const pull =
        strategy === "rebase"
            ? ["pull", "--rebase", "--no-autostash"]
            : ["pull", "--no-rebase", "--no-autostash", "--no-edit", "--ff"];
    if (source.kind === "upstream") return pull;
    // A full ref name cannot resolve to a tag that shares the branch name.
    return [
        ...pull,
        assertValidRemoteName(source.remote),
        `refs/heads/${assertValidBranchName(source.branch, "remote branch name")}`,
    ];
}

/** Whether `commit` contains `ancestor`, a full object ID. */
async function contains(run: RunGit, commit: string, ancestor: string): Promise<boolean> {
    const base = await run(["merge-base", commit, ancestor], { expectedExitCodes: [0, 1] });
    return base.trim() === ancestor;
}

/**
 * Settles, before the last check that the upstream still points at the fetched commit, what a
 * fetched-upstream integration would otherwise read from the upstream later, so a fetch landing
 * after that check changes nothing.
 *
 * Rebase gets its replay boundary as a commit ID. As in `git pull --rebase`, that is the fork point
 * from before the fetch, unless the fetched commit contains it: then the fetched commit excludes
 * more. The fetched commit is also used when the branch has moved and no longer contains the fork
 * point, because commits the fork point contains would be dropped. Merge gets the message
 * `git merge @{upstream}` would write instead of one naming the commit ID; Git's own formatter
 * writes it, so merge.log and merge.suppressDest still apply, and `--no-log` keeps merge from
 * adding the log a second time.
 */
async function resolveFetchedArgs(
    run: RunGit,
    args: string[],
    source: PullUpdateSource,
    upstream: string,
): Promise<string[]> {
    if (source.kind !== "fetchedUpstream") return args;
    if (args[0] === "rebase") {
        const { forkPoint, tip } = source;
        const useForkPoint =
            forkPoint !== undefined &&
            (await contains(run, "HEAD", forkPoint)) &&
            !(await contains(run, tip, forkPoint));
        return [...args, useForkPoint ? forkPoint : tip];
    }
    const file = path.join(tmpdir(), `intelligit-merge-message-${randomUUID()}`);
    const name = upstream.replace(/^refs\/remotes\//, "");
    await writeFile(file, `${source.tip}\t\tremote-tracking branch '${name}' of .\n`);
    try {
        const message = (await run(["fmt-merge-msg", "-F", file])).trimEnd();
        return ["merge", "-m", message, ...args.slice(1)];
    } finally {
        await rm(file, { force: true });
    }
}

/** Lists full immutable stash identities; malformed or unreadable lists never mean an empty stack. */
async function listStashes(run: RunGit): Promise<PullUpdateBackup[]> {
    const fields = (await run(["stash", "list", "-z", "--format=%H%x00%gs"])).split("\0");
    if (fields.at(-1) === "") fields.pop();
    if (fields.length % 2) throw new Error("Cannot verify stash identities.");
    const entries: PullUpdateBackup[] = [];
    for (let index = 0; index < fields.length; index += 2) {
        if (!FULL_OBJECT_ID.test(fields[index])) throw new Error("Cannot verify stash identity.");
        entries.push({ oid: fields[index], message: fields[index + 1] });
    }
    return entries;
}

/** Progress is presentation-only and cannot interrupt saving or change a verified Git result. */
function progress(options: PullUpdateOptions, phase: "saving" | "pulling" | "restoring"): void {
    try {
        options.onProgress?.(phase);
    } catch {
        /* Continue the transaction if a disposed UI rejects progress. */
    }
}

/** Applies the owned object once and keeps integration failure independent from restore failure. */
async function restoreBackup(
    run: RunGit,
    options: PullUpdateOptions,
    backup: PullUpdateBackup,
    restoredHead: string,
    integrationError: unknown,
): Promise<PullUpdateResult> {
    try {
        await run(["cat-file", "-e", `${backup.oid}^{commit}`]);
        progress(options, "restoring");
        await run(["stash", "apply", "--index", backup.oid]);
        const state = await readState(run);
        if (
            state.activeOperation ||
            state.hasUnmergedPaths ||
            !sameContext(
                state,
                { ...options.expected, head: restoredHead },
                options.source ?? UPSTREAM_SOURCE,
                true,
            )
        ) {
            throw new Error(
                "Repository changed during restoration; inspect current files and the retained backup.",
            );
        }
    } catch (error) {
        let hasUnmergedPaths = false;
        try {
            hasUnmergedPaths = (await readState(run)).hasUnmergedPaths;
        } catch {
            /* The original restore failure remains authoritative. */
        }
        return {
            kind: "restore-failed",
            integration: integrationError ? "failed" : "succeeded",
            integrationError,
            error,
            backup,
            hasUnmergedPaths,
        };
    }
    return integrationError
        ? {
              kind: "failed",
              phase: "pull",
              error: integrationError,
              localChanges: "restored",
              backup,
          }
        : { kind: "complete", backup };
}

/**
 * Saves, integrates with the selected strategy, and applies one owned stash under the held gate.
 * The supplied runner must be ungated and pinned to the captured worktree. Every backup remains
 * in the stash list, including after success; conflicts require deliberate manual recovery.
 */
export async function pullUpdateWithinGate(
    run: RunGit,
    options: PullUpdateOptions,
): Promise<PullUpdateResult> {
    const source = options.source ?? UPSTREAM_SOURCE;
    let phase: PullUpdateFailure["phase"] = "preflight";
    let backup: PullUpdateBackup | undefined;
    let backupName: string | undefined;
    let saveAttempted = false;
    try {
        const args = integrationArgs(options.strategy, source);
        let state = await readState(run);
        const refused =
            (await readRefusal(run, state, source)) ??
            contextRefusal(state, options.expected, source);
        if (refused) return refused;
        if (state.dirty && !options.saveLocalChanges)
            return { kind: "confirmation-required", context: state };
        const pullArgs = await resolveFetchedArgs(run, args, source, state.upstream);
        if (state.dirty) {
            phase = "save";
            const before = new Set((await listStashes(run)).map((entry) => entry.oid));
            backupName = `IntelliGit update: ${state.branch} ${new Date().toISOString()} [${randomUUID()}]`;
            progress(options, "saving");
            saveAttempted = true;
            let saveError: unknown;
            try {
                await run(["stash", "push", "--include-untracked", "--message", backupName]);
            } catch (error) {
                saveError = error;
            }
            const owned = (await listStashes(run)).filter(
                (entry) => entry.message.endsWith(`: ${backupName}`) && !before.has(entry.oid),
            );
            const identities = new Set(owned.map((entry) => entry.oid));
            if (identities.size === 1) backup = { oid: owned[0].oid, message: backupName };
            if (saveError)
                return {
                    kind: "failed",
                    phase,
                    error: saveError,
                    localChanges: "uncertain",
                    backup,
                    backupName,
                };
            if (!backup)
                throw new Error(
                    "Cannot identify the new named backup; inspect the stash list before recovery.",
                );
            state = await readState(run);
        }
        // Checked again after the save, and after a fetched source's boundary was chosen.
        if (
            state.dirty ||
            !sameContext(state, options.expected, source, true) ||
            (await readRefusal(run, state, source))
        )
            throw new Error(
                "The repository, branch or upstream changed before Pull could start, so nothing was pulled.",
            );
        phase = "pull";
        progress(options, "pulling");
        let integrationError: unknown;
        try {
            await run(pullArgs);
        } catch (error) {
            integrationError = error;
        }
        state = await readState(run);
        if (state.activeOperation || state.hasUnmergedPaths) {
            return {
                kind: "integration-conflict",
                error: integrationError,
                backup,
                hasUnmergedPaths: state.hasUnmergedPaths,
            };
        }
        if (!sameContext(state, options.expected, source, false) || state.dirty) {
            return {
                kind: "failed",
                phase,
                error:
                    integrationError ??
                    new Error(
                        "Repository changed during pull; automatic restoration was not attempted.",
                    ),
                localChanges: backup ? "saved" : "uncertain",
                backup,
            };
        }
        if (backup) {
            return restoreBackup(run, options, backup, state.head, integrationError);
        }
        if (integrationError)
            return {
                kind: "failed",
                phase: "pull",
                error: integrationError,
                localChanges: "untouched",
            };
        return { kind: "complete" };
    } catch (error) {
        return {
            kind: "failed",
            phase,
            error,
            localChanges: saveAttempted ? "uncertain" : "untouched",
            backup,
            backupName,
        };
    }
}
