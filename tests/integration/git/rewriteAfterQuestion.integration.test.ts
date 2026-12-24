// The commands that rewrite commits, against real Git, while something changes before the answer
// (#556), and Edit Commit Message with staged files (#576).

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const messages = vi.hoisted(() => [] as string[]);
/** What happens, once, while a question of this kind is open: a confirmation, a text or a list. */
const during = vi.hoisted(() => ({}) as Record<string, (() => void) | undefined>);

vi.mock("vscode", () => {
    const ask = <T>(kind: string, answer: T): T => {
        const happen = during[kind];
        during[kind] = undefined;
        happen?.();
        return answer;
    };
    return {
        l10n: {
            t: (message: string, args: Record<string, string> = {}) =>
                message.replace(/\{(\w+)\}/g, (_, key: string) => args[key]),
        },
        window: {
            showWarningMessage: async (message: string, options?: object, yes?: string) =>
                options ? ask("confirm", yes) : void messages.push(message),
            showInputBox: async () => ask("text", "new text"),
            showQuickPick: async (items: unknown[]) => ask("list", items[0]),
            showErrorMessage: (message: string) => void messages.push(message),
            createTerminal: () => ({ show: () => void messages.push("terminal") }),
        },
    };
});
vi.mock("../../../src/utils/notifications", () => ({
    showTimedInformationMessage: (message: string) => void messages.push(message),
    runWithNotificationProgress: (_title: string, task: () => unknown) => task(),
}));

import { ChangelistStore } from "../../../src/changes/changelistStore";
import type { CommitActionContext } from "../../../src/commands/commitActionContext";
import {
    dropCommit,
    editCommitMessage,
    squashCommits,
    undoCommit,
} from "../../../src/commands/commitHistoryActions";
import { GitExecutor } from "../../../src/git/executor";
import { RepositoryMutationCoordinator } from "../../../src/git/mutationCoordinator";
import { GitOps } from "../../../src/git/operations";
import { RepositoryLock } from "../../../src/git/repositoryLock";
import { RepositoryMutationGate } from "../../../src/git/repositoryMutationGate";
import { ABSENT_GIT_CONFIG_GLOBAL } from "../../helpers/gitConfigIsolation";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const scratch: string[] = [];
let repo: string;
let store: ChangelistStore;
let gate: RepositoryMutationGate;

function git(...args: string[]): string {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trimEnd();
}

const write = (file: string, text: string): void => writeFileSync(path.join(repo, file), text);

function commit(name: string): void {
    write(`${name}.txt`, `${name}\n`);
    git("add", `${name}.txt`);
    git("commit", "-qm", name);
}

const subjects = (): string[] => git("log", "--format=%s", "main").split("\n");

/** Everything the commands may touch: branches, what is checked out, staged, changed or stashed. */
const state = (): string =>
    [
        git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"),
        git("branch", "--show-current"),
        git("status", "--porcelain"),
        git("diff", "HEAD"),
        git("diff", "--cached"),
        git("stash", "list"),
    ].join("\n--\n");

type Command = (ctx: CommitActionContext) => Promise<void>;

async function run(command: Command, revision: string, executor = new GitExecutor(repo, gate)) {
    const validatedHash = git("rev-parse", revision);
    await command({
        validatedHash,
        short: validatedHash.slice(0, 8),
        executor,
        gitOps: new GitOps(executor),
        mutationGate: gate,
        repoRoot: repo,
        changelists: store,
        refreshAll: async () => undefined,
    } as CommitActionContext);
    return messages.join("\n");
}

beforeEach(() => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", ABSENT_GIT_CONFIG_GLOBAL);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    messages.length = 0;
    for (const kind of Object.keys(during)) during[kind] = undefined;
    const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "ig-556-")));
    scratch.push(folder);
    repo = folder;
    git("init", "-q", "--bare", "origin.git");
    git("init", "-q", "-b", "main", "mine");
    repo = path.join(folder, "mine");
    git("config", "user.name", "T");
    git("config", "user.email", "t@example.com");
    git("remote", "add", "origin", "../origin.git");
    for (const name of ["one", "two", "three", "four"]) commit(name);
    git("push", "-q", "origin", "main~2:refs/heads/main");
    store = new ChangelistStore();
    gate = new RepositoryMutationGate(new RepositoryMutationCoordinator(), new RepositoryLock());
});

afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await removeScratchDirectories(...scratch.splice(0));
});

const only = (name: string) => `${name} is available only for unpushed commits.`;
/** Command, chosen commit, its last question, the refusal, and what a success looks like. */
const COMMANDS: [string, Command, string, string, string, RegExp, string[]][] = [
    [
        "Drop Commit",
        dropCommit,
        "main~1",
        "confirm",
        only("Drop Commit"),
        /^Dropped \w{8} from history\.$/,
        ["four", "two", "one"],
    ],
    [
        "Undo Commit",
        undoCommit,
        "main~1",
        "confirm",
        only("Undo Commit"),
        /^Undid 2 commit\(s\) up to \w{8}\.$/,
        ["two", "one"],
    ],
    [
        "Undo Commit into a changelist",
        undoCommit,
        "main~1",
        "list",
        only("Undo Commit"),
        /^Undid 2 commit\(s\) up to \w{8}\.$/,
        ["two", "one"],
    ],
    [
        "Squash Commits",
        squashCommits,
        "main~1",
        "confirm",
        `Squash Commits failed: ${only("Squash Commits")}`,
        /^Squashed 2 commits into one commit\.$/,
        ["new text", "two", "one"],
    ],
    [
        "Edit Commit Message",
        editCommitMessage,
        "main",
        "text",
        only("Edit Commit Message"),
        /^Commit message updated\.$/,
        ["new text", "three", "two", "one"],
    ],
];

