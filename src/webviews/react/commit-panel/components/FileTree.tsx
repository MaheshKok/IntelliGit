// Main file tree component for the commit panel. Renders tracked, unversioned,
// and optionally ignored files as collapsible sections with directory grouping.

import React, { useState, useMemo, useCallback, useEffect, useRef } from "react";
import { Box } from "@chakra-ui/react";
import { SectionHeader } from "../../shared/components/SectionHeader";
import { COMMIT_PANEL_SECTION_GUIDE_LEFT } from "../../shared/components/FileTreeRows";
import { VirtualFileTreeRows } from "../../shared/components/VirtualFileTreeRows";
import { useFileTree, collectAllDirPaths } from "../hooks/useFileTree";
import { useFileDrag } from "../hooks/useFileDrag";
import { useVisibleFileStats } from "../hooks/useVisibleFileStats";
import type { ThemeFolderIconMap, ThemeTreeIcon, WorkingFile } from "../../../../types";
import { t } from "../../shared/i18n";
import type { TreeEntry } from "../types";

interface Props {
    repositoryRoot?: string;
    files: WorkingFile[];
    groupByDir: boolean;
    showIgnoredFiles: boolean;
    folderIcon?: ThemeTreeIcon;
    folderExpandedIcon?: ThemeTreeIcon;
    folderIconsByName?: ThemeFolderIconMap;
    checkedPaths: Set<string>;
    partialPaths?: ReadonlySet<string>;
    selectionDisabled?: boolean;
    onToggleFile: (path: string) => void;
    onToggleFolder: (files: WorkingFile[]) => void;
    onToggleSection: (files: WorkingFile[]) => void;
    isAllChecked: (files: WorkingFile[]) => boolean;
    isSomeChecked: (files: WorkingFile[]) => boolean;
    onFileClick: (path: string) => void;
    onTrackUnversionedFiles?: (paths: string[]) => void;
    onShelfFileDragStart?: (
        event: React.DragEvent<HTMLElement>,
        file: WorkingFile,
        checkedPaths: ReadonlySet<string>,
    ) => void;
    expandAllSignal: number;
    collapseAllSignal: number;
    /** Virtualizes even a small tree, for a panel whose trees together are large. */
    virtualize?: boolean;
    /** Drops the "Changes" header when a parent row (a changelist) already names these files. */
    hideChangesHeader?: boolean;
}

interface FileTreeExpansionState {
    changesOpen: boolean;
    unversionedOpen: boolean;
    ignoredOpen: boolean;
    expandedDirs: Set<string>;
}

interface FileBuckets {
    tracked: WorkingFile[];
    unversioned: WorkingFile[];
    ignored: WorkingFile[];
}

interface TreeRenderOptions {
    groupByDir: boolean;
    folderIcon?: ThemeTreeIcon;
    folderExpandedIcon?: ThemeTreeIcon;
    folderIconsByName?: ThemeFolderIconMap;
}

const COMMIT_PANEL_INDENT_METRICS = Object.freeze({
    indentStep: 18,
    indentBase: 20,
    guideBase: 28,
    sectionGuideLeft: COMMIT_PANEL_SECTION_GUIDE_LEFT,
});

interface FileSectionProps {
    repositoryRoot?: string;
    label: string;
    count: number;
    stats?: { additions: number; deletions: number };
    files: WorkingFile[];
    entries: TreeEntry[];
    isOpen: boolean;
    isDragOver?: boolean;
    treeOptions: TreeRenderOptions;
    expandedDirs: Set<string>;
    checkedPaths: Set<string>;
    partialPaths?: ReadonlySet<string>;
    dragSelectedPaths: Set<string>;
    getUnversionedFilePaths: (file: WorkingFile) => string[];
    onToggleOpen: () => void;
    onToggleCheck: () => void;
    onToggleFile: (path: string) => void;
    onToggleFolder: (files: WorkingFile[]) => void;
    getAllChecked: (files: WorkingFile[]) => boolean;
    getSomeChecked: (files: WorkingFile[]) => boolean;
    onToggleDir: (dirPath: string) => void;
    onFileClick: (event: React.MouseEvent<HTMLElement>, file: WorkingFile) => void;
    onFileDragStart?: (event: React.DragEvent<HTMLElement>, file: WorkingFile) => void;
    onShelfFileDragStart?: (event: React.DragEvent<HTMLElement>, file: WorkingFile) => void;
    onFileDragEnd?: () => void;
    checkboxVisibility?: "visible" | "hidden";
    virtualize?: boolean;
    hideHeader?: boolean;
}

