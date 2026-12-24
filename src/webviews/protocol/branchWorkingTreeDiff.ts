// Messages between the branch ↔ working-tree comparison panel and its host. The host owns the
// list; the webview names files only by the working-tree path the host listed.

import type { ThemeFolderIconMap, ThemeIconFont, ThemeTreeIcon } from "../../types";

/** Git name-status letter of one listed file, in the branch → working tree direction. */
export type WorkingTreeDiffFileStatus = "A" | "C" | "D" | "M" | "R" | "T" | "U";

/** One listed file, branch → working tree. The webview swaps it when the sides are swapped. */
export interface WorkingTreeDiffFile {
    /** Working-tree path; the destination of a rename or copy. Identifies the row. */
    path: string;
    /** Path on the branch of a rename or copy. */
    oldPath?: string;
    status: WorkingTreeDiffFileStatus;
    /** Line counts once read; absent while pending. */
    additions?: number;
    deletions?: number;
    /** Index into `WorkingTreeDiffState.icons` for `path`. */
    iconIndex?: number;
    /** Index into `WorkingTreeDiffState.icons` for `oldPath`, shown when the sides are swapped. */
    oldIconIndex?: number;
}

/** A complete list snapshot. A newer `generation` replaces every earlier one. */
export interface WorkingTreeDiffState {
    generation: number;
    /** Branch name as the branch tree shows it, e.g. `main` or `origin/main`. */
    branch: string;
    /** Abbreviated commit the list was read against. */
    revision: string;
    files: WorkingTreeDiffFile[];
    /** Git skipped inexact rename detection because too many files changed. */
    renameDetectionSkipped: boolean;
    /** File icons shared by rows, so a large list does not repeat them per file. */
    icons: ThemeTreeIcon[];
    folderIcon?: ThemeTreeIcon;
    folderExpandedIcon?: ThemeTreeIcon;
    folderIconsByName: ThemeFolderIconMap;
    iconFonts: ThemeIconFont[];
}

/** Line counts `[path, additions, deletions]` for listed files of one generation. */
export type WorkingTreeDiffStatTuple = [path: string, additions: number, deletions: number];

/** Messages the comparison panel sends to its host. */
export type WorkingTreeDiffOutbound =
    | { type: "worktreeDiffReady" }
    | { type: "worktreeDiffRefresh" }
    | { type: "worktreeDiffStats"; generation: number; paths: string[] }
    /** Opens `path` against the host's current list, whichever generation the click saw. */
    | { type: "worktreeDiffOpen"; path: string; swapped: boolean };

/** Messages the host sends to the comparison panel. */
export type WorkingTreeDiffInbound =
    | { type: "worktreeDiffState"; state: WorkingTreeDiffState }
    | { type: "worktreeDiffRefreshing"; refreshing: boolean }
    | { type: "worktreeDiffStatsResult"; generation: number; stats: WorkingTreeDiffStatTuple[] }
    /** `stats` marks a failed line count, which a later successful count clears. */
    | { type: "worktreeDiffError"; message: string; stats?: boolean };
