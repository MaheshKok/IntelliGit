// Messages for what a Changed Files list compares, shared by the Git log graphs, the undocked
// view and the Changed Files view: Compare Versions of two selected commits, the parent a merge
// commit is compared with, the line counts of such a list's visible rows, and opening one file's
// diff between the two sides the list compares.

import type { CommitFile } from "../../types";

/** A file whose line counts a visible row asks for; a rename's source path is read with it. */
export type CommitFileStatsRequestFile = Pick<CommitFile, "path" | "oldPath">;

/** Line counts of one listed file; `unavailable` when its read failed. */
export type CommitFileStatsReplyFile = Pick<CommitFile, "path" | "additions" | "deletions"> & {
    statsState: "ready" | "unavailable";
};

/**
 * Compare Versions, sent by a graph webview's commit menu with exactly two rows selected. The
 * pane's own requests are {@link CommitChangesPaneOutbound}.
 */
export type CompareVersionsOutbound = {
    type: "compareVersions";
    /** `repoKey` of the rows; the host refuses another repository. */
    repositoryRoot?: string;
    /** The row the Changed Files pane shows; it stays selected, so the list keeps both rows. */
    hash: string;
    /** The lower of the two rows, the left side. */
    older: string;
    /** The upper of the two rows, the right side. */
    newer: string;
};

/** Requests a Changed Files pane sends to its host. */
export type CommitChangesPaneOutbound =
    | {
          /**
           * Opens one listed file's diff. Without `fromHash` the left side is the commit's parent:
           * the parent numbered `parentNumber` for a merge commit (the host asks when a merge names
           * none), the only parent otherwise. With `fromHash` it is that revision, the left side of
           * a comparison.
           */
          type: "openCommitFileDiff";
          /** Right side: the commit, or the right side of a comparison. */
          commitHash: string;
          /** Repository-relative path on the right side, as Git listed it; host validates it. */
          filePath: string;
          /** Path on the left side of a rename or copy. */
          oldPath?: string;
          /** 1-based parent of a merge commit the list compares with. */
          parentNumber?: number;
          /** Left side of a comparison. */
          fromHash?: string;
      }
    | {
          /** "Changes to Parents": compare the merge commit `hash` with parent `parent`. */
          type: "selectCommitParent";
          hash: string;
          /** 1-based parent number. */
          parent: number;
      }
    | {
          /** Line counts for rows that became visible, of the list from `from` to `to`. */
          type: "requestCommitFileStats";
          from: string;
          to: string;
          files: CommitFileStatsRequestFile[];
      };

/** Opens one listed file's diff between the two sides its list compares. */
export type OpenCommitFileDiffMessage = Extract<
    CommitChangesPaneOutbound,
    { type: "openCommitFileDiff" }
>;

/** The host's answer to `requestCommitFileStats`, posted to the pane that asked. */
export type CommitFileStatsMessage = {
    type: "commitFileStats";
    from: string;
    to: string;
    files: CommitFileStatsReplyFile[];
};
