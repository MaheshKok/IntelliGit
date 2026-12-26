/** Commit metadata shared by file, selection and folder history rows. */
export interface HistoryCommit {
    hash: string;
    parents: string[];
    /** Current local ref names pointing to this commit; annotated tags use their peeled target. */
    refs?: { name: string; kind: "tag" | "branch" | "remote" }[];
    subject: string;
    authorName: string;
    authorEmail: string;
    authoredAt: string;
    committerName: string;
    committerEmail: string;
    committedAt: string;
}

/** How one revision changed a file. */
type FileHistoryStatus = "added" | "modified" | "deleted" | "renamed" | "type-changed";

/** A file change with the path belonging to that revision, including rename ancestry. */
export interface FileHistoryEntry extends HistoryCommit {
    pathAtRevision: string;
    previousPath?: string;
    status: FileHistoryStatus;
}

/** One file changed inside a folder by a compared pair of revisions. */
export interface HistoryChangedFile {
    path: string;
    /** The name before a rename, which only exists on the older side. */
    previousPath?: string;
    status: FileHistoryStatus;
}
