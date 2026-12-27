// The commands that rewrite commits, against real Git, while something changes before the answer
// (#556, #579), Edit Commit Message with staged files (#576), and operations nobody can finish any
// more (#581, #582), and the safety copies a Discard leaves behind (#589).

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmdirSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const messages = vi.hoisted(() => [] as string[]);
/** Every confirmation asked, with its detail; each is answered with its button. */
const questions = vi.hoisted(() => [] as string[]);
/** What happens, once, while a question of this kind is open: a confirmation, a text or a list. */
const during = vi.hoisted(() => ({}) as Record<string, (() => void) | undefined>);
/** The entry chosen from a list that has it; otherwise the first one is taken. */
const choice = vi.hoisted(() => ({ label: "" }));
/** How a confirmation that starts with `question` is answered instead; without a button, cancelled. */
const reply = vi.hoisted(() => ({ question: "", button: undefined as string | undefined }));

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
            showWarningMessage: async (
                message: string,
                options?: { detail?: string } | string,
                ...buttons: string[]
            ) => {
                if (typeof options !== "object")
                    return void messages.push(options ? `${message} [${options}]` : message);
                questions.push(`${message}\n${options.detail ?? ""}\n[${buttons.join("] [")}]`);
                const other = reply.question && message.startsWith(reply.question);
                return ask("confirm", other ? reply.button : buttons[0]);
            },
            showInputBox: async () => ask("text", "new text"),
            showQuickPick: async (items: { label: string }[]) =>
                ask("list", items.find((item) => item.label === choice.label) ?? items[0]),
            showErrorMessage: (message: string) => void messages.push(message),
            createTerminal: () => ({ show: () => void messages.push("terminal") }),
        },
    };
});
vi.mock("../../../src/utils/notifications", () => ({
    showTimedInformationMessage: (message: string) => void messages.push(message),
    runWithNotificationProgress: (_title: string, task: () => unknown) => task(),
}));

import { ChangelistPersistence } from "../../../src/changes/changelistPersistence";
import {
    ChangelistStore,
    PendingTargetOperationError,
    TargetOperationLeaseHeldError,
    type TargetOperationLease,
} from "../../../src/changes/changelistStore";
import type { CommitActionContext } from "../../../src/commands/commitActionContext";
import {
    dropCommit,
    editCommitMessage,
    squashCommits,
    undoCommit,
} from "../../../src/commands/commitHistoryActions";
import {
    cherryPickToChangelist,
    revertToChangelist,
} from "../../../src/commands/targetHistoryActions";
import { GitExecutor } from "../../../src/git/executor";
import { RepositoryMutationCoordinator } from "../../../src/git/mutationCoordinator";
import { GitOps } from "../../../src/git/operations";
import { RepositoryLock, RepositoryLockBusyError } from "../../../src/git/repositoryLock";
import { RepositoryMutationGate } from "../../../src/git/repositoryMutationGate";
import { hideSafetyCopies } from "../../../src/git/targetOperationRecovery";
import { controlTargetHistoryWithConfirmation } from "../../../src/views/targetHistoryControl";
import { ABSENT_GIT_CONFIG_GLOBAL } from "../../helpers/gitConfigIsolation";
import { POSIX_PERMISSIONS_ENFORCED } from "../../helpers/platformCapabilities";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const scratch: string[] = [];
/** The real releases of locks that a test kept; without them their heartbeats outlive the test. */
const keptReleases: (() => Promise<void>)[] = [];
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

async function run(
    command: Command,
    revision: string,
    executor = new GitExecutor(repo, gate),
    changelists = store,
) {
    const validatedHash = git("rev-parse", revision);
    await command({
        validatedHash,
        short: validatedHash.slice(0, 8),
        executor,
        gitOps: new GitOps(executor),
        mutationGate: gate,
        repoRoot: repo,
        changelists,
        refreshAll: async () => undefined,
    } as CommitActionContext);
    return messages.join("\n");
}

beforeEach(() => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", ABSENT_GIT_CONFIG_GLOBAL);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    messages.length = 0;
    questions.length = 0;
    choice.label = "";
    Object.assign(reply, { question: "", button: undefined });
    for (const kind of Object.keys(during)) during[kind] = undefined;
    const folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ig-556-")));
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
    await Promise.all(keptReleases.splice(0).map((release) => release()));
    await removeScratchDirectories(...scratch.splice(0));
});

/** No list and no pending operation of an Undo, neither in memory nor on disk. */
async function expectNothingLeft(): Promise<void> {
    for (const known of [store, new ChangelistStore()]) {
        await known.connect(repo, path.join(repo, ".git"));
        expect(known.get(repo).pendingTargetOperation).toBeUndefined();
        expect(known.get(repo).lists, "a list was left behind").toHaveLength(1);
    }
}

/** Lets something happen, once, when Undo looks for conflicts, its last step before the checks. */
function beforeLastChecks(happen: () => void): void {
    const read = GitExecutor.prototype.runBinary;
    let done = false;
    vi.spyOn(GitExecutor.prototype, "runBinary").mockImplementation(function (
        this: GitExecutor,
        args,
        ...rest
    ) {
        if (!done && args.join(" ") === "ls-files -u -z") {
            done = true;
            happen();
        }
        return read.call(this, args, ...rest);
    });
}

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

const changed = (revision: string): string =>
    `The repository or changelists changed. Nothing was applied for ${git("rev-parse", revision).slice(0, 8)}; try again.`;

const MOVED_DURING_EDIT =
    "HEAD changed while you were editing the message, so nothing was changed.";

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
            if (command === undoCommit) await expectNothingLeft();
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

describe.each(COMMANDS)(
    "%s, when something else with the same commits is checked out",
    (name, command, revision, question, _, success, left) => {
        const refused = (): string =>
            ({
                "Drop Commit": "HEAD changed before the rebase started.",
                "Squash Commits":
                    "Squash Commits failed: HEAD moved before Squash Commits could reset it.",
                "Edit Commit Message": MOVED_DURING_EDIT,
            })[name] ?? changed(revision);

        it.each([
            ["the question is open", "main", "twin"],
            ["the first check runs", "main", "twin"],
            ["the question is open", "no branch", "twin"],
            ["the question is open", "main", "no branch"],
        ])(
            "changes nothing when, while %s, it goes from %s to %s (#579)",
            async (when, from, to) => {
                const checkOut = (what: string) =>
                    git("switch", "-q", what === "no branch" ? "--detach" : what);
                prepare(name);
                git("branch", "twin");
                checkOut(from);
                let after = "";
                const happen = () => {
                    checkOut(to);
                    after = state();
                };
                const executor = new GitExecutor(repo, gate);
                const read = executor.run.bind(executor);
                if (when === "the question is open") during[question] = happen;
                else
                    vi.spyOn(executor, "run").mockImplementation(async (args, ...rest) => {
                        const answer = await read(args, ...rest);
                        if (args.includes("--remotes") && !after) happen();
                        return answer;
                    });

                const told = await run(command, revision, executor);

                expect(after, "control: nothing else was checked out").not.toBe("");
                expect(state(), "something else was rewritten").toBe(after);
                expect(told).toBe(refused());
                if (command === undoCommit) await expectNothingLeft();
            },
        );

        it("still works when no branch is checked out", async () => {
            prepare(name);
            git("switch", "-q", "--detach");
            const main = git("rev-parse", "main");

            expect(await run(command, revision)).toMatch(success);

            expect(git("log", "--format=%s", "HEAD").split("\n")).toEqual(left);
            expect(git("rev-parse", "main")).toBe(main);
        });
    },
);

it("Squash Commits puts local changes back when another branch was checked out (#579)", async () => {
    write("one.txt", "staged\n");
    git("add", "one.txt");
    write("one.txt", "changed\n");
    write("new.txt", "new\n");
    git("branch", "twin");
    let after = "";
    during.confirm = () => {
        git("switch", "-q", "twin");
        after = state();
    };

    const told = await run(squashCommits, "main~1");

    expect(told).toBe("Squash Commits failed: HEAD moved before Squash Commits could reset it.");
    expect(state(), "a branch was rewritten, or a change is missing or stashed").toBe(after);
    expect(readFileSync(path.join(repo, "new.txt"), "utf8")).toBe("new\n");
});

describe.each(["Undo Commit", "Undo Commit into a changelist"])(
    "%s, right before HEAD moves",
    (name) => {
        const push = () => void git("push", "-q", "origin", "main");
        it.each<[string, () => void, boolean]>([
            [
                "a branch with the same commits is checked out",
                () => void git("switch", "-q", "twin"),
                false,
            ],
            [
                "a branch with one more commit is checked out",
                () => void git("switch", "-q", "ahead"),
                false,
            ],
            ["the commit is pushed", push, true],
            [
                "a terminal commits and pushes",
                () => {
                    commit("theirs");
                    push();
                },
                // With a changelist, the moved HEAD is noticed first.
                name === "Undo Commit",
            ],
        ])("changes nothing and leaves nothing open when %s (#579)", async (_, happen, pushed) => {
            git("branch", "twin");
            git("switch", "-q", "-c", "ahead");
            commit("extra");
            git("switch", "-q", "main");
            prepare(name);
            let after = "";
            beforeLastChecks(() => {
                happen();
                after = state();
            });
            const refused = pushed ? only("Undo Commit") : changed("main~1");

            const told = await run(undoCommit, "main~1");

            expect(after, "control: nothing happened").not.toBe("");
            expect(state(), "a branch was rewritten").toBe(after);
            expect(told).toBe(refused);
            await expectNothingLeft();
        });
    },
);

