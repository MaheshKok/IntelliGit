// Tag actions from the branch tree's Tags section: checkout, new branch, diff with the working
// tree, merge, push, and delete locally or on a remote. Every Git command names the tag by its full
// ref, so a branch or file with the same name is never taken instead.

import { randomBytes } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";
import type { ChangelistStore } from "../changes/changelistStore";
import type { GitBinaryRunResult, GitExecutor } from "../git/executor";
import type { GitOps } from "../git/operations";
import { logGitOpsWarning } from "../git/operationSupport";
import { tagRef, type GitTagRef } from "../git/tags";
import { detach } from "../utils/detach";
import { getErrorMessage } from "../utils/errors";
import { assertValidBranchName, isValidBranchName, isValidRemoteName } from "../utils/gitRefs";
import { runWithNotificationProgress, showTimedInformationMessage } from "../utils/notifications";
import type { TagAction, TagActionRequest } from "../webviews/protocol/tags";
import { runMergeCommand, type MergeLabels } from "./mergeCommand";
import {
    rejectWhenChangelistOperationUnfinished,
    rejectWhenOperationInProgress,
} from "./operationFence";
import { currentBranchRefusal, rejectWhenCurrentBranchChanged } from "./seenCurrentBranch";

/**
 * Command the Tags section's actions run through. It takes webview payloads only, so it is not
 * contributed to the Command Palette.
 */
export const TAG_ACTION_COMMAND = "intelligit.tagAction";

/** Repository services one tag action runs with, all bound to the repository of the clicked row. */
export interface TagCommandDeps {
    executor: Pick<GitExecutor, "run" | "runBinary" | "runWithinMutationGate">;
    gitOps: Pick<
        GitOps,
        | "readTagRef"
        | "getRemoteNames"
        | "getConflictFilesDetailed"
        | "getActiveOperation"
        | "getGitDirectories"
    >;
    /** Changelists of the repository, whose unfinished operations Git keeps no marker for. */
    changelists: Pick<ChangelistStore, "connect" | "get">;
    /** Refreshes the views of the repository the tag belongs to. */
    refresh: () => Promise<void>;
    openConflictSession: (labels: MergeLabels) => Promise<void>;
    refreshConflictUi: () => Promise<void>;
    /** Opens the tag ↔ working-tree comparison. */
    showDiffWithWorkingTree: (tagName: string) => Promise<void>;
    /**
     * Runs what the user picks later from the note after a delete in its own turn of the
     * repository's click queue (#548); without it, the choice runs at once.
     */
    inClickOrder?: (run: () => Promise<void>) => Promise<void>;
}

/** Actions that need the tag to name a commit; a tag of a tree or a blob gets none of them. */
const COMMIT_ACTIONS: ReadonlySet<TagAction> = new Set([
    "checkoutTag",
    "newBranchFromTag",
    "showTagDiffWithWorkingTree",
    "mergeTagIntoCurrent",
]);

/**
 * Runs one tag action. The tag is looked up again first, so a tag deleted or renamed since the
 * list was shown is reported instead of acted on.
 */
export async function runTagAction(deps: TagCommandDeps, request: TagActionRequest): Promise<void> {
    const name = assertValidBranchName(request.tagName, "tag name");
    const tag = await deps.gitOps.readTagRef(name);
    if (!tag) {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Tag {tag} no longer exists. Refresh the repository and try again.", {
                tag: name,
            }),
        );
        return;
    }
    if (
        request.seenObjectHash !== undefined &&
        request.seenObjectHash.toLowerCase() !== tag.objectHash
    ) {
        vscode.window.showErrorMessage(
            vscode.l10n.t(
                "Tag {tag} has changed since the list was shown. Refresh the repository and try again.",
                { tag: name },
            ),
        );
        return;
    }
    if (tag.targetType && COMMIT_ACTIONS.has(request.action)) {
        vscode.window.showErrorMessage(
            vscode.l10n.t(
                "Tag {tag} points at no commit, so it cannot be checked out, compared or merged.",
                { tag: name },
            ),
        );
        return;
    }
    switch (request.action) {
        case "checkoutTag":
            return checkoutTag(deps, tag);
        case "newBranchFromTag":
            return newBranchFromTag(deps, tag);
        case "showTagDiffWithWorkingTree":
            return deps.showDiffWithWorkingTree(tag.name);
        case "mergeTagIntoCurrent":
            return mergeTagIntoCurrent(deps, tag, request.seenCurrentBranch);
        case "pushTag":
            return pushTag(deps, tag);
        case "deleteTag":
            return deleteTag(deps, tag);
        case "deleteTagOnServer":
            return deleteTagOnServer(deps, tag);
        default: {
            const exhaustive: never = request.action;
            return exhaustive;
        }
    }
}

/**
 * Refuses while a Git operation or an operation into a changelist is unfinished. The dispatcher
 * checks both before the question; this checks again after it.
 */
async function rejectWhenHeadBusy(deps: TagCommandDeps): Promise<boolean> {
    return (
        (await rejectWhenOperationInProgress(deps.gitOps)) ||
        (await rejectWhenChangelistOperationUnfinished(deps.gitOps, deps.changelists))
    );
}

