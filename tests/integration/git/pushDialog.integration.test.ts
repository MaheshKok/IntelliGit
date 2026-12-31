import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS } from "../../helpers/platformCapabilities";
import { removeScratchDirectoriesSync } from "../../helpers/scratchDirectories";

const ui = vi.hoisted(() => ({
    errors: [] as string[],
    warnings: [] as string[],
    infos: [] as string[],
    /** Modal questions with their detail. */
    questions: [] as string[],
    /** The button pressed on the next modal question. */
    answer: undefined as string | undefined,
    /** Runs while a modal question stands open, before it is answered. */
    onQuestion: undefined as (() => void) | undefined,
    /** Makes every error toast reject, as a failing notification service does. */
    failErrors: false,
    panels: [] as Array<{
        messages: unknown[];
        receive: (message: unknown) => Promise<void>;
        disposed: boolean;
        dispose: () => void;
    }>,
}));

vi.mock("vscode", () => ({
    l10n: {
        t: (message: string, args?: Record<string, unknown>) =>
            message.replace(/\{(\w+)\}/g, (_match, key: string) => String(args?.[key] ?? "")),
    },
    ViewColumn: { Active: -1 },
    Uri: { joinPath: (base: unknown) => base },
    window: {
        showErrorMessage: async (message: string) => {
            ui.errors.push(message);
            if (ui.failErrors) throw new Error("toast broke");
        },
        showWarningMessage: async (message: string, ...rest: unknown[]) => {
            const options = rest.find((item) => typeof item === "object") as
                { modal?: boolean; detail?: string } | undefined;
            if (!options?.modal) {
                ui.warnings.push(message);
                return undefined;
            }
            ui.questions.push([message, options.detail].filter(Boolean).join("\n"));
            ui.onQuestion?.();
            return ui.answer;
        },
        showInformationMessage: async (message: string) => void ui.infos.push(message),
        createWebviewPanel: () => {
            let onDispose = (): void => undefined;
            const panel = {
                messages: [] as unknown[],
                receive: async (_message: unknown) => undefined,
                disposed: false,
                dispose: () => {
                    panel.disposed = true;
                    onDispose();
                },
            };
            ui.panels.push(panel);
            return {
                reveal: () => undefined,
                dispose: panel.dispose,
                onDidDispose: (callback: () => void) => {
                    onDispose = callback;
                    return { dispose: () => undefined };
                },
                webview: {
                    html: "",
                    onDidReceiveMessage: (callback: (message: unknown) => Promise<void>) => {
                        panel.receive = callback;
                        return { dispose: () => undefined };
                    },
                    postMessage: async (message: unknown) => {
                        panel.messages.push(message);
                        return true;
                    },
                },
            };
        },
    },
    commands: { executeCommand: async () => undefined },
    workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
    ProgressLocation: { Notification: 15 },
}));

vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: async (
        _title: string,
        task: (progress: { report: () => void }) => Promise<unknown>,
    ) => task({ report: () => undefined }),
    showTimedInformationMessage: (message: string) => void ui.infos.push(message),
    showTimedWarningMessage: (message: string) => void ui.warnings.push(message),
}));
vi.mock("../../../src/views/webviewHtml", () => ({ buildWebviewShellHtml: () => "html" }));

import { GitExecutor } from "../../../src/git/executor";
import { RepositoryMutationCoordinator } from "../../../src/git/mutationCoordinator";
import { RepositoryLock } from "../../../src/git/repositoryLock";
import { RepositoryMutationGate } from "../../../src/git/repositoryMutationGate";
import { GitOps } from "../../../src/git/operations";
import {
    isStaleLeaseRejection,
    PushBranchMovedError,
    type PushToTargetRequest,
} from "../../../src/git/pushDialog";
import { readBranchMappingConfig } from "../../../src/git/serverBranchMapping";
import { openPushDialog, setPushDialogExtensionUri } from "../../../src/views/PushDialogPanel";
import type { PushDialogInbound, PushDialogState } from "../../../src/webviews/protocol/pushDialog";

const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
} as Record<string, string>;

/** Runs fixture-only Git commands without user configuration. */
function git(cwd: string, ...args: string[]): string {
    return execFileSync(
        "git",
        [
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@example.com",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "tag.gpgsign=false",
            ...args,
        ],
        { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trimEnd();
}

/** Commits one file on the checked-out branch and returns the new commit. */
function commit(repo: string, file: string, message: string): string {
    writeFileSync(path.join(repo, file), `${message}\n`);
    git(repo, "add", "--", file);
    git(repo, "commit", "-qm", message);
    return git(repo, "rev-parse", "HEAD");
}

/** Adds `count` commits on top of the checked-out branch in one fast-import run; returns the tip. */
function commitMany(repo: string, count: number): string {
    const branch = git(repo, "symbolic-ref", "HEAD");
    const parent = git(repo, "rev-parse", "HEAD");
    const stream = Array.from({ length: count }, (_, i) => {
        const message = `bulk ${i + 1}`;
        const from = i === 0 ? `from ${parent}\n` : "";
        return `commit ${branch}\ncommitter T <t@example.com> ${1_700_000_000 + i} +0000\ndata ${message.length}\n${message}\n${from}\n`;
    }).join("");
    execFileSync("git", ["fast-import", "--quiet"], { cwd: repo, env: gitEnv, input: stream });
    return git(repo, "rev-parse", "HEAD");
}

/**
 * Pushes `request` with the remote-tracking refs the dialog reads for its target, as the dialog's
 * own requests carry them.
 */
/**
 * Runs `action` once the push has read the server branch and before it pushes, the window that
 * only the force push's lease covers. Returns the function that ends it.
 */
function afterServerCheck(action: () => void): () => void {
    const original = GitExecutor.prototype.runWithinMutationGate;
    const spy = vi
        .spyOn(GitExecutor.prototype, "runWithinMutationGate")
        .mockImplementation(function (this: GitExecutor, operation) {
            return original.call(this, (run) =>
                operation(async (args, options) => {
                    const output = await run(args, options);
                    if (args[0] === "ls-remote") action();
                    return output;
                }),
            );
        } as typeof original);
    return () => spy.mockRestore();
}

async function pushAsReviewed(request: PushToTargetRequest): Promise<string> {
    const mapping = await readBranchMappingConfig(new GitExecutor(mine, undefined, gitEnv));
    const { trackingRef, pushedTrackingRef, trackingOid } = await gitOps.readPushTarget(
        mapping,
        request,
    );
    return gitOps.pushToTarget({
        ...(trackingRef ? { trackingRef } : {}),
        ...(pushedTrackingRef ? { pushedTrackingRef } : {}),
        serverOid: trackingOid,
        ...request,
    });
}

/** The commit of a ref on the server, or "" when it has none. */
function onServer(ref: string): string {
    return git(origin, "for-each-ref", "--format=%(objectname)", ref);
}

let base: string;
let origin: string;
let mine: string;
let collaborator: string;
let gitOps: GitOps;

beforeEach(() => {
    base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "intelligit-push-dialog-")));
    origin = path.join(base, "origin.git");
    mine = path.join(base, "mine");
    collaborator = path.join(base, "collaborator");
    git(base, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(base, "clone", "-q", origin, "mine");
    commit(mine, "base.txt", "base");
    git(mine, "push", "-q", "-u", "origin", "main");
    git(base, "clone", "-q", origin, "collaborator");
    // The extension's own rebase writes commits too, and a CI machine has no identity.
    git(mine, "config", "user.name", "T");
    git(mine, "config", "user.email", "t@example.com");
    gitOps = new GitOps(new GitExecutor(mine, undefined, gitEnv));
    for (const list of [ui.errors, ui.warnings, ui.infos, ui.questions, ui.panels]) {
        list.length = 0;
    }
    ui.answer = undefined;
    ui.onQuestion = undefined;
    ui.failErrors = false;
});

/** Collects the rejections nothing handled while `task` and one more timer turn run. */
async function unhandledRejectionsDuring(task: () => Promise<void>): Promise<unknown[]> {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
        await task();
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
    } finally {
        process.off("unhandledRejection", record);
    }
    return unhandled;
}

afterEach(() => {
    for (const panel of ui.panels) if (!panel.disposed) panel.dispose();
    removeScratchDirectoriesSync(base);
});