describe("Undo Commit into a changelist, with a file staged by someone else", () => {
    const stage = () => {
        write("three.txt", "theirs\n");
        git("add", "three.txt");
    };

    it.each([
        ["the commit is pushed", "together with that"],
        ["the commit is pushed", "when Undo looks for conflicts"],
        ["another branch is checked out", "when Undo looks for conflicts"],
    ])(
        "is refused before it starts when %s during the question, and the file staged %s (#556, #579)",
        async (what, when) => {
            git("branch", "twin");
            const pushed = what === "the commit is pushed";
            let after = "";
            during.list = () => {
                if (pushed) git("push", "-q", "origin", "main");
                else git("switch", "-q", "twin");
                if (when === "together with that") stage();
                after = state();
            };
            if (when !== "together with that")
                beforeLastChecks(() => {
                    stage();
                    after = state();
                });
            const refused = pushed ? only("Undo Commit") : changed("main~1");

            const told = await run(undoCommit, "main~1");

            expect(after, "control: nothing happened").not.toBe("");
            expect(told).toBe(refused);
            expect(state(), "a commit or the staged file was changed").toBe(after);
            await expectNothingLeft();
        },
    );

    it("asks for a review when both happen right before HEAD moves (#556)", async () => {
        const head = git("rev-parse", "main");
        beforeLastChecks(() => {
            git("push", "-q", "origin", "main");
            stage();
        });

        const told = await run(undoCommit, "main~1");

        expect(git("rev-parse", "main")).toBe(head);
        expect(told, "the review is not mentioned").toMatch(
            /^Git changed files for \w{8}, but the changelist update needs review: The commit has already been pushed\. \[Review\]$/,
        );
        expect(store.get(repo).pendingTargetOperation?.phase).toBe("reviewRequired");
    });
});

describe("Undo Commit into a changelist", () => {
    it("saves the checked-out commit but not the branch (#579)", async () => {
        git("switch", "-q", "-c", "zebra");
        const head = git("rev-parse", "HEAD");
        const folder = path.join(repo, ".git", "intelligit");
        const saved = (): string =>
            readdirSync(folder, { recursive: true, withFileTypes: true })
                .filter((entry) => entry.isFile())
                .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
                .join("\n");
        let prepared = "";
        beforeLastChecks(() => {
            prepared = saved();
        });

        expect(await run(undoCommit, "main~1")).toMatch(/^Undid 2 commit\(s\) up to \w{8}\.$/);

        expect(prepared, "control: nothing was saved").toContain(head);
        expect(prepared + saved()).not.toContain("zebra");
    });
});