/** Checks the tag out as a detached HEAD after the same question Checkout Revision asks. */
async function checkoutTag(deps: TagCommandDeps, tag: GitTagRef): Promise<void> {
    const checkoutLabel = vscode.l10n.t("Checkout");
    const confirm = await vscode.window.showWarningMessage(
        vscode.l10n.t("Checkout tag {tag}? This creates a detached HEAD state.", { tag: tag.name }),
        { modal: true },
        checkoutLabel,
    );
    if (confirm !== checkoutLabel) return;
    // Again after the question: an operation may have begun while it was open.
    if (await rejectWhenHeadBusy(deps)) return;
    try {
        const refused = await deps.executor.runWithinMutationGate(async (run) => {
            const moved = await tagMovedRefusal(run, tag);
            if (moved) return moved;
            // With "--" the ref is never a file. Git still reports "HEAD detached at <tag>".
            await run(["checkout", "--detach", tagRef(tag.name), "--"]);
            return undefined;
        });
        if (refused) vscode.window.showErrorMessage(refused);
        else
            showTimedInformationMessage(vscode.l10n.t("Checked out tag {tag}.", { tag: tag.name }));
    } catch (err) {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Checkout failed: {message}", { message: getErrorMessage(err) }),
        );
    } finally {
        await deps.refresh();
    }
}

/** Creates a branch at the tag's commit and checks it out, as New Branch from does for a branch. */
async function newBranchFromTag(deps: TagCommandDeps, tag: GitTagRef): Promise<void> {
    const newName = await vscode.window.showInputBox({
        prompt: vscode.l10n.t("New branch from {branch}", { branch: tag.name }),
        placeHolder: "branch-name",
    });
    if (!newName) return;
    if (!isValidBranchName(newName)) {
        vscode.window.showErrorMessage(
            vscode.l10n.t(
                "Invalid branch name '{branch}'. Names must contain only alphanumeric characters, dots, dashes, underscores, or slashes, and must not start with a dash.",
                { branch: newName },
            ),
        );
        return;
    }
    // Again after the question: an operation may have begun while it was open.
    if (await rejectWhenHeadBusy(deps)) return;
    try {
        const refused = await deps.executor.runWithinMutationGate(async (run) => {
            const moved = await tagMovedRefusal(run, tag);
            if (moved) return moved;
            await run(["checkout", "-b", newName, tagRef(tag.name), "--"]);
            return undefined;
        });
        if (refused) {
            vscode.window.showErrorMessage(refused);
            return;
        }
        showTimedInformationMessage(
            vscode.l10n.t("Created and checked out {branch}", { branch: newName }),
        );
        await deps.refresh();
    } catch (err) {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Failed to create branch: {message}", { message: getErrorMessage(err) }),
        );
    }
}

/**
 * Merges the tag into the current branch the menu named, through the same confirmation and
 * conflict handling as Merge for a branch. It is refused once another branch is checked out.
 */
async function mergeTagIntoCurrent(
    deps: TagCommandDeps,
    tag: GitTagRef,
    seen: string | undefined,
): Promise<void> {
    if (await rejectWhenCurrentBranchChanged(deps.executor, seen)) return;
    await runMergeCommand(tag.name, deps.gitOps, {
        targetBranch: seen || undefined,
        // Again after the question: an operation may have begun while it was open.
        beforeMerge: async () => !(await rejectWhenHeadBusy(deps)),
        merge: () =>
            deps.executor.runWithinMutationGate(async (run) => {
                const refused =
                    (await currentBranchRefusal(run, seen)) ?? (await tagMovedRefusal(run, tag));
                if (refused) return refused;
                // Git writes the name it is given into the merge message ("Merge tag 'v1.0'") and
                // the conflict markers, so it gets the shortest one that still means only this tag.
                const shortName = (
                    await run(["rev-parse", "--abbrev-ref=strict", tagRef(tag.name)])
                ).replace(/\r?\n$/, "");
                // A short name spelled like an object id names that object instead.
                const named = await run(
                    ["rev-parse", "--verify", "--quiet", "--end-of-options", shortName],
                    { expectedExitCodes: [0, 1] },
                );
                await run([
                    "merge",
                    named.trim() === tag.objectHash ? shortName : tagRef(tag.name),
                ]);
                return undefined;
            }),
        refresh: deps.refresh,
        refreshConflicts: deps.refreshConflictUi,
        openConflictSession: deps.openConflictSession,
    });
}

/** Pushes `refs/tags/<name>` to the remote the user picks, or to the only one there is. */
async function pushTag(deps: TagCommandDeps, tag: GitTagRef): Promise<void> {
    const remote = await pickRemote(
        deps,
        vscode.l10n.t("Push tag {tag} to which remote?", { tag: tag.name }),
    );
    if (!remote) return;
    try {
        await runWithNotificationProgress(
            vscode.l10n.t("Pushing tag {tag} to {remote}...", { tag: tag.name, remote }),
            async () => {
                const read: GitRead = async (args, options) =>
                    (await deps.executor.runBinary(args, options)).stdout.toString("utf8");
                // The remote's addresses and transport settings without its fetch rules, which
                // Git would otherwise follow after the push to update local refs.
                const settings = await remoteSettings(read, remote);
                const names = await deps.gitOps.getRemoteNames();
                let temporary: string;
                do temporary = `intelligit-push-${randomBytes(8).toString("hex")}`;
                while (names.includes(temporary));
                // The object the tag held when it was chosen, under the tag's name, even if the tag
                // moved; ^{object} keeps a ref named like that id from being pushed instead.
                // Only this tag: push.followTags would also send other annotated tags.
                await deps.executor.run(
                    [
                        "push",
                        "--no-follow-tags",
                        temporary,
                        `${tag.objectHash}^{object}:${tagRef(tag.name)}`,
                    ],
                    {
                        env: configEnv(
                            settings.map(([key, value]): [string, string] => [
                                `remote.${temporary}.${key}`,
                                value,
                            ]),
                        ),
                    },
                );
            },
        );
        showTimedInformationMessage(
            vscode.l10n.t("Pushed tag {tag} to {remote}.", { tag: tag.name, remote }),
        );
    } catch (err) {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Push failed: {message}", { message: getErrorMessage(err) }),
        );
    }
}

