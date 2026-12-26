// Display state of the comparison's Files view: the host's list, line counts as they arrive, the
// selected row and the collapsed folders. Pure, so the view's behaviour is tested without React.

import type { ThemeTreeIcon } from "../../../types";
import type {
    CommitCompareDirection,
    CommitCompareFile,
    CommitCompareFilesState,
    CommitCompareInbound,
} from "../../protocol/commitCompare";
import type { TreeRowFile } from "../shared/components/FileTreeRows";

/** One row as the tree shows it; `id` is the listed path every host request names. */
export interface CompareFileRow extends TreeRowFile {
    readonly id: string;
}

type SetCompareFiles = Extract<CommitCompareInbound, { type: "setCompareFiles" }>;
type CompareFileStats = Extract<CommitCompareInbound, { type: "compareFileStats" }>;

/** What the Files view shows. */
export interface CompareFilesViewState {
    /** Generation of the content shown; `null` until the host answered. */
    readonly generation: number | null;
    /** The listed side the content belongs to. */
    readonly direction: CommitCompareDirection | null;
    readonly files: CommitCompareFilesState | null;
    readonly rows: CompareFileRow[];
    readonly selected: string | null;
    readonly collapsed: ReadonlySet<string>;
}

/** Host messages and the user's selection and folder toggles. */
export type CompareFilesAction =
    | SetCompareFiles
    | CompareFileStats
    | { readonly type: "select"; readonly id: string }
    | { readonly type: "toggleDir"; readonly path: string };

/** Before the host answered: nothing listed, nothing selected. */
export const INITIAL_COMPARE_FILES_STATE: CompareFilesViewState = {
    generation: null,
    direction: null,
    files: null,
    rows: [],
    selected: null,
    collapsed: new Set(),
};

/** Whether a webview message carries Files view content. */
export function isCompareFilesMessage(value: unknown): value is SetCompareFiles | CompareFileStats {
    if (typeof value !== "object" || value === null) return false;
    const { type, generation } = value as { type?: unknown; generation?: unknown };
    return (
        (type === "setCompareFiles" || type === "compareFileStats") &&
        typeof generation === "number"
    );
}

function toRow(file: CommitCompareFile, icons: readonly ThemeTreeIcon[]): CompareFileRow {
    const counted = file.additions !== undefined && file.deletions !== undefined;
    const icon = file.iconIndex === undefined ? undefined : icons[file.iconIndex];
    return {
        id: file.path,
        path: file.path,
        ...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
        status: file.status,
        additions: file.additions ?? 0,
        deletions: file.deletions ?? 0,
        statsState: counted ? "ready" : "pending",
        ...(icon ? { icon } : {}),
    };
}

/** Applies the host's content, line counts and the user's selection and folder toggles. */
export function compareFilesReducer(
    state: CompareFilesViewState,
    action: CompareFilesAction,
): CompareFilesViewState {
    switch (action.type) {
        case "setCompareFiles": {
            const { files } = action;
            const rows =
                files.kind === "listed" ? files.files.map((file) => toRow(file, files.icons)) : [];
            const sameSide = action.direction === state.direction;
            return {
                generation: action.generation,
                direction: action.direction,
                files,
                rows,
                selected:
                    state.selected !== null && rows.some((row) => row.id === state.selected)
                        ? state.selected
                        : null,
                collapsed: sameSide ? state.collapsed : new Set(),
            };
        }
        case "compareFileStats": {
            if (action.generation !== state.generation) return state;
            const counts = new Map(
                action.stats.map(([path, additions, deletions]) => [
                    path,
                    { additions, deletions },
                ]),
            );
            const unavailable = new Set(action.unavailable ?? []);
            if (!counts.size && !unavailable.size) return state;
            // Rows that did not change keep their identity, so they do not render again.
            const rows = state.rows.map((row): CompareFileRow => {
                const count = counts.get(row.id);
                if (count) return { ...row, ...count, statsState: "ready" };
                if (unavailable.has(row.id)) return { ...row, statsState: "unavailable" };
                return row;
            });
            return { ...state, rows };
        }
        case "select":
            return state.selected === action.id ? state : { ...state, selected: action.id };
        case "toggleDir": {
            const collapsed = new Set(state.collapsed);
            if (!collapsed.delete(action.path)) collapsed.add(action.path);
            return { ...state, collapsed };
        }
    }
}
