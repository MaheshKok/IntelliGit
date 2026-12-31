import { describe, expect, it, vi } from "vitest";

// messageValidation reaches gitHelpers, which imports the extension-host API at load time.
vi.mock("vscode", () => ({ l10n: { t: (message: string) => message } }));

import {
    assertBoolean,
    readBranchActionRequest,
    readCommitLogFilters,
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

describe("readCommitLogFilters", () => {
    const none = { authors: [], me: false, date: null, paths: [] };

    it("accepts the filters, trimming authors and dropping repeats", () => {
        expect(
            readCommitLogFilters({
                authors: [" Jane ", "Jane", "", "bob@example.test"],
                me: true,
                date: { kind: "range", since: 1_000, until: 2_000 },
                paths: ["src/views", "src/views", "README.md"],
            }),
        ).toEqual({
            authors: ["Jane", "bob@example.test"],
            me: true,
            date: { kind: "range", since: 1_000, until: 2_000 },
            paths: ["src/views", "README.md"],
        });
        expect(
            readCommitLogFilters({ ...none, date: { kind: "preset", preset: "last7Days" } }),
        ).toEqual({ ...none, date: { kind: "preset", preset: "last7Days" } });
        expect(readCommitLogFilters({ ...none, date: { kind: "range", until: 5 } })).toEqual({
            ...none,
            date: { kind: "range", until: 5 },
        });
    });

    it.each([
        ["no object", null, "Expected an object for 'filters'"],
        ["authors that are not strings", { ...none, authors: [1] }, "to be strings"],
        ["a multi-line author", { ...none, authors: ["a\nb"] }, "Invalid author filter"],
        ["a very long author", { ...none, authors: ["a".repeat(201)] }, "Invalid author filter"],
        [
            "too many authors",
            { ...none, authors: Array.from({ length: 21 }, (_, i) => `a${i}`) },
            "at most 20 authors",
        ],
        ["a non-boolean me", { ...none, me: "yes" }, "Expected boolean for 'filters.me'"],
        ["an unknown preset", { ...none, date: { kind: "preset", preset: "forever" } }, "preset"],
        ["an unknown date kind", { ...none, date: { kind: "week" } }, "Invalid date filter"],
        ["an open range", { ...none, date: { kind: "range" } }, "needs a start or an end"],
        [
            "a reversed range",
            { ...none, date: { kind: "range", since: 2, until: 1 } },
            "cannot end before it starts",
        ],
        ["a fractional instant", { ...none, date: { kind: "range", since: 1.5 } }, "Invalid date"],
        ["a path outside the repository", { ...none, paths: ["../secret"] }, "escaping repo root"],
        ["an absolute path", { ...none, paths: ["/etc/passwd"] }, "non-relative"],
        ["the repository root", { ...none, paths: ["."] }, "repo root"],
        [
            "too many paths",
            { ...none, paths: Array.from({ length: 51 }, (_, i) => `p${i}`) },
            "at most 50 paths",
        ],
    ])("rejects %s", (_name, filters, message) => {
        expect(() => readCommitLogFilters(filters)).toThrow(message);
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

    it("returns the object the shown tag held, and refuses one that is no object id", () => {
        expect(
            readTagActionRequest({
                action: "pushTag",
                tagName: "v1",
                seenObjectHash: "a".repeat(40),
            }),
        ).toEqual({ action: "pushTag", tagName: "v1", seenObjectHash: "a".repeat(40) });
        // A SHA-256 repository names its objects with 64 characters.
        for (const [sent, kept] of [
            ["b".repeat(64), "b".repeat(64)],
            ["C".repeat(40), "c".repeat(40)],
        ]) {
            expect(
                readTagActionRequest({ action: "pushTag", tagName: "v1", seenObjectHash: sent }),
                `${sent.length} characters name a whole object`,
            ).toEqual({ action: "pushTag", tagName: "v1", seenObjectHash: kept });
        }
        const shortened = ["a".repeat(7), "a".repeat(39), "a".repeat(41), "a".repeat(63)];
        for (const seenObjectHash of ["", "HEAD", "--all", 42, "g".repeat(40), ...shortened]) {
            expect(
                () => readTagActionRequest({ action: "pushTag", tagName: "v1", seenObjectHash }),
                `${String(seenObjectHash)} is no object id`,
            ).toThrow("seenObjectHash");
        }
    });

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
