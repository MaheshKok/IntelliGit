// Tests for pure utility functions in src/services/gitHelpers.ts.

import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, it, expect, vi } from "vitest";

const vscodeMock = vi.hoisted(() => ({
    l10n: {
        t: (message: string) => message,
    },
    ProgressLocation: { Notification: 15 },
    window: {
        showQuickPick: vi.fn(),
        showWarningMessage: vi.fn(),
        showInformationMessage: vi.fn(),
        showErrorMessage: vi.fn(),
        withProgress: vi.fn(async (_options, task) => task({}, {})),
    },
}));

vi.mock("vscode", () => vscodeMock);

vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: vi.fn(
        async (_message: string, task: (progress: unknown, token: unknown) => Promise<unknown>) =>
            vscodeMock.window.withProgress(
                {
                    location: 15,
                    title: `IntelliGit: ${_message}`,
                    cancellable: false,
                },
                task,
            ),
    ),
    showTimedInformationMessage: vi.fn((message: string) =>
        vscodeMock.window.showInformationMessage(message),
    ),
    showTimedWarningMessage: vi.fn((message: string) =>
        vscodeMock.window.showWarningMessage(message),
    ),
}));

import * as vscode from "vscode";
import {
    isValidGitHash,
    isValidBranchName,
    isHashMatch,
    getLocalNameFromRemote,
    isRebaseablePushRejection,
    promptRebaseAfterPushRejection,
    resolveTrackedRemoteBranch,
    resolveServerBranch,
    resolveTrackedServerBranch,
    unclearTrackingRefusal,
    checkoutBranch,
    deleteOnServer,
    buildCommitFilePatch,
} from "../../../src/services/gitHelpers";
import { parseBranchMappingConfig } from "../../../src/git/serverBranchMapping";
import type { Branch } from "../../../src/types";
import type { GitOps } from "../../../src/git/operations";
import type { GitExecutor } from "../../../src/git/executor";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

