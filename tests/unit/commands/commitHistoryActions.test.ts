import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const vscodeMock = vi.hoisted(() => ({
    l10n: {
        t: (message: string, args?: Record<string, string | number>) =>
            args
                ? Object.entries(args).reduce(
                      (text, [key, value]) => text.replaceAll(`{${key}}`, String(value)),
                      message,
                  )
                : message,
    },
    window: {
        createTerminal: vi.fn(),
        showErrorMessage: vi.fn(),
        showInformationMessage: vi.fn(),
        showInputBox: vi.fn(),
        showWarningMessage: vi.fn(),
    },
}));

const notificationsMock = vi.hoisted(() => ({
    runWithNotificationProgress: vi.fn(async (_message: string, task: () => Promise<void>) =>
        task(),
    ),
    showTimedInformationMessage: vi.fn(),
}));

vi.mock("vscode", () => vscodeMock);
vi.mock("../../../src/utils/notifications", () => notificationsMock);

vi.mock("../../../src/services/gitHelpers", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../src/services/gitHelpers")>();
    return {
        ...actual,
        getCommitParentHashes: vi.fn(),
        isCommitUnpushed: vi.fn(),
        isMergeCommitHash: vi.fn(),
    };
});

vi.mock("../../../src/git/interactiveRebase/guards", () => ({
    evaluateInteractiveRebaseGuards: vi.fn(),
}));

vi.mock("../../../src/git/interactiveRebase/range", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("../../../src/git/interactiveRebase/range")>();
    return { ...actual, loadInteractiveRebaseRange: vi.fn() };
});

vi.mock("../../../src/commands/changelistTarget", () => ({ pickChangelistTarget: vi.fn() }));

vi.mock("../../../src/commands/targetHistoryActions", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("../../../src/commands/targetHistoryActions")>();
    return { ...actual, undoCommitRoute: vi.fn() };
});

import * as vscode from "vscode";
import {
    interactiveRebaseFromHere,
    squashCommits,
    undoCommit,
} from "../../../src/commands/commitHistoryActions";
import { pickChangelistTarget } from "../../../src/commands/changelistTarget";
import { undoCommitRoute } from "../../../src/commands/targetHistoryActions";
import type { TargetHistoryRequest } from "../../../src/git/targetHistoryOperation";
import type { CommitActionContext } from "../../../src/commands/commitActionContext";
import {
    getCommitParentHashes,
    isCommitUnpushed,
    isMergeCommitHash,
} from "../../../src/services/gitHelpers";
import { evaluateInteractiveRebaseGuards } from "../../../src/git/interactiveRebase/guards";
import { createPendingRebaseDialogRequests } from "../../../src/git/interactiveRebase/pendingRequests";
import {
    loadInteractiveRebaseRange,
    MAX_INTERACTIVE_REBASE_RANGE_COMMITS,
} from "../../../src/git/interactiveRebase/range";
import type { InteractiveRebaseRangeCommit } from "../../../src/git/interactiveRebase/types";
import type { ChangelistStore } from "../../../src/changes/changelistStore";
import type { GitExecutor } from "../../../src/git/executor";
import type { GitOps } from "../../../src/git/operations";
import type { RepositoryMutationGate } from "../../../src/git/repositoryMutationGate";

const HASH_A = "a".repeat(40);
const HASH_B = "b".repeat(40);
const HASH_C = "c".repeat(40);
const STASH_HASH = "d".repeat(40);
const COMMITS: readonly InteractiveRebaseRangeCommit[] = [
    {
        hash: HASH_A,
        authorName: "Ada Lovelace",
        authoredAt: "2026-08-01T12:00:00.000Z",
        body: "first commit",
        isPushed: true,
    },
    {
        hash: HASH_B,
        authorName: "Grace Hopper",
        authoredAt: "2026-08-01T13:00:00.000Z",
        body: "second commit",
        isPushed: false,
    },
];

/** Casts an imported mocked function to Vitest's simple assertion surface. */
function asMock(fn: unknown): Mock {
    return fn as unknown as Mock;
}

const errors = asMock(vscode.window.showErrorMessage);
const terminals = asMock(vscode.window.createTerminal);
const guards = asMock(evaluateInteractiveRebaseGuards);
const ranges = asMock(loadInteractiveRebaseRange);
const commitParents = asMock(getCommitParentHashes);
const commitUnpushed = asMock(isCommitUnpushed);
const mergeCommits = asMock(isMergeCommitHash);

