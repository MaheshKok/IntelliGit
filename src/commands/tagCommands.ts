// Tag actions from the branch tree's Tags section: checkout, new branch, diff with the working
// tree, merge, push, and delete locally or on a remote. Every Git command names the tag by its full
// ref, so a branch or file with the same name is never taken instead.

import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { ChangelistStore } from "../changes/changelistStore";
import type { GitExecutor } from "../git/executor";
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
            // The object the tag held when it was chosen, under the tag's name, even if the tag moved;
            // ^{object} keeps a ref named like that id from being pushed instead.
            // Only this tag: push.followTags would also send other annotated tags.
            () =>
                deps.executor.run([
                    "push",
                    "--no-follow-tags",
                    remote,
                    `${tag.objectHash}^{object}:${tagRef(tag.name)}`,
                ]),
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
 * Settings for `remote` as environment variables Git reads like `-c` options, after any the
 * extension host already passes, so an address with a password stays out of the arguments.
 */
function remoteConfigEnv(
    remote: string,
    settings: Array<[string, string]>,
): Record<string, string> {
    const inherited = Number(process.env.GIT_CONFIG_COUNT) || 0;
    const env: Record<string, string> = {
        GIT_CONFIG_COUNT: String(inherited + settings.length),
    };
    settings.forEach(([setting, value], index) => {
        env[`GIT_CONFIG_KEY_${inherited + index}`] = `remote.${remote}.${setting}`;
        env[`GIT_CONFIG_VALUE_${inherited + index}`] = value;
    });
    return env;
}

/**
 * For each address of a `git push --porcelain` of one ref: where Git deleted the ref, and Git's
 * line for each address that refused. An address Git could not reach has no block at all.
 */
function readPushReport(stdout: string): { deleted: string[]; refused: string[] } {
    const deleted: string[] = [];
    const refused: string[] = [];
    let address = "";
    for (const line of stdout.split(/\r?\n/)) {
        const [flag, , summary] = line.split("\t");
        if (line.startsWith("To ")) address = line.slice(3);
        else if (flag === "-") deleted.push(address);
        else if (flag === "!") refused.push(`${address}: ${summary}`);
    }
    return { deleted, refused };
}

/** Puts back the local tag a push to this repository itself deleted, and says what happened. */
async function putBack(
    run: GitRead,
    lost: { ref: string; object: string; tag: string; remote: string },
): Promise<string> {
    try {
        // Create-only: a tag of that name made in the meantime is kept.
        await run(["update-ref", "--no-deref", lost.ref, lost.object, ""]);
        return vscode.l10n.t(
            "A push address of {remote} is this repository, so Git deleted tag {tag} here instead of on a server. IntelliGit put it back.",
            lost,
        );
    } catch (err) {
        return vscode.l10n.t(
            "A push address of {remote} is this repository, so Git deleted tag {tag} here, and putting it back failed: {message}. The tag held {object}; git update-ref {ref} {object} restores it.",
            { ...lost, message: getErrorMessage(err) },
        );
    }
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
 * and Git's refusal is shown. Local tags are not changed: the push goes to a temporary remote with
 * the chosen remote's settings but none of its fetch, push or mirror rules, so Git rewrites and
 * tries every push address as a push to the remote would, yet updates no local ref afterwards.
 * `afterLocalDelete` is set on the note after a local delete, which refuses once the tag is back.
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
    const env = remoteConfigEnv(temporary, settings);
    try {
        const refused = await runWithNotificationProgress(
            vscode.l10n.t("Deleting tag {tag} on {remote}...", { tag: name, remote }),
            () =>
                deps.executor.runWithinMutationGate(async (run) => {
                    const before = await localObject(run, ref);
                    if (afterLocalDelete && before) return backHere;
                    // No other tag either: push.followTags would also send annotated tags.
                    const pushed = await deps.executor.runBinary(
                        [
                            "push",
                            "--porcelain",
                            "--no-follow-tags",
                            `--force-with-lease=${ref}:${tag.objectHash}`,
                            "--",
                            temporary,
                            `:${ref}`,
                        ],
                        { env, expectedExitCodes: [0, 1, 128] },
                    );
                    // Only a push address that is this repository itself deletes the local tag.
                    if (before && !(await localObject(run, ref))) {
                        return putBack(run, { ref, object: before, tag: name, remote });
                    }
                    const report = readPushReport(pushed.stdout.toString("utf8"));
                    const gitSaid = [...report.refused, pushed.stderr.toString("utf8").trim()]
                        .filter(Boolean)
                        .join("\n");
                    if (report.deleted.length === 0) throw new Error(gitSaid);
                    if (pushed.exitCode === 0 && report.refused.length === 0) return undefined;
                    return vscode.l10n.t(
                        "Deleted tag {tag} at {deleted}, but not at every address of {remote}: {message}",
                        { tag: name, deleted: report.deleted.join(", "), remote, message: gitSaid },
                    );
                }),
        );
        if (refused) vscode.window.showErrorMessage(refused);
        else {
            showTimedInformationMessage(
                vscode.l10n.t("Deleted tag {tag} on {remote}.", { tag: name, remote }),
            );
        }
    } catch (err) {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Delete failed: {message}", { message: getErrorMessage(err) }),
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
