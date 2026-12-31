// Editor-area list of the files that differ between one branch and the working tree, with a
// per-file diff. The list is read without writing the index (see `src/git/branchWorkingTreeDiff.ts`)
// and only while the panel is visible; working-tree edits reuse the branch ↔ index half.

import * as vscode from "vscode";
import { GitExecutor } from "../git/executor";
import { GitOps } from "../git/operations";
import { tagRef } from "../git/tags";
import {
    MAX_WORKING_TREE_DIFF_STATS_PATHS,
    combineWithWorkingTree,
    readAllWorkingTreeDiffStats,
    readRevisionIndexDiff,
    readWorkingTreeChangedPaths,
    readIndexSideDiffStats,
    type RevisionIndexDiff,
    type WorkingTreeDiffEntry,
    type WorkingTreeDiffResult,
    type WorkingTreeDiffStat,
    WorkingTreeDiffTooLargeError,
} from "../git/branchWorkingTreeDiff";
import { openRevisionWorkingTreeFileDiff } from "../services/diffService";
import {
    subscribeToRepositoryWorkingTreeChanges,
    type RepositoryWorkingTreeChange,
} from "../services/repositoryChangeEvents";
import type { Branch, ThemeTreeIcon } from "../types";
import { getErrorMessage } from "../utils/errors";
import type {
    WorkingTreeDiffFile,
    WorkingTreeDiffInbound,
    WorkingTreeDiffOutbound,
    WorkingTreeDiffState,
    WorkingTreeDiffStatTuple,
} from "../webviews/protocol/branchWorkingTreeDiff";
import { IconThemeService } from "./shared/IconThemeService";
import { buildWebviewShellHtml } from "./webviewHtml";
import { postWebviewMessage } from "./webviewDelivery";

/** The branch a comparison panel is bound to for its whole life. */
interface BranchWorkingTreeDiffTarget {
    /** Name as the branch tree shows it: `main`, `origin/main`. */
    readonly name: string;
    /** Full ref the panel re-resolves on every refresh. */
    readonly ref: string;
    /** A tag from the Tags section rather than a branch, which only changes what errors say. */
    readonly isTag?: boolean;
}

/** Inputs captured before the panel opens. */
export interface BranchWorkingTreeDiffPanelOptions {
    readonly extensionUri: vscode.Uri;
    readonly repoRoot: string;
    readonly branch: BranchWorkingTreeDiffTarget;
}

/**
 * Opens the comparison for a branch row: a local branch by `refs/heads`, a remote-tracking one by
 * `refs/remotes`, so a local branch named like a remote one is never confused with it.
 */
export function openBranchWorkingTreeDiff(
    extensionUri: vscode.Uri,
    repoRoot: string,
    branch: Pick<Branch, "name" | "isRemote">,
): Promise<void> {
    return BranchWorkingTreeDiffPanel.open({
        extensionUri,
        repoRoot,
        branch: {
            name: branch.name,
            ref: `${branch.isRemote ? "refs/remotes" : "refs/heads"}/${branch.name}`,
        },
    });
}

/** Opens the comparison for a tag from the Tags section, by its full ref `refs/tags/<name>`. */
export function openTagWorkingTreeDiff(
    extensionUri: vscode.Uri,
    repoRoot: string,
    tagName: string,
): Promise<void> {
    return BranchWorkingTreeDiffPanel.open({
        extensionUri,
        repoRoot,
        branch: { name: tagName, ref: tagRef(tagName), isTag: true },
    });
}

/** How much of the comparison a change can have invalidated, smallest first. */
const enum Staleness {
    None = 0,
    /** Working-tree files changed: only the paths that differ from the index are re-read. */
    WorkingTree = 1,
    /** The index changed: branch ↔ index is re-read too. */
    Index = 2,
    /** A ref changed: the branch is resolved again before anything else. */
    Revision = 3,
}

