import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
    l10n: { t: (message: string) => message },
    window: { createOutputChannel: () => ({ appendLine: vi.fn() }) },
}));

import { CommitFileStatsReads } from "../../../src/views/commitFileStats";
import type { CommitFileStatsReplyFile } from "../../../src/webviews/protocol/commitChanges";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((settle) => (resolve = settle));
    return { promise, resolve };
}

describe("CommitFileStatsReads", () => {
    it("posts the counts it read for the list that asked", async () => {
        const reads = new CommitFileStatsReads();
        const post = vi.fn();
        const git = {
            readCommitFileStats: vi.fn(async () => [
                { path: "a.ts", additions: 2, deletions: 1, statsState: "ready" as const },
            ]),
        };
        await reads.answer({ from: A, to: B, files: [{ path: "a.ts" }] }, git, post);
        expect(git.readCommitFileStats).toHaveBeenCalledWith(
            A,
            B,
            [{ path: "a.ts" }],
            expect.any(AbortSignal),
        );
        expect(post).toHaveBeenCalledWith({
            type: "commitFileStats",
            from: A,
            to: B,
            files: [{ path: "a.ts", additions: 2, deletions: 1, statsState: "ready" }],
        });
    });

    it("marks the rows of a failed read unavailable", async () => {
        const reads = new CommitFileStatsReads();
        const post = vi.fn();
        const git = { readCommitFileStats: vi.fn(async () => Promise.reject(new Error("bad"))) };
        await reads.answer({ from: A, to: B, files: [{ path: "a.ts" }] }, git, post);
        expect(post).toHaveBeenCalledWith({
            type: "commitFileStats",
            from: A,
            to: B,
            files: [{ path: "a.ts", additions: 0, deletions: 0, statsState: "unavailable" }],
        });
    });

    it("stops the reads of a list another list replaced, and posts nothing for them", async () => {
        const reads = new CommitFileStatsReads();
        const post = vi.fn();
        const first = deferred<CommitFileStatsReplyFile[]>();
        const signals: AbortSignal[] = [];
        const git = {
            readCommitFileStats: vi.fn(
                (_from: string, to: string, _files: unknown, signal?: AbortSignal) => {
                    signals.push(signal!);
                    return to === B ? first.promise : Promise.resolve([]);
                },
            ),
        };
        const old = reads.answer({ from: A, to: B, files: [{ path: "a.ts" }] }, git, post);
        await reads.answer({ from: A, to: C, files: [{ path: "b.ts" }] }, git, post);
        expect(signals[0].aborted).toBe(true);
        first.resolve([{ path: "a.ts", additions: 1, deletions: 0, statsState: "ready" }]);
        await old;
        expect(post).toHaveBeenCalledTimes(1);
        expect(post).toHaveBeenCalledWith(expect.objectContaining({ to: C }));
    });

    it("keeps the reads of the list a new detail still shows and stops any other", () => {
        const reads = new CommitFileStatsReads();
        const signals: AbortSignal[] = [];
        const git = {
            readCommitFileStats: vi.fn(
                (_from: string, _to: string, _files: unknown, signal?: AbortSignal) => {
                    signals.push(signal!);
                    return new Promise<CommitFileStatsReplyFile[]>(() => undefined);
                },
            ),
        };
        void reads.answer({ from: A, to: B, files: [{ path: "a.ts" }] }, git, vi.fn());
        reads.keepFor({ kind: "versions", from: A, to: B, commits: [], truncated: false });
        expect(signals[0].aborted).toBe(false);
        reads.keepFor(undefined);
        expect(signals[0].aborted).toBe(true);
    });
});
