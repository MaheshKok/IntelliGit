// Unified React app for the undocked editor-tab webview.
// Layout: [BranchCol | CommitList | CommitInfoPane] | divider | [CommitPanel].
// Single message channel handles both graph and commit-panel message types.

import React, {
    useState,
    useEffect,
    useLayoutEffect,
    useCallback,
    useMemo,
    useRef,
    useReducer,
} from "react";
import { createRoot } from "react-dom/client";
import { getVsCodeApi } from "./shared/vscodeApi";
import { useCheckedFiles } from "./commit-panel/hooks/useCheckedFiles";
import { getSettings } from "./shared/settings";
import {
    commitPanelReducer,
    initialCommitPanelState,
    type CommitChecksValue,
    type CommitPanelAction,
    type GraphAction,
} from "./undocked/commitPanelState";
import { canRunCommitAction } from "./commit-panel/commitEligibility";
import {
    computeDefaultSectionWidths,
    isLegacyDefaultSectionWidths,
    migrateSectionWidths,
    normalizeSectionWidths,
    sectionWidthsAreClose,
    type SectionLayout,
    type SectionWidthKey,
    type SectionWidths,
} from "./undocked/sectionWidths";
import { UndockedLayout } from "./undocked/UndockedLayout";
import { resizeSectionPair, useColumnPairDrag } from "./undocked/useColumnPairDrag";
import { useUnifiedMessages } from "./undocked/useUnifiedMessages";
import { type UndockedActions, useUndockedActions } from "./undocked/useUndockedActions";
import { RebaseDialog } from "./shared/components/RebaseDialog/RebaseDialog";
import type {
    Branch,
    Commit,
    CommitDetail,
    GitWorktree,
    ThemeFolderIconMap,
    ThemeIconFont,
    ThemeTreeIcon,
} from "../../types";
import type {
    RepositoryViewIdentity,
    UnifiedInbound,
    UnifiedOutbound,
} from "../protocol/undockedMessages";
import { useRebaseDialogController } from "./shared/hooks/useRebaseDialogController";
import type { CommitCompareView } from "../protocol/commitCompare";
import { EMPTY_LOG_FILTERS, type CommitLogFilters } from "../protocol/logFilters";

// --- Helpers ----------------------------------------------------------------

const vscode = getVsCodeApi<UnifiedOutbound, Record<string, unknown>>();
const KEYBOARD_RESIZE_STEP = 16;
const SECTION_WIDTHS_USER_OWNERSHIP = "user-v1";

type RebaseDialogMessage = Extract<UnifiedInbound, { type: "showRebaseDialog" }>;

interface GraphState {
    commits: Commit[];
    branches: Branch[];
    worktrees: GitWorktree[];
    selectedHash: string | null;
    selectedBranch: string | null;
    hasMore: boolean;
    filterText: string;
    selectedDetail: CommitDetail | null;
    commitDetailLoading: boolean;
    branchFolderIcon?: ThemeTreeIcon;
    branchFolderExpandedIcon?: ThemeTreeIcon;
    commitFolderIcon?: ThemeTreeIcon;
    commitFolderExpandedIcon?: ThemeTreeIcon;
    commitFolderIconsByName?: ThemeFolderIconMap;
    branchFolderIconsByName?: ThemeFolderIconMap;
    iconFonts: ThemeIconFont[];
    unpushedHashes: Set<string>;
    commitChecks: Map<string, CommitChecksValue>;
    commitChecksEnabled: boolean;
    showCiColumn: boolean;
    /** The open "Compare with Current", or `null`. */
    compare: CommitCompareView | null;
    /** The User, Date and Paths filters, as the host last applied them. */
    logFilters: CommitLogFilters;
    /** The host's filter epoch, echoed in each filter request; unset until the host posts one. */
    logFiltersEpoch?: number;
}

const initialGraphState: GraphState = {
    commits: [],
    branches: [],
    worktrees: [],
    selectedHash: null,
    selectedBranch: null,
    hasMore: false,
    filterText: "",
    selectedDetail: null,
    commitDetailLoading: false,
    iconFonts: [],
    unpushedHashes: new Set(),
    commitChecks: new Map(),
    commitChecksEnabled: true,
    showCiColumn: false,
    compare: null,
    logFilters: EMPTY_LOG_FILTERS,
};