/** Waits this long after the last change so a burst of saves reads the repository once. */
const REFRESH_DEBOUNCE_MS = 200;
/** Lists kept after their panel closes, so reopening one shows it before it is re-read. */
const CACHED_LISTS = 4;
/** Largest statistics request the webview may send at once. */
const MAX_STATS_REQUEST_PATHS = 512;

const statKey = (entry: WorkingTreeDiffEntry): string => `${entry.oldPath ?? ""}\0${entry.path}`;

/** Owns one branch ↔ working-tree comparison editor. */
export class BranchWorkingTreeDiffPanel {
    private static readonly panels = new Map<string, BranchWorkingTreeDiffPanel>();
    private static readonly lists = new Map<string, WorkingTreeDiffResult>();

    private readonly executor: GitExecutor;
    private readonly gitOps: GitOps;
    private readonly iconTheme: IconThemeService;
    private readonly disposables: vscode.Disposable[] = [];
    private closed = false;
    private ready = false;
    private oid: string | undefined;
    private revisionIndex: RevisionIndexDiff | undefined;
    private result: WorkingTreeDiffResult | undefined;
    private files = new Map<string, WorkingTreeDiffEntry>();
    private stats = new Map<string, WorkingTreeDiffStat>();
    private generation = 0;
    private stale = Staleness.Revision;
    /** Staleness taken by refreshes that have not committed yet; a superseding refresh keeps it. */
    private uncommitted = Staleness.None;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private refreshController: AbortController | undefined;
    private refreshSequence = 0;
    private statsController = new AbortController();
    private statsQueue: WorkingTreeDiffEntry[] = [];
    private statsQueued = new Set<string>();
    private statsRunning = false;
    private fullStatsRunning = false;

    private constructor(
        private readonly panel: vscode.WebviewPanel,
        private readonly options: BranchWorkingTreeDiffPanelOptions,
        key: string,
    ) {
        this.executor = new GitExecutor(options.repoRoot);
        this.gitOps = new GitOps(this.executor);
        this.iconTheme = new IconThemeService(options.extensionUri);
        this.iconTheme.attachWebview(panel.webview);
        this.disposables.push(
            this.iconTheme,
            panel.webview.onDidReceiveMessage((raw: unknown) => this.receive(raw)),
            panel.onDidChangeViewState(() => {
                if (panel.visible && this.stale !== Staleness.None) this.schedule(0);
            }),
            subscribeToRepositoryWorkingTreeChanges(options.repoRoot, (event) =>
                this.observe(event),
            ),
        );
        panel.onDidDispose(() => {
            this.closed = true;
            this.refreshController?.abort();
            this.statsController.abort();
            if (this.timer !== undefined) clearTimeout(this.timer);
            for (const disposable of this.disposables) disposable.dispose();
            BranchWorkingTreeDiffPanel.panels.delete(key);
        });
        panel.webview.html = buildWebviewShellHtml({
            extensionUri: options.extensionUri,
            webview: panel.webview,
            scriptFile: "webview-branchworktreediff.js",
            title: panel.title,
            e2eViewId: "branch-worktree-diff",
        });
    }

    /** Opens the comparison for one branch, or reveals the one already open. */
    static open(options: BranchWorkingTreeDiffPanelOptions): Promise<void> {
        const key = JSON.stringify([options.repoRoot, options.branch.ref]);
        const existing = this.panels.get(key);
        if (existing) {
            existing.panel.reveal();
            return Promise.resolve();
        }
        const panel = vscode.window.createWebviewPanel(
            "intelligit.branchWorkingTreeDiff",
            vscode.l10n.t("{branch} ↔ Working Tree", { branch: options.branch.name }),
            vscode.ViewColumn.Active,
            {
                enableScripts: true,
                enableFindWidget: true,
                retainContextWhenHidden: true,
                localResourceRoots: [vscode.Uri.joinPath(options.extensionUri, "dist")],
            },
        );
        this.panels.set(key, new BranchWorkingTreeDiffPanel(panel, options, key));
        return Promise.resolve();
    }

