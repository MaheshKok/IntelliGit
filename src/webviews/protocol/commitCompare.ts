// Messages for the commit graph's "Compare with Current" mode, shared by the bottom Git log and
// the undocked view. The mode lists the commits one branch has and the current branch lacks.

/** Which side's own commits the graph lists: the compared branch's, or the current branch's. */
export type CommitCompareDirection = "selected" | "current";

/** How many commits each side has that the other lacks, once the host has listed them. */
export type CommitCompareCount =
    | { readonly kind: "counting" }
    | { readonly kind: "counted"; readonly selected: number; readonly current: number }
    /** Too many commits to list; the graph still pages them, without a total. */
    | { readonly kind: "overLimit"; readonly limit: number }
    | { readonly kind: "unavailable" };

/** The comparison the graph is showing, as the host last resolved it. */
export interface CommitCompareView {
    /** Branch picked from the branch menu, as named in the branch list. */
    readonly selected: string;
    /** Whether {@link selected} is a remote-tracking branch. */
    readonly selectedIsRemote: boolean;
    /** The current branch's name, or `HEAD` when it is detached. */
    readonly current: string;
    readonly direction: CommitCompareDirection;
    readonly count: CommitCompareCount;
    /**
     * Parents where the listed side's history stops. The graph draws a short stub to them instead
     * of a lane that runs to the bottom. Empty until the host has listed both sides.
     */
    readonly boundary: readonly string[];
}

/** Comparison requests a graph webview sends to its host. */
export type CommitCompareOutbound =
    | {
          /** Starts comparing a branch from the branch list with the current branch. */
          type: "compareWithCurrent";
          /** `repoKey` of the message that brought the row; the host refuses another repository. */
          repositoryRoot?: string;
          /** `Branch.name` from the latest branch list; the host looks it up again. */
          branchName: string;
          /** Keeps a local `origin/x` apart from the remote-tracking `origin/x`. */
          isRemote: boolean;
      }
    | {
          /** Shows the other side's own commits. */
          type: "swapCompare";
          /** `repoKey` of the compared rows; the host refuses another repository. */
          repositoryRoot?: string;
      }
    | {
          /** Leaves the comparison and restores the graph's previous branch filter. */
          type: "closeCompare";
          /** `repoKey` of the compared rows; the host refuses another repository. */
          repositoryRoot?: string;
      };

/** Comparison state a host posts to its graph webview. */
export type CommitCompareInbound = {
    type: "setCompare";
    /** `null` when the graph is not comparing. */
    compare: CommitCompareView | null;
    /** True when a new first page follows, so the list selects its first row. */
    reloads: boolean;
    /**
     * The compared repository, for a host that checks the repository of each request. Swap and
     * Close send it back: right after a repository switch the rows shown may still be of the last.
     */
    repoKey?: string;
};
