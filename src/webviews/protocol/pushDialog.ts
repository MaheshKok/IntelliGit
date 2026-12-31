// Messages of the Push dialog. The host owns the repository, the branch and every commit it
// lists; the webview only names a target, a listed commit and the push options.

import type { PushTagMode } from "../../git/pushTypes";

export type { PushTagMode };

/** One commit the push would send. */
export interface PushDialogCommit {
    hash: string;
    shortHash: string;
    subject: string;
    author: string;
    /** ISO 8601 author date. */
    date: string;
}

/** One file a listed commit changes. */
export interface PushDialogFile {
    path: string;
    /** Source path of a rename or copy. */
    oldPath?: string;
    status: "A" | "M" | "D" | "R" | "C" | "T";
}

/** The server branch the push goes to. */
interface PushDialogTarget {
    remote: string;
    remoteBranch: string;
    /** True when the remote is not known to have the branch: the push creates it. */
    isNew: boolean;
}

/** Everything the dialog shows for one revision of its target. */
export interface PushDialogState {
    /** Increases with every new read; requests name the revision they were made for. */
    revision: number;
    /** `push.followTags`: Push tags starts checked, following tags as `git push` would. */
    followTags?: boolean;
    /**
     * What a plain `git push` would update (`<source>:<destination>`), for push settings that send
     * more than this branch; Push as Git would runs it when the branch is checked out.
     */
    gitPush?: { refs: string[]; error?: string; forced?: boolean; canPushAsGit: boolean };
    /** Increases when an entry point opens the dialog again; the options then start over. */
    session: number;
    /** Repository folder name. */
    repository: string;
    branch: string;
    remotes: string[];
    target: PushDialogTarget;
    /** `remote/branch` the local branch tracks, when it tracks one. */
    upstream?: string;
    /** True when the push makes the target the branch's upstream. */
    setUpstream: boolean;
    commits: PushDialogCommit[];
    hasMore: boolean;
    /** How many commits the push sends in all; more than are listed while `hasMore`. */
    commitTotal: number;
    /**
     * The commits the target has that the branch does not: what a force push removes from the
     * server. At most one page; `removedHasMore` says when there are more.
     */
    removed: PushDialogCommit[];
    removedHasMore: boolean;
    /** Whether Force push starts checked, as from the Force Push… action. */
    force: boolean;
}

/** Host → webview. */
export type PushDialogInbound =
    | { type: "state"; state: PushDialogState; error?: string }
    /** A new target is being read; the listed commits are out of date. */
    | { type: "loading" }
    | { type: "commits"; revision: number; commits: PushDialogCommit[]; hasMore: boolean }
    | {
          type: "files";
          revision: number;
          hash: string;
          files: PushDialogFile[];
          /** True when the commit changes more files than are listed. */
          truncated: boolean;
      }
    | { type: "pushing"; pushing: boolean }
    | { type: "error"; message: string };

/** Webview → host. */
export type PushDialogOutbound =
    | { type: "ready" }
    | { type: "reload" }
    | { type: "cancel" }
    /** Git's own push, for push settings the dialog cannot show as one branch. */
    | { type: "pushAsGit"; revision: number }
    | { type: "setTarget"; remote: string; remoteBranch: string }
    | { type: "loadMore"; revision: number }
    | { type: "selectCommit"; revision: number; hash: string }
    | {
          type: "push";
          revision: number;
          remote: string;
          remoteBranch: string;
          tags: PushTagMode;
          force: boolean;
      };
