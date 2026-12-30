// The commit panel's optional Ignored Files group: collapsed by default, read only while open.

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box } from "@chakra-ui/react";
import { SectionHeader } from "../../shared/components/SectionHeader";
import { COMMIT_PANEL_SECTION_GUIDE_LEFT } from "../../shared/components/FileTreeRows";
import { VirtualFileTreeRows } from "../../shared/components/VirtualFileTreeRows";
import { resolveFolderIcon } from "../../shared/utils/folderIcons";
import { getVsCodeApi } from "../../shared/vscodeApi";
import { t } from "../../shared/i18n";
import { useFileTree } from "../hooks/useFileTree";
import { useIgnoredFiles } from "../hooks/useIgnoredFiles";
import type { ThemeFolderIconMap, ThemeTreeIcon, WorkingFile } from "../../../../types";
import type { IgnoredFilesOutbound } from "../../../protocol/ignoredFiles";

interface Props {
    /** The Ignored Files view option; when off the group and its state are gone. */
    shown: boolean;
    repositoryRoot?: string;
    /** The panel's working-tree files; an open group reads again when their status changes. */
    files: readonly WorkingFile[];
    groupByDir: boolean;
    folderIcon?: ThemeTreeIcon;
    folderExpandedIcon?: ThemeTreeIcon;
    folderIconsByName?: ThemeFolderIconMap;
    refreshSignal: number;
    /** Changes on each repository selection, even of the same one, so an open group lists again. */
    repositorySelection?: number;
    collapseAllSignal: number;
}

const INDENT_METRICS = Object.freeze({
    indentStep: 18,
    indentBase: 20,
    guideBase: 28,
    sectionGuideLeft: COMMIT_PANEL_SECTION_GUIDE_LEFT,
});

const HIDDEN_HEADER_CHECKBOX = {
    isAllChecked: false,
    isSomeChecked: false,
    onToggle: () => undefined,
    visibility: "hidden" as const,
};

const HIDDEN_FOLDER_CHECKBOX = {
    isAllChecked: false,
    isSomeChecked: false,
    onToggleFolderCheck: () => undefined,
    checkboxVisibility: "hidden" as const,
};

/** Paths and statuses only: line-count updates must not make an open group read again. */
function statusSignature(files: readonly WorkingFile[]): string {
    return files.map((file) => `${file.status}${file.staged ? "+" : ""}${file.path}`).join("\0");
}

function StatusRow({
    children,
    role,
}: {
    children: React.ReactNode;
    role?: "status" | "alert";
}): React.ReactElement {
    return (
        <Box
            role={role}
            px="38px"
            py="3px"
            fontSize="12px"
            color="var(--intelligit-pycharm-muted)"
            data-testid="ignored-files-status"
        >
            {children}
        </Box>
    );
}

/**
 * Lists what Git ignores, like JetBrains' optional Ignored Files node.
 *
 * A folder Git ignores as a whole is one row. Rows only open or reveal, so nothing here can be
 * checked, committed or shelved. The host is asked only while the group is expanded.
 */
export function IgnoredFilesSection({ shown, ...props }: Props): React.ReactElement | null {
    return shown ? <IgnoredFilesGroup {...props} /> : null;
}

