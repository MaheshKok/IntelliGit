// The commands that move the current branch, against real Git, while an operation into a
// changelist is unfinished and Git itself knows nothing about it (#599). Once the branch has moved,
// such an operation could only be closed, so each command must wait. Creating a branch does not
// move it and keeps working.

import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const messages = vi.hoisted(() => [] as string[]);
/** Every confirmation asked; each is answered with its first button. */
const questions = vi.hoisted(() => [] as string[]);
const input = vi.hoisted(() => ({ text: "" }));
/** The labels the next pickers answer with, in turn; once used up, each answers with its first item. */
const pick = vi.hoisted(() => ({ labels: [] as string[] }));
/**
 * What happens, once, while the next confirmation is open, or while the error message offering
 * `answer` is, which is then answered with it.
 */
const during = vi.hoisted(() => ({
    confirm: undefined as (() => void) | undefined,
    answer: undefined as string | undefined,
    error: undefined as (() => void) | undefined,
}));

vi.mock("vscode", () => ({
    Uri: class Uri {
        readonly scheme = "file";
        constructor(readonly fsPath: string) {}
        static file(fsPath: string) {
            return new Uri(fsPath);
        }
    },
    l10n: {
        t: (message: string, args: Record<string, unknown> = {}) =>
            message.replace(/\{(\w+)\}/g, (_, key: string) => String(args[key])),
    },
    window: {
        showWarningMessage: async (
            message: string,
            options?: object | string,
            ...buttons: string[]
        ) => {
            if (typeof options !== "object") return void messages.push(message);
            questions.push(message);
            const happen = during.confirm;
            during.confirm = undefined;
            happen?.();
            return buttons[0];
        },
        showErrorMessage: async (message: string, ...buttons: string[]) => {
            messages.push(message);
            if (!during.answer || !buttons.includes(during.answer)) return undefined;
            const happen = during.error;
            during.error = undefined;
            happen?.();
            return during.answer;
        },
        showInformationMessage: async (message: string) => void messages.push(message),
        showInputBox: async () => input.text,
        showQuickPick: async (items: readonly { label?: string }[]) => {
            const label = pick.labels.shift();
            return label === undefined ? items[0] : items.find((item) => item.label === label);
        },
        createTerminal: () => ({
            show: () => void messages.push("terminal"),
            sendText: () => undefined,
        }),
    },
    // The file menu's Checkout lists worktrees through a service that announces changes.
    EventEmitter: class EventEmitter {
        event = () => ({ dispose: () => undefined });
        fire(): void {}
        dispose(): void {}
    },
    commands: { executeCommand: async () => undefined },
    workspace: { getConfiguration: () => ({ get: () => undefined }), textDocuments: [] },
}));
vi.mock("../../../src/utils/notifications", async (original) => ({
    ...(await original<typeof import("../../../src/utils/notifications")>()),
    showTimedInformationMessage: (message: string) => void messages.push(message),
    showTimedWarningMessage: (message: string) => void messages.push(message),
    runWithNotificationProgress: (_title: string, task: (progress: object) => unknown) =>
        task({ report: () => undefined }),
}));
vi.mock("../../../src/services/updateStrategy", async (original) => ({
    ...(await original<typeof import("../../../src/services/updateStrategy")>()),
    readPullUpdateStrategy: async () => "merge",
}));

import { ChangelistStore } from "../../../src/changes/changelistStore";
import * as vscode from "vscode";
import { createBranchCommands, type BranchCommandDeps } from "../../../src/commands/branchCommands";
import { handleCommitContextAction } from "../../../src/commands/commitCommands";
import {
    branchesFileFromContext,
    commitFileFromContext,
    mergeFileFromContext,
    newBranchFileFromContext,
    pullFileRepositoryFromContext,
    rebaseFileFromContext,
    resetHeadFileFromContext,
} from "../../../src/commands/fileContextCommands";
import { GitExecutor } from "../../../src/git/executor";
import { createPendingRebaseDialogRequests } from "../../../src/git/interactiveRebase/pendingRequests";
import { RepositoryMutationCoordinator } from "../../../src/git/mutationCoordinator";
import { GitOps } from "../../../src/git/operations";
import { RepositoryLock } from "../../../src/git/repositoryLock";
import { RepositoryMutationGate } from "../../../src/git/repositoryMutationGate";
import type { Branch } from "../../../src/types";
import {
    commitSelectedFromPanel,
    runGitOperationFromPanel,
} from "../../../src/views/commitPanelActions";
import { controlTargetHistoryWithConfirmation } from "../../../src/views/targetHistoryControl";
import type { CommitAction } from "../../../src/webviews/protocol/commitGraphTypes";
import { ABSENT_GIT_CONFIG_GLOBAL } from "../../helpers/gitConfigIsolation";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const WAIT = "Complete Uncommitted History Action";
const scratch: string[] = [];
let repo: string;
let store: ChangelistStore;
let gate: RepositoryMutationGate;
let postRebaseDialog: ReturnType<typeof vi.fn>;

