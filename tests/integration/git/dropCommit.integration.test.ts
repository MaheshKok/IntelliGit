// Drop Commit against real Git (#550): the branch itself loses the commit and stays checked out.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const messages = vi.hoisted(() => [] as string[]);
/** What happens while the question is open, and how often it was asked. */
const question = vi.hoisted(() => ({ asked: 0, meanwhile: (): void => undefined }));

vi.mock("vscode", () => ({
    l10n: {
        t: (message: string, args: Record<string, string> = {}) =>
            message.replace(/\{(\w+)\}/g, (_, key: string) => args[key]),
    },
    window: {
        showWarningMessage: async (_question: string, _options: object, yes: string) => {
            question.asked++;
            question.meanwhile();
            return yes;
        },
        showErrorMessage: (message: string) => void messages.push(message),
    },
}));
vi.mock("../../../src/utils/notifications", () => ({
    showTimedInformationMessage: (message: string) => void messages.push(message),
}));

import type { CommitActionContext } from "../../../src/commands/commitActionContext";
import { dropCommit } from "../../../src/commands/commitHistoryActions";
import { GitExecutor } from "../../../src/git/executor";
import { GitOps } from "../../../src/git/operations";
import { ABSENT_GIT_CONFIG_GLOBAL } from "../../helpers/gitConfigIsolation";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const scratch: string[] = [];
const refreshAll = vi.fn(async () => undefined);
let repo: string;

function git(...args: string[]): string {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trimEnd();
}

function commit(name: string, file = `${name}.txt`): void {
    writeFileSync(path.join(repo, file), `${name}\n`);
    git("add", ".");
    git("commit", "-qm", name);
}

const subjects = (ref: string): string[] => git("log", "--format=%s", ref).split("\n");
const branch = (): string => git("branch", "--show-current");

async function drop(
    revision: string,
    executor: GitExecutor = new GitExecutor(repo),
): Promise<string> {
    const validatedHash = git("rev-parse", revision);
    await dropCommit({
        validatedHash,
        short: validatedHash.slice(0, 8),
        repoRoot: repo,
        executor,
        gitOps: new GitOps(executor),
        refreshAll,
    } as CommitActionContext);
    return messages.join("\n");
}

beforeEach(() => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", ABSENT_GIT_CONFIG_GLOBAL);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    messages.length = 0;
    question.asked = 0;
    question.meanwhile = () => undefined;
    refreshAll.mockClear();
    repo = mkdtempSync(path.join(tmpdir(), "ig-550-"));
    scratch.push(repo);
    git("init", "-q", "-b", "main");
    git("config", "user.name", "T");
    git("config", "user.email", "t@example.com");
    for (const name of ["one", "two", "three", "four"]) commit(name);
});

afterEach(async () => {
    vi.unstubAllEnvs();
    await removeScratchDirectories(...scratch.splice(0));
});

/** An executor where something happens after the given read of the comparison under the lock. */
function afterCompareRead(read: number, happen: () => void): GitExecutor {
    const executor = new GitExecutor(repo);
    const gate = executor.runWithinMutationGate.bind(executor);
    let reads = 0;
    vi.spyOn(executor, "runWithinMutationGate").mockImplementation((operation) =>
        gate((run) =>
            operation(async (args) => {
                const answer = await run(args);
                if (++reads === read) happen();
                return answer;
            }),
        ),
    );
    return executor;
}

