// Typed message protocol for communication between the commit graph webview
// and the extension host. Defines all inbound and outbound message shapes.

import type {
    Branch,
    Commit,
    CommitChecksSnapshot,
    CommitDetail,
    GitWorktree,
    ThemeFolderIconMap,
    ThemeIconFont,
    ThemeTreeIcon,
} from "../../types";
import type {
    InteractiveRebaseRangeCommit,
    RebaseSubmissionEntry,
} from "../../git/interactiveRebase/types";
import type {
    CancelCiBisectMessage,
    CancelCommitCiDetailMessage,
    CiActionResultMessage,
    CiBisectProgressMessage,
    CiBisectResultMessage,
    ChangedSinceGreenMessage,
    CiHistoryMessage,
    StartCiBisectMessage,
    CiLogPreviewMessage,
    CiLogResultMessage,
    CommitCiDetailInvalidatedMessage,
    CommitCiDetailMessage,
    OpenCiLogMessage,
    RunCiActionMessage,
    RequestCiHistoryMessage,
    RequestChangedSinceGreenMessage,
    OpenCiRangeDiffMessage,
    OpenCiAnnotationMessage,
    OpenCommitChecksSettingsMessage,
    OpenChecksTabMessage,
    OpenCommitInChecksMessage,
    FindCiBreakInChecksMessage,
    PreviewCiLogMessage,
    RequestCommitCiDetailMessage,
} from "./commitCiMessages";
import type { CommitCompareInbound, CommitCompareOutbound } from "./commitCompare";
import type {
    CommitChangesPaneOutbound,
    CommitFileStatsMessage,
    CompareVersionsOutbound,
} from "./commitChanges";
import type { TagsInbound, TagsOutbound } from "./tags";
import type { LogFiltersInbound, LogFiltersOutbound } from "./logFilters";

// Re-exported so the rebase dialog can share the host's todo vocabulary without importing from
// `src/git/**` directly, which the webview architecture rule forbids. The protocol layer is the
// sanctioned bridge between the extension host and the React webviews.
export type {
    InteractiveRebaseRangeCommit,
    RebaseAction,
    RebaseTodoEntry,
} from "../../git/interactiveRebase/types";

/**
 * Branch context-menu action discriminants accepted from graph webviews.
 *
 * These values are forwarded as `intelligit.${action}` command suffixes, and the
 * command then checks that the branch still exists, so each value must stay
 * aligned with the branch menu producer and registered VS Code command IDs.
 */
export const BRANCH_ACTION_VALUES = [
    "openWorktree",
    "createWorktreeFromBranch",
    "checkout",
    "newBranchFrom",
    "checkoutAndRebase",
    "checkoutAndUpdate",
    "pullIntoCurrentWithRebase",
    "pullIntoCurrentWithMerge",
    "showDiffWithWorkingTree",
    "rebaseCurrentOnto",
    "mergeIntoCurrent",
    "updateBranch",
    "pushBranch",
    "renameBranch",
    "deleteBranch",
] as const;

/**
 * Commit context-menu action discriminants accepted from graph webviews.
 *
 * Unlike branch actions, these values are dispatched through
 * `handleCommitContextAction` rather than composed into command IDs. Keep this
 * list in sync with commit menu items and the host-side exhaustive dispatcher.
 */
export const COMMIT_ACTION_VALUES = [
    "copyRevision",
    "createPatch",
    "cherryPick",
    "cherryPickToChangelist",
    "checkoutRevision",
    "resetCurrentToHere",
    "revertCommit",
    "revertToChangelist",
    "pushAllUpToHere",
    "undoCommit",
    "editCommitMessage",
    "squashCommits",
    "dropCommit",
    "interactiveRebaseFromHere",
    "newBranch",
    "newTag",
] as const;

/** Worktree row action discriminants accepted from graph webviews. */
const WORKTREE_ACTION_VALUES = ["open", "delete", "lock", "unlock", "move"] as const;

