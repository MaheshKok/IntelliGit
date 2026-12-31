// Renders a branch tree inside the commit graph webview panel, to the left of the graph.
// Shows HEAD, local branches grouped by prefix, remote branches grouped by remote, and tags.
// Clicking a branch or tag filters the graph. Right-click shows context menu with git actions.

import React, { useMemo, useCallback, useEffect, useReducer } from "react";
import type { Branch, GitWorktree, ThemeFolderIconMap, ThemeTreeIcon } from "../../types";
import {
    isBranchAction,
    isBranchViewAction,
    isWorktreeAction,
    type BranchAction,
    type BranchActionTarget,
    type BranchMenuAction,
    type BranchRef,
    type WorktreeAction,
} from "../protocol/commitGraphTypes";
import { MAX_TAG_WINDOW, TAG_WINDOW_SIZE } from "../protocol/tags";
import { ContextMenu } from "./shared/components/ContextMenu";
import {
    getBranchMenuItems,
    getBulkBranchMenuItems,
    getTagMenuItems,
    getWorktreeMenuItems,
    parseUpstreamBranchAction,
} from "./branch-column/menu";
import {
    branchHistoryName,
    branchKey,
    buildPrefixTree,
    buildRemoteGroups,
} from "./branch-column/treeModel";
import { BranchColumnSections } from "./branch-column/BranchColumnSections";
import { BranchSearchBar } from "./branch-column/components/BranchSearchBar";
import { TagSection } from "./branch-column/components/TagSection";
import { useBranchTags } from "./branch-column/useBranchTags";
import { useTagRowHandlers, type TagContextMenuState } from "./branch-column/useTagRowHandlers";
import { computeAnchorPosition } from "./branch-column/menuAnchor";
import { getVsCodeApi } from "./shared/vscodeApi";
import { useBranchRowKeyboard } from "./branch-column/useBranchRowKeyboard";
import { BRANCH_ROW_CLASS_CSS, PANEL_STYLE } from "./branch-column/styles";
import { NATIVE_ORANGE_CSS } from "./shared/tokens";

interface Props {
    branches: Branch[];
    worktrees?: GitWorktree[];
    selectedBranch: string | null;
    onSelectBranch: (name: string | null) => void;
    /**
     * Receives the branch's kind, since a local branch may share a remote branch's short name, and
     * the commit its row showed, and the current branch the menu named, empty for a detached HEAD.
     */
    onBranchAction: (
        action: BranchAction,
        branch: BranchActionTarget,
        seenCurrentBranch: string,
    ) => void;
    /** "Compare with Current" is a graph view, so it goes to the graph host, not to a command. */
    onCompareWithCurrent: (branch: BranchRef) => void;
    onDeleteBranches?: (branches: Branch[]) => void;
    onWorktreeAction?: (action: WorktreeAction, path: string) => void;
    folderIcon?: ThemeTreeIcon;
    folderExpandedIcon?: ThemeTreeIcon;
    folderIconsByName?: ThemeFolderIconMap;
}

interface BranchColumnPersistState {
    branchFilter: string;
    expandedSections: string[];
    expandedFolders: string[];
}

interface CommitGraphViewState {
    branchColumn?: BranchColumnPersistState;
}

const DEFAULT_EXPANDED_SECTIONS = ["local", "remote", "worktrees"];
const DEFAULT_WORKTREES: GitWorktree[] = [];

interface BranchContextMenuState {
    x: number;
    y: number;
    branch: Branch;
    branches?: Branch[];
    /** Opened from the keyboard, so focus moves into the menu and back afterwards. */
    fromKeyboard?: boolean;
}

interface WorktreeContextMenuState {
    x: number;
    y: number;
    worktree: GitWorktree;
    fromKeyboard?: boolean;
}

interface BranchColumnState {
    branchFilter: string;
    expandedSections: Set<string>;
    expandedFolders: Set<string>;
    contextMenu: BranchContextMenuState | null;
    worktreeContextMenu: WorktreeContextMenuState | null;
    tagContextMenu: TagContextMenuState | null;
    /** `branchKey`s of the command/ctrl-selected rows. */
    selectedBranchKeys: Set<string>;
    /** How many matching tags the Tags section shows; Show More adds a window. */
    tagLimit: number;
}

