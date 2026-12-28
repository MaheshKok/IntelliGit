import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch } from "../../../src/types";

const mocks = vi.hoisted(() => ({
    showErrorMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    executeCommand: vi.fn(),
}));

vi.mock("vscode", () => {
    // A vi.fn handles every promise it returns, to record how it settled, so a toast call nothing
    // catches could never reject unhandled here. Hand out a copy, as VS Code's own Thenable would be.
    const untracked =
        (show: (...args: unknown[]) => unknown) =>
        (...args: unknown[]) => {
            const shown = show(...args);
            return shown instanceof Promise ? shown.then((choice) => choice) : shown;
        };
    return {
        l10n: {
            t: (message: string, args?: Record<string, unknown>) =>
                args
                    ? message.replace(/\{(\w+)\}/g, (_match, key: string) =>
                          String(args[key] ?? ""),
                      )
                    : message,
        },
        window: {
            showErrorMessage: untracked(mocks.showErrorMessage),
            showWarningMessage: untracked(mocks.showWarningMessage),
            showInformationMessage: untracked(mocks.showInformationMessage),
        },
        commands: { executeCommand: mocks.executeCommand },
        ProgressLocation: { Notification: 15 },
    };
});

vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: async (_label: string, task: () => Promise<void>) => task(),
    showTimedInformationMessage: vi.fn(),
    showTimedWarningMessage: vi.fn(),
}));

import { createBranchCommands } from "../../../src/commands/branchCommands";
import { RepositoryMutationCoordinator } from "../../../src/git/mutationCoordinator";

const TOPIC: Branch = {
    name: "topic",
    hash: "a".repeat(40),
    isRemote: false,
    isCurrent: false,
    ahead: 0,
    behind: 0,
};
const DELETE_PAYLOADS = {
    "intelligit.deleteBranch": { branch: TOPIC },
    "intelligit.deleteBranches": { branches: [TOPIC] },
};

const git = async (args: string[]) => (args[0] === "rev-parse" ? `${TOPIC.hash}\n` : "");
const nextTimerTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Starts one real branch handler on fake Git and tells whether it has settled. */
function startHandler(
    id: string,
    options: {
        git?: (args: string[]) => Promise<string>;
        refresh?: () => Promise<void>;
        payload?: unknown;
        inClickOrder?: (run: () => Promise<void>) => Promise<void>;
        gitOps?: Record<string, unknown>;
        /** The branch list the handler reads; a function reads it again on each call. */
        branches?: Branch[] | (() => Branch[]);
        /** The repository lock; by default the gated work runs at once. */
        gate?: RepositoryMutationCoordinator;
    } = {},
): {
    done: () => boolean;
    settled: Promise<void>;
    run: ReturnType<typeof vi.fn>;
} {
    const run = vi.fn(options.git ?? git);
    const { gate } = options;
    const executor = {
        // Outside a gated task, the changes these tests make wait for the lock, as in
        // GitExecutor.run; reads such as `branch --show-current` do not.
        run: gate
            ? (args: string[]) =>
                  ["push", "pull", "checkout"].includes(args[0])
                      ? gate.run("gate", () => run(args))
                      : run(args)
            : run,
        // Git's own default fetch setting, so origin/topic names the server's topic.
        runBinary: vi.fn(async () => ({
            stdout: Buffer.from("remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*\0"),
            exitCode: 0,
        })),
        runWithinMutationGate: async <T>(task: (gated: typeof run) => Promise<T>) =>
            gate ? gate.run("gate", () => task(run)) : task(run),
    };
    const entry = createBranchCommands({
        executor,
        gitOps: {
            getConflictFilesDetailed: vi.fn(async () => []),
            getGitDirectories: async () => ({ root: "/repo", gitDir: "/repo/.git" }),
            ...options.gitOps,
        },
        changelists: { connect: async () => undefined, get: () => ({}) },
        getCurrentBranchName: () => "main",
        getCurrentBranches: () =>
            typeof options.branches === "function"
                ? options.branches()
                : (options.branches ?? [TOPIC]),
        createWorktree: vi.fn(async () => undefined),
        openConflictSession: vi.fn(async () => undefined),
        refreshConflictUi: vi.fn(async () => undefined),
        refreshRepository: vi.fn(options.refresh ?? (async () => undefined)),
        inClickOrder: options.inClickOrder,
    } as any).find((candidate) => candidate.id === id);
    if (!entry) throw new Error(`${id} is no longer registered`);
    let finished = false;
    const settled = entry.handler((options.payload ?? { branch: TOPIC }) as any).then(() => {
        finished = true;
    });
    return { done: () => finished, settled, run };
}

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

