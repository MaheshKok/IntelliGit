// Host side of the Files view of "Compare with Current". `CommitCompareController` owns one, so
// the bottom Git log and the IntelliGit tab share it.
//
// Nothing is read until the Files view asks for its list. The list compares the listed side's tip
// with the merge base of both tips -- the files the Log view's commits changed -- so Swap lists
// the other side's changes since the same base. Lists are cached per pair of tips and direction.
// Line counts are read only for the rows the webview shows, a few files per Git run, and every
// read stops once a newer list, a swap, the Log view or a closed comparison supersedes it.

import * as vscode from "vscode";
import {
    COMPARE_FILE_LIMIT,
    MAX_COMPARE_FILE_STATS_PATH_BYTES,
    MAX_COMPARE_FILE_STATS_PATHS,
    compareFileStatsPathBytes,
    type CompareFileEntry,
    type CompareFileList,
    type CompareFileStat,
} from "../git/compareFiles";
import type { GitOps } from "../git/operations";
import { logGitOpsWarning } from "../git/operationSupport";
import { openRevisionPairFileDiff, type RevisionPairFileDiff } from "../services/diffService";
import type { ThemeFolderIconMap, ThemeTreeIcon } from "../types";
import { getErrorMessage } from "../utils/errors";
import type {
    CommitCompareDirection,
    CommitCompareFile,
    CommitCompareFilesState,
    CommitCompareFileStat,
    CommitCompareInbound,
} from "../webviews/protocol/commitCompare";
import type { IconThemeService } from "./shared/IconThemeService";
import { assertNumber, assertString, assertStringArray } from "./messageValidation";

/** Git reads the Files view makes; a provider's `GitOps` satisfies it. */
export type CommitCompareFilesGit = Pick<
    GitOps,
    | "resolveCommitObjectId"
    | "getMergeBase"
    | "getCompareFiles"
    | "getCompareFileStats"
    | "getGitDirectories"
    | "getFileContentAtRef"
    | "deriveFor"
>;

/** The host webview's icon theme, so listed files show the icons of its other file trees. */
export type CompareFilesIconTheme = Pick<
    IconThemeService,
    "initIconThemeData" | "decorateFilePaths" | "getFolderIconsByPaths" | "getThemeData"
>;

/** Both tips of a comparison, as full object IDs. */
export interface CompareTips {
    readonly selected: string;
    readonly current: string;
}

/** The comparison the Files view lists. */
export interface CompareFilesSubject {
    /** Full ref of the compared branch, `refs/heads/...` or `refs/remotes/...`. */
    readonly selectedRef: string;
    /** The compared branch as the branch tree names it. */
    readonly selectedLabel: string;
    /** The current branch's name, or `HEAD` when it is detached. */
    readonly currentLabel: string;
    readonly direction: CommitCompareDirection;
    /** Both tips as the Log view's latest first page resolved them, when it has. */
    readonly tips?: CompareTips;
}

/** Callbacks a comparison controller gives its Files view. */
export interface CommitCompareFilesOptions {
    /** The host's Git facade, read at every call so a repository switch is followed. */
    readonly git: () => CommitCompareFilesGit;
    readonly post: (message: CommitCompareInbound) => void;
    /** The comparison that is open, or `undefined`. */
    readonly subject: () => CompareFilesSubject | undefined;
    readonly iconTheme?: () => CompareFilesIconTheme | undefined;
    /** Test seam: opens one file's diff. */
    readonly openDiff?: (
        request: RevisionPairFileDiff,
        git: CommitCompareFilesGit,
    ) => Promise<void>;
    readonly log?: (context: string, error: unknown) => void;
}

/** Largest line-count request the webview may send at once. */
const MAX_STATS_REQUEST_PATHS = 512;
/** Lists kept for tips and directions already listed, so swapping back and forth stays cheap. */
const CACHED_READS = 4;

interface ListIcons {
    readonly icons: ThemeTreeIcon[];
    /** Index into `icons` for each listed file, in list order. */
    readonly indexes: readonly (number | undefined)[];
    readonly folderIconsByName: ThemeFolderIconMap;
    readonly folderIcon?: ThemeTreeIcon;
    readonly folderExpandedIcon?: ThemeTreeIcon;
}