describe("Drop Commit (#550)", () => {
    it.each([
        ["an older commit", "main~1", ["four", "two", "one"]],
        ["the newest commit", "main", ["three", "two", "one"]],
    ])("removes %s from the branch, which stays checked out", async (_, revision, left) => {
        expect(await drop(revision)).toMatch(/^Dropped \w{8} from history\.$/);
        expect(subjects("main"), "the branch still has the commit").toEqual(left);
        expect(branch(), "HEAD left the branch").toBe("main");
        expect(git("status", "--porcelain")).toBe("");
        expect(refreshAll).toHaveBeenCalledOnce();
    });

    it("says so on a conflict, and aborting brings everything back", async () => {
        commit("three again", "three.txt");
        const before = git("rev-parse", "main");

        const told = await drop("main~2");

        expect(told).toContain("Failed to drop commit:");
        expect(told).toContain("could not apply");
        expect(told).toContain("Run 'git rebase --abort' to recover.");
        expect(told).not.toContain("Dropped");
        expect(refreshAll).toHaveBeenCalledOnce();
        git("rebase", "--abort");
        expect(branch(), "HEAD left the branch").toBe("main");
        expect(git("rev-parse", "HEAD")).toBe(before);
        expect(git("status", "--porcelain")).toBe("");
    });

    it("does not advise aborting a rebase that was already running", async () => {
        git("switch", "-q", "-c", "topic", "main~2");
        commit("my four", "four.txt");
        expect(() => git("rebase", "main")).toThrow("could not apply");
        writeFileSync(path.join(repo, "four.txt"), "solved\n");
        git("add", "four.txt");

        const told = await drop("main~1");

        expect(told).toContain("Failed to drop commit:");
        expect(told, "aborting would lose the solved conflict").not.toContain(
            "Run 'git rebase --abort' to recover.",
        );
        expect(git("show", ":four.txt")).toBe("solved");
    });

    it("moves only HEAD when no branch is checked out", async () => {
        git("checkout", "-q", "--detach");

        expect(await drop("HEAD~1")).toMatch(/^Dropped \w{8} from history\.$/);

        expect(branch()).toBe("");
        expect(subjects("HEAD")).toEqual(["four", "two", "one"]);
        expect(subjects("main")).toEqual(["four", "three", "two", "one"]);
    });

    it("refuses when a later merge would be lost", async () => {
        git("switch", "-q", "-c", "side", "main~1");
        commit("side");
        git("switch", "-q", "main");
        git("merge", "-q", "--no-commit", "side");
        commit("join", "by-hand.txt");
        const before = git("rev-parse", "main");

        const told = await drop("main~2");

        expect(git("rev-parse", "main"), "the merge is gone").toBe(before);
        expect(told).toBe("Drop Commit is not available for ranges containing merge commits.");
        expect(question.asked, "asked although it cannot be done").toBe(0);
    });

    it("refuses a later merge also when a branch without it is checked out only during the check", async () => {
        git("branch", "other");
        git("switch", "-q", "-c", "side", "main~1");
        commit("side");
        git("switch", "-q", "main");
        git("merge", "-q", "--no-edit", "side");
        const before = git("rev-parse", "main");
        const executor = new GitExecutor(repo);
        const run = executor.run.bind(executor);
        vi.spyOn(executor, "run").mockImplementation((args, ...rest) => {
            if (args.includes("--merges")) git("switch", "-q", "other");
            return run(args, ...rest);
        });
        question.meanwhile = () => {
            git("switch", "-q", "main");
        };

        const told = await drop("main~2", executor);

        expect(git("rev-parse", "main"), "the merge is gone").toBe(before);
        expect(told).toBe("Drop Commit is not available for ranges containing merge commits.");
    });

    it("refuses the first commit of the repository", async () => {
        expect(await drop("main~3")).toBe("Cannot drop the initial commit of the repository.");
        expect(subjects("main")).toEqual(["four", "three", "two", "one"]);
    });

    it("drops a commit made after a merge", async () => {
        git("switch", "-q", "-c", "side", "main~1");
        commit("side");
        git("switch", "-q", "main");
        git("merge", "-q", "--no-edit", "side");
        commit("five");
        commit("six");

        expect(await drop("main~1")).toMatch(/^Dropped \w{8} from history\.$/);

        expect(subjects("main").slice(0, 2)).toEqual(["six", "Merge branch 'side'"]);
    });

    it.each([
        [
            "another branch is checked out",
            () => {
                git("switch", "-q", "other");
            },
        ],
        [
            "another branch with the same commits is checked out",
            () => {
                git("switch", "-q", "-c", "twin");
            },
        ],
        [
            "another branch with the same commits is checked out and a tag is named HEAD",
            () => {
                git("switch", "-q", "twin");
            },
            () => {
                git("branch", "twin");
                git("update-ref", "refs/tags/HEAD", "main~3");
            },
        ],
        [
            "a branch whose name differs by a no-break space is checked out",
            () => {
                git("switch", "-q", "\u00a0main");
            },
            () => {
                git("branch", "\u00a0main");
            },
        ],
        ["the branch gets a commit", () => commit("meanwhile")],
    ])(
        "changes nothing when %s while the question is open",
        async (_, meanwhile, prepare = () => undefined) => {
            git("branch", "other", "main~1");
            prepare();
            let after = "";
            const state = (): string =>
                git("for-each-ref", "--format=%(refname) %(objectname)") + branch();
            question.meanwhile = () => {
                meanwhile();
                after = state();
            };

            const told = await drop("main~2");

            expect(state(), "a branch was rewritten").toBe(after);
            expect(told).toBe("HEAD changed before the rebase started.");
        },
    );

    it("changes nothing when another branch is checked out during the checks", async () => {
        git("switch", "-q", "-c", "other", "main~3");
        commit("theirs");
        git("switch", "-q", "main");
        const executor = new GitExecutor(repo);
        const run = executor.run.bind(executor);
        vi.spyOn(executor, "run").mockImplementation(async (args, ...rest) => {
            const answer = await run(args, ...rest);
            if (args.includes("--is-ancestor")) git("switch", "-q", "other");
            return answer;
        });

        const told = await drop("main~1", executor);

        expect(subjects("other"), "a branch was rewritten").toEqual(["theirs", "one"]);
        expect(told).toBe("HEAD changed before the rebase started.");
    });

    it("changes nothing when another branch is checked out during the first check", async () => {
        git("branch", "other");
        const executor = new GitExecutor(repo);
        const run = executor.run.bind(executor);
        vi.spyOn(executor, "run").mockImplementation(async (args, ...rest) => {
            const answer = await run(args, ...rest);
            if (args.includes("--remotes")) git("switch", "-q", "other");
            return answer;
        });

        const told = await drop("main~1", executor);

        expect(subjects("other"), "a branch was rewritten").toHaveLength(4);
        expect(told).toBe("HEAD changed before the rebase started.");
    });

    it("refuses the commit of a branch that was checked out only during the checks", async () => {
        git("switch", "-q", "-c", "other", "main~2");
        commit("theirs");
        commit("chosen");
        git("switch", "-q", "main");
        const before = git("rev-parse", "main");
        const executor = new GitExecutor(repo);
        const run = executor.run.bind(executor);
        vi.spyOn(executor, "run").mockImplementation((args, ...rest) => {
            if (args.includes("--is-ancestor")) git("switch", "-q", "other");
            return run(args, ...rest);
        });
        question.meanwhile = () => {
            git("switch", "-q", "main");
        };

        const told = await drop("other", executor);

        expect(git("rev-parse", "main"), "a commit of the other branch was added").toBe(before);
        expect(told).toMatch(/^Commit \w{8} is not in the current branch history\.$/);
    });

    it.each(["main", ""])(
        "drops the commit where it was chosen (branch '%s') when another branch is checked out at the last moment",
        async (start) => {
            git("switch", "-q", "-c", "other", "main~3");
            commit("theirs");
            git("switch", "-q", "main");
            if (!start) git("switch", "-q", "--detach");
            // The second read of the comparison is its last step before the rebase.
            const executor = afterCompareRead(2, () => git("switch", "-q", "other"));

            expect(await drop("main~1", executor)).toMatch(/^Dropped \w{8} from history\.$/);

            expect(subjects("other"), "the other branch was rewritten").toEqual(["theirs", "one"]);
            expect(subjects("HEAD")).toEqual(["four", "two", "one"]);
            expect(branch()).toBe(start);
            if (!start) expect(subjects("main"), "a branch was rewritten").toHaveLength(4);
        },
    );

    it.each(["-x", "\u00a0topic", "HEAD"])(
        "drops a commit from a branch named '%s'",
        async (name) => {
            git("update-ref", `refs/heads/${name}`, "main");
            git("update-ref", `refs/tags/${name}`, "main~3");
            git("symbolic-ref", "HEAD", `refs/heads/${name}`);

            expect(await drop("main~1")).toMatch(/^Dropped \w{8} from history\.$/);

            expect(subjects(`refs/heads/${name}`)).toEqual(["four", "two", "one"]);
            expect(subjects("refs/heads/main"), "a branch was rewritten").toHaveLength(4);
        },
    );

    it("rewrites no branch when none is checked out and one is named like the commit", async () => {
        const head = git("rev-parse", "main");
        git("update-ref", `refs/heads/${head}`, "main");
        git("switch", "-q", "--detach");

        expect(await drop("main~1")).toMatch(/^Dropped \w{8} from history\.$/);

        expect(git("rev-parse", `refs/heads/${head}`), "a branch was rewritten").toBe(head);
        expect(subjects("HEAD")).toEqual(["four", "two", "one"]);
        expect(branch()).toBe("");
    });

    it("drops nothing when another program commits while the position is compared", async () => {
        const told = await drop(
            "main~1",
            afterCompareRead(1, () => commit("theirs")),
        );

        expect(told).toBe("HEAD changed before the rebase started.");
        expect(subjects("main")).toEqual(["theirs", "four", "three", "two", "one"]);
    });

    it("refuses a commit that is on no branch, and changes nothing", async () => {
        git("switch", "-q", "--detach");
        commit("loose");

        expect(await drop("HEAD")).toBe("Drop Commit is available only for unpushed commits.");

        expect(subjects("HEAD")).toEqual(["loose", "four", "three", "two", "one"]);
    });

    it("compares the position while it holds the lock, not before waiting for it", async () => {
        git("branch", "other");
        const gate = {
            resolveCommonDir: () => repo,
            run: async (_root: string, _commonDir: string, operation: () => Promise<unknown>) => {
                git("switch", "-q", "other");
                return operation();
            },
        };

        const told = await drop("main~1", new GitExecutor(repo, gate as never));

        expect(told).toBe("HEAD changed before the rebase started.");
        expect(subjects("main"), "a branch was rewritten").toHaveLength(4);
        expect(subjects("other"), "a branch was rewritten").toHaveLength(4);
    });

    it.each([false, true])("drops nothing and keeps unsaved work (autostash: %s)", async (on) => {
        git("config", "rebase.autoStash", String(on));
        writeFileSync(path.join(repo, "one.txt"), "unsaved\n");

        const told = await drop("main~1");

        expect(told).toContain("Failed to drop commit:");
        expect(told, "nothing is left to abort").not.toContain("Run 'git rebase --abort'");
        expect(told).not.toContain("Dropped");
        expect(subjects("main")).toEqual(["four", "three", "two", "one"]);
        expect(branch(), "HEAD left the branch").toBe("main");
        expect(readFileSync(path.join(repo, "one.txt"), "utf8")).toBe("unsaved\n");
    });
});