/** Action value sent by branch context menus and accepted by host branch routing. */
export type BranchAction = (typeof BRANCH_ACTION_VALUES)[number];

/**
 * The identity of one branch row: its short name and whether it is a remote-tracking ref. Both
 * are needed because a local branch may be named like a remote branch (`origin/main`).
 */
export type BranchRef = Pick<Branch, "name" | "isRemote">;

/** A validated branch context-menu request as host providers forward it for command dispatch. */
export interface BranchActionRequest {
    action: BranchAction;
    branchName: string;
    isRemote: boolean;
    /** Commit the row showed; a delete on the server is refused when it is no longer there. */
    seenHash?: string;
    /**
     * Current branch the menu showed, empty for a detached HEAD. Merge, Rebase and Pull into are
     * refused once another branch is checked out.
     */
    seenCurrentBranch?: string;
}

/** The branch row a menu action or key acts on, with the commit the row showed. */
export type BranchActionTarget = Pick<Branch, "name" | "isRemote" | "hash">;

/** Action value sent by commit context menus and accepted by host commit routing. */
export type CommitAction = (typeof COMMIT_ACTION_VALUES)[number];

/** Action value sent by worktree context menus and accepted by host worktree routing. */
export type WorktreeAction = (typeof WORKTREE_ACTION_VALUES)[number];

/**
 * Narrows untrusted branch action strings before they cross into VS Code command dispatch.
 */
export function isBranchAction(value: string): value is BranchAction {
    return BRANCH_ACTION_VALUES.includes(value as BranchAction);
}

/**
 * Branch menu actions that change what the graph shows instead of running a command. The graph's
 * own host handles them through dedicated messages, so they never become `intelligit.*` commands.
 */
const BRANCH_VIEW_ACTION_VALUES = ["compareWithCurrent"] as const;

/** A branch menu action handled by the graph host itself; see {@link BRANCH_VIEW_ACTION_VALUES}. */
export type BranchViewAction = (typeof BRANCH_VIEW_ACTION_VALUES)[number];

/** Every action a branch menu row can carry: a command-backed or a view action. */
export type BranchMenuAction = BranchAction | BranchViewAction;

/** Narrows a menu action string to an action the graph host handles itself. */
export function isBranchViewAction(value: string): value is BranchViewAction {
    return BRANCH_VIEW_ACTION_VALUES.includes(value as BranchViewAction);
}

/**
 * Narrows untrusted commit action strings before they cross into Git-mutating handlers.
 */
export function isCommitAction(value: string): value is CommitAction {
    return COMMIT_ACTION_VALUES.includes(value as CommitAction);
}

/** Narrows untrusted worktree action strings before VS Code command dispatch. */
export function isWorktreeAction(value: string): value is WorktreeAction {
    return WORKTREE_ACTION_VALUES.includes(value as WorktreeAction);
}

/**
 * Commit graph messages sent from a webview to the extension host.
 *
 * The sender may be the dedicated graph webview, the compact graph embedded in
 * the commit panel, or the graph section inside the undocked webview. Treat all
 * hash, branch, and path payloads as webview input; hosts validate hashes and
 * repository-relative paths before firing events or invoking Git.
 */
