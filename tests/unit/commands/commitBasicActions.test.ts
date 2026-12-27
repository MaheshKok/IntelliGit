// Spec-derived tests for the commit graph context-menu actions in
// src/commands/commitBasicActions.ts. Each test drives a handler through one of
// its documented control-flow branches (confirm/cancel, validation pass/fail,
// merge vs non-merge, success vs Git error) and asserts the observable effect:
// which Git command ran, whether the user saw a success or error notification,
// and whether IntelliGit views were refreshed. The vscode UI, notification
// progress wrapper, and the Git-touching gitHelpers collaborators are mocked;
// the pure ref-name validators and getErrorMessage run for real.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { fixtureJoin, fixturePath } from "../../helpers/fixturePaths";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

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
    Uri: { file: (fsPath: string) => ({ fsPath }) },
    env: { clipboard: { writeText: vi.fn() } },
    commands: {
        executeCommand: vi.fn(async () => undefined),
    },
    workspace: { fs: { writeFile: vi.fn() } },
    window: {
        showWarningMessage: vi.fn(),
        showInformationMessage: vi.fn(),
        showErrorMessage: vi.fn(),
        showInputBox: vi.fn(),
        showQuickPick: vi.fn(),
        showSaveDialog: vi.fn(),
    },
}));

vi.mock("vscode", () => vscodeMock);

vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: vi.fn(
        async (_title: string, task: () => Promise<void>): Promise<void> => task(),
    ),
    showTimedInformationMessage: vi.fn((message: string) => {
        vscodeMock.window.showInformationMessage(message);
    }),
    showTimedWarningMessage: vi.fn((message: string) => {
        vscodeMock.window.showWarningMessage(message);
    }),
}));

vi.mock("../../../src/services/gitHelpers", async (importOriginal) => {
    // Keep the real pure validators (isValidBranchName / isValidTagName) and any
    // other real exports; only stub the collaborators that hit Git or vscode UI.
    const actual = await importOriginal<typeof import("../../../src/services/gitHelpers")>();
    return {
        ...actual,
        pickMainlineParent: vi.fn(),
        getCheckedOutBranchName: vi.fn(),
        resolveRemoteName: vi.fn(),
        resolveTrackedRemoteBranch: vi.fn(),
        isCommitUnpushed: vi.fn(),
    };
});

import * as vscode from "vscode";
import {
    checkoutRevision,
    cherryPick,
    copyRevision,
    createPatch,
    newBranch,
    newTag,
    pushAllUpToHere,
    resetCurrentToHere,
    revertCommit,
} from "../../../src/commands/commitBasicActions";
import {
    getCheckedOutBranchName,
    isCommitUnpushed,
    pickMainlineParent,
    resolveRemoteName,
    resolveTrackedRemoteBranch,
} from "../../../src/services/gitHelpers";
import type { CommitActionContext } from "../../../src/commands/commitActionContext";
import { GitExecutor } from "../../../src/git/executor";
import type { GitOps } from "../../../src/git/operations";
import type { Branch } from "../../../src/types";

const HASH = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SHORT = "a1b2c3d4";

/** Casts an over-typed vscode/gitHelpers mock to the simple vitest Mock surface. */
function asMock(fn: unknown): Mock {
    return fn as unknown as Mock;
}

const warn = asMock(vscode.window.showWarningMessage);
const info = asMock(vscode.window.showInformationMessage);
const errorMsg = asMock(vscode.window.showErrorMessage);
const inputBox = asMock(vscode.window.showInputBox);
const quickPick = asMock(vscode.window.showQuickPick);
const saveDialog = asMock(vscode.window.showSaveDialog);
const writeText = asMock(vscode.env.clipboard.writeText);
const writeFile = asMock(vscode.workspace.fs.writeFile);

const mockedUnpushed = asMock(isCommitUnpushed);
const mockedCheckedOut = asMock(getCheckedOutBranchName);
const mockedPickParent = asMock(pickMainlineParent);
const mockedResolveRemote = asMock(resolveRemoteName);
const mockedTrackedRemote = asMock(resolveTrackedRemoteBranch);

