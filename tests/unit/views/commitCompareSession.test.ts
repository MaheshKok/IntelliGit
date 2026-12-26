import { beforeEach, describe, expect, it, vi } from "vitest";

const vscodeMock = vi.hoisted(() => ({
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
}));
vi.mock("vscode", () => ({
    window: {
        showInformationMessage: vscodeMock.showInformationMessage,
        showErrorMessage: vscodeMock.showErrorMessage,
    },
    l10n: {
        t: (message: string, args?: Record<string, unknown>) =>
            message.replace(/\{(\w+)\}/g, (_match, key: string) => String(args?.[key] ?? "")),
    },
}));
const notifications = vi.hoisted(() => ({
    info: vi.fn(),
    progress: vi.fn(async (_title: string, task: () => Promise<unknown>) => task()),
}));
vi.mock("../../../src/utils/notifications", () => ({
    showTimedInformationMessage: notifications.info,
    runWithNotificationProgress: notifications.progress,
}));

import {
    PackedObjectIds,
    type CommitGraphState,
    type RangeLogOptions,
    type SymmetricDifferenceRead,
} from "../../../src/git/commitRange";
import type { Branch, Commit } from "../../../src/types";
import {
    CommitCompareController,
    CommitCompareSession,
    CompareTargetMissingError,
    offerCommitGraphAfterSlowCompare,
    resetCommitGraphOffersForTests,
    SLOW_FIRST_PAGE_MS,
    type CommitCompareHostGit,
} from "../../../src/views/commitCompareSession";
import type { CommitCompareInbound } from "../../../src/webviews/protocol/commitCompare";
import { startAsync } from "../../../src/utils/concurrency";

const SELECTED = "1".repeat(40);
const CURRENT = "2".repeat(40);
const MOVED = "3".repeat(40);
const MERGE_BASE = "4".repeat(40);

function oid(index: number): string {
    return index.toString(16).padStart(40, "0");
}

function commit(hash: string): Commit {
    return {
        hash,
        shortHash: hash.slice(0, 7),
        message: hash,
        author: "A",
        email: "a@example.test",
        date: "2026-01-01T00:00:00Z",
        parentHashes: [],
        refs: [],
    };
}

function packed(ids: readonly string[]): PackedObjectIds {
    return new PackedObjectIds(Buffer.from(ids.join(""), "hex"), 20);
}

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/** A scripted `GitOps` double: the selected side is `left`, the current side `right`. */
function createGit(options: { left: string[]; right: string[]; boundary?: string[] }) {
    const tips = { selected: SELECTED as string | undefined, current: CURRENT };
    let listing = deferred<SymmetricDifferenceRead>();
    const listingSignals: AbortSignal[] = [];
    const sideFor = (include: string) => (include === tips.current ? options.right : options.left);
    /** The facade the commit-graph offer pins to the compared repository. */
    const pinned = {
        readCommitGraphState: vi.fn(async (): Promise<CommitGraphState> => "absent"),
        writeCommitGraph: vi.fn(async () => undefined),
    };
    const git = {
        resolveCommitObjectId: vi.fn(async (ref: string) =>
            ref === "HEAD" ? tips.current : tips.selected,
        ),
        getRangeLog: vi.fn(async (include: string, _exclude: string, opts: RangeLogOptions) =>
            sideFor(include)
                .slice(opts.skip, opts.skip + opts.maxCount)
                .map(commit),
        ),
        getCommitsByObjectId: vi.fn(async (ids: readonly string[]) => ids.map(commit)),
        getSymmetricDifference: vi.fn(
            (_left: string, _right: string, opts?: { signal?: AbortSignal }) => {
                if (opts?.signal) listingSignals.push(opts.signal);
                return listing.promise;
            },
        ),
        getGitDirectories: vi.fn(async () => ({
            root: "/r",
            gitDir: "/r/.git",
            commonDir: "/r/.git",
        })),
        deriveFor: vi.fn((_root: string) => pinned),
        // The Files view's reads.
        getMergeBase: vi.fn(async () => MERGE_BASE as string | undefined),
        getCompareFiles: vi.fn(async (_base: string, tip: string) => ({
            files: [{ path: tip === tips.current ? "current.txt" : "selected.txt", status: "M" }],
            truncated: false,
            renameDetectionSkipped: false,
        })),
        getCompareFileStats: vi.fn(async () => new Map()),
        getFileContentAtRef: vi.fn(async () => ""),
    };
    return {
        git: git as unknown as CommitCompareHostGit & typeof git,
        mocks: git,
        pinned,
        tips,
        listingSignals,
        finishListing(read?: SymmetricDifferenceRead) {
            listing.resolve(
                read ?? {
                    kind: "listed",
                    difference: {
                        left: packed(options.left),
                        right: packed(options.right),
                        boundary: options.boundary ?? [],
                    },
                },
            );
        },
        failListing(error: unknown) {
            listing.reject(error);
        },
        nextListing() {
            listing = deferred<SymmetricDifferenceRead>();
        },
    };
}

