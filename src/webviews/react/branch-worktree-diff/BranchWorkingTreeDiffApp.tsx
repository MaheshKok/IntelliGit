// The branch ↔ working-tree comparison editor: a file tree of every difference, line counts
// loaded for visible rows, and a per-file diff on Enter, double-click or Cmd/Ctrl+D.

import React, { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { createRoot } from "react-dom/client";
import { Box, ChakraProvider, Flex } from "@chakra-ui/react";
import { VscArrowSwap, VscDiff, VscListTree, VscRefresh } from "react-icons/vsc";
import type {
    WorkingTreeDiffFile,
    WorkingTreeDiffInbound,
    WorkingTreeDiffOutbound,
    WorkingTreeDiffState,
    WorkingTreeDiffStatsRead,
} from "../../protocol/branchWorkingTreeDiff";
import theme from "../commit-panel/theme";
import { ThemeIconFontFaces } from "../shared/components/ThemeIconFontFaces";
import { ToolbarIconButton } from "../shared/components/ToolbarIconButton";
import { VIRTUAL_THRESHOLD, VirtualFileTreeRows } from "../shared/components/VirtualFileTreeRows";
import { buildFileTree, type TreeEntry } from "../shared/fileTree";
import { t } from "../shared/i18n";
import { isMacWebview } from "../shared/platform";
import { JETBRAINS_UI } from "../shared/tokens";
import { getVsCodeApi } from "../shared/vscodeApi";
import { applyStats, toDisplayFile, type DisplayFile } from "./model";

/** View preferences kept across a webview reload. */
interface PersistedView {
    swapped: boolean;
    groupByDir: boolean;
}

const vscode = getVsCodeApi<WorkingTreeDiffOutbound, PersistedView>();
const STATS_FLUSH_MS = 24;
const STATS_REQUEST_PATHS = 512;

interface ViewState {
    list: WorkingTreeDiffState | null;
    files: WorkingTreeDiffFile[];
    /** `files` as shown in the current direction; rows keep their identity until they change. */
    display: DisplayFile[];
    refreshing: boolean;
    error: string | null;
    /** The line-count read the error reports; counts from that read clear it. */
    statsError: WorkingTreeDiffStatsRead | null;
    swapped: boolean;
    groupByDir: boolean;
    selected: string | null;
    collapsed: ReadonlySet<string>;
}

type ViewAction =
    | { type: "list"; state: WorkingTreeDiffState }
    | Extract<WorkingTreeDiffInbound, { type: "worktreeDiffStatsResult" }>
    | { type: "refreshing"; refreshing: boolean }
    | { type: "error"; message: string; read: WorkingTreeDiffStatsRead | null }
    | { type: "swap" }
    | { type: "groupByDir" }
    | { type: "select"; id: string }
    | { type: "toggleDir"; path: string };

/** Shows every file in one direction; used when the list, its icons or the direction change. */
function displayAll(
    files: readonly WorkingTreeDiffFile[],
    swapped: boolean,
    list: WorkingTreeDiffState | null,
): DisplayFile[] {
    const icons = list?.icons ?? [];
    return files.map((file) => toDisplayFile(file, swapped, icons));
}

function reducer(state: ViewState, action: ViewAction): ViewState {
    switch (action.type) {
        case "list":
            return {
                ...state,
                list: action.state,
                files: action.state.files,
                display: displayAll(action.state.files, state.swapped, action.state),
                error: null,
                statsError: null,
                selected:
                    state.selected &&
                    action.state.files.some((file) => file.path === state.selected)
                        ? state.selected
                        : null,
            };
        case "worktreeDiffStatsResult": {
            if (action.generation !== state.list?.generation) return state;
            const files = applyStats(state.files, action.stats);
            const icons = state.list.icons;
            // Only counted rows get new objects, so unchanged rows skip re-rendering.
            const display = files.map((file, index) =>
                file === state.files[index]
                    ? state.display[index]
                    : toDisplayFile(file, state.swapped, icons),
            );
            // A full count covers every file, so it also answers a failed index-side batch.
            const recovered =
                state.statsError !== null &&
                (action.read === "full" || action.read === state.statsError);
            return recovered
                ? { ...state, files, display, error: null, statsError: null }
                : { ...state, files, display };
        }
        case "refreshing":
            return { ...state, refreshing: action.refreshing };
        case "error":
            return { ...state, error: action.message, statsError: action.read };
        case "swap":
            return {
                ...state,
                swapped: !state.swapped,
                display: displayAll(state.files, !state.swapped, state.list),
            };
        case "groupByDir":
            return { ...state, groupByDir: !state.groupByDir };
        case "select":
            return { ...state, selected: action.id };
        case "toggleDir": {
            const collapsed = new Set(state.collapsed);
            if (collapsed.has(action.path)) collapsed.delete(action.path);
            else collapsed.add(action.path);
            return { ...state, collapsed };
        }
    }
}

function initialState(): ViewState {
    const persisted = vscode.getState();
    return {
        list: null,
        files: [],
        display: [],
        refreshing: false,
        error: null,
        statsError: null,
        swapped: persisted?.swapped === true,
        groupByDir: persisted?.groupByDir !== false,
        selected: null,
        collapsed: new Set(),
    };
}

/**
 * Coalesces rows that became visible without line counts into bounded host requests. Rows of an
 * older list are dropped at flush time, because rows report themselves before this hook sees the
 * new generation.
 */
function useVisibleStats(generation: number | undefined): (file: DisplayFile) => void {
    const queued = useRef<{ generation: number; paths: Set<string> } | undefined>(undefined);
    const latest = useRef(generation);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    // Effects run before the flush timer fires, so the flush always compares the newest list.
    useEffect(() => {
        latest.current = generation;
    }, [generation]);
    useEffect(
        () => () => {
            if (timer.current !== undefined) clearTimeout(timer.current);
        },
        [],
    );
    return useCallback(
        (file: DisplayFile) => {
            if (generation === undefined || file.statsState !== "pending") return;
            if (queued.current?.generation !== generation)
                queued.current = { generation, paths: new Set() };
            queued.current.paths.add(file.id);
            if (timer.current !== undefined) return;
            timer.current = setTimeout(() => {
                timer.current = undefined;
                const batch = queued.current;
                queued.current = undefined;
                if (!batch || batch.generation !== latest.current) return;
                const paths = [...batch.paths];
                for (let start = 0; start < paths.length; start += STATS_REQUEST_PATHS)
                    vscode.postMessage({
                        type: "worktreeDiffStats",
                        generation: batch.generation,
                        paths: paths.slice(start, start + STATS_REQUEST_PATHS),
                    });
            }, STATS_FLUSH_MS);
        },
        [generation],
    );
}

const NOTICE_STYLE: React.CSSProperties = {
    padding: "4px 10px",
    fontSize: "12px",
    borderBottom: `1px solid ${JETBRAINS_UI.color.divider}`,
};

export function App(): React.ReactElement {
    const [state, dispatch] = useReducer(reducer, undefined, initialState);
    const { list, files, display, swapped, groupByDir, selected, collapsed } = state;

    useEffect(() => {
        const handler = (event: MessageEvent<WorkingTreeDiffInbound>): void => {
            const message = event.data;
            if (message.type === "worktreeDiffState")
                dispatch({ type: "list", state: message.state });
            else if (message.type === "worktreeDiffStatsResult") dispatch(message);
            else if (message.type === "worktreeDiffRefreshing")
                dispatch({ type: "refreshing", refreshing: message.refreshing });
            else if (message.type === "worktreeDiffError")
                dispatch({
                    type: "error",
                    message: message.message,
                    read: message.read ?? null,
                });
        };
        window.addEventListener("message", handler);
        vscode.postMessage({ type: "worktreeDiffReady" });
        return () => window.removeEventListener("message", handler);
    }, []);
    useEffect(() => {
        vscode.setState({ swapped, groupByDir });
    }, [swapped, groupByDir]);

    const tree = useMemo<TreeEntry<DisplayFile>[]>(
        () =>
            groupByDir
                ? buildFileTree(display)
                : display.map((file) => ({ type: "file" as const, file })),
        [display, groupByDir],
    );
    const requestStats = useVisibleStats(list?.generation);
    const open = useCallback(
        (id: string) => {
            if (!list) return;
            vscode.postMessage({
                type: "worktreeDiffOpen",
                generation: list.generation,
                path: id,
                swapped,
            });
        },
        [list, swapped],
    );
    const fileWiring = useCallback(
        (file: DisplayFile) => ({
            isSelected: selected === file.id,
            onSelect: () => dispatch({ type: "select", id: file.id }),
            onActivate: () => {
                dispatch({ type: "select", id: file.id });
                open(file.id);
            },
            onVisible: () => requestStats(file),
            dataAttributes: { "worktree-diff-path": file.id },
        }),
        [open, requestStats, selected],
    );
    const isDirectoryExpanded = useCallback((path: string) => !collapsed.has(path), [collapsed]);
    const onToggleDirectory = useCallback(
        (path: string) => dispatch({ type: "toggleDir", path }),
        [],
    );
    const onKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
        const modifier = isMacWebview ? event.metaKey : event.ctrlKey;
        if (modifier && event.key.toLowerCase() === "d" && selected) {
            event.preventDefault();
            open(selected);
        }
    };

    if (!list)
        return (
            <Box p="12px" role={state.error ? "alert" : "status"} color={JETBRAINS_UI.color.muted}>
                {state.error ?? t("common.loading")}
            </Box>
        );
    const branchLabel = `'${list.branch}'`;
    const workingTree = t("worktreeDiff.workingTree");
    return (
        <Flex
            direction="column"
            h="100%"
            bg={JETBRAINS_UI.color.editor}
            color={JETBRAINS_UI.color.foreground}
            data-testid="worktree-diff-root"
            onKeyDown={onKeyDown}
        >
            <ThemeIconFontFaces fonts={list.iconFonts} />
            <Flex
                align="center"
                gap="6px"
                px="8px"
                minH={`${JETBRAINS_UI.size.toolbarHeight}px`}
                bg={JETBRAINS_UI.color.toolbar}
                borderBottom={`1px solid ${JETBRAINS_UI.color.divider}`}
            >
                <Box
                    as="h1"
                    fontSize="13px"
                    fontWeight="600"
                    whiteSpace="nowrap"
                    overflow="hidden"
                    textOverflow="ellipsis"
                    title={`${list.branch} (${list.revision})`}
                    data-testid="worktree-diff-direction"
                >
                    {t("worktreeDiff.direction", {
                        left: swapped ? workingTree : branchLabel,
                        right: swapped ? branchLabel : workingTree,
                    })}
                </Box>
                <Box color={JETBRAINS_UI.color.muted} fontSize="12px" whiteSpace="nowrap">
                    {t("common.fileCount", { count: files.length })}
                </Box>
                <Box flex="1" />
                {state.refreshing && (
                    <Box color={JETBRAINS_UI.color.muted} fontSize="12px" role="status">
                        {t("worktreeDiff.refreshing")}
                    </Box>
                )}
                <ToolbarIconButton
                    label={t("common.showDiff")}
                    icon={<VscDiff size={16} />}
                    disabled={!selected}
                    onClick={() => selected && open(selected)}
                />
                <ToolbarIconButton
                    label={t("worktreeDiff.swap")}
                    icon={<VscArrowSwap size={16} />}
                    pressed={swapped}
                    onClick={() => dispatch({ type: "swap" })}
                />
                <ToolbarIconButton
                    label={groupByDir ? t("common.ungroupFiles") : t("common.groupByDirectory")}
                    icon={<VscListTree size={16} />}
                    pressed={groupByDir}
                    onClick={() => dispatch({ type: "groupByDir" })}
                />
                <ToolbarIconButton
                    label={t("common.refresh")}
                    icon={<VscRefresh size={16} />}
                    spin={state.refreshing}
                    onClick={() => vscode.postMessage({ type: "worktreeDiffRefresh" })}
                />
            </Flex>
            <Box style={NOTICE_STYLE} color={JETBRAINS_UI.color.muted}>
                {t("worktreeDiff.untrackedExcluded")}
            </Box>
            {list.renameDetectionSkipped && (
                <Box
                    style={NOTICE_STYLE}
                    role="status"
                    bg="var(--vscode-inputValidation-warningBackground, var(--vscode-editor-background, #2b3342))"
                    color="var(--vscode-inputValidation-warningForeground, var(--vscode-editorWarning-foreground, #d99b38))"
                >
                    {t("worktreeDiff.renamesSkipped")}
                </Box>
            )}
            {state.error && (
                <Box
                    style={NOTICE_STYLE}
                    role="alert"
                    bg="var(--vscode-inputValidation-errorBackground, var(--vscode-editor-background, #2b3342))"
                    color="var(--vscode-errorForeground, #f48771)"
                >
                    {state.error}
                </Box>
            )}
            <Box
                flex="1 1 auto"
                overflowY="auto"
                py="4px"
                role="tree"
                aria-label={t("worktreeDiff.files")}
            >
                {files.length === 0 ? (
                    <Box p="12px" color={JETBRAINS_UI.color.muted} role="status">
                        {t("worktreeDiff.empty")}
                    </Box>
                ) : (
                    <VirtualFileTreeRows
                        entries={tree}
                        depth={0}
                        ariaLevel={1}
                        showParentPath={!groupByDir}
                        folderIcon={list.folderIcon}
                        folderExpandedIcon={list.folderExpandedIcon}
                        folderIconsByName={list.folderIconsByName}
                        isDirectoryExpanded={isDirectoryExpanded}
                        onToggleDirectory={onToggleDirectory}
                        fileWiring={fileWiring}
                        fileRowKey={(file) => file.id}
                        virtualize={files.length > VIRTUAL_THRESHOLD}
                        testId="worktree-diff-tree"
                    />
                )}
            </Box>
        </Flex>
    );
}

const container = document.getElementById("root");
/** Exposes teardown for owners importing the entry more than once, including integration tests. */
// react-doctor-disable-next-line react-doctor/only-export-components
export const root = container ? createRoot(container) : null;
root?.render(
    <ChakraProvider theme={theme}>
        <App />
    </ChakraProvider>,
);
