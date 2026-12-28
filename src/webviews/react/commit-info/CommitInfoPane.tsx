import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { SYSTEM_FONT_STACK } from "../../../utils/constants";
import { Box, Flex } from "@chakra-ui/react";
import { VscListTree } from "react-icons/vsc";
import type { CommitDetail, CommitFile, ThemeFolderIconMap, ThemeTreeIcon } from "../../../types";
import { formatDateTime } from "../shared/date";
import { useDragResize } from "../commit-panel/hooks/useDragResize";
import { RefTypeIcon } from "../shared/components/RefTypeIcon";
import { FileTreeRows } from "../shared/components/FileTreeRows";
import { SectionHeader } from "../shared/components/SectionHeader";
import { ToolbarIconButton } from "../shared/components/ToolbarIconButton";
import { splitCommitRefs } from "../shared/utils/refs";
import { JETBRAINS_UI, TOOLBAR_ICON_ACCENTS } from "../shared/tokens";
import { t } from "../shared/i18n";
import { getVsCodeApi } from "../shared/vscodeApi";
import {
    buildFileTree,
    collectDirPaths,
    type TreeEntry as GenericTreeEntry,
} from "../shared/fileTree";
import { ChecksTab, type ChecksLoadedCommit } from "./checks/ChecksTab";
import type { OpenCommitFileDiffMessage } from "../../protocol/commitChanges";
import {
    ChangesScopeBar,
    changesListId,
    ComparedCommitsBody,
    commitsScope,
    fileDiffRequest,
    shownParentNumber,
} from "./ChangesScope";
import { useCommitFileStats } from "./useCommitFileStats";
import {
    isChecksTabEnabled,
    OPEN_CHECKS_TAB_EVENT,
    persistCommitInfoTab,
    readCommitInfoTab,
    type CommitInfoTab,
} from "./checks/checksTabState";

type TreeEntry = GenericTreeEntry<CommitFile>;

interface CommitInfoViewState {
    commitInfoGroupByDir?: boolean;
}

/** The saved Group by Directory choice; the folder tree when nothing is saved or the state cannot be read. */
function readGroupByDir(): boolean {
    try {
        return (
            getVsCodeApi<unknown, CommitInfoViewState>().getState()?.commitInfoGroupByDir ?? true
        );
    } catch {
        return true;
    }
}

/** Saves the choice into the panel's shared webview state, keeping what other views of the panel saved there. */
function persistGroupByDir(groupByDir: boolean): void {
    try {
        const api = getVsCodeApi<unknown, CommitInfoViewState>();
        api.setState({ ...api.getState(), commitInfoGroupByDir: groupByDir });
    } catch {
        // Ignore persistence errors and keep the toggle working for this session.
    }
}

interface FileStats {
    additions: number;
    deletions: number;
}

interface CommitScopedExpandedDirs {
    commitHash: string | null;
    dirs: Set<string>;
}

interface CommitScopedSelection {
    commitHash: string | null;
    path: string | null;
}

interface CommitInfoPaneProps {
    repositoryRoot?: string;
    detail: CommitDetail | null;
    loading?: boolean;
    /**
     * Whether a commit is selected on the same screen, independent of whether its detail has
     * arrived. Surfaces that show a graph beside this pane auto-select their newest commit and
     * then wait on the host for the detail; without this the pane cannot tell that window apart
     * from a genuinely empty selection and denies a row it is drawing as current. Left optional
     * and defaulting to false for the standalone commit-info view, which has no graph to disagree
     * with and mirrors the host's selection through `loading` alone.
     */
    hasSelection?: boolean;
    folderIcon?: ThemeTreeIcon;
    folderExpandedIcon?: ThemeTreeIcon;
    folderIconsByName?: ThemeFolderIconMap;
    /** Opens a row's diff between the two sides the list compares. */
    onOpenDiff?: (request: OpenCommitFileDiffMessage) => void;
    /** Repository the host answers CI requests for; the Files | Checks tabs show only when set. */
    ciRepoKey?: string;
    /** False when CI checks are turned off in settings; the Checks tab then says so. */
    commitChecksEnabled?: boolean;
    /** The commits the graph beside this pane loaded; absent where the host supplies them. */
    loadedCommits?: readonly ChecksLoadedCommit[];
}

const VISUALLY_HIDDEN_STYLE: React.CSSProperties = {
    position: "absolute",
    width: 1,
    height: 1,
    padding: 0,
    margin: -1,
    overflow: "hidden",
    clip: "rect(0, 0, 0, 0)",
    whiteSpace: "nowrap",
    border: 0,
};