/** Builds a branch fixture with safe defaults for checkout helper tests. */
function makeBranch(overrides: Partial<Branch> = {}): Branch {
    return {
        name: "main",
        hash: "abc1234",
        isRemote: false,
        isCurrent: false,
        ahead: 0,
        behind: 0,
        ...overrides,
    };
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe("isValidGitHash", () => {
    it("accepts 7-char hex hash", () => {
        expect(isValidGitHash("abc1234")).toBe(true);
    });

    it("accepts 40-char full hash", () => {
        expect(isValidGitHash("a".repeat(40))).toBe(true);
    });

    it("rejects shorter than 7 chars", () => {
        expect(isValidGitHash("abc12")).toBe(false);
    });

    it("rejects non-hex characters", () => {
        expect(isValidGitHash("ghijklm")).toBe(false);
    });

    it("rejects empty string", () => {
        expect(isValidGitHash("")).toBe(false);
    });

    it("rejects hash longer than 40 chars", () => {
        expect(isValidGitHash("a".repeat(41))).toBe(false);
    });
});

describe("isValidBranchName", () => {
    it("accepts standard branch names", () => {
        expect(isValidBranchName("feature/my-branch")).toBe(true);
        expect(isValidBranchName("main")).toBe(true);
        expect(isValidBranchName("v1.0.0")).toBe(true);
    });

    it("rejects names starting with dash", () => {
        expect(isValidBranchName("-bad")).toBe(false);
    });

    it("rejects names starting with plus to avoid refspec force semantics", () => {
        expect(isValidBranchName("+main")).toBe(false);
    });

    it("rejects empty string", () => {
        expect(isValidBranchName("")).toBe(false);
    });

    it("rejects names with spaces", () => {
        expect(isValidBranchName("my branch")).toBe(false);
    });

    it("allows underscores and dots", () => {
        expect(isValidBranchName("my_branch.test")).toBe(true);
    });
});

describe("isHashMatch", () => {
    it("matches when a is prefix of b", () => {
        expect(isHashMatch("abc1234", "abc1234567890")).toBe(true);
    });

    it("matches when b is prefix of a", () => {
        expect(isHashMatch("abc1234567890", "abc1234")).toBe(true);
    });

    it("matches identical hashes", () => {
        expect(isHashMatch("abc1234", "abc1234")).toBe(true);
    });

    it("does not match different hashes", () => {
        expect(isHashMatch("abc1234", "def5678")).toBe(false);
    });
});

describe("getLocalNameFromRemote", () => {
    it("strips single remote prefix", () => {
        expect(getLocalNameFromRemote("origin/main")).toBe("main");
    });

    it("preserves slashes in branch name", () => {
        expect(getLocalNameFromRemote("origin/feature/my-branch")).toBe("feature/my-branch");
    });

    it("strips the row's own remote when its name has a slash (#569)", () => {
        expect(getLocalNameFromRemote("team/sub/topic", "team/sub")).toBe("topic");
    });
});

describe("checkoutBranch", () => {
    it("checks out local branches normally", async () => {
        const executor = { run: vi.fn(async () => "") } as unknown as GitExecutor;

        await expect(
            checkoutBranch(makeBranch({ name: "feature/x" }), [], executor),
        ).resolves.toEqual({
            kind: "checkedOut",
            branch: "feature/x",
        });

        expect(executor.run).toHaveBeenCalledWith(["checkout", "feature/x", "--"]);
    });

    it("returns an open-worktree signal instead of checking out a branch from another worktree", async () => {
        const executor = { run: vi.fn(async () => "") } as unknown as GitExecutor;

        await expect(
            checkoutBranch(
                makeBranch({
                    name: "feature/x",
                    isCheckedOutInWorktree: true,
                    isCurrentWorktree: false,
                    worktreePath: "/repo-feature",
                }),
                [],
                executor,
            ),
        ).resolves.toEqual({
            kind: "openWorktree",
            branch: "feature/x",
            path: "/repo-feature",
        });

        expect(executor.run).not.toHaveBeenCalled();
    });

    it("returns an open-worktree signal for remote branches with an existing local checkout elsewhere", async () => {
        const executor = { run: vi.fn(async () => "") } as unknown as GitExecutor;
        const currentBranches = [
            makeBranch({
                name: "feature/x",
                isCheckedOutInWorktree: true,
                isCurrentWorktree: false,
                worktreePath: "/repo-feature",
            }),
        ];

        await expect(
            checkoutBranch(
                makeBranch({ name: "origin/feature/x", isRemote: true }),
                currentBranches,
                executor,
            ),
        ).resolves.toEqual({
            kind: "openWorktree",
            branch: "feature/x",
            path: "/repo-feature",
        });

        expect(executor.run).not.toHaveBeenCalled();
    });

    it.each([
        ["has no upstream", undefined],
        ["tracks another branch", "origin/main"],
    ])(
        "names the remote branch an existing local branch that %s does not track, and only switches to it (#549)",
        async (_state, upstream) => {
            const executor = { run: vi.fn(async () => "") } as unknown as GitExecutor;

            await expect(
                checkoutBranch(
                    makeBranch({ name: "origin/other", isRemote: true }),
                    [makeBranch({ name: "other", upstream })],
                    executor,
                ),
            ).resolves.toEqual({
                kind: "checkedOut",
                branch: "other",
                untrackedRemote: "origin/other",
            });

            expect(executor.run).toHaveBeenCalledExactlyOnceWith(["checkout", "other", "--"]);
        },
    );

    it("reports a plain checkout when the existing local branch tracks the remote branch (#549)", async () => {
        const executor = { run: vi.fn(async () => "") } as unknown as GitExecutor;

        await expect(
            checkoutBranch(
                makeBranch({ name: "origin/other", isRemote: true }),
                [makeBranch({ name: "other", upstream: "origin/other" })],
                executor,
            ),
        ).resolves.toStrictEqual({ kind: "checkedOut", branch: "other" });
    });

    it("rejects option-like local branch names before invoking git", async () => {
        const executor = { run: vi.fn(async () => "") } as unknown as GitExecutor;

        await expect(
            checkoutBranch(makeBranch({ name: "--upload-pack=/tmp/pwn" }), [], executor),
        ).rejects.toThrow("Invalid branch name");

        expect(executor.run).not.toHaveBeenCalled();
    });

    it("rejects option-like remote branch local names before invoking git", async () => {
        const executor = { run: vi.fn(async () => "") } as unknown as GitExecutor;

        await expect(
            checkoutBranch(
                makeBranch({ name: "origin/--upload-pack=/tmp/pwn", isRemote: true }),
                [],
                executor,
            ),
        ).rejects.toThrow("Invalid local branch name");

        expect(executor.run).not.toHaveBeenCalled();
    });

    it("reports Git's refusal to track, not the error of removing the probe branch", async () => {
        const run = vi.fn(async (args: string[]) => {
            if (args.includes("branch")) throw new Error("not tracking: ambiguous information");
            if (args[0] === "rev-parse") return "abc1234\n";
            if (args.includes("update-ref")) throw new Error("cleanup failed");
            return "";
        });
        const executor = {
            runWithinMutationGate: vi.fn(async (operation: (runGit: typeof run) => unknown) =>
                operation(run),
            ),
        } as unknown as GitExecutor;
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await expect(
            checkoutBranch(makeBranch({ name: "origin/other", isRemote: true }), [], executor),
        ).rejects.toThrow("not tracking: ambiguous information");

        expect(run).toHaveBeenCalledWith(
            expect.arrayContaining([
                "update-ref",
                "-d",
                expect.stringMatching(/^refs\/heads\/intelligit-track-probe-/),
                "abc1234",
            ]),
        );
        expect(logged).toHaveBeenCalledWith(
            expect.stringContaining("[IntelliGit]"),
            expect.objectContaining({ message: "cleanup failed" }),
        );
        expect(run, "no checkout after a refusal").not.toHaveBeenCalledWith(
            expect.arrayContaining(["checkout"]),
        );
        logged.mockRestore();
    });

    it("still removes the probe's settings when removing its branch fails, and logs both failures", async () => {
        const run = vi.fn(async (args: string[]) => {
            if (args.includes("branch")) throw new Error("not tracking: ambiguous information");
            if (args[0] === "rev-parse") return "abc1234\n";
            if (args.includes("update-ref")) throw new Error("branch removal failed");
            if (args.some((arg) => arg.startsWith(String.raw`^branch\.`))) {
                return "branch.probe.remote origin\n";
            }
            if (args.includes("--remove-section")) throw new Error("settings removal failed");
            return "";
        });
        const executor = {
            runWithinMutationGate: vi.fn(async (operation: (runGit: typeof run) => unknown) =>
                operation(run),
            ),
        } as unknown as GitExecutor;
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await expect(
            checkoutBranch(makeBranch({ name: "origin/other", isRemote: true }), [], executor),
        ).rejects.toThrow("not tracking: ambiguous information");

        expect(run, "the settings are still removed").toHaveBeenCalledWith([
            "config",
            "--remove-section",
            expect.stringMatching(/^branch\.intelligit-track-probe-/),
        ]);
        expect(logged, "the branch removal failure is logged").toHaveBeenCalledWith(
            expect.stringContaining("[IntelliGit]"),
            expect.objectContaining({ message: "branch removal failed" }),
        );
        expect(logged, "the settings removal failure is logged").toHaveBeenCalledWith(
            expect.stringContaining("[IntelliGit]"),
            expect.objectContaining({ message: "settings removal failed" }),
        );
        logged.mockRestore();
    });
});

describe("push rejection rebase prompt", () => {
    const rejection = new Error(
        [
            "! [rejected] main -> main (fetch first)",
            "error: failed to push some refs to 'https://example.com/repo.git'",
            "hint: Updates were rejected because the remote contains work that you do not have locally.",
        ].join("\n"),
    );

    it("detects non-fast-forward push rejections", () => {
        expect(isRebaseablePushRejection(rejection)).toBe(true);
    });

    it("does not detect hook or permission push failures", () => {
        expect(
            isRebaseablePushRejection(
                new Error("remote: pre-receive hook declined\nerror: failed to push some refs"),
            ),
        ).toBe(false);
    });

    it("runs pull --rebase and retries push when the user selects Rebase and Push", async () => {
        vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce(
            "Rebase and Push" as never,
        );
        const gitOps = {
            pullRebase: vi.fn(async () => "ok"),
        } as unknown as GitOps;
        const retryPush = vi.fn(async () => undefined);

        await expect(promptRebaseAfterPushRejection(rejection, gitOps, retryPush)).resolves.toBe(
            true,
        );

        expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
            expect.stringContaining("Push rejected"),
            { modal: true },
            "Rebase and Push",
        );
        expect(gitOps.pullRebase).toHaveBeenCalledTimes(1);
        expect(retryPush).toHaveBeenCalledTimes(1);
        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
            expect.stringContaining("Rebased and pushed"),
        );
    });

    it("returns false without rebasing when the user dismisses the prompt", async () => {
        vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce(undefined as never);
        const gitOps = {
            pullRebase: vi.fn(async () => "ok"),
        } as unknown as GitOps;
        const retryPush = vi.fn(async () => undefined);

        await expect(promptRebaseAfterPushRejection(rejection, gitOps, retryPush)).resolves.toBe(
            false,
        );

        expect(gitOps.pullRebase).not.toHaveBeenCalled();
        expect(retryPush).not.toHaveBeenCalled();
    });

    it("returns false and reports an error when push retry fails after rebase", async () => {
        vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce(
            "Rebase and Push" as never,
        );
        const gitOps = {
            pullRebase: vi.fn(async () => "ok"),
        } as unknown as GitOps;
        const retryPush = vi.fn(async () => {
            throw new Error("push failed");
        });

        await expect(promptRebaseAfterPushRejection(rejection, gitOps, retryPush)).resolves.toBe(
            false,
        );

        expect(gitOps.pullRebase).toHaveBeenCalledTimes(1);
        expect(retryPush).toHaveBeenCalledTimes(1);
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining("push failed"),
        );
    });

    it("returns false without prompting for unrelated errors", async () => {
        const gitOps = {
            pullRebase: vi.fn(async () => "ok"),
        } as unknown as GitOps;
        const retryPush = vi.fn(async () => undefined);

        await expect(
            promptRebaseAfterPushRejection(new Error("permission denied"), gitOps, retryPush),
        ).resolves.toBe(false);

        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
        expect(gitOps.pullRebase).not.toHaveBeenCalled();
        expect(retryPush).not.toHaveBeenCalled();
    });
});