function createSession(
    fake: ReturnType<typeof createGit>,
    extra: { now?: () => number; listLimit?: number } = {},
) {
    const onViewChanged = vi.fn();
    const onSlowFirstPage = vi.fn();
    const log = vi.fn();
    const session = new CommitCompareSession({
        git: () => fake.git,
        currentLabel: () => "main",
        onViewChanged,
        onSlowFirstPage,
        log,
        ...extra,
    });
    session.start({ name: "feature", isRemote: false });
    return { session, onViewChanged, onSlowFirstPage, log };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const LEFT = Array.from({ length: 7 }, (_, index) => oid(index + 1));
const RIGHT = Array.from({ length: 3 }, (_, index) => oid(index + 100));

describe("CommitCompareSession", () => {
    it("reads page one with git log while listing, then pages by object ID", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT, boundary: [oid(999)] });
        const { session, onViewChanged } = createSession(fake);

        const first = await session.page(0, 3, "");
        expect(first.commits.map((c) => c.hash)).toEqual(LEFT.slice(0, 3));
        expect(first.hasMore).toBe(true);
        expect(session.view()?.count).toEqual({ kind: "counting" });

        onViewChanged.mockClear();
        fake.finishListing();
        await flush();
        expect(onViewChanged).toHaveBeenCalledTimes(1);
        expect(session.view()).toMatchObject({
            selected: "feature",
            current: "main",
            direction: "selected",
            count: { kind: "counted", selected: 7, current: 3 },
            boundary: [oid(999)],
        });

        const second = await session.page(3, 3, "");
        expect(second.commits.map((c) => c.hash)).toEqual(LEFT.slice(3, 6));
        const third = await session.page(6, 3, "");
        expect(third).toMatchObject({ hasMore: false });
        expect(third.commits.map((c) => c.hash)).toEqual(LEFT.slice(6));
        // Only page one walked the range; the rest were read by object ID.
        expect(fake.mocks.getRangeLog).toHaveBeenCalledTimes(1);
        expect(fake.mocks.getCommitsByObjectId).toHaveBeenCalledTimes(2);
    });

    it("pages with --skip when the listing order differs from page one", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const { session, log } = createSession(fake);
        await session.page(0, 3, "");
        fake.finishListing({
            kind: "listed",
            difference: { left: packed([...LEFT].reverse()), right: packed(RIGHT), boundary: [] },
        });
        const second = await session.page(3, 3, "");
        expect(second.commits.map((c) => c.hash)).toEqual(LEFT.slice(3, 6));
        expect(fake.mocks.getRangeLog).toHaveBeenLastCalledWith(
            SELECTED,
            CURRENT,
            expect.objectContaining({ skip: 3 }),
        );
        expect(fake.mocks.getCommitsByObjectId).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith(expect.stringMatching(/order differs/), expect.any(Error));
    });

    it("reuses the listing for unchanged tips and for the swapped direction", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const { session } = createSession(fake);
        await session.page(0, 3, "");
        fake.finishListing();
        await flush();

        const refreshed = await session.page(0, 3, "");
        expect(refreshed.commits.map((c) => c.hash)).toEqual(LEFT.slice(0, 3));
        session.swap();
        const swapped = await session.page(0, 3, "");
        expect(swapped.commits.map((c) => c.hash)).toEqual(RIGHT);
        expect(swapped.hasMore).toBe(false);
        expect(session.view()?.direction).toBe("current");

        expect(fake.mocks.getSymmetricDifference).toHaveBeenCalledTimes(1);
        expect(fake.mocks.getRangeLog).toHaveBeenCalledTimes(1);
    });

    it("lists again when a tip moved and stops the stale listing", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const { session } = createSession(fake);
        await session.page(0, 3, "");
        expect(fake.listingSignals[0].aborted).toBe(false);

        fake.tips.current = MOVED;
        fake.nextListing();
        await session.page(0, 3, "");
        expect(fake.listingSignals[0].aborted).toBe(true);
        expect(fake.mocks.getSymmetricDifference).toHaveBeenCalledTimes(2);
        expect(fake.mocks.getSymmetricDifference).toHaveBeenLastCalledWith(
            SELECTED,
            MOVED,
            expect.anything(),
        );
    });

    it("stops the page read and the pending listing when closed", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const { session } = createSession(fake);
        let pageSignal: AbortSignal | undefined;
        fake.mocks.getRangeLog.mockImplementationOnce(async (_i, _e, opts) => {
            pageSignal = opts.signal;
            return LEFT.slice(0, 3).map(commit);
        });
        await session.page(0, 3, "");
        session.close();
        expect(pageSignal?.aborted).toBe(true);
        expect(fake.listingSignals[0].aborted).toBe(true);
        expect(session.isActive).toBe(false);
        expect(session.view()).toBeNull();
    });

    it("stops the listing of other tips when it goes back to tips already listed", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const { session } = createSession(fake);
        await session.page(0, 3, "");
        fake.finishListing();
        await flush();

        fake.tips.current = MOVED;
        fake.nextListing();
        await session.page(0, 3, "");
        expect(fake.listingSignals[1].aborted).toBe(false);

        fake.tips.current = CURRENT;
        await session.page(0, 3, "");
        expect(fake.listingSignals[1].aborted).toBe(true);
        expect(fake.mocks.getSymmetricDifference).toHaveBeenCalledTimes(2);
    });

    it("stops its reads but stays open, and lists again on the next first page", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const { session } = createSession(fake);
        let pageSignal: AbortSignal | undefined;
        fake.mocks.getRangeLog.mockImplementationOnce(async (_i, _e, opts) => {
            pageSignal = opts.signal;
            return LEFT.slice(0, 3).map(commit);
        });
        await session.page(0, 3, "");
        session.stopReads();
        expect(pageSignal?.aborted).toBe(true);
        expect(fake.listingSignals[0].aborted).toBe(true);
        expect(session.isActive).toBe(true);
        expect(session.view()?.count).toEqual({ kind: "counting" });

        fake.nextListing();
        await session.page(0, 3, "");
        expect(fake.mocks.getSymmetricDifference).toHaveBeenCalledTimes(2);
        expect(fake.listingSignals[1].aborted).toBe(false);
    });

    it("rejects a first page that a newer first page superseded", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const { session } = createSession(fake);
        const stale = session.page(0, 3, "");
        const fresh = session.page(0, 3, "");
        await expect(stale).rejects.toMatchObject({ name: "AbortError" });
        await expect(fresh).resolves.toMatchObject({ hasMore: true });
    });

    it("searches with git log and --skip even when the listing exists", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const { session } = createSession(fake);
        await session.page(0, 3, "");
        fake.finishListing();
        await flush();
        await session.page(0, 3, "needle");
        await session.page(3, 3, "needle");
        expect(fake.mocks.getRangeLog).toHaveBeenLastCalledWith(
            SELECTED,
            CURRENT,
            expect.objectContaining({ skip: 3, filterText: "needle" }),
        );
        expect(fake.mocks.getCommitsByObjectId).not.toHaveBeenCalled();
    });

    it("applies the User, Date and Paths filters with git log, never the listing", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const { session } = createSession(fake);
        await session.page(0, 3, "");
        fake.finishListing();
        await flush();
        const query = { authors: ["Jane <"], since: 1_000, paths: ["src"] };
        await session.page(0, 3, "", query);
        await session.page(3, 3, "");
        expect(fake.mocks.getRangeLog).toHaveBeenNthCalledWith(
            2,
            SELECTED,
            CURRENT,
            expect.objectContaining({ skip: 0, query }),
        );
        // The pages after the first keep its filters, whatever the later call passes.
        expect(fake.mocks.getRangeLog).toHaveBeenLastCalledWith(
            SELECTED,
            CURRENT,
            expect.objectContaining({ skip: 3, query }),
        );
        expect(fake.mocks.getCommitsByObjectId).not.toHaveBeenCalled();
    });

    it("reads an empty query like no filter, from the listing", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const { session } = createSession(fake);
        await session.page(0, 3, "");
        fake.finishListing();
        await flush();
        await session.page(0, 3, "", { authors: [], paths: [] });
        expect(fake.mocks.getCommitsByObjectId).toHaveBeenCalled();
    });

    it("falls back to --skip without a total when the listing is over its limit", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const { session } = createSession(fake, { listLimit: 1234 });
        await session.page(0, 3, "");
        expect(fake.mocks.getSymmetricDifference).toHaveBeenCalledWith(
            SELECTED,
            CURRENT,
            expect.objectContaining({ limit: 1234 }),
        );
        fake.finishListing({ kind: "overLimit" });
        await session.page(3, 3, "");
        expect(fake.mocks.getRangeLog).toHaveBeenCalledTimes(2);
        expect(session.view()?.count).toEqual({ kind: "overLimit", limit: 1234 });
    });

    it("logs a failed listing, shows no count and lists again on the next first page", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const { session, log } = createSession(fake);
        await session.page(0, 3, "");
        fake.failListing(new Error("rev-list broke"));
        await flush();
        expect(log).toHaveBeenCalledWith("Comparison listing failed", expect.any(Error));
        expect(session.view()?.count).toEqual({ kind: "unavailable" });
        fake.nextListing();
        await session.page(0, 3, "");
        expect(fake.mocks.getSymmetricDifference).toHaveBeenCalledTimes(2);
    });

    it("reports a compared branch that no longer exists", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        fake.tips.selected = undefined;
        const { session } = createSession(fake);
        await expect(session.page(0, 3, "")).rejects.toBeInstanceOf(CompareTargetMissingError);
    });

    it("reports a slow first page so the host can offer a commit-graph", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        let clock = 0;
        fake.mocks.getRangeLog.mockImplementationOnce(async () => {
            clock += SLOW_FIRST_PAGE_MS + 5;
            return LEFT.slice(0, 3).map(commit);
        });
        const { session, onSlowFirstPage } = createSession(fake, { now: () => clock });
        await session.page(0, 3, "");
        expect(onSlowFirstPage).toHaveBeenCalledWith(SLOW_FIRST_PAGE_MS + 5);
    });

    it("resolves remote-tracking branches under refs/remotes", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const { session } = createSession(fake);
        session.start({ name: "origin/feature", isRemote: true });
        await session.page(0, 3, "");
        expect(fake.mocks.resolveCommitObjectId).toHaveBeenCalledWith(
            "refs/remotes/origin/feature",
        );
    });
});

