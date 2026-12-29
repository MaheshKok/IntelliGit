import React, { useLayoutEffect, useRef, useState } from "react";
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

/** The height `.file-history-file` sets; the list mounts only the rows its scroller shows. */
const ROW_HEIGHT = 22;
const OVERSCAN = 10;
/** Used before the list is laid out, and where layout reports no height (tests). */
const FALLBACK_VIEWPORT = 400;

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
    const list = useRef<HTMLDivElement>(null);
    const [scrollTop, setScrollTop] = useState(0);
    const [viewport, setViewport] = useState(FALLBACK_VIEWPORT);
    const hasList = Boolean(files?.length);
    useLayoutEffect(() => {
        const element = list.current;
        if (!element) return;
        const measure = () => setViewport(element.clientHeight || FALLBACK_VIEWPORT);
        measure();
        if (typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, [hasList]);
    const pendingFocus = useRef<number | null>(null);
    useLayoutEffect(() => {
        if (pendingFocus.current === null) return;
        const index = pendingFocus.current;
        pendingFocus.current = null;
        list.current?.querySelector<HTMLElement>(`[aria-posinset="${index + 1}"]`)?.focus();
    });

    if (!files) {
        return (
            <div className="file-history-placeholder" role={host.error ? "alert" : "status"}>
                {host.error ?? t("diff.loading")}
            </div>
        );
    }
    if (!files.length) return <div className="file-history-placeholder">{labels.noChanges}</div>;

    // No file chosen yet means the first; a chosen file missing from the list selects none.
    const selectedIndex =
        activeFile === null ? 0 : files.findIndex((file) => file.path === activeFile);
    const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
    const end = Math.min(files.length, Math.ceil((scrollTop + viewport) / ROW_HEIGHT) + OVERSCAN);

    /** Selects a neighbouring file, scrolls it into view, then focuses it. */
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
        const element = event.currentTarget;
        const top = index * ROW_HEIGHT;
        let next = element.scrollTop;
        if (top < next) next = top;
        else if (top + ROW_HEIGHT > next + viewport) next = top + ROW_HEIGHT - viewport;
        element.scrollTop = next;
        setScrollTop(next);
        onSelect(files[index].path);
        // A row outside the mounted window takes focus once the next render mounts it.
        const row = element.querySelector<HTMLElement>(`[aria-posinset="${index + 1}"]`);
        if (row) row.focus();
        else pendingFocus.current = index;
    };

    return (
        <div className="file-history-folder">
            {truncated ? (
                <div className="file-history-notice" role="note">
                    {t("commitInfo.scope.truncated", { count: files.length })}
                </div>
            ) : null}
            <div
                ref={list}
                className="file-history-files"
                role="listbox"
                aria-label={labels.files}
                // Keyboard users still reach the list when its selected row is scrolled away.
                tabIndex={selectedIndex >= start && selectedIndex < end ? undefined : 0}
                style={{
                    paddingTop: start * ROW_HEIGHT,
                    paddingBottom: (files.length - end) * ROW_HEIGHT,
                }}
                onKeyDown={navigate}
                onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            >
                {files.slice(start, end).map((file, offset) => {
                    const index = start + offset;
                    const status = STATUS[file.status];
                    const selected = index === selectedIndex;
                    return (
                        <div
                            key={file.path}
                            role="option"
                            aria-selected={selected}
                            aria-setsize={files.length}
                            aria-posinset={index + 1}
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
