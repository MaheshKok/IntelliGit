import type {
    FileHistoryEntry,
    HistoryChangedFile,
    HistoryCommit,
} from "../../git/fileHistoryTypes";
import type { DiffViewerData } from "./diffViewerTypes";
import type { SyntaxThemeInbound, SyntaxThemeOutbound } from "./syntaxTheme";

export type { HistoryChangedFile };

/** One listed revision; folder history rows carry no single file name or status. */
export type HistoryListEntry = HistoryCommit &
    Partial<Pick<FileHistoryEntry, "pathAtRevision" | "previousPath" | "status">>;

/**
 * What a history window lists besides a whole file. Selection history is pinned to the commit
 * its lines belong to; folder history compares the files under `path` ("" is the repository).
 */
type HistoryScope =
    | { kind: "selection"; startLine: number; endLine: number; notices: string[] }
    | { kind: "folder" };

/** A root-bound history snapshot; paths and hashes remain host-validated. */
export interface FileHistoryState {
    path: string;
    root: string;
    ref: string;
    entries: HistoryListEntry[];
    hasMore: boolean;
    branches: string[];
    labels: Record<string, string>;
    /** Absent for whole-file history. */
    scope?: HistoryScope;
    /** The walk stopped before the page was complete, as `labels.truncated` says. */
    truncated?: boolean;
}

/** Messages accepted by the standalone history host. */
export type HistoryOutbound =
    | SyntaxThemeOutbound
    | { type: "historyReady" }
    | { type: "historyRefresh"; ref?: string }
    | { type: "historyMore" }
    | { type: "historyCancel" }
    | {
          type: "historySelect";
          hashes: string[];
          requestId: number;
          local?: boolean;
          ignoreWhitespace?: boolean;
          /** Folder history: one of the files the host listed for this comparison. */
          file?: string;
      }
    | { type: "historyAction"; action: "copy" | "open" | "diff" | "affected"; hash: string };

/** History responses carry a preview request identifier to reject stale selection results. */
export type HistoryInbound =
    | SyntaxThemeInbound
    | { type: "historyState"; state: FileHistoryState }
    /** Only the scope of the shown history changed, such as a reselected range's notices. */
    | { type: "historyScope"; scope: HistoryScope }
    | { type: "historyError"; message: string }
    /** A slow read started; it may be stopped with `historyCancel` when `cancellable`. */
    | { type: "historyLoading"; message: string; cancellable: boolean }
    | {
          type: "historyDiff";
          requestId: number;
          data?: DiffViewerData;
          error?: string;
          /** Folder history: files changed by the comparison, and the one `data` shows. */
          files?: HistoryChangedFile[];
          /** More files changed than `files` lists; they are the first ones by path. */
          truncated?: boolean;
          file?: string;
      };
