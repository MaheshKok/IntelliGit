import * as path from "node:path";
import { createReadonlyDiffUri } from "../services/diffService";
import { createLanguageAssociations } from "../utils/languageAssociations";
import { assertRepoRelativePath } from "../utils/fileOps";
import * as vscode from "vscode";
import { GitExecutor } from "../git/executor";
import {
    getFileHistory,
    getFileHistoryParentPath,
    type FileHistoryEntry,
} from "../git/fileHistory";
import { getFolderChanges, getFolderHistory } from "../git/folderHistory";
import { getLineHistory, parseLineRangePatch } from "../git/lineHistory";
import type { LineRange } from "../git/lineRangeMapping";
import type { HistoryChangedFile } from "../git/fileHistoryTypes";
import { loadDiffSide, toViewerSide } from "../diff/sideLoader";
import { exceedsDiffBudget } from "../diff/diffBudgets";
import { computeDiffSegments } from "../diff/diffSegments";
import { buildWebviewShellHtml } from "./webviewHtml";
import { captureWebview } from "../e2e/webviewCapture";
import { getErrorMessage } from "../utils/errors";
import { DiffViewerPanel } from "./DiffViewerPanel";
import { DiffSyntaxThemeService } from "./shared/DiffSyntaxThemeService";
import type {
    HistoryInbound,
    HistoryListEntry,
    HistoryOutbound,
    FileHistoryState,
} from "../webviews/protocol/fileHistory";
import type { DiffViewerData } from "../webviews/protocol/diffViewerTypes";

/** Rows per history page, and the step of each "Load more". */
const HISTORY_PAGE_SIZE = 100;

/** Lines of one committed file version that selection history follows. */
interface SelectionHistoryRange extends LineRange {
    /** Commit the line numbers belong to; the history always starts there. */
    ref: string;
    /** Localized explanations of local changes the history leaves out. */
    notices: string[];
    /** The encoding the file's committed text is stored in, when it isn't UTF-8. */
    encoding?: string;
}

/** Inputs captured before opening a root-bound history window. */
export type FileHistoryPanelOptions = {
    extensionUri: vscode.Uri;
    repoRoot: string;
} & (
    | { kind?: "file"; filePath: string }
    | { kind: "selection"; filePath: string; selection: SelectionHistoryRange }
    /** `folderPath` is repository-relative; "" lists the whole repository. */
    | { kind: "folder"; folderPath: string }
);

/** One page of any history kind; patches exist only for selection history. */
interface HistoryPage {
    entries: HistoryListEntry[];
    hasMore: boolean;
    patches?: Map<string, string>;
    truncated?: boolean;
}

/** The comparison whose changed files folder history shows, reused while switching files. */
interface FolderComparison {
    selection: string;
    base?: string;
    target?: string;
    files: HistoryChangedFile[];
    /** More files changed than `files` lists. */
    truncated: boolean;
}

function isHistorySelection(
    message: Partial<HistoryOutbound>,
): message is Extract<HistoryOutbound, { type: "historySelect" }> {
    return (
        message.type === "historySelect" &&
        Array.isArray(message.hashes) &&
        Number.isSafeInteger(message.requestId) &&
        message.hashes.every((hash) => typeof hash === "string") &&
        (message.file === undefined || typeof message.file === "string")
    );
}

/** Whether a listed revision names one file, which folder history rows never do. */
function hasFile(entry: HistoryListEntry): entry is FileHistoryEntry {
    return entry.pathAtRevision !== undefined && entry.status !== undefined;
}

/** The text of whole lines, as both sides of a range diff are compared. */
/** One side of a range preview, in the form the shared diff budgets measure. */
function rangeSide(
    lines: readonly string[],
    noFinalNewline = false,
): {
    bytes: Uint8Array;
    lineCount: number;
    text: string;
} {
    const text = joinLines(lines, noFinalNewline);
    return { bytes: Buffer.from(text, "utf8"), lineCount: lines.length, text };
}

function joinLines(lines: readonly string[], noFinalNewline: boolean): string {
    return lines.length ? `${lines.join("\n")}${noFinalNewline ? "" : "\n"}` : "";
}

/** Names one side of a range diff by revision, file and lines, or ∅ when the lines did not exist. */
function rangeLabel(revision: string | undefined, file: string, range: LineRange | undefined) {
    if (!revision || !range) return "∅";
    return `${revision.slice(0, 8)} ${file}:${range.startLine}–${range.endLine}`;
}