function makeBranch(overrides: Partial<Branch> = {}): Branch {
    return {
        name: "main",
        hash: "a1b2c3d",
        isRemote: false,
        isCurrent: true,
        ahead: 0,
        behind: 0,
        ...overrides,
    };
}

function makeCtx(overrides: Partial<CommitActionContext> = {}): CommitActionContext {
    return {
        validatedHash: HASH,
        short: SHORT,
        executor: { run: vi.fn().mockResolvedValue("") } as unknown as GitExecutor,
        gitOps: {
            getBranches: vi.fn().mockResolvedValue([]),
            deriveFor() {
                return this;
            },
            getGitDirectories: async () => ({ root: "/repo", gitDir: "/repo/.git" }),
        } as unknown as GitOps,
        repoRoot: fixturePath("/repo"),
        changelists: {
            connect: async () => undefined,
            get: () => ({}),
        } as unknown as CommitActionContext["changelists"],
        currentBranches: [],
        refreshAll: vi.fn().mockResolvedValue(undefined),
        ...overrides,
    };
}

function runOf(ctx: CommitActionContext): Mock {
    return asMock(ctx.executor.run);
}

function refreshOf(ctx: CommitActionContext): Mock {
    return asMock(ctx.refreshAll);
}

function getBranchesOf(ctx: CommitActionContext): Mock {
    return asMock(ctx.gitOps.getBranches);
}

beforeEach(() => {
    vi.clearAllMocks();
});

afterEach(() => {
    vi.clearAllMocks();
});