describe("resolveTrackedRemoteBranch", () => {
    it("resolves from upstream field", () => {
        const branch = makeBranch({ upstream: "origin/main" });
        const result = resolveTrackedRemoteBranch(branch, []);
        expect(result).toEqual({ remote: "origin", remoteBranch: "main" });
    });

    it("resolves from remote field with matching remote branch", () => {
        const branch = makeBranch({ name: "feature", remote: "origin" });
        const remoteBranch = makeBranch({
            name: "origin/feature",
            isRemote: true,
        });
        const result = resolveTrackedRemoteBranch(branch, [remoteBranch]);
        expect(result).toEqual({ remote: "origin", remoteBranch: "feature" });
    });

    it("resolves via suffix match when exactly one match", () => {
        const branch = makeBranch({ name: "feature" });
        const remoteBranch = makeBranch({
            name: "origin/feature",
            isRemote: true,
        });
        const result = resolveTrackedRemoteBranch(branch, [remoteBranch]);
        expect(result).toEqual({ remote: "origin", remoteBranch: "feature" });
    });

    it("returns null when multiple suffix matches exist", () => {
        const branch = makeBranch({ name: "feature" });
        const remotes = [
            makeBranch({ name: "origin/feature", isRemote: true }),
            makeBranch({ name: "upstream/feature", isRemote: true }),
        ];
        const result = resolveTrackedRemoteBranch(branch, remotes);
        expect(result).toBeNull();
    });

    it("returns null when no match found", () => {
        const branch = makeBranch({ name: "feature" });
        const result = resolveTrackedRemoteBranch(branch, []);
        expect(result).toBeNull();
    });

    it("keeps a slash in the remote's name (#569)", () => {
        const branch = makeBranch({ name: "work", upstream: "team/sub/topic", remote: "team/sub" });
        const remoteBranch = makeBranch({
            name: "team/sub/work",
            isRemote: true,
            remote: "team/sub",
        });

        expect(resolveTrackedRemoteBranch(branch, [])).toEqual({
            remote: "team/sub",
            remoteBranch: "topic",
        });
        expect(resolveTrackedRemoteBranch(makeBranch({ name: "work" }), [remoteBranch])).toEqual({
            remote: "team/sub",
            remoteBranch: "work",
        });
    });

    it("returns null for unsafe upstream remote or branch names", () => {
        expect(
            resolveTrackedRemoteBranch(makeBranch({ upstream: "--receive-pack/main" }), []),
        ).toBeNull();
        expect(
            resolveTrackedRemoteBranch(
                makeBranch({ upstream: "origin/--upload-pack=/tmp/pwn" }),
                [],
            ),
        ).toBeNull();
        expect(resolveTrackedRemoteBranch(makeBranch({ upstream: "origin/+main" }), [])).toBeNull();
    });
});

