import type { GitOps } from "../git/operations";
import type { IgnoredFileView, IgnoredFilesReply } from "../webviews/protocol/ignoredFiles";
import { getErrorMessage } from "../utils/errors";
import type { IconThemeService } from "./shared/IconThemeService";

/**
 * Reads one repository's ignored listing when the Ignored Files group asks for it.
 *
 * At most one listing runs: a newer request or `cancel` aborts the running Git process, and an
 * aborted listing posts nothing, so a reply always answers the latest request.
 */
export class IgnoredFilesLoader {
    private controller: AbortController | undefined;

    /** Stops the running listing; its reply is dropped. */
    cancel(): void {
        this.controller?.abort();
        this.controller = undefined;
    }

    /** Lists, decorates and posts; a failed listing posts its error instead of rows. */
    async load(
        requestId: unknown,
        root: string,
        gitOps: Pick<GitOps, "listIgnoredFiles">,
        icons: Pick<IconThemeService, "decorateFilePaths">,
        post: (reply: IgnoredFilesReply) => void,
    ): Promise<void> {
        if (typeof requestId !== "number" || !Number.isSafeInteger(requestId) || requestId < 0) {
            throw new Error("Invalid ignored-files request received from webview.");
        }
        this.cancel();
        const controller = new AbortController();
        this.controller = controller;
        try {
            const listing = await gitOps.listIgnoredFiles(controller.signal);
            const rows: IgnoredFileView[] = listing.entries.map((entry) => ({ ...entry }));
            // Icons are cosmetic: rows without them still render with the default glyph.
            const decorated = await icons.decorateFilePaths(rows).catch(() => rows);
            if (controller.signal.aborted) return;
            post({
                type: "ignoredFiles",
                repositoryRoot: root,
                requestId,
                files: decorated.map((row) => (row.directory ? { ...row, icon: undefined } : row)),
                truncated: listing.truncated,
            });
        } catch (error) {
            if (controller.signal.aborted) return;
            post({
                type: "ignoredFiles",
                repositoryRoot: root,
                requestId,
                files: [],
                truncated: false,
                error: getErrorMessage(error),
            });
        } finally {
            if (this.controller === controller) this.controller = undefined;
        }
    }
}
