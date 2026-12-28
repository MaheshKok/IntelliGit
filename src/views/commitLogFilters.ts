// Host side of the Git log's User, Date and Paths filters, shared by the bottom Git log and the
// IntelliGit tab: the filters' state, the webview's requests about them, and the query their log
// pages are read with. Git does the filtering; nothing here reads more than the page shown.

import { realpath } from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";
import { userAuthorPatterns, type GitUserIdentity, type LogQuery } from "../git/logQuery";
import type { GitOps } from "../git/operations";
import { logGitOpsWarning } from "../git/operationSupport";
import type { Commit } from "../types";
import {
    EMPTY_LOG_FILTERS,
    hasLogFilters,
    MAX_LOG_FILTER_PATHS,
    type CommitLogFilters,
    type LogDateFilter,
    type LogDatePreset,
    type LogFiltersInbound,
    type LogFiltersOutbound,
} from "../webviews/protocol/logFilters";
import { assertNumber, readCommitLogFilters } from "./messageValidation";

/** Git reads the filters make; a provider's `GitOps` satisfies it. */
export type CommitLogFilterGit = Pick<
    GitOps,
    "getLog" | "getRecentAuthors" | "getUserIdentity" | "getRepositoryRoot"
>;

/** What a graph host lends its filter controller. */
export interface CommitLogFilterHost {
    /** The host's Git facade, read at every call so a repository switch is followed. */
    readonly git: () => CommitLogFilterGit;
    readonly post: (message: LogFiltersInbound) => void;
    /** Reloads the graph's first page after the filters changed. */
    readonly reload: () => Promise<void>;
    /** Drops the visible rows' commit-check demand before the rows change. */
    readonly invalidateDemand: () => void;
    readonly now?: () => number;
}

const HOUR_MS = 60 * 60 * 1000;
const PRESET_SPAN_MS: Record<LogDatePreset, number> = {
    last24Hours: 24 * HOUR_MS,
    last7Days: 7 * 24 * HOUR_MS,
    last30Days: 30 * 24 * HOUR_MS,
};

/** The Date filter's bounds in Unix seconds; a preset counts back from `nowMs`. */
function dateBounds(date: LogDateFilter | null, nowMs: number): { since?: number; until?: number } {
    if (!date) return {};
    if (date.kind === "preset") {
        return { since: Math.floor((nowMs - PRESET_SPAN_MS[date.preset]) / 1000) };
    }
    return {
        ...(date.since !== undefined && { since: Math.floor(date.since / 1000) }),
        ...(date.until !== undefined && { until: Math.floor(date.until / 1000) }),
    };
}

/**
 * The repository-relative path of a picked file or folder: `""` for the repository root itself,
 * `null` for anything outside it. The real paths are compared too, so a folder reached through a
 * symbolic link (such as macOS's `/tmp`) still counts as inside.
 */
/**
 * Whether a picked repository path passes the check every later filter change sends it through,
 * which refuses control characters (`assertRepoRelativePath`).
 */
function isSendablePath(repoPath: string): boolean {
    return !/[\0\r\n]/.test(repoPath);
}

async function repositoryPath(fsPath: string, root: string): Promise<string | null> {
    const candidates: [string, string][] = [[root, fsPath]];
    // A path that cannot be resolved keeps the plain comparison above, which is still exact for it.
    const [realRoot, realTarget] = await Promise.all([
        realpath(root).catch(() => undefined),
        realpath(fsPath).catch(() => undefined),
    ]);
    if (realRoot && realTarget) candidates.push([realRoot, realTarget]);
    for (const [base, target] of candidates) {
        const relative = path.relative(base, target);
        if (relative === "") return "";
        if (
            relative === ".." ||
            relative.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relative)
        ) {
            continue;
        }
        return relative.split(path.sep).join("/");
    }
    return null;
}

/**
 * What the Paths picker may select. macOS's dialog picks files and folders together; on Windows
 * and Linux a dialog that allows both shows only folders, so the user says which first. Returns
 * `undefined` when that question is dismissed.
 */
async function pathPickTargets(): Promise<
    { canSelectFiles: boolean; canSelectFolders: boolean } | undefined
> {
    if (process.platform === "darwin") return { canSelectFiles: true, canSelectFolders: true };
    const picked = await vscode.window.showQuickPick(
        [
            { label: vscode.l10n.t("Files"), canSelectFiles: true, canSelectFolders: false },
            { label: vscode.l10n.t("Folders"), canSelectFiles: false, canSelectFolders: true },
        ],
        { placeHolder: vscode.l10n.t("Filter the log by files or by folders?") },
    );
    return (
        picked && {
            canSelectFiles: picked.canSelectFiles,
            canSelectFolders: picked.canSelectFolders,
        }
    );
}

