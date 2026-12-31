// The JetBrains-style Push dialog: the commits a push of one local branch would send, the files
// each changes, an editable target and the tag and force options. Git is only asked once the
// dialog opens, and every page, file list and push request is checked against what it listed.

import path from "node:path";
import * as vscode from "vscode";
import type { GitOps } from "../git/operations";
import {
    PushBranchMovedError,
    PushedOtherCommitError,
    PushRefsError,
    readPushReports,
    PushServerMovedError,
    PushUpstreamNotSetError,
    isStaleLeaseRejection,
    type PushBranchState,
    type PushReport,
    type PushServerBranch,
    type PushTargetState,
    type RemovedCommits,
} from "../git/pushDialog";
import { PUSH_TAG_MODES, type PushTagMode } from "../git/pushTypes";
import { isRebaseablePushRejection } from "../services/gitHelpers";
import type { Commit } from "../types";
import { detach } from "../utils/detach";
import { getErrorMessage, sanitizeErrorMessage } from "../utils/errors";
import { isValidBranchName } from "../utils/gitRefs";
import {
    runWithNotificationProgress,
    showTimedInformationMessage,
    showTimedWarningMessage,
} from "../utils/notifications";
import { areSameRepositoryRoot } from "../utils/repositoryRoot";
import type {
    PushDialogCommit,
    PushDialogInbound,
    PushDialogOutbound,
    PushDialogState,
} from "../webviews/protocol/pushDialog";
import { buildWebviewShellHtml } from "./webviewHtml";

const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

let pushDialogExtensionUri: vscode.Uri | undefined;

/** Supplies the activated extension URI; activation owns it, as for the diff viewer. */
export function setPushDialogExtensionUri(extensionUri: vscode.Uri): void {
    pushDialogExtensionUri = extensionUri;
}

/** What an entry point hands the Push dialog. */
export interface OpenPushDialogOptions {
    /** Git operations of the repository the push belongs to. */
    readonly gitOps: GitOps;
    /** Local branch to push; omitted pushes the checked-out branch. */
    readonly branch?: string;
    /** Starts with Force push checked, for the Force Push… action. */
    readonly force?: boolean;
    /** Refreshes the repository's views once a push landed. */
    readonly refresh: () => Promise<void>;
    /** Publishes the branch when the repository has no remote to push to. */
    readonly publish?: () => Promise<void>;
    /**
     * Takes a turn in the repository's branch-click queue for Rebase and Push, as the branch
     * panel's own actions do (#548); runs it at once when omitted.
     */
    readonly inTurn?: (rebaseAndPush: () => Promise<void>) => Promise<void>;
}

/** The latest Push dialog opening per repository root; an older one shows nothing. */
const pushDialogOpenings = new Map<string, number>();
let pushDialogOpeningSequence = 0;

/**
 * Opens the Push dialog for a local branch, or explains why there is nothing to review: a
 * detached HEAD, a branch without a commit, or no remote, which hands over to Publish when the
 * caller offers it.
 */
export async function openPushDialog(options: OpenPushDialogOptions): Promise<void> {
    const extensionUri = pushDialogExtensionUri;
    if (!extensionUri) throw new Error("Push dialog extension URI has not been initialized.");
    // Bound to the repository the push was asked for: every read and the push stay there, even
    // when the caller's Git operations follow a repository switch while the dialog is open.
    // Taken before the first read: a later Push for this repository wins over this one, whichever
    // read finishes first.
    const opening = ++pushDialogOpeningSequence;
    const repoRoot = await options.gitOps.getExactRepositoryRoot();
    if (opening < (pushDialogOpenings.get(repoRoot) ?? 0)) return;
    pushDialogOpenings.set(repoRoot, opening);
    const superseded = (): boolean => pushDialogOpenings.get(repoRoot) !== opening;
    const gitOps = options.gitOps.deriveFor(repoRoot);
    const branch = options.branch ?? (await gitOps.readCheckedOutBranch());
    if (!branch) {
        showTimedWarningMessage(
            vscode.l10n.t("Check out a branch before pushing; HEAD is detached."),
        );
        return;
    }
    const state = await gitOps.readPushBranchState(branch);
    if (!state) {
        showTimedWarningMessage(
            options.branch === undefined
                ? vscode.l10n.t("Create a commit before publishing this branch.")
                : vscode.l10n.t(
                      "The selected branch is no longer available. Refresh the repository and try again.",
                  ),
        );
        return;
    }
    if (superseded()) return;
    if (!state.defaultTarget) {
        if (options.publish) {
            await options.publish();
            return;
        }
        detach(
            vscode.window.showWarningMessage(
                vscode.l10n.t(
                    "No remote is configured for branch '{branch}'. Publish the branch before pushing it.",
                    { branch },
                ),
            ),
        );
        return;
    }
    PushDialogPanel.show({
        extensionUri,
        gitOps,
        repoRoot,
        state,
        target: state.defaultTarget,
        force: options.force === true,
        refresh: options.refresh,
        ...(options.inTurn ? { inTurn: options.inTurn } : {}),
    });
}