function branch(name: string, extra: Partial<Branch> = {}): Branch {
    return { name, hash: "0", isRemote: false, isCurrent: false, ahead: 0, behind: 0, ...extra };
}

describe("CommitCompareController", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    function createController(branches: Branch[], repoKey?: () => string | undefined) {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const posted: CommitCompareInbound[] = [];
        const reload = vi.fn(async () => undefined);
        const invalidateDemand = vi.fn();
        const controller = new CommitCompareController({
            git: () => fake.git,
            branches: () => branches,
            post: (message) => posted.push(message),
            reload,
            invalidateDemand,
            repoKey,
        });
        return { controller, fake, posted, reload, invalidateDemand };
    }

    it("starts, swaps and closes a comparison for a listed branch of the requested kind", async () => {
        const { controller, posted, reload, invalidateDemand } = createController([
            branch("main", { isCurrent: true }),
            branch("origin/feature"),
            branch("origin/feature", { isRemote: true }),
        ]);
        await controller.handleMessage({
            type: "compareWithCurrent",
            branchName: "origin/feature",
            isRemote: true,
        });
        expect(posted.at(-1)).toMatchObject({
            reloads: true,
            compare: { selected: "origin/feature", selectedIsRemote: true, current: "main" },
        });
        await controller.handleMessage({ type: "swapCompare" });
        expect(posted.at(-1)).toMatchObject({ compare: { direction: "current" }, reloads: true });
        await controller.handleMessage({ type: "closeCompare" });
        expect(posted.at(-1)).toEqual({ type: "setCompare", compare: null, reloads: true });
        expect(reload).toHaveBeenCalledTimes(3);
        expect(invalidateDemand).toHaveBeenCalledTimes(3);
        expect(controller.isActive).toBe(false);
    });

    it("names the compared repository in every banner it posts", async () => {
        const { controller, fake, posted } = createController(
            [branch("main", { isCurrent: true }), branch("feature")],
            () => "/repo",
        );
        await controller.handleMessage({
            type: "compareWithCurrent",
            branchName: "feature",
            isRemote: false,
        });
        expect(posted.at(-1)).toMatchObject({ reloads: true, repoKey: "/repo" });
        await controller.readPage(0, 3, "", async () => []);
        fake.finishListing();
        await flush();
        expect(posted.at(-1)).toMatchObject({
            reloads: false,
            repoKey: "/repo",
            compare: { count: { kind: "counted" } },
        });
        await controller.handleMessage({ type: "swapCompare" });
        expect(posted.at(-1)).toMatchObject({ reloads: true, repoKey: "/repo" });
    });

    it.each([
        [
            "a branch missing from the list",
            { branchName: "gone", isRemote: false },
            /not in the branch list/,
        ],
        [
            "the wrong kind of a listed name",
            { branchName: "feature", isRemote: true },
            /not in the branch list/,
        ],
        ["the current branch", { branchName: "main", isRemote: false }, /with itself/],
        [
            "a malformed kind",
            { branchName: "feature", isRemote: "yes" },
            /Invalid comparison request/,
        ],
    ])("refuses %s", async (_label, request, error) => {
        const { controller, reload } = createController([
            branch("main", { isCurrent: true }),
            branch("feature"),
        ]);
        await expect(
            controller.handleMessage({
                type: "compareWithCurrent",
                ...(request as { branchName: string; isRemote: boolean }),
            }),
        ).rejects.toThrow(error);
        expect(reload).not.toHaveBeenCalled();
    });

    it("reads the normal log when not comparing, and leaves a comparison whose branch is gone", async () => {
        const { controller, fake, posted } = createController([
            branch("main", { isCurrent: true }),
            branch("feature"),
        ]);
        const readLog = vi.fn(async () => [commit(oid(42))]);
        await expect(controller.readPage(0, 1, "", readLog)).resolves.toEqual({
            commits: [commit(oid(42))],
            hasMore: true,
        });

        await controller.handleMessage({
            type: "compareWithCurrent",
            branchName: "feature",
            isRemote: false,
        });
        fake.tips.selected = undefined;
        const page = await controller.readPage(0, 5, "", readLog);
        expect(page.commits).toEqual([commit(oid(42))]);
        expect(controller.isActive).toBe(false);
        expect(posted.at(-1)).toEqual({ type: "setCompare", compare: null, reloads: true });
        expect(notifications.info).toHaveBeenCalledWith(
            "Comparison closed: feature no longer exists.",
        );
    });

    it("re-posts the banner only when a new branch list renames the current side", async () => {
        const branches = [branch("main", { isCurrent: true }), branch("feature")];
        const { controller, posted } = createController(branches);
        await controller.handleMessage({
            type: "compareWithCurrent",
            branchName: "feature",
            isRemote: false,
        });
        const before = posted.length;
        controller.branchesChanged();
        expect(posted).toHaveLength(before);

        // A checkout to a branch at the same commit moves no tip, only the label.
        branches.splice(
            0,
            branches.length,
            branch("main"),
            branch("feature"),
            branch("other", { isCurrent: true }),
        );
        controller.branchesChanged();
        expect(posted).toHaveLength(before + 1);
        expect(posted.at(-1)).toMatchObject({ reloads: false, compare: { current: "other" } });
    });

    it("resets quietly when nothing is open and posts a clear when something is", async () => {
        const { controller, posted } = createController([
            branch("main", { isCurrent: true }),
            branch("feature"),
        ]);
        controller.reset();
        expect(posted).toEqual([]);
        await controller.handleMessage({
            type: "compareWithCurrent",
            branchName: "feature",
            isRemote: false,
        });
        controller.reset();
        expect(posted.at(-1)).toEqual({ type: "setCompare", compare: null, reloads: false });
    });

    describe("Files view", () => {
        type FilesMessage = Extract<CommitCompareInbound, { type: "setCompareFiles" }>;
        const filesPosts = (posted: CommitCompareInbound[]): FilesMessage[] =>
            posted.filter((message): message is FilesMessage => message.type === "setCompareFiles");
        const listedPaths = (message: FilesMessage | undefined): string[] =>
            message?.files.kind === "listed" ? message.files.files.map((file) => file.path) : [];

        async function comparing() {
            const context = createController([
                branch("main", { isCurrent: true }),
                branch("feature"),
            ]);
            await context.controller.handleMessage({
                type: "compareWithCurrent",
                branchName: "feature",
                isRemote: false,
            });
            return context;
        }

        it("starts on the Log view and pages the log without any Files read", async () => {
            const { controller, fake, posted } = await comparing();
            expect(posted.at(-1)).toMatchObject({ compare: { view: "log" } });
            await controller.readPage(0, 3, "", async () => []);
            fake.finishListing();
            await flush();
            await controller.readPage(3, 3, "", async () => []);
            await controller.handleMessage({ type: "requestCompareFiles" });
            await flush();
            expect(fake.mocks.getMergeBase).not.toHaveBeenCalled();
            expect(fake.mocks.getCompareFiles).not.toHaveBeenCalled();
            expect(filesPosts(posted)).toEqual([]);
        });

        it("switches views, lists the files once asked, and follows a swap", async () => {
            const { controller, fake, posted, reload } = await comparing();
            await controller.readPage(0, 3, "", async () => []);
            await controller.handleMessage({ type: "showCompareView", view: "files" });
            expect(posted.at(-1)).toMatchObject({
                type: "setCompare",
                reloads: false,
                compare: { view: "files", direction: "selected" },
            });
            expect(reload).toHaveBeenCalledTimes(1);
            await controller.handleMessage({ type: "requestCompareFiles" });
            await flush();
            // The tips come from the Log view's first page; only the merge base is resolved.
            expect(fake.mocks.resolveCommitObjectId).toHaveBeenCalledTimes(2);
            expect(fake.mocks.getCompareFiles).toHaveBeenCalledWith(
                MERGE_BASE,
                SELECTED,
                expect.any(AbortSignal),
            );
            expect(listedPaths(filesPosts(posted).at(-1))).toEqual(["selected.txt"]);

            await controller.handleMessage({ type: "swapCompare" });
            await flush();
            expect(
                posted.find(
                    (message) =>
                        message.type === "setCompare" && message.compare?.direction === "current",
                ),
            ).toMatchObject({
                compare: { view: "files" },
            });
            expect(filesPosts(posted).at(-1)?.direction).toBe("current");
            expect(listedPaths(filesPosts(posted).at(-1))).toEqual(["current.txt"]);

            await controller.handleMessage({ type: "showCompareView", view: "log" });
            expect(posted.at(-1)).toMatchObject({ compare: { view: "log" } });
        });

        it("re-reads the files when a refresh moves a tip", async () => {
            const { controller, fake, posted } = await comparing();
            await controller.handleMessage({ type: "showCompareView", view: "files" });
            await controller.handleMessage({ type: "requestCompareFiles" });
            await flush();
            expect(fake.mocks.getCompareFiles).toHaveBeenCalledTimes(1);
            await controller.readPage(0, 3, "", async () => []);
            await flush();
            // The first page resolved the same tips the Files view resolved.
            expect(fake.mocks.getCompareFiles).toHaveBeenCalledTimes(1);
            fake.tips.selected = MOVED;
            await controller.readPage(0, 3, "", async () => []);
            await flush();
            expect(fake.mocks.getCompareFiles).toHaveBeenLastCalledWith(
                MERGE_BASE,
                MOVED,
                expect.any(AbortSignal),
            );
            expect(filesPosts(posted).at(-1)?.files.kind).toBe("listed");
        });

        it("returns to the Log view when closed or another branch is compared", async () => {
            const { controller, posted } = await comparing();
            await controller.handleMessage({ type: "showCompareView", view: "files" });
            await controller.handleMessage({ type: "closeCompare" });
            await controller.handleMessage({ type: "showCompareView", view: "files" });
            expect(posted.at(-1)).toEqual({ type: "setCompare", compare: null, reloads: true });
            await controller.handleMessage({
                type: "compareWithCurrent",
                branchName: "feature",
                isRemote: false,
            });
            expect(posted.at(-1)).toMatchObject({ compare: { view: "log" } });
        });

        it("refuses an unknown view", async () => {
            const { controller } = await comparing();
            await expect(
                controller.handleMessage({
                    type: "showCompareView",
                    view: "graph" as unknown as "log",
                }),
            ).rejects.toThrow(/Invalid comparison view/);
        });
    });
});

