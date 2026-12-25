import { ChangelistStore } from "../../../src/changes/changelistStore";
import { beforeEach, expect, it, vi } from "vitest";
import type { GitOps } from "../../../src/git/operations";
import { RepositoryLockBusyError } from "../../../src/git/repositoryLock";
import { PendingTargetOperationKindError } from "../../../src/git/targetHistoryRecovery";

const mocks = vi.hoisted(() => ({
    error: vi.fn(),
    warning: vi.fn(),
    command: vi.fn(),
    target: vi.fn(),
    close: vi.fn(),
}));
vi.mock("vscode", () => ({
    window: { showWarningMessage: mocks.warning, showErrorMessage: mocks.error },
    commands: { executeCommand: mocks.command },
    l10n: {
        t: (message: string, args?: { message: string }) =>
            message.replace("{message}", args?.message ?? ""),
    },
}));
vi.mock("../../../src/utils/notifications", () => ({
    showTimedInformationMessage: vi.fn(),
}));

import {
    controlTargetHistoryWithConfirmation,
    offerOperationReview,
} from "../../../src/views/targetHistoryControl";

beforeEach(() => vi.clearAllMocks());

async function controlAfter(error: Error) {
    mocks.target.mockRejectedValueOnce(error);
    const refreshed = vi.fn(async () => undefined);
    const consumed = await controlTargetHistoryWithConfirmation({
        gitOps: {
            controlTargetHistory: mocks.target,
            closeTargetOperation: mocks.close,
        } as unknown as GitOps,
        root: "/captured",
        changelists: new ChangelistStore(),
        action: "continue",
        onConflictStateChanged: refreshed,
    });
    expect(consumed, "unknown pending state must never allow the native fallback").toBe(true);
    expect(refreshed).not.toHaveBeenCalled();
    const shown = [...mocks.error.mock.calls, ...mocks.warning.mock.calls];
    expect(shown).toHaveLength(1);
    const [message, options] = shown[0] as [string, { detail: string }?];
    return `${message} ${options?.detail ?? ""}`;
}

it("tells the user to retry when another operation holds the target lease", async () => {
    const message = await controlAfter(new RepositoryLockBusyError());
    expect(message, "a busy lease is transient and must say to retry").toContain(
        "Try again in a moment",
    );
    expect(message, "a busy lease must not send the user to a terminal").not.toContain("terminal");
});

it.each([
    ["shelfRestore", "Unshelve"],
    ["undoCommit", "Undo Commit"],
    ["cherryPick", "Cherry-pick"],
    ["revert", "Revert"],
] as const)("names a known pending %s instead of doubting it exists", async (kind, named) => {
    const operation = { id: "op-1", revision: 1, expectedPhase: "reviewRequired", kind } as const;
    const message = await controlAfter(new PendingTargetOperationKindError(operation));
    expect(mocks.close, "nothing is closed without an answer").not.toHaveBeenCalled();
    expect(message, "a known pending operation must be named").toContain(named);
    expect(message, "a known pending operation is not an unconfirmed one").not.toContain(
        "cannot confirm",
    );
    expect(message, "the terminal would bypass the pending operation's recovery").not.toContain(
        "terminal",
    );
});

it.each([
    ["Review", [["intelligit.completeTargetedHistory", "/captured"]]],
    [undefined, []],
])("leads to the question for the same repository when %s is chosen", async (answer, commands) => {
    mocks.warning.mockResolvedValueOnce(answer);
    await offerOperationReview("needs review", "/captured");
    expect(mocks.warning).toHaveBeenCalledExactlyOnceWith("needs review", "Review");
    expect(mocks.command.mock.calls).toEqual(commands);
});

it("reports a failed refresh after a finished step without claiming Git was not changed", async () => {
    mocks.target.mockResolvedValueOnce({
        status: "handled",
        result: { outcome: "applied", id: "op-1" },
    });
    const consumed = await controlTargetHistoryWithConfirmation({
        gitOps: { controlTargetHistory: mocks.target } as unknown as GitOps,
        root: "/captured",
        changelists: new ChangelistStore(),
        action: "continue",
        onConflictStateChanged: async () => {
            throw new Error("panel refresh failed");
        },
    });
    expect(consumed, "a finished step must never allow the native fallback").toBe(true);
    expect(mocks.error).toHaveBeenCalledOnce();
    const message = mocks.error.mock.calls[0][0] as string;
    expect(message, "a finished step must not be reported as unchanged Git").not.toContain(
        "Git was not changed",
    );
    expect(message, "a refresh failure must not send the user to a terminal").not.toContain(
        "terminal",
    );
    expect(message, "the refresh cause must still be shown").toContain("panel refresh failed");
});

it("names the terminal way out when pending metadata cannot be read", async () => {
    const message = await controlAfter(
        new Error("Conflicting changelist migration metadata requires review."),
    );
    expect(message, "a lasting failure must name a way forward").toContain("terminal");
    expect(message, "the way out must warn that it skips targeted recovery").toContain(
        "skips IntelliGit's targeted recovery",
    );
    expect(message, "the cause must still be shown").toContain(
        "Conflicting changelist migration metadata requires review.",
    );
});
