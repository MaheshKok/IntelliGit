import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitOps } from "../../../src/git/operations";
import type { PushBranchState } from "../../../src/git/pushDialog";
import type { Commit } from "../../../src/types";
import type { PushDialogInbound, PushDialogState } from "../../../src/webviews/protocol/pushDialog";

const mocks = vi.hoisted(() => ({
    panels: [] as Array<{
        messages: unknown[];
        receive: (message: unknown) => Promise<void>;
        close: () => void;
        disposed: boolean;
        reveal: ReturnType<typeof vi.fn>;
    }>,
    warning: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    rebaseOffer: vi.fn(async () => false),
}));

vi.mock("vscode", () => ({
    ViewColumn: { Active: -1 },
    Uri: { joinPath: (base: unknown) => base },
    l10n: {
        t: (text: string, args?: Record<string, unknown>) =>
            text.replace(/\{(\w+)\}/g, (_match, key: string) => String(args?.[key] ?? "")),
    },
    window: {
        createWebviewPanel: () => {
            const state = {
                messages: [] as unknown[],
                receive: async (_message: unknown) => {},
                close: () => {},
                disposed: false,
                reveal: vi.fn(),
            };
            mocks.panels.push(state);
            return {
                reveal: state.reveal,
                dispose: () => {
                    state.disposed = true;
                    state.close();
                },
                onDidDispose: (callback: () => void) => {
                    state.close = callback;
                    return { dispose() {} };
                },
                webview: {
                    html: "",
                    onDidReceiveMessage: (callback: typeof state.receive) => {
                        state.receive = callback;
                        return { dispose() {} };
                    },
                    postMessage: async (message: unknown) => {
                        state.messages.push(message);
                        return true;
                    },
                },
            };
        },
        showWarningMessage: mocks.warning,
        showErrorMessage: mocks.error,
    },
}));
vi.mock("../../../src/views/webviewHtml", () => ({ buildWebviewShellHtml: () => "html" }));
vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: async (_title: string, task: () => Promise<unknown>) => task(),
    showTimedInformationMessage: mocks.info,
    showTimedWarningMessage: mocks.warning,
}));
vi.mock("../../../src/services/gitHelpers", () => ({
    isRebaseablePushRejection: (error: unknown) => String(error).includes("non-fast-forward"),
    promptRebaseAfterPushRejection: mocks.rebaseOffer,
}));

import {
    openPushDialog,
    parsePushDialogRequest,
    setPushDialogExtensionUri,
} from "../../../src/views/PushDialogPanel";
import { PushUpstreamNotSetError } from "../../../src/git/pushDialog";

const OID = "a".repeat(40);
const TRACKING = "b".repeat(40);
const REBASED = "e".repeat(40);

function commitRow(index: number): Commit {
    const hash = index.toString(16).padStart(40, "c");
    return {
        hash,
        shortHash: hash.slice(0, 7),
        message: `commit ${index}`,
        author: "T",
        email: "t@example.com",
        date: "2026-12-01T00:00:00Z",
        parentHashes: [],
        refs: [],
    };
}

function branchState(overrides: Partial<PushBranchState> = {}): PushBranchState {
    return {
        branch: "main",
        oid: OID,
        remotes: ["origin", "fork"],
        upstream: { remote: "origin", remoteBranch: "main" },
        defaultTarget: { remote: "origin", remoteBranch: "main" },
        mapping: { fetch: new Map(), remotes: new Map(), merges: new Map() },
        ...overrides,
    };
}