interface ListedRead extends CompareFileList {
    readonly kind: "listed";
    readonly key: string;
    readonly base: string;
    readonly tip: string;
    readonly byPath: ReadonlyMap<string, CompareFileEntry>;
    /** Drawn from the icon theme in use, and drawn again when it changes. */
    icons: ListIcons;
    /** The icon theme change `icons` were drawn after. */
    iconThemeChange: number;
    /** Line counts read so far, by path. */
    readonly stats: Map<string, CompareFileStat>;
}

type FilesRead = ListedRead | { readonly kind: "unrelated"; readonly key: string };

/** What the webview was last sent; its requests are checked against it. */
interface Shown {
    readonly generation: number;
    readonly direction: CommitCompareDirection;
    /** The list, absent while it loads or after it failed. */
    readonly read?: FilesRead;
    readonly error?: string;
}

interface PendingRead {
    readonly direction: CommitCompareDirection;
    /** The tips the read started from, when they were known. */
    readonly tipsKey?: string;
    readonly controller: AbortController;
}

const NO_FILES: CompareFileList = { files: [], truncated: false, renameDetectionSkipped: false };
const NO_ICONS: ListIcons = { icons: [], indexes: [], folderIconsByName: {} };

function tipsKeyOf(tips: CompareTips): string {
    return `${tips.selected}:${tips.current}`;
}

function readKeyOf(tipsKey: string, direction: CommitCompareDirection): string {
    return `${tipsKey}:${direction}`;
}

/** Lists, counts and opens the files of one host's comparison. */
export class CommitCompareFiles {
    private open = false;
    private generation = 0;
    private shown?: Shown;
    private pending?: PendingRead;
    private readonly reads = new Map<string, FilesRead>();
    private readonly mergeBases = new Map<string, string | null>();
    private statsController = new AbortController();
    private statsQueue: CompareFileEntry[] = [];
    private readonly statsQueued = new Set<string>();
    private statsRunning = false;
    /** Counts file opens, so only the latest one opens its diff. */
    private openRequests = 0;
    /** Counts icon theme changes, so only the latest one's icons are kept. */
    private iconThemeChanges = 0;

    /** Creates a closed Files view; nothing is read until it opens and asks. */
    constructor(private readonly options: CommitCompareFilesOptions) {}

    /** Whether the Files view is shown instead of the Log view. */
    get isOpen(): boolean {
        return this.open;
    }

    /**
     * The Files view opened or closed; closing stops its reads and any file still opening, and
     * finished lists stay cached.
     */
    setOpen(open: boolean): void {
        if (this.open === open) return;
        this.open = open;
        if (open) return;
        this.stopReads();
        // A cached list comes back with its generation, so only this tells an old click apart.
        this.openRequests += 1;
    }

    /** The Files view asks for its list: what was shown is posted again, a missing list is read. */
    request(): void {
        if (this.open) this.refresh(true);
    }

    /** The comparison's tips or direction may have changed; an open Files view follows them. */
    update(): void {
        if (this.open) this.refresh(false);
    }

    /** Stops the list and line-count reads; the next request reads again what they lacked. */
    stopReads(): void {
        this.pending?.controller.abort();
        this.pending = undefined;
        this.resetStats();
    }

    /** Leaves the Files view with the comparison; cached lists stay for the same tips. */
    close(): void {
        this.setOpen(false);
        this.stopReads();
        this.shown = undefined;
    }

    /** The icon theme changed: cached lists take its icons, and an open Files view shows them. */
    async iconThemeChanged(): Promise<void> {
        const change = ++this.iconThemeChanges;
        const listed = [...this.reads.values()].filter((read) => read.kind === "listed");
        const icons = await Promise.all(listed.map((read) => this.indexIcons(read.files)));
        if (change !== this.iconThemeChanges) return;
        listed.forEach((read, index) => {
            read.icons = icons[index];
            read.iconThemeChange = change;
        });
        const shown = this.shown?.read;
        if (this.open && shown?.kind === "listed" && listed.includes(shown)) this.repost();
    }

    /** Closes and forgets every list, for a repository switch. */
    reset(): void {
        this.close();
        this.reads.clear();
        this.mergeBases.clear();
    }

