// Unified message protocol for the undocked webview.
// Combines message types from both the CommitGraph and CommitPanel
// webviews into a single channel.

import type { BranchAction, CommitAction, WorktreeAction } from "./commitGraphTypes";
import type { RebaseSubmissionEntry } from "../../git/interactiveRebase/types";
import type { Branch } from "../../types";
import type {
    InboundMessage as CommitPanelInbound,
    OutboundMessage as CommitPanelOutbound,
} from "./commitPanelMessages";
import type { CommitGraphInbound } from "./commitGraphTypes";
import type { CommitCompareOutbound } from "./commitCompare";
import type { CommitChangesPaneOutbound, CompareVersionsOutbound } from "./commitChanges";
import type { TagsOutbound } from "./tags";
import type { LogFiltersOutbound } from "./logFilters";
import type {
    CancelCiBisectMessage,
    CancelCommitCiDetailMessage,
    StartCiBisectMessage,
    OpenCiLogMessage,
    OpenCommitChecksSettingsMessage,
    PreviewCiLogMessage,
    RunCiActionMessage,
    RequestCiHistoryMessage,
    RequestChangedSinceGreenMessage,
    OpenCiRangeDiffMessage,
    OpenCiAnnotationMessage,
    RequestCommitCiDetailMessage,
} from "./commitCiMessages";

/** The shared operation-state contract carried by undocked commit-panel updates. */
type UndockedCommitPanelUpdate = Extract<CommitPanelInbound, { type: "update" }>;

/** Host messages whose stale-root filtering is mandatory in the undocked webview. */
type RootFilteredCommitPanelInbound =
    | (UndockedCommitPanelUpdate & { repositoryRoot: string })
    | (Extract<
          CommitPanelInbound,
          {
              type: "restoreCommitDraft" | "lastCommitMessage" | "amendBranchCommits" | "committed";
          }
      > & { repositoryRoot: string });

/** Commit-panel inbound surface tightened only for the root-filtering undocked webview. */
type UndockedCommitPanelInbound =
    | Exclude<CommitPanelInbound, { type: RootFilteredCommitPanelInbound["type"] }>
    | RootFilteredCommitPanelInbound;

/** Commit-panel outbound persistence tightened only for the undocked webview. */
type UndockedCommitPanelOutbound =
    | Exclude<CommitPanelOutbound, { type: "saveCommitDraft" }>
    | (Extract<CommitPanelOutbound, { type: "saveCommitDraft" }> & { repositoryRoot: string });

/** Minimal repository identity sent to the undocked repository selector. */
export interface RepositoryViewIdentity {
    /** Absolute filesystem path to the Git repository root. */
    root: string;
    /** Stable display label for repository rows. */
    label: string;
}

/**
 * Messages sent from the extension host to the undocked editor-tab webview.
 *
 * The undocked view multiplexes graph and commit-panel protocols on one VS Code
 * webview channel, plus layout settings that only exist in the combined view.
 * When adding a discriminant, keep it distinct from the imported protocols or
 * update the undocked message switch to resolve the collision intentionally.
 */
export type UnifiedInbound =
    | CommitGraphInbound
    | UndockedCommitPanelInbound
    | {
          /** Repository list hydration for the fixed far-left undocked selector. */
          type: "repositories";
          /** Known Git repositories that the undocked runtime can switch between. */
          repositories: RepositoryViewIdentity[];
          /** Repository root currently bound to the undocked runtime. */
          selectedRepositoryRoot: string;
          /**
           * Raised by each host repository switch, also one that keeps the selected root, such as
           * removing the last repository, and when that root returns; the switch stops an open
           * Ignored Files listing, so the group asks again.
           */
          repositorySwitch?: number;
      }
    | {
          /** Layout setting event resolved from IntelliGit/workbench configuration. */
          type: "settings";
          /** Concrete display side after resolving `auto`; the webview does not write it back. */
          commitWindowPosition: "left" | "right";
      }
    | {
          /**
           * Layout-restore event sent before slow Git refreshes so equal startup
           * widths do not overwrite the user's persisted layout.
           */
          type: "columnWidths";
          /** Repository selector width in CSS pixels from workspace-state persistence. */
          repositoryWidth: number;
          /** Branch column width in CSS pixels from workspace-state persistence. */
          branchWidth: number;
          /** Commit graph column width in CSS pixels from workspace-state persistence. */
          graphWidth: number;
          /** Commit info column width in CSS pixels from workspace-state persistence. */
          infoWidth: number;
          /** Commit panel column width in CSS pixels from workspace-state persistence. */
          commitPanelWidth: number;
      };

/**
 * Graph-side messages sent from the undocked webview to the extension host.
 *
 * These mirror `CommitGraphOutbound` but add `dock`. The shared `ready`
 * discriminant initializes both graph and commit-panel state in the undocked
 * host, so the webview sends it once for the combined surface.
 */