function fixture(state: PushBranchState = branchState()) {
    const commits = [commitRow(1), commitRow(2), commitRow(3)];
    const gitOps = {
        readCheckedOutBranch: vi.fn(async () => "main"),
        pullRebaseCheckedOut: vi.fn(
            async (_branch: string, _target: unknown): Promise<string | undefined> => REBASED,
        ),
        readPushBranchState: vi.fn(async (): Promise<PushBranchState | undefined> => state),
        getExactRepositoryRoot: vi.fn(async () => "/repo-a"),
        readPushTarget: vi.fn(
            async (_mapping: unknown, target: { remote: string; remoteBranch: string }) =>
                target.remoteBranch === "main"
                    ? { ...target, trackingRef: "refs/remotes/origin/main", trackingOid: TRACKING }
                    : { ...target },
        ),
        readOutgoingCommits: vi.fn(async (_oid: string, _tracking: unknown, skip: number) => ({
            commits: commits.slice(skip, skip + 2),
            hasMore: skip + 2 < commits.length,
        })),
        readPushCommitFiles: vi.fn(async () => ({
            files: [{ path: "src/a.ts", status: "M" as const }],
            truncated: false,
        })),
        pushToTarget: vi.fn(async () => ""),
        resolveCommitObjectId: vi.fn(async () => OID),
        readRemovedCommits: vi.fn(async () => ({ commits: [] as Commit[], hasMore: false })),
        deriveFor: vi.fn((): unknown => gitOps),
    };
    const refresh = vi.fn(async () => undefined);
    return { gitOps, refresh, commits, ops: gitOps as unknown as GitOps };
}

async function openReady(f: ReturnType<typeof fixture>, options: { force?: boolean } = {}) {
    await openPushDialog({ gitOps: f.ops, refresh: f.refresh, ...options });
    const panel = mocks.panels.at(-1)!;
    await panel.receive({ type: "ready" });
    return panel;
}

function states(panel: (typeof mocks.panels)[number]): PushDialogState[] {
    return (panel.messages as PushDialogInbound[]).flatMap((message) =>
        message.type === "state" ? [message.state] : [],
    );
}

function pushRequest(revision: number, overrides: Record<string, unknown> = {}) {
    return {
        type: "push",
        revision,
        remote: "origin",
        remoteBranch: "main",
        tags: "none",
        force: false,
        ...overrides,
    };
}

beforeEach(() => {
    setPushDialogExtensionUri({} as never);
    mocks.warning.mockReset();
    mocks.error.mockReset();
    mocks.info.mockReset();
    mocks.rebaseOffer.mockReset();
    mocks.rebaseOffer.mockResolvedValue(false);
});
afterEach(() => {
    for (const panel of mocks.panels) if (!panel.disposed) panel.close();
    mocks.panels.length = 0;
});

describe("parsePushDialogRequest", () => {
    it("accepts only the closed message shapes", () => {
        expect(parsePushDialogRequest({ type: "ready" })).toEqual({ type: "ready" });
        expect(parsePushDialogRequest({ type: "ready", repositoryRoot: "/x" })).toBeUndefined();
        expect(parsePushDialogRequest(pushRequest(1))).toEqual(pushRequest(1));
        expect(parsePushDialogRequest(pushRequest(1, { tags: "some" }))).toBeUndefined();
        expect(parsePushDialogRequest(pushRequest(1, { force: "yes" }))).toBeUndefined();
        expect(parsePushDialogRequest(pushRequest(-1))).toBeUndefined();
        expect(
            parsePushDialogRequest({ type: "selectCommit", revision: 1, hash: "abc1234" }),
        ).toBeUndefined();
        expect(parsePushDialogRequest({ type: "loadMore", revision: 1.5 })).toBeUndefined();
        expect(parsePushDialogRequest(["ready"])).toBeUndefined();
    });
});