function git(...args: string[]): string {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trimEnd();
}

const write = (file: string, text: string): void => writeFileSync(path.join(repo, file), text);

function commit(name: string, file = `${name}.txt`): void {
    write(file, `${name}\n`);
    git("add", file);
    git("commit", "-qm", name);
}

/** Every branch, what is checked out, staged, changed or stashed. */
const state = (): string =>
    [
        git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"),
        git("rev-parse", "HEAD"),
        git("branch", "--show-current"),
        git("status", "--porcelain"),
        git("stash", "list"),
    ].join("\n--\n");

const gitOps = (): GitOps => new GitOps(new GitExecutor(repo, gate));

async function commitAction(action: CommitAction, revision: string): Promise<string> {
    const executor = new GitExecutor(repo, gate);
    await handleCommitContextAction({
        action,
        hash: git("rev-parse", revision),
        executor,
        gitOps: new GitOps(executor),
        mutationGate: gate,
        repoRoot: repo,
        changelists: store,
        currentBranches: await new GitOps(executor).getBranches(),
        refreshAll: async () => undefined,
        originProvider: {},
        postRebaseDialog,
        pendingRebaseDialogRequests: createPendingRebaseDialogRequests(),
    });
    return messages.join("\n");
}

const refreshed = vi.fn(async () => undefined);

async function branchCommand(
    id: string,
    branch: (branches: Branch[]) => Branch | undefined,
): Promise<string> {
    const executor = new GitExecutor(repo, gate);
    const branches = await new GitOps(executor).getBranches();
    const entry = createBranchCommands({
        executor,
        gitOps: new GitOps(executor),
        getCurrentBranchName: () => git("branch", "--show-current"),
        getCurrentBranches: () => branches,
        createWorktree: async () => undefined,
        openConflictSession: async () => undefined,
        refreshConflictUi: async () => undefined,
        refreshRepository: refreshed,
        showDiffWithWorkingTree: async () => undefined,
        changelists: store,
    } as BranchCommandDeps).find((candidate) => candidate.id === id);
    if (!entry) throw new Error(`no command ${id}`);
    const selected = branch(branches);
    expect(selected, "control: the branch is listed").toBeDefined();
    await entry.handler({ branch: selected, seenCurrentBranch: "main" });
    return messages.join("\n");
}

const named = (name: string) => (branches: Branch[]) =>
    branches.find((branch) => branch.name === name);

const fileUri = (file = "one.txt") => vscode.Uri.file(path.join(repo, file));
const told = (): string => messages.join("\n");
const fileCallbacks = {
    refresh: async () => undefined,
    refreshConflicts: async () => undefined,
    openConflictSession: async () => undefined,
};

/** Branches > Checkout from the file menu of one.txt, answering the picker with `name`. */
async function fileCheckout(name: string): Promise<string> {
    pick.labels = [name];
    const executor = new GitExecutor(repo, gate);
    await branchesFileFromContext(fileUri(), new GitOps(executor), executor, store, async () => {});
    return told();
}

/** The two plain Checkouts of `side`, which only checked Git's own operations before #642. */
const CHECKOUTS = [
    ["Checkout from the branch tree", () => branchCommand("intelligit.checkout", named("side"))],
    ["Branches > Checkout from the file menu", () => fileCheckout("side")],
] as [string, () => Promise<string>][];