function sumCommitFileStats(files: CommitFile[]): FileStats {
    return files.reduce<FileStats>(
        (stats, file) => ({
            additions: stats.additions + file.additions,
            deletions: stats.deletions + file.deletions,
        }),
        { additions: 0, deletions: 0 },
    );
}

function CommitRefRow({
    kind,
    name,
}: {
    kind: "branch" | "tag";
    name: string;
}): React.ReactElement {
    return (
        <Flex
            align="center"
            gap="6px"
            fontSize="11px"
            lineHeight="16px"
            color="var(--vscode-foreground)"
            title={name}
        >
            <Box as="span" display="inline-flex" flexShrink={0}>
                <RefTypeIcon kind={kind} size={12} />
            </Box>
            <Box
                as="span"
                maxW="300px"
                overflow="hidden"
                textOverflow="ellipsis"
                whiteSpace="nowrap"
            >
                {name}
            </Box>
        </Flex>
    );
}

/**
 * Displays the selected commit's changed-file tree and metadata, keeping file
 * expansion and selection scoped to the active commit hash.
 */
export function CommitInfoPane({
    repositoryRoot,
    detail,
    loading = false,
    hasSelection = false,
    folderIcon,
    folderExpandedIcon,
    folderIconsByName,
    onOpenDiff,
    ciRepoKey,
    commitChecksEnabled = true,
    loadedCommits,
}: CommitInfoPaneProps): React.ReactElement {
    const [expandedDirsState, setExpandedDirsState] = useState<CommitScopedExpandedDirs>({
        commitHash: null,
        dirs: new Set(),
    });
    const [filesCollapsed, setFilesCollapsed] = useState(false);
    const [detailCollapsed, setDetailCollapsed] = useState(false);
    const [selectedFileState, setSelectedFileState] = useState<CommitScopedSelection>({
        commitHash: null,
        path: null,
    });
    const containerRef = useRef<HTMLDivElement>(null);
    const { height: bottomHeight, onMouseDown: onResizeStart } = useDragResize(
        220,
        70,
        containerRef,
        {
            maxReservedHeight: 80,
            onResize: () => setDetailCollapsed(false),
        },
    );

    const [groupByDir, setGroupByDir] = useState(readGroupByDir);
    const [tab, setTab] = useState<CommitInfoTab>(readCommitInfoTab);
    const chooseTab = useCallback((next: CommitInfoTab) => {
        setTab(next);
        persistCommitInfoTab(next);
    }, []);
    useEffect(() => {
        const showChecks = (): void => setTab("checks");
        window.addEventListener(OPEN_CHECKS_TAB_EVENT, showChecks);
        return () => window.removeEventListener(OPEN_CHECKS_TAB_EVENT, showChecks);
    }, []);
    // Also beside a comparison: the tab shows the commit clicked last, and "Find where CI broke"
    // shows its run over the selected rows there.
    const checksAvailable = ciRepoKey !== undefined && isChecksTabEnabled();
    const showChecks = checksAvailable && tab === "checks";
    const tabsId = useId();
    const shownTab: CommitInfoTab = showChecks ? "checks" : "files";

    // Folders and the selected file belong to the list shown, which a comparison replaces.
    const detailHash = detail ? changesListId(detail) : null;
    const { files, onVisible: requestFileStats } = useCommitFileStats(detail);
    const tree = useMemo<TreeEntry[]>(() => {
        return groupByDir
            ? buildFileTree(files)
            : files.map((file) => ({ type: "file" as const, file }));
    }, [files, groupByDir]);
    const defaultExpandedDirs = useMemo(() => new Set(collectDirPaths(tree)), [tree]);
    const expandedDirs =
        expandedDirsState.commitHash === detailHash ? expandedDirsState.dirs : defaultExpandedDirs;
    const selectedFilePath =
        selectedFileState.commitHash === detailHash &&
        selectedFileState.path &&
        detail?.files.some((file) => file.path === selectedFileState.path)
            ? selectedFileState.path
            : null;
    const { branches: branchRefs, tags: tagRefs } = useMemo(
        () => splitCommitRefs(detail?.refs ?? []),
        [detail?.refs],
    );

    const toggleDir = useCallback(
        (dir: string) => {
            setExpandedDirsState((prev) => {
                const currentDirs =
                    prev.commitHash === detailHash ? prev.dirs : defaultExpandedDirs;
                const next = new Set(currentDirs);
                if (next.has(dir)) next.delete(dir);
                else next.add(dir);
                return { commitHash: detailHash, dirs: next };
            });
        },
        [defaultExpandedDirs, detailHash],
    );

    const selectFile = useCallback(
        (path: string) => {
            setSelectedFileState({ commitHash: detailHash, path });
        },
        [detailHash],
    );

    const toggleFilesCollapsed = useCallback(() => {
        setFilesCollapsed((value) => !value);
    }, []);

    const toggleDetailCollapsed = useCallback(() => {
        setDetailCollapsed((value) => !value);
    }, []);

    const toggleGroupByDir = useCallback(() => {
        setGroupByDir(!groupByDir);
        persistGroupByDir(!groupByDir);
    }, [groupByDir]);

    if (!detail) {
        // `hasSelection` counts as loading, not as an empty selection. A graph beside this pane
        // auto-selects its newest commit and only then asks the host for the detail, so between
        // those two moments a row is drawn `aria-current` while `loading` is still false --
        // and the host's own bare `clearCommitDetail` can arrive later still and clear a
        // transient flag, which is why the state is derived from the selection rather than
        // set at the moment of selecting. "No commit selected" is now reserved for the case
        // it describes.
        return loading || hasSelection ? (
            <CommitInfoLoadingPane bottomHeight={bottomHeight} />
        ) : (
            <NoCommitSelection />
        );
    }

    return (
        <Flex
            ref={containerRef}
            data-testid="commit-info-pane"
            data-pane-state="detail"
            direction="column"
            h="100%"
            overflow="hidden"
            bg={JETBRAINS_UI.color.panel}
        >
            {checksAvailable ? (
                <CommitInfoTabs idPrefix={tabsId} tab={tab} onChoose={chooseTab} />
            ) : null}
            {/* `contents` keeps the panels' rows as direct flex children of the pane. */}
            <Box
                display="contents"
                {...(checksAvailable
                    ? {
                          role: "tabpanel",
                          id: `${tabsId}-panel-${shownTab}`,
                          "aria-labelledby": `${tabsId}-tab-${shownTab}`,
                      }
                    : {})}
            >
                {showChecks ? (
                    <ChecksTab
                        repoKey={ciRepoKey}
                        hash={detail.hash}
                        parentHashes={detail.parentHashes}
                        enabled={commitChecksEnabled}
                        loadedCommits={loadedCommits}
                    />
                ) : (
                    <CommitChangedFilesPanel
                        repositoryRoot={repositoryRoot}
                        detail={detail}
                        files={files}
                        tree={tree}
                        expandedDirs={expandedDirs}
                        selectedFilePath={selectedFilePath}
                        filesCollapsed={filesCollapsed}
                        groupByDir={groupByDir}
                        folderIcon={folderIcon}
                        folderExpandedIcon={folderExpandedIcon}
                        folderIconsByName={folderIconsByName}
                        onToggleFiles={toggleFilesCollapsed}
                        onToggleGroupByDir={toggleGroupByDir}
                        onToggleDir={toggleDir}
                        onSelectFile={selectFile}
                        onOpenDiff={onOpenDiff}
                        onFileVisible={requestFileStats}
                    />
                )}
            </Box>
            <CommitResizeDivider
                visible={(showChecks || !filesCollapsed) && !detailCollapsed}
                onMouseDown={onResizeStart}
            />
            <CommitDetailsPanel
                detail={detail}
                branchRefs={branchRefs}
                tagRefs={tagRefs}
                filesCollapsed={!showChecks && filesCollapsed}
                detailCollapsed={detailCollapsed}
                bottomHeight={bottomHeight}
                onToggleDetail={toggleDetailCollapsed}
            />
        </Flex>
    );
}