describe("Edit Commit Message, when something else is checked out", () => {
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
        expect(told).toBe(MOVED_DURING_EDIT);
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
        expect(told).toBe(MOVED_DURING_EDIT);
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

it.each<[string, () => void]>([
    [
        "cherry-pick",
        () => {
            git("switch", "-q", "-c", "side", "main~1");
            write("four.txt", "side\n");
            git("add", "four.txt");
            git("commit", "-qm", "side");
            git("switch", "-q", "main");
            git("cherry-pick", "--no-commit", "side");
        },
    ],
    [
        "stash pop",
        () => {
            write("four.txt", "mine\n");
            git("stash", "-q");
            write("four.txt", "changed\n");
            git("commit", "-qam", "five");
            git("stash", "pop");
        },
    ],
])("Edit Commit Message changes nothing while a %s has conflicts (#576)", async (_, conflict) => {
    expect(conflict).toThrow();
    const everything = () => [
        state(),
        git("ls-files", "-u"),
        readFileSync(path.join(repo, "four.txt"), "utf8"),
    ];
    const before = everything();
    expect(before[1], "control: there are no conflicts").not.toBe("");

    const told = await run(editCommitMessage, "main");

    expect(everything(), "the commit was rewritten").toEqual(before);
    expect(told).toBe("Resolve the conflicts first, then edit the message.");
});

it.each([
    ["Cherry-pick", cherryPickToChangelist, "main", "A\tfour.txt", /^Cherry-picked \w{8} into/],
    ["Revert", revertToChangelist, "main~1", "D\tthree.txt", /^Reverted \w{8} into/],
])(
    "%s into a changelist still works for a pushed commit",
    async (_, command, commit, staged, told) => {
        git("push", "-q", "origin", "main");
        git("switch", "-q", "--detach", "main~1");

        expect(await run(command, commit)).toMatch(told);

        expect(git("diff", "--cached", "--name-status")).toBe(staged);
    },
);

describe("an operation that nobody can finish any more", () => {
    /** The step of the lists that fails, as when VS Code is closed at that moment. */
    const closedAt = (step: "publishTargetOwnership" | "finishTargetOperation") =>
        vi.spyOn(ChangelistStore.prototype, step).mockRejectedValue(new Error("closed"));

    /** A change into a changelist that stops with a conflict in four.txt. */
    async function conflicted(command: Command): Promise<void> {
        write("four.txt", "theirs\n");
        git("commit", "-qam", "theirs");
        write("four.txt", "mine\n");
        git("commit", "-qam", "mine");
        await run(command, "HEAD~1");
        expect(git("ls-files", "-u"), "control: there is no conflict").not.toBe("");
    }

    function resolve(): void {
        write("four.txt", "resolved\n");
        git("add", "four.txt");
    }

    const WAYS: [string, () => Promise<unknown>][] = [
        [
            "an Undo that needs review",
            async () => {
                beforeLastChecks(() => {
                    git("push", "-q", "origin", "main");
                    write("three.txt", "theirs\n");
                    git("add", "three.txt");
                });
                await run(undoCommit, "main~1");
            },
        ],
        [
            "an Undo closed after the branch moved",
            async () => {
                closedAt("publishTargetOwnership");
                await run(undoCommit, "main~1");
            },
        ],
        [
            "an Undo closed at its last step",
            async () => {
                closedAt("finishTargetOperation");
                await run(undoCommit, "main~1");
            },
        ],
        ...(
            [
                ["cherry-pick", cherryPickToChangelist],
                ["revert", revertToChangelist],
            ] as const
        ).flatMap(([name, command]): [string, () => Promise<unknown>][] => [
            [
                `a ${name} after a commit in the terminal`,
                async () => {
                    await conflicted(command);
                    resolve();
                    git("commit", "-qm", "by hand");
                },
            ],
            [
                `a ${name} with open conflicts after a message edit in the terminal`,
                async () => {
                    await conflicted(command);
                    git("commit", "-q", "--amend", "--only", "-m", "by hand");
                },
            ],
        ]),
    ];

    /** The existing command, with every question answered by its button. */
    async function control(action: "continue" | "abort"): Promise<boolean> {
        messages.length = 0;
        questions.length = 0;
        refreshed.mockReset();
        return controlTargetHistoryWithConfirmation({
            gitOps: new GitOps(new GitExecutor(repo, gate)),
            root: repo,
            changelists: store,
            action,
            onConflictStateChanged: async () => refreshed(),
        });
    }
    const refreshed = vi.fn();

    /** As after a restart of VS Code. */
    async function reopen(): Promise<void> {
        vi.restoreAllMocks();
        store = new ChangelistStore();
        await store.connect(repo, path.join(repo, ".git"));
    }

    async function expectFree(): Promise<void> {
        await reopen();
        expect(store.get(repo).pendingTargetOperation, "it is still open").toBeUndefined();
        await (
            await store.beginCommit(repo)
        )();
        await store.create(repo, undefined, "later");
    }

    describe.each(["continue", "abort"] as const)("%s", (action) => {
        it.each(WAYS)("closes %s and changes nothing else (#581, #582)", async (_, stick) => {
            await stick();
            await reopen();
            const { id } = pending()!;
            const before = [state(), git("ls-files", "-u")];

            await control(action);

            expect([state(), git("ls-files", "-u")], "Git was changed").toEqual(before);
            await expectFree();
            // A late repeat of the same request must not run again.
            expect(store.get(repo).targetOperationReceipts?.[id]?.outcome).toBe("aborted");
        });
    });

    const pending = () => store.get(repo).pendingTargetOperation;
    const closings = () => questions.filter((question) => question.startsWith("Close the"));

    it("can be closed without what it saved about the files (#581)", async () => {
        await conflicted(cherryPickToChangelist);
        git("commit", "-q", "--amend", "--only", "-m", "by hand");
        const folder = path.join(repo, ".git/intelligit/changelists/evidence");
        rmSync(path.join(folder, `${pending()!.evidenceHash}.operation.json`));
        const before = [state(), git("ls-files", "-u")];

        await control("abort");

        expect([state(), git("ls-files", "-u")], "Git was changed").toEqual(before);
        await expectFree();
    });

    it.each([
        ["more changed files than the lists can hold", 20_001, "txt"],
        ["a changed file with a line break in its name", 1, "\ntxt"],
    ])("can be closed with %s (#581)", async (_, length, end) => {
        await WAYS[1][1]();
        await reopen();
        const changed = Array.from({ length }, (_, i) => ({ path: `new/${i}.${end}` }));
        vi.spyOn(GitOps.prototype, "getStatus").mockResolvedValue(changed as never);
        await control("abort");
        await expectFree();
    });

    it("can be closed when the changed files cannot be read (#581)", async () => {
        await WAYS[1][1]();
        await reopen();
        vi.spyOn(GitOps.prototype, "getStatus").mockRejectedValue(new Error("no status"));
        await control("abort");
        await expectFree();
    });

    it("can be closed when its branch has no commit any more (#582)", async () => {
        await conflicted(cherryPickToChangelist);
        git("symbolic-ref", "HEAD", "refs/heads/gone");
        await control("continue");
        await expectFree();
    });

    it("is not offered for closing while it can still be finished (#581)", async () => {
        await conflicted(cherryPickToChangelist);
        await control("continue");
        expect(messages.join(), "control: it was finished").toContain("Resolve the conflicts");
        expect(closings()).toEqual([]);
        expect(pending(), "it was closed").toBeDefined();
        resolve();
        await control("continue");
        expect(closings()).toEqual([]);
        await expectFree();
    });

    async function markForReview(changelists = store): Promise<void> {
        const lease = await changelists.acquireTargetOperationLease(repo);
        const { id, phase } = changelists.get(repo).pendingTargetOperation!;
        await changelists.markTargetOperationReview(lease, {
            id,
            revision: changelists.revision(repo),
            expectedPhase: phase,
        });
        await lease.release();
    }

    /** Lets call number `call` of a step fail, after it was written down or before. */
    function stopAt(
        step: "prepareTargetOperation" | "checkpointTargetOperation" | "checkpointTargetAbort",
        call: number,
        written: boolean,
    ): void {
        const real = ChangelistStore.prototype[step] as (...args: unknown[]) => Promise<unknown>;
        let calls = 0;
        vi.spyOn(ChangelistStore.prototype, step).mockImplementation(async function (
            this: ChangelistStore,
            ...args: unknown[]
        ) {
            calls++;
            if (calls < call) return (await real.apply(this, args)) as never;
            if (calls === call && written) await real.apply(this, args);
            throw new Error("closed");
        });
    }

    /** A change into a changelist without a conflict, in one.txt. */
    async function applied(command: Command): Promise<void> {
        write("one.txt", "a\nb\nc\n");
        git("commit", "-qam", "lines");
        git("switch", "-qc", "side");
        write("one.txt", "a\nB\nc\n");
        git("commit", "-qam", "side");
        if (command === cherryPickToChangelist) git("switch", "-q", "main");
        await run(command, "side");
    }

    /** A Discard that stops at step `call`, as when VS Code is closed at that moment. */
    async function halfDiscarded(command: Command, call: number, written: boolean): Promise<void> {
        await conflicted(command);
        stopAt("checkpointTargetAbort", call, written);
        reply.question = "Close the";
        await control("abort");
        reply.question = "";
        expect(pending()?.phase, "control: the discard did not begin").toMatch(/^abort/);
    }

    const edit = (file: string) => () => write(file, "edited later\n");
    const STUCK: [string, "continue" | "abort", () => Promise<void>, () => void][] = [
        [
            "a Discard stopped halfway, then the file is edited",
            "abort",
            () => halfDiscarded(cherryPickToChangelist, 4, true),
            edit("four.txt"),
        ],
        [
            "a Discard stopped halfway, then the file is staged",
            "abort",
            () => halfDiscarded(cherryPickToChangelist, 3, true),
            () => git("add", "four.txt"),
        ],
        [
            "a Discard stopped at its last step, then the file is edited",
            "abort",
            () => halfDiscarded(cherryPickToChangelist, 9, true),
            edit("four.txt"),
        ],
        [
            "a Discard of a Revert stopped after Git had cleaned up",
            "abort",
            () => halfDiscarded(revertToChangelist, 9, false),
            () => undefined,
        ],
        [
            "a Cherry-pick stopped before Git ran",
            "abort",
            async () => {
                stopAt("prepareTargetOperation", 1, true);
                await applied(cherryPickToChangelist);
            },
            () => undefined,
        ],
        [
            "a Revert stopped right after Git ran",
            "abort",
            async () => {
                stopAt("checkpointTargetOperation", 1, false);
                await applied(revertToChangelist);
            },
            () => undefined,
        ],
        [
            "a Cherry-pick stopped after Git ran, then the file is edited",
            "continue",
            async () => {
                closedAt("publishTargetOwnership");
                await applied(cherryPickToChangelist);
            },
            edit("one.txt"),
        ],
        [
            "a Cherry-pick stopped after Git ran, then the file is edited, by Discard",
            "abort",
            async () => {
                closedAt("publishTargetOwnership");
                await applied(cherryPickToChangelist);
            },
            edit("one.txt"),
        ],
        [
            "a Cherry-pick stopped at its last step, then another file is staged",
            "continue",
            async () => {
                closedAt("finishTargetOperation");
                await applied(cherryPickToChangelist);
            },
            () => {
                write("new.txt", "new\n");
                git("add", "new.txt");
            },
        ],
        [
            "a Revert with a conflict, then git reset --hard",
            "continue",
            () => conflicted(revertToChangelist),
            () => git("reset", "-q", "--hard"),
        ],
    ];

    it.each(STUCK)("can be closed after %s (#581)", async (_, action, stick, change) => {
        await stick();
        await reopen();
        expect(pending(), "control: nothing is open").toBeDefined();
        change();

        await control(action);

        expect(closings(), "nobody was asked").toHaveLength(1);
        expect(closings()[0], "the real cause is missing").toContain("This stopped it: ");
        await expectFree();
    });

    it("tells what may be missing after a Discard stopped halfway (#581)", async () => {
        await STUCK[0][2]();
        await reopen();
        STUCK[0][3]();
        await control("abort");
        expect(closings().join()).toContain("a file may be missing");
        expect(closings().join()).toContain(`is in the folder ${COPIES}`);
    });

    it.each([
        [
            "a file that is gone in this branch",
            (file: string) => [write(file, "new\n"), git("add", file)],
        ],
        [
            "a very large file",
            (file: string) => [write(file, "text\n".repeat(1_100_000)), git("add", file)],
        ],
        [
            "a binary file",
            (file: string) => [
                writeFileSync(path.join(repo, file), Buffer.from([0, 1, 255])),
                git("add", file),
            ],
        ],
        [
            "a file that is executable now",
            (file: string) => [
                write(file, "resolved\n"),
                git("add", file),
                git("update-index", "--chmod=+x", file),
            ],
        ],
    ])("can be closed when Continue cannot take %s (#581)", async (kind, resolved) => {
        if (kind === "a file that is gone in this branch") {
            git("switch", "-qc", "side");
            write("four.txt", "theirs\n");
            git("commit", "-qam", "theirs");
            git("switch", "-q", "main");
            git("rm", "-q", "four.txt");
            git("commit", "-qm", "gone");
            await run(cherryPickToChangelist, "side");
        } else await conflicted(cherryPickToChangelist);
        expect(pending(), "control: nothing is open").toBeDefined();
        resolved("four.txt");
        reply.question = "Close the";

        await control("continue");

        expect(closings().join(), "the way to throw it away is missing").toContain(
            'run the command "Discard Uncommitted History Action"',
        );
        expect(pending(), "Cancel closed it").toBeDefined();
        reply.question = "";
        await control("continue");
        await expectFree();
    });

    it.each(["before", "while"])(
        "can be closed when what it saved about the files is gone %s it asks (#581)",
        async (when) => {
            await conflicted(cherryPickToChangelist);
            const folder = path.join(repo, ".git/intelligit/changelists/evidence");
            const lose = () =>
                rmSync(path.join(folder, `${pending()!.evidenceHash}.operation.json`));
            if (when === "before") lose();
            else during.confirm = lose;
            await control("abort");
            expect(closings(), "nobody was asked").toHaveLength(1);
            expect(closings()[0], "the real cause is missing").toContain(
                "This stopped it: Changelist metadata requires review",
            );
            await expectFree();
        },
    );

    it("names a rebase first when what it saved about the files is gone (#581)", async () => {
        await conflicted(cherryPickToChangelist);
        const folder = path.join(repo, ".git/intelligit/changelists/evidence");
        rmSync(path.join(folder, `${pending()!.evidenceHash}.operation.json`));
        mkdirSync(path.join(repo, ".git/rebase-merge"));
        await control("abort");
        expect(closings()).toEqual([]);
        expect(messages.join()).toContain("Finish or abort the rebase");
        expect(pending(), "it was closed").toBeDefined();
    });

    /** Another window does something while the question is open; the answer comes after that. */
    function whileItAsks(happen: () => Promise<void>): void {
        const acquire = ChangelistStore.prototype.acquireTargetOperationLease;
        during.confirm = () => {
            const happened = happen();
            vi.spyOn(store, "acquireTargetOperationLease").mockImplementation(async (root) => {
                await happened;
                return acquire.call(store, root);
            });
        };
    }

    it("does not ask again when another window marked it for review while it asked (#581)", async () => {
        await conflicted(cherryPickToChangelist);
        resolve();
        const other = new ChangelistStore();
        await other.connect(repo, path.join(repo, ".git"));
        whileItAsks(() => markForReview(other));

        await control("continue");

        expect(questions, "one question, not two").toHaveLength(1);
        expect(pending()?.phase, "control: it was not marked").toBe("reviewRequired");
        expect(messages.join()).toBe("Something changed in the meantime. Try again.");
    });

    it.each([
        ["another one takes its place", true],
        ["another window discards it", false],
    ])("only asks to try again when %s while it asks (#581)", async (_, again) => {
        await conflicted(cherryPickToChangelist);
        const first = pending()!.id;
        const other = new ChangelistStore();
        await other.connect(repo, path.join(repo, ".git"));
        whileItAsks(async () => {
            const executor = new GitExecutor(repo, gate);
            await new GitOps(executor).controlTargetHistory(repo, other, "abort", async () => true);
            if (again) await run(cherryPickToChangelist, "HEAD~1", executor, other);
        });

        await control("abort");

        const second = other.get(repo).pendingTargetOperation?.id;
        expect(second, "control: the first one is still open").not.toBe(first);
        expect(second !== undefined, "control: whether another one began").toBe(again);
        expect(messages.at(-1)).toBe("Something changed in the meantime. Try again.");
        expect(closings()).toEqual([]);
        await reopen();
        expect(pending()?.id, "the new one was closed").toBe(second);
    });

    it("says that it completed when only the lock could not be released (#581, #612)", async () => {
        await conflicted(cherryPickToChangelist);
        resolve();
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const acquire = ChangelistPersistence.prototype.acquire;
        during.confirm = () =>
            void vi
                .spyOn(ChangelistPersistence.prototype, "acquire")
                .mockImplementationOnce(async function (this: ChangelistPersistence) {
                    const release = await acquire.call(this);
                    return async () => {
                        await release();
                        throw new Error("no access");
                    };
                });

        await control("continue");

        expect(pending(), "control: it was not completed").toBeUndefined();
        expect(messages).toEqual(["Targeted history completed without a commit."]);
        expect(String(logged.mock.calls), "nobody can see why").toContain("no access");
    });

    it("is not offered for closing while a Revert of the same commit goes on (#581)", async () => {
        closedAt("publishTargetOwnership");
        await applied(cherryPickToChangelist);
        await reopen();
        git("revert", "--no-commit", "side");
        expect(git("rev-parse", "REVERT_HEAD"), "control: Git does not name the commit").toBe(
            pending()!.commit,
        );

        await control("continue");

        expect(closings()).toEqual([]);
        expect(messages.join()).toContain(
            "Finish or abort the rebase, merge, cherry-pick or revert",
        );
        expect(pending(), "it was closed").toBeDefined();
    });

    it("only asks to try again when the file changes while the question is open (#581)", async () => {
        await conflicted(cherryPickToChangelist);
        during.confirm = () => write("four.txt", "typed meanwhile\n");
        await control("abort");
        expect(messages.join()).toContain("Something changed in the meantime");
        expect(closings()).toEqual([]);
        expect(pending(), "it was closed").toBeDefined();
    });

    /** Phases in which it can never be completed, with the question they get. */
    const PAST: [string, () => Promise<void>, string][] = [
        ["that stopped before Git ran", STUCK[4][2], "can no longer be completed"],
        [
            "that needs review",
            async () => {
                await conflicted(cherryPickToChangelist);
                await markForReview();
            },
            "can no longer be completed",
        ],
        ["whose Discard stopped", STUCK[0][2], "was interrupted. Go on with it?"],
    ];

    it.each(PAST)(
        "asks what to do with one %s, instead of completing it (#581)",
        async (_, stick, asked) => {
            await stick();
            await reopen();
            reply.question = asked.startsWith("was") ? "Discarding the" : "The unfinished";
            const before = [state(), JSON.stringify(pending())];

            await control("continue");

            expect(questions, "one question, not two").toHaveLength(1);
            expect(questions[0]).toContain(asked);
            expect(questions[0].includes("[Close Operation]"), "the buttons").toBe(
                !asked.startsWith("was"),
            );
            expect([state(), JSON.stringify(pending())], "Cancel changed something").toEqual(
                before,
            );
            reply.question = "";
            if (asked.startsWith("was")) {
                await control("continue");
                expect(messages.join()).toBe("Targeted history changes discarded.");
            }
        },
    );

    it("is closed from that question without a second one, and the files stay (#581)", async () => {
        await conflicted(cherryPickToChangelist);
        await markForReview();
        const before = [state(), git("ls-files", "-u")];
        Object.assign(reply, { question: "The unfinished", button: "Close Operation" });
        await control("continue");
        expect(questions).toHaveLength(1);
        expect([state(), git("ls-files", "-u")], "Git was changed").toEqual(before);
        await expectFree();
    });

    it("the command Discard asks as before (#581)", async () => {
        await STUCK[0][2]();
        await reopen();
        await control("abort");
        expect(questions[0]).toContain(
            "Discard the reviewed changes from targeted history operation",
        );
        await expectFree();
    });

    it.each([
        ["gitApplied", "publishTargetOwnership"],
        ["ownershipPublished", "finishTargetOperation"],
    ] as const)(
        "Complete finishes one that stopped in the phase %s without a commit (#581)",
        async (phase, step) => {
            closedAt(step);
            await applied(cherryPickToChangelist);
            await reopen();
            expect(pending()?.phase, "control: it stopped somewhere else").toBe(phase);
            const before = state();

            await control("continue");

            expect(questions, "one question, not two").toHaveLength(1);
            expect(questions[0], "it was not asked to complete").toContain(
                "without creating a commit?",
            );
            expect(messages.join()).toBe("Targeted history completed without a commit.");
            expect(state(), "a commit or the files were changed").toBe(before);
            await expectFree();
        },
    );

    it.each(["publishTargetOwnership", "finishTargetOperation"] as const)(
        "the command Discard asks to complete one that stopped at %s (#581)",
        async (step) => {
            closedAt(step);
            await applied(cherryPickToChangelist);
            await reopen();
            const before = state();
            reply.question = "The unfinished";
            await control("abort");
            expect(questions, "one question, not two").toHaveLength(1);
            expect(questions[0]).toContain("can no longer be discarded");
            expect(questions[0]).toContain("[Complete Without Commit]");
            expect(pending(), "Cancel changed something").toBeDefined();

            reply.question = "";
            await control("abort");
            expect(messages.join()).toBe("Targeted history completed without a commit.");
            expect(state(), "the files were changed").toBe(before);
            expect(closings()).toEqual([]);
            await expectFree();
        },
    );

    it.each(["continue", "abort"] as const)(
        "asks at once what to do when completing it by %s ends in a review (#581)",
        async (action) => {
            write("windows.txt", "text\n");
            git("add", "windows.txt");
            git("commit", "-qm", "windows");
            git("config", "core.autocrlf", "true");
            rmSync(path.join(repo, "windows.txt"));
            git("checkout", "--", "windows.txt");
            closedAt("publishTargetOwnership");
            await run(revertToChangelist, "HEAD");
            await reopen();
            // Git now reads the file that the Revert removed as another one than before.
            git("config", "core.autocrlf", "false");
            reply.question = 'The unfinished action "Revert" can no longer be completed';

            await control(action);

            expect(questions).toHaveLength(2);
            expect(questions[1]).toContain("[Discard Targeted Changes] [Close Operation]");
            expect(pending()?.phase).toBe("reviewRequired");
            reply.question = "";
            await control("continue");
            expect(messages.join()).toBe("Targeted history changes discarded.");
            expect(existsSync(path.join(repo, "windows.txt")), "the file is not back").toBe(true);
            await expectFree();
        },
    );

    it("offers only Close when its last step ends in a review (#581)", async () => {
        closedAt("publishTargetOwnership");
        await applied(cherryPickToChangelist);
        await reopen();
        const publish = ChangelistStore.prototype.publishTargetOwnership;
        vi.spyOn(store, "publishTargetOwnership").mockImplementation(async (...args) => {
            const published = await publish.apply(store, args);
            write("one.txt", "typed meanwhile\n");
            return published;
        });

        await control("continue");

        expect(pending(), "it was not closed").toBeUndefined();
        expect(questions).toHaveLength(2);
        expect(closings()).toHaveLength(1);
        await expectFree();
    });

    /** Another branch with the same files, so that the terminal can switch to it at any time. */
    function switchAway(): void {
        git("branch", "away", git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "away"));
        git("switch", "-q", "away");
    }

    it.each([
        ["continue", "with resolved conflicts"],
        ["abort", "with resolved conflicts"],
        ["continue", "whose Discard stopped"],
        ["abort", "whose Discard stopped"],
    ] as const)("%s says to switch back for one %s (#581)", async (action, which) => {
        const discarding = which === "whose Discard stopped";
        if (discarding) await halfDiscarded(cherryPickToChangelist, 9, true);
        else {
            await conflicted(cherryPickToChangelist);
            resolve();
        }
        await reopen();
        const start = git("rev-parse", "--short=8", "HEAD");
        switchAway();
        reply.question = "Close the";

        await control(action);

        expect(questions, "one question, not two").toHaveLength(1);
        expect(questions[0]).toContain(`no longer at commit ${start}`);
        expect(questions[0]).toContain("switch back");
        expect(questions[0], "untrue after a switch").not.toMatch(
            /cannot go on|no longer finish|Discard Uncommitted/,
        );
        expect(questions[0].includes("a file may be missing")).toBe(discarding);
        expect(pending(), "Cancel closed it").toBeDefined();

        git("switch", "-q", "main");
        reply.question = "";
        await control(action);
        expect(closings()).toEqual([]);
        await expectFree();
    });

    it("is not offered for closing while a rebase has moved the branch (#581)", async () => {
        await conflicted(cherryPickToChangelist);
        resolve();
        switchAway();
        mkdirSync(path.join(repo, ".git/rebase-merge"));
        await control("continue");
        expect(closings()).toEqual([]);
        expect(messages.join()).toContain("Finish or abort the rebase");
        expect(pending(), "it was closed").toBeDefined();
    });

    it("can be closed when nobody can tell what is in the way (#581)", async () => {
        await STUCK[0][2]();
        await reopen();
        STUCK[0][3]();
        const real = GitExecutor.prototype.run;
        let asked = 0;
        vi.spyOn(GitExecutor.prototype, "run").mockImplementation(function (
            this: GitExecutor,
            ...args
        ) {
            if (!args[0].includes("index.lock")) return real.apply(this, args);
            asked++;
            return Promise.reject(new Error("no answer"));
        });
        await control("abort");
        expect(asked, "control: nobody looked").toBeGreaterThan(0);
        expect(closings(), "nobody was asked").toHaveLength(1);
        await expectFree();
    });

    it("stays open and says so when the lists change while Close asks (#581)", async () => {
        await WAYS[2][1]();
        await reopen();
        const other = new ChangelistStore();
        await other.connect(repo, path.join(repo, ".git"));
        const { destinationId } = pending()!;
        let saved: Promise<unknown> | undefined;
        during.confirm = () =>
            void (saved = other.saveDraft(
                repo,
                destinationId,
                other.draft(repo, destinationId),
                "my words",
            ));
        const acquire = ChangelistStore.prototype.acquireTargetOperationLease;
        vi.spyOn(store, "acquireTargetOperationLease").mockImplementation(async (root) => {
            await saved;
            return acquire.call(store, root);
        });

        await control("abort");

        expect(messages.join()).toContain("The operation was not closed: ");
        expect(pending(), "it was closed").toBeDefined();
        await control("abort");
        await expectFree();
    });

    it("names the index lock of a linked worktree (#581)", async () => {
        git("worktree", "add", "-q", "-b", "linked", "../linked", "main");
        repo = path.join(repo, "../linked");
        const gitDir = path.resolve(repo, git("rev-parse", "--git-dir"));
        await store.connect(repo, gitDir);
        await conflicted(cherryPickToChangelist);
        const lock = path.join(gitDir, "index.lock");
        writeFileSync(lock, "");
        await control("abort");
        expect(messages.join()).toContain(`delete the file ${lock}`);
        expect(pending(), "it was closed").toBeDefined();
    });

    it.each([
        ["a rebase", "rebase-merge/x"],
        ["a rebase of patches", "rebase-apply/x"],
        ["a merge", "MERGE_HEAD"],
        ["another Git command", "index.lock"],
        ["a cherry-pick", "CHERRY_PICK_HEAD"],
        ["a cherry-pick of the same commit", "CHERRY_PICK_HEAD"],
        ["a series of commits", "sequencer/todo"],
    ])("is not offered for closing while %s goes on (#581)", async (what, file) => {
        await halfDiscarded(cherryPickToChangelist, 3, true);
        await reopen();
        const target = path.join(repo, ".git", file);
        mkdirSync(path.dirname(target), { recursive: true });
        const same = what.endsWith("same commit") && pending()!.commit;
        writeFileSync(target, `${same || git("rev-parse", "main")}\n`);

        await control("abort");

        expect(closings()).toEqual([]);
        expect(messages.join(), "it does not say what to do").toContain(
            file === "index.lock"
                ? `delete the file ${target}`
                : "Finish or abort the rebase, merge, cherry-pick or revert",
        );
        expect(pending(), "it was closed").toBeDefined();
        rmSync(target);
        if (file.includes("/")) rmdirSync(path.dirname(target));
        await control("abort");
        expect(closings(), "the discard was not finished").toEqual([]);
        await expectFree();
    });

    const COPIES = ".intelligit-recovery";
    const marker = (): string => path.join(repo, COPIES, ".gitignore");
    /** The names and texts of all safety copies. */
    const copies = (): string[] =>
        existsSync(path.join(repo, COPIES))
            ? readdirSync(path.join(repo, COPIES), { recursive: true, encoding: "utf8" })
                  .filter((name) => /[\\/]\d+$/.test(name))
                  .map((name) => `${name}: ${readFileSync(path.join(repo, COPIES, name), "utf8")}`)
            : [];
    const newFiles = (): string => git("status", "--porcelain", "-uall");

    it("keeps the safety copies of a Discard when everything is committed, stashed or rolled back (#589)", async () => {
        await conflicted(cherryPickToChangelist);
        write("four.txt", "half resolved\n");
        await control("abort");
        const saved = copies();
        expect(saved.join(), "control: there is no safety copy").toContain("half resolved");
        write("new.txt", "new\n");
        expect(newFiles()).toBe("?? new.txt");
        const gitOps = new GitOps(new GitExecutor(repo, gate));

        await gitOps.stashSave();
        expect(copies(), "Stash took them").toEqual(saved);
        git("stash", "pop", "-q");
        git("add", "-A");
        expect(git("diff", "--cached", "--name-only")).toBe("new.txt");
        await gitOps.rollbackAll();
        expect(copies(), "Rollback deleted them").toEqual(saved);
    });

    /** A folder of safety copies whose `.gitignore` cannot be used. */
    const UNUSABLE: [string, () => void][] = [
        ["cannot be written", () => mkdirSync(marker(), { recursive: true })],
        [
            "belongs to someone else and hides nothing",
            () => {
                mkdirSync(path.dirname(marker()), { recursive: true });
                writeFileSync(marker(), "*.log\n");
            },
        ],
        ...(process.platform === "win32"
            ? []
            : [
                  [
                      "is a link",
                      () => {
                          write("four.log", "*\n");
                          mkdirSync(path.dirname(marker()), { recursive: true });
                          symlinkSync(path.join(repo, "four.log"), marker());
                      },
                  ] as [string, () => void],
              ]),
    ];

    describe.each(UNUSABLE)("when the .gitignore of the safety copies %s", (_, spoil) => {
        it("a Discard moves nothing and can be repeated (#589)", async () => {
            await conflicted(cherryPickToChangelist);
            spoil();
            const before = [state(), git("ls-files", "-u"), JSON.stringify(pending())];

            reply.question = "Close the";
            await control("abort");
            reply.question = "";

            expect(closings().join()).toContain(`Check the .gitignore in that folder`);
            expect([state(), git("ls-files", "-u"), JSON.stringify(pending())]).toEqual(before);
            expect(copies()).toEqual([]);
            await removeScratchDirectories(marker());
            await control("abort");
            await expectFree();
        });

        it("Close still closes and says to copy them first (#589)", async () => {
            await conflicted(cherryPickToChangelist);
            git("commit", "-q", "--amend", "--only", "-m", "by hand");
            spoil();
            await control("abort");
            expect(messages.join()).toContain(`Git does not ignore the folder ${COPIES}`);
            await expectFree();
        });
    });

    it.each([
        ["of someone else, which hides everything", "# mine\n*\n", "# mine\n*\n"],
        ["that was cut off while it was written", "", "*\n"],
    ])("a Discard works with a .gitignore %s (#589)", async (_, text, after) => {
        await conflicted(cherryPickToChangelist);
        mkdirSync(path.dirname(marker()));
        writeFileSync(marker(), text);
        await control("abort");
        await expectFree();
        expect(readFileSync(marker(), "utf8")).toBe(after);
        expect(newFiles()).toBe("");
    });

    it("hides safety copies that an older version left halfway, before it goes on (#589)", async () => {
        await halfDiscarded(cherryPickToChangelist, 1, true);
        await reopen();
        await removeScratchDirectories(path.join(repo, COPIES));
        await control("abort");
        await expectFree();
        expect(copies(), "control: nothing was moved").toHaveLength(1);
        expect(newFiles()).toBe("");
    });

    it.each([true, false])(
        "Close hides safety copies only when there are some: %s (#589)",
        async (some) => {
            await conflicted(cherryPickToChangelist);
            git("commit", "-q", "--amend", "--only", "-m", "by hand");
            if (some) mkdirSync(path.join(repo, COPIES, "old"), { recursive: true });
            if (some) write(`${COPIES}/old/0`, "old\n");
            await control("abort");
            await expectFree();
            expect(existsSync(path.join(repo, COPIES))).toBe(some);
            expect(newFiles()).not.toContain(COPIES);
            expect(messages.join()).not.toContain(COPIES);
        },
    );

    /** Neither a new file for Git, nor deleted by "Rollback all". */
    async function expectCopiesSafe(): Promise<void> {
        const saved = copies();
        expect(saved, "control: there is no safety copy").not.toEqual([]);
        expect(newFiles(), "Git lists a safety copy as a new file").not.toContain(COPIES);
        await new GitOps(new GitExecutor(repo, gate)).rollbackAll();
        expect(copies(), "Rollback deleted them").toEqual(saved);
    }

    /** As an older version left them: moved away, and nothing hides them. */
    const unhide = () => rmSync(marker());

    describe("with a .gitignore that does not hide every copy (#598)", () => {
        beforeEach(async () => {
            for (const text of ["theirs\n", "mine\n"]) {
                write("three.txt", text);
                write("four.txt", text);
                git("commit", "-qam", text.trim());
            }
            await run(cherryPickToChangelist, "HEAD~1");
            expect(git("diff", "--name-only", "--diff-filter=U")).toBe("four.txt\nthree.txt");
            mkdirSync(path.dirname(marker()));
        });

        it.each([
            ["a rule for the first one", "# mine\n.gitignore\n*/0\n"],
            ["a rule that shows the second one", "*\n!*/\n!1\n"],
        ])("a Discard moves nothing with %s", async (_, rules) => {
            writeFileSync(marker(), rules);
            reply.question = "Close the";
            await control("abort");
            expect(newFiles(), "Git lists a safety copy as a new file").not.toContain(COPIES);
            expect(copies()).toEqual([]);
            expect(closings().join()).toContain("Check the .gitignore in that folder");
            expect(readFileSync(marker(), "utf8"), "the lines are gone").toBe(rules);
        });

        it("a Discard that goes on moves nothing with a rule for the first one", async () => {
            stopAt("checkpointTargetAbort", 1, true);
            reply.question = "Close the";
            await control("abort");
            await reopen();
            writeFileSync(marker(), "# mine\n.gitignore\n*/0\n");
            await control("abort");
            expect(closings().join()).toContain("Check the .gitignore in that folder");
            expect(copies()).toEqual([]);
        });

        it("a Discard works with a rule that shows nothing, as its folder is hidden", async () => {
            writeFileSync(marker(), "*\n!1\n");
            await control("abort");
            await expectFree();
            expect(copies()).toHaveLength(2);
            await expectCopiesSafe();
        });

        it("a Discard moves nothing while Git shows a copy of an older one", async () => {
            mkdirSync(path.join(repo, COPIES, "old"));
            write(`${COPIES}/old/7`, "old\n");
            writeFileSync(marker(), "*\n!*/\n!7\n");
            reply.question = "Close the";
            await control("abort");
            expect(copies(), "it moved something").toHaveLength(1);
            expect(closings().join()).toContain("Git would treat the safety copies");
        });

        it("a Discard moves nothing while Git shows the .gitignore itself", async () => {
            writeFileSync(marker(), "*/\n");
            reply.question = "Close the";
            await control("abort");
            expect(copies(), "Rollback would delete the rules, then these").toEqual([]);
            expect(closings().join()).toContain("Check the .gitignore in that folder");
            writeFileSync(marker(), "*/\n.gitignore\n");
            await control("abort");
            await expectFree();
            await expectCopiesSafe();
        });

        it("counts as not hidden when there is no copy to ask Git about", async () => {
            writeFileSync(marker(), ".gitignore\n");
            const git = new GitExecutor(repo, gate);
            await expect(hideSafetyCopies(git, repo, randomUUID(), 0)).rejects.toThrow(
                "Git would treat the safety copies",
            );
        });

        it.each([
            ["a rule for the first one", "# mine\n.gitignore\n*/0\n"],
            ["a rule that shows the .gitignore itself", "*/\n"],
        ])("Close says that Git does not ignore the folder with %s", async (_, rules) => {
            stopAt("checkpointTargetAbort", 4, true);
            reply.question = "Close the";
            await control("abort");
            reply.question = "";
            await reopen();
            expect(copies(), "control: not every copy is there").toHaveLength(2);
            writeFileSync(marker(), rules);
            write("four.txt", "edited later\n");
            await control("abort");
            expect(messages.join()).toContain(`Git does not ignore the folder ${COPIES}`);
            expect(readFileSync(marker(), "utf8"), "the lines are gone").toBe(rules);
            await expectFree();
        });
    });

    it.each([4, 9])(
        "hides copies that an older version left after step %i of a Discard (#598)",
        async (call) => {
            await halfDiscarded(cherryPickToChangelist, call, true);
            await reopen();
            unhide();
            await control("abort");
            await expectFree();
            await expectCopiesSafe();
        },
    );

    it.each(["Close", "a repeated Discard"])(
        "%s ends a Discard that stops at its last step for the .gitignore (#598)",
        async (way) => {
            await halfDiscarded(cherryPickToChangelist, 9, true);
            await reopen();
            writeFileSync(marker(), "*.log\n");
            reply.question = way === "Close" ? "" : "Close the";

            await control("abort");

            expect(closings().join(), "Close was not offered").toContain("Check the .gitignore");
            if (way === "Close") {
                expect(messages.join()).toContain(`Git does not ignore the folder ${COPIES}`);
                return expectFree();
            }
            expect(pending(), "control: it was closed").toBeDefined();
            unhide();
            await control("abort");
            expect(messages).toEqual(["Targeted history changes discarded."]);
            await expectFree();
            await expectCopiesSafe();
        },
    );

    it("a refused Close changes nothing about the operation (#598)", async () => {
        await STUCK[0][2]();
        await reopen();
        unhide();
        const everything = () => [
            JSON.stringify(store.get(repo)),
            git("ls-files", "-u"),
            git("diff", "HEAD"),
            copies(),
        ];
        const before = everything();
        const { id, phase } = pending()!;
        const revision = store.revision(repo);
        const gitOps = new GitOps(new GitExecutor(repo, gate));
        for (const wrong of [
            { revision: revision + 1, expectedPhase: phase },
            { revision, expectedPhase: "conflicted" as const },
        ])
            await expect(
                gitOps.closeTargetOperation(repo, store, { id, ...wrong }),
            ).rejects.toThrow(/changed/);
        expect(everything()).toEqual(before);
    });

    it("has hidden the copies when VS Code ends right after closing (#598)", async () => {
        // Its Discard refuses before it hides anything, so only Close can.
        await conflicted(cherryPickToChangelist);
        git("commit", "-q", "--amend", "--only", "-m", "by hand");
        mkdirSync(path.join(repo, COPIES, "old"), { recursive: true });
        write(`${COPIES}/old/0`, "old\n");
        let hidden: boolean | undefined;
        during.confirm = () => void (hidden = existsSync(marker()));
        const close = ChangelistStore.prototype.closeTargetOperation;
        vi.spyOn(store, "closeTargetOperation").mockImplementation(async (...args) => {
            await close.apply(store, args);
            throw new Error("closed");
        });
        await control("abort");
        expect(hidden, "control: they were hidden before Close").toBe(false);
        await expectFree();
        expect(Object.keys(store.get(repo).files).join(), "a copy is in a list").not.toContain(
            COPIES,
        );
        await expectCopiesSafe();
    });

    /** The lock files of the lists and of the repository, which a close takes in this order. */
    const LOCKS = ["changelists/metadata.lock", "repo.lock"] as const;

    /** From the close on, this lock file stays, as when another program holds it on Windows. */
    function keepLock(name: (typeof LOCKS)[number]): void {
        const acquire = RepositoryLock.prototype.acquire;
        during.confirm = () =>
            void vi.spyOn(RepositoryLock.prototype, "acquire").mockImplementation(async function (
                this: RepositoryLock,
                directory,
            ) {
                const release = await acquire.call(this, directory);
                const { lockFileName } = this as unknown as { lockFileName: string };
                if (lockFileName !== path.basename(name)) return release;
                keptReleases.push(release);
                return () => Promise.reject(new Error(`EPERM: unlink ${lockFileName}`));
            });
    }

    describe.each(LOCKS)("when the lock file %s cannot be removed (#598)", (name) => {
        it("Close says that it closed, and refreshes", async () => {
            await WAYS[1][1]();
            await reopen();
            const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
            keepLock(name);

            await control("abort");

            expect(existsSync(path.join(repo, ".git/intelligit", name)), "control").toBe(true);
            expect(pending(), "control: it was not closed").toBeUndefined();
            expect(messages).toEqual(["The unfinished operation is closed."]);
            expect(refreshed, "the views were not refreshed").toHaveBeenCalledOnce();
            expect(String(logged.mock.calls), "nobody can see why").toContain("EPERM: unlink");
        });

        it("a close that failed gives its own cause", async () => {
            await WAYS[1][1]();
            await reopen();
            const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
            keepLock(name);
            vi.spyOn(store, "closeTargetOperation").mockRejectedValue(new Error("disk full"));

            await control("abort");

            expect(pending(), "control: it was closed").toBeDefined();
            expect(messages).toEqual(["The operation was not closed: disk full"]);
            expect(String(logged.mock.calls), "nobody can see why").toContain("EPERM: unlink");
        });
    });

    /** Complete and Discard, how each one ends well, and the step each one fails at otherwise. */
    const ENDS = [
        [
            "Complete",
            "continue",
            "Targeted history completed without a commit.",
            "publishTargetOwnership",
            "finishTargetOperation",
        ],
        [
            "Discard",
            "abort",
            "Targeted history changes discarded.",
            "checkpointTargetAbort",
            "finishTargetAbort",
        ],
    ] as const;

    /** An operation with a conflict, ready to be completed or discarded; Close offers are declined. */
    async function readyFor(action: "continue" | "abort"): Promise<void> {
        await conflicted(cherryPickToChangelist);
        if (action === "continue") resolve();
        Object.assign(reply, { question: "Close the", button: undefined });
    }

    // Only the lists' lock: repo.lock is taken again for each step of a Discard, and the gate lets
    // its release error replace the step's own (#623).
    describe.each(LOCKS.slice(0, 1))("when the lock file %s cannot be removed (#612)", (name) => {
        it.each(ENDS)("%s says that it finished, and logs why", async (_, action, done) => {
            await readyFor(action);
            const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
            keepLock(name);

            await control(action);

            expect(existsSync(path.join(repo, ".git/intelligit", name)), "control").toBe(true);
            expect(pending(), "control: it did not finish").toBeUndefined();
            expect(messages).toEqual([done]);
            expect(String(logged.mock.calls), "nobody can see why").toContain("EPERM: unlink");
        });

        it.each(ENDS)("a %s that failed gives its own cause", async (_, action, _done, step) => {
            await readyFor(action);
            const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
            keepLock(name);
            vi.spyOn(store, step).mockRejectedValue(new Error("disk full"));

            await control(action);

            expect(pending(), "control: it finished").toBeDefined();
            const shown = [...messages, ...questions].join("\n");
            expect(shown, "its own cause is not shown").toContain("disk full");
            expect(shown, "the lock is blamed").not.toContain("EPERM");
            expect(String(logged.mock.calls), "nobody can see why").toContain("EPERM: unlink");
        });
    });

    it.each(ENDS)(
        "a %s that failed with its locks free gives its own cause (#612)",
        async (_, action, _done, step) => {
            await readyFor(action);
            vi.spyOn(store, step).mockRejectedValue(new Error("disk full"));

            await control(action);

            expect(pending(), "control: it finished").toBeDefined();
            expect([...messages, ...questions].join("\n")).toContain("disk full");
        },
    );

    describe.skipIf(!POSIX_PERMISSIONS_ENFORCED || process.getuid?.() === 0)(
        "when the folder of the lists' lock is read-only at the end (#612)",
        () => {
            it("a Complete that ends in a review names the lock, and the operation stays", async () => {
                write("windows.txt", "text\n");
                git("add", "windows.txt");
                git("commit", "-qm", "windows");
                git("config", "core.autocrlf", "true");
                rmSync(path.join(repo, "windows.txt"));
                git("checkout", "--", "windows.txt");
                closedAt("publishTargetOwnership");
                await run(revertToChangelist, "HEAD");
                await reopen();
                // Git now reads the file that the Revert removed as another one than before.
                git("config", "core.autocrlf", "false");
                vi.spyOn(console, "error").mockImplementation(() => undefined);
                const folder = path.dirname(path.join(repo, ".git/intelligit", LOCKS[0]));
                const publish = ChangelistStore.prototype.publishTargetOwnership;
                vi.spyOn(store, "publishTargetOwnership").mockImplementationOnce(
                    async (...args) => {
                        const published = await publish.apply(store, args);
                        chmodSync(folder, 0o500);
                        return published;
                    },
                );
                Object.assign(reply, { question: "Close the", button: undefined });
                try {
                    await control("continue");
                    expect(pending()?.phase, "control: it did not end in a review").toBe(
                        "reviewRequired",
                    );
                    const shown = [...messages, ...questions].join("\n");
                    expect(shown, "the lock is not named").toMatch(/EACCES/);
                    expect(shown, "it says that Git was not changed").not.toContain(
                        "Git was not changed",
                    );
                } finally {
                    chmodSync(folder, 0o700);
                }
                Object.assign(reply, { question: "", button: undefined });
                await control("continue");
                expect(messages, "it cannot go on once the lock is gone").toEqual([
                    "Targeted history changes discarded.",
                ]);
            });

            it.each(ENDS)(
                "%s names the lock that reading it left behind, and offers no Close",
                async (_, action, done) => {
                    await readyFor(action);
                    vi.spyOn(console, "error").mockImplementation(() => undefined);
                    const folder = path.dirname(path.join(repo, ".git/intelligit", LOCKS[0]));
                    const acquire = ChangelistPersistence.prototype.acquire;
                    // The first lease is the one of reading it; its lock file stays from then on.
                    vi.spyOn(ChangelistPersistence.prototype, "acquire").mockImplementationOnce(
                        async function (this: ChangelistPersistence) {
                            const release = await acquire.call(this);
                            return async () => {
                                chmodSync(folder, 0o500);
                                await release();
                            };
                        },
                    );
                    const { phase } = pending()!;
                    try {
                        await control(action);
                        expect(closings(), "Close is offered for what nothing touched").toEqual([]);
                        expect(messages.join("\n"), "the lock is not named").toMatch(/EACCES/);
                        expect(pending()?.phase, "control: something touched it").toBe(phase);
                    } finally {
                        chmodSync(folder, 0o700);
                    }
                    Object.assign(reply, { question: "", button: undefined });
                    await control(action);
                    expect(messages, "it is not done once the lock is gone").toEqual([done]);
                },
            );

            it.each(ENDS)(
                "%s finished, and the next step takes the lock once it can be removed",
                async (_, action, done, _step, last) => {
                    await readyFor(action);
                    vi.spyOn(console, "error").mockImplementation(() => undefined);
                    const lock = path.join(repo, ".git/intelligit", LOCKS[0]);
                    const finish = ChangelistStore.prototype[last] as (
                        ...args: unknown[]
                    ) => Promise<unknown>;
                    vi.spyOn(store, last).mockImplementation(async (...args: unknown[]) => {
                        const finished = await finish.apply(store, args);
                        chmodSync(path.dirname(lock), 0o500);
                        return finished as never;
                    });
                    try {
                        await control(action);
                        expect(existsSync(lock), "control: it was removed").toBe(true);
                        expect(messages).toEqual([done]);
                        // The next change to the lists, here a new list, is what the user does next.
                        await expect(
                            store.create(repo, undefined, "later"),
                            "the next step does not say why it cannot go on",
                        ).rejects.toThrow(/EACCES/);
                    } finally {
                        chmodSync(path.dirname(lock), 0o700);
                    }
                    await store.create(repo, undefined, "later");
                    expect(
                        store.get(repo).lists.map((list) => list.name),
                        "the next step failed once the lock could be removed",
                    ).toContain("later");
                    expect(existsSync(lock), "the lock stays").toBe(false);
                },
            );
        },
    );

    describe.skipIf(!POSIX_PERMISSIONS_ENFORCED || process.getuid?.() === 0)(
        "when the folder of a lock is read-only after the close (#598)",
        () => {
            it.each(LOCKS)("the window goes on after %s could not be removed", async (name) => {
                await WAYS[1][1]();
                await reopen();
                vi.spyOn(console, "error").mockImplementation(() => undefined);
                const lock = path.join(repo, ".git/intelligit", name);
                const close = ChangelistStore.prototype.closeTargetOperation;
                vi.spyOn(store, "closeTargetOperation").mockImplementation(async (...args) => {
                    const closed = await close.apply(store, args);
                    chmodSync(path.dirname(lock), 0o500);
                    return closed;
                });
                try {
                    await control("abort");
                    expect(existsSync(lock), "control: it was removed").toBe(true);
                } finally {
                    chmodSync(path.dirname(lock), 0o700);
                }
                expect(messages).toEqual(["The unfinished operation is closed."]);
                await store.create(repo, undefined, "later");
                await new GitOps(new GitExecutor(repo, gate)).rollbackAll();
                expect(existsSync(lock), "the lock stays").toBe(false);
            });
        },
    );

    it("Close says that another one is running, not that its lock could not be removed (#598)", async () => {
        await WAYS[1][1]();
        await reopen();
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        keepLock(LOCKS[0]);
        vi.spyOn(GitExecutor.prototype, "runWithinMutationGate").mockRejectedValue(
            new RepositoryLockBusyError(),
        );
        await control("abort");
        expect(messages.join()).toContain("Try again in a moment");
        expect(pending(), "it was closed").toBeDefined();
    });

    it("Close says that it closed when saving it failed after the last write (#598)", async () => {
        await WAYS[1][1]();
        await reopen();
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const save = ChangelistPersistence.prototype.write;
        during.confirm = () =>
            void vi
                .spyOn(ChangelistPersistence.prototype, "write")
                .mockImplementationOnce(async function (this: ChangelistPersistence, lists) {
                    await save.call(this, lists);
                    throw new Error("EIO: fsync");
                });
        await control("abort");
        expect(messages).toEqual(["The unfinished operation is closed."]);
        expect(String(logged.mock.calls)).toContain("EIO: fsync");
        await expectFree();
    });

    it("gives the cause of a failed close when the lists cannot be read either (#598)", async () => {
        await WAYS[1][1]();
        await reopen();
        vi.spyOn(store, "closeTargetOperation").mockImplementation(() => {
            vi.spyOn(store, "get").mockImplementation(() => {
                throw new Error("unreadable");
            });
            return Promise.reject(new Error("disk full"));
        });
        await control("abort");
        expect(messages).toEqual(["The operation was not closed: disk full"]);
    });

    it.each([
        ["closed", "abort", "aborted"],
        ["not closed", "continue", "applied"],
    ] as const)(
        "a Close that comes too late counts as %s after another window chose %s (#598)",
        async (_, action, outcome) => {
            await conflicted(cherryPickToChangelist);
            resolve();
            const { id, phase: expectedPhase } = pending()!;
            const expected = { id, revision: store.revision(repo), expectedPhase };
            const gitOps = new GitOps(new GitExecutor(repo, gate));
            await control(action);
            expect(store.get(repo).targetOperationReceipts?.[id]?.outcome).toBe(outcome);
            vi.spyOn(console, "error").mockImplementation(() => undefined);
            const closing = gitOps.closeTargetOperation(repo, store, expected);
            if (outcome === "aborted") await expect(closing).resolves.toBe(false);
            else await expect(closing).rejects.toThrow(/changed/);
        },
    );

    it("leaves the normal rebase or merge step alone when nothing is unfinished (#598)", async () => {
        await store.connect(repo, path.join(repo, ".git"));
        expect(await control("continue")).toBe(false);
        expect(await control("abort")).toBe(false);
        expect([...questions, ...messages]).toEqual([]);
    });

    it("counts as handled when another window closes it before the second question (#598)", async () => {
        write("windows.txt", "text\n");
        git("add", "windows.txt");
        git("commit", "-qm", "windows");
        git("config", "core.autocrlf", "true");
        rmSync(path.join(repo, "windows.txt"));
        git("checkout", "--", "windows.txt");
        closedAt("publishTargetOwnership");
        await run(revertToChangelist, "HEAD");
        await reopen();
        git("config", "core.autocrlf", "false");
        const other = new ChangelistStore();
        await other.connect(repo, path.join(repo, ".git"));
        const acquire = ChangelistStore.prototype.acquireTargetOperationLease;
        vi.spyOn(store, "acquireTargetOperationLease").mockImplementation(async (root) => {
            const open = other.get(repo).pendingTargetOperation;
            if (open?.phase === "reviewRequired")
                await new GitOps(new GitExecutor(repo, gate)).closeTargetOperation(repo, other, {
                    id: open.id,
                    revision: other.revision(repo),
                    expectedPhase: open.phase,
                });
            return acquire.call(store, root);
        });

        const handled = await control("abort");

        expect(pending(), "control: it is still open").toBeUndefined();
        expect(questions, "control: it was asked again").toHaveLength(1);
        expect(handled, "the caller goes on with the rebase or merge").toBe(true);
        expect(messages.join()).toBe("Something changed in the meantime. Try again.");
    });

    it("a refresh from before the close does not forget what must be chosen again (#598)", async () => {
        await WAYS[1][1]();
        await reopen();
        const seen = git("diff", "HEAD", "--name-only").split("\n");
        const epoch = store.observerEpoch(repo);
        write("late.txt", "late\n");

        await control("abort");
        const flagged = () =>
            store.get(repo).changes["late.txt"]?.selections?.all.reviewRequired === true;
        expect(flagged(), "control: Close did not see the file").toBe(true);
        await store.reconcileFiles(repo, seen, epoch).catch(() => undefined);

        expect(flagged(), "the next commit takes it without a choice").toBe(true);
    });

    // The repro for #624: fixing it needs a fence across windows in the saved lists.
    it.skip("a refresh in another window from before the close does not forget it either (#624)", async () => {
        await WAYS[1][1]();
        await reopen();
        const other = new ChangelistStore();
        await other.connect(repo, path.join(repo, ".git"));
        const seen = git("diff", "HEAD", "--name-only").split("\n");
        const epoch = other.observerEpoch(repo);
        write("late.txt", "late\n");

        await control("abort");
        const flagged = (lists: ChangelistStore) =>
            lists.get(repo).changes["late.txt"]?.selections?.all.reviewRequired === true;
        expect(flagged(store), "control: Close did not see the file").toBe(true);
        await other.reconcileFiles(repo, seen, epoch).catch(() => undefined);

        expect(
            { here: flagged(store), there: flagged(other) },
            "a next commit takes it without a choice",
        ).toEqual({ here: true, there: true });
    });

    it("Close takes no old refresh until its last lock is free, then every new one (#598)", async () => {
        await WAYS[1][1]();
        await reopen();
        const seen = git("diff", "HEAD", "--name-only").split("\n");
        const refresh = () => store.reconcileFiles(repo, seen, store.observerEpoch(repo));
        const acquire = ChangelistPersistence.prototype.acquire;
        let early: unknown;
        let late: unknown;
        during.confirm = () => {
            vi.spyOn(ChangelistPersistence.prototype, "acquire").mockImplementationOnce(
                async function (this: ChangelistPersistence) {
                    const release = await acquire.call(this);
                    return async () => {
                        await release();
                        // Not awaited: one that is taken waits for the end of this.
                        early = refresh().catch((error: unknown) => error);
                    };
                },
            );
            refreshed.mockImplementation(() => (late = refresh()));
        };

        await control("abort");

        expect(await early, "an old refresh was taken").toBeInstanceOf(
            TargetOperationLeaseHeldError,
        );
        await expect(late, "the views could not refresh").resolves.toBeDefined();
    });

    it("Close waits for the lists to be ready before it takes their lock (#598)", async () => {
        await WAYS[1][1]();
        await reopen();
        let ready = false;
        const hold = ChangelistStore.prototype.holdObservers;
        vi.spyOn(store, "holdObservers").mockImplementation(async (root) => {
            const loading = Promise.withResolvers<void>();
            void store.observe(root, loading.promise);
            const release = await hold.call(store, root);
            setTimeout(() => {
                ready = true;
                loading.resolve();
            }, 50);
            return release;
        });
        const acquire = ChangelistStore.prototype.acquireTargetOperationLease;
        const seen: boolean[] = [];
        vi.spyOn(store, "acquireTargetOperationLease").mockImplementation((root) => {
            seen.push(ready);
            return acquire.call(store, root);
        });
        const { id, phase: expectedPhase } = pending()!;
        const expected = { id, revision: store.revision(repo), expectedPhase };
        await new GitOps(new GitExecutor(repo, gate)).closeTargetOperation(repo, store, expected);
        expect(seen).toEqual([true]);
    });

    it.each(["the lock is busy", "the lists changed"])(
        "a Close that fails because %s holds no later refresh back (#598)",
        async (why) => {
            await WAYS[1][1]();
            await reopen();
            const busy = why === "the lock is busy";
            if (busy)
                vi.spyOn(store, "acquireTargetOperationLease").mockRejectedValueOnce(
                    new Error("busy"),
                );
            const { id, phase: expectedPhase } = pending()!;
            const revision = store.revision(repo);
            const gitOps = new GitOps(new GitExecutor(repo, gate));
            await expect(
                gitOps.closeTargetOperation(repo, store, {
                    id,
                    revision: busy ? revision : revision + 1,
                    expectedPhase,
                }),
            ).rejects.toThrow(busy ? "busy" : /changed/);
            // Only the operation itself is in the way now, as before.
            await expect(
                store.reconcileFiles(repo, [], store.observerEpoch(repo)),
            ).rejects.toBeInstanceOf(PendingTargetOperationError);
        },
    );

    it.each<[string, () => void, () => void]>([
        [
            "cherry-pick",
            () => git("cherry-pick", "side"),
            () => git("-c", "core.editor=true", "cherry-pick", "--continue"),
        ],
        [
            "merge",
            () => git("merge", "-q", "side"),
            () => git("-c", "core.editor=true", "merge", "--continue"),
        ],
        [
            "rebase",
            () => git("rebase", "-q", "side"),
            () => git("-c", "core.editor=true", "rebase", "--continue"),
        ],
    ])("Close leaves a %s alone that began while it asked (#598)", async (_, begin, finish) => {
        git("switch", "-qc", "side");
        write("one.txt", "side\n");
        git("commit", "-qam", "side");
        git("switch", "-q", "main");
        write("one.txt", "main\n");
        git("commit", "-qam", "main");
        stopAt("prepareTargetOperation", 1, true);
        await run(cherryPickToChangelist, "side");
        await reopen();
        write("four.txt", "");
        git("commit", "-qam", "by hand");
        const everything = () => [
            state(),
            git("ls-files", "-u"),
            readFileSync(path.join(repo, "one.txt"), "utf8"),
            readdirSync(path.join(repo, ".git")).filter((name) => name !== "intelligit"),
        ];
        let before: unknown;
        during.confirm = () => {
            expect(begin, "control: there is no conflict").toThrow();
            before = everything();
        };

        await control("abort");

        expect(before, "control: it did not begin").toBeDefined();
        expect(messages).toEqual(["The unfinished operation is closed."]);
        expect(everything(), "Git or a file was changed").toEqual(before);
        write("one.txt", "both\n");
        git("add", "one.txt");
        finish();
        expect(git("show", "HEAD:one.txt")).toBe("both");
        await expectFree();
    });

    it("is offered for closing when it needs review and the action was refused (#581)", async () => {
        await conflicted(cherryPickToChangelist);
        await markForReview();
        write("four.txt", "half resolved\n");
        const before = [state(), git("ls-files", "-u")];

        await control("abort");

        expect(closings(), "nobody was asked").toHaveLength(1);
        expect([state(), git("ls-files", "-u")], "Git was changed").toEqual(before);
        await expectFree();
    });

    it.each([
        ["before the question", undefined, false],
        ["while the question is open", "confirm", false],
        ["while Abort asks", "confirm", true],
    ])("stays open when another operation runs %s (#581)", async (_, question, aborts) => {
        await conflicted(cherryPickToChangelist);
        if (aborts) await markForReview();
        const other = new ChangelistStore();
        await other.connect(repo, path.join(repo, ".git"));
        let lease: Promise<TargetOperationLease> | undefined;
        const begin = () => void (lease = other.acquireTargetOperationLease(repo));
        if (question) {
            if (!aborts) git("commit", "-q", "--amend", "--only", "-m", "by hand");
            // The other window needs a moment to get the lock, so the answer waits for it.
            const acquire = ChangelistStore.prototype.acquireTargetOperationLease;
            during[question] = () => {
                begin();
                vi.spyOn(store, "acquireTargetOperationLease").mockImplementation(async (root) => {
                    await lease;
                    return acquire.call(store, root);
                });
            };
        } else {
            begin();
            await lease;
        }

        await control("abort");

        expect(messages.join()).toContain("Try again in a moment");
        expect(closings(), "Close was offered").toHaveLength(question && !aborts ? 1 : 0);
        await (await lease)!.release();
        expect(pending(), "it was closed").toBeDefined();
    });

    it("is closed only after a Git command that is still running (#581)", async () => {
        await WAYS[1][1]();
        await reopen();
        const executor = new GitExecutor(repo, gate);
        let finish = () => undefined as void;
        let running: Promise<void> | undefined;
        await new Promise<void>((begun) => {
            running = executor.runWithinMutationGate(() => {
                begun();
                return new Promise<void>((resolved) => (finish = resolved));
            });
        });
        const { id, phase: expectedPhase } = pending()!;
        const expected = { id, revision: store.revision(repo), expectedPhase };
        const closing = new GitOps(executor).closeTargetOperation(repo, store, expected);
        await new Promise((resolved) => setTimeout(resolved, 500));
        expect(pending(), "it did not wait").toBeDefined();
        finish();
        await Promise.all([running, closing]);
        expect(pending()).toBeUndefined();
    });

    it("closes nothing else when another operation took its place (#581)", async () => {
        await conflicted(cherryPickToChangelist);
        git("commit", "-q", "--amend", "--only", "-m", "by hand");
        const gitOps = new GitOps(new GitExecutor(repo, gate));
        const other = { id: randomUUID(), revision: store.revision(repo) };
        await expect(
            gitOps.closeTargetOperation(repo, store, { ...other, expectedPhase: "conflicted" }),
        ).rejects.toThrow("identity changed");
        expect(pending()).toBeDefined();
    });

    it("keeps a list that is used, with its message, and removes an unused one (#581)", async () => {
        closedAt("finishTargetOperation");
        await run(undoCommit, "main~1");
        await reopen();
        const { destinationId } = pending()!;
        const draft = store.draft(repo, destinationId);
        await store.saveDraft(repo, destinationId, draft, "my words");
        await control("abort");
        expect(store.draft(repo, destinationId)).toBe("my words");
        expect(store.get(repo).files["four.txt"], "the file left its list").toBe(destinationId);

        git("reset", "-q", "--hard");
        await run(undoCommit, "main");
        expect(pending(), "control: nothing is left open").toBeUndefined();
    });

    it("removes a list that the operation made and nobody used (#581)", async () => {
        choice.label = "Create New Changelist…";
        await conflicted(cherryPickToChangelist);
        const { destinationId, createdDestination } = pending()!;
        expect(createdDestination, "control: the list was there before").toBe(true);
        git("commit", "-q", "--amend", "--only", "-m", "by hand");
        await control("abort");
        expect(store.get(repo).lists.map((list) => list.id)).not.toContain(destinationId);
    });

    it.each([
        ["Undo Commit", undoCommit, "main"],
        ["Cherry-pick", cherryPickToChangelist, "main~1"],
    ] as [string, Command, string][])(
        "%s says that an earlier operation is unfinished (#581)",
        async (_, command, revision) => {
            await conflicted(cherryPickToChangelist);
            messages.length = 0;
            expect(await run(command, revision)).toContain("Complete Uncommitted History Action");
        },
    );

    it.each([
        ["Edit Commit Message", editCommitMessage, "main", false],
        ["Squash Commits", squashCommits, "main~1", false],
        ["Edit Commit Message right after a start", editCommitMessage, "main", true],
    ] as [string, Command, string, boolean][])(
        "%s waits until a cherry-pick is finished (#582)",
        async (_, command, revision, starts) => {
            await conflicted(cherryPickToChangelist);
            resolve();
            const before = state();
            if (starts) store = new ChangelistStore();

            await run(command, revision);

            expect(state(), "the branch was moved").toBe(before);
            expect(messages.join()).toContain("Complete Uncommitted History Action");
            await control("continue");
            expect(closings(), "it could not be finished").toEqual([]);
            await expectFree();
        },
    );

    it("Edit Commit Message of an older commit waits until an Undo Commit is finished (#582)", async () => {
        commit("five");
        closedAt("finishTargetOperation");
        await run(undoCommit, "main");
        await reopen();
        expect(pending(), "control: nothing is open").toBeDefined();
        const gitOps = new GitOps(new GitExecutor(repo, gate));
        expect(await gitOps.getActiveOperation(), "control: Git knows about it").toBe("none");
        messages.length = 0;
        const forHead = await run(editCommitMessage, "main");
        messages.length = 0;

        const told = await run(editCommitMessage, "main~1");

        expect(told, "a rebase was opened").not.toContain("terminal");
        expect(told).toContain("Complete Uncommitted History Action");
        expect(told).toBe(forHead);
        await control("continue");
        await expectFree();
        messages.length = 0;
        expect(await run(editCommitMessage, "main~1"), "it still waits").toContain("terminal");
    });

    it("does not keep Edit Commit Message from working when the lists cannot be read (#582)", async () => {
        await conflicted(cherryPickToChangelist);
        resolve();
        writeFileSync(path.join(repo, ".git/intelligit/changelists/state.json"), "broken");
        store = new ChangelistStore();
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        await run(editCommitMessage, "main");
        expect(git("log", "-1", "--format=%s").trim(), messages.join()).toBe("new text");
    });

    it.each([
        ["Edit Commit Message", editCommitMessage, "main", "text"],
        ["Squash Commits", squashCommits, "main~1", "confirm"],
    ] as [string, Command, string, string][])(
        "%s sees an operation that began in another window meanwhile (#582)",
        async (_, command, revision, question) => {
            await conflicted(cherryPickToChangelist);
            resolve();
            const unfinished = ["main", "main~1"].map((name) => git("rev-parse", name));
            const folder = path.join(repo, ".git/intelligit");
            const aside = path.join(repo, ".git/aside");
            renameSync(folder, aside);
            store = new ChangelistStore();
            await store.connect(repo, path.join(repo, ".git"));
            expect(pending(), "control: it is there already").toBeUndefined();
            during[question] = () => {
                renameSync(folder, path.join(repo, ".git/empty"));
                renameSync(aside, folder);
            };

            await run(command, revision);

            expect(["main", "main~1"].map((name) => git("rev-parse", name))).toEqual(unfinished);
            expect(messages.join()).toContain("Complete Uncommitted History Action");
        },
    );
});
