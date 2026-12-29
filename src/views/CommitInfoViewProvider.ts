import * as vscode from "vscode";
import type { CommitDetail, ThemeFolderIconMap } from "../types";
import type { CommitInfoInbound, CommitInfoOutbound } from "../webviews/protocol/commitInfoTypes";
import type { CiLoadedCommit } from "../webviews/protocol/commitCiMessages";
import { IconThemeService } from "./shared/IconThemeService";
import { isRedundantPost, serializeWebviewPayload } from "./shared/postedPayload";
import { buildWebviewShellHtml } from "./webviewHtml";
import { getErrorMessage } from "../utils/errors";
import { postWebviewMessage } from "./webviewDelivery";
import type { GitOps } from "../git/operations";
import type { CommitChangesRequest } from "../git/commitChanges";
import { CommitFileStatsReads } from "./commitFileStats";
import {
    readCommitFileStatsRequest,
    readOpenCommitFileDiffRequest,
    readSelectCommitParentRequest,
    type CommitFileDiffRequest,
} from "./messageValidation";
import {
    answerCommitCiDetailRequest,
    CommitCiDetailLoops,
    openCommitChecksSettings,
    type CommitCiDetailSource,
} from "./ciDetailHandler";
import { answerCiLogMessage } from "./ciLogHandler";
import { answerCiActionMessage } from "./ciActionHandler";
import { answerCiHistoryRequest } from "./ciHistoryHandler";
import {
    answerChangedSinceGreenRequest,
    answerOpenCiRangeDiff,
    CiRangeDiffGrant,
} from "./ciChangedSinceGreenHandler";
import { answerOpenCiAnnotation } from "./ciAnnotationHandler";
import { answerCancelCiBisect, answerStartCiBisect } from "./ciBisectHandler";
import type { LoadedCommit } from "../services/commitChecks/changedSinceGreen";

/** What the Changed Files view needs to serve its Checks tab. */
export interface CommitInfoCiSource extends CommitCiDetailSource {
    /** The `commitChecks.enabled` setting. */
    enabled: boolean;
    /**
     * The commits the Git Log views loaded, with their parents: this view holds no commit list,
     * so history and "Changed since last green" walk these instead of the webview's.
     */
    loadedCommits?: () => readonly LoadedCommit[];
}

/**
 * Hosts the changed-files webview for the currently selected commit.
 *
 * The provider caches the latest commit detail while the view may be unresolved or not yet
 * ready. Webview file-diff requests are accepted only after commit hashes and repository
 * relative paths have been validated, then forwarded as host events for command wiring.
 */
export class CommitInfoViewProvider implements vscode.WebviewViewProvider {
    public static readonly viewType = "intelligit.commitFiles";

    private view?: vscode.WebviewView;
    private detail?: CommitDetail;
    private loading = false;
    private ready = false;
    private folderIconsByName: ThemeFolderIconMap = {};
    private requestSeq = 0;
    /** Serialized form of the last `setCommitDetail` payload actually posted to the CURRENT
     * webview -- see `shared/postedPayload.ts`. Reset to `undefined` whenever a fresh webview is
     * resolved or the cache is cleared, so a redundant-looking repost after either is never
     * wrongly suppressed. */
    private lastPostedPayload: string | undefined;
    /** Advances on every page's first `ready`; a reload keeps this webview object, so a reply is
     * told apart by it. */
    private webviewGeneration = 0;
    /** The page that last said `ready`: a second `ready` from it is not a reload. */
    private pageId?: string;
    private ciSource?: CommitInfoCiSource;
    private readonly rangeDiffGrant = new CiRangeDiffGrant();
    /** "Open in Checks" asked for before the webview could receive it, with the repository it
     * was asked in: a repository switch before the view is ready must not re-key it. */
    private pendingChecks?: { repoKey: string; hash: string };
    /** A sidebar graph range for "Find where CI broke", held until the current page answers it;
     * every copy of one click carries the click's relay id. */
    private pendingBisect?: { relayId: number; repoKey: string; commits: CiLoadedCommit[] };
    private lastRelayId = 0;
    /** The `pendingBisect` last posted, and the webview generation it was posted to. */
    private postedBisect?: CommitInfoViewProvider["pendingBisect"];
    private postedGeneration = 0;
    private readonly ciDetailLoops = new CommitCiDetailLoops();
    private readonly ciBisectRuns = new CommitCiDetailLoops();
    /** Repository of the last bisect this view started; a switch away from it ends that run. */
    private bisectRepoKey?: string;
    private readonly iconTheme: IconThemeService;
    private readonly _onOpenCommitFileDiff = new vscode.EventEmitter<CommitFileDiffRequest>();
    readonly onOpenCommitFileDiff = this._onOpenCommitFileDiff.event;
    /** "Changes to Parents" chosen in this pane; the selection's other views follow it. */
    private readonly _onCommitChangesRequested = new vscode.EventEmitter<CommitChangesRequest>();
    readonly onCommitChangesRequested = this._onCommitChangesRequested.event;
    private readonly fileStats = new CommitFileStatsReads();
    /** Reads line counts for the repository the shown detail belongs to. */
    private fileStatsGit?: () => Pick<GitOps, "readCommitFileStats">;

