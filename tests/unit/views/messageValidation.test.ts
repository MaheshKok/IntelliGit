import { describe, expect, it, vi } from "vitest";

// messageValidation reaches gitHelpers, which imports the extension-host API at load time.
vi.mock("vscode", () => ({ l10n: { t: (message: string) => message } }));

import { assertBoolean, readBranchActionRequest } from "../../../src/views/messageValidation";

describe("readBranchActionRequest", () => {
    it("returns the action, branch name and branch kind", () => {
        expect(
            readBranchActionRequest({
                type: "branchAction",
                action: "deleteBranch",
                branchName: "origin/feature",
                isRemote: true,
            }),
        ).toEqual({ action: "deleteBranch", branchName: "origin/feature", isRemote: true });
    });

    it("rejects an unknown action", () => {
        expect(() =>
            readBranchActionRequest({ action: "runShell", branchName: "main", isRemote: false }),
        ).toThrow("Invalid branch action");
    });

    it("requires the branch kind so a local branch named like a remote one cannot be confused", () => {
        expect(() => readBranchActionRequest({ action: "checkout", branchName: "main" })).toThrow(
            "Expected boolean for 'isRemote'",
        );
        expect(() =>
            readBranchActionRequest({ action: "checkout", branchName: "main", isRemote: "false" }),
        ).toThrow("Expected boolean for 'isRemote'");
    });

    it("keeps the current branch the menu showed, which is empty for a detached HEAD", () => {
        const click = { action: "mergeIntoCurrent", branchName: "feature", isRemote: false };
        for (const seenCurrentBranch of ["main", ""]) {
            expect(readBranchActionRequest({ ...click, seenCurrentBranch })).toEqual({
                ...click,
                seenCurrentBranch,
            });
        }
        expect(readBranchActionRequest(click)).not.toHaveProperty("seenCurrentBranch");
        expect(() => readBranchActionRequest({ ...click, seenCurrentBranch: null })).toThrow(
            "Expected string for 'seenCurrentBranch'",
        );
    });
});

describe("assertBoolean", () => {
    it("accepts only real booleans", () => {
        expect(assertBoolean(false, "flag")).toBe(false);
        expect(() => assertBoolean(0, "flag")).toThrow("Expected boolean for 'flag', got number");
    });
});