interface SquashContextOptions {
    dirty?: boolean;
    dirtyAfterStash?: boolean;
    moveHeadAfterPrompt?: boolean;
    moveStashRefBeforeDrop?: boolean;
    failAt?: "stash" | "commit" | "rollback" | "restore" | "drop";
}

/** Creates a squash-ready context whose Git transcript can assert destructive operation ordering. */
function squashContextFor(options: SquashContextOptions = {}): {
    context: CommitActionContext;
    commands: string[][];
    gatedCommands: string[][];
    mutationGate: RepositoryMutationGate;
} {
    const {
        dirty = false,
        dirtyAfterStash = false,
        moveHeadAfterPrompt = false,
        moveStashRefBeforeDrop = false,
        failAt,
    } = options;
    let statusReads = 0;
    let stashCreated = false;
    let headReads = 0;
    const commands: string[][] = [];
    const gatedCommands: string[][] = [];
    let gateActive = false;
    const executeGit = async (args: string[]): Promise<string> => {
        commands.push([...args]);
        if (gateActive) gatedCommands.push([...args]);
        if (args[0] === "rev-parse" && args[1] === "--git-common-dir") return ".git\n";
        if (args[0] === "merge-base") return "";
        if (args[0] === "rev-list") return `${HASH_A} ${HASH_C}\n${HASH_B} ${HASH_A}\n`;
        if (args[0] === "log") return "First subject\nSecond subject\n";
        if (args[0] === "status") {
            statusReads += 1;
            return dirty && (statusReads === 1 || dirtyAfterStash)
                ? " M tracked.txt\n?? untracked.txt\n"
                : "";
        }
        if (args[0] === "stash" && args[1] === "push") {
            if (failAt === "stash") throw new Error("stash failed");
            stashCreated = true;
            return "Saved working directory and index state\n";
        }
        if (args[0] === "rev-parse" && args.at(-1) === "refs/stash^{commit}") {
            if (!stashCreated) throw new Error("unknown revision");
            return `${STASH_HASH}\n`;
        }
        if (args[0] === "rev-parse" && args.at(-1)?.startsWith("stash@{")) {
            return `${moveStashRefBeforeDrop ? HASH_C : STASH_HASH}\n`;
        }
        if (args[0] === "rev-parse" && args[1] === "HEAD") {
            headReads += 1;
            return `${moveHeadAfterPrompt && headReads > 1 ? HASH_C : HASH_B}\n`;
        }
        if (args[0] === "commit" && (failAt === "commit" || failAt === "rollback")) {
            throw new Error("commit failed");
        }
        if (args[0] === "reset" && args[1] === "--hard" && failAt === "rollback") {
            throw new Error("rollback failed");
        }
        if (args[0] === "stash" && args[1] === "list") {
            return `${STASH_HASH}\tstash@{2}\n`;
        }
        if (args[0] === "stash" && args[1] === "apply" && failAt === "restore") {
            throw new Error("restore conflict");
        }
        if (args[0] === "stash" && args[1] === "drop" && failAt === "drop") {
            throw new Error("drop failed");
        }
        return "";
    };
    const executor = {
        run: vi.fn(executeGit),
        runBinary: vi.fn(async (args: string[]) => ({
            stdout: Buffer.from(await executeGit(args)),
            stderr: Buffer.alloc(0),
            exitCode: 0,
            truncated: false,
        })),
    } as unknown as GitExecutor;
    const mutationGate = {
        resolveCommonDir: vi.fn(
            (_repoRoot: string, commonDir: string) => `/repo/${commonDir.trim()}`,
        ),
        run: vi.fn(
            async (_repoRoot: string, _commonDir: string, operation: () => Promise<void>) => {
                gateActive = true;
                try {
                    return await operation();
                } finally {
                    gateActive = false;
                }
            },
        ),
    } as unknown as RepositoryMutationGate;
    const gitOps = {
        getUnpushedCommitHashes: vi.fn(async () => [HASH_A, HASH_B]),
        deriveFor: () => ({ getGitDirectories: async () => ({ root: "/repo", gitDir: ".git" }) }),
    } as unknown as GitOps;
    const changelists = { connect: vi.fn(), get: () => ({}) } as unknown as ChangelistStore;
    const { context } = contextFor({ executor, gitOps, mutationGate, changelists });
    return { context, commands, gatedCommands, mutationGate };
}