/** Parses the closed set of requests the dialog may send; anything else is refused. */
export function parsePushDialogRequest(raw: unknown): PushDialogOutbound | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const value = raw as Record<string, unknown>;
    const keys = Object.keys(value).sort().join(",");
    const revision = value.revision;
    switch (value.type) {
        case "ready":
        case "reload":
        case "cancel":
            return keys === "type" ? { type: value.type } : undefined;
        case "pushAsGit":
            return keys === "revision,type" && isRevision(revision)
                ? { type: "pushAsGit", revision }
                : undefined;
        case "setTarget":
            return keys === "remote,remoteBranch,type" &&
                typeof value.remote === "string" &&
                typeof value.remoteBranch === "string"
                ? { type: "setTarget", remote: value.remote, remoteBranch: value.remoteBranch }
                : undefined;
        case "loadMore":
            return keys === "revision,type" && isRevision(revision)
                ? { type: "loadMore", revision }
                : undefined;
        case "selectCommit":
            return keys === "hash,revision,type" &&
                isRevision(revision) &&
                typeof value.hash === "string" &&
                FULL_OID.test(value.hash)
                ? { type: "selectCommit", revision, hash: value.hash }
                : undefined;
        case "push":
            return keys === "force,remote,remoteBranch,revision,tags,type" &&
                isRevision(revision) &&
                typeof value.remote === "string" &&
                typeof value.remoteBranch === "string" &&
                isTagMode(value.tags) &&
                typeof value.force === "boolean"
                ? {
                      type: "push",
                      revision,
                      remote: value.remote,
                      remoteBranch: value.remoteBranch,
                      tags: value.tags,
                      force: value.force,
                  }
                : undefined;
        default:
            return undefined;
    }
}