    /**
     * Reads line counts for rows of the shown list. Rows of a list replaced since are skipped:
     * the webview asks again for the rows of the list it now shows.
     *
     * @throws When the request is malformed or names a file the list does not hold.
     */
    requestStats(generation: unknown, paths: unknown): void {
        const requested = assertNumber(generation, "generation");
        const listed = assertStringArray(paths, "paths");
        if (listed.length > MAX_STATS_REQUEST_PATHS) {
            throw new Error("Too many files in one line-count request from the comparison.");
        }
        // The Log view keeps the list for a return to Files; a late request must not read again.
        if (!this.open) return;
        const read = this.shown?.generation === requested ? this.shown.read : undefined;
        if (read?.kind !== "listed") return;
        for (const path of listed) {
            const entry = read.byPath.get(path);
            if (!entry) throw new Error("Invalid line-count request: the file is not listed.");
            if (read.stats.has(path) || this.statsQueued.has(path)) continue;
            this.statsQueued.add(path);
            this.statsQueue.push(entry);
        }
        if (!this.statsRunning && this.statsQueue.length) void this.drainStats();
    }

    /**
     * Opens one file of the shown list in a diff of the merge base against the listed tip. Both
     * sides are read from the repository that listed it, and nothing opens once a newer file, the
     * Log view or another list took over while the repository was looked up.
     *
     * @throws When the list was replaced since, or the file is not in it.
     */
    async openFile(generation: unknown, path: unknown): Promise<void> {
        const requested = assertNumber(generation, "generation");
        const file = assertString(path, "path");
        const shown = this.shown;
        const subject = this.options.subject();
        const read = shown?.generation === requested ? shown.read : undefined;
        if (!shown || !subject || read?.kind !== "listed") {
            throw new Error(vscode.l10n.t("The file list changed. Select the file again."));
        }
        const entry = read.byPath.get(file);
        if (!entry) throw new Error("Invalid file request: the file is not listed.");
        // A click that arrives after the Log view came back opens nothing.
        if (!this.open) return;
        const request = ++this.openRequests;
        const facade = this.options.git();
        const { root } = await facade.getGitDirectories();
        if (request !== this.openRequests || !this.open || this.shown !== shown) return;
        const git = facade.deriveFor(root);
        const open = this.options.openDiff ?? openRevisionPairFileDiff;
        await open(
            {
                repoRoot: root,
                leftOid: read.base,
                rightOid: read.tip,
                leftLabel: vscode.l10n.t("merge base {commit}", { commit: read.base.slice(0, 7) }),
                rightLabel:
                    shown.direction === "selected" ? subject.selectedLabel : subject.currentLabel,
                file: entry,
            },
            git,
        );
    }

    private refresh(repost: boolean): void {
        const subject = this.options.subject();
        if (!subject) return;
        const tipsKey = subject.tips ? tipsKeyOf(subject.tips) : undefined;
        const key = tipsKey === undefined ? undefined : readKeyOf(tipsKey, subject.direction);
        const reading =
            this.pending !== undefined &&
            tipsKey !== undefined &&
            this.pending.direction === subject.direction &&
            this.pending.tipsKey === tipsKey;
        if (key !== undefined && this.shown?.read?.key === key) {
            // Back at the shown pair: a read of another pair would replace it with a stale list.
            if (this.pending && !reading) {
                this.pending.controller.abort();
                this.pending = undefined;
                // That read stopped this list's line counts; posted again, its rows ask anew.
                this.repost();
                return;
            }
            if (repost) this.repost();
            return;
        }
        if (reading) {
            if (repost) this.repost();
            return;
        }
        const cached = key === undefined ? undefined : this.reads.get(key);
        if (cached) {
            this.stopReads();
            this.show(subject.direction, { read: cached });
            return;
        }
        void this.read(subject, tipsKey);
    }

    /** Reads the list for `subject`, keeping a list of the same direction on screen meanwhile. */
    private async read(subject: CompareFilesSubject, tipsKey: string | undefined): Promise<void> {
        this.stopReads();
        const pending: PendingRead = {
            direction: subject.direction,
            tipsKey,
            controller: new AbortController(),
        };
        this.pending = pending;
        const { signal } = pending.controller;
        if (this.shown?.direction !== subject.direction || !this.shown.read) {
            this.show(subject.direction, {});
        }
        try {
            const git = this.options.git();
            const tips = subject.tips ?? (await this.resolveTips(git, subject));
            if (pending !== this.pending) return;
            const key = readKeyOf(tipsKeyOf(tips), subject.direction);
            const read = this.reads.get(key) ?? (await this.list(git, tips, key, subject, signal));
            if (pending !== this.pending) return;
            this.pending = undefined;
            this.remember(read);
            this.show(subject.direction, { read });
            // A theme change that began while this list loaded could not see it.
            if (read.kind === "listed" && read.iconThemeChange !== this.iconThemeChanges) {
                this.iconThemeChanged().catch((error: unknown) =>
                    (this.options.log ?? logGitOpsWarning)("Comparison file icons failed", error),
                );
            }
        } catch (error) {
            if (pending !== this.pending) return;
            this.pending = undefined;
            this.show(subject.direction, { error: getErrorMessage(error) });
        }
    }

