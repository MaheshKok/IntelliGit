import { execFileSync, spawnSync } from "node:child_process";
import {
    chmodSync,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS,
    supportsUnreadableDirectories,
} from "../../helpers/platformCapabilities";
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

/** Writes an executable hook script. */
function hook(file: string, body: string): void {
    writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

/** The temporary remote's settings in each push a spied `runBinary` ran, real or dry, in order. */
function pushSettings(
    calls: Array<Parameters<GitExecutor["runBinary"]>>,
    dryRun: boolean,
): Array<Map<string, string>> {
    return calls
        .filter(([args]) => args[0] === "push" && args.includes("--dry-run") === dryRun)
        .map(([, options]) => {
            const env = options?.env ?? {};
            const settings = new Map<string, string>();
            for (const name of Object.keys(env).filter((key) =>
                key.startsWith("GIT_CONFIG_KEY_"),
            )) {
                const key = String(env[name]);
                if (!key.startsWith("remote.intelligit-delete-")) continue;
                settings.set(
                    key.split(".").slice(2).join("."),
                    String(env[name.replace("KEY", "VALUE")]),
                );
            }
            return settings;
        });
}

/** Replaces `relative` in `repo` with a link to `target`. */
function linkInto(repo: string, relative: string, target: string): void {
    const at = path.join(repo, relative);
    removeScratchDirectoriesSync(at);
    mkdirSync(path.dirname(at), { recursive: true });
    symlinkSync(target, at);
}

/** A path in this repository's Git folder. */
function mineGit(relative: string): string {
    return path.join(mine, ".git", relative);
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

    it("runs the pre-push hook with the remote's own name and address", async () => {
        const log = path.join(base, "pre-push-args.log");
        hook(path.join(mine, ".git", "hooks", "pre-push"), `echo "$1 $2" >> "${log}"`);
        await run("pushTag", "v1.0");
        expect(readFileSync(log, "utf8")).toBe(
            `origin ${git(mine, "config", "remote.origin.url").trim()}\n`,
        );
        expect(refIn(origin, "refs/tags/v1.0")).toBe(first);
    });

    it("pushes nothing when the pre-push hook refuses, and shows its refusal", async () => {
        hook(
            path.join(mine, ".git", "hooks", "pre-push"),
            'echo "no tags for $1 today" >&2\nexit 1',
        );
        await run("pushTag", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0"), "the server gets no tag").toBe("");
        expect(ui.infos).toEqual([]);
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toMatch(/^Push failed: /);
        expect(ui.errors[0]).toContain("no tags for origin today");
    });

    it("pushes to every push address of the remote, as a push to the remote does", async () => {
        git(base, "init", "-q", "--bare", "-b", "main", "mirror.git");
        git(mine, "config", "--add", "remote.origin.pushurl", origin);
        git(mine, "config", "--add", "remote.origin.pushurl", path.join(base, "mirror.git"));
        await run("pushTag", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0")).toBe(first);
        expect(refIn(path.join(base, "mirror.git"), "refs/tags/v1.0")).toBe(first);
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
        git(mine, "remote", "add", "team+private", path.join(base, "team.git"));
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
        const executor = new GitExecutor(mine, undefined, gitEnv);
        const runBinary = vi.spyOn(executor, "runBinary");
        ui.answers = ["Delete on Server"];
        await runTagAction(
            { ...deps(), executor },
            { action: "deleteTagOnServer", tagName: "v1.0" },
        );
        expect(ui.errors).toEqual([]);
        expect(ui.infos, "the note names every address").toEqual([
            `Deleted tag v1.0 on origin at ${origin}, ${other}.`,
        ]);
        expect(refIn(origin, "refs/tags/v1.0"), "the first push URL loses the tag").toBe("");
        expect(refIn(other, "refs/tags/v1.0"), "the second push URL loses the tag").toBe("");
        expect(refIn(mine, "refs/tags/v1.0")).toBe(first);
        expect(
            pushSettings(runBinary.mock.calls, false).map((settings) => settings.get("pushurl")),
            "the real pushes, in Git's order",
        ).toEqual([origin, other]);
    });

    it.each([
        {
            case: "a push URL Git rewrites with insteadOf",
            setup: ([a, b]: string[]) => {
                git(mine, "config", "--add", "remote.origin.url", a);
                git(mine, "config", "--add", "remote.origin.pushurl", "alias");
                git(mine, "config", `url.${b}.insteadOf`, "alias");
            },
        },
        {
            case: "a URL Git rewrites with pushInsteadOf",
            setup: ([, , c]: string[]) => {
                git(mine, "config", "--add", "remote.origin.url", "alias");
                git(mine, "config", `url.${c}.pushInsteadOf`, "alias");
            },
        },
        {
            case: "several URLs",
            setup: ([a, b]: string[]) => {
                git(mine, "config", "--add", "remote.origin.url", a);
                git(mine, "config", "--add", "remote.origin.url", b);
            },
        },
        {
            case: "URLs and a push URL",
            setup: ([a, b, c]: string[]) => {
                git(mine, "config", "--add", "remote.origin.url", a);
                git(mine, "config", "--add", "remote.origin.url", b);
                git(mine, "config", "--add", "remote.origin.pushurl", c);
            },
        },
        {
            case: "two URLs and pushInsteadOf for the first",
            setup: ([a, b, c]: string[]) => {
                git(mine, "config", "--add", "remote.origin.url", a);
                git(mine, "config", "--add", "remote.origin.url", b);
                git(mine, "config", `url.${c}.pushInsteadOf`, a);
            },
        },
        {
            case: "URLs reset by an empty one",
            setup: ([a, b, c]: string[]) => {
                for (const url of [a, b, "", c]) {
                    git(mine, "config", "--add", "remote.origin.url", url);
                }
            },
        },
        {
            case: "push URLs reset by an empty one",
            setup: ([a, b, c]: string[]) => {
                git(mine, "config", "--add", "remote.origin.url", a);
                for (const url of [b, "", c]) {
                    git(mine, "config", "--add", "remote.origin.pushurl", url);
                }
            },
        },
    ])("deletes at the same addresses as git push does, for $case", async ({ setup }) => {
        const servers = ["a.git", "b.git", "c.git"].map((name) => path.join(base, name));
        for (const server of servers) git(base, "clone", "-q", "--bare", mine, server);
        git(mine, "config", "--unset-all", "remote.origin.url");
        setup(servers);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toEqual([]);
        const ours = servers.map((server) => refIn(server, "refs/tags/v1.0") === "");
        for (const server of servers) git(server, "update-ref", "refs/tags/v1.0", first);
        git(mine, "push", "-q", "--no-verify", "origin", ":refs/tags/v1.0");
        const native = servers.map((server) => refIn(server, "refs/tags/v1.0") === "");
        expect(ours, "the servers that lose the tag, as with git push").toEqual(native);
        expect(refIn(mine, "refs/tags/v1.0")).toBe(first);
    });

    it("refuses an address Git would rewrite again, as the rule that stops that loses to it", async () => {
        const [a, z] = ["a.git", "z.git"].map((name) => path.join(base, name));
        for (const server of [a, z]) git(base, "clone", "-q", "--bare", mine, server);
        git(mine, "config", "remote.origin.pushurl", "alias");
        git(mine, "config", `url.${a}.insteadOf`, "alias");
        git(mine, "config", `url.${z}.insteadOf`, a);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toEqual([
            `Delete failed: ${a}: a url.<base>.insteadOf rule names this address, so Git would push elsewhere. Nothing was pushed there.`,
        ]);
        expect(refIn(a, "refs/tags/v1.0")).toBe(first);
        expect(refIn(z, "refs/tags/v1.0"), "no push to where the second rewrite leads").toBe(first);
    });

    it.each([
        {
            case: "the remote's protocol set to 0",
            setup: () => git(mine, "config", "protocol.version", "0"),
        },
        {
            case: "the remote's protocol set to 1",
            setup: () => git(mine, "config", "protocol.version", "1"),
        },
        {
            case: "the tag hidden from ls-remote",
            setup: () => git(origin, "config", "uploadpack.hideRefs", "refs/tags/v1.0"),
            reason: "Git could not show whether refs/tags/v1.0 there is a symbolic ref",
        },
    ])(
        "never deletes the branch a symbolic server tag names, with $case",
        async ({ setup, reason }) => {
            git(origin, "update-ref", "refs/heads/keeper", first);
            git(origin, "symbolic-ref", "refs/tags/v1.0", "refs/heads/keeper");
            setup();
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", "v1.0");
            expect(refIn(origin, "refs/heads/keeper"), "the server branch stays").toBe(first);
            expect(ui.infos).toEqual([]);
            expect(ui.errors).toHaveLength(1);
            expect(ui.errors[0]).toContain(
                reason ?? "refs/tags/v1.0 there points at refs/heads/keeper",
            );
        },
    );

    it("refuses where Git cannot speak protocol v2, which alone shows a symbolic tag", async () => {
        git(origin, "update-ref", "refs/heads/keeper", first);
        git(origin, "symbolic-ref", "refs/tags/v1.0", "refs/heads/keeper");
        // Git's simple SSH passes no environment, so it falls back to protocol v0.
        // Git runs the command through a shell, which would eat a Windows path's backslashes.
        const ssh = path.join(base, "ssh").replaceAll("\\", "/");
        hook(ssh, 'for last; do :; done\nexec sh -c "$last"');
        git(mine, "config", "remote.origin.pushurl", `somehost:${origin}`);
        ui.answers = ["Delete on Server"];
        await runTagAction(
            {
                ...deps(),
                executor: new GitExecutor(mine, undefined, {
                    ...gitEnv,
                    GIT_SSH_COMMAND: ssh,
                    GIT_SSH_VARIANT: "simple",
                }),
            },
            { action: "deleteTagOnServer", tagName: "v1.0" },
        );
        expect(refIn(origin, "refs/heads/keeper"), "the server branch stays").toBe(first);
        expect(ui.errors).toEqual([
            `Delete failed: somehost:${origin}: Git could not show whether refs/tags/v1.0 there is a symbolic ref, so nothing was pushed there.`,
        ]);
    });

    it("shows Git's error when it cannot list the server's tag", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        // The server's upload-pack fails on this, its receive-pack never reads it.
        git(origin, "config", "lsrefs.unborn", "bogus");
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0"), "the server keeps the tag").toBe(first);
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toContain("invalid value for 'lsrefs.unborn'");
    });

    it.each([
        { setting: "receivepack", value: "git --namespace=ns receive-pack", included: false },
        { setting: "receivepack", value: "git --namespace=ns receive-pack", included: true },
        { setting: "uploadpack", value: "git upload-pack", included: false },
        { setting: "vcs", value: "nosuch", included: false },
    ])(
        "refuses a remote that sets $setting, from an included file: $included",
        async ({ setting, value, included }) => {
            git(mine, "push", "-q", "origin", "refs/tags/v1.0");
            if (included) {
                const extra = path.join(base, "extra.cfg");
                writeFileSync(extra, `[remote "origin"]\n\t${setting} = ${value}\n`);
                git(mine, "config", "include.path", extra);
            } else {
                git(mine, "config", `remote.origin.${setting}`, value);
            }
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", "v1.0");
            expect(refIn(origin, "refs/tags/v1.0"), "the server keeps the tag").toBe(first);
            expect(ui.questions, "no question before the refusal").toEqual([]);
            expect(ui.errors).toEqual([
                `Remote origin sets remote.origin.${setting}, which changes the program Git runs for it, so IntelliGit cannot check what a delete there removes. Nothing was deleted.`,
            ]);
        },
    );

    it("never deletes the branch a namespaced receive-pack would reach through a symbolic tag", async () => {
        git(origin, "update-ref", "refs/namespaces/ns/refs/heads/keeper", first);
        git(
            origin,
            "symbolic-ref",
            "refs/namespaces/ns/refs/tags/v1.0",
            "refs/namespaces/ns/refs/heads/keeper",
        );
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "config", "remote.origin.receivepack", "git --namespace=ns receive-pack");
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(origin, "refs/namespaces/ns/refs/heads/keeper"), "the branch stays").toBe(
            first,
        );
        expect(ui.errors[0]).toMatch(/^Remote origin sets remote\.origin\.receivepack, /);
    });

    it("refuses while GIT_NAMESPACE is set, as Git would delete a tag in that namespace", async () => {
        git(origin, "update-ref", "refs/namespaces/ns/refs/tags/v1.0", first);
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        process.env.GIT_NAMESPACE = "ns";
        try {
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", "v1.0");
        } finally {
            delete process.env.GIT_NAMESPACE;
        }
        expect(refIn(origin, "refs/namespaces/ns/refs/tags/v1.0"), "the namespaced tag").toBe(
            first,
        );
        expect(refIn(origin, "refs/tags/v1.0"), "the plain tag").toBe(first);
        expect(ui.errors).toEqual([
            "GIT_NAMESPACE is set where VS Code runs, so Git would delete a tag inside that namespace. Nothing was deleted.",
        ]);
    });

    it("refuses when config is included by a remote's address, as the push's own remote may switch it on", async () => {
        git(mine, "tag", "-f", "v1.0", first);
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "config", "remote.origin.url", path.join(base, "elsewhere.git"));
        git(mine, "config", "remote.origin.pushurl", origin);
        const extra = path.join(base, "redirect.cfg");
        git(base, "config", "--file", extra, `url.${mine}.insteadOf`, origin);
        git(mine, "config", `includeIf.hasconfig:remote.*.url:${origin}.path`, extra);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(mine, "refs/tags/v1.0"), "the local tag stays").toBe(first);
        expect(refIn(origin, "refs/tags/v1.0"), "the server keeps the tag").toBe(first);
        expect(ui.questions, "no question before the refusal").toEqual([]);
        expect(ui.errors).toEqual([
            "Config here is included by a remote's address (includeIf.hasconfig:remote.*.url), which Git may switch on for the push, so IntelliGit cannot check where a delete goes. Nothing was deleted.",
        ]);
    });

    it.each([
        { case: "it", through: false, setup: () => ({}) },
        { case: "a repository that borrows from it", through: true, setup: () => ({}) },
        {
            case: "it, named by a relative path",
            through: false,
            setup: () => {
                writeFileSync(mineGit("objects/info/alternates"), "../../../origin.git/objects\n");
                return {};
            },
        },
        {
            case: "it, named by a path with a link before its ..",
            through: false,
            setup: () => {
                mkdirSync(path.join(base, "via"));
                symlinkSync(mine, path.join(base, "via", "link"));
                writeFileSync(
                    mineGit("objects/info/alternates"),
                    `${base}/via/link/../origin.git/objects\n`,
                );
                return {};
            },
        },
        {
            case: "it, from an object folder Git is told of",
            through: false,
            setup: () => {
                const elsewhere = path.join(base, "elsewhere-objects");
                cpSync(mineGit("objects"), elsewhere, { recursive: true });
                removeScratchDirectoriesSync(mineGit("objects/info/alternates"));
                return { GIT_OBJECT_DIRECTORY: elsewhere };
            },
        },
        {
            case: "its object folder, which Git is told is ours",
            through: false,
            setup: () => ({ GIT_OBJECT_DIRECTORY: path.join(origin, "objects") }),
        },
        {
            case: "our pack folder, a link to its",
            through: false,
            setup: () => {
                git(origin, "gc", "-q");
                removeScratchDirectoriesSync(mineGit("objects/info/alternates"));
                linkInto(mine, ".git/objects/pack", path.join(origin, "objects", "pack"));
                return {};
            },
        },
        {
            case: "our object folder, a link to its",
            through: false,
            setup: () => {
                linkInto(mine, ".git/objects", path.join(origin, "objects"));
                return {};
            },
        },
    ])(
        "never deletes at a local server this repository borrows objects from, through $case",
        async ({ through, setup }) => {
            git(mine, "push", "-q", "origin", "refs/tags/v2.0");
            let lender = origin;
            if (through) {
                lender = path.join(base, "middle.git");
                git(base, "clone", "-q", "--bare", "--shared", origin, lender);
            }
            const borrower = path.join(base, "borrower");
            git(base, "clone", "-q", "--shared", lender, borrower);
            git(borrower, "remote", "set-url", "origin", origin);
            mine = borrower;
            const env = { ...gitEnv, ...setup() };
            const tagObject = refIn(origin, "refs/tags/v2.0");
            const readable = () =>
                spawnSync("git", ["-C", borrower, "cat-file", "-e", tagObject], { env }).status;
            expect(readable(), "the local tag's object is there to begin with").toBe(0);
            ui.answers = ["Delete on Server"];
            await runTagAction(
                { ...deps(), executor: new GitExecutor(mine, undefined, env) },
                { action: "deleteTagOnServer", tagName: "v2.0" },
            );
            git(origin, "gc", "-q", "--prune=now");
            expect(readable(), "the local tag's object is still there").toBe(0);
            expect(refIn(origin, "refs/tags/v2.0"), "the server keeps the tag").toBe(tagObject);
            expect(ui.errors).toEqual([
                `Delete failed: ${origin}: this repository borrows objects from the repository there, which may remove them once its tag is gone, so nothing was pushed there.`,
            ]);
        },
    );

    // A tab in a folder name, which Windows does not allow.
    it.skipIf(!FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS)(
        "never deletes at a local server this repository borrows from, when Git prints its path in quotes",
        async () => {
            git(mine, "push", "-q", "origin", "refs/tags/v2.0");
            const server = path.join(base, "tab\there.git");
            git(base, "clone", "-q", "--bare", origin, server);
            const borrower = path.join(base, "borrower");
            git(base, "clone", "-q", "--shared", server, borrower);
            mine = borrower;
            const tagObject = refIn(server, "refs/tags/v2.0");
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", "v2.0");
            git(server, "gc", "-q", "--prune=now");
            expect(
                spawnSync("git", ["-C", borrower, "cat-file", "-e", tagObject]).status,
                "the local tag's object is still there",
            ).toBe(0);
            expect(ui.errors).toHaveLength(1);
            expect(ui.errors[0]).toContain(
                "this repository borrows objects from the repository there",
            );
        },
    );

    // The decoy's folder name holds this repository's whole path, a drive's colon too on Windows.
    it.skipIf(!FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS)(
        "refuses a file URL with brackets before its path, where Git may open this repository",
        async () => {
            git(mine, "push", "-q", "origin", "refs/tags/v1.0");
            const decoy = `${base}/d]${mine}`;
            git(base, "clone", "-q", "--bare", origin, decoy);
            const address = `file://[${base}/d]${mine}`;
            git(mine, "config", "remote.origin.pushurl", address);
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", "v1.0");
            expect(refIn(mine, "refs/tags/v1.0"), "the local tag stays").toBe(first);
            expect(refIn(decoy, "refs/tags/v1.0"), "the decoy keeps the tag").toBe(first);
            expect(ui.errors).toEqual([
                `Delete failed: ${address}: it is this repository, or Git found no other repository there, so nothing was pushed there.`,
            ]);
        },
    );

    it("never deletes at a local server whose packed-refs links to a missing file here", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        // Git writes a clone's refs packed; written loose, they hold without packed-refs.
        for (const line of git(mine, "for-each-ref", "--format=%(refname) %(objectname)").split(
            "\n",
        )) {
            const [name = "", object = ""] = line.split(" ");
            if (name) git(mine, "update-ref", name, object);
        }
        removeScratchDirectoriesSync(mineGit("packed-refs"));
        for (let index = 0; index < 64; index++) {
            git(origin, "update-ref", `refs/heads/loose-${index}`, first);
        }
        linkInto(origin, "packed-refs", mineGit("packed-refs"));
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(existsSync(mineGit("packed-refs")), "no packed-refs written here").toBe(false);
        expect(existsSync(mineGit("packed-refs.lock")), "no lock left here").toBe(false);
        expect(refIn(origin, "refs/tags/v1.0"), "the server keeps the tag").toBe(first);
        expect(ui.errors).toEqual([
            `Delete failed: ${origin}: the repository there may keep its refs in a folder or file of this repository, so nothing was pushed there.`,
        ]);
    });

    it("refuses an address that names a remote helper program, and still deletes at the others", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        const helper = `nosuch::${origin}`;
        git(mine, "config", "--add", "remote.origin.pushurl", helper);
        git(mine, "config", "--add", "remote.origin.pushurl", origin);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0"), "the plain address loses the tag").toBe("");
        expect(ui.errors).toEqual([
            `Deleted tag v1.0 at ${origin}, but not at every address of origin: ${helper}: Git would hand this address to a remote helper program, so nothing was pushed there.`,
        ]);
    });

    it("hides the user of a helper address written as user@host:path", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(
            mine,
            "config",
            "--add",
            "remote.origin.pushurl",
            "hg::reviewuser@localhost:sample.git",
        );
        git(mine, "config", "--add", "remote.origin.pushurl", origin);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toContain("hg::localhost:sample.git: Git would hand");
        expect(ui.errors[0]).not.toContain("reviewuser");
    });

    it.each([
        { case: "nothing more", setting: undefined },
        {
            case: "a program in an included file",
            setting: ["remote.origin.receivepack", "git --namespace=ns receive-pack"],
        },
        {
            case: "a line break in an address in an included file",
            setting: ["remote.origin.pushurl", "/nowhere/a.git\n/nowhere/b.git"],
        },
    ])(
        "refuses while GIT_CONFIG is set, as git config then reads other files than a push: $case",
        async ({ setting }) => {
            git(mine, "push", "-q", "origin", "refs/tags/v1.0");
            if (setting) {
                const extra = path.join(base, "extra.cfg");
                const [key = "", value = ""] = setting;
                git(base, "config", "--file", extra, key, value);
                git(mine, "config", "include.path", extra);
            }
            process.env.GIT_CONFIG = mineGit("config");
            try {
                ui.answers = ["Delete on Server"];
                await run("deleteTagOnServer", "v1.0");
            } finally {
                delete process.env.GIT_CONFIG;
            }
            expect(refIn(origin, "refs/tags/v1.0"), "the server keeps the tag").toBe(first);
            expect(ui.questions, "no question before the refusal").toEqual([]);
            expect(ui.errors).toEqual([
                "GIT_CONFIG is set where VS Code runs, so the config IntelliGit reads may differ from the config Git pushes with. Nothing was deleted.",
            ]);
        },
    );

    it("never deletes a private ref of a worktree whose Git folder is outside the shared one", async () => {
        const server = path.join(base, "linked.git");
        git(base, "clone", "-q", "--bare", mine, server);
        git(server, "update-ref", "-d", "refs/tags/v1.0");
        git(server, "update-ref", "refs/tags/v1.0", first);
        const tree = path.join(base, "tree");
        git(mine, "worktree", "add", "-q", "--detach", tree);
        const admin = path.join(base, "tree-admin");
        cpSync(mineGit("worktrees/tree"), admin, { recursive: true });
        removeScratchDirectoriesSync(mineGit("worktrees/tree"));
        // Git for Windows hides `.git`, and Windows refuses to overwrite a hidden file in place.
        rmSync(path.join(tree, ".git"));
        writeFileSync(path.join(tree, ".git"), `gitdir: ${admin}\n`);
        writeFileSync(path.join(admin, "commondir"), `${mineGit("")}\n`);
        linkInto(admin, "refs/worktree/keeper", path.join(server, "refs/tags/v1.0"));
        expect(git(tree, "rev-parse", "--verify", "-q", "refs/worktree/keeper")).toBe(first);
        git(mine, "config", "remote.origin.pushurl", server);
        mine = tree;
        gitOps = new GitOps(new GitExecutor(tree, undefined, gitEnv));
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        const after = spawnSync(
            "git",
            ["-C", tree, "rev-parse", "--verify", "-q", "refs/worktree/keeper"],
            { env: { ...process.env, ...gitEnv } },
        );
        expect(after.stdout.toString().trim(), "the worktree's ref stays").toBe(first);
    });

    it.each([
        {
            case: "its refs/tags is a link to ours",
            link: (server: string) => linkInto(server, "refs/tags", mineGit("refs/tags")),
            lost: "refs/tags/v1.0",
        },
        {
            case: "our refs/tags is a link to its",
            link: (server: string) => {
                cpSync(mineGit("refs/tags"), path.join(server, "refs/tags"), { recursive: true });
                linkInto(mine, ".git/refs/tags", path.join(server, "refs/tags"));
            },
            lost: "refs/tags/v1.0",
        },
        {
            case: "its refs/tags is a link to our refs/heads",
            link: (server: string) => linkInto(server, "refs/tags", mineGit("refs/heads")),
            lost: "refs/heads/v1.0",
        },
        {
            case: "its nested tag folder is a link to ours",
            link: (server: string) =>
                linkInto(server, "refs/tags/release", mineGit("refs/tags/release")),
            lost: "refs/tags/release/side",
            tag: "release/side",
        },
        {
            case: "its packed-refs is a link to ours",
            link: (server: string) => {
                git(mine, "pack-refs", "--all");
                linkInto(server, "packed-refs", mineGit("packed-refs"));
            },
            lost: "refs/tags/v1.0",
        },
        {
            case: "our packed-refs is a link to its",
            link: (server: string) => {
                git(mine, "pack-refs", "--all");
                writeFileSync(
                    path.join(server, "packed-refs"),
                    readFileSync(mineGit("packed-refs")),
                );
                linkInto(mine, ".git/packed-refs", path.join(server, "packed-refs"));
            },
            lost: "refs/tags/v1.0",
        },
        {
            case: "its refs/tags is a link to our refs/heads, which our object folder also links to",
            link: (server: string) => {
                linkInto(server, "refs/tags", mineGit("refs/heads"));
                linkInto(mine, ".git/objects/info/alias", mineGit("refs/heads"));
            },
            lost: "refs/heads/v1.0",
        },
        {
            case: "its refs/tags is a link to our branches objects/..., which a submodule folder links to",
            link: (server: string) => {
                git(mine, "branch", "objects/v1.0", first);
                linkInto(server, "refs/tags", mineGit("refs/heads/objects"));
                linkInto(mine, ".git/modules/sub/refs/heads", mineGit("refs/heads"));
            },
            lost: "refs/heads/objects/v1.0",
        },
        {
            case: "our branch is a link to its tag's reflog file",
            link: (server: string) => {
                mkdirSync(path.join(server, "logs/refs/tags"), { recursive: true });
                writeFileSync(
                    path.join(server, "logs/refs/tags/v1.0"),
                    `${first} ${first} T <t@example.com> 0 +0000\tmade\n`,
                );
                git(server, "config", "core.logAllRefUpdates", "always");
                linkInto(mine, ".git/refs/heads/keeper", path.join(server, "logs/refs/tags/v1.0"));
            },
            lost: "refs/heads/keeper",
        },
        {
            case: "our branch is a link to another loose ref of its, which its ref packing may remove",
            link: (server: string) => {
                git(server, "update-ref", "refs/heads/keeper", first);
                for (let index = 0; index < 64; index++) {
                    git(server, "update-ref", `refs/heads/loose-${index}`, first);
                }
                linkInto(mine, ".git/refs/heads/keeper", path.join(server, "refs/heads/keeper"));
            },
            lost: "refs/heads/keeper",
        },
        {
            case: "our branch objects/keeper is a link to another loose ref of its",
            link: (server: string) => {
                git(server, "update-ref", "refs/heads/objects/keeper", first);
                for (let index = 0; index < 64; index++) {
                    git(server, "update-ref", `refs/heads/loose-${index}`, first);
                }
                linkInto(
                    mine,
                    ".git/refs/heads/objects/keeper",
                    path.join(server, "refs/heads/objects/keeper"),
                );
            },
            lost: "refs/heads/objects/keeper",
        },
        {
            case: "our branch folder, first reached through our object folder, holds a link to another loose ref of its",
            link: (server: string) => {
                git(server, "update-ref", "refs/heads/keeper", first);
                for (let index = 0; index < 64; index++) {
                    git(server, "update-ref", `refs/heads/loose-${index}`, first);
                }
                linkInto(mine, ".git/refs/heads/keeper", path.join(server, "refs/heads/keeper"));
                linkInto(mine, ".git/objects/info/alias", mineGit("refs/heads"));
            },
            lost: "refs/heads/keeper",
        },
        {
            case: "its branch folder is a link to ours",
            link: (server: string) => linkInto(server, "refs/heads/shared", mineGit("refs/heads")),
            lost: "refs/heads/v1.0",
        },
        {
            case: "our branch is a link to its loose tag file",
            link: (server: string) => {
                // Written again, so it is a loose file rather than a line of packed-refs.
                git(server, "update-ref", "-d", "refs/tags/v1.0");
                git(server, "update-ref", "refs/tags/v1.0", first);
                linkInto(mine, ".git/refs/heads/keeper", path.join(server, "refs/tags/v1.0"));
            },
            lost: "refs/heads/keeper",
        },
        {
            case: "its refs/tags is a link to our branches named objects/...",
            link: (server: string) => {
                git(mine, "branch", "objects/v1.0", first);
                linkInto(server, "refs/tags", mineGit("refs/heads/objects"));
            },
            lost: "refs/heads/objects/v1.0",
        },
        {
            case: "our tag file is a link to its",
            link: (server: string) => {
                // Written again, so it is a loose file rather than a line of packed-refs.
                git(server, "update-ref", "-d", "refs/tags/v1.0");
                git(server, "update-ref", "refs/tags/v1.0", first);
                linkInto(mine, ".git/refs/tags/v1.0", path.join(server, "refs/tags/v1.0"));
            },
            lost: "refs/tags/v1.0",
        },
        {
            case: "its nested reflog folder is a link to our refs/heads",
            link: (server: string) => {
                git(server, "config", "core.logAllRefUpdates", "always");
                linkInto(server, "logs/refs/tags/release", mineGit("refs/heads"));
            },
            lost: "refs/heads/side",
            tag: "release/side",
        },
        {
            case: "its reflog folder for tags is a link to our refs/tags",
            link: (server: string) => {
                git(server, "config", "core.logAllRefUpdates", "always");
                linkInto(server, "logs/refs/tags", mineGit("refs/tags"));
            },
            lost: "refs/tags/v1.0",
        },
    ])(
        "never deletes a local ref at a repository whose ref storage is shared: $case",
        async ({ link, lost, tag = "v1.0" }) => {
            git(mine, "branch", "v1.0", first);
            const server = path.join(base, "linked.git");
            git(base, "clone", "-q", "--bare", mine, server);
            link(server);
            const kept = refIn(mine, lost);
            expect(kept, "the local ref is there before").not.toBe("");
            git(mine, "config", "remote.origin.pushurl", server);
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", tag);
            expect(refIn(mine, lost), "the local ref stays").toBe(kept);
            expect(ui.errors).toEqual([
                `Delete failed: ${server}: the repository there may keep its refs in a folder or file of this repository, so nothing was pushed there.`,
            ]);
        },
    );

    /** Runs Delete on Server after `setup`, and expects the local address refused as unclear. */
    async function refusedAsUnclear(setup: () => () => void, tag = "v1.0"): Promise<void> {
        git(mine, "push", "-q", "origin", `refs/tags/${tag}`);
        const kept = refIn(origin, `refs/tags/${tag}`);
        const restore = setup();
        try {
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", tag);
        } finally {
            restore();
        }
        expect(refIn(origin, `refs/tags/${tag}`), "the server keeps the tag").toBe(kept);
        expect(ui.errors).toEqual([
            `Delete failed: ${origin}: the repository there may keep its refs in a folder or file of this repository, so nothing was pushed there.`,
        ]);
    }

    it("refuses a local address when it finds more folders of ours than it reads, as unclear", () =>
        refusedAsUnclear(() => {
            for (let index = 0; index <= 10_000; index++) {
                mkdirSync(mineGit(`info/many/${index}`), { recursive: true });
            }
            return () => undefined;
        }));

    // chmod makes no folder unreadable on Windows, nor for root.
    it.skipIf(!supportsUnreadableDirectories).each([
        {
            case: "a folder of ours it cannot read",
            setup: () => {
                mkdirSync(mineGit("info/unread"), { recursive: true });
                chmodSync(mineGit("info/unread"), 0o000);
                return () => chmodSync(mineGit("info/unread"), 0o755);
            },
        },
        {
            case: "a table folder of the server's it cannot read",
            setup: () => {
                mkdirSync(path.join(origin, "reftable"));
                chmodSync(path.join(origin, "reftable"), 0o000);
                return () => chmodSync(path.join(origin, "reftable"), 0o755);
            },
        },
        {
            case: "a folder of the server's it cannot read",
            // Git still opens the server, but no one can look inside its refs/tags.
            setup: () => {
                chmodSync(path.join(origin, "refs/tags"), 0o000);
                return () => chmodSync(path.join(origin, "refs/tags"), 0o755);
            },
            tag: "release/side",
        },
    ])("refuses a local address when it finds $case, as unclear", ({ setup, tag }) =>
        refusedAsUnclear(setup, tag),
    );

    // Windows drops a trailing space from a folder name.
    it.skipIf(!FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS)(
        "checks the server at the path Git gives, a trailing space and all",
        async () => {
            git(mine, "branch", "v1.0", first);
            const spaced = path.join(base, "s.git ");
            git(base, "clone", "-q", "--bare", mine, spaced);
            git(base, "clone", "-q", "--bare", mine, path.join(base, "s.git"));
            linkInto(spaced, "refs/tags", mineGit("refs/heads"));
            git(mine, "config", "remote.origin.pushurl", spaced);
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", "v1.0");
            expect(refIn(mine, "refs/heads/v1.0"), "the local branch stays").toBe(first);
            expect(ui.errors).toEqual([
                `Delete failed: ${spaced}: the repository there may keep its refs in a folder or file of this repository, so nothing was pushed there.`,
            ]);
        },
    );

    // Windows allows neither a trailing space nor a carriage return in a folder name.
    it.skipIf(!FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS).each([
        { case: "a space", end: " " },
        { case: "a carriage return", end: "\r" },
    ])("pushes from a worktree whose path ends in $case, as Git does", async ({ end }) => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        const spaced = path.join(base, `mine${end}`);
        git(base, "clone", "-q", origin, spaced);
        for (const repo of [mine, spaced]) {
            git(base, "clone", "-q", "--bare", origin, path.join(repo, "destination.git"));
        }
        git(spaced, "config", "remote.origin.pushurl", "./destination.git");
        mine = spaced;
        gitOps = new GitOps(new GitExecutor(spaced, undefined, gitEnv));
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toEqual([]);
        expect(
            refIn(path.join(spaced, "destination.git"), "refs/tags/v1.0"),
            "the address in this worktree loses the tag",
        ).toBe("");
        expect(
            refIn(path.join(base, "mine", "destination.git"), "refs/tags/v1.0"),
            "the one beside it keeps it",
        ).toBe(first);
    });

    it.each([
        {
            case: "its table folder is ours",
            link: (table: string, server: string) =>
                linkInto(server, "reftable", path.join(table, ".git", "reftable")),
        },
        {
            case: "one of our table files is a link to its",
            link: (table: string, server: string) => {
                const tables = path.join(table, ".git", "reftable");
                removeScratchDirectoriesSync(tables);
                cpSync(path.join(server, "reftable"), tables, { recursive: true });
                const file = readdirSync(tables).find((name) => name.endsWith(".ref")) ?? "";
                linkInto(table, `.git/reftable/${file}`, path.join(server, "reftable", file));
            },
        },
        {
            case: "our table list is its",
            link: (table: string, server: string) => {
                cpSync(path.join(table, ".git", "reftable"), path.join(server, "reftable"), {
                    recursive: true,
                });
                linkInto(
                    table,
                    ".git/reftable/tables.list",
                    path.join(server, "reftable", "tables.list"),
                );
            },
        },
    ])("never deletes a local tag at a reftable repository where $case", async ({ link }) => {
        const table = path.join(base, "table");
        git(base, "init", "-q", "--ref-format=reftable", table);
        git(table, "config", "user.name", "T");
        git(table, "config", "user.email", "t@example.com");
        git(table, "config", "commit.gpgsign", "false");
        git(table, "commit", "-q", "--allow-empty", "-m", "one");
        git(table, "tag", "v1.0");
        const kept = refIn(table, "refs/tags/v1.0");
        const server = path.join(base, "table-server.git");
        git(base, "clone", "-q", "--bare", "--ref-format=reftable", table, server);
        link(table, server);
        expect(refIn(table, "refs/tags/v1.0"), "the local tag is there before").toBe(kept);
        git(table, "remote", "add", "origin", server);
        mine = table;
        gitOps = new GitOps(new GitExecutor(table, undefined, gitEnv));
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(table, "refs/tags/v1.0"), "the local tag stays").toBe(kept);
        expect(ui.errors).toEqual([
            `Delete failed: ${server}: the repository there may keep its refs in a folder or file of this repository, so nothing was pushed there.`,
        ]);
    });

    it.each([
        { case: "a line feed", value: () => `${origin}\n${path.join(base, "other.git")}` },
        { case: "a carriage return", value: () => "\r" },
    ])("refuses a remote whose address has $case, and pushes nowhere", async ({ value }) => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "config", "remote.origin.pushurl", value());
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0"), "the server keeps the tag").toBe(first);
        expect(ui.errors).toEqual([
            "An address of origin has a line break, so IntelliGit cannot tell its addresses apart. Nothing was deleted.",
        ]);
    });

    it("refuses a local address where Git finds no repository, and says so", async () => {
        const missing = path.join(base, "missing.git");
        git(mine, "config", "remote.origin.pushurl", missing);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toEqual([
            `Delete failed: ${missing}: it is this repository, or Git found no other repository there, so nothing was pushed there.`,
        ]);
    });

    it("never deletes the branch a symbolic server tag names", async () => {
        git(origin, "update-ref", "refs/heads/keeper", first);
        git(origin, "symbolic-ref", "refs/tags/v1.0", "refs/heads/keeper");
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(origin, "refs/heads/keeper"), "the server branch the tag names stays").toBe(
            first,
        );
        expect(git(origin, "symbolic-ref", "refs/tags/v1.0")).toBe("refs/heads/keeper");
        expect(ui.errors).toEqual([
            `Delete failed: ${origin}: refs/tags/v1.0 there points at refs/heads/keeper, so nothing was pushed there.`,
        ]);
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
        const unreachable = "https://127.0.0.1:1/repo.git";
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "config", "--add", "remote.origin.pushurl", origin);
        git(mine, "config", "--add", "remote.origin.pushurl", unreachable);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0"), "the first push URL loses the tag").toBe("");
        expect(ui.infos).toEqual([]);
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toContain(
            `Deleted tag v1.0 at ${origin}, but not at every address of origin: ${unreachable}: `,
        );
    });

    it("refuses to delete a server tag that someone moved, and deletes nothing", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(origin, "update-ref", "refs/tags/v1.0", second);
        const executor = new GitExecutor(mine, undefined, gitEnv);
        const runBinary = vi.spyOn(executor, "runBinary");
        ui.answers = ["Delete on Server"];
        await runTagAction(
            { ...deps(), executor },
            { action: "deleteTagOnServer", tagName: "v1.0" },
        );
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toMatch(/^Delete failed: .*stale info/s);
        expect(refIn(origin, "refs/tags/v1.0"), "the moved server tag stays").toBe(second);
        expect(pushSettings(runBinary.mock.calls, false), "no real push after the trial").toEqual(
            [],
        );
    });

    it("keeps a server tag moved between the dry run and the push", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        const executor = new GitExecutor(mine, undefined, gitEnv);
        const original = executor.runBinary.bind(executor);
        vi.spyOn(executor, "runBinary").mockImplementation((args, ...rest) => {
            if (args[0] === "push" && !args.includes("--dry-run")) {
                git(origin, "update-ref", "refs/tags/v1.0", second);
            }
            return original(args, ...rest);
        });
        ui.answers = ["Delete on Server"];
        await runTagAction(
            { ...deps(), executor },
            { action: "deleteTagOnServer", tagName: "v1.0" },
        );
        expect(refIn(origin, "refs/tags/v1.0"), "the moved server tag stays").toBe(second);
        expect(ui.errors[0]).toMatch(/^Delete failed: .*stale info/s);
    });

    it("says so when the server's refs change so that the push deletes another ref", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        const executor = new GitExecutor(mine, undefined, gitEnv);
        const original = executor.runBinary.bind(executor);
        vi.spyOn(executor, "runBinary").mockImplementation((args, ...rest) => {
            if (args[0] === "push" && !args.includes("--dry-run")) {
                git(origin, "update-ref", "-d", "refs/tags/v1.0");
                git(origin, "update-ref", "refs/heads/refs/tags/v1.0", first);
            }
            return original(args, ...rest);
        });
        ui.answers = ["Delete on Server"];
        await runTagAction(
            { ...deps(), executor },
            { action: "deleteTagOnServer", tagName: "v1.0" },
        );
        expect(ui.infos).toEqual([]);
        expect(ui.errors).toEqual([
            `Delete failed: ${origin}: Git deleted refs/heads/refs/tags/v1.0 there, not refs/tags/v1.0.`,
        ]);
    });

    it("shows the server's refusal of the push itself", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        hook(path.join(origin, "hooks", "pre-receive"), "exit 1");
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0"), "the server keeps the tag").toBe(first);
        expect(ui.infos).toEqual([]);
        expect(ui.errors).toEqual([
            `Delete failed: ${origin}: [remote rejected] (pre-receive hook declined)`,
        ]);
    });

    it("keeps the remote's other settings, such as its server options", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "config", "remote.origin.serverOption", "marker");
        const trace = path.join(base, "packets.log");
        process.env.GIT_TRACE_PACKET = trace;
        try {
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", "v1.0");
        } finally {
            delete process.env.GIT_TRACE_PACKET;
        }
        expect(ui.errors).toEqual([]);
        expect(readFileSync(trace, "utf8"), "the server got the remote's option").toContain(
            "upload-pack< server-option=marker",
        );
    });

    it.each([
        {
            case: "a delete",
            setup: () => git(mine, "push", "-q", "origin", "refs/tags/v1.0"),
            runs: 1,
        },
        {
            case: "an address that is this repository",
            setup: () => git(mine, "config", "remote.origin.pushurl", "."),
            runs: 0,
        },
        {
            case: "a server ref Git would match for the tag's name",
            setup: () => git(origin, "update-ref", "refs/heads/refs/tags/v1.0", first),
            runs: 0,
        },
    ])("runs the pre-push hook only for the real push, for $case", async ({ setup, runs }) => {
        setup();
        const log = path.join(base, "pre-push.log");
        hook(
            path.join(mine, ".git", "hooks", "pre-push"),
            `echo run >> "${log}"\ngit update-ref refs/tags/log HEAD`,
        );
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        const ran = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0;
        expect(ran, "pre-push hook runs").toBe(runs);
        if (runs === 0)
            expect(refIn(mine, "refs/tags/log"), "no local ref the hook makes").toBe("");
    });

    it("gives the pre-push hook a temporary remote name but the real address", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        const log = path.join(base, "pre-push-args.log");
        hook(path.join(mine, ".git", "hooks", "pre-push"), `echo "$1 $2" >> "${log}"`);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toEqual([]);
        expect(refIn(origin, "refs/tags/v1.0"), "the server loses the tag").toBe("");
        const line = readFileSync(log, "utf8");
        const space = line.indexOf(" ");
        expect(line.slice(0, space), "$1").toMatch(/^intelligit-delete-[0-9a-f]{16}$/);
        expect(line.slice(space + 1), "$2, once").toBe(`${origin}\n`);
    });

    it("deletes an annotated tag on the server, leased on the tag object", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v2.0");
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v2.0");
        expect(ui.errors).toEqual([]);
        expect(refIn(origin, "refs/tags/v2.0"), "the server's annotated tag is deleted").toBe("");
        expect(ui.infos).toEqual([`Deleted tag v2.0 on origin at ${origin}.`]);
    });

    it("lets Git rewrite the address once, even when the result starts with the rewritten part again", async () => {
        const host = path.join(base, "host");
        mkdirSync(path.join(host, "team", "team"), { recursive: true });
        // Joined with `/`, as the rule's `${host}/` is: Git matches the prefix byte for byte.
        const servers = ["repo.git", "team/repo.git", "team/team/repo.git"].map(
            (repo) => `${host}/${repo}`,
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
        const executor = new GitExecutor(mine, undefined, gitEnv);
        const runBinary = vi.spyOn(executor, "runBinary");
        ui.answers = ["Delete on Server"];
        await runTagAction(
            { ...deps(), executor },
            { action: "deleteTagOnServer", tagName: "v1.0" },
        );
        expect(ui.errors).toEqual([]);
        expect(refIn(other, "refs/tags/v1.0"), "my's server loses the tag").toBe("");
        expect(refIn(origin, "refs/tags/v1.0"), "my.re's server keeps it").toBe(first);
        for (const settings of pushSettings(runBinary.mock.calls, true)) {
            expect([...settings.keys()], "no setting of my.re").toEqual(["url", "pushurl"]);
        }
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
        { case: "its path with a trailing slash", address: () => `${mine}/` },
        { case: "its .git folder", address: () => path.join(mine, ".git") },
        { case: "its .git folder with a trailing slash", address: () => `${mine}/.git/` },
        { case: "its file URL", address: () => `file://${mine}` },
        { case: "a file URL with a host", address: () => `file://host${mine}` },
        {
            case: "~ for a home folder that holds it",
            address: () => "~/mine",
            env: () => ({ HOME: base }),
        },
        {
            case: "a link to it",
            address: () => {
                symlinkSync(mine, path.join(base, "link"));
                return path.join(base, "link");
            },
        },
        {
            case: "a linked worktree of it",
            address: () => {
                git(mine, "worktree", "add", "-q", "--detach", path.join(base, "linked"), first);
                return path.join(base, "linked");
            },
        },
        {
            case: "the .git file of a linked worktree",
            address: () => {
                git(mine, "worktree", "add", "-q", "--detach", path.join(base, "linked"), first);
                return path.join(base, "linked", ".git");
            },
        },
        {
            case: "a name Git completes with .git",
            address: () => {
                symlinkSync(path.join(mine, ".git"), path.join(base, "guess.git"));
                return path.join(base, "guess");
            },
        },
        {
            case: "a link to its .git folder, then ..",
            address: () => {
                symlinkSync(path.join(mine, ".git"), path.join(base, "gl"));
                return `${base}/gl/..`;
            },
        },
        { case: "a percent-encoded file URL", address: () => `file://${base}/%6Dine` },
        {
            case: "a percent-encoded file URL, beside a repository named as written",
            address: () => {
                git(base, "init", "-q", "--bare", path.join(base, "%6Dine"));
                return `file://${base}/%6Dine`;
            },
        },
        // On a file system that ignores letter case this is the same folder; elsewhere none.
        { case: "its path in other letters' case", address: () => path.join(base, "MINE") },
        {
            case: "an alias Git rewrites to .",
            address: () => {
                git(mine, "config", "url...insteadOf", "here");
                return "here";
            },
        },
    ])(
        "refuses a push address that is this repository, given as $case",
        async ({ address, env }) => {
            git(mine, "push", "-q", "origin", "refs/tags/v1.0");
            git(mine, "config", "remote.origin.pushurl", address());
            const before = allRefs(mine);
            ui.answers = ["Delete on Server"];
            await runTagAction(
                {
                    ...deps(),
                    executor: new GitExecutor(mine, undefined, { ...gitEnv, ...env?.() }),
                },
                { action: "deleteTagOnServer", tagName: "v1.0" },
            );
            expect(allRefs(mine), "every local ref stays").toBe(before);
            expect(ui.errors).toHaveLength(1);
            expect(ui.errors[0]).toMatch(
                /^Delete failed: .+: it is this repository, or Git found no other repository there, so nothing was pushed there\.$/,
            );
            expect(refIn(origin, "refs/tags/v1.0")).toBe(first);
        },
    );

    /** Runs Delete on Server at `address(server)` and expects the server, only, to lose the tag. */
    async function deletesAt({
        shared,
        address,
        home,
    }: {
        shared?: boolean;
        address: (server: string) => string;
        home?: boolean;
    }): Promise<void> {
        const server = path.join(base, "server.git");
        git(base, "clone", "-q", "--bare", ...(shared ? ["--shared"] : []), mine, server);
        git(mine, "config", "remote.origin.pushurl", address(server));
        ui.answers = ["Delete on Server"];
        await runTagAction(
            {
                ...deps(),
                executor: new GitExecutor(
                    mine,
                    undefined,
                    home ? { ...gitEnv, HOME: base } : gitEnv,
                ),
            },
            { action: "deleteTagOnServer", tagName: "v1.0" },
        );
        expect(ui.errors).toEqual([]);
        expect(refIn(server, "refs/tags/v1.0"), "the server loses the tag").toBe("");
        expect(refIn(mine, "refs/tags/v1.0"), "the local tag stays").toBe(first);
    }

    // Git for Windows reads the host as a network share, \\host\....
    it.skipIf(process.platform === "win32")(
        "deletes at a server given as a file URL with a host",
        () => deletesAt({ address: (server) => `file://host${server}` }),
    );

    it.each([
        {
            case: "a bare clone that shares this repository's objects",
            shared: true,
            address: (server: string) => server,
        },
        {
            // On Windows `file://C:/...`, which Git for Windows opens at the drive.
            case: "a file URL with the drive or root after it",
            address: (server: string) => `file://${server.replaceAll("\\", "/")}`,
        },
        {
            case: "a name Git completes with .git",
            address: (server: string) => server.replace(/\.git$/, ""),
        },
        {
            case: "a name Git completes with .git, with a trailing slash",
            address: (server: string) => `${server.replace(/\.git$/, "")}/`,
        },
        { case: "~ for its home folder", address: () => "~/server.git", home: true },
    ])("deletes at a server given as $case", (row) => deletesAt(row));

    it("deletes at an SSH address without looking for a repository here", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        // Runs the command Git sends over SSH here, whatever the host, and keeps GIT_PROTOCOL as
        // OpenSSH's SendEnv would, so Git can speak protocol v2. Git runs the command through a
        // shell, which would eat a Windows path's backslashes.
        const ssh = path.join(base, "ssh").replaceAll("\\", "/");
        hook(ssh, 'for last; do :; done\nexec sh -c "$last"');
        git(mine, "config", "remote.origin.pushurl", `somehost:${origin}`);
        ui.answers = ["Delete on Server"];
        await runTagAction(
            {
                ...deps(),
                executor: new GitExecutor(mine, undefined, {
                    ...gitEnv,
                    GIT_SSH_COMMAND: ssh,
                    GIT_SSH_VARIANT: "ssh",
                }),
            },
            { action: "deleteTagOnServer", tagName: "v1.0" },
        );
        expect(ui.errors).toEqual([]);
        expect(refIn(origin, "refs/tags/v1.0"), "the server over SSH loses the tag").toBe("");
    });

    it("never deletes the branch a symbolic tag names, through a push address that is this repository", async () => {
        git(mine, "branch", "keeper", first);
        git(mine, "symbolic-ref", "refs/tags/link", "refs/heads/keeper");
        git(mine, "config", "remote.origin.pushurl", ".");
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "link");
        expect(refIn(mine, "refs/heads/keeper"), "the branch the tag names stays").toBe(first);
        expect(git(mine, "symbolic-ref", "refs/tags/link")).toBe("refs/heads/keeper");
        expect(ui.errors[0]).toContain("it is this repository, or Git found no other repository");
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
            `Deleted tag v1.0 at ${origin}, but not at every address of origin: .: it is this repository, or Git found no other repository there, so nothing was pushed there.`,
        ]);
    });

    it("still tries the next push URL after Git cannot reach one", async () => {
        const unreachable = "https://127.0.0.1:1/repo.git";
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        git(mine, "config", "--add", "remote.origin.pushurl", unreachable);
        git(mine, "config", "--add", "remote.origin.pushurl", origin);
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(refIn(origin, "refs/tags/v1.0"), "the reachable URL after it loses the tag").toBe(
            "",
        );
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0]).toContain(
            `Deleted tag v1.0 at ${origin}, but not at every address of origin: ${unreachable}: `,
        );
    });

    it("shows no query with a space in it", async () => {
        git(
            mine,
            "config",
            "remote.origin.pushurl",
            `file://${base}/missing?scope=two words&token=FAKE`,
        );
        ui.answers = ["Delete on Server"];
        await run("deleteTagOnServer", "v1.0");
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0], "no query in the message").not.toMatch(/FAKE|words/);
    });

    // A `?` in a folder name, which Windows does not allow.
    it.skipIf(!FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS)(
        "shows no query with a space in it where the tag was deleted, nor in a hook's output",
        async () => {
            const queried = path.join(base, "q.git?scope=two words&token=FAKE");
            git(base, "clone", "-q", "--bare", mine, queried);
            git(mine, "config", "--add", "remote.origin.pushurl", `file://${queried}`);
            git(mine, "config", "--add", "remote.origin.pushurl", origin);
            git(mine, "push", "-q", "origin", "refs/tags/v1.0");
            // Git gives the hook the address; this one prints it and refuses the push to origin.
            hook(
                path.join(mine, ".git", "hooks", "pre-push"),
                `case "$2" in *q.git*) exit 0;; esac\necho "fatal: '${queried}' and '$2'" >&2\nexit 1`,
            );
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", "v1.0");
            expect(refIn(queried, "refs/tags/v1.0"), "the address with a query loses the tag").toBe(
                "",
            );
            expect(ui.errors).toHaveLength(1);
            expect(ui.errors[0]).toContain(
                `Deleted tag v1.0 at file://${path.join(base, "q.git")}, `,
            );
            expect(ui.errors[0], "no query in the message").not.toMatch(/FAKE|words/);
        },
    );

    it.skipIf(!FILENAMES_MAY_CONTAIN_RESERVED_CHARACTERS)(
        "shows no query of an address where the tag was deleted",
        async () => {
            const queried = path.join(base, "q.git?token=FAKE");
            git(base, "clone", "-q", "--bare", mine, queried);
            git(mine, "config", "--add", "remote.origin.pushurl", `file://${queried}`);
            git(mine, "config", "--add", "remote.origin.pushurl", "https://127.0.0.1:1/repo.git");
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", "v1.0");
            expect(refIn(queried, "refs/tags/v1.0"), "the address with a query loses the tag").toBe(
                "",
            );
            expect(ui.errors).toHaveLength(1);
            expect(ui.errors[0]).toContain(
                `Deleted tag v1.0 at file://${path.join(base, "q.git")}, `,
            );
            expect(ui.errors[0], "no query in the message").not.toContain("FAKE");
        },
    );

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

    it.each([
        "a password with a quote",
        "a path with a quote",
        "an SSH address",
        "a file URL with a host",
        "a percent-encoded query",
        "a path with brackets",
        "an encoded quote in the query",
        "a quote in the fragment",
        "Git's quoted error output",
        "Git's error output in brackets",
    ])("shows no user, password, query or fragment for %s", async (shape) => {
        const url = "https://fakeuser:fakepass@localhost:badport/pr?token=FAKE#frag";
        const addresses: Record<string, string> = {
            "a password with a quote": url.replace("fakepass", "p'ass"),
            "a path with a quote": url.replace("pr?", "O'Connor?"),
            "an SSH address": "demo@host:repo?token=FAKE#frag",
            "a file URL with a host": `file://host${base}/missing?token=FAKE#frag`,
            "a percent-encoded query": `file://host${base}/missing%3Ftoken%3DFAKE#frag`,
            "a path with brackets": url.replace("pr?", "foo(bar)?"),
            "an encoded quote in the query": url.replace("pr?", "repo?name=O%27Connor&"),
            "a quote in the fragment": url.replace("#frag", "#frag'moreFAKE"),
        };
        if (shape.startsWith("Git's")) {
            // Git passes a hook's error output on; this one names the secret address.
            git(mine, "push", "-q", "origin", "refs/tags/v1.0");
            const shown = shape.includes("quoted") ? `'${url}'` : `(${url})`;
            hook(
                path.join(mine, ".git", "hooks", "pre-push"),
                `echo "fatal: ${shown}" >&2\nexit 1`,
            );
        } else {
            git(mine, "config", "remote.origin.pushurl", addresses[shape]);
        }
        ui.answers = ["Delete on Server"];
        await runTagAction(
            {
                ...deps(),
                executor: new GitExecutor(mine, undefined, { ...gitEnv, GIT_SSH_COMMAND: "false" }),
            },
            { action: "deleteTagOnServer", tagName: "v1.0" },
        );
        expect(ui.errors).toHaveLength(1);
        expect(ui.errors[0], "no secret in the message").not.toMatch(
            /FAKE|fakeuser|fakepass|p'ass|demo@|frag/,
        );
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
        const executor = new GitExecutor(mine, undefined, gitEnv);
        const runBinary = vi.spyOn(executor, "runBinary");
        ui.answers = ["Delete on Server"];
        await runTagAction(
            { ...deps(), executor },
            { action: "deleteTagOnServer", tagName: "v1.0" },
        );
        expect(ui.errors).toEqual([]);
        expect(refIn(origin, "refs/tags/v1.0")).toBe("");
        expect(refIn(origin, "refs/heads/side"), "no other ref is pushed").toBe("");
        for (const settings of pushSettings(runBinary.mock.calls, true)) {
            expect(settings.has("push"), "no push setting").toBe(false);
            expect(settings.has("mirror"), "no mirror setting").toBe(false);
        }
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

    it("shows Delete failed when reading the remote's settings fails", async () => {
        git(mine, "push", "-q", "origin", "refs/tags/v1.0");
        const executor = new GitExecutor(mine, undefined, gitEnv);
        const runBinary = executor.runBinary.bind(executor);
        vi.spyOn(executor, "runBinary").mockImplementation((args, options) =>
            args.includes("^remote\\.")
                ? Promise.reject(new Error("config broke"))
                : runBinary(args, options),
        );
        await expect(
            runTagAction({ ...deps(), executor }, { action: "deleteTagOnServer", tagName: "v1.0" }),
            "the failure is shown, not thrown",
        ).resolves.toBeUndefined();
        expect(ui.errors).toEqual(["Delete failed: config broke"]);
        expect(refIn(origin, "refs/tags/v1.0")).toBe(first);
    });

    it.each([
        ["moves", () => git(mine, "tag", "-f", "v1.0", second)],
        ["is deleted", () => git(mine, "tag", "-d", "v1.0")],
    ])(
        "refuses Delete on Server when the local tag %s while its question is open",
        async (_, change) => {
            git(mine, "push", "-q", "origin", "refs/tags/v1.0");
            ui.whileAsking = change;
            ui.answers = ["Delete on Server"];
            await run("deleteTagOnServer", "v1.0");
            expect(ui.errors).toEqual([
                "Tag v1.0 moved since you chose it. Refresh the repository and try again.",
            ]);
            expect(refIn(origin, "refs/tags/v1.0"), "the server keeps its tag").toBe(first);
        },
    );

    it("deletes and restores a local tag inside the repository's mutation gate", async () => {
        const executor = new GitExecutor(mine, undefined, gitEnv);
        const gate = executor.runWithinMutationGate.bind(executor);
        const gated: string[][] = [];
        vi.spyOn(executor, "runWithinMutationGate").mockImplementation((operation) =>
            gate((run) =>
                operation((args, options) => {
                    gated.push(args);
                    return run(args, options);
                }),
            ),
        );
        ui.answers = ["Delete"];
        ui.noteAnswer = "Restore";
        await runTagAction({ ...deps(), executor }, { action: "deleteTag", tagName: "v1.0" });
        await followUp();
        expect(
            gated
                .filter((args) => args[0] === "update-ref")
                .map((args) => (args.includes("-d") ? "delete" : "restore")),
            "both ref updates hold the gate",
        ).toEqual(["delete", "restore"]);
        expect(refIn(mine, "refs/tags/v1.0")).toBe(first);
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
        expect(ui.infos).toEqual([`Deleted tag v1.0 on origin at ${origin}.`]);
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