describe("copyRevision", () => {
    it("copies the validated hash and notifies without touching Git or refreshing", async () => {
        const ctx = makeCtx();
        await copyRevision(ctx);
        expect(writeText).toHaveBeenCalledWith(HASH);
        expect(info).toHaveBeenCalledTimes(1);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("propagates a clipboard failure instead of swallowing it or notifying success", async () => {
        // copyRevision has no try/catch, so a rejected write must surface to the
        // caller and the success notification must not fire.
        writeText.mockRejectedValue(new Error("clipboard unavailable"));
        const ctx = makeCtx();
        await expect(copyRevision(ctx)).rejects.toThrow("clipboard unavailable");
        expect(info).not.toHaveBeenCalled();
    });
});

describe("createPatch", () => {
    it("does nothing when the save dialog is cancelled", async () => {
        saveDialog.mockResolvedValue(undefined);
        const ctx = makeCtx();
        await createPatch(ctx);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(writeFile).not.toHaveBeenCalled();
        expect(info).not.toHaveBeenCalled();
    });

    it("writes the format-patch output to the chosen file on success", async () => {
        saveDialog.mockResolvedValue({ fsPath: fixturePath("/repo/out.patch") });
        const ctx = makeCtx();
        runOf(ctx).mockResolvedValue("PATCH-CONTENT");
        await createPatch(ctx);
        expect(runOf(ctx)).toHaveBeenCalledWith(["format-patch", "-1", "--stdout", HASH]);
        expect(writeFile).toHaveBeenCalledTimes(1);
        const [, buffer] = writeFile.mock.calls[0];
        expect(Buffer.isBuffer(buffer)).toBe(true);
        expect((buffer as Buffer).toString("utf8")).toBe("PATCH-CONTENT");
        expect(info).toHaveBeenCalledTimes(1);
        expect(errorMsg).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("shows an error and writes nothing when format-patch fails", async () => {
        saveDialog.mockResolvedValue({ fsPath: fixturePath("/repo/out.patch") });
        const ctx = makeCtx();
        runOf(ctx).mockRejectedValue(new Error("boom"));
        await createPatch(ctx);
        expect(writeFile).not.toHaveBeenCalled();
        expect(errorMsg).toHaveBeenCalledTimes(1);
        expect(info).not.toHaveBeenCalled();
    });

    it("defaults the save target to <short>.patch under the repo root", async () => {
        saveDialog.mockResolvedValue(undefined);
        const ctx = makeCtx({ repoRoot: fixturePath("/repo"), short: SHORT });
        await createPatch(ctx);
        expect(saveDialog).toHaveBeenCalledTimes(1);
        const options = saveDialog.mock.calls[0][0] as { defaultUri?: { fsPath: string } };
        expect(options.defaultUri?.fsPath).toBe(fixtureJoin("/repo", `${SHORT}.patch`));
    });
});

describe("cherryPick", () => {
    it("does not run Git or refresh when the confirmation is dismissed", async () => {
        warn.mockResolvedValue(undefined);
        const ctx = makeCtx();
        await cherryPick(ctx);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("aborts without running Git when mainline-parent selection is cancelled", async () => {
        warn.mockResolvedValue("Cherry-pick");
        mockedPickParent.mockResolvedValue({ kind: "cancelled" });
        const ctx = makeCtx();
        await cherryPick(ctx);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("cherry-picks a non-merge commit and refreshes", async () => {
        warn.mockResolvedValue("Cherry-pick");
        mockedPickParent.mockResolvedValue({ kind: "notMerge" });
        const ctx = makeCtx();
        await cherryPick(ctx);
        expect(runOf(ctx)).toHaveBeenCalledWith(["cherry-pick", HASH]);
        expect(info).toHaveBeenCalledTimes(1);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });

    it("passes -m with the selected parent number for a merge commit", async () => {
        warn.mockResolvedValue("Cherry-pick");
        mockedPickParent.mockResolvedValue({ kind: "selected", parentNumber: 2 });
        const ctx = makeCtx();
        await cherryPick(ctx);
        expect(runOf(ctx)).toHaveBeenCalledWith(["cherry-pick", "-m", "2", HASH]);
        expect(info).toHaveBeenCalledTimes(1);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });

    it("reports a Git failure but still refreshes", async () => {
        warn.mockResolvedValue("Cherry-pick");
        mockedPickParent.mockResolvedValue({ kind: "notMerge" });
        const ctx = makeCtx();
        runOf(ctx).mockRejectedValue(new Error("conflict"));
        await cherryPick(ctx);
        expect(errorMsg).toHaveBeenCalledTimes(1);
        expect(info).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });
});

describe("ordinary history actions stay auto-committing", () => {
    it("ordinary cherry-pick still creates a commit", async () => {
        warn.mockResolvedValue("Cherry-pick");
        mockedPickParent.mockResolvedValue({ kind: "notMerge" });
        const ctx = makeCtx();
        await cherryPick(ctx);
        expect(runOf(ctx).mock.calls, "plain cherry-pick never adds --no-commit").toEqual([
            [["cherry-pick", HASH]],
        ]);
    });

    it("ordinary revert still creates a commit", async () => {
        warn.mockResolvedValue("Revert");
        mockedPickParent.mockResolvedValue({ kind: "notMerge" });
        const ctx = makeCtx();
        await revertCommit(ctx);
        expect(runOf(ctx).mock.calls, "plain revert never adds --no-commit").toEqual([
            [["revert", "--no-edit", HASH]],
        ]);
    });
});

describe("checkoutRevision", () => {
    it("does nothing when the confirmation is dismissed", async () => {
        warn.mockResolvedValue(undefined);
        const ctx = makeCtx();
        await checkoutRevision(ctx);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("checks out the revision in detached HEAD and refreshes on success", async () => {
        warn.mockResolvedValue("Checkout");
        const ctx = makeCtx();
        await checkoutRevision(ctx);
        expect(runOf(ctx)).toHaveBeenCalledWith(["checkout", HASH, "--"]);
        expect(info).toHaveBeenCalledTimes(1);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });

    it("reports a checkout failure and still refreshes", async () => {
        warn.mockResolvedValue("Checkout");
        const ctx = makeCtx();
        runOf(ctx).mockRejectedValue(new Error("dirty tree"));
        await checkoutRevision(ctx);
        expect(errorMsg).toHaveBeenCalledTimes(1);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });

    describe("with real Git", () => {
        const GONE = "deadbeef";
        let repo = "";
        const file = () => path.join(repo, GONE);
        const git = (...args: string[]) =>
            execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

        beforeEach(() => {
            repo = mkdtempSync(path.join(tmpdir(), "ig-checkout-revision-"));
            git("init", "-q", "-b", "main");
            git("config", "user.email", "test@example.com");
            git("config", "user.name", "Test");
            git("config", "core.autocrlf", "false");
            writeFileSync(file(), "saved\n");
            git("add", ".");
            git("commit", "-qm", "one");
            warn.mockResolvedValue("Checkout");
        });

        afterEach(() => removeScratchDirectories(repo));

        it("keeps unsaved work in a file named like a commit that is gone", async () => {
            writeFileSync(file(), "my work\n");

            await checkoutRevision(
                makeCtx({ executor: new GitExecutor(repo), validatedHash: GONE, short: GONE }),
            );

            expect(readFileSync(file(), "utf8")).toBe("my work\n");
            expect(info).not.toHaveBeenCalled();
            expect(errorMsg).toHaveBeenCalledWith(expect.stringMatching(/^Checkout failed: /));
        });

        it("checks out a commit that is there", async () => {
            const first = git("rev-parse", "HEAD");
            git("commit", "-q", "--allow-empty", "-m", "two");

            await checkoutRevision(
                makeCtx({ executor: new GitExecutor(repo), validatedHash: first }),
            );

            expect(git("rev-parse", "HEAD")).toBe(first);
            expect(git("branch", "--show-current")).toBe("");
            expect(errorMsg).not.toHaveBeenCalled();
        });
    });
});

describe("resetCurrentToHere", () => {
    it.each([
        ["soft", "--soft"],
        ["mixed", "--mixed"],
        ["hard", "--hard"],
        ["merge", "--merge"],
        ["keep", "--keep"],
    ] as const)("runs a %s reset to the hash and refreshes on confirmation", async (mode, flag) => {
        quickPick.mockImplementation(async (items: unknown[]) =>
            (items as Array<{ mode: string }>).find((item) => item.mode === mode),
        );
        warn.mockResolvedValue("Reset");
        const ctx = makeCtx();
        await resetCurrentToHere(ctx);
        expect(quickPick).toHaveBeenCalledWith(
            [
                {
                    label: "soft",
                    description: "Move HEAD only; keep index and working tree.",
                    mode: "soft",
                },
                {
                    label: "mixed",
                    description: "Reset index; keep working-tree changes.",
                    mode: "mixed",
                },
                {
                    label: "hard",
                    description: "Discard index and working-tree changes.",
                    mode: "hard",
                },
                {
                    label: "merge",
                    description: "Keep non-conflicting local changes.",
                    mode: "merge",
                },
                {
                    label: "keep",
                    description: "Abort if affected files have local changes.",
                    mode: "keep",
                },
            ],
            expect.any(Object),
        );
        expect(runOf(ctx)).toHaveBeenCalledWith(["reset", flag, HASH]);
        expect(info).toHaveBeenCalledTimes(1);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["soft", "This moves HEAD but preserves the index and working tree."],
        ["mixed", "This resets the index but preserves working-tree changes."],
        [
            "hard",
            "This resets the index and working tree and permanently discards uncommitted changes.",
        ],
        [
            "merge",
            "This resets the index and updates changed files while preserving non-conflicting local changes.",
        ],
        [
            "keep",
            "This resets the index and updates changed files, but aborts if affected files have local changes.",
        ],
    ] as const)(
        "names the checked-out branch in the %s confirmation and moves its explanation into the modal detail",
        async (mode, detail) => {
            quickPick.mockImplementation(async (items: unknown[]) =>
                (items as Array<{ mode: string }>).find((item) => item.mode === mode),
            );
            warn.mockResolvedValue("Reset");
            mockedCheckedOut.mockResolvedValue("feature/login");
            const ctx = makeCtx();
            await resetCurrentToHere(ctx);
            const title = `${mode[0].toUpperCase()}${mode.slice(1)} reset feature/login to ${SHORT}?`;
            expect(warn).toHaveBeenCalledWith(title, { modal: true, detail }, "Reset");
            expect(info).toHaveBeenCalledWith(`Reset feature/login to ${SHORT}.`);
        },
    );

    it("falls back to HEAD in the confirmation when no branch is checked out", async () => {
        quickPick.mockImplementation(async (items: unknown[]) =>
            (items as Array<{ mode: string }>).find((item) => item.mode === "hard"),
        );
        warn.mockResolvedValue("Reset");
        mockedCheckedOut.mockResolvedValue(null);
        const ctx = makeCtx();
        await resetCurrentToHere(ctx);
        expect(warn).toHaveBeenCalledWith(
            `Hard reset HEAD to ${SHORT}?`,
            expect.objectContaining({ modal: true }),
            "Reset",
        );
        expect(info).toHaveBeenCalledWith(`Reset HEAD to ${SHORT}.`);
    });

    it("does not run Git or refresh when the reset-mode picker is cancelled", async () => {
        quickPick.mockResolvedValue(undefined);
        const ctx = makeCtx();
        await resetCurrentToHere(ctx);
        expect(warn).not.toHaveBeenCalled();
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("does not run Git or refresh when the selected reset mode is not confirmed", async () => {
        quickPick.mockImplementation(async (items: unknown[]) =>
            (items as Array<{ mode: string }>).find((item) => item.mode === "hard"),
        );
        warn.mockResolvedValue(undefined);
        const ctx = makeCtx();
        await resetCurrentToHere(ctx);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("reports a reset failure and still refreshes", async () => {
        quickPick.mockImplementation(async (items: unknown[]) =>
            (items as Array<{ mode: string }>).find((item) => item.mode === "merge"),
        );
        warn.mockResolvedValue("Reset");
        const ctx = makeCtx();
        runOf(ctx).mockRejectedValue(new Error("locked"));
        await resetCurrentToHere(ctx);
        expect(errorMsg).toHaveBeenCalledWith("Reset failed: locked");
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });
});

describe("revertCommit", () => {
    it("does nothing when the confirmation is dismissed", async () => {
        warn.mockResolvedValue(undefined);
        const ctx = makeCtx();
        await revertCommit(ctx);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("aborts when mainline-parent selection is cancelled", async () => {
        warn.mockResolvedValue("Revert");
        mockedPickParent.mockResolvedValue({ kind: "cancelled" });
        const ctx = makeCtx();
        await revertCommit(ctx);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("reverts a non-merge commit with --no-edit and refreshes", async () => {
        warn.mockResolvedValue("Revert");
        mockedPickParent.mockResolvedValue({ kind: "notMerge" });
        const ctx = makeCtx();
        await revertCommit(ctx);
        expect(runOf(ctx)).toHaveBeenCalledWith(["revert", "--no-edit", HASH]);
        expect(info).toHaveBeenCalledTimes(1);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });

    it("passes -m with the selected parent for a merge commit revert", async () => {
        warn.mockResolvedValue("Revert");
        mockedPickParent.mockResolvedValue({ kind: "selected", parentNumber: 1 });
        const ctx = makeCtx();
        await revertCommit(ctx);
        expect(runOf(ctx)).toHaveBeenCalledWith(["revert", "-m", "1", "--no-edit", HASH]);
        expect(info).toHaveBeenCalledTimes(1);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });
});

describe("newBranch", () => {
    it("does nothing when the input box is cancelled", async () => {
        inputBox.mockResolvedValue(undefined);
        const ctx = makeCtx();
        await newBranch(ctx);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("does nothing when an empty branch name is submitted", async () => {
        inputBox.mockResolvedValue("");
        const ctx = makeCtx();
        await newBranch(ctx);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("rejects an invalid branch name without running Git or refreshing", async () => {
        inputBox.mockResolvedValue("-bad");
        const ctx = makeCtx();
        await newBranch(ctx);
        expect(errorMsg).toHaveBeenCalledTimes(1);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("creates the branch ref at the hash for a valid name and refreshes", async () => {
        inputBox.mockResolvedValue("feature/x");
        const ctx = makeCtx();
        await newBranch(ctx);
        expect(runOf(ctx)).toHaveBeenCalledWith(["branch", "feature/x", HASH]);
        expect(info).toHaveBeenCalledTimes(1);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });

    it("reports a Git failure for a valid name and still refreshes", async () => {
        inputBox.mockResolvedValue("feature/x");
        const ctx = makeCtx();
        runOf(ctx).mockRejectedValue(new Error("exists"));
        await newBranch(ctx);
        expect(errorMsg).toHaveBeenCalledTimes(1);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });
});

describe("newTag", () => {
    it("does nothing when the input box is cancelled", async () => {
        inputBox.mockResolvedValue(undefined);
        const ctx = makeCtx();
        await newTag(ctx);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("does nothing when an empty tag name is submitted", async () => {
        inputBox.mockResolvedValue("");
        const ctx = makeCtx();
        await newTag(ctx);
        expect(errorMsg).not.toHaveBeenCalled();
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("rejects an invalid tag name without running Git or refreshing", async () => {
        inputBox.mockResolvedValue("v1..0");
        const ctx = makeCtx();
        await newTag(ctx);
        expect(errorMsg).toHaveBeenCalledTimes(1);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("creates the tag ref at the hash for a valid name and refreshes", async () => {
        inputBox.mockResolvedValue("v1.0.0");
        const ctx = makeCtx();
        await newTag(ctx);
        expect(runOf(ctx)).toHaveBeenCalledWith(["tag", "v1.0.0", HASH]);
        expect(info).toHaveBeenCalledTimes(1);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });

    it("reports a Git failure for a valid tag and still refreshes", async () => {
        inputBox.mockResolvedValue("v1.0.0");
        const ctx = makeCtx();
        runOf(ctx).mockRejectedValue(new Error("exists"));
        await newTag(ctx);
        expect(errorMsg).toHaveBeenCalledTimes(1);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });
});

describe("pushAllUpToHere", () => {
    it("refuses when the commit is already pushed", async () => {
        mockedUnpushed.mockResolvedValue(false);
        const ctx = makeCtx();
        await pushAllUpToHere(ctx);
        expect(errorMsg).toHaveBeenCalledTimes(1);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("refuses when no local branch is checked out", async () => {
        mockedUnpushed.mockResolvedValue(true);
        mockedCheckedOut.mockResolvedValue(undefined);
        const ctx = makeCtx();
        await pushAllUpToHere(ctx);
        expect(errorMsg).toHaveBeenCalledTimes(1);
        expect(runOf(ctx)).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("refuses when the commit is not an ancestor of HEAD", async () => {
        mockedUnpushed.mockResolvedValue(true);
        mockedCheckedOut.mockResolvedValue("main");
        const ctx = makeCtx({ currentBranches: [makeBranch()] });
        runOf(ctx).mockRejectedValue(new Error("not ancestor"));
        await pushAllUpToHere(ctx);
        expect(runOf(ctx)).toHaveBeenCalledWith(["merge-base", "--is-ancestor", HASH, "HEAD"]);
        expect(errorMsg).toHaveBeenCalledTimes(1);
        // The ancestry check precedes branch resolution: it must short-circuit
        // before any getBranches() lookup or push.
        expect(getBranchesOf(ctx)).not.toHaveBeenCalled();
        expect(runOf(ctx)).not.toHaveBeenCalledWith(expect.arrayContaining(["push"]));
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("pushes to the tracked remote branch without -u when an upstream exists", async () => {
        mockedUnpushed.mockResolvedValue(true);
        mockedCheckedOut.mockResolvedValue("main");
        mockedTrackedRemote.mockReturnValue({ remote: "origin", remoteBranch: "main" });
        warn.mockResolvedValue("Push");
        const ctx = makeCtx({ currentBranches: [makeBranch()] });
        await pushAllUpToHere(ctx);
        expect(getBranchesOf(ctx)).not.toHaveBeenCalled();
        expect(runOf(ctx)).toHaveBeenCalledWith(["push", "origin", `${HASH}:refs/heads/main`]);
        expect(info).toHaveBeenCalledTimes(1);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });

    it("refreshes stale branch metadata before resolving the upstream", async () => {
        mockedUnpushed.mockResolvedValue(true);
        mockedCheckedOut.mockResolvedValue("main");
        mockedTrackedRemote.mockReturnValue({ remote: "origin", remoteBranch: "main" });
        warn.mockResolvedValue("Push");
        // Snapshot lacks the checked-out branch, forcing a getBranches() refresh.
        const ctx = makeCtx({ currentBranches: [] });
        getBranchesOf(ctx).mockResolvedValue([makeBranch()]);
        await pushAllUpToHere(ctx);
        expect(getBranchesOf(ctx)).toHaveBeenCalledTimes(1);
        expect(runOf(ctx)).toHaveBeenCalledWith(["push", "origin", `${HASH}:refs/heads/main`]);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });

    it("errors when branch metadata cannot be resolved even after a refresh", async () => {
        mockedUnpushed.mockResolvedValue(true);
        mockedCheckedOut.mockResolvedValue("main");
        const ctx = makeCtx({ currentBranches: [] });
        getBranchesOf(ctx).mockResolvedValue([]);
        await pushAllUpToHere(ctx);
        expect(errorMsg).toHaveBeenCalledTimes(1);
        expect(runOf(ctx)).not.toHaveBeenCalledWith(expect.arrayContaining(["push"]));
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("shows an error when no upstream exists and no remote is configured", async () => {
        mockedUnpushed.mockResolvedValue(true);
        mockedCheckedOut.mockResolvedValue("main");
        mockedTrackedRemote.mockReturnValue(undefined);
        mockedResolveRemote.mockResolvedValue(undefined);
        const ctx = makeCtx({ currentBranches: [makeBranch()] });
        await pushAllUpToHere(ctx);
        expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("intelligit.publishBranch");
        expect(warn).not.toHaveBeenCalledWith("The repo has not been published yet.");
        expect(errorMsg).toHaveBeenCalledWith(
            "No remote is configured for branch 'main'. Publish the branch first, then retry Push All up to Here.",
        );
        expect(runOf(ctx)).not.toHaveBeenCalledWith(expect.arrayContaining(["push"]));
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("aborts when the set-upstream prompt is dismissed", async () => {
        mockedUnpushed.mockResolvedValue(true);
        mockedCheckedOut.mockResolvedValue("main");
        mockedTrackedRemote.mockReturnValue(undefined);
        mockedResolveRemote.mockResolvedValue("origin");
        // Dismiss only the first (set-upstream) prompt so the test pins that exit
        // point; a later push prompt would still resolve undefined by default.
        warn.mockResolvedValueOnce(undefined);
        const ctx = makeCtx({ currentBranches: [makeBranch()] });
        await pushAllUpToHere(ctx);
        expect(runOf(ctx)).not.toHaveBeenCalledWith(expect.arrayContaining(["push"]));
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("sets upstream and pushes with -u when the user opts in", async () => {
        mockedUnpushed.mockResolvedValue(true);
        mockedCheckedOut.mockResolvedValue("feature");
        mockedTrackedRemote.mockReturnValue(undefined);
        mockedResolveRemote.mockResolvedValue("origin");
        warn.mockResolvedValueOnce("Set Upstream and Push").mockResolvedValueOnce("Push");
        const ctx = makeCtx({ currentBranches: [makeBranch({ name: "feature" })] });
        await pushAllUpToHere(ctx);
        expect(runOf(ctx)).toHaveBeenCalledWith([
            "push",
            "-u",
            "origin",
            `${HASH}:refs/heads/feature`,
        ]);
        expect(info).toHaveBeenCalledTimes(1);
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });

    it("aborts when the final push prompt is dismissed", async () => {
        mockedUnpushed.mockResolvedValue(true);
        mockedCheckedOut.mockResolvedValue("main");
        mockedTrackedRemote.mockReturnValue({ remote: "origin", remoteBranch: "main" });
        warn.mockResolvedValue(undefined);
        const ctx = makeCtx({ currentBranches: [makeBranch()] });
        await pushAllUpToHere(ctx);
        expect(runOf(ctx)).not.toHaveBeenCalledWith(expect.arrayContaining(["push"]));
        expect(refreshOf(ctx)).not.toHaveBeenCalled();
    });

    it("reports a push failure and still refreshes", async () => {
        mockedUnpushed.mockResolvedValue(true);
        mockedCheckedOut.mockResolvedValue("main");
        mockedTrackedRemote.mockReturnValue({ remote: "origin", remoteBranch: "main" });
        warn.mockResolvedValue("Push");
        const ctx = makeCtx({ currentBranches: [makeBranch()] });
        runOf(ctx).mockImplementation(async (args: string[]) => {
            if (args[0] === "push") throw new Error("rejected");
            return "";
        });
        await pushAllUpToHere(ctx);
        expect(errorMsg).toHaveBeenCalledTimes(1);
        expect(info).not.toHaveBeenCalled();
        expect(refreshOf(ctx)).toHaveBeenCalledTimes(1);
    });
});