describe("openPushDialog", () => {
    it("explains a detached HEAD and opens nothing", async () => {
        const f = fixture();
        f.gitOps.readCheckedOutBranch.mockResolvedValueOnce(undefined as never);
        await openPushDialog({ gitOps: f.ops, refresh: f.refresh });
        expect(mocks.warning).toHaveBeenCalledWith(
            "Check out a branch before pushing; HEAD is detached.",
        );
        expect(mocks.panels).toHaveLength(0);
    });

    it("hands a repository without remotes to Publish, or explains it without one", async () => {
        const f = fixture(
            branchState({ remotes: [], upstream: undefined, defaultTarget: undefined }),
        );
        const publish = vi.fn(async () => undefined);
        await openPushDialog({ gitOps: f.ops, refresh: f.refresh, publish });
        expect(publish).toHaveBeenCalledOnce();
        await openPushDialog({ gitOps: f.ops, refresh: f.refresh, branch: "main" });
        expect(mocks.warning).toHaveBeenCalledWith(
            "No remote is configured for branch 'main'. Publish the branch before pushing it.",
        );
        expect(mocks.panels).toHaveLength(0);
    });

    it("reports an unborn branch the way Publish does", async () => {
        const f = fixture();
        f.gitOps.readPushBranchState.mockResolvedValueOnce(undefined);
        await openPushDialog({ gitOps: f.ops, refresh: f.refresh });
        expect(mocks.warning).toHaveBeenCalledWith(
            "Create a commit before publishing this branch.",
        );
    });

    it("reuses the repository's open dialog for a new branch and starts a new session", async () => {
        const f = fixture();
        const panel = await openReady(f);
        const first = states(panel).at(-1)!;
        await openPushDialog({ gitOps: f.ops, refresh: f.refresh, force: true });
        await vi.waitFor(() => expect(states(panel)).toHaveLength(2));
        expect(mocks.panels).toHaveLength(1);
        expect(panel.reveal).toHaveBeenCalled();
        const second = states(panel).at(-1)!;
        expect(second.session).toBe(first.session + 1);
        expect(second.force).toBe(true);
    });
});

