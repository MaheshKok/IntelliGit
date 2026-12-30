import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeScratchDirectoriesSync } from "../../helpers/scratchDirectories";

// The Tags section against real Git and a bare origin: what the list reads, the history filter
// a tag sets, and every tag action, for annotated and lightweight tags.

const ui = vi.hoisted(() => ({
    errors: [] as string[],
    warnings: [] as string[],
    infos: [] as string[],
    /** Modal questions with their detail. */
    questions: [] as string[],
    /** The button pressed on each modal question, in order; none means it was dismissed. */
    answers: [] as Array<string | undefined>,
    /** Runs while a modal question is open, as another process could. */
    whileAsking: undefined as (() => void) | undefined,
    /** The button pressed on the note after a delete. */
    noteAnswer: undefined as string | undefined,
    /** Keeps the note after a delete open until `releaseNote` is called, as an unread note stays. */
    holdNote: false,
    releaseNote: undefined as ((answer?: string) => void) | undefined,
    /** Buttons each note offered. */
    notes: [] as Array<{ message: string; buttons: string[] }>,
    input: undefined as string | undefined,
    pick: undefined as string | undefined,
    picks: [] as Array<{ items: string[]; placeHolder?: string }>,
}));

vi.mock("vscode", () => ({
    l10n: {
        t: (message: string, args?: Record<string, unknown>) =>
            message.replace(/\{(\w+)\}/g, (_match, key: string) => String(args?.[key] ?? "")),
    },
    window: {
        showErrorMessage: async (message: string) => void ui.errors.push(message),
        showWarningMessage: async (message: string, ...rest: unknown[]) => {
            const options = rest.find((item) => typeof item === "object") as
                { modal?: boolean; detail?: string } | undefined;
            if (!options?.modal) {
                ui.warnings.push(message);
                return undefined;
            }
            ui.questions.push([message, options.detail].filter(Boolean).join("\n"));
            ui.whileAsking?.();
            return ui.answers.shift();
        },
        showInformationMessage: async (message: string, ...buttons: string[]) => {
            ui.notes.push({ message, buttons });
            if (ui.holdNote) return new Promise((resolve) => (ui.releaseNote = resolve));
            return ui.noteAnswer;
        },
        showInputBox: async () => ui.input,
        showQuickPick: async (items: string[], options?: { placeHolder?: string }) => {
            ui.picks.push({ items, placeHolder: options?.placeHolder });
            return ui.pick;
        },
        createOutputChannel: () => ({ appendLine: () => undefined }),
    },
}));

vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: async (_title: string, task: () => Promise<unknown>) => task(),
    showTimedInformationMessage: (message: string) => void ui.infos.push(message),
    showTimedWarningMessage: (message: string) => void ui.warnings.push(message),
}));

import { GitExecutor } from "../../../src/git/executor";
import { GitOps } from "../../../src/git/operations";
import { runTagAction, type TagCommandDeps } from "../../../src/commands/tagCommands";
import type { TagAction } from "../../../src/webviews/protocol/tags";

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

/** Commits one file at a fixed date, so tag dates sort predictably, and returns the commit. */
function commitAt(repo: string, file: string, message: string, day: number): string {
    writeFileSync(path.join(repo, file), `${message}\n`);
    git(repo, "add", "--", file);
    const when = `@${1_767_225_600 + day * 86_400} +0000`;
    execFileSync("git", ["commit", "-qm", message], {
        cwd: repo,
        env: {
            ...gitEnv,
            GIT_AUTHOR_DATE: when,
            GIT_COMMITTER_DATE: when,
            GIT_AUTHOR_NAME: "T",
            GIT_AUTHOR_EMAIL: "t@example.com",
            GIT_COMMITTER_NAME: "T",
            GIT_COMMITTER_EMAIL: "t@example.com",
        },
        stdio: "ignore",
    });
    return git(repo, "rev-parse", "HEAD");
}

/** Creates an annotated tag whose tagger date is `day`. */
function annotatedTag(repo: string, name: string, target: string, day: number): void {
    const when = `@${1_767_225_600 + day * 86_400} +0000`;
    execFileSync("git", ["tag", "-a", name, "-m", `release ${name}`, target], {
        cwd: repo,
        env: {
            ...gitEnv,
            GIT_COMMITTER_DATE: when,
            GIT_COMMITTER_NAME: "T",
            GIT_COMMITTER_EMAIL: "t@example.com",
        },
        stdio: "ignore",
    });
}

/** The object a ref holds in `repo`, or "" when it has none. */
function refIn(repo: string, ref: string): string {
    return git(repo, "for-each-ref", "--format=%(objectname)", ref);
}

let base: string;
let origin: string;
let mine: string;
let gitOps: GitOps;
let first: string;
let second: string;
let third: string;
const diffs: string[] = [];
const refreshes = { count: 0, fail: false };
/** Whether an Undo Commit or similar into a changelist is left unfinished. */
const changelists = { pending: false };
/** The follow-up turns a note's choice took in the repository's click queue. */
const turns: Promise<void>[] = [];

/** Waits for the one follow-up the note after a delete started; the delete returns before it. */
async function followUp(): Promise<void> {
    await vi.waitFor(() =>
        expect(turns, "the note's choice must take its own turn in the click queue").toHaveLength(
            1,
        ),
    );
    await Promise.all(turns);
}

function deps(): TagCommandDeps {
    const executor = new GitExecutor(mine, undefined, gitEnv);
    return {
        executor,
        gitOps,
        changelists: {
            connect: async () => undefined,
            get: () => (changelists.pending ? { pendingTargetOperation: {} } : {}) as never,
        },
        refresh: async () => {
            refreshes.count += 1;
            if (refreshes.fail) throw new Error("refresh failed");
        },
        openConflictSession: async () => undefined,
        refreshConflictUi: async () => undefined,
        showDiffWithWorkingTree: async (tagName) => void diffs.push(tagName),
        inClickOrder: (work) => {
            const turn = work();
            turns.push(turn);
            return turn;
        },
    };
}