function splitVisibleFiles(files: WorkingFile[], showIgnoredFiles: boolean): FileBuckets {
    const tracked: WorkingFile[] = [];
    const unversioned: WorkingFile[] = [];
    const ignored: WorkingFile[] = [];

    for (const file of files) {
        if (file.status === "?") {
            unversioned.push(file);
        } else if (file.status === "!") {
            if (showIgnoredFiles) ignored.push(file);
        } else {
            tracked.push(file);
        }
    }

    return { tracked, unversioned, ignored };
}

function countUniquePaths(files: WorkingFile[]): number {
    const paths = new Set<string>();
    for (const file of files) paths.add(file.path);
    return paths.size;
}

/**
 * Paths a bucket lists twice. A file whose index copy and working-tree copy both
 * changed arrives from `getStatus()` as two entries sharing one path:
 * `git status --porcelain` emits `MM name`, pinned by
 * tests/unit/git/gitops/status.test.ts:321.
 * Those rows are otherwise identical on screen: same name, same `M` badge, same
 * tooltip, same checkbox, same diff on click. Each has to say which side of the
 * index it belongs to.
 *
 * A path listed once stays out of this set. Every `WorkingFile` carries `staged`, so
 * marking every row is the easy over-fix, and "Unstaged" on every ordinary row is
 * noise rather than information. Only the list knows a path is duplicated.
 */
function splitStagedPaths(files: WorkingFile[]): Set<string> {
    const seen = new Set<string>();
    const split = new Set<string>();
    for (const file of files) {
        if (seen.has(file.path)) split.add(file.path);
        else seen.add(file.path);
    }
    return split;
}

function sumStats(
    files: WorkingFile[],
    includeDeletions: boolean,
): { additions: number; deletions: number } | undefined {
    if (files.some((file) => file.statsState === "pending" || file.statsState === "unavailable"))
        return undefined;
    let additions = 0;
    let deletions = 0;
    for (const file of files) {
        additions += file.additions;
        if (includeDeletions) deletions += file.deletions;
    }
    return { additions, deletions };
}

/** The line total a "Changes" header shows for these files; undefined while any count loads. */
export function changesStats(files: WorkingFile[]) {
    return sumStats(splitVisibleFiles(files, false).tracked, true);
}

