// The Files view of "Compare with Current": the files the listed side changed since the branches
// diverged, as a tree or a flat list like the commit details' changed files. Line counts load for
// visible rows; Enter, a double-click, Show Diff or Cmd/Ctrl+D opens a file's diff.

import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Box, Flex } from "@chakra-ui/react";
import { VscDiff, VscListTree } from "react-icons/vsc";
import type {
    CommitCompareFilesState,
    CommitCompareFilesRequest,
    CommitCompareView,
} from "../../protocol/commitCompare";
import { ToolbarIconButton } from "../shared/components/ToolbarIconButton";
import { VirtualFileTreeRows } from "../shared/components/VirtualFileTreeRows";
import { buildFileTree, type TreeEntry } from "../shared/fileTree";
import { t } from "../shared/i18n";
import { isMacWebview } from "../shared/platform";
import { JETBRAINS_UI, TOOLBAR_ICON_ACCENTS } from "../shared/tokens";
import { getVsCodeApi } from "../shared/vscodeApi";
import { compareViewIds } from "./CompareBanner";
import {
    compareFilesReducer,
    INITIAL_COMPARE_FILES_STATE,
    isCompareFilesMessage,
    type CompareFileRow,
} from "./compareFilesModel";

interface Props {
    compare: CommitCompareView;
    /** Posts a request to the host, which adds the comparison's repository. */
    onRequest: (request: CommitCompareFilesRequest) => void;
    /** Ties this view, as a tab panel, to the banner's Files tab; unset without tabs. */
    idPrefix?: string;
}

interface CompareFilesWebviewState {
    commitCompareFilesGroupByDir?: boolean;
}

/** The host's content for the Files view; `null` until it answered. */
type FilesState = CommitCompareFilesState | null;

const STATS_FLUSH_MS = 24;
const STATS_REQUEST_PATHS = 512;

const NOTICE_STYLE: React.CSSProperties = {
    padding: "4px 10px",
    fontSize: "12px",
    borderBottom: `1px solid ${JETBRAINS_UI.color.divider}`,
};

/** The saved Group by Directory choice; the folder tree when nothing is saved. */
function readGroupByDir(): boolean {
    return (
        getVsCodeApi<unknown, CompareFilesWebviewState>().getState()
            ?.commitCompareFilesGroupByDir ?? true
    );
}

/** Saves the choice into the webview's shared state, keeping what other views saved there. */
function persistGroupByDir(groupByDir: boolean): void {
    const api = getVsCodeApi<unknown, CompareFilesWebviewState>();
    api.setState({ ...api.getState(), commitCompareFilesGroupByDir: groupByDir });
}

function quoted(name: string): string {
    return `'${name}'`;
}

/**
 * Batches line-count requests for rows that came into view: one message per frame or so, for the
 * rows of the list `generation` names.
 */
function useVisibleStats(
    generation: number | null,
    onRequest: (request: CommitCompareFilesRequest) => void,
): (row: CompareFileRow) => void {
    const queued = useRef<{ generation: number; paths: Set<string> } | undefined>(undefined);
    const latest = useRef(generation);
    const request = useRef(onRequest);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    // Effects run before the flush timer fires, so the flush always compares the newest list.
    useEffect(() => {
        latest.current = generation;
        request.current = onRequest;
    }, [generation, onRequest]);
    useEffect(
        () => () => {
            if (timer.current !== undefined) clearTimeout(timer.current);
        },
        [],
    );
    return useCallback(
        (row: CompareFileRow) => {
            if (generation === null || row.statsState !== "pending") return;
            if (queued.current?.generation !== generation)
                queued.current = { generation, paths: new Set() };
            queued.current.paths.add(row.id);
            if (timer.current !== undefined) return;
            timer.current = setTimeout(() => {
                timer.current = undefined;
                const batch = queued.current;
                queued.current = undefined;
                if (!batch || batch.generation !== latest.current) return;
                const paths = [...batch.paths];
                for (let start = 0; start < paths.length; start += STATS_REQUEST_PATHS)
                    request.current({
                        type: "requestCompareFileStats",
                        generation: batch.generation,
                        paths: paths.slice(start, start + STATS_REQUEST_PATHS),
                    });
            }, STATS_FLUSH_MS);
        },
        [generation],
    );
}

