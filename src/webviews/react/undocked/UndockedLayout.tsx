// Stateless layout renderer for the undocked webview shell.
// App keeps reducers, effects, callbacks, and derived booleans; this component only renders them.
// The DOM structure and data-testid attributes match the former App return tree.

import React from "react";
import { Box, ChakraProvider } from "@chakra-ui/react";
import type {
    Branch,
    Commit,
    CommitDetail,
    GitWorktree,
    ThemeFolderIconMap,
    ThemeIconFont,
    ThemeTreeIcon,
    WorkingFile,
} from "../../../types";
import type {
    BranchAction,
    BranchActionTarget,
    BranchRef,
    CommitAction,
    WorktreeAction,
} from "../../protocol/commitGraphTypes";
import type { RepositoryViewIdentity } from "../../protocol/undockedMessages";
import { BranchColumn } from "../BranchColumn";
import type { CommitCompareFilesRequest, CommitCompareView } from "../../protocol/commitCompare";
import type { CommitLogFilters } from "../../protocol/logFilters";
import { CommitList, type CompareVersionsRequest } from "../CommitList";
import type { OpenCommitFileDiffMessage } from "../../protocol/commitChanges";
import { CommitInfoPane } from "../commit-info/CommitInfoPane";
import { openChecksTab } from "../commit-info/checks/checksTabState";
import { findCiBreakHandler } from "../commit-info/checks/ciBisect";
import theme from "../commit-panel/theme";
import { t } from "../shared/i18n";
import { JETBRAINS_UI } from "../shared/tokens";
import { ThemeIconFontFaces } from "../shared/components/ThemeIconFontFaces";
import { CommitPanelPane } from "./CommitPanelPane";
import { RepositoryColumn } from "./RepositoryColumn";
import type { CommitChecksValue, CommitPanelState } from "./commitPanelState";
import type { SectionWidthKey } from "./sectionWidths";

/**
 * Props consumed by the stateless undocked layout renderer.
 *
 * Includes the graph data, commit-panel data, divider handlers, and action
 * callbacks that the former App return tree referenced.
 */