/**
 * Deletes the local tag after a question that says the remote keeps its copy. Only the object the
 * tag held when it was looked up is deleted; afterwards Restore puts back exactly that object and
 * Delete on Server deletes the tag on a remote too, as in JetBrains IDEs.
 */
async function deleteTag(deps: TagCommandDeps, tag: GitTagRef): Promise<void> {
    const deleteLabel = vscode.l10n.t("Delete");
    const confirm = await vscode.window.showWarningMessage(
        vscode.l10n.t("Delete tag {tag}?", { tag: tag.name }),
        {
            modal: true,
            detail: vscode.l10n.t(
                "Only the local tag is deleted. A remote that has the tag keeps it until you delete it on the server.",
            ),
        },
        deleteLabel,
    );
    if (confirm !== deleteLabel) return;
    try {
        // The old value makes Git refuse when the tag was moved since it was looked up, and
        // --no-deref deletes a symbolic tag itself, never the branch it names.
        await deps.executor.run([
            "update-ref",
            "--no-deref",
            "-d",
            tagRef(tag.name),
            tag.objectHash,
        ]);
    } catch (err) {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Delete failed: {message}", { message: getErrorMessage(err) }),
        );
        return;
    }
    // The tag is gone already, so a failed refresh must not cost the Restore offer.
    await refreshAfterTagChange(deps);
    // Not awaited: an unread note would hold every later click in the repository's queue (#548).
    detach(offerAfterDelete(deps, tag));
}

/** Refreshes the views after a tag ref changed; a failure is logged, as the change itself held. */
async function refreshAfterTagChange(deps: TagCommandDeps): Promise<void> {
    try {
        await deps.refresh();
    } catch (error) {
        logGitOpsWarning("Refreshing the views after a tag change failed", error);
    }
}

/** Runs one Git command and answers its stdout; the mutation gate's runner is one. */
type GitRead = (
    args: string[],
    options?: { expectedExitCodes?: readonly number[] },
) => Promise<string>;

/** A refusal when the tag no longer holds the object it held when the action started. */
async function tagMovedRefusal(run: GitRead, tag: GitTagRef): Promise<string | undefined> {
    const current = await run(
        ["rev-parse", "--verify", "--quiet", "--end-of-options", tagRef(tag.name)],
        { expectedExitCodes: [0, 1] },
    );
    return current.trim() === tag.objectHash
        ? undefined
        : vscode.l10n.t(
              "Tag {tag} moved since you chose it. Refresh the repository and try again.",
              {
                  tag: tag.name,
              },
          );
}

/** The object `ref` holds in this repository, or "" when it does not exist. */
async function localObject(run: GitRead, ref: string): Promise<string> {
    const object = await run(["rev-parse", "--verify", "--quiet", "--end-of-options", ref], {
        expectedExitCodes: [0, 1],
    });
    return object.trim();
}

/**
 * The remote's own settings in Git's order, repeated keys included, without the fetch, push and
 * mirror rules through which a push to it changes local refs.
 */
async function remoteSettings(read: GitRead, remote: string): Promise<Array<[string, string]>> {
    const prefix = `remote.${remote}.`;
    const output = await read(["config", "--null", "--get-regexp", "^remote\\."], {
        expectedExitCodes: [0, 1],
    });
    return output.split("\0").flatMap((entry): Array<[string, string]> => {
        const end = entry.indexOf("\n");
        const key = end < 0 ? entry : entry.slice(0, end);
        const setting = key.slice(prefix.length);
        // A dot left means another remote, whose name starts with this one's and a dot.
        if (!key.startsWith(prefix) || setting.includes(".")) return [];
        if (setting === "fetch" || setting === "push" || setting === "mirror") return [];
        // A key written without a value is a boolean that is on.
        return [[setting, end < 0 ? "true" : entry.slice(end + 1)]];
    });
}

/**
 * Config entries as environment variables Git reads like `-c` options, after any the extension
 * host already passes, so an address with a password stays out of the arguments.
 */
function configEnv(entries: Array<[string, string]>): Record<string, string> {
    const inherited = Number(process.env.GIT_CONFIG_COUNT) || 0;
    const env: Record<string, string> = {
        GIT_CONFIG_COUNT: String(inherited + entries.length),
    };
    entries.forEach(([key, value], index) => {
        env[`GIT_CONFIG_KEY_${inherited + index}`] = key;
        env[`GIT_CONFIG_VALUE_${inherited + index}`] = value;
    });
    return env;
}

/** Git's report of a `git push --porcelain` of one ref to one address. */
interface PushReport {
    /** `-` deleted, `!` refused, and so on. */
    flag?: string;
    /** The remote ref Git matched for the pushed name. */
    destination?: string;
    /** Git's summary of the ref, or its error output when there is none. */
    reason: string;
}

