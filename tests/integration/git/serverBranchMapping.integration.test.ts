import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch } from "../../../src/types";
import { removeScratchDirectoriesSync } from "../../helpers/scratchDirectories";

const ui = vi.hoisted(() => ({
    errors: [] as string[],
    warnings: [] as string[],
    infos: [] as string[],
    /** Every modal question, with its detail. */
    questions: [] as string[],
    /** Happens once, while the next question is open. */
    meanwhile: undefined as (() => void) | undefined,
    /** The button pressed on the message about a deleted branch. */
    press: undefined as string | undefined,
}));

vi.mock("vscode", () => ({
    l10n: {
        t: (message: string, args?: Record<string, unknown>) =>
            message.replace(/\{(\w+)\}/g, (_match, key: string) => String(args?.[key] ?? "")),
    },
    window: {
        showErrorMessage: async (message: string) => void ui.errors.push(message),
        // Every question is answered with its first button.
        showWarningMessage: async (message: string, ...rest: unknown[]) => {
            const options = rest.find((item) => typeof item === "object") as
                { modal?: boolean; detail?: string } | undefined;
            if (options?.modal) {
                ui.questions.push([message, options.detail].filter(Boolean).join("\n"));
                const happen = ui.meanwhile;
                ui.meanwhile = undefined;
                happen?.();
            } else ui.warnings.push(message);
            return rest.find((item) => typeof item === "string");
        },
        showInformationMessage: async (message: string, ...buttons: string[]) => {
            ui.infos.push(message);
            return buttons.find((button) => button === ui.press);
        },
    },
    commands: { executeCommand: async () => undefined },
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

vi.mock("../../../src/services/updateStrategy", () => ({
    readPullUpdateStrategy: async () => "merge",
}));

import { createBranchCommands } from "../../../src/commands/branchCommands";
import { GitExecutor } from "../../../src/git/executor";
import { GitOps } from "../../../src/git/operations";

const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
};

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

const TEAM_FETCH = "+refs/heads/team/*:refs/remotes/origin/*";
const AMBIGUOUS = "map more than one branch on the server to origin/topic";

let base: string;
let origin: string;
let author: string;
let mine: string;

/**
 * The server has `main`, `team/topic` and a plain `topic` with different commits. The user's clone
 * shows the server's `team/topic` as `origin/topic`, so `origin/topic` must never be taken for the
 * plain `topic`.
 */
function clones(fetch: string): void {
    git(base, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(base, "clone", "-q", origin, "author");
    commit(author, "base.txt", "base");
    git(author, "push", "-q", "-u", "origin", "main");
    git(author, "checkout", "-q", "-b", "team/topic", "main");
    commit(author, "team.txt", "team topic");
    git(author, "push", "-q", "origin", "team/topic");
    git(author, "checkout", "-q", "-b", "topic", "main");
    commit(author, "plain.txt", "plain topic");
    git(author, "push", "-q", "origin", "topic");
    git(base, "clone", "-q", origin, "mine");
    // The extension's own merges need a name too, and a CI machine has none.
    git(mine, "config", "user.name", "T");
    git(mine, "config", "user.email", "t@example.com");
    git(mine, "config", "--replace-all", "remote.origin.fetch", fetch);
    git(mine, "fetch", "-q", "--prune", "origin");
}

/** A new commit on a branch of the server; returns it. */
function authorPushes(branch: string): string {
    git(author, "checkout", "-q", branch);
    const tip = commit(author, `${branch.replaceAll("/", "-")}.txt`, `more on ${branch}`);
    git(author, "push", "-q", "origin", branch);
    return tip;
}

/** The commit of a branch on the server, or "" when it has none. */
function onServer(branch: string): string {
    return git(origin, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
}

/** The branch commands of the user's clone, on its real branch list. */
async function branchCommands(): Promise<{
    run: (id: string, payload: object) => Promise<void>;
    row: (name: string, isRemote: boolean) => Branch;
}> {
    const executor = new GitExecutor(mine, undefined, gitEnv);
    const gitOps = new GitOps(executor);
    let branches = await gitOps.getBranches();
    const entries = createBranchCommands({
        executor,
        gitOps,
        getCurrentBranchName: () => branches.find((branch) => branch.isCurrent)?.name,
        getCurrentBranches: () => branches,
        createWorktree: async () => undefined,
        openConflictSession: async () => undefined,
        refreshConflictUi: async () => undefined,
        refreshRepository: async () => {
            branches = await gitOps.getBranches();
        },
        showDiffWithWorkingTree: async () => undefined,
    });
    return {
        run: async (id, payload) => {
            const entry = entries.find((candidate) => candidate.id === id);
            if (!entry) throw new Error(`${id} is not registered`);
            await entry.handler(payload);
        },
        // The row as a click sends it: with the commit it showed.
        row: (name, isRemote) => {
            const found = branches.find(
                (branch) => branch.name === name && branch.isRemote === isRemote,
            );
            if (!found) throw new Error(`no row ${name}`);
            return { ...found, seenHash: found.hash };
        },
    };
}

beforeEach(() => {
    base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "intelligit-server-branch-")));
    origin = path.join(base, "origin.git");
    author = path.join(base, "author");
    mine = path.join(base, "mine");
    ui.errors.length = 0;
    ui.warnings.length = 0;
    ui.infos.length = 0;
    ui.questions.length = 0;
    ui.meanwhile = undefined;
    ui.press = undefined;
});

afterEach(() => {
    removeScratchDirectoriesSync(base);
});

describe("A remote whose fetch setting renames its branches, with real Git (#592)", () => {
    beforeEach(() => clones(TEAM_FETCH));

    it("control: origin/topic shows the server's team/topic", () => {
        expect(git(mine, "rev-parse", "refs/remotes/origin/topic")).toBe(onServer("team/topic"));
        expect(onServer("topic"), "the server also has a plain topic").not.toBe("");
    });

    it.each(["--track", "--no-track"])(
        "Update brings the branch on the server that origin/topic shows (%s)",
        async (tracking) => {
            git(mine, "branch", "-q", tracking, "topic", "origin/topic");
            const team = authorPushes("team/topic");
            authorPushes("topic");
            const { run, row } = await branchCommands();

            await run("intelligit.updateBranch", { branch: row("topic", false) });

            expect(ui.errors).toEqual([]);
            expect(git(mine, "rev-parse", "refs/heads/topic")).toBe(team);
        },
    );

    it("Update brings the branch, not a tag the server names like it", async () => {
        git(mine, "branch", "-q", "--track", "topic", "origin/topic");
        git(author, "push", "-q", "origin", `${onServer("topic")}:refs/tags/team/topic`);
        const team = authorPushes("team/topic");
        const { run, row } = await branchCommands();

        await run("intelligit.updateBranch", { branch: row("topic", false) });

        expect(ui.errors).toEqual([]);
        expect(git(mine, "rev-parse", "refs/heads/topic")).toBe(team);
    });

    it.each([
        ["intelligit.deleteBranch", (branch: Branch) => ({ branch })],
        ["intelligit.deleteBranches", (branch: Branch) => ({ branches: [branch] })],
    ])("%s deletes the branch on the server that origin/topic shows", async (id, payload) => {
        const plain = onServer("topic");
        const { run, row } = await branchCommands();

        await run(id, payload(row("origin/topic", true)));

        expect(ui.errors).toEqual([]);
        expect(ui.questions).toEqual([
            "Delete branch origin/topic? On origin this is the branch team/topic.",
        ]);
        expect(onServer("team/topic")).toBe("");
        expect(onServer("topic")).toBe(plain);
    });

    it("names the branch on the server among several to delete", async () => {
        git(mine, "branch", "-q", "merged", "main");
        const { run, row } = await branchCommands();

        await run("intelligit.deleteBranches", {
            branches: [row("origin/topic", true), row("merged", false)],
        });

        expect(ui.errors).toEqual([]);
        expect(ui.questions).toEqual([
            "Delete these branches?\norigin/topic (on origin: team/topic)\nmerged",
        ]);
        expect(onServer("team/topic")).toBe("");
        expect(git(mine, "branch", "--list", "merged")).toBe("");
    });

    it.each([
        ["intelligit.deleteBranch", (branch: Branch) => ({ branch })],
        ["intelligit.deleteBranches", (branch: Branch) => ({ branches: [branch] })],
    ])(
        "%s deletes the branch the question named, even if the fetch setting changes meanwhile",
        async (id, payload) => {
            const plain = onServer("topic");
            const { run, row } = await branchCommands();
            ui.meanwhile = () =>
                git(mine, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");

            await run(id, payload(row("origin/topic", true)));

            expect(ui.meanwhile, "control: the setting changed while asking").toBeUndefined();
            expect(ui.errors).toEqual([]);
            expect(onServer("team/topic")).toBe("");
            expect(onServer("topic")).toBe(plain);
        },
    );

    it("Delete Tracked Branch deletes the branch on the server the local branch tracked", async () => {
        git(mine, "branch", "-q", "--track", "topic", "origin/topic");
        expect(git(mine, "config", "branch.topic.merge"), "control").toBe("refs/heads/team/topic");
        const plain = onServer("topic");
        ui.press = "Delete Tracked Branch";
        const { run, row } = await branchCommands();

        await run("intelligit.deleteBranch", { branch: row("topic", false) });

        // Delete no longer waits for its "Deleted" offer (#548), so the server delete ends later.
        await vi.waitFor(
            () => expect(ui.infos).toContain("Deleted tracked branch origin/team/topic"),
            { timeout: 15_000 },
        );
        expect(ui.errors).toEqual([]);
        expect(git(mine, "branch", "--list", "topic")).toBe("");
        expect(onServer("team/topic")).toBe("");
        expect(onServer("topic")).toBe(plain);
    });

    it("Checkout and Update makes a local branch that tracks the branch on the server", async () => {
        const team = authorPushes("team/topic");
        const { run, row } = await branchCommands();

        await run("intelligit.checkoutAndUpdate", { branch: row("origin/topic", true) });

        expect(ui.errors).toEqual([]);
        expect(git(mine, "branch", "--show-current")).toBe("topic");
        expect(git(mine, "rev-parse", "HEAD")).toBe(team);
        expect(git(mine, "config", "branch.topic.merge")).toBe("refs/heads/team/topic");
        expect(git(mine, "rev-parse", "--symbolic-full-name", "topic@{upstream}")).toBe(
            "refs/remotes/origin/topic",
        );
    });

    it("Checkout and Update brings the branch on the server that the local branch tracks", async () => {
        git(mine, "branch", "-q", "--track", "topic", "origin/topic");
        const team = authorPushes("team/topic");
        authorPushes("topic");
        const { run, row } = await branchCommands();

        await run("intelligit.checkoutAndUpdate", { branch: row("topic", false) });

        expect(ui.errors).toEqual([]);
        expect(git(mine, "branch", "--show-current")).toBe("topic");
        expect(git(mine, "rev-parse", "HEAD")).toBe(team);
    });

    it("Pull into the current branch merges the branch on the server that origin/topic shows", async () => {
        const team = onServer("team/topic");
        const plain = onServer("topic");
        const { run, row } = await branchCommands();

        await run("intelligit.pullIntoCurrentWithMerge", { branch: row("origin/topic", true) });

        expect(ui.errors).toEqual([]);
        const contains = (commitId: string): boolean =>
            git(mine, "merge-base", commitId, "main") === commitId;
        expect(contains(team)).toBe(true);
        expect(contains(plain)).toBe(false);
    });

    it("refuses every action, and says why, when two fetch settings write origin/topic", async () => {
        git(mine, "config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
        const server = git(origin, "for-each-ref");
        const before = git(mine, "for-each-ref");
        const commands = await branchCommands();
        const remote = commands.row("origin/topic", true);

        await commands.run("intelligit.deleteBranch", { branch: remote });
        await commands.run("intelligit.deleteBranches", { branches: [remote] });
        await commands.run("intelligit.pullIntoCurrentWithMerge", { branch: remote });
        await commands.run("intelligit.checkoutAndUpdate", { branch: remote });
        expect(git(mine, "for-each-ref")).toBe(before);
        git(mine, "branch", "-q", "--no-track", "topic", "origin/topic");
        const fresh = await branchCommands();
        await fresh.run("intelligit.updateBranch", { branch: fresh.row("topic", false) });

        expect([...ui.errors, ...ui.warnings]).toHaveLength(5);
        for (const message of [...ui.errors, ...ui.warnings]) expect(message).toContain(AMBIGUOUS);
        expect(ui.questions, "nothing is asked before the refusal").toEqual([]);
        expect(git(origin, "for-each-ref")).toBe(server);
        expect(git(mine, "rev-parse", "topic")).toBe(git(mine, "rev-parse", "origin/topic"));
        expect(git(mine, "log", "-1", "--format=%s", "main")).toBe("base");
    });
});

describe("A remote with Git's default fetch setting, with real Git (#592)", () => {
    beforeEach(() => clones("+refs/heads/*:refs/remotes/origin/*"));

    it("control: deletes the server branch of the list name, as before", async () => {
        const team = onServer("team/topic");
        const { run, row } = await branchCommands();

        await run("intelligit.deleteBranch", { branch: row("origin/topic", true) });

        expect(ui.errors).toEqual([]);
        expect(ui.questions).toEqual(["Delete branch origin/topic?"]);
        expect(onServer("topic")).toBe("");
        expect(onServer("team/topic")).toBe(team);
    });

    it("does not pull the current branch when its tracking setting names two branches", async () => {
        git(mine, "config", "--add", "branch.main.merge", "refs/heads/topic");
        authorPushes("main");
        const before = git(mine, "for-each-ref");
        const { run, row } = await branchCommands();

        await run("intelligit.updateBranch", { branch: row("main", false) });
        await run("intelligit.checkoutAndUpdate", { branch: row("main", false) });

        const refusal =
            "The tracking setting of 'main' does not name exactly one branch on a remote, so IntelliGit cannot tell which branch on the server it is.";
        expect(ui.errors).toEqual([`Update failed: ${refusal}`]);
        expect(ui.warnings).toEqual([refusal]);
        expect(git(mine, "for-each-ref"), "nothing was fetched or pulled").toBe(before);
    });

    it("pulls the current branch when its tracking setting names one branch twice", async () => {
        git(mine, "config", "--add", "branch.main.merge", "refs/heads/main");
        const tip = authorPushes("main");
        const { run, row } = await branchCommands();

        await run("intelligit.updateBranch", { branch: row("main", false) });

        expect(ui.errors).toEqual([]);
        expect(git(mine, "rev-parse", "main")).toBe(tip);
    });
});

describe("A remote with a slash in its name, with real Git (#569)", () => {
    beforeEach(() => {
        clones("+refs/heads/*:refs/remotes/origin/*");
        git(mine, "remote", "add", "team/sub", origin);
        git(mine, "fetch", "-q", "team/sub");
    });

    /** The user's clone as the extension reads it. */
    const gitOps = (): GitOps => new GitOps(new GitExecutor(mine, undefined, gitEnv));

    /** Checks out `local`, tracking `topic` on the remote `team/sub`, with one new commit. */
    function workOnTopic(local: string): string {
        git(mine, "checkout", "-q", "--no-track", "-b", local, "team/sub/topic");
        git(mine, "config", `branch.${local}.remote`, "team/sub");
        git(mine, "config", `branch.${local}.merge`, "refs/heads/topic");
        return commit(mine, "work.txt", `work on ${local}`);
    }

    /** Adds a remote `team` beside `team/sub`, through config: newer Git refuses `remote add` here. */
    function addTeamRemote(): string {
        const team = path.join(base, "team.git");
        git(base, "init", "-q", "--bare", "team.git");
        git(mine, "config", "remote.team.url", team);
        git(mine, "config", "remote.team.fetch", "+refs/heads/*:refs/remotes/team/*");
        return team;
    }

    it("lists the remote's branches under its own name", async () => {
        const { row } = await branchCommands();

        expect(row("team/sub/topic", true).remote).toBe("team/sub");
    });

    it("deletes the branch on that remote", async () => {
        const team = onServer("team/topic");
        const { run, row } = await branchCommands();

        await run("intelligit.deleteBranch", { branch: row("team/sub/topic", true) });

        expect(ui.errors).toEqual([]);
        expect(ui.questions).toEqual(["Delete branch team/sub/topic?"]);
        expect(onServer("topic")).toBe("");
        expect(onServer("team/topic")).toBe(team);
    });

    it.each(["intelligit.checkout", "intelligit.checkoutAndUpdate"])(
        "%s makes the local branch topic that tracks team/sub/topic",
        async (id) => {
            const { run, row } = await branchCommands();

            await run(id, { branch: row("team/sub/topic", true) });

            expect(ui.errors).toEqual([]);
            expect(git(mine, "branch", "--show-current")).toBe("topic");
            expect(git(mine, "rev-parse", "--symbolic-full-name", "topic@{upstream}")).toBe(
                "refs/remotes/team/sub/topic",
            );
        },
    );

    /** A local topic beside the row team/sub/topic, tracking `merge` on `remote`. */
    function localTopicTracking(remote: string, merge: string): void {
        git(mine, "branch", "-q", "--no-track", "topic", "team/sub/topic");
        git(mine, "config", "branch.topic.remote", remote);
        git(mine, "config", "branch.topic.merge", merge);
    }

    it("Checkout and Update refuses a local topic that tracks sub/topic on 'team', not the row's branch", async () => {
        const team = addTeamRemote();
        git(mine, "push", "-q", team, "main:refs/heads/sub/topic");
        localTopicTracking("team", "refs/heads/sub/topic");
        const before = git(mine, "rev-parse", "topic");
        const { run, row } = await branchCommands();

        await run("intelligit.checkoutAndUpdate", { branch: row("team/sub/topic", true) });

        expect([...ui.errors, ...ui.warnings]).toEqual([
            "The local branch 'topic' tracks another branch, not team/sub/topic. Use New Branch from team/sub/topic instead.",
        ]);
        expect(git(mine, "branch", "--show-current")).toBe("main");
        expect(git(mine, "rev-parse", "topic")).toBe(before);
    });

    it("Checkout and Update brings a local topic that tracks topic on 'team/sub', beside 'team'", async () => {
        addTeamRemote();
        localTopicTracking("team/sub", "refs/heads/topic");
        const tip = authorPushes("topic");
        const { run, row } = await branchCommands();

        await run("intelligit.checkoutAndUpdate", { branch: row("team/sub/topic", true) });

        expect(ui.errors).toEqual([]);
        expect(git(mine, "branch", "--show-current")).toBe("topic");
        expect(git(mine, "rev-parse", "topic")).toBe(tip);
    });

    it("Commit and Push pushes the checked-out branch to that remote", async () => {
        workOnTopic("topic");
        writeFileSync(path.join(mine, "more.txt"), "more\n");
        git(mine, "add", "--", "more.txt");

        await gitOps().commitAndPush("more work");

        expect(onServer("topic")).toBe(git(mine, "rev-parse", "HEAD"));
    });

    it("Push sends a branch named differently to that remote, not to a remote 'team'", async () => {
        const team = addTeamRemote();
        const tip = workOnTopic("work");

        await gitOps().push();

        expect(git(team, "for-each-ref")).toBe("");
        expect(onServer("topic")).toBe(tip);
    });

    it("Push sends a branch that tracks sub/topic on 'team' to 'team', though its upstream reads team/sub/topic", async () => {
        const team = addTeamRemote();
        git(mine, "checkout", "-q", "--no-track", "-b", "work", "team/sub/topic");
        git(mine, "config", "branch.work.remote", "team");
        git(mine, "config", "branch.work.merge", "refs/heads/sub/topic");
        const tip = commit(mine, "work.txt", "work for team");
        const plain = onServer("topic");
        const { row } = await branchCommands();

        await gitOps().push();

        expect(row("work", false)).toMatchObject({ upstream: "team/sub/topic", remote: "team" });
        expect(onServer("topic"), "nothing went to team/sub").toBe(plain);
        expect(git(team, "rev-parse", "refs/heads/sub/topic")).toBe(tip);
    });
});