/**
 * One graph host's User, Date and Paths filters.
 *
 * The host keeps them for its view, like the branch filter, and clears them with the other
 * repository-scoped filters on a repository switch. Each first page resolves them into a
 * {@link LogQuery} ("Last 7 days" counts back from that moment), which the pages after it reuse so
 * paging never shifts. A new first page stops the Git process of the previous filtered read.
 */
export class CommitLogFilterController {
    private filters: CommitLogFilters = EMPTY_LOG_FILTERS;
    /** The patterns that stand for "me", read once per repository when "me" is first chosen. */
    private mePatterns?: ReturnType<typeof userAuthorPatterns>;
    private resolved?: LogQuery;
    private reads = new AbortController();
    private authorsRead?: AbortController;
    /** Advances on a repository switch, so an answer read for the previous repository is dropped. */
    private generation = 0;
    /** Counts filter changes, so one still reading the user's identity yields to a newer one. */
    private requests = 0;

    /** Creates the controller for one graph host; it posts and reloads through `host`. */
    constructor(private readonly host: CommitLogFilterHost) {}

    /** Handles one filter message from the webview; its fields are untrusted. */
    async handleMessage(message: LogFiltersOutbound): Promise<void> {
        if (
            message.type !== "requestLogAuthors" &&
            assertNumber(message.epoch, "epoch") !== this.generation
        ) {
            // Chosen before a repository switch: the webview is shown what holds now instead.
            this.post();
            return;
        }
        switch (message.type) {
            case "setLogFilters": {
                let filters: CommitLogFilters;
                try {
                    filters = readCommitLogFilters(message.filters);
                } catch (error) {
                    // The webview already shows what it asked for; it must show what still holds.
                    this.post();
                    throw error;
                }
                await this.apply(filters);
                return;
            }
            case "requestLogAuthors":
                await this.sendAuthors(assertNumber(message.requestId, "requestId"));
                return;
            case "pickLogPaths":
                await this.pickPaths();
                return;
        }
    }

    /**
     * Posts the filters and epoch to a webview that has just (re)loaded, which knows neither and
     * keeps its filter buttons disabled until it does.
     */
    repost(): void {
        this.post();
    }

    /**
     * Clears the filters and everything read for them, for a repository switch. Returns whether a
     * filter was set, so the rows listed with it are no longer a page of the log.
     */
    reset(): boolean {
        const hadFilters = hasLogFilters(this.filters);
        this.generation += 1;
        this.stopReads();
        this.mePatterns = undefined;
        this.resolved = undefined;
        this.filters = EMPTY_LOG_FILTERS;
        // Posted even with no filter set: the new epoch refuses requests chosen before the switch.
        this.post();
        return hadFilters;
    }

    private post(): void {
        this.host.post({ type: "logFilters", filters: this.filters, epoch: this.generation });
    }

    /** Stops the running filtered reads, for a view that closes; the next first page reads anew. */
    stopReads(): void {
        this.reads.abort();
        this.reads = new AbortController();
        this.authorsRead?.abort();
        this.authorsRead = undefined;
    }

    /** Starts a first page: stops the previous page's filtered read and resolves the filters. */
    startFirstPage(): void {
        this.reads.abort();
        this.reads = new AbortController();
        this.resolved = this.resolve();
    }

    /** The query the current pages read with; `undefined` while no filter is set. */
    query(): LogQuery | undefined {
        return this.resolved;
    }

    /**
     * Reads one log page with the filters. Without a filter it is the same read as before the
     * filters existed: no query, and nothing to cancel.
     */
    readLog(
        pageSize: number,
        revision: string | undefined,
        filterText: string | undefined,
        offset: number,
    ): Promise<Commit[]> {
        const git = this.host.git();
        const query = this.resolved;
        return query
            ? git.getLog(pageSize, revision, filterText, offset, {
                  query,
                  signal: this.reads.signal,
              })
            : git.getLog(pageSize, revision, filterText, offset);
    }

    private resolve(): LogQuery | undefined {
        const filters = this.filters;
        if (!hasLogFilters(filters)) return undefined;
        const me = filters.me ? this.mePatterns : undefined;
        const authors = [...filters.authors, ...(me?.authors ?? [])];
        const authorNames = me?.authorNames ?? [];
        const { since, until } = dateBounds(filters.date, (this.host.now ?? Date.now)());
        return {
            ...(authors.length > 0 && { authors }),
            ...(authorNames.length > 0 && { authorNames }),
            ...(since !== undefined && { since }),
            ...(until !== undefined && { until }),
            ...(filters.paths.length > 0 && { paths: filters.paths }),
        };
    }