    private async resolveTips(
        git: CommitCompareFilesGit,
        subject: CompareFilesSubject,
    ): Promise<CompareTips> {
        const [selected, current] = await Promise.all([
            git.resolveCommitObjectId(subject.selectedRef),
            git.resolveCommitObjectId("HEAD"),
        ]);
        if (!selected) {
            throw new Error(
                vscode.l10n.t("Comparison closed: {branch} no longer exists.", {
                    branch: subject.selectedLabel,
                }),
            );
        }
        if (!current) throw new Error(vscode.l10n.t("There is no current commit to compare with."));
        return { selected, current };
    }

    private async list(
        git: CommitCompareFilesGit,
        tips: CompareTips,
        key: string,
        subject: CompareFilesSubject,
        signal: AbortSignal,
    ): Promise<FilesRead> {
        const base = await this.mergeBase(git, tips, signal);
        if (base === undefined) return { kind: "unrelated", key };
        const tip = subject.direction === "selected" ? tips.selected : tips.current;
        // A side that is behind has changed nothing since the base, which is its own tip.
        const list = base === tip ? NO_FILES : await git.getCompareFiles(base, tip, signal);
        const iconThemeChange = this.iconThemeChanges;
        const icons = await this.indexIcons(list.files);
        return {
            kind: "listed",
            key,
            base,
            tip,
            ...list,
            byPath: new Map(list.files.map((entry) => [entry.path, entry])),
            icons,
            iconThemeChange,
            stats: new Map(),
        };
    }

    /** The merge base of both tips, shared by both directions; `undefined` without one. */
    private async mergeBase(
        git: CommitCompareFilesGit,
        tips: CompareTips,
        signal: AbortSignal,
    ): Promise<string | undefined> {
        const tipsKey = tipsKeyOf(tips);
        const cached = this.mergeBases.get(tipsKey);
        if (cached !== undefined) return cached ?? undefined;
        const base = await git.getMergeBase(tips.selected, tips.current, signal);
        this.mergeBases.delete(tipsKey);
        this.mergeBases.set(tipsKey, base ?? null);
        while (this.mergeBases.size > CACHED_READS) {
            this.mergeBases.delete(this.mergeBases.keys().next().value as string);
        }
        return base;
    }

    /** File and folder icons of the listed paths, each distinct icon once. */
    private async indexIcons(files: readonly CompareFileEntry[]): Promise<ListIcons> {
        const iconTheme = this.options.iconTheme?.();
        if (!iconTheme || files.length === 0) return NO_ICONS;
        await iconTheme.initIconThemeData();
        const paths = files.map((file) => file.path);
        const [decorated, folderIconsByName] = await Promise.all([
            iconTheme.decorateFilePaths<{ path: string; icon?: ThemeTreeIcon }>(
                paths.map((path) => ({ path })),
            ),
            iconTheme.getFolderIconsByPaths(paths),
        ]);
        const icons: ThemeTreeIcon[] = [];
        const known = new Map<string, number>();
        const indexes = decorated.map(({ icon }) => {
            if (!icon) return undefined;
            const iconKey = JSON.stringify(icon);
            let index = known.get(iconKey);
            if (index === undefined) {
                index = icons.push(icon) - 1;
                known.set(iconKey, index);
            }
            return index;
        });
        const { folderIcons } = iconTheme.getThemeData();
        return {
            icons,
            indexes,
            folderIconsByName,
            folderIcon: folderIcons.folderIcon,
            folderExpandedIcon: folderIcons.folderExpandedIcon,
        };
    }

    private remember(read: FilesRead): void {
        this.reads.delete(read.key);
        this.reads.set(read.key, read);
        while (this.reads.size > CACHED_READS) {
            this.reads.delete(this.reads.keys().next().value as string);
        }
    }