export interface UndockedLayoutProps {
    iconFonts: ThemeIconFont[];
    cpState: CommitPanelState;
    checkedPaths: Set<string>;
    commitPanelPosition: "left" | "right";
    hidden: readonly SectionWidthKey[];
    repositoryWidth?: number;
    commitPanelWidth?: number;
    branchWidth?: number;
    graphWidth?: number;
    infoWidth?: number;
    repositories: RepositoryViewIdentity[];
    selectedRepositoryRoot: string | null;
    branches: Branch[];
    worktrees: GitWorktree[];
    selectedBranch: string | null;
    commits: Commit[];
    selectedHash: string | null;
    filterText: string;
    hasMore: boolean;
    unpushedHashes: Set<string>;
    currentBranchName: string | null;
    currentBranchHeadHash: string | null;
    /** The open "Compare with Current", or `null`. */
    compare: CommitCompareView | null;
    /** The User, Date and Paths filters, as the host last applied them. */
    logFilters: CommitLogFilters;
    /** The host's filter epoch, unset until the host posts one. */
    logFiltersEpoch?: number;
    commitChecks: Map<string, CommitChecksValue>;
    commitChecksEnabled: boolean;
    showCiColumn: boolean;
    isViewVisible: boolean;
    selectedDetail: CommitDetail | null;
    commitDetailLoading: boolean;
    branchFolderIcon?: ThemeTreeIcon;
    branchFolderExpandedIcon?: ThemeTreeIcon;
    branchFolderIconsByName?: ThemeFolderIconMap;
    commitFolderIcon?: ThemeTreeIcon;
    commitFolderExpandedIcon?: ThemeTreeIcon;
    commitFolderIconsByName?: ThemeFolderIconMap;
    groupByDir: boolean;
    showIgnoredFiles: boolean;
    canCommit: boolean;
    canPush: boolean;
    /** False when the current branch has no upstream, which leaves nothing to force over. */
    canForcePush: boolean;
    pushLabel: string;
    isAllChecked: (files: WorkingFile[]) => boolean;
    isSomeChecked: (files: WorkingFile[]) => boolean;
    layoutRef: React.MutableRefObject<HTMLDivElement | null>;
    markWidthsHydrated: () => void;
    onRepositoryDividerMouseDown: (e: React.MouseEvent) => void;
    onRepositoryDividerKeyDown: (e: React.KeyboardEvent) => void;
    onLeftCommitPanelDividerMouseDown: (e: React.MouseEvent) => void;
    onLeftCommitPanelDividerKeyDown: (e: React.KeyboardEvent) => void;
    onBranchDividerMouseDown: (e: React.MouseEvent) => void;
    onBranchDividerKeyDown: (e: React.KeyboardEvent) => void;
    onGraphDividerMouseDown: (e: React.MouseEvent) => void;
    onGraphDividerKeyDown: (e: React.KeyboardEvent) => void;
    onRightCommitPanelDividerMouseDown: (e: React.MouseEvent) => void;
    onRightCommitPanelDividerKeyDown: (e: React.KeyboardEvent) => void;
    handleSelectRepository: (repositoryRoot: string) => void;
    handleSelectCommit: (hash: string, selection?: string[]) => void;
    handleCompareVersions: (request: CompareVersionsRequest) => void;
    handleFilterText: (text: string) => void;
    handleLogFilters: (filters: CommitLogFilters) => void;
    handlePickLogPaths: () => void;
    handleLoadMore: () => void;
    handleSelectBranch: (name: string | null) => void;
    handleBranchAction: (
        action: BranchAction,
        branch: BranchActionTarget,
        seenCurrentBranch: string,
    ) => void;
    handleCompareWithCurrent: (branch: BranchRef) => void;
    handleSwapCompare: () => void;
    handleCloseCompare: () => void;
    handleCompareRequest: (request: CommitCompareFilesRequest) => void;
    handleDeleteBranches: (branches: Branch[]) => void;
    handleWorktreeAction: (action: WorktreeAction, path: string) => void;
    handleCommitAction: (action: CommitAction, hash: string) => void;
    handleOpenDiff: (request: OpenCommitFileDiffMessage) => void;
    handleRequestCommitChecks: (hashes: string[], force?: boolean) => void;
    handleOpenCommitCheckUrl: (url: string) => void;
    handleSignInForCommitChecks: (host: string) => void;
    handleMessageChange: (message: string) => void;
    handleAmendChange: (isAmend: boolean) => void;
    handleGenerateMessage: () => void;
    handleCancelGeneration: () => void;
    handleCommit: () => void;
    handlePush: () => void;
    handleForcePush: () => void;
    handleOpenRepository: () => void;
    handleSync: () => void;
    handleFetch: () => void;
    handlePull: () => void;
    toggleFile: (path: string) => void;
    toggleFolder: (files: WorkingFile[]) => void;
    toggleSection: (files: WorkingFile[]) => void;
    onToggleGroupBy: () => void;
    onToggleShowIgnoredFiles: () => void;
    onDock: () => void;
}

/**
 * Renders the undocked split-pane layout.
 *
 * @param props - All state, callbacks, and refs previously read by App's return tree.
 */