    /**
     * Applies validated filters and reloads the first page. "Me" is resolved first; without a
     * configured or readable Git user it is dropped with a warning, so the User filter never
     * silently lists every author. A newer change made while the identity is read wins over this.
     */
    private async apply(requested: CommitLogFilters): Promise<void> {
        const generation = this.generation;
        const request = ++this.requests;
        const current = (): boolean => generation === this.generation && request === this.requests;
        let filters = requested;
        if (filters.me && this.mePatterns === undefined) {
            let identity: GitUserIdentity | null = null;
            try {
                identity = await this.host.git().getUserIdentity();
            } catch (error) {
                // As without a configured user: "me" is dropped and the other filters still apply.
                logGitOpsWarning("Reading the Git user for the log's User filter failed", error);
            }
            if (!current()) return;
            this.mePatterns = userAuthorPatterns(identity ?? { name: "", email: "" });
        }
        if (
            filters.me &&
            this.mePatterns?.authors.length === 0 &&
            this.mePatterns.authorNames.length === 0
        ) {
            void vscode.window.showWarningMessage(
                vscode.l10n.t(
                    "Set user.name or user.email in your Git config to show your own commits.",
                ),
            );
            filters = { ...filters, me: false };
            // Read again next time: the user may set it before choosing "me" again.
            this.mePatterns = undefined;
        }
        this.filters = filters;
        this.host.invalidateDemand();
        this.post();
        await this.host.reload();
    }

    /** Answers the User menu with the recent authors and the user's own identity. */
    private async sendAuthors(requestId: number): Promise<void> {
        this.authorsRead?.abort();
        const controller = new AbortController();
        this.authorsRead = controller;
        const generation = this.generation;
        const git = this.host.git();
        try {
            const [authors, me] = await Promise.all([
                git.getRecentAuthors(controller.signal),
                git.getUserIdentity(controller.signal),
            ]);
            if (controller.signal.aborted || generation !== this.generation) return;
            this.host.post({ type: "logAuthors", requestId, authors, me });
        } catch (error) {
            if (controller.signal.aborted || generation !== this.generation) return;
            logGitOpsWarning("Reading the authors for the Git log's User filter failed", error);
            this.host.post({ type: "logAuthors", requestId, authors: [], me: null, failed: true });
        } finally {
            if (this.authorsRead === controller) this.authorsRead = undefined;
        }
    }

    /** Lets the user pick files or folders of the repository and adds them to the Paths filter. */
    private async pickPaths(): Promise<void> {
        const generation = this.generation;
        const root = (await this.host.git().getRepositoryRoot()).trim();
        if (generation !== this.generation) return;
        const targets = await pathPickTargets();
        if (!targets || generation !== this.generation) return;
        const picked = await vscode.window.showOpenDialog({
            ...targets,
            canSelectMany: true,
            defaultUri: vscode.Uri.file(root),
            openLabel: vscode.l10n.t("Filter by Paths"),
            title: vscode.l10n.t("Show the commits that changed these files or folders"),
        });
        if (!picked?.length || generation !== this.generation) return;
        const resolved = await Promise.all(
            picked.map(async (uri) =>
                uri.scheme === "file" ? repositoryPath(uri.fsPath, root) : null,
            ),
        );
        if (generation !== this.generation) return;
        if (resolved.includes(null)) {
            void vscode.window.showWarningMessage(
                vscode.l10n.t("Only files and folders inside the repository can filter its log."),
            );
        }
        // The repository root itself stands for the whole history, so it adds no path. A name
        // the webview could not send back, such as one with a line break, is left out.
        const inside = resolved.filter((value): value is string => Boolean(value));
        const added = inside.filter(isSendablePath);
        if (added.length < inside.length) {
            void vscode.window.showWarningMessage(
                vscode.l10n.t("Paths with line breaks can't filter the log."),
            );
        }
        if (added.length === 0) return;
        const paths = [...new Set([...this.filters.paths, ...added])];
        if (paths.length > MAX_LOG_FILTER_PATHS) {
            void vscode.window.showWarningMessage(
                vscode.l10n.t("The Paths filter can hold at most {count} files or folders.", {
                    count: MAX_LOG_FILTER_PATHS,
                }),
            );
            return;
        }
        await this.apply({ ...this.filters, paths });
    }
}