function isRevision(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isTagMode(value: unknown): value is PushTagMode {
    return PUSH_TAG_MODES.some((mode) => mode === value);
}

/** What one dialog session pushes, captured when an entry point opened it. */
interface PushDialogSession {
    readonly extensionUri: vscode.Uri;
    readonly gitOps: GitOps;
    readonly repoRoot: string;
    readonly state: PushBranchState;
    readonly target: PushServerBranch;
    readonly force: boolean;
    readonly refresh: () => Promise<void>;
    readonly inTurn?: (rebaseAndPush: () => Promise<void>) => Promise<void>;
}

/** The ways a push from the dialog ends. */
type PushOutcome =
    | { kind: "pushed" }
    | { kind: "moved"; message?: string }
    | { kind: "serverMoved"; serverOid: string | undefined }
    | { kind: "rebased" }
    | { kind: "failed"; message: string };

/** Owns one repository's Push dialog and its untrusted message boundary. */
class PushDialogPanel {
    private static readonly instances = new Set<PushDialogPanel>();
    private readonly panel: vscode.WebviewPanel;
    private disposed = false;
    private ready = false;
    private pushing = false;
    /** The revision a page read is running for; a newer target's Load More is never blocked by it. */
    private loadingMore: number | undefined;
    /** Increases when an entry point reopens the dialog; the webview then resets its options. */
    private sessionId = 0;
    private revision = 0;
    /** Increases with each typed target, so an older target's check cannot replace a newer one. */
    private targetRequests = 0;
    /** Where the server had a target when a push was refused for it, `oid` undefined for none. */
    private serverTip: (PushServerBranch & { readonly oid: string | undefined }) | undefined;
    /** The target the user chose; `target` is what IntelliGit read for it. */
    private selected: PushServerBranch;
    private target: PushTargetState | undefined;
    private commits: Commit[] = [];
    private hasMore = false;
    private commitTotal = 0;
    private removed: RemovedCommits = NOTHING_REMOVED;
    private reads = new AbortController();
    private fileRead: AbortController | undefined;

    private constructor(private session: PushDialogSession) {
        this.selected = session.target;
        this.panel = vscode.window.createWebviewPanel(
            "intelligit.pushDialog",
            vscode.l10n.t("Push Commits to {repository}", {
                repository: path.basename(session.repoRoot),
            }),
            vscode.ViewColumn.Active,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [vscode.Uri.joinPath(session.extensionUri, "dist")],
            },
        );
        this.panel.webview.html = buildWebviewShellHtml({
            extensionUri: session.extensionUri,
            webview: this.panel.webview,
            scriptFile: "webview-push-dialog.js",
            styleFiles: ["webview-push-dialog.css"],
            title: vscode.l10n.t("Push Commits to {repository}", {
                repository: path.basename(session.repoRoot),
            }),
            e2eViewId: `push-dialog:${session.repoRoot}`,
        });
        this.panel.webview.onDidReceiveMessage((raw: unknown) => this.handleMessage(raw));
        this.panel.onDidDispose(() => {
            this.disposed = true;
            this.reads.abort();
            this.fileRead?.abort();
            PushDialogPanel.instances.delete(this);
        });
    }

    /** Opens the repository's dialog, or points its open dialog at the new branch and target. */
    static show(session: PushDialogSession): void {
        const existing = [...this.instances].find(
            (instance) =>
                !instance.disposed &&
                areSameRepositoryRoot(instance.session.repoRoot, session.repoRoot),
        );
        if (!existing) {
            this.instances.add(new PushDialogPanel(session));
            return;
        }
        existing.panel.reveal(vscode.ViewColumn.Active);
        // A running push keeps the dialog it was started from.
        if (existing.pushing) return;
        existing.session = session;
        existing.selected = session.target;
        existing.sessionId += 1;
        // A target typed in the replaced session must not land in this one.
        existing.targetRequests += 1;
        if (existing.ready) void existing.run(() => existing.load());
    }

    /** Validates every message before any Git work; reads and pushes report their own errors. */
    private async handleMessage(raw: unknown): Promise<void> {
        if (this.disposed) return;
        const request = parsePushDialogRequest(raw);
        if (!request) return;
        if (request.type === "cancel") {
            this.panel.dispose();
            return;
        }
        // The push owns the dialog until it ends; its controls are disabled meanwhile.
        if (this.pushing) return;
        await this.run(async () => {
            switch (request.type) {
                case "ready":
                    this.ready = true;
                    await this.load();
                    break;
                case "reload":
                    // Retry reads the target afresh; the server's tip from an earlier push may
                    // be gone since, as after a fetch with --prune.
                    this.serverTip = undefined;
                    await this.reload();
                    break;
                case "pushAsGit":
                    await this.pushAsGit(request.revision);
                    break;
                case "setTarget":
                    await this.setTarget(request.remote, request.remoteBranch);
                    break;
                case "loadMore":
                    await this.loadMore(request.revision);
                    break;
                case "selectCommit":
                    await this.selectCommit(request.revision, request.hash);
                    break;
                case "push":
                    await this.push(request);
                    break;
            }
        });
    }

    /** Shows an operation's error in the dialog instead of letting the message handler drop it. */
    private async run(operation: () => Promise<void>): Promise<void> {
        try {
            await operation();
        } catch (error) {
            await this.post({ type: "error", message: getErrorMessage(error) });
        }
    }

    /**
     * Reads the chosen target's remote-tracking tip and the first page of outgoing commits under a
     * new revision. A newer read supersedes it, so only the latest target ever reaches the webview.
     */
    private async load(error?: string): Promise<void> {
        this.reads.abort();
        this.fileRead?.abort();
        const reads = new AbortController();
        this.reads = reads;
        const revision = ++this.revision;
        this.target = undefined;
        this.commits = [];
        this.hasMore = false;
        this.commitTotal = 0;
        this.removed = NOTHING_REMOVED;
        await this.post({ type: "loading" });
        const { gitOps, state } = this.session;
        try {
            // Refused as a default target too, as setTarget refuses it when typed.
            if (this.selected.remoteBranch === "HEAD") {
                throw new Error(
                    vscode.l10n.t("Invalid branch name '{branch}'.", { branch: "HEAD" }),
                );
            }
            // After a refused push, the server's own state, which fetch may not map or update.
            const tip = this.serverTip;
            const seen =
                tip?.remote === this.selected.remote &&
                tip.remoteBranch === this.selected.remoteBranch
                    ? { oid: tip.oid }
                    : undefined;
            const target = seen
                ? await gitOps.readPushTarget(state.mapping, this.selected, seen)
                : await gitOps.readPushTarget(state.mapping, this.selected);
            const [page, removed] = await Promise.all([
                gitOps.readOutgoingCommits(state.oid, target.trackingOid, 0, {
                    signal: reads.signal,
                    ...(target.remoteTips ? { remoteTips: target.remoteTips } : {}),
                }),
                target.trackingOid
                    ? gitOps.readRemovedCommits(state.oid, target.trackingOid, reads.signal)
                    : NOTHING_REMOVED,
            ]);
            if (revision !== this.revision || this.disposed) return;
            this.target = target;
            this.commits = page.commits;
            this.hasMore = page.hasMore;
            this.commitTotal = page.total ?? page.commits.length;
            this.removed = removed;
            await this.post({ type: "state", state: this.snapshot(), ...(error ? { error } : {}) });
        } catch (failure) {
            if (revision !== this.revision || this.disposed) return;
            throw failure;
        }
    }

    /**
     * Reads the branch again, keeping the chosen target while its remote still exists. An answer
     * for a session an entry point replaced, or overtaken by a newer read, is dropped.
     */
    private async reload(error?: string): Promise<void> {
        const session = this.session;
        const revision = this.revision;
        const current = (): boolean =>
            session === this.session && revision === this.revision && !this.disposed;
        const { gitOps, state } = session;
        let next: PushBranchState | undefined;
        try {
            next = await gitOps.readPushBranchState(state.branch);
        } catch (failure) {
            if (!current()) return;
            throw failure;
        }
        if (!current()) return;
        if (!next?.defaultTarget) {
            throw new Error(
                next
                    ? vscode.l10n.t(
                          "No remote is configured for branch '{branch}'. Publish the branch before pushing it.",
                          { branch: state.branch },
                      )
                    : vscode.l10n.t(
                          "The selected branch is no longer available. Refresh the repository and try again.",
                      ),
            );
        }
        this.session = { ...this.session, state: next };
        if (!next.remotes.includes(this.selected.remote)) this.selected = next.defaultTarget;
        await this.load(error);
    }

    /** Points the dialog at another server branch after checking the names Git will receive. */
    private async setTarget(remote: string, remoteBranch: string): Promise<void> {
        if (!this.session.state.remotes.includes(remote)) {
            throw new Error(vscode.l10n.t("Invalid remote name."));
        }
        // A server branch named HEAD lands in the remote's `HEAD` tracking ref, which points at
        // another branch's tracking ref and would move that one instead.
        if (!isValidBranchName(remoteBranch) || remoteBranch === "HEAD") {
            throw new Error(
                vscode.l10n.t("Invalid branch name '{branch}'.", { branch: remoteBranch }),
            );
        }
        if (
            this.target &&
            this.selected.remote === remote &&
            this.selected.remoteBranch === remoteBranch
        ) {
            return;
        }
        // A target Git must not push to, such as a symbolic tracking ref, is refused before the
        // current review is dropped, so typing the reviewed target back can still push it. A
        // target typed after this one wins, whichever check finishes first.
        const request = ++this.targetRequests;
        try {
            await this.session.gitOps.readPushTarget(this.session.state.mapping, {
                remote,
                remoteBranch,
            });
        } catch (error) {
            if (request !== this.targetRequests || this.disposed) return;
            throw error;
        }
        if (request !== this.targetRequests || this.disposed) return;
        this.selected = { remote, remoteBranch };
        await this.load();
    }

    /** Appends the next page of the current revision; pages of an older target are dropped. */
    private async loadMore(revision: number): Promise<void> {
        const target = this.target;
        if (
            revision !== this.revision ||
            !target ||
            !this.hasMore ||
            this.loadingMore === revision
        ) {
            return;
        }
        this.loadingMore = revision;
        try {
            const page = await this.session.gitOps.readOutgoingCommits(
                this.session.state.oid,
                target.trackingOid,
                this.commits.length,
                {
                    signal: this.reads.signal,
                    ...(target.remoteTips ? { remoteTips: target.remoteTips } : {}),
                },
            );
            if (revision !== this.revision || this.disposed) return;
            this.commits = [...this.commits, ...page.commits];
            this.hasMore = page.hasMore;
            await this.post({
                type: "commits",
                revision,
                commits: page.commits.map(toDialogCommit),
                hasMore: page.hasMore,
            });
        } catch (failure) {
            if (revision !== this.revision || this.disposed) return;
            throw failure;
        } finally {
            if (this.loadingMore === revision) this.loadingMore = undefined;
        }
    }

    /** Lists the files of a listed commit; selecting another commit cancels the previous read. */
    private async selectCommit(revision: number, hash: string): Promise<void> {
        if (revision !== this.revision) return;
        const commit = this.commits.find((candidate) => candidate.hash === hash);
        if (!commit) throw new Error("Unknown commit received from the Push dialog.");
        this.fileRead?.abort();
        const fileRead = new AbortController();
        this.fileRead = fileRead;
        try {
            const { files, truncated } = await this.session.gitOps.readPushCommitFiles(
                commit,
                fileRead.signal,
            );
            if (fileRead !== this.fileRead || revision !== this.revision) return;
            await this.post({ type: "files", revision, hash, files, truncated });
        } catch (failure) {
            if (fileRead.signal.aborted || revision !== this.revision) return;
            throw failure;
        }
    }

    /**
     * Pushes exactly what the dialog listed: the reviewed branch tip to the read target, a force
     * push only with a lease on the remote-tracking tip IntelliGit read and after a confirmation
     * naming both. A request for anything else reloads the dialog instead.
     */
    private async push(request: Extract<PushDialogOutbound, { type: "push" }>): Promise<void> {
        const target = this.target;
        if (
            !target ||
            request.revision !== this.revision ||
            request.remote !== target.remote ||
            request.remoteBranch !== target.remoteBranch
        ) {
            await this.reload(targetChangedMessage());
            return;
        }
        const session = this.session;
        const { gitOps, state } = session;
        const lease = request.force ? target.trackingOid : undefined;
        if (request.force && lease === undefined) {
            throw new Error(
                vscode.l10n.t(
                    "{target} is not known to exist on the remote, so there is nothing to force-push over.",
                    { target: `${target.remote}/${target.remoteBranch}` },
                ),
            );
        }
        // The push owns the dialog from here, its question included: nothing else runs meanwhile.
        this.pushing = true;
        let outcome: PushOutcome | "cancelled" = "cancelled";
        try {
            await this.post({ type: "pushing", pushing: true });
            if (
                lease !== undefined &&
                !(await confirmForcePush(state, target, lease, this.removed))
            ) {
                return;
            }
            // Another session or read may have replaced what the question named.
            const replaced =
                session !== this.session ||
                request.revision !== this.revision ||
                target !== this.target;
            outcome = replaced
                ? { kind: "moved" }
                : await runDialogPush(gitOps, state, target, request.tags, lease, session.inTurn);
        } finally {
            this.pushing = false;
            if (outcome === "cancelled" || outcome.kind !== "pushed") {
                await this.post({ type: "pushing", pushing: false });
            }
        }
        if (outcome.kind === "pushed") {
            this.panel.dispose();
            await refreshAfterPush(session.refresh);
            return;
        }
        if (outcome.kind === "moved") {
            await this.reload(outcome.message ?? targetChangedMessage());
            return;
        }
        if (outcome.kind === "rebased") {
            await this.reload(
                vscode.l10n.t(
                    "Rebased {branch} onto {target}. Review the commits and push again.",
                    {
                        branch: state.branch,
                        target: `${target.remote}/${target.remoteBranch}`,
                    },
                ),
            );
            return;
        }
        if (outcome.kind === "serverMoved") {
            // Listed again against what the server has, which a fetch may never map, as in a
            // single-branch clone, or update, as for a branch deleted without pruning.
            this.serverTip = { ...target, oid: outcome.serverOid };
            await this.reload(
                vscode.l10n.t(
                    "{target} on the server is not where the commits were listed from. They are listed again against the server; review them and push again.",
                    { target: `${target.remote}/${target.remoteBranch}` },
                ),
            );
            return;
        }
        await this.post({ type: "error", message: outcome.message });
    }

    /** Git's own push, as the toolbar ran it, for push settings the dialog cannot show. */
    private async pushAsGit(revision: number): Promise<void> {
        // Only the notice on screen: a reload that failed shows the previous one, not this.
        if (revision !== this.revision || !this.target) {
            await this.reload(targetChangedMessage());
            return;
        }
        const { gitOps, state } = this.session;
        const { gitPush } = state;
        if (!gitPush?.checkedOut || gitPush.forced) return;
        this.pushing = true;
        await this.post({ type: "pushing", pushing: true });
        try {
            await runWithNotificationProgress(vscode.l10n.t("Pushing..."), () =>
                gitOps.pushAsGit({
                    branch: state.branch,
                    oid: state.oid,
                    refs: gitPush.refs,
                    sources: gitPush.sources,
                    urls: gitPush.urls,
                    remote: gitPush.remote,
                }),
            );
        } catch (error) {
            await this.post({ type: "pushing", pushing: false });
            if (error instanceof PushBranchMovedError) {
                await this.reload(targetChangedMessage());
                return;
            }
            const message = vscode.l10n.t("Push failed: {message}", {
                message: getErrorMessage(error),
            });
            detach(vscode.window.showErrorMessage(message));
            await this.post({ type: "error", message });
            return;
        } finally {
            this.pushing = false;
        }
        showTimedInformationMessage(vscode.l10n.t("Pushed successfully."));
        this.panel.dispose();
        await refreshAfterPush(this.session.refresh);
    }

    /** The webview's view of the current revision. */
    private snapshot(): PushDialogState {
        const { repoRoot, state, force } = this.session;
        const target = this.target ?? { ...this.selected };
        return {
            revision: this.revision,
            session: this.sessionId,
            repository: path.basename(repoRoot),
            branch: state.branch,
            remotes: [...state.remotes],
            target: {
                remote: target.remote,
                remoteBranch: target.remoteBranch,
                isNew: target.trackingOid === undefined,
            },
            ...(state.followTags ? { followTags: true } : {}),
            ...(state.gitPush
                ? {
                      gitPush: {
                          refs: [...state.gitPush.refs],
                          ...(state.gitPush.error ? { error: state.gitPush.error } : {}),
                          ...(state.gitPush.forced ? { forced: true } : {}),
                          canPushAsGit: state.gitPush.checkedOut && !state.gitPush.forced,
                      },
                  }
                : {}),
            ...(state.upstream
                ? { upstream: `${state.upstream.remote}/${state.upstream.remoteBranch}` }
                : {}),
            // A branch tracking a local branch keeps it; the push only adds a missing upstream.
            setUpstream: state.upstream === undefined && !state.mapping.merges.has(state.branch),
            commits: this.commits.map(toDialogCommit),
            hasMore: this.hasMore,
            commitTotal: this.commitTotal,
            removed: this.removed.commits.map(toDialogCommit),
            removedHasMore: this.removed.hasMore,
            force,
        };
    }

    /** Avoids posting to a disposed webview; an accepted push is never cancelled in flight. */
    private async post(message: PushDialogInbound): Promise<void> {
        if (this.disposed) return;
        try {
            await this.panel.webview.postMessage(message);
        } catch {
            /* Disposal can race posting. */
        }
    }
}

