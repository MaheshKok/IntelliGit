// Pure display model of the branch ↔ working-tree list: swapping only relabels what the host
// listed, so it never asks Git again.

import type { ThemeTreeIcon } from "../../../types";
import type {
    WorkingTreeDiffFile,
    WorkingTreeDiffFileStatus,
    WorkingTreeDiffStatTuple,
} from "../../protocol/branchWorkingTreeDiff";
import type { TreeRowFile } from "../shared/components/FileTreeRows";

/** One row as shown, in the current direction. */
export interface DisplayFile extends TreeRowFile {
    /** Working-tree path the host listed; names the row in every host request. */
    id: string;
}

const SWAPPED_STATUS: Partial<Record<WorkingTreeDiffFileStatus, WorkingTreeDiffFileStatus>> = {
    A: "D",
    D: "A",
};

/**
 * Shows one listed file branch → working tree, or working tree → branch when swapped: adds and
 * deletes trade places, a rename points the other way and the line counts swap.
 */
export function toDisplayFile(
    file: WorkingTreeDiffFile,
    swapped: boolean,
    icons: readonly ThemeTreeIcon[],
): DisplayFile {
    const counted = file.additions !== undefined && file.deletions !== undefined;
    const additions = file.additions ?? 0;
    const deletions = file.deletions ?? 0;
    const renamed = file.oldPath !== undefined;
    const iconIndex = swapped && renamed ? file.oldIconIndex : file.iconIndex;
    return {
        id: file.path,
        path: swapped && renamed ? (file.oldPath as string) : file.path,
        ...(renamed ? { oldPath: swapped ? file.path : file.oldPath } : {}),
        status: (swapped ? SWAPPED_STATUS[file.status] : undefined) ?? file.status,
        additions: swapped ? deletions : additions,
        deletions: swapped ? additions : deletions,
        statsState: counted ? "ready" : "pending",
        ...(iconIndex === undefined || !icons[iconIndex] ? {} : { icon: icons[iconIndex] }),
    };
}

/** Returns `files` with the counts applied; untouched rows keep their identity. */
export function applyStats(
    files: readonly WorkingTreeDiffFile[],
    stats: readonly WorkingTreeDiffStatTuple[],
): WorkingTreeDiffFile[] {
    if (!stats.length) return files as WorkingTreeDiffFile[];
    const counts = new Map(
        stats.map(([path, additions, deletions]) => [path, { additions, deletions }]),
    );
    return files.map((file) => {
        const count = counts.get(file.path);
        return count ? { ...file, ...count } : file;
    });
}
