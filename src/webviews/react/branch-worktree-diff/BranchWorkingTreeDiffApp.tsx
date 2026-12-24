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
} from "../../protocol/branchWorkingTreeDiff";
import theme from "../commit-panel/theme";
import { ThemeIconFontFaces } from "../shared/components/ThemeIconFontFaces";
import { ToolbarIconButton } from "../shared/components/ToolbarIconButton";
import { VIRTUAL_THRESHOLD, VirtualFileTreeRows } from "../shared/components/VirtualFileTreeRows";
import { buildFileTree, type TreeEntry } from "../shared/fileTree";
import { t } from "../shared/i18n";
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
const isMacWebview =
    typeof navigator !== "undefined" && /mac/i.test(navigator.userAgent + navigator.platform);
const STATS_REQUEST_PATHS = 512;

interface ViewState {
    list: WorkingTreeDiffState | null;
    files: WorkingTreeDiffFile[];
    refreshing: boolean;
    error: string | null;
    swapped: boolean;
    groupByDir: boolean;
    selected: string | null;
    collapsed: ReadonlySet<string>;
}

type ViewAction =
    | { type: "list"; state: WorkingTreeDiffState }
    | Extract<WorkingTreeDiffInbound, { type: "worktreeDiffStatsResult" }>
    | { type: "refreshing"; refreshing: boolean }
    | { type: "error"; message: string }
    | { type: "swap" }
    | { type: "groupByDir" }
    | { type: "select"; id: string }
    | { type: "toggleDir"; path: string };

function reducer(state: ViewState, action: ViewAction): ViewState {
    switch (action.type) {
        case "list":
            return {
                ...state,
                list: action.state,
                files: action.state.files,
                error: null,
                selected:
                    state.selected &&
                    action.state.files.some((file) => file.path === state.selected)
                        ? state.selected
                        : null,
            };
        case "worktreeDiffStatsResult":
            if (action.generation !== state.list?.generation) return state;
            return { ...state, files: applyStats(state.files, action.stats) };
        case "refreshing":
            return { ...state, refreshing: action.refreshing };
        case "error":
            return { ...state, error: action.message };
        case "swap":
            return { ...state, swapped: !state.swapped };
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
        refreshing: false,
        error: null,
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
    latest.current = generation;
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
    const { list, files, swapped, groupByDir, selected, collapsed } = state;
    // Rows keep their identity across line-count updates, so only changed rows re-render.
    const displayCache = useRef<{
        swapped: boolean;
        icons: WorkingTreeDiffState["icons"] | undefined;
        rows: WeakMap<WorkingTreeDiffFile, DisplayFile>;
    }>({ swapped, icons: undefined, rows: new WeakMap() });

    useEffect(() => {
        const handler = (event: MessageEvent<WorkingTreeDiffInbound>): void => {
            const message = event.data;
            if (message.type === "worktreeDiffState")
                dispatch({ type: "list", state: message.state });
            else if (message.type === "worktreeDiffStatsResult") dispatch(message);
            else if (message.type === "worktreeDiffRefreshing")
                dispatch({ type: "refreshing", refreshing: message.refreshing });
            else if (message.type === "worktreeDiffError")
                dispatch({ type: "error", message: message.message });
        };
        window.addEventListener("message", handler);
        vscode.postMessage({ type: "worktreeDiffReady" });
        return () => window.removeEventListener("message", handler);
    }, []);
    useEffect(() => {
        vscode.setState({ swapped, groupByDir });
    }, [swapped, groupByDir]);

    const display = useMemo(() => {
        const icons = list?.icons;
        if (displayCache.current.swapped !== swapped || displayCache.current.icons !== icons)
            displayCache.current = { swapped, icons, rows: new WeakMap() };
        const { rows } = displayCache.current;
        return files.map((file) => {
            const cached = rows.get(file);
            if (cached) return cached;
            const next = toDisplayFile(file, swapped, icons ?? []);
            rows.set(file, next);
            return next;
        });
    }, [files, swapped, list?.icons]);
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
