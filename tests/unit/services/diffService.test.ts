import { unlink } from "node:fs/promises";
import * as path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";
import { interpolateL10n } from "../../helpers/l10nTestHelper";
import { createLinkedWorkspaceFolder } from "../../helpers/linkedWorkspaceFolder";

const mocks = vi.hoisted(() => {
    class HoistedFakeUri {
        readonly path: string;
        readonly scheme: string;
        readonly query: string;

        constructor(
            public readonly fsPath: string,
            scheme = "file",
            path = fsPath,
            query = "",
        ) {
            this.scheme = scheme;
            this.path = path;
            this.query = query;
        }

        toString(): string {
            const encodedPath = this.path.split("/").map(encodeURIComponent).join("/");
            return `${this.scheme}:${encodedPath}${this.query ? `?${this.query}` : ""}`;
        }

        static file(fsPath: string): HoistedFakeUri {
            return new HoistedFakeUri(fsPath, "file");
        }

        with(change: { query?: string }): HoistedFakeUri {
            return new HoistedFakeUri(
                this.fsPath,
                this.scheme,
                this.path,
                change.query ?? this.query,
            );
        }

        static parse(value: string): HoistedFakeUri {
            const separator = value.indexOf(":");
            if (separator === -1) return new HoistedFakeUri(value, "file");
            const scheme = value.slice(0, separator);
            const rest = value.slice(separator + 1);
            const queryStart = rest.indexOf("?");
            const path = queryStart === -1 ? rest : rest.slice(0, queryStart);
            const query = queryStart === -1 ? "" : rest.slice(queryStart + 1);
            return new HoistedFakeUri(path, scheme, path, query);
        }

        static joinPath(base: HoistedFakeUri, ...segments: string[]): HoistedFakeUri {
            return new HoistedFakeUri([base.fsPath, ...segments].join("/"), base.scheme);
        }

        static from(components: { scheme: string; path: string; query?: string }): HoistedFakeUri {
            return new HoistedFakeUri(
                components.path,
                components.scheme,
                components.path,
                components.query ?? "",
            );
        }
    }

    return {
        FakeUri: HoistedFakeUri,
        executeCommand: vi.fn(),
        showErrorMessage: vi.fn(),
        showInformationMessage: vi.fn(),
        showQuickPick: vi.fn(),
        showInputBox: vi.fn(),
        showWarningMessage: vi.fn(),
        registerTextDocumentContentProvider: vi.fn(),
        onDidCloseTextDocument: vi.fn(),
        getCommitParentHashes: vi.fn(),
        pickMainlineParent: vi.fn(),
        buildCommitFilePatch: vi.fn(),
        runWithNotificationProgress: vi.fn(),
        runBinary: vi.fn(),
        openEditableDiff: vi.fn(),
        subscribeToRepositoryWorkingTreeChanges: vi.fn(),
        stat: vi.fn(),
        textDocuments: [] as Array<{ uri: { toString(): string }; isDirty?: boolean }>,
    };
});

vi.mock("vscode", () => ({
    Uri: mocks.FakeUri,
    env: { language: "en" },
    l10n: { t: interpolateL10n },
    commands: {
        executeCommand: mocks.executeCommand,
    },
    window: {
        activeTextEditor: undefined,
        showErrorMessage: mocks.showErrorMessage,
        showInformationMessage: mocks.showInformationMessage,
        showQuickPick: mocks.showQuickPick,
        showInputBox: mocks.showInputBox,
        showWarningMessage: mocks.showWarningMessage,
    },
    workspace: {
        registerTextDocumentContentProvider: mocks.registerTextDocumentContentProvider,
        onDidCloseTextDocument: mocks.onDidCloseTextDocument,
        fs: { stat: mocks.stat },
        textDocuments: mocks.textDocuments,
    },
}));

vi.mock("../../../src/services/gitHelpers", async () => {
    const actual = await vi.importActual<typeof import("../../../src/services/gitHelpers")>(
        "../../../src/services/gitHelpers",
    );
    return {
        ...actual,
        isValidGitHash: (value: string) => /^[0-9a-f]{7,40}$/i.test(value),
        getCommitParentHashes: mocks.getCommitParentHashes,
        pickMainlineParent: mocks.pickMainlineParent,
        buildCommitFilePatch: mocks.buildCommitFilePatch,
    };
});

vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: mocks.runWithNotificationProgress,
    showTimedInformationMessage: mocks.showInformationMessage,
    showTimedWarningMessage: mocks.showWarningMessage,
}));

// openCommitFileDiff and the openDiffAgainstGitRef-based comparisons now call openUnifiedDiff
// from within diffService.ts itself, so vi.mock cannot intercept that same-module reference --
// the real funnel runs. These two mocks force every ref side it probes to report over budget
// (see beforeEach), which sends the funnel straight to its native fallback for every existing
// test here, keeping their direct vscode.diff/getFileContentAtRef assertions valid unchanged.
// A handful of new tests assert on mocks.runBinary itself to prove the funnel -- not the old
// direct path -- is what attempted the load, with the exact ref the SideSpec should carry.
vi.mock("../../../src/git/executor", () => ({
    GitExecutor: class {
        constructor(_repoRoot?: string) {}
        async runBinary(args: string[], options?: unknown) {
            return mocks.runBinary(args, options);
        }
    },
}));

vi.mock("../../../src/services/repositoryChangeEvents", () => ({
    subscribeToRepositoryWorkingTreeChanges: mocks.subscribeToRepositoryWorkingTreeChanges,
    publishRepositoryWorkingTreeChange: vi.fn(),
}));
vi.mock("../../../src/diff/editableDiffOpener", () => ({
    openEditableDiff: mocks.openEditableDiff,
}));

import {
    applySelectedCommitFileChange,
    compareCommitInfoFileWithLocal,
    compareEditorFileWithBranch,
    compareEditorFileWithRevision,
    createReadonlyDiffUri,
    openCommitFileDiff,
    openRevisionPairFileDiff,
    openRevisionRangeFileDiff,
    openRevisionWorkingTreeFileDiff,
    registerReadonlyDiffContentProvider,
    showEditorFileDiff,
} from "../../../src/services/diffService";
import type { GitExecutor } from "../../../src/git/executor";
import type { GitOps } from "../../../src/git/operations";
import { EMPTY_TREE_HASH } from "../../../src/utils/constants";