function toDialogCommit(commit: Commit): PushDialogCommit {
    return {
        hash: commit.hash,
        shortHash: commit.shortHash,
        subject: commit.message,
        author: commit.author,
        date: commit.date,
    };
}

function targetChangedMessage(): string {
    return vscode.l10n.t(
        "The branch or its push target changed since the dialog read them. Review the commits and push again.",
    );
}

/** Most removed commits the force-push question names one by one. */
const FORCE_PUSH_NAMED_REMOVALS = 10;

/** A target the remote is not known to have: a push removes nothing from it. */
const NOTHING_REMOVED: RemovedCommits = { commits: [], hasMore: false, total: 0, shallow: false };

/**
 * The force-push question's list of the commits the push removes from the server branch, or that
 * it removes none, and in a shallow clone that the list may be short.
 */
function removedCommitsDetail(targetName: string, removed: RemovedCommits): string {
    const lines =
        removed.commits.length === 0
            ? [vscode.l10n.t("No commit on {target} is removed.", { target: targetName })]
            : [
                  vscode.l10n.t("Commits on {target} that it removes:", { target: targetName }),
                  ...removed.commits
                      .slice(0, FORCE_PUSH_NAMED_REMOVALS)
                      .map((commit) => `${commit.hash.slice(0, 8)} ${commit.message}`),
                  ...(removed.total > FORCE_PUSH_NAMED_REMOVALS
                      ? [vscode.l10n.t("…and more.")]
                      : []),
                  vscode.l10n.t("Total removed: {count}", { count: String(removed.total) }),
              ];
    if (removed.shallow) {
        lines.push(
            vscode.l10n.t(
                "This clone is shallow, so the removed commits listed may be incomplete.",
            ),
        );
    }
    return lines.join("\n");
}