function graphReducer(state: GraphState, action: GraphAction): GraphState {
    switch (action.type) {
        case "resetRepository":
            // The epoch is the host view's, not the repository's: the host posts the new one first.
            return {
                ...initialGraphState,
                iconFonts: state.iconFonts,
                logFiltersEpoch: state.logFiltersEpoch,
            };
        case "loadCommits":
            return {
                ...state,
                commits: action.append ? [...state.commits, ...action.commits] : action.commits,
                selectedHash: action.selectedHash,
                hasMore: action.hasMore,
                // A page that adds no rows says nothing about the shown ones, such as which are unpushed.
                unpushedHashes:
                    action.append && action.commits.length === 0
                        ? state.unpushedHashes
                        : new Set(action.unpushedHashes ?? []),
            };
        case "setBranches":
            return {
                ...state,
                branches: action.branches,
                worktrees: action.worktrees ?? [],
                branchFolderIcon: action.folderIcon,
                branchFolderExpandedIcon: action.folderExpandedIcon,
                branchFolderIconsByName: action.folderIconsByName,
                iconFonts: action.iconFonts ?? state.iconFonts,
                commitChecksEnabled: action.commitChecksEnabled ?? true,
                showCiColumn: action.showCiColumn === true,
            };
        case "setSelectedBranch":
            return { ...state, selectedBranch: action.branch };
        case "setCommitDetail":
            return {
                ...state,
                selectedDetail: action.detail,
                commitDetailLoading: false,
                commitFolderIcon: action.folderIcon,
                commitFolderExpandedIcon: action.folderExpandedIcon,
                commitFolderIconsByName: action.folderIconsByName,
                iconFonts: action.iconFonts ?? state.iconFonts,
            };
        case "clearCommitDetail":
            return {
                ...state,
                selectedDetail: null,
                commitDetailLoading: action.loading ?? false,
                commitFolderIcon: undefined,
                commitFolderExpandedIcon: undefined,
                commitFolderIconsByName: undefined,
            };
        case "setCommitChecks": {
            const next = new Map(state.commitChecks);
            next.set(action.snapshot.hash, action.snapshot);
            return { ...state, commitChecks: next };
        }
        case "markCommitChecksLoading": {
            if (state.commitChecks.get(action.hash) !== undefined) return state;
            const next = new Map(state.commitChecks);
            next.set(action.hash, "loading");
            return { ...state, commitChecks: next };
        }
        case "loadError":
            return {
                ...state,
                commits: action.clearCommits ? [] : state.commits,
                commitDetailLoading: false,
                hasMore: false,
            };
        case "selectCommit":
            return { ...state, selectedHash: action.hash };
        case "selectBranch":
            return { ...state, selectedBranch: action.branch };
        case "setFilterText":
            return { ...state, filterText: action.text };
        case "setLogFilters":
            return {
                ...state,
                logFilters: action.filters,
                logFiltersEpoch: action.epoch ?? state.logFiltersEpoch,
            };
        case "setCompare":
            // Opening, swapping or closing replaces the rows. The old ones go now, so they are not
            // shown, paged or cherry-picked under the new banner; a count update keeps them.
            return action.reloads
                ? { ...state, compare: action.compare, commits: [], hasMore: false }
                : { ...state, compare: action.compare };
        default: {
            const exhaustive: never = action;
            return exhaustive;
        }
    }
}

interface InitialSectionWidths {
    readonly widths: SectionWidths;
    readonly hasLocalPreferences: boolean;
}

/**
 * Reads validated webview-local widths and determines whether they are user-owned.
 *
 * Complete unmarked v0.32.0 generator records are recomputed responsively. Any ownership
 * marker, including an unknown future marker, conservatively preserves validated widths.
 */
