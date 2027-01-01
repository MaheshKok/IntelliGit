// Host side of the commit graph's "Compare with Current" mode, shared by the bottom Git log and the
// undocked view: the graph's page reads go through a session while it compares, so neither host
// carries its own copy of the comparison's paging.
//
// Git walks both sides' unique history before it prints the first commit of `X ^Y`, and repeats
// that walk for every `--skip` page. So the first page is read with `git log` while one
// `rev-list --left-right` lists both sides in the background; once that list exists, every later
// page, the swapped direction and a refresh with unchanged tips are read by object ID instead.

import * as vscode from "vscode";
import { COMMIT_RANGE_LIST_LIMIT, type SymmetricDifference } from "../git/commitRange";
import type { SymmetricDifferenceRead } from "../git/commitRange";
import { isEmptyLogQuery, type LogQuery } from "../git/logQuery";
import type { GitOps } from "../git/operations";
import { logGitOpsWarning } from "../git/operationSupport";
import type { Branch, Commit } from "../types";
import { startAsync } from "../utils/concurrency";
import { getErrorMessage } from "../utils/errors";
import { runWithNotificationProgress, showTimedInformationMessage } from "../utils/notifications";
import type {
    CommitCompareCount,
    CommitCompareDirection,
    CommitCompareInbound,
    CommitCompareOutbound,
    CommitCompareView,
    CommitCompareViewMode,
} from "../webviews/protocol/commitCompare";
import {
    CommitCompareFiles,
    type CommitCompareFilesGit,
    type CompareFilesIconTheme,
    type CompareFilesSubject,
    type CompareTips,
} from "./commitCompareFiles";

/** Git reads a comparison makes; a provider's `GitOps` satisfies it. */
export type CommitCompareGit = Pick<
    GitOps,
    "resolveCommitObjectId" | "getRangeLog" | "getCommitsByObjectId" | "getSymmetricDifference"
>;

/** One page of compared commits and whether another page follows. */
export interface CommitComparePage {
    readonly commits: Commit[];
    readonly hasMore: boolean;
}

/** The branch picked from the branch menu, matched against the branch list by name and kind. */
export interface CommitCompareTarget {
    readonly name: string;
    readonly isRemote: boolean;
}

/** Callbacks and limits a host gives its session. */
export interface CommitCompareSessionOptions {
    /** The host's Git facade, read at every call so a repository switch is followed. */
    readonly git: () => CommitCompareGit;
    /** The current branch's name, or `HEAD` when it is detached. */
    readonly currentLabel: () => string;
    /** The banner's state changed on its own, for example when the count finished. */
    readonly onViewChanged: () => void;
    /** A first page read through a full `git log` walk took at least {@link SLOW_FIRST_PAGE_MS}. */
    readonly onSlowFirstPage?: (elapsedMs: number) => void;
    /** A first page resolved both tips, which may differ from the last ones. */
    readonly onTipsResolved?: () => void;
    readonly now?: () => number;
    readonly log?: (context: string, error: unknown) => void;
    readonly listLimit?: number;
}

/** The banner's name for the current side: the current local branch, or `HEAD` when detached. */
function currentBranchLabel(branches: readonly Branch[]): string {
    return branches.find((branch) => branch.isCurrent && !branch.isRemote)?.name ?? "HEAD";
}

/** Validates the view a webview asks the comparison to show. */
function readViewMode(value: unknown): CommitCompareViewMode {
    if (value === "log" || value === "files") return value;
    throw new Error("Invalid comparison view received from webview.");
}

/** A first page this slow offers to write a commit-graph, which makes the walk about 10x faster. */
export const SLOW_FIRST_PAGE_MS = 1_000;

/** Listings kept for tips the session already compared, so swapping back and forth stays cheap. */
const CACHED_LISTINGS = 4;

/** Thrown by a first page when the compared branch is gone, so the host can leave the mode. */
export class CompareTargetMissingError extends Error {
    /** Names the compared branch that no longer resolves. */
    constructor(readonly target: CommitCompareTarget) {
        super(`The branch ${target.name} no longer exists.`);
        this.name = "CompareTargetMissingError";
    }
}

type ListingOutcome =
    SymmetricDifferenceRead | { readonly kind: "failed" } | { readonly kind: "aborted" };

interface Listing {
    readonly controller: AbortController;
    readonly done: Promise<ListingOutcome>;
    outcome?: ListingOutcome;
}