/**
 * Names the branch, the commit it sends, the server branch, the lease and the commits the push
 * removes from the server branch before forcing.
 */
async function confirmForcePush(
    state: PushBranchState,
    target: PushServerBranch,
    lease: string,
    removed: RemovedCommits,
): Promise<boolean> {
    const confirmLabel = vscode.l10n.t("Force Push");
    const targetName = `${target.remote}/${target.remoteBranch}`;
    const selection = await vscode.window.showWarningMessage(
        vscode.l10n.t("Force push {branch} to {target}?", {
            branch: state.branch,
            target: targetName,
        }),
        {
            modal: true,
            detail: [
                vscode.l10n.t(
                    "{target} will be set to {commit} with --force-with-lease. Git refuses the push if {target} is no longer at {lease}, the commit IntelliGit read; otherwise commits on it that {branch} does not contain are discarded.",
                    {
                        target: targetName,
                        commit: state.oid.slice(0, 8),
                        lease: lease.slice(0, 8),
                        branch: state.branch,
                    },
                ),
                removedCommitsDetail(targetName, removed),
            ].join("\n\n"),
        },
        confirmLabel,
    );
    return selection === confirmLabel;
}

/**
 * Runs the push with the extension's usual progress, messages and recovery: a rejected
 * fast-forward of the checked-out branch to its upstream offers Rebase and Push, a refused lease
 * says the server branch moved, and every other failure reads "Push failed".
 */
