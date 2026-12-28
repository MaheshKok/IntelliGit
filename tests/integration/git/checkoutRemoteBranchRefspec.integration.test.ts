import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planCheckoutAndUpdate } from "../../../src/commands/branchSyncActions";
import { GitExecutor } from "../../../src/git/executor";
import { GitOps } from "../../../src/git/operations";
import { readBranchMappingConfig } from "../../../src/git/serverBranchMapping";
import { checkoutBranch } from "../../../src/services/gitHelpers";
import type { Branch } from "../../../src/types";
import { removeScratchDirectoriesSync } from "../../helpers/scratchDirectories";

vi.mock("vscode", () => ({
    l10n: {
        t: (message: string, args: Record<string, string> = {}) =>
            message.replace(/\{(\w+)\}/g, (_, key: string) => args[key] ?? `{${key}}`),
    },
}));

const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    // Git's own reason is shown to the user, and one test reads it in English.
    LC_ALL: "C",
};

function git(root: string, ...args: string[]): string {
    return execFileSync("git", args, {
        cwd: root,
        env: gitEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
}

const otherRow: Branch = {
    name: "origin/other",
    hash: "",
    isRemote: true,
    isCurrent: false,
    ahead: 0,
    behind: 0,
};

/** Checkout and Update's own refusal when no fetch setting maps a branch to origin/other. */
const NOT_FETCHED = "No remote's fetch setting maps a branch on the server to origin/other";

// Issue #545: `git checkout --track` stages the other branch's files before it finds out that it
// cannot set up tracking, and then leaves them staged on the branch the user is still on.
describe("Checkout of a remote branch that the remote's fetch settings do not cover, using real Git", () => {
    let parent: string;
    let origin: string;
    let local: string;
    let seed: string;

    beforeEach(() => {
        parent = mkdtempSync(path.join(tmpdir(), "intelligit-checkout-refspec-"));
        origin = path.join(parent, "origin.git");
        local = path.join(parent, "local");
        seed = path.join(parent, "seed");
        git(parent, "init", "--initial-branch=main", seed);
        git(seed, "config", "user.name", "Fixture");
        git(seed, "config", "user.email", "fixture@example.test");
        writeFileSync(path.join(seed, "base.txt"), "base\n");
        git(seed, "add", "--", "base.txt");
        git(seed, "commit", "-m", "base");
        git(seed, "checkout", "-b", "other");
        writeFileSync(path.join(seed, "other.txt"), "other\n");
        git(seed, "add", "--", "other.txt");
        git(seed, "commit", "-m", "other");
        git(seed, "checkout", "main");
        git(parent, "clone", "--bare", seed, origin);
    });

    afterEach(() => {
        removeScratchDirectoriesSync(parent);
    });

    /** Pushes a new branch from main with one file of its own to the server. */
    function serverBranch(name: string, file: string): void {
        git(seed, "checkout", "-b", name, "main");
        writeFileSync(path.join(seed, file), `${name}\n`);
        git(seed, "add", "--", file);
        git(seed, "commit", "-m", name);
        git(seed, "checkout", "main");
        git(seed, "push", origin, `refs/heads/${name}`);
    }

    /** A `--single-branch` clone that then fetched `other` by hand, as the issue describes. */
    function cloneSingleBranch(): void {
        git(parent, "clone", "--single-branch", origin, local);
        git(local, "fetch", "origin", "+refs/heads/other:refs/remotes/origin/other");
    }

    /** The index as a tree, so a change of contents under the same file name counts too. */
    let indexBefore = "";
    function recordIndex(): void {
        indexBefore = git(local, "write-tree");
    }

    function checkout(row: Branch = otherRow) {
        recordIndex();
        return checkoutBranch(row, [], new GitExecutor(local, undefined, gitEnv));
    }

    function staged(): string[] {
        return git(local, "diff", "--cached", "--name-only").split("\n").filter(Boolean);
    }

    function localBranches(): string[] {
        return git(local, "for-each-ref", "--format=%(refname:short)", "refs/heads/").split("\n");
    }

    /** The branches that have any `branch.<name>.*` setting. */
    function branchSections(): string[] {
        const keys = git(local, "config", "--name-only", "--get-regexp", String.raw`^branch\.`);
        return [...new Set(keys.split("\n").map((key) => key.slice(7, key.lastIndexOf("."))))];
    }

    /** Branches and branch settings left by the branch IntelliGit makes to ask Git about tracking. */
    function probeLeftovers(): string[] {
        return [...localBranches(), ...branchSections()].filter((name) =>
            name.startsWith("intelligit-track-probe-"),
        );
    }

    /** Git's own reason reaches the user, and it names the ref the user picked, not the probe. */
    async function expectGitReason(result: Promise<unknown>, reason: RegExp): Promise<void> {
        const error = (await result.catch((caught: unknown) => caught)) as Error;
        expect(error.message, "Git's reason is shown").toMatch(reason);
        expect(error.message, "the probe's name is not shown").not.toContain("probe");
    }

    /** What a refused checkout must leave: the user still on main with nothing of other's staged. */
    function expectUntouched(stagedByUser: string[] = []): void {
        expect(git(local, "branch", "--show-current"), "still on main").toBe("main");
        expect(staged(), "nothing of other's is staged").toEqual(stagedByUser);
        expect(git(local, "write-tree"), "the index is exactly as before").toBe(indexBefore);
        expect(localBranches(), "no local branch was left").toEqual(["main"]);
        expect(branchSections(), "no branch settings were left").toEqual(["main"]);
    }

    it("refuses a branch a --single-branch clone does not fetch, before anything is staged", async () => {
        cloneSingleBranch();
        const result = checkout();
        await expect(result).rejects.toThrow();
        expectUntouched();
        await expectGitReason(
            result,
            /cannot set up tracking information; starting point 'refs\/remotes\/origin\/other' is not a branch/,
        );
    });

    it("keeps the user's own staged change, and only it, when it refuses", async () => {
        cloneSingleBranch();
        writeFileSync(path.join(local, "mine.txt"), "mine\n");
        git(local, "add", "--", "mine.txt");
        const result = checkout();
        await expect(result).rejects.toThrow();
        expectUntouched(["mine.txt"]);
    });

    it("keeps branch settings for other that were there before when it refuses", async () => {
        cloneSingleBranch();
        git(local, "config", "branch.other.description", "stale");
        await expect(checkout()).rejects.toThrow();
        const description = git(local, "config", "--default", "", "branch.other.description");
        expect(description, "the old setting stays").toBe("stale");
        expect(localBranches(), "no local branch was left").toEqual(["main"]);
    });

    it("never removes a local branch that was already there when the branch list was stale", async () => {
        git(parent, "clone", origin, local);
        git(local, "branch", "--no-track", "other", "main");
        const mine = git(local, "rev-parse", "refs/heads/other");
        // `checkout()` passes no branches, as a list read before `other` was made would.
        await expect(checkout()).rejects.toThrow(/already exists/);
        const now = git(local, "for-each-ref", "--format=%(objectname)", "refs/heads/other");
        expect(now, "the user's branch stays").toBe(mine);
        expect(git(local, "branch", "--show-current"), "still on main").toBe("main");
    });

    it("shows Git's checkout error when an untracked file is in the way, and leaves nothing behind", async () => {
        git(parent, "clone", origin, local);
        writeFileSync(path.join(local, "other.txt"), "mine, not tracked\n");
        const result = checkout();
        await expect(result).rejects.toThrow(/untracked working tree files would be overwritten/);
        expectUntouched();
    });

    it("counts a branch that a negative refspec excludes as not fetched", async () => {
        git(parent, "clone", origin, local);
        git(local, "config", "--add", "remote.origin.fetch", "^refs/heads/other");
        const result = checkout();
        await expect(result).rejects.toThrow();
        expectUntouched();
    });

    it("refuses a remote-tracking branch that two remotes' fetch settings both write", async () => {
        git(parent, "clone", origin, local);
        git(local, "remote", "add", "second", origin);
        git(
            local,
            "config",
            "--replace-all",
            "remote.second.fetch",
            "+refs/heads/*:refs/remotes/origin/*",
        );
        const result = checkout();
        await expect(result).rejects.toThrow();
        expectUntouched();
        await expectGitReason(
            result,
            /not tracking: ambiguous information for ref 'refs\/remotes\/origin\/other'/,
        );
    });

    it("refuses a branch a negative refspec excludes even when another refspec maps a second source to it", async () => {
        // Git refuses to track a ref when any source that maps to it is excluded, even if another
        // source that maps to it is not.
        serverBranch("topic", "topic.txt");
        serverBranch("team/topic", "team-topic.txt");
        git(parent, "clone", origin, local);
        git(
            local,
            "config",
            "--add",
            "remote.origin.fetch",
            "+refs/heads/team/*:refs/remotes/origin/*",
        );
        git(local, "config", "--add", "remote.origin.fetch", "^refs/heads/topic");
        git(local, "fetch", "origin");
        const result = checkout({ ...otherRow, name: "origin/topic" });
        await expect(result).rejects.toThrow();
        expectUntouched();
    });

    describe("controls: a covered branch is still checked out with tracking", () => {
        function expectTrackingCheckout(): void {
            expect(git(local, "branch", "--show-current")).toBe("other");
            expect(git(local, "rev-parse", "--abbrev-ref", "other@{upstream}")).toBe(
                "origin/other",
            );
            expectNoProbe();
        }

        function expectNoProbe(): void {
            expect(probeLeftovers(), "no probe branch or settings are left").toEqual([]);
        }

        it("leaves no probe branch in a submodule when Git is set to make branches there too", async () => {
            const sub = path.join(parent, "sub");
            git(parent, "init", "--initial-branch=main", sub);
            git(sub, "config", "user.name", "Fixture");
            git(sub, "config", "user.email", "fixture@example.test");
            writeFileSync(path.join(sub, "sub.txt"), "sub\n");
            git(sub, "add", "--", "sub.txt");
            git(sub, "commit", "-m", "sub");
            git(seed, "-c", "protocol.file.allow=always", "submodule", "add", sub, "sub");
            git(seed, "commit", "-m", "add sub");
            git(seed, "push", origin, "main");
            serverBranch("with-sub", "with-sub.txt");
            git(
                parent,
                "-c",
                "protocol.file.allow=always",
                "clone",
                "--recurse-submodules",
                origin,
                local,
            );
            git(local, "config", "submodule.recurse", "true");
            git(local, "config", "submodule.propagateBranches", "true");
            await expect(checkout({ ...otherRow, name: "origin/with-sub" })).resolves.toEqual({
                kind: "checkedOut",
                branch: "with-sub",
            });
            expect(git(local, "branch", "--show-current")).toBe("with-sub");
            expect(git(local, "rev-parse", "--abbrev-ref", "with-sub@{upstream}")).toBe(
                "origin/with-sub",
            );
            const inSub = git(
                path.join(local, "sub"),
                "for-each-ref",
                "--format=%(refname:short)",
                "refs/heads/",
            );
            expect(
                inSub.split("\n").filter((name) => name.startsWith("intelligit-track-probe-")),
                "no probe branch is left in the submodule",
            ).toEqual([]);
            expectNoProbe();
        });

        /**
         * Clones with a server branch `feature/other` and installs a reference-transaction hook
         * that writes each ref it is asked to change to a log, then applies `rule` to it. The
         * hook is a script in the hooks directory, or a hook set in config (Git 2.54 and later).
         */
        function cloneWithRefHook(
            rule: string,
            where: "hooks directory" | "config" = "hooks directory",
        ): () => string[] {
            serverBranch("feature/other", "feature-other.txt");
            git(parent, "clone", origin, local);
            const hook =
                where === "config"
                    ? path.join(parent, "policy-hook.sh")
                    : path.join(local, ".git", "hooks", "reference-transaction");
            writeFileSync(
                hook,
                [
                    "#!/bin/sh",
                    '[ "$1" = prepared ] || exit 0',
                    "while read old new ref; do",
                    '  echo "$ref" >> "$(git rev-parse --git-dir)/ref-log"',
                    rule,
                    "done",
                    "exit 0",
                    "",
                ].join("\n"),
            );
            chmodSync(hook, 0o755);
            if (where === "config") {
                // A dot in the name, as Git allows; the command runs in a shell on every platform.
                const command = `sh "${hook.split(path.sep).join("/")}"`;
                git(local, "config", "hook.team.policy.command", command);
                git(local, "config", "hook.team.policy.event", "reference-transaction");
            }
            // An empty log exists from the start, so a hook that never ran reads as no refs.
            const log = path.join(local, ".git", "ref-log");
            writeFileSync(log, "");
            return () => readFileSync(log, "utf8").split("\n").filter(Boolean);
        }

        const featureRow = { ...otherRow, name: "origin/feature/other" };

        function expectFeatureCheckout(): void {
            expect(git(local, "branch", "--show-current")).toBe("feature/other");
            expect(git(local, "rev-parse", "--abbrev-ref", "feature/other@{upstream}")).toBe(
                "origin/feature/other",
            );
            expectNoProbe();
        }

        it("checks out with tracking when a reference-transaction hook allows only main and feature branches", async () => {
            cloneWithRefHook(
                '  case "$ref" in refs/heads/main|refs/heads/feature/*) ;; refs/heads/*) exit 1 ;; esac',
            );
            await expect(checkout(featureRow)).resolves.toEqual({
                kind: "checkedOut",
                branch: "feature/other",
            });
            expectFeatureCheckout();
        });

        it("checks out with tracking when a reference-transaction hook set in config allows only main and feature branches", async (context) => {
            const refLog = cloneWithRefHook(
                '  case "$ref" in refs/heads/main|refs/heads/feature/*) ;; refs/heads/*) exit 1 ;; esac',
                "config",
            );
            // Hooks set in config came with Git 2.54; an older Git never runs this one.
            let listed = "";
            try {
                listed = git(local, "hook", "list", "reference-transaction");
            } catch {
                // An older Git has no `git hook list`.
            }
            if (!listed.split("\n").includes("team.policy")) context.skip();
            await expect(checkout(featureRow)).resolves.toEqual({
                kind: "checkedOut",
                branch: "feature/other",
            });
            expectFeatureCheckout();
            expect(refLog(), "the hook set in config still sees the real checkout").toContain(
                "refs/heads/feature/other",
            );
        });

        it("leaves no probe branch when a reference-transaction hook refuses every branch deletion", async () => {
            cloneWithRefHook(
                '  case "$ref" in refs/heads/*) case "$new" in *[!0]*) ;; *) exit 1 ;; esac ;; esac',
            );
            await expect(checkout(featureRow)).resolves.toEqual({
                kind: "checkedOut",
                branch: "feature/other",
            });
            expectFeatureCheckout();
        });

        it("runs the user's reference-transaction hook for the real checkout only", async () => {
            const refLog = cloneWithRefHook("  :");
            await expect(checkout(featureRow)).resolves.toEqual({
                kind: "checkedOut",
                branch: "feature/other",
            });
            expectFeatureCheckout();
            expect(refLog(), "the user's hook still sees the real checkout").toContain(
                "refs/heads/feature/other",
            );
            expect(
                refLog().filter((ref) => ref.includes("intelligit-track-probe-")),
                "the user's hook never sees the probe",
            ).toEqual([]);
        });

        it("checks out as main does when HEAD is an unborn branch of the same name", async () => {
            git(parent, "init", "--initial-branch=main", local);
            git(local, "remote", "add", "origin", origin);
            git(local, "fetch", "origin");
            const row = { ...otherRow, name: "origin/main" };
            await expect(checkout(row)).resolves.toEqual({ kind: "checkedOut", branch: "main" });
            expect(git(local, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe("origin/main");
            expect(git(local, "status", "--porcelain"), "nothing staged or deleted").toBe("");
            expect(git(local, "ls-files"), "main's files are checked out").toBe("base.txt");
            expectNoProbe();
        });

        it("checks out with tracking from a remote whose name IntelliGit would not pass to Git as an argument", async () => {
            // Git allows a slash in a remote name; checkout passes only the full ref, never the name.
            git(parent, "clone", "--origin", "team/sub", origin, local);
            const row = { ...otherRow, name: "team/sub/other" };
            await expect(checkout(row)).resolves.toEqual({
                kind: "checkedOut",
                branch: "sub/other",
            });
            expect(git(local, "branch", "--show-current")).toBe("sub/other");
            expect(git(local, "rev-parse", "--abbrev-ref", "sub/other@{upstream}")).toBe(
                "team/sub/other",
            );
            expectNoProbe();
        });

        it("checks out with tracking a branch that only a pull-request refspec maps", async () => {
            git(seed, "push", origin, "refs/heads/other:refs/pull/1/head");
            git(parent, "clone", origin, local);
            git(local, "remote", "add", "prs", origin);
            git(
                local,
                "config",
                "--replace-all",
                "remote.prs.fetch",
                "+refs/pull/*/head:refs/remotes/prs/pr/*",
            );
            git(local, "fetch", "prs");
            const row = { ...otherRow, name: "prs/pr/1" };
            await expect(checkout(row)).resolves.toEqual({ kind: "checkedOut", branch: "pr/1" });
            expect(git(local, "branch", "--show-current")).toBe("pr/1");
            expect(git(local, "rev-parse", "--abbrev-ref", "pr/1@{upstream}")).toBe("prs/pr/1");
            expect(git(local, "config", "branch.pr/1.merge")).toBe("refs/pull/1/head");
            expectNoProbe();
        });

        it("checks out with tracking, as Git does, a branch that a pull-request refspec and the default refspec of one remote both map", async () => {
            // Within one remote Git takes the first refspec that maps the ref.
            git(seed, "push", origin, "refs/heads/other:refs/pull/1/head");
            git(parent, "clone", origin, local);
            git(
                local,
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/pull/*/head:refs/remotes/origin/pr/*",
            );
            git(local, "fetch", "origin");
            const row = { ...otherRow, name: "origin/pr/1" };
            await expect(checkout(row)).resolves.toEqual({ kind: "checkedOut", branch: "pr/1" });
            expect(git(local, "branch", "--show-current")).toBe("pr/1");
            expect(git(local, "rev-parse", "--abbrev-ref", "pr/1@{upstream}")).toBe("origin/pr/1");
            expectNoProbe();
        });

        it("checks out with tracking in a normal clone", async () => {
            git(parent, "clone", origin, local);
            await expect(checkout()).resolves.toEqual({ kind: "checkedOut", branch: "other" });
            expectTrackingCheckout();
            expect(staged()).toEqual([]);
        });

        it("checks out with tracking when a glob refspec other than the default covers the branch", async () => {
            cloneSingleBranch();
            git(
                local,
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/heads/o*:refs/remotes/origin/o*",
            );
            await expect(checkout()).resolves.toEqual({ kind: "checkedOut", branch: "other" });
            expectTrackingCheckout();
        });

        it("keeps the branch it checked out when only a post-checkout hook fails", async () => {
            git(parent, "clone", origin, local);
            const hook = path.join(local, ".git", "hooks", "post-checkout");
            writeFileSync(hook, "#!/bin/sh\nexit 1\n");
            chmodSync(hook, 0o755);
            await expect(checkout()).rejects.toThrow();
            expect(localBranches(), "the checked-out branch is kept").toEqual(["main", "other"]);
            expectTrackingCheckout();
        });

        it("carries the user's own staged change onto the checked-out branch", async () => {
            git(parent, "clone", origin, local);
            writeFileSync(path.join(local, "mine.txt"), "mine\n");
            git(local, "add", "--", "mine.txt");
            await expect(checkout()).resolves.toEqual({ kind: "checkedOut", branch: "other" });
            expectTrackingCheckout();
            expect(staged()).toEqual(["mine.txt"]);
        });
    });

    describe("control: Checkout and Update in a --single-branch clone", () => {
        it("refuses the branch with the same message before any Git command changes the repository", async () => {
            cloneSingleBranch();
            recordIndex();
            const config = await readBranchMappingConfig(new GitExecutor(local, undefined, gitEnv));
            const plan = planCheckoutAndUpdate(otherRow, [], "main", config);
            expect(plan.kind).toBe("refused");
            expect(plan.kind === "refused" && plan.message).toContain(NOT_FETCHED);
            expectUntouched();
        });

        it("would create a clean tracking branch even if it got past the refusal", async () => {
            cloneSingleBranch();
            const ops = new GitOps(new GitExecutor(local, undefined, gitEnv));
            const fetchedTip = git(local, "rev-parse", "refs/remotes/origin/other");
            await expect(
                ops.createTrackingBranch({
                    branch: "other",
                    fetchedTip,
                    remote: "origin",
                    remoteBranch: "other",
                }),
            ).resolves.toEqual({ kind: "checked-out" });
            expect(git(local, "branch", "--show-current")).toBe("other");
            expect(git(local, "rev-parse", "HEAD")).toBe(fetchedTip);
            expect(staged()).toEqual([]);
        });
    });
});