/** Runs the standard editable-message squash flow, optionally cancelling its destructive prompt. */
async function runSquash(
    options: SquashContextOptions = {},
    confirm = true,
): Promise<ReturnType<typeof squashContextFor>> {
    const result = squashContextFor(options);
    vscodeMock.window.showInputBox.mockResolvedValueOnce("Combined message");
    vscodeMock.window.showWarningMessage.mockResolvedValueOnce(confirm ? "Squash" : undefined);
    await squashCommits(result.context);
    return result;
}

/** Creates the command context with one origin-bound message callback and registry. */
function contextFor(overrides: Partial<CommitActionContext> = {}): {
    context: CommitActionContext;
    originProvider: object;
    postRebaseDialog: Mock;
    pendingRequests: ReturnType<typeof createPendingRebaseDialogRequests>;
} {
    const originProvider = {};
    const postRebaseDialog = vi.fn(() => true);
    const pendingRequests = createPendingRebaseDialogRequests();
    const executor = {
        run: vi.fn(async (args: readonly string[]) => {
            if (args[0] === "symbolic-ref") return "refs/heads/main\n";
            if (args[0] === "rev-parse" && args[1] === "--verify") return `${HASH_A}\n`;
            if (args[0] === "rev-parse") return `${HASH_B}\n`;
            return "";
        }),
    } as unknown as GitExecutor;
    const gitOps = {
        hasWholeIndexOperationInProgress: vi.fn(async () => false),
    } as unknown as GitOps;
    const context = {
        validatedHash: HASH_A,
        short: HASH_A.slice(0, 8),
        executor,
        gitOps,
        mutationGate: {
            resolveCommonDir: vi.fn(),
            run: vi.fn(
                async (_repoRoot: string, _commonDir: string, operation: () => Promise<unknown>) =>
                    operation(),
            ),
        } as unknown as RepositoryMutationGate,
        repoRoot: "/repo",
        currentBranches: [],
        refreshAll: vi.fn(),
        originProvider,
        postRebaseDialog,
        pendingRebaseDialogRequests: pendingRequests,
        ...overrides,
    } as unknown as CommitActionContext;
    return { context, originProvider, postRebaseDialog, pendingRequests };
}

beforeEach(() => {
    vi.clearAllMocks();
    guards.mockResolvedValue({ status: "ok" });
    ranges.mockResolvedValue({ status: "ok", commits: COMMITS });
    commitParents.mockResolvedValue([HASH_C]);
    commitUnpushed.mockResolvedValue(true);
    mergeCommits.mockResolvedValue(false);
});

afterEach(() => {
    vi.clearAllMocks();
});

