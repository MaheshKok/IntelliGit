import React from "react";
import { VscRefresh } from "react-icons/vsc";
import type { FileHistoryState, HistoryListEntry } from "../../protocol/fileHistory";
import { DiffViewer } from "../diff-viewer/DiffViewer";
import { t } from "../shared/i18n";
import { FolderChanges } from "./FolderChanges";
import type { useFileHistory } from "./useFileHistory";

/** A slow host read in flight, as the host described it. */
export interface HistoryProgressState {
    message: string;
    cancellable: boolean;
}

/** A running host read: an indeterminate bar, what is happening, and a way to stop it. */
function HistoryProgress({
    progress,
    onCancel,
}: {
    progress: HistoryProgressState;
    onCancel: () => void;
}): React.ReactElement {
    return (
        <div className="file-history-progress" role="status">
            <div className="file-history-progress-bar" aria-hidden="true" />
            <span>{progress.message}</span>
            {progress.cancellable ? (
                <button type="button" onClick={onCancel}>
                    {t("common.cancel")}
                </button>
            ) : null}
        </div>
    );
}

/** The window before its first snapshot: a failure, a cancellable search, or plain loading. */
export function HistoryStartup({
    error,
    progress,
    onCancel,
}: {
    error: string | null;
    progress: HistoryProgressState | null;
    onCancel: () => void;
}): React.ReactElement {
    if (!error && progress) return <HistoryProgress progress={progress} onCancel={onCancel} />;
    return (
        <div className="file-history-placeholder" role={error ? "alert" : "status"}>
            {error ?? t("diff.loading")}
        </div>
    );
}

/** "Load more", or the progress and cancel of a slow page loading in its place. */
export function HistoryMore({
    state,
    loading,
    progress,
    onMore,
    onCancel,
}: {
    state: FileHistoryState;
    loading: boolean;
    progress: HistoryProgressState | null;
    onMore: () => void;
    onCancel: () => void;
}): React.ReactElement | null {
    if (progress && !loading) return <HistoryProgress progress={progress} onCancel={onCancel} />;
    if (!state.hasMore) return null;
    return (
        <button className="file-history-more" type="button" disabled={loading} onClick={onMore}>
            {state.labels.more}
        </button>
    );
}

/** Explains which local changes selection history leaves out. */
export function HistoryNotices({ state }: { state: FileHistoryState }): React.ReactElement | null {
    const scope = state.scope;
    const notices = scope?.kind === "selection" ? [...scope.notices] : [];
    if (state.truncated && state.labels.truncated) notices.push(state.labels.truncated);
    if (!notices.length) return null;
    return (
        <div className="file-history-notice" role="note">
            {notices.map((notice) => (
                <p key={notice}>{notice}</p>
            ))}
        </div>
    );
}

/**
 * The branch picker and refresh button. Selection history shows its line range instead: those
 * line numbers belong to one commit, so there is no ref to switch.
 */
export function HistoryRefControls({
    state,
    loading,
    onSwitch,
    onRefresh,
}: {
    state: FileHistoryState;
    loading: boolean;
    onSwitch: (ref: string) => void;
    onRefresh: () => void;
}): React.ReactElement {
    const labels = state.labels;
    if (state.scope?.kind === "selection") {
        return (
            <span className="file-history-scope" title={state.path}>
                {labels.lines}
            </span>
        );
    }
    return (
        <>
            <label className="file-history-branch">
                <span>{labels.branch}:</span>
                <select
                    aria-label={labels.branch}
                    title={state.ref}
                    value={state.ref}
                    disabled={loading}
                    onChange={(event) => onSwitch(event.target.value)}
                >
                    {[...new Set(["HEAD", state.ref, ...state.branches])].map((branch) => (
                        <option key={branch} value={branch}>
                            {branch}
                        </option>
                    ))}
                </select>
            </label>
            <button
                type="button"
                aria-label={labels.refresh}
                title={labels.refresh}
                disabled={loading}
                onClick={onRefresh}
            >
                <VscRefresh aria-hidden="true" />
            </button>
        </>
    );
}

/** The selected revision's full metadata; folder rows have no single file name to show. */
export function HistoryDetails({
    entry,
    label,
}: {
    entry: HistoryListEntry;
    label: string;
}): React.ReactElement {
    return (
        <section className="file-history-details" aria-label={label}>
            <strong>{entry.subject}</strong>
            <code>{entry.hash}</code>
            <span>
                {entry.authorName} &lt;{entry.authorEmail}&gt;
            </span>
            <time dateTime={entry.authoredAt}>{new Date(entry.authoredAt).toLocaleString()}</time>
            {entry.pathAtRevision ? <span>{entry.pathAtRevision}</span> : null}
        </section>
    );
}

/** The shared diff viewer, below the changed files of a folder comparison in folder history. */
export function HistoryPreview({
    state,
    history,
}: {
    state: FileHistoryState;
    history: ReturnType<typeof useFileHistory>;
}): React.ReactElement {
    if (state.scope?.kind !== "folder") return <DiffViewer host={history.host} />;
    return (
        <FolderChanges
            folder={state.path}
            files={history.files}
            truncated={history.filesTruncated}
            activeFile={history.activeFile}
            host={history.host}
            labels={state.labels}
            onSelect={history.selectFile}
        />
    );
}
