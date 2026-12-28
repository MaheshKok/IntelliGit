import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const vscodeMock = vi.hoisted(() => ({
    showWarningMessage: vi.fn(),
    showOpenDialog: vi.fn(),
    showQuickPick: vi.fn(),
}));

vi.mock("vscode", () => ({
    l10n: {
        t: (message: string, args?: Record<string, unknown>) =>
            message.replace(/\{(\w+)\}/g, (_match, key: string) => String(args?.[key] ?? "")),
    },
    window: {
        showWarningMessage: vscodeMock.showWarningMessage,
        showOpenDialog: vscodeMock.showOpenDialog,
        showQuickPick: vscodeMock.showQuickPick,
    },
    Uri: {
        file: (fsPath: string) => ({ scheme: "file", fsPath }),
    },
}));

import type { LogQuery } from "../../../src/git/logQuery";
import {
    CommitLogFilterController,
    type CommitLogFilterGit,
} from "../../../src/views/commitLogFilters";
import {
    EMPTY_LOG_FILTERS,
    type CommitLogFilters,
    type LogFiltersInbound,
} from "../../../src/webviews/protocol/logFilters";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const NOW = Date.UTC(2026, 11, 27, 12, 0, 0);
const roots: string[] = [];

afterAll(async () => {
    await removeScratchDirectories(...roots);
});

function fakeGit(root = "/repo") {
    return {
        getLog: vi.fn(async () => []),
        getRecentAuthors: vi.fn(async () => [{ name: "Bob", email: "bob@example.test" }]),
        getUserIdentity: vi.fn(async () => ({ name: "Jane", email: "jane@example.test" })),
        getRepositoryRoot: vi.fn(async () => `${root}\n`),
    } satisfies CommitLogFilterGit;
}

function controllerWith(git: ReturnType<typeof fakeGit>) {
    const posted: LogFiltersInbound[] = [];
    const reload = vi.fn(async () => undefined);
    const invalidateDemand = vi.fn();
    const controller = new CommitLogFilterController({
        git: () => git,
        post: (message) => posted.push(message),
        reload,
        invalidateDemand,
        now: () => NOW,
    });
    return { controller, posted, reload, invalidateDemand };
}

function filters(overrides: Partial<CommitLogFilters>): CommitLogFilters {
    return { ...EMPTY_LOG_FILTERS, ...overrides };
}

/** The query the next page reads with, as `getLog` receives it. */
async function queryOfNextPage(
    controller: CommitLogFilterController,
    git: ReturnType<typeof fakeGit>,
): Promise<LogQuery | undefined> {
    controller.startFirstPage();
    await controller.readLog(500, undefined, undefined, 0);
    const options = git.getLog.mock.calls.at(-1)?.[4] as { query?: LogQuery } | undefined;
    return options?.query;
}

const originalPlatform = process.platform;

function pretendPlatform(value: NodeJS.Platform): void {
    Object.defineProperty(process, "platform", { value, configurable: true });
}

beforeEach(() => {
    vscodeMock.showWarningMessage.mockReset();
    vscodeMock.showOpenDialog.mockReset();
    vscodeMock.showQuickPick.mockReset();
});

afterEach(() => {
    pretendPlatform(originalPlatform);
});