function run(action: TagAction, tagName: string, seenCurrentBranch?: string): Promise<void> {
    return runTagAction(deps(), {
        action,
        tagName,
        ...(seenCurrentBranch === undefined ? {} : { seenCurrentBranch }),
    });
}

beforeEach(() => {
    base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "intelligit-tags-")));
    origin = path.join(base, "origin.git");
    mine = path.join(base, "mine");
    git(base, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(base, "clone", "-q", origin, "mine");
    git(mine, "config", "user.name", "T");
    git(mine, "config", "user.email", "t@example.com");
    git(mine, "config", "commit.gpgsign", "false");
    git(mine, "config", "tag.gpgsign", "false");
    first = commitAt(mine, "a.txt", "first", 0);
    second = commitAt(mine, "b.txt", "second", 1);
    git(mine, "push", "-q", "-u", "origin", "main");
    git(mine, "checkout", "-q", "-b", "side", first);
    third = commitAt(mine, "c.txt", "third on side", 3);
    git(mine, "checkout", "-q", "main");
    // Lightweight on the first commit (day 0), annotated on the second (tagged on day 2), and a
    // slash-named lightweight tag on the side branch (day 3).
    git(mine, "tag", "v1.0", first);
    annotatedTag(mine, "v2.0", second, 2);
    git(mine, "tag", "release/side", third);
    gitOps = new GitOps(new GitExecutor(mine, undefined, gitEnv));
    for (const list of [ui.errors, ui.warnings, ui.infos, ui.questions, ui.notes, ui.picks]) {
        list.length = 0;
    }
    ui.answers = [];
    ui.whileAsking = undefined;
    ui.noteAnswer = undefined;
    ui.holdNote = false;
    ui.releaseNote = undefined;
    turns.length = 0;
    ui.input = undefined;
    ui.pick = undefined;
    diffs.length = 0;
    refreshes.count = 0;
    refreshes.fail = false;
    changelists.pending = false;
});

afterEach(() => {
    removeScratchDirectoriesSync(base);
});

describe("tag reads, with real Git", () => {
    it("lists annotated and lightweight tags newest first, each with the commit it points to", async () => {
        const v2Object = refIn(mine, "refs/tags/v2.0");
        expect(v2Object).not.toBe(second);
        await expect(gitOps.listTagRefs()).resolves.toEqual({
            tags: [
                { name: "release/side", objectHash: third, hash: third, annotated: false },
                { name: "v2.0", objectHash: v2Object, hash: second, annotated: true },
                { name: "v1.0", objectHash: first, hash: first, annotated: false },
            ],
            truncated: false,
        });
    });

    it("keeps a tag of a tree, plain or annotated, with what it points at", async () => {
        const tree = git(mine, "rev-parse", "HEAD^{tree}").trim();
        git(mine, "tag", "snapshot", tree);
        git(mine, "tag", "-a", "-m", "tree", "annotated-snapshot", tree);
        const { tags } = await gitOps.listTagRefs();
        expect(tags.filter((tag) => tag.name.endsWith("snapshot"))).toEqual([
            expect.objectContaining({ name: "annotated-snapshot", hash: tree, targetType: "tree" }),
            expect.objectContaining({ name: "snapshot", hash: tree, targetType: "tree" }),
        ]);
        await expect(gitOps.readTagRef("snapshot")).resolves.toMatchObject({ targetType: "tree" });
    });

    it("looks up exactly one tag", async () => {
        await expect(gitOps.readTagRef("v2.0")).resolves.toMatchObject({
            name: "v2.0",
            hash: second,
            annotated: true,
        });
        await expect(gitOps.readTagRef("release")).resolves.toBeUndefined();
    });

    it("shows a tag's history by its full ref even when a branch has the same name", async () => {
        git(mine, "branch", "v1.0", third);
        const commits = await gitOps.getLog(500, "refs/tags/v1.0");
        expect(commits.map((commit) => commit.hash)).toEqual([first]);
    });
});