/**
 * How the pages after the first are read.
 * - `list`: by object ID from the finished listing.
 * - `verify`: page one came from `git log` while the listing ran; the listing is used once its
 *   start matches page one, so a different walk order can never skip or repeat a commit.
 * - `walk`: `git log --skip`, for a search, an over-limit or failed listing, or a mismatch.
 */
type CursorMode = "list" | "verify" | "walk";

interface Cursor {
    readonly key: string;
    readonly include: string;
    readonly exclude: string;
    readonly direction: CommitCompareDirection;
    readonly filterText: string;
    readonly query?: LogQuery;
    readonly controller: AbortController;
    mode: CursorMode;
    firstPage: readonly string[];
    difference?: SymmetricDifference;
}

function listingKey(selected: string, current: string): string {
    return `${selected}:${current}`;
}

function fullRefName(target: CommitCompareTarget): string {
    return `${target.isRemote ? "refs/remotes" : "refs/heads"}/${target.name}`;
}

function supersededError(): Error {
    return Object.assign(new Error("Comparison request superseded."), { name: "AbortError" });
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === "AbortError";
}

function sideOf(difference: SymmetricDifference, direction: CommitCompareDirection) {
    return direction === "selected" ? difference.left : difference.right;
}

function samePrefix(listed: readonly string[], read: readonly string[]): boolean {
    return listed.length === read.length && listed.every((hash, index) => hash === read[index]);
}

/**
 * One host's comparison: which branch, which direction, and the listings of tips already compared.
 *
 * Every first page re-resolves both tips (two `rev-parse` calls), so a refresh after a commit,
 * fetch or checkout compares the new tips while unchanged tips reuse their listing. Superseded
 * reads are stopped: a new first page aborts the previous page's `git log`, and a new pair of tips
 * aborts the previous pair's listing. Swapping keeps the listing, which covers both directions.
 */
export class CommitCompareSession {
    private target?: CommitCompareTarget;
    private direction: CommitCompareDirection = "selected";
    private mode: CommitCompareViewMode = "log";
    private resolvedKey?: string;
    private resolvedTips?: CompareTips;
    private readonly listings = new Map<string, Listing>();
    private cursor?: Cursor;
    private cursorSeq = 0;

    /** Creates an idle session; nothing is read until {@link start} and a first page. */
    constructor(private readonly options: CommitCompareSessionOptions) {}

    /** Whether the host's page reads go through this session. */
    get isActive(): boolean {
        return this.target !== undefined;
    }

    /** Starts comparing `target` with the current branch, showing the target's own commits. */
    start(target: CommitCompareTarget): void {
        this.stopCursor();
        this.target = target;
        this.direction = "selected";
        this.mode = "log";
        this.resolvedKey = undefined;
        this.resolvedTips = undefined;
    }

    /** Shows the other side's own commits; the listing already covers both. */
    swap(): void {
        if (!this.target) return;
        this.stopCursor();
        this.direction = this.direction === "selected" ? "current" : "selected";
    }

    /** Shows the listed side's commits or the files they changed; paging is not affected. */
    setMode(mode: CommitCompareViewMode): void {
        if (this.target) this.mode = mode;
    }

    /** What the Files view lists, or `undefined` when not comparing. */
    filesSubject(currentLabel: string): CompareFilesSubject | undefined {
        const target = this.target;
        if (!target) return undefined;
        return {
            selectedRef: fullRefName(target),
            selectedLabel: target.name,
            currentLabel,
            direction: this.direction,
            ...(this.resolvedTips && { tips: this.resolvedTips }),
        };
    }

    /** Leaves the comparison and stops its Git reads; finished listings stay cached. */
    close(): void {
        this.stopReads();
        this.target = undefined;
        this.resolvedKey = undefined;
        this.resolvedTips = undefined;
    }

    /**
     * Stops the page read and any listing that is still running, and stays open: the next first
     * page reads again. For a view that closes, whose host may show the comparison again later.
     */
    stopReads(): void {
        this.stopCursor();
        this.abortPendingListings();
    }

    /** Leaves the comparison and forgets every listing, for a repository switch. */
    reset(): void {
        this.close();
        this.listings.clear();
    }

    /** The banner state to post, or `null` when not comparing. */
    view(): CommitCompareView | null {
        const target = this.target;
        if (!target) return null;
        const outcome = this.resolvedKey ? this.listings.get(this.resolvedKey)?.outcome : undefined;
        return {
            selected: target.name,
            selectedIsRemote: target.isRemote,
            current: this.options.currentLabel(),
            direction: this.direction,
            view: this.mode,
            count: countOf(outcome, this.listLimit()),
            boundary: outcome?.kind === "listed" ? outcome.difference.boundary : [],
        };
    }