describe("offerCommitGraphAfterSlowCompare", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        resetCommitGraphOffersForTests();
    });

    it("offers once per repository and writes only when the user asks", async () => {
        const { git, pinned } = createGit({ left: LEFT, right: RIGHT });
        vscodeMock.showInformationMessage.mockResolvedValueOnce("Write Commit-Graph");
        await offerCommitGraphAfterSlowCompare(git, 2_400);
        expect(vscodeMock.showInformationMessage).toHaveBeenCalledWith(
            expect.stringContaining("took 2.4 s"),
            "Write Commit-Graph",
        );
        expect(pinned.writeCommitGraph).toHaveBeenCalledTimes(1);
        expect(notifications.info).toHaveBeenCalledWith("Wrote the commit-graph file.");

        await offerCommitGraphAfterSlowCompare(git, 2_400);
        expect(vscodeMock.showInformationMessage).toHaveBeenCalledTimes(1);
    });

    it("checks and writes in the compared repository, also after a switch", async () => {
        const { git, mocks, pinned } = createGit({ left: LEFT, right: RIGHT });
        const answer = deferred<string | undefined>();
        vscodeMock.showInformationMessage.mockReturnValueOnce(answer.promise);
        const offer = offerCommitGraphAfterSlowCompare(git, 2_000);
        await vi.waitFor(() => expect(vscodeMock.showInformationMessage).toHaveBeenCalled());
        // The host's facade now follows another repository.
        mocks.getGitDirectories.mockResolvedValue({
            root: "/other",
            gitDir: "/other/.git",
            commonDir: "/other/.git",
        });
        answer.resolve("Write Commit-Graph");
        await offer;
        expect(mocks.deriveFor.mock.calls).toEqual([["/r"]]);
        expect(pinned.readCommitGraphState).toHaveBeenCalledTimes(1);
        expect(pinned.writeCommitGraph).toHaveBeenCalledTimes(1);
    });

    it("offers once when two slow comparisons finish together", async () => {
        const { git } = createGit({ left: LEFT, right: RIGHT });
        vscodeMock.showInformationMessage.mockResolvedValue(undefined);
        await Promise.all([
            offerCommitGraphAfterSlowCompare(git, 2_000),
            offerCommitGraphAfterSlowCompare(git, 2_100),
        ]);
        expect(vscodeMock.showInformationMessage).toHaveBeenCalledTimes(1);
    });

    it("does not offer when a commit-graph exists, and writes nothing when dismissed", async () => {
        const { git, pinned } = createGit({ left: LEFT, right: RIGHT });
        pinned.readCommitGraphState.mockResolvedValueOnce("present");
        await offerCommitGraphAfterSlowCompare(git, 2_000);
        expect(vscodeMock.showInformationMessage).not.toHaveBeenCalled();

        resetCommitGraphOffersForTests();
        vscodeMock.showInformationMessage.mockResolvedValueOnce(undefined);
        await offerCommitGraphAfterSlowCompare(git, 2_000);
        expect(pinned.writeCommitGraph).not.toHaveBeenCalled();
    });

    it("offers again after a failed commit-graph check", async () => {
        const { git, pinned } = createGit({ left: LEFT, right: RIGHT });
        pinned.readCommitGraphState.mockRejectedValueOnce(new Error("config broke"));
        await offerCommitGraphAfterSlowCompare(git, 2_000);
        expect(vscodeMock.showInformationMessage).not.toHaveBeenCalled();
        await offerCommitGraphAfterSlowCompare(git, 2_000);
        expect(vscodeMock.showInformationMessage).toHaveBeenCalledTimes(1);
    });

    it("reports a failed write", async () => {
        const { git, pinned } = createGit({ left: LEFT, right: RIGHT });
        pinned.writeCommitGraph.mockRejectedValueOnce(new Error("lock exists"));
        vscodeMock.showInformationMessage.mockResolvedValueOnce("Write Commit-Graph");
        await offerCommitGraphAfterSlowCompare(git, 2_000);
        expect(vscodeMock.showErrorMessage).toHaveBeenCalledWith(
            "Writing the commit-graph failed: lock exists",
        );
    });
});