function IgnoredFilesGroup({
    repositoryRoot,
    files,
    groupByDir,
    folderIcon,
    folderExpandedIcon,
    folderIconsByName,
    refreshSignal,
    repositorySelection = 0,
    collapseAllSignal,
}: Omit<Props, "shown">): React.ReactElement {
    const [open, setOpen] = useState(false);
    // Each opening is a new request, so a retry shows progress instead of the last answer.
    const [openings, setOpenings] = useState(0);
    const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(new Set());
    const lastCollapseSignal = useRef(collapseAllSignal);
    useEffect(() => {
        if (collapseAllSignal === lastCollapseSignal.current) return;
        lastCollapseSignal.current = collapseAllSignal;
        // Collapse All is a toolbar event; expand-all deliberately leaves this group closed so a
        // generic action never starts the ignored walk.
        // react-doctor-disable-next-line react-doctor/no-derived-state, react-doctor/no-adjust-state-on-prop-change -- A parent toolbar signal closes the group after render.
        setOpen(false);
    }, [collapseAllSignal]);
    const signature = useMemo(() => (open ? statusSignature(files) : ""), [files, open]);
    const listing = useIgnoredFiles(
        repositoryRoot,
        open,
        `${refreshSignal}\0${repositorySelection}\0${openings}\0${signature}`,
    );
    const directories = useMemo(() => {
        const paths = new Set<string>();
        for (const entry of listing.files ?? []) if (entry.directory) paths.add(entry.path);
        return paths;
    }, [listing.files]);
    const rows = useMemo<WorkingFile[]>(
        () =>
            (listing.files ?? []).map((entry) => ({
                path: entry.path,
                status: "!",
                staged: false,
                additions: 0,
                deletions: 0,
                icon: entry.directory
                    ? resolveFolderIcon(
                          entry.path,
                          false,
                          folderIconsByName,
                          folderIcon,
                          folderExpandedIcon,
                      )
                    : entry.icon,
            })),
        [folderExpandedIcon, folderIcon, folderIconsByName, listing.files],
    );
    const entries = useFileTree(rows, groupByDir);
    const isDirectoryExpanded = useCallback(
        (dirPath: string) => !collapsedDirs.has(dirPath),
        [collapsedDirs],
    );
    const toggleDirectory = useCallback((dirPath: string) => {
        setCollapsedDirs((previous) => {
            const next = new Set(previous);
            if (next.has(dirPath)) next.delete(dirPath);
            else next.add(dirPath);
            return next;
        });
    }, []);
    const rowContext = useCallback(
        (filePath: string, directory: boolean) =>
            JSON.stringify({
                webviewSection: "ignoredFile",
                filePath,
                ...(repositoryRoot ? { repositoryRoot } : {}),
                webviewIgnoredDirectory: directory,
                preventDefaultContextMenuItems: true,
            }),
        [repositoryRoot],
    );
    const fileWiring = useCallback(
        (file: WorkingFile) => {
            const directory = directories.has(file.path);
            const open = () => {
                if (directory) return;
                getVsCodeApi<IgnoredFilesOutbound>().postMessage({
                    type: "openIgnoredFile",
                    path: file.path,
                    ...(repositoryRoot ? { repositoryRoot } : {}),
                });
            };
            return {
                isSelected: false,
                onSelect: () => undefined,
                onSelectWithEvent: open,
                // Enter on a focused row, as a click.
                onActivate: open,
                vscodeContext: rowContext(file.path, directory),
                dataAttributes: { "ignored-path": file.path },
                checkboxVisibility: "hidden" as const,
                isFolder: directory,
            };
        },
        [directories, repositoryRoot, rowContext],
    );
    const folderWiring = useCallback(
        (folder: { path: string }) => ({
            ...HIDDEN_FOLDER_CHECKBOX,
            vscodeContext: rowContext(folder.path, true),
        }),
        [rowContext],
    );
    return (
        <Box data-testid="ignored-files-section">
            <SectionHeader
                label={t("commitPanel.ignoredFiles")}
                count={listing.files?.length}
                isOpen={open}
                onToggleOpen={() => {
                    if (!open) setOpenings((count) => count + 1);
                    setOpen(!open);
                }}
                checkbox={HIDDEN_HEADER_CHECKBOX}
            />
            {open ? (
                <>
                    {listing.error ? (
                        <StatusRow role="alert">
                            {t("commitPanel.ignoredFiles.error", { message: listing.error })}
                        </StatusRow>
                    ) : listing.loading && !listing.files ? (
                        <StatusRow role="status">{t("commitPanel.ignoredFiles.loading")}</StatusRow>
                    ) : rows.length === 0 && !listing.truncated ? (
                        <StatusRow role="status">{t("commitPanel.ignoredFiles.empty")}</StatusRow>
                    ) : (
                        <VirtualFileTreeRows
                            // The windowed rows carry the tree's Tab stop, arrow keys and Enter.
                            virtualize
                            entries={entries}
                            depth={0}
                            folderIcon={folderIcon}
                            folderExpandedIcon={folderExpandedIcon}
                            folderIconsByName={folderIconsByName}
                            isDirectoryExpanded={isDirectoryExpanded}
                            onToggleDirectory={toggleDirectory}
                            showParentPath={!groupByDir}
                            indentMetrics={INDENT_METRICS}
                            rowVariant="commit-panel"
                            fileWiring={fileWiring}
                            folderWiring={folderWiring}
                            testId="ignored-files-tree"
                        />
                    )}
                    {listing.truncated && !listing.error ? (
                        <StatusRow role="status">
                            {t("commitPanel.ignoredFiles.truncated", { count: rows.length })}
                        </StatusRow>
                    ) : null}
                </>
            ) : null}
        </Box>
    );
}
