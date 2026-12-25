import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitExecutor } from "../../../src/git/executor";
import { GitOps } from "../../../src/git/operations";
import type { CreateTrackingBranchResult } from "../../../src/git/checkoutAndUpdate";
import { removeScratchDirectoriesSync } from "../../helpers/scratchDirectories";

const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
};

/** Runs fixture-only Git commands without user configuration or a network remote. */
function git(root: string, ...args: string[]): string {
    return execFileSync("git", args, {
        cwd: root,
        env: gitEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
}

/** Commits one file in a fixture clone and returns the new commit. */
function commit(root: string, file: string, content: string, message: string): string {
    writeFileSync(path.join(root, file), content);
    git(root, "add", "--", file);
    git(root, "commit", "-m", message);
    return git(root, "rev-parse", "HEAD");
}

/** Pauses a rebase of two commits after the first one with clean files, as a terminal can meanwhile. */
function pauseRebase(root: string): void {
    git(root, "checkout", "-b", "topic");
    commit(root, "first.txt", "first\n", "first");
    commit(root, "second.txt", "second\n", "second");
    expect(() => git(root, "rebase", "--exec", "test -f ../go-on", "main")).toThrow();
    expect(git(root, "status", "--porcelain")).toBe("");
}

/** Lets the paused rebase run to its end and returns the subjects the rebased branch has now. */
function finishRebase(root: string): string[] {
    writeFileSync(path.join(root, "..", "go-on"), "");
    git(root, "-c", "core.editor=true", "rebase", "--continue");
    return git(root, "log", "--format=%s", "main..topic").split("\n");
}

describe("Checkout and Update's gated fast-forward and checkout using real Git", () => {
    let parent: string;
    let origin: string;
    let author: string;
    let local: string;
    let ops: GitOps;
    let oldTip: string;

    beforeEach(() => {
        parent = mkdtempSync(path.join(tmpdir(), "intelligit-checkout-update-"));
        origin = path.join(parent, "origin.git");
        author = path.join(parent, "author");
        local = path.join(parent, "local");
        git(parent, "init", "--bare", "--initial-branch=main", origin);
        git(parent, "clone", origin, author);
        for (const root of [author]) {
            git(root, "config", "user.name", "Fixture");
            git(root, "config", "user.email", "fixture@example.test");
        }
        commit(author, "base.txt", "base\n", "base");
        git(author, "push", "-u", "origin", "main");
        git(author, "checkout", "-b", "feature");
        oldTip = commit(author, "feature.txt", "old feature\n", "feature");
        git(author, "push", "-u", "origin", "feature");
        git(parent, "clone", origin, local);
        git(local, "config", "user.name", "Fixture");
        git(local, "config", "user.email", "fixture@example.test");
        git(local, "branch", "--track", "feature", "origin/feature");
        ops = new GitOps(new GitExecutor(local, undefined, gitEnv));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        removeScratchDirectoriesSync(parent);
    });

    /** Pushes a new commit to the remote feature branch and fetches it the way the command does. */
    async function advanceRemote(content = "new feature\n"): Promise<string> {
        const tip = commit(author, "feature.txt", content, "remote update");
        git(author, "push", "origin", "feature");
        const fetched = await ops.fetchRemoteBranch("origin", "feature");
        expect(fetched).toBe(tip);
        return fetched;
    }

    /** Counts HEAD reflog entries so a second checkout cannot hide behind the same final state. */
    function headMoves(): number {
        return git(local, "reflog", "--format=%H", "HEAD").split("\n").length;
    }

    it("fast-forwards a branch that is behind, then checks it out with one HEAD move", async () => {
        const fetched = await advanceRemote();
        const before = headMoves();
        expect(await ops.fastForwardAndCheckout("feature", fetched)).toEqual({
            kind: "checked-out",
            relation: "fast-forward",
        });
        expect(git(local, "branch", "--show-current")).toBe("feature");
        expect(git(local, "rev-parse", "HEAD")).toBe(fetched);
        expect(readFileSync(path.join(local, "feature.txt"), "utf8")).toBe("new feature\n");
        expect(headMoves() - before, "the working tree must be switched exactly once").toBe(1);
        expect(git(local, "reflog", "-1", "--format=%gs", "refs/heads/feature")).toMatch(
            /: fast-forward$/,
        );
    });

    it("only checks out a branch that is already up to date", async () => {
        const fetched = await ops.fetchRemoteBranch("origin", "feature");
        expect(fetched).toBe(oldTip);
        expect(await ops.fastForwardAndCheckout("feature", fetched)).toEqual({
            kind: "checked-out",
            relation: "equal",
        });
        expect(git(local, "rev-parse", "HEAD")).toBe(oldTip);
    });

    it("leaves a branch that is ahead unchanged", async () => {
        git(local, "checkout", "feature");
        const ahead = commit(local, "local.txt", "local\n", "local only");
        git(local, "checkout", "main");
        const fetched = await ops.fetchRemoteBranch("origin", "feature");
        expect(await ops.fastForwardAndCheckout("feature", fetched)).toEqual({
            kind: "checked-out",
            relation: "ahead",
        });
        expect(git(local, "rev-parse", "HEAD")).toBe(ahead);
    });

    it("checks out a diverged branch unchanged and leaves integration to Pull", async () => {
        git(local, "checkout", "feature");
        const localTip = commit(local, "local.txt", "local\n", "local only");
        git(local, "checkout", "main");
        const fetched = await advanceRemote();
        expect(await ops.fastForwardAndCheckout("feature", fetched)).toEqual({
            kind: "diverged",
        });
        expect(git(local, "branch", "--show-current")).toBe("feature");
        expect(git(local, "rev-parse", "HEAD")).toBe(localTip);
        expect(git(local, "rev-parse", "refs/remotes/origin/feature")).toBe(fetched);
    });

    it.each(["another worktree", "this worktree"])(
        "refuses a branch checked out in %s without moving it",
        async (where) => {
            if (where === "another worktree") {
                git(local, "worktree", "add", path.join(parent, "linked"), "feature");
            } else {
                git(local, "checkout", "feature");
            }
            const fetched = await advanceRemote();
            expect(await ops.fastForwardAndCheckout("feature", fetched)).toEqual({
                kind: "refused",
                reason: "checked-out",
            });
            expect(git(local, "rev-parse", "refs/heads/feature")).toBe(oldTip);
        },
    );

    it("refuses a symbolic branch instead of moving the checked-out branch it points to", async () => {
        git(local, "checkout", "feature");
        git(local, "symbolic-ref", "refs/heads/alias", "refs/heads/feature");
        const fetched = await advanceRemote();
        expect(await ops.fastForwardAndCheckout("alias", fetched)).toEqual({
            kind: "refused",
            reason: "symbolic",
        });
        expect(git(local, "rev-parse", "refs/heads/feature")).toBe(oldTip);
        expect(git(local, "branch", "--show-current")).toBe("feature");
    });

    it("treats a branch that exists only as a folder of other branches as missing", async () => {
        git(local, "branch", "release/1.2", "main");
        const fetched = await advanceRemote();
        expect(await ops.fastForwardAndCheckout("release", fetched)).toEqual({
            kind: "refused",
            reason: "missing",
        });
        expect(git(local, "branch", "--show-current")).toBe("main");
    });

    it("keeps the fast-forward but reports a checkout that local changes block", async () => {
        const fetched = await advanceRemote();
        writeFileSync(path.join(local, "feature.txt"), "untracked local bytes\n");
        const result = await ops.fastForwardAndCheckout("feature", fetched);
        expect(result).toMatchObject({ kind: "failed", phase: "checkout", fastForwarded: true });
        expect(git(local, "rev-parse", "refs/heads/feature")).toBe(fetched);
        expect(git(local, "branch", "--show-current")).toBe("main");
        expect(readFileSync(path.join(local, "feature.txt"), "utf8")).toBe(
            "untracked local bytes\n",
        );
    });

    it("does not check out during a paused rebase, which would lose its commits", async () => {
        const fetched = await advanceRemote();
        pauseRebase(local);
        const result = await ops.fastForwardAndCheckout("feature", fetched);
        expect(finishRebase(local), "the rebase must keep every commit").toEqual([
            "second",
            "first",
        ]);
        expect(result).toMatchObject({ kind: "failed", phase: "checkout", fastForwarded: true });
    });

    /** Runs `before` once, just before the fast-forward writes the branch. */
    function beforeBranchWrite(before: () => void): void {
        const original = GitExecutor.prototype.runBinary;
        vi.spyOn(GitExecutor.prototype, "runBinary").mockImplementation(async function (
            this: GitExecutor,
            args,
            options,
        ) {
            if (args[0] === "fetch" && args.includes(".")) before();
            return original.call(this, args, options);
        });
    }

    it("does not discard commits another writer added after the branch was read", async () => {
        const fetched = await advanceRemote();
        const concurrent = git(
            local,
            "commit-tree",
            "-p",
            oldTip,
            "-m",
            "concurrent",
            `${oldTip}^{tree}`,
        );
        beforeBranchWrite(() => git(local, "update-ref", "refs/heads/feature", concurrent));
        const result = await ops.fastForwardAndCheckout("feature", fetched);
        expect(result).toMatchObject({
            kind: "failed",
            phase: "fast-forward",
            fastForwarded: false,
        });
        expect(git(local, "rev-parse", "refs/heads/feature")).toBe(concurrent);
        expect(git(local, "branch", "--show-current")).toBe("main");
    });

    it("does not move a branch another worktree checked out after it was read", async () => {
        const fetched = await advanceRemote();
        const linked = path.join(parent, "linked");
        beforeBranchWrite(() => git(local, "worktree", "add", linked, "feature"));
        const result = await ops.fastForwardAndCheckout("feature", fetched);
        expect(result).toMatchObject({
            kind: "failed",
            phase: "fast-forward",
            fastForwarded: false,
        });
        expect(git(local, "rev-parse", "refs/heads/feature")).toBe(oldTip);
        expect(git(linked, "status", "--porcelain")).toBe("");
        expect(git(local, "branch", "--show-current")).toBe("main");
    });

    it("rejects a fetched tip that is not a full object id before reading anything", async () => {
        await expect(ops.fastForwardAndCheckout("feature", "HEAD")).rejects.toThrow(
            /Invalid fetched commit/,
        );
        await expect(ops.fastForwardAndCheckout("-x", oldTip)).rejects.toThrow(/Invalid branch/);
    });
});

describe("Checkout and Update's new tracking branch using real Git", () => {
    let parent: string;
    let local: string;
    let ops: GitOps;
    let fetched: string;

    beforeEach(async () => {
        parent = mkdtempSync(path.join(tmpdir(), "intelligit-checkout-create-"));
        const origin = path.join(parent, "origin.git");
        const author = path.join(parent, "author");
        local = path.join(parent, "local");
        git(parent, "init", "--bare", "--initial-branch=main", origin);
        git(parent, "clone", origin, author);
        git(author, "config", "user.name", "Fixture");
        git(author, "config", "user.email", "fixture@example.test");
        commit(author, "base.txt", "base\n", "base");
        git(author, "push", "-u", "origin", "main");
        git(parent, "clone", origin, local);
        git(local, "config", "user.name", "Fixture");
        git(local, "config", "user.email", "fixture@example.test");
        git(author, "checkout", "-b", "fresh/work");
        commit(author, "work.txt", "work\n", "work");
        git(author, "push", "origin", "fresh/work");
        ops = new GitOps(new GitExecutor(local, undefined, gitEnv));
    });

    afterEach(() => removeScratchDirectoriesSync(parent));

    /** Fetches the remote branch the way the command does and creates the local branch from it. */
    async function create(): Promise<CreateTrackingBranchResult> {
        fetched = await ops.fetchRemoteBranch("origin", "fresh/work");
        return ops.createTrackingBranch({
            branch: "fresh/work",
            fetchedTip: fetched,
            remote: "origin",
            remoteBranch: "fresh/work",
        });
    }

    it("checks out the fetched commit and tracks the remote branch", async () => {
        expect(await create()).toEqual({ kind: "checked-out" });
        expect(git(local, "branch", "--show-current")).toBe("fresh/work");
        expect(git(local, "rev-parse", "HEAD")).toBe(fetched);
        expect(git(local, "rev-parse", "--abbrev-ref", "fresh/work@{upstream}")).toBe(
            "origin/fresh/work",
        );
        expect(git(local, "config", "--get-regexp", "^branch\\.fresh/work\\.")).toBe(
            "branch.fresh/work.remote origin\nbranch.fresh/work.merge refs/heads/fresh/work",
        );
    });

    it("still works when the fetch refspec leaves the branch out, and honors autoSetupRebase", async () => {
        git(local, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
        git(local, "config", "branch.autoSetupRebase", "remote");
        expect(await create()).toEqual({ kind: "checked-out" });
        expect(git(local, "rev-parse", "HEAD")).toBe(fetched);
        expect(git(local, "for-each-ref", "refs/remotes/origin/fresh/work")).toBe("");
        expect(git(local, "config", "branch.fresh/work.merge")).toBe("refs/heads/fresh/work");
        expect(git(local, "config", "branch.fresh/work.rebase")).toBe("true");
    });

    it("keeps the tracking when a checkout hook fails after the switch", async () => {
        const hook = path.join(local, ".git", "hooks", "post-checkout");
        writeFileSync(hook, "#!/bin/sh\nexit 1\n");
        chmodSync(hook, 0o755);
        expect(await create()).toMatchObject({ kind: "failed", phase: "checkout" });
        expect(git(local, "rev-parse", "refs/heads/fresh/work")).toBe(fetched);
        expect(git(local, "rev-parse", "--abbrev-ref", "fresh/work@{upstream}")).toBe(
            "origin/fresh/work",
        );
    });

    it("does not check out during a paused rebase, which would lose its commits", async () => {
        pauseRebase(local);
        const result = await create();
        expect(finishRebase(local), "the rebase must keep every commit").toEqual([
            "second",
            "first",
        ]);
        expect(result).toMatchObject({ kind: "failed", phase: "checkout" });
        expect(git(local, "rev-parse", "refs/heads/fresh/work")).toBe(fetched);
    });

    it("changes nothing when the branch already exists", async () => {
        git(local, "branch", "fresh/work", "main");
        const before = git(local, "rev-parse", "fresh/work");
        expect(await create()).toMatchObject({ kind: "failed", phase: "create" });
        expect(git(local, "rev-parse", "fresh/work")).toBe(before);
        expect(
            () => git(local, "config", "--get-regexp", "^branch\\.fresh/work\\."),
            "no tracking may be written for a branch that was not created",
        ).toThrow();
        expect(git(local, "branch", "--show-current")).toBe("main");
    });
});