    /**
     * Reads the page starting at `offset`; offset 0 starts a new cursor for the current tips. The
     * search and the User, Date and Paths filters of a first page hold for the pages after it.
     *
     * @throws `CompareTargetMissingError` on a first page whose branch no longer exists.
     * @throws An `AbortError` when a newer first page, a swap or a close superseded this read.
     */
    page(
        offset: number,
        pageSize: number,
        filterText: string,
        query?: LogQuery,
    ): Promise<CommitComparePage> {
        return offset === 0
            ? this.firstPage(pageSize, filterText, isEmptyLogQuery(query) ? undefined : query)
            : this.nextPage(offset, pageSize);
    }

    private async firstPage(
        pageSize: number,
        filterText: string,
        query: LogQuery | undefined,
    ): Promise<CommitComparePage> {
        const target = this.target;
        if (!target) throw new Error("No comparison is open.");
        this.stopCursor();
        const seq = this.cursorSeq;
        const git = this.options.git();
        const [selected, current] = await Promise.all([
            startAsync(() => git.resolveCommitObjectId(fullRefName(target))),
            startAsync(() => git.resolveCommitObjectId("HEAD")),
        ]);
        if (seq !== this.cursorSeq) throw supersededError();
        if (!selected) throw new CompareTargetMissingError(target);
        if (!current) throw new Error(vscode.l10n.t("There is no current commit to compare with."));

        const key = listingKey(selected, current);
        const tipsChanged = key !== this.resolvedKey;
        this.resolvedKey = key;
        this.resolvedTips = { selected, current };
        const listing = this.ensureListing(git, key, selected, current);
        const [include, exclude] =
            this.direction === "selected" ? [selected, current] : [current, selected];
        const cursor: Cursor = {
            key,
            include,
            exclude,
            direction: this.direction,
            filterText,
            query,
            controller: new AbortController(),
            mode: "walk",
            firstPage: [],
        };
        this.cursor = cursor;
        if (tipsChanged) this.options.onViewChanged();
        this.options.onTipsResolved?.();

        // The listing holds every commit of a side, so a search or a filter walks with `git log`.
        const filtered = Boolean(filterText) || query !== undefined;
        if (!filtered && listing.outcome?.kind === "listed") {
            cursor.mode = "list";
            cursor.difference = listing.outcome.difference;
            return this.readListed(git, cursor, cursor.difference, 0, pageSize);
        }
        const now = this.options.now ?? Date.now;
        const started = now();
        const commits = await git.getRangeLog(include, exclude, {
            maxCount: pageSize,
            skip: 0,
            filterText: filterText || undefined,
            query,
            signal: cursor.controller.signal,
        });
        const elapsed = now() - started;
        if (!filtered && (!listing.outcome || listing.outcome.kind === "listed")) {
            cursor.mode = "verify";
            cursor.firstPage = commits.map((commit) => commit.hash);
        }
        if (!filtered && elapsed >= SLOW_FIRST_PAGE_MS) this.options.onSlowFirstPage?.(elapsed);
        return { commits, hasMore: commits.length >= pageSize };
    }

    private async nextPage(offset: number, pageSize: number): Promise<CommitComparePage> {
        const cursor = this.cursor;
        if (!cursor) throw supersededError();
        const git = this.options.git();
        if (cursor.mode === "verify") {
            const outcome = await this.listings.get(cursor.key)?.done;
            if (cursor !== this.cursor) throw supersededError();
            cursor.mode = "walk";
            if (outcome?.kind === "listed") {
                const listed = sideOf(outcome.difference, cursor.direction).slice(
                    0,
                    cursor.firstPage.length,
                );
                if (samePrefix(listed, cursor.firstPage)) {
                    cursor.mode = "list";
                    cursor.difference = outcome.difference;
                } else {
                    (this.options.log ?? logGitOpsWarning)(
                        "Comparison listing order differs from git log; paging with --skip",
                        new Error(`first page of ${cursor.firstPage.length} commits did not match`),
                    );
                }
            }
        }
        if (cursor.mode === "list" && cursor.difference) {
            return this.readListed(git, cursor, cursor.difference, offset, pageSize);
        }
        const commits = await git.getRangeLog(cursor.include, cursor.exclude, {
            maxCount: pageSize,
            skip: offset,
            filterText: cursor.filterText || undefined,
            query: cursor.query,
            signal: cursor.controller.signal,
        });
        return { commits, hasMore: commits.length >= pageSize };
    }