type BranchColumnAction =
    | { type: "setBranchFilter"; value: string }
    | { type: "toggleSection"; key: string }
    | { type: "toggleFolder"; key: string }
    | { type: "toggleSelectedBranch"; key: string }
    | { type: "clearSelectedBranches" }
    | { type: "openBranchContextMenu"; menu: BranchContextMenuState }
    | { type: "openWorktreeContextMenu"; menu: WorktreeContextMenuState }
    | { type: "openTagContextMenu"; menu: TagContextMenuState }
    | { type: "showMoreTags" }
    | { type: "closeContextMenu" };

function toggleSetValue(values: Set<string>, key: string): Set<string> {
    const next = new Set(values);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
}

function createInitialBranchColumnState(): BranchColumnState {
    const persistedState = readPersistedBranchColumnState();
    return {
        branchFilter: persistedState?.branchFilter ?? "",
        expandedSections: new Set(
            Array.isArray(persistedState?.expandedSections)
                ? persistedState.expandedSections
                : DEFAULT_EXPANDED_SECTIONS,
        ),
        expandedFolders: new Set(persistedState?.expandedFolders ?? []),
        contextMenu: null,
        worktreeContextMenu: null,
        tagContextMenu: null,
        selectedBranchKeys: new Set(),
        tagLimit: TAG_WINDOW_SIZE,
    };
}

function branchColumnReducer(
    state: BranchColumnState,
    action: BranchColumnAction,
): BranchColumnState {
    switch (action.type) {
        case "setBranchFilter":
            // Another search starts from the first window of tags again.
            return { ...state, branchFilter: action.value, tagLimit: TAG_WINDOW_SIZE };
        case "toggleSection":
            return {
                ...state,
                expandedSections: toggleSetValue(state.expandedSections, action.key),
            };
        case "toggleFolder":
            return {
                ...state,
                expandedFolders: toggleSetValue(state.expandedFolders, action.key),
            };
        case "toggleSelectedBranch":
            return {
                ...state,
                selectedBranchKeys: toggleSetValue(state.selectedBranchKeys, action.key),
            };
        case "clearSelectedBranches":
            return { ...state, selectedBranchKeys: new Set() };
        case "openBranchContextMenu":
            return {
                ...state,
                contextMenu: action.menu,
                worktreeContextMenu: null,
                tagContextMenu: null,
            };
        case "openWorktreeContextMenu":
            return {
                ...state,
                contextMenu: null,
                worktreeContextMenu: action.menu,
                tagContextMenu: null,
            };
        case "openTagContextMenu":
            return {
                ...state,
                contextMenu: null,
                worktreeContextMenu: null,
                tagContextMenu: action.menu,
            };
        case "showMoreTags":
            // The host shows at most MAX_TAG_WINDOW tags, and refuses a larger window.
            return {
                ...state,
                tagLimit: Math.min(state.tagLimit + TAG_WINDOW_SIZE, MAX_TAG_WINDOW),
            };
        case "closeContextMenu":
            return { ...state, contextMenu: null, worktreeContextMenu: null, tagContextMenu: null };
        default: {
            const exhaustive: never = action;
            return exhaustive;
        }
    }
}

/** Matches worktrees against the same branch-list filter input. */
function worktreeMatches(worktree: GitWorktree, needle: string): boolean {
    if (!needle) return true;
    return [worktree.branch, worktree.head, worktree.path].some((value) =>
        value?.toLowerCase().includes(needle),
    );
}
function readPersistedBranchColumnState(): BranchColumnPersistState | null {
    try {
        const api = getVsCodeApi<unknown, CommitGraphViewState>();
        return api.getState()?.branchColumn ?? null;
    } catch {
        return null;
    }
}

function persistBranchColumnState(state: BranchColumnPersistState): void {
    try {
        const api = getVsCodeApi<unknown, CommitGraphViewState>();
        const prev = api.getState() ?? {};
        api.setState({
            ...prev,
            branchColumn: state,
        });
    } catch {
        // Ignore persistence errors and keep runtime interaction unaffected.
    }
}

/**
 * Renders the branch sidebar, grouping local and remote branches while persisting
 * filter text and expanded folders in VS Code webview state.
 */