describe("Push dialog Git reads, with real Git and a bare origin", () => {
    it("points a tracked branch at its upstream and lists only the commits origin lacks", async () => {
        const first = commit(mine, "a.txt", "first local");
        const second = commit(mine, "b.txt", "second local");
        const state = await gitOps.readPushBranchState("main");
        expect(state).toMatchObject({
            branch: "main",
            oid: second,
            remotes: ["origin"],
            upstream: { remote: "origin", remoteBranch: "main" },
            defaultTarget: { remote: "origin", remoteBranch: "main" },
        });
        const target = await gitOps.readPushTarget(state!.mapping, state!.defaultTarget!);
        expect(target).toEqual({
            remote: "origin",
            remoteBranch: "main",
            trackingRef: "refs/remotes/origin/main",
            trackingOid: git(mine, "rev-parse", "refs/remotes/origin/main"),
            pushedTrackingRef: "refs/remotes/origin/main",
        });
        const page = await gitOps.readOutgoingCommits(state!.oid, target.trackingOid, 0);
        expect(page.commits.map((row) => row.hash)).toEqual([second, first]);
        expect(page.hasMore).toBe(false);
    });

    it("pages the outgoing commits and reports whether another page follows", async () => {
        const hashes = ["one", "two", "three"].map((name) => commit(mine, `${name}.txt`, name));
        const tracking = git(mine, "rev-parse", "refs/remotes/origin/main");
        const first = await gitOps.readOutgoingCommits(hashes[2], tracking, 0, { pageSize: 2 });
        expect(first.commits.map((row) => row.message)).toEqual(["three", "two"]);
        expect(first.hasMore).toBe(true);
        const second = await gitOps.readOutgoingCommits(hashes[2], tracking, 2, { pageSize: 2 });
        expect(second.commits.map((row) => row.message)).toEqual(["one"]);
        expect(second.hasMore).toBe(false);
    });

    it("lists the commits on no remote branch for a branch without upstream", async () => {
        git(mine, "checkout", "-q", "-b", "feature");
        const local = commit(mine, "feature.txt", "feature work");
        const state = await gitOps.readPushBranchState("feature");
        expect(state?.upstream).toBeUndefined();
        expect(state?.defaultTarget).toEqual({ remote: "origin", remoteBranch: "feature" });
        const target = await gitOps.readPushTarget(state!.mapping, state!.defaultTarget!);
        expect(target.trackingOid).toBeUndefined();
        const page = await gitOps.readOutgoingCommits(state!.oid, undefined, 0);
        expect(page.commits.map((row) => row.hash)).toEqual([local]);
    });

    it("pages a new branch's commits against the remote tips the target was read with", async () => {
        git(mine, "checkout", "-q", "-b", "feature");
        const mineCommits = ["one", "two", "three"].map((name) =>
            commit(mine, `${name}.txt`, name),
        );
        const state = await gitOps.readPushBranchState("feature");
        const target = await gitOps.readPushTarget(state!.mapping, state!.defaultTarget!);
        const first = await gitOps.readOutgoingCommits(state!.oid, undefined, 0, {
            pageSize: 2,
            remoteTips: target.remoteTips,
        });
        // A fetch between pages: origin now has the oldest local commit.
        git(mine, "push", "-q", "origin", `${mineCommits[0]}:refs/heads/elsewhere`);
        git(mine, "fetch", "-q");
        const second = await gitOps.readOutgoingCommits(state!.oid, undefined, 2, {
            pageSize: 2,
            remoteTips: target.remoteTips,
        });
        expect([...first.commits, ...second.commits].map((row) => row.hash)).toEqual(
            [...mineCommits].reverse(),
        );
    });

    it("lists a new target's commits against that remote's tips, not another remote's", async () => {
        git(base, "init", "-q", "--bare", "-b", "main", "fork.git");
        git(mine, "remote", "add", "fork", path.join(base, "fork.git"));
        git(mine, "checkout", "-q", "-b", "feature");
        const local = commit(mine, "feature.txt", "feature work");
        // Published on the fork only; origin has never seen the commit.
        git(mine, "push", "-q", "fork", "feature");
        const state = await gitOps.readPushBranchState("feature");
        const target = await gitOps.readPushTarget(state!.mapping, {
            remote: "origin",
            remoteBranch: "feature",
        });
        expect(target.trackingOid).toBeUndefined();
        const page = await gitOps.readOutgoingCommits(state!.oid, undefined, 0, {
            remoteTips: target.remoteTips,
        });
        expect(
            page.commits.map((row) => row.hash),
            "a push to origin sends the commit, so the dialog must list it",
        ).toEqual([local]);
    });

    it("pushes a new branch's reviewed commit and then sets its upstream", async () => {
        git(mine, "checkout", "-q", "-b", "feature");
        const tip = commit(mine, "feature.txt", "feature work");
        await pushAsReviewed({
            branch: "feature",
            expectedOid: tip,
            remote: "origin",
            remoteBranch: "feature",
            setUpstream: true,
            tags: "none",
        });
        expect(onServer("refs/heads/feature")).toBe(tip);
        expect(git(mine, "rev-parse", "--abbrev-ref", "feature@{upstream}")).toBe("origin/feature");
    });

    it("sets a new branch's upstream when the branch landed but a tag was rejected", async () => {
        git(mine, "checkout", "-q", "-b", "feature");
        const tip = commit(mine, "feature.txt", "feature work");
        git(mine, "tag", "v1", tip);
        git(mine, "push", "-q", "origin", `${git(mine, "rev-parse", "main")}:refs/tags/v1`);
        const state = await gitOps.readPushBranchState("feature");
        const target = await gitOps.readPushTarget(state!.mapping, state!.defaultTarget!);
        await expect(
            pushAsReviewed({
                branch: "feature",
                expectedOid: tip,
                remote: "origin",
                remoteBranch: "feature",
                setUpstream: true,
                tags: "all",
                ...(target.trackingRef ? { trackingRef: target.trackingRef } : {}),
            }),
        ).rejects.toThrow();
        expect(onServer("refs/heads/feature")).toBe(tip);
        expect(git(mine, "rev-parse", "--abbrev-ref", "feature@{upstream}")).toBe("origin/feature");
    });

    it("defaults to a push remote configured apart from the upstream, as git push does", async () => {
        git(base, "init", "-q", "--bare", "-b", "main", "fork.git");
        git(mine, "remote", "add", "fork", path.join(base, "fork.git"));
        git(mine, "config", "remote.pushDefault", "fork");
        const state = await gitOps.readPushBranchState("main");
        expect(state?.upstream).toEqual({ remote: "origin", remoteBranch: "main" });
        expect(state?.defaultTarget).toEqual({ remote: "fork", remoteBranch: "main" });
    });

    it("rebases a branch for Rebase and Push only while it is still checked out", async () => {
        git(collaborator, "pull", "-q");
        commit(collaborator, "theirs.txt", "their work");
        git(collaborator, "push", "-q");
        const mineTip = commit(mine, "mine.txt", "my work");
        git(mine, "fetch", "-q");
        git(mine, "checkout", "-q", "-b", "other");

        const target = { remote: "origin", remoteBranch: "main" };
        await expect(gitOps.pullRebaseCheckedOut("main", target, mineTip)).resolves.toBeUndefined();
        expect(git(mine, "rev-parse", "main")).toBe(mineTip);

        // The reviewed server branch, not whatever the branch tracks by now.
        git(mine, "checkout", "-q", "main");
        git(mine, "config", "branch.main.merge", "refs/heads/elsewhere");
        const rebased = await gitOps.pullRebaseCheckedOut("main", target, mineTip);
        expect(rebased).toBe(git(mine, "rev-parse", "main"));
        expect(git(mine, "rev-parse", "main^")).toBe(git(mine, "rev-parse", "origin/main"));
    });

    it("reads no state for a branch without a commit", async () => {
        expect(await gitOps.readPushBranchState("missing")).toBeUndefined();
        git(mine, "checkout", "-q", "--detach");
        expect(await gitOps.readCheckedOutBranch()).toBeUndefined();
    });

    it("lists a commit's files against its first parent, renames included", async () => {
        git(mine, "mv", "base.txt", "renamed.txt");
        commit(mine, "added.txt", "rename and add");
        const [row] = (
            await gitOps.readOutgoingCommits(
                git(mine, "rev-parse", "HEAD"),
                git(mine, "rev-parse", "refs/remotes/origin/main"),
                0,
            )
        ).commits;
        const { files, truncated } = await gitOps.readPushCommitFiles(row);
        expect(truncated).toBe(false);
        expect(files).toEqual([
            { path: "added.txt", status: "A" },
            { path: "renamed.txt", oldPath: "base.txt", status: "R" },
        ]);
    });

    it("lists a merge commit's own changes against its first parent", async () => {
        git(mine, "checkout", "-q", "-b", "side");
        commit(mine, "side.txt", "side work");
        git(mine, "checkout", "-q", "main");
        commit(mine, "main.txt", "main work");
        git(mine, "merge", "-q", "--no-ff", "-m", "merge side", "side");
        const head = git(mine, "rev-parse", "HEAD");
        const parents = git(mine, "rev-list", "--parents", "-n", "1", head).split(" ").slice(1);
        const { files } = await gitOps.readPushCommitFiles({ hash: head, parentHashes: parents });
        expect(files).toEqual([{ path: "side.txt", status: "A" }]);
    });

    it("finds the lease ref through a fetch refspec that renames server branches", async () => {
        git(collaborator, "checkout", "-q", "-b", "team/topic");
        commit(collaborator, "topic.txt", "topic");
        git(collaborator, "push", "-q", "origin", "team/topic");
        git(
            mine,
            "config",
            "--add",
            "remote.origin.fetch",
            "+refs/heads/team/*:refs/remotes/origin/team-*",
        );
        git(mine, "fetch", "-q", "origin");
        const state = await gitOps.readPushBranchState("main");
        const target = await gitOps.readPushTarget(state!.mapping, {
            remote: "origin",
            remoteBranch: "team/topic",
        });
        // Git's own lookup takes the first refspec that maps the branch.
        expect(target.trackingRef).toBe("refs/remotes/origin/team/topic");
        expect(target.trackingOid).toBe(onServer("refs/heads/team/topic"));
    });
    it.each(["HEAD", "main"])(
        "points at the same-named branch under remote.origin.push %s, as git push does",
        async (refspec) => {
            git(mine, "config", "remote.origin.push", refspec);
            await expect(gitOps.readPushBranchState("main")).resolves.toMatchObject({
                defaultTarget: { remote: "origin", remoteBranch: "main" },
            });
        },
    );

    it("refuses an upstream branch the dialog cannot name rather than pointing at another", async () => {
        git(mine, "config", "branch.main.merge", "refs/heads/+topic");
        await expect(gitOps.readPushBranchState("main")).rejects.toThrow("refs/heads/+topic");
    });

    it.each([
        ["HEAD:refs/heads/release", "release"],
        ["+refs/heads/main:refs/heads/release", "release"],
        ["main:release", "release"],
        ["heads/main:release", "release"],
    ])("points where remote.origin.push %s sends the branch", async (refspec, remoteBranch) => {
        git(mine, "config", "remote.origin.push", refspec);
        await expect(gitOps.readPushBranchState("main")).resolves.toMatchObject({
            defaultTarget: { remote: "origin", remoteBranch },
        });
    });

    // Git would push elsewhere than one listed branch, or nowhere: the dialog says so, points at
    // the upstream and offers Git's own push.
    it.each([
        [["other:deploy"]],
        [["HEAD", "^refs/heads/main"]],
        [["HEAD:refs/for/main"]],
        [["HEAD:refs/heads/review", "refs/heads/main:refs/heads/release"]],
    ])("notes what git push would do under push refspecs %j", async (refspecs) => {
        for (const refspec of refspecs) git(mine, "config", "--add", "remote.origin.push", refspec);
        const state = await gitOps.readPushBranchState("main");
        expect(state?.defaultTarget).toEqual({ remote: "origin", remoteBranch: "main" });
        expect(state?.gitPush, "Git's own push is described").toBeDefined();
    });

    it("notes several push refspecs even when Git names one ref for them", async () => {
        git(mine, "config", "remote.origin.push", "refs/heads/main:refs/heads/review");
        git(mine, "config", "--add", "remote.origin.push", "refs/heads/gone*:refs/heads/x*");
        const state = await gitOps.readPushBranchState("main");
        expect(state?.gitPush?.refs, "control: Git names one ref").toEqual([
            "refs/heads/main:refs/heads/review",
        ]);
        expect(state?.defaultTarget).toEqual({ remote: "origin", remoteBranch: "main" });
    });

    it("points where push.default=current sends a branch whose upstream has another name", async () => {
        git(mine, "checkout", "-q", "-b", "topic", "--track", "origin/main");
        git(mine, "config", "push.default", "current");
        const state = await gitOps.readPushBranchState("topic");
        expect(state?.defaultTarget).toEqual({ remote: "origin", remoteBranch: "topic" });
    });

    it("notes a wildcard push refspec that sends several branches", async () => {
        git(mine, "branch", "feature");
        git(mine, "config", "remote.origin.push", "refs/heads/*:refs/heads/published/*");
        const state = await gitOps.readPushBranchState("main");
        expect(state?.gitPush?.refs).toHaveLength(2);
        expect(state?.defaultTarget).toEqual({ remote: "origin", remoteBranch: "main" });
    });

    it("lists the refs git push would update under several push refspecs", async () => {
        git(mine, "config", "remote.origin.push", "HEAD:refs/heads/review");
        git(mine, "config", "--add", "remote.origin.push", "refs/heads/main:refs/heads/release");
        const state = await gitOps.readPushBranchState("main");
        expect(state?.gitPush).toMatchObject({
            refs: ["HEAD:refs/heads/review", "refs/heads/main:refs/heads/release"],
            checkedOut: true,
        });
    });

    it("notes git push for a short destination the server has as a tag", async () => {
        git(collaborator, "tag", "release");
        git(collaborator, "push", "-q", "origin", "refs/tags/release");
        git(mine, "config", "remote.origin.push", "main:release");
        const state = await gitOps.readPushBranchState("main");
        expect(state?.defaultTarget).toEqual({ remote: "origin", remoteBranch: "main" });
        expect(state?.gitPush?.refs).toEqual(["refs/heads/main:refs/tags/release"]);
    });

    it("notes git push under push.default=matching with several matching branches", async () => {
        git(mine, "push", "-q", "origin", "main:refs/heads/feature");
        git(mine, "branch", "feature");
        git(mine, "config", "push.default", "matching");
        const state = await gitOps.readPushBranchState("main");
        expect(state?.gitPush?.refs).toHaveLength(2);
    });

    it("notes git push for a HEAD push refspec on a branch that is not checked out", async () => {
        git(mine, "branch", "work");
        git(mine, "config", "remote.origin.push", "HEAD");
        const work = await gitOps.readPushBranchState("work");
        expect(work?.gitPush?.checkedOut, "Git's push would send main, not work").toBe(false);
        const main = await gitOps.readPushBranchState("main");
        expect(main?.gitPush).toBeUndefined();
        expect(main?.defaultTarget).toEqual({ remote: "origin", remoteBranch: "main" });
    });

    it("reads a single-branch clone's upstream from its configuration", async () => {
        git(mine, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
        git(mine, "branch", "topic");
        git(mine, "config", "branch.topic.remote", "origin");
        git(mine, "config", "branch.topic.merge", "refs/heads/release");
        await expect(gitOps.readPushBranchState("topic")).resolves.toMatchObject({
            upstream: { remote: "origin", remoteBranch: "release" },
            defaultTarget: { remote: "origin", remoteBranch: "release" },
        });
        git(mine, "config", "branch.topic.merge", "refs/heads/+topic");
        await expect(gitOps.readPushBranchState("topic")).rejects.toThrow("refs/heads/+topic");
    });

    it("reads push.followTags for the tag option", async () => {
        git(mine, "config", "push.followTags", "yes");
        await expect(gitOps.readPushBranchState("main")).resolves.toMatchObject({
            followTags: true,
        });
    });
});

describe("Push dialog pushes, with real Git and a bare origin", () => {
    it("pushes the reviewed tip to the upstream", async () => {
        const tip = commit(mine, "a.txt", "local");
        await pushAsReviewed({
            branch: "main",
            expectedOid: tip,
            remote: "origin",
            remoteBranch: "main",
            setUpstream: false,
            tags: "none",
        });
        expect(onServer("refs/heads/main")).toBe(tip);
    });

    it("publishes a branch without upstream under another name and makes it the upstream", async () => {
        git(mine, "checkout", "-q", "-b", "feature");
        const tip = commit(mine, "feature.txt", "feature work");
        await pushAsReviewed({
            branch: "feature",
            expectedOid: tip,
            remote: "origin",
            remoteBranch: "review/feature",
            setUpstream: true,
            tags: "none",
        });
        expect(onServer("refs/heads/review/feature")).toBe(tip);
        expect(git(mine, "rev-parse", "--abbrev-ref", "feature@{upstream}")).toBe(
            "origin/review/feature",
        );
    });

    it("pushes annotated tags of the pushed commits for Current branch and every tag for All", async () => {
        const tip = commit(mine, "a.txt", "tagged");
        git(mine, "tag", "-a", "-m", "release", "v1", tip);
        git(mine, "tag", "light", tip);
        git(mine, "checkout", "-q", "-b", "elsewhere");
        const other = commit(mine, "other.txt", "elsewhere");
        git(mine, "tag", "-a", "-m", "other", "v-other", other);
        git(mine, "checkout", "-q", "main");
        const request = {
            branch: "main",
            expectedOid: tip,
            remote: "origin",
            remoteBranch: "main",
            setUpstream: false,
        };
        await pushAsReviewed({ ...request, tags: "follow" });
        expect(git(origin, "tag", "--list")).toBe("v1");
        await pushAsReviewed({ ...request, tags: "all" });
        expect(git(origin, "tag", "--list").split("\n")).toEqual(["light", "v-other", "v1"]);
    });

    it("pushes no tag with Push tags off, even where push.followTags is set", async () => {
        const tip = commit(mine, "a.txt", "tagged");
        git(mine, "tag", "-a", "-m", "release", "v1", tip);
        git(mine, "config", "push.followTags", "true");
        await pushAsReviewed({
            branch: "main",
            expectedOid: tip,
            remote: "origin",
            remoteBranch: "main",
            setUpstream: false,
            tags: "none",
        });
        expect(onServer("refs/heads/main")).toBe(tip);
        expect(git(origin, "tag", "--list")).toBe("");
    });

    it("force-pushes with a lease on the remote-tracking tip while the server branch is still there", async () => {
        commit(mine, "a.txt", "published");
        git(mine, "push", "-q");
        const lease = git(mine, "rev-parse", "refs/remotes/origin/main");
        git(mine, "commit", "-q", "--amend", "-m", "rewritten");
        const rewritten = git(mine, "rev-parse", "HEAD");
        await pushAsReviewed({
            branch: "main",
            expectedOid: rewritten,
            remote: "origin",
            remoteBranch: "main",
            setUpstream: false,
            tags: "none",
            forceWithLease: { expectedOid: lease },
        });
        expect(onServer("refs/heads/main")).toBe(rewritten);
    });

    // Known limit, as plain `git push` and main's toolbar: a server rewound after the check takes
    // the commits back as a fast-forward, since a lease would also force a rebased branch.
    it("restores a server rewound after the check, as git push does", async () => {
        const published = commit(mine, "p.txt", "previously published");
        git(mine, "push", "-q");
        const rewound = git(mine, "rev-parse", `${published}^`);
        const reviewed = commit(mine, "a.txt", "reviewed");
        const end = afterServerCheck(() =>
            git(mine, "push", "-q", "--force", "origin", `${rewound}:refs/heads/main`),
        );
        await pushAsReviewed({
            branch: "main",
            expectedOid: reviewed,
            remote: "origin",
            remoteBranch: "main",
            setUpstream: false,
            tags: "none",
        }).finally(end);
        expect(onServer("refs/heads/main")).toBe(reviewed);
    });

    it("refuses a non-fast-forward when the branch is rebased after the server check", async () => {
        const published = commit(mine, "p.txt", "published");
        git(mine, "push", "-q");
        const reviewed = commit(mine, "a.txt", "reviewed");
        const end = afterServerCheck(() => {
            git(mine, "reset", "-q", "--hard", `${published}^`);
            commit(mine, "b.txt", "rebased by another tool");
        });
        const error = await pushAsReviewed({
            branch: "main",
            expectedOid: reviewed,
            remote: "origin",
            remoteBranch: "main",
            setUpstream: false,
            tags: "none",
        })
            .catch((failure: unknown) => failure)
            .finally(end);
        expect(onServer("refs/heads/main"), "the server keeps its history").toBe(published);
        expect(error, "Git refuses the non-fast-forward").toBeInstanceOf(Error);
    });

    it("passes no --force-with-lease on a push that is not a force push", async () => {
        commit(mine, "p.txt", "published");
        git(mine, "push", "-q");
        const reviewed = commit(mine, "a.txt", "reviewed");
        const pushes: string[][] = [];
        const original = GitExecutor.prototype.runWithinMutationGate;
        const spy = vi
            .spyOn(GitExecutor.prototype, "runWithinMutationGate")
            .mockImplementation(function (this: GitExecutor, operation) {
                return original.call(this, (run) =>
                    operation(async (args, options) => {
                        if (args[0] === "push") pushes.push(args);
                        return run(args, options);
                    }),
                );
            } as typeof original);
        await pushAsReviewed({
            branch: "main",
            expectedOid: reviewed,
            remote: "origin",
            remoteBranch: "main",
            setUpstream: false,
            tags: "none",
        }).finally(() => spy.mockRestore());
        expect(pushes, "control: the push ran").not.toEqual([]);
        expect(pushes.flat().filter((arg) => arg.startsWith("--force-with-lease"))).toEqual([]);
    });

    it("names the pushed branch to a pre-push hook, as git push does", async () => {
        const seen = path.join(mine, ".git", "pre-push-input");
        writeFileSync(
            path.join(mine, ".git", "hooks", "pre-push"),
            `#!/bin/sh\ncat > '${seen}'\n`,
            {
                mode: 0o755,
            },
        );
        const reviewed = commit(mine, "a.txt", "reviewed");
        await pushAsReviewed({
            branch: "main",
            expectedOid: reviewed,
            remote: "origin",
            remoteBranch: "main",
            setUpstream: false,
            tags: "none",
        });
        expect(readFileSync(seen, "utf8")).toMatch(
            /^refs\/heads\/main [0-9a-f]+ refs\/heads\/main /,
        );
    });

    it("refuses the force push once the server branch moved past the lease", async () => {
        commit(mine, "a.txt", "published");
        git(mine, "push", "-q");
        const lease = git(mine, "rev-parse", "refs/remotes/origin/main");
        git(mine, "commit", "-q", "--amend", "-m", "rewritten");
        git(collaborator, "pull", "-q");
        let theirs = "";
        const end = afterServerCheck(() => {
            theirs = commit(collaborator, "theirs.txt", "collaborator work");
            git(collaborator, "push", "-q");
        });
        const error = await pushAsReviewed({
            branch: "main",
            expectedOid: git(mine, "rev-parse", "HEAD"),
            remote: "origin",
            remoteBranch: "main",
            setUpstream: false,
            tags: "none",
            forceWithLease: { expectedOid: lease },
        })
            .catch((failure: unknown) => failure)
            .finally(end);
        expect(isStaleLeaseRejection(error), "the lease closes the gap after the check").toBe(true);
        expect(onServer("refs/heads/main")).toBe(theirs);
    });

    it("keeps a branch's upstream on a local branch when it pushes the branch", async () => {
        git(mine, "branch", "parent");
        git(mine, "checkout", "-q", "--track", "-b", "feature", "parent");
        const tip = commit(mine, "feature.txt", "feature work");
        await pushAsReviewed({
            branch: "feature",
            expectedOid: tip,
            remote: "origin",
            remoteBranch: "feature",
            setUpstream: true,
            tags: "none",
        });
        expect(onServer("refs/heads/feature")).toBe(tip);
        expect(git(mine, "config", "branch.feature.remote"), "the upstream stays").toBe(".");
        expect(git(mine, "config", "branch.feature.merge")).toBe("refs/heads/parent");
    });

    it("force-pushes the reviewed commit even when a ref is named like its object ID", async () => {
        const older = git(mine, "rev-parse", "HEAD");
        commit(mine, "a.txt", "published");
        git(mine, "push", "-q");
        const published = onServer("refs/heads/main");
        git(mine, "commit", "-q", "--amend", "-m", "rewritten");
        const tip = git(mine, "rev-parse", "HEAD");
        // Git matches a push source against ref names before object IDs.
        git(mine, "tag", tip, older);
        await pushAsReviewed({
            branch: "main",
            expectedOid: tip,
            remote: "origin",
            remoteBranch: "main",
            setUpstream: false,
            trackingRef: "refs/remotes/origin/main",
            tags: "none",
            forceWithLease: { expectedOid: published },
        });
        expect(onServer("refs/heads/main"), "the reviewed commit, not the tag's").toBe(tip);
    });

    // rev-parse would take a ref named like the deleted branch for the branch itself.
    for (const [kind, impostor] of [
        ["tag", "refs/tags/refs/heads/feature"],
        ["branch", "refs/heads/refs/heads/feature"],
    ] as const) {
        it(`pushes nothing from a deleted branch that a ${kind} named refs/heads/feature stands in for`, async () => {
            const reviewed = commit(mine, "a.txt", "reviewed");
            git(mine, "update-ref", impostor, reviewed);
            await expect(
                pushAsReviewed({
                    branch: "feature",
                    expectedOid: reviewed,
                    remote: "origin",
                    remoteBranch: "feature",
                    setUpstream: false,
                    tags: "none",
                }),
            ).rejects.toBeInstanceOf(PushBranchMovedError);
            expect(onServer("refs/heads/feature"), "nothing may be pushed").toBe("");
        });
    }

    it("pushes nothing once the branch moved past the reviewed tip", async () => {
        const reviewed = commit(mine, "a.txt", "reviewed");
        commit(mine, "b.txt", "added after review");
        await expect(
            pushAsReviewed({
                branch: "main",
                expectedOid: reviewed,
                remote: "origin",
                remoteBranch: "main",
                setUpstream: false,
                tags: "none",
            }),
        ).rejects.toBeInstanceOf(PushBranchMovedError);
        expect(onServer("refs/heads/main")).toBe(
            git(mine, "rev-parse", "refs/remotes/origin/main"),
        );
    });
});

describe("Push dialog host, with real Git and a bare origin", () => {
    beforeEach(() => setPushDialogExtensionUri({} as never));

    /** Opens the dialog the way an entry point does and returns its first state. */
    async function open(options: { branch?: string; force?: boolean } = {}) {
        const refresh = vi.fn(async () => undefined);
        await openPushDialog({ gitOps, refresh, ...options });
        const panel = ui.panels.at(-1)!;
        await panel.receive({ type: "ready" });
        return { panel, refresh, state: lastState(panel) };
    }

    function lastState(panel: (typeof ui.panels)[number]): PushDialogState {
        const states = (panel.messages as PushDialogInbound[]).filter(
            (message) => message.type === "state",
        );
        const last = states.at(-1);
        if (last?.type !== "state") throw new Error("no state posted");
        return last.state;
    }

    it("lists, shows files, pushes tags and closes, then refreshes", async () => {
        const tip = commit(mine, "a.txt", "reviewed commit");
        git(mine, "tag", "light", tip);
        const { panel, refresh, state } = await open();
        expect(state).toMatchObject({
            branch: "main",
            target: { remote: "origin", remoteBranch: "main", isNew: false },
            setUpstream: false,
        });
        expect(state.commits.map((row) => row.subject)).toEqual(["reviewed commit"]);

        await panel.receive({ type: "selectCommit", revision: state.revision, hash: tip });
        expect(panel.messages.at(-1)).toEqual({
            type: "files",
            revision: state.revision,
            hash: tip,
            files: [{ path: "a.txt", status: "A" }],
            truncated: false,
        });

        await panel.receive({
            type: "push",
            revision: state.revision,
            remote: "origin",
            remoteBranch: "main",
            tags: "all",
            force: false,
        });
        expect(onServer("refs/heads/main")).toBe(tip);
        expect(onServer("refs/tags/light")).toBe(tip);
        expect(panel.disposed).toBe(true);
        expect(refresh).toHaveBeenCalledOnce();
        expect(ui.infos).toContain("Pushed main. Tags published: light.");
    });

    it("publishes a branch without upstream to an edited target and sets the upstream", async () => {
        git(mine, "checkout", "-q", "-b", "feature");
        const tip = commit(mine, "feature.txt", "feature work");
        const { panel, state } = await open();
        expect(state).toMatchObject({
            target: { remote: "origin", remoteBranch: "feature", isNew: true },
            setUpstream: true,
        });
        await panel.receive({ type: "setTarget", remote: "origin", remoteBranch: "topic/feature" });
        const edited = lastState(panel);
        expect(edited.revision).toBeGreaterThan(state.revision);
        expect(edited.commits.map((row) => row.hash)).toEqual([tip]);
        await panel.receive({
            type: "push",
            revision: edited.revision,
            remote: "origin",
            remoteBranch: "topic/feature",
            tags: "none",
            force: false,
        });
        expect(onServer("refs/heads/topic/feature")).toBe(tip);
        expect(git(mine, "rev-parse", "--abbrev-ref", "feature@{upstream}")).toBe(
            "origin/topic/feature",
        );
    });

    it("names the lease before forcing and keeps the dialog open when the remote moved", async () => {
        commit(mine, "a.txt", "published");
        git(mine, "push", "-q");
        git(mine, "commit", "-q", "--amend", "-m", "rewritten");
        git(collaborator, "pull", "-q");
        const lease = git(mine, "rev-parse", "refs/remotes/origin/main");
        const { panel, state } = await open({ force: true });
        expect(state.force).toBe(true);
        ui.answer = "Force Push";
        // The server branch moves after the push checked it, so only the lease refuses.
        let theirs = "";
        const end = afterServerCheck(() => {
            theirs = commit(collaborator, "theirs.txt", "collaborator work");
            git(collaborator, "push", "-q");
        });
        try {
            await panel.receive({
                type: "push",
                revision: state.revision,
                remote: "origin",
                remoteBranch: "main",
                tags: "none",
                force: true,
            });
        } finally {
            end();
        }
        expect(ui.questions).toEqual([
            expect.stringContaining(
                `Force push main to origin/main?\norigin/main will be set to ${git(mine, "rev-parse", "--short=8", "HEAD")} with --force-with-lease`,
            ),
        ]);
        expect(ui.questions[0]).toContain(`no longer at ${lease.slice(0, 8)}`);
        expect(onServer("refs/heads/main")).toBe(theirs);
        expect(ui.errors).toEqual([
            "origin/main moved on the server since IntelliGit read it, so it was not force-pushed. Fetch and review the new commits first.",
        ]);
        expect(panel.disposed).toBe(false);
        expect(panel.messages.at(-1)).toEqual({ type: "error", message: ui.errors[0] });
    });

    it("lists what a force push removes from a branch behind its upstream, and names it before forcing", async () => {
        git(collaborator, "pull", "-q");
        commit(collaborator, "one.txt", "their first");
        commit(collaborator, "two.txt", "their second");
        git(collaborator, "push", "-q");
        git(mine, "fetch", "-q");
        const theirs = onServer("refs/heads/main");
        const { panel, state } = await open({ force: true });
        expect(state.commits).toEqual([]);
        expect(state.removed.map((commit) => commit.subject)).toEqual([
            "their second",
            "their first",
        ]);
        expect(state.removedHasMore).toBe(false);

        ui.answer = undefined;
        await panel.receive({
            type: "push",
            revision: state.revision,
            remote: "origin",
            remoteBranch: "main",
            tags: "none",
            force: true,
        });
        expect(ui.questions).toHaveLength(1);
        expect(ui.questions[0]).toContain("Commits on origin/main that it removes:");
        expect(ui.questions[0]).toContain("their second");
        expect(ui.questions[0]).toContain("their first");
        // Dismissed: the server keeps its commits.
        expect(onServer("refs/heads/main")).toBe(theirs);
        expect(panel.messages.at(-1)).toEqual({ type: "pushing", pushing: false });
    });

    it("counts every outgoing commit past the first page", async () => {
        // Two past the page: the page read itself fetches one row more than it lists.
        commitMany(mine, 502);
        const { state } = await open();
        expect(state.commits, "one page is listed").toHaveLength(500);
        expect(state.hasMore).toBe(true);
        expect(state.commitTotal, "the push sends all of them").toBe(502);
    });

    it("names how many commits a force push removes, and warns when a shallow clone may hide some", async () => {
        git(collaborator, "pull", "-q");
        commitMany(collaborator, 502);
        git(collaborator, "push", "-q");
        git(mine, "fetch", "-q");
        const { panel, state } = await open({ force: true });
        ui.answer = undefined;
        await panel.receive({ ...pushReviewed(state.revision, true) });
        expect(ui.questions[0], "the total is named").toContain("Total removed: 502");
        expect(ui.questions[0], "a full clone gets no warning").not.toContain("shallow");

        // A shallow fetch hides the history behind the server tip, so the list comes up short.
        git(mine, "fetch", "-q", "--depth=1", "origin", "main");
        const shallow = await open({ force: true });
        await shallow.panel.receive({ ...pushReviewed(shallow.state.revision, true) });
        expect(ui.questions[1], "the shallow clone is named").toContain(
            "This clone is shallow, so the removed commits listed may be incomplete.",
        );
    });

    it("pushes nothing when the force confirmation is dismissed", async () => {
        commit(mine, "a.txt", "published");
        git(mine, "push", "-q");
        const published = onServer("refs/heads/main");
        git(mine, "commit", "-q", "--amend", "-m", "rewritten");
        const { panel, state } = await open();
        await panel.receive({
            type: "push",
            revision: state.revision,
            remote: "origin",
            remoteBranch: "main",
            tags: "none",
            force: true,
        });
        expect(ui.questions).toHaveLength(1);
        expect(onServer("refs/heads/main")).toBe(published);
        expect(panel.disposed).toBe(false);
    });

    it("reloads instead of pushing a branch that moved after the dialog read it", async () => {
        commit(mine, "a.txt", "reviewed");
        const { panel, state } = await open();
        const moved = commit(mine, "b.txt", "committed meanwhile");
        await panel.receive({
            type: "push",
            revision: state.revision,
            remote: "origin",
            remoteBranch: "main",
            tags: "none",
            force: false,
        });
        expect(onServer("refs/heads/main")).not.toBe(moved);
        const reloaded = (panel.messages as PushDialogInbound[]).at(-1);
        expect(reloaded).toMatchObject({
            type: "state",
            error: "The branch or its push target changed since the dialog read them. Review the commits and push again.",
        });
        expect(lastState(panel).commits[0].hash).toBe(moved);
    });

    it("offers Rebase and Push when the upstream gained commits, and pushes the rebased commits only once they are listed", async () => {
        git(collaborator, "pull", "-q");
        const theirs = commit(collaborator, "theirs.txt", "collaborator work");
        git(collaborator, "push", "-q");
        git(mine, "fetch", "-q");
        commit(mine, "mine.txt", "my work");
        const { panel, state } = await open();
        ui.answer = "Rebase and Push";
        await panel.receive(pushReviewed(state.revision));
        expect(onServer("refs/heads/main"), "nothing is pushed before the rebased list").toBe(
            theirs,
        );
        expect(git(mine, "rev-parse", "HEAD^"), "rebased").toBe(theirs);
        expect(ui.questions[0]).toContain(
            "Push rejected because origin/main has commits that main does not",
        );
        expect(panel.disposed, "the dialog stays open").toBe(false);
        const rebased = lastState(panel);
        expect(
            rebased.commits.map((row) => row.hash),
            "the rebased commit is listed",
        ).toEqual([git(mine, "rev-parse", "HEAD")]);
        await panel.receive(pushReviewed(rebased.revision));
        expect(onServer("refs/heads/main")).toBe(git(mine, "rev-parse", "HEAD"));
        expect(panel.disposed).toBe(true);
    });

    it("lists a commit made right after the rebase and pushes it only on the next click", async () => {
        git(collaborator, "pull", "-q");
        const theirs = commit(collaborator, "theirs.txt", "collaborator work");
        git(collaborator, "push", "-q");
        git(mine, "fetch", "-q");
        commit(mine, "mine.txt", "my work");
        const { panel, state } = await open();
        ui.answer = "Rebase and Push";
        const proto = Object.getPrototypeOf(gitOps) as GitOps;
        const original = proto.pullRebaseCheckedOut;
        let after = "";
        const spy = vi.spyOn(proto, "pullRebaseCheckedOut").mockImplementation(async function (
            this: GitOps,
            ...args
        ) {
            const tip = await original.apply(this, args);
            after = commit(mine, "after.txt", "committed after the rebase");
            return tip;
        });
        try {
            await panel.receive(pushReviewed(state.revision));
        } finally {
            spy.mockRestore();
        }
        expect(onServer("refs/heads/main"), "nothing is pushed without a second click").toBe(
            theirs,
        );
        const listed = lastState(panel);
        expect(
            listed.commits.map((row) => row.subject),
            "the later commit is listed",
        ).toEqual(["committed after the rebase", "my work"]);
        await panel.receive(pushReviewed(listed.revision));
        expect(onServer("refs/heads/main")).toBe(after);
    });

    it("refuses HEAD as the server branch, which fetch maps onto another branch's tracking ref", async () => {
        commit(mine, "a.txt", "reviewed");
        const { panel } = await open();
        await panel.receive({ type: "setTarget", remote: "origin", remoteBranch: "HEAD" });
        expect(panel.messages.at(-1)).toEqual({
            type: "error",
            message: "Invalid branch name 'HEAD'.",
        });
    });

    it("refuses a target whose remote-tracking ref is symbolic, even as the default", async () => {
        commit(mine, "a.txt", "reviewed");
        git(mine, "remote", "set-head", "origin", "main");
        // An upstream whose tracking ref is a symbolic alias of origin/main.
        git(mine, "symbolic-ref", "refs/remotes/origin/alias", "refs/remotes/origin/main");
        git(mine, "config", "branch.main.merge", "refs/heads/alias");
        await openPushDialog({ gitOps, refresh: vi.fn(async () => undefined) });
        const panel = ui.panels.at(-1)!;
        await panel.receive({ type: "ready" });
        expect(panel.messages.at(-1)).toMatchObject({
            type: "error",
            message: expect.stringContaining("origin/alias"),
        });
    });

    it("keeps the reviewed target when a typed target is refused as symbolic", async () => {
        const tip = commit(mine, "a.txt", "reviewed");
        git(mine, "symbolic-ref", "refs/remotes/origin/alias", "refs/remotes/origin/main");
        const { panel, state } = await open();
        await panel.receive({ type: "setTarget", remote: "origin", remoteBranch: "alias" });
        expect(panel.messages.at(-1)).toMatchObject({ type: "error" });
        // The user types the reviewed target back; the review still stands.
        await panel.receive({
            type: "push",
            revision: state.revision,
            remote: "origin",
            remoteBranch: "main",
            tags: "none",
            force: false,
        });
        expect(onServer("refs/heads/main")).toBe(tip);
    });

    it("lists every commit for a new target when a local tag is named like its tracking ref", async () => {
        const hidden = commit(mine, "h.txt", "hidden");
        commit(mine, "s.txt", "shown");
        git(mine, "update-ref", "refs/tags/refs/remotes/origin/test", hidden);
        const { panel } = await open();
        await panel.receive({ type: "setTarget", remote: "origin", remoteBranch: "test" });
        const state = lastState(panel);
        expect(state.target, "the target is new").toMatchObject({
            remoteBranch: "test",
            isNew: true,
        });
        expect(
            state.commits.map((row) => row.subject),
            "every commit the push sends is listed",
        ).toEqual(["shown", "hidden"]);
    });

    it("refuses a target whose pushed tracking ref is symbolic though a negative refspec excludes it", async () => {
        commit(mine, "a.txt", "reviewed");
        git(mine, "remote", "set-head", "origin", "main");
        git(mine, "config", "--unset-all", "remote.origin.fetch");
        git(
            mine,
            "config",
            "--add",
            "remote.origin.fetch",
            "+refs/heads/team/*:refs/remotes/origin/*",
        );
        git(mine, "config", "--add", "remote.origin.fetch", "^refs/heads/team/HEAD");
        const { panel } = await open();
        // The push still writes refs/remotes/origin/HEAD, and through it origin/main.
        await panel.receive({ type: "setTarget", remote: "origin", remoteBranch: "team/HEAD" });
        expect(panel.messages.at(-1), "the target is refused").toMatchObject({
            type: "error",
            message: expect.stringContaining("symbolic ref"),
        });
    });

    it("pushes nothing to a target whose tracking ref turned symbolic after the review", async () => {
        commit(mine, "a.txt", "reviewed");
        const tracked = git(mine, "rev-parse", "refs/remotes/origin/main");
        const { panel } = await open();
        await panel.receive({ type: "setTarget", remote: "origin", remoteBranch: "alias" });
        const state = lastState(panel);
        git(mine, "symbolic-ref", "refs/remotes/origin/alias", "refs/remotes/origin/main");
        await panel.receive({
            type: "push",
            revision: state.revision,
            remote: "origin",
            remoteBranch: "alias",
            tags: "none",
            force: false,
        });
        expect(onServer("refs/heads/alias"), "nothing may be pushed").toBe("");
        expect(git(mine, "rev-parse", "refs/remotes/origin/main"), "origin/main stays").toBe(
            tracked,
        );
        expect(ui.errors.at(-1)).toContain("symbolic ref");
    });

    /**
     * Gives `mine` a submodule on its own bare server, then one submodule commit that server lacks
     * and a superproject commit that points at it. Returns the two new commits.
     */
    function addUnpublishedSubmoduleCommit(): { subServer: string; subTip: string; tip: string } {
        const subServer = path.join(base, "sub.git");
        const subWork = path.join(base, "subwork");
        git(base, "init", "-q", "--bare", "-b", "main", subServer);
        git(base, "clone", "-q", subServer, subWork);
        commit(subWork, "s.txt", "sub base");
        git(subWork, "push", "-q", "origin", "HEAD:main");
        git(mine, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subServer, "sub");
        git(mine, "commit", "-qm", "add sub");
        git(mine, "push", "-q", "origin", "main");
        git(mine, "fetch", "-q");
        const subTip = commit(path.join(mine, "sub"), "s2.txt", "sub work");
        git(mine, "add", "sub");
        git(mine, "commit", "-qm", "bump sub");
        return { subServer, subTip, tip: git(mine, "rev-parse", "HEAD") };
    }

    const pushReviewed = (revision: number, force = false) => ({
        type: "push",
        revision,
        remote: "origin",
        remoteBranch: "main",
        tags: "none",
        force,
    });

    for (const [key, value] of [
        ["push.recurseSubmodules", "on-demand"],
        ["submodule.recurse", "true"],
    ] as const) {
        it(`pushes the submodule commit first under ${key}=${value}, as git push does`, async () => {
            const { subServer, subTip, tip } = addUnpublishedSubmoduleCommit();
            git(mine, "config", key, value);
            const { panel, state } = await open();
            await panel.receive(pushReviewed(state.revision));
            expect(ui.errors, "the push succeeds").toEqual([]);
            expect(git(subServer, "rev-parse", "main"), "the submodule commit is pushed").toBe(
                subTip,
            );
            expect(onServer("refs/heads/main"), "then the reviewed commit").toBe(tip);
        });
    }

    it("force-pushes under push.recurseSubmodules=on-demand without forcing the submodule", async () => {
        const { subServer, subTip, tip } = addUnpublishedSubmoduleCommit();
        // The server branch gains a commit the force push removes.
        git(collaborator, "pull", "-q");
        commit(collaborator, "theirs.txt", "collaborator work");
        git(collaborator, "push", "-q");
        git(mine, "fetch", "-q");
        git(mine, "config", "push.recurseSubmodules", "on-demand");
        const { panel, state } = await open({ force: true });
        ui.answer = "Force Push";
        await panel.receive(pushReviewed(state.revision, true));
        expect(ui.errors, "the push succeeds").toEqual([]);
        expect(git(subServer, "rev-parse", "main"), "the submodule commit is pushed").toBe(subTip);
        expect(onServer("refs/heads/main"), "the reviewed commit is forced").toBe(tip);
    });

    it("refuses push.recurseSubmodules=only and pushes nothing", async () => {
        const { subServer, subTip } = addUnpublishedSubmoduleCommit();
        const before = onServer("refs/heads/main");
        git(mine, "config", "push.recurseSubmodules", "only");
        const { panel, state } = await open();
        await panel.receive(pushReviewed(state.revision));
        expect(ui.errors.join("\n")).toContain("push.recurseSubmodules is set to only");
        expect(git(subServer, "rev-parse", "main"), "no submodule commit is pushed").not.toBe(
            subTip,
        );
        expect(onServer("refs/heads/main"), "the superproject stays").toBe(before);
    });

    /** Whether the bare repository at `repo` has the object `oid`. */
    function hasObject(repo: string, oid: string): boolean {
        try {
            git(repo, "cat-file", "-e", oid);
            return true;
        } catch {
            return false;
        }
    }

    // Main's force push named HEAD, which Git refuses for a detached submodule. Its plain push
    // names the branch, which publishes the submodule's same-named branch as it is.
    it("publishes no other submodule commit when force-pushing with the submodule detached, as git push does", async () => {
        const { subServer, subTip } = addUnpublishedSubmoduleCommit();
        const sub = path.join(mine, "sub");
        // The submodule's own main runs past the commit the superproject points at.
        const unrelated = commit(sub, "private.txt", "private submodule work");
        git(sub, "checkout", "-q", "--detach", subTip);
        git(collaborator, "pull", "-q");
        commit(collaborator, "theirs.txt", "collaborator work");
        git(collaborator, "push", "-q");
        git(mine, "fetch", "-q");
        ui.answer = "Force Push";
        const before = onServer("refs/heads/main");
        git(mine, "config", "push.recurseSubmodules", "on-demand");
        const { panel, state } = await open({ force: true });
        await panel.receive(pushReviewed(state.revision, true));
        expect(hasObject(subServer, unrelated), "the unrelated commit stays local").toBe(false);
        expect(onServer("refs/heads/main"), "the superproject is not pushed").toBe(before);
        expect(ui.errors, "the push is refused").not.toEqual([]);
    });

    it("pushes a submodule checked out on another branch at the recorded commit, as git push does", async () => {
        const { subServer, subTip, tip } = addUnpublishedSubmoduleCommit();
        git(path.join(mine, "sub"), "checkout", "-q", "-b", "side");
        git(mine, "config", "push.recurseSubmodules", "on-demand");
        const { panel, state } = await open();
        await panel.receive(pushReviewed(state.revision));
        expect(ui.errors, "the push succeeds").toEqual([]);
        expect(git(subServer, "rev-parse", "main"), "the submodule commit is pushed").toBe(subTip);
        expect(onServer("refs/heads/main")).toBe(tip);
    });

    it("pushes a nested submodule checked out on another branch, as git push does", async () => {
        // inner is a submodule of sub, which is a submodule of mine.
        const innerServer = path.join(base, "inner.git");
        const innerWork = path.join(base, "innerwork");
        git(base, "init", "-q", "--bare", "-b", "main", innerServer);
        git(base, "clone", "-q", innerServer, innerWork);
        commit(innerWork, "i.txt", "inner base");
        git(innerWork, "push", "-q", "origin", "HEAD:main");
        const subServer = path.join(base, "sub.git");
        const subWork = path.join(base, "subwork");
        git(base, "init", "-q", "--bare", "-b", "main", subServer);
        git(base, "clone", "-q", subServer, subWork);
        commit(subWork, "s.txt", "sub base");
        git(
            subWork,
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            innerServer,
            "inner",
        );
        git(subWork, "commit", "-qm", "add inner");
        git(subWork, "push", "-q", "origin", "HEAD:main");
        git(mine, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subServer, "sub");
        git(
            mine,
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "update",
            "-q",
            "--init",
            "--recursive",
        );
        git(mine, "commit", "-qm", "add sub");
        git(mine, "push", "-q", "origin", "main");
        git(mine, "fetch", "-q");
        const sub = path.join(mine, "sub");
        const inner = path.join(sub, "inner");
        git(sub, "checkout", "-q", "main");
        git(inner, "checkout", "-q", "main");
        const innerTip = commit(inner, "i2.txt", "inner work");
        git(inner, "checkout", "-q", "-b", "side");
        git(sub, "add", "inner");
        git(sub, "commit", "-qm", "bump inner");
        const subTip = git(sub, "rev-parse", "HEAD");
        git(mine, "add", "sub");
        git(mine, "commit", "-qm", "bump sub");
        const tip = git(mine, "rev-parse", "HEAD");
        git(mine, "config", "push.recurseSubmodules", "on-demand");
        git(sub, "config", "push.recurseSubmodules", "on-demand");
        const { panel, state } = await open();
        await panel.receive(pushReviewed(state.revision));
        expect(ui.errors, "the push succeeds").toEqual([]);
        expect(git(innerServer, "rev-parse", "main"), "the nested commit is pushed").toBe(innerTip);
        expect(git(subServer, "rev-parse", "main"), "the submodule commit is pushed").toBe(subTip);
        expect(onServer("refs/heads/main")).toBe(tip);
    });

    it("points at the server branch a configured push refspec names, as git push does", async () => {
        const tip = commit(mine, "a.txt", "reviewed");
        const before = onServer("refs/heads/main");
        git(mine, "config", "remote.origin.push", "refs/heads/main:refs/heads/review");
        const { panel, state } = await open();
        expect(state.target, "the refspec's destination").toMatchObject({
            remote: "origin",
            remoteBranch: "review",
        });
        await panel.receive({ ...pushReviewed(state.revision), remoteBranch: "review" });
        expect(onServer("refs/heads/review")).toBe(tip);
        expect(onServer("refs/heads/main"), "main stays").toBe(before);
    });

    it("notes a push refspec destination that is no branch, and points at the upstream", async () => {
        commit(mine, "a.txt", "reviewed");
        const before = onServer("refs/heads/main");
        git(mine, "config", "remote.origin.push", "refs/heads/main:refs/for/main");
        const { state } = await open();
        expect(state.gitPush?.refs).toEqual(["refs/heads/main:refs/for/main"]);
        expect(state.target).toMatchObject({ remote: "origin", remoteBranch: "main" });
        expect(onServer("refs/heads/main"), "opening pushes nothing").toBe(before);
    });

    for (const [key, value] of [
        ["branch.main.pushRemote", "path"],
        ["remote.pushDefault", "path"],
        ["branch.main.pushRemote", "gone"],
    ] as const) {
        it(`refuses ${key}=${value === "path" ? "<repository path>" : value} instead of pushing to origin`, async () => {
            commit(mine, "a.txt", "reviewed");
            const destination = value === "path" ? path.join(base, "fork.git") : value;
            if (value === "path") git(base, "init", "-q", "--bare", destination);
            git(mine, "config", key, destination);
            const before = onServer("refs/heads/main");
            await expect(
                openPushDialog({ gitOps, refresh: vi.fn(async () => undefined) }),
            ).rejects.toThrow(destination);
            expect(ui.panels, "no dialog opens").toEqual([]);
            expect(onServer("refs/heads/main")).toBe(before);
        });
    }

    it("notes the remote's push refspec for a branch that tracks nothing", async () => {
        git(mine, "branch", "--unset-upstream");
        commit(mine, "a.txt", "reviewed");
        const before = onServer("refs/heads/main");
        git(mine, "config", "remote.origin.push", "refs/heads/main:refs/for/main");
        const { state } = await open();
        expect(state.gitPush?.refs, "a review destination is no branch").toEqual([
            "refs/heads/main:refs/for/main",
        ]);
        expect(state.target).toMatchObject({ remote: "origin", remoteBranch: "main" });
        expect(onServer("refs/heads/main"), "main stays").toBe(before);
    });

    for (const value of ["path", "gone"] as const) {
        it(`refuses an upstream remote set to ${value === "path" ? "a repository path" : "a missing remote"} instead of pushing to origin`, async () => {
            commit(mine, "a.txt", "reviewed");
            const destination = value === "path" ? path.join(base, "fork.git") : value;
            if (value === "path") git(base, "init", "-q", "--bare", destination);
            git(mine, "config", "branch.main.remote", destination);
            await expect(
                openPushDialog({ gitOps, refresh: vi.fn(async () => undefined) }),
            ).rejects.toThrow(destination);
            expect(ui.panels, "no dialog opens").toEqual([]);
        });
    }

    it("pushes to the latest target typed, though an older target's check finishes last", async () => {
        const tip = commit(mine, "a.txt", "reviewed");
        const { panel } = await open();
        const proto = Object.getPrototypeOf(gitOps) as GitOps;
        const original = proto.readPushTarget;
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const spy = vi.spyOn(proto, "readPushTarget").mockImplementation(async function (
            this: GitOps,
            mapping,
            target,
        ) {
            if (target.remoteBranch === "early") await held;
            return original.call(this, mapping, target);
        });
        try {
            const early = panel.receive({
                type: "setTarget",
                remote: "origin",
                remoteBranch: "early",
            });
            await panel.receive({ type: "setTarget", remote: "origin", remoteBranch: "latest" });
            release();
            await early;
        } finally {
            spy.mockRestore();
        }
        const shown = lastState(panel);
        expect(shown.target?.remoteBranch, "the latest target stays shown").toBe("latest");
        await panel.receive({
            type: "push",
            revision: shown.revision,
            remote: "origin",
            remoteBranch: "latest",
            tags: "none",
            force: false,
        });
        expect(onServer("refs/heads/latest")).toBe(tip);
        expect(onServer("refs/heads/early"), "the older target is never pushed").toBe("");
    });

    it("keeps a reopened dialog's target when the previous session's check finishes last", async () => {
        git(mine, "branch", "topic");
        await open();
        const proto = Object.getPrototypeOf(gitOps) as GitOps;
        const original = proto.readPushTarget;
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const spy = vi.spyOn(proto, "readPushTarget").mockImplementation(async function (
            this: GitOps,
            mapping,
            target,
        ) {
            if (target.remoteBranch === "early") await held;
            return original.call(this, mapping, target);
        });
        const panel = ui.panels.at(-1)!;
        try {
            const early = panel.receive({
                type: "setTarget",
                remote: "origin",
                remoteBranch: "early",
            });
            await openPushDialog({
                gitOps,
                refresh: vi.fn(async () => undefined),
                branch: "topic",
            });
            await vi.waitFor(() => expect(lastState(panel).branch).toBe("topic"));
            release();
            await early;
        } finally {
            spy.mockRestore();
        }
        expect(lastState(panel).target?.remoteBranch, "the reopened target stays").toBe("topic");
    });

    for (const key of ["branch.main.pushRemote", "remote.pushDefault"]) {
        it(`refuses ${key}=. instead of pushing to origin, as git push stays local`, async () => {
            commit(mine, "a.txt", "reviewed");
            git(mine, "config", key, ".");
            await expect(
                openPushDialog({ gitOps, refresh: vi.fn(async () => undefined) }),
            ).rejects.toThrow("'.'");
            expect(ui.panels, "no dialog opens").toEqual([]);
        });
    }

    it("notes push refspecs with a negative refspec instead of pushing where it excludes", async () => {
        commit(mine, "a.txt", "reviewed");
        git(mine, "config", "remote.origin.push", "refs/heads/main:refs/heads/review");
        git(mine, "config", "--add", "remote.origin.push", "^refs/heads/review");
        const { state } = await open();
        expect(state.gitPush, "the dialog says what git push would do").toBeDefined();
        expect(state.target).toMatchObject({ remote: "origin", remoteBranch: "main" });
        expect(onServer("refs/heads/review"), "git push creates nothing").toBe("");
    });

    it("runs plain git push from the notice, where the preview said, not to the upstream", async () => {
        const fork = pushUrlRepository("fork");
        git(mine, "remote", "add", "fork", fork);
        git(mine, "config", "remote.pushDefault", "fork");
        git(mine, "config", "remote.fork.push", "HEAD:refs/for/main");
        git(mine, "checkout", "-q", "-b", "topic", "--track", "origin/main");
        const before = onServer("refs/heads/main");
        const tip = commit(mine, "a.txt", "for review");
        const { panel, state } = await open({ branch: "topic" });
        expect(state.gitPush).toMatchObject({ canPushAsGit: true });
        await panel.receive({ type: "pushAsGit", revision: state.revision });
        expect(git(fork, "rev-parse", "refs/for/main"), "Git's push lands on the fork").toBe(tip);
        expect(onServer("refs/heads/main"), "the upstream stays").toBe(before);
    });

    it.each([
        ["another commit on the branch", () => commit(mine, "b.txt", "not reviewed")],
        [
            "a switch to another branch",
            () => {
                git(mine, "checkout", "-q", "-b", "private");
                commit(mine, "b.txt", "private");
            },
        ],
    ])("pushes nothing from the notice after %s, and lists again", async (_name, change) => {
        git(mine, "config", "remote.origin.push", "HEAD:refs/for/main");
        commit(mine, "a.txt", "reviewed");
        const { panel, state } = await open();
        expect(state.gitPush).toMatchObject({ canPushAsGit: true });
        change();
        await panel.receive({ type: "pushAsGit", revision: state.revision });
        expect(onServer("refs/for/main"), "nothing unreviewed goes up").toBe("");
        expect(ui.infos).toEqual([]);
        expect(panel.disposed).toBe(false);
    });

    it("refuses push.recurseSubmodules=only from the notice too", async () => {
        const { subServer, subTip } = addUnpublishedSubmoduleCommit();
        git(mine, "config", "push.recurseSubmodules", "only");
        git(mine, "config", "remote.origin.push", "HEAD:refs/for/main");
        const { panel, state } = await open();
        expect(state.gitPush).toMatchObject({ canPushAsGit: true });
        await panel.receive({ type: "pushAsGit", revision: state.revision });
        expect(ui.errors.join("\n")).toContain("push.recurseSubmodules is set to only");
        expect(git(subServer, "rev-parse", "main"), "no submodule commit is pushed").not.toBe(
            subTip,
        );
    });

    it.each([
        [
            "a branch made after the notice",
            () => {
                git(mine, "checkout", "-q", "-b", "private");
                commit(mine, "b.txt", "private");
                git(mine, "checkout", "-q", "main");
            },
        ],
        [
            "a commit on another listed branch",
            () => {
                git(mine, "checkout", "-q", "feature");
                commit(mine, "b.txt", "not reviewed");
                git(mine, "checkout", "-q", "main");
            },
        ],
    ])("pushes nothing from the notice after %s, and lists again", async (_name, change) => {
        git(mine, "branch", "feature");
        git(mine, "config", "remote.origin.push", "refs/heads/*:refs/heads/published/*");
        const { panel, state } = await open();
        expect(state.gitPush).toMatchObject({ canPushAsGit: true });
        change();
        await panel.receive({ type: "pushAsGit", revision: state.revision });
        expect(onServer("refs/heads/published/main"), "nothing goes up").toBe("");
        expect(onServer("refs/heads/published/private")).toBe("");
        expect(onServer("refs/heads/published/feature")).toBe("");
        expect(panel.disposed).toBe(false);
    });

    it("pushes nothing from the notice when the push remote changed after it", async () => {
        const elsewhere = pushUrlRepository("elsewhere");
        git(mine, "remote", "add", "elsewhere", elsewhere);
        git(mine, "config", "remote.origin.push", "HEAD:refs/for/main");
        git(mine, "config", "remote.elsewhere.push", "HEAD:refs/for/main");
        commit(mine, "a.txt", "reviewed");
        const { panel, state } = await open();
        expect(state.gitPush).toMatchObject({ canPushAsGit: true });
        git(mine, "config", "branch.main.pushRemote", "elsewhere");
        await panel.receive({ type: "pushAsGit", revision: state.revision });
        expect(git(elsewhere, "for-each-ref", "refs/for"), "nothing goes to another remote").toBe(
            "",
        );
        expect(panel.disposed).toBe(false);
    });

    it("pushes nothing from the notice when the push refspec changed after it", async () => {
        git(mine, "branch", "feature");
        git(mine, "config", "remote.origin.push", "refs/heads/*:refs/heads/published/*");
        const { panel, state } = await open();
        expect(state.gitPush).toMatchObject({ canPushAsGit: true });
        git(mine, "config", "remote.origin.push", "refs/heads/*:refs/heads/other/*");
        await panel.receive({ type: "pushAsGit", revision: state.revision });
        expect(onServer("refs/heads/other/main"), "nothing goes where the notice did not say").toBe(
            "",
        );
        expect(panel.disposed).toBe(false);
    });

    it("runs no Git push from a notice whose reload failed", async () => {
        git(mine, "branch", "other");
        git(mine, "config", "remote.origin.push", "refs/heads/*:refs/heads/out/*");
        commit(mine, "a.txt", "reviewed");
        const { panel, state } = await open();
        expect(state.gitPush).toMatchObject({ canPushAsGit: true });
        git(mine, "checkout", "-q", "-b", "private");
        commit(mine, "p.txt", "private");
        git(mine, "checkout", "-q", "main");
        commit(collaborator, "c.txt", "theirs");
        git(collaborator, "push", "-q", "origin", "HEAD:main");
        await panel.receive(pushMain(state.revision));
        expect(panel.messages.at(-1), "control: the reload failed").toMatchObject({
            type: "error",
            message: expect.stringContaining("Fetch it"),
        });
        await panel.receive({ type: "pushAsGit", revision: lastState(panel).revision });
        expect(onServer("refs/heads/out/private"), "nothing the notice never listed").toBe("");
        // The failed reload's own revision, which no notice ever showed.
        await panel.receive({ type: "pushAsGit", revision: lastState(panel).revision + 1 });
        expect(onServer("refs/heads/out/private"), "nor at the unshown revision").toBe("");
        expect(onServer("refs/heads/out/main")).toBe("");
    });

    it("runs no Git push from a notice an earlier revision showed", async () => {
        git(mine, "branch", "other");
        git(mine, "config", "remote.origin.push", "refs/heads/*:refs/heads/out/*");
        const { panel, state } = await open();
        expect(state.gitPush).toMatchObject({ canPushAsGit: true });
        await panel.receive({ type: "reload" });
        expect(lastState(panel).revision, "control: listed again").toBeGreaterThan(state.revision);
        await panel.receive({ type: "pushAsGit", revision: state.revision });
        expect(onServer("refs/heads/out/main")).toBe("");
        expect(panel.disposed).toBe(false);
    });

    it("offers no Git push when git push would force-update a branch", async () => {
        const older = git(mine, "rev-parse", "main");
        git(mine, "branch", "release", older);
        const newer = commit(mine, "a.txt", "on the server only");
        git(mine, "push", "-q", "origin", `${newer}:refs/heads/release`);
        git(mine, "config", "remote.origin.push", "+refs/heads/*:refs/heads/*");
        const { panel, state } = await open();
        expect(state.gitPush).toMatchObject({ forced: true, canPushAsGit: false });
        await panel.receive({ type: "pushAsGit", revision: state.revision });
        expect(onServer("refs/heads/release"), "the server keeps its history").toBe(newer);
    });

    it("offers no Git push for a branch that is not checked out, since Git's push sends HEAD", async () => {
        git(mine, "branch", "work");
        git(mine, "push", "-q", "-u", "origin", "work");
        git(mine, "config", "remote.origin.push", "HEAD");
        const before = onServer("refs/heads/main");
        const { panel, state } = await open({ branch: "work" });
        expect(state.gitPush).toMatchObject({ canPushAsGit: false });
        await panel.receive({ type: "pushAsGit", revision: state.revision });
        expect(onServer("refs/heads/main"), "main stays").toBe(before);
        expect(ui.infos).toEqual([]);
    });

    // A mirror push always forces, so it goes to a terminal like any forced update.
    it("notes a mirror remote and offers no Git push, since a mirror push forces", async () => {
        git(mine, "config", "remote.origin.mirror", "true");
        commit(mine, "a.txt", "reviewed");
        const { panel, state } = await open();
        expect(state.gitPush, "the dialog's own push cannot mirror").toMatchObject({
            forced: true,
            canPushAsGit: false,
        });
        await panel.receive({ type: "pushAsGit", revision: state.revision });
        expect(ui.infos).toEqual([]);
    });

    it("offers no Git push under a + push refspec, though the preview is a fast-forward", async () => {
        git(mine, "config", "remote.origin.push", "+refs/heads/main:refs/heads/main");
        git(mine, "config", "--add", "remote.origin.push", "HEAD:refs/heads/review");
        commit(mine, "a.txt", "reviewed");
        const before = onServer("refs/heads/main");
        const { panel, state } = await open();
        expect(state.gitPush).toMatchObject({ forced: true, canPushAsGit: false });
        await panel.receive({ type: "pushAsGit", revision: state.revision });
        expect(onServer("refs/heads/main"), "nothing may force over a peer").toBe(before);
    });

    it("pushes nothing from the notice when a + push refspec appears after it", async () => {
        git(mine, "config", "remote.origin.push", "refs/heads/main:refs/heads/main");
        git(mine, "config", "--add", "remote.origin.push", "HEAD:refs/heads/review");
        commit(mine, "a.txt", "reviewed");
        const { panel, state } = await open();
        expect(state.gitPush).toMatchObject({ canPushAsGit: true });
        git(mine, "config", "--unset-all", "remote.origin.push");
        git(mine, "config", "remote.origin.push", "+refs/heads/main:refs/heads/main");
        git(mine, "config", "--add", "remote.origin.push", "HEAD:refs/heads/review");
        await panel.receive({ type: "pushAsGit", revision: state.revision });
        expect(onServer("refs/heads/review"), "nothing goes up").toBe("");
        expect(panel.disposed).toBe(false);
    });

    it.each([
        ["undone", () => git(mine, "reset", "-q", "--soft", "HEAD~")],
        ["amended", () => git(mine, "commit", "-q", "--amend", "-m", "amended after the check")],
    ])(
        "reports no success when the listed commit is %s after the server check",
        async (_name, change) => {
            commit(mine, "a.txt", "reviewed");
            const { panel, state } = await open();
            const end = afterServerCheck(change);
            await panel.receive(pushMain(state.revision)).finally(end);
            expect([...ui.infos, ...ui.warnings], "no success is claimed").toEqual([]);
            expect(ui.errors.join("\n")).toContain("changed after its commits were listed");
            expect(panel.disposed, "the dialog lists again").toBe(false);
        },
    );

    it("runs Git's own push from the notice, as the toolbar did", async () => {
        const tip = commit(mine, "a.txt", "reviewed");
        git(mine, "config", "remote.origin.push", "HEAD:refs/heads/review");
        git(mine, "config", "--add", "remote.origin.push", "refs/heads/main:refs/heads/release");
        const { panel, state } = await open();
        expect(state.gitPush).toMatchObject({ canPushAsGit: true });
        await panel.receive({ type: "pushAsGit", revision: state.revision });
        expect(onServer("refs/heads/review")).toBe(tip);
        expect(onServer("refs/heads/release")).toBe(tip);
        expect(ui.infos).toContain("Pushed successfully.");
        expect(panel.disposed).toBe(true);
    });

    it("pushes the checked-out branch whose name ends in a no-break space, not its sibling", async () => {
        const name = "feat\u00a0";
        git(mine, "branch", "feat");
        git(mine, "checkout", "-q", "-b", name);
        const tip = commit(mine, "nbsp.txt", "no-break space branch");
        const { panel, state } = await open();
        expect(state.branch, "the exact checked-out branch").toBe(name);
        expect(state.commits.map((row) => row.hash)).toEqual([tip]);
        await panel.receive({ ...pushReviewed(state.revision), remoteBranch: name });
        expect(onServer(`refs/heads/${name}`)).toBe(tip);
        expect(onServer("refs/heads/feat"), "the sibling stays off the server").toBe("");
    });

    it("pushes nothing when the server branch moved after the dialog listed its commits, and lists again", async () => {
        const base0 = git(mine, "rev-parse", "HEAD");
        commit(mine, "a.txt", "published");
        git(mine, "push", "-q");
        commit(mine, "b.txt", "listed");
        const { panel, state } = await open();
        // The server branch goes back to an older commit; a push would now also send "published".
        git(collaborator, "push", "-q", "--force", "origin", `${base0}:refs/heads/main`);
        await panel.receive(pushReviewed(state.revision));
        expect(onServer("refs/heads/main"), "nothing is pushed").toBe(base0);
        const last = panel.messages.at(-1) as { type: string; error?: string };
        expect(last.type, "the dialog lists the commits again").toBe("state");
        expect(last.error).toContain("is not where the commits were listed from");
        expect(
            lastState(panel).commits.map((row) => row.subject),
            "listed against the server's own tip",
        ).toEqual(["listed", "published"]);
    });

    it("pushes nothing to a branch the dialog took for new that the server already has", async () => {
        git(collaborator, "push", "-q", "origin", "HEAD:refs/heads/feature");
        git(mine, "checkout", "-q", "-b", "feature");
        commit(mine, "f.txt", "feature work");
        const { panel, state } = await open();
        expect(state.target.isNew, "never fetched, so taken for new").toBe(true);
        const before = onServer("refs/heads/feature");
        await panel.receive({ ...pushReviewed(state.revision), remoteBranch: "feature" });
        expect(onServer("refs/heads/feature"), "nothing is pushed").toBe(before);
        const last = panel.messages.at(-1) as { type: string; error?: string };
        expect(last.error).toContain("is not where the commits were listed from");
    });

    it("pushes a new branch the server does not have, as both sides say none", async () => {
        git(mine, "checkout", "-q", "-b", "fresh");
        const tip = commit(mine, "f.txt", "fresh work");
        const { panel, state } = await open();
        await panel.receive({ ...pushReviewed(state.revision), remoteBranch: "fresh" });
        expect(ui.errors).toEqual([]);
        expect(onServer("refs/heads/fresh")).toBe(tip);
    });

    it("pushes nothing where Git would update a server ref named like the branch's full name", async () => {
        // Without refs/heads/fresh on the server, Git's push takes refs/heads/refs/heads/fresh.
        git(collaborator, "push", "-q", "origin", "HEAD:refs/heads/refs/heads/fresh");
        const lookalike = onServer("refs/heads/refs/heads/fresh");
        git(mine, "checkout", "-q", "-b", "fresh");
        commit(mine, "f.txt", "fresh work");
        const { panel, state } = await open();
        await panel.receive({ ...pushReviewed(state.revision), remoteBranch: "fresh" });
        expect(onServer("refs/heads/refs/heads/fresh"), "the look-alike stays").toBe(lookalike);
        expect(onServer("refs/heads/fresh"), "nothing is pushed").toBe("");
        expect(ui.errors.join("\n"), "the look-alike is named").toContain(
            "refs/heads/refs/heads/fresh",
        );
    });

    it("pushes nothing when the server check fails", async () => {
        commit(mine, "a.txt", "reviewed");
        const before = onServer("refs/heads/main");
        const { panel, state } = await open();
        // Only reading the server fails; Git's push itself would still work.
        git(mine, "config", "remote.origin.uploadpack", "false");
        await panel.receive(pushReviewed(state.revision));
        expect(onServer("refs/heads/main"), "nothing is pushed").toBe(before);
        expect(ui.errors.join("\n"), "the failure is shown").toContain("Push failed");
    });

    it("checks the server right before a force push and pins the lease to the oid it read", async () => {
        commit(mine, "a.txt", "published");
        git(mine, "push", "-q");
        const lease = git(mine, "rev-parse", "refs/remotes/origin/main");
        git(mine, "commit", "-q", "--amend", "-m", "rewritten");
        const calls: string[][] = [];
        const original = GitExecutor.prototype.runWithinMutationGate;
        const spy = vi
            .spyOn(GitExecutor.prototype, "runWithinMutationGate")
            .mockImplementation(function (this: GitExecutor, operation) {
                return original.call(this, (run) =>
                    operation(async (args, options) => {
                        calls.push(args);
                        return run(args, options);
                    }),
                );
            } as typeof original);
        try {
            ui.answer = "Force Push";
            const { panel, state } = await open({ force: true });
            await panel.receive(pushReviewed(state.revision, true));
        } finally {
            spy.mockRestore();
        }
        const check = calls.findIndex((args) => args[0] === "ls-remote");
        const push = calls.findIndex((args) => args[0] === "push");
        expect(check, "the server is read in the push's lock turn").toBeGreaterThanOrEqual(0);
        expect(check, "before the push").toBeLessThan(push);
        expect(calls[check]).toContain("refs/heads/main");
        expect(calls[push]).toContain(`--force-with-lease=refs/heads/main:${lease}`);
        expect(onServer("refs/heads/main")).toBe(git(mine, "rev-parse", "HEAD"));
    });

    it("sets no upstream when the push fails, though the server already had the commit", async () => {
        git(mine, "checkout", "-q", "-b", "topic");
        commit(mine, "t.txt", "published");
        git(mine, "push", "-q", "origin", "topic");
        git(mine, "fetch", "-q");
        const { panel, state } = await open();
        expect(state.setUpstream).toBe(true);
        // Reading the server works; the push itself fails.
        git(mine, "config", "remote.origin.receivepack", "false");
        await panel.receive({ ...pushReviewed(state.revision), remoteBranch: "topic" });
        expect(ui.errors.join("\n")).toContain("Push failed");
        expect(
            git(mine, "config", "--list"),
            "a failed push sets no upstream, as git push -u does not",
        ).not.toContain("branch.topic.merge=");
    });

    // Win32 resolves both folder names to the same directory.
    it.skipIf(!FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS)(
        "pushes from the repository it was asked for, though a sibling's path differs only by a trailing space",
        async () => {
            const repos = ["proj", "proj "].map((name) => {
                const server = path.join(base, `${name}.git`);
                const work = path.join(base, name);
                git(base, "init", "-q", "--bare", "-b", "main", server);
                git(base, "clone", "-q", server, work);
                commit(work, "base.txt", "base");
                git(work, "push", "-q", "origin", "HEAD:main");
                return { server, work, tip: commit(work, "own.txt", `${name} work`) };
            });
            const [sibling, asked] = repos;
            const askedOps = new GitOps(new GitExecutor(asked.work, undefined, gitEnv));
            await openPushDialog({ gitOps: askedOps, refresh: vi.fn(async () => undefined) });
            const panel = ui.panels.at(-1)!;
            await panel.receive({ type: "ready" });
            const state = lastState(panel);
            expect(
                state.commits.map((row) => row.hash),
                "the asked repository's commit",
            ).toEqual([asked.tip]);
            await panel.receive(pushReviewed(state.revision));
            expect(git(asked.server, "rev-parse", "main")).toBe(asked.tip);
            expect(git(sibling.server, "rev-parse", "main"), "the sibling's server stays").not.toBe(
                sibling.tip,
            );
        },
    );

    it("sets the upstream of a branch the server already has, with nothing to send", async () => {
        git(mine, "branch", "--unset-upstream");
        const { panel, state } = await open();
        expect(state.commits, "nothing to send").toEqual([]);
        expect(state.setUpstream).toBe(true);
        await panel.receive(pushReviewed(state.revision));
        expect(ui.errors).toEqual([]);
        expect(git(mine, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe("origin/main");
    });

    it("refuses to publish a tag whose submodule commit the server lacks under on-demand", async () => {
        // A release tag points at a superproject commit whose submodule commit is on no branch.
        const { tip } = addUnpublishedSubmoduleCommit();
        const sub = path.join(mine, "sub");
        git(sub, "checkout", "-q", "-b", "side");
        commit(sub, "release.txt", "release-only submodule work");
        git(mine, "add", "sub");
        git(mine, "commit", "-qm", "release");
        git(mine, "tag", "-a", "-m", "release", "v1");
        git(mine, "reset", "-q", "--hard", tip);
        git(sub, "checkout", "-q", "main");
        git(mine, "config", "push.recurseSubmodules", "on-demand");
        const { panel, state } = await open();
        await panel.receive({ ...pushReviewed(state.revision), tags: "all" });
        expect(ui.errors.at(-1), "the push is refused").toContain("not be found on any remote");
        expect(onServer("refs/tags/v1"), "the tag is not pushed").toBe("");
    });

    it("lists a commit that only another remote has, though origin/HEAD points at that remote", async () => {
        git(mine, "checkout", "-q", "-b", "feature");
        commit(mine, "f.txt", "fork-only work");
        const fork = path.join(base, "fork.git");
        git(base, "init", "-q", "--bare", "-b", "main", fork);
        git(mine, "remote", "add", "fork", fork);
        git(mine, "push", "-q", "fork", "feature:main");
        git(mine, "fetch", "-q", "fork");
        git(mine, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/fork/main");
        const { state } = await open();
        expect(state.target).toMatchObject({
            remote: "origin",
            remoteBranch: "feature",
            isNew: true,
        });
        expect(
            state.commits.map((row) => row.subject),
            "origin lacks the commit, whatever its HEAD alias points at",
        ).toEqual(["fork-only work"]);
    });

    it("pushes nothing when a changed fetch mapping makes the reviewed target's tracking ref symbolic", async () => {
        commit(mine, "a.txt", "reviewed");
        git(mine, "remote", "set-head", "origin", "main");
        const tracked = git(mine, "rev-parse", "refs/remotes/origin/main");
        const { panel } = await open();
        await panel.receive({ type: "setTarget", remote: "origin", remoteBranch: "team/HEAD" });
        const state = lastState(panel);
        expect(state.target.remoteBranch, "control: the target was reviewed").toBe("team/HEAD");
        git(mine, "config", "--unset-all", "remote.origin.fetch");
        git(
            mine,
            "config",
            "--add",
            "remote.origin.fetch",
            "+refs/heads/team/*:refs/remotes/origin/*",
        );
        await panel.receive({ ...pushReviewed(state.revision), remoteBranch: "team/HEAD" });
        expect(onServer("refs/heads/team/HEAD"), "nothing may be pushed").toBe("");
        expect(git(mine, "rev-parse", "refs/remotes/origin/main"), "origin/main stays").toBe(
            tracked,
        );
    });

    it("refuses an upstream on a remote IntelliGit cannot pass to Git instead of picking another", async () => {
        commit(mine, "a.txt", "reviewed");
        git(mine, "remote", "add", "my@fork", path.join(base, "elsewhere.git"));
        git(mine, "config", "branch.main.remote", "my@fork");
        await expect(
            openPushDialog({ gitOps, refresh: vi.fn(async () => undefined) }),
            "the dialog never points at origin instead",
        ).rejects.toThrow("my@fork");
        expect(ui.panels, "no dialog opens").toEqual([]);
    });

    it("refuses HEAD as the server branch also when it is the default target", async () => {
        commit(mine, "a.txt", "reviewed");
        try {
            git(mine, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
        } catch {
            // The fixture clone may have no origin/HEAD.
        }
        git(mine, "config", "branch.main.merge", "refs/heads/HEAD");
        await openPushDialog({ gitOps, refresh: vi.fn(async () => undefined) });
        const panel = ui.panels.at(-1)!;
        await panel.receive({ type: "ready" });
        expect(panel.messages.at(-1)).toEqual({
            type: "error",
            message: "Invalid branch name 'HEAD'.",
        });
        expect(onServer("refs/heads/HEAD")).toBe("");
    });

    it("refuses an unpublished submodule commit under push.recurseSubmodules=check, as git push does", async () => {
        const { subServer, subTip } = addUnpublishedSubmoduleCommit();
        const before = onServer("refs/heads/main");
        git(mine, "config", "push.recurseSubmodules", "check");
        const { panel, state } = await open();
        await panel.receive(pushReviewed(state.revision));
        expect(ui.errors.at(-1), "the push is refused").toContain("not be found on any remote");
        expect(onServer("refs/heads/main"), "nothing is pushed").toBe(before);
        expect(git(subServer, "rev-parse", "main"), "the submodule stays").not.toBe(subTip);
    });

    it("promises no new upstream for a branch that tracks a local branch", async () => {
        git(mine, "branch", "parent");
        git(mine, "checkout", "-q", "--track", "-b", "feature", "parent");
        commit(mine, "feature.txt", "feature work");
        const { state } = await open();
        expect(state.setUpstream).toBe(false);
    });

    /** Sets up a rejected push of `main`: the server gained a commit, and `main` one of its own. */
    function divergeFromServer(): void {
        git(collaborator, "pull", "-q");
        commit(collaborator, "theirs.txt", "collaborator work");
        git(collaborator, "push", "-q");
        git(mine, "fetch", "-q");
        commit(mine, "mine.txt", "my work");
    }

    it("names the tags the server took when it refused the branch", async () => {
        divergeFromServer();
        git(mine, "tag", "v1.2");
        git(mine, "tag", "v1.3");
        const { panel, state } = await open();
        await panel.receive({ ...pushMain(state.revision), tags: "all" });
        expect(onServer("refs/tags/v1.2"), "control: the server took the tag").toBe(
            git(mine, "rev-parse", "v1.2"),
        );
        expect(ui.errors, "the published tags are named").toContain(
            "The server refused main. Tags published: v1.2, v1.3.",
        );
    });

    it("names the tag the server refused when the branch landed", async () => {
        // A tag the server already has is not published again.
        git(mine, "tag", "v0");
        git(mine, "push", "-q", "origin", "refs/tags/v0");
        const tip = commit(mine, "a.txt", "reviewed");
        git(mine, "tag", "v1", tip);
        git(mine, "tag", "v2", tip);
        // The server already has another v1.
        git(collaborator, "tag", "v1");
        git(collaborator, "push", "-q", "origin", "refs/tags/v1");
        const { panel, state } = await open();
        await panel.receive({ ...pushMain(state.revision), tags: "all" });
        expect(onServer("refs/heads/main"), "control: the branch landed").toBe(tip);
        expect(ui.warnings, "the refused tag is named").toContain(
            "Pushed main. Tags published: v2. Tags refused: v1.",
        );
        expect(panel.disposed, "a landed branch closes the dialog").toBe(true);
    });

    it("names the tags a push published when everything lands", async () => {
        const tip = commit(mine, "a.txt", "reviewed");
        git(mine, "tag", "v1", tip);
        const { panel, state } = await open();
        await panel.receive({ ...pushMain(state.revision), tags: "all" });
        expect(onServer("refs/tags/v1")).toBe(tip);
        expect(ui.infos).toEqual(["Pushed main. Tags published: v1."]);
        expect([...ui.errors, ...ui.warnings]).toEqual([]);
    });

    it("keeps the plain message when no tag moves", async () => {
        commit(mine, "a.txt", "reviewed");
        const { panel, state } = await open();
        await panel.receive({ ...pushMain(state.revision), tags: "all" });
        expect(ui.infos).toEqual(["Pushed main"]);
    });

    /** A bare copy of origin, for a push URL that differs from the fetch URL. */
    function pushUrlRepository(name: string): string {
        git(base, "clone", "-q", "--bare", origin, `${name}.git`);
        return path.join(base, `${name}.git`);
    }

    const pushTopic = (revision: number) => ({ ...pushMain(revision), remoteBranch: "topic" });

    it("reports success when another client pushed the same commit after the check", async () => {
        const reviewed = commit(mine, "a.txt", "reviewed");
        const { panel, state } = await open();
        const end = afterServerCheck(() =>
            git(mine, "push", "-q", origin, `${reviewed}:refs/heads/main`),
        );
        await panel.receive(pushMain(state.revision)).finally(end);
        expect(ui.errors, "an up-to-date push of the listed commit is no failure").toEqual([]);
        expect(ui.infos.join("\n")).toContain("Pushed main");
        expect(onServer("refs/heads/main")).toBe(reviewed);
    });

    it("reports success when two push URLs name the same repository", async () => {
        const reviewed = commit(mine, "a.txt", "reviewed");
        git(mine, "remote", "set-url", "--push", "origin", origin);
        git(mine, "remote", "set-url", "--add", "--push", "origin", origin);
        const { panel, state } = await open();
        await panel.receive(pushMain(state.revision));
        expect(ui.errors, "the second URL is up to date with the first").toEqual([]);
        expect(ui.infos.join("\n")).toContain("Pushed main");
        expect(onServer("refs/heads/main")).toBe(reviewed);
    });

    it("reports no success for a new server branch when the listed commit is undone after the check", async () => {
        commit(mine, "a.txt", "reviewed");
        const { panel } = await open();
        await panel.receive({ type: "setTarget", remote: "origin", remoteBranch: "topic" });
        const listed = lastState(panel);
        expect(listed.target, "control: a new server branch").toMatchObject({
            remoteBranch: "topic",
        });
        const end = afterServerCheck(() => git(mine, "reset", "-q", "--soft", "HEAD~"));
        await panel.receive(pushTopic(listed.revision)).finally(end);
        expect([...ui.infos, ...ui.warnings], "no success is claimed").toEqual([]);
        expect(ui.errors.join("\n")).toContain("changed after its commits were listed");
    });

    it("checks the push URL, so a fetch repository that moved does not stop the push", async () => {
        const pushed = pushUrlRepository("pushed");
        git(mine, "remote", "set-url", "--push", "origin", pushed);
        commit(collaborator, "theirs.txt", "only on the fetch repository");
        git(collaborator, "push", "-q");
        const tip = commit(mine, "a.txt", "reviewed");
        const { panel, state } = await open();
        await panel.receive(pushMain(state.revision));
        expect(git(pushed, "rev-parse", "main"), "the push URL has the commit").toBe(tip);
        expect(ui.errors).toEqual([]);
    });

    it("lists against the push URL's branch when the dialog took it for new, and pushes on the next click", async () => {
        const pushed = pushUrlRepository("pushed");
        const base = git(mine, "rev-parse", "main");
        git(pushed, "branch", "topic", "main");
        git(mine, "remote", "set-url", "--push", "origin", pushed);
        git(mine, "checkout", "-q", "-b", "topic");
        const tip = commit(mine, "t.txt", "topic work");
        const { panel, state } = await open({ branch: "topic" });
        expect(state.target).toMatchObject({ remoteBranch: "topic", isNew: true });
        await panel.receive(pushTopic(state.revision));
        expect(git(pushed, "rev-parse", "topic"), "nothing is pushed on the first click").toBe(
            base,
        );
        const listed = lastState(panel);
        expect(listed.target.isNew, "listed against the server's branch").toBe(false);
        expect(listed.commits.map((row) => row.subject)).toEqual(["topic work"]);
        await panel.receive(pushTopic(listed.revision));
        expect(git(pushed, "rev-parse", "topic")).toBe(tip);
    });

    it("pushes nothing when one of several push URLs has the branch elsewhere", async () => {
        const first = pushUrlRepository("first");
        const second = pushUrlRepository("second");
        const before = git(first, "rev-parse", "main");
        commit(collaborator, "theirs.txt", "only on the second push URL");
        git(collaborator, "push", "-q", second, "HEAD:refs/heads/main");
        git(mine, "remote", "set-url", "--push", "origin", first);
        git(mine, "remote", "set-url", "--add", "--push", "origin", second);
        commit(mine, "a.txt", "reviewed");
        const { panel, state } = await open();
        await panel.receive(pushMain(state.revision));
        expect(git(first, "rev-parse", "main"), "the first push URL is not pushed").toBe(before);
    });

    it("checks every URL of a remote with several, though it has no separate push URL", async () => {
        const second = pushUrlRepository("second");
        commit(collaborator, "theirs.txt", "only on the second URL");
        git(collaborator, "push", "-q", second, "HEAD:refs/heads/main");
        git(mine, "remote", "set-url", "--add", "origin", second);
        const before = onServer("refs/heads/main");
        commit(mine, "a.txt", "reviewed");
        const { panel, state } = await open();
        await panel.receive(pushMain(state.revision));
        expect(onServer("refs/heads/main"), "the first URL is not pushed").toBe(before);
    });

    it("names each push URL when one took the branch and another refused it", async () => {
        const first = pushUrlRepository("first");
        const second = pushUrlRepository("second");
        writeFileSync(path.join(second, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", {
            mode: 0o755,
        });
        git(mine, "remote", "set-url", "--push", "origin", first);
        git(mine, "remote", "set-url", "--add", "--push", "origin", second);
        commit(mine, "a.txt", "reviewed");
        const { panel, state } = await open();
        await panel.receive(pushMain(state.revision));
        expect(ui.errors).toContain(`${first}: Pushed main.\n${second}: The server refused main.`);
    });

    it("reports a failure, not success, when one push URL gave no report", async () => {
        const first = pushUrlRepository("first");
        const second = pushUrlRepository("second");
        git(mine, "remote", "set-url", "--push", "origin", first);
        git(mine, "remote", "set-url", "--add", "--push", "origin", second);
        writeFileSync(
            path.join(mine, ".git", "hooks", "pre-push"),
            '#!/bin/sh\ncase "$2" in *second*) exit 1;; esac\n',
            { mode: 0o755 },
        );
        const tip = commit(mine, "a.txt", "reviewed");
        git(mine, "tag", "v1", tip);
        const { panel, state } = await open();
        await panel.receive({ ...pushMain(state.revision), tags: "all" });
        expect(git(first, "rev-parse", "main"), "control: the first URL took it").toBe(tip);
        expect([...ui.infos, ...ui.warnings], "no success is claimed").toEqual([]);
        expect(panel.disposed).toBe(false);
    });

    it("offers no Rebase and Push when the push URL is not where the branch fetches", async () => {
        const pushed = pushUrlRepository("pushed");
        git(mine, "checkout", "-q", "-b", "side");
        const theirs = commit(mine, "theirs.txt", "only on the push URL");
        git(mine, "push", "-q", pushed, "side:refs/heads/main");
        git(mine, "checkout", "-q", "main");
        git(mine, "branch", "-D", "-q", "side");
        git(mine, "remote", "set-url", "--push", "origin", pushed);
        commit(mine, "a.txt", "mine");
        const { panel, state } = await open();
        await panel.receive(pushMain(state.revision));
        // Listed against the push URL's tip now; the next push is a rejected fast-forward.
        await panel.receive(pushMain(lastState(panel).revision));
        expect(git(pushed, "rev-parse", "main"), "control: nothing pushed").toBe(theirs);
        expect(ui.errors.join("\n"), "control: the push was rejected").toContain("Push failed");
        expect(ui.questions.filter((question) => question.includes("Rebase"))).toEqual([]);
    });

    it("pushes nothing when a push URL cannot be read", async () => {
        const first = pushUrlRepository("first");
        const before = git(first, "rev-parse", "main");
        git(mine, "remote", "set-url", "--push", "origin", first);
        git(mine, "remote", "set-url", "--add", "--push", "origin", path.join(base, "none.git"));
        commit(mine, "a.txt", "reviewed");
        const { panel, state } = await open();
        await panel.receive(pushMain(state.revision));
        expect(git(first, "rev-parse", "main"), "the readable push URL is not pushed").toBe(before);
    });

    it("lets a single-branch clone push to a branch the server has, once it is listed against it", async () => {
        git(mine, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
        git(collaborator, "push", "-q", "origin", "main:refs/heads/topic");
        git(mine, "checkout", "-q", "-b", "topic");
        const tip = commit(mine, "t.txt", "topic work");
        const { panel, state } = await open({ branch: "topic" });
        await panel.receive(pushTopic(state.revision));
        const listed = lastState(panel);
        expect(listed.target.isNew, "listed against the server's branch").toBe(false);
        await panel.receive(pushTopic(listed.revision));
        expect(onServer("refs/heads/topic")).toBe(tip);
    });

    it("forgets the server's tip on Retry, so a branch deleted since can be pushed", async () => {
        git(mine, "checkout", "-q", "-b", "topic");
        commit(mine, "t.txt", "topic work");
        git(mine, "push", "-q", "-u", "origin", "topic");
        git(collaborator, "fetch", "-q");
        git(collaborator, "checkout", "-q", "topic");
        commit(collaborator, "c.txt", "a commit this repository never fetches");
        git(collaborator, "push", "-q");
        const tip = commit(mine, "t2.txt", "more topic work");
        const { panel, state } = await open({ branch: "topic" });
        await panel.receive(pushTopic(state.revision));
        git(collaborator, "push", "-q", "origin", "--delete", "topic");
        git(mine, "fetch", "-q", "--prune");
        await panel.receive({ type: "reload" });
        await panel.receive(pushTopic(lastState(panel).revision));
        expect(onServer("refs/heads/topic"), "the branch is created again").toBe(tip);
    });

    it("creates a branch the server deleted though its remote-tracking ref stayed", async () => {
        git(mine, "checkout", "-q", "-b", "topic");
        commit(mine, "t.txt", "topic work");
        git(mine, "push", "-q", "origin", "topic");
        git(collaborator, "push", "-q", "origin", "--delete", "topic");
        git(mine, "fetch", "-q");
        const tip = commit(mine, "t2.txt", "more topic work");
        const { panel, state } = await open({ branch: "topic" });
        await panel.receive(pushTopic(state.revision));
        const listed = lastState(panel);
        expect(listed.target.isNew, "listed as new, as the server has no such branch").toBe(true);
        await panel.receive(pushTopic(listed.revision));
        expect(onServer("refs/heads/topic")).toBe(tip);
    });

    it("says which push URL took or refused each tag when they differ", async () => {
        const first = pushUrlRepository("first");
        const second = pushUrlRepository("second");
        git(collaborator, "tag", "v1");
        git(collaborator, "push", "-q", second, "refs/tags/v1");
        git(mine, "remote", "set-url", "--push", "origin", first);
        git(mine, "remote", "set-url", "--add", "--push", "origin", second);
        const tip = commit(mine, "a.txt", "reviewed");
        git(mine, "tag", "v1", tip);
        const { panel, state } = await open();
        await panel.receive({ ...pushMain(state.revision), tags: "all" });
        expect(git(first, "rev-parse", "v1"), "control: the first push URL took the tag").toBe(tip);
        expect(ui.warnings).toEqual([
            `${first}: Pushed main. Tags published: v1.\n${second}: Pushed main. Tags refused: v1.`,
        ]);
    });

    it("names no destination for a hook line that starts like Git's", async () => {
        const tip = commit(mine, "a.txt", "reviewed");
        git(mine, "tag", "v1", tip);
        writeFileSync(
            path.join(mine, ".git", "hooks", "pre-push"),
            "#!/bin/sh\necho 'To run checks again, use npm test'\n",
            { mode: 0o755 },
        );
        const { panel, state } = await open();
        await panel.receive({ ...pushMain(state.revision), tags: "all" });
        expect(ui.infos).toEqual(["Pushed main. Tags published: v1."]);
    });

    it("keeps a hook's output and Git's raw stdout out of a failed push's message", async () => {
        commit(mine, "a.txt", "reviewed");
        writeFileSync(
            path.join(mine, ".git", "hooks", "pre-push"),
            "#!/bin/sh\ngit push --no-verify --dry-run --porcelain origin HEAD:refs/heads/hook-only\necho hook-noise\nexit 1\n",
            { mode: 0o755 },
        );
        const { panel, state } = await open();
        await panel.receive(pushMain(state.revision));
        const shown = ui.errors.join("\n");
        expect(shown, "control: the push failed").toContain("Push failed");
        expect(shown).not.toContain("hook-noise");
        expect(shown).not.toContain("refs/heads/hook-only");
    });

    it("attaches Git's stdout to a failed push's error without listing it", async () => {
        divergeFromServer();
        const error = await pushAsReviewed({
            branch: "main",
            expectedOid: git(mine, "rev-parse", "main"),
            remote: "origin",
            remoteBranch: "main",
            setUpstream: false,
            tags: "none",
        } as PushToTargetRequest).catch((caught: unknown) => caught);
        expect(error, "control: the push failed").toBeInstanceOf(Error);
        const cause = (error as Error).cause ?? error;
        expect(Object.keys(cause as object)).not.toContain("stdout");
        expect(JSON.stringify(cause)).not.toContain("stdout");
    });

    it("defaults the tag option to push.followTags", async () => {
        git(mine, "config", "push.followTags", "true");
        const { state } = await open();
        expect(state.followTags).toBe(true);
    });

    const pushMain = (revision: number) => ({
        type: "push",
        revision,
        remote: "origin",
        remoteBranch: "main",
        tags: "none",
        force: false,
    });

    it("rebases before a checkout that asks for the lock while it reads the branch", async () => {
        divergeFromServer();
        git(mine, "branch", "other");
        const otherTip = git(mine, "rev-parse", "other");
        // The repository lock other IntelliGit work shares (#548).
        const gate = new RepositoryMutationGate(
            new RepositoryMutationCoordinator(),
            new RepositoryLock(),
        );
        const gatedOps = new GitOps(new GitExecutor(mine, gate, gitEnv));
        const original = GitExecutor.prototype.runWithinMutationGate;
        let checkout: Promise<unknown> | undefined;
        const spy = vi
            .spyOn(GitExecutor.prototype, "runWithinMutationGate")
            .mockImplementation(function (this: GitExecutor, operation) {
                return original.call(this, (run) =>
                    operation(async (args, options) => {
                        // While Rebase and Push reads the branch, a checkout asks for the lock.
                        if (args[0] === "branch" && args[1] === "--show-current") {
                            checkout ??= original.call(this, (next) =>
                                next(["checkout", "-q", "other"]),
                            );
                        }
                        return run(args, options);
                    }),
                );
            } as typeof original);
        try {
            await openPushDialog({ gitOps: gatedOps, refresh: vi.fn(async () => undefined) });
            const panel = ui.panels.at(-1)!;
            await panel.receive({ type: "ready" });
            ui.answer = "Rebase and Push";
            await panel.receive(pushMain(lastState(panel).revision));
            await checkout;
        } finally {
            spy.mockRestore();
        }
        expect(checkout, "control: the checkout asked for the lock").toBeDefined();
        expect(git(mine, "rev-parse", "other"), "the checkout's branch must not be rebased").toBe(
            otherTip,
        );
        expect(git(mine, "rev-parse", "main^"), "the rebase must run before the checkout").toBe(
            onServer("refs/heads/main"),
        );
        expect(git(mine, "branch", "--show-current"), "then the checkout runs").toBe("other");
    });

    it("leaves no rejection unhandled when a failed rebase's toast fails", async () => {
        divergeFromServer();
        const { panel, state } = await open();
        ui.answer = "Rebase and Push";
        // The server cannot be read while the question stands open, so the rebase's pull fails.
        ui.onQuestion = () => git(mine, "config", "remote.origin.uploadpack", "false");
        ui.failErrors = true;
        const unhandled = await unhandledRejectionsDuring(() =>
            panel.receive(pushMain(state.revision)),
        );
        expect(ui.errors, "control: the failure was reported").toEqual([
            expect.stringContaining("Rebase failed"),
        ]);
        expect(unhandled, "no rejection may be left unhandled").toEqual([]);
    });

    it("leaves no rejection unhandled when a failed push's toast fails", async () => {
        commit(mine, "a.txt", "reviewed");
        writeFileSync(path.join(mine, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 1\n", {
            mode: 0o755,
        });
        const { panel, state } = await open();
        ui.failErrors = true;
        const unhandled = await unhandledRejectionsDuring(() =>
            panel.receive(pushMain(state.revision)),
        );
        expect(ui.errors, "control: the failure was reported").toEqual([
            expect.stringContaining("Push failed"),
        ]);
        expect(unhandled, "no rejection may be left unhandled").toEqual([]);
    });

    it("pushes no commit made while Rebase and Push pulls", async () => {
        git(collaborator, "pull", "-q");
        const theirs = commit(collaborator, "theirs.txt", "collaborator work");
        git(collaborator, "push", "-q");
        git(mine, "fetch", "-q");
        commit(mine, "mine.txt", "my work");
        const { panel, state } = await open();
        // Another Git client commits while the pull fetches: the remote's upload-pack runs it.
        const uploadPack = path.join(base, "upload-pack.sh");
        // Git for Windows also runs this command through sh.
        const shellPath = (file: string) =>
            `'${file.split(path.sep).join("/").replaceAll("'", "'\\''")}'`;
        writeFileSync(
            uploadPack,
            [
                "#!/bin/sh",
                "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE",
                `git -C ${shellPath(mine)} commit -q --allow-empty -m 'committed during the pull' || exit 1`,
                'exec git-upload-pack "$@"',
                "",
            ].join("\n"),
            { mode: 0o755 },
        );
        // The push's earlier ls-remote also uses upload-pack. Only intercept the pull.
        ui.onQuestion = () =>
            git(mine, "config", "remote.origin.uploadpack", `sh ${shellPath(uploadPack)}`);
        ui.answer = "Rebase and Push";
        await panel.receive({
            type: "push",
            revision: state.revision,
            remote: "origin",
            remoteBranch: "main",
            tags: "none",
            force: false,
        });
        expect(git(mine, "log", "-1", "--format=%s"), "control: the hook committed").toBe(
            "committed during the pull",
        );
        expect(onServer("refs/heads/main"), "the unreviewed commit must not be pushed").toBe(
            theirs,
        );
        expect(panel.disposed).toBe(false);
    });

    it("pushes no commit made while the Rebase and Push question stood open", async () => {
        git(collaborator, "pull", "-q");
        const theirs = commit(collaborator, "theirs.txt", "collaborator work");
        git(collaborator, "push", "-q");
        git(mine, "fetch", "-q");
        commit(mine, "mine.txt", "my work");
        const { panel, state } = await open();
        ui.answer = "Rebase and Push";
        let late = "";
        ui.onQuestion = () => {
            late = commit(mine, "late.txt", "committed meanwhile");
        };
        await panel.receive({
            type: "push",
            revision: state.revision,
            remote: "origin",
            remoteBranch: "main",
            tags: "none",
            force: false,
        });
        expect(onServer("refs/heads/main"), "the unreviewed commit must not be pushed").toBe(
            theirs,
        );
        expect(git(mine, "rev-parse", "main"), "the branch must not be rebased").toBe(late);
        expect(panel.disposed).toBe(false);
        expect(lastState(panel).commits.map((row) => row.subject)).toEqual([
            "committed meanwhile",
            "my work",
        ]);
    });
});