    private async readListed(
        git: CommitCompareGit,
        cursor: Cursor,
        difference: SymmetricDifference,
        offset: number,
        pageSize: number,
    ): Promise<CommitComparePage> {
        const side = sideOf(difference, cursor.direction);
        const ids = side.slice(offset, offset + pageSize);
        const commits = await git.getCommitsByObjectId(ids, cursor.controller.signal);
        if (commits.length !== ids.length) {
            throw new Error("Git did not return every listed commit of the comparison.");
        }
        return { commits, hasMore: offset + ids.length < side.length };
    }

    /** Reuses or starts the listing of these tips, and stops any other pending listing. */
    private ensureListing(
        git: CommitCompareGit,
        key: string,
        selected: string,
        current: string,
    ): Listing {
        const existing = this.listings.get(key);
        if (
            existing &&
            existing.outcome?.kind !== "failed" &&
            existing.outcome?.kind !== "aborted"
        ) {
            this.abortPendingListings(key);
            // Re-inserted so the cache evicts the tips compared longest ago.
            this.listings.delete(key);
            this.listings.set(key, existing);
            return existing;
        }
        this.abortPendingListings();
        const controller = new AbortController();
        const listing: Listing = {
            controller,
            // Started through `startAsync` so even a synchronous throw ends as a "failed"
            // outcome: nothing awaits this promise until a later page needs the listing.
            done: startAsync(() =>
                git.getSymmetricDifference(selected, current, {
                    signal: controller.signal,
                    limit: this.listLimit(),
                }),
            )
                .then(
                    (read): ListingOutcome => read,
                    (error: unknown): ListingOutcome => {
                        if (isAbortError(error)) return { kind: "aborted" };
                        (this.options.log ?? logGitOpsWarning)("Comparison listing failed", error);
                        return { kind: "failed" };
                    },
                )
                .then((outcome) => {
                    listing.outcome = outcome;
                    if (this.listings.get(key) === listing) {
                        this.trimListings();
                        if (key === this.resolvedKey && outcome.kind !== "aborted") {
                            this.options.onViewChanged();
                        }
                    }
                    return outcome;
                }),
        };
        this.listings.set(key, listing);
        return listing;
    }

    /** Stops and forgets every listing still running, except the one of `keep`. */
    private abortPendingListings(keep?: string): void {
        for (const [key, listing] of this.listings) {
            if (listing.outcome !== undefined || key === keep) continue;
            listing.controller.abort();
            this.listings.delete(key);
        }
    }

    private trimListings(): void {
        for (const key of this.listings.keys()) {
            if (this.listings.size <= CACHED_LISTINGS) return;
            if (key !== this.resolvedKey) this.listings.delete(key);
        }
    }

    private listLimit(): number {
        return this.options.listLimit ?? COMMIT_RANGE_LIST_LIMIT;
    }

    private stopCursor(): void {
        this.cursorSeq += 1;
        this.cursor?.controller.abort();
        this.cursor = undefined;
    }
}

function countOf(outcome: ListingOutcome | undefined, limit: number): CommitCompareCount {
    switch (outcome?.kind) {
        case undefined:
        case "aborted":
            return { kind: "counting" };
        case "listed":
            return {
                kind: "counted",
                selected: outcome.difference.left.length,
                current: outcome.difference.right.length,
            };
        case "overLimit":
            return { kind: "overLimit", limit };
        case "failed":
            return { kind: "unavailable" };
    }
}

/** The commit-graph check and write, in the repository they were pinned to. */
type CommitGraphGit = Pick<GitOps, "readCommitGraphState" | "writeCommitGraph">;

/**
 * What the commit-graph offer reads through: the host's facade, which follows a repository switch,
 * and `deriveFor`, which pins the repository the slow comparison ran in.
 */
type CommitGraphOfferGit = Pick<GitOps, "getGitDirectories"> & {
    deriveFor(repoRoot: string): CommitGraphGit;
};

/** Git reads a host's comparison needs, including the commit-graph offer and the Files view. */
export type CommitCompareHostGit = CommitCompareGit & CommitGraphOfferGit & CommitCompareFilesGit;