const TABS: readonly { id: CommitInfoTab; labelKey: string }[] = [
    { id: "files", labelKey: "commitInfo.tab.files" },
    { id: "checks", labelKey: "commitInfo.tab.checks" },
];

function CommitInfoTabs({
    idPrefix,
    tab,
    onChoose,
}: {
    idPrefix: string;
    tab: CommitInfoTab;
    onChoose: (tab: CommitInfoTab) => void;
}): React.ReactElement {
    return (
        <Flex
            role="tablist"
            aria-label={t("commitInfo.tabs")}
            flexShrink={0}
            gap="2px"
            px="8px"
            borderBottom={`1px solid ${JETBRAINS_UI.color.divider}`}
        >
            {TABS.map(({ id, labelKey }) => (
                <Box
                    as="button"
                    key={id}
                    role="tab"
                    id={`${idPrefix}-tab-${id}`}
                    aria-selected={tab === id}
                    // Only the shown panel exists, so only the selected tab points at one.
                    aria-controls={tab === id ? `${idPrefix}-panel-${id}` : undefined}
                    onClick={() => onChoose(id)}
                    px="10px"
                    h="28px"
                    fontSize="12px"
                    fontFamily={SYSTEM_FONT_STACK}
                    bg="transparent"
                    border="none"
                    cursor="pointer"
                    color={tab === id ? JETBRAINS_UI.color.foreground : JETBRAINS_UI.color.muted}
                    borderBottom={`2px solid ${tab === id ? JETBRAINS_UI.color.focus : "transparent"}`}
                >
                    {t(labelKey)}
                </Box>
            ))}
        </Flex>
    );
}