/** Branch mapping settings as Git reports them. */
function mapping(...entries: [string, string][]) {
    return parseBranchMappingConfig(entries.map(([key, value]) => `${key}\n${value}\0`).join(""));
}

/** Git's default fetch refspec for each remote. */
function defaultFetch(...remotes: string[]): [string, string][] {
    return remotes.map((remote) => [
        `remote.${remote}.fetch`,
        `+refs/heads/*:refs/remotes/${remote}/*`,
    ]);
}

const TEAM_FETCH: [string, string] = [
    "remote.origin.fetch",
    "+refs/heads/team/*:refs/remotes/origin/*",
];

describe("resolveServerBranch", () => {
    it.each([
        ["origin/feature", "origin", "feature"],
        ["upstream/release/v2", "upstream", "release/v2"],
    ])("maps %s as before with the default refspec", (name, remote, remoteBranch) => {
        expect(resolveServerBranch(name, mapping(...defaultFetch("origin", "upstream")))).toEqual({
            kind: "resolved",
            remote,
            remoteBranch,
        });
    });

    it("maps a branch the fetch setting renames to its name on the server", () => {
        expect(resolveServerBranch("origin/topic", mapping(TEAM_FETCH))).toEqual({
            kind: "resolved",
            remote: "origin",
            remoteBranch: "team/topic",
        });
    });

    it("refuses, and says why, when no fetch setting or several map to the branch", () => {
        expect(resolveServerBranch("origin/topic", mapping())).toEqual({
            kind: "refused",
            message:
                "No remote's fetch setting maps a branch on the server to {branch}, so IntelliGit cannot tell which branch it is.",
        });
        expect(
            resolveServerBranch("origin/topic", mapping(...defaultFetch("origin"), TEAM_FETCH)),
        ).toEqual({
            kind: "refused",
            message:
                "The fetch settings map more than one branch on the server to {branch} ({candidates}), so IntelliGit cannot tell which one it is.",
        });
    });

    it("refuses unsafe remote and branch names", () => {
        const unsafe = mapping(...defaultFetch("--receive-pack"), [
            "remote.origin.fetch",
            "+refs/heads/--upload-pack=*:refs/remotes/origin/pwn*",
        ]);
        for (const name of ["--receive-pack/feature", "origin/pwn/tmp/x"]) {
            expect(resolveServerBranch(name, unsafe)).toEqual({
                kind: "refused",
                message: "unable to determine remote target for '{branch}'",
            });
        }
    });
});