    /** Posts new content as a new generation; requests for any earlier one are no longer served. */
    private show(
        direction: CommitCompareDirection,
        content: { read?: FilesRead; error?: string },
    ): void {
        this.resetStats();
        this.generation += 1;
        this.shown = { generation: this.generation, direction, ...content };
        this.repost();
    }

    /** Posts the shown content again, with every line count read so far. */
    private repost(): void {
        const shown = this.shown;
        if (!shown) return;
        this.options.post({
            type: "setCompareFiles",
            generation: shown.generation,
            direction: shown.direction,
            files: stateOf(shown),
        });
    }

    private resetStats(): void {
        this.statsController.abort();
        this.statsController = new AbortController();
        this.statsQueue = [];
        this.statsQueued.clear();
    }

    /** Reads queued rows a few at a time, one Git run at a time, for the list shown. */
    private async drainStats(): Promise<void> {
        this.statsRunning = true;
        try {
            while (this.statsQueue.length) {
                const shown = this.shown;
                const read = shown?.read;
                if (!shown || read?.kind !== "listed") {
                    this.resetStats();
                    return;
                }
                const { signal } = this.statsController;
                const batch = takeStatsBatch(this.statsQueue);
                try {
                    // Batches are sequential on purpose: one bounded Git process at a time.
                    // react-doctor-disable-next-line react-doctor/async-await-in-loop
                    const counted = await this.options
                        .git()
                        .getCompareFileStats(read.base, read.tip, batch, signal);
                    if (signal.aborted || this.shown !== shown) continue;
                    const stats: CommitCompareFileStat[] = batch.map((entry) => {
                        const stat = counted.get(entry.path) ?? { additions: 0, deletions: 0 };
                        read.stats.set(entry.path, stat);
                        this.statsQueued.delete(entry.path);
                        return [entry.path, stat.additions, stat.deletions];
                    });
                    this.options.post({
                        type: "compareFileStats",
                        generation: shown.generation,
                        stats,
                    });
                } catch (error) {
                    if (signal.aborted || this.shown !== shown) continue;
                    for (const entry of batch) this.statsQueued.delete(entry.path);
                    (this.options.log ?? logGitOpsWarning)("Comparison line counts failed", error);
                    this.options.post({
                        type: "compareFileStats",
                        generation: shown.generation,
                        stats: [],
                        unavailable: batch.map((entry) => entry.path),
                    });
                }
            }
        } finally {
            this.statsRunning = false;
        }
    }
}

/**
 * Takes the next line-count batch off the queue: at most {@link MAX_COMPARE_FILE_STATS_PATHS}
 * files and {@link MAX_COMPARE_FILE_STATS_PATH_BYTES} pathspec bytes, and always one file.
 */
function takeStatsBatch(queue: CompareFileEntry[]): CompareFileEntry[] {
    let bytes = 0;
    let count = 0;
    while (count < queue.length && count < MAX_COMPARE_FILE_STATS_PATHS) {
        bytes += compareFileStatsPathBytes(queue[count]);
        if (count > 0 && bytes > MAX_COMPARE_FILE_STATS_PATH_BYTES) break;
        count += 1;
    }
    return queue.splice(0, count);
}

function stateOf(shown: Shown): CommitCompareFilesState {
    if (shown.error !== undefined) return { kind: "error", message: shown.error };
    const read = shown.read;
    if (!read) return { kind: "loading" };
    if (read.kind === "unrelated") return { kind: "unrelated" };
    const { icons } = read;
    return {
        kind: "listed",
        base: read.base,
        files: read.files.map((entry, index): CommitCompareFile => {
            const stat = read.stats.get(entry.path);
            const iconIndex = icons.indexes[index];
            return {
                path: entry.path,
                ...(entry.oldPath === undefined ? {} : { oldPath: entry.oldPath }),
                status: entry.status,
                ...(stat ? { additions: stat.additions, deletions: stat.deletions } : {}),
                ...(iconIndex === undefined ? {} : { iconIndex }),
            };
        }),
        truncated: read.truncated,
        limit: COMPARE_FILE_LIMIT,
        renameDetectionSkipped: read.renameDetectionSkipped,
        icons: icons.icons,
        ...(icons.folderIcon ? { folderIcon: icons.folderIcon } : {}),
        ...(icons.folderExpandedIcon ? { folderExpandedIcon: icons.folderExpandedIcon } : {}),
        folderIconsByName: icons.folderIconsByName,
    };
}