/** Window identity: one window per file, per selected range of a commit, and per folder. */
export function historyKey(options: FileHistoryPanelOptions): string {
    if (options.kind === "folder")
        return JSON.stringify([options.repoRoot, options.folderPath, "folder"]);
    if (options.kind === "selection") {
        const { ref, startLine, endLine } = options.selection;
        return JSON.stringify([options.repoRoot, options.filePath, ref, startLine, endLine]);
    }
    return JSON.stringify([options.repoRoot, options.filePath]);
}

/** The listed path: the file, or the folder ("" for the repository root). */
function historyPath(options: FileHistoryPanelOptions): string {
    return options.kind === "folder" ? options.folderPath : options.filePath;
}

/** The window title's subject: a file, `file:start–end`, `folder/`, or the repository name. */
function historyTitle(options: FileHistoryPanelOptions): string {
    if (options.kind === "selection") {
        return `${options.filePath}:${options.selection.startLine}–${options.selection.endLine}`;
    }
    if (options.kind === "folder") {
        return options.folderPath ? `${options.folderPath}/` : path.basename(options.repoRoot);
    }
    return options.filePath;
}

/** Owns the standalone history window of a file, a selected line range, or a folder. */
export class FileHistoryPanel {
    private static readonly windows = new Map<string, FileHistoryPanel>();
    private readonly executor: GitExecutor;
    private readonly syntaxTheme: DiffSyntaxThemeService;
    private readonly disposables: vscode.Disposable[] = [];
    private entries: HistoryListEntry[] = [];
    private patches = new Map<string, string>();
    private folderComparison: FolderComparison | undefined;
    /**
     * Set exactly while a read can still deliver: from refresh()'s first statement until its
     * outcome is decided, never across the post that reports it. A refresh reads only the options,
     * ref and limit it captured before its first await (notices alone are read live), and whoever
     * changes what is wanted decides through needsRead() and starts the read before awaiting
     * anything.
     */
    private loadController: AbortController | undefined;
    /** Stops the Git listing of a folder comparison that a newer selection replaced. */
    private folderController: AbortController | undefined;
    private ref = "HEAD";
    /** The ref of the rows on screen, which a cancelled branch change goes back to. */
    private shownRef = "HEAD";
    private snapshotRef = "HEAD";
    private limit = HISTORY_PAGE_SIZE;
    private shownLimit = HISTORY_PAGE_SIZE;
    /** The history the webview shows, so a reselected range can update its notices alone. */
    private shownState: FileHistoryState | undefined;
    /** The encoding the shown range patches were read in; undefined for UTF-8. */
    private loadedEncoding: string | undefined;
    /** The encoding of the range read in progress, while `loadController` is set. */
    private readingEncoding: string | undefined;
    private generation = 0;
    private previewGeneration = 0;
    private closed = false;
    private moveStarted = false;

    private constructor(
        private readonly panel: vscode.WebviewPanel,
        private options: FileHistoryPanelOptions,
        key: string,
    ) {
        this.executor = new GitExecutor(options.repoRoot);
        this.syntaxTheme = new DiffSyntaxThemeService(
            panel.webview,
            vscode.Uri.file(path.resolve(options.repoRoot, historyPath(options))),
        );
        this.disposables.push(
            this.syntaxTheme,
            panel.webview.onDidReceiveMessage((raw: unknown) => this.receive(raw)),
        );
        panel.onDidDispose(() => {
            this.closed = true;
            this.generation++;
            this.previewGeneration++;
            // Stops a slow line-level or folder walk instead of letting it finish unseen.
            this.stopReads();
            this.disposables.forEach((d) => {
                d.dispose();
            });
            FileHistoryPanel.windows.delete(key);
        });
    }

    /** Boots the initial document so its ready handshake can safely start window transfer. */
    private initialize(): void {
        if (this.closed) return;
        const { panel, options } = this;
        panel.webview.html = buildWebviewShellHtml({
            extensionUri: options.extensionUri,
            webview: panel.webview,
            scriptFile: "webview-filehistory.js",
            styleFiles: ["webview-filehistory.css"],
            title: panel.title,
            e2eViewId: "file-history",
        });
    }