function makeGitOps(): GitOps {
    return {
        getFileContentAtRef: vi.fn(async (filePath: string, ref: string) => `${ref}:${filePath}`),
        getBranches: vi.fn(async () => [
            {
                name: "main",
                hash: "aaa1111",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
            {
                name: "feature",
                hash: "bbb2222",
                isRemote: false,
                isCurrent: false,
                ahead: 0,
                behind: 0,
            },
        ]),
        getTags: vi.fn(async () => [{ name: "feature", hash: "ccc3333" }]),
        getFileHistoryEntries: vi.fn(async () => []),
    } as unknown as GitOps;
}

function makeExecutor(): GitExecutor {
    return {
        run: vi.fn(async () => ""),
    } as unknown as GitExecutor;
}

describe("diffService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.executeCommand.mockResolvedValue(undefined);
        mocks.showErrorMessage.mockResolvedValue(undefined);
        mocks.showInformationMessage.mockResolvedValue(undefined);
        mocks.showQuickPick.mockResolvedValue(undefined);
        mocks.showInputBox.mockResolvedValue(undefined);
        mocks.showWarningMessage.mockResolvedValue(undefined);
        mocks.registerTextDocumentContentProvider.mockReturnValue({ dispose: vi.fn() });
        mocks.onDidCloseTextDocument.mockReturnValue({ dispose: vi.fn() });
        mocks.getCommitParentHashes.mockResolvedValue([]);
        mocks.pickMainlineParent.mockResolvedValue({ kind: "notMerge" });
        mocks.buildCommitFilePatch.mockResolvedValue("diff --git a/src/a.ts b/src/a.ts\n");
        mocks.runWithNotificationProgress.mockImplementation(
            async (_message: string, task: () => Promise<void>) => task(),
        );
        mocks.openEditableDiff.mockImplementation(
            async (_request: unknown, nativeDelegate: never) =>
                (nativeDelegate as (token: { isCancellationRequested: boolean }) => Promise<void>)({
                    isCancellationRequested: false,
                }),
        );
        // Every ref side the funnel probes reports over budget, so openUnifiedDiff always
        // declines to the native delegate -- see the vi.mock comment above for why.
        mocks.runBinary.mockImplementation(async (args: string[]) => {
            if (args[0] === "cat-file" && args[1] === "-s") {
                return { stdout: Buffer.from("999999999"), truncated: false };
            }
            return { stdout: Buffer.alloc(0), truncated: false };
        });
        mocks.subscribeToRepositoryWorkingTreeChanges.mockReturnValue({
            dispose: vi.fn(),
            rebind: vi.fn(),
        });
    });

    it("registers and disposes the readonly diff content provider", () => {
        const context = { subscriptions: [] as Array<{ dispose(): void }> };
        const registration = { dispose: vi.fn() };
        const closeListener = { dispose: vi.fn() };
        mocks.registerTextDocumentContentProvider.mockReturnValueOnce(registration);
        mocks.onDidCloseTextDocument.mockReturnValueOnce(closeListener);

        const disposable = registerReadonlyDiffContentProvider(context as never);
        disposable.dispose();

        expect(mocks.registerTextDocumentContentProvider).toHaveBeenCalledWith(
            "intelligit-diff",
            expect.objectContaining({ provideTextDocumentContent: expect.any(Function) }),
        );
        expect(registration.dispose).toHaveBeenCalled();
        expect(closeListener.dispose).toHaveBeenCalled();
        expect(context.subscriptions).toContain(disposable);
    });

    it("creates unique encoded virtual documents with JSON label queries and retained content", () => {
        const context = { subscriptions: [] as Array<{ dispose(): void }> };
        registerReadonlyDiffContentProvider(context as never);
        const provider = mocks.registerTextDocumentContentProvider.mock.calls[0][1] as {
            provideTextDocumentContent: (uri: { toString(): string }) => string;
        };

        const stashed = createReadonlyDiffUri(
            "src/nested dir/a#b?.ts",
            "stashed contents",
            "Stashed: stash@{2}",
        );
        const local = createReadonlyDiffUri(
            "src/nested dir/a#b?.ts",
            "local contents",
            "Local File",
        );

        expect(stashed.scheme).toBe("intelligit-diff");
        expect(stashed.path).toBe("/src/nested dir/a#b?.ts");
        expect(stashed.toString()).toContain("/src/nested%20dir/a%23b%3F.ts");
        expect(stashed.toString()).not.toContain("%2520");
        expect(JSON.parse(stashed.query)).toEqual({
            id: expect.any(String),
            ref: "Stashed: stash@{2}",
        });
        expect(JSON.parse(local.query)).toEqual({ id: expect.any(String), ref: "Local File" });
        expect(stashed.toString()).not.toBe(local.toString());
        expect(provider.provideTextDocumentContent(stashed)).toBe("stashed contents");
        expect(provider.provideTextDocumentContent(local)).toBe("local contents");
    });

    it("opens a root-commit file diff against the empty tree", async () => {
        const gitOps = makeGitOps();
        const executor = makeExecutor();
        const commitHash = "abcdef1234567890";

        await openCommitFileDiff(commitHash, "src/a.ts", "/repo", gitOps, executor);

        expect(mocks.getCommitParentHashes).toHaveBeenCalledWith(commitHash, executor);
        expect(gitOps.getFileContentAtRef).toHaveBeenNthCalledWith(1, "src/a.ts", EMPTY_TREE_HASH);
        expect(gitOps.getFileContentAtRef).toHaveBeenNthCalledWith(2, "src/a.ts", commitHash);
        expect(mocks.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            expect.any(mocks.FakeUri),
            expect.any(mocks.FakeUri),
            expect.stringContaining("src/a.ts"),
        );
        const [leftUri, rightUri] = mocks.executeCommand.mock.calls[0].slice(1, 3) as [
            { query: string },
            { query: string },
        ];
        expect(JSON.parse(leftUri.query).ref).toBe(EMPTY_TREE_HASH.slice(0, 8));
        expect(JSON.parse(rightUri.query).ref).toBe(commitHash.slice(0, 8));
        expect(mocks.openEditableDiff).not.toHaveBeenCalled();
    });

    it("uses the selected mainline parent for merge commit file diffs", async () => {
        const gitOps = makeGitOps();
        const executor = makeExecutor();
        const commitHash = "abcdef1234567890";
        mocks.getCommitParentHashes.mockResolvedValueOnce(["11111111", "22222222"]);
        mocks.pickMainlineParent.mockResolvedValueOnce({ kind: "selected", parentNumber: 2 });

        await openCommitFileDiff(commitHash, "src/a.ts", "/repo", gitOps, executor);

        expect(mocks.pickMainlineParent).toHaveBeenCalledWith(
            commitHash,
            "Open Commit File Diff",
            executor,
            ["11111111", "22222222"],
        );
        expect(gitOps.getFileContentAtRef).toHaveBeenNthCalledWith(
            1,
            "src/a.ts",
            `${commitHash}^2`,
        );
        expect(gitOps.getFileContentAtRef).toHaveBeenNthCalledWith(2, "src/a.ts", commitHash);
    });

    it("opens a merge commit file diff against the parent the list compares with, without asking", async () => {
        const gitOps = makeGitOps();
        const executor = makeExecutor();
        const commitHash = "abcdef1234567890";
        mocks.getCommitParentHashes.mockResolvedValueOnce(["11111111", "22222222"]);

        await openCommitFileDiff(commitHash, "src/a.ts", "/repo", gitOps, executor, {
            parentNumber: 2,
        });

        expect(mocks.pickMainlineParent).not.toHaveBeenCalled();
        expect(gitOps.getFileContentAtRef).toHaveBeenNthCalledWith(
            1,
            "src/a.ts",
            `${commitHash}^2`,
        );
        expect(mocks.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            expect.any(mocks.FakeUri),
            expect.any(mocks.FakeUri),
            "src/a.ts (22222222 ↔ abcdef12)",
        );
    });

    it("refuses a merge parent the commit does not have", async () => {
        mocks.getCommitParentHashes.mockResolvedValueOnce(["11111111", "22222222"]);
        await expect(
            openCommitFileDiff(
                "abcdef1234567890",
                "src/a.ts",
                "/repo",
                makeGitOps(),
                makeExecutor(),
                {
                    parentNumber: 3,
                },
            ),
        ).rejects.toThrow("has no parent 3");
        expect(mocks.executeCommand).not.toHaveBeenCalled();
    });

    it("opens a comparison's file diff between its two revisions, a rename from its old path", async () => {
        const gitOps = makeGitOps();
        const executor = makeExecutor();
        const from = "1".repeat(64);
        const to = "2".repeat(64);

        await openCommitFileDiff(to, "src/new.ts", "/repo", gitOps, executor, {
            fromHash: from,
            oldPath: "src/old.ts",
        });

        expect(mocks.getCommitParentHashes).not.toHaveBeenCalled();
        // The viewer's left side reads the rename's source path at the left revision.
        expect(mocks.runBinary).toHaveBeenCalledWith(["cat-file", "-s", `${from}:src/old.ts`], {
            maxOutputBytes: 64,
            env: { LC_ALL: "C" },
        });
        // The rename's source is a name Git listed, read as one.
        expect(gitOps.getFileContentAtRef).toHaveBeenNthCalledWith(1, "src/old.ts", from, {
            listedName: true,
        });
        expect(gitOps.getFileContentAtRef).toHaveBeenNthCalledWith(2, "src/new.ts", to);
        expect(mocks.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            expect.any(mocks.FakeUri),
            expect.any(mocks.FakeUri),
            "src/new.ts (11111111 ↔ 22222222)",
        );
    });

    it("opens a rename whose source name holds a line break, as Git listed it", async () => {
        const gitOps = makeGitOps();
        const from = "1".repeat(64);
        const to = "2".repeat(64);

        await openCommitFileDiff(to, "new.txt", "/repo", gitOps, makeExecutor(), {
            fromHash: from,
            oldPath: "old\nname.txt",
        });

        expect(gitOps.getFileContentAtRef).toHaveBeenNthCalledWith(1, "old\nname.txt", from, {
            listedName: true,
        });
        expect(mocks.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            expect.any(mocks.FakeUri),
            expect.any(mocks.FakeUri),
            "new.txt (11111111 ↔ 22222222)",
        );
    });

    it("refuses a comparison's left revision Git could read as an option", async () => {
        await expect(
            openCommitFileDiff(
                "abcdef1234567890",
                "src/a.ts",
                "/repo",
                makeGitOps(),
                makeExecutor(),
                {
                    fromHash: "--output=/tmp/x",
                },
            ),
        ).rejects.toThrow("Invalid commit hash");
        expect(mocks.executeCommand).not.toHaveBeenCalled();
    });

    it("routes openCommitFileDiff through the unified diff funnel using ref sides for parent and commit", async () => {
        const gitOps = makeGitOps();
        const executor = makeExecutor();
        const commitHash = "abcdef1234567890";

        await openCommitFileDiff(commitHash, "src/a.ts", "/repo", gitOps, executor);

        // Proves the funnel -- not the pre-refactor direct getFileContentAtRef path -- is what
        // attempted the load, and that it carried the correct parent ref as its left SideSpec.
        expect(mocks.runBinary).toHaveBeenCalledWith(
            ["cat-file", "-s", `${EMPTY_TREE_HASH}:src/a.ts`],
            { maxOutputBytes: 64, env: { LC_ALL: "C" } },
        );
        // The forced over-budget size still lands on the same vscode.diff fallback the
        // "opens a root-commit file diff" test above already verifies in full.
        expect(mocks.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            expect.any(mocks.FakeUri),
            expect.any(mocks.FakeUri),
            expect.stringContaining("src/a.ts"),
        );
    });

    it("compares an editor file with a selected branch", async () => {
        const gitOps = makeGitOps();
        mocks.showQuickPick.mockImplementationOnce(async (items: Array<{ refName: string }>) =>
            items.find((item) => item.refName === "refs/heads/feature"),
        );

        await compareEditorFileWithBranch(mocks.FakeUri.file("/repo/src/a.ts"), "/repo", gitOps);

        expect(gitOps.getBranches).toHaveBeenCalled();
        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("src/a.ts", "refs/heads/feature", {
            listedName: true,
        });
        expect(mocks.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            expect.any(mocks.FakeUri),
            expect.any(mocks.FakeUri),
            "src/a.ts (branch: feature) <-> Working Tree",
        );
        const [leftUri] = mocks.executeCommand.mock.calls[0].slice(1, 2) as [{ query: string }];
        expect(JSON.parse(leftUri.query).ref).toBe("refs/heads/feature");
    });

    it("uses the exact tag ref when a branch and tag have the same name", async () => {
        const gitOps = makeGitOps();
        mocks.showQuickPick.mockImplementationOnce(
            async (items: Array<{ refName: string; description: string }>) => {
                expect(items).toEqual(
                    expect.arrayContaining([
                        expect.objectContaining({
                            refName: "refs/heads/feature",
                            description: "local branch",
                        }),
                        expect.objectContaining({
                            refName: "refs/tags/feature",
                            description: "tag",
                        }),
                    ]),
                );
                return items.find((item) => item.refName === "refs/tags/feature");
            },
        );

        await compareEditorFileWithBranch(mocks.FakeUri.file("/repo/src/a.ts"), "/repo", gitOps);

        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("src/a.ts", "refs/tags/feature", {
            listedName: true,
        });
        expect(mocks.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            expect.any(mocks.FakeUri),
            expect.any(mocks.FakeUri),
            "src/a.ts (tag: feature) <-> Working Tree",
        );
    });

    it("opens one branch ↔ working-tree file with the branch side read at the rename source", async () => {
        const gitOps = makeGitOps();
        const oid = "a".repeat(40);
        mocks.openEditableDiff.mockResolvedValueOnce(undefined);

        await openRevisionWorkingTreeFileDiff(
            {
                repoRoot: "/repo",
                oid,
                revisionLabel: "feature",
                path: "src/new.ts",
                oldPath: "lib/old.ts",
                swapped: false,
            },
            gitOps,
        );

        expect(mocks.openEditableDiff).toHaveBeenCalledWith(
            expect.objectContaining({
                repoRoot: "/repo",
                path: "src/new.ts",
                left: { kind: "ref", ref: oid, path: "lib/old.ts" },
                right: { kind: "worktree" },
                title: "src/new.ts (feature ↔ Working Tree)",
                fileUri: expect.objectContaining({ fsPath: "/repo/src/new.ts" }),
            }),
            expect.any(Function),
            expect.any(Function),
        );
    });

    it("puts the working tree first when swapped, and an empty side for a deleted file", async () => {
        const gitOps = makeGitOps();
        // A SHA-256 repository's full commit ID.
        const oid = "b".repeat(64);
        mocks.stat.mockRejectedValueOnce(
            Object.assign(new Error("missing"), { code: "FileNotFound" }),
        );

        await openRevisionWorkingTreeFileDiff(
            { repoRoot: "/repo", oid, revisionLabel: "feature", path: "gone.ts", swapped: true },
            gitOps,
        );

        expect(mocks.openEditableDiff).toHaveBeenCalledWith(
            expect.objectContaining({
                left: { kind: "worktree" },
                right: { kind: "ref", ref: oid },
                title: "gone.ts (Working Tree ↔ feature)",
            }),
            expect.any(Function),
            expect.any(Function),
        );
        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("gone.ts", oid, {
            listedName: true,
        });
        const [, left, right, title] = mocks.executeCommand.mock.calls.find(
            ([command]) => command === "vscode.diff",
        )!;
        expect(left.scheme).toBe(right.scheme);
        expect(left.path).toBe("/gone.ts");
        expect(title).toBe("gone.ts (Working Tree ↔ feature)");
    });

    it("keeps an open buffer of a file deleted on disk on the working-tree side", async () => {
        const gitOps = makeGitOps();
        const oid = "d".repeat(40);
        const fileUri = mocks.FakeUri.joinPath(mocks.FakeUri.file("/repo"), "open.ts");
        mocks.textDocuments.push({ uri: fileUri });
        try {
            await openRevisionWorkingTreeFileDiff(
                {
                    repoRoot: "/repo",
                    oid,
                    revisionLabel: "feature",
                    path: "open.ts",
                    swapped: false,
                },
                gitOps,
            );
        } finally {
            mocks.textDocuments.length = 0;
        }

        const [, , right] = mocks.executeCommand.mock.calls.find(
            ([command]) => command === "vscode.diff",
        )!;
        expect(right.toString()).toBe(fileUri.toString());
        expect(mocks.stat).not.toHaveBeenCalled();
    });

    // Repository discovery reports the realpath, while VS Code names a document by the path it
    // was opened through, so the buffer of a deleted file can sit under a linked folder's path.
    it("keeps an open buffer reached through a linked folder of a file deleted on disk", async () => {
        const folder = await createLinkedWorkspaceFolder({ "open.ts": "saved\n" });
        const linked = mocks.FakeUri.file(path.join(folder.linkRoot, "open.ts"));
        try {
            await unlink(path.join(folder.realRoot, "open.ts"));
            mocks.stat.mockRejectedValueOnce(
                Object.assign(new Error("missing"), { code: "FileNotFound" }),
            );
            mocks.textDocuments.push({ uri: linked });
            await openRevisionWorkingTreeFileDiff(
                {
                    repoRoot: folder.realRoot,
                    oid: "d".repeat(40),
                    revisionLabel: "feature",
                    path: "open.ts",
                    swapped: false,
                },
                makeGitOps(),
            );
        } finally {
            mocks.textDocuments.length = 0;
            await folder.dispose();
        }

        const [, , right] = mocks.executeCommand.mock.calls.find(
            ([command]) => command === "vscode.diff",
        )!;
        expect(
            right.scheme,
            "the buffer opened through the link was missed, so the deleted file's working tree showed as empty",
        ).toBe("file");
        // Both editors edit the document they open; the real path would be a second one.
        expect(
            right.toString(),
            "the native diff opened the real path, a second document beside the user's",
        ).toBe(linked.toString());
        expect(
            String(mocks.openEditableDiff.mock.calls[0]?.[0]?.fileUri),
            "the editable diff opened the real path, a second document beside the user's",
        ).toBe(linked.toString());
    });

    // One file can be open twice, under two links. The second link is never the opened-folder
    // spelling, so only open-document selection can reach the document holding unsaved typing.
    it("opens the linked document holding unsaved typing when the file is open twice", async () => {
        const folder = await createLinkedWorkspaceFolder({ "open.ts": "saved\n" });
        const typed = mocks.FakeUri.file(path.join(folder.secondLinkRoot, "open.ts"));
        try {
            await unlink(path.join(folder.realRoot, "open.ts"));
            mocks.stat.mockRejectedValueOnce(
                Object.assign(new Error("missing"), { code: "FileNotFound" }),
            );
            mocks.textDocuments.push(
                { uri: mocks.FakeUri.file(path.join(folder.linkRoot, "open.ts")), isDirty: false },
                { uri: typed, isDirty: true },
            );
            await openRevisionWorkingTreeFileDiff(
                {
                    repoRoot: folder.realRoot,
                    oid: "d".repeat(40),
                    revisionLabel: "feature",
                    path: "open.ts",
                    swapped: false,
                },
                makeGitOps(),
            );
        } finally {
            mocks.textDocuments.length = 0;
            await folder.dispose();
        }

        const [, , right] = mocks.executeCommand.mock.calls.find(
            ([command]) => command === "vscode.diff",
        )!;
        expect(
            right.toString(),
            "the native diff opened the clean document, not the one holding unsaved typing",
        ).toBe(typed.toString());
        expect(
            String(mocks.openEditableDiff.mock.calls[0]?.[0]?.fileUri),
            "the editable diff opened the clean document, not the one holding unsaved typing",
        ).toBe(typed.toString());
    });

    it("refuses a branch ↔ working-tree file outside the repository or at a short revision", async () => {
        await expect(
            openRevisionWorkingTreeFileDiff(
                {
                    repoRoot: "/repo",
                    oid: "c".repeat(40),
                    revisionLabel: "feature",
                    path: "../escape.ts",
                    swapped: false,
                },
                makeGitOps(),
            ),
        ).rejects.toThrow(/escaping/);
        await expect(
            openRevisionWorkingTreeFileDiff(
                {
                    repoRoot: "/repo",
                    oid: "c".repeat(12),
                    revisionLabel: "feature",
                    path: "a.ts",
                    swapped: false,
                },
                makeGitOps(),
            ),
        ).rejects.toThrow(/Invalid revision/);
        expect(mocks.openEditableDiff).not.toHaveBeenCalled();
    });

    it("opens an editable branch diff with the real file URI on the working-tree side", async () => {
        const gitOps = makeGitOps();
        mocks.showQuickPick.mockImplementationOnce(async (items: Array<{ refName: string }>) =>
            items.find((item) => item.refName === "refs/heads/feature"),
        );

        await compareEditorFileWithBranch(mocks.FakeUri.file("/repo/src/a.ts"), "/repo", gitOps);

        expect(mocks.openEditableDiff).toHaveBeenCalledWith(
            expect.objectContaining({
                left: { kind: "ref", ref: "refs/heads/feature" },
                right: { kind: "worktree" },
                fileUri: expect.any(mocks.FakeUri),
            }),
            expect.any(Function),
            expect.any(Function),
        );
    });

    it("compares an editor file with a manually entered revision", async () => {
        const gitOps = makeGitOps();
        mocks.showQuickPick.mockImplementationOnce(
            async (items: Array<{ refName: string }>) => items[items.length - 1],
        );
        mocks.showInputBox.mockResolvedValueOnce("HEAD~1");

        await compareEditorFileWithRevision(mocks.FakeUri.file("/repo/src/a.ts"), "/repo", gitOps);

        expect(gitOps.getFileHistoryEntries).toHaveBeenCalledWith("src/a.ts", 20);
        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("src/a.ts", "HEAD~1", {
            listedName: true,
        });
        expect(mocks.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            expect.any(mocks.FakeUri),
            expect.any(mocks.FakeUri),
            "src/a.ts (revision: HEAD~1) <-> Working Tree",
        );
    });

    it("opens an editable revision diff with the real file URI on the working-tree side", async () => {
        const gitOps = makeGitOps();
        mocks.showQuickPick.mockImplementationOnce(
            async (items: Array<{ refName: string }>) => items[items.length - 1],
        );
        mocks.showInputBox.mockResolvedValueOnce("HEAD~1");

        await compareEditorFileWithRevision(mocks.FakeUri.file("/repo/src/a.ts"), "/repo", gitOps);

        expect(mocks.openEditableDiff).toHaveBeenCalledWith(
            expect.objectContaining({
                left: { kind: "ref", ref: "HEAD~1" },
                right: { kind: "worktree" },
                fileUri: expect.any(mocks.FakeUri),
            }),
            expect.any(Function),
            expect.any(Function),
        );
    });

    it("opens HEAD against the original working document without a picker", async () => {
        const gitOps = makeGitOps();
        const clicked = mocks.FakeUri.file("/linked/repo/src/a.ts");

        await showEditorFileDiff(clicked, "/private/repo", gitOps, "src/a.ts");

        expect(mocks.showQuickPick).not.toHaveBeenCalled();
        expect(mocks.openEditableDiff).toHaveBeenCalledWith(
            expect.objectContaining({
                repoRoot: "/private/repo",
                path: "src/a.ts",
                left: { kind: "ref", ref: "HEAD" },
                right: { kind: "worktree" },
                fileUri: clicked,
            }),
            expect.any(Function),
            expect.any(Function),
        );
    });

    it("keeps a linked clicked URI as the worktree side while using its canonical Git path", async () => {
        const gitOps = makeGitOps();
        const clicked = mocks.FakeUri.file("/linked/repo/src/a.ts");
        mocks.showQuickPick.mockImplementationOnce(
            async (items: Array<{ refName: string }>) => items[items.length - 1],
        );
        mocks.showInputBox.mockResolvedValueOnce("HEAD~1");

        await compareEditorFileWithRevision(clicked, "/private/repo", gitOps, "src/a.ts");

        expect(mocks.openEditableDiff).toHaveBeenCalledWith(
            expect.objectContaining({
                repoRoot: "/private/repo",
                path: "src/a.ts",
                fileUri: clicked,
            }),
            expect.any(Function),
            expect.any(Function),
        );
    });

    it("compares a commit-info file against the local working tree", async () => {
        const gitOps = makeGitOps();

        await compareCommitInfoFileWithLocal(
            { filePath: "src/a.ts", commitHash: "abcdef1234567890" },
            "/repo",
            gitOps,
        );

        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("src/a.ts", "abcdef1234567890", {
            listedName: true,
        });
        expect(mocks.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            expect.any(mocks.FakeUri),
            expect.any(mocks.FakeUri),
            "src/a.ts (revision: abcdef1234567890) <-> Working Tree",
        );
    });

    it("opens an editable commit-info diff with the real file URI on the working-tree side", async () => {
        const gitOps = makeGitOps();

        await compareCommitInfoFileWithLocal(
            { filePath: "src/a.ts", commitHash: "abcdef1234567890" },
            "/repo",
            gitOps,
        );

        expect(mocks.openEditableDiff).toHaveBeenCalledWith(
            expect.objectContaining({
                left: { kind: "ref", ref: "abcdef1234567890" },
                right: { kind: "worktree" },
                fileUri: expect.any(mocks.FakeUri),
            }),
            expect.any(Function),
            expect.any(Function),
        );
    });

    // The commit-info view names the file by the repository's real path. Opened that way under a
    // workspace folder that is a link, VS Code would hold a second document for the file.
    it("opens a commit-info file nobody has open through the workspace folder the user opened", async () => {
        const folder = await createLinkedWorkspaceFolder({ "src/a.ts": "saved\n" });
        const opened = mocks.FakeUri.file(path.join(folder.linkRoot, "src", "a.ts")).toString();
        try {
            await compareCommitInfoFileWithLocal(
                { filePath: "src/a.ts", commitHash: "abcdef1234567890" },
                folder.realRoot,
                makeGitOps(),
            );
        } finally {
            await folder.dispose();
        }

        expect(
            String(mocks.openEditableDiff.mock.calls[0]?.[0]?.fileUri),
            "the editable diff opened the real path, not the folder the user opened",
        ).toBe(opened);
        const [, , right] = mocks.executeCommand.mock.calls.find(
            ([command]) => command === "vscode.diff",
        )!;
        expect(
            right.toString(),
            "the native diff opened the real path, not the folder the user opened",
        ).toBe(opened);
    });

    // The second link is never the opened-folder spelling, so only open-document selection can
    // reach the document holding unsaved typing.
    it("opens a commit-info file on the linked document holding unsaved typing", async () => {
        const folder = await createLinkedWorkspaceFolder({ "src/a.ts": "saved\n" });
        const typed = mocks.FakeUri.file(path.join(folder.secondLinkRoot, "src", "a.ts"));
        try {
            mocks.textDocuments.push(
                {
                    uri: mocks.FakeUri.file(path.join(folder.linkRoot, "src", "a.ts")),
                    isDirty: false,
                },
                { uri: typed, isDirty: true },
            );
            await compareCommitInfoFileWithLocal(
                { filePath: "src/a.ts", commitHash: "abcdef1234567890" },
                folder.realRoot,
                makeGitOps(),
            );
        } finally {
            mocks.textDocuments.length = 0;
            await folder.dispose();
        }

        expect(
            String(mocks.openEditableDiff.mock.calls[0]?.[0]?.fileUri),
            "the commit-info editable diff opened the clean document, not the one holding unsaved typing",
        ).toBe(typed.toString());
        const [, , right] = mocks.executeCommand.mock.calls.find(
            ([command]) => command === "vscode.diff",
        )!;
        expect(
            right.toString(),
            "the commit-info native diff opened the clean document, not the one holding unsaved typing",
        ).toBe(typed.toString());
    });

    it.each([
        ["still on disk", "exists on disk, but not in"],
        ["deleted from disk too", "does not exist in"],
    ])(
        "shows a revision that lacks a file %s as an empty side instead of failing",
        async (_where, wording) => {
            const context = { subscriptions: [] as Array<{ dispose(): void }> };
            registerReadonlyDiffContentProvider(context as never);
            const provider = mocks.registerTextDocumentContentProvider.mock.calls[0][1] as {
                provideTextDocumentContent: (uri: { toString(): string }) => string;
            };
            const gitOps = makeGitOps();
            (gitOps.getFileContentAtRef as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
                new Error(
                    `git show abcdef1234567890:src/a.ts exited with 128: fatal: path 'src/a.ts' ${wording} 'abcdef1234567890'`,
                ),
            );

            await compareCommitInfoFileWithLocal(
                { filePath: "src/a.ts", commitHash: "abcdef1234567890" },
                "/repo",
                gitOps,
            );

            expect(mocks.showErrorMessage).not.toHaveBeenCalled();
            expect(mocks.executeCommand).toHaveBeenCalledWith(
                "vscode.diff",
                expect.any(mocks.FakeUri),
                expect.any(mocks.FakeUri),
                "src/a.ts (revision: abcdef1234567890) <-> Working Tree",
            );
            const leftUri = mocks.executeCommand.mock.calls[0][1] as { query: string };
            expect(JSON.parse(leftUri.query).ref).toBe("abcdef1234567890");
            expect(provider.provideTextDocumentContent(leftUri)).toBe("");
        },
    );

    it("reads a new file's exact name, edge space included, and shows HEAD's side empty", async () => {
        const context = { subscriptions: [] as Array<{ dispose(): void }> };
        registerReadonlyDiffContentProvider(context as never);
        const provider = mocks.registerTextDocumentContentProvider.mock.calls[0][1] as {
            provideTextDocumentContent: (uri: { toString(): string }) => string;
        };
        const gitOps = makeGitOps();
        (gitOps.getFileContentAtRef as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
            new Error(
                "git show HEAD: added.txt exited with 128: fatal: path ' added.txt' exists on disk, but not in 'HEAD'",
            ),
        );

        await showEditorFileDiff(mocks.FakeUri.file("/repo/ added.txt"), "/repo", gitOps);

        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith(" added.txt", "HEAD", {
            listedName: true,
        });
        expect(mocks.showErrorMessage).not.toHaveBeenCalled();
        const leftUri = mocks.executeCommand.mock.calls[0][1] as { query: string };
        expect(JSON.parse(leftUri.query).ref).toBe("HEAD");
        expect(provider.provideTextDocumentContent(leftUri)).toBe("");
    });

    it.each([
        ["an ordinary file", "src/a.ts"],
        // The rejection quotes the command, so this name carries Git's missing-path wording.
        ["a file named like Git's missing-path message", "does not exist in.txt"],
    ])("still reports a revision it cannot read for %s", async (_what, filePath) => {
        const gitOps = makeGitOps();
        const message = `git show nope:${filePath} exited with 128: fatal: invalid object name 'nope'.`;
        (gitOps.getFileContentAtRef as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
            new Error(message),
        );
        mocks.showQuickPick.mockImplementationOnce(
            async (items: Array<{ refName: string }>) => items[items.length - 1],
        );
        mocks.showInputBox.mockResolvedValueOnce("nope");

        await compareEditorFileWithRevision(
            mocks.FakeUri.file(`/repo/${filePath}`),
            "/repo",
            gitOps,
        );

        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith(filePath, "nope", {
            listedName: true,
        });
        expect(mocks.executeCommand).not.toHaveBeenCalled();
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            `Compare with revision failed: ${message}`,
        );
    });

    it("applies and reverts selected commit-file patches through git apply", async () => {
        const executor = makeExecutor();
        const refreshConflictUi = vi.fn(async () => undefined);
        mocks.showWarningMessage
            .mockResolvedValueOnce("Apply Change")
            .mockResolvedValueOnce("Revert Change");

        await applySelectedCommitFileChange(
            { filePath: "src/a.ts", commitHash: "abcdef1234567890", commitShortHash: "abcdef12" },
            "cherry-pick",
            executor,
            refreshConflictUi,
        );
        await applySelectedCommitFileChange(
            { filePath: "src/a.ts", commitHash: "abcdef1234567890", commitShortHash: "abcdef12" },
            "revert",
            executor,
            refreshConflictUi,
        );

        expect(mocks.buildCommitFilePatch).toHaveBeenCalledWith(
            "abcdef1234567890",
            "src/a.ts",
            "Cherry-pick Selected Change",
            executor,
            undefined,
        );
        expect(executor.run).toHaveBeenNthCalledWith(
            1,
            expect.arrayContaining(["apply", "--index", "--3way", "--whitespace=nowarn"]),
        );
        expect(executor.run).toHaveBeenNthCalledWith(
            2,
            expect.arrayContaining(["apply", "--index", "--3way", "--whitespace=nowarn", "-R"]),
        );
        expect(refreshConflictUi).toHaveBeenCalledTimes(2);
        expect(mocks.showInformationMessage).toHaveBeenCalledWith(
            "Applied selected change from abcdef12 for src/a.ts.",
        );
        expect(mocks.showInformationMessage).toHaveBeenCalledWith(
            "Reverted selected change from abcdef12 for src/a.ts.",
        );
    });

    it("applies a merge commit's change against the parent its list shows", async () => {
        const executor = makeExecutor();
        mocks.showWarningMessage.mockResolvedValueOnce("Apply Change");
        await applySelectedCommitFileChange(
            { filePath: "src/a.ts", commitHash: "abcdef1234567890", parentNumber: 2 },
            "cherry-pick",
            executor,
            vi.fn(async () => undefined),
        );
        expect(mocks.buildCommitFilePatch).toHaveBeenCalledWith(
            "abcdef1234567890",
            "src/a.ts",
            "Cherry-pick Selected Change",
            executor,
            2,
        );
    });

    it("surfaces invalid file diff and patch errors", async () => {
        const gitOps = makeGitOps();
        await expect(
            openCommitFileDiff("not-a-hash", "src/a.ts", "/repo", gitOps, makeExecutor()),
        ).rejects.toThrow("Invalid commit hash received for file diff action.");

        const executor = makeExecutor();
        const refreshConflictUi = vi.fn(async () => undefined);
        mocks.showWarningMessage.mockResolvedValueOnce("Apply Change");
        mocks.buildCommitFilePatch.mockRejectedValueOnce(new Error("patch failed"));

        await applySelectedCommitFileChange(
            { filePath: "src/a.ts", commitHash: "abcdef1234567890", commitShortHash: "abcdef12" },
            "cherry-pick",
            executor,
            refreshConflictUi,
        );

        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Cherry-pick selected change failed: patch failed",
        );
        expect(refreshConflictUi).toHaveBeenCalled();
    });

    it("cleans readonly diff documents when matching virtual documents close", () => {
        const context = { subscriptions: [] as Array<{ dispose(): void }> };
        let closeListener:
            ((document: { uri: { scheme: string; toString(): string } }) => void) | undefined;
        mocks.onDidCloseTextDocument.mockImplementationOnce((listener) => {
            closeListener = listener as typeof closeListener;
            return { dispose: vi.fn() };
        });

        registerReadonlyDiffContentProvider(context as never);
        const provider = mocks.registerTextDocumentContentProvider.mock.calls[0][1] as {
            provideTextDocumentContent: (uri: { toString(): string }) => string;
        };
        const gitOps = makeGitOps();

        return compareCommitInfoFileWithLocal(
            { filePath: "src/a.ts", commitHash: "abcdef1234567890" },
            "/repo",
            gitOps,
        ).then(() => {
            const leftUri = mocks.executeCommand.mock.calls[0][1] as {
                scheme: string;
                toString(): string;
            };
            expect(provider.provideTextDocumentContent(leftUri)).toBe("abcdef1234567890:src/a.ts");

            closeListener?.({ uri: { scheme: "file", toString: () => leftUri.toString() } });
            expect(provider.provideTextDocumentContent(leftUri)).toBe("abcdef1234567890:src/a.ts");

            closeListener?.({ uri: leftUri });
            expect(provider.provideTextDocumentContent(leftUri)).toBe("");
        });
    });

    it("skips merge commit diffs when mainline selection is cancelled or unavailable", async () => {
        const gitOps = makeGitOps();
        const executor = makeExecutor();
        const commitHash = "abcdef1234567890";
        mocks.getCommitParentHashes.mockResolvedValue(["11111111", "22222222"]);
        mocks.pickMainlineParent.mockResolvedValueOnce({ kind: "cancelled" });

        await openCommitFileDiff(commitHash, "src/a.ts", "/repo", gitOps, executor);
        expect(mocks.executeCommand).not.toHaveBeenCalled();

        mocks.pickMainlineParent.mockResolvedValueOnce({ kind: "notMerge" });
        await openCommitFileDiff(commitHash, "src/a.ts", "/repo", gitOps, executor);
        expect(mocks.executeCommand).not.toHaveBeenCalled();
    });

    it("opens commit diffs with empty content when parent or commit file content is unavailable", async () => {
        const gitOps = makeGitOps();
        const executor = makeExecutor();
        const commitHash = "abcdef1234567890";
        (gitOps.getFileContentAtRef as ReturnType<typeof vi.fn>)
            .mockRejectedValueOnce(new Error("parent missing"))
            .mockRejectedValueOnce(new Error("commit missing"));
        mocks.getCommitParentHashes.mockResolvedValueOnce(["11111111"]);

        await openCommitFileDiff(commitHash, "src/a.ts", "/repo", gitOps, executor);

        expect(mocks.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            expect.any(mocks.FakeUri),
            expect.any(mocks.FakeUri),
            "src/a.ts (11111111 ↔ abcdef12)",
        );
    });

    it("handles compare-with-branch unavailable, outside-workspace, cancellation, and command errors", async () => {
        const gitOps = makeGitOps();

        await compareEditorFileWithBranch(undefined, "/repo", gitOps);
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Compare with Branch or Tag is only available for local files.",
        );

        await compareEditorFileWithBranch(
            mocks.FakeUri.file("/elsewhere/src/a.ts"),
            "/repo",
            gitOps,
        );
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Selected file is outside the current IntelliGit repository workspace.",
        );

        mocks.showQuickPick.mockResolvedValueOnce(undefined);
        await compareEditorFileWithBranch(mocks.FakeUri.file("/repo/src/a.ts"), "/repo", gitOps);
        expect(gitOps.getFileContentAtRef).not.toHaveBeenCalled();

        (gitOps.getBranches as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
            new Error("branches failed"),
        );
        await compareEditorFileWithBranch(mocks.FakeUri.file("/repo/src/a.ts"), "/repo", gitOps);
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Compare with branch or tag failed: branches failed",
        );
    });

    it("shows the commit of a branch in its short form", async () => {
        const gitOps = makeGitOps();
        const [main] = await gitOps.getBranches();
        vi.mocked(gitOps.getBranches).mockResolvedValueOnce([
            { ...main, hash: "abcdef1234567890abcdef1234567890abcdef12" },
        ]);

        await compareEditorFileWithBranch(mocks.FakeUri.file("/repo/src/a.ts"), "/repo", gitOps);

        const [picks] = mocks.showQuickPick.mock.calls[0] as [{ detail: string }[]];
        expect(picks[0].detail).toBe("abcdef1");
    });

    it("handles compare-with-revision picks, blank manual input, unavailable files, and errors", async () => {
        const gitOps = makeGitOps();

        await compareEditorFileWithRevision(undefined, "/repo", gitOps);
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Compare with Revision is only available for local files.",
        );

        await compareEditorFileWithRevision(
            mocks.FakeUri.file("/elsewhere/src/a.ts"),
            "/repo",
            gitOps,
        );
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Selected file is outside the current IntelliGit repository workspace.",
        );

        (gitOps.getFileHistoryEntries as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
            {
                hash: "abcdef1234567890",
                shortHash: "abcdef12",
                subject: "",
                author: "Mahesh",
                date: "2026-06-04",
            },
        ]);
        mocks.showQuickPick.mockImplementationOnce(
            async (items: Array<{ refName: string }>) => items[0],
        );
        await compareEditorFileWithRevision(mocks.FakeUri.file("/repo/src/a.ts"), "/repo", gitOps);
        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("src/a.ts", "abcdef1234567890", {
            listedName: true,
        });

        mocks.showQuickPick.mockImplementationOnce(
            async (items: Array<{ refName: string }>) => items[items.length - 1],
        );
        mocks.showInputBox.mockResolvedValueOnce("   ");
        await compareEditorFileWithRevision(mocks.FakeUri.file("/repo/src/a.ts"), "/repo", gitOps);

        (gitOps.getFileHistoryEntries as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
            new Error("history failed"),
        );
        await compareEditorFileWithRevision(mocks.FakeUri.file("/repo/src/a.ts"), "/repo", gitOps);
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            "Compare with revision failed: history failed",
        );
    });

    it("handles commit-info and selected-change malformed or cancelled payloads", async () => {
        const gitOps = makeGitOps();
        const executor = makeExecutor();
        const refreshConflictUi = vi.fn(async () => {
            throw new Error("refresh failed");
        });

        await compareCommitInfoFileWithLocal(undefined, "/repo", gitOps);
        expect(mocks.executeCommand).not.toHaveBeenCalled();

        await compareCommitInfoFileWithLocal(
            { filePath: "../secret.txt", commitHash: "abcdef1234567890" },
            "/repo",
            gitOps,
        );
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("Compare with local failed:"),
        );

        await applySelectedCommitFileChange(undefined, "cherry-pick", executor, refreshConflictUi);
        expect(mocks.showWarningMessage).not.toHaveBeenCalled();

        mocks.showWarningMessage.mockResolvedValueOnce("Cancel");
        await applySelectedCommitFileChange(
            { filePath: "src/a.ts", commitHash: "abcdef1234567890" },
            "cherry-pick",
            executor,
            refreshConflictUi,
        );
        expect(mocks.buildCommitFilePatch).not.toHaveBeenCalled();

        mocks.showWarningMessage.mockResolvedValueOnce("Apply Change");
        mocks.buildCommitFilePatch.mockResolvedValueOnce(null);
        await applySelectedCommitFileChange(
            { filePath: "src/a.ts", commitHash: "abcdef1234567890" },
            "cherry-pick",
            executor,
            refreshConflictUi,
        );
        expect(refreshConflictUi).toHaveBeenCalled();

        mocks.showWarningMessage.mockResolvedValueOnce("Apply Change");
        mocks.buildCommitFilePatch.mockResolvedValueOnce("   ");
        await applySelectedCommitFileChange(
            { filePath: "src/a.ts", commitHash: "abcdef1234567890" },
            "cherry-pick",
            executor,
            refreshConflictUi,
        );
        expect(mocks.showInformationMessage).toHaveBeenCalledWith(
            "No file-level patch found for src/a.ts in abcdef12.",
        );
    });
});

