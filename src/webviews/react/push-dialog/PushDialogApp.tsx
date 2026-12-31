// The Push dialog: the commits a push sends, the files of the selected one, an editable target
// and the tag and force options, as JetBrains IDEs show them. The host owns every Git read.

import React, { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { createRoot } from "react-dom/client";
import { isValidBranchName } from "../../../utils/gitRefs";
import type {
    PushDialogCommit,
    PushDialogFile,
    PushDialogInbound,
    PushDialogOutbound,
    PushDialogState,
    PushTagMode,
} from "../../protocol/pushDialog";
import { formatDateTime } from "../shared/date";
import { t } from "../shared/i18n";
import { isMacWebview } from "../shared/platform";
import { getVsCodeApi, type VsCodeApi } from "../shared/vscodeApi";
import "./PushDialogApp.css";

/** Waits this long after the last keystroke before the host reads a typed target. */
const TARGET_DEBOUNCE_MS = 300;

interface FileList {
    hash: string;
    files: PushDialogFile[];
    truncated: boolean;
}

interface ViewState {
    state: PushDialogState | null;
    commits: PushDialogCommit[];
    hasMore: boolean;
    loading: boolean;
    /**
     * Whether the listed commits are the host's answer for the current target. A new read clears
     * it and only its answer sets it, so a read that failed never re-enables Push on old commits.
     */
    reviewed: boolean;
    loadingMore: boolean;
    pushing: boolean;
    error: string | null;
    selected: string | null;
    files: FileList | null;
    draftRemote: string;
    draftBranch: string;
    tagsEnabled: boolean;
    tagMode: Exclude<PushTagMode, "none">;
    force: boolean;
}

type ViewAction =
    | { type: "state"; state: PushDialogState; error?: string; keepDraft: boolean }
    | { type: "loading" }
    | { type: "commits"; revision: number; commits: PushDialogCommit[]; hasMore: boolean }
    | { type: "files"; revision: number; list: FileList }
    | { type: "pushing"; pushing: boolean }
    | { type: "error"; message: string }
    | { type: "select"; hash: string }
    | { type: "loadMore" }
    | { type: "draftRemote"; remote: string }
    | { type: "draftBranch"; remoteBranch: string }
    | { type: "tagsEnabled"; enabled: boolean }
    | { type: "tagMode"; mode: Exclude<PushTagMode, "none"> }
    | { type: "force"; force: boolean };

const INITIAL_STATE: ViewState = {
    state: null,
    commits: [],
    hasMore: false,
    loading: true,
    reviewed: false,
    loadingMore: false,
    pushing: false,
    error: null,
    selected: null,
    files: null,
    draftRemote: "",
    draftBranch: "",
    tagsEnabled: false,
    tagMode: "follow",
    force: false,
};

/** The notice for push settings that send more than this branch, with Git's own push. */
function GitPushNote({
    state,
    targetName,
    busy,
    onPush,
}: {
    state: PushDialogState | null;
    targetName: string;
    busy: boolean;
    onPush: () => void;
}): React.JSX.Element | null {
    if (!state?.gitPush) return null;
    return (
        <div className="push-dialog__note" role="status">
            <span>{gitPushNotice(state.gitPush, state.branch, targetName)}</span>
            {state.gitPush.canPushAsGit && (
                <button type="button" disabled={busy} onClick={onPush}>
                    {t("pushDialog.pushAsGit")}
                </button>
            )}
        </div>
    );
}

/** Says what Git's own push would update, beside the one branch the dialog pushes. */
function gitPushNotice(
    gitPush: NonNullable<PushDialogState["gitPush"]>,
    branch: string,
    target: string,
): string {
    const only = t("pushDialog.gitPushOnly", { branch, target });
    if (gitPush.error) return `${t("pushDialog.gitPushFailed", { error: gitPush.error })} ${only}`;
    if (gitPush.refs.length === 0) return `${t("pushDialog.gitPushNothing")} ${only}`;
    const refs = gitPush.refs
        .map((ref) =>
            ref
                .split(":")
                .map((name) => name.replace(/^refs\/heads\//, ""))
                .join(" → "),
        )
        .join(", ");
    const forced = gitPush.forced ? ` ${t("pushDialog.gitPushForced")}` : "";
    return `${t("pushDialog.gitPushRefs", { refs })}${forced} ${only}`;
}

function reducer(view: ViewState, action: ViewAction): ViewState {
    switch (action.type) {
        case "state": {
            const { state } = action;
            const newSession = view.state?.session !== state.session;
            const sameList = view.state?.revision === state.revision;
            const keepDraft = action.keepDraft && !newSession;
            const force = newSession ? state.force : view.force;
            return {
                ...view,
                state,
                commits: state.commits,
                hasMore: state.hasMore,
                loading: false,
                reviewed: true,
                loadingMore: false,
                error: action.error ?? null,
                selected: sameList ? view.selected : null,
                files: sameList ? view.files : null,
                draftRemote: keepDraft ? view.draftRemote : state.target.remote,
                draftBranch: keepDraft ? view.draftBranch : state.target.remoteBranch,
                tagsEnabled: newSession ? state.followTags === true : view.tagsEnabled,
                tagMode: newSession ? "follow" : view.tagMode,
                // Nothing exists to overwrite on a new server branch.
                force: force && !state.target.isNew,
            };
        }
        case "loading":
            return {
                ...view,
                loading: true,
                reviewed: false,
                error: null,
                selected: null,
                files: null,
            };
        case "commits":
            if (action.revision !== view.state?.revision) return view;
            return {
                ...view,
                commits: [...view.commits, ...action.commits],
                hasMore: action.hasMore,
                loadingMore: false,
            };
        case "files":
            if (action.revision !== view.state?.revision || action.list.hash !== view.selected) {
                return view;
            }
            return { ...view, files: action.list };
        case "pushing":
            return { ...view, pushing: action.pushing, error: action.pushing ? null : view.error };
        case "error":
            return { ...view, error: action.message, loading: false, loadingMore: false };
        case "select":
            return { ...view, selected: action.hash, files: null };
        case "loadMore":
            return { ...view, loadingMore: true };
        case "draftRemote":
            return { ...view, draftRemote: action.remote };
        case "draftBranch":
            return { ...view, draftBranch: action.remoteBranch };
        case "tagsEnabled":
            return { ...view, tagsEnabled: action.enabled };
        case "tagMode":
            return { ...view, tagMode: action.mode };
        case "force":
            return { ...view, force: action.force };
    }
}

/** The file name and the folder it is in, for a compact row. */
function splitPath(filePath: string): { name: string; folder: string } {
    const slash = filePath.lastIndexOf("/");
    return slash < 0
        ? { name: filePath, folder: "" }
        : { name: filePath.slice(slash + 1), folder: filePath.slice(0, slash) };
}

/** Draws the branch glyph JetBrains puts before the pushed branch. */
function BranchGlyph(): React.ReactElement {
    return (
        <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14">
            <path
                fill="currentColor"
                d="M5 2.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM2.5 4a2.5 2.5 0 1 1 3 2.45v3.1a2.5 2.5 0 1 1-1 0v-3.1A2.5 2.5 0 0 1 2.5 4ZM11 2.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3ZM8.5 4a2.5 2.5 0 1 1 3 2.45V7a2.5 2.5 0 0 1-2.5 2.5H6.9v-1H9A1.5 1.5 0 0 0 10.5 7v-.55A2.5 2.5 0 0 1 8.5 4ZM5 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z"
            />
        </svg>
    );
}

type Dispatch = React.Dispatch<ViewAction>;

/** The pushed branch and its editable target: remote, server branch and the New badge. */
function TargetRow({
    view,
    busy,
    draftValid,
    draftChanged,
    dispatch,
}: {
    view: ViewState;
    busy: boolean;
    draftValid: boolean;
    draftChanged: boolean;
    dispatch: Dispatch;
}): React.ReactElement {
    const { state } = view;
    const remotes = state?.remotes ?? [];
    return (
        <>
            <section
                className="push-dialog__target"
                aria-label={t("pushDialog.target")}
                data-testid="push-dialog-target"
            >
                <span className="push-dialog__branch">
                    <BranchGlyph />
                    <span>{state?.branch ?? ""}</span>
                </span>
                <span className="push-dialog__arrow" aria-hidden="true">
                    →
                </span>
                <select
                    aria-label={t("pushDialog.remote")}
                    value={view.draftRemote}
                    disabled={busy || remotes.length < 2}
                    onChange={(event) =>
                        dispatch({ type: "draftRemote", remote: event.target.value })
                    }
                >
                    {remotes.map((remote) => (
                        <option key={remote} value={remote}>
                            {remote}
                        </option>
                    ))}
                </select>
                <span className="push-dialog__colon" aria-hidden="true">
                    :
                </span>
                <input
                    aria-label={t("pushDialog.remoteBranch")}
                    aria-invalid={!draftValid}
                    spellCheck={false}
                    value={view.draftBranch}
                    disabled={busy}
                    onChange={(event) =>
                        dispatch({ type: "draftBranch", remoteBranch: event.target.value })
                    }
                />
                {state?.target.isNew && !draftChanged && (
                    <span className="push-dialog__new">{t("pushDialog.new")}</span>
                )}
            </section>
            {state && !draftValid && (
                <p className="push-dialog__field-error" role="alert">
                    {t("pushDialog.invalidBranch")}
                </p>
            )}
        </>
    );
}

/** The outgoing commits as a keyboard-navigable list, paged like the commit graph. */
function CommitsPane({
    view,
    busy,
    onSelect,
    onLoadMore,
}: {
    view: ViewState;
    busy: boolean;
    onSelect: (hash: string) => void;
    onLoadMore: () => void;
}): React.ReactElement {
    const { commits, selected, loading } = view;
    const listRef = useRef<HTMLUListElement>(null);
    useEffect(() => {
        if (!selected) return;
        listRef.current
            ?.querySelector<HTMLElement>(`[data-hash="${selected}"]`)
            ?.scrollIntoView({ block: "nearest" });
    }, [selected]);
    const onKeyDown = (event: React.KeyboardEvent<HTMLUListElement>): void => {
        const index = commits.findIndex((commit) => commit.hash === selected);
        const last = commits.length - 1;
        const next = {
            ArrowDown: Math.min(last, index + 1),
            ArrowUp: Math.max(0, index - 1),
            Home: 0,
            End: last,
        }[event.key];
        if (next === undefined || last < 0) return;
        event.preventDefault();
        onSelect(commits[next].hash);
    };
    let content: React.ReactElement;
    if (loading) {
        content = (
            <p className="push-dialog__empty" role="status">
                {t("pushDialog.loading")}
            </p>
        );
    } else if (commits.length === 0) {
        content = (
            <p className="push-dialog__empty" role="status">
                {t("pushDialog.noCommits")}
            </p>
        );
    } else {
        content = (
            <ul
                ref={listRef}
                className="push-dialog__commits"
                data-testid="push-dialog-commits"
                role="listbox"
                aria-labelledby="push-dialog-commits"
                aria-activedescendant={selected ? `push-commit-${selected}` : undefined}
                tabIndex={0}
                onKeyDown={onKeyDown}
            >
                {commits.map((commit) => (
                    <li
                        key={commit.hash}
                        id={`push-commit-${commit.hash}`}
                        role="option"
                        aria-selected={commit.hash === selected}
                        data-hash={commit.hash}
                        onClick={() => onSelect(commit.hash)}
                    >
                        <span className="push-dialog__subject">{commit.subject}</span>
                        <span className="push-dialog__meta">
                            {commit.author} · {formatDateTime(commit.date)}
                        </span>
                        <code className="push-dialog__hash">{commit.shortHash}</code>
                    </li>
                ))}
            </ul>
        );
    }
    return (
        <section className="push-dialog__pane" aria-labelledby="push-dialog-commits">
            <h2 id="push-dialog-commits">{t("pushDialog.commits")}</h2>
            {!loading && view.hasMore && view.state && (
                <p className="push-dialog__count" data-testid="push-dialog-count">
                    {t("pushDialog.countListed", {
                        total: view.state.commitTotal,
                        listed: view.commits.length,
                    })}
                </p>
            )}
            <div className="push-dialog__scroll">
                {content}
                {!loading && view.hasMore && (
                    <button
                        type="button"
                        className="push-dialog__more"
                        disabled={view.loadingMore || busy}
                        onClick={onLoadMore}
                    >
                        {view.loadingMore ? t("common.loading") : t("pushDialog.loadMore")}
                    </button>
                )}
            </div>
        </section>
    );
}

/** The files the selected commit changes, or a hint while none is selected. */
function FilesPane({ view }: { view: ViewState }): React.ReactElement {
    const { selected, files } = view;
    const listed = files && files.hash === selected ? files : null;
    let content: React.ReactElement;
    if (!selected) {
        content = <p className="push-dialog__empty">{t("pushDialog.selectCommit")}</p>;
    } else if (!listed) {
        content = (
            <p className="push-dialog__empty" role="status">
                {t("common.loading")}
            </p>
        );
    } else if (listed.files.length === 0) {
        content = <p className="push-dialog__empty">{t("pushDialog.noFiles")}</p>;
    } else {
        content = (
            <ul className="push-dialog__files" data-testid="push-dialog-files">
                {listed.files.map((file) => {
                    const { name, folder } = splitPath(file.path);
                    return (
                        <li
                            key={`${file.oldPath ?? ""}\0${file.path}`}
                            title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                        >
                            <span
                                className={`push-dialog__status push-dialog__status--${file.status}`}
                            >
                                {file.status}
                            </span>
                            <span className="push-dialog__file-name">{name}</span>
                            {folder && <span className="push-dialog__folder">{folder}</span>}
                        </li>
                    );
                })}
            </ul>
        );
    }
    return (
        <section className="push-dialog__pane" aria-labelledby="push-dialog-files">
            <h2 id="push-dialog-files">{t("pushDialog.files")}</h2>
            <div className="push-dialog__scroll">
                {content}
                {listed?.truncated && (
                    <p className="push-dialog__note">
                        {t("pushDialog.filesTruncated", { count: listed.files.length })}
                    </p>
                )}
            </div>
        </section>
    );
}

/** The commits a force push would remove from the target, while Force push is checked. */
function RemovedCommits({
    view,
    targetName,
}: {
    view: ViewState;
    targetName: string;
}): React.ReactElement | null {
    const removed = view.state?.removed ?? [];
    if (!view.reviewed || removed.length === 0) return null;
    return (
        <section
            className="push-dialog__removed"
            aria-labelledby="push-dialog-removed"
            data-testid="push-dialog-removed"
        >
            <h2 id="push-dialog-removed">{t("pushDialog.removed", { target: targetName })}</h2>
            <ul>
                {removed.map((commit) => (
                    <li key={commit.hash}>
                        <code className="push-dialog__hash">{commit.shortHash}</code>{" "}
                        <span className="push-dialog__subject">{commit.subject}</span>
                    </li>
                ))}
            </ul>
            {view.state?.removedHasMore && <p>{t("pushDialog.removedMore")}</p>}
        </section>
    );
}

/** Push tags, Force push, and the Push and Cancel buttons. */
function PushFooter({
    view,
    busy,
    canPush,
    targetName,
    dispatch,
    onPush,
    onCancel,
}: {
    view: ViewState;
    busy: boolean;
    canPush: boolean;
    targetName: string;
    dispatch: Dispatch;
    onPush: () => void;
    onCancel: () => void;
}): React.ReactElement {
    const isNew = view.state?.target.isNew === true;
    let pushLabel = t("common.push");
    if (view.pushing) pushLabel = t("pushDialog.pushing");
    else if (view.force) pushLabel = t("commit.action.forcePush");
    return (
        <footer className="push-dialog__footer">
            <div className="push-dialog__options">
                <label className="push-dialog__check">
                    <input
                        type="checkbox"
                        checked={view.tagsEnabled}
                        disabled={busy}
                        onChange={(event) =>
                            dispatch({ type: "tagsEnabled", enabled: event.target.checked })
                        }
                    />
                    {t("pushDialog.pushTags")}
                </label>
                <select
                    aria-label={t("pushDialog.tagMode")}
                    value={view.tagMode}
                    disabled={busy || !view.tagsEnabled}
                    onChange={(event) =>
                        dispatch({
                            type: "tagMode",
                            mode: event.target.value === "all" ? "all" : "follow",
                        })
                    }
                >
                    <option value="follow">{t("pushDialog.tags.follow")}</option>
                    <option value="all">{t("pushDialog.tags.all")}</option>
                </select>
                <label
                    className="push-dialog__check"
                    title={
                        isNew
                            ? t("pushDialog.forceUnavailable", { target: targetName })
                            : t("pushDialog.forceHint", { target: targetName })
                    }
                >
                    <input
                        type="checkbox"
                        checked={view.force}
                        disabled={busy || isNew}
                        onChange={(event) =>
                            dispatch({ type: "force", force: event.target.checked })
                        }
                    />
                    {t("pushDialog.forcePush")}
                </label>
                {view.force && (
                    <span className="push-dialog__force-hint">
                        {t("pushDialog.forceHint", { target: targetName })}
                    </span>
                )}
            </div>
            <div className="push-dialog__actions">
                <button type="button" className="push-dialog__secondary" onClick={onCancel}>
                    {t("common.cancel")}
                </button>
                <button
                    type="button"
                    className={view.force ? "push-dialog__danger" : "push-dialog__primary"}
                    disabled={!canPush}
                    onClick={onPush}
                >
                    {pushLabel}
                </button>
            </div>
        </footer>
    );
}

/**
 * Routes host messages into the view. The answer to a sent target keeps newer typing: the draft
 * stays when the user typed on since, or while a newer target is still being read.
 */
function useHostMessages(
    api: VsCodeApi<PushDialogOutbound, unknown>,
    dispatch: Dispatch,
    sentTargets: React.MutableRefObject<string[]>,
    draftKey: React.MutableRefObject<string>,
): void {
    useEffect(() => {
        const onMessage = (event: MessageEvent<PushDialogInbound>): void => {
            const message = event.data;
            switch (message.type) {
                case "state": {
                    const { remote, remoteBranch } = message.state.target;
                    const key = targetKey(remote, remoteBranch);
                    const at = sentTargets.current.indexOf(key);
                    // An answer settles its own request and every older one it overtook.
                    if (at >= 0) sentTargets.current = sentTargets.current.slice(at + 1);
                    dispatch({
                        type: "state",
                        state: message.state,
                        error: message.error,
                        keepDraft:
                            at >= 0 && (sentTargets.current.length > 0 || draftKey.current !== key),
                    });
                    break;
                }
                case "files":
                    dispatch({
                        type: "files",
                        revision: message.revision,
                        list: {
                            hash: message.hash,
                            files: message.files,
                            truncated: message.truncated,
                        },
                    });
                    break;
                case "loading":
                case "commits":
                case "pushing":
                case "error":
                    dispatch(message);
                    break;
            }
        };
        window.addEventListener("message", onMessage);
        api.postMessage({ type: "ready" });
        return () => window.removeEventListener("message", onMessage);
    }, [api, dispatch, draftKey, sentTargets]);
}

function targetKey(remote: string, remoteBranch: string): string {
    return `${remote}\0${remoteBranch}`;
}

/** Renders the repository's Push dialog and keeps every request tied to the listed revision. */
// Webview entrypoint owns root render side effects; Fast Refresh component-export rule is not applicable here.
// react-doctor-disable-next-line react-doctor/only-export-components
export function PushDialogApp(): React.ReactElement {
    const api = useMemo(() => getVsCodeApi<PushDialogOutbound, unknown>(), []);
    const [view, dispatch] = useReducer(reducer, INITIAL_STATE);
    /** The targets sent to the host whose answers have not arrived, oldest first. */
    const sentTargets = useRef<string[]>([]);
    /** The target in the fields now, trimmed. */
    const draftKey = useRef("");
    useHostMessages(api, dispatch, sentTargets, draftKey);
    const { state, pushing, loading } = view;
    const revision = state?.revision;

    const draftRemote = view.draftRemote;
    // ASCII spaces only: a branch name may end in a no-break space, which `trim` drops.
    const draftBranch = view.draftBranch.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "");
    const draftValid = isValidBranchName(draftBranch);
    const draftChanged =
        !!state &&
        (draftRemote !== state.target.remote || draftBranch !== state.target.remoteBranch);
    useEffect(() => {
        draftKey.current = targetKey(draftRemote, draftBranch);
    }, [draftRemote, draftBranch]);

    // A typed or chosen target is read once the user pauses; invalid names never reach the host.
    useEffect(() => {
        if (!draftChanged || !draftValid || pushing) return;
        const timer = setTimeout(() => {
            sentTargets.current = [...sentTargets.current, targetKey(draftRemote, draftBranch)];
            api.postMessage({ type: "setTarget", remote: draftRemote, remoteBranch: draftBranch });
        }, TARGET_DEBOUNCE_MS);
        return () => clearTimeout(timer);
    }, [api, draftBranch, draftChanged, draftRemote, draftValid, pushing]);

    const select = useCallback(
        (hash: string) => {
            // The host ignores selectCommit while it pushes, so nothing would load the files.
            if (revision === undefined || pushing) return;
            dispatch({ type: "select", hash });
            api.postMessage({ type: "selectCommit", revision, hash });
        },
        [api, pushing, revision],
    );
    const loadMore = useCallback(() => {
        if (revision === undefined) return;
        dispatch({ type: "loadMore" });
        api.postMessage({ type: "loadMore", revision });
    }, [api, revision]);
    const cancel = useCallback(() => api.postMessage({ type: "cancel" }), [api]);

    const { force, tagMode, tagsEnabled } = view;
    // With nothing to send there is nothing to push, unless it overwrites the target, creates it,
    // sets the branch's upstream or sends tags, which --follow-tags does for an unchanged tip too.
    const nothingToPush =
        !!state &&
        state.commits.length === 0 &&
        !state.target.isNew &&
        !state.setUpstream &&
        !force &&
        !tagsEnabled;
    const canPush =
        !!state &&
        view.reviewed &&
        !loading &&
        !pushing &&
        !draftChanged &&
        draftValid &&
        !nothingToPush;
    const push = useCallback(() => {
        if (!state || !canPush) return;
        api.postMessage({
            type: "push",
            revision: state.revision,
            remote: state.target.remote,
            remoteBranch: state.target.remoteBranch,
            tags: tagsEnabled ? tagMode : "none",
            force: force && !state.target.isNew,
        });
    }, [api, canPush, force, state, tagMode, tagsEnabled]);

    // Escape cancels and Ctrl/Cmd+Enter pushes, as in JetBrains dialogs.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape" && !event.defaultPrevented) {
                event.preventDefault();
                cancel();
            } else if (event.key === "Enter" && (isMacWebview ? event.metaKey : event.ctrlKey)) {
                event.preventDefault();
                push();
            }
        };
        document.addEventListener("keydown", onKeyDown);
        return () => document.removeEventListener("keydown", onKeyDown);
    }, [cancel, push]);

    const targetName = state ? `${state.target.remote}/${state.target.remoteBranch}` : "";
    const busy = pushing || !state;

    return (
        <main className="push-dialog" aria-labelledby="push-dialog-title" aria-busy={loading}>
            <header className="push-dialog__header">
                <h1 id="push-dialog-title">
                    {t("pushDialog.title", { repository: state?.repository ?? "" })}
                </h1>
            </header>
            <TargetRow
                view={view}
                busy={busy}
                draftValid={draftValid}
                draftChanged={draftChanged}
                dispatch={dispatch}
            />
            <div className="push-dialog__panes">
                <CommitsPane view={view} busy={busy} onSelect={select} onLoadMore={loadMore} />
                <FilesPane view={view} />
            </div>
            {state?.setUpstream && !draftChanged && (
                <p className="push-dialog__note">
                    {t("pushDialog.setUpstream", { branch: state.branch, target: targetName })}
                </p>
            )}
            <GitPushNote
                state={state}
                targetName={targetName}
                busy={busy || Boolean(view.error)}
                onPush={() =>
                    state && api.postMessage({ type: "pushAsGit", revision: state.revision })
                }
            />
            {view.error && (
                <div className="push-dialog__error" role="alert">
                    <span>{view.error}</span>
                    <button
                        type="button"
                        disabled={pushing}
                        onClick={() => api.postMessage({ type: "reload" })}
                    >
                        {t("pushDialog.retry")}
                    </button>
                </div>
            )}
            {view.force && <RemovedCommits view={view} targetName={targetName} />}
            <PushFooter
                view={view}
                busy={busy}
                canPush={canPush}
                targetName={targetName}
                dispatch={dispatch}
                onPush={push}
                onCancel={cancel}
            />
        </main>
    );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<PushDialogApp />);
