import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({ l10n: { t: (message: string) => message } }));
const warnings = vi.hoisted(() => ({ logGitOpsWarning: vi.fn() }));
vi.mock("../../../src/git/operationSupport", () => warnings);

import type { GitTagList, GitTagRef } from "../../../src/git/tags";
import { BranchTagListController } from "../../../src/views/branchTagList";
import type { TagsInbound } from "../../../src/webviews/protocol/tags";

function tag(name: string, annotated = false): GitTagRef {
    const hash = name
        .padEnd(40, "0")
        .replace(/[^0-9a-f]/g, "a")
        .slice(0, 40);
    return { name, objectHash: annotated ? "f".repeat(40) : hash, hash, annotated };
}

/** A controller over a fake Git whose tag reads the test resolves by hand. */
function harness(initial: GitTagRef[] = []) {
    let tags = initial;
    let truncated = false;
    const posted: TagsInbound[] = [];
    const pending: Array<() => void> = [];
    let hold = false;
    const git = {
        listTagRefs: vi.fn(
            (signal?: AbortSignal) =>
                new Promise<GitTagList>((resolve, reject) => {
                    // Read now, as Git would: a later change is not in this answer.
                    const answer = { tags, truncated };
                    // Like the executor, a stopped read rejects.
                    signal?.addEventListener("abort", () => reject(new Error("aborted")));
                    if (hold) pending.push(() => resolve(answer));
                    else resolve(answer);
                }),
        ),
        readTagRef: vi.fn(async (name: string, _signal?: AbortSignal) =>
            tags.find((candidate) => candidate.name === name),
        ),
    };
    let repoKey: string | undefined = "/repo";
    const controller = new BranchTagListController({
        git: () => git,
        post: (message) => posted.push(message),
        repoKey: () => repoKey,
    });
    return {
        controller,
        git,
        posted,
        setTags: (next: GitTagRef[], cut = false) => {
            tags = next;
            truncated = cut;
        },
        setRepoKey: (next: string | undefined) => {
            repoKey = next;
        },
        hold: () => {
            hold = true;
        },
        release: () => {
            hold = false;
            for (const answer of pending.splice(0)) answer();
        },
        request: (requestId: number, filter = "", limit = 200) =>
            controller.handleMessage({ type: "requestTags", requestId, filter, limit }),
    };
}