/** Renders the Files view and asks the host for its list once it is shown. */
export function CompareFilesView({ compare, onRequest, idPrefix }: Props): React.ReactElement {
    const [state, dispatch] = useReducer(compareFilesReducer, INITIAL_COMPARE_FILES_STATE);
    const [groupByDir, setGroupByDir] = useState(readGroupByDir);
    const request = useRef(onRequest);
    useEffect(() => {
        request.current = onRequest;
    }, [onRequest]);

    // The listener is in place before the request goes out, so the answer cannot be missed.
    useEffect(() => {
        const onMessage = (event: MessageEvent<unknown>): void => {
            if (isCompareFilesMessage(event.data)) dispatch(event.data);
        };
        window.addEventListener("message", onMessage);
        request.current({ type: "requestCompareFiles" });
        return () => window.removeEventListener("message", onMessage);
    }, []);

    // Content of the other side only shows until the host's answer to a swap arrives.
    const current = state.direction === compare.direction ? state : INITIAL_COMPARE_FILES_STATE;
    const { generation, files, rows, selected, collapsed } = current;
    const tree = useMemo<TreeEntry<CompareFileRow>[]>(
        () =>
            groupByDir
                ? buildFileTree(rows)
                : rows.map((row) => ({ type: "file" as const, file: row })),
        [groupByDir, rows],
    );
    const requestStats = useVisibleStats(generation, onRequest);
    const open = useCallback(
        (id: string) => {
            if (generation !== null) onRequest({ type: "openCompareFile", generation, path: id });
        },
        [generation, onRequest],
    );
    const fileWiring = useCallback(
        (row: CompareFileRow) => ({
            isSelected: selected === row.id,
            onSelect: () => dispatch({ type: "select", id: row.id }),
            onActivate: () => {
                dispatch({ type: "select", id: row.id });
                open(row.id);
            },
            onVisible: () => requestStats(row),
            dataAttributes: { "compare-file-path": row.id },
        }),
        [open, requestStats, selected],
    );
    const isDirectoryExpanded = useCallback((path: string) => !collapsed.has(path), [collapsed]);
    const onToggleDirectory = useCallback(
        (path: string) => dispatch({ type: "toggleDir", path }),
        [],
    );
    const toggleGroupByDir = (): void => {
        const next = !groupByDir;
        setGroupByDir(next);
        persistGroupByDir(next);
    };
    const onKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
        const modifier = isMacWebview ? event.metaKey : event.ctrlKey;
        if (modifier && event.key.toLowerCase() === "d" && selected !== null) {
            event.preventDefault();
            open(selected);
        }
    };

    const [listed, other] =
        compare.direction === "selected"
            ? [compare.selected, compare.current]
            : [compare.current, compare.selected];
    const ids = idPrefix === undefined ? undefined : compareViewIds(idPrefix, "files");
    return (
        <Flex
            data-testid="commit-compare-files"
            {...(ids && { role: "tabpanel", id: ids.panel, "aria-labelledby": ids.tab })}
            direction="column"
            position="absolute"
            inset={0}
            // The Log view stays mounted, hidden, underneath; this view is shown over it.
            visibility="visible"
            bg={JETBRAINS_UI.color.editor}
            color={JETBRAINS_UI.color.foreground}
            onKeyDown={onKeyDown}
        >
            <Flex
                align="center"
                gap="6px"
                pl="10px"
                pr="4px"
                minH="28px"
                flexShrink={0}
                bg={JETBRAINS_UI.color.toolbar}
                borderBottom={`1px solid ${JETBRAINS_UI.color.border}`}
                fontSize="12px"
            >
                <Box
                    as="span"
                    flex="1"
                    minW={0}
                    overflow="hidden"
                    textOverflow="ellipsis"
                    whiteSpace="nowrap"
                    role="status"
                    data-testid="commit-compare-files-summary"
                    title={
                        files?.kind === "listed"
                            ? t("commit.compare.files.description", {
                                  listed: quoted(listed),
                                  other: quoted(other),
                                  base: files.base.slice(0, 7),
                              })
                            : undefined
                    }
                >
                    {summaryText(files, rows.length)}
                </Box>
                <ToolbarIconButton
                    label={t("common.showDiff")}
                    icon={<VscDiff size={16} />}
                    disabled={selected === null}
                    onClick={() => {
                        if (selected !== null) open(selected);
                    }}
                />
                <ToolbarIconButton
                    label={groupByDir ? t("common.ungroupFiles") : t("common.groupByDirectory")}
                    icon={<VscListTree size={16} />}
                    pressed={groupByDir}
                    color={TOOLBAR_ICON_ACCENTS.groupBy}
                    onClick={toggleGroupByDir}
                />
            </Flex>
            <FilesNotices compare={compare} files={files} />
            <Box
                flex="1 1 auto"
                minH={0}
                overflowY="auto"
                py="4px"
                role="tree"
                aria-label={t("commitInfo.changedFiles")}
            >
                {files?.kind === "listed" && rows.length > 0 ? (
                    <VirtualFileTreeRows
                        entries={tree}
                        depth={0}
                        ariaLevel={1}
                        showParentPath={!groupByDir}
                        folderIcon={files.folderIcon}
                        folderExpandedIcon={files.folderExpandedIcon}
                        folderIconsByName={files.folderIconsByName}
                        isDirectoryExpanded={isDirectoryExpanded}
                        onToggleDirectory={onToggleDirectory}
                        fileWiring={fileWiring}
                        // Folder rows are keyed by their path, so a deleted file `foo` beside an
                        // added `foo/bar` would share the key "foo"; no folder path starts with "/".
                        fileRowKey={(row) => `/${row.id}`}
                        // One tab stop and arrow keys, whatever the length of the list.
                        virtualize
                        testId="commit-compare-files-tree"
                    />
                ) : null}
            </Box>
        </Flex>
    );
}