export function BranchColumn({
    branches,
    worktrees = DEFAULT_WORKTREES,
    selectedBranch,
    onSelectBranch,
    onBranchAction,
    onCompareWithCurrent,
    onDeleteBranches,
    onWorktreeAction,
    folderIcon,
    folderExpandedIcon,
    folderIconsByName,
}: Props): React.ReactElement {
    const [state, dispatch] = useReducer(
        branchColumnReducer,
        undefined,
        createInitialBranchColumnState,
    );
    const {
        branchFilter,
        expandedSections,
        expandedFolders,
        contextMenu,
        worktreeContextMenu,
        tagContextMenu,
        selectedBranchKeys,
        tagLimit,
    } = state;

    const filterNeedle = branchFilter.trim().toLowerCase();
    const branchesByKey = useMemo(
        () => new Map(branches.map((branch) => [branchKey(branch.name, branch.isRemote), branch])),
        [branches],
    );
    const localBranchNames = useMemo(
        () => new Set(branches.filter((branch) => !branch.isRemote).map((branch) => branch.name)),
        [branches],
    );
    /** The row whose history the graph shows, matched by kind so a same-named pair stays apart. */
    const selectedBranchKey = useMemo(() => {
        if (selectedBranch === null) return null;
        const shown = branches.find(
            (branch) => branchHistoryName(branch, localBranchNames) === selectedBranch,
        );
        return shown ? branchKey(shown.name, shown.isRemote) : null;
    }, [branches, localBranchNames, selectedBranch]);
    /** The remote branch a local branch tracks, when Git still has that remote-tracking ref. */
    const getUpstream = useCallback(
        (branch: Branch): Branch | undefined =>
            !branch.isRemote && branch.upstream
                ? branchesByKey.get(branchKey(branch.upstream, true))
                : undefined,
        [branchesByKey],
    );
    const getLocalBranch = useCallback(
        (name: string): Branch | undefined => branchesByKey.get(branchKey(name, false)),
        [branchesByKey],
    );

    const actualCurrent = useMemo(() => branches.find((b) => b.isCurrent), [branches]);
    const currentBranchName = actualCurrent?.name ?? "HEAD";
    // The menus name the current branch, and the host refuses their action once another branch is
    // checked out.
    const seenCurrentBranch = actualCurrent?.name ?? "";
    const runBranchAction = useCallback(
        (action: BranchAction, branch: BranchActionTarget): void =>
            onBranchAction(action, branch, seenCurrentBranch),
        [onBranchAction, seenCurrentBranch],
    );

    const filteredBranches = useMemo(() => {
        if (!filterNeedle) return branches;
        return branches.filter((branch) => branch.name.toLowerCase().includes(filterNeedle));
    }, [branches, filterNeedle]);

    const current = useMemo(() => {
        if (!actualCurrent) return undefined;
        if (!filterNeedle) return actualCurrent;
        return actualCurrent.name.toLowerCase().includes(filterNeedle) ? actualCurrent : undefined;
    }, [actualCurrent, filterNeedle]);

    const locals = useMemo(() => filteredBranches.filter((b) => !b.isRemote), [filteredBranches]);
    const remotes = useMemo(() => filteredBranches.filter((b) => b.isRemote), [filteredBranches]);
    const filteredWorktrees = useMemo(
        () => worktrees.filter((worktree) => worktreeMatches(worktree, filterNeedle)),
        [filterNeedle, worktrees],
    );
    const localTree = useMemo(() => buildPrefixTree(locals), [locals]);
    const remoteGroups = useMemo(() => buildRemoteGroups(remotes), [remotes]);

    const toggleSection = useCallback((key: string) => {
        dispatch({ type: "toggleSection", key });
    }, []);
    const toggleFolder = useCallback((key: string) => {
        dispatch({ type: "toggleFolder", key });
    }, []);

    const handleBranchRowClick = useCallback(
        (event: React.MouseEvent, branch: BranchRef): void => {
            if (event.metaKey || event.ctrlKey) {
                event.preventDefault();
                event.stopPropagation();
                dispatch({
                    type: "toggleSelectedBranch",
                    key: branchKey(branch.name, branch.isRemote),
                });
                return;
            }

            dispatch({ type: "clearSelectedBranches" });
            onSelectBranch(branchHistoryName(branch, localBranchNames));
        },
        [localBranchNames, onSelectBranch],
    );

    const getBulkBranches = useCallback(
        (branch: Branch): Branch[] | undefined => {
            if (
                !selectedBranchKeys.has(branchKey(branch.name, branch.isRemote)) ||
                selectedBranchKeys.size < 2
            )
                return undefined;
            const selectedBranches = Array.from(selectedBranchKeys)
                .map((key) => branchesByKey.get(key))
                .filter((selected): selected is Branch => Boolean(selected));
            return selectedBranches.length === selectedBranchKeys.size
                ? selectedBranches
                : undefined;
        },
        [branchesByKey, selectedBranchKeys],
    );

    const handleBranchContextMenu = useCallback(
        (event: React.MouseEvent, branch: Branch) => {
            event.preventDefault();
            event.stopPropagation();
            const row = event.currentTarget as HTMLElement;
            const { anchorX, anchorY } = computeAnchorPosition(row, event.clientX + 2);
            dispatch({
                type: "openBranchContextMenu",
                menu: {
                    x: anchorX,
                    y: anchorY,
                    branch,
                    branches: getBulkBranches(branch),
                },
            });
        },
        [getBulkBranches],
    );

    const openBranchContextMenuFromRow = useCallback(
        (row: HTMLElement, branch: Branch): void => {
            const rowRect = row.getBoundingClientRect();
            const { anchorX, anchorY } = computeAnchorPosition(row, rowRect.left + 22);
            dispatch({
                type: "openBranchContextMenu",
                menu: {
                    x: anchorX,
                    y: anchorY,
                    branch,
                    branches: getBulkBranches(branch),
                    fromKeyboard: true,
                },
            });
        },
        [getBulkBranches],
    );

    const handleWorktreeContextMenu = useCallback(
        (event: React.MouseEvent, worktree: GitWorktree): void => {
            event.preventDefault();
            event.stopPropagation();
            const row = event.currentTarget as HTMLElement;
            const { anchorX, anchorY } = computeAnchorPosition(row, event.clientX + 2);
            dispatch({
                type: "openWorktreeContextMenu",
                menu: { x: anchorX, y: anchorY, worktree },
            });
        },
        [],
    );

    const openWorktreeContextMenuFromRow = useCallback(
        (row: HTMLElement, worktree: GitWorktree): void => {
            const rowRect = row.getBoundingClientRect();
            const { anchorX, anchorY } = computeAnchorPosition(row, rowRect.left + 22);
            dispatch({
                type: "openWorktreeContextMenu",
                menu: { x: anchorX, y: anchorY, worktree, fromKeyboard: true },
            });
        },
        [],
    );

    const handleContextMenuAction = useCallback(
        (action: string) => {
            if (!contextMenu) return;
            if (action === "deleteBranches" && contextMenu.branches) {
                onDeleteBranches?.(contextMenu.branches);
                return;
            }
            const run = (menuAction: BranchMenuAction, branch: BranchActionTarget): void => {
                if (isBranchViewAction(menuAction)) onCompareWithCurrent(branch);
                else runBranchAction(menuAction, branch);
            };
            const upstreamAction = parseUpstreamBranchAction(action);
            if (upstreamAction) {
                const upstream = getUpstream(contextMenu.branch);
                if (upstream) run(upstreamAction, upstream);
                return;
            }
            if (isBranchAction(action) || isBranchViewAction(action)) {
                run(action, contextMenu.branch);
            }
        },
        [contextMenu, getUpstream, runBranchAction, onCompareWithCurrent, onDeleteBranches],
    );

    const menuOpen =
        contextMenu !== null || worktreeContextMenu !== null || tagContextMenu !== null;
    const tagsOpen = expandedSections.has("tags");
    // `branches` changes whenever the host sends the branch lists again, which is when tags may
    // have changed too, so the open section asks for them again then.
    const {
        answer: tagAnswer,
        answersFilter: tagsAnswerSearch,
        runAction: runTagAction,
    } = useBranchTags({
        open: tagsOpen,
        filter: filterNeedle,
        limit: tagLimit,
        refreshKey: branches,
    });

    const selectTagHistory = useCallback(
        (filter: string): void => {
            dispatch({ type: "clearSelectedBranches" });
            onSelectBranch(filter);
        },
        [onSelectBranch],
    );
    const openTagContextMenu = useCallback((menu: TagContextMenuState): void => {
        dispatch({ type: "openTagContextMenu", menu });
    }, []);
    const { handleSelectTag, handleTagContextMenu, handleTagKeyDown, handleTagContextMenuAction } =
        useTagRowHandlers({
            menuOpen,
            currentBranchName,
            seenCurrentBranch,
            menuTag: tagContextMenu?.tag,
            onSelectTag: selectTagHistory,
            openTagContextMenu,
            runTagAction,
        });

    const handlePanelKeyDown = useBranchRowKeyboard({
        menuOpen,
        branchesByKey,
        currentBranchName,
        getBulkBranches,
        getUpstream,
        onBranchAction: runBranchAction,
        onDeleteBranches,
        openBranchContextMenuFromRow,
    });

    const handleWorktreeContextMenuAction = useCallback(
        (action: string) => {
            if (!worktreeContextMenu || !isWorktreeAction(action)) return;
            onWorktreeAction?.(action, worktreeContextMenu.worktree.path);
        },
        [onWorktreeAction, worktreeContextMenu],
    );

    const closeContextMenu = useCallback(() => {
        dispatch({ type: "closeContextMenu" });
    }, []);

    useEffect(() => {
        persistBranchColumnState({
            branchFilter,
            expandedSections: Array.from(expandedSections),
            expandedFolders: Array.from(expandedFolders),
        });
    }, [branchFilter, expandedSections, expandedFolders]);

    return (
        <div style={PANEL_STYLE} onKeyDown={handlePanelKeyDown}>
            <style>{BRANCH_ROW_CLASS_CSS}</style>
            <style>{NATIVE_ORANGE_CSS}</style>

            <BranchSearchBar
                value={branchFilter}
                onChange={(value) => dispatch({ type: "setBranchFilter", value })}
                onClear={() => dispatch({ type: "setBranchFilter", value: "" })}
            />

            <BranchColumnSections
                current={current}
                selectedBranch={selectedBranch}
                selectedBranchKey={selectedBranchKey}
                expandedSections={expandedSections}
                expandedFolders={expandedFolders}
                localTree={localTree}
                remoteGroups={remoteGroups}
                worktrees={worktrees}
                filteredWorktrees={filteredWorktrees}
                filterNeedle={filterNeedle}
                locals={locals}
                remotes={remotes}
                selectedBranchKeys={selectedBranchKeys}
                folderIcon={folderIcon}
                folderExpandedIcon={folderExpandedIcon}
                folderIconsByName={folderIconsByName}
                onSelectBranch={onSelectBranch}
                onClearSelectedBranches={() => dispatch({ type: "clearSelectedBranches" })}
                onToggleSection={toggleSection}
                onToggleFolder={toggleFolder}
                onBranchClick={handleBranchRowClick}
                onBranchContextMenu={handleBranchContextMenu}
                onOpenBranchContextMenuFromRow={openBranchContextMenuFromRow}
                onWorktreeAction={onWorktreeAction}
                onWorktreeContextMenu={handleWorktreeContextMenu}
                onOpenWorktreeContextMenuFromRow={openWorktreeContextMenuFromRow}
                tagsMatch={
                    tagsOpen &&
                    !(tagsAnswerSearch && tagAnswer && !tagAnswer.failed && tagAnswer.matched === 0)
                }
                tagSection={
                    <TagSection
                        expanded={tagsOpen}
                        onToggle={() => toggleSection("tags")}
                        answer={tagAnswer}
                        onShowMore={() => dispatch({ type: "showMoreTags" })}
                        selectedBranch={selectedBranch}
                        expandedFolders={expandedFolders}
                        filterNeedle={filterNeedle}
                        onToggleFolder={toggleFolder}
                        onSelectTag={handleSelectTag}
                        onTagContextMenu={handleTagContextMenu}
                        onTagKeyDown={handleTagKeyDown}
                        folderIcon={folderIcon}
                        folderExpandedIcon={folderExpandedIcon}
                        folderIconsByName={folderIconsByName}
                    />
                }
            />

            {contextMenu && (
                <ContextMenu
                    x={contextMenu.x}
                    y={contextMenu.y}
                    items={
                        contextMenu.branches
                            ? getBulkBranchMenuItems()
                            : getBranchMenuItems(contextMenu.branch, currentBranchName, {
                                  upstream: getUpstream(contextMenu.branch),
                                  localBranch: getLocalBranch,
                              })
                    }
                    minWidth={310}
                    focusFirstItem={contextMenu.fromKeyboard}
                    onSelect={handleContextMenuAction}
                    onClose={closeContextMenu}
                />
            )}
            {tagContextMenu && (
                <ContextMenu
                    x={tagContextMenu.x}
                    y={tagContextMenu.y}
                    items={getTagMenuItems(tagContextMenu.tag, currentBranchName)}
                    minWidth={260}
                    focusFirstItem={tagContextMenu.fromKeyboard}
                    onSelect={handleTagContextMenuAction}
                    onClose={closeContextMenu}
                />
            )}
            {worktreeContextMenu && (
                <ContextMenu
                    x={worktreeContextMenu.x}
                    y={worktreeContextMenu.y}
                    items={getWorktreeMenuItems(worktreeContextMenu.worktree)}
                    minWidth={220}
                    focusFirstItem={worktreeContextMenu.fromKeyboard}
                    onSelect={handleWorktreeContextMenuAction}
                    onClose={closeContextMenu}
                />
            )}
        </div>
    );
}