describe("Push dialog host boundary", () => {
    it("posts loading, then the target, the upstream note and the first page", async () => {
        const f = fixture();
        const panel = await openReady(f);
        expect(panel.messages[0]).toEqual({ type: "loading" });
        expect(states(panel).at(-1)).toMatchObject({
            repository: "repo-a",
            branch: "main",
            remotes: ["origin", "fork"],
            target: { remote: "origin", remoteBranch: "main", isNew: false },
            upstream: "origin/main",
            setUpstream: false,
            hasMore: true,
            force: false,
        });
        expect(f.gitOps.readOutgoingCommits).toHaveBeenCalledWith(OID, TRACKING, 0, {
            signal: expect.any(AbortSignal),
        });
    });

    it("appends the next page only for the current revision", async () => {
        const f = fixture();
        const panel = await openReady(f);
        const { revision } = states(panel).at(-1)!;
        await panel.receive({ type: "loadMore", revision: revision + 1 });
        expect(f.gitOps.readOutgoingCommits).toHaveBeenCalledTimes(1);
        await panel.receive({ type: "loadMore", revision });
        expect(panel.messages.at(-1)).toEqual({
            type: "commits",
            revision,
            commits: [expect.objectContaining({ hash: f.commits[2].hash, subject: "commit 3" })],
            hasMore: false,
        });
    });

    it("lists files only for a listed commit", async () => {
        const f = fixture();
        const panel = await openReady(f);
        const { revision } = states(panel).at(-1)!;
        await panel.receive({ type: "selectCommit", revision, hash: f.commits[0].hash });
        expect(panel.messages.at(-1)).toEqual({
            type: "files",
            revision,
            hash: f.commits[0].hash,
            files: [{ path: "src/a.ts", status: "M" }],
            truncated: false,
        });
        await panel.receive({ type: "selectCommit", revision, hash: "f".repeat(40) });
        expect(panel.messages.at(-1)).toEqual({
            type: "error",
            message: "Unknown commit received from the Push dialog.",
        });
    });

    it("reads a new target under a new revision and refuses names Git must not receive", async () => {
        const f = fixture();
        const panel = await openReady(f);
        await panel.receive({ type: "setTarget", remote: "fork", remoteBranch: "review/main" });
        expect(states(panel).at(-1)).toMatchObject({
            revision: 2,
            target: { remote: "fork", remoteBranch: "review/main", isNew: true },
        });
        expect(f.gitOps.readOutgoingCommits).toHaveBeenLastCalledWith(OID, undefined, 0, {
            signal: expect.any(AbortSignal),
        });
        await panel.receive({ type: "setTarget", remote: "elsewhere", remoteBranch: "main" });
        expect(panel.messages.at(-1)).toEqual({ type: "error", message: "Invalid remote name." });
        await panel.receive({ type: "setTarget", remote: "origin", remoteBranch: "bad..name" });
        expect(panel.messages.at(-1)).toEqual({
            type: "error",
            message: "Invalid branch name 'bad..name'.",
        });
    });

    it("pushes the reviewed tip with the chosen tags, closes and refreshes", async () => {
        const f = fixture();
        const panel = await openReady(f);
        const { revision } = states(panel).at(-1)!;
        await panel.receive(pushRequest(revision, { tags: "follow" }));
        expect(f.gitOps.pushToTarget).toHaveBeenCalledExactlyOnceWith({
            branch: "main",
            expectedOid: OID,
            remote: "origin",
            remoteBranch: "main",
            setUpstream: false,
            trackingRef: "refs/remotes/origin/main",
            tags: "follow",
            serverOid: TRACKING,
        });
        expect(panel.disposed).toBe(true);
        expect(f.refresh).toHaveBeenCalledOnce();
        expect(mocks.info).toHaveBeenCalledWith("Pushed main");
    });

    it("sets the upstream when the branch has none", async () => {
        const f = fixture(branchState({ upstream: undefined }));
        const panel = await openReady(f);
        const state = states(panel).at(-1)!;
        expect(state.setUpstream).toBe(true);
        await panel.receive(pushRequest(state.revision));
        expect(f.gitOps.pushToTarget).toHaveBeenCalledWith(
            expect.objectContaining({ setUpstream: true }),
        );
    });

    it("reloads instead of pushing a request for another revision or target", async () => {
        const f = fixture();
        const panel = await openReady(f);
        const { revision } = states(panel).at(-1)!;
        await panel.receive(pushRequest(revision, { remoteBranch: "other" }));
        await panel.receive(pushRequest(revision + 5));
        expect(f.gitOps.pushToTarget).not.toHaveBeenCalled();
        expect(panel.messages.at(-1)).toMatchObject({
            type: "state",
            error: "The branch or its push target changed since the dialog read them. Review the commits and push again.",
        });
    });

    it("force-pushes only after a confirmation naming the branch, the commit and the lease", async () => {
        const f = fixture();
        const panel = await openReady(f, { force: true });
        const { revision, force } = states(panel).at(-1)!;
        expect(force).toBe(true);
        mocks.warning.mockResolvedValueOnce(undefined);
        await panel.receive(pushRequest(revision, { force: true }));
        expect(f.gitOps.pushToTarget).not.toHaveBeenCalled();
        expect(mocks.warning).toHaveBeenCalledWith(
            "Force push main to origin/main?",
            expect.objectContaining({
                modal: true,
                detail: expect.stringMatching(
                    /set to aaaaaaaa with --force-with-lease.*at bbbbbbbb/,
                ),
            }),
            "Force Push",
        );
        mocks.warning.mockResolvedValueOnce("Force Push");
        await panel.receive(pushRequest(revision, { force: true }));
        expect(f.gitOps.pushToTarget).toHaveBeenCalledWith(
            expect.objectContaining({ forceWithLease: { expectedOid: TRACKING } }),
        );
    });

    it("refuses a force push to a branch the remote is not known to have", async () => {
        const f = fixture();
        const panel = await openReady(f);
        await panel.receive({ type: "setTarget", remote: "origin", remoteBranch: "brand-new" });
        const { revision } = states(panel).at(-1)!;
        await panel.receive(pushRequest(revision, { remoteBranch: "brand-new", force: true }));
        expect(mocks.warning).not.toHaveBeenCalled();
        expect(f.gitOps.pushToTarget).not.toHaveBeenCalled();
        expect(panel.messages.at(-1)).toEqual({
            type: "error",
            message:
                "origin/brand-new is not known to exist on the remote, so there is nothing to force-push over.",
        });
    });

    it("keeps the dialog open with the error when the push fails", async () => {
        const f = fixture();
        f.gitOps.pushToTarget.mockRejectedValueOnce(new Error("pre-push hook declined"));
        const panel = await openReady(f);
        const { revision } = states(panel).at(-1)!;
        await panel.receive(pushRequest(revision));
        expect(mocks.error).toHaveBeenCalledWith("Push failed: pre-push hook declined");
        expect(panel.disposed).toBe(false);
        expect(panel.messages.slice(-3)).toEqual([
            { type: "pushing", pushing: true },
            { type: "pushing", pushing: false },
            { type: "error", message: "Push failed: pre-push hook declined" },
        ]);
        expect(f.refresh).not.toHaveBeenCalled();
    });

    it("offers Rebase and Push only for the checked-out branch's own upstream", async () => {
        const f = fixture();
        f.gitOps.pushToTarget.mockRejectedValue(new Error("rejected (non-fast-forward)"));
        const panel = await openReady(f);
        await panel.receive({ type: "setTarget", remote: "fork", remoteBranch: "main" });
        await panel.receive(pushRequest(states(panel).at(-1)!.revision, { remote: "fork" }));
        expect(mocks.rebaseOffer).not.toHaveBeenCalled();
        await panel.receive({ type: "setTarget", remote: "origin", remoteBranch: "main" });
        mocks.rebaseOffer.mockResolvedValueOnce(true);
        await panel.receive(pushRequest(states(panel).at(-1)!.revision));
        expect(mocks.rebaseOffer).toHaveBeenCalledOnce();
        expect(panel.disposed).toBe(true);
    });

    it("reloads the review, with no second failure, when the checkout changed before Rebase and Push", async () => {
        const f = fixture();
        f.gitOps.pushToTarget.mockRejectedValue(new Error("rejected (non-fast-forward)"));
        f.gitOps.pullRebaseCheckedOut.mockResolvedValueOnce(undefined);
        mocks.rebaseOffer.mockImplementationOnce(
            async (
                _error: unknown,
                _gitOps: unknown,
                _retry: unknown,
                options: { rebase: () => Promise<void> },
            ) => {
                try {
                    await options.rebase();
                    return true;
                } catch {
                    return false;
                }
            },
        );
        const panel = await openReady(f);
        const reads = f.gitOps.readPushBranchState.mock.calls.length;
        await panel.receive(pushRequest(states(panel).at(-1)!.revision));
        expect(mocks.error).not.toHaveBeenCalled();
        expect(panel.disposed).toBe(false);
        expect(f.gitOps.readPushBranchState.mock.calls.length).toBeGreaterThan(reads);
    });

    it("retries with the tip the rebase made, and reloads when that retry fails", async () => {
        const f = fixture();
        f.gitOps.pushToTarget.mockRejectedValue(new Error("rejected (non-fast-forward)"));
        mocks.rebaseOffer.mockImplementationOnce(
            async (
                _error: unknown,
                _gitOps: unknown,
                retry: () => Promise<void>,
                options: { rebase: () => Promise<void> },
            ) => {
                try {
                    await options.rebase();
                    await retry();
                    return true;
                } catch {
                    return false;
                }
            },
        );
        const panel = await openReady(f);
        const reads = f.gitOps.readPushBranchState.mock.calls.length;
        await panel.receive(pushRequest(states(panel).at(-1)!.revision));
        expect(f.gitOps.pushToTarget).toHaveBeenLastCalledWith(
            expect.objectContaining({ expectedOid: REBASED }),
        );
        expect(f.gitOps.resolveCommitObjectId).not.toHaveBeenCalled();
        expect(mocks.error).not.toHaveBeenCalled();
        expect(panel.disposed).toBe(false);
        expect(f.gitOps.readPushBranchState.mock.calls.length).toBeGreaterThan(reads);
    });

    it("still reports a push that failed for a tag when its upstream could not be set either", async () => {
        const f = fixture(branchState({ upstream: undefined }));
        f.gitOps.pushToTarget.mockRejectedValueOnce(
            new PushUpstreamNotSetError(
                "main",
                new Error("config locked"),
                new Error("! [rejected] v1 -> v1 (already exists)"),
            ),
        );
        const panel = await openReady(f);
        await panel.receive(pushRequest(states(panel).at(-1)!.revision));
        expect(mocks.warning).toHaveBeenCalledWith(
            "Pushed main, but setting its upstream failed: config locked",
        );
        expect(mocks.error).toHaveBeenCalledWith(
            "Push failed: ! [rejected] v1 -> v1 (already exists)",
        );
        expect(panel.disposed).toBe(false);
    });

    it("keeps the latest Push of a repository when an earlier one's root read ends last", async () => {
        const f = fixture();
        let finishRoot!: (root: string) => void;
        f.gitOps.getExactRepositoryRoot.mockImplementationOnce(
            () => new Promise<string>((resolve) => (finishRoot = resolve)),
        );
        const older = openPushDialog({ gitOps: f.ops, branch: "main", refresh: f.refresh });
        f.gitOps.readPushBranchState.mockResolvedValueOnce(branchState({ branch: "feature" }));
        await openPushDialog({ gitOps: f.ops, branch: "feature", refresh: f.refresh });
        finishRoot("/repo-a");
        await older;

        expect(mocks.panels).toHaveLength(1);
        await mocks.panels[0]!.receive({ type: "ready" });
        expect(states(mocks.panels[0]!).at(-1)?.branch).toBe("feature");
    });

    it("shows nothing for an opening a later Push of the repository overtook", async () => {
        const f = fixture();
        let finishMain!: (state: PushBranchState) => void;
        f.gitOps.readPushBranchState.mockImplementationOnce(
            () => new Promise<PushBranchState>((resolve) => (finishMain = resolve)),
        );
        const opening = openPushDialog({ gitOps: f.ops, branch: "main", refresh: f.refresh });
        await vi.waitFor(() => expect(finishMain).toBeDefined());
        f.gitOps.readPushBranchState.mockResolvedValueOnce(branchState({ branch: "feature" }));
        await openPushDialog({ gitOps: f.ops, branch: "feature", refresh: f.refresh });
        finishMain(branchState());
        await opening;

        expect(mocks.panels).toHaveLength(1);
        const panel = mocks.panels[0]!;
        await panel.receive({ type: "ready" });
        expect(states(panel).at(-1)?.branch).toBe("feature");
    });

    it("counts a push whose upstream could not be set as pushed, and says so", async () => {
        const f = fixture(branchState({ upstream: undefined }));
        f.gitOps.pushToTarget.mockRejectedValueOnce(
            new PushUpstreamNotSetError("main", new Error("config locked")),
        );
        const panel = await openReady(f);
        await panel.receive(pushRequest(states(panel).at(-1)!.revision));
        expect(mocks.warning).toHaveBeenCalledWith(
            "Pushed main, but setting its upstream failed: config locked",
        );
        expect(panel.disposed).toBe(true);
    });

    it("checks the checkout again with the rebase, in the turn the caller gave it", async () => {
        const f = fixture();
        f.gitOps.pushToTarget.mockRejectedValue(new Error("rejected (non-fast-forward)"));
        const inTurn = vi.fn(async (run: () => Promise<void>) => run());
        await openPushDialog({ gitOps: f.ops, refresh: f.refresh, inTurn });
        const panel = mocks.panels.at(-1)!;
        await panel.receive({ type: "ready" });
        await panel.receive(pushRequest(states(panel).at(-1)!.revision));
        const options = mocks.rebaseOffer.mock.calls[0]?.[3] as {
            inTurn: typeof inTurn;
            rebase: () => Promise<void>;
        };
        expect(options.inTurn).toBe(inTurn);
        await options.rebase();
        expect(f.gitOps.pullRebaseCheckedOut).toHaveBeenCalledWith(
            "main",
            expect.objectContaining({ remote: "origin", remoteBranch: "main" }),
            OID,
        );
        f.gitOps.pullRebaseCheckedOut.mockResolvedValueOnce(undefined);
        await expect(options.rebase()).rejects.toThrow("Branch main moved");
    });

    it("names the commits a force push removes in its question", async () => {
        const f = fixture();
        f.gitOps.readRemovedCommits.mockResolvedValue({
            commits: [commitRow(9), commitRow(8)],
            hasMore: false,
        });
        const panel = await openReady(f, { force: true });
        const state = states(panel).at(-1)!;
        expect(state.removed.map((commit) => commit.subject)).toEqual(["commit 9", "commit 8"]);
        mocks.warning.mockResolvedValueOnce(undefined);
        await panel.receive(pushRequest(state.revision, { force: true }));
        expect(mocks.warning).toHaveBeenCalledWith(
            "Force push main to origin/main?",
            expect.objectContaining({
                detail: expect.stringContaining(
                    "Commits on origin/main that it removes:\n" +
                        `${commitRow(9).hash.slice(0, 8)} commit 9\n` +
                        `${commitRow(8).hash.slice(0, 8)} commit 8`,
                ),
            }),
            "Force Push",
        );
        expect(panel.messages.at(-1)).toEqual({ type: "pushing", pushing: false });
    });

    it("holds every other request and a reopening while the force question is open", async () => {
        const f = fixture();
        const panel = await openReady(f, { force: true });
        const { revision } = states(panel).at(-1)!;
        let answer!: (value: string | undefined) => void;
        mocks.warning.mockImplementationOnce(
            () => new Promise<string | undefined>((resolve) => (answer = resolve)),
        );
        const pushing = panel.receive(pushRequest(revision, { force: true }));
        await vi.waitFor(() => expect(answer).toBeDefined());
        await panel.receive({ type: "setTarget", remote: "fork", remoteBranch: "main" });
        // An entry point reopens the dialog while the question is open; the push keeps it.
        await openPushDialog({ gitOps: f.ops, refresh: f.refresh });
        expect(f.gitOps.readPushTarget).toHaveBeenCalledTimes(1);
        answer("Force Push");
        await pushing;
        expect(f.gitOps.pushToTarget).toHaveBeenCalledWith(
            expect.objectContaining({
                remote: "origin",
                forceWithLease: { expectedOid: TRACKING },
            }),
        );
    });

    it("drops a reload answer for a session an entry point replaced meanwhile", async () => {
        const f = fixture();
        const panel = await openReady(f);
        f.gitOps.readPushBranchState.mockImplementation(async (branch?: string) =>
            branchState({ branch: branch ?? "main" }),
        );
        let answer!: (state: PushBranchState) => void;
        f.gitOps.readPushBranchState.mockImplementationOnce(
            () => new Promise<PushBranchState | undefined>((resolve) => (answer = resolve)),
        );
        const reloading = panel.receive({ type: "reload" });
        await vi.waitFor(() => expect(answer).toBeDefined());
        await openPushDialog({ gitOps: f.ops, branch: "feature", refresh: f.refresh });
        await vi.waitFor(() => expect(states(panel).at(-1)?.branch).toBe("feature"));
        answer(branchState());
        await reloading;
        expect(states(panel).at(-1)?.branch).toBe("feature");
    });

    it("tells the webview the push ended even when the push path itself throws", async () => {
        const f = fixture();
        f.gitOps.pushToTarget.mockRejectedValue(new Error("rejected (non-fast-forward)"));
        const panel = await openReady(f);
        f.gitOps.readCheckedOutBranch.mockRejectedValueOnce(new Error("git could not start"));
        await panel.receive(pushRequest(states(panel).at(-1)!.revision));
        expect(panel.messages.slice(-2)).toEqual([
            { type: "pushing", pushing: false },
            { type: "error", message: "git could not start" },
        ]);
    });

    it("closes on Cancel", async () => {
        const f = fixture();
        const panel = await openReady(f);
        await panel.receive({ type: "cancel" });
        expect(panel.disposed).toBe(true);
    });
});