describe("resolveTrackedServerBranch", () => {
    it("takes the branch the tracking settings name over the remote-tracking name", () => {
        const config = mapping(
            ...defaultFetch("origin"),
            ["branch.topic.remote", "origin"],
            ["branch.topic.merge", "refs/heads/team/topic"],
        );
        expect(resolveTrackedServerBranch("topic", "origin/topic", config)).toEqual({
            kind: "resolved",
            remote: "origin",
            remoteBranch: "team/topic",
        });
    });

    it("maps the remote-tracking branch back without tracking settings", () => {
        expect(resolveTrackedServerBranch("topic", "origin/topic", mapping(TEAM_FETCH))).toEqual({
            kind: "resolved",
            remote: "origin",
            remoteBranch: "team/topic",
        });
    });

    it("refuses tracking settings that name no single branch on a remote", () => {
        const config = mapping(
            ...defaultFetch("origin"),
            ["branch.topic.remote", "origin"],
            ["branch.topic.merge", "refs/heads/a"],
            ["branch.topic.merge", "refs/heads/b"],
        );
        expect(resolveTrackedServerBranch("topic", "origin/a", config)).toEqual({
            kind: "refused",
            message:
                "The tracking setting of '{branch}' does not name exactly one branch on a remote, so IntelliGit cannot tell which branch on the server it is.",
        });
    });

    it("refuses a tracked remote that is not a remote name", () => {
        const config = mapping(
            ["branch.topic.remote", "https://example.test/repo.git"],
            ["branch.topic.merge", "refs/heads/topic"],
        );
        expect(resolveTrackedServerBranch("topic", "origin/topic", config)).toMatchObject({
            kind: "refused",
        });
    });

    it("refuses a branch that tracks a local branch, as nothing on a server is meant", () => {
        const config = mapping(
            ...defaultFetch("origin"),
            ["branch.topic.remote", "."],
            ["branch.topic.merge", "refs/heads/main"],
        );
        expect(resolveTrackedServerBranch("topic", "origin/topic", config)).toMatchObject({
            kind: "refused",
        });
    });
});

