import { describe, expect, it, vi } from "vitest";
import type { IgnoredListing } from "../../../src/git/ignoreRules";
import { IgnoredFilesLoader } from "../../../src/views/ignoredFilesLoader";
import type { IgnoredFilesReply } from "../../../src/webviews/protocol/ignoredFiles";

const icons = {
    decorateFilePaths: async <T extends { path: string }>(items: T[]) =>
        items.map((item) => ({ ...item, icon: { glyph: "f" } })),
};

function deferredListing() {
    const pending: { resolve: (listing: IgnoredListing) => void; signal?: AbortSignal }[] = [];
    const gitOps = {
        listIgnoredFiles: vi.fn(
            (signal?: AbortSignal) =>
                new Promise<IgnoredListing>((resolve, reject) => {
                    pending.push({ resolve, signal });
                    signal?.addEventListener("abort", () => reject(new Error("aborted")));
                }),
        ),
    };
    return { gitOps, pending };
}

describe("IgnoredFilesLoader", () => {
    it("posts the capped listing with file icons; folders take the webview's folder icon", async () => {
        const posted: IgnoredFilesReply[] = [];
        const gitOps = {
            listIgnoredFiles: vi.fn(async () => ({
                entries: [
                    { path: "build", directory: true },
                    { path: "app.log", directory: false },
                ],
                truncated: true,
            })),
        };

        await new IgnoredFilesLoader().load(7, "/repo", gitOps, icons, (reply) =>
            posted.push(reply),
        );

        expect(posted).toEqual([
            {
                type: "ignoredFiles",
                repositoryRoot: "/repo",
                requestId: 7,
                files: [
                    { path: "build", directory: true, icon: undefined },
                    { path: "app.log", directory: false, icon: { glyph: "f" } },
                ],
                truncated: true,
            },
        ]);
    });

    it("rejects a malformed request before running Git", async () => {
        const gitOps = { listIgnoredFiles: vi.fn() };
        const loader = new IgnoredFilesLoader();

        for (const requestId of ["1", -1, 1.5, Number.NaN, undefined]) {
            await expect(
                loader.load(requestId, "/repo", gitOps, icons, () => undefined),
            ).rejects.toThrow("Invalid ignored-files request");
        }
        expect(gitOps.listIgnoredFiles).not.toHaveBeenCalled();
    });

    it("lets a newer request stop the older listing, whose reply is dropped", async () => {
        const { gitOps, pending } = deferredListing();
        const posted: IgnoredFilesReply[] = [];
        const loader = new IgnoredFilesLoader();

        const first = loader.load(1, "/repo", gitOps, icons, (reply) => posted.push(reply));
        const second = loader.load(2, "/repo", gitOps, icons, (reply) => posted.push(reply));
        expect(pending[0]?.signal?.aborted).toBe(true);
        pending[1]?.resolve({ entries: [], truncated: false });
        await Promise.all([first, second]);

        expect(posted.map((reply) => reply.requestId)).toEqual([2]);
    });

    it("stops the running listing on cancel without posting", async () => {
        const { gitOps, pending } = deferredListing();
        const post = vi.fn();
        const loader = new IgnoredFilesLoader();

        const running = loader.load(1, "/repo", gitOps, icons, post);
        loader.cancel();
        await running;

        expect(pending[0]?.signal?.aborted).toBe(true);
        expect(post).not.toHaveBeenCalled();
    });

    it("posts a failed listing as an error reply", async () => {
        const post = vi.fn();
        const gitOps = {
            listIgnoredFiles: vi.fn(async () => {
                throw new Error("fatal: not a git repository");
            }),
        };

        await new IgnoredFilesLoader().load(3, "/repo", gitOps, icons, post);

        expect(post).toHaveBeenCalledWith({
            type: "ignoredFiles",
            repositoryRoot: "/repo",
            requestId: 3,
            files: [],
            truncated: false,
            error: "fatal: not a git repository",
        });
    });
});
