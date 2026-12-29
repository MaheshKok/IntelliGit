import { describe, expect, it, vi } from "vitest";
import type { Branch } from "../../../src/types";

const mocks = vi.hoisted(() => ({ showErrorMessage: vi.fn() }));

vi.mock("vscode", () => ({
    l10n: {
        t: (message: string, args: Record<string, unknown> = {}) =>
            message.replace(/\{(\w+)\}/g, (_match, key: string) => String(args[key])),
    },
    window: {
        showErrorMessage: mocks.showErrorMessage,
        showWarningMessage: vi.fn(),
        showInformationMessage: vi.fn(),
    },
    commands: { executeCommand: vi.fn() },
}));
vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: async (_label: string, task: () => Promise<void>) => task(),
    showTimedInformationMessage: vi.fn(),
    showTimedWarningMessage: vi.fn(),
}));

import { createBranchCommands } from "../../../src/commands/branchCommands";

const FEATURE: Branch = {
    name: "feature",
    hash: "a".repeat(40),
    isRemote: false,
    isCurrent: false,
    ahead: 0,
    behind: 0,
};

describe("branch tree Checkout and the changelist wait (#642)", () => {
    it("reports a failed check for an unfinished operation as a failed Checkout", async () => {
        const run = vi.fn(async () => "");
        const checkout = createBranchCommands({
            executor: { run, runWithinMutationGate: vi.fn() },
            gitOps: {
                getGitDirectories: async () => {
                    throw new Error("not a git repository");
                },
            },
            changelists: { connect: async () => undefined, get: () => ({}) },
            getCurrentBranchName: () => "main",
            getCurrentBranches: () => [FEATURE],
            createWorktree: vi.fn(),
            openConflictSession: vi.fn(),
            refreshConflictUi: vi.fn(),
            refreshRepository: vi.fn(),
        } as never).find((entry) => entry.id === "intelligit.checkout");

        await expect(
            checkout!.handler({ branch: FEATURE }),
            "the failure escaped the command",
        ).resolves.toBeUndefined();

        expect(mocks.showErrorMessage).toHaveBeenCalledExactlyOnceWith(
            "Checkout failed: not a git repository",
        );
        expect(run, "Git was asked to check out").not.toHaveBeenCalled();
    });
});
