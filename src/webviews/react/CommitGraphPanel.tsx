import React, {
    useState,
    useEffect,
    useLayoutEffect,
    useCallback,
    useMemo,
    useRef,
    useReducer,
} from "react";
import { BranchColumn } from "./BranchColumn";
import { CommitList, type CompareVersionsRequest } from "./CommitList";
import type {
    Branch,
    Commit,
    CommitChecksSnapshot,
    CommitDetail,
    GitWorktree,
    ThemeFolderIconMap,
    ThemeIconFont,
    ThemeTreeIcon,
} from "../../types";
import type {
    BranchAction,
    BranchActionTarget,
    BranchRef,
    CommitAction,
    CommitGraphInbound,
    CommitGraphOutbound,
    WorktreeAction,
} from "../protocol/commitGraphTypes";
import type { OutboundMessage as CommitPanelOutbound } from "./commit-panel/types";
import type { CommitCompareFilesRequest, CommitCompareView } from "../protocol/commitCompare";
import type { OpenCommitFileDiffMessage } from "../protocol/commitChanges";
import { EMPTY_LOG_FILTERS, type CommitLogFilters } from "../protocol/logFilters";
import { isAppliedSearchText } from "./commit-list/logFilterModel";
import type { VsCodeApi } from "./shared/vscodeApi";
import { CommitInfoPane } from "./commit-info/CommitInfoPane";
import { openChecksTab } from "./commit-info/checks/checksTabState";
import { findCiBreakHandler } from "./commit-info/checks/ciBisect";
import { ThemeIconFontFaces } from "./shared/components/ThemeIconFontFaces";
import { JETBRAINS_UI } from "./shared/tokens";
import { useCommitGraphMessages } from "./commit-graph/useCommitGraphMessages";
import type { CommitGraphPanelAction } from "./commit-graph/types";
import { t } from "./shared/i18n";
import { RebaseDialog } from "./shared/components/RebaseDialog/RebaseDialog";
import { ReviewPromptCard, type ReviewPromptAnswer } from "./shared/components/ReviewPromptCard";
import { useRebaseDialogController } from "./shared/hooks/useRebaseDialogController";
import { resolvePaneBudget } from "./shared/paneBudget";

const MIN_BRANCH_WIDTH = 80;
const MAX_BRANCH_WIDTH = 500;
const DEFAULT_BRANCH_WIDTH = 260;
const MIN_INFO_WIDTH = 250;
const MAX_INFO_WIDTH = 760;
const DEFAULT_INFO_WIDTH = 330;
const KEYBOARD_RESIZE_STEP = 16;

interface Props {
    vscode: VsCodeApi<CommitGraphOutbound | CommitPanelOutbound, Record<string, unknown>>;
    stateKeyPrefix?: string;
    sendReady?: boolean;
}

type RebaseDialogMessage = Extract<CommitGraphInbound, { type: "showRebaseDialog" }>;

/** Builds persisted webview-state keys without adding a leading separator. */
function stateKey(prefix: string, key: string): string {
    return prefix ? `${prefix}.${key}` : key;
}

/**
 * Creates a column-resize mouse handler that clamps a single panel width and
 * cleans global drag listeners when the drag completes or the component unmounts.
 */
function useColumnDrag(
    width: number,
    setWidth: React.Dispatch<React.SetStateAction<number>>,
    min: number,
    max: number,
    invert: boolean,
): (e: React.MouseEvent) => void {
    const draggingRef = useRef(false);
    const moveRef = useRef<((ev: MouseEvent) => void) | null>(null);
    const upRef = useRef<(() => void) | null>(null);
    const widthRef = useRef(width);
    useLayoutEffect(() => {
        widthRef.current = width;
    }, [width]);

    const cleanupDrag = useCallback(() => {
        if (moveRef.current) document.removeEventListener("mousemove", moveRef.current);
        if (upRef.current) document.removeEventListener("mouseup", upRef.current);
        moveRef.current = null;
        upRef.current = null;
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        draggingRef.current = false;
    }, []);

    useEffect(() => cleanupDrag, [cleanupDrag]);

    return useCallback(
        (e: React.MouseEvent) => {
            e.preventDefault();
            cleanupDrag();
            draggingRef.current = true;
            const startX = e.clientX;
            const startWidth = widthRef.current;

            const onMouseMove = (ev: MouseEvent) => {
                if (!draggingRef.current) return;
                const delta = invert ? startX - ev.clientX : ev.clientX - startX;
                setWidth(Math.max(min, Math.min(max, startWidth + delta)));
            };

            const onMouseUp = () => {
                cleanupDrag();
            };

            moveRef.current = onMouseMove;
            upRef.current = onMouseUp;
            document.addEventListener("mousemove", onMouseMove);
            document.addEventListener("mouseup", onMouseUp);
            document.body.style.cursor = "col-resize";
            document.body.style.userSelect = "none";
        },
        [cleanupDrag, setWidth, min, max, invert],
    );
}

