import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
    window: { showInformationMessage: vi.fn(), showErrorMessage: vi.fn() },
    l10n: {
        t: (message: string, args?: Record<string, unknown>) =>
            message.replace(/\{(\w+)\}/g, (_match, key: string) => String(args?.[key] ?? "")),
    },
}));

import type { CompareFileEntry, CompareFileList } from "../../../src/git/compareFiles";
import {
    CommitCompareFiles,
    type CommitCompareFilesGit,
    type CompareFilesIconTheme,
    type CompareFilesSubject,
} from "../../../src/views/commitCompareFiles";
import type { RevisionPairFileDiff } from "../../../src/services/diffService";
import type {
    CommitCompareFilesState,
    CommitCompareInbound,
} from "../../../src/webviews/protocol/commitCompare";

const SELECTED = "1".repeat(40);
const CURRENT = "2".repeat(40);
const BASE = "3".repeat(40);
const MOVED = "4".repeat(40);

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
        resolve = res;
    });
    return { promise, resolve };
}

async function flush(): Promise<void> {
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

function entry(path: string, extra: Partial<CompareFileEntry> = {}): CompareFileEntry {
    return { path, status: "M", ...extra };
}

function listOf(...files: CompareFileEntry[]): CompareFileList {
    return { files, truncated: false, renameDetectionSkipped: false };
}

function createGit(lists: Record<string, CompareFileList>) {
    const git = {
        resolveCommitObjectId: vi.fn(async (ref: string) => (ref === "HEAD" ? CURRENT : SELECTED)),
        getMergeBase: vi.fn(
            async (_left: string, _right: string, _signal?: AbortSignal) =>
                BASE as string | undefined,
        ),
        getCompareFiles: vi.fn(async (_base: string, tip: string, _signal?: AbortSignal) => {
            const list = lists[tip];
            if (!list) throw new Error(`no list for ${tip}`);
            return list;
        }),
        getCompareFileStats: vi.fn(
            async (
                _base: string,
                _tip: string,
                entries: readonly CompareFileEntry[],
                _signal?: AbortSignal,
            ) =>
                new Map(
                    entries.map((file, index) => [
                        file.path,
                        { additions: index + 1, deletions: 1 },
                    ]),
                ),
        ),
        getGitDirectories: vi.fn(async () => ({
            root: "/repo",
            gitDir: "/repo/.git",
            commonDir: "/repo/.git",
        })),
        getFileContentAtRef: vi.fn(async () => ""),
        deriveFor: vi.fn((_root: string): unknown => undefined),
    };
    // The repository-bound facade a diff reads through; here the same fake.
    git.deriveFor.mockImplementation(() => git);
    return { git, facade: git as unknown as CommitCompareFilesGit };
}

function setup(
    lists: Record<string, CompareFileList> = {
        [SELECTED]: listOf(
            entry("src/a.ts"),
            entry("src/new.ts", { status: "R", oldPath: "src/old.ts" }),
        ),
        [CURRENT]: listOf(entry("main-only.txt", { status: "A" })),
    },
    iconTheme?: CompareFilesIconTheme,
) {
    const { git, facade } = createGit(lists);
    const posted: CommitCompareInbound[] = [];
    let subject: CompareFilesSubject | undefined = {
        selectedRef: "refs/heads/feature",
        selectedLabel: "feature",
        currentLabel: "main",
        direction: "selected",
        tips: { selected: SELECTED, current: CURRENT },
    };
    const openDiff = vi.fn(
        async (_request: RevisionPairFileDiff, _git: CommitCompareFilesGit) => undefined,
    );
    const log = vi.fn();
    const files = new CommitCompareFiles({
        git: () => facade,
        post: (message) => posted.push(message),
        subject: () => subject,
        openDiff,
        log,
        ...(iconTheme && { iconTheme: () => iconTheme }),
    });
    return {
        files,
        git,
        posted,
        openDiff,
        log,
        setSubject(next: Partial<CompareFilesSubject> | undefined) {
            subject =
                next === undefined ? undefined : { ...(subject as CompareFilesSubject), ...next };
        },
        last(): Extract<CommitCompareInbound, { type: "setCompareFiles" }> {
            const found = posted.filter((message) => message.type === "setCompareFiles").at(-1);
            if (!found || found.type !== "setCompareFiles") throw new Error("nothing posted");
            return found;
        },
    };
}

function listed(
    state: CommitCompareFilesState,
): Extract<CommitCompareFilesState, { kind: "listed" }> {
    if (state.kind !== "listed") throw new Error(`expected a list, got ${state.kind}`);
    return state;
}

describe("CommitCompareFiles", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("reads nothing until the open Files view asks for its list", async () => {
        const { files, git, posted } = setup();
        files.update();
        files.request();
        files.setOpen(true);
        await flush();
        expect(posted).toEqual([]);
        expect(git.getMergeBase).not.toHaveBeenCalled();

        files.request();
        await flush();
        expect(git.getMergeBase).toHaveBeenCalledWith(SELECTED, CURRENT, expect.any(AbortSignal));
        expect(git.getCompareFiles).toHaveBeenCalledWith(BASE, SELECTED, expect.any(AbortSignal));
        expect(
            posted.map((message) => message.type === "setCompareFiles" && message.files.kind),
        ).toEqual(["loading", "listed"]);
    });

    it("lists the selected side against the merge base, and the current side after a swap", async () => {
        const { files, git, last, setSubject } = setup();
        files.setOpen(true);
        files.request();
        await flush();
        const selected = last();
        expect(selected.direction).toBe("selected");
        expect(listed(selected.files)).toMatchObject({
            base: BASE,
            truncated: false,
            files: [
                { path: "src/a.ts", status: "M" },
                { path: "src/new.ts", oldPath: "src/old.ts", status: "R" },
            ],
        });

        setSubject({ direction: "current" });
        files.update();
        expect(last().files.kind).toBe("loading");
        await flush();
        expect(last().direction).toBe("current");
        expect(listed(last().files).files).toEqual([{ path: "main-only.txt", status: "A" }]);
        // Both directions share the merge base, read once.
        expect(git.getMergeBase).toHaveBeenCalledTimes(1);

        // Swapping back shows the cached list without asking Git again.
        setSubject({ direction: "selected" });
        files.update();
        expect(listed(last().files).files).toHaveLength(2);
        expect(git.getCompareFiles).toHaveBeenCalledTimes(2);
    });

    it("lists nothing for a side that is behind, without a diff", async () => {
        const { files, git, last } = setup();
        git.getMergeBase.mockResolvedValue(SELECTED);
        files.setOpen(true);
        files.request();
        await flush();
        expect(listed(last().files).files).toEqual([]);
        expect(git.getCompareFiles).not.toHaveBeenCalled();
    });

    it("says so when the branches share no history", async () => {
        const { files, git, last } = setup();
        git.getMergeBase.mockResolvedValue(undefined);
        files.setOpen(true);
        files.request();
        await flush();
        expect(last().files).toEqual({ kind: "unrelated" });
        expect(git.getCompareFiles).not.toHaveBeenCalled();
    });

    it("resolves both tips itself before the Log view did, and reports a missing branch", async () => {
        const { files, git, last, setSubject } = setup();
        setSubject({ tips: undefined });
        files.setOpen(true);
        files.request();
        await flush();
        expect(git.resolveCommitObjectId).toHaveBeenCalledWith("refs/heads/feature");
        expect(git.resolveCommitObjectId).toHaveBeenCalledWith("HEAD");
        expect(last().files.kind).toBe("listed");

        git.resolveCommitObjectId.mockImplementation(async (ref: string) =>
            ref === "HEAD" ? CURRENT : undefined,
        );
        setSubject({ direction: "current" });
        files.request();
        await flush();
        expect(last().files).toEqual({
            kind: "error",
            message: "Comparison closed: feature no longer exists.",
        });
    });

    it("keeps a list on screen while new tips are read, and re-reads only changed tips", async () => {
        const { files, git, posted, last, setSubject } = setup({
            [SELECTED]: listOf(entry("a.txt")),
            [MOVED]: listOf(entry("a.txt"), entry("b.txt")),
        });
        files.setOpen(true);
        files.request();
        await flush();
        const count = posted.length;
        files.update();
        await flush();
        expect(posted).toHaveLength(count);

        setSubject({ tips: { selected: MOVED, current: CURRENT } });
        files.update();
        expect(posted).toHaveLength(count);
        await flush();
        expect(listed(last().files).files.map((file) => file.path)).toEqual(["a.txt", "b.txt"]);
        expect(git.getMergeBase).toHaveBeenCalledTimes(2);
    });

    it("stops another pair's read when the tips come back to the listed pair", async () => {
        const { files, git, posted, setSubject } = setup({
            [SELECTED]: listOf(entry("a.txt")),
            [MOVED]: listOf(entry("stale.txt")),
        });
        files.setOpen(true);
        files.request();
        await flush();
        const slow = deferred<CompareFileList>();
        git.getCompareFiles.mockImplementationOnce(async () => slow.promise);
        setSubject({ tips: { selected: MOVED, current: CURRENT } });
        files.update();
        await flush();
        const signal = git.getCompareFiles.mock.calls.at(-1)?.[2];

        setSubject({ tips: { selected: SELECTED, current: CURRENT } });
        files.update();
        expect(signal?.aborted).toBe(true);
        slow.resolve(listOf(entry("stale.txt")));
        await flush();
        const paths = posted.flatMap((message) =>
            message.type === "setCompareFiles" && message.files.kind === "listed"
                ? message.files.files.map((file) => file.path)
                : [],
        );
        expect(paths).not.toContain("stale.txt");
    });

    it("posts the listed pair again when the tips come back, so its stopped line counts are asked for again", async () => {
        const { files, git, posted, last, setSubject } = setup({
            [SELECTED]: listOf(entry("a.txt")),
            [MOVED]: listOf(entry("stale.txt")),
        });
        files.setOpen(true);
        files.request();
        await flush();
        const shown = last();
        git.getCompareFileStats.mockImplementationOnce(
            async () => deferred<Map<string, { additions: number; deletions: number }>>().promise,
        );
        files.requestStats(shown.generation, ["a.txt"]);
        await flush();
        const counting = git.getCompareFileStats.mock.calls.at(-1)?.[3];
        git.getCompareFiles.mockImplementationOnce(async () => deferred<CompareFileList>().promise);
        setSubject({ tips: { selected: MOVED, current: CURRENT } });
        files.update();
        await flush();
        expect(counting?.aborted).toBe(true);
        const count = posted.length;

        setSubject({ tips: { selected: SELECTED, current: CURRENT } });
        files.update();
        expect(posted.slice(count)).toEqual([
            expect.objectContaining({ type: "setCompareFiles", generation: shown.generation }),
        ]);
    });

    it("stops a superseded read and never posts its answer", async () => {
        const { files, git, posted, setSubject } = setup();
        const slow = deferred<CompareFileList>();
        git.getCompareFiles.mockImplementationOnce(async (_base, _tip, signal?: AbortSignal) => {
            const result = await slow.promise;
            if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
            return result;
        });
        files.setOpen(true);
        files.request();
        await flush();
        const signal = git.getCompareFiles.mock.calls[0][2];
        setSubject({ direction: "current" });
        files.update();
        expect(signal?.aborted).toBe(true);
        await flush();
        slow.resolve(listOf(entry("stale.txt")));
        await flush();
        const paths = posted.flatMap((message) =>
            message.type === "setCompareFiles" && message.files.kind === "listed"
                ? message.files.files.map((file) => file.path)
                : [],
        );
        expect(paths).not.toContain("stale.txt");
        expect(paths).toContain("main-only.txt");
    });

    it("stops reading when the Files view closes, and posts the list again when asked", async () => {
        const { files, git, posted, last } = setup();
        const slow = deferred<CompareFileList>();
        git.getCompareFiles.mockImplementationOnce(async () => slow.promise);
        files.setOpen(true);
        files.request();
        await flush();
        const signal = git.getCompareFiles.mock.calls[0][2];
        files.setOpen(false);
        expect(signal?.aborted).toBe(true);
        slow.resolve(listOf(entry("late.txt")));
        await flush();
        expect(posted.at(-1)).toMatchObject({ files: { kind: "loading" } });

        files.setOpen(true);
        files.request();
        await flush();
        const generation = last().generation;
        files.request();
        expect(last().generation).toBe(generation);
        expect(git.getCompareFiles).toHaveBeenCalledTimes(2);
    });

    /** File icons named after the theme they were drawn from; `holds` keeps a lookup waiting. */
    function fakeIconTheme(holds: (theme: string) => boolean) {
        const theme = { name: "old" };
        const held: Deferred<void>[] = [];
        const iconTheme = {
            initIconThemeData: async () => undefined,
            decorateFilePaths: async <T extends { path: string }>(items: T[]) => {
                const name = theme.name;
                if (holds(name)) {
                    const hold = deferred<void>();
                    held.push(hold);
                    await hold.promise;
                }
                return items.map((item) => ({ ...item, icon: { glyph: name } }));
            },
            getFolderIconsByPaths: async () => ({}),
            getThemeData: () => ({ folderIcons: {}, iconFonts: [] }),
        } as unknown as CompareFilesIconTheme;
        return { theme, held, iconTheme };
    }

    it("keeps the latest icon theme's icons when an earlier theme change finishes last", async () => {
        const { theme, held, iconTheme } = fakeIconTheme((name) => name !== "old");
        const { files, last } = setup(undefined, iconTheme);
        const glyphs = () => listed(last().files).icons.map((icon) => icon.glyph);
        files.setOpen(true);
        files.request();
        await flush();
        expect(glyphs()).toEqual(["old"]);

        theme.name = "previewed";
        const earlier = files.iconThemeChanged();
        await flush();
        theme.name = "picked";
        const later = files.iconThemeChanged();
        await flush();
        held[1].resolve();
        await later;
        held[0].resolve();
        await earlier;
        expect(glyphs()).toEqual(["picked"]);
    });

    it("draws a loading list's icons again when the theme changes while they are drawn", async () => {
        const { theme, held, iconTheme } = fakeIconTheme((name) => name === "old");
        const { files, last } = setup(undefined, iconTheme);
        files.setOpen(true);
        files.request();
        await flush();
        expect(held).toHaveLength(1);

        theme.name = "new";
        await files.iconThemeChanged();
        held[0].resolve();
        await flush();
        expect(listed(last().files).icons.map((icon) => icon.glyph)).toEqual(["new"]);
    });

    it("gives a loading list the new icons wherever the theme change lands before it is shown", async () => {
        for (let ticks = 0; ticks < 12; ticks += 1) {
            const { theme, held, iconTheme } = fakeIconTheme((name) => name === "old");
            const { files, last } = setup(undefined, iconTheme);
            files.setOpen(true);
            files.request();
            await flush();
            held[0].resolve();
            // Each step lets the read go one microtask further before the theme changes.
            for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
            theme.name = "new";
            await files.iconThemeChanged();
            await flush();
            const glyphs = listed(last().files).icons.map((icon) => icon.glyph);
            expect({ ticks, glyphs }).toEqual({ ticks, glyphs: ["new"] });
        }
    });

    it("shows a failed read as an error of that list", async () => {
        const { files, git, last } = setup();
        git.getCompareFiles.mockRejectedValueOnce(new Error("fatal: bad object"));
        files.setOpen(true);
        files.request();
        await flush();
        expect(last().files).toEqual({ kind: "error", message: "fatal: bad object" });
    });

    describe("line counts", () => {
        async function opened(lists?: Record<string, CompareFileList>) {
            const context = setup(lists);
            context.files.setOpen(true);
            context.files.request();
            await flush();
            return context;
        }

        it("reads the requested rows of the shown list and keeps them for a repost", async () => {
            const { files, git, posted, last } = await opened();
            const { generation } = last();
            files.requestStats(generation, ["src/new.ts", "src/a.ts"]);
            await flush();
            expect(git.getCompareFileStats).toHaveBeenCalledWith(
                BASE,
                SELECTED,
                [entry("src/new.ts", { status: "R", oldPath: "src/old.ts" }), entry("src/a.ts")],
                expect.any(AbortSignal),
            );
            expect(posted.at(-1)).toEqual({
                type: "compareFileStats",
                generation,
                stats: [
                    ["src/new.ts", 1, 1],
                    ["src/a.ts", 2, 1],
                ],
            });
            // Counted rows are not read again, and a repost carries their counts.
            files.requestStats(generation, ["src/a.ts"]);
            await flush();
            expect(git.getCompareFileStats).toHaveBeenCalledTimes(1);
            files.request();
            expect(listed(last().files).files[0]).toMatchObject({ additions: 2, deletions: 1 });
        });

        it("reads a few files per Git run, one run at a time", async () => {
            const many = Array.from({ length: 70 }, (_, index) => entry(`f${index}.txt`));
            const { files, git, last } = await opened({ [SELECTED]: listOf(...many) });
            let running = 0;
            let most = 0;
            git.getCompareFileStats.mockImplementation(async (_base, _tip, entries) => {
                running += 1;
                most = Math.max(most, running);
                await Promise.resolve();
                running -= 1;
                return new Map(entries.map((file) => [file.path, { additions: 1, deletions: 0 }]));
            });
            files.requestStats(
                last().generation,
                many.map((file) => file.path),
            );
            await flush();
            await flush();
            await flush();
            expect(git.getCompareFileStats.mock.calls.map((call) => call[2].length)).toEqual([
                32, 32, 6,
            ]);
            expect(most).toBe(1);
        });

        it("skips rows of a replaced list and refuses rows the list does not hold", async () => {
            const { files, git, last } = await opened();
            const { generation } = last();
            files.requestStats(generation - 1, ["src/a.ts"]);
            await flush();
            expect(git.getCompareFileStats).not.toHaveBeenCalled();
            expect(() => files.requestStats(generation, ["../etc/passwd"])).toThrow(/not listed/);
            expect(() => files.requestStats(generation, "src/a.ts")).toThrow();
            expect(() => files.requestStats("1", ["src/a.ts"])).toThrow();
            expect(() =>
                files.requestStats(
                    generation,
                    Array.from({ length: 513 }, () => "src/a.ts"),
                ),
            ).toThrow(/Too many/);
        });

        it("reads nothing for a request that arrives after the Log view is back", async () => {
            const { files, git, last } = await opened();
            files.setOpen(false);
            files.requestStats(last().generation, ["src/a.ts"]);
            await flush();
            expect(git.getCompareFileStats).not.toHaveBeenCalled();
        });

        it("marks rows Git could not count as unavailable and logs why", async () => {
            const { files, git, posted, log, last } = await opened();
            git.getCompareFileStats.mockRejectedValueOnce(new Error("numstat failed"));
            const { generation } = last();
            files.requestStats(generation, ["src/a.ts"]);
            await flush();
            expect(posted.at(-1)).toEqual({
                type: "compareFileStats",
                generation,
                stats: [],
                unavailable: ["src/a.ts"],
            });
            expect(log).toHaveBeenCalledWith("Comparison line counts failed", expect.any(Error));
        });

        it("drops counts that arrive after the list was replaced", async () => {
            const { files, git, posted, last, setSubject } = await opened();
            const slow = deferred<Map<string, { additions: number; deletions: number }>>();
            git.getCompareFileStats.mockImplementationOnce(async () => slow.promise);
            files.requestStats(last().generation, ["src/a.ts"]);
            await flush();
            const signal = git.getCompareFileStats.mock.calls[0][3];
            setSubject({ direction: "current" });
            files.update();
            expect(signal?.aborted).toBe(true);
            slow.resolve(new Map([["src/a.ts", { additions: 9, deletions: 9 }]]));
            await flush();
            expect(posted.some((message) => message.type === "compareFileStats")).toBe(false);
        });
    });

    describe("opening a file", () => {
        it("opens the merge base against the listed tip, a rename at its old path", async () => {
            const { files, openDiff, last, setSubject } = setup();
            files.setOpen(true);
            files.request();
            await flush();
            await files.openFile(last().generation, "src/new.ts");
            expect(openDiff).toHaveBeenCalledWith(
                {
                    repoRoot: "/repo",
                    leftOid: BASE,
                    rightOid: SELECTED,
                    leftLabel: `merge base ${BASE.slice(0, 7)}`,
                    rightLabel: "feature",
                    file: { path: "src/new.ts", oldPath: "src/old.ts", status: "R" },
                },
                expect.anything(),
            );

            setSubject({ direction: "current" });
            files.update();
            await flush();
            await files.openFile(last().generation, "main-only.txt");
            expect(openDiff).toHaveBeenLastCalledWith(
                expect.objectContaining({ rightOid: CURRENT, rightLabel: "main" }),
                expect.anything(),
            );
        });

        it("reads both sides from the listing repository, and opens only the latest file of a list still shown", async () => {
            const { files, git, openDiff, last } = setup();
            files.setOpen(true);
            files.request();
            await flush();
            const { generation } = last();
            const lookups: Array<Deferred<{ root: string; gitDir: string; commonDir: string }>> =
                [];
            git.getGitDirectories.mockImplementation(() => {
                const lookup = deferred<{ root: string; gitDir: string; commonDir: string }>();
                lookups.push(lookup);
                return lookup.promise;
            });
            const repo = { root: "/repo", gitDir: "/repo/.git", commonDir: "/repo/.git" };

            const older = files.openFile(generation, "src/a.ts");
            const newer = files.openFile(generation, "src/new.ts");
            lookups[1].resolve(repo);
            lookups[0].resolve(repo);
            await Promise.all([older, newer]);
            expect(openDiff).toHaveBeenCalledTimes(1);
            expect(openDiff).toHaveBeenCalledWith(
                expect.objectContaining({ file: expect.objectContaining({ path: "src/new.ts" }) }),
                git,
            );
            expect(git.deriveFor).toHaveBeenCalledWith("/repo");

            const closed = files.openFile(generation, "src/a.ts");
            files.close();
            lookups[2].resolve(repo);
            await closed;
            expect(openDiff).toHaveBeenCalledTimes(1);
        });

        it("opens nothing for a file clicked before Files gave way to the Log and came back", async () => {
            const { files, git, openDiff, last } = setup();
            files.setOpen(true);
            files.request();
            await flush();
            const { generation } = last();
            const lookup = deferred<{ root: string; gitDir: string; commonDir: string }>();
            git.getGitDirectories.mockImplementation(() => lookup.promise);

            const clicked = files.openFile(generation, "src/a.ts");
            files.setOpen(false);
            files.setOpen(true);
            files.request();
            await flush();
            // The cached list comes back as it was, so only the click itself can be stale.
            expect(last().generation).toBe(generation);
            lookup.resolve({ root: "/repo", gitDir: "/repo/.git", commonDir: "/repo/.git" });
            await clicked;
            expect(openDiff).not.toHaveBeenCalled();
        });

        it("refuses a replaced list and a file it does not hold", async () => {
            const { files, openDiff, last } = setup();
            files.setOpen(true);
            files.request();
            await flush();
            const { generation } = last();
            await expect(files.openFile(generation - 1, "src/a.ts")).rejects.toThrow(
                /file list changed/,
            );
            await expect(files.openFile(generation, "src/missing.ts")).rejects.toThrow(
                /not listed/,
            );
            await expect(files.openFile(generation, 7)).rejects.toThrow();
            files.close();
            await expect(files.openFile(generation, "src/a.ts")).rejects.toThrow(
                /file list changed/,
            );
            expect(openDiff).not.toHaveBeenCalled();
        });
    });

    it("forgets every list on a reset", async () => {
        const { files, git } = setup();
        files.setOpen(true);
        files.request();
        await flush();
        files.reset();
        expect(files.isOpen).toBe(false);
        files.setOpen(true);
        files.request();
        await flush();
        expect(git.getCompareFiles).toHaveBeenCalledTimes(2);
        expect(git.getMergeBase).toHaveBeenCalledTimes(2);
    });
});
