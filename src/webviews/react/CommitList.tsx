// Renders the commit graph canvas alongside a scrollable commit list.
// Layout: [Graph lanes] [Commit message + inline ref badges] [Author] [Date].
// Includes a filter bar: text search and the User, Date and Paths filters. Branch filtering is
// handled by the sidebar.

import React, {
    useCallback,
    useEffect,
    useId,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import type { Commit, CommitChecksSnapshot } from "../../types";
import { computeGraph, LANE_WIDTH, ROW_HEIGHT } from "./graph";
import { ContextMenu } from "./shared/components/ContextMenu";
import { ClearIcon, SearchIcon } from "./shared/components/Icons";
import {
    COMPARE_VERSIONS_ACTION,
    FIND_CI_BREAK_ACTION,
    getCommitMenuItems,
} from "./commit-list/commitMenu";
import type { CiLoadedCommit } from "../protocol/commitCiMessages";
import { CiColumnHeader } from "./commit-list/CiColumnCell";
import { CommitListRows } from "./commit-list/CommitListRows";
import { CompareBanner, compareViewIds } from "./commit-list/CompareBanner";
import type { CommitCompareFilesRequest, CommitCompareView } from "../protocol/commitCompare";
import { CompareFilesView } from "./commit-list/CompareFilesView";
import { tagOfHistoryFilter } from "../protocol/tags";
import type { CommitLogFilters } from "../protocol/logFilters";
import { LogFilterBar } from "./commit-list/LogFilterBar";
import {
    graphStubParents,
    isAppliedSearchText,
    listIsFiltered,
} from "./commit-list/logFilterModel";
import type { CommitSelectionModifiers } from "./commit-list/CommitRow";
import {
    ColumnResizeHandle,
    metaColumnEdgeOffset,
    useMetaColumnWidths,
} from "./commit-list/metaColumnResize";
import {
    commitHashesMatch,
    MAX_COMMIT_CHECK_RETRIES_PER_HASH,
    retryDelaysForCommitChecks,
} from "./commit-list/checksRefresh";
import { useCommitGraphCanvas } from "./commit-list/useCommitGraphCanvas";
import { isCommitAction, type CommitAction } from "../protocol/commitGraphTypes";
import { JETBRAINS_UI } from "./shared/tokens";
import { resolveLanePalette, useIsLightTheme } from "./shared/theme";
import { t } from "./shared/i18n";
import {
    BRANCH_SCOPE_STYLE,
    CHECKS_COL_WIDTH,
    ciColumnFits,
    FILTER_BAR_STYLE,
    FILTER_CLEAR_BUTTON_STYLE,
    FILTER_ICON_STYLE,
    FILTER_INPUT_CLASS,
    COMMIT_ROW_CLASS_CSS,
    FILTER_INPUT_CLASS_CSS,
    FILTER_INPUT_STYLE,
    FILTER_INPUT_WRAP_STYLE,
    LOG_FILTER_SEARCH_WRAP_STYLE,
    headerRowStyle,
    HIDDEN_LIST_BODY_STYLE,
    LOG_FILTER_LABELS_MIN_LIST_WIDTH,
    LIST_BODY_STYLE,
    METADATA_COLUMN_MARGIN,
    ROOT_STYLE,
    ROW_SIDE_PADDING,
    visibleMetaColumns,
} from "./commit-list/styles";

const MIN_PREFIX_LENGTH = 7;
const MAX_GRAPH_WIDTH = JETBRAINS_UI.graph.maxWidth;

/**
 * Allows cherry-pick actions when the graph is scoped to a non-current branch,
 * or when the current branch is unavailable and the extension must decide.
 */
// Utility export is covered by webview unit tests; moving it would only churn local imports.
// react-doctor-disable-next-line react-doctor/only-export-components
export function canCherryPickFromBranchScope(
    selectedBranch: string | null,
    currentBranchName?: string | null,
): boolean {
    return selectedBranch !== null && (!currentBranchName || selectedBranch !== currentBranchName);
}

/** The scope label over the list: the tag or branch the list shows, or every branch. */
function branchScopeLabelFor(selectedBranch: string | null): string {
    const tag = tagOfHistoryFilter(selectedBranch);
    if (tag !== undefined) return t("commit.scope.tag", { tag });
    return selectedBranch
        ? t("commit.scope.branch", { branch: selectedBranch })
        : t("commit.scope.allBranches");
}

/**
 * A comparison lists either the compared branch's own commits, which cherry-pick onto the
 * current branch, or the current branch's own commits, which are already on it.
 */
function canCherryPickListedRows(
    compare: CommitCompareView | null | undefined,
    selectedBranch: string | null,
    currentBranchName: string | null | undefined,
): boolean {
    if (compare) return compare.direction === "selected";
    return canCherryPickFromBranchScope(selectedBranch, currentBranchName);
}

/**
 * The search text the rows follow. A draft too short to search is not sent to the host, which
 * keeps listing the rows for the text applied before it.
 */
function useAppliedSearchText(filterText: string): string {
    const [applied, setApplied] = useState(filterText);
    const appliesNow = isAppliedSearchText(filterText);
    useEffect(() => {
        if (appliesNow) setApplied(filterText);
    }, [appliesNow, filterText]);
    return appliesNow ? filterText : applied;
}

/**
 * Parents the graph draws as stubs: where a compared side's history stops, and in a filtered list
 * every parent the list leaves out.
 */
function useGraphStubParents(
    commits: Commit[],
    filtered: boolean,
    compare: CommitCompareView | null | undefined,
): ReadonlySet<string> | undefined {
    const boundary = compare?.boundary;
    return useMemo(
        () => graphStubParents(commits, filtered, boundary),
        [boundary, commits, filtered],
    );
}

/** The filter bar's branch scope; hidden while comparing, which replaces the branch filter. */
function BranchScopeLabel({
    label,
    comparing,
}: {
    label: string;
    comparing: boolean;
}): React.ReactElement | null {
    if (comparing) return null;
    return (
        <span data-testid="commit-branch-scope" style={BRANCH_SCOPE_STYLE} title={label}>
            {label}
        </span>
    );
}

/** The User, Date and Paths filter buttons, for a host that applies them. */
function LogFilters({
    filters,
    listWidth,
    onChange,
    onPickPaths,
    disabled,
    epoch,
}: {
    filters: CommitLogFilters | undefined;
    /** The list's measured width; 0 before it is measured. */
    listWidth: number;
    onChange: ((filters: CommitLogFilters) => void) | undefined;
    onPickPaths: (() => void) | undefined;
    disabled: boolean | undefined;
    epoch: number | undefined;
}): React.ReactElement | null {
    if (!filters || !onChange || !onPickPaths) return null;
    return (
        <LogFilterBar
            filters={filters}
            compact={listWidth > 0 && listWidth < LOG_FILTER_LABELS_MIN_LIST_WIDTH}
            onChange={onChange}
            onPickPaths={onPickPaths}
            // A request echoes the host's epoch, which the host posts on "ready".
            disabled={disabled || epoch === undefined}
        />
    );
}

/** The search field's box, which yields further where the filter buttons stand beside it. */
function searchWrapStyle(
    filters: CommitLogFilters | undefined,
    onChange: ((filters: CommitLogFilters) => void) | undefined,
    onPickPaths: (() => void) | undefined,
): React.CSSProperties {
    return filters && onChange && onPickPaths
        ? LOG_FILTER_SEARCH_WRAP_STYLE
        : FILTER_INPUT_WRAP_STYLE;
}

/**
 * The comparison banner, on its own full-width row under the filter bar: a narrow list squeezes
 * the filter bar's right end to nothing, and the banner holds the only way out of the comparison.
 */
function CompareRow({
    compare,
    onSwapCompare,
    onCloseCompare,
    onCompareRequest,
    idPrefix,
}: {
    compare: CommitCompareView | null | undefined;
    onSwapCompare: (() => void) | undefined;
    onCloseCompare: (() => void) | undefined;
    onCompareRequest: ((request: CommitCompareFilesRequest) => void) | undefined;
    idPrefix: string;
}): React.ReactElement | null {
    if (!compare || !onSwapCompare || !onCloseCompare) return null;
    return (
        <CompareBanner
            compare={compare}
            onSwap={onSwapCompare}
            onClose={onCloseCompare}
            onShowView={
                onCompareRequest
                    ? (view) => onCompareRequest({ type: "showCompareView", view })
                    : undefined
            }
            idPrefix={idPrefix}
        />
    );
}

/**
 * A row callback only while the rows show. Rows the Files view covers drop their check badges,
 * and with them an open check popover, which is portaled over whatever shows instead.
 */
function whileRowsShow<T>(callback: T | undefined, rowsVisible: boolean): T | undefined {
    return rowsVisible ? callback : undefined;
}

/** The comparison and request channel the Files view is shown for. */
interface CompareFiles {
    compare: CommitCompareView;
    onRequest: (request: CommitCompareFilesRequest) => void;
    /** Ties the view to its tab; absent when the banner shows no tabs. */
    idPrefix: string | undefined;
}

/**
 * How the comparison's Files view changes the list: it covers the rows, which stay mounted so the
 * Log keeps its place but no longer count as shown, and hides the Log's filter bar. While the
 * banner shows the Log and Files tabs, the list body is the Log's tab panel.
 */
function compareFilesLayout({
    compare,
    onCompareRequest,
    onSwapCompare,
    onCloseCompare,
    isViewVisible,
    showSearch,
    tabsIdPrefix,
}: {
    compare: CommitCompareView | null | undefined;
    onCompareRequest: ((request: CommitCompareFilesRequest) => void) | undefined;
    onSwapCompare: (() => void) | undefined;
    onCloseCompare: (() => void) | undefined;
    isViewVisible: boolean;
    showSearch: boolean;
    tabsIdPrefix: string;
}): {
    files: CompareFiles | undefined;
    rowsVisible: boolean;
    showFilterBar: boolean;
    bodyStyle: React.CSSProperties;
    logPanel: React.HTMLAttributes<HTMLDivElement>;
} {
    // The banner shows its tabs only with both of its buttons, as `CompareRow` does.
    const idPrefix =
        compare && onCompareRequest && onSwapCompare && onCloseCompare ? tabsIdPrefix : undefined;
    const files =
        compare?.view === "files" && onCompareRequest
            ? { compare, onRequest: onCompareRequest, idPrefix }
            : undefined;
    const log = idPrefix === undefined ? undefined : compareViewIds(idPrefix, "log");
    return {
        files,
        rowsVisible: isViewVisible && !files,
        showFilterBar: showSearch && !files,
        bodyStyle: files ? HIDDEN_LIST_BODY_STYLE : LIST_BODY_STYLE,
        logPanel: log ? { role: "tabpanel", id: log.panel, "aria-labelledby": log.tab } : {},
    };
}

/** The Files view over the list body, while it is shown. */
function CompareFilesLayer({
    files,
}: {
    files: CompareFiles | undefined;
}): React.ReactElement | null {
    if (!files) return null;
    return (
        <CompareFilesView
            compare={files.compare}
            onRequest={files.onRequest}
            idPrefix={files.idPrefix}
        />
    );
}

interface Props {
    commits: Commit[];
    selectedHash: string | null;
    filterText: string;
    hasMore: boolean;
    unpushedHashes: Set<string>;
    selectedBranch: string | null;
    currentBranchName?: string | null;
    currentBranchHeadHash?: string | null;
    /**
     * Publishes the clicked row; with more than one row selected, `selection` holds every selected
     * row, top to bottom, so the details can show their changes together.
     */
    onSelectCommit: (hash: string, selection?: string[]) => void;
    onFilterText: (text: string) => void;
    onLoadMore: () => void | Promise<void>;
    onCommitAction: (action: CommitAction, hash: string) => void;
    /**
     * Compare Versions of the two selected rows; the menu offers it only when set. `hash` is the
     * row the details show, which stays selected.
     */
    onCompareVersions?: (request: CompareVersionsRequest) => void;
    onCommitHover?: (commit: Commit, event: React.MouseEvent) => void;
    onCommitUnhover?: () => void;
    commitChecks?: ReadonlyMap<string, CommitChecksSnapshot | "loading">;
    /** Requests checks for the supplied hashes; `force` bypasses the host/provider cache. */
    onRequestCommitChecks?: (hashes: string[], force?: boolean) => void;
    onOpenCommitCheckUrl?: (url: string) => void;
    onSignInForCommitChecks?: (host: string) => void;
    /** Shows the commit's Checks tab in the details pane (the row is selected first). */
    onOpenCommitInChecks?: (hash: string) => void;
    /** Starts "Find where CI broke" over the selected rows; the row menu offers it only when set. */
    onFindCiBreak?: (commits: CiLoadedCommit[], scope?: string) => void;
    /** Names where the rows came from; a menu keeps the value it opened with and hands it to `onFindCiBreak`. */
    findCiBreakScope?: string;
    showSearch?: boolean;
    showAuthorDate?: boolean;
    /**
     * Shows the CI column in place of the check badge, when it fits beside the Author and
     * Date columns the list shows without it. Off by default.
     */
    showCiColumn?: boolean;
    headerLabel?: string;
    /**
     * Host-driven visibility of the surface embedding this list. Defaults to
     * `true`. Commit-check demand is withheld and retry timers stay disarmed
     * while `false`, because `document.visibilityState` is unreliable inside a
     * VS Code webview iframe (it reports `"visible"` even when the view/tab is
     * hidden). Hosts forward real `WebviewView`/`WebviewPanel` visibility.
     */
    isViewVisible?: boolean;
    /**
     * "Compare with Current": the open comparison, shown in place of the branch-scope label.
     * The list then holds one side's own commits; parents where that side's history stops are
     * drawn as stubs.
     */
    compare?: CommitCompareView | null;
    onSwapCompare?: () => void;
    onCloseCompare?: () => void;
    /**
     * Sends the comparison's Log/Files switch and the Files view's requests to the host, which
     * adds the comparison's repository. The Log and Files tabs show only when set.
     */
    onCompareRequest?: (request: CommitCompareFilesRequest) => void;
    /** The User, Date and Paths filters the host applies; the filter bar shows them when set. */
    logFilters?: CommitLogFilters;
    /** Asks the host for other filters; the User, Date and Paths buttons are hidden without it. */
    onLogFiltersChange?: (filters: CommitLogFilters) => void;
    /** Opens the host's file and folder picker for the Paths filter. */
    onPickLogPaths?: () => void;
    /** Greys out the User, Date and Paths buttons, such as while no repository is selected. */
    logFiltersDisabled?: boolean;
    /**
     * The host's filter epoch; the buttons stay disabled until it arrives, and a new one closes
     * any filter menu or form left open.
     */
    logFiltersEpoch?: number;
}

/** The two rows Compare Versions compares, and the row the details show meanwhile. */
export interface CompareVersionsRequest {
    hash: string;
    /** The lower row, the left side. */
    older: string;
    /** The upper row, the right side. */
    newer: string;
}

type RetryAttempt = {
    state: CommitChecksSnapshot["state"];
    attempt: number;
    /** Cumulative fires across ladder resets; survives a state flap so retries still stop. */
    total: number;
};

type CommitContextMenu = {
    x: number;
    y: number;
    commit: Commit;
    selectedHashes: ReadonlySet<string>;
    /** The selected rows and the scope as the menu opened; a page that replaces the list cannot change them. */
    ciRange: CiLoadedCommit[];
    ciScope: string | undefined;
    /** The two selected rows, upper first, when exactly two are selected. */
    versions: readonly [newer: string, older: string] | undefined;
};

/** The selected rows top to bottom, when there are several; one row needs no list. */
function listedSelection(commits: Commit[], selected: ReadonlySet<string>): string[] | undefined {
    if (selected.size < 2) return undefined;
    return commits.flatMap((commit) => (selected.has(commit.hash) ? [commit.hash] : []));
}

/** Returns the selected displayed row nearest to a removed primary row. */
function nearestSelectedHash(
    commits: Commit[],
    selectedHashes: ReadonlySet<string>,
    removedIndex: number,
): string | null {
    let nearest: { hash: string; distance: number; index: number } | null = null;
    for (let index = 0; index < commits.length; index += 1) {
        const commit = commits[index];
        if (!commit || !selectedHashes.has(commit.hash)) continue;
        const distance = Math.abs(index - removedIndex);
        if (
            !nearest ||
            distance < nearest.distance ||
            (distance === nearest.distance && index < nearest.index)
        ) {
            nearest = { hash: commit.hash, distance, index };
        }
    }
    return nearest?.hash ?? null;
}

/** Compare Versions needs a host that compares and exactly two rows. */
function offersCompareVersions(
    onCompareVersions: unknown,
    menu: Pick<CommitContextMenu, "versions">,
): boolean {
    return onCompareVersions !== undefined && menu.versions !== undefined;
}

/** "Find where CI broke" needs a host that runs it and a range of rows. */
function offersFindCiBreak(onFindCiBreak: unknown, selectedCommits: readonly unknown[]): boolean {
    return onFindCiBreak !== undefined && selectedCommits.length > 1;
}

/**
 * Allows multi-row squash only for an unpushed, non-merge parent chain beginning
 * at current HEAD. Unselected commits from other branches may appear between it.
 */
function isSquashSelectionEligible(
    selectedCommits: Commit[],
    currentBranchHeadHash: string | null | undefined,
    isUnpushedCommit: (hash: string) => boolean,
): boolean {
    if (selectedCommits.length <= 1) return true;
    if (!currentBranchHeadHash) return false;
    const selectedHead = selectedCommits[0];
    if (!selectedHead || !commitHashesMatch(selectedHead.hash, currentBranchHeadHash)) return false;
    return selectedCommits.every((commit, index) => {
        if (!isUnpushedCommit(commit.hash) || commit.parentHashes.length > 1) {
            return false;
        }
        if (index === 0) return true;
        const previousCommit = selectedCommits[index - 1];
        const expectedParentHash =
            previousCommit?.parentHashes.length === 1 ? previousCommit.parentHashes[0] : undefined;
        return Boolean(expectedParentHash && commitHashesMatch(commit.hash, expectedParentHash));
    });
}

/**
 * Renders a virtualized commit list with an aligned canvas lane graph, optional
 * search chrome, branch-scope context actions, and incremental load-more support.
 * Commit-check demand tracks only the exact viewport and is cleared while the
 * host reports the surface hidden (`isViewVisible === false`), while the
 * comparison's Files view covers the rows, or when the surface unmounts.
 * Pending snapshots and a pushed current HEAD use bounded retry schedules.
 */
// react-doctor-disable-next-line react-doctor/no-giant-component, react-doctor/no-many-boolean-props, react-doctor/no-high-complexity-react-function -- The virtualized list intentionally owns graph, viewport, and retry orchestration.
export function CommitList({
    commits,
    selectedHash,
    filterText,
    hasMore,
    unpushedHashes,
    selectedBranch,
    currentBranchName,
    currentBranchHeadHash,
    onSelectCommit,
    onFilterText,
    onLoadMore,
    onCommitAction,
    onCompareVersions,
    onCommitHover,
    onCommitUnhover,
    commitChecks,
    onRequestCommitChecks,
    onOpenCommitCheckUrl,
    onSignInForCommitChecks,
    onOpenCommitInChecks,
    onFindCiBreak,
    findCiBreakScope,
    showSearch = true,
    showAuthorDate = true,
    showCiColumn,
    headerLabel,
    isViewVisible = true,
    compare,
    onSwapCompare,
    onCloseCompare,
    onCompareRequest,
    logFilters,
    onLogFiltersChange,
    onPickLogPaths,
    logFiltersDisabled,
    logFiltersEpoch,
}: Props): React.ReactElement {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const viewportRef = useRef<HTMLDivElement | null>(null);
    const viewportResizeObserverRef = useRef<ResizeObserver | null>(null);
    const [contextMenu, setContextMenu] = useState<CommitContextMenu | null>(null);
    const [selectedHashes, setSelectedHashes] = useState<ReadonlySet<string>>(() =>
        selectedHash ? new Set([selectedHash]) : new Set(),
    );
    const selectionAnchorHashRef = useRef<string | null>(selectedHash);
    const requestedPrimaryHashRef = useRef<string | null>(null);
    const [scrollTop, setScrollTop] = useState(0);
    const [viewportHeight, setViewportHeight] = useState(0);
    const [viewportWidth, setViewportWidth] = useState(0);
    const isLoadingMoreRef = useRef(false);
    const retryTimerRef = useRef<number | null>(null);
    // Keep cleanup wired to the latest callback without turning callback replacement into an event.
    // react-doctor-disable-next-line react-doctor/no-event-handler
    const onRequestCommitChecksRef = useRef(onRequestCommitChecks);
    // react-doctor-disable-next-line react-doctor/rerender-lazy-ref-init
    const checkRetryAttempts = useRef(new Map<string, RetryAttempt>());
    const compareTabsId = useId();
    const { files, rowsVisible, showFilterBar, bodyStyle, logPanel } = compareFilesLayout({
        compare,
        onCompareRequest,
        onSwapCompare,
        onCloseCompare,
        isViewVisible,
        showSearch,
        tabsIdPrefix: compareTabsId,
    });
    const filesShown = files !== undefined;
    // A commit's menu belongs to the Log; it must not stay open over the Files view.
    useEffect(() => {
        if (filesShown) setContextMenu(null);
    }, [filesShown]);

    const isLightTheme = useIsLightTheme();
    const lanePalette = useMemo(() => resolveLanePalette(isLightTheme), [isLightTheme]);
    const appliedSearchText = useAppliedSearchText(filterText);
    const stubParents = useGraphStubParents(
        commits,
        listIsFiltered(appliedSearchText, logFilters),
        compare,
    );
    const graphRows = useMemo(
        () => computeGraph(commits, lanePalette, stubParents),
        [commits, lanePalette, stubParents],
    );
    const maxCols = useMemo(
        () => graphRows.reduce((max, row) => Math.max(max, row.numColumns), 1),
        [graphRows],
    );
    const graphWidth = Math.min(maxCols * LANE_WIDTH + 12, MAX_GRAPH_WIDTH);

    useCommitGraphCanvas({
        canvasRef,
        viewportRef,
        rows: graphRows,
        graphWidth,
    });

    const setViewportNode = useCallback((node: HTMLDivElement | null) => {
        viewportResizeObserverRef.current?.disconnect();
        viewportResizeObserverRef.current = null;
        viewportRef.current = node;
        if (!node) return;

        const updateViewport = () => {
            setViewportHeight(node.clientHeight);
            setViewportWidth(node.getBoundingClientRect().width);
        };
        setViewportHeight(node.clientHeight);

        const observer = new ResizeObserver(updateViewport);
        // react-doctor-disable-next-line react-doctor/effect-needs-cleanup -- ref replacement disconnects the prior observer and unmount cleanup disconnects the final observer.
        observer.observe(node);
        viewportResizeObserverRef.current = observer;
    }, []);

    useLayoutEffect(() => {
        const node = viewportRef.current;
        if (!node) return;
        setViewportWidth(node.getBoundingClientRect().width);
    }, []);

    useEffect(() => () => viewportResizeObserverRef.current?.disconnect(), []);

    const unpushedLookup = useMemo(() => {
        const exact = new Set(unpushedHashes);
        const prefixes = new Set<string>();
        // Build prefix lookup so truncated hashes match full hashes (and vice versa).
        for (const hash of unpushedHashes) {
            const start = Math.min(MIN_PREFIX_LENGTH, hash.length);
            for (let i = start; i <= hash.length; i++) {
                prefixes.add(hash.slice(0, i));
            }
        }
        return { exact, prefixes };
    }, [unpushedHashes]);

    const isUnpushedCommit = useCallback(
        (hash: string): boolean => {
            if (unpushedLookup.prefixes.has(hash)) return true;
            const start = Math.min(MIN_PREFIX_LENGTH, hash.length);
            for (let i = start; i <= hash.length; i++) {
                if (unpushedLookup.exact.has(hash.slice(0, i))) return true;
            }
            return false;
        },
        [unpushedLookup],
    );

    useEffect(() => {
        if (requestedPrimaryHashRef.current === selectedHash) {
            requestedPrimaryHashRef.current = null;
            return;
        }
        selectionAnchorHashRef.current = selectedHash;
        // react-doctor-disable-next-line react-doctor/no-derived-state -- Host owns the primary detail identity; local state separately owns multi-row membership and must reset only for external primary changes.
        setSelectedHashes(selectedHash ? new Set([selectedHash]) : new Set());
    }, [selectedHash]);

    /**
     * Publishes one primary detail identity, and the rows selected with it, without replacing local
     * group membership.
     */
    const publishPrimaryHash = useCallback(
        (hash: string, selected: ReadonlySet<string>) => {
            // The same row again changes no prop, so nothing would consume a marker set for it.
            if (hash !== selectedHash) requestedPrimaryHashRef.current = hash;
            const selection = listedSelection(commits, selected);
            if (selection) onSelectCommit(hash, selection);
            else onSelectCommit(hash);
        },
        [commits, onSelectCommit, selectedHash],
    );

    /** Applies plain, toggle, or anchored-range selection to the displayed commit order. */
    const handleRowSelect = useCallback(
        (hash: string, modifiers: CommitSelectionModifiers = { toggle: false, range: false }) => {
            const selectedIndex = commits.findIndex((commit) => commit.hash === hash);
            const anchorIndex = commits.findIndex(
                (commit) => commit.hash === selectionAnchorHashRef.current,
            );

            if (modifiers.range && selectedIndex >= 0 && anchorIndex >= 0) {
                const start = Math.min(anchorIndex, selectedIndex);
                const end = Math.max(anchorIndex, selectedIndex);
                const range = new Set(commits.slice(start, end + 1).map((commit) => commit.hash));
                setSelectedHashes(range);
                publishPrimaryHash(hash, range);
                return;
            }

            if (modifiers.toggle) {
                const next = new Set(selectedHashes);
                if (next.has(hash)) {
                    if (next.size === 1) return;
                    next.delete(hash);
                    setSelectedHashes(next);
                    // The details show the selected rows together, so they follow every change.
                    const primaryHash =
                        selectedHash === hash
                            ? nearestSelectedHash(commits, next, selectedIndex)
                            : selectedHash;
                    if (primaryHash) publishPrimaryHash(primaryHash, next);
                    return;
                }
                next.add(hash);
                setSelectedHashes(next);
                publishPrimaryHash(hash, next);
                return;
            }

            selectionAnchorHashRef.current = hash;
            const single = new Set([hash]);
            setSelectedHashes(single);
            publishPrimaryHash(hash, single);
        },
        [commits, publishPrimaryHash, selectedHash, selectedHashes],
    );

    /** Opens a group menu for selected rows and collapses unselected-row context clicks. */
    const handleRowContextMenu = useCallback(
        (event: React.MouseEvent, commit: Commit) => {
            event.preventDefault();
            let menuSelectedHashes = selectedHashes;
            if (!selectedHashes.has(commit.hash)) {
                menuSelectedHashes = new Set([commit.hash]);
                selectionAnchorHashRef.current = commit.hash;
                setSelectedHashes(menuSelectedHashes);
                publishPrimaryHash(commit.hash, menuSelectedHashes);
            }
            const selectedRows = commits.filter((row) => menuSelectedHashes.has(row.hash));
            setContextMenu({
                x: event.clientX,
                y: event.clientY,
                commit,
                selectedHashes: menuSelectedHashes,
                ciRange: selectedRows.map((row) => ({ hash: row.hash, parents: row.parentHashes })),
                ciScope: findCiBreakScope,
                versions:
                    selectedRows.length === 2
                        ? [selectedRows[0].hash, selectedRows[1].hash]
                        : undefined,
            });
        },
        [commits, findCiBreakScope, publishPrimaryHash, selectedHashes],
    );

    const closeContextMenu = useCallback(() => setContextMenu(null), []);

    const contextMenuSelectedCommits = useMemo(
        () =>
            contextMenu
                ? commits.filter((commit) => contextMenu.selectedHashes.has(commit.hash))
                : [],
        [commits, contextMenu],
    );
    const isMultiCommitContext = contextMenuSelectedCommits.length > 1;
    const canSquashSelectedCommits = isSquashSelectionEligible(
        contextMenuSelectedCommits,
        currentBranchHeadHash,
        isUnpushedCommit,
    );
    const squashTargetHash = isMultiCommitContext
        ? contextMenuSelectedCommits[contextMenuSelectedCommits.length - 1]?.hash
        : contextMenu?.commit.hash;

    /** Routes multi-row squash through its oldest selected hash; all other actions stay row-based. */
    const handleContextMenuAction = useCallback(
        (action: string) => {
            if (!contextMenu) return;
            if (action === FIND_CI_BREAK_ACTION) {
                onFindCiBreak?.(contextMenu.ciRange, contextMenu.ciScope);
                return;
            }
            if (action === COMPARE_VERSIONS_ACTION) {
                if (!contextMenu.versions) return;
                const [newer, older] = contextMenu.versions;
                onCompareVersions?.({ hash: selectedHash ?? newer, older, newer });
                return;
            }
            if (!isCommitAction(action)) return;
            onCommitAction(
                action,
                action === "squashCommits" && squashTargetHash
                    ? squashTargetHash
                    : contextMenu.commit.hash,
            );
        },
        [
            contextMenu,
            onCommitAction,
            onCompareVersions,
            onFindCiBreak,
            selectedHash,
            squashTargetHash,
        ],
    );

    const handleScroll = useCallback(
        (event: React.UIEvent<HTMLDivElement>) => {
            const el = event.currentTarget;
            setScrollTop(el.scrollTop);
            if (
                hasMore &&
                !isLoadingMoreRef.current &&
                el.scrollTop + el.clientHeight >= el.scrollHeight - 100
            ) {
                isLoadingMoreRef.current = true;
                Promise.resolve(onLoadMore())
                    .catch(() => undefined)
                    .finally(() => {
                        isLoadingMoreRef.current = false;
                    });
            }
        },
        [hasMore, onLoadMore],
    );

    const visibleRange = useMemo(() => {
        if (commits.length === 0) {
            return { start: 0, end: 0 };
        }
        const overscan = 8;
        const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - overscan);
        const end = Math.min(
            commits.length,
            Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + overscan,
        );
        return { start, end };
    }, [commits.length, scrollTop, viewportHeight]);

    const renderedCommits = useMemo(
        () => commits.slice(visibleRange.start, visibleRange.end),
        [commits, visibleRange.end, visibleRange.start],
    );

    const requestRange = useMemo(() => {
        if (commits.length === 0) return { start: 0, end: 0 };
        const effectiveHeight = Math.max(ROW_HEIGHT, viewportHeight);
        return {
            start: Math.max(0, Math.floor(scrollTop / ROW_HEIGHT)),
            end: Math.min(commits.length, Math.ceil((scrollTop + effectiveHeight) / ROW_HEIGHT)),
        };
    }, [commits.length, scrollTop, viewportHeight]);

    const showChecksColumn =
        showAuthorDate && Boolean(onRequestCommitChecks && onOpenCommitCheckUrl);
    const metaAvailableWidth = viewportWidth - graphWidth - ROW_SIDE_PADDING - 2;
    const {
        widths: metaWidths,
        resizing: resizingColumn,
        startResize: startColumnResize,
        nudgeColumn,
        resetColumn,
    } = useMetaColumnWidths(metaAvailableWidth, showChecksColumn);
    const measuredMetaColumns = visibleMetaColumns(
        metaAvailableWidth,
        showChecksColumn,
        metaWidths,
    );
    const showAuthor = showAuthorDate && measuredMetaColumns.author;
    const showDate = showAuthorDate && measuredMetaColumns.date;
    // The CI column replaces the badge only where it fits beside the columns shown without it.
    const showCiCell = ciColumnFits(
        Boolean(showCiColumn && onRequestCommitChecks),
        metaAvailableWidth,
        metaWidths,
        { author: showAuthor, date: showDate },
    );
    const showBadgeColumn = showChecksColumn && !showCiCell;
    // Centred on the divider: the 2px guide straddles the column's left edge.
    const resizeGuideRight =
        resizingColumn === null
            ? null
            : metaColumnEdgeOffset(
                  resizingColumn,
                  metaWidths,
                  showDate,
                  showBadgeColumn,
                  ROW_SIDE_PADDING,
              ) - 1;

    const requestedCommitHashes = useMemo(
        () =>
            Array.from(
                new Set(
                    commits
                        .slice(requestRange.start, requestRange.end)
                        .map((commit) => commit.hash),
                ),
            ),
        [commits, requestRange.end, requestRange.start],
    );

    useEffect(() => {
        const previousCallback = onRequestCommitChecksRef.current;
        if (previousCallback && !onRequestCommitChecks) previousCallback([], false);
        onRequestCommitChecksRef.current = onRequestCommitChecks;
    }, [onRequestCommitChecks]);

    // Replaces this surface's exact-viewport demand whenever the viewport changes
    // or host visibility flips. Withholds demand (posts []) while hidden; the
    // retry effect below clears any armed timer via its cleanup on the same flip.
    // react-doctor-disable-next-line react-doctor/no-effect-event-handler, react-doctor/exhaustive-deps
    useEffect(() => {
        if (!onRequestCommitChecks) return;
        // react-doctor-disable-next-line react-doctor/no-prop-callback-in-effect, react-doctor/no-pass-live-state-to-parent, react-doctor/no-pass-data-to-parent
        onRequestCommitChecks(rowsVisible ? requestedCommitHashes : [], false);
    }, [onRequestCommitChecks, requestedCommitHashes, rowsVisible]);

    useEffect(
        () => () => {
            onRequestCommitChecksRef.current?.([], false);
        },
        [],
    );

    // Retry scheduling is bounded per visible hash and never publishes hidden demand.
    // react-doctor-disable-next-line react-doctor/no-effect-event-handler, react-doctor/exhaustive-deps
    useEffect(() => {
        if (!onRequestCommitChecks || !rowsVisible) return;

        /** Arms one timer for the earliest remaining interval and advances only due hashes. */
        const scheduleNextRetry = (): void => {
            let nextDelay: number | undefined;

            for (const hash of requestedCommitHashes) {
                const snapshot = commitChecks?.get(hash);
                if (!snapshot || snapshot === "loading") {
                    checkRetryAttempts.current.delete(hash);
                    continue;
                }

                const schedule = retryDelaysForCommitChecks(snapshot, {
                    isCurrentHead:
                        currentBranchHeadHash !== null &&
                        currentBranchHeadHash !== undefined &&
                        commitHashesMatch(hash, currentBranchHeadHash),
                    isUnpushed: isUnpushedCommit(hash),
                });
                if (schedule.length === 0) {
                    checkRetryAttempts.current.delete(hash);
                    continue;
                }

                const previous = checkRetryAttempts.current.get(hash);
                const attempt =
                    previous?.state === snapshot.state
                        ? previous
                        : {
                              state: snapshot.state,
                              attempt: 0,
                              // A flapping state (pending -> none -> pending) must not
                              // re-arm rung 0 forever: carry the total across ladder resets.
                              total: previous?.total ?? 0,
                          };
                checkRetryAttempts.current.set(hash, attempt);
                // Exhausted: keep the entry (so a later flap can't reset `total` back to
                // 0 and re-arm the loop) but stop contributing a delay for this hash.
                if (attempt.total >= MAX_COMMIT_CHECK_RETRIES_PER_HASH) continue;
                const delay = schedule[attempt.attempt];
                if (delay !== undefined && (nextDelay === undefined || delay < nextDelay)) {
                    nextDelay = delay;
                }
            }

            if (nextDelay === undefined) return;
            const dueDelay = nextDelay;
            const timer = window.setTimeout(() => {
                if (retryTimerRef.current === timer) retryTimerRef.current = null;

                const dueHashes: string[] = [];
                for (const hash of requestedCommitHashes) {
                    const snapshot = commitChecks?.get(hash);
                    if (!snapshot || snapshot === "loading") continue;
                    const attempt = checkRetryAttempts.current.get(hash);
                    if (!attempt || attempt.state !== snapshot.state) continue;
                    // Mirrors the exhaustion check in scheduleNextRetry: without it, a
                    // hash exhausted by one ladder could still fire here if its stale
                    // rung happened to share `dueDelay` with a different hash's rung.
                    if (attempt.total >= MAX_COMMIT_CHECK_RETRIES_PER_HASH) continue;
                    const schedule = retryDelaysForCommitChecks(snapshot, {
                        isCurrentHead:
                            currentBranchHeadHash !== null &&
                            currentBranchHeadHash !== undefined &&
                            commitHashesMatch(hash, currentBranchHeadHash),
                        isUnpushed: isUnpushedCommit(hash),
                    });
                    if (schedule[attempt.attempt] !== dueDelay) continue;
                    checkRetryAttempts.current.set(hash, {
                        state: snapshot.state,
                        attempt: attempt.attempt + 1,
                        total: attempt.total + 1,
                    });
                    dueHashes.push(hash);
                }

                if (dueHashes.length > 0) onRequestCommitChecks(dueHashes, true);
                scheduleNextRetry();
            }, dueDelay);
            retryTimerRef.current = timer;
        };

        // Retry timing derives from current snapshots; it is not parent-state synchronization.
        // react-doctor-disable-next-line react-doctor/no-pass-live-state-to-parent
        scheduleNextRetry();
        return () => {
            if (retryTimerRef.current !== null) {
                window.clearTimeout(retryTimerRef.current);
                retryTimerRef.current = null;
            }
        };
    }, [
        commitChecks,
        currentBranchHeadHash,
        rowsVisible,
        isUnpushedCommit,
        onRequestCommitChecks,
        requestedCommitHashes,
    ]);

    /** Keeps row-triggered loading aligned with viewport demand or a single forced refresh. */
    const handleRequestCommitChecksFromRow = useCallback(
        (hash: string, force?: boolean) => {
            if (force) {
                onRequestCommitChecks?.([hash], true);
                return;
            }
            onRequestCommitChecks?.(requestedCommitHashes, false);
        },
        [onRequestCommitChecks, requestedCommitHashes],
    );

    const branchScopeLabel = branchScopeLabelFor(selectedBranch);
    const canCherryPickFromSelectedScope = canCherryPickListedRows(
        compare,
        selectedBranch,
        currentBranchName,
    );

    return (
        <div style={ROOT_STYLE}>
            <style>{COMMIT_ROW_CLASS_CSS}</style>
            {/* The search and the log filters apply to the Log view only. */}
            {showFilterBar ? (
                <div style={FILTER_BAR_STYLE}>
                    <style>{FILTER_INPUT_CLASS_CSS}</style>
                    <SearchIcon size={16} style={FILTER_ICON_STYLE} />
                    <div style={searchWrapStyle(logFilters, onLogFiltersChange, onPickLogPaths)}>
                        <input
                            type="text"
                            className={FILTER_INPUT_CLASS}
                            aria-label={t("commit.search.placeholder")}
                            placeholder={t("commit.search.placeholder")}
                            value={filterText}
                            onChange={(event) => onFilterText(event.target.value)}
                            style={FILTER_INPUT_STYLE}
                        />
                        {filterText.length > 0 && (
                            <button
                                type="button"
                                aria-label={t("commit.search.clear")}
                                title={t("commit.search.clear")}
                                onClick={() => onFilterText("")}
                                style={FILTER_CLEAR_BUTTON_STYLE}
                            >
                                <ClearIcon size={12} />
                            </button>
                        )}
                    </div>
                    <LogFilters
                        // A menu chosen from after a repository switch would add to the new one.
                        key={logFiltersEpoch}
                        filters={logFilters}
                        listWidth={viewportWidth}
                        onChange={onLogFiltersChange}
                        onPickPaths={onPickLogPaths}
                        disabled={logFiltersDisabled}
                        epoch={logFiltersEpoch}
                    />
                    <BranchScopeLabel label={branchScopeLabel} comparing={compare != null} />
                </div>
            ) : null}
            <CompareRow
                compare={compare}
                onSwapCompare={onSwapCompare}
                onCloseCompare={onCloseCompare}
                onCompareRequest={onCompareRequest}
                idPrefix={compareTabsId}
            />

            <div style={bodyStyle} {...logPanel}>
                {resizingColumn !== null && resizeGuideRight !== null ? (
                    <div
                        className="commit-column-guide"
                        data-testid="commit-column-guide"
                        aria-hidden="true"
                        style={{ right: resizeGuideRight }}
                    />
                ) : null}
                {headerLabel ? null : (
                    <div data-testid="commit-list-header" style={headerRowStyle(graphWidth)}>
                        <span style={{ flex: 1 }}>{t("commit.list.header.commit")}</span>
                        <CiColumnHeader shown={showCiCell} beforeAuthor={showAuthor} />
                        {showAuthor && (
                            <span
                                style={{
                                    width: metaWidths.author,
                                    textAlign: "right",
                                    position: "relative",
                                }}
                            >
                                <ColumnResizeHandle
                                    column="author"
                                    label={t("commit.list.header.author")}
                                    active={resizingColumn === "author"}
                                    onResizeStart={startColumnResize}
                                    onNudge={nudgeColumn}
                                    onReset={resetColumn}
                                />
                                {t("commit.list.header.author")}
                            </span>
                        )}
                        {showDate && (
                            <span
                                style={{
                                    width: metaWidths.date,
                                    textAlign: "right",
                                    marginLeft: METADATA_COLUMN_MARGIN,
                                    position: "relative",
                                }}
                            >
                                <ColumnResizeHandle
                                    column="date"
                                    label={t("commit.list.header.date")}
                                    active={resizingColumn === "date"}
                                    onResizeStart={startColumnResize}
                                    onNudge={nudgeColumn}
                                    onReset={resetColumn}
                                />
                                {t("commit.list.header.date")}
                            </span>
                        )}
                        {showBadgeColumn ? (
                            <span
                                style={{
                                    width: CHECKS_COL_WIDTH,
                                    marginLeft: METADATA_COLUMN_MARGIN,
                                }}
                            />
                        ) : null}
                    </div>
                )}

                <CommitListRows
                    commits={commits}
                    visibleCommits={renderedCommits}
                    visibleRange={visibleRange}
                    graphWidth={graphWidth}
                    graphRows={graphRows}
                    canvasRef={canvasRef}
                    setViewportNode={setViewportNode}
                    selectedHash={selectedHash}
                    selectedHashes={selectedHashes}
                    unpushedHashes={unpushedHashes}
                    isUnpushedCommit={isUnpushedCommit}
                    hasMore={hasMore}
                    showAuthor={showAuthor}
                    showDate={showDate}
                    metaWidths={metaWidths}
                    showCiColumn={showCiCell}
                    commitChecks={commitChecks}
                    onSelectCommit={handleRowSelect}
                    onRequestCommitChecks={whileRowsShow(
                        onRequestCommitChecks ? handleRequestCommitChecksFromRow : undefined,
                        rowsVisible,
                    )}
                    onOpenCommitCheckUrl={onOpenCommitCheckUrl}
                    onSignInForCommitChecks={onSignInForCommitChecks}
                    onOpenCommitInChecks={onOpenCommitInChecks}
                    onCommitHover={onCommitHover}
                    onCommitUnhover={onCommitUnhover}
                    onRowContextMenu={handleRowContextMenu}
                    onScroll={handleScroll}
                />
                <CompareFilesLayer files={files} />
            </div>

            {contextMenu && (
                <ContextMenu
                    x={contextMenu.x}
                    y={contextMenu.y}
                    items={getCommitMenuItems(
                        contextMenu.commit,
                        isUnpushedCommit(contextMenu.commit.hash),
                        canCherryPickFromSelectedScope,
                        canSquashSelectedCommits,
                        offersFindCiBreak(onFindCiBreak, contextMenu.ciRange),
                        offersCompareVersions(onCompareVersions, contextMenu),
                    )}
                    onSelect={handleContextMenuAction}
                    onClose={closeContextMenu}
                    minWidth={320}
                />
            )}
        </div>
    );
}