describe("tag actions, with real Git and a bare origin", () => {
    it.each([
        "checkoutTag",
        "newBranchFromTag",
        "showTagDiffWithWorkingTree",
        "mergeTagIntoCurrent",
    ] as const)(
        "refuses %s for a tag of a tree instead of calling the tag gone",
        async (action) => {
            const head = git(mine, "rev-parse", "HEAD").trim();
            git(mine, "tag", "snapshot", "HEAD^{tree}");
            ui.input = "from-snapshot";
            await run(action, "snapshot", "main");
            expect(ui.errors, "a tag of a tree is there, it only names no commit").toEqual([
                "Tag snapshot points at no commit, so it cannot be checked out, compared or merged.",
            ]);
            expect(ui.questions).toEqual([]);
            expect(diffs).toEqual([]);
            expect(git(mine, "rev-parse", "HEAD").trim()).toBe(head);
            expect(git(mine, "branch", "--list", "from-snapshot")).toBe("");
        },
    );

    it("pushes refs/tags/<name> to the only remote, annotated tags with their tag object", async () => {
        await run("pushTag", "v2.0");
        expect(refIn(origin, "refs/tags/v2.0")).toBe(refIn(mine, "refs/tags/v2.0"));
        expect(ui.infos).toEqual(["Pushed tag v2.0 to origin."]);
        expect(ui.picks).toEqual([]);

        await run("pushTag", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0")).toBe(first);
    });

    it("pushes only the chosen tag, even where push.followTags is set", async () => {
        // An annotated tag on a commit the pushed tag reaches, which push.followTags would send.
        annotatedTag(mine, "v0.9", first, 0);
        git(mine, "config", "push.followTags", "true");
        await run("pushTag", "v2.0");
        expect(refIn(origin, "refs/tags/v2.0")).toBe(refIn(mine, "refs/tags/v2.0"));
        expect(refIn(origin, "refs/tags/v0.9")).toBe("");
    });

    it("asks which remote to push to when there are several, origin first", async () => {
        git(base, "init", "-q", "--bare", "-b", "main", "backup.git");
        git(mine, "remote", "add", "backup", path.join(base, "backup.git"));
        ui.pick = "backup";
        await run("pushTag", "v1.0");
        expect(ui.picks).toEqual([
            { items: ["origin", "backup"], placeHolder: "Push tag v1.0 to which remote?" },
        ]);
        expect(refIn(path.join(base, "backup.git"), "refs/tags/v1.0")).toBe(first);
        expect(refIn(origin, "refs/tags/v1.0")).toBe("");

        // Dismissing the pick pushes nothing.
        ui.pick = undefined;
        await run("pushTag", "v2.0");
        expect(refIn(origin, "refs/tags/v2.0")).toBe("");
    });

    it("reports Git's refusal when the remote has another tag of that name", async () => {
        git(mine, "push", "-q", "origin", `${second}:refs/tags/v1.0`);
        await run("pushTag", "v1.0");
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toMatch(/^Push failed: /);
        expect(refIn(origin, "refs/tags/v1.0")).toBe(second);
    });

    it("asks which remote whenever there are several, even if only one has a name it can pass", async () => {
        git(base, "init", "-q", "--bare", "-b", "main", "team.git");
        git(mine, "remote", "add", "team/private", path.join(base, "team.git"));
        await run("pushTag", "v1.0");
        expect(ui.picks, "two remotes exist, so Push must ask instead of choosing").toEqual([
            { items: ["origin"], placeHolder: "Push tag v1.0 to which remote?" },
        ]);
        expect(refIn(origin, "refs/tags/v1.0")).toBe("");
    });

    it("pushes the tag's own object even when another tag is named like that object's id", async () => {
        git(mine, "tag", first, third);
        await run("pushTag", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0"), "the object v1.0 holds, not the tag named so").toBe(
            first,
        );
    });

    /** Every ref in `repo` with the object it names, to show a push changed none of them. */
    function allRefs(repo: string): string {
        return git(repo, "for-each-ref", "--format=%(refname) %(objectname)");
    }

    // Each of these fetch settings once made Git delete a local tag along with the server's, when
    // the push went to the remote by name (checked by hand with Git 2.54).
    it.each([
        { rules: ["+refs/*:refs/*"], pushed: "v1.0", local: [] },
        { rules: ["+refs/tags/*:refs/tags/*"], pushed: "v1.0", local: [] },
        {
            rules: ["+refs/tags/*:refs/tags/archive/*", "^refs/tags/v1.0"],
            pushed: "v1.0",
            local: ["refs/tags/archive/v1.0"],
        },
        {
            rules: ["+refs/tags/*:refs/tags/archive/*", "^refs/tags/archive/v1.0"],
            pushed: "v1.0",
            local: ["refs/tags/archive/v1.0"],
        },
        { rules: ["+refs/tags/*:refs/tags/*", "^refs/tags/v1.0"], pushed: "v1.0", local: [] },
        {
            rules: ["+refs/tags/*:refs/tags/archive/*", "^refs/tags/v1.0"],
            pushed: "archive/v1.0",
            local: ["refs/tags/archive/archive/v1.0"],
        },
        {
            rules: [
                "+refs/tags/*:refs/tags/*",
                "refs/tags/v1.0:refs/tags/latest",
                "^refs/tags/v1.*",
            ],
            pushed: "latest",
            local: [],
        },
        { rules: ["+refs/tags/*:refs/tags/*", "^@"], pushed: "v1.0", local: [] },
        { rules: ["+refs/tags/*:refs/tags/*"], pushed: "v$$", local: [] },
        {
            rules: ["refs/tags/v2.0:refs/tags/keep\u00a0"],
            pushed: "v2.0",
            local: ["refs/tags/keep\u00a0"],
        },
        {
            rules: ["refs/tags/v2.0:", "+refs/tags/*:refs/tags/*"],
            pushed: "v2.0",
            local: [],
        },
    ])(
        "Delete on Server never deletes a local ref, with fetch rules $rules and tag $pushed",
        async ({ rules, pushed, local }) => {
            if (!refIn(mine, `refs/tags/${pushed}`)) git(mine, "tag", pushed, first);
            for (const ref of local) git(mine, "update-ref", ref, first);
            git(mine, "push", "-q", "origin", `refs/tags/${pushed}`);
            git(mine, "config", "--unset-all", "remote.origin.fetch");
            for (const rule of rules) git(mine, "config", "--add", "remote.origin.fetch", rule);
            const before = allRefs(mine);
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", pushed);
            expect(ui.errors).toEqual([]);
            expect(refIn(origin, `refs/tags/${pushed}`), "the server's tag is deleted").toBe("");
            expect(allRefs(mine), "every local ref stays, as the question says").toBe(before);
        },
    );

    it("refuses Delete on Server from the note when the tag is back here, and pushes nothing", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        ui.holdNote = true;
        ui.answers = ["Delete", "Delete on Server"];
        await run("deleteTag", "v1.0");
        await vi.waitFor(() => expect(ui.releaseNote).toBeDefined());
        // Restored by hand while the note was still open.
        git(mine, "tag", "v1.0", first);
        ui.releaseNote?.("Delete on Server");
        await followUp();
        expect(ui.errors).toEqual([
            "Tag v1.0 exists in this repository again. Nothing was deleted on origin.",
        ]);
        expect(ui.questions, "no Delete on Server question").toHaveLength(1);
        expect(refIn(origin, "refs/tags/v1.0"), "the server keeps the tag").toBe(first);
        expect(refIn(mine, "refs/tags/v1.0")).toBe(first);
    });

    it("refuses Delete on Server when the tag is fetched back while its question is open", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        let asked = 0;
        // The second question is Delete on Server's; another terminal fetches the tag back then.
        ui.whileAsking = () => {
            asked += 1;
            if (asked === 2) git(mine, "tag", "v1.0", first);
        };
        ui.answers = ["Delete", "Delete on Server"];
        ui.noteAnswer = "Delete on Server";
        await run("deleteTag", "v1.0");
        await followUp();
        expect(asked).toBe(2);
        expect(ui.errors).toEqual([
            "Tag v1.0 exists in this repository again. Nothing was deleted on origin.",
        ]);
        expect(refIn(origin, "refs/tags/v1.0"), "the server keeps the tag").toBe(first);
        expect(
            refIn(mine, "refs/tags/v1.0"),
            "the tag fetched back during the question stays",
        ).toBe(first);
    });

    it("deletes the tag at every push URL of the remote, in order", async () => {
        const other = path.join(base, "other.git");
        git(base, "init", "-q", "--bare", "-b", "main", "other.git");
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "push", "-q", other, "refs/tags/v1.0");
        git(mine, "config", "--add", "remote.origin.pushurl", origin);
        git(mine, "config", "--add", "remote.origin.pushurl", other);
        git(mine, "config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*");
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toEqual([]);
        expect(refIn(origin, "refs/tags/v1.0"), "the first push URL loses the tag").toBe("");
        expect(refIn(other, "refs/tags/v1.0"), "the second push URL loses the tag").toBe("");
        expect(refIn(mine, "refs/tags/v1.0")).toBe(first);
    });

    it.each([
        { case: "lacks the tag", serverTag: () => "" },
        { case: "has it moved", serverTag: () => second },
    ])(
        "names where the tag was deleted and where not, when the second push URL $case",
        async ({ serverTag }) => {
            const other = path.join(base, "other.git");
            git(base, "init", "-q", "--bare", "-b", "main", "other.git");
            git(mine, "push", "-q", "origin", "refs/tags/v1.0");
            if (serverTag()) git(mine, "push", "-q", other, `${serverTag()}:refs/tags/v1.0`);
            git(mine, "config", "--add", "remote.origin.pushurl", origin);
            git(mine, "config", "--add", "remote.origin.pushurl", other);
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", "v1.0");
            expect(refIn(origin, "refs/tags/v1.0"), "the first push URL loses the tag").toBe("");
            expect(refIn(other, "refs/tags/v1.0")).toBe(serverTag());
            expect(ui.infos, "no success note for a partial delete").toEqual([]);
            expect(ui.errors).toHaveLength(1);
            expect(ui.errors[0]).toContain(
                `Deleted tag v1.0 at ${origin}, but not at every address of origin:`,
            );
            expect(ui.errors[0]).toContain(`${other}: [rejected] (stale info)`);
        },
    );

    it("keeps the settings the extension host already passes to Git through GIT_CONFIG_COUNT", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        const alias = path.join(base, "alias.git");
        git(mine, "config", "remote.origin.url", alias);
        vi.stubEnv("GIT_CONFIG_COUNT", "1");
        vi.stubEnv("GIT_CONFIG_KEY_0", `url.${origin}.insteadOf`);
        vi.stubEnv("GIT_CONFIG_VALUE_0", alias);
        try {
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", "v1.0");
        } finally {
            vi.unstubAllEnvs();
        }
        expect(ui.errors).toEqual([]);
        expect(refIn(origin, "refs/tags/v1.0"), "the inherited insteadOf still applies").toBe("");
    });

    it("names where the tag was deleted when Git cannot reach the next push URL", async () => {
        const missing = path.join(base, "missing.git");
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "config", "--add", "remote.origin.pushurl", origin);
        git(mine, "config", "--add", "remote.origin.pushurl", missing);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0"), "the first push URL loses the tag").toBe("");
        expect(ui.infos).toEqual([]);
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toContain(
            `Deleted tag v1.0 at ${origin}, but not at every address of origin:`,
        );
        expect(ui.errors[0]).toContain(`'${missing}' does not appear to be a git repository`);
    });

    it("refuses to delete a server tag that someone moved, and deletes nothing", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(origin, "update-ref", "refs/tags/v1.0", second);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toMatch(/^Delete failed: .*stale info/s);
        expect(refIn(origin, "refs/tags/v1.0"), "the moved server tag stays").toBe(second);
    });

    it("deletes an annotated tag on the server, leased on the tag object", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v2.0");
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v2.0");
        expect(ui.errors).toEqual([]);
        expect(refIn(origin, "refs/tags/v2.0"), "the server's annotated tag is deleted").toBe("");
        expect(ui.infos).toEqual(["Deleted tag v2.0 on origin."]);
    });

    it("lets Git rewrite the address once, even when the result starts with the rewritten part again", async () => {
        const host = path.join(base, "host");
        mkdirSync(path.join(host, "team", "team"), { recursive: true });
        const servers = ["repo.git", "team/repo.git", "team/team/repo.git"].map((repo) =>
            path.join(host, repo),
        );
        for (const server of servers) {
            git(base, "init", "-q", "--bare", "-b", "main", server);
            git(mine, "push", "-q", server, "refs/tags/v1.0");
        }
        git(mine, "config", "remote.origin.url", servers[0]);
        git(mine, "config", `url.${host}/team/.insteadOf`, `${host}/`);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toEqual([]);
        expect(refIn(servers[1], "refs/tags/v1.0"), "the once-rewritten address").toBe("");
        expect(refIn(servers[2], "refs/tags/v1.0"), "never rewritten twice").toBe(first);
        expect(refIn(servers[0], "refs/tags/v1.0")).toBe(first);
    });

    it("deletes at the push URL itself, as a push to the remote does, even with pushInsteadOf for it", async () => {
        const [a, b] = ["a.git", "b.git"].map((name) => path.join(base, name));
        for (const server of [a, b]) {
            git(base, "init", "-q", "--bare", "-b", "main", server);
            git(mine, "push", "-q", server, "refs/tags/v1.0");
        }
        git(mine, "config", "remote.origin.pushurl", a);
        git(mine, "config", `url.${b}.pushInsteadOf`, a);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toEqual([]);
        expect(refIn(a, "refs/tags/v1.0"), "the push URL loses the tag").toBe("");
        expect(refIn(b, "refs/tags/v1.0"), "pushInsteadOf does not apply to a push URL").toBe(
            first,
        );
    });

    it("deletes on a remote whose name has a dot, not on the remote named like its start", async () => {
        const other = path.join(base, "other.git");
        git(base, "init", "-q", "--bare", "-b", "main", "other.git");
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "push", "-q", other, "refs/tags/v1.0");
        git(mine, "remote", "rename", "origin", "my.re");
        git(mine, "remote", "add", "my", other);
        ui.pick = "my.re";
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toEqual([]);
        expect(refIn(origin, "refs/tags/v1.0"), "my.re's server loses the tag").toBe("");
        expect(refIn(other, "refs/tags/v1.0"), "my's server keeps it").toBe(first);
        expect(refIn(mine, "refs/tags/v1.0")).toBe(first);
    });

    it("deletes on the remote named like the start of a dotted one, not on the dotted one", async () => {
        const other = path.join(base, "other.git");
        git(base, "init", "-q", "--bare", "-b", "main", "other.git");
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "push", "-q", other, "refs/tags/v1.0");
        git(mine, "remote", "rename", "origin", "my.re");
        git(mine, "remote", "add", "my", other);
        ui.pick = "my";
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toEqual([]);
        expect(refIn(other, "refs/tags/v1.0"), "my's server loses the tag").toBe("");
        expect(refIn(origin, "refs/tags/v1.0"), "my.re's server keeps it").toBe(first);
    });

    it("never deletes another server ref that Git would match for the tag's name", async () => {
        git(origin, "update-ref", "refs/heads/refs/tags/v1.0", first);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(
            refIn(origin, "refs/heads/refs/tags/v1.0"),
            "the server branch named like the tag stays",
        ).toBe(first);
        expect(ui.infos).toEqual([]);
        expect(ui.errors).toEqual([
            `Delete failed: ${origin}: Git would delete refs/heads/refs/tags/v1.0 there, not refs/tags/v1.0, so nothing was pushed there.`,
        ]);
    });

    it.each([
        { case: ".", address: () => "." },
        { case: "its path", address: () => mine },
        { case: "its .git folder", address: () => path.join(mine, ".git") },
        { case: "its file URL", address: () => `file://${mine}` },
    ])("refuses a push address that is this repository, given as $case", async ({ address }) => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "config", "remote.origin.pushurl", address());
        const before = allRefs(mine);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(allRefs(mine), "every local ref stays").toBe(before);
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toMatch(
            /^Delete failed: .+: it is this repository, so nothing was pushed there\.$/,
        );
        expect(refIn(origin, "refs/tags/v1.0")).toBe(first);
    });

    it("never deletes the branch a symbolic tag names, through a push address that is this repository", async () => {
        git(mine, "branch", "keeper", first);
        git(mine, "symbolic-ref", "refs/tags/link", "refs/heads/keeper");
        git(mine, "config", "remote.origin.pushurl", ".");
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "link");
        expect(refIn(mine, "refs/heads/keeper"), "the branch the tag names stays").toBe(first);
        expect(git(mine, "symbolic-ref", "refs/tags/link")).toBe("refs/heads/keeper");
        expect(ui.errors[0]).toContain("it is this repository, so nothing was pushed there.");
    });

    it("deletes at a server after a push address that is this repository, and says which is which", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "config", "--add", "remote.origin.pushurl", ".");
        git(mine, "config", "--add", "remote.origin.pushurl", origin);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0"), "the server loses the tag").toBe("");
        expect(refIn(mine, "refs/tags/v1.0"), "the local tag stays").toBe(first);
        expect(ui.errors).toEqual([
            `Deleted tag v1.0 at ${origin}, but not at every address of origin: .: it is this repository, so nothing was pushed there.`,
        ]);
    });

    it("still tries the next push URL after Git cannot reach one", async () => {
        const missing = path.join(base, "missing.git");
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "config", "--add", "remote.origin.pushurl", missing);
        git(mine, "config", "--add", "remote.origin.pushurl", origin);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0"), "the reachable URL after it loses the tag").toBe(
            "",
        );
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toContain(
            `Deleted tag v1.0 at ${origin}, but not at every address of origin: ${missing}: `,
        );
    });

    it("leaves a local tag deleted that another process removes during the push", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        const executor = new GitExecutor(mine, undefined, gitEnv);
        const original = executor.runBinary.bind(executor);
        vi.spyOn(executor, "runBinary").mockImplementation((args, ...rest) => {
            if (args[0] === "push" && !args.includes("--dry-run")) {
                git(mine, "update-ref", "-d", "refs/tags/v1.0");
            }
            return original(args, ...rest);
        });
        ui.answers = ["Delete on Server"];
        await runTagAction(
            { ...deps(), executor },
            { action: "deleteTagOnServer", tagName: "v1.0" },
        );
        expect(ui.errors).toEqual([]);
        expect(refIn(origin, "refs/tags/v1.0")).toBe("");
        expect(refIn(mine, "refs/tags/v1.0"), "the other process's delete stands").toBe("");
    });

    it("shows no user, password, query or fragment of an address", async () => {
        const secret = "https://fakeuser:fakepass@127.0.0.1:1/repo.git?token=FAKE_VALUE#frag";
        git(mine, "config", "remote.origin.pushurl", secret);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toContain("https://127.0.0.1:1/repo.git");
        for (const part of ["fakeuser", "fakepass", "token", "FAKE_VALUE", "frag"]) {
            expect(ui.errors[0], `no ${part} in the message`).not.toContain(part);
        }
    });

    it("refuses when the server's annotated tag is another tag object on the same commit", async () => {
        annotatedTag(mine, "v2.0-other", second, 5);
        git(mine, "push", "-q", "origin", "refs/tags/v2.0-other:refs/tags/v2.0");
        const serverObject = refIn(origin, "refs/tags/v2.0");
        expect(serverObject).not.toBe(refIn(mine, "refs/tags/v2.0"));
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v2.0");
        expect(ui.errors[0]).toMatch(/^Delete failed: .*stale info/s);
        expect(refIn(origin, "refs/tags/v2.0"), "the other tag object stays").toBe(serverObject);
    });

    it("ignores the remote's push and mirror settings", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "config", "remote.origin.mirror", "true");
        git(mine, "config", "remote.origin.push", "refs/heads/*:refs/heads/*");
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toEqual([]);
        expect(refIn(origin, "refs/tags/v1.0")).toBe("");
        expect(refIn(origin, "refs/heads/side"), "no other ref is pushed").toBe("");
    });

    it("goes on to the next push URL after the first refuses, and names both", async () => {
        const other = path.join(base, "other.git");
        git(base, "init", "-q", "--bare", "-b", "main", "other.git");
        // Only the second URL has the tag, so the lease refuses the delete at the first.
        git(mine, "push", "-q", other, "refs/tags/v1.0");
        git(mine, "config", "--add", "remote.origin.pushurl", origin);
        git(mine, "config", "--add", "remote.origin.pushurl", other);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(other, "refs/tags/v1.0"), "the URL after the refusal loses the tag").toBe("");
        expect(ui.errors).toEqual([
            `Deleted tag v1.0 at ${other}, but not at every address of origin: ${origin}: [rejected] (stale info)`,
        ]);
    });

    it("runs every Git command of the delete in the repository the action started in", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        // Relative, so it names another place from any other working directory.
        git(mine, "config", "remote.origin.pushurl", "../origin.git");
        const elsewhere = path.join(base, "nested", "elsewhere");
        mkdirSync(elsewhere, { recursive: true });
        git(elsewhere, "init", "-q");
        const executor = new GitExecutor(mine, undefined, gitEnv);
        const gate = executor.runWithinMutationGate.bind(executor);
        vi.spyOn(executor, "runWithinMutationGate").mockImplementation((operation) =>
            gate((run) => {
                // Another repository is selected while the delete holds the gate.
                executor.setRoot(elsewhere);
                return operation(run);
            }),
        );
        ui.answers = ["Delete on Server"];
        await runTagAction(
            { ...deps(), executor },
            { action: "deleteTagOnServer", tagName: "v1.0" },
        );
        expect(ui.errors).toEqual([]);
        expect(refIn(origin, "refs/tags/v1.0"), "the address read from the first repository").toBe(
            "",
        );
    });

    it("passes the remote's address to Git in its environment, never in a push's arguments", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        const executor = new GitExecutor(mine, undefined, gitEnv);
        const runBinary = vi.spyOn(executor, "runBinary");
        ui.answers = ["Delete on Server"];
        await runTagAction(
            { ...deps(), executor },
            { action: "deleteTagOnServer", tagName: "v1.0" },
        );
        expect(refIn(origin, "refs/tags/v1.0")).toBe("");
        const pushes = runBinary.mock.calls.filter(([args]) => args[0] === "push");
        expect(pushes, "a dry run, then the push").toHaveLength(2);
        for (const [args, options] of pushes) {
            expect(args.join(" "), "no address in the arguments").not.toContain(origin);
            expect(
                Object.values(options?.env ?? {}),
                "the address is in the environment",
            ).toContain(origin);
        }
    });

    it("refuses Delete on Server for a remote with no URL", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "config", "--unset", "remote.origin.url");
        await run("deleteTagOnServer", "v1.0");
        expect(ui.questions).toEqual([]);
        expect(ui.errors).toEqual(["Remote origin has no URL to push to. Nothing was deleted."]);
        expect(refIn(origin, "refs/tags/v1.0")).toBe(first);
    });

    it.each(["checkoutTag", "pushTag", "deleteTag"] as const)(
        "refuses %s when the tag was moved after its row was shown",
        async (action) => {
            const shown = refIn(mine, "refs/tags/v1.0");
            git(mine, "tag", "-f", "v1.0", second);
            ui.answers = ["Checkout", "Delete"];
            await runTagAction(deps(), { action, tagName: "v1.0", seenObjectHash: shown });
            expect(ui.errors, "the tag now names another object than the row showed").toEqual([
                "Tag v1.0 has changed since the list was shown. Refresh the repository and try again.",
            ]);
            expect(ui.questions).toEqual([]);
            expect(refIn(mine, "refs/tags/v1.0")).toBe(second);
            expect(refIn(origin, "refs/tags/v1.0")).toBe("");
            expect(git(mine, "rev-parse", "HEAD").trim()).toBe(second);
        },
    );

    it("acts on a tag that still names the object its row showed", async () => {
        ui.answers = ["Delete"];
        await runTagAction(deps(), {
            action: "deleteTag",
            tagName: "v1.0",
            seenObjectHash: refIn(mine, "refs/tags/v1.0").toUpperCase(),
        });
        expect(refIn(mine, "refs/tags/v1.0")).toBe("");
        // Its note is detached; let it settle before the repository is removed.
        await vi.waitFor(() => expect(ui.notes).toHaveLength(1));
    });

    it("still deletes on the server after a local delete, when the fetch mapping has no local tag left", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*");
        ui.answers = ["Delete", "Delete on Server"];
        ui.noteAnswer = "Delete on Server";
        await run("deleteTag", "v1.0");
        await followUp();
        expect(refIn(origin, "refs/tags/v1.0")).toBe("");
        expect(ui.errors).toEqual([]);
    });

    it("deletes only the local tag after a question, then restores exactly the tag object", async () => {
        const object = refIn(mine, "refs/tags/v2.0");
        git(mine, "push", "-q", "origin", "refs/tags/v2.0");
        ui.answers = ["Delete"];
        ui.noteAnswer = "Restore";
        await run("deleteTag", "v2.0");
        await followUp();

        expect(ui.questions).toEqual([
            "Delete tag v2.0?\nOnly the local tag is deleted. A remote that has the tag keeps it until you delete it on the server.",
        ]);
        expect(ui.notes).toEqual([
            { message: "Deleted tag v2.0", buttons: ["Restore", "Delete on Server"] },
        ]);
        // Restore puts the annotated tag back, not a lightweight tag on its commit.
        expect(refIn(mine, "refs/tags/v2.0")).toBe(object);
        expect(git(mine, "cat-file", "-t", "refs/tags/v2.0")).toBe("tag");
        expect(refIn(origin, "refs/tags/v2.0")).toBe(object);
        expect(ui.infos).toEqual(["Restored v2.0"]);
    });

    // The delete runs in the repository's click queue (#548), which an unread note would hold.
    it("returns from Delete while its note is still open, and Restore then takes its own turn", async () => {
        ui.answers = ["Delete"];
        ui.holdNote = true;
        let returned = false;
        const action = run("deleteTag", "v1.0").then(() => {
            returned = true;
        });
        await vi.waitFor(() => expect(ui.notes).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(returned, "Delete must not wait for its note").toBe(true);
        expect(turns, "nothing runs in the queue before a choice").toEqual([]);

        ui.releaseNote?.("Restore");
        await action;
        await followUp();
        expect(refIn(mine, "refs/tags/v1.0")).toBe(first);
        expect(ui.infos).toEqual(["Restored v1.0"]);
    });

    it("deletes a symbolic tag itself, never the branch it names", async () => {
        git(mine, "symbolic-ref", "refs/tags/symbolic", "refs/heads/side");
        ui.answers = ["Delete"];
        await run("deleteTag", "symbolic");
        // The note reads the remotes after the delete returns; it must be done before cleanup.
        await vi.waitFor(() => expect(ui.notes).toHaveLength(1));
        expect(refIn(mine, "refs/tags/symbolic")).toBe("");
        expect(refIn(mine, "refs/heads/side")).toBe(third);
        expect(ui.errors).toEqual([]);
    });

    it("deletes the tag on the server from the note after a local delete", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        ui.answers = ["Delete", "Delete on Server"];
        ui.noteAnswer = "Delete on Server";
        await run("deleteTag", "v1.0");
        await followUp();

        expect(ui.questions[1]).toBe(
            `Delete tag v1.0 on origin?\nIntelliGit deletes refs/tags/v1.0 on origin only while it still points at ${first.slice(0, 8)}, the tag you have, and shows Git's refusal otherwise. Local tags are not changed.`,
        );
        expect(refIn(mine, "refs/tags/v1.0")).toBe("");
        expect(refIn(origin, "refs/tags/v1.0")).toBe("");
        expect(ui.infos).toEqual(["Deleted tag v1.0 on origin."]);
    });

    it("keeps the server's tag when it points elsewhere than the user's, and shows Git's refusal", async () => {
        // Someone moved the tag on the server since this clone fetched it.
        git(mine, "push", "-q", "origin", `${second}:refs/tags/v1.0`);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0")).toBe(second);
        expect(refIn(mine, "refs/tags/v1.0")).toBe(first);
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toMatch(/^Delete failed: .*stale info/s);
        expect(ui.infos).toEqual([]);
    });

    it("offers no Delete on Server after a local delete in a repository without remotes", async () => {
        git(mine, "remote", "remove", "origin");
        ui.answers = ["Delete"];
        await run("deleteTag", "v1.0");
        await vi.waitFor(() => expect(ui.notes).toHaveLength(1));
        expect(ui.notes).toEqual([{ message: "Deleted tag v1.0", buttons: ["Restore"] }]);
        expect(refIn(mine, "refs/tags/v1.0")).toBe("");
    });

    it("still offers Restore when the views cannot refresh after the delete", async () => {
        refreshes.fail = true;
        ui.answers = ["Delete"];
        ui.noteAnswer = "Restore";
        await run("deleteTag", "v1.0");
        await followUp();
        expect(ui.notes).toEqual([
            { message: "Deleted tag v1.0", buttons: ["Restore", "Delete on Server"] },
        ]);
        expect(refIn(mine, "refs/tags/v1.0")).toBe(first);
        expect(ui.infos).toEqual(["Restored v1.0"]);
        expect(ui.errors).toEqual([]);
    });

    it("keeps the tag when the question is dismissed", async () => {
        ui.answers = [undefined];
        await run("deleteTag", "v1.0");
        expect(refIn(mine, "refs/tags/v1.0")).toBe(first);
        expect(ui.notes).toEqual([]);
    });

    it("refuses to delete a tag that was moved while the question was open", async () => {
        ui.answers = ["Delete"];
        ui.whileAsking = () => git(mine, "tag", "-f", "v1.0", second);
        await run("deleteTag", "v1.0");
        expect(refIn(mine, "refs/tags/v1.0")).toBe(second);
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toMatch(/^Delete failed: /);
        expect(ui.notes).toEqual([]);
    });

    it("deletes the tag on the server without publishing other tags, even where push.followTags is set", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v2.0");
        annotatedTag(mine, "hidden", first, 0);
        git(mine, "config", "push.followTags", "true");
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v2.0");
        expect(refIn(origin, "refs/tags/v2.0")).toBe("");
        expect(refIn(origin, "refs/tags/hidden")).toBe("");
    });

    it("deletes on the server from the menu and keeps the local tag", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v2.0");
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v2.0");
        expect(refIn(origin, "refs/tags/v2.0")).toBe("");
        expect(refIn(mine, "refs/tags/v2.0")).not.toBe("");

        // Without the confirmation nothing is deleted on the server.
        git(mine, "push", "-q", "origin", "refs/tags/v2.0");
        ui.answers = [undefined];
        await run("deleteTagOnServer", "v2.0");
        expect(refIn(origin, "refs/tags/v2.0")).not.toBe("");
    });

    it("checks a tag out as a detached HEAD after the question", async () => {
        ui.answers = ["Checkout"];
        await run("checkoutTag", "v2.0");
        expect(ui.questions).toEqual(["Checkout tag v2.0? This creates a detached HEAD state."]);
        expect(git(mine, "rev-parse", "HEAD")).toBe(second);
        expect(git(mine, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
        expect(git(mine, "status")).toContain("HEAD detached at v2.0");
        expect(refreshes.count).toBe(1);
    });

    it("does not check out a tag once a rebase began while the question was open", async () => {
        ui.answers = ["Checkout"];
        ui.whileAsking = () => mkdirSync(path.join(mine, ".git", "rebase-merge"));
        await run("checkoutTag", "v2.0");
        expect(git(mine, "symbolic-ref", "--short", "HEAD")).toBe("main");
        expect(ui.errors).toEqual(["A rebase is in progress — continue or abort it first."]);
    });

    it("does not check out a tag that was moved while the question was open", async () => {
        ui.answers = ["Checkout"];
        ui.whileAsking = () => git(mine, "tag", "-f", "v2.0", first);
        await run("checkoutTag", "v2.0");
        expect(git(mine, "symbolic-ref", "--short", "HEAD")).toBe("main");
        expect(ui.errors).toEqual([
            "Tag v2.0 moved since you chose it. Refresh the repository and try again.",
        ]);
    });

    it("does not merge a tag once an operation into a changelist was left unfinished during the question", async () => {
        const head = git(mine, "rev-parse", "HEAD");
        ui.answers = ["Merge"];
        ui.whileAsking = () => void (changelists.pending = true);
        await run("mergeTagIntoCurrent", "release/side", "main");
        expect(git(mine, "rev-parse", "HEAD")).toBe(head);
        expect(ui.errors).toEqual([
            'An Undo Commit, Cherry-pick, Revert or Unshelve into a changelist is not finished yet. To finish or close it, run the command "Complete Uncommitted History Action".',
        ]);
    });

    it("checks out the tag, not a branch of the same name", async () => {
        git(mine, "branch", "v1.0", third);
        ui.answers = ["Checkout"];
        await run("checkoutTag", "v1.0");
        expect(git(mine, "rev-parse", "HEAD")).toBe(first);
    });

    it("creates and checks out a branch at the tag's commit", async () => {
        ui.input = "hotfix/from-tag";
        await run("newBranchFromTag", "v2.0");
        expect(git(mine, "symbolic-ref", "--short", "HEAD")).toBe("hotfix/from-tag");
        expect(git(mine, "rev-parse", "HEAD")).toBe(second);
    });

    it("merges a tag into the current branch with Git's tag merge message", async () => {
        ui.answers = ["Merge"];
        await run("mergeTagIntoCurrent", "release/side", "main");
        expect(git(mine, "log", "-1", "--format=%s")).toBe("Merge tag 'release/side'");
        expect(git(mine, "rev-parse", "HEAD^2")).toBe(third);
    });

    it.each([
        ["ends in a no-break space", "v1.0\u00a0"],
        ["is spelled like another commit's id", "<first>"],
    ])("merges the chosen tag when its name %s", async (_case, spelled) => {
        const name = spelled === "<first>" ? first : spelled;
        // v1.0 and the commit `first` are on main already; the chosen tag is on side.
        git(mine, "tag", name, third);
        ui.answers = ["Merge"];
        await run("mergeTagIntoCurrent", name, "main");
        expect(
            git(mine, "branch", "--contains", third, "--format=%(refname:short)").split("\n"),
            "main must now contain the commit the chosen tag points at",
        ).toContain("main");
    });

    it("refuses the merge once another branch is checked out than the menu named", async () => {
        git(mine, "checkout", "-q", "side");
        await run("mergeTagIntoCurrent", "v2.0", "main");
        expect(ui.questions).toEqual([]);
        expect(ui.warnings).toEqual([
            "'side' is checked out now, not 'main' as the menu showed, so nothing was changed.",
        ]);
        expect(git(mine, "rev-parse", "HEAD")).toBe(third);
    });

    it("opens the working-tree comparison for the tag", async () => {
        await run("showTagDiffWithWorkingTree", "release/side");
        expect(diffs).toEqual(["release/side"]);
    });

    it("reports a tag deleted since the list was shown instead of acting", async () => {
        git(mine, "tag", "-d", "v1.0");
        await run("pushTag", "v1.0");
        expect(ui.errors).toEqual([
            "Tag v1.0 no longer exists. Refresh the repository and try again.",
        ]);
        expect(refIn(origin, "refs/tags/v1.0")).toBe("");
    });
});