/** The summary line: what is being read, or how many files changed. */
function summaryText(files: FilesState, count: number): string {
    switch (files?.kind) {
        case undefined:
        case "loading":
            return t("commit.compare.files.loading");
        case "listed":
            return count === 0
                ? t("commit.compare.files.none")
                : `${t("common.fileCount", { count })} · ${t("commit.compare.files.base", {
                      base: files.base.slice(0, 7),
                  })}`;
        case "unrelated":
            return t("commit.compare.files.noBase");
        case "error":
            return t("commit.compare.files.failed");
    }
}

/** Why the list is cut short, incomplete, empty or missing. */
function FilesNotices({
    compare,
    files,
}: {
    compare: CommitCompareView;
    files: FilesState;
}): React.ReactElement | null {
    if (files?.kind === "error") {
        return (
            <Box
                style={NOTICE_STYLE}
                role="alert"
                color="var(--vscode-errorForeground, #f48771)"
                data-testid="commit-compare-files-error"
            >
                {files.message}
            </Box>
        );
    }
    if (files?.kind === "unrelated") {
        return (
            <Box style={NOTICE_STYLE} color={JETBRAINS_UI.color.muted}>
                {t("commit.compare.files.unrelated", {
                    selected: quoted(compare.selected),
                    current: quoted(compare.current),
                })}
            </Box>
        );
    }
    if (files?.kind !== "listed") return null;
    return (
        <>
            {files.truncated && (
                <Box style={NOTICE_STYLE} role="status" color={JETBRAINS_UI.color.muted}>
                    {t("commit.compare.files.truncated", { limit: files.limit.toLocaleString() })}
                </Box>
            )}
            {files.renameDetectionSkipped && (
                <Box style={NOTICE_STYLE} role="status" color={JETBRAINS_UI.color.muted}>
                    {t("worktreeDiff.renamesSkipped")}
                </Box>
            )}
        </>
    );
}