async function runDialogPush(
    gitOps: GitOps,
    state: PushBranchState,
    target: PushTargetState,
    tags: PushTagMode,
    lease: string | undefined,
    inTurn: ((rebaseAndPush: () => Promise<void>) => Promise<void>) | undefined,
): Promise<PushOutcome> {
    const { branch } = state;
    const push = (expectedOid: string): Promise<string> =>
        gitOps.pushToTarget({
            branch,
            expectedOid,
            remote: target.remote,
            remoteBranch: target.remoteBranch,
            setUpstream: state.upstream === undefined,
            ...(target.trackingRef ? { trackingRef: target.trackingRef } : {}),
            ...(target.pushedTrackingRef ? { pushedTrackingRef: target.pushedTrackingRef } : {}),
            tags,
            serverOid: target.trackingOid,
            ...(lease === undefined ? {} : { forceWithLease: { expectedOid: lease } }),
        });
    try {
        const output = await runWithNotificationProgress(
            vscode.l10n.t("Pushing {branch}...", { branch }),
            () => push(state.oid),
        );
        const summary = pushSummary(branch, readPushReports(output, target.remoteBranch));
        showTimedInformationMessage(summary ?? vscode.l10n.t("Pushed {branch}", { branch }));
        return { kind: "pushed" };
    } catch (caught) {
        let error = caught;
        if (error instanceof PushBranchMovedError) return { kind: "moved" };
        if (error instanceof PushedOtherCommitError) {
            const message = vscode.l10n.t(
                "{branch} changed after its commits were listed, so the push did not send the commit shown. Review the commits and push again.",
                { branch },
            );
            detach(vscode.window.showErrorMessage(message));
            return { kind: "moved", message };
        }
        if (error instanceof PushServerMovedError) {
            return { kind: "serverMoved", serverOid: error.serverOid };
        }
        if (error instanceof PushUpstreamNotSetError) {
            // The server branch has changed already; only the tracking setting is missing.
            detach(
                vscode.window.showWarningMessage(
                    vscode.l10n.t("Pushed {branch}, but setting its upstream failed: {message}", {
                        branch,
                        message: getErrorMessage(error.cause),
                    }),
                ),
            );
            // A push that failed too, for a rejected tag say, is still reported as failed.
            if (error.pushError === undefined) return { kind: "pushed" };
            error = error.pushError;
        }
        // Tags travel apart from the branch, so say which ones the server took or refused.
        if (error instanceof PushRefsError && reportRefs(branch, error)) {
            return { kind: "pushed" };
        }
        if (lease !== undefined && isStaleLeaseRejection(error)) {
            const message = vscode.l10n.t(
                "{target} moved on the server since IntelliGit read it, so it was not force-pushed. Fetch and review the new commits first.",
                { target: `${target.remote}/${target.remoteBranch}` },
            );
            detach(vscode.window.showErrorMessage(message));
            return { kind: "failed", message };
        }
        if (
            lease === undefined &&
            // A pull reads the fetch URL, not the push URL the push was refused at.
            !target.pushesElsewhere &&
            isRebaseablePushRejection(error) &&
            (await pullRebaseIntegratesTarget(gitOps, state, target))
        ) {
            const outcome = await offerRebaseAndPush(gitOps, state, target, inTurn);
            if (outcome) return outcome;
        }
        const message = vscode.l10n.t("Push failed: {message}", {
            message: getErrorMessage(error),
        });
        detach(vscode.window.showErrorMessage(message));
        return { kind: "failed", message };
    }
}