let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps a test's failing toast, which a later test's toast would then throw.
    mocks.showErrorMessage.mockResolvedValue(undefined);
    mocks.showWarningMessage.mockImplementation(async (_message: string, ...rest: unknown[]) =>
        rest.find((item) => typeof item === "string"),
    );
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => consoleError.mockRestore());

// The branch-click queue (#548) holds every later click in the repository until this handler
// returns, and an unanswered "Deleted" offer can wait in the notification center forever.
describe("Delete Branch's Deleted offer", () => {
    it("finishes the delete while the Deleted offer is still open", async () => {
        mocks.showInformationMessage.mockReturnValue(new Promise(() => undefined));
        const { done, settled, run } = startHandler("intelligit.deleteBranch");

        await vi.waitFor(() =>
            expect(mocks.showInformationMessage).toHaveBeenCalledWith("Deleted: topic", "Restore"),
        );
        await nextTimerTurn();

        expect(run, "control: Git deleted the branch").toHaveBeenCalledWith([
            "branch",
            "-d",
            "topic",
        ]);
        expect(done(), "Delete must not wait for the Deleted offer").toBe(true);
        await settled;
    });

    it.each(Object.entries(DELETE_PAYLOADS))(
        "%s reports a failed Deleted offer, and leaves no rejection unhandled",
        async (id, payload) => {
            mocks.showInformationMessage.mockRejectedValue(new Error("offer broke"));
            mocks.showErrorMessage.mockRejectedValue(new Error("toast broke"));

            const unhandled = await unhandledRejectionsDuring(async () => {
                await startHandler(id, { payload }).settled;
                await vi.waitFor(() =>
                    expect(mocks.showErrorMessage).toHaveBeenCalledWith(
                        "Delete tracked branch failed: offer broke",
                    ),
                );
            });

            expect(unhandled, "no rejection may be left unhandled").toEqual([]);
            expect(consoleError).toHaveBeenCalledWith(
                "[IntelliGit] A step that runs in the background failed:",
                expect.objectContaining({ message: "toast broke" }),
            );
        },
    );

    it("leaves no rejection unhandled when Restore fails and its toast fails too", async () => {
        mocks.showInformationMessage.mockResolvedValue("Restore");
        mocks.showErrorMessage.mockRejectedValue(new Error("toast broke"));
        const restoreGit = async (args: string[]) => {
            if (args[0] === "branch" && args[1] === "topic") throw new Error("ref locked");
            return git(args);
        };

        const unhandled = await unhandledRejectionsDuring(async () => {
            await startHandler("intelligit.deleteBranch", { git: restoreGit }).settled;
            await vi.waitFor(() =>
                expect(mocks.showErrorMessage).toHaveBeenCalledWith("Restore failed: ref locked"),
            );
        });

        expect(unhandled, "no rejection may be left unhandled").toEqual([]);
    });

    it.each(Object.entries(DELETE_PAYLOADS))(
        "%s's Restore waits for its turn in the repository's click queue",
        async (id, payload) => {
            const queue = new RepositoryMutationCoordinator();
            const inClickOrder = (run: () => Promise<void>) => queue.run("repo", run);
            let pick!: (choice: string) => void;
            mocks.showInformationMessage.mockReturnValue(
                new Promise((resolve) => {
                    pick = resolve;
                }),
            );
            const { settled, run } = startHandler(id, { payload, inClickOrder });
            await settled;
            const restores = () =>
                run.mock.calls.filter(([args]) => args[0] === "branch" && args[1] === "topic");
            let releaseLaterClick!: () => void;
            const laterClick = queue.run(
                "repo",
                () =>
                    new Promise<void>((resolve) => {
                        releaseLaterClick = resolve;
                    }),
            );

            pick("Restore");
            await nextTimerTurn();
            expect(restores(), "Restore must wait for the click ahead of it").toEqual([]);
            releaseLaterClick();
            await laterClick;

            await vi.waitFor(() =>
                expect(restores()).toEqual([[["branch", "topic", `${TOPIC.hash}^{commit}`]]]),
            );
        },
    );

    it.each(Object.keys(DELETE_PAYLOADS))(
        "%s's Delete Tracked Branch waits for its turn, confirmation included",
        async (id) => {
            const tracked = { ...TOPIC, upstream: "origin/topic", seenHash: TOPIC.hash };
            const payload =
                id === "intelligit.deleteBranch" ? { branch: tracked } : { branches: [tracked] };
            const queue = new RepositoryMutationCoordinator();
            const inClickOrder = (run: () => Promise<void>) => queue.run("repo", run);
            let pick!: (choice: string) => void;
            mocks.showInformationMessage.mockReturnValue(
                new Promise((resolve) => {
                    pick = resolve;
                }),
            );
            const branches = [TOPIC, { ...TOPIC, name: "origin/topic", isRemote: true }];
            const { settled, run } = startHandler(id, { payload, inClickOrder, branches });
            await settled;
            const confirmation = () =>
                mocks.showWarningMessage.mock.calls.filter(([message]) =>
                    String(message).startsWith("Delete tracked branch 'origin/topic'?"),
                );
            const serverDeletes = () =>
                run.mock.calls.filter(([args]) => args[0] === "push" && args.includes("--delete"));
            let releaseLaterClick!: () => void;
            const laterClick = queue.run(
                "repo",
                () =>
                    new Promise<void>((resolve) => {
                        releaseLaterClick = resolve;
                    }),
            );

            pick("Delete Tracked Branch");
            await nextTimerTurn();
            expect(confirmation(), "the confirmation must wait for the click ahead").toEqual([]);
            expect(serverDeletes(), "the server delete must wait for the click ahead").toEqual([]);
            releaseLaterClick();
            await laterClick;

            await vi.waitFor(() => expect(serverDeletes()).toHaveLength(1));
            expect(confirmation()).toHaveLength(1);
        },
    );

    // #643: a follow-up's turn ends when it asks for the views' refresh, as a click's own does, so
    // the refresh must be the one the click was given, which ends that turn.
    it.each(
        Object.keys(DELETE_PAYLOADS).flatMap((id) =>
            ["Restore", "Delete Tracked Branch"].map((choice) => [id, choice]),
        ),
    )("%s: lets a later click start while %s's refresh is still running", async (id, choice) => {
        const queue = new RepositoryMutationCoordinator();
        let endTurn: () => void = () => undefined;
        // As activation queues work: the turn ends when the work settles or asks for a refresh.
        const inClickOrder = (run: () => Promise<void>) =>
            queue.run(
                "repo",
                () =>
                    new Promise<void>((end) => {
                        endTurn = () => end();
                        void run().then(endTurn, endTurn);
                    }),
            );
        let views = Promise.resolve();
        let refreshes = 0;
        const refresh = async () => {
            refreshes++;
            endTurn();
            await views;
        };
        // Before #643's fix the follow-ups ran the full refresh command instead.
        mocks.executeCommand.mockImplementation(() => views);
        let pick!: (choice: string) => void;
        mocks.showInformationMessage.mockReturnValue(
            new Promise((resolve) => {
                pick = resolve;
            }),
        );
        const tracked = { ...TOPIC, upstream: "origin/topic", seenHash: TOPIC.hash };
        const branches = [TOPIC, { ...TOPIC, name: "origin/topic", isRemote: true }];
        const payload =
            id === "intelligit.deleteBranch" ? { branch: tracked } : { branches: [tracked] };
        const { settled, run } = startHandler(id, { payload, inClickOrder, branches, refresh });
        await settled;
        const refreshesBefore = refreshes;
        let openViews!: () => void;
        views = new Promise((resolve) => {
            openViews = resolve;
        });
        const changed = () =>
            run.mock.calls.some(([args]) =>
                choice === "Restore"
                    ? args[0] === "branch" && args[1] === "topic"
                    : args[0] === "push" && args.includes("--delete"),
            );

        pick(choice);
        await vi.waitFor(() => expect(changed(), "control: the follow-up ran").toBe(true));
        await nextTimerTurn();
        let laterStarted = false;
        const laterClick = queue.run("repo", async () => {
            laterStarted = true;
        });
        await nextTimerTurn();

        expect(refreshes - refreshesBefore, `${choice} must ask the click's refresh`).toBe(1);
        expect(laterStarted, `a later click must not wait for ${choice}'s refresh`).toBe(true);
        openViews();
        await laterClick;
    });

    it.each(Object.keys(DELETE_PAYLOADS))(
        "%s's Delete Tracked Branch reads the server branch's tip when its turn comes",
        async (id) => {
            const tracked = { ...TOPIC, upstream: "origin/topic", seenHash: TOPIC.hash };
            const payload =
                id === "intelligit.deleteBranch" ? { branch: tracked } : { branches: [tracked] };
            let pick!: (choice: string) => void;
            mocks.showInformationMessage.mockReturnValue(
                new Promise((resolve) => {
                    pick = resolve;
                }),
            );
            let serverTip = TOPIC.hash;
            // Each read is a new list, as each read of Git is.
            const branches = () => [
                TOPIC,
                { ...TOPIC, name: "origin/topic", isRemote: true, hash: serverTip },
            ];
            const { settled, run } = startHandler(id, { payload, branches });
            await settled;
            // The click that offered it read the list before a fetch moved origin/topic.
            const fetchedTip = "b".repeat(40);
            serverTip = fetchedTip;

            pick("Delete Tracked Branch");

            await vi.waitFor(() =>
                expect(
                    run.mock.calls.filter(([args]) => args[0] === "push"),
                    "the server delete must be leased at the tip read at its turn",
                ).toEqual([[expect.arrayContaining([expect.stringContaining(fetchedTip)])]]),
            );
        },
    );
});