    /**
     * Creates the changed-files provider before VS Code resolves its webview.
     *
     * Icon-theme resolution is intentionally delayed until a webview is attached, while commit
     * detail state can already be cached by host selection events.
     */
    constructor(private readonly extensionUri: vscode.Uri) {
        this.iconTheme = new IconThemeService(this.extensionUri);
    }

    /**
     * Resolves the VS Code changed-files view and binds its webview lifecycle.
     *
     * Resolution resets readiness and icon-theme state, restricts webview resources to `dist`,
     * and posts cached commit data only after the webview sends `ready`. The only other accepted
     * message opens a commit-file diff; invalid payloads are reported without mutating the cache.
     */
    resolveWebviewView(
        webviewView: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken,
    ): void {
        this.iconTheme.dispose();
        // The replaced view's re-post loop would keep fetching for a webview that is gone.
        this.ciDetailLoops.dispose();
        this.ciBisectRuns.dispose();
        this.view = webviewView;
        this.ready = false;
        this.lastPostedPayload = undefined;

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist")],
        };
        this.iconTheme.attachWebview(webviewView.webview);

        webviewView.webview.onDidReceiveMessage(async (msg: CommitInfoOutbound) => {
            switch (msg.type) {
                case "ready":
                    // A fresh webview context has received nothing, so any commit-detail post
                    // made during this handler must never be suppressed as a duplicate of what
                    // the PREVIOUS context was sent. `ready` fires again whenever VS Code tears
                    // this view down while it is hidden and reloads it on show --
                    // `resolveWebviewView` does NOT re-run in that case, so its reset alone
                    // would leave the restored pane empty.
                    //
                    // The reset runs before the await below, not after it: that await yields,
                    // and a commit selected or refreshed while it runs posts against this new
                    // context. Resetting afterwards would both suppress that post (it is
                    // compared against the retired context's payload) and then make the
                    // following `postCurrentState()` re-send what the webview already has --
                    // reintroducing the duplicate post this guard exists to remove.
                    this.lastPostedPayload = undefined;
                    // A reload ends the old scan loop and orphans a history reply asked before it;
                    // a replaced view's late ready must do neither to its successor, and a page's
                    // second ready is no reload (it would let a relay in flight go twice).
                    if (
                        this.view === webviewView &&
                        (typeof msg.pageId !== "string" || msg.pageId !== this.pageId)
                    ) {
                        this.pageId = typeof msg.pageId === "string" ? msg.pageId : undefined;
                        this.webviewGeneration += 1;
                        this.ciDetailLoops.dispose();
                        this.ciBisectRuns.dispose();
                        this.rangeDiffGrant.clear();
                    }
                    try {
                        await this.iconTheme.initIconThemeData();
                    } catch (err) {
                        console.error("[IntelliGit] Failed to initialize icon theme data:", err);
                    }
                    // A view replaced during the await must not mark its successor ready.
                    if (this.view !== webviewView) break;
                    this.ready = true;
                    this.postCurrentState();
                    this.postPendingChecksTab();
                    this.postPendingBisect();
                    break;
                case "ciBisectRelayReceived":
                    // Only the current page's answer proves the click reached a live listener.
                    if (
                        this.view === webviewView &&
                        typeof msg.pageId === "string" &&
                        msg.pageId === this.pageId &&
                        msg.relayId === this.pendingBisect?.relayId
                    ) {
                        this.pendingBisect = undefined;
                    }
                    break;
                case "openCommitFileDiff":
                    try {
                        this._onOpenCommitFileDiff.fire(readOpenCommitFileDiffRequest(msg));
                    } catch (err) {
                        const message = getErrorMessage(err);
                        vscode.window.showErrorMessage(
                            vscode.l10n.t("Commit file action error: {message}", { message }),
                        );
                    }
                    break;
                case "selectCommitParent":
                case "requestCommitFileStats":
                    try {
                        await this.handleChangesMessage(msg);
                    } catch (err) {
                        const message = getErrorMessage(err);
                        vscode.window.showErrorMessage(
                            vscode.l10n.t("Commit file action error: {message}", { message }),
                        );
                    }
                    break;
                case "requestCommitCiDetail":
                case "cancelCommitCiDetail":
                case "openCommitChecksSettings":
                case "openCommitCheckUrl":
                case "signInForCommitChecks":
                case "previewCiLog":
                case "openCiLog":
                case "runCiAction":
                case "requestCiHistory":
                case "requestChangedSinceGreen":
                case "openCiRangeDiff":
                case "openCiAnnotation":
                    try {
                        await this.handleChecksMessage(msg, webviewView);
                    } catch (err) {
                        const message = getErrorMessage(err);
                        vscode.window.showErrorMessage(
                            vscode.l10n.t("Commit checks error: {message}", { message }),
                        );
                    }
                    break;
                case "startCiBisect":
                case "cancelCiBisect":
                    try {
                        await this.handleCiBisectMessage(msg, webviewView);
                    } catch (err) {
                        const message = getErrorMessage(err);
                        vscode.window.showErrorMessage(
                            vscode.l10n.t("Commit checks error: {message}", { message }),
                        );
                    }
                    break;
            }
        });