/**
 * Offers Rebase and Push after a rejected push of the checked-out branch to its upstream. A rebase
 * that succeeds pushes nothing: the dialog lists the rebased commits, and only the next Push sends
 * them. Undefined when the user declined, so the rejection is reported as usual; a failed rebase
 * is reported here.
 */
async function offerRebaseAndPush(
    gitOps: GitOps,
    state: PushBranchState,
    target: PushTargetState,
    inTurn: ((rebaseAndPush: () => Promise<void>) => Promise<void>) | undefined,
): Promise<PushOutcome | undefined> {
    const { branch } = state;
    const targetName = `${target.remote}/${target.remoteBranch}`;
    const label = vscode.l10n.t("Rebase and Push");
    const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t(
            "Push rejected because {target} has commits that {branch} does not. Rebase {branch} onto it? The dialog then lists the rebased commits, and nothing is pushed until you click Push again.",
            { target: targetName, branch },
        ),
        { modal: true },
        label,
    );
    if (choice !== label) return undefined;
    let rebasedTip: string | undefined;
    try {
        // The question may have stood open while another branch was checked out; the check and
        // the rebase share one lock turn (#548).
        await (inTurn ?? ((run) => run()))(() =>
            runWithNotificationProgress(
                vscode.l10n.t("Rebasing {branch}...", { branch }),
                async () => {
                    rebasedTip = await gitOps.pullRebaseCheckedOut(branch, target, state.oid);
                },
            ),
        );
    } catch (error) {
        const message = vscode.l10n.t("Rebase failed: {message}", {
            message: getErrorMessage(error),
        });
        detach(vscode.window.showErrorMessage(message));
        return { kind: "failed", message };
    }
    return rebasedTip ? { kind: "rebased" } : { kind: "moved" };
}

