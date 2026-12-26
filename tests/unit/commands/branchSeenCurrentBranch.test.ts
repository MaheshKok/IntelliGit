import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch } from "../../../src/types";

const mocks = vi.hoisted(() => ({
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showTimedInformationMessage: vi.fn(),
    showTimedWarningMessage: vi.fn(),
}));

vi.mock("vscode", () => ({
    l10n: {
        t: (message: string, args?: Record<string, unknown>) =>
            args
                ? message.replace(/\{(\w+)\}/g, (_match, key: string) => String(args[key] ?? ""))
                : message,
    },
    window: {
        showErrorMessage: mocks.showErrorMessage,
        showWarningMessage: mocks.showWarningMessage,
        showInformationMessage: vi.fn(),
    },
    commands: { executeCommand: vi.fn() },
    ProgressLocation: { Notification: 15 },
}));

vi.mock("../../../src/utils/notifications", () => ({
    runWithNotificationProgress: async (_label: string, task: () => Promise<void>) => task(),
    showTimedInformationMessage: mocks.showTimedInformationMessage,
    showTimedWarningMessage: mocks.showTimedWarningMessage,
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

/** The Git a command ran, and whether it held the repository lock then. */
interface Call {
    args: string[];
    locked: boolean;
}

/** Branch commands on a repository where `checkedOut` is the branch Git has checked out. */
function setup(checkedOut: string) {
    const repo = { checkedOut, locked: false, calls: [] as Call[] };
    const run = vi.fn(async (args: string[]) => {
        repo.calls.push({ args, locked: repo.locked });
        if (args[0] === "branch" && args[1] === "--show-current") return `${repo.checkedOut}\n`;
        if (args[1] === "--abbrev-ref=strict") return `${args[2].replace("refs/heads/", "")}\n`;
        return "";
    });
    const executor = {
        run,
        runWithinMutationGate: async <T>(task: (gated: typeof run) => Promise<T>) => {
            repo.locked = true;
            try {
                return await task(run);
            } finally {
                repo.locked = false;
            }
        },
    };
    const refreshRepository = vi.fn(async () => undefined);
    const entries = createBranchCommands({
        executor,
        gitOps: {
            getConflictFilesDetailed: vi.fn(async () => []),
            getGitDirectories: async () => ({ root: "/repo", gitDir: "/repo/.git" }),
        },
        changelists: { connect: async () => undefined, get: () => ({}) },
        getCurrentBranchName: () => checkedOut || undefined,
        getCurrentBranches: () => [FEATURE],
        createWorktree: vi.fn(async () => undefined),
        openConflictSession: vi.fn(async () => undefined),
        refreshConflictUi: vi.fn(async () => undefined),
        refreshRepository,
    } as never);
    const invoke = (id: string, seenCurrentBranch?: string) => {
        const entry = entries.find((candidate) => candidate.id === id);
        if (!entry) throw new Error(`${id} is no longer registered`);
        return entry.handler({
            branch: FEATURE,
            ...(seenCurrentBranch === undefined ? {} : { seenCurrentBranch }),
        });
    };
    const ran = (command: string) => repo.calls.filter((call) => call.args[0] === command);
    return { repo, invoke, ran, refreshRepository };
}

const COMMANDS = [
    ["Merge into Current", "intelligit.mergeIntoCurrent", "merge"],
    ["Rebase Current Onto", "intelligit.rebaseCurrentOnto", "rebase"],
] as const;

// The menu names the current branch in these actions; Git acts on the one checked out.
describe("branch menu actions on the current branch the menu named (#591)", () => {
    let meanwhile: (() => void) | undefined;

    beforeEach(() => {
        vi.clearAllMocks();
        meanwhile = undefined;
        mocks.showWarningMessage.mockImplementation(
            async (_message: string, ...rest: unknown[]) => {
                meanwhile?.();
                return rest.find((item) => typeof item === "string");
            },
        );
    });

    it.each(COMMANDS)(
        "%s runs on that branch and checks it again under the lock",
        async (_name, id, command) => {
            const { invoke, ran, repo } = setup("main");
            await invoke(id, "main");

            expect(ran(command)).toEqual([{ args: expect.any(Array), locked: true }]);
            const checks = repo.calls.filter((call) => call.args[0] === "branch");
            expect(checks.map((call) => call.locked)).toEqual([false, true]);
            expect(repo.calls.indexOf(checks[1])).toBeLessThan(repo.calls.indexOf(ran(command)[0]));
            expect(mocks.showTimedWarningMessage).not.toHaveBeenCalled();
        },
    );

    it.each(COMMANDS)(
        "%s refuses without asking when another branch is checked out",
        async (_name, id, command) => {
            const { invoke, ran, refreshRepository } = setup("release");
            await invoke(id, "main");

            expect(mocks.showTimedWarningMessage).toHaveBeenCalledExactlyOnceWith(
                "'release' is checked out now, not 'main' as the menu showed, so nothing was changed.",
            );
            expect(mocks.showWarningMessage).not.toHaveBeenCalled();
            expect(ran(command)).toEqual([]);
            expect(refreshRepository).not.toHaveBeenCalled();
        },
    );

    it.each(COMMANDS)(
        "%s refuses under the lock when another branch is checked out while it asks",
        async (_name, id, command) => {
            const { invoke, ran, repo, refreshRepository } = setup("main");
            meanwhile = () => (repo.checkedOut = "release");
            await invoke(id, "main");

            expect(mocks.showWarningMessage).toHaveBeenCalledOnce();
            expect(mocks.showTimedWarningMessage).toHaveBeenCalledExactlyOnceWith(
                "'release' is checked out now, not 'main' as the menu showed, so nothing was changed.",
            );
            expect(ran(command)).toEqual([]);
            expect(mocks.showTimedInformationMessage).not.toHaveBeenCalled();
            expect(refreshRepository).not.toHaveBeenCalled();
        },
    );

    it.each(COMMANDS)(
        "%s calls a detached HEAD 'HEAD', as the menu does",
        async (_n, id, command) => {
            const detached = setup("");
            await detached.invoke(id, "");
            expect(detached.ran(command)).toHaveLength(1);

            const switched = setup("");
            await switched.invoke(id, "main");
            expect(mocks.showTimedWarningMessage).toHaveBeenCalledExactlyOnceWith(
                "'HEAD' is checked out now, not 'main' as the menu showed, so nothing was changed.",
            );
            expect(switched.ran(command)).toEqual([]);
        },
    );

    it.each(COMMANDS)(
        "%s without a menu acts on the branch checked out, as before",
        async (_name, id, command) => {
            const { invoke, ran } = setup("release");
            await invoke(id);

            expect(ran("branch")).toEqual([]);
            expect(ran(command)).toHaveLength(1);
            expect(mocks.showTimedWarningMessage).not.toHaveBeenCalled();
        },
    );
});