function CommitInfoLoadingPane({ bottomHeight }: { bottomHeight: number }): React.ReactElement {
    return (
        <Flex
            data-testid="commit-info-pane"
            data-pane-state="loading"
            direction="column"
            h="100%"
            overflow="hidden"
            bg={JETBRAINS_UI.color.panel}
            color="var(--vscode-descriptionForeground)"
            fontFamily={SYSTEM_FONT_STACK}
            fontSize="13px"
        >
            <SectionHeader
                variant="commit-info"
                label={t("commitInfo.changedFiles")}
                expanded={true}
                borderBottom={true}
            />
            <LoadingSection label={`${t("common.loading")} ${t("commitInfo.changedFiles")}`} />
            <Box flex="0 0 5px" bg={JETBRAINS_UI.color.divider} />
            <Box flexShrink={0} h={`${bottomHeight}px`} overflow="hidden">
                <SectionHeader
                    variant="commit-info"
                    label={t("commitInfo.details")}
                    expanded={true}
                />
                <LoadingSection
                    label={`${t("common.loading")} ${t("commitInfo.details")}`}
                    h={`calc(100% - 28px)`}
                    flex="0 0 auto"
                />
            </Box>
        </Flex>
    );
}

function NoCommitSelection(): React.ReactElement {
    return (
        <Box
            data-testid="commit-info-pane"
            data-pane-state="empty"
            p="8px 12px"
            color="var(--vscode-descriptionForeground)"
            fontFamily={SYSTEM_FONT_STACK}
            fontSize="13px"
            h="100%"
            overflow="auto"
            display="flex"
            alignItems="flex-start"
            justifyContent="flex-start"
        >
            {t("commitInfo.noSelection")}
        </Box>
    );
}

function LoadingSection({
    label,
    flex = "1 1 auto",
    h,
}: {
    label: string;
    flex?: string;
    h?: string;
}): React.ReactElement {
    return (
        <Box
            flex={flex}
            h={h}
            minH="40px"
            // Three bars plus gaps and padding need 66px. The details pane drags down to
            // 70px, so scroll the skeleton the way the loaded body does rather than let the
            // last bar be cut off by the section's own overflow:hidden.
            overflowY="auto"
            display="flex"
            flexDirection="column"
            gap="8px"
            p="10px 12px"
            role="status"
            aria-live="polite"
        >
            <Box as="span" style={VISUALLY_HIDDEN_STYLE}>
                {label}
            </Box>
            {SKELETON_BAR_WIDTHS.map((width) => (
                <Box key={width} style={{ ...SKELETON_BAR_STYLE, width }} />
            ))}
        </Box>
    );
}

/** Three static placeholder lines where the file rows and details will land. */
const SKELETON_BAR_WIDTHS = ["72%", "48%", "60%"] as const;
const SKELETON_BAR_STYLE: React.CSSProperties = {
    height: 10,
    borderRadius: JETBRAINS_UI.size.badgeRadius,
    background: `color-mix(in srgb, ${JETBRAINS_UI.color.foreground} 10%, transparent)`,
};