function readPushReport(result: GitBinaryRunResult): PushReport {
    let reached = false;
    for (const line of result.stdout.toString("utf8").split(/\r?\n/)) {
        if (line.startsWith("To ")) reached = true;
        const [flag, refs, summary] = line.split("\t");
        if (reached && refs !== undefined && summary !== undefined) {
            const destination = refs.slice(refs.lastIndexOf(":") + 1);
            return { flag, destination, reason: summary };
        }
    }
    return { reason: result.stderr.toString("utf8").trim() };
}

/** What one address did with the delete. */
interface AddressOutcome {
    address: string;
    deleted: boolean;
    /** Why the tag is still there, when it is. */
    reason: string;
}

/**
 * Deletes the tag at one address, which Git already rewrote, through a temporary remote with the
 * remote's other settings and a rule that stops Git rewriting the address again. Nothing is pushed
 * to this repository, nor where a dry run, which changes nothing here or on the server, shows Git
 * would delete another ref, nor where the server's tag is a symbolic ref to another ref.
 */
async function deleteAtAddress(
    executor: TagCommandDeps["executor"],
    at: {
        root: string;
        own: BigIntStats;
        /** This repository's ref folders and files, by {@link refStores}; none when unclear. */
        stores: () => Promise<Set<string> | undefined>;
        /** The object folders this repository borrows from, by {@link borrowedObjects}. */
        borrowed: () => Promise<Set<string> | undefined>;
        ref: string;
        object: string;
        temporary: string;
        settings: Array<[string, string]>;
        address: string;
        /** The addresses a url.<base>.insteadOf rule names. */
        rewritten: Set<string>;
    },
): Promise<AddressOutcome> {
    const address = at.address;
    const notDeleted = (reason: string): AddressOutcome => ({ address, deleted: false, reason });
    // `<transport>::<address>` runs git-remote-<transport>, which nothing here can check.
    if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(address)) {
        return notDeleted(
            vscode.l10n.t(
                "Git would hand this address to a remote helper program, so nothing was pushed there.",
            ),
        );
    }
    // Git takes the first of two rules that match the whole address, so the stop rule would lose.
    if (at.rewritten.has(address)) {
        return notDeleted(
            vscode.l10n.t(
                "a url.<base>.insteadOf rule names this address, so Git would push elsewhere. Nothing was pushed there.",
            ),
        );
    }
    const risk = await localRisk(executor, at, address);
    if (risk === "self") {
        return notDeleted(
            vscode.l10n.t(
                "it is this repository, or Git found no other repository there, so nothing was pushed there.",
            ),
        );
    }
    if (risk === "shared") {
        return notDeleted(
            vscode.l10n.t(
                "the repository there may keep its refs in a folder or file of this repository, so nothing was pushed there.",
            ),
        );
    }
    if (risk === "borrows") {
        return notDeleted(
            vscode.l10n.t(
                "this repository borrows objects from the repository there, which may remove them once its tag is gone, so nothing was pushed there.",
            ),
        );
    }
    const env = configEnv([
        ...at.settings.map(([key, value]): [string, string] => [
            `remote.${at.temporary}.${key}`,
            value,
        ]),
        // The URL lets ls-remote reach the address too; the push uses the push URL.
        [`remote.${at.temporary}.url`, address],
        [`remote.${at.temporary}.pushurl`, address],
        // The longest rule that matches wins, so no shorter rule rewrites the address again.
        [`url.${address}.insteadOf`, address],
    ]);
    const push = async (...dryRun: string[]): Promise<PushReport> =>
        readPushReport(
            await executor.runBinary(
                [
                    "push",
                    ...dryRun,
                    "--porcelain",
                    // No other tag either: push.followTags would also send annotated tags.
                    "--no-follow-tags",
                    `--force-with-lease=${at.ref}:${at.object}`,
                    "--",
                    at.temporary,
                    `:${at.ref}`,
                ],
                { env, expectedExitCodes: [0, 1, 128] },
                at.root,
            ),
        );
    // No pre-push hook on the trial: it could change local refs for a push that never happens.
    const trial = await push("--dry-run", "--no-verify");
    if (trial.flag !== "-") return notDeleted(trial.reason);
    // With no ref of that name there, Git takes another ref whose name ends in it.
    if (trial.destination !== at.ref) {
        return notDeleted(
            vscode.l10n.t(
                "Git would delete {ref} there, not {expected}, so nothing was pushed there.",
                { ref: trial.destination ?? "", expected: at.ref },
            ),
        );
    }
    // A push through a symbolic ref deletes the ref it points at. Only protocol v2 shows one, so
    // the tag must show there, over v2 as Git's trace says, as a plain ref holding the object.
    const listed = await executor.runBinary(
        ["-c", "protocol.version=2", "ls-remote", "--symref", "--", at.temporary, at.ref],
        { env: { ...env, GIT_TRACE2_EVENT: "2" }, expectedExitCodes: [0, 128] },
        at.root,
    );
    const errorLines = listed.stderr.toString("utf8").split(/\r?\n/);
    if (listed.exitCode !== 0) {
        return notDeleted(
            errorLines
                .filter((line) => !line.startsWith("{"))
                .join("\n")
                .trim(),
        );
    }
    const lines = listed.stdout.toString("utf8").split("\n");
    const symbolic = lines.find((line) => line.startsWith("ref: ") && line.endsWith(`\t${at.ref}`));
    if (symbolic) {
        return notDeleted(
            vscode.l10n.t("{ref} there points at {target}, so nothing was pushed there.", {
                ref: at.ref,
                target: symbolic.slice("ref: ".length, -`\t${at.ref}`.length),
            }),
        );
    }
    if (!errorLines.some(isV2Event) || !lines.includes(`${at.object}\t${at.ref}`)) {
        return notDeleted(
            vscode.l10n.t(
                "Git could not show whether {ref} there is a symbolic ref, so nothing was pushed there.",
                { ref: at.ref },
            ),
        );
    }
    const done = await push();
    if (done.flag !== "-") return notDeleted(done.reason);
    if (done.destination !== at.ref) {
        return notDeleted(
            vscode.l10n.t("Git deleted {ref} there, not {expected}.", {
                ref: done.destination ?? "",
                expected: at.ref,
            }),
        );
    }
    return { address, deleted: true, reason: "" };
}