    /** Opens or reveals one history window; only newly created panels are moved. */
    static async open(options: FileHistoryPanelOptions): Promise<void> {
        const key = historyKey(options);
        const existing = this.windows.get(key);
        if (existing) {
            existing.panel.reveal();
            await existing.reopen(options);
            return;
        }
        const rawPanel = vscode.window.createWebviewPanel(
            "intelligit.fileHistory",
            vscode.l10n.t("History: {file}", { file: historyTitle(options) }),
            vscode.ViewColumn.Active,
            {
                enableScripts: true,
                enableFindWidget: true,
                retainContextWhenHidden: true,
                localResourceRoots: [vscode.Uri.joinPath(options.extensionUri, "dist")],
            },
        );
        const panel = captureWebview(rawPanel, "file-history");
        const history = new FileHistoryPanel(panel, options, key);
        this.windows.set(key, history);
        history.initialize();
    }

    /**
     * The same lines of a commit selected again can come with other local changes, so the notices
     * of the newer selection replace the shown ones at once, without touching a running read.
     * Whether to read again is decided before anything is awaited, so a post still on its way
     * never hides what the window now wants.
     */
    private async reopen(options: FileHistoryPanelOptions): Promise<void> {
        let scopePost: Promise<void> | undefined;
        if (options.kind === "selection" && this.options.kind === "selection") {
            const { selection } = options;
            const shown = this.options.selection;
            const sameNotices = JSON.stringify(shown.notices) === JSON.stringify(selection.notices);
            this.options = { ...this.options, selection };
            if (this.shownState && !sameNotices) {
                const { startLine, endLine, notices } = selection;
                const scope = { kind: "selection" as const, startLine, endLine, notices };
                this.shownState = { ...this.shownState, scope };
                scopePost = this.post({ type: "historyScope", scope });
            }
        }
        const read = this.needsRead() ? this.refresh() : undefined;
        await Promise.all([scopePost, read]);
    }

    /**
     * Whether the window must read again for what it now wants. The ready handshake does the
     * first read; a running read that was not cancelled serves its encoding, and otherwise the
     * shown rows do, so a failed or cancelled search is read again.
     */
    private needsRead(): boolean {
        if (this.closed || this.generation === 0) return false;
        const wanted =
            this.options.kind === "selection" ? this.options.selection.encoding : undefined;
        if (this.loadController && !this.loadController.signal.aborted) {
            return this.readingEncoding !== wanted;
        }
        return !this.shownState || this.loadedEncoding !== wanted;
    }

    /** Validates webview commands against host-owned history before executing them. */
    private async receive(raw: unknown): Promise<void> {
        if (!raw || typeof raw !== "object" || this.closed) return;
        const message = raw as Partial<HistoryOutbound>;
        if (await this.receiveThemeRequest(message)) {
            return;
        }
        try {
            if (message.type === "historyReady") {
                await this.receiveReady();
            } else if (message.type === "historyRefresh") {
                if (message.ref !== undefined && typeof message.ref !== "string") return;
                // Selection line numbers belong to one commit, so that history never changes ref.
                if (this.options.kind !== "selection") this.ref = message.ref ?? this.ref;
                this.limit = HISTORY_PAGE_SIZE;
                await this.refresh();
            } else if (message.type === "historyMore") {
                this.limit += HISTORY_PAGE_SIZE;
                await this.refresh(false);
            } else if (message.type === "historyCancel") {
                // Back to what is shown at once, so a reload before the read settles reads that.
                this.ref = this.shownRef;
                this.limit = this.shownLimit;
                this.loadController?.abort();
            } else if (isHistorySelection(message)) {
                await this.select(message);
            } else if (message.type === "historyAction" && typeof message.hash === "string") {
                const entry = this.entries.find((e) => e.hash === message.hash);
                if (entry) await this.action(entry, message.action);
            }
        } catch (error) {
            await this.post({ type: "historyError", message: getErrorMessage(error) });
        }
    }

    /** Moves a new window on its first handshake; the moved document then loads history. */
    private async receiveReady(): Promise<void> {
        if (this.moveStarted) {
            // A new document shows no rows until a page reaches it.
            this.shownState = undefined;
            await this.refresh();
            return;
        }
        // VS Code recreates the iframe across windows. Do not dispose its initial
        // bootstrap before the content script has established its message channel.
        this.moveStarted = true;
        this.panel.reveal();
        try {
            await vscode.commands.executeCommand("workbench.action.moveEditorToNewWindow");
        } catch (error) {
            void vscode.window.showWarningMessage(
                vscode.l10n.t("Unable to move History to a new window: {message}", {
                    message: getErrorMessage(error),
                }),
            );
            if (!this.closed) await this.refresh();
        }
    }

