import React from "react";
import type { HistoryChangedFile } from "../../protocol/fileHistory";
import { DiffViewer } from "../diff-viewer/DiffViewer";
import type { DiffViewerHost } from "../diff-viewer/diffViewerHost";
import { t } from "../shared/i18n";

/** Git's status letter and its localized name for each changed-file status. */
const STATUS: Record<HistoryChangedFile["status"], { letter: string; label: string }> = {
    added: { letter: "A", label: "status.added" },
    modified: { letter: "M", label: "status.modified" },
    deleted: { letter: "D", label: "status.deleted" },
    renamed: { letter: "R", label: "status.renamed" },
    "type-changed": { letter: "T", label: "status.typeChanged" },
};

/** Shows a repository path relative to the listed folder ("" is the repository root). */
function relativeTo(folder: string, filePath: string): string {
    return folder && filePath.startsWith(`${folder}/`)
        ? filePath.slice(folder.length + 1)
        : filePath;
}

/**
 * Lists the files one folder comparison changed above the shared viewer, which shows the
 * chosen file. Arrow keys move through the files the way the revision list does.
 */
export function FolderChanges({
    folder,
    files,
    truncated,
    activeFile,
    host,
    labels,
    onSelect,
}: {
    folder: string;
    files: HistoryChangedFile[] | null;
    /** More files changed than `files` lists. */
    truncated: boolean;
    activeFile: string | null;
    host: DiffViewerHost;
    labels: Record<string, string>;
    onSelect: (path: string) => void;
}): React.ReactElement {
    if (!files) {
        return (
            <div className="file-history-placeholder" role={host.error ? "alert" : "status"}>
                {host.error ?? t("diff.loading")}
            </div>
        );
    }
    if (!files.length) return <div className="file-history-placeholder">{labels.noChanges}</div>;

    /** Selects and focuses a neighbouring file for list keyboard navigation. */
    const navigate = (event: React.KeyboardEvent<HTMLDivElement>) => {
        if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const current = files.findIndex((file) => file.path === activeFile);
        const index =
            event.key === "Home"
                ? 0
                : event.key === "End"
                  ? files.length - 1
                  : Math.max(
                        0,
                        Math.min(files.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)),
                    );
        onSelect(files[index].path);
        event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]')[index]?.focus();
    };

    return (
        <div className="file-history-folder">
            {truncated ? (
                <div className="file-history-notice" role="note">
                    {t("commit.compare.files.truncated", { limit: files.length.toLocaleString() })}
                </div>
            ) : null}
            <div
                className="file-history-files"
                role="listbox"
                aria-label={labels.files}
                onKeyDown={navigate}
            >
                {files.map((file, index) => {
                    const status = STATUS[file.status];
                    const selected =
                        file.path === activeFile || (activeFile === null && index === 0);
                    return (
                        <div
                            key={file.path}
                            role="option"
                            aria-selected={selected}
                            tabIndex={selected ? 0 : -1}
                            className="file-history-file"
                            title={
                                file.previousPath
                                    ? `${file.previousPath} → ${file.path}`
                                    : file.path
                            }
                            onClick={() => onSelect(file.path)}
                        >
                            <span
                                className="file-history-status"
                                data-status={file.status}
                                title={t(status.label)}
                            >
                                {status.letter}
                            </span>
                            <span className="file-history-file-name">
                                {relativeTo(folder, file.path)}
                            </span>
                            {file.previousPath ? (
                                <span className="file-history-file-previous">
                                    ← {relativeTo(folder, file.previousPath)}
                                </span>
                            ) : null}
                        </div>
                    );
                })}
            </div>
            <div className="file-history-folder-diff">
                <DiffViewer host={host} />
            </div>
        </div>
    );
}