/**
 * Says which tags a failed push published or refused, and whether the branch landed everywhere,
 * in which case the push counts as pushed.
 */
function reportRefs(branch: string, error: PushRefsError): boolean {
    const { reports } = error;
    // A push URL that reported nothing failed; Git's own error says why.
    if (reports.length < error.destinations) return false;
    const summary = pushSummary(branch, reports);
    if (!summary) return false;
    if (reports.every((report) => report.branch === "landed")) {
        detach(vscode.window.showWarningMessage(summary));
        return true;
    }
    detach(vscode.window.showErrorMessage(summary));
    return false;
}

/**
 * What a push did with the branch and each tag, or `undefined` when no tag moved and every
 * destination fared alike. Destinations
 * that fared differently, as several push URLs can, are named one per line.
 */
function pushSummary(branch: string, reports: readonly PushReport[]): string | undefined {
    const lines = reports.map((report) => tagReport(branch, report));
    const tagsMoved = reports.some((report) => report.published.length + report.refused.length > 0);
    if (lines.every((line) => line === lines[0])) return tagsMoved ? lines[0] : undefined;
    return reports
        .map((report, index) =>
            vscode.l10n.t("{destination}: {report}", {
                destination: sanitizeErrorMessage(report.destination),
                report: lines[index],
            }),
        )
        .join("\n");
}

/** What a push did with the branch and each tag at one destination. */
function tagReport(branch: string, report: PushReport): string {
    const parts = [
        report.branch === "landed"
            ? vscode.l10n.t("Pushed {branch}.", { branch })
            : vscode.l10n.t("The server refused {branch}.", { branch }),
    ];
    if (report.published.length > 0) {
        parts.push(vscode.l10n.t("Tags published: {tags}.", { tags: report.published.join(", ") }));
    }
    if (report.refused.length > 0) {
        parts.push(vscode.l10n.t("Tags refused: {tags}.", { tags: report.refused.join(", ") }));
    }
    return parts.join(" ");
}

/** Rebase and Push pulls the checked-out branch's upstream, so it only fits a push to that. */
async function pullRebaseIntegratesTarget(
    gitOps: GitOps,
    state: PushBranchState,
    target: PushServerBranch,
): Promise<boolean> {
    const { upstream } = state;
    if (upstream?.remote !== target.remote || upstream.remoteBranch !== target.remoteBranch) {
        return false;
    }
    return (await gitOps.readCheckedOutBranch()) === state.branch;
}

/** Refreshes after a landed push; a failed refresh is reported without calling the push failed. */
async function refreshAfterPush(refresh: () => Promise<void>): Promise<void> {
    try {
        await refresh();
    } catch (error) {
        detach(
            vscode.window.showErrorMessage(
                vscode.l10n.t("Could not refresh after Push: {message}", {
                    message: getErrorMessage(error),
                }),
            ),
        );
    }
}