    /** Handles syntax requests separately from history selection and transfer. */
    private async receiveThemeRequest(message: Partial<HistoryOutbound>): Promise<boolean> {
        if (message.type !== "requestSyntaxTheme") return false;
        await this.syntaxTheme.publish();
        return true;
    }

    /**
     * Reloads one immutable ref snapshot, retaining rename continuity when extending the limit.
     * Line-level and folder walks can be slow: they report progress, stop on `historyCancel`,
     * and a newer load or closing the window stops the older Git process.
     */
    private async refresh(resolveRef = true): Promise<void> {
        const generation = ++this.generation;
        this.previewGeneration++;
        this.stopReads();
        const controller = new AbortController();
        this.loadController = controller;
        // The request, fixed before the first await.
        const { options } = this;
        this.readingEncoding =
            options.kind === "selection" ? options.selection.encoding : undefined;
        const limit = this.limit;
        const ref = options.kind === "selection" ? options.selection.ref : this.ref;
        // "Load more" of the shown branch continues from the commit its rows were read from.
        const reused = !resolveRef && this.ref === this.shownRef ? this.snapshotRef : undefined;
        let reply: HistoryInbound | undefined;
        try {
            if (options.kind === "selection" || options.kind === "folder") {
                await this.post({
                    type: "historyLoading",
                    message: vscode.l10n.t("Searching history…"),
                    cancellable: true,
                });
            }
            // Each Git call starts only while this read is still wanted.
            if (this.replaced(generation)) return;
            const snapshot = await this.snapshotOf(options, ref, reused);
            if (this.replaced(generation)) return;
            const result = await this.loadPage(options, snapshot, limit, controller.signal);
            if (this.replaced(generation)) return;
            // Selection history has no branch picker, so it skips the branch listing.
            const branches =
                options.kind === "selection"
                    ? []
                    : (
                          await this.executor.run([
                              "for-each-ref",
                              "--format=%(refname:short)",
                              "refs/heads",
                              "refs/remotes",
                          ])
                      )
                          .trim()
                          .split("\n")
                          .filter(Boolean);
            if (this.replaced(generation)) return;
            // A Cancel during the reads that take no signal still wins over their page.
            controller.signal.throwIfAborted();
            this.snapshotRef = snapshot;
            this.shownRef = ref;
            this.entries = result.entries;
            this.patches = result.patches ?? new Map<string, string>();
            // A comparison of two commits never changes, and keeps its merge parent; one with the
            // working tree may have, so it is listed again.
            if (this.folderComparison?.target === undefined) this.folderComparison = undefined;
            this.shownLimit = limit;
            const state: FileHistoryState = {
                path: historyPath(options),
                root: options.repoRoot,
                ref,
                branches,
                entries: result.entries,
                hasMore: result.hasMore,
                labels: historyLabels(options),
            };
            // The current options: a reselected range may have replaced the notices meanwhile.
            const current = this.options;
            if (current.kind === "selection") {
                const { startLine, endLine, notices } = current.selection;
                state.scope = { kind: "selection", startLine, endLine, notices };
            } else if (current.kind === "folder") state.scope = { kind: "folder" };
            // Part of the history, so a preview's own error cannot replace it.
            if (result.truncated) state.truncated = true;
            this.shownState = state;
            this.loadedEncoding =
                options.kind === "selection" ? options.selection.encoding : undefined;
            reply = { type: "historyState", state };
        } catch (error) {
            if (generation !== this.generation) return;
            // A failed or cancelled "Load more" or branch change keeps the rows shown and can be
            // retried.
            this.limit = this.shownLimit;
            this.ref = this.shownRef;
            reply = {
                type: "historyError",
                message: controller.signal.aborted
                    ? vscode.l10n.t("History search cancelled.")
                    : getErrorMessage(error),
            };
        } finally {
            if (this.loadController === controller) this.loadController = undefined;
        }
        // Decided and no longer running, so a reopen meanwhile sees what is shown.
        if (reply) await this.post(reply);
    }

    /** Whether a newer read or closing the window replaced the read of `generation`. */
    private replaced(generation: number): boolean {
        return generation !== this.generation || this.closed;
    }