// Delete Branch offers Delete Anyway, which runs `branch -D`, only for Git's own refusal to delete
// an unmerged branch; the refresh after a delete that worked can fail with any text.
describe("Delete Branch's Delete Anyway", () => {
    const unmerged = "error: the branch 'topic' is not fully merged";

    it("control: is offered when Git refuses to delete an unmerged branch", async () => {
        const { settled, run } = startHandler("intelligit.deleteBranch", {
            git: async (args) => {
                if (args[0] === "branch" && args[1] === "-d") throw new Error(unmerged);
                return git(args);
            },
        });
        await settled;

        expect(run).toHaveBeenCalledWith(["branch", "-D", "topic"]);
    });

    it("is not offered when the refresh after the delete fails", async () => {
        mocks.showInformationMessage.mockReturnValue(new Promise(() => undefined));
        const { settled, run } = startHandler("intelligit.deleteBranch", {
            refresh: async () => {
                throw new Error(unmerged);
            },
        });
        await settled;

        expect(
            run.mock.calls.filter(([args]) => args[0] === "branch" && args[1] === "-D"),
            "a failed refresh must not force-delete anything",
        ).toEqual([]);
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(`Delete failed: ${unmerged}`);
    });
});

// Push stays out of the click queue (#548), but the Rebase and Push it offers after a rejected push
// changes the repository, so it takes a turn, and refuses once another branch is checked out.
describe("Push's Rebase and Push", () => {
    const current = { ...TOPIC, isCurrent: true, upstream: "origin/topic" };
    const rejection = new Error(
        "failed to push some refs. Updates were rejected because the remote contains work (fetch first).",
    );
    /**
     * Pushes `branch` while `head()` is checked out; the first push is rejected. `gate`, when
     * given, is the repository lock other Git work holds.
     */
    function startPush(
        head: () => string,
        options: {
            inClickOrder?: (run: () => Promise<void>) => Promise<void>;
            gate?: RepositoryMutationCoordinator;
            branch?: Branch;
            /** Runs each time the branch is read. */
            onHeadRead?: () => void;
        } = {},
    ) {
        let pushes = 0;
        /** The branch checked out at each `pull --rebase`. */
        const rebased: string[] = [];
        const handler = startHandler("intelligit.pushBranch", {
            payload: { branch: options.branch ?? current },
            inClickOrder: options.inClickOrder,
            git: async (args) => {
                if (args[0] === "push" && pushes++ === 0) throw rejection;
                if (args[0] === "branch" && args[1] === "--show-current") {
                    options.onHeadRead?.();
                    return `${head()}\n`;
                }
                if (args[0] === "pull" && args[1] === "--rebase") rebased.push(head());
                return git(args);
            },
            gate: options.gate,
        });
        return { ...handler, rebased, pushes: () => pushes };
    }

    it("rebases and pushes only when its turn in the click queue comes", async () => {
        const queue = new RepositoryMutationCoordinator();
        const inClickOrder = (run: () => Promise<void>) => queue.run("repo", run);
        let releaseEarlierClick!: () => void;
        const earlierClick = queue.run(
            "repo",
            () =>
                new Promise<void>((resolve) => {
                    releaseEarlierClick = resolve;
                }),
        );
        const { settled, rebased, pushes } = startPush(() => "topic", { inClickOrder });

        await vi.waitFor(() =>
            expect(mocks.showWarningMessage).toHaveBeenCalledWith(
                expect.stringContaining("Push rejected"),
                { modal: true },
                "Rebase and Push",
            ),
        );
        await nextTimerTurn();
        expect(rebased, "Rebase and Push must wait for the click ahead").toEqual([]);
        releaseEarlierClick();
        await earlierClick;
        await settled;

        expect(rebased).toEqual(["topic"]);
        expect(pushes(), "the push is retried after the rebase").toBe(2);
    });

    it("does not rebase a branch a checkout holding the repository lock switches to", async () => {
        const gate = new RepositoryMutationCoordinator();
        let head = "topic";
        let finishCheckout!: () => void;
        let checkoutB: Promise<void> | undefined;
        // While the user answers the rejected push, a file's New Branch starts checking out B. It
        // takes the lock, not a turn in the click queue.
        mocks.showWarningMessage.mockImplementationOnce(async () => {
            checkoutB = gate.run(
                "gate",
                () =>
                    new Promise<void>((resolve) => {
                        finishCheckout = () => {
                            head = "b";
                            resolve();
                        };
                    }),
            );
            return "Rebase and Push";
        });
        const { settled, rebased, pushes } = startPush(() => head, { gate });

        await vi.waitFor(() => expect(checkoutB, "control: B's checkout started").toBeDefined());
        await nextTimerTurn();
        finishCheckout();
        await checkoutB;
        await settled;

        expect(rebased, "Rebase and Push must not rebase B").toEqual([]);
        expect(pushes(), "nothing is pushed again").toBe(1);
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Rebase and push failed: 'b' is checked out now, not 'topic' as the menu showed, so nothing was changed.",
        );
    });

    it("rebases before a checkout that asks for the lock while it reads the branch", async () => {
        const gate = new RepositoryMutationCoordinator();
        let head = "topic";
        let checkoutB: Promise<void> | undefined;
        const { settled, rebased, pushes } = startPush(() => head, {
            gate,
            onHeadRead: () => {
                checkoutB ??= gate.run("gate", async () => {
                    head = "b";
                });
            },
        });
        await settled;
        await checkoutB;

        expect(rebased, "the rebase must run before the checkout that waited for it").toEqual([
            "topic",
        ]);
        expect(pushes()).toBe(2);
    });

    it("rebases a branch whose name holds refs/heads/", async () => {
        const nested = {
            ...current,
            name: "x/refs/heads/foo",
            upstream: "origin/x/refs/heads/foo",
        };
        const { settled, rebased, pushes } = startPush(() => nested.name, { branch: nested });
        await settled;

        expect(rebased).toEqual(["x/refs/heads/foo"]);
        expect(pushes()).toBe(2);
    });

    it("leaves no rejection unhandled when its refusal toast fails", async () => {
        mocks.showErrorMessage.mockRejectedValue(new Error("toast broke"));
        const unhandled = await unhandledRejectionsDuring(async () => {
            await startPush(() => "main").settled;
        });
        expect(unhandled, "no rejection may be left unhandled").toEqual([]);
    });

    it("refuses and changes nothing once another branch is checked out", async () => {
        const { settled, rebased, pushes } = startPush(() => "main");
        await settled;

        expect(rebased, "another branch must not be rebased").toEqual([]);
        expect(pushes(), "nothing is pushed again").toBe(1);
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Rebase and push failed: 'main' is checked out now, not 'topic' as the menu showed, so nothing was changed.",
        );
    });
});