beforeEach(() => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", ABSENT_GIT_CONFIG_GLOBAL);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    messages.length = 0;
    questions.length = 0;
    input.text = "";
    pick.labels = [];
    during.confirm = undefined;
    during.answer = undefined;
    during.error = undefined;
    postRebaseDialog = vi.fn(async () => true);
    const folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ig-599-")));
    scratch.push(folder);
    repo = folder;
    git("init", "-q", "--bare", "origin.git");
    git("init", "-q", "-b", "main", "mine");
    repo = path.join(folder, "mine");
    git("config", "user.name", "T");
    git("config", "user.email", "t@example.com");
    git("remote", "add", "origin", "../origin.git");
    for (const name of ["one", "two", "three", "four"]) commit(name);
    // `side` and the server's main have a commit that main has not, so every command below moves.
    git("checkout", "-q", "-b", "side", "main~2");
    commit("five");
    git("push", "-q", "origin", "side:refs/heads/main", "side");
    git("checkout", "-q", "main");
    git("branch", "-q", "--set-upstream-to=origin/main");
    store = new ChangelistStore();
    gate = new RepositoryMutationGate(new RepositoryMutationCoordinator(), new RepositoryLock());
});

afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await removeScratchDirectories(...scratch.splice(0));
});

describe("while a Cherry-pick into a changelist is unfinished (#599)", () => {
    /** Git has applied it, then VS Code was closed; Continue can still finish it. */
    beforeEach(async () => {
        vi.spyOn(ChangelistStore.prototype, "publishTargetOwnership").mockRejectedValue(
            new Error("closed"),
        );
        await commitAction("cherryPickToChangelist", "side");
        vi.restoreAllMocks();
        store = new ChangelistStore();
        await store.connect(repo, path.join(repo, ".git"));
        expect(store.get(repo).pendingTargetOperation, "control: nothing is open").toBeDefined();
        expect(await gitOps().getActiveOperation(), "control: Git knows about it").toBe("none");
        messages.length = 0;
        questions.length = 0;
    });

    /** Whether the operation can still be finished instead of only being closed. */
    async function expectFinishable(): Promise<void> {
        messages.length = 0;
        questions.length = 0;
        await controlTargetHistoryWithConfirmation({
            gitOps: gitOps(),
            root: repo,
            changelists: store,
            action: "continue",
            onConflictStateChanged: async () => undefined,
        });
        expect(
            questions.filter((question) => question.startsWith("Close the")),
            "it could not be finished",
        ).toEqual([]);
        expect(store.get(repo).pendingTargetOperation, "it is still open").toBeUndefined();
    }

    it("Reset Current Branch to Here waits", async () => {
        const before = state();

        const told = await commitAction("resetCurrentToHere", "main~2");

        expect(state(), "the branch was moved").toBe(before);
        expect(told).toContain(WAIT);
        expect(questions, "it asked before it waited").toEqual([]);
        await expectFinishable();
    });

    it.each([
        ["Rebase Current onto Selected", "intelligit.rebaseCurrentOnto", named("side")],
        ["Checkout and Rebase onto Current", "intelligit.checkoutAndRebase", named("side")],
        ["Update", "intelligit.updateBranch", named("main")],
        [
            "Pull into Current Using Merge",
            "intelligit.pullIntoCurrentWithMerge",
            named("origin/main"),
        ],
        [
            "Pull into Current Using Rebase",
            "intelligit.pullIntoCurrentWithRebase",
            named("origin/main"),
        ],
    ] as [string, string, (branches: Branch[]) => Branch | undefined][])(
        "%s waits, with rebase.autoStash on",
        async (_, id, branch) => {
            // Without it Git itself refuses Rebase onto, because the picked changes are staged.
            git("config", "rebase.autoStash", "true");
            const before = state();

            const told = await branchCommand(id, branch);

            expect(state(), "the branch was moved").toBe(before);
            expect(told).toContain(WAIT);
            expect(questions, "it asked before it waited").toEqual([]);
            await expectFinishable();
        },
    );

    // These two refuse changed files themselves, whatever rebase.autoStash says, and every
    // unfinished operation this file can make that is still finishable has changed files.
    it("Drop Commit leaves the branch where it is", async () => {
        git("config", "rebase.autoStash", "true");
        const before = state();

        await commitAction("dropCommit", "main~1");

        expect(state(), "the branch was moved").toBe(before);
        await expectFinishable();
    });

    it("Interactive Rebase from Here opens no rebase", async () => {
        await commitAction("interactiveRebaseFromHere", "main~1");

        expect(postRebaseDialog, "the rebase dialog was opened").not.toHaveBeenCalled();
        await expectFinishable();
    });

    it.each([
        ["Reset Current Branch to Here", () => commitAction("resetCurrentToHere", "main~2")],
        [
            "Rebase Current onto Selected",
            () => {
                git("config", "rebase.autoStash", "true");
                return branchCommand("intelligit.rebaseCurrentOnto", named("side"));
            },
        ],
    ] as [string, () => Promise<string>][])(
        "%s waits for an operation that began while its confirmation was open",
        async (_, command) => {
            const folder = path.join(repo, ".git/intelligit");
            const aside = path.join(repo, ".git/aside");
            renameSync(folder, aside);
            store = new ChangelistStore();
            await store.connect(repo, path.join(repo, ".git"));
            expect(
                store.get(repo).pendingTargetOperation,
                "control: it is there already",
            ).toBeUndefined();
            during.confirm = () => {
                renameSync(folder, path.join(repo, ".git/empty"));
                renameSync(aside, folder);
            };
            const before = state();

            const told = await command();

            expect(during.confirm, "control: no confirmation was asked").toBeUndefined();
            expect(state(), "the branch was moved").toBe(before);
            expect(told).toContain(WAIT);
        },
    );

    it("Reset Current Branch to Here waits with lists that were not read before", async () => {
        store = new ChangelistStore();
        const before = state();

        const told = await commitAction("resetCurrentToHere", "main~2");

        expect(state(), "the branch was moved").toBe(before);
        expect(told).toContain(WAIT);
        expect(questions, "it asked before it waited").toEqual([]);
        await expectFinishable();
    });

    it("does not keep Reset Current Branch to Here from working when the lists cannot be read", async () => {
        writeFileSync(path.join(repo, ".git/intelligit/changelists/state.json"), "broken");
        store = new ChangelistStore();
        const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const target = git("rev-parse", "main~2");

        await commitAction("resetCurrentToHere", "main~2");

        expect(warned, "control: the lists could be read").toHaveBeenCalled();

        expect(git("rev-parse", "HEAD"), messages.join()).toBe(target);
        expect(messages.join()).not.toContain(WAIT);
    });

    it("New Branch from the commit menu still creates a branch", async () => {
        input.text = "made-meanwhile";

        await commitAction("newBranch", "main~2");

        expect(git("rev-parse", "made-meanwhile"), messages.join()).toBe(
            git("rev-parse", "main~2"),
        );
        expect(messages.join()).not.toContain(WAIT);
        await expectFinishable();
    });

    it("New Branch from the branch menu still creates a branch at the current commit", async () => {
        input.text = "made-meanwhile";

        await branchCommand("intelligit.newBranchFrom", named("main"));

        expect(git("branch", "--show-current"), messages.join()).toBe("made-meanwhile");
        expect(messages.join()).not.toContain(WAIT);
        await expectFinishable();
    });

    it("New Branch from a server row that is an annotated tag at the current commit still creates a branch (#642)", async () => {
        const head = git("rev-parse", "HEAD");
        git("tag", "-a", "v1", "-m", "v1", "HEAD");
        git("update-ref", "refs/remotes/origin/v1", "refs/tags/v1");
        git("tag", "-d", "v1");
        expect(git("rev-parse", "origin/v1"), "control: the row names the tag").not.toBe(head);
        input.text = "made-meanwhile";

        await branchCommand("intelligit.newBranchFrom", named("origin/v1"));

        expect(git("branch", "--show-current"), messages.join()).toBe("made-meanwhile");
        expect(git("rev-parse", "HEAD")).toBe(head);
        await expectFinishable();
    });

    // The file menu's New Branch goes through rejectWhenOperationInProgress, so this shows that
    // the wait is not in that shared check.
    it("New Branch from the file menu still creates a branch", async () => {
        input.text = "made-meanwhile";
        const executor = new GitExecutor(repo, gate);

        await newBranchFileFromContext(
            vscode.Uri.file(path.join(repo, "one.txt")),
            new GitOps(executor),
            executor,
            async () => undefined,
        );

        expect(git("branch", "--show-current"), messages.join()).toBe("made-meanwhile");
        expect(messages.join()).not.toContain(WAIT);
        await expectFinishable();
    });

    /**
     * Runs `command`, which must leave every branch, HEAD, the files and the stash alone and say
     * why. Whether the operation can still be finished is checked first, so a command that moved
     * the branch fails where the harm is: Continue no longer finishes the operation.
     */
    async function expectWaits(command: () => Promise<string>): Promise<void> {
        const before = state();
        const said = await command();
        const after = state();
        await expectFinishable();
        expect(after, "the branch was moved").toBe(before);
        expect(said).toContain(WAIT);
    }

    it.each([
        ...CHECKOUTS,
        [
            "Merge from the file menu, with merge.autoStash on",
            async () => {
                git("config", "merge.autoStash", "true");
                pick.labels = ["side"];
                await mergeFileFromContext(fileUri(), gitOps(), store, fileCallbacks);
                return told();
            },
        ],
        [
            "Rebase from the file menu, with rebase.autoStash on",
            async () => {
                git("config", "rebase.autoStash", "true");
                pick.labels = ["side"];
                await rebaseFileFromContext(fileUri(), gitOps(), store, fileCallbacks);
                return told();
            },
        ],
        [
            "Reset HEAD from the file menu",
            async () => {
                input.text = "main~2";
                const executor = new GitExecutor(repo, gate);
                await resetHeadFileFromContext(
                    fileUri(),
                    new GitOps(executor),
                    executor,
                    store,
                    async () => {},
                );
                return told();
            },
        ],
        [
            "Pull from the file menu",
            async () => {
                await pullFileRepositoryFromContext(fileUri(), gitOps(), store, (scoped) =>
                    runGitOperationFromPanel(
                        {
                            gitOps: scoped,
                            refreshData: async () => undefined,
                            openConflictSession: async () => undefined,
                            fireWorkingTreeChanged: () => undefined,
                        },
                        "pull",
                    ),
                );
                return told();
            },
        ],
        [
            "Commit from the file menu",
            async () => {
                input.text = "five";
                await commitFileFromContext(
                    fileUri("five.txt"),
                    gitOps(),
                    store,
                    (scoped, _root, file, message) =>
                        commitSelectedFromPanel(
                            {
                                gitOps: scoped,
                                refreshData: async () => undefined,
                                fireWorkingTreeChanged: () => undefined,
                                postCommitted: () => undefined,
                                maybeOfferPublishBranch: () => Promise.resolve(),
                            },
                            { message, paths: [file], amend: false, push: false },
                        ),
                );
                return told();
            },
        ],
        [
            "Merge into Current, with merge.autoStash on",
            () => {
                git("config", "merge.autoStash", "true");
                return branchCommand("intelligit.mergeIntoCurrent", named("side"));
            },
        ],
        [
            "Checkout and Update of another branch",
            () => {
                git("branch", "-q", "--set-upstream-to=origin/side", "side");
                return branchCommand("intelligit.checkoutAndUpdate", named("side"));
            },
        ],
        [
            "Checkout and Update of a server branch with no local branch",
            () => {
                git("push", "-q", "origin", "side:refs/heads/extra");
                return branchCommand("intelligit.checkoutAndUpdate", named("origin/extra"));
            },
        ],
        [
            "Checkout and Update of the current branch",
            () => branchCommand("intelligit.checkoutAndUpdate", named("main")),
        ],
        [
            "New Branch from another branch",
            () => {
                input.text = "made-meanwhile";
                return branchCommand("intelligit.newBranchFrom", named("side"));
            },
        ],
    ] as [string, () => Promise<string>][])("%s waits (#642)", async (_, command) => {
        await expectWaits(command);
    });

    /** Moves the unfinished operation aside; it begins again when the returned function runs. */
    async function holdOperation(): Promise<() => void> {
        const folder = path.join(repo, ".git/intelligit");
        const aside = path.join(repo, ".git/aside");
        renameSync(folder, aside);
        store = new ChangelistStore();
        await store.connect(repo, path.join(repo, ".git"));
        expect(
            store.get(repo).pendingTargetOperation,
            "control: it is there already",
        ).toBeUndefined();
        let begun = false;
        return () => {
            if (begun) return;
            begun = true;
            renameSync(folder, path.join(repo, ".git/empty"));
            renameSync(aside, folder);
        };
    }

    it("Checkout Only after a failed fetch waits for an operation that began while it was offered (#642)", async () => {
        git("branch", "-q", "--set-upstream-to=origin/side", "side");
        git("remote", "set-url", "origin", path.join(path.dirname(repo), "missing.git"));
        during.answer = "Checkout Only";
        during.error = await holdOperation();

        await expectWaits(async () => {
            await branchCommand("intelligit.checkoutAndUpdate", named("side"));
            expect(during.error, "control: Checkout Only was not offered").toBeUndefined();
            await vi.waitFor(() => expect(told()).toMatch(/Complete Uncommitted|Checked out side/));
            return told();
        });
    });

    it.each([
        [
            "Checkout and Update of another branch",
            "side",
            () => git("branch", "-q", "--set-upstream-to=origin/side", "side"),
        ],
        [
            "Checkout and Update of a server branch with no local branch",
            "origin/extra",
            () => git("push", "-q", "origin", "side:refs/heads/extra"),
        ],
    ] as [string, string, () => void][])(
        "%s waits for an operation that began during the fetch (#642)",
        async (_, name, prepare) => {
            prepare();
            const begin = await holdOperation();
            const fetch = GitOps.prototype.fetchRemoteBranch;
            const fetched = vi
                .spyOn(GitOps.prototype, "fetchRemoteBranch")
                .mockImplementation(async function (this: GitOps, ...args) {
                    begin();
                    return fetch.apply(this, args);
                });

            refreshed.mockClear();
            await expectWaits(async () => {
                const said = await branchCommand("intelligit.checkoutAndUpdate", named(name));
                expect(fetched, "control: nothing was fetched").toHaveBeenCalledOnce();
                expect(
                    refreshed,
                    "the views were not refreshed once after the wait",
                ).toHaveBeenCalledOnce();
                return said;
            });
        },
    );

    it.each(CHECKOUTS)("%s still checks out in another repository (#642)", async (_, checkout) => {
        const mine = repo;
        repo = path.join(path.dirname(mine), "other");
        execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "pipe" });
        git("config", "user.name", "T");
        git("config", "user.email", "t@example.com");
        commit("one");
        git("checkout", "-q", "-b", "side");
        commit("six");
        git("checkout", "-q", "main");

        const told = await checkout();

        expect(git("branch", "--show-current"), told).toBe("side");
        expect(told).not.toContain(WAIT);
        repo = mine;
        expect(store.get(repo).pendingTargetOperation, "control: it was closed").toBeDefined();
        await expectFinishable();
    });
});