    /** Validates webview requests against the list this host last posted. */
    private async receive(raw: unknown): Promise<void> {
        if (!raw || typeof raw !== "object" || this.closed) return;
        const message = raw as Partial<WorkingTreeDiffOutbound> & Record<string, unknown>;
        try {
            if (message.type === "worktreeDiffReady") {
                this.ready = true;
                if (this.result) await this.publish(false);
                this.schedule(0);
            } else if (message.type === "worktreeDiffRefresh") {
                this.markStale(Staleness.Revision);
                this.schedule(0);
            } else if (message.type === "worktreeDiffStats") {
                this.requestStats(message.generation, message.paths);
            } else if (message.type === "worktreeDiffOpen") {
                await this.openFile(message.generation, message.path, message.swapped);
            }
        } catch (error) {
            this.post({ type: "worktreeDiffError", message: describeError(error) });
        }
    }

    /** Maps a repository change onto the part of the comparison it can have invalidated. */
    private observe(event: RepositoryWorkingTreeChange): void {
        if (event.unsaved) return;
        // `git-state` covers packed-refs and HEAD, which can move the branch as well as the
        // index; re-resolving the branch costs one rev-parse.
        this.markStale(
            event.source === "workspace-file"
                ? Staleness.WorkingTree
                : event.source === "git-refs" || event.source === "git-state"
                  ? Staleness.Revision
                  : Staleness.Index,
        );
        if (this.panel.visible) this.schedule(REFRESH_DEBOUNCE_MS);
    }

    private markStale(level: Staleness): void {
        if (level > this.stale) this.stale = level;
    }