describe("unclearTrackingRefusal", () => {
    it.each([
        ["no tracking setting", []],
        ["one branch on a remote", [["branch.main.remote", "origin"]]],
        [
            "the same branch twice",
            [
                ["branch.main.remote", "origin"],
                ["branch.main.merge", "refs/heads/main"],
            ],
        ],
        ["a local branch", [["branch.main.remote", "."]]],
    ] as [string, [string, string][]][])("lets the current branch pull with %s", (_name, more) => {
        const config = mapping(["branch.main.merge", "refs/heads/main"], ...more);
        expect(unclearTrackingRefusal("main", config)).toBeUndefined();
    });

    it("refuses a tracking setting that names two branches", () => {
        const config = mapping(
            ["branch.main.remote", "origin"],
            ["branch.main.merge", "refs/heads/main"],
            ["branch.main.merge", "refs/heads/other"],
        );
        expect(unclearTrackingRefusal("main", config)).toBe(
            "The tracking setting of '{branch}' does not name exactly one branch on a remote, so IntelliGit cannot tell which branch on the server it is.",
        );
    });
});

describe("deleteOnServer", () => {
    it.each([
        ["our text", "in English", " ! [rejected]        feature (stale info)"],
        ["our text", "translated", " ! [zurückgewiesen] (delete) -> feature (stale info)"],
        ["Git's words", "for another reason", " ! [remote rejected] feature (deletion prohibited)"],
    ])("shows %s when the server refuses %s", async (text, _, line) => {
        const refusal = new Error(
            `git push exited with 1: To /srv/(stale info)\n${line}\nerror: failed to push some refs to '/srv/(stale info)'`,
        );
        const executor = {
            run: vi.fn().mockRejectedValue(refusal),
        } as unknown as GitExecutor;
        await expect(
            deleteOnServer(executor, { remote: "origin", remoteBranch: "feature" }, "a".repeat(40)),
        ).rejects.toThrow(text === "our text" ? /that you may not have seen/ : refusal.message);
    });
});