describe("CommitLogFilterController", () => {
    it("reads exactly as before while no filter is set", async () => {
        const git = fakeGit();
        const { controller } = controllerWith(git);
        controller.startFirstPage();
        await controller.readLog(500, "refs/heads/main", "fix", 0);
        expect(git.getLog).toHaveBeenCalledWith(500, "refs/heads/main", "fix", 0);
        expect(controller.query()).toBeUndefined();
    });

    it("applies new filters: echoes them, drops the rows' check demand and reloads", async () => {
        const git = fakeGit();
        const { controller, posted, reload, invalidateDemand } = controllerWith(git);
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 0,
            filters: filters({ authors: [" Bob "], paths: ["src"] }),
        });
        expect(posted).toEqual([
            {
                type: "logFilters",
                epoch: 0,
                filters: filters({ authors: ["Bob"], paths: ["src"] }),
                reloads: true,
            },
        ]);
        expect(invalidateDemand).toHaveBeenCalledTimes(1);
        expect(reload).toHaveBeenCalledTimes(1);
        expect(await queryOfNextPage(controller, git)).toEqual({
            authors: ["Bob"],
            paths: ["src"],
        });
    });

    it("refuses filters that fail validation, and tells the webview what still holds", async () => {
        const git = fakeGit();
        const { controller, posted, reload } = controllerWith(git);
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 0,
            filters: filters({ paths: ["src"] }),
        });
        await expect(
            controller.handleMessage({
                type: "setLogFilters",
                epoch: 0,
                filters: filters({ paths: ["../outside"] }),
            }),
        ).rejects.toThrow("escaping repo root");
        expect(posted.at(-1)).toEqual({
            type: "logFilters",
            epoch: 0,
            filters: filters({ paths: ["src"] }),
        });
        expect(reload).toHaveBeenCalledTimes(1);
    });

    it("tells a reloaded webview the filters and epoch, even with no filter set", async () => {
        const { controller, posted } = controllerWith(fakeGit());
        controller.repost();
        expect(posted).toEqual([{ type: "logFilters", epoch: 0, filters: EMPTY_LOG_FILTERS }]);
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 0,
            filters: filters({ date: { kind: "preset", preset: "last24Hours" } }),
        });
        controller.repost();
        expect(posted.slice(-2)).toEqual([
            {
                type: "logFilters",
                epoch: 0,
                filters: filters({ date: { kind: "preset", preset: "last24Hours" } }),
                reloads: true,
            },
            {
                type: "logFilters",
                epoch: 0,
                filters: filters({ date: { kind: "preset", preset: "last24Hours" } }),
            },
        ]);
    });

    it("posts every repository switch, so a request from before the last one is refused", async () => {
        // A -> B -> A: neither switch had filters to clear, and each still names a new epoch.
        const { controller, posted, reload } = controllerWith(fakeGit());
        controller.reset();
        controller.reset();
        expect(posted, "two posts").toEqual([
            { type: "logFilters", epoch: 1, filters: EMPTY_LOG_FILTERS },
            { type: "logFilters", epoch: 2, filters: EMPTY_LOG_FILTERS },
        ]);
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 1,
            filters: filters({ date: { kind: "preset", preset: "last7Days" } }),
        });
        expect(reload).not.toHaveBeenCalled();
        expect(posted.at(-1)).toEqual({ type: "logFilters", epoch: 2, filters: EMPTY_LOG_FILTERS });
    });

    it("refuses a request sent before a repository switch and posts what holds instead", async () => {
        const git = fakeGit();
        const { controller, posted, reload } = controllerWith(git);
        controller.repost();
        const { epoch } = posted[0] as { epoch: number };
        controller.reset();
        await controller.handleMessage({
            type: "setLogFilters",
            epoch,
            filters: filters({ paths: ["src"] }),
        });
        expect(reload).not.toHaveBeenCalled();
        expect(posted.at(-1)).toEqual({
            type: "logFilters",
            epoch: epoch + 1,
            filters: EMPTY_LOG_FILTERS,
        });
        const posts = posted.length;
        await controller.handleMessage({ type: "pickLogPaths", epoch });
        expect(git.getRepositoryRoot).not.toHaveBeenCalled();
        expect(posted).toHaveLength(posts + 1);
        expect(await queryOfNextPage(controller, git)).toBeUndefined();
    });

    it("counts a preset back from each first page and keeps it for the pages after", async () => {
        const git = fakeGit();
        const { controller } = controllerWith(git);
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 0,
            filters: filters({ date: { kind: "preset", preset: "last7Days" } }),
        });
        const since = Math.floor((NOW - 7 * 24 * 60 * 60 * 1000) / 1000);
        expect(await queryOfNextPage(controller, git)).toEqual({ since });
        await controller.readLog(500, undefined, undefined, 500);
        expect(git.getLog.mock.calls.at(-1)?.[4]).toEqual(
            expect.objectContaining({ query: { since } }),
        );
    });

    it("turns a chosen range of instants into whole seconds", async () => {
        const git = fakeGit();
        const { controller } = controllerWith(git);
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 0,
            filters: filters({ date: { kind: "range", since: 1_000_999, until: 2_000_999 } }),
        });
        expect(await queryOfNextPage(controller, git)).toEqual({ since: 1_000, until: 2_000 });
    });

    it("stops the previous filtered read when a new first page starts", async () => {
        const git = fakeGit();
        const { controller } = controllerWith(git);
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 0,
            filters: filters({ paths: ["src"] }),
        });
        controller.startFirstPage();
        await controller.readLog(500, undefined, undefined, 0);
        const first = (git.getLog.mock.calls.at(-1)?.[4] as { signal: AbortSignal }).signal;
        expect(first.aborted).toBe(false);
        controller.startFirstPage();
        expect(first.aborted).toBe(true);
    });

    it("resolves me once to the user's name and email", async () => {
        const git = fakeGit();
        const { controller } = controllerWith(git);
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 0,
            filters: filters({ me: true }),
        });
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 0,
            filters: filters({ me: true, authors: ["Bob"] }),
        });
        expect(git.getUserIdentity).toHaveBeenCalledTimes(1);
        expect(await queryOfNextPage(controller, git)).toEqual({
            authors: ["Bob", "<jane@example.test>"],
            authorNames: ["Jane"],
        });
    });

    it("lets a change made while me is resolved win over me", async () => {
        const git = fakeGit();
        let answer!: (identity: { name: string; email: string }) => void;
        git.getUserIdentity.mockImplementationOnce(
            () => new Promise((resolve) => (answer = resolve)),
        );
        const { controller, posted, reload } = controllerWith(git);
        const choosingMe = controller.handleMessage({
            type: "setLogFilters",
            epoch: 0,
            filters: filters({ me: true }),
        });
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 0,
            filters: EMPTY_LOG_FILTERS,
        });
        answer({ name: "Jane", email: "jane@example.test" });
        await choosingMe;
        expect(posted).toEqual([
            { type: "logFilters", epoch: 0, filters: EMPTY_LOG_FILTERS, reloads: true },
        ]);
        expect(reload).toHaveBeenCalledTimes(1);
        expect(await queryOfNextPage(controller, git)).toBeUndefined();
    });

    it("drops me and applies the other filters when the user's identity cannot be read", async () => {
        const git = fakeGit();
        const { controller, posted, reload } = controllerWith(git);
        git.getUserIdentity.mockRejectedValueOnce(new Error("config unreadable"));
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 0,
            filters: filters({ me: true, authors: ["Bob"], paths: ["docs"] }),
        });
        expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith(
            "Set user.name or user.email in your Git config to show your own commits.",
        );
        expect(posted.at(-1)).toEqual({
            type: "logFilters",
            epoch: 0,
            filters: filters({ authors: ["Bob"], paths: ["docs"] }),
            reloads: true,
        });
        expect(reload).toHaveBeenCalledTimes(1);
    });

    it("drops me with a warning when no Git user is configured, never listing everyone", async () => {
        const git = fakeGit();
        git.getUserIdentity.mockResolvedValue(null as never);
        const { controller, posted } = controllerWith(git);
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 0,
            filters: filters({ me: true }),
        });
        expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith(
            "Set user.name or user.email in your Git config to show your own commits.",
        );
        expect(posted).toEqual([
            { type: "logFilters", epoch: 0, filters: EMPTY_LOG_FILTERS, reloads: true },
        ]);
        expect(await queryOfNextPage(controller, git)).toBeUndefined();
    });

    it("answers the User menu with the recent authors and the user", async () => {
        const git = fakeGit();
        const { controller, posted } = controllerWith(git);
        await controller.handleMessage({ type: "requestLogAuthors", requestId: 7 });
        expect(posted).toEqual([
            {
                type: "logAuthors",
                requestId: 7,
                authors: [{ name: "Bob", email: "bob@example.test" }],
                me: { name: "Jane", email: "jane@example.test" },
            },
        ]);
        expect(git.getRecentAuthors.mock.calls[0]?.[0]).toBeInstanceOf(AbortSignal);
    });

    it("says so when the authors cannot be read", async () => {
        const git = fakeGit();
        git.getRecentAuthors.mockRejectedValue(new Error("boom"));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const { controller, posted } = controllerWith(git);
        await controller.handleMessage({ type: "requestLogAuthors", requestId: 3 });
        warn.mockRestore();
        expect(posted).toEqual([
            { type: "logAuthors", requestId: 3, authors: [], me: null, failed: true },
        ]);
    });

    it("drops the answer of an authors read that a newer request replaced", async () => {
        const git = fakeGit();
        let release!: () => void;
        git.getRecentAuthors.mockImplementationOnce(
            (signal?: AbortSignal) =>
                new Promise((resolve, reject) => {
                    release = () => resolve([]);
                    signal?.addEventListener("abort", () =>
                        reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
                    );
                }),
        );
        const { controller, posted } = controllerWith(git);
        const first = controller.handleMessage({ type: "requestLogAuthors", requestId: 1 });
        await controller.handleMessage({ type: "requestLogAuthors", requestId: 2 });
        release();
        await first;
        expect(posted.map((message) => "requestId" in message && message.requestId)).toEqual([2]);
    });

    it("clears everything on a repository switch and ignores answers for the old one", async () => {
        const git = fakeGit();
        let release!: () => void;
        git.getRecentAuthors.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = () => resolve([]);
                }),
        );
        const { controller, posted } = controllerWith(git);
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 0,
            filters: filters({ me: true, paths: ["src"] }),
        });
        const answer = controller.handleMessage({ type: "requestLogAuthors", requestId: 1 });
        controller.reset();
        release();
        await answer;
        expect(posted.at(-1)).toEqual({ type: "logFilters", epoch: 1, filters: EMPTY_LOG_FILTERS });
        expect(posted.some((message) => message.type === "logAuthors")).toBe(false);
        expect(await queryOfNextPage(controller, git)).toBeUndefined();
        // "Me" is read again for the next repository.
        const identityReads = git.getUserIdentity.mock.calls.length;
        await controller.handleMessage({
            type: "setLogFilters",
            epoch: 1,
            filters: filters({ me: true }),
        });
        expect(git.getUserIdentity).toHaveBeenCalledTimes(identityReads + 1);
    });

    describe("picking paths", () => {
        beforeEach(() => pretendPlatform("darwin"));

        async function repository(): Promise<string> {
            const root = await realpath(await mkdtemp(path.join(tmpdir(), "intelligit-paths-")));
            roots.push(root);
            await mkdir(path.join(root, "src", "views"), { recursive: true });
            return root;
        }

        const file = (fsPath: string) => ({ scheme: "file", fsPath });

        it("adds the picked files and folders as repository paths, once each", async () => {
            // macOS's dialog picks files and folders together, so nothing is asked first.
            pretendPlatform("darwin");
            const root = await repository();
            const git = fakeGit(root);
            const { controller, posted, reload } = controllerWith(git);
            await controller.handleMessage({
                type: "setLogFilters",
                epoch: 0,
                filters: filters({ paths: ["src"] }),
            });
            vscodeMock.showOpenDialog.mockResolvedValue([
                file(path.join(root, "src", "views")),
                file(path.join(root, "src")),
                file(root),
            ]);
            await controller.handleMessage({ type: "pickLogPaths", epoch: 0 });
            expect(vscodeMock.showOpenDialog).toHaveBeenCalledWith(
                expect.objectContaining({
                    canSelectFiles: true,
                    canSelectFolders: true,
                    canSelectMany: true,
                    defaultUri: file(root),
                }),
            );
            expect(posted.at(-1)).toEqual({
                type: "logFilters",
                epoch: 0,
                filters: filters({ paths: ["src", "src/views"] }),
                reloads: true,
            });
            expect(reload).toHaveBeenCalledTimes(2);
            expect(vscodeMock.showWarningMessage).not.toHaveBeenCalled();
            expect(vscodeMock.showQuickPick).not.toHaveBeenCalled();
        });

        for (const platform of ["win32", "linux"] as const) {
            it(`asks for files or folders first on ${platform}, whose dialog cannot pick both`, async () => {
                pretendPlatform(platform);
                const root = await repository();
                const { controller, posted } = controllerWith(fakeGit(root));
                const choose = (label: string) =>
                    vscodeMock.showQuickPick.mockImplementationOnce(
                        async (items: readonly { label: string }[]) =>
                            items.find((item) => item.label === label),
                    );

                choose("Files");
                vscodeMock.showOpenDialog.mockResolvedValueOnce(undefined);
                await controller.handleMessage({ type: "pickLogPaths", epoch: 0 });
                expect(vscodeMock.showOpenDialog).toHaveBeenLastCalledWith(
                    expect.objectContaining({ canSelectFiles: true, canSelectFolders: false }),
                );

                choose("Folders");
                vscodeMock.showOpenDialog.mockResolvedValueOnce([
                    file(path.join(root, "src", "views")),
                ]);
                await controller.handleMessage({ type: "pickLogPaths", epoch: 0 });
                expect(vscodeMock.showOpenDialog).toHaveBeenLastCalledWith(
                    expect.objectContaining({ canSelectFiles: false, canSelectFolders: true }),
                );
                expect(posted.at(-1)).toEqual({
                    type: "logFilters",
                    epoch: 0,
                    filters: filters({ paths: ["src/views"] }),
                    reloads: true,
                });
            });
        }

        it("opens no dialog when the files-or-folders question is dismissed", async () => {
            pretendPlatform("win32");
            const root = await repository();
            const { controller, posted } = controllerWith(fakeGit(root));
            vscodeMock.showQuickPick.mockResolvedValueOnce(undefined);
            await controller.handleMessage({ type: "pickLogPaths", epoch: 0 });
            expect(vscodeMock.showQuickPick).toHaveBeenCalledTimes(1);
            expect(vscodeMock.showOpenDialog).not.toHaveBeenCalled();
            expect(posted).toEqual([]);
        });

        it("asks nothing for a repository switched away from while its root was read", async () => {
            pretendPlatform("win32");
            const root = await repository();
            const git = fakeGit(root);
            let resolveRoot: (value: string) => void = () => {};
            git.getRepositoryRoot.mockImplementationOnce(
                () => new Promise<string>((resolve) => (resolveRoot = resolve)),
            );
            const { controller, posted } = controllerWith(git);
            const picking = controller.handleMessage({ type: "pickLogPaths", epoch: 0 });
            await vi.waitFor(() => expect(git.getRepositoryRoot).toHaveBeenCalled());
            controller.reset();
            resolveRoot(`${root}\n`);
            await picking;
            expect(vscodeMock.showQuickPick).not.toHaveBeenCalled();
            expect(vscodeMock.showOpenDialog).not.toHaveBeenCalled();
            expect(posted).toEqual([{ type: "logFilters", epoch: 1, filters: EMPTY_LOG_FILTERS }]);
        });

        it("warns about a pick outside the repository and adds nothing for it", async () => {
            pretendPlatform("darwin");
            const root = await repository();
            const git = fakeGit(root);
            const { controller, posted, reload } = controllerWith(git);
            vscodeMock.showOpenDialog.mockResolvedValue([file(path.dirname(root))]);
            await controller.handleMessage({ type: "pickLogPaths", epoch: 0 });
            expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith(
                "Only files and folders inside the repository can filter its log.",
            );
            expect(posted).toEqual([]);
            expect(reload).not.toHaveBeenCalled();
        });

        it("leaves out a picked name the filter could not send back", async () => {
            const root = await repository();
            const { controller, posted, reload } = controllerWith(fakeGit(root));
            vscodeMock.showOpenDialog.mockResolvedValue([
                file(path.join(root, "line\nbreak")),
                file(path.join(root, "src")),
            ]);
            await controller.handleMessage({ type: "pickLogPaths", epoch: 0 });
            expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith(
                "Paths with line breaks can't filter the log.",
            );
            expect(posted.at(-1)).toEqual({
                type: "logFilters",
                epoch: 0,
                filters: filters({ paths: ["src"] }),
                reloads: true,
            });
            expect(reload).toHaveBeenCalledTimes(1);
        });

        it("leaves the filters alone when the picker is dismissed", async () => {
            pretendPlatform("darwin");
            const root = await repository();
            const { controller, posted } = controllerWith(fakeGit(root));
            vscodeMock.showOpenDialog.mockResolvedValue(undefined);
            await controller.handleMessage({ type: "pickLogPaths", epoch: 0 });
            expect(posted).toEqual([]);
        });
    });
});