/** What a graph host lends its comparison controller. */
export interface CommitCompareHost {
    readonly git: () => CommitCompareHostGit;
    /** The latest branch list the host posted to its webview. */
    readonly branches: () => readonly Branch[];
    readonly post: (message: CommitCompareInbound) => void;
    /** Reloads the graph's first page after the comparison changed. */
    readonly reload: () => Promise<void>;
    /** Drops the visible rows' commit-check demand before the rows change. */
    readonly invalidateDemand: () => void;
    /** The repository requests are checked against, posted with the comparison's state. */
    readonly repoKey?: () => string | undefined;
    /** The webview's icon theme, for the Files view's rows. */
    readonly iconTheme?: () => CompareFilesIconTheme | undefined;
}

/**
 * The host-facing half of "Compare with Current", so the bottom Git log and the undocked view
 * share one implementation: it validates the webview's requests, posts the banner, and serves the
 * graph's pages while a comparison is open.
 */
export class CommitCompareController {
    private readonly session: CommitCompareSession;
    private readonly files: CommitCompareFiles;
    /** The current-side label the webview last received. */
    private postedCurrent?: string;

    /** Creates the controller for one graph host; it posts and reloads through `host`. */
    constructor(private readonly host: CommitCompareHost) {
        const currentLabel = () => currentBranchLabel(host.branches());
        this.session = new CommitCompareSession({
            git: host.git,
            currentLabel,
            onViewChanged: () => this.post(false),
            onSlowFirstPage: (elapsedMs) =>
                void offerCommitGraphAfterSlowCompare(host.git(), elapsedMs),
            onTipsResolved: () => this.files.update(),
        });
        this.files = new CommitCompareFiles({
            git: host.git,
            post: host.post,
            subject: () => this.session.filesSubject(currentLabel()),
            ...(host.iconTheme && { iconTheme: host.iconTheme }),
        });
    }

    /** Whether the host's page reads go through the comparison. */
    get isActive(): boolean {
        return this.session.isActive;
    }

    /** Handles one comparison message from the webview; its fields are untrusted. */
    async handleMessage(message: CommitCompareOutbound): Promise<void> {
        switch (message.type) {
            case "compareWithCurrent":
                await this.start(message.branchName, message.isRemote);
                return;
            case "swapCompare":
                if (!this.session.isActive) return;
                this.host.invalidateDemand();
                this.session.swap();
                this.post(true);
                this.files.update();
                await this.host.reload();
                return;
            case "closeCompare":
                if (!this.session.isActive) return;
                this.host.invalidateDemand();
                this.leave();
                await this.host.reload();
                return;
            case "showCompareView": {
                if (!this.session.isActive) return;
                const view = readViewMode(message.view);
                this.session.setMode(view);
                this.files.setOpen(view === "files");
                this.post(false);
                return;
            }
            case "requestCompareFiles":
                if (this.session.isActive) this.files.request();
                return;
            case "requestCompareFileStats":
                this.files.requestStats(message.generation, message.paths);
                return;
            case "openCompareFile":
                await this.files.openFile(message.generation, message.path);
                return;
        }
    }

    /**
     * Reads the graph page at `offset`: the compared commits while comparing, otherwise
     * `readLog`'s. A comparison whose branch is gone ends here and the normal page is read. The
     * comparison applies the same search and User, Date and Paths filters as the normal page.
     */
    async readPage(
        offset: number,
        pageSize: number,
        filterText: string,
        readLog: () => Promise<Commit[]>,
        query?: LogQuery,
    ): Promise<CommitComparePage> {
        if (this.session.isActive) {
            try {
                return await this.session.page(offset, pageSize, filterText, query);
            } catch (error) {
                if (!(error instanceof CompareTargetMissingError)) throw error;
                this.leave();
                showTimedInformationMessage(
                    vscode.l10n.t("Comparison closed: {branch} no longer exists.", {
                        branch: error.target.name,
                    }),
                );
            }
        }
        const commits = await readLog();
        return { commits, hasMore: commits.length >= pageSize };
    }

    /** Ends an open comparison without reloading; callers that change filters reload anyway. */
    leave(): void {
        if (!this.session.isActive) return;
        this.session.close();
        this.files.close();
        this.host.post({ type: "setCompare", compare: null, reloads: true });
    }

    /** Ends the comparison and forgets its listings, for a repository switch. */
    reset(): void {
        if (this.session.isActive) {
            this.host.post({ type: "setCompare", compare: null, reloads: false });
        }
        this.session.reset();
        this.files.reset();
    }

    /** Stops the comparison's Git reads when its view closes; a view shown again reads anew. */
    stopReads(): void {
        this.session.stopReads();
        this.files.stopReads();
    }