function CommitChangedFilesPanel({
    repositoryRoot,
    detail,
    files,
    tree,
    expandedDirs,
    selectedFilePath,
    filesCollapsed,
    groupByDir,
    folderIcon,
    folderExpandedIcon,
    folderIconsByName,
    onToggleFiles,
    onToggleGroupByDir,
    onToggleDir,
    onSelectFile,
    onOpenDiff,
    onFileVisible,
}: {
    repositoryRoot?: string;
    detail: CommitDetail;
    /** The listed files with the line counts loaded so far. */
    files: CommitFile[];
    tree: TreeEntry[];
    expandedDirs: Set<string>;
    selectedFilePath: string | null;
    filesCollapsed: boolean;
    groupByDir: boolean;
    folderIcon?: ThemeTreeIcon;
    folderExpandedIcon?: ThemeTreeIcon;
    folderIconsByName?: ThemeFolderIconMap;
    onToggleFiles: () => void;
    onToggleGroupByDir: () => void;
    onToggleDir: (path: string) => void;
    onSelectFile: (path: string) => void;
    onOpenDiff?: (request: OpenCommitFileDiffMessage) => void;
    onFileVisible: (file: CommitFile) => void;
}): React.ReactElement {
    // Totals of a list still counting its rows would read as final; they show once all are in.
    const stats = files.every(
        (file) => file.statsState === undefined || file.statsState === "ready",
    )
        ? sumCommitFileStats(files)
        : undefined;
    // Cherry-pick, revert and compare actions act on one commit, which a comparison is not.
    const comparesCommits = commitsScope(detail) !== undefined;
    const parentNumber = shownParentNumber(detail);

    return (
        <>
            <SectionHeader
                variant="commit-info"
                label={t("commitInfo.changedFiles")}
                expanded={!filesCollapsed}
                onToggle={onToggleFiles}
                stats={stats}
                borderBottom={true}
                action={
                    <ToolbarIconButton
                        label={groupByDir ? t("common.ungroupFiles") : t("common.groupByDirectory")}
                        onClick={onToggleGroupByDir}
                        pressed={groupByDir}
                        color={TOOLBAR_ICON_ACCENTS.groupBy}
                        icon={<VscListTree size={16} />}
                    />
                }
            />
            {!filesCollapsed && <ChangesScopeBar detail={detail} />}
            {!filesCollapsed && (
                <Box flex="1 1 auto" overflowY="auto" minH="40px" py="4px">
                    <FileTreeRows
                        entries={tree}
                        depth={0}
                        showParentPath={!groupByDir}
                        folderIcon={folderIcon}
                        folderExpandedIcon={folderExpandedIcon}
                        folderIconsByName={folderIconsByName}
                        isDirectoryExpanded={(path) => expandedDirs.has(path)}
                        onToggleDirectory={onToggleDir}
                        fileWiring={(file) => ({
                            isSelected: selectedFilePath === file.path,
                            onSelect: () => onSelectFile(file.path),
                            ...(file.statsState === "pending"
                                ? { onVisible: () => onFileVisible(file) }
                                : {}),
                            onActivate: () => onOpenDiff?.(fileDiffRequest(detail, file)),
                            vscodeContext: JSON.stringify(
                                comparesCommits
                                    ? { preventDefaultContextMenuItems: true }
                                    : {
                                          webviewSection: "commitInfoFile",
                                          filePath: file.path,
                                          commitHash: detail.hash,
                                          commitShortHash: detail.shortHash,
                                          // Cherry-pick and Revert Selected Change apply the
                                          // change against the parent the list shows.
                                          ...(parentNumber === undefined ? {} : { parentNumber }),
                                          ...(repositoryRoot ? { repositoryRoot } : {}),
                                          preventDefaultContextMenuItems: true,
                                      },
                            ),
                        })}
                    />
                </Box>
            )}
        </>
    );
}

function CommitResizeDivider({
    visible,
    onMouseDown,
}: {
    visible: boolean;
    onMouseDown: React.MouseEventHandler<HTMLDivElement>;
}): React.ReactElement | null {
    if (!visible) return null;

    return (
        <Box
            flex="0 0 5px"
            cursor="row-resize"
            bg={JETBRAINS_UI.color.divider}
            position="relative"
            _hover={{ bg: JETBRAINS_UI.color.focus }}
            onMouseDown={onMouseDown}
            _after={{
                content: '""',
                position: "absolute",
                left: "50%",
                top: "50%",
                transform: "translate(-50%, -50%)",
                w: "30px",
                h: "2px",
                bg: "var(--vscode-descriptionForeground)",
                opacity: 0.4,
                borderRadius: "1px",
            }}
        />
    );
}