describe("interactiveRebaseFromHere", () => {
    it.each([
        [
            "invalid-selected-hash",
            "Interactive Rebase from Here received an invalid selected commit.",
        ],
        [
            "operation-in-progress",
            "Interactive Rebase from Here cannot start while another Git operation is in progress.",
        ],
        ["detached-head", "Interactive Rebase from Here requires a checked-out branch."],
        [
            "selected-merge-commit",
            "Interactive Rebase from Here is not available for merge commits.",
        ],
        ["commit-not-ancestor", "The selected commit is not in the current branch history."],
        ["initial-commit", "Interactive Rebase from Here is not available for the initial commit."],
        ["working-tree-dirty", "Interactive Rebase from Here requires a clean working tree."],
        [
            "range-contains-merge-commit",
            "Interactive Rebase from Here is not available for ranges containing merge commits.",
        ],
        ["git-error", "Interactive Rebase from Here could not inspect the repository."],
    ] as const)(
        "shows a distinct actionable error for guard rejection %s",
        async (reason, message) => {
            guards.mockResolvedValueOnce({ status: "rejected", reason });
            const { context, postRebaseDialog } = contextFor();

            await interactiveRebaseFromHere(context);

            expect(errors).toHaveBeenCalledWith(message);
            expect(postRebaseDialog).not.toHaveBeenCalled();
            expect(ranges).not.toHaveBeenCalled();
        },
    );

    it.each([
        ["invalid-base-hash", "Interactive Rebase from Here received an invalid selected commit."],
        ["invalid-head-hash", "Interactive Rebase from Here could not resolve the current HEAD."],
        [
            "range-too-large",
            `Interactive Rebase from Here supports at most ${MAX_INTERACTIVE_REBASE_RANGE_COMMITS} commits at once.`,
        ],
        ["invalid-range-count", "Interactive Rebase from Here could not count the selected range."],
        ["empty-range", "Interactive Rebase from Here found no commits to rebase."],
        [
            "output-truncated",
            "Interactive Rebase from Here could not safely load the selected range.",
        ],
        [
            "missing-trailing-sentinel",
            "Interactive Rebase from Here received incomplete range output.",
        ],
        ["malformed-arity", "Interactive Rebase from Here received malformed range output."],
        ["count-mismatch", "Interactive Rebase from Here received an inconsistent commit range."],
        ["git-error", "Interactive Rebase from Here could not load the selected range."],
    ] as const)(
        "shows a distinct actionable error for range rejection %s",
        async (reason, message) => {
            ranges.mockResolvedValueOnce({ status: "rejected", reason });
            const { context, postRebaseDialog } = contextFor();

            await interactiveRebaseFromHere(context);

            expect(errors).toHaveBeenCalledWith(message);
            expect(postRebaseDialog).not.toHaveBeenCalled();
        },
    );

    it("accepts pushed commits and posts one dialog payload plus its registered lease", async () => {
        const { context, originProvider, postRebaseDialog, pendingRequests } = contextFor();

        await interactiveRebaseFromHere(context);

        expect(terminals).not.toHaveBeenCalled();
        expect(postRebaseDialog).toHaveBeenCalledTimes(1);
        expect(postRebaseDialog).toHaveBeenCalledWith({
            type: "showRebaseDialog",
            requestId: expect.any(String),
            commits: COMMITS,
            branch: "refs/heads/main",
            hasPushed: true,
        });
        const [{ requestId }] = postRebaseDialog.mock.calls[0] as [{ requestId: string }];
        expect(pendingRequests.consume(requestId, originProvider)).toEqual({
            status: "consumed",
            request: expect.objectContaining({
                requestId,
                repoRoot: "/repo",
                baseHash: HASH_A,
                rangeHashes: [HASH_A, HASH_B],
                expectedHead: HASH_B,
                expectedBranch: "refs/heads/main",
            }),
        });
    });

    it("stores the selected commit's parent as the rebase base while preserving the selected range", async () => {
        const selectedHash = HASH_C;
        const parentHash = HASH_A;
        const executor = {
            run: vi.fn(async (args: readonly string[]) => {
                if (args[0] === "symbolic-ref") return "refs/heads/main\n";
                if (args[0] === "rev-parse" && args[1] === "--verify") return `${parentHash}\n`;
                if (args[0] === "rev-parse") return `${HASH_B}\n`;
                return "";
            }),
        } as unknown as GitExecutor;
        ranges.mockResolvedValueOnce({
            status: "ok",
            commits: [{ ...COMMITS[0], hash: selectedHash }],
        });
        const { context, originProvider, postRebaseDialog, pendingRequests } = contextFor({
            validatedHash: selectedHash,
            executor,
        });

        await interactiveRebaseFromHere(context);

        expect(executor.run).toHaveBeenCalledWith([
            "rev-parse",
            "--verify",
            "--end-of-options",
            `${selectedHash}^`,
        ]);
        expect(ranges).toHaveBeenCalledWith(executor, selectedHash, HASH_B);
        const [{ requestId }] = postRebaseDialog.mock.calls[0] as [{ requestId: string }];
        expect(pendingRequests.consume(requestId, originProvider)).toEqual({
            status: "consumed",
            request: expect.objectContaining({
                baseHash: parentHash,
                rangeHashes: [selectedHash],
            }),
        });
    });

    it("fails closed when the selected parent is not a lower-case full object ID", async () => {
        const executor = {
            run: vi.fn(async (args: readonly string[]) => {
                if (args[0] === "symbolic-ref") return "refs/heads/main\n";
                if (args[0] === "rev-parse" && args[1] === "--verify") return "not-a-hash\n";
                return `${HASH_B}\n`;
            }),
        } as unknown as GitExecutor;
        const { context, postRebaseDialog } = contextFor({ executor });

        await interactiveRebaseFromHere(context);

        expect(errors).toHaveBeenCalledWith(
            "Interactive Rebase from Here could not inspect the repository.",
        );
        expect(ranges).not.toHaveBeenCalled();
        expect(postRebaseDialog).not.toHaveBeenCalled();
    });

    it("pins the range load to the resolved tip rather than a live HEAD reference", async () => {
        const { context } = contextFor();

        await interactiveRebaseFromHere(context);

        // A literal "HEAD" here would let the loader observe a different tip than the one registered.
        expect(ranges).toHaveBeenCalledWith(context.executor, HASH_A, HASH_B);
    });

    it("refuses the request when HEAD advances while the range is loading", async () => {
        let head = HASH_B;
        const executor = {
            run: vi.fn(async (args: readonly string[]) => {
                if (args[0] === "symbolic-ref") return "refs/heads/main\n";
                if (args[0] === "rev-parse") return `${head}\n`;
                return "";
            }),
        } as unknown as GitExecutor;
        ranges.mockImplementationOnce(async () => {
            head = HASH_C; // A commit lands from another client mid-load.
            return { status: "ok", commits: COMMITS };
        });
        const { context, postRebaseDialog } = contextFor({ executor });

        await interactiveRebaseFromHere(context);

        expect(postRebaseDialog).not.toHaveBeenCalled();
        expect(errors).toHaveBeenCalledWith(
            "The branch moved while the rebase range was loading. Try again.",
        );
    });

    it("refuses the request when the checked-out branch changes while the range is loading", async () => {
        let branch = "refs/heads/main";
        const executor = {
            run: vi.fn(async (args: readonly string[]) => {
                if (args[0] === "symbolic-ref") return `${branch}\n`;
                if (args[0] === "rev-parse") return `${HASH_B}\n`;
                return "";
            }),
        } as unknown as GitExecutor;
        ranges.mockImplementationOnce(async () => {
            branch = "refs/heads/feature"; // A checkout to a branch pointing at the same commit.
            return { status: "ok", commits: COMMITS };
        });
        const { context, postRebaseDialog } = contextFor({ executor });

        await interactiveRebaseFromHere(context);

        expect(postRebaseDialog).not.toHaveBeenCalled();
        expect(errors).toHaveBeenCalledWith(
            "The branch moved while the rebase range was loading. Try again.",
        );
    });

    it.each([
        ["symbolic-ref", "Interactive Rebase from Here could not resolve the current branch."],
        ["rev-parse", "Interactive Rebase from Here could not resolve the current HEAD."],
    ] as const)(
        "reports a failed %s tip read without registering a request",
        async (failing, message) => {
            const executor = {
                run: vi.fn(async (args: readonly string[]) => {
                    if (args[0] === "rev-parse" && args[1] === "--verify") return `${HASH_A}\n`;
                    if (args[0] === failing) throw new Error("git failed");
                    if (args[0] === "symbolic-ref") return "refs/heads/main\n";
                    return `${HASH_B}\n`;
                }),
            } as unknown as GitExecutor;
            const { context, postRebaseDialog } = contextFor({ executor });

            await interactiveRebaseFromHere(context);

            expect(errors).toHaveBeenCalledWith(message);
            expect(postRebaseDialog).not.toHaveBeenCalled();
            expect(ranges).not.toHaveBeenCalled();
        },
    );

    it("awaits and retracts the registered request when the originating view cannot show the dialog", async () => {
        const { context, originProvider, postRebaseDialog, pendingRequests } = contextFor();
        postRebaseDialog.mockResolvedValue(false);

        await interactiveRebaseFromHere(context);

        const [{ requestId }] = postRebaseDialog.mock.calls[0] as [{ requestId: string }];
        expect(pendingRequests.consume(requestId, originProvider)).toEqual({
            status: "rejected",
            reason: "unknown-or-expired",
        });
        expect(errors).toHaveBeenCalledWith(
            "Interactive Rebase from Here could not open its dialog.",
        );
    });
});