    /** The commit a page is read from: a selection's own, a reused one, or the one `ref` names now. */
    private async snapshotOf(
        options: FileHistoryPanelOptions,
        ref: string,
        reused: string | undefined,
    ): Promise<string> {
        if (options.kind === "selection") return options.selection.ref;
        if (reused) return reused;
        const args = ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`];
        return (await this.executor.run(args)).trim();
    }

    /** Stops the running history read and folder comparison; both are replaced or unseen now. */
    private stopReads(): void {
        this.loadController?.abort();
        this.folderController?.abort();
    }

    /** Reads one page of this window's history kind from an immutable commit. */
    private async loadPage(
        options: FileHistoryPanelOptions,
        ref: string,
        limit: number,
        signal: AbortSignal,
    ): Promise<HistoryPage> {
        if (options.kind === "selection") {
            const { encoding } = options.selection;
            return await getLineHistory(this.executor, {
                filePath: options.filePath,
                range: options.selection,
                ref,
                limit,
                signal,
                ...(encoding
                    ? {
                          decode: async (bytes: Uint8Array) =>
                              await vscode.workspace.decode(bytes, { encoding }),
                      }
                    : {}),
            });
        }
        if (options.kind === "folder") {
            return await getFolderHistory(this.executor, options.folderPath, {
                ref,
                limit,
                signal,
            });
        }
        return await getFileHistory(this.executor, options.filePath, { ref, limit });
    }

    /** Routes a validated selection to the preview of this window's history kind. */
    private async select(
        message: Extract<HistoryOutbound, { type: "historySelect" }>,
    ): Promise<void> {
        const requestedHashes = new Set(message.hashes);
        const selected = this.entries.filter((entry) => requestedHashes.has(entry.hash));
        if (selected.length === 0 || selected.length !== requestedHashes.size) return;
        if (this.options.kind === "folder") {
            await this.selectFolder(message, selected);
            return;
        }
        if (message.file !== undefined) return;
        const files = selected.filter(hasFile);
        if (files.length !== selected.length) return;
        if (this.options.kind === "selection" && !message.local) {
            let data: DiffViewerData | undefined;
            try {
                data = this.rangePreview(
                    message,
                    files[0],
                    files.length > 1 ? files[files.length - 1] : undefined,
                );
            } catch (error) {
                await this.post({
                    type: "historyDiff",
                    requestId: message.requestId,
                    error: getErrorMessage(error),
                });
                return;
            }
            if (data) {
                ++this.previewGeneration;
                await this.post({ type: "historyDiff", requestId: message.requestId, data });
                return;
            }
        }
        await this.selectFile(message, files);
    }

    /**
     * Builds the selected lines' diff from line-log patches: one commit compares the range with
     * its parent, two commits compare the range as each left it. Undefined when a commit has no
     * patch of its own (a merge), so the caller falls back to the whole-file diff.
     */
    private rangePreview(
        message: Extract<HistoryOutbound, { type: "historySelect" }>,
        newer: FileHistoryEntry,
        older: FileHistoryEntry | undefined,
    ): DiffViewerData | undefined {
        const newerChange = parseLineRangePatch(this.patches.get(newer.hash) ?? "");
        if (!newerChange) return undefined;
        let leftLines = newerChange.before;
        let leftNoFinalNewline = newerChange.beforeNoFinalNewline;
        let leftLabel = rangeLabel(
            newer.parents[0],
            newer.previousPath ?? newer.pathAtRevision,
            newerChange.oldRange,
        );
        if (older) {
            const olderChange = parseLineRangePatch(this.patches.get(older.hash) ?? "");
            if (!olderChange) return undefined;
            leftLines = olderChange.after;
            leftNoFinalNewline = olderChange.afterNoFinalNewline;
            leftLabel = rangeLabel(older.hash, older.pathAtRevision, olderChange.newRange);
        }
        const left = rangeSide(leftLines, leftNoFinalNewline);
        const right = rangeSide(newerChange.after, newerChange.afterNoFinalNewline);
        if (exceedsDiffBudget(left, right))
            throw new Error(vscode.l10n.t("This file exceeds the diff viewer size limit."));
        const ignoreWhitespace = message.ignoreWhitespace === true;
        return {
            path: newer.pathAtRevision,
            languageId: this.languageId(newer.pathAtRevision),
            documentId: JSON.stringify([
                this.options.repoRoot,
                "selection",
                older?.hash ?? newer.parents[0],
                newer.hash,
            ]),
            leftLabel,
            rightLabel: rangeLabel(newer.hash, newer.pathAtRevision, newerChange.newRange),
            ...computeDiffSegments(left.text, right.text, { ignoreWhitespace }),
            ignoreWhitespace,
        };
    }

    /** Loads immutable sides separately so old names survive renames and deletions. */
    private async selectFile(
        message: Extract<HistoryOutbound, { type: "historySelect" }>,
        selected: FileHistoryEntry[],
    ): Promise<void> {
        const filePath = historyPath(this.options);
        const generation = ++this.previewGeneration;
        try {
            const newer = selected[0];
            const older = selected.length > 1 ? selected[selected.length - 1] : undefined;
            let parent: string | undefined = newer.parents[0];
            if (!message.local && !older && newer.parents.length > 1) {
                parent = await vscode.window.showQuickPick(newer.parents, {
                    title: vscode.l10n.t("Choose merge parent"),
                });
                // A reloaded document reuses request ids, so a stale answer must not reach it.
                if (generation !== this.previewGeneration || this.closed) return;
                if (!parent) {
                    await this.post({
                        type: "historyDiff",
                        requestId: message.requestId,
                        error: vscode.l10n.t("No merge parent selected."),
                    });
                    return;
                }
            }
            const beforeRef = message.local ? newer.hash : (older?.hash ?? parent);
            const beforePath = message.local
                ? newer.pathAtRevision
                : (older?.pathAtRevision ??
                  (parent
                      ? await getFileHistoryParentPath(this.executor, newer, parent)
                      : newer.pathAtRevision));
            const left = beforeRef
                ? await this.load(beforeRef, beforePath)
                : toViewerSide({ status: "missing" });
            const right = message.local
                ? await this.load(null, filePath)
                : await this.load(newer.hash, newer.pathAtRevision);
            if (generation !== this.previewGeneration || this.closed) return;
            if (exceedsDiffBudget(left, right))
                throw new Error(vscode.l10n.t("This file exceeds the diff viewer size limit."));
            const data = {
                path: filePath,
                languageId: this.languageId(filePath),
                documentId: JSON.stringify([
                    this.options.repoRoot,
                    beforeRef,
                    beforePath,
                    newer.hash,
                    message.local,
                ]),
                leftLabel: `${beforeRef?.slice(0, 8) ?? "∅"} ${beforePath}`,
                rightLabel: message.local
                    ? vscode.l10n.t("Working tree")
                    : `${newer.hash.slice(0, 8)} ${newer.pathAtRevision}`,
                ...computeDiffSegments(left.text, right.text, {
                    ignoreWhitespace: message.ignoreWhitespace === true,
                }),
                ignoreWhitespace: message.ignoreWhitespace === true,
            };
            await this.post({ type: "historyDiff", requestId: message.requestId, data });
        } catch (error) {
            if (generation === this.previewGeneration)
                await this.post({
                    type: "historyDiff",
                    requestId: message.requestId,
                    error: getErrorMessage(error),
                });
        }
    }

    /**
     * Lists the files a commit (against its parent), a pair of commits, or a commit and the
     * working tree changed under the folder, then previews one of them. Switching files reuses
     * the listed comparison, so a merge asks for its parent only once; a file of a commit
     * comparison the host did not list is ignored, and one of a working-tree comparison lists
     * that comparison again.
     */
    private async selectFolder(
        message: Extract<HistoryOutbound, { type: "historySelect" }>,
        selected: HistoryListEntry[],
    ): Promise<void> {
        if (this.options.kind !== "folder") return;
        const generation = ++this.previewGeneration;
        this.folderController?.abort();
        const controller = new AbortController();
        this.folderController = controller;
        const key = JSON.stringify([
            selected[0].hash,
            selected.length > 1 ? selected[selected.length - 1].hash : null,
            message.local === true,
        ]);
        // A new comparison with the working tree reads it again; switching files reuses the list.
        const reuse = message.file !== undefined || message.local !== true;
        const cached =
            reuse && this.folderComparison?.selection === key ? this.folderComparison : undefined;
        if (!cached && message.file !== undefined && !message.local) return;
        let comparison: FolderComparison | undefined;
        try {
            comparison =
                cached ??
                (await this.compareFolder(
                    this.options.folderPath,
                    message,
                    selected,
                    key,
                    controller.signal,
                ));
        } catch (error) {
            if (generation === this.previewGeneration)
                await this.post({
                    type: "historyDiff",
                    requestId: message.requestId,
                    error: getErrorMessage(error),
                });
            return;
        }
        if (!comparison || generation !== this.previewGeneration || this.closed) return;
        this.folderComparison = comparison;
        const { files, truncated } = comparison;
        const file =
            message.file === undefined
                ? files[0]
                : files.find((candidate) => candidate.path === message.file);
        if (!file) {
            if (message.file === undefined)
                await this.post({
                    type: "historyDiff",
                    requestId: message.requestId,
                    files,
                    truncated,
                });
            return;
        }
        let reply: HistoryInbound;
        try {
            const data = await this.folderFilePreview(message, comparison, file);
            reply = {
                type: "historyDiff",
                requestId: message.requestId,
                data,
                files,
                truncated,
                file: file.path,
            };
        } catch (error) {
            reply = {
                type: "historyDiff",
                requestId: message.requestId,
                error: getErrorMessage(error),
                files,
                truncated,
                file: file.path,
            };
        }
        if (generation === this.previewGeneration) await this.post(reply);
    }

    /**
     * Lists the changed files of a new folder comparison. Undefined after the user dismissed the
     * merge parent question, which is already reported to the preview.
     */
    private async compareFolder(
        folderPath: string,
        message: Extract<HistoryOutbound, { type: "historySelect" }>,
        selected: HistoryListEntry[],
        key: string,
        signal: AbortSignal,
    ): Promise<FolderComparison | undefined> {
        const newer = selected[0];
        const older = selected.length > 1 ? selected[selected.length - 1] : undefined;
        let base: string | undefined = message.local ? newer.hash : older?.hash;
        const target = message.local ? undefined : newer.hash;
        if (!message.local && !older) {
            base = newer.parents[0];
            if (newer.parents.length > 1) {
                base = await vscode.window.showQuickPick(newer.parents, {
                    title: vscode.l10n.t("Choose merge parent"),
                });
                // A reloaded document reuses request ids, so a stale answer must not reach it.
                if (signal.aborted) return undefined;
                if (!base) {
                    await this.post({
                        type: "historyDiff",
                        requestId: message.requestId,
                        error: vscode.l10n.t("No merge parent selected."),
                    });
                    return undefined;
                }
            }
        }
        const changes = await getFolderChanges(this.executor, { folderPath, base, target, signal });
        return { selection: key, base, target, ...changes };
    }

    /** Diffs one listed file of a folder comparison, reading each side under its own name. */
    private async folderFilePreview(
        message: Extract<HistoryOutbound, { type: "historySelect" }>,
        comparison: FolderComparison,
        file: HistoryChangedFile,
    ): Promise<DiffViewerData> {
        const { base, target } = comparison;
        const beforePath = file.previousPath ?? file.path;
        const left =
            base && file.status !== "added"
                ? await this.load(base, beforePath)
                : toViewerSide({ status: "missing" });
        const right =
            file.status === "deleted"
                ? toViewerSide({ status: "missing" })
                : await this.load(target ?? null, file.path);
        if (exceedsDiffBudget(left, right))
            throw new Error(vscode.l10n.t("This file exceeds the diff viewer size limit."));
        const ignoreWhitespace = message.ignoreWhitespace === true;
        return {
            path: file.path,
            languageId: this.languageId(file.path),
            documentId: JSON.stringify([
                this.options.repoRoot,
                base ?? null,
                beforePath,
                target ?? null,
                file.path,
            ]),
            leftLabel: `${base?.slice(0, 8) ?? "∅"} ${beforePath}`,
            rightLabel: target
                ? `${target.slice(0, 8)} ${file.path}`
                : `${vscode.l10n.t("Working tree")} ${file.path}`,
            ...computeDiffSegments(left.text, right.text, { ignoreWhitespace }),
            ignoreWhitespace,
        };
    }

    /** Preserves unsupported/missing distinctions from the shared bounded side loader. */
    private async load(ref: string | null, filePath: string) {
        if (assertRepoRelativePath(filePath) !== filePath)
            throw new Error(vscode.l10n.t("This filename is not supported by the diff viewer."));
        const result = await loadDiffSide({
            repoRoot: this.options.repoRoot,
            filePath,
            side: ref ? { kind: "ref", ref } : { kind: "worktree" },
        });
        if (result.status === "over-budget" || result.status === "ineligible")
            throw new Error(
                vscode.l10n.t("This file cannot be displayed by the diff viewer: {reason}", {
                    reason: result.status === "ineligible" ? result.reason : result.status,
                }),
            );
        return toViewerSide(result);
    }

    /**
     * Runs only history inspection actions with a validated selected revision. Opening a
     * revision or its diff needs one file, so folder rows offer neither.
     */
    private async action(entry: HistoryListEntry, action: string | undefined): Promise<void> {
        if (action === "copy") await vscode.env.clipboard.writeText(entry.hash);
        else if (action === "open" && hasFile(entry)) {
            const side = await this.load(entry.hash, entry.pathAtRevision);
            const doc = await vscode.workspace.openTextDocument(
                createReadonlyDiffUri(entry.pathAtRevision, side.text, entry.hash.slice(0, 8)),
            );
            await vscode.window.showTextDocument(doc, { preview: true });
        } else if (action === "affected") {
            const parent =
                entry.parents.length > 1
                    ? await vscode.window.showQuickPick(entry.parents, {
                          title: vscode.l10n.t("Choose merge parent"),
                      })
                    : entry.parents[0];
            if (entry.parents.length > 1 && !parent) return;
            const files = (
                await this.executor.run([
                    "diff-tree",
                    "--root",
                    "--no-commit-id",
                    "--name-only",
                    "-r",
                    "-z",
                    ...(parent ? [parent] : []),
                    entry.hash,
                ])
            )
                .split("\0")
                .filter(Boolean);
            await vscode.window.showQuickPick(files, {
                title: vscode.l10n.t("Files affected in {revision}", {
                    revision: entry.hash.slice(0, 8),
                }),
            });
        } else if (action === "diff" && hasFile(entry)) {
            const parent =
                entry.parents.length > 1
                    ? await vscode.window.showQuickPick(entry.parents, {
                          title: vscode.l10n.t("Choose merge parent"),
                      })
                    : entry.parents[0];
            if (entry.parents.length > 1 && !parent) return;
            const left = parent
                ? await this.load(
                      parent,
                      await getFileHistoryParentPath(this.executor, entry, parent),
                  )
                : toViewerSide({ status: "missing" });
            const right = await this.load(entry.hash, entry.pathAtRevision);
            if (exceedsDiffBudget(left, right))
                throw new Error(vscode.l10n.t("This file exceeds the diff viewer size limit."));
            await DiffViewerPanel.open({
                extensionUri: this.options.extensionUri,
                path: entry.pathAtRevision,
                leftLabel: parent?.slice(0, 8) ?? "∅",
                rightLabel: entry.hash.slice(0, 8),
                languageId: this.languageId(historyPath(this.options)),
                leftText: left.text,
                rightText: right.text,
            });
        }
    }

    /** Uses installed language contributions for the shared viewer syntax highlighter. */
    private languageId(filePath: string): string {
        const associations = createLanguageAssociations();
        const filename = path.basename(filePath).toLowerCase();
        return (
            associations.byFilename.get(filename) ??
            associations.byExtension.get(path.extname(filename)) ??
            "plaintext"
        );
    }

    /** Never sends to a disposed window. */
    private async post(message: HistoryInbound): Promise<void> {
        if (!this.closed) await this.panel.webview.postMessage(message);
    }
}

/** Localizes history chrome in the extension host using static extension catalogs. */
function historyLabels(options: FileHistoryPanelOptions): Record<string, string> {
    const labels: Record<string, string> = {
        branch: vscode.l10n.t("Branch"),
        refresh: vscode.l10n.t("Refresh"),
        search: vscode.l10n.t("Search history"),
        more: vscode.l10n.t("Load more"),
        empty:
            options.kind === "selection" || options.kind === "folder"
                ? vscode.l10n.t("No history found.")
                : vscode.l10n.t("No file history found."),
        select: vscode.l10n.t("Select a revision to view its changes."),
        details: vscode.l10n.t("Show Details"),
        actions: vscode.l10n.t("History Actions"),
        copy: vscode.l10n.t("Copy Revision"),
        open: vscode.l10n.t("Open Revision"),
        local: vscode.l10n.t("Compare with Local"),
        diff: vscode.l10n.t("Show Diff"),
        affected: vscode.l10n.t("Show All Affected Files"),
        author: vscode.l10n.t("Author"),
        date: vscode.l10n.t("Date"),
        subject: vscode.l10n.t("Commit"),
        resize: vscode.l10n.t("Resize history list"),
    };
    if (options.kind === "selection") {
        labels.lines = vscode.l10n.t("Lines {start}–{end}", {
            start: options.selection.startLine,
            end: options.selection.endLine,
        });
        labels.truncated = vscode.l10n.t(
            "The history of the selected lines is too large to load completely. Select fewer lines.",
        );
    } else if (options.kind === "folder") {
        labels.files = vscode.l10n.t("Changed files");
        labels.noChanges = vscode.l10n.t("No changes in this folder.");
    }
    return labels;
}