describe("buildCommitFilePatch", () => {
    it("uses literal pathspec mode and -- before validated option-like file paths", async () => {
        const executor = {
            run: vi.fn(async (args: string[]) => {
                if (args[0] === "rev-list") return "abc1234 parent123\n";
                if (args[0] === "--literal-pathspecs" && args[1] === "diff") {
                    return "diff --git a/--weird.txt b/--weird.txt";
                }
                return "";
            }),
        } as unknown as GitExecutor;

        await expect(
            buildCommitFilePatch("abc1234", "--weird.txt", "Apply selected change", executor),
        ).resolves.toContain("--weird.txt");

        expect(executor.run).toHaveBeenCalledWith([
            "--literal-pathspecs",
            "diff",
            "--binary",
            "--full-index",
            "--no-color",
            "parent123",
            "abc1234",
            "--",
            "--weird.txt",
        ]);
    });

    it("treats pathspec magic syntax as a literal commit-file path", async () => {
        if (process.platform === "win32") return;

        const repo = await mkdtemp(path.join(os.tmpdir(), "intelligit-patch-"));
        /** Runs Git inside the temp repo used by the pathspec regression test. */
        const git = async (args: string[]): Promise<string> =>
            new Promise((resolve, reject) => {
                execFile("git", args, { cwd: repo, encoding: "utf8" }, (error, stdout, stderr) => {
                    if (error) {
                        reject(new Error(stderr || error.message));
                        return;
                    }
                    resolve(stdout);
                });
            });

        try {
            await git(["init"]);
            await git(["config", "user.email", "test@example.com"]);
            await git(["config", "user.name", "Test User"]);
            await writeFile(path.join(repo, ":(glob)*"), "base magic\n", "utf8");
            await writeFile(path.join(repo, "victim.txt"), "base victim\n", "utf8");
            await git(["add", "."]);
            await git(["commit", "-m", "base"]);
            await writeFile(path.join(repo, ":(glob)*"), "changed magic\n", "utf8");
            await writeFile(path.join(repo, "victim.txt"), "changed victim\n", "utf8");
            await git(["add", "."]);
            await git(["commit", "-m", "change both"]);
            const commitHash = (await git(["rev-parse", "HEAD"])).trim();
            const executor = { run: git } as unknown as GitExecutor;

            const patch = await buildCommitFilePatch(
                commitHash,
                ":(glob)*",
                "Apply selected change",
                executor,
            );

            expect(patch).toContain(":(glob)*");
            expect(patch).not.toContain("victim.txt");
        } finally {
            await removeScratchDirectories(repo);
        }
    });

    it("rejects invalid commit hashes and traversal file paths before diffing", async () => {
        const executor = {
            run: vi.fn(async () => ""),
        } as unknown as GitExecutor;

        await expect(
            buildCommitFilePatch("not-a-hash", "src/a.ts", "Apply selected change", executor),
        ).rejects.toThrow("Invalid commit hash");
        await expect(
            buildCommitFilePatch("abc1234", "../secret.txt", "Apply selected change", executor),
        ).rejects.toThrow("escaping repo root");

        expect(executor.run).not.toHaveBeenCalled();
    });
});