function CommitDetailsPanel({
    detail,
    branchRefs,
    tagRefs,
    filesCollapsed,
    detailCollapsed,
    bottomHeight,
    onToggleDetail,
}: {
    detail: CommitDetail;
    branchRefs: string[];
    tagRefs: string[];
    filesCollapsed: boolean;
    detailCollapsed: boolean;
    bottomHeight: number;
    onToggleDetail: () => void;
}): React.ReactElement {
    return (
        <Box
            flexShrink={filesCollapsed ? 1 : 0}
            flexGrow={filesCollapsed ? 1 : 0}
            minH={filesCollapsed ? 0 : undefined}
            h={filesCollapsed ? undefined : detailCollapsed ? "30px" : `${bottomHeight}px`}
            overflow="hidden"
        >
            <SectionHeader
                variant="commit-info"
                label={t("commitInfo.details")}
                expanded={!detailCollapsed}
                onToggle={onToggleDetail}
            />
            {!detailCollapsed && (
                <CommitDetailsContent detail={detail} branchRefs={branchRefs} tagRefs={tagRefs} />
            )}
        </Box>
    );
}

/** A comparison lists the commits it covers; any other detail describes the selected commit. */
function CommitDetailsContent(props: {
    detail: CommitDetail;
    branchRefs: string[];
    tagRefs: string[];
}): React.ReactElement {
    const compared = commitsScope(props.detail);
    return compared ? (
        <ComparedCommitsBody scope={compared} fileCount={props.detail.files.length} />
    ) : (
        <CommitDetailsBody {...props} />
    );
}

function CommitDetailsBody({
    detail,
    branchRefs,
    tagRefs,
}: {
    detail: CommitDetail;
    branchRefs: string[];
    tagRefs: string[];
}): React.ReactElement {
    return (
        <Box px="12px" py="6px" overflowY="auto" h={`calc(100% - 28px)`}>
            <Box fontWeight={600} whiteSpace="pre-wrap" lineHeight="1.4" mb="6px">
                {detail.message}
            </Box>
            {detail.body && (
                <Box
                    color="var(--vscode-descriptionForeground)"
                    whiteSpace="pre-wrap"
                    lineHeight="1.4"
                    mb="6px"
                >
                    {detail.body}
                </Box>
            )}
            <Box color="var(--vscode-descriptionForeground)" fontSize="12px" lineHeight="1.5">
                <span
                    style={{
                        fontFamily: "var(--vscode-editor-font-family, monospace)",
                        color: "var(--vscode-textLink-foreground)",
                    }}
                >
                    {detail.shortHash}
                </span>{" "}
                {t("commitInfo.byAuthor", { author: detail.author })}
            </Box>
            <Box color="var(--vscode-descriptionForeground)" fontSize="12px" lineHeight="1.5">
                {t("commitInfo.emailOnDate", {
                    email: detail.email,
                    date: formatDateTime(detail.date),
                })}
            </Box>
            <CommitRefsSection branchRefs={branchRefs} tagRefs={tagRefs} />
            <Box
                color="var(--vscode-descriptionForeground)"
                fontSize="12px"
                lineHeight="1.5"
                mt="4px"
            >
                {t("commitInfo.filesChanged", { count: detail.files.length })}
            </Box>
        </Box>
    );
}

function CommitRefsSection({
    branchRefs,
    tagRefs,
}: {
    branchRefs: string[];
    tagRefs: string[];
}): React.ReactElement | null {
    if (branchRefs.length === 0 && tagRefs.length === 0) return null;

    return (
        <Box mt="14px">
            {branchRefs.length > 0 && (
                <CommitRefGroup
                    kind="branch"
                    label={t("common.branches")}
                    refs={branchRefs}
                    mb={tagRefs.length > 0 ? "10px" : "0"}
                />
            )}
            {tagRefs.length > 0 && (
                <CommitRefGroup kind="tag" label={t("common.tags")} refs={tagRefs} />
            )}
        </Box>
    );
}

function CommitRefGroup({
    kind,
    label,
    refs,
    mb,
}: {
    kind: "branch" | "tag";
    label: string;
    refs: string[];
    mb?: string;
}): React.ReactElement {
    return (
        <Box mb={mb}>
            <Box
                color="var(--vscode-descriptionForeground)"
                fontSize="11px"
                mb="4px"
                opacity={0.85}
            >
                {label}
            </Box>
            <Flex direction="column" gap="3px">
                {refs.map((ref) => (
                    <CommitRefRow
                        key={kind === "tag" ? `tag:${ref}` : ref}
                        kind={kind}
                        name={ref}
                    />
                ))}
            </Flex>
        </Box>
    );
}