/** Renders one file-status bucket with native context metadata for its visible rows. */
function FileSection({
    repositoryRoot,
    label,
    count,
    stats,
    files,
    entries,
    isOpen,
    isDragOver,
    treeOptions,
    expandedDirs,
    checkedPaths,
    partialPaths,
    dragSelectedPaths,
    getUnversionedFilePaths,
    onToggleOpen,
    onToggleCheck,
    onToggleFile,
    onToggleFolder,
    getAllChecked,
    getSomeChecked,
    onToggleDir,
    onFileClick,
    onFileDragStart,
    onShelfFileDragStart,
    onFileDragEnd,
    checkboxVisibility = "visible",
    virtualize,
    hideHeader = false,
}: FileSectionProps): React.ReactElement {
    const requestStats = useVisibleFileStats(repositoryRoot);
    const isDirectoryExpanded = useCallback(
        (path: string) => expandedDirs.has(path),
        [expandedDirs],
    );
    const fileRowKey = useCallback(
        (file: WorkingFile) => `${file.path}:${file.staged ? "staged" : "unstaged"}`,
        [],
    );
    const splitPaths = useMemo(() => splitStagedPaths(files), [files]);
    const fileWiring = useCallback(
        (file: WorkingFile, depth: number) => {
            const isRootRow = depth === 0;
            const filePaths = getUnversionedFilePaths(file);
            return {
                isSelected: false,
                onSelect: () => undefined,
                onVisible: file.statsState === "pending" ? () => requestStats(file) : undefined,
                onSelectWithEvent: (event: React.MouseEvent<HTMLElement>) =>
                    onFileClick(event, file),
                vscodeContext: JSON.stringify({
                    webviewSection: "file",
                    filePath: file.path,
                    ...(repositoryRoot ? { repositoryRoot } : {}),
                    ...(repositoryRoot && filePaths.length > 0 ? { filePaths } : {}),
                    webviewUnversionedFile: Boolean(repositoryRoot) && file.status === "?",
                    webviewIgnoredFile: file.status === "!",
                    preventDefaultContextMenuItems: true,
                }),
                draggable:
                    file.status === "?" ||
                    (isRootRow && file.status !== "!" && Boolean(onShelfFileDragStart)),
                onFileDragStart: (event: React.DragEvent<HTMLElement>) => {
                    onFileDragStart?.(event, file);
                    if (isRootRow) onShelfFileDragStart?.(event, file);
                },
                onFileDragEnd,
                isDragSelected: file.status === "?" && dragSelectedPaths.has(file.path),
                isChecked: checkedPaths.has(file.path),
                isIndeterminate:
                    checkedPaths.has(file.path) && partialPaths?.has(file.path) === true,
                onToggleCheck: onToggleFile,
                checkboxVisibility,
                // Spends the `staged` flag that already reaches this closure and is
                // otherwise used only to build a distinct React key.
                stagedState: splitPaths.has(file.path)
                    ? file.staged
                        ? ("staged" as const)
                        : ("unstaged" as const)
                    : undefined,
            };
        },
        [
            checkboxVisibility,
            checkedPaths,
            partialPaths,
            dragSelectedPaths,
            getUnversionedFilePaths,
            onFileClick,
            onFileDragEnd,
            onFileDragStart,
            onShelfFileDragStart,
            onToggleFile,
            requestStats,
            repositoryRoot,
            // Required, but no mutation can currently observe it: every `files` change
            // already invalidates this callback through `dragSelectedPaths`, which
            // `useFileDrag` derives from `unversioned`. Dropping it therefore stays
            // green today and turns into a stale marker the moment that incidental
            // chain changes, so it stays.
            splitPaths,
        ],
    );
    const folderWiring = useCallback(
        (folder: { descendantFiles?: WorkingFile[] }) => {
            const descendantFiles = folder.descendantFiles ?? [];
            return {
                isAllChecked: getAllChecked(descendantFiles),
                isSomeChecked: getSomeChecked(descendantFiles),
                onToggleFolderCheck: () => onToggleFolder(descendantFiles),
                checkboxVisibility,
            };
        },
        [checkboxVisibility, getAllChecked, getSomeChecked, onToggleFolder],
    );
    const fileWiringsByFile = useMemo(() => {
        const wirings = new Map<WorkingFile, ReturnType<typeof fileWiring>>();
        if (files.length > 200) return wirings;
        const collect = (treeEntries: TreeEntry[], depth: number): void => {
            for (const entry of treeEntries) {
                if (entry.type === "file") wirings.set(entry.file, fileWiring(entry.file, depth));
                else collect(entry.children, depth + 1);
            }
        };
        collect(entries, 0);
        return wirings;
    }, [entries, fileWiring, files.length]);
    const folderWiringsByPath = useMemo(() => {
        const wirings = new Map<string, ReturnType<typeof folderWiring>>();
        if (files.length > 200) return wirings;
        const collect = (treeEntries: TreeEntry[]): void => {
            for (const entry of treeEntries) {
                if (entry.type === "folder") {
                    wirings.set(entry.path, folderWiring(entry));
                    collect(entry.children);
                }
            }
        };
        collect(entries);
        return wirings;
    }, [entries, files.length, folderWiring]);
    const cachedFileWiring = useCallback(
        (file: WorkingFile, depth: number) =>
            fileWiringsByFile.get(file) ?? fileWiring(file, depth),
        [fileWiring, fileWiringsByFile],
    );
    const cachedFolderWiring = useCallback(
        (folder: { path: string; descendantFiles?: WorkingFile[] }) =>
            folderWiringsByPath.get(folder.path) ?? folderWiring(folder),
        [folderWiring, folderWiringsByPath],
    );
    return (
        <>
            {hideHeader ? null : (
                <SectionHeader
                    label={label}
                    count={count}
                    stats={stats}
                    isOpen={isOpen}
                    onToggleOpen={onToggleOpen}
                    checkbox={{
                        isAllChecked: getAllChecked(files),
                        isSomeChecked: getSomeChecked(files),
                        onToggle: onToggleCheck,
                        visibility: checkboxVisibility,
                    }}
                    drag={{ isOver: isDragOver }}
                />
            )}
            {isOpen && (
                <VirtualFileTreeRows
                    entries={entries}
                    depth={0}
                    folderIcon={treeOptions.folderIcon}
                    folderExpandedIcon={treeOptions.folderExpandedIcon}
                    folderIconsByName={treeOptions.folderIconsByName}
                    isDirectoryExpanded={isDirectoryExpanded}
                    onToggleDirectory={onToggleDir}
                    showParentPath={!treeOptions.groupByDir}
                    indentMetrics={COMMIT_PANEL_INDENT_METRICS}
                    rowVariant="commit-panel"
                    fileWiring={cachedFileWiring}
                    fileRowKey={fileRowKey}
                    folderWiring={cachedFolderWiring}
                    virtualize={virtualize}
                />
            )}
        </>
    );
}