type CommitChecksValue = CommitChecksSnapshot | "loading";

interface CommitGraphPanelState {
    commits: Commit[];
    branches: Branch[];
    worktrees: GitWorktree[];
    selectedHash: string | null;
    selectedBranch: string | null;
    hasMore: boolean;
    filterText: string;
    selectedDetail: CommitDetail | null;
    commitDetailLoading: boolean;
    commitChecks: Map<string, CommitChecksValue>;
    branchFolderIcon?: ThemeTreeIcon;
    branchFolderExpandedIcon?: ThemeTreeIcon;
    commitFolderIcon?: ThemeTreeIcon;
    commitFolderExpandedIcon?: ThemeTreeIcon;
    commitFolderIconsByName?: ThemeFolderIconMap;
    branchFolderIconsByName?: ThemeFolderIconMap;
    iconFonts: ThemeIconFont[];
    unpushedHashes: Set<string>;
    commitChecksEnabled: boolean;
    showCiColumn: boolean;
    ciRepoKey?: string;
    /** The repository the shown rows came from; it can differ from `ciRepoKey` mid-switch. */
    pageRepoKey?: string;
    /** The same for the branch and worktree rows, which arrive in a message of their own. */
    branchesRepoKey?: string;
    /** The open "Compare with Current", or `null`. */
    compare: CommitCompareView | null;
    /** The repository of the open comparison, which Swap and Close name; its rows may be late. */
    compareRepoKey?: string;
    /** The User, Date and Paths filters, as the host last applied them. */
    logFilters: CommitLogFilters;
    /** The host's filter epoch, echoed in each filter request; unset until the host posts one. */
    logFiltersEpoch?: number;
}

const initialCommitGraphPanelState: CommitGraphPanelState = {
    commits: [],
    branches: [],
    worktrees: [],
    selectedHash: null,
    selectedBranch: null,
    hasMore: false,
    filterText: "",
    selectedDetail: null,
    commitDetailLoading: false,
    commitChecks: new Map(),
    iconFonts: [],
    unpushedHashes: new Set(),
    commitChecksEnabled: true,
    showCiColumn: false,
    compare: null,
    logFilters: EMPTY_LOG_FILTERS,
};