type GraphOutbound =
    | {
          /** Lifecycle event requesting initial graph, commit-panel, layout, and draft state. */
          type: "ready";
      }
    | {
          /** Repository selector event requesting a dedicated undocked runtime root switch. */
          type: "selectRepository";
          /** Absolute repository root previously supplied by the host. */
          repositoryRoot: string;
      }
    | {
          /** Selection event for the commit whose detail panes should be loaded. */
          type: "selectCommit";
          /** Full Git object ID from the rendered commit row. */
          hash: string;
          /** Every selected row, top to bottom, when more than one is selected. */
          selection?: string[];
      }
    | {
          /** Pagination request for the next graph page using current filters. */
          type: "loadMore";
      }
    | {
          /** Search request that resets graph pagination. */
          type: "filterText";
          /** Literal grep text supplied by the UI. */
          text: string;
      }
    | {
          /** Branch-filter request that resets text search and graph pagination. */
          type: "filterBranch";
          /** Git branch display/action name, or `null` for all branches. */
          branch: string | null;
      }
    | {
          /** Command requesting a branch context-menu action on the host side. */
          type: "branchAction";
          /** Repository that supplied the rendered branch row. */
          repositoryRoot: string;
          /** Validated against shared branch action values before command dispatch. */
          action: BranchAction;
          /** Branch name from the latest graph branch snapshot. */
          branchName: string;
          /** Whether `branchName` names a remote-tracking branch rather than a local one. */
          isRemote: boolean;
          /** Commit the row showed; a delete on the server is refused when it is no longer there. */
          seenHash?: string;
          /**
           * Current branch the menu showed, empty for a detached HEAD. Merge, Rebase and Pull into
           * are refused once another branch is checked out.
           */
          seenCurrentBranch?: string;
      }
    | {
          /** Command requesting deletion of command/ctrl-selected branch rows. */
          type: "deleteBranches";
          /** Repository that supplied the selected branch rows. */
          repositoryRoot: string;
          /** Selected branch rows from the latest graph branch snapshot. */
          branches?: Branch[];
          /** Legacy payload kept so older webviews fail closed through host validation. */
          branchNames?: string[];
      }
    | {
          /** Command requesting a worktree row action on the host side. */
          type: "worktreeAction";
          /** Repository that supplied the rendered worktree row. */
          repositoryRoot: string;
          /** Validated against shared worktree action values before command dispatch. */
          action: WorktreeAction;
          /** Absolute worktree path from the latest trusted host snapshot. */
          path: string;
      }
    | {
          /** Command requesting a commit context-menu action on the host side. */
          type: "commitAction";
          /** Repository that supplied the rendered commit row. */
          repositoryRoot: string;
          /** Validated against shared commit action values before Git action dispatch. */
          action: CommitAction;
          /** Full Git object ID for the targeted commit. */
          hash: string;
      }
    | {
          /** One-shot interactive-rebase submission from the dialog this panel opened. */
          type: "startInteractiveRebase";
          /** Host-issued request ID returned unchanged by the dialog. */
          requestId: string;
          /** Raw dialog entries that the host validates against its recorded offer. */
          entries: RebaseSubmissionEntry[];
      }
    | {
          /** Dismisses the one-shot interactive-rebase dialog for this panel. */
          type: "cancelRebaseDialog";
          /** Host-issued request ID returned unchanged by the dialog. */
          requestId: string;
      }
    | (CompareVersionsOutbound & {
          /** Repository whose rows the comparison request came from. */
          repositoryRoot: string;
      })
    | CommitChangesPaneOutbound
    | {
          /** Replaces this graph surface's current exact-viewport commit-check demand. */
          type: "requestVisibleCommitChecks";
          /** Deduplicated full Git object IDs intersecting the exact viewport. */
          hashes: string[];
          /** Bypasses fresh snapshots for a bounded pending/current-HEAD retry. */
          force?: boolean;
      }
    | {
          /** Request to open a GitHub check/status target URL outside the webview. */
          type: "openCommitCheckUrl";
          /** HTTP(S) target URL returned by GitHub. */
          url: string;
      }
    | {
          /** Request to sign in to a commit-check provider host (from an unavailable badge). */
          type: "signInForCommitChecks";
          /** Host to sign into; validated host-side before the sign-in command runs. */
          host: string;
      }
    | RequestCommitCiDetailMessage
    | CancelCommitCiDetailMessage
    | PreviewCiLogMessage
    | OpenCiLogMessage
    | RunCiActionMessage
    | RequestCiHistoryMessage
    | RequestChangedSinceGreenMessage
    | OpenCiRangeDiffMessage
    | OpenCiAnnotationMessage
    | StartCiBisectMessage
    | CancelCiBisectMessage
    | OpenCommitChecksSettingsMessage
    | (CommitCompareOutbound & {
          /** Repository whose rows the comparison request came from. */
          repositoryRoot: string;
      })
    | TagsOutbound
    | LogFiltersOutbound
    | {
          /** Command requesting the controller to return IntelliGit to docked views. */
          type: "dock";
      };

/**
 * Messages sent from the undocked webview to the extension host.
 *
 * Commit-panel commands keep the semantics documented in `commitPanelMessages`;
 * graph commands keep the graph semantics above. The `columnWidths` discriminant
 * is intentionally bidirectional: outbound persists debounced user drag state,
 * while inbound restores workspace-state values on startup.
 */
export type UnifiedOutbound =
    | GraphOutbound
    | UndockedCommitPanelOutbound
    | {
          /** Layout persistence event sent after restored widths hydrate or a user drags. */
          type: "columnWidths";
          /** Repository selector width in normalized CSS pixels. */
          repositoryWidth: number;
          /** Branch column width in normalized CSS pixels. */
          branchWidth: number;
          /** Commit graph column width in normalized CSS pixels. */
          graphWidth: number;
          /** Commit info column width in normalized CSS pixels. */
          infoWidth: number;
          /** Commit panel column width in normalized CSS pixels. */
          commitPanelWidth: number;
      };