    /** Shows the Files view's lists with the icon theme the webview now uses. */
    iconThemeChanged(): Promise<void> {
        return this.files.iconThemeChanged();
    }

    /** Re-posts an open comparison to a webview that just reloaded. */
    repost(): void {
        if (this.session.isActive) this.post(true);
    }

    /**
     * Re-posts the banner when a new branch list renames the current side: a checkout to a
     * branch at the same commit changes no tip, so no listing would update it.
     */
    branchesChanged(): void {
        if (!this.session.isActive) return;
        if (currentBranchLabel(this.host.branches()) !== this.postedCurrent) this.post(false);
    }

    private async start(branchName: unknown, isRemote: unknown): Promise<void> {
        if (typeof branchName !== "string" || typeof isRemote !== "boolean") {
            throw new Error("Invalid comparison request received from webview.");
        }
        const branch = this.host
            .branches()
            .find((candidate) => candidate.name === branchName && candidate.isRemote === isRemote);
        if (!branch) {
            throw new Error(
                vscode.l10n.t("Cannot compare {branch}: it is not in the branch list.", {
                    branch: branchName,
                }),
            );
        }
        if (branch.isCurrent && !branch.isRemote) {
            throw new Error(vscode.l10n.t("Cannot compare the current branch with itself."));
        }
        this.host.invalidateDemand();
        this.files.close();
        this.session.start({ name: branch.name, isRemote: branch.isRemote });
        this.post(true);
        await this.host.reload();
    }

    private post(reloads: boolean): void {
        const compare = this.session.view();
        this.postedCurrent = compare?.current;
        const repoKey = this.host.repoKey?.();
        this.host.post({
            type: "setCompare",
            compare,
            reloads,
            ...(repoKey !== undefined && { repoKey }),
        });
    }
}

/** Repositories already offered a commit-graph in this window; the offer is made once per repository. */
const offeredCommitGraphDirectories = new Set<string>();

/**
 * After a slow comparison, offers once per repository to write Git's commit-graph file when the
 * repository has none. Nothing is written unless the user picks the button. Callers do not await
 * the offer, so it never rejects: an unexpected failure is logged.
 */
export async function offerCommitGraphAfterSlowCompare(
    git: CommitGraphOfferGit,
    elapsedMs: number,
): Promise<void> {
    try {
        await offerCommitGraph(git, elapsedMs);
    } catch (error) {
        logGitOpsWarning("Commit-graph offer failed", error);
    }
}

async function offerCommitGraph(git: CommitGraphOfferGit, elapsedMs: number): Promise<void> {
    let directories: { root: string; commonDir: string };
    try {
        // Asked before anything else awaits, so it names the repository that was just compared.
        directories = await git.getGitDirectories();
    } catch (error) {
        logGitOpsWarning("Could not check for a commit-graph file", error);
        return;
    }
    const { root, commonDir } = directories;
    if (offeredCommitGraphDirectories.has(commonDir)) return;
    // Reserved before the check awaits, so two slow comparisons finishing together offer once.
    offeredCommitGraphDirectories.add(commonDir);
    // The check and the write stay in this repository when the user switches to another one.
    const repository = git.deriveFor(root);
    let offer: boolean;
    try {
        offer = (await repository.readCommitGraphState()) === "absent";
    } catch (error) {
        // Released, so a later slow comparison can check again.
        offeredCommitGraphDirectories.delete(commonDir);
        logGitOpsWarning("Could not check for a commit-graph file", error);
        return;
    }
    if (!offer) return;
    const write = vscode.l10n.t("Write Commit-Graph");
    const choice = await vscode.window.showInformationMessage(
        vscode.l10n.t(
            "Comparing these branches took {seconds} s. Git reads history about 10 times faster with a commit-graph file, and this repository has none.",
            { seconds: (elapsedMs / 1000).toFixed(1) },
        ),
        write,
    );
    if (choice !== write) return;
    try {
        await runWithNotificationProgress(vscode.l10n.t("Writing commit-graph..."), () =>
            repository.writeCommitGraph(),
        );
        showTimedInformationMessage(vscode.l10n.t("Wrote the commit-graph file."));
    } catch (error) {
        vscode.window.showErrorMessage(
            vscode.l10n.t("Writing the commit-graph failed: {message}", {
                message: getErrorMessage(error),
            }),
        );
    }
}

/** Test seam: forgets which repositories were offered a commit-graph. */
export function resetCommitGraphOffersForTests(): void {
    offeredCommitGraphDirectories.clear();
}