// react-doctor-disable-next-line react-doctor/no-giant-component, react-doctor/no-high-complexity-react-function -- The undocked layout intentionally orchestrates all split-pane props and handlers at one render boundary.
export function UndockedLayout(props: UndockedLayoutProps): React.ReactElement {
    const repositoryRoot = props.selectedRepositoryRoot ?? undefined;
    const {
        iconFonts,
        cpState,
        checkedPaths,
        commitPanelPosition,
        hidden,
        repositoryWidth,
        commitPanelWidth,
        branchWidth,
        graphWidth,
        infoWidth,
        repositories,
        selectedRepositoryRoot,
        branches,
        worktrees,
        selectedBranch,
        commits,
        selectedHash,
        filterText,
        hasMore,
        unpushedHashes,
        compare,
        logFilters,
        logFiltersEpoch,
        currentBranchName,
        currentBranchHeadHash,
        commitChecks,
        commitChecksEnabled,
        showCiColumn,
        isViewVisible,
        selectedDetail,
        commitDetailLoading,
        branchFolderIcon,
        branchFolderExpandedIcon,
        branchFolderIconsByName,
        commitFolderIcon,
        commitFolderExpandedIcon,
        commitFolderIconsByName,
        groupByDir,
        showIgnoredFiles,
        canCommit,
        canPush,
        canForcePush,
        pushLabel,
        isAllChecked,
        isSomeChecked,
        layoutRef,
        markWidthsHydrated,
        onRepositoryDividerMouseDown,
        onRepositoryDividerKeyDown,
        onLeftCommitPanelDividerMouseDown,
        onLeftCommitPanelDividerKeyDown,
        onBranchDividerMouseDown,
        onBranchDividerKeyDown,
        onGraphDividerMouseDown,
        onGraphDividerKeyDown,
        onRightCommitPanelDividerMouseDown,
        onRightCommitPanelDividerKeyDown,
        handleSelectRepository,
        handleSelectCommit,
        handleCompareVersions,
        handleFilterText,
        handleLogFilters,
        handlePickLogPaths,
        handleLoadMore,
        handleSelectBranch,
        handleBranchAction,
        handleCompareWithCurrent,
        handleSwapCompare,
        handleCloseCompare,
        handleCompareRequest,
        handleDeleteBranches,
        handleWorktreeAction,
        handleCommitAction,
        handleOpenDiff,
        handleRequestCommitChecks,
        handleOpenCommitCheckUrl,
        handleSignInForCommitChecks,
        handleMessageChange,
        handleAmendChange,
        handleGenerateMessage,
        handleCancelGeneration,
        handleCommit,
        handlePush,
        handleForcePush,
        handleOpenRepository,
        handleSync,
        handleFetch,
        handlePull,
        toggleFile,
        toggleFolder,
        toggleSection,
        onToggleGroupBy,
        onToggleShowIgnoredFiles,
        onDock,
    } = props;
    const isVisible = (key: SectionWidthKey): boolean => !hidden.includes(key);

    return (
        <ChakraProvider theme={theme}>
            <ThemeIconFontFaces fonts={iconFonts} />
            <Box display="flex" height="100vh" overflow="hidden" flexDirection="column">
                <Box ref={layoutRef} display="flex" flex={1} overflow="hidden" minHeight={0}>
                    {isVisible("repositoryWidth") && (
                        <>
                            <RepositoryColumn
                                width={repositoryWidth ?? 0}
                                repositories={repositories}
                                selectedRepositoryRoot={selectedRepositoryRoot}
                                onSelectRepository={handleSelectRepository}
                            />

                            <Box
                                as="button"
                                type="button"
                                aria-label={t("a11y.resizeRepositoryColumn")}
                                data-testid="undocked-repository-divider"
                                width="4px"
                                flexShrink={0}
                                cursor="col-resize"
                                bg="var(--vscode-panel-border)"
                                border={0}
                                p={0}
                                onMouseDown={(e: React.MouseEvent) => {
                                    markWidthsHydrated();
                                    onRepositoryDividerMouseDown(e);
                                }}
                                onKeyDown={onRepositoryDividerKeyDown}
                                _hover={{ bg: JETBRAINS_UI.color.focus }}
                            />
                        </>
                    )}

                    {/* Divider and commit panel — only on left side */}
                    {commitPanelPosition === "left" && isVisible("commitPanelWidth") && (
                        <>
                            <CommitPanelPane
                                width={commitPanelWidth ?? 0}
                                repositoryRoot={repositoryRoot}
                                cpState={cpState}
                                checkedPaths={checkedPaths}
                                onToggleFile={toggleFile}
                                onToggleFolder={toggleFolder}
                                onToggleSection={toggleSection}
                                isAllChecked={isAllChecked}
                                isSomeChecked={isSomeChecked}
                                onMessageChange={handleMessageChange}
                                onAmendChange={handleAmendChange}
                                onGenerateMessage={handleGenerateMessage}
                                onCancelGeneration={handleCancelGeneration}
                                onCommit={handleCommit}
                                canCommit={canCommit}
                                onSync={handleSync}
                                onFetch={handleFetch}
                                onPull={handlePull}
                                onPush={handlePush}
                                onForcePush={canForcePush ? handleForcePush : undefined}
                                onOpenRepository={handleOpenRepository}
                                canPush={canPush}
                                pushLabel={pushLabel}
                                groupByDir={groupByDir}
                                showIgnoredFiles={showIgnoredFiles}
                                onToggleGroupBy={onToggleGroupBy}
                                onToggleShowIgnoredFiles={onToggleShowIgnoredFiles}
                                onDock={onDock}
                            />

                            <Box
                                as="button"
                                type="button"
                                aria-label={t("a11y.resizeCommitPanel")}
                                data-testid="undocked-left-commit-divider"
                                width="4px"
                                flexShrink={0}
                                cursor="col-resize"
                                bg="var(--vscode-panel-border)"
                                border={0}
                                p={0}
                                onMouseDown={(e: React.MouseEvent) => {
                                    markWidthsHydrated();
                                    onLeftCommitPanelDividerMouseDown(e);
                                }}
                                onKeyDown={onLeftCommitPanelDividerKeyDown}
                                _hover={{ bg: JETBRAINS_UI.color.focus }}
                            />
                        </>
                    )}

                    {/* Graph panel */}
                    <Box display="flex" overflow="hidden" flexShrink={0}>
                        {isVisible("branchWidth") && (
                            <>
                                {/* react-doctor-disable-next-line react-doctor/no-static-element-interactions */}
                                <div
                                    data-testid="undocked-branch-section"
                                    style={{
                                        width: branchWidth ?? 0,
                                        flexShrink: 0,
                                        overflow: "hidden",
                                    }}
                                >
                                    {/* Keyed: nothing selected or opened in one repository outlives its rows. */}
                                    <BranchColumn
                                        key={repositoryRoot}
                                        branches={branches}
                                        worktrees={worktrees}
                                        selectedBranch={selectedBranch}
                                        onSelectBranch={handleSelectBranch}
                                        onBranchAction={handleBranchAction}
                                        onCompareWithCurrent={handleCompareWithCurrent}
                                        onDeleteBranches={handleDeleteBranches}
                                        onWorktreeAction={handleWorktreeAction}
                                        folderIcon={branchFolderIcon}
                                        folderExpandedIcon={branchFolderExpandedIcon}
                                        folderIconsByName={branchFolderIconsByName}
                                    />
                                </div>
                            </>
                        )}

                        {isVisible("branchWidth") && isVisible("graphWidth") && (
                            <button
                                type="button"
                                aria-label={t("a11y.resizeBranchColumn")}
                                data-testid="undocked-branch-divider"
                                style={{
                                    width: 4,
                                    flexShrink: 0,
                                    cursor: "col-resize",
                                    background: "var(--vscode-panel-border)",
                                    border: 0,
                                    padding: 0,
                                }}
                                onMouseDown={(e) => {
                                    markWidthsHydrated();
                                    onBranchDividerMouseDown(e);
                                }}
                                onKeyDown={onBranchDividerKeyDown}
                            />
                        )}

                        {isVisible("graphWidth") && (
                            <div style={{ display: "flex", overflow: "hidden", flexShrink: 0 }}>
                                {/* react-doctor-disable-next-line react-doctor/no-static-element-interactions */}
                                <div
                                    data-testid="undocked-graph-section"
                                    style={{
                                        width: graphWidth ?? 0,
                                        flexShrink: 0,
                                        overflow: "hidden",
                                    }}
                                >
                                    <CommitList
                                        key={repositoryRoot}
                                        commits={commits}
                                        selectedHash={selectedHash}
                                        filterText={filterText}
                                        hasMore={hasMore}
                                        unpushedHashes={unpushedHashes}
                                        selectedBranch={selectedBranch}
                                        currentBranchName={currentBranchName}
                                        currentBranchHeadHash={currentBranchHeadHash}
                                        onSelectCommit={handleSelectCommit}
                                        onFilterText={handleFilterText}
                                        onLoadMore={handleLoadMore}
                                        onCommitAction={handleCommitAction}
                                        onCompareVersions={handleCompareVersions}
                                        commitChecks={commitChecks}
                                        onRequestCommitChecks={
                                            commitChecksEnabled
                                                ? handleRequestCommitChecks
                                                : undefined
                                        }
                                        onOpenCommitCheckUrl={
                                            commitChecksEnabled
                                                ? handleOpenCommitCheckUrl
                                                : undefined
                                        }
                                        onSignInForCommitChecks={
                                            commitChecksEnabled
                                                ? handleSignInForCommitChecks
                                                : undefined
                                        }
                                        onOpenCommitInChecks={
                                            commitChecksEnabled ? openChecksTab : undefined
                                        }
                                        onFindCiBreak={findCiBreakHandler(
                                            commitChecksEnabled,
                                            repositoryRoot,
                                        )}
                                        findCiBreakScope={repositoryRoot}
                                        showCiColumn={showCiColumn}
                                        isViewVisible={isViewVisible}
                                        compare={compare}
                                        onSwapCompare={handleSwapCompare}
                                        onCloseCompare={handleCloseCompare}
                                        onCompareRequest={handleCompareRequest}
                                        logFilters={logFilters}
                                        onLogFiltersChange={handleLogFilters}
                                        onPickLogPaths={handlePickLogPaths}
                                        logFiltersEpoch={logFiltersEpoch}
                                        logFiltersDisabled={!repositoryRoot}
                                    />
                                </div>

                                {isVisible("infoWidth") && (
                                    <button
                                        type="button"
                                        aria-label={t("a11y.resizeCommitList")}
                                        data-testid="undocked-graph-divider"
                                        style={{
                                            width: 4,
                                            flexShrink: 0,
                                            cursor: "col-resize",
                                            background: "var(--vscode-panel-border)",
                                            border: 0,
                                            padding: 0,
                                        }}
                                        onMouseDown={(e: React.MouseEvent) => {
                                            markWidthsHydrated();
                                            onGraphDividerMouseDown(e);
                                        }}
                                        onKeyDown={onGraphDividerKeyDown}
                                    />
                                )}

                                {isVisible("infoWidth") && (
                                    <div
                                        data-testid="undocked-info-section"
                                        style={{
                                            width: infoWidth ?? 0,
                                            flexShrink: 0,
                                            overflow: "hidden",
                                        }}
                                    >
                                        <CommitInfoPane
                                            repositoryRoot={repositoryRoot}
                                            detail={selectedDetail}
                                            loading={commitDetailLoading}
                                            hasSelection={selectedHash !== null}
                                            folderIcon={commitFolderIcon}
                                            folderExpandedIcon={commitFolderExpandedIcon}
                                            folderIconsByName={commitFolderIconsByName}
                                            onOpenDiff={handleOpenDiff}
                                            ciRepoKey={repositoryRoot}
                                            commitChecksEnabled={commitChecksEnabled}
                                            loadedCommits={commits}
                                        />
                                    </div>
                                )}
                            </div>
                        )}
                    </Box>

                    {/* Divider and commit panel — only on right side */}
                    {commitPanelPosition === "right" && isVisible("commitPanelWidth") && (
                        <>
                            <Box
                                as="button"
                                type="button"
                                aria-label={t("a11y.resizeCommitPanel")}
                                data-testid="undocked-right-commit-divider"
                                width="4px"
                                flexShrink={0}
                                cursor="col-resize"
                                bg="var(--vscode-panel-border)"
                                border={0}
                                p={0}
                                onMouseDown={(e: React.MouseEvent) => {
                                    markWidthsHydrated();
                                    onRightCommitPanelDividerMouseDown(e);
                                }}
                                onKeyDown={onRightCommitPanelDividerKeyDown}
                                _hover={{ bg: JETBRAINS_UI.color.focus }}
                            />

                            <CommitPanelPane
                                width={commitPanelWidth ?? 0}
                                repositoryRoot={repositoryRoot}
                                cpState={cpState}
                                checkedPaths={checkedPaths}
                                onToggleFile={toggleFile}
                                onToggleFolder={toggleFolder}
                                onToggleSection={toggleSection}
                                isAllChecked={isAllChecked}
                                isSomeChecked={isSomeChecked}
                                onMessageChange={handleMessageChange}
                                onAmendChange={handleAmendChange}
                                onGenerateMessage={handleGenerateMessage}
                                onCancelGeneration={handleCancelGeneration}
                                onCommit={handleCommit}
                                canCommit={canCommit}
                                onSync={handleSync}
                                onFetch={handleFetch}
                                onPull={handlePull}
                                onPush={handlePush}
                                onForcePush={canForcePush ? handleForcePush : undefined}
                                onOpenRepository={handleOpenRepository}
                                canPush={canPush}
                                pushLabel={pushLabel}
                                groupByDir={groupByDir}
                                showIgnoredFiles={showIgnoredFiles}
                                onToggleGroupBy={onToggleGroupBy}
                                onToggleShowIgnoredFiles={onToggleShowIgnoredFiles}
                                onDock={onDock}
                            />
                        </>
                    )}
                </Box>
            </Box>
        </ChakraProvider>
    );
}
