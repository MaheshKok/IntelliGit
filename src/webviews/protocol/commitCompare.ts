// Messages for the commit graph's "Compare with Current" mode, shared by the bottom Git log and
// the undocked view. The mode lists the commits one branch has and the current branch lacks.
// Its Files view lists the files those commits changed: the listed side against the merge base.

import type { CommitFile, ThemeFolderIconMap, ThemeTreeIcon } from "../../types";

/** Which side's own commits the graph lists: the compared branch's, or the current branch's. */
export type CommitCompareDirection = "selected" | "current";

/** What the comparison shows: the listed side's commits, or the files they changed. */
export type CommitCompareViewMode = "log" | "files";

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
    readonly view: CommitCompareViewMode;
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
      }
    | {
          /** Switches between the Log and Files views; the host echoes it with `setCompare`. */
          type: "showCompareView";
          repositoryRoot?: string;
          view: CommitCompareViewMode;
      }
    | {
          /**
           * Sent by the Files view when it opens: the host answers with `setCompareFiles`, reading
           * the list only now. Nothing is read for Files before this request.
           */
          type: "requestCompareFiles";
          repositoryRoot?: string;
      }
    | {
          /** Line counts for rows of list `generation` that came into view. */
          type: "requestCompareFileStats";
          repositoryRoot?: string;
          generation: number;
          /** Paths of that list; anything else is refused. */
          paths: string[];
      }
    | {
          /** Opens one file of list `generation` in a diff; a list the host replaced is refused. */
          type: "openCompareFile";
          repositoryRoot?: string;
          generation: number;
          path: string;
      };

/** Each member of a union without its `repositoryRoot`. */
type WithoutRepository<T> = T extends unknown ? Omit<T, "repositoryRoot"> : never;

/**
 * A view switch or Files request as the commit list makes it; its host adds the repository the
 * comparison belongs to before posting it.
 */
export type CommitCompareFilesRequest = WithoutRepository<
    Extract<
        CommitCompareOutbound,
        {
            type:
                | "showCompareView"
                | "requestCompareFiles"
                | "requestCompareFileStats"
                | "openCompareFile";
        }
    >
>;

/** One listed file: the listed side's change against the merge base. */
export interface CommitCompareFile {
    /** Path on the listed side; the destination of a rename. Identifies the row. */
    readonly path: string;
    /** Path at the merge base of a renamed file. */
    readonly oldPath?: string;
    readonly status: CommitFile["status"];
    /** Line counts once the host read them for a visible row; absent while pending. */
    readonly additions?: number;
    readonly deletions?: number;
    /** Index into the list's `icons`. */
    readonly iconIndex?: number;
}

/** The Files view's content for one direction of one pair of tips. */
export type CommitCompareFilesState =
    | { readonly kind: "loading" }
    | {
          readonly kind: "listed";
          /** Full object ID of the merge base the listed side is compared with. */
          readonly base: string;
          readonly files: readonly CommitCompareFile[];
          /** More files changed than the list holds; it holds the first {@link limit} by path. */
          readonly truncated: boolean;
          readonly limit: number;
          /** Git skipped inexact rename detection because too many files changed. */
          readonly renameDetectionSkipped: boolean;
          /** File icons shared by rows, so a large list does not repeat them per file. */
          readonly icons: readonly ThemeTreeIcon[];
          readonly folderIcon?: ThemeTreeIcon;
          readonly folderExpandedIcon?: ThemeTreeIcon;
          readonly folderIconsByName: ThemeFolderIconMap;
      }
    /** The branches share no commit, so there is no merge base to list changes from. */
    | { readonly kind: "unrelated" }
    | { readonly kind: "error"; readonly message: string };

/** Line counts `[path, additions, deletions]` of listed files; binary files count zero lines. */
export type CommitCompareFileStat = [path: string, additions: number, deletions: number];

/** Comparison state a host posts to its graph webview. */
export type CommitCompareInbound =
    | {
          type: "setCompare";
          /** `null` when the graph is not comparing. */
          compare: CommitCompareView | null;
          /** True when a new first page follows, so the list selects its first row. */
          reloads: boolean;
          /**
           * The compared repository, for a host that checks the repository of each request. Swap
           * and Close send it back: right after a repository switch the rows shown may still be of
           * the last.
           */
          repoKey?: string;
      }
    | {
          /** Replaces the Files view's content; requests name `generation` to be served. */
          type: "setCompareFiles";
          generation: number;
          /** The listed side the content belongs to. */
          direction: CommitCompareDirection;
          files: CommitCompareFilesState;
      }
    | {
          /** Line counts for rows of list `generation`; `unavailable` names rows Git could not count. */
          type: "compareFileStats";
          generation: number;
          stats: CommitCompareFileStat[];
          unavailable?: string[];
      };