export type CommitGraphOutbound =
    | {
          /** Lifecycle event requesting initial branch, graph, and detail state. */
          type: "ready";
      }
    | {
          /** Selection event for the commit whose detail panes should be loaded. */
          type: "selectCommit";
          /** `repoKey` of the page the row came with; the host drops another repository's quietly. */
          repositoryRoot?: string;
          /** Full Git object ID from `Commit.hash`; stable across graph refreshes. */
          hash: string;
          /**
           * Every selected row, top to bottom, when more than one is selected. The panes show
           * their changes together when they are one line of history, else `hash` alone.
           */
          selection?: string[];
      }
    | {
          /** Search request that resets graph pagination and re-runs `git log`. */
          type: "filterText";
          /** Literal grep text supplied by the UI; the host passes it to Git as fixed text. */
          text: string;
      }
    | {
          /** Pagination request for the next `git log` page using the current filters. */
          type: "loadMore";
      }
    | {
          /** Branch-filter request that resets text search and graph pagination. */
          type: "filterBranch";
          /** Git branch display/action name from `Branch.name`, or `null` for all branches. */
          branch: string | null;
      }
    | {
          /** Command requesting a branch context-menu action on the host side. */
          type: "branchAction";
          /** `repoKey` of the message that brought the row; the host refuses another repository. */
          repositoryRoot?: string;
          /** Validated against `BRANCH_ACTION_VALUES` before command dispatch. */
          action: BranchAction;
          /** Branch name from the shown list; the host looks it up in Git and reports a missing one. */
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
          /** `repoKey` of the message that brought the row; the host refuses another repository. */
          repositoryRoot?: string;
          /** Selected branch rows from the latest branch list before command dispatch. */
          branches?: Branch[];
          /** Legacy payload kept so older webviews fail closed through host validation. */
          branchNames?: string[];
      }
    | {
          /** Command requesting a worktree row action on the host side. */
          type: "worktreeAction";
          /** `repoKey` of the message that brought the row; the host refuses another repository. */
          repositoryRoot?: string;
          /** Validated against `WORKTREE_ACTION_VALUES` before command dispatch. */
          action: WorktreeAction;
          /** Absolute worktree path from the latest trusted host snapshot. */
          path: string;
      }
    | {
          /** Command requesting a commit context-menu action on the host side. */
          type: "commitAction";
          /** `repoKey` of the message that brought the row; the host refuses another repository. */
          repositoryRoot?: string;
          /** Validated against `COMMIT_ACTION_VALUES` before Git action dispatch. */
          action: CommitAction;
          /** Full Git object ID for the targeted commit; host validates before dispatch. */
          hash: string;
      }
    | {
          /** One-shot interactive-rebase submission from the dialog that this provider opened. */
          type: "startInteractiveRebase";
          /** Host-issued request ID returned unchanged by the dialog. */
          requestId: string;
          /** Raw dialog entries that the host validates against its recorded offer. */
          entries: RebaseSubmissionEntry[];
      }
    | {
          /** Dismisses the one-shot interactive-rebase dialog for this provider. */
          type: "cancelRebaseDialog";
          /** Host-issued request ID returned unchanged by the dialog. */
          requestId: string;
      }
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
    | {
          /** Command fetching remote refs without changing the current working tree. */
          type: "fetch";
      }
    | {
          /** Command pulling the current branch with rebase semantics. */
          type: "pull";
      }
    | {
          /** Command pushing the current branch to its upstream. */
          type: "push";
      }
    | {
          /** Command pulling the current branch and then pushing it. */
          type: "sync";
      }
    | {
          /** One-shot answer to the review card that this provider opened. */
          type: "reviewPromptResult";
          /** Host-issued request ID returned unchanged by the card. */
          requestId: string;
          /** Terminal decisions silence the prompt forever; `later` leaves the snooze in place. */
          decision: ReviewPromptDecision;
          /** External page the answer asked for, if any; the host resolves the actual URL. */
          open?: ReviewPromptTarget;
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
    | OpenCommitInChecksMessage
    | FindCiBreakInChecksMessage
    | CommitCompareOutbound
    | CompareVersionsOutbound
    | CommitChangesPaneOutbound
    | TagsOutbound
    | LogFiltersOutbound;

/** How the user answered the review card. `later` is the only non-terminal outcome. */
export type ReviewPromptDecision = "rated" | "declined" | "later";

/** Where an answered review card wants the host to send the user. */
export type ReviewPromptTarget = "marketplace" | "feedback";

/** Runtime guard values for {@link ReviewPromptDecision}; the host validates before recording. */
export const REVIEW_PROMPT_DECISION_VALUES: readonly ReviewPromptDecision[] = [
    "rated",
    "declined",
    "later",
];

/** Runtime guard values for {@link ReviewPromptTarget}; the host validates before opening. */
export const REVIEW_PROMPT_TARGET_VALUES: readonly ReviewPromptTarget[] = [
    "marketplace",
    "feedback",
];

/**
 * Commit graph messages sent from the extension host to graph-capable webviews.
 *
 * Payloads are JSON-serializable snapshots produced from Git output and icon
 * theme resolution. Optional icon fields are omitted when the active file icon
 * theme cannot provide a serializable webview-safe resource or glyph payload.
 */
export type CommitGraphInbound =
    | {
          /** Opens the host-validated interactive-rebase dialog for this webview instance only. */
          type: "showRebaseDialog";
          /** Host-issued ID that the later submission must return from this same provider. */
          requestId: string;
          /** Ordered range rows including the pushed-history warning state. */
          commits: readonly InteractiveRebaseRangeCommit[];
          /** Fully qualified branch ref captured with the offered range. */
          branch: string;
          /** Whether at least one offered commit is already pushed. */
          hasPushed: boolean;
      }
    | {
          /** Opens the centered marketplace review card for this webview instance only. */
          type: "showReviewPrompt";
          /** Host-issued ID that the card's answer must return from this same provider. */
          requestId: string;
      }
    | {
          /** Response/update containing a page of `git log` commits. */
          type: "loadCommits";
          /** Commits parsed from Git log output; use `hash`, not row position, as the stable key. */
          commits: Commit[];
          /** Page-size heuristic indicating another `loadMore` request may return more commits. */
          hasMore: boolean;
          /** `false` replaces the current graph; `true` appends to the existing page list. */
          append: boolean;
          /** Full hashes from `git rev-list --branches --not --remotes` used for display badges. */
          unpushedHashes: string[];
          /**
           * The sidebar or card graph's repository, on a replacing page only (appends follow
           * it); a "Find where CI broke" menu takes it from the rows it opened on. Absent in
           * every other graph.
           */
          repoKey?: string;
      }
    | {
          /** State update carrying branch data and optional folder icon theme metadata. */
          type: "setBranches";
          /** Branches parsed from `git branch -a`; names are display and action identifiers. */
          branches: Branch[];
          /** Optional repository label for compact graph headers embedded in multi-repo views. */
          repositoryLabel?: string | null;
          /** Worktrees parsed from `git worktree list --porcelain -z` for branch navigation. */
          worktrees?: GitWorktree[];
          /**
           * The repository these branches and worktrees were read from. Absent when that is not
           * certain, and in the undocked tab, whose rows belong to its selected repository.
           */
          repoKey?: string;
          /** Default collapsed folder icon for branch tree groups when the theme resolves one. */
          folderIcon?: ThemeTreeIcon;
          /** Default expanded folder icon for branch tree groups when the theme resolves one. */
          folderExpandedIcon?: ThemeTreeIcon;
          /** Named folder icon overrides keyed by file-icon-theme folder name. */
          folderIconsByName?: ThemeFolderIconMap;
          /** Webview-safe font-face payloads needed to render glyph-based theme icons. */
          iconFonts?: ThemeIconFont[];
          /**
           * Whether the current branch has an upstream; absent producers are treated as
           * `true` so older payloads do not incorrectly disable remote Git actions.
           */
          currentBranchHasUpstream?: boolean;
          /** Whether the repository has at least one configured remote for fetch operations. */
          hasRemotes?: boolean;
          /** Number of commits the current branch is ahead of its upstream, when known. */
          currentBranchAhead?: number;
          /** Number of commits the current branch is behind its upstream, when known. */
          currentBranchBehind?: number;
          /** Current local branch name, when the repository is not detached. */
          currentBranchName?: string | null;
          /** Current branch upstream tracking ref, when configured. */
          currentBranchUpstream?: string | null;
          /**
           * Whether commit-check badges are enabled (the `commitChecks.enabled` setting).
           * Absent producers are treated as `true` so older payloads keep rendering badges;
           * `false` makes the webview withhold the badge callbacks so no button renders.
           */
          commitChecksEnabled?: boolean;
          /**
           * Whether the Git Log shows its CI column (`commitChecks.showCiColumn`). Absent means
           * off; hosts post it only while the Checks tab switch is on.
           */
          showCiColumn?: boolean;
      }
    | {
          /** State update echoing the branch filter that the host accepted. */
          type: "setSelectedBranch";
          /** Accepted Git branch name, or `null` when the filter was cleared or became stale. */
          branch: string | null;
      }
    | {
          /** State update echoing the text filter that the host accepted. */
          type: "setFilterText";
          /** Accepted fixed-text git-log filter. */
          text: string;
      }
    | {
          /** State update containing the currently selected commit detail. */
          type: "setCommitDetail";
          /** Git `show`/`diff-tree` detail snapshot; `detail.hash` is the stable action ID. */
          detail: CommitDetail;
          /** Default collapsed folder icon for commit file paths when available. */
          folderIcon?: ThemeTreeIcon;
          /** Default expanded folder icon for commit file paths when available. */
          folderExpandedIcon?: ThemeTreeIcon;
          /** Folder icon overrides for paths inside `detail.files`, keyed by folder name. */
          folderIconsByName?: ThemeFolderIconMap;
          /** Webview-safe font-face payloads needed to render glyph-based file icons. */
          iconFonts?: ThemeIconFont[];
          /** Repository of the commit, also for the Checks tab; absent hides that tab. */
          ciRepoKey?: string;
      }
    | {
          /** Event clearing commit detail panes after branch/filter changes or no selection. */
          type: "clearCommitDetail";
          /** True while branch filtering is expected to auto-select the first loaded commit. */
          loading?: boolean;
          /**
           * Repository the cleared pane belongs to now; a bisect of another repository is retired
           * even while no Checks tab is mounted. Absent = the host runs no bisect here.
           */
          ciRepoKey?: string;
      }
    | {
          /** Response for a failed Git log request; graph panes may clear stale rows. */
          type: "loadError";
          /** User-visible error text normalized by the host. */
          message: string;
          /** True when a page of more rows failed, which leaves the rows shown in place. */
          append: boolean;
      }
    | {
          /** General host error event for graph-side commands and theme refresh work. */
          type: "error";
          /** User-visible error text normalized by the host. */
          message: string;
      }
    | {
          /** GitHub check/status data for one commit hash. */
          type: "setCommitChecks";
          /** Normalized snapshot keyed by `snapshot.hash`. */
          snapshot: CommitChecksSnapshot;
      }
    | {
          /**
           * Host-driven visibility signal for the graph surface. Webviews cannot
           * trust `document.visibilityState` inside a VS Code iframe (it stays
           * `"visible"` while the view/tab is hidden), so the host forwards real
           * `WebviewView`/`WebviewPanel` visibility. Withholding demand while
           * hidden prevents commit-check polling against a hidden surface.
           */
          type: "setViewVisibility";
          /** `true` when the hosting view/panel is currently visible. */
          visible: boolean;
      }
    | CommitCiDetailMessage
    | CommitCiDetailInvalidatedMessage
    | CiLogPreviewMessage
    | CiLogResultMessage
    | CiActionResultMessage
    | CiHistoryMessage
    | ChangedSinceGreenMessage
    | CiBisectProgressMessage
    | CiBisectResultMessage
    | OpenChecksTabMessage
    | CommitCompareInbound
    | CommitFileStatsMessage
    | TagsInbound
    | LogFiltersInbound;