describe("with no unfinished operation into a changelist (#642)", () => {
    it("New Branch from a server branch works in a repository with no commit yet", async () => {
        const server = path.join(path.dirname(repo), "origin.git");
        repo = path.join(path.dirname(repo), "fresh");
        execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "pipe" });
        git("remote", "add", "origin", server);
        git("fetch", "-q", "origin");
        expect(
            () => git("rev-parse", "--verify", "HEAD"),
            "control: HEAD names a commit",
        ).toThrow();
        input.text = "from-server";

        const said = await branchCommand("intelligit.newBranchFrom", named("origin/side"));

        expect(git("branch", "--show-current"), `the branch was not made: ${said}`).toBe(
            "from-server",
        );
        expect(git("rev-parse", "HEAD")).toBe(git("rev-parse", "origin/side"));
    });

    it.each(CHECKOUTS)("%s checks out", async (_, checkout) => {
        await store.connect(repo, path.join(repo, ".git"));
        expect(store.get(repo).pendingTargetOperation, "control: one is open").toBeUndefined();

        const told = await checkout();

        expect(git("branch", "--show-current"), told).toBe("side");
        expect(git("rev-parse", "HEAD")).toBe(git("rev-parse", "side"));
        expect(told).not.toContain(WAIT);
    });
});