function readInitialWidths(): InitialSectionWidths {
    try {
        const state = vscode.getState();
        const migrated = migrateSectionWidths(state);
        if (migrated) {
            const hasOwnershipMarker =
                state !== null &&
                typeof state === "object" &&
                Object.prototype.hasOwnProperty.call(state, "sectionWidthsOwnership");
            if (hasOwnershipMarker || !isLegacyDefaultSectionWidths(state)) {
                return { widths: migrated, hasLocalPreferences: true };
            }
        }
        return { widths: computeDefaultSectionWidths(), hasLocalPreferences: false };
    } catch {
        return { widths: computeDefaultSectionWidths(), hasLocalPreferences: false };
    }
}

// Webview entrypoint owns root orchestration and root render side effects; splitting further is not useful here.
// react-doctor-disable-next-line react-doctor/only-export-components, react-doctor/no-giant-component, react-doctor/prefer-useReducer
function App(): React.ReactElement {
    // --- Graph-side state ---
    const [graphState, graphDispatch] = useReducer(graphReducer, initialGraphState);
    const [repositories, setRepositories] = useState<RepositoryViewIdentity[]>([]);
    const showRepository = repositories.length !== 1;
    // Keep the width-restoration callback stable so list changes do not resend ready.
    const showRepositoryRef = useRef(showRepository);
    useLayoutEffect(() => {
        showRepositoryRef.current = showRepository;
    }, [showRepository]);
    const [selectedRepositoryRoot, setSelectedRepositoryRoot] = useState<string | null>(null);
    const {
        commits,
        branches,
        worktrees,
        selectedHash,
        selectedBranch,
        hasMore,
        filterText,
        selectedDetail,
        commitDetailLoading,
        branchFolderIcon,
        branchFolderExpandedIcon,
        commitFolderIcon,
        commitFolderExpandedIcon,
        commitFolderIconsByName,
        branchFolderIconsByName,
        iconFonts,
        unpushedHashes,
        commitChecks,
        commitChecksEnabled,
        showCiColumn,
        compare,
        logFilters,
        logFiltersEpoch,
    } = graphState;
    const loadingMore = useRef(false);
    const currentBranch = useMemo(
        () => branches.find((branch) => branch.isCurrent && !branch.isRemote),
        [branches],
    );
    const currentBranchName = currentBranch?.name ?? null;
    const currentBranchHeadHash = currentBranch?.hash ?? null;

    const [initialWidths] = useState<InitialSectionWidths>(readInitialWidths);

    // Tracks whether resize should preserve proportions from local state, a host
    // restore, or a divider edit instead of recomputing untouched defaults.
    const widthsHaveUserPreferencesRef = useRef(initialWidths.hasLocalPreferences);
    const [widthOwnershipRevision, setWidthOwnershipRevision] = useState(0);

    // Guards the cross-session width persistence: stays false until either the
    // extension restores saved widths or the user actually drags a divider.
    // This prevents the initial default widths (computed before restore) from
    // being sent back to the extension and clobbering the persisted values.
    const widthsHydratedRef = useRef(false);
    const markWidthsHydrated = useCallback(() => {
        widthsHaveUserPreferencesRef.current = true;
        widthsHydratedRef.current = true;
        setWidthOwnershipRevision((revision) => revision + 1);
    }, []);

    const [sectionWidths, setSectionWidthsState] = useState<SectionWidths>(
        () => initialWidths.widths,
    );
    const { repositoryWidth, branchWidth, graphWidth, infoWidth, commitPanelWidth } = sectionWidths;
    const layoutRef = useRef<HTMLDivElement | null>(null);
    const [sectionLayout, setSectionLayout] = useState<SectionLayout>(() =>
        normalizeSectionWidths(initialWidths.widths, undefined, showRepository),
    );
    const sectionWidthsRef = useRef(sectionWidths);
    useLayoutEffect(() => {
        sectionWidthsRef.current = sectionWidths;
    }, [sectionWidths]);
    const setSectionWidths = useCallback((next: SectionWidths) => {
        setSectionWidthsState(next);
        const measuredWidth = layoutRef.current?.clientWidth;
        const totalWidth =
            typeof measuredWidth === "number" && measuredWidth > 0 ? measuredWidth : undefined;
        setSectionLayout(normalizeSectionWidths(next, totalWidth, showRepositoryRef.current));
    }, []);

    useEffect(() => {
        const normalizeForCurrentWidth = () => {
            const measuredWidth = layoutRef.current?.clientWidth;
            const totalWidth =
                typeof measuredWidth === "number" && measuredWidth > 0 ? measuredWidth : undefined;
            const preferredWidths = widthsHaveUserPreferencesRef.current
                ? sectionWidthsRef.current
                : computeDefaultSectionWidths(totalWidth);
            const normalized = normalizeSectionWidths(preferredWidths, totalWidth, showRepository);
            setSectionLayout(normalized);
            // While every pane fits, keep the stored preferences equal to the rendered
            // widths. A divider drag applies its delta in preference space, so if the two
            // spaces differ by a scale factor the boundary moves further than the mouse did.
            // Once panes are hidden the preferences are left untouched so they survive a
            // return to a wider viewport.
            if (normalized.hidden.length === 0) {
                const next = {
                    ...sectionWidthsRef.current,
                    ...normalized.widths,
                };
                if (!sectionWidthsAreClose(sectionWidthsRef.current, next)) {
                    setSectionWidths(next);
                }
            }
        };

        normalizeForCurrentWidth();
        window.addEventListener("resize", normalizeForCurrentWidth);
        window.visualViewport?.addEventListener("resize", normalizeForCurrentWidth);

        let resizeObserver: ResizeObserver | undefined;
        if (typeof ResizeObserver !== "undefined" && layoutRef.current) {
            resizeObserver = new ResizeObserver(normalizeForCurrentWidth);
            resizeObserver.observe(layoutRef.current);
        }

        return () => {
            window.removeEventListener("resize", normalizeForCurrentWidth);
            window.visualViewport?.removeEventListener("resize", normalizeForCurrentWidth);
            resizeObserver?.disconnect();
        };
    }, [setSectionWidths, showRepository]);

    // --- Commit-panel state ---
    const [cpState, reactCpDispatch] = useReducer(commitPanelReducer, initialCommitPanelState);
    const cpStateRef = useRef(initialCommitPanelState);
    /** Reduces an action into the synchronous state mirror and returns the resulting state. */
    const applyCommitPanelAction = useCallback(
        (action: CommitPanelAction) => {
            const nextState = commitPanelReducer(cpStateRef.current, action);
            cpStateRef.current = nextState;
            reactCpDispatch(action);
            return nextState;
        },
        [reactCpDispatch],
    );
    const cpDispatch = useCallback(
        (action: CommitPanelAction): void => {
            applyCommitPanelAction(action);
        },
        [applyCommitPanelAction],
    );
    const { checkedPaths, toggleFile, toggleFolder, toggleSection, isAllChecked, isSomeChecked } =
        useCheckedFiles(cpState.files, selectedRepositoryRoot ?? undefined, cpState.filesHydrated);

    const [groupByDir, setGroupByDir] = useState<boolean>(() => {
        try {
            const saved = vscode.getState?.();
            return typeof saved?.groupByDir === "boolean" ? saved.groupByDir : true;
        } catch {
            return true;
        }
    });
    // Per repository root, as the Commit panel saves it.
    const [showIgnoredFilesByRepository, setShowIgnoredFilesByRepository] = useState<
        Record<string, unknown>
    >(() => {
        try {
            const saved: unknown = vscode.getState?.()?.showIgnoredFilesByRepository;
            return saved && typeof saved === "object" && !Array.isArray(saved)
                ? (saved as Record<string, unknown>)
                : {};
        } catch {
            return {};
        }
    });
    // The host keeps the last selection after its repository is removed; that one lists nothing.
    const selectedRepositoryOffered =
        selectedRepositoryRoot !== null &&
        repositories.some((repository) => repository.root === selectedRepositoryRoot);
    const showIgnoredFiles =
        selectedRepositoryOffered && showIgnoredFilesByRepository[selectedRepositoryRoot] === true;

    const [commitPanelPosition, setCommitPanelPosition] = useState<"left" | "right">(
        () => getSettings().commitWindowPosition,
    );
    const [viewVisible, setViewVisible] = useState(true);
    const {
        rebaseDialog,
        handleShowRebaseDialog,
        handleRebaseDialogSubmit,
        handleRebaseDialogCancel,
    } = useRebaseDialogController<RebaseDialogMessage>((message) => vscode.postMessage(message));

    // --- Drag handlers ---
    const onBranchDividerMouseDown = useColumnPairDrag(
        sectionWidths,
        setSectionWidths,
        "branchWidth",
        "graphWidth",
    );
    const onGraphDividerMouseDown = useColumnPairDrag(
        sectionWidths,
        setSectionWidths,
        "graphWidth",
        "infoWidth",
    );
    const onLeftCommitPanelDividerMouseDown = useColumnPairDrag(
        sectionWidths,
        setSectionWidths,
        "commitPanelWidth",
        "branchWidth",
    );
    const onRightCommitPanelDividerMouseDown = useColumnPairDrag(
        sectionWidths,
        setSectionWidths,
        "infoWidth",
        "commitPanelWidth",
    );
    const onRepositoryDividerMouseDown = useColumnPairDrag(
        sectionWidths,
        setSectionWidths,
        "repositoryWidth",
        commitPanelPosition === "left" ? "commitPanelWidth" : "branchWidth",
    );
    const handleSectionPairKeyDown = useCallback(
        (event: React.KeyboardEvent, firstKey: SectionWidthKey, secondKey: SectionWidthKey) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            markWidthsHydrated();
            const delta = event.key === "ArrowRight" ? KEYBOARD_RESIZE_STEP : -KEYBOARD_RESIZE_STEP;
            setSectionWidths(resizeSectionPair(sectionWidths, firstKey, secondKey, delta));
        },
        [markWidthsHydrated, sectionWidths, setSectionWidths],
    );
    const onLeftCommitPanelDividerKeyDown = useCallback(
        (event: React.KeyboardEvent) =>
            handleSectionPairKeyDown(event, "commitPanelWidth", "branchWidth"),
        [handleSectionPairKeyDown],
    );
    const onBranchDividerKeyDown = useCallback(
        (event: React.KeyboardEvent) =>
            handleSectionPairKeyDown(event, "branchWidth", "graphWidth"),
        [handleSectionPairKeyDown],
    );
    const onGraphDividerKeyDown = useCallback(
        (event: React.KeyboardEvent) => handleSectionPairKeyDown(event, "graphWidth", "infoWidth"),
        [handleSectionPairKeyDown],
    );
    const onRightCommitPanelDividerKeyDown = useCallback(
        (event: React.KeyboardEvent) =>
            handleSectionPairKeyDown(event, "infoWidth", "commitPanelWidth"),
        [handleSectionPairKeyDown],
    );
    const onRepositoryDividerKeyDown = useCallback(
        (event: React.KeyboardEvent) =>
            handleSectionPairKeyDown(
                event,
                "repositoryWidth",
                commitPanelPosition === "left" ? "commitPanelWidth" : "branchWidth",
            ),
        [commitPanelPosition, handleSectionPairKeyDown],
    );

    // --- Persist column widths ---
    useEffect(() => {
        // Untouched defaults reflow with the viewport and must not become restored preferences.
        if (!widthsHaveUserPreferencesRef.current) return;
        try {
            const prev = vscode.getState() ?? {};
            vscode.setState({
                ...prev,
                repositoryWidth,
                branchWidth,
                graphWidth,
                infoWidth,
                commitPanelWidth,
                sectionWidthsOwnership: SECTION_WIDTHS_USER_OWNERSHIP,
            });
        } catch {
            /* ignore */
        }
    }, [
        repositoryWidth,
        branchWidth,
        graphWidth,
        infoWidth,
        commitPanelWidth,
        widthOwnershipRevision,
    ]);

    // --- Send column widths to extension for cross-session persistence ---
    const widthSendTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => {
        // Never persist until hydrated, otherwise the pre-restore default widths
        // would overwrite the user's saved widths in the extension.
        if (!widthsHydratedRef.current) return;
        if (widthSendTimer.current) clearTimeout(widthSendTimer.current);
        widthSendTimer.current = setTimeout(() => {
            vscode.postMessage({
                type: "columnWidths",
                repositoryWidth,
                branchWidth,
                graphWidth,
                infoWidth,
                commitPanelWidth,
            });
        }, 300); // debounce: only fire 300ms after the last drag event
        return () => {
            if (widthSendTimer.current) clearTimeout(widthSendTimer.current);
        };
    }, [repositoryWidth, branchWidth, graphWidth, infoWidth, commitPanelWidth]);

    // --- Persist commit-panel view options ---
    useEffect(() => {
        const prev = vscode.getState?.() ?? {};
        vscode.setState({ ...prev, groupByDir, showIgnoredFilesByRepository });
    }, [groupByDir, showIgnoredFilesByRepository]);

    // --- Amend auto-fetch ---
    useEffect(() => {
        if (!cpState.isAmend || cpState.isRefreshing) return;
        vscode.postMessage({ type: "getAmendBranchCommits" });
    }, [cpState.isAmend, cpState.isRefreshing]);

    useUnifiedMessages({
        graphDispatch,
        cpDispatch,
        applyCommitPanelAction,
        cpStateRef,
        loadingMore,
        selectedHash,
        selectedRepositoryRoot,
        setRepositories,
        setSelectedRepositoryRoot,
        markWidthsHydrated,
        setSectionWidths,
        layoutRef,
        setCommitPanelPosition,
        setViewVisible,
        onShowRebaseDialog: handleShowRebaseDialog,
    });

    const canCommit =
        cpState.generation.status === "idle" &&
        (!cpState.isAmend || cpState.hasCommits) &&
        canRunCommitAction(cpState.isAmend, checkedPaths.size, cpState.commitMessage);
    const shouldPublishBranch = !cpState.currentBranchHasUpstream;
    const canPush = shouldPublishBranch
        ? cpState.currentBranchName !== null
        : cpState.currentBranchAhead > 0;
    const pushLabel = shouldPublishBranch ? "commit.action.publishAndPush" : "common.push";

    // --- Graph and commit-panel callbacks ---
    const actions: UndockedActions = useUndockedActions({
        graphDispatch,
        cpDispatch,
        loadingMore,
        commitMessage: cpState.commitMessage,
        isAmend: cpState.isAmend,
        generation: cpState.generation,
        hasCommits: cpState.hasCommits,
        wholeIndexOperationInProgress: cpState.wholeIndexOperationInProgress,
        checkedPaths,
        selectedRepositoryRoot,
        shouldPublishBranch,
        logFiltersEpoch,
    });

    const onToggleGroupBy = useCallback(() => {
        setGroupByDir((g) => !g);
    }, []);

    const onToggleShowIgnoredFiles = useCallback(() => {
        if (!selectedRepositoryOffered) return;
        setShowIgnoredFilesByRepository((byRepository) => ({
            ...byRepository,
            [selectedRepositoryRoot]: byRepository[selectedRepositoryRoot] !== true,
        }));
    }, [selectedRepositoryOffered, selectedRepositoryRoot]);

    // --- Render ---
    return (
        <>
            <UndockedLayout
                iconFonts={iconFonts}
                cpState={cpState}
                checkedPaths={checkedPaths}
                commitPanelPosition={commitPanelPosition}
                hidden={sectionLayout.hidden}
                repositoryWidth={sectionLayout.widths.repositoryWidth}
                commitPanelWidth={sectionLayout.widths.commitPanelWidth}
                branchWidth={sectionLayout.widths.branchWidth}
                graphWidth={sectionLayout.widths.graphWidth}
                infoWidth={sectionLayout.widths.infoWidth}
                repositories={repositories}
                selectedRepositoryRoot={selectedRepositoryRoot}
                branches={branches}
                worktrees={worktrees}
                selectedBranch={selectedBranch}
                commits={commits}
                selectedHash={selectedHash}
                filterText={filterText}
                hasMore={hasMore}
                unpushedHashes={unpushedHashes}
                currentBranchName={currentBranchName}
                currentBranchHeadHash={currentBranchHeadHash}
                commitChecks={commitChecks}
                commitChecksEnabled={commitChecksEnabled}
                showCiColumn={showCiColumn}
                isViewVisible={viewVisible}
                selectedDetail={selectedDetail}
                commitDetailLoading={commitDetailLoading}
                branchFolderIcon={branchFolderIcon}
                branchFolderExpandedIcon={branchFolderExpandedIcon}
                branchFolderIconsByName={branchFolderIconsByName}
                commitFolderIcon={commitFolderIcon}
                commitFolderExpandedIcon={commitFolderExpandedIcon}
                commitFolderIconsByName={commitFolderIconsByName}
                groupByDir={groupByDir}
                showIgnoredFiles={showIgnoredFiles}
                canCommit={canCommit}
                canPush={canPush}
                canForcePush={!shouldPublishBranch}
                pushLabel={pushLabel}
                isAllChecked={isAllChecked}
                isSomeChecked={isSomeChecked}
                layoutRef={layoutRef}
                markWidthsHydrated={markWidthsHydrated}
                onRepositoryDividerMouseDown={onRepositoryDividerMouseDown}
                onRepositoryDividerKeyDown={onRepositoryDividerKeyDown}
                onLeftCommitPanelDividerMouseDown={onLeftCommitPanelDividerMouseDown}
                onLeftCommitPanelDividerKeyDown={onLeftCommitPanelDividerKeyDown}
                onBranchDividerMouseDown={onBranchDividerMouseDown}
                onBranchDividerKeyDown={onBranchDividerKeyDown}
                onGraphDividerMouseDown={onGraphDividerMouseDown}
                onGraphDividerKeyDown={onGraphDividerKeyDown}
                onRightCommitPanelDividerMouseDown={onRightCommitPanelDividerMouseDown}
                onRightCommitPanelDividerKeyDown={onRightCommitPanelDividerKeyDown}
                handleSelectRepository={actions.handleSelectRepository}
                handleSelectCommit={actions.handleSelectCommit}
                handleCompareVersions={actions.handleCompareVersions}
                handleFilterText={actions.handleFilterText}
                handleLoadMore={actions.handleLoadMore}
                handleSelectBranch={actions.handleSelectBranch}
                handleBranchAction={actions.handleBranchAction}
                compare={compare}
                logFilters={logFilters}
                logFiltersEpoch={logFiltersEpoch}
                handleLogFilters={actions.handleLogFilters}
                handlePickLogPaths={actions.handlePickLogPaths}
                handleCompareWithCurrent={actions.handleCompareWithCurrent}
                handleSwapCompare={actions.handleSwapCompare}
                handleCloseCompare={actions.handleCloseCompare}
                handleCompareRequest={actions.handleCompareRequest}
                handleDeleteBranches={actions.handleDeleteBranches}
                handleWorktreeAction={actions.handleWorktreeAction}
                handleCommitAction={actions.handleCommitAction}
                handleOpenDiff={actions.handleOpenDiff}
                handleRequestCommitChecks={actions.handleRequestCommitChecks}
                handleOpenCommitCheckUrl={actions.handleOpenCommitCheckUrl}
                handleSignInForCommitChecks={actions.handleSignInForCommitChecks}
                handleMessageChange={actions.handleMessageChange}
                handleAmendChange={actions.handleAmendChange}
                handleGenerateMessage={actions.handleGenerateMessage}
                handleCancelGeneration={actions.handleCancelGeneration}
                handleCommit={actions.handleCommit}
                handlePush={actions.handlePush}
                handleForcePush={actions.handleForcePush}
                handleOpenRepository={actions.handleOpenRepository}
                handleSync={actions.handleSync}
                handleFetch={actions.handleFetch}
                handlePull={actions.handlePull}
                toggleFile={toggleFile}
                toggleFolder={toggleFolder}
                toggleSection={toggleSection}
                onToggleGroupBy={onToggleGroupBy}
                onToggleShowIgnoredFiles={onToggleShowIgnoredFiles}
                onDock={actions.handleDock}
            />
            {rebaseDialog ? (
                <RebaseDialog
                    commits={rebaseDialog.commits}
                    onSubmit={handleRebaseDialogSubmit}
                    onCancel={handleRebaseDialogCancel}
                />
            ) : null}
        </>
    );
}

const root = createRoot(document.getElementById("root")!);
root.render(<App />);