/** Whether a line of Git's trace says the connection spoke protocol v2. */
function isV2Event(line: string): boolean {
    if (!line.startsWith("{")) return false;
    try {
        const event = JSON.parse(line) as { key?: unknown; value?: unknown };
        return event.key === "negotiated-version" && String(event.value) === "2";
    } catch {
        return false;
    }
}

/**
 * How a push to `address` may change this repository, whose Git folder is `at.own`: "self" when a
 * name receive-pack tries there opens this repository, or none opens any; "shared" when a
 * repository opened there may keep refs in a folder or file of this one; "borrows" when this one
 * borrows objects from one opened there. None for a network address, or when Git opens only other
 * repositories with storage of their own.
 */
async function localRisk(
    executor: TagCommandDeps["executor"],
    at: {
        root: string;
        own: BigIntStats;
        stores: () => Promise<Set<string> | undefined>;
        borrowed: () => Promise<Set<string> | undefined>;
        ref: string;
    },
    address: string,
): Promise<"self" | "shared" | "borrows" | undefined> {
    const { root, own } = at;
    // Git skips a `[...]` host before the path, which may hold slashes; that is not parsed here.
    const host = address.slice("file://".length);
    if (
        address.startsWith("file://") &&
        [host, percentDecoded(host)].some((text) => /^[^/]*(?:\[|%5b)/i.test(text))
    ) {
        return "self";
    }
    let folder = localPath(address);
    if (folder === undefined) return undefined;
    if (folder.startsWith("~")) {
        // Git expands `~` in a config path as it does in a push address.
        const expanded = await executor.runBinary(
            [
                "-c",
                `intelligit.path=${folder}`,
                "config",
                "--type=path",
                "--get",
                "intelligit.path",
            ],
            { expectedExitCodes: [0, 1, 128] },
            root,
        );
        if (expanded.exitCode !== 0) return "self";
        folder = expanded.stdout.toString("utf8").replace(/\n$/, "");
    }
    folder = folder.replace(/(?<=.)\/+$/, "");
    let found = false;
    let shared = false;
    let borrows = false;
    // Each name Git's receive-pack tries for the path; Git itself says which repository each opens.
    for (const suffix of ["/.git", "", ".git/.git", ".git"]) {
        const opened = await executor.runBinary(
            [
                `--git-dir=${folder}${suffix}`,
                "rev-parse",
                "--path-format=absolute",
                "--git-common-dir",
            ],
            { expectedExitCodes: [0, 128] },
            root,
        );
        if (opened.exitCode !== 0) continue;
        found = true;
        const theirs = opened.stdout.toString("utf8").replace(/\n$/, "");
        // By file identity, which also holds where the file system ignores letter case.
        const gitDir = await stat(theirs, { bigint: true }).catch(() => undefined);
        if (!gitDir || (gitDir.dev === own.dev && gitDir.ino === own.ino)) return "self";
        const stores = await at.stores();
        if (!stores || (await sharesStore(theirs, stores))) shared = true;
        // Once its tag is gone, its gc may remove objects this repository only borrows, or keeps
        // in a folder of its object folder, such as a linked pack folder.
        const borrowed = await at.borrowed();
        const folders = path.join(theirs, "objects");
        const objects = await refStores([folders], folders);
        if (
            !borrowed ||
            !objects ||
            [...objects].some((key) => borrowed.has(key) || stores?.has(key))
        ) {
            borrows = true;
        }
    }
    return !found ? "self" : shared ? "shared" : borrows ? "borrows" : undefined;
}

/**
 * The identities of this repository's object folder and of every one it borrows from, as Git
 * itself finds them (alternates files, followed through the lenders', and the environment). None
 * when Git cannot say, or a folder is unclear.
 */
async function borrowedObjects(read: GitRead): Promise<Set<string> | undefined> {
    try {
        const own = await read(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
        const listed = await read(["count-objects", "-v"]);
        const found = new Set<string>();
        for (const folder of [
            own.replace(/\n$/, ""),
            ...listed
                .split("\n")
                .flatMap((line) =>
                    line.startsWith("alternate: ") ? [line.slice("alternate: ".length)] : [],
                ),
        ]) {
            // A path Git prints in quotes, for its unusual characters, is no folder here: unclear.
            const info = await identity(folder);
            if (!info) return undefined;
            found.add(identityKey(info));
        }
        return found;
    } catch {
        return undefined;
    }
}

/**
 * `file`'s identity through links; null when it does not exist, undefined when unreadable or a
 * link to nothing, which Git may still write through.
 */
async function identity(file: string): Promise<BigIntStats | null | undefined> {
    try {
        return await stat(file, { bigint: true });
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
        return lstat(file).then(
            () => undefined,
            () => null,
        );
    }
}

function identityKey(info: BigIntStats): string {
    return `${info.dev}:${info.ino}`;
}

/** Most folders and files {@link refStores} reads; more counts as unclear. */
const MOST_GIT_ENTRIES = 10_000;

/**
 * The identities of the `roots` and of every folder and file in them, through links too, but
 * for the files in the folder `objects`, by its exact path. None when one cannot be read, or
 * there are too many.
 */
async function refStores(roots: string[], objects?: string): Promise<Set<string> | undefined> {
    const stores = new Set<string>();
    /** Each folder read, and whether its files were skipped there. */
    const read = new Map<string, boolean>();
    const visit = async (entry: string, inObjects: boolean): Promise<boolean> => {
        const info = await identity(entry);
        if (info === undefined) return false;
        if (!info || (inObjects && !info.isDirectory())) return true;
        stores.add(identityKey(info));
        if (stores.size > MOST_GIT_ENTRIES) return false;
        if (!info.isDirectory()) return true;
        const below = inObjects || entry === objects;
        // A folder first reached inside an object folder is read again, files and all, when
        // reached outside one: its files may be refs.
        const before = read.get(identityKey(info));
        if (before === false || (before === true && below)) return true;
        read.set(identityKey(info), below);
        const entries = await readdir(entry, { withFileTypes: true }).catch(() => undefined);
        if (!entries) return false;
        for (const child of entries) {
            // Objects are never refs, and a repository can hold very many.
            if (below && child.isFile()) continue;
            if (!(await visit(path.join(entry, child.name), below))) return false;
        }
        return true;
    };
    for (const root of roots) if (!(await visit(root, false))) return undefined;
    return stores;
}

/**
 * Whether the repository whose Git folder is `theirs` may keep a ref, a log, or the packed or
 * table form of one in one of `stores`. A push there may delete or pack any of its loose refs,
 * remove their logs, and rewrite packed-refs and its tables, links followed, so none of its ref
 * storage may be ours.
 */
async function sharesStore(theirs: string, stores: Set<string>): Promise<boolean> {
    const their = await refStores(
        ["refs", "logs", "packed-refs", "reftable"].map((part) => path.join(theirs, part)),
    );
    return !their || [...their].some((key) => stores.has(key));
}

/** The path Git opens for a push address; none for a network address. */
export function localPath(
    address: string,
    platform: NodeJS.Platform = process.platform,
): string | undefined {
    if (address.startsWith("file://")) {
        // Git decodes the URL, then drops any host before the path.
        const rest = percentDecoded(address.slice("file://".length));
        if (platform === "win32" && !rest.startsWith("/")) {
            // Git for Windows reads a host with a path as the share \\host\..., then keeps a drive.
            if (!/^[A-Za-z]:/.test(rest) && /[\\/]/.test(rest)) return `//${rest}`;
            if (/^[A-Za-z]:/.test(rest)) return rest;
        }
        return rest.startsWith("/") ? rest : rest.slice(Math.max(rest.indexOf("/"), 0));
    }
    // Git reads a colon before any slash as `host:path` over SSH, or a scheme, except after a drive.
    const colon = address.indexOf(":");
    const slash = address.indexOf("/");
    if (colon >= 0 && (slash < 0 || colon < slash) && !/^[A-Za-z]:/.test(address)) return undefined;
    return address;
}

/** `text` with each `%XX` turned into its byte, as Git decodes a URL. */
function percentDecoded(text: string): string {
    const parts = text
        .split(/(%[0-9a-fA-F]{2})/)
        .map((part) =>
            /^%[0-9a-fA-F]{2}$/.test(part)
                ? Buffer.from([parseInt(part.slice(1), 16)])
                : Buffer.from(part),
        );
    return Buffer.concat(parts).toString("utf8");
}

/** An address without its user and password, query or fragment. */
function addressWithoutSecrets(address: string): string {
    return (
        address
            // `scheme://user:password@host`; the last @ before the path ends the user part.
            .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1")
            // `user@host:path`, as SSH addresses are written, also after a `<helper>::`.
            .replace(/^((?:[A-Za-z][A-Za-z0-9+.-]*::)?)[^/:]*@(?=[^/:]*:)/, "$1")
            // A query or fragment, also when percent-encoded, from its start to the end.
            .replace(/(?<=.)(?:[?#]|%3f|%23)[\s\S]+$/i, "")
    );
}

/**
 * `text` without the user and password, query or fragment of the `addresses`, in the forms Git
 * prints them, spaces and all, nor of any other address in it, word by word.
 */
function withoutSecrets(text: string, addresses: string[] = []): string {
    let safe = text;
    for (const form of addresses.flatMap((address) => [address, localPath(address)])) {
        if (form) safe = safe.split(form).join(addressWithoutSecrets(form));
    }
    return safe.replace(/\S+/g, (token) => {
        const [, lead, body, tail] = /^(['"(<[]*)([\s\S]*?)(['")>\].,:;]*)$/.exec(token) ?? [];
        return `${lead}${addressWithoutSecrets(body)}${tail}`;
    });
}

/** The note after a local delete, with Restore and, when there is a remote, Delete on Server. */
async function offerAfterDelete(deps: TagCommandDeps, tag: GitTagRef): Promise<void> {
    const restoreLabel = vscode.l10n.t("Restore");
    const deleteOnServerLabel = vscode.l10n.t("Delete on Server");
    // The tag is gone already, so a failed read of the remotes must not cost the Restore offer.
    const hasRemote = await readRemotes(deps).then(
        (remotes) => remotes.length > 0,
        (error: unknown) => {
            logGitOpsWarning("Reading the remotes after a tag was deleted failed", error);
            return false;
        },
    );
    const action = await vscode.window.showInformationMessage(
        vscode.l10n.t("Deleted tag {tag}", { tag: tag.name }),
        ...(hasRemote ? [restoreLabel, deleteOnServerLabel] : [restoreLabel]),
    );
    const inTurn = deps.inClickOrder ?? ((run) => run());
    if (action === restoreLabel) await inTurn(() => restoreTag(deps, tag));
    else if (action === deleteOnServerLabel) {
        await inTurn(() => deleteTagOnServer(deps, tag, true));
    }
}

/** Puts back exactly the tag object a local delete removed, unless a tag of that name exists again. */
async function restoreTag(deps: TagCommandDeps, tag: GitTagRef): Promise<void> {
    try {
        // An empty old value makes Git refuse when a tag of that name exists again, also a
        // symbolic one, which --no-deref keeps from writing the ref it names.
        await deps.executor.run(["update-ref", "--no-deref", tagRef(tag.name), tag.objectHash, ""]);
    } catch (err) {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Restore failed: {message}", { message: getErrorMessage(err) }),
        );
        return;
    }
    showTimedInformationMessage(vscode.l10n.t("Restored {branch}", { branch: tag.name }));
    await refreshAfterTagChange(deps);
}

/**
 * Deletes the tag on the remote the user picks, after a question that names the remote and the
 * tag. The delete is leased on the object the user's tag holds (or held, after a local delete), so
 * a server tag that someone moved, or that was another tag of the same name all along, is kept
 * and Git's refusal is shown. Local tags are not changed: each push address gets its own push to a
 * temporary remote with the chosen remote's settings but none of its fetch, push or mirror rules,
 * so Git rewrites the address as a push to the remote would, yet updates no local ref afterwards,
 * and an address that is this repository is refused. `afterLocalDelete` is set on the note after
 * a local delete, which refuses once the tag is back.
 */
async function deleteTagOnServer(
    deps: TagCommandDeps,
    tag: GitTagRef,
    afterLocalDelete = false,
): Promise<void> {
    const name = tag.name;
    const remote = await pickRemote(
        deps,
        vscode.l10n.t("Delete tag {tag} on which remote?", { tag: name }),
    );
    if (!remote) return;
    const deleteLabel = vscode.l10n.t("Delete on Server");
    const ref = tagRef(name);
    const read: GitRead = async (args, options) =>
        (await deps.executor.runBinary(args, options)).stdout.toString("utf8");
    const backHere = vscode.l10n.t(
        "Tag {tag} exists in this repository again. Nothing was deleted on {remote}.",
        { tag: name, remote },
    );
    if (afterLocalDelete && (await localObject(read, ref))) {
        vscode.window.showErrorMessage(backHere);
        return;
    }
    const settings = await remoteSettings(read, remote);
    if (!settings.some(([key]) => key === "url" || key === "pushurl")) {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Remote {remote} has no URL to push to. Nothing was deleted.", {
                remote,
            }),
        );
        return;
    }
    // Each picks the program Git runs for the remote, which may change refs Git never listed.
    const program = settings.find(
        ([key]) => key === "receivepack" || key === "uploadpack" || key === "vcs",
    );
    if (program) {
        vscode.window.showErrorMessage(
            vscode.l10n.t(
                "Remote {remote} sets {setting}, which changes the program Git runs for it, so IntelliGit cannot check what a delete there removes. Nothing was deleted.",
                { remote, setting: `remote.${remote}.${program[0]}` },
            ),
        );
        return;
    }
    // The push's own remote carries an address of its, which may switch such config on.
    const byAddress = await read(
        ["config", "--name-only", "--get-regexp", "^includeif\\.hasconfig:remote\\.\\*\\.url:"],
        { expectedExitCodes: [0, 1] },
    );
    if (byAddress !== "") {
        vscode.window.showErrorMessage(
            vscode.l10n.t(
                "Config here is included by a remote's address (includeIf.hasconfig:remote.*.url), which Git may switch on for the push, so IntelliGit cannot check where a delete goes. Nothing was deleted.",
            ),
        );
        return;
    }
    // Git runs a local server in this namespace, as every Git that VS Code starts inherits it.
    if (process.env.GIT_NAMESPACE !== undefined) {
        vscode.window.showErrorMessage(
            vscode.l10n.t(
                "GIT_NAMESPACE is set where VS Code runs, so Git would delete a tag inside that namespace. Nothing was deleted.",
            ),
        );
        return;
    }
    // With it, `git config` reads that one file, while a push still reads every config file.
    if (process.env.GIT_CONFIG !== undefined) {
        vscode.window.showErrorMessage(
            vscode.l10n.t(
                "GIT_CONFIG is set where VS Code runs, so the config IntelliGit reads may differ from the config Git pushes with. Nothing was deleted.",
            ),
        );
        return;
    }
    const confirm = await vscode.window.showWarningMessage(
        vscode.l10n.t("Delete tag {tag} on {remote}?", { tag: name, remote }),
        {
            modal: true,
            detail: vscode.l10n.t(
                "IntelliGit deletes {ref} on {remote} only while it still points at {object}, the tag you have, and shows Git's refusal otherwise. Local tags are not changed.",
                { ref, remote, object: tag.objectHash.slice(0, 8) },
            ),
        },
        deleteLabel,
    );
    if (confirm !== deleteLabel) return;
    const names = await deps.gitOps.getRemoteNames();
    let temporary: string;
    do temporary = `intelligit-delete-${randomBytes(8).toString("hex")}`;
    while (names.includes(temporary));
    try {
        const outcomes = await runWithNotificationProgress(
            vscode.l10n.t("Deleting tag {tag} on {remote}...", { tag: name, remote }),
            () =>
                deps.executor.runWithinMutationGate(async (run) => {
                    if (afterLocalDelete && (await localObject(run, ref))) return backHere;
                    // The gate's runner keeps the repository the action started in; so does every push.
                    // Only Git's line end: a folder name may end in a space or carriage return.
                    const root = (await run(["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
                    const commonDir = (
                        await run(["rev-parse", "--path-format=absolute", "--git-common-dir"])
                    ).replace(/\n$/, "");
                    const own = await stat(commonDir, { bigint: true });
                    // Read once, and only for an address that opens a repository on this machine.
                    let storesRead: Promise<Set<string> | undefined> | undefined;
                    const stores = () =>
                        (storesRead ??= run(["rev-parse", "--absolute-git-dir"]).then((gitDir) =>
                            refStores(
                                [commonDir, gitDir.replace(/\n$/, "")],
                                // Objects are never refs, and a repository can hold very many.
                                path.join(commonDir, "objects"),
                            ),
                        ));
                    let borrowedRead: Promise<Set<string> | undefined> | undefined;
                    const borrowed = () => (borrowedRead ??= borrowedObjects(run));
                    // Git's own list, rewritten as a push to the remote rewrites it.
                    const listed = await run(["remote", "get-url", "--push", "--all", remote]);
                    // One address a line, so a line break inside one would split it.
                    const urls = settings.filter(([key]) => key === "url" || key === "pushurl");
                    if (listed.includes("\r") || urls.some(([, value]) => value.includes("\n"))) {
                        return vscode.l10n.t(
                            "An address of {remote} has a line break, so IntelliGit cannot tell its addresses apart. Nothing was deleted.",
                            { remote },
                        );
                    }
                    const addresses = listed.split("\n").slice(0, -1);
                    const rules = await run(
                        ["config", "--null", "--get-regexp", "^url\\..*\\.insteadof$"],
                        { expectedExitCodes: [0, 1] },
                    );
                    const rewritten = new Set(
                        rules
                            .split("\0")
                            .filter((entry) => entry.includes("\n"))
                            .map((entry) => entry.slice(entry.indexOf("\n") + 1)),
                    );
                    const others = settings.filter(([key]) => key !== "url" && key !== "pushurl");
                    const done: AddressOutcome[] = [];
                    // One address at a time: a push to several stops at the first it cannot reach.
                    for (const address of addresses) {
                        done.push(
                            await deleteAtAddress(deps.executor, {
                                root,
                                own,
                                stores,
                                borrowed,
                                ref,
                                object: tag.objectHash,
                                temporary,
                                settings: others,
                                address,
                                rewritten,
                            }),
                        );
                    }
                    return done;
                }),
        );
        if (typeof outcomes === "string") {
            vscode.window.showErrorMessage(outcomes);
            return;
        }
        const deleted = outcomes
            .filter((outcome) => outcome.deleted)
            .map((outcome) => addressWithoutSecrets(outcome.address))
            .join(", ");
        const kept = outcomes
            .filter((outcome) => !outcome.deleted)
            .map((outcome) =>
                withoutSecrets(
                    `${outcome.address}: ${outcome.reason}`,
                    outcomes.map((each) => each.address),
                ),
            )
            .join("\n");
        if (!kept) {
            showTimedInformationMessage(
                vscode.l10n.t("Deleted tag {tag} on {remote} at {deleted}.", {
                    tag: name,
                    remote,
                    deleted,
                }),
            );
        } else if (!deleted) {
            vscode.window.showErrorMessage(
                vscode.l10n.t("Delete failed: {message}", { message: kept }),
            );
        } else {
            vscode.window.showErrorMessage(
                vscode.l10n.t(
                    "Deleted tag {tag} at {deleted}, but not at every address of {remote}: {message}",
                    { tag: name, deleted, remote, message: kept },
                ),
            );
        }
    } catch (err) {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Delete failed: {message}", {
                message: withoutSecrets(getErrorMessage(err)),
            }),
        );
    }
}

/** `remotes` with `origin` first. */
function originFirst(remotes: string[]): string[] {
    return remotes.includes("origin")
        ? ["origin", ...remotes.filter((remote) => remote !== "origin")]
        : remotes;
}

/** The repository's remotes with names IntelliGit passes to Git, `origin` first. */
async function readRemotes(deps: TagCommandDeps): Promise<string[]> {
    return originFirst((await deps.gitOps.getRemoteNames()).filter(isValidRemoteName));
}

/**
 * The repository's only remote, or the one picked; `undefined` when there is none or no pick. With
 * several remotes the user always picks, even when only one has a name IntelliGit passes to Git.
 */
async function pickRemote(deps: TagCommandDeps, placeHolder: string): Promise<string | undefined> {
    const names = await deps.gitOps.getRemoteNames();
    const remotes = originFirst(names.filter(isValidRemoteName));
    if (remotes.length === 0) {
        vscode.window.showErrorMessage(vscode.l10n.t("This repository has no remotes."));
        return undefined;
    }
    if (names.length === 1) return remotes[0];
    return vscode.window.showQuickPick(remotes, { placeHolder });
}
