// Shared commit graph React types that must not depend on component modules.
// Keeping reducer actions here avoids import cycles between CommitGraphPanel and extracted hooks.
// The types mirror the existing extension-host message payloads used by the root panel reducer.

import type {
    Branch,
    Commit,
    CommitChecksSnapshot,
    CommitDetail,
    GitWorktree,
    ThemeFolderIconMap,
    ThemeIconFont,
    ThemeTreeIcon,
} from "../../../types";
import type { CommitCompareView } from "../../protocol/commitCompare";
import type { CommitLogFilters } from "../../protocol/logFilters";

/** Actions that update the commit graph panel reducer state. */
export type CommitGraphPanelAction =
    | {
          type: "loadCommits";
          commits: Commit[];
          append: boolean;
          hasMore: boolean;
          selectedHash: string | null;
          unpushedHashes?: string[];
          /** The page's repository, on a replacing page only. */
          repoKey?: string;
      }
    | {
          type: "setBranches";
          branches: Branch[];
          worktrees?: GitWorktree[];
          repoKey?: string;
          folderIcon?: ThemeTreeIcon;
          folderExpandedIcon?: ThemeTreeIcon;
          folderIconsByName?: ThemeFolderIconMap;
          iconFonts?: ThemeIconFont[];
          commitChecksEnabled?: boolean;
          showCiColumn?: boolean;
      }
    | { type: "setSelectedBranch"; branch: string | null }
    | {
          type: "setCommitDetail";
          detail: CommitDetail;
          folderIcon?: ThemeTreeIcon;
          folderExpandedIcon?: ThemeTreeIcon;
          folderIconsByName?: ThemeFolderIconMap;
          iconFonts?: ThemeIconFont[];
          ciRepoKey?: string;
      }
    | { type: "clearCommitDetail"; loading?: boolean; ciRepoKey?: string }
    | { type: "setCommitChecks"; snapshot: CommitChecksSnapshot }
    | { type: "markCommitChecksLoading"; hash: string }
    | { type: "loadError"; clearCommits: boolean }
    | { type: "selectCommit"; hash: string }
    | { type: "selectBranch"; branch: string | null }
    | { type: "setFilterText"; text: string }
    /** `epoch` comes with the host's post; a change chosen in the webview keeps the last one. */
    | { type: "setLogFilters"; filters: CommitLogFilters; epoch?: number }
    | {
          type: "setCompare";
          compare: CommitCompareView | null;
          /** A new first page follows; the rows shown now are of the previous comparison. */
          reloads: boolean;
          /** The compared repository, when the host names one. */
          repoKey?: string;
      };