describe("openRevisionRangeFileDiff", () => {
    const from = "a".repeat(40);
    const to = "b".repeat(40);

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.executeCommand.mockResolvedValue(undefined);
    });

    it("opens a valid Git filename that holds a line break", async () => {
        const gitOps = makeGitOps();

        await openRevisionRangeFileDiff(from, to, { path: "line\nname", status: "M" }, gitOps);

        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("line\nname", from, {
            listedName: true,
        });
        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("line\nname", to, {
            listedName: true,
        });
        expect(mocks.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            expect.anything(),
            expect.anything(),
            expect.stringContaining("line\nname"),
        );
    });

    it.each([
        ["a NUL byte", "bad\0name"],
        ["an absolute path", "/etc/passwd"],
        ["a path that leaves the repository", "../outside.txt"],
    ])("still refuses %s", async (_what, file) => {
        const gitOps = makeGitOps();

        await expect(
            openRevisionRangeFileDiff(from, to, { path: file, status: "M" }, gitOps),
        ).rejects.toThrow();
        expect(gitOps.getFileContentAtRef).not.toHaveBeenCalled();
    });
});

describe("openRevisionPairFileDiff", () => {
    const base = "a".repeat(40);
    const tip = "b".repeat(40);
    const request = (file: { path: string; status: "A" | "M" | "D" | "R"; oldPath?: string }) => ({
        repoRoot: "/repo",
        leftOid: base,
        rightOid: tip,
        leftLabel: "merge base aaaaaaa",
        rightLabel: "feature",
        file,
    });

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.executeCommand.mockResolvedValue(undefined);
        // Every probed side is over budget, so the funnel opens VS Code's diff (see above).
        mocks.runBinary.mockImplementation(async (args: string[]) =>
            args[0] === "cat-file" && args[1] === "-s"
                ? { stdout: Buffer.from("999999999"), truncated: false }
                : { stdout: Buffer.alloc(0), truncated: false },
        );
    });

    it("opens a renamed file through the funnel, its left side read at the old path", async () => {
        const gitOps = makeGitOps();

        await openRevisionPairFileDiff(
            request({ path: "src/new.ts", oldPath: "lib/old.ts", status: "R" }),
            gitOps,
        );

        expect(mocks.runBinary).toHaveBeenCalledWith(["cat-file", "-s", `${base}:lib/old.ts`], {
            maxOutputBytes: 64,
            env: { LC_ALL: "C" },
        });
        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("lib/old.ts", base, {
            listedName: true,
        });
        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("src/new.ts", tip, {
            listedName: true,
        });
        expect(mocks.executeCommand).toHaveBeenCalledWith(
            "vscode.diff",
            expect.any(mocks.FakeUri),
            expect.any(mocks.FakeUri),
            "src/new.ts (merge base aaaaaaa ↔ feature)",
        );
    });

    it("shows an added file with an empty left side and a deleted one with an empty right side", async () => {
        const gitOps = makeGitOps();
        await openRevisionPairFileDiff(request({ path: "added.ts", status: "A" }), gitOps);
        await openRevisionPairFileDiff(request({ path: "deleted.ts", status: "D" }), gitOps);

        expect(gitOps.getFileContentAtRef).toHaveBeenCalledTimes(2);
        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("added.ts", tip, {
            listedName: true,
        });
        expect(gitOps.getFileContentAtRef).toHaveBeenCalledWith("deleted.ts", base, {
            listedName: true,
        });
        // The viewer reads no side the file is missing on, even where Git has a folder there.
        const probed = mocks.runBinary.mock.calls.map(([args]) => (args as string[]).join(" "));
        expect(probed).toContain(`cat-file -s ${tip}:added.ts`);
        expect(probed).toContain(`cat-file -s ${base}:deleted.ts`);
        expect(probed).not.toContain(`cat-file -s ${base}:added.ts`);
        expect(probed).not.toContain(`cat-file -s ${tip}:deleted.ts`);
    });

    it("refuses a short revision and a path outside the repository", async () => {
        const gitOps = makeGitOps();
        await expect(
            openRevisionPairFileDiff(
                { ...request({ path: "a.ts", status: "M" }), leftOid: "main" },
                gitOps,
            ),
        ).rejects.toThrow(/Invalid revision/);
        await expect(
            openRevisionPairFileDiff(request({ path: "../outside.ts", status: "M" }), gitOps),
        ).rejects.toThrow();
        await expect(
            openRevisionPairFileDiff(
                request({ path: "a.ts", oldPath: "/etc/passwd", status: "R" }),
                gitOps,
            ),
        ).rejects.toThrow();
        expect(gitOps.getFileContentAtRef).not.toHaveBeenCalled();
        expect(mocks.runBinary).not.toHaveBeenCalled();
    });
});