/**
 * Renders tracked, unversioned, and optionally ignored working-tree files with directory grouping.
 *
 * The tree owns only UI expansion state. Selection and diff requests are routed
 * through callbacks so the parent can keep checked paths stable across refreshes
 * and send host messages for file opens.
 */
export function FileTree({
    repositoryRoot,
    files,
    groupByDir,
    showIgnoredFiles,
    folderIcon,
    folderExpandedIcon,
    folderIconsByName,
    checkedPaths,
    partialPaths,
    selectionDisabled = false,
    onToggleFile,
    onToggleFolder,
    onToggleSection,
    isAllChecked,
    isSomeChecked,
    onFileClick,
    onTrackUnversionedFiles,
    onShelfFileDragStart,
    expandAllSignal,
    collapseAllSignal,
    virtualize,
    hideChangesHeader = false,
}: Props): React.ReactElement {
    const [expansion, setExpansion] = useState<FileTreeExpansionState>(() => ({
        changesOpen: true,
        unversionedOpen: true,
        ignoredOpen: true,
        expandedDirs: new Set(),
    }));
    // react-doctor-disable-next-line react-doctor/no-event-handler
    const { changesOpen, unversionedOpen, ignoredOpen, expandedDirs } = expansion;
    const lastExpandSignal = useRef(0);
    const lastCollapseSignal = useRef(0);
    // Small local set tracks first-seen directories without altering effect dependencies.
    // react-doctor-disable-next-line react-doctor/rerender-lazy-ref-init
    const seenDirsRef = useRef<Set<string>>(new Set());

    const { tracked, unversioned, ignored } = useMemo(
        // react-doctor-disable-next-line react-doctor/no-event-handler
        () => splitVisibleFiles(files, showIgnoredFiles),
        [files, showIgnoredFiles],
    );
    const trackedUniqueCount = useMemo(() => countUniquePaths(tracked), [tracked]);
    const unversionedUniqueCount = useMemo(() => countUniquePaths(unversioned), [unversioned]);
    const ignoredUniqueCount = useMemo(() => countUniquePaths(ignored), [ignored]);
    const trackedStats = useMemo(() => sumStats(tracked, true), [tracked]);
    const unversionedStats = useMemo(() => sumStats(unversioned, false), [unversioned]);

    // react-doctor-disable-next-line react-doctor/no-event-handler
    const trackedTree = useFileTree(tracked, groupByDir);
    const unversionedTree = useFileTree(unversioned, groupByDir);
    const ignoredTree = useFileTree(ignored, groupByDir);
    const allDirPaths = useMemo(
        () => [
            ...collectAllDirPaths(trackedTree),
            ...collectAllDirPaths(unversionedTree),
            ...collectAllDirPaths(ignoredTree),
        ],
        [ignoredTree, trackedTree, unversionedTree],
    );
    const treeOptions = useMemo(
        () => ({ groupByDir, folderIcon, folderExpandedIcon, folderIconsByName }),
        [folderExpandedIcon, folderIcon, folderIconsByName, groupByDir],
    );
    const {
        visibleDragSelectedUnversionedPaths,
        getUnversionedFilePaths,
        isDragOverChanges,
        handleTreeFileClick,
        handleFileDragStart,
        handleFileDragEnd,
        handleChangesDragEnter,
        handleChangesDragOver,
        handleChangesDragLeave,
        handleChangesDrop,
    } = useFileDrag({ repositoryRoot, unversioned, onFileClick, onTrackUnversionedFiles });

    const toggleDir = useCallback((dirPath: string) => {
        setExpansion((prev) => {
            const next = new Set(prev.expandedDirs);
            if (next.has(dirPath)) next.delete(dirPath);
            else next.add(dirPath);
            return { ...prev, expandedDirs: next };
        });
    }, []);

    useEffect(() => {
        const newAutoExpandedDirs =
            changesOpen || unversionedOpen || ignoredOpen
                ? allDirPaths.filter((dirPath) => !seenDirsRef.current.has(dirPath))
                : [];
        // react-doctor-disable-next-line react-doctor/no-event-handler
        const expandSignalChanged = expandAllSignal !== lastExpandSignal.current;
        // react-doctor-disable-next-line react-doctor/no-event-handler
        const collapseSignalChanged = collapseAllSignal !== lastCollapseSignal.current;
        // react-doctor-disable-next-line react-doctor/no-event-handler
        const shouldExpandAll = expandAllSignal !== 0 && expandSignalChanged;
        // react-doctor-disable-next-line react-doctor/no-event-handler
        const shouldCollapseAll = collapseAllSignal !== 0 && collapseSignalChanged;
        if (newAutoExpandedDirs.length === 0 && !shouldExpandAll && !shouldCollapseAll) return;

        for (const dirPath of newAutoExpandedDirs) {
            seenDirsRef.current.add(dirPath);
        }
        if (shouldExpandAll) {
            lastExpandSignal.current = expandAllSignal;
            for (const dirPath of allDirPaths) {
                seenDirsRef.current.add(dirPath);
            }
        }
        if (shouldCollapseAll) {
            lastCollapseSignal.current = collapseAllSignal;
        }

        // Expansion signals come from parent toolbar events and must reconcile after render commit.
        // react-doctor-disable-next-line react-doctor/no-derived-state, react-doctor/no-adjust-state-on-prop-change -- Parent toolbar signals intentionally reconcile committed expansion state after render.
        setExpansion((prev) => {
            let nextExpansion = prev;
            if (newAutoExpandedDirs.length > 0) {
                const nextExpandedDirs = new Set(nextExpansion.expandedDirs);
                for (const dirPath of newAutoExpandedDirs) {
                    nextExpandedDirs.add(dirPath);
                }
                nextExpansion = { ...nextExpansion, expandedDirs: nextExpandedDirs };
            }
            if (shouldExpandAll) {
                nextExpansion = {
                    ...nextExpansion,
                    changesOpen: true,
                    unversionedOpen: true,
                    ignoredOpen: true,
                    expandedDirs: new Set(allDirPaths),
                };
            }
            if (shouldCollapseAll) {
                nextExpansion = {
                    ...nextExpansion,
                    changesOpen: false,
                    unversionedOpen: false,
                    ignoredOpen: false,
                    expandedDirs: new Set(),
                };
            }
            return nextExpansion;
        });
    }, [
        allDirPaths,
        changesOpen,
        collapseAllSignal,
        expandAllSignal,
        ignoredOpen,
        unversionedOpen,
    ]);

    if (tracked.length + unversioned.length + ignored.length === 0) {
        return (
            <Box
                color="var(--intelligit-pycharm-muted)"
                fontSize="12px"
                p="8px 12px"
                textAlign="center"
            >
                <Box color="var(--intelligit-pycharm-foreground)" fontSize="13px" fontWeight={500}>
                    {t("commitPanel.noChanges")}
                </Box>
                <Box mt="2px">{t("commitPanel.noChanges.hint")}</Box>
            </Box>
        );
    }

    return (
        <>
            {(tracked.length > 0 || unversioned.length > 0) && (
                <Box
                    onDragEnter={handleChangesDragEnter}
                    onDragOver={handleChangesDragOver}
                    onDragLeave={handleChangesDragLeave}
                    onDrop={handleChangesDrop}
                >
                    <FileSection
                        repositoryRoot={repositoryRoot}
                        checkboxVisibility={selectionDisabled ? "hidden" : "visible"}
                        label={t("commitPanel.changes")}
                        count={trackedUniqueCount}
                        stats={trackedStats}
                        files={tracked}
                        entries={trackedTree}
                        // With no header there is nothing to reopen a collapsed section from.
                        isOpen={hideChangesHeader || changesOpen}
                        hideHeader={hideChangesHeader}
                        onToggleOpen={() =>
                            setExpansion((prev) => ({ ...prev, changesOpen: !prev.changesOpen }))
                        }
                        onToggleCheck={() => onToggleSection(tracked)}
                        isDragOver={isDragOverChanges}
                        treeOptions={treeOptions}
                        expandedDirs={expandedDirs}
                        checkedPaths={checkedPaths}
                        partialPaths={partialPaths}
                        dragSelectedPaths={visibleDragSelectedUnversionedPaths}
                        getUnversionedFilePaths={getUnversionedFilePaths}
                        onToggleFile={onToggleFile}
                        onToggleFolder={onToggleFolder}
                        getAllChecked={isAllChecked}
                        getSomeChecked={isSomeChecked}
                        onToggleDir={toggleDir}
                        onFileClick={handleTreeFileClick}
                        onFileDragStart={handleFileDragStart}
                        onShelfFileDragStart={(event, file) =>
                            onShelfFileDragStart?.(event, file, checkedPaths)
                        }
                        onFileDragEnd={handleFileDragEnd}
                        virtualize={virtualize}
                    />
                </Box>
            )}
            {unversioned.length > 0 && (
                <FileSection
                    repositoryRoot={repositoryRoot}
                    checkboxVisibility={selectionDisabled ? "hidden" : "visible"}
                    label={t("commitPanel.unversionedFiles")}
                    count={unversionedUniqueCount}
                    stats={unversionedStats}
                    files={unversioned}
                    entries={unversionedTree}
                    isOpen={unversionedOpen}
                    onToggleOpen={() =>
                        setExpansion((prev) => ({
                            ...prev,
                            unversionedOpen: !prev.unversionedOpen,
                        }))
                    }
                    onToggleCheck={() => onToggleSection(unversioned)}
                    treeOptions={treeOptions}
                    expandedDirs={expandedDirs}
                    checkedPaths={checkedPaths}
                    partialPaths={partialPaths}
                    dragSelectedPaths={visibleDragSelectedUnversionedPaths}
                    getUnversionedFilePaths={getUnversionedFilePaths}
                    onToggleFile={onToggleFile}
                    onToggleFolder={onToggleFolder}
                    getAllChecked={isAllChecked}
                    getSomeChecked={isSomeChecked}
                    onToggleDir={toggleDir}
                    onFileClick={handleTreeFileClick}
                    onFileDragStart={handleFileDragStart}
                    onShelfFileDragStart={(event, file) =>
                        onShelfFileDragStart?.(event, file, checkedPaths)
                    }
                    onFileDragEnd={handleFileDragEnd}
                    virtualize={virtualize}
                />
            )}
            {ignored.length > 0 && (
                <FileSection
                    repositoryRoot={repositoryRoot}
                    label={t("commitPanel.ignoredFiles")}
                    count={ignoredUniqueCount}
                    files={ignored}
                    entries={ignoredTree}
                    isOpen={ignoredOpen}
                    onToggleOpen={() =>
                        setExpansion((prev) => ({
                            ...prev,
                            ignoredOpen: !prev.ignoredOpen,
                        }))
                    }
                    onToggleCheck={() => onToggleSection(ignored)}
                    treeOptions={treeOptions}
                    expandedDirs={expandedDirs}
                    checkedPaths={checkedPaths}
                    partialPaths={partialPaths}
                    dragSelectedPaths={visibleDragSelectedUnversionedPaths}
                    getUnversionedFilePaths={getUnversionedFilePaths}
                    onToggleFile={onToggleFile}
                    onToggleFolder={onToggleFolder}
                    getAllChecked={isAllChecked}
                    getSomeChecked={isSomeChecked}
                    onToggleDir={toggleDir}
                    onFileClick={handleTreeFileClick}
                    onFileDragStart={handleFileDragStart}
                    onShelfFileDragStart={(event, file) =>
                        onShelfFileDragStart?.(event, file, checkedPaths)
                    }
                    onFileDragEnd={handleFileDragEnd}
                    checkboxVisibility="hidden"
                    virtualize={virtualize}
                />
            )}
        </>
    );
}