// The same holds for Merge into Current's error toasts: a toast the user never dismisses stays
// pending, so awaiting it would hold every later branch click in the repository.
describe("Merge into Current's error toasts", () => {
    const toasts = [
        [
            "Merge failed: local changes would be overwritten",
            {
                git: async (args: string[]) => {
                    if (args[0] === "merge") throw new Error("local changes would be overwritten");
                    return git(args);
                },
            },
        ],
        [
            "Merge succeeded, but refresh failed: panel gone",
            {
                refresh: async () => {
                    throw new Error("panel gone");
                },
            },
        ],
    ] as const;

    it.each(toasts)("finishes while the toast %j is still open", async (toast, options) => {
        mocks.showErrorMessage.mockReturnValue(new Promise(() => undefined));
        const { done, settled } = startHandler("intelligit.mergeIntoCurrent", options);

        await vi.waitFor(() => expect(mocks.showErrorMessage).toHaveBeenCalledWith(toast));
        await nextTimerTurn();

        expect(done(), "Merge must not wait for its error toast").toBe(true);
        await settled;
    });

    it.each(toasts)(
        "finishes and leaves no rejection unhandled when the toast %j fails",
        async (toast, options) => {
            mocks.showErrorMessage.mockRejectedValue(new Error("toast broke"));

            const unhandled = await unhandledRejectionsDuring(async () => {
                await startHandler("intelligit.mergeIntoCurrent", options).settled;
                expect(mocks.showErrorMessage).toHaveBeenCalledWith(toast);
            });

            expect(unhandled, "no rejection may be left unhandled").toEqual([]);
            expect(consoleError).toHaveBeenCalledWith(
                "[IntelliGit] A step that runs in the background failed:",
                expect.objectContaining({ message: "toast broke" }),
            );
        },
    );
});