/** With a local change to an undone file, Undo asks for no changelist. */
const prepare = (name: string): void => {
    if (name === "Undo Commit") write("three.txt", "local\n");
};

describe.each(COMMANDS)("%s", (name, command, revision, question, refusal, success, left) => {
    it.each(["the question is open", "it waits for the lock"])(
        "changes nothing when the commit is pushed while %s (#556)",
        async (when) => {
            prepare(name);
            const before = state();
            const push = vi.fn(() => {
                git("push", "-q", "origin", `${git("rev-parse", revision)}:refs/heads/main`);
            });
            during[question] = () => {
                if (when === "the question is open") return push();
                const locked = gate.run.bind(gate);
                vi.spyOn(gate, "run").mockImplementationOnce((...args) => {
                    push();
                    return locked(...args);
                });
            };

            const told = await run(command, revision);

            expect(push, "control: the push did not happen").toHaveBeenCalledOnce();
            expect(state(), "a pushed commit was rewritten").toBe(before);
            expect(told).toBe(refusal);
            if (command !== undoCommit) return;
            // A second store reads what was saved.
            for (const known of [store, new ChangelistStore()]) {
                await known.connect(repo, path.join(repo, ".git"));
                expect(known.get(repo).pendingTargetOperation).toBeUndefined();
                expect(known.get(repo).lists, "a list was left behind").toHaveLength(1);
            }
        },
    );

    it("changes nothing when the last check fails (#556)", async () => {
        prepare(name);
        const before = state();
        const read = GitExecutor.prototype.runBinary;
        const fail = vi.fn(() => Promise.reject(new Error("cannot read")));
        vi.spyOn(GitExecutor.prototype, "runBinary").mockImplementation(function (
            this: GitExecutor,
            args,
            ...rest
        ) {
            const last = args[0] === "rev-list" && args.includes(git("rev-parse", revision));
            return last && args.at(-1) === "--remotes" ? fail() : read.call(this, args, ...rest);
        });

        const told = await run(command, revision);

        expect(fail, "control: nothing was checked").toHaveBeenCalledOnce();
        expect(state(), "a commit was rewritten without the check").toBe(before);
        expect(told).toContain("cannot read");
    });

    it("works when nothing was pushed", async () => {
        prepare(name);
        const asked = vi.fn();
        during[question] = asked;

        expect(await run(command, revision)).toMatch(success);

        expect(subjects()).toEqual(left);
        expect(asked, "control: the question did not come").toHaveBeenCalledOnce();
    });
});

it("Squash Commits puts local changes back when the commit was pushed meanwhile (#556)", async () => {
    write("one.txt", "staged\n");
    git("add", "one.txt");
    write("one.txt", "changed\n");
    write("new.txt", "new\n");
    const before = state();
    during.confirm = () => {
        git("push", "-q", "origin", "main");
    };

    const told = await run(squashCommits, "main~1");

    expect(told).toBe(`Squash Commits failed: ${only("Squash Commits")}`);
    expect(state(), "a change is missing or still stashed").toBe(before);
    expect(readFileSync(path.join(repo, "new.txt"), "utf8")).toBe("new\n");
});

describe("Edit Commit Message, when something else is checked out", () => {
    const MOVED = "HEAD changed while you were editing the message, so nothing was changed.";
    const changes: [string, () => void][] = [
        ["a terminal makes a commit", () => commit("theirs")],
        [
            "another branch with the same commits is checked out",
            () => {
                git("switch", "-q", "twin");
            },
        ],
    ];

    it.each(changes)("changes nothing when %s while the text is open (#556)", async (_, happen) => {
        git("branch", "twin");
        let after = "";
        during.text = () => {
            happen();
            after = state();
        };

        const told = await run(editCommitMessage, "main");

        expect(state(), "another commit or branch was rewritten").toBe(after);
        expect(told).toBe(MOVED);
    });

    it.each(changes)("changes nothing when %s during the first check (#556)", async (_, happen) => {
        git("branch", "twin");
        const executor = new GitExecutor(repo, gate);
        const read = executor.run.bind(executor);
        let after = "";
        vi.spyOn(executor, "run").mockImplementation(async (args, ...rest) => {
            const answer = await read(args, ...rest);
            if (args.includes("--remotes") && !after) {
                happen();
                after = state();
            }
            return answer;
        });

        const told = await run(editCommitMessage, "main", executor);

        expect(state(), "another commit or branch was rewritten").toBe(after);
        expect(told).toBe(MOVED);
    });
});

it.each([
    ["a new file", "A\tnew.txt", () => write("new.txt", "new\n")],
    ["a change to a file of that commit", "M\tfour.txt", () => write("four.txt", "changed\n")],
    ["a deletion", "D\tone.txt", () => rmSync(path.join(repo, "one.txt"))],
])("Edit Commit Message leaves %s staged (#576)", async (_, staged, change) => {
    change();
    git("add", "-A");
    const tree = git("rev-parse", "main^{tree}");

    const told = await run(editCommitMessage, "main");

    expect(told).toBe("Commit message updated.");
    expect(subjects()[0]).toBe("new text");
    expect(git("rev-parse", "main^{tree}"), "the commit has other files now").toBe(tree);
    expect(git("diff", "--cached", "--name-status")).toBe(staged);
});
