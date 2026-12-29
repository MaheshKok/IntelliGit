// Answers a Changed Files pane's line-count requests for the visible rows of a comparison list.
// One instance per webview host: a request for another list, or a detail that shows none, stops
// the reads still running for the previous one.

import type { GitOps } from "../git/operations";
import { logGitOpsWarning } from "../git/operationSupport";
import type { CommitChangesScope } from "../types";
import type {
    CommitFileStatsMessage,
    CommitFileStatsReplyFile,
    CommitFileStatsRequestFile,
} from "../webviews/protocol/commitChanges";

/** A validated line-count request. */
export interface CommitFileStatsRequest {
    from: string;
    to: string;
    files: CommitFileStatsRequestFile[];
}

const listKey = (from: string, to: string): string => `${from}..${to}`;

/** The line-count reads of one webview host, for the list its Changed Files pane shows. */
export class CommitFileStatsReads {
    private current?: { key: string; controller: AbortController };

    /**
     * Reads the counts and posts them; a failed read posts its rows as unavailable. Nothing is
     * posted for a read that a request for another list, or {@link keepFor}, stopped.
     */
    async answer(
        request: CommitFileStatsRequest,
        git: Pick<GitOps, "readCommitFileStats">,
        post: (message: CommitFileStatsMessage) => void,
    ): Promise<void> {
        const { from, to } = request;
        const key = listKey(from, to);
        if (this.current?.key !== key) {
            this.current?.controller.abort();
            this.current = { key, controller: new AbortController() };
        }
        const { signal } = this.current.controller;
        let files: CommitFileStatsReplyFile[];
        try {
            files = await git.readCommitFileStats(from, to, request.files, signal);
        } catch (error) {
            if (signal.aborted) return;
            logGitOpsWarning("Failed to count the lines of compared files", error);
            files = request.files.map(({ path }) => ({
                path,
                additions: 0,
                deletions: 0,
                statsState: "unavailable",
            }));
        }
        if (signal.aborted) return;
        post({ type: "commitFileStats", from, to, files });
    }

    /** Stops the reads of every list but the one `scope` shows, if any. */
    keepFor(scope: CommitChangesScope | undefined): void {
        if (!this.current || (scope && this.current.key === listKey(scope.from, scope.to))) return;
        this.current.controller.abort();
        this.current = undefined;
    }
}