describe("BranchTagListController", () => {
    it("reads no tag until the webview asks, then answers one window with the counts", async () => {
        const many = Array.from({ length: 5 }, (_, index) => tag(`v${index}`));
        const { git, posted, request } = harness([tag("v1.0", true), ...many]);
        expect(git.listTagRefs).not.toHaveBeenCalled();

        await request(1, "", 2);

        expect(posted).toEqual([
            {
                type: "setTags",
                requestId: 1,
                tags: [
                    {
                        name: "v1.0",
                        hash: tag("v1.0").hash,
                        objectHash: "f".repeat(40),
                        annotated: true,
                    },
                    {
                        name: "v0",
                        hash: tag("v0").hash,
                        objectHash: tag("v0").hash,
                        annotated: false,
                    },
                ],
                matched: 6,
                total: 6,
                repoKey: "/repo",
            },
        ]);
    });

    it("filters like the branch search, without case, and counts only the matches", async () => {
        const { posted, request } = harness([
            tag("release/V2"),
            tag("v1"),
            tag("release/v1"),
            tag("nightly"),
        ]);
        await request(1, "  RELEASE/v ");
        expect(posted.at(-1)).toMatchObject({
            tags: [{ name: "release/V2" }, { name: "release/v1" }],
            matched: 2,
            total: 4,
        });
    });

    it("serves every request from one read until the branch lists change", async () => {
        const { controller, git, posted, request, setTags } = harness([tag("v1")]);
        await request(1);
        await request(2, "v");
        await request(3, "", 400);
        expect(git.listTagRefs).toHaveBeenCalledTimes(1);

        setTags([tag("v2"), tag("v1")]);
        controller.branchesChanged();
        await request(4);
        expect(git.listTagRefs).toHaveBeenCalledTimes(2);
        expect(posted.at(-1)).toMatchObject({ requestId: 4, total: 2 });
    });

    it("shares a read that is still running with the requests that arrive meanwhile", async () => {
        const { git, posted, request, hold, release } = harness([tag("v1")]);
        hold();
        const first = request(1);
        const second = request(2, "v1");
        release();
        await Promise.all([first, second]);
        expect(git.listTagRefs).toHaveBeenCalledTimes(1);
        expect(posted.map((message) => message.requestId)).toEqual([1, 2]);
    });

    it("drops answers read for the repository it switched away from", async () => {
        const { controller, git, posted, request, hold, release, setRepoKey } = harness([
            tag("v1"),
        ]);
        hold();
        const stale = request(1);
        controller.reset();
        setRepoKey("/other");
        release();
        await stale;
        expect(posted).toEqual([]);
        // The read it was waiting for is stopped.
        expect(git.listTagRefs.mock.calls[0]?.[0]?.aborted).toBe(true);

        await request(2);
        expect(posted).toEqual([expect.objectContaining({ requestId: 2, repoKey: "/other" })]);
    });

    it("says the list stops short when Git was stopped at the output budget", async () => {
        const { posted, request, setTags } = harness();
        setTags([tag("v2"), tag("v1")], true);
        await request(1);
        expect(posted).toEqual([
            expect.objectContaining({ requestId: 1, matched: 2, total: 2, truncated: true }),
        ]);
    });

    it("sends what a tag points at when that is no commit", async () => {
        const { posted, request } = harness([
            { ...tag("snapshot"), targetType: "tree" },
            tag("v1"),
        ]);
        await request(1);
        expect(posted.at(-1)?.tags).toEqual([
            {
                name: "snapshot",
                hash: tag("snapshot").hash,
                objectHash: tag("snapshot").hash,
                annotated: false,
                targetType: "tree",
            },
            { name: "v1", hash: tag("v1").hash, objectHash: tag("v1").hash, annotated: false },
        ]);
    });

    it("stops a read the branch lists made stale and answers from a new one", async () => {
        const { controller, git, posted, request, hold, release, setTags } = harness([tag("v1")]);
        hold();
        const waiting = request(1);
        setTags([tag("v2"), tag("v1")]);
        controller.branchesChanged();
        expect(
            git.listTagRefs.mock.calls[0]?.[0]?.aborted,
            "a read nobody can use any more must be stopped",
        ).toBe(true);
        release();
        await vi.waitFor(() => expect(git.listTagRefs).toHaveBeenCalledTimes(2));
        release();
        await waiting;
        expect(posted, "the answer must come from the read after the change").toEqual([
            expect.objectContaining({ requestId: 1, total: 2 }),
        ]);
        expect(warnings.logGitOpsWarning).not.toHaveBeenCalled();
    });

    it("reads again when the branch lists change while a read finishes", async () => {
        const { controller, git, posted, request, hold, release, setTags } = harness([tag("v1")]);
        hold();
        const waiting = request(1);
        release();
        // The read has answered, but the request has not posted it yet.
        setTags([tag("v2"), tag("v1")]);
        controller.branchesChanged();
        await waiting;
        expect(git.listTagRefs).toHaveBeenCalledTimes(2);
        expect(posted, "a list read before the change must not be posted").toEqual([
            expect.objectContaining({ requestId: 1, total: 2 }),
        ]);
    });

    it("answers a failed read as failed and logs why", async () => {
        const { git, posted, request } = harness();
        git.listTagRefs.mockRejectedValueOnce(new Error("broken refs"));
        await request(7);
        expect(posted).toEqual([
            {
                type: "setTags",
                requestId: 7,
                tags: [],
                matched: 0,
                total: 0,
                failed: true,
                repoKey: "/repo",
            },
        ]);
        expect(warnings.logGitOpsWarning).toHaveBeenCalledWith(
            "Reading the tags for the branch tree failed",
            expect.any(Error),
        );
    });

    it.each([
        [{ requestId: "1", filter: "", limit: 200 }],
        [{ requestId: 1, filter: 4, limit: 200 }],
        [{ requestId: 1, filter: "x".repeat(256), limit: 200 }],
        [{ requestId: 1, filter: "", limit: 0 }],
        [{ requestId: 1, filter: "", limit: 1.5 }],
        [{ requestId: 1, filter: "", limit: 50_001 }],
    ])("refuses a malformed request %j before reading", async (payload) => {
        const { controller, git } = harness();
        await expect(
            controller.handleMessage({ type: "requestTags", ...payload } as never),
        ).rejects.toThrow();
        expect(git.listTagRefs).not.toHaveBeenCalled();
    });

    describe("isTagHistoryFilter", () => {
        it("looks one tag up while the section has read nothing", async () => {
            const { controller, git } = harness([tag("v1")]);
            await expect(controller.isTagHistoryFilter("refs/tags/v1")).resolves.toBe(true);
            await expect(controller.isTagHistoryFilter("refs/tags/gone")).resolves.toBe(false);
            expect(git.readTagRef.mock.calls).toEqual([
                ["v1", expect.any(AbortSignal)],
                ["gone", expect.any(AbortSignal)],
            ]);
            expect(git.readTagRef.mock.calls[0]?.[1]?.aborted).toBe(false);
            expect(git.listTagRefs).not.toHaveBeenCalled();
        });

        it("answers from the list the open section read, without Git", async () => {
            const { controller, git, request } = harness([tag("v1")]);
            await request(1);
            await expect(controller.isTagHistoryFilter("refs/tags/v1")).resolves.toBe(true);
            await expect(controller.isTagHistoryFilter("refs/tags/v2")).resolves.toBe(false);
            expect(git.readTagRef).not.toHaveBeenCalled();
        });

        it("looks a tag up when the list the section read was cut short", async () => {
            const { controller, git, request, setTags } = harness();
            setTags([tag("v2")], true);
            await request(1);
            setTags([tag("v2"), tag("v1")], true);
            await expect(
                controller.isTagHistoryFilter("refs/tags/v1"),
                "a tag past the cut is still a tag",
            ).resolves.toBe(true);
            expect(git.readTagRef).toHaveBeenCalledTimes(1);
        });

        it("looks again when the refs change during its lookup", async () => {
            const { controller, git, setTags } = harness([tag("v1")]);
            git.readTagRef.mockImplementationOnce(async () => {
                // Read before the change, as Git would have answered.
                const answer = tag("v1");
                setTags([]);
                controller.branchesChanged();
                return answer;
            });
            await expect(
                controller.isTagHistoryFilter("refs/tags/v1"),
                "the answer read before the change is stale",
            ).resolves.toBe(false);
            expect(git.readTagRef).toHaveBeenCalledTimes(2);
        });

        it("is no tag filter for a branch name or an invalid ref", async () => {
            const { controller, git } = harness([tag("v1")]);
            await expect(controller.isTagHistoryFilter("v1")).resolves.toBe(false);
            await expect(controller.isTagHistoryFilter("refs/heads/v1")).resolves.toBe(false);
            await expect(controller.isTagHistoryFilter("refs/tags/a..b")).resolves.toBe(false);
            expect(git.readTagRef).not.toHaveBeenCalled();
        });

        it("keeps the filter when the lookup fails, so the log read reports the failure", async () => {
            const { controller, git } = harness();
            git.readTagRef.mockRejectedValueOnce(new Error("locked"));
            await expect(controller.isTagHistoryFilter("refs/tags/v1")).resolves.toBe(true);
            expect(warnings.logGitOpsWarning).toHaveBeenCalledWith(
                "Looking up the tag the Git log is filtered by failed",
                expect.any(Error),
            );
        });
    });
});
