import { describe, expect, it, vi } from "vitest";

// messageValidation reaches gitHelpers, which imports the extension-host API at load time.
vi.mock("vscode", () => ({ l10n: { t: (message: string) => message } }));

import {
    assertBoolean,
    readBranchActionRequest,
    readTagActionRequest,
    readTagListRequest,
} from "../../../src/views/messageValidation";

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

describe("readTagActionRequest", () => {
    it("returns the action, the tag name and the current branch the menu named", () => {
        expect(
            readTagActionRequest({
                type: "tagAction",
                action: "mergeTagIntoCurrent",
                tagName: "release/v1.0",
                seenCurrentBranch: "main",
                repositoryRoot: "/repo",
            }),
        ).toEqual({
            action: "mergeTagIntoCurrent",
            tagName: "release/v1.0",
            seenCurrentBranch: "main",
        });
        expect(readTagActionRequest({ action: "deleteTag", tagName: "v1" })).toEqual({
            action: "deleteTag",
            tagName: "v1",
        });
    });

    it("rejects an unknown action and a branch action", () => {
        expect(() => readTagActionRequest({ action: "runShell", tagName: "v1" })).toThrow(
            "Invalid tag action",
        );
        expect(() => readTagActionRequest({ action: "deleteBranch", tagName: "v1" })).toThrow(
            "Invalid tag action",
        );
    });

    it.each(["", "-d", "a..b", "v1.lock", "bad name", "x\ny", 42])(
        "rejects the tag name %j before it can reach Git",
        (tagName) => {
            expect(() => readTagActionRequest({ action: "pushTag", tagName })).toThrow();
        },
    );

    it("rejects a current branch that is not a string", () => {
        expect(() =>
            readTagActionRequest({
                action: "mergeTagIntoCurrent",
                tagName: "v1",
                seenCurrentBranch: 1,
            }),
        ).toThrow("seenCurrentBranch");
    });
});

describe("readTagListRequest", () => {
    it("returns the request ID, the filter and the window", () => {
        expect(readTagListRequest({ requestId: 3, filter: "rel", limit: 400 })).toEqual({
            requestId: 3,
            filter: "rel",
            limit: 400,
        });
    });

    it.each([
        [{ requestId: "3", filter: "", limit: 200 }, "requestId"],
        [{ requestId: 3, filter: null, limit: 200 }, "filter"],
        [{ requestId: 3, filter: "x".repeat(256), limit: 200 }, "filter"],
        [{ requestId: 3, filter: "", limit: 0 }, "limit"],
        [{ requestId: 3, filter: "", limit: 10.5 }, "limit"],
        [{ requestId: 3, filter: "", limit: 50_001 }, "limit"],
        [{ requestId: 3, filter: "", limit: Number.POSITIVE_INFINITY }, "limit"],
    ])("rejects %j", (payload, field) => {
        expect(() => readTagListRequest(payload)).toThrow(field);
    });
});