describe("squashCommits", () => {
    it("holds one repository mutation gate across the entire dirty-tree squash transaction", async () => {
        const { mutationGate, gatedCommands } = await runSquash({ dirty: true });

        expect(mutationGate.run).toHaveBeenCalledTimes(1);
        expect(gatedCommands).toEqual([
            ["status", "--porcelain"],
            ["rev-parse", "--verify", "--quiet", "refs/stash^{commit}"],
            ["stash", "push", "--include-untracked", "-m", "IntelliGit automatic squash stash"],
            ["rev-parse", "--verify", "--quiet", "refs/stash^{commit}"],
            ["status", "--porcelain"],
            ["branch", "--show-current"],
            ["rev-parse", "HEAD"],
            ["rev-list", "--max-count=1", HASH_A, "--not", "--remotes"],
            ["reset", "--soft", `${HASH_A}^`],
            ["commit", "-m", "Combined message"],
            ["stash", "apply", "--index", STASH_HASH],
            ["stash", "list", "--format=%H%x09%gd"],
            ["rev-parse", "--verify", "--quiet", "stash@{2}^{commit}"],
            ["stash", "drop", "stash@{2}"],
        ]);
    });

    it("does not inspect or stash the working tree when confirmation is cancelled", async () => {
        const { commands } = await runSquash({ dirty: true }, false);

        expect(commands.some(([command]) => command === "status")).toBe(false);
        expect(commands.some(([command]) => command === "stash")).toBe(false);
    });

    it("joins commit subjects oldest-first as the editable single-line default", async () => {
        const { commands } = await runSquash();

        expect(commands).toContainEqual([
            "log",
            "--reverse",
            "--format=%s",
            `${HASH_A}^..${HASH_B}`,
        ]);
        expect(vscodeMock.window.showInputBox).toHaveBeenCalledWith(
            expect.objectContaining({
                value: "First subject; Second subject",
            }),
        );
        expect(commands.some(([command]) => command === "stash")).toBe(false);
    });

    it("stashes dirty tracked and untracked state before reset and restores its index after commit", async () => {
        const { commands } = await runSquash({ dirty: true });

        const transaction = commands.filter(
            ([command, action]) =>
                ["status", "reset", "commit"].includes(command) ||
                (command === "stash" && ["push", "apply", "list", "drop"].includes(action)),
        );
        expect(transaction).toEqual([
            ["status", "--porcelain"],
            ["stash", "push", "--include-untracked", "-m", "IntelliGit automatic squash stash"],
            ["status", "--porcelain"],
            ["reset", "--soft", `${HASH_A}^`],
            ["commit", "-m", "Combined message"],
            ["stash", "apply", "--index", STASH_HASH],
            ["stash", "list", "--format=%H%x09%gd"],
            ["stash", "drop", "stash@{2}"],
        ]);
        expect(commands).toContainEqual(["rev-parse", "--verify", "--quiet", "stash@{2}^{commit}"]);
    });

    it("does not reset when automatic stash creation fails", async () => {
        const { commands } = await runSquash({ dirty: true, failAt: "stash" });

        expect(commands.some(([command]) => command === "reset")).toBe(false);
        expect(errors).toHaveBeenCalledWith(expect.stringContaining("stash failed"));
    });

    it("restores the exact automatic stash when the tree remains dirty after stashing", async () => {
        const { commands } = await runSquash({ dirty: true, dirtyAfterStash: true });

        expect(commands).not.toContainEqual(["reset", "--soft", `${HASH_A}^`]);
        expect(commands).toContainEqual(["stash", "apply", "--index", STASH_HASH]);
        expect(commands).toContainEqual(["stash", "drop", "stash@{2}"]);
        expect(errors).toHaveBeenCalledWith(expect.stringContaining(STASH_HASH));
    });

    it("rejects a moved HEAD before reset and restores a dirty automatic stash", async () => {
        const { commands } = await runSquash({ dirty: true, moveHeadAfterPrompt: true });

        expect(commands).toContainEqual([
            "rev-list",
            "--reverse",
            "--parents",
            `${HASH_A}^..${HASH_B}`,
        ]);
        expect(commands).not.toContainEqual(["reset", "--soft", `${HASH_A}^`]);
        expect(commands).toContainEqual(["stash", "apply", "--index", STASH_HASH]);
        expect(commands).toContainEqual(["stash", "drop", "stash@{2}"]);
        expect(errors).toHaveBeenCalledWith(expect.stringContaining("HEAD moved"));
    });

    it("restores the automatic stash after commit failure and successful hard rollback", async () => {
        const { commands } = await runSquash({ dirty: true, failAt: "commit" });

        expect(commands).toContainEqual(["reset", "--hard", HASH_B]);
        expect(commands).toContainEqual(["stash", "apply", "--index", STASH_HASH]);
        expect(commands).toContainEqual(["stash", "drop", "stash@{2}"]);
        expect(errors).toHaveBeenCalledWith(expect.stringContaining("commit failed"));
    });

    it("retains the automatic stash and names its OID when hard rollback fails", async () => {
        const { commands } = await runSquash({ dirty: true, failAt: "rollback" });

        expect(commands).not.toContainEqual(["stash", "apply", "--index", STASH_HASH]);
        expect(errors).toHaveBeenCalledWith(expect.stringContaining(STASH_HASH));
        expect(errors).toHaveBeenCalledWith(expect.stringContaining("rollback failed"));
    });

    it("does not drop or report squash success when immutable stash apply fails", async () => {
        const { commands } = await runSquash({ dirty: true, failAt: "restore" });

        expect(commands).not.toContainEqual(["stash", "drop", "stash@{2}"]);
        expect(notificationsMock.showTimedInformationMessage).not.toHaveBeenCalled();
        expect(errors).toHaveBeenCalledWith(expect.stringContaining("Squash succeeded"));
        expect(errors).toHaveBeenCalledWith(expect.stringContaining(STASH_HASH));
    });

    it("reports restored changes and retained backup without reapplying when stash drop fails", async () => {
        const { commands } = await runSquash({ dirty: true, failAt: "drop" });

        expect(
            commands.filter(([command, action]) => command === "stash" && action === "apply"),
        ).toHaveLength(1);
        expect(errors).toHaveBeenCalledWith(expect.stringContaining("local changes were restored"));
        expect(errors).toHaveBeenCalledWith(expect.stringContaining("backup was retained"));
        expect(errors).not.toHaveBeenCalledWith(expect.stringContaining("could not be restored"));
    });

    it("does not drop a stash reference that moved after the automatic stash was applied", async () => {
        const { commands } = await runSquash({ dirty: true, moveStashRefBeforeDrop: true });

        expect(commands).not.toContainEqual(["stash", "drop", "stash@{2}"]);
        expect(errors).toHaveBeenCalledWith(expect.stringContaining("local changes were restored"));
        expect(errors).toHaveBeenCalledWith(expect.stringContaining("backup was retained"));
    });
});