    /** Debounces a refresh; a hidden panel waits until it is shown again. */
    private schedule(delay: number): void {
        if (this.closed || !this.ready || this.stale === Staleness.None) return;
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = undefined;
            if (this.panel.visible) void this.refresh();
        }, delay);
    }

    /** Re-reads what the recorded staleness requires; a newer refresh supersedes this one. */
    private async refresh(): Promise<void> {
        const level = this.stale > this.uncommitted ? this.stale : this.uncommitted;
        this.uncommitted = level;
        this.stale = Staleness.None;
        this.refreshController?.abort();
        const controller = new AbortController();
        this.refreshController = controller;
        const sequence = ++this.refreshSequence;
        const { signal } = controller;
        this.post({ type: "worktreeDiffRefreshing", refreshing: true });
        try {
            const oid =
                level >= Staleness.Revision || this.oid === undefined
                    ? await this.resolveRevision(signal)
                    : this.oid;
            if (sequence !== this.refreshSequence) return;
            const cached = this.result
                ? undefined
                : BranchWorkingTreeDiffPanel.lists.get(this.cacheKey(oid));
            if (cached) {
                this.oid = oid;
                this.revisionIndex = undefined;
                this.apply(cached, true);
                await this.publish(false);
            }
            // The revision is committed together with its list, so a file opened meanwhile is
            // still read at the revision its row was listed for.
            const rereadIndex =
                oid !== this.oid || level >= Staleness.Index || this.revisionIndex === undefined;
            const [revisionIndex, changed] = await Promise.all([
                rereadIndex || this.revisionIndex === undefined
                    ? readRevisionIndexDiff(this.executor, oid, signal)
                    : this.revisionIndex,
                readWorkingTreeChangedPaths(this.executor, signal),
            ]);
            const result = await combineWithWorkingTree(
                this.executor,
                this.options.repoRoot,
                revisionIndex,
                changed,
                signal,
            );
            if (sequence !== this.refreshSequence || this.closed) return;
            this.uncommitted = Staleness.None;
            this.oid = oid;
            this.revisionIndex = revisionIndex;
            this.apply(result, rereadIndex);
            this.remember(oid, result);
            await this.publish(rereadIndex);
        } catch (error) {
            if (signal.aborted || sequence !== this.refreshSequence) return;
            this.post({ type: "worktreeDiffError", message: describeError(error) });
        } finally {
            if (sequence === this.refreshSequence)
                this.post({ type: "worktreeDiffRefreshing", refreshing: false });
        }
    }

    private async resolveRevision(signal: AbortSignal): Promise<string> {
        const result = await this.executor.runBinary(
            [
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                `${this.options.branch.ref}^{commit}`,
            ],
            { signal, expectedExitCodes: [0, 1] },
        );
        const oid = result.stdout.toString("utf8").trim();
        if (result.exitCode !== 0 || !oid)
            throw new Error(
                this.options.branch.isTag
                    ? vscode.l10n.t("Tag {tag} no longer exists.", {
                          tag: this.options.branch.name,
                      })
                    : vscode.l10n.t("Branch {branch} no longer exists.", {
                          branch: this.options.branch.name,
                      }),
            );
        return oid;
    }

    /** Installs a new list, keeping only the line counts it cannot have changed. */
    private apply(result: WorkingTreeDiffResult, indexChanged: boolean): void {
        const previous = this.result;
        this.result = result;
        this.files = new Map(result.entries.map((entry) => [entry.path, entry]));
        this.statsController.abort();
        this.statsController = new AbortController();
        this.statsQueue = [];
        this.statsQueued.clear();
        this.fullStatsRunning = false;
        if (indexChanged || !previous) {
            this.stats.clear();
            return;
        }
        // Outside both working-tree sets the file equals its unchanged index entry.
        const touched = new Set([
            ...previous.workingTreePaths.keys(),
            ...result.workingTreePaths.keys(),
        ]);
        const listed = new Set(result.entries.map(statKey));
        for (const key of [...this.stats.keys()]) {
            const path = key.slice(key.indexOf("\0") + 1);
            const oldPath = key.slice(0, key.indexOf("\0"));
            if (!listed.has(key) || touched.has(path) || (oldPath && touched.has(oldPath)))
                this.stats.delete(key);
        }
    }

    private remember(oid: string, result: WorkingTreeDiffResult): void {
        const key = this.cacheKey(oid);
        const lists = BranchWorkingTreeDiffPanel.lists;
        lists.delete(key);
        lists.set(key, result);
        while (lists.size > CACHED_LISTS) lists.delete(lists.keys().next().value as string);
    }

    private cacheKey(oid: string): string {
        return `${this.options.repoRoot}\0${oid}`;
    }

    /** Posts the current list as a new generation; `readAllStats` starts the one full count. */
    private async publish(readAllStats: boolean): Promise<void> {
        const result = this.result;
        const oid = this.oid;
        if (!result || !oid || !this.ready) return;
        const generation = ++this.generation;
        await this.iconTheme.initIconThemeData();
        // Renamed rows also carry their branch-side icon, shown when the sides are swapped.
        const renamed = result.entries.filter((entry) => entry.oldPath !== undefined);
        const paths = [
            ...result.entries.map((entry) => entry.path),
            ...renamed.map((entry) => entry.oldPath as string),
        ];
        const [decorated, folderIconsByName] = await Promise.all([
            this.iconTheme.decorateFilePaths<{ path: string; icon?: ThemeTreeIcon }>(
                paths.map((path) => ({ path })),
            ),
            this.iconTheme.getFolderIconsByPaths(paths),
        ]);
        if (generation !== this.generation || result !== this.result || this.closed) return;
        const icons: ThemeTreeIcon[] = [];
        const iconIndexes = new Map<string, number>();
        const indexOf = (icon: ThemeTreeIcon | undefined): number | undefined => {
            if (!icon) return undefined;
            const iconKey = JSON.stringify(icon);
            let iconIndex = iconIndexes.get(iconKey);
            if (iconIndex === undefined) {
                iconIndex = icons.push(icon) - 1;
                iconIndexes.set(iconKey, iconIndex);
            }
            return iconIndex;
        };
        const oldIcons = new Map(
            renamed.map((entry, index) => [entry, decorated[result.entries.length + index]?.icon]),
        );
        const files = result.entries.map((entry, index): WorkingTreeDiffFile => {
            const iconIndex = indexOf(decorated[index]?.icon);
            const oldIconIndex = indexOf(oldIcons.get(entry));
            const stat = this.stats.get(statKey(entry));
            return {
                path: entry.path,
                ...(entry.oldPath === undefined ? {} : { oldPath: entry.oldPath }),
                status: entry.status,
                ...(stat ? { additions: stat.additions, deletions: stat.deletions } : {}),
                ...(iconIndex === undefined ? {} : { iconIndex }),
                ...(oldIconIndex === undefined ? {} : { oldIconIndex }),
            };
        });
        const { folderIcons, iconFonts } = this.iconTheme.getThemeData();
        const state: WorkingTreeDiffState = {
            generation,
            branch: this.options.branch.name,
            revision: oid.slice(0, 8),
            files,
            renameDetectionSkipped: result.renameDetectionSkipped,
            icons,
            folderIcon: folderIcons.folderIcon,
            folderExpandedIcon: folderIcons.folderExpandedIcon,
            folderIconsByName,
            iconFonts,
        };
        this.post({ type: "worktreeDiffState", state });
        const pending = result.entries.filter((entry) => !this.stats.has(statKey(entry)));
        if (pending.length <= MAX_WORKING_TREE_DIFF_STATS_PATHS) this.enqueueStats(pending);
        else if (readAllStats) this.readAllStats();
    }

    /**
     * Counts every listed file in one Git run, once per list. Visible rows whose working tree
     * equals the index are still served first by small index-side reads.
     */
    private readAllStats(): void {
        if (this.fullStatsRunning || !this.oid || !this.result) return;
        this.fullStatsRunning = true;
        void this.readAllStatsNow(this.result, this.oid, this.statsController.signal);
    }

    /**
     * Counts belong to the list they were read for, not to a generation: a webview reload
     * re-posts the same list under a new generation and the counts still apply to it.
     */
    private async readAllStatsNow(
        result: WorkingTreeDiffResult,
        oid: string,
        signal: AbortSignal,
    ): Promise<void> {
        try {
            const all = await readAllWorkingTreeDiffStats(this.executor, oid, signal);
            if (signal.aborted || result !== this.result) return;
            const stats: WorkingTreeDiffStatTuple[] = [];
            for (const entry of result.entries) {
                const key = statKey(entry);
                if (this.stats.has(key)) continue;
                const stat = all.get(entry.path) ?? { additions: 0, deletions: 0 };
                this.stats.set(key, stat);
                stats.push([entry.path, stat.additions, stat.deletions]);
            }
            this.post({
                type: "worktreeDiffStatsResult",
                generation: this.generation,
                read: "full",
                stats,
            });
        } catch (error) {
            if (signal.aborted) return;
            this.post({ type: "worktreeDiffError", message: describeError(error), read: "full" });
        } finally {
            // A newer list has its own run; a failed run leaves room for the next request.
            if (!signal.aborted && result === this.result) this.fullStatsRunning = false;
        }
    }

    /** Queues visible rows of the current generation that have no line counts yet. */
    private requestStats(generation: unknown, paths: unknown): void {
        if (generation !== this.generation) return;
        if (!Array.isArray(paths) || paths.length > MAX_STATS_REQUEST_PATHS)
            throw new Error("Invalid line-count request from the comparison panel.");
        const entries: WorkingTreeDiffEntry[] = [];
        for (const path of paths as unknown[]) {
            const entry = typeof path === "string" ? this.files.get(path) : undefined;
            if (!entry) throw new Error("Invalid line-count request from the comparison panel.");
            entries.push(entry);
        }
        this.enqueueStats(entries);
    }

    /**
     * Routes rows without line counts: a file whose working tree equals the index is read
     * index-side in a small batch; one whose working tree differs waits for the full count.
     */
    private enqueueStats(entries: readonly WorkingTreeDiffEntry[]): void {
        const changed = this.result?.workingTreePaths;
        let needsFullCount = false;
        for (const entry of entries) {
            const key = statKey(entry);
            if (this.stats.has(key) || this.statsQueued.has(key)) continue;
            if (
                changed?.has(entry.path) ||
                (entry.oldPath !== undefined && changed?.has(entry.oldPath))
            ) {
                needsFullCount = true;
                continue;
            }
            this.statsQueued.add(key);
            this.statsQueue.push(entry);
        }
        if (needsFullCount) this.readAllStats();
        if (!this.statsRunning && this.statsQueue.length) void this.drainStats();
    }

    /** Reads queued rows in small index-side batches, one Git run at a time. */
    private async drainStats(): Promise<void> {
        this.statsRunning = true;
        try {
            while (this.statsQueue.length && !this.closed) {
                const { signal } = this.statsController;
                const result = this.result;
                const oid = this.oid;
                const batch = this.statsQueue
                    .splice(0, MAX_WORKING_TREE_DIFF_STATS_PATHS)
                    .filter((entry) => !this.stats.has(statKey(entry)));
                if (!batch.length || !oid) continue;
                try {
                    // Batches are sequential on purpose: one bounded Git process at a time.
                    // react-doctor-disable-next-line react-doctor/async-await-in-loop
                    const read = await readIndexSideDiffStats(this.executor, oid, batch, signal);
                    if (signal.aborted || result !== this.result) continue;
                    const stats: WorkingTreeDiffStatTuple[] = [];
                    for (const entry of batch) {
                        const stat = read.get(entry.path) ?? { additions: 0, deletions: 0 };
                        this.stats.set(statKey(entry), stat);
                        this.statsQueued.delete(statKey(entry));
                        stats.push([entry.path, stat.additions, stat.deletions]);
                    }
                    this.post({
                        type: "worktreeDiffStatsResult",
                        generation: this.generation,
                        read: "index",
                        stats,
                    });
                } catch (error) {
                    if (signal.aborted) continue;
                    // The next request for any rows retries this batch first, so a later
                    // index-side result means it recovered.
                    this.statsQueue.unshift(...batch);
                    throw error;
                }
            }
        } catch (error) {
            this.post({ type: "worktreeDiffError", message: describeError(error), read: "index" });
        } finally {
            this.statsRunning = false;
        }
    }

    /**
     * Opens one file of the list the webview shows; a path that list does not hold, or a list
     * the host has replaced since, is refused.
     */
    private async openFile(generation: unknown, path: unknown, swapped: unknown): Promise<void> {
        if (typeof path !== "string" || typeof swapped !== "boolean")
            throw new Error("Invalid file request from the comparison panel.");
        const entry = generation === this.generation ? this.files.get(path) : undefined;
        if (!entry || !this.oid)
            throw new Error(vscode.l10n.t("The file list changed. Select the file again."));
        await openRevisionWorkingTreeFileDiff(
            {
                repoRoot: this.options.repoRoot,
                oid: this.oid,
                revisionLabel: this.options.branch.name,
                path: entry.path,
                ...(entry.oldPath === undefined ? {} : { oldPath: entry.oldPath }),
                swapped,
            },
            this.gitOps,
        );
    }

    /** Never posts to a closed panel. */
    private post(message: WorkingTreeDiffInbound): void {
        if (!this.closed && this.ready)
            postWebviewMessage(this.panel.webview, message, "Branch working-tree diff");
    }
}

/** The list's own budget error reads as advice; any other failure keeps Git's message. */
function describeError(error: unknown): string {
    return error instanceof WorkingTreeDiffTooLargeError
        ? vscode.l10n.t(
              "Too many differences to list. Compare a branch closer to the working tree.",
          )
        : getErrorMessage(error);
}