describe("comparison read failures stay handled", () => {
    /** Collects unhandled rejections raised while `run` and the next few turns execute. */
    async function unhandledDuring(run: () => Promise<void>): Promise<unknown[]> {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on("unhandledRejection", onUnhandled);
        try {
            await run();
            await new Promise((resolve) => setTimeout(resolve, 20));
        } finally {
            process.off("unhandledRejection", onUnhandled);
        }
        return unhandled;
    }

    it("turns a synchronous throw into a rejection with startAsync", async () => {
        await expect(
            startAsync(() => {
                throw new TypeError("thrown");
            }),
        ).rejects.toThrow("thrown");
        await expect(startAsync(() => 42)).resolves.toBe(42);
    });

    it("rejects readPage, and nothing else, when the log read throws or rejects", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        const controller = new CommitCompareController({
            git: () => fake.git,
            branches: () => [],
            post: () => undefined,
            reload: async () => undefined,
            invalidateDemand: () => undefined,
        });
        const unhandled = await unhandledDuring(async () => {
            await expect(
                controller.readPage(0, 5, "", () => {
                    throw new TypeError("getLog is not a function");
                }),
            ).rejects.toThrow("getLog is not a function");
            await expect(
                controller.readPage(0, 5, "", () => Promise.reject(new Error("git log failed"))),
            ).rejects.toThrow("git log failed");
            // The providers' pattern: a second read that throws while the reads are started.
            await expect(
                Promise.all([
                    controller.readPage(0, 5, "", () => {
                        throw new TypeError("getLog is not a function");
                    }),
                    startAsync(() => {
                        throw new TypeError("getUnpushedCommitHashes is not a function");
                    }),
                ]),
            ).rejects.toThrow(TypeError);
        });
        expect(unhandled).toEqual([]);
    });

    it("records a listing that throws synchronously as failed", async () => {
        const fake = createGit({ left: LEFT, right: RIGHT });
        fake.mocks.getSymmetricDifference.mockImplementationOnce(() => {
            throw new TypeError("getSymmetricDifference is not a function");
        });
        const { session, log } = createSession(fake);
        const unhandled = await unhandledDuring(async () => {
            await session.page(0, 3, "");
        });
        expect(unhandled).toEqual([]);
        expect(session.view()?.count).toEqual({ kind: "unavailable" });
        expect(log).toHaveBeenCalledWith("Comparison listing failed", expect.any(TypeError));
    });

    it("never rejects the commit-graph offer, even when the prompt fails", async () => {
        resetCommitGraphOffersForTests();
        const { git } = createGit({ left: LEFT, right: RIGHT });
        vscodeMock.showInformationMessage.mockRejectedValueOnce(new Error("prompt failed"));
        await expect(offerCommitGraphAfterSlowCompare(git, 2_000)).resolves.toBeUndefined();
    });
});