describe("undoCommit", () => {
    const TARGET = { kind: "existing" as const, id: "default", revision: 3 };
    const picker = asMock(pickChangelistTarget);
    const warnings = asMock(vscode.window.showWarningMessage);
    const routes = asMock(undoCommitRoute);

    /** The fake adapter runs the real prompt callback; the command layer itself must never reset. */
    function undoContext() {
        const requests: TargetHistoryRequest[] = [];
        const run = vi.fn(async (args: readonly string[]) => {
            if (args[0] === "rev-list") return "1\n";
            if (args[0] === "rev-parse") return `${HASH_B}\n`;
            if (args[0] === "log") return "undone message\n";
            if (args[0] === "branch") return "main\n";
            return "";
        });
        const applyTargetHistory = vi.fn(
            async (
                _root: string,
                _store: unknown,
                prompt: (state: unknown) => Promise<TargetHistoryRequest | undefined>,
            ) => {
                const request = await prompt({ revision: 3, lists: [] });
                if (!request) return { status: "cancelled" as const };
                requests.push(request);
                return {
                    status: "handled" as const,
                    result: { id: request.id, outcome: "applied" as const },
                };
            },
        );
        const refreshAll = vi.fn(async () => undefined);
        const context = {
            validatedHash: HASH_A,
            short: HASH_A.slice(0, 8),
            executor: { run },
            gitOps: { applyTargetHistory },
            repoRoot: "/repo",
            changelists: { get: () => ({}) },
            refreshAll,
        } as unknown as CommitActionContext;
        return { context, requests, run, applyTargetHistory, refreshAll };
    }

    beforeEach(() => {
        warnings.mockResolvedValue("Undo");
        routes.mockResolvedValue({ route: "targeted" });
    });

    it("declining the confirmation runs no preflight and no reset", async () => {
        warnings.mockResolvedValue(undefined);
        const f = undoContext();
        await undoCommit(f.context);
        expect(routes, "the plain reset may only run after consent").not.toHaveBeenCalled();
        expect(f.applyTargetHistory).not.toHaveBeenCalled();
    });

    it("an undo the targeted rules refuse runs the plain soft reset without a destination prompt", async () => {
        routes.mockResolvedValue({ route: "plainReset", path: "affected", reason: "localChanges" });
        const f = undoContext();
        await undoCommit(f.context);
        expect(routes).toHaveBeenCalledWith(f.context, {
            commit: HASH_A,
            head: HASH_B,
            branch: "main",
        });
        expect(picker, "the fallback never offers a destination list").not.toHaveBeenCalled();
        expect(
            f.applyTargetHistory,
            "the fallback never enters the targeted path",
        ).not.toHaveBeenCalled();
        expect(notificationsMock.showTimedInformationMessage).toHaveBeenCalledWith(
            `Undid 1 commit(s) up to ${HASH_A.slice(0, 8)}.`,
        );
        expect(
            f.refreshAll,
            "the plain undo refreshes views like the previous release",
        ).toHaveBeenCalledOnce();
    });

    it("a pending target operation blocks Undo Commit before any destination prompt", async () => {
        routes.mockResolvedValue({ route: "busy" });
        const f = undoContext();
        await undoCommit(f.context);
        expect(picker, "a busy undo never offers a destination list").not.toHaveBeenCalled();
        expect(f.applyTargetHistory).not.toHaveBeenCalled();
        expect(warnings, "busy uses the targeted path's message").toHaveBeenLastCalledWith(
            `Another changelist or Git operation is running. Nothing was applied for ${HASH_A.slice(0, 8)}.`,
        );
        expect(notificationsMock.showTimedInformationMessage).not.toHaveBeenCalled();

        f.context.changelists.get = () => ({ pendingTargetOperation: {} }) as never;
        await undoCommit(f.context);
        expect(warnings, "the unfinished operation is what blocks it").toHaveBeenLastCalledWith(
            expect.stringContaining('run the command "Complete Uncommitted History Action"'),
            "Review",
        );
    });

    it("a failed preflight reports Undo Commit failed and prompts for nothing", async () => {
        routes.mockRejectedValue(new Error("capture failed"));
        const f = undoContext();
        await undoCommit(f.context);
        expect(picker).not.toHaveBeenCalled();
        expect(errors).toHaveBeenCalledWith("Undo Commit failed: capture failed");
        expect(f.refreshAll).toHaveBeenCalledOnce();
    });

    it("cancel target leaves HEAD and metadata unchanged", async () => {
        picker.mockResolvedValue(undefined);
        const f = undoContext();
        await undoCommit(f.context);
        expect(f.requests).toHaveLength(0);
        expect(f.run.mock.calls.filter(([args]) => args[0] === "reset")).toHaveLength(0);
        expect(f.refreshAll).not.toHaveBeenCalled();
        expect(notificationsMock.showTimedInformationMessage).not.toHaveBeenCalled();
    });

    it("undo sends one captured intent and copies the message only when chosen", async () => {
        picker.mockImplementation(
            async ({ sourceLists }: { sourceLists: readonly { id: string }[] }) => ({
                target: TARGET,
                draftChoice: { kind: "copySource", sourceListId: sourceLists[0].id },
            }),
        );
        const f = undoContext();
        await undoCommit(f.context);
        expect(f.requests).toHaveLength(1);
        expect(f.requests[0], "the undo request carries the captured HEAD and message").toEqual(
            expect.objectContaining({
                kind: "undoCommit",
                commit: HASH_A,
                head: HASH_B,
                target: TARGET,
                sourceDraft: "undone message",
            }),
        );
        const headRead = f.run.mock.calls.findIndex(([args]) => args[0] === "rev-parse");
        expect(
            f.run.mock.invocationCallOrder[headRead],
            "HEAD is read before the confirmation prompt",
        ).toBeLessThan(warnings.mock.invocationCallOrder[0]);
        expect(
            routes.mock.invocationCallOrder[0],
            "the route is decided after consent and before the destination prompt",
        ).toBeGreaterThan(warnings.mock.invocationCallOrder[0]);
        expect(routes.mock.invocationCallOrder[0]).toBeLessThan(picker.mock.invocationCallOrder[0]);
        expect(
            f.run.mock.calls.filter(([args]) => args[0] === "reset"),
            "the command layer never soft-resets itself",
        ).toHaveLength(0);
        expect(notificationsMock.showTimedInformationMessage).toHaveBeenCalledWith(
            `Undid 1 commit(s) up to ${HASH_A.slice(0, 8)}.`,
        );
    });

    it("undo without a copy choice sends no draft", async () => {
        picker.mockResolvedValue({ target: TARGET });
        const f = undoContext();
        await undoCommit(f.context);
        expect(f.requests[0]).not.toHaveProperty("sourceDraft");
        expect(f.requests[0]).not.toHaveProperty("draftChoice");
    });
});