        webviewView.onDidDispose(() => {
            // A replaced view's late dispose must not tear down its successor.
            if (this.view !== webviewView) return;
            this.ciDetailLoops.dispose();
            this.ciBisectRuns.dispose();
            this.rangeDiffGrant.clear();
            this.view = undefined;
            this.ready = false;
            this.iconTheme.dispose();
        });

        webviewView.webview.html = buildWebviewShellHtml({
            extensionUri: this.extensionUri,
            webview: webviewView.webview,
            scriptFile: "webview-commitinfo.js",
            title: vscode.l10n.t("Changed Files"),
            backgroundVar: "var(--vscode-editor-background)",
        });
    }

    /**
     * Turns on the Checks tab, served by another view's CI coordinator.
     *
     * @param source - The repository, generations and detail fetch of the Git Log graph.
     */
    setCiSource(source: CommitInfoCiSource): void {
        this.ciSource = source;
        this.lastPostedPayload = undefined;
        this.postCurrentState();
    }

    /**
     * Lets the pane count the lines of a comparison's visible rows.
     *
     * @param git - Git of the repository whose details this view shows.
     */
    setCommitFileStatsSource(git: () => Pick<GitOps, "readCommitFileStats">): void {
        this.fileStatsGit = git;
    }

    /** "Changes to Parents" goes to the shared detail loader; line counts are answered here. */
    private async handleChangesMessage(
        msg: Extract<CommitInfoOutbound, { type: "selectCommitParent" | "requestCommitFileStats" }>,
    ): Promise<void> {
        if (msg.type === "selectCommitParent") {
            this._onCommitChangesRequested.fire(readSelectCommitParentRequest(msg));
            return;
        }
        const request = readCommitFileStatsRequest(msg);
        const git = this.fileStatsGit?.();
        if (!git) return;
        await this.fileStats.answer(request, git, (reply) => this.postToWebview(reply));
    }

    /**
     * Shows the Checks tab for a commit, for "Open in Checks" in the sidebar graph.
     *
     * @param hash - The commit the graph row selected.
     */
    openChecksTab(hash: string): void {
        // Held until the webview is ready: the view may be collapsed, unresolved or still loading.
        if (!this.ciSource) return;
        this.pendingChecks = { repoKey: this.ciSource.repoKey(), hash };
        this.postPendingChecksTab();
    }

    /**
     * "Find where CI broke" from the sidebar graph's rows: this view's Checks tab runs and shows it.
     *
     * @param commits - The selected range, newest first, with their parents.
     */
    startCiBisect(commits: readonly LoadedCommit[]): void {
        // Held until the webview is ready: the view may be collapsed, unresolved or still loading.
        if (!this.ciSource) return;
        this.lastRelayId += 1;
        this.pendingBisect = {
            relayId: this.lastRelayId,
            repoKey: this.ciSource.repoKey(),
            commits: commits.map(({ hash, parents }) => ({ hash, parents: [...parents] })),
        };
        this.postPendingBisect();
    }

    private postPendingBisect(): void {
        const pending = this.pendingBisect;
        const view = this.view;
        if (!this.ready || !pending || !view) return;
        // A ready that re-runs while this relay is in flight would post the same click twice.
        if (this.postedBisect === pending && this.postedGeneration === this.webviewGeneration)
            return;
        this.postedBisect = pending;
        this.postedGeneration = this.webviewGeneration;
        // Held until the page answers `ciBisectRelayReceived`: VS Code resolves `true` once the
        // message is handed over, even when the page is torn down before its listener runs, so
        // the click goes again on the next page's `ready`.
        const relay: CommitInfoInbound = { type: "startCiBisectInChecks", ...pending };
        postWebviewMessage(view.webview, relay, "Commit info");
    }

    /**
     * Runs or stops the Checks tab's bisect for the webview that asked; its replies go to that
     * webview unless it reloaded since.
     *
     * @param msg - The Checks tab's start (after `startCiBisectInChecks`) or its Cancel.
     * @param view - The view the message came from.
     */
    private async handleCiBisectMessage(
        msg: Extract<CommitInfoOutbound, { type: "startCiBisect" | "cancelCiBisect" }>,
        view: vscode.WebviewView,
    ): Promise<void> {
        if (this.view !== view) return;
        if (msg.type === "cancelCiBisect") {
            answerCancelCiBisect({ ...msg }, this.ciBisectRuns);
            return;
        }
        if (!this.ciSource) return;
        const generation = this.webviewGeneration;
        this.bisectRepoKey = this.ciSource.repoKey();
        await answerStartCiBisect(
            this.ciSource,
            { ...msg },
            (reply) => {
                if (this.view === view && generation === this.webviewGeneration) {
                    this.postToWebview(reply);
                }
            },
            this.ciBisectRuns,
        );
    }

    /** After a sign-in or sign-out: the Checks tab drops the previous account's detail and asks again. */
    refreshChecksTab(): void {
        this.postToWebview({ type: "commitCiDetailInvalidated" });
    }

    /**
     * Posts a held "Open in Checks" once, when the webview is ready and shows that commit: the
     * graph selects the row and asks at once, while the commit's detail is still loading.
     */
    private postPendingChecksTab(): void {
        const pending = this.pendingChecks;
        if (!this.ready || pending === undefined || this.detail?.hash !== pending.hash) return;
        this.pendingChecks = undefined;
        this.postToWebview({ type: "openChecksTab", ...pending });
    }

    /** The message with the Git Log views' loaded commits in place of the webview's (none). */
    private withLoaded(msg: object): Record<string, unknown> {
        const loaded = this.ciSource?.loadedCommits?.();
        return loaded ? { ...msg, loaded } : { ...msg };
    }

    private async handleChecksMessage(
        msg: Extract<
            CommitInfoOutbound,
            {
                type:
                    | "requestCommitCiDetail"
                    | "cancelCommitCiDetail"
                    | "openCommitChecksSettings"
                    | "openCommitCheckUrl"
                    | "signInForCommitChecks"
                    | "previewCiLog"
                    | "openCiLog"
                    | "runCiAction"
                    | "requestCiHistory"
                    | "requestChangedSinceGreen"
                    | "openCiRangeDiff"
                    | "openCiAnnotation";
            }
        >,
        view: vscode.WebviewView,
    ): Promise<void> {
        switch (msg.type) {
            case "requestChangedSinceGreen":
                if (!this.ciSource || this.view !== view) return;
                {
                    const generation = this.webviewGeneration;
                    await answerChangedSinceGreenRequest(
                        this.ciSource,
                        this.withLoaded(msg),
                        (reply) => {
                            if (this.view === view && generation === this.webviewGeneration) {
                                this.rangeDiffGrant.record(reply);
                                this.postToWebview(reply);
                            }
                        },
                    );
                }
                return;
            case "openCiRangeDiff":
                if (!this.ciSource || this.view !== view) return;
                await answerOpenCiRangeDiff(this.ciSource, { ...msg }, this.rangeDiffGrant);
                return;
            case "openCiAnnotation":
                if (!this.ciSource || this.view !== view) return;
                await answerOpenCiAnnotation(this.ciSource, { ...msg });
                return;
            case "requestCiHistory":
                if (!this.ciSource || this.view !== view) return;
                {
                    const generation = this.webviewGeneration;
                    await answerCiHistoryRequest(this.ciSource, this.withLoaded(msg), (reply) => {
                        if (this.view === view && generation === this.webviewGeneration) {
                            this.postToWebview(reply);
                        }
                    });
                }
                return;
            case "runCiAction":
                if (!this.ciSource || this.view !== view) return;
                await answerCiActionMessage(this.ciSource, { ...msg }, (reply) => {
                    if (this.view === view) this.postToWebview(reply);
                });
                return;
            case "previewCiLog":
            case "openCiLog":
                if (!this.ciSource || this.view !== view) return;
                await answerCiLogMessage(this.ciSource, { ...msg }, (reply) => {
                    if (this.view === view) this.postToWebview(reply);
                });
                return;
            case "requestCommitCiDetail":
                // A late message from a replaced webview must not touch its successor's loop.
                if (!this.ciSource || this.view !== view) return;
                await answerCommitCiDetailRequest(
                    this.ciSource,
                    { ...msg },
                    (reply) => {
                        // Reply to the webview that asked, never one resolved since.
                        if (this.view === view) this.postToWebview(reply);
                    },
                    this.ciDetailLoops,
                );
                return;
            case "cancelCommitCiDetail":
                // Request ids restart in each webview, so a replaced one's id may name a live loop.
                if (this.view === view) this.ciDetailLoops.cancel(msg.requestId);
                return;
            case "openCommitChecksSettings":
                await openCommitChecksSettings();
                return;
            case "openCommitCheckUrl": {
                const uri = vscode.Uri.parse(this.assertString(msg.url, "url"));
                if (uri.scheme !== "https" && uri.scheme !== "http") {
                    throw new Error("Unsupported commit check URL.");
                }
                await vscode.env.openExternal(uri);
                return;
            }
            case "signInForCommitChecks":
                await vscode.commands.executeCommand(
                    "intelligit.commitChecks.signIn",
                    this.assertString(msg.host, "host"),
                );
                return;
        }
    }

    /**
     * Stores a selected commit detail and decorates changed files when icon data is available.
     *
     * The raw detail is posted immediately when the webview is ready. A request sequence protects
     * against late decoration results replacing a newer selection or a cleared panel.
     */
    setCommitDetail(detail: CommitDetail): void {
        const requestId = ++this.requestSeq;
        this.fileStats.keepFor(detail.scope);
        this.detail = detail;
        this.loading = false;
        this.folderIconsByName = {};
        this.postCurrentState();
        // Only the newest selection's detail arrives here, so another commit means the user moved on.
        if (this.pendingChecks?.hash !== detail.hash) this.pendingChecks = undefined;
        this.postPendingChecksTab();
        this.decorateAndStoreDetail(detail, requestId).catch((err) => {
            if (requestId !== this.requestSeq) return;
            const msg = getErrorMessage(err);
            vscode.window.showErrorMessage(
                vscode.l10n.t("Commit detail error: {message}", { message: msg }),
            );
        });
    }

    /**
     * Clears cached commit detail state and tells a ready webview to remove file rows.
     */
    clear(options?: { loading?: boolean }): void {
        this.requestSeq += 1;
        this.fileStats.keepFor(undefined);
        this.detail = undefined;
        this.loading = options?.loading ?? false;
        this.folderIconsByName = {};
        this.lastPostedPayload = undefined;
        // The held commit's load was cancelled; a later plain click must not open Checks.
        this.pendingChecks = undefined;
        // A repository switch clears this pane: the previous repository's bisect ends here, with
        // its Checks tab mounted or not, so switching back cannot revive a run its view retired.
        const repoKey = this.ciSource?.repoKey();
        if (this.bisectRepoKey !== repoKey) this.ciBisectRuns.dispose();
        if (this.pendingBisect?.repoKey !== repoKey) this.pendingBisect = undefined;
        if (this.ready) this.postToWebview(this.clearMessage());
    }

    /** The pane's clear, naming its repository so the webview retires another one's bisect. */
    private clearMessage(): CommitInfoInbound {
        return {
            type: "clear",
            ...(this.loading && { loading: true }),
            ...(this.ciSource && { ciRepoKey: this.ciSource.repoKey() }),
        };
    }

    /**
     * Publishes cached commit detail state only after the webview has completed initialization.
     *
     * The ready gate prevents messages from being lost during VS Code's view restoration while
     * still allowing the host to update the cache before the webview exists.
     */
    private postCurrentState(): void {
        if (!this.ready) return;
        const { folderIcons, iconFonts } = this.iconTheme.getThemeData();
        if (!this.detail) {
            this.lastPostedPayload = undefined;
            this.postToWebview(this.clearMessage());
            return;
        }
        const payload: CommitInfoInbound = {
            type: "setCommitDetail",
            detail: this.detail,
            folderIcon: folderIcons.folderIcon,
            folderExpandedIcon: folderIcons.folderExpandedIcon,
            folderIconsByName: this.folderIconsByName,
            iconFonts,
            ciRepoKey: this.ciSource?.repoKey(),
            commitChecksEnabled: this.ciSource?.enabled,
        };
        const serialized = serializeWebviewPayload(payload);
        if (isRedundantPost(serialized, this.lastPostedPayload)) return;
        // Recorded only after the post is handed over, so a payload that was never sent
        // cannot suppress the next identical one.
        this.postToWebview(payload);
        this.lastPostedPayload = serialized;
    }

    /**
     * A missing view is deliberately silent -- a closed view is an ordinary state, not a fault.
     * A message the view refuses or rejects is not; see {@link postWebviewMessage}.
     */
    private postToWebview(msg: CommitInfoInbound): void {
        const view = this.view;
        if (!view) return;
        postWebviewMessage(view.webview, msg, "Commit info");
    }

    /**
     * Validates a webview scalar field before it can be used in a host-side action.
     */
    private assertString(value: unknown, field: string): string {
        if (typeof value !== "string") {
            throw new Error(`Expected string for '${field}', got ${typeof value}`);
        }
        return value;
    }

    /**
     * Applies icon-theme decoration and stores the result only if it matches the latest request.
     */
    private async decorateAndStoreDetail(detail: CommitDetail, requestId: number): Promise<void> {
        if (requestId !== this.requestSeq) return;
        const decorated = await this.iconTheme.decorateCommitDetailWithFolderIcons(detail);
        if (requestId === this.requestSeq) {
            this.detail = decorated.detail;
            this.folderIconsByName = decorated.folderIconsByName;
            this.postCurrentState();
        }
    }

    /**
     * Releases the icon theme resolver and file-diff event emitter owned by this provider.
     */
    dispose(): void {
        this.ciDetailLoops.dispose();
        this.ciBisectRuns.dispose();
        this.iconTheme.dispose();
        this._onOpenCommitFileDiff.dispose();
        this._onCommitChangesRequested.dispose();
        this.fileStats.keepFor(undefined);
    }
}