function commitGraphPanelReducer(
    state: CommitGraphPanelState,
    action: CommitGraphPanelAction,
): CommitGraphPanelState {
    switch (action.type) {
        case "loadCommits":
            return {
                ...state,
                commits: action.append ? [...state.commits, ...action.commits] : action.commits,
                selectedHash: action.selectedHash,
                hasMore: action.hasMore,
                unpushedHashes: new Set(action.unpushedHashes ?? []),
                pageRepoKey: action.append ? state.pageRepoKey : action.repoKey,
                // The list asks for the badges of its visible commits with every new page.
                commitChecks:
                    action.append || action.repoKey === state.pageRepoKey
                        ? state.commitChecks
                        : new Map<string, CommitChecksValue>(),
            };
        case "setBranches":
            return {
                ...state,
                branches: action.branches,
                worktrees: action.worktrees ?? [],
                branchesRepoKey: action.repoKey,
                branchFolderIcon: action.folderIcon,
                branchFolderExpandedIcon: action.folderExpandedIcon,
                branchFolderIconsByName: action.folderIconsByName,
                iconFonts: action.iconFonts ?? state.iconFonts,
                commitChecksEnabled: action.commitChecksEnabled ?? state.commitChecksEnabled,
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
                ciRepoKey: action.ciRepoKey,
            };
        case "clearCommitDetail":
            return {
                ...state,
                selectedDetail: null,
                commitDetailLoading: action.loading ?? false,
                commitFolderIcon: undefined,
                commitFolderExpandedIcon: undefined,
                commitFolderIconsByName: undefined,
                // The host has left the old repository: a menu opened on its rows no longer matches.
                ciRepoKey: action.ciRepoKey ?? state.ciRepoKey,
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
        case "setCompare": {
            const next = { ...state, compare: action.compare, compareRepoKey: action.repoKey };
            // Opening, swapping or closing replaces the rows. The old ones go now, so they are not
            // shown, paged or cherry-picked under the new banner; a count update keeps them.
            return action.reloads ? { ...next, commits: [], hasMore: false } : next;
        }
        default: {
            const exhaustive: never = action;
            return exhaustive;
        }
    }
}

/**
 * Coordinates the full commit graph webview: branch filtering, virtualized
 * commit history, detail pane updates, extension messages, and persisted column widths.
 */
// react-doctor-disable-next-line react-doctor/no-giant-component
export function CommitGraphPanel({
    vscode,
    stateKeyPrefix = "",
    sendReady = true,
    // The domain state already IS a reducer, on the next line. The five `useState` calls the
    // rule counts are the ones deliberately kept out of it: three measured pane widths, a
    // visibility flag and a request id. Folding view geometry into the domain reducer would
    // make every resize a domain action.
    // react-doctor-disable-next-line react-doctor/prefer-useReducer
}: Props): React.ReactElement {
    const [state, dispatch] = useReducer(commitGraphPanelReducer, initialCommitGraphPanelState);
    const {
        commits,
        branches,
        worktrees,
        selectedHash,
        selectedBranch,
        hasMore,
        filterText,
        selectedDetail,
        commitChecks,
        branchFolderIcon,
        branchFolderExpandedIcon,
        commitFolderIcon,
        commitFolderExpandedIcon,
        commitFolderIconsByName,
        branchFolderIconsByName,
        iconFonts,
        unpushedHashes,
        commitChecksEnabled,
        showCiColumn,
        ciRepoKey,
        pageRepoKey,
        branchesRepoKey,
        compare,
        compareRepoKey,
        logFilters,
        logFiltersEpoch,
    } = state;
    const [branchWidth, setBranchWidth] = useState(() => {
        try {
            const state = vscode.getState();
            const w = state?.[stateKey(stateKeyPrefix, "branchWidth")];
            return typeof w === "number" ? w : DEFAULT_BRANCH_WIDTH;
        } catch {
            return DEFAULT_BRANCH_WIDTH;
        }
    });
    const [infoWidth, setInfoWidth] = useState(() => {
        try {
            const state = vscode.getState();
            const w = state?.[stateKey(stateKeyPrefix, "infoWidth")];
            return typeof w === "number" ? w : DEFAULT_INFO_WIDTH;
        } catch {
            return DEFAULT_INFO_WIDTH;
        }
    });
    const shellRef = useRef<HTMLDivElement | null>(null);
    const [shellWidth, setShellWidth] = useState(0);
    // Measures before paint, and unconditionally: the pane budget treats width 0 as
    // "nothing fits", so a shell that never reports its width renders an empty panel.
    useLayoutEffect(() => {
        const node = shellRef.current;
        if (!node) return;
        const updateWidth = () => setShellWidth(node.getBoundingClientRect().width);
        updateWidth();
        if (typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(updateWidth);
        observer.observe(node);
        return () => observer.disconnect();
    }, []);
    const paneBudget = useMemo(
        () =>
            // A zero width means "not measured yet", not "nothing fits" — feeding it to the
            // resolver would hide every pane, so render the preferred layout until a real
            // measurement arrives. Environments without layout (jsdom) stay on this branch.
            shellWidth <= 0
                ? { widths: { branch: branchWidth, info: infoWidth }, hidden: [] }
                : resolvePaneBudget(
                      shellWidth,
                      [
                          { key: "branch", min: MIN_BRANCH_WIDTH, preferred: branchWidth },
                          {
                              key: "list",
                              min: 200,
                              preferred: Math.max(0, shellWidth - branchWidth - infoWidth - 8),
                          },
                          { key: "info", min: MIN_INFO_WIDTH, preferred: infoWidth },
                      ],
                      ["info", "branch"],
                      4,
                  ),
        [branchWidth, infoWidth, shellWidth],
    );
    const loadingMore = useRef(false);
    const [viewVisible, setViewVisible] = useState(true);
    const [reviewPromptRequestId, setReviewPromptRequestId] = useState<string>();
    const handleReviewPromptAnswer = useCallback(
        (answer: ReviewPromptAnswer) => {
            if (reviewPromptRequestId === undefined) return;
            setReviewPromptRequestId(undefined);
            vscode.postMessage({
                type: "reviewPromptResult",
                requestId: reviewPromptRequestId,
                ...answer,
            });
        },
        [reviewPromptRequestId, vscode],
    );
    const {
        rebaseDialog,
        handleShowRebaseDialog,
        handleRebaseDialogSubmit,
        handleRebaseDialogCancel,
    } = useRebaseDialogController<RebaseDialogMessage>((message) => vscode.postMessage(message));
    const currentBranch = useMemo(
        () => branches.find((branch) => branch.isCurrent && !branch.isRemote),
        [branches],
    );
    const currentBranchName = currentBranch?.name ?? null;
    const currentBranchHeadHash = currentBranch?.hash ?? null;
    const onDividerMouseDown = useColumnDrag(
        branchWidth,
        setBranchWidth,
        MIN_BRANCH_WIDTH,
        MAX_BRANCH_WIDTH,
        false,
    );
    const onInfoDividerMouseDown = useColumnDrag(
        infoWidth,
        setInfoWidth,
        MIN_INFO_WIDTH,
        MAX_INFO_WIDTH,
        true,
    );

    useCommitGraphMessages({
        vscode,
        dispatch,
        sendReady,
        loadingMore,
        selectedHash,
        ciRepoKey,
        setViewVisible,
        onShowRebaseDialog: handleShowRebaseDialog,
        onShowReviewPrompt: setReviewPromptRequestId,
    });

    const handleBranchDividerKeyDown = useCallback((event: React.KeyboardEvent) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const delta = event.key === "ArrowRight" ? KEYBOARD_RESIZE_STEP : -KEYBOARD_RESIZE_STEP;
        setBranchWidth((current) =>
            Math.max(MIN_BRANCH_WIDTH, Math.min(MAX_BRANCH_WIDTH, current + delta)),
        );
    }, []);

    const handleInfoDividerKeyDown = useCallback((event: React.KeyboardEvent) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const delta = event.key === "ArrowLeft" ? KEYBOARD_RESIZE_STEP : -KEYBOARD_RESIZE_STEP;
        setInfoWidth((current) =>
            Math.max(MIN_INFO_WIDTH, Math.min(MAX_INFO_WIDTH, current + delta)),
        );
    }, []);

    useEffect(() => {
        try {
            const prev = vscode.getState() ?? {};
            // False positive: vscode.setState is the VS Code webview persistence API (acquireVsCodeApi().setState),
            // not a React parent callback. CommitGraphPanel is a webview root — no React parent exists.
            // react-doctor-disable-next-line react-doctor/no-pass-data-to-parent, react-doctor/no-pass-live-state-to-parent
            vscode.setState({
                ...prev,
                [stateKey(stateKeyPrefix, "branchWidth")]: branchWidth,
                [stateKey(stateKeyPrefix, "infoWidth")]: infoWidth,
            });
        } catch {
            /* ignore persistence errors */
        }
    }, [branchWidth, infoWidth, stateKeyPrefix, vscode]);

    const handleSelectCommit = useCallback(
        (hash: string, selection?: string[]) => {
            dispatch({ type: "selectCommit", hash });
            vscode.postMessage({
                type: "selectCommit",
                hash,
                repositoryRoot: pageRepoKey,
                ...(selection && { selection }),
            });
        },
        [vscode, pageRepoKey],
    );

    const handleCompareVersions = useCallback(
        (request: CompareVersionsRequest) => {
            vscode.postMessage({
                type: "compareVersions",
                ...request,
                repositoryRoot: pageRepoKey,
            });
        },
        [vscode, pageRepoKey],
    );

    const handleFilterText = useCallback(
        (text: string) => {
            dispatch({ type: "setFilterText", text });
            if (isAppliedSearchText(text)) {
                loadingMore.current = false;
                vscode.postMessage({ type: "filterText", text });
            }
        },
        [vscode],
    );

    const handleLogFilters = useCallback(
        (filters: CommitLogFilters) => {
            if (logFiltersEpoch === undefined) return;
            dispatch({ type: "setLogFilters", filters });
            vscode.postMessage({ type: "setLogFilters", filters, epoch: logFiltersEpoch });
        },
        [vscode, logFiltersEpoch],
    );

    const handlePickLogPaths = useCallback(() => {
        if (logFiltersEpoch === undefined) return;
        vscode.postMessage({ type: "pickLogPaths", epoch: logFiltersEpoch });
    }, [vscode, logFiltersEpoch]);

    const handleLoadMore = useCallback(() => {
        if (loadingMore.current) return;
        loadingMore.current = true;
        vscode.postMessage({ type: "loadMore" });
    }, [vscode]);

    const handleSelectBranch = useCallback(
        (name: string | null) => {
            dispatch({ type: "selectBranch", branch: name });
            loadingMore.current = false;
            vscode.postMessage({ type: "filterBranch", branch: name });
        },
        [vscode],
    );

    const handleCompareWithCurrent = useCallback(
        (branch: BranchRef) => {
            loadingMore.current = false;
            vscode.postMessage({
                type: "compareWithCurrent",
                branchName: branch.name,
                isRemote: branch.isRemote,
                repositoryRoot: branchesRepoKey,
            });
        },
        [vscode, branchesRepoKey],
    );

    const handleSwapCompare = useCallback(() => {
        loadingMore.current = false;
        vscode.postMessage({ type: "swapCompare", repositoryRoot: compareRepoKey });
    }, [vscode, compareRepoKey]);

    const handleCloseCompare = useCallback(() => {
        loadingMore.current = false;
        vscode.postMessage({ type: "closeCompare", repositoryRoot: compareRepoKey });
    }, [vscode, compareRepoKey]);

    const handleCompareRequest = useCallback(
        (request: CommitCompareFilesRequest) => {
            vscode.postMessage({ ...request, repositoryRoot: compareRepoKey });
        },
        [vscode, compareRepoKey],
    );

    const handleBranchAction = useCallback(
        (action: BranchAction, branch: BranchActionTarget, seenCurrentBranch: string) => {
            vscode.postMessage({
                type: "branchAction",
                action,
                branchName: branch.name,
                isRemote: branch.isRemote,
                seenHash: branch.hash,
                seenCurrentBranch,
                repositoryRoot: branchesRepoKey,
            });
        },
        [vscode, branchesRepoKey],
    );

    const handleDeleteBranches = useCallback(
        (branches: Branch[]) => {
            vscode.postMessage({
                type: "deleteBranches",
                branches,
                repositoryRoot: branchesRepoKey,
            });
        },
        [vscode, branchesRepoKey],
    );

    const handleWorktreeAction = useCallback(
        (action: WorktreeAction, path: string) => {
            vscode.postMessage({
                type: "worktreeAction",
                action,
                path,
                repositoryRoot: branchesRepoKey,
            });
        },
        [vscode, branchesRepoKey],
    );

    const handleCommitAction = useCallback(
        (action: CommitAction, hash: string) => {
            vscode.postMessage({
                type: "commitAction",
                action,
                hash,
                repositoryRoot: pageRepoKey,
            });
        },
        [vscode, pageRepoKey],
    );

    const handleOpenDiff = useCallback(
        (request: OpenCommitFileDiffMessage) => {
            vscode.postMessage(request);
        },
        [vscode],
    );
    const handleRequestCommitChecks = useCallback(
        (hashes: string[], force = false) => {
            for (const hash of hashes) dispatch({ type: "markCommitChecksLoading", hash });
            vscode.postMessage({ type: "requestVisibleCommitChecks", hashes, force });
        },
        [vscode],
    );

    const handleOpenCommitCheckUrl = useCallback(
        (url: string) => {
            vscode.postMessage({ type: "openCommitCheckUrl", url });
        },
        [vscode],
    );
    const handleSignInForCommitChecks = useCallback(
        (host: string) => {
            vscode.postMessage({ type: "signInForCommitChecks", host });
        },
        [vscode],
    );
    return (
        <>
            <ThemeIconFontFaces fonts={iconFonts} />
            {rebaseDialog ? (
                <RebaseDialog
                    commits={rebaseDialog.commits}
                    onSubmit={handleRebaseDialogSubmit}
                    onCancel={handleRebaseDialogCancel}
                />
            ) : null}
            {reviewPromptRequestId === undefined ? null : (
                <ReviewPromptCard onAnswer={handleReviewPromptAnswer} />
            )}
            <div
                ref={shellRef}
                style={{
                    display: "flex",
                    height: "100%",
                    overflow: "hidden",
                    background: JETBRAINS_UI.color.editor,
                    color: JETBRAINS_UI.color.foreground,
                }}
            >
                {!paneBudget.hidden.includes("branch") && (
                    <div
                        style={{
                            width: paneBudget.widths.branch ?? 0,
                            flexShrink: 0,
                            overflow: "hidden",
                        }}
                    >
                        {/* Keyed: nothing selected or opened in one repository outlives its rows. */}
                        <BranchColumn
                            key={branchesRepoKey}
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
                )}

                {!paneBudget.hidden.includes("branch") && (
                    <button
                        type="button"
                        aria-label={t("a11y.resizeBranchColumn")}
                        data-testid="commit-graph-divider"
                        onMouseDown={onDividerMouseDown}
                        onKeyDown={handleBranchDividerKeyDown}
                        style={{
                            width: 4,
                            flexShrink: 0,
                            cursor: "col-resize",
                            background: JETBRAINS_UI.color.divider,
                            border: 0,
                            padding: 0,
                        }}
                    />
                )}

                <div
                    style={{
                        // The resolver already sizes the list as the leftover, so flexing to
                        // fill is equivalent once measured and still correct before that.
                        flex: 1,
                        overflow: "hidden",
                        minWidth: 0,
                    }}
                >
                    <CommitList
                        key={pageRepoKey}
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
                            commitChecksEnabled ? handleRequestCommitChecks : undefined
                        }
                        onOpenCommitCheckUrl={
                            commitChecksEnabled ? handleOpenCommitCheckUrl : undefined
                        }
                        onSignInForCommitChecks={
                            commitChecksEnabled ? handleSignInForCommitChecks : undefined
                        }
                        onOpenCommitInChecks={commitChecksEnabled ? openChecksTab : undefined}
                        onFindCiBreak={findCiBreakHandler(commitChecksEnabled, ciRepoKey)}
                        findCiBreakScope={pageRepoKey}
                        showCiColumn={showCiColumn}
                        isViewVisible={viewVisible}
                        compare={compare}
                        onSwapCompare={handleSwapCompare}
                        onCloseCompare={handleCloseCompare}
                        onCompareRequest={handleCompareRequest}
                        logFilters={logFilters}
                        onLogFiltersChange={handleLogFilters}
                        onPickLogPaths={handlePickLogPaths}
                        logFiltersEpoch={logFiltersEpoch}
                    />
                </div>

                {!paneBudget.hidden.includes("info") && (
                    <button
                        type="button"
                        aria-label={t("a11y.resizeCommitDetailsPane")}
                        data-testid="commit-info-divider"
                        onMouseDown={onInfoDividerMouseDown}
                        onKeyDown={handleInfoDividerKeyDown}
                        style={{
                            width: 4,
                            flexShrink: 0,
                            cursor: "col-resize",
                            background: JETBRAINS_UI.color.divider,
                            border: 0,
                            padding: 0,
                        }}
                    />
                )}

                {!paneBudget.hidden.includes("info") && (
                    <div
                        style={{
                            width: paneBudget.widths.info ?? 0,
                            flexShrink: 0,
                            overflow: "hidden",
                        }}
                    >
                        <CommitInfoPane
                            detail={selectedDetail}
                            loading={state.commitDetailLoading}
                            hasSelection={selectedHash !== null}
                            folderIcon={commitFolderIcon}
                            folderExpandedIcon={commitFolderExpandedIcon}
                            folderIconsByName={commitFolderIconsByName}
                            onOpenDiff={handleOpenDiff}
                            ciRepoKey={ciRepoKey}
                            commitChecksEnabled={commitChecksEnabled}
                            loadedCommits={state.commits}
                        />
                    </div>
                )}
            </div>
        </>
    );
}
