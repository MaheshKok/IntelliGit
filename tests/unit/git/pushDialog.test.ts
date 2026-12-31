import { describe, expect, it } from "vitest";
import {
    buildPushArguments,
    isStaleLeaseRejection,
    readOutgoingCommits,
    readPushBranchState,
    type PushToTargetRequest,
} from "../../../src/git/pushDialog";
import type { GitExecutor } from "../../../src/git/executor";
import {
    findTrackingRefOfServerBranch,
    parseBranchMappingConfig,
} from "../../../src/git/serverBranchMapping";

const OID = "a".repeat(40);
const LEASE = "b".repeat(40);

function request(overrides: Partial<PushToTargetRequest> = {}): PushToTargetRequest {
    return {
        branch: "main",
        expectedOid: OID,
        remote: "origin",
        remoteBranch: "main",
        setUpstream: false,
        tags: "none",
        ...overrides,
    };
}

/** An executor answering each Git subcommand with fixed stdout, recording every argv. */
function fakeExecutor(outputs: Record<string, string>) {
    const calls: string[][] = [];
    const inputs: Array<string | undefined> = [];
    const executor = {
        runBinary: async (args: string[], options?: { input?: Buffer }) => {
            calls.push(args);
            inputs.push(options?.input?.toString("utf8"));
            return {
                stdout: Buffer.from(outputs[args[0]] ?? ""),
                stderr: Buffer.alloc(0),
                exitCode: 0,
                truncated: false,
            };
        },
    } as unknown as GitExecutor;
    return { executor, calls, inputs };
}

describe("buildPushArguments", () => {
    it("pushes the branch by its full name to the target's full ref after --end-of-options", () => {
        const pushed = request({ remoteBranch: "review/main" });
        expect(buildPushArguments(pushed)).toEqual([
            "push",
            "--porcelain",
            "--no-follow-tags",
            "--end-of-options",
            "origin",
            `refs/heads/${pushed.branch}:refs/heads/review/main`,
        ]);
    });

    it("pushes the branch by name for a new upstream too, and maps the tag modes to --follow-tags and --tags", () => {
        // The upstream is configured after the push; `--set-upstream` would need the branch name.
        expect(buildPushArguments(request({ setUpstream: true, tags: "follow" }))).toEqual([
            "push",
            "--porcelain",
            "--follow-tags",
            "--end-of-options",
            "origin",
            "refs/heads/main:refs/heads/main",
        ]);
        expect(buildPushArguments(request({ tags: "all" }))).toContain("--tags");
    });

    it("forces only with a lease on exactly the target ref at the tip IntelliGit read", () => {
        const args = buildPushArguments(
            request({ remoteBranch: "topic", forceWithLease: { expectedOid: LEASE } }),
        );
        expect(args).toContain(`--force-with-lease=refs/heads/topic:${LEASE}`);
        expect(args).not.toContain("--force");
        expect(args.filter((arg) => arg.startsWith("--force"))).toHaveLength(1);
    });
});

describe("isStaleLeaseRejection", () => {
    it("recognises Git's stale-info line and nothing else", () => {
        expect(
            isStaleLeaseRejection(
                new Error(
                    "git push exited with 1: To ../origin.git\n ! [rejected]        main -> main (stale info)\nerror: failed to push some refs",
                ),
            ),
        ).toBe(true);
        expect(
            isStaleLeaseRejection(
                new Error(" ! [rejected]        main -> main (non-fast-forward)"),
            ),
        ).toBe(false);
    });

    it("still recognises it when color.transport colors the line", () => {
        const esc = String.fromCharCode(27);
        expect(
            isStaleLeaseRejection(
                new Error(
                    `To ../origin.git\n ${esc}[31m! [rejected]        main -> main (stale info)${esc}[m\nerror: failed to push some refs`,
                ),
            ),
        ).toBe(true);
    });
});

describe("findTrackingRefOfServerBranch", () => {
    const config = (fetch: string[]) =>
        parseBranchMappingConfig(fetch.map((value) => `remote.origin.fetch\n${value}\0`).join(""));

    it("maps a server branch through the first matching fetch refspec", () => {
        expect(
            findTrackingRefOfServerBranch(
                config(["+refs/heads/*:refs/remotes/origin/*"]),
                "origin",
                "feature/x",
            ),
        ).toBe("refs/remotes/origin/feature/x");
        expect(
            findTrackingRefOfServerBranch(
                config(["+refs/heads/team/*:refs/remotes/origin/*", "+refs/heads/*:refs/x/*"]),
                "origin",
                "team/topic",
            ),
        ).toBe("refs/remotes/origin/topic");
    });

    it("keeps no tracking ref for an excluded, unmapped or other remote's branch", () => {
        const mapped = config(["+refs/heads/*:refs/remotes/origin/*", "^refs/heads/secret"]);
        expect(findTrackingRefOfServerBranch(mapped, "origin", "secret")).toBeUndefined();
        expect(findTrackingRefOfServerBranch(mapped, "upstream", "main")).toBeUndefined();
        expect(
            findTrackingRefOfServerBranch(
                config(["+refs/heads/main:refs/remotes/origin/main"]),
                "origin",
                "dev",
            ),
        ).toBeUndefined();
    });
});

describe("readPushBranchState", () => {
    const row = (fields: string[]) => `${fields.join("\0")}\n`;

    it("takes the exact branch row and falls back to origin without upstream", async () => {
        const { executor } = fakeExecutor({
            "for-each-ref":
                row(["refs/heads/topic/child", OID, "", "", "", ""]) +
                row(["refs/heads/topic", OID, "", "", "origin", ""]),
            remote: "upstream\norigin\n",
            config: "",
        });
        const state = await readPushBranchState(executor, "topic");
        expect(state).toMatchObject({
            branch: "topic",
            oid: OID,
            remotes: ["upstream", "origin"],
            defaultTarget: { remote: "origin", remoteBranch: "topic" },
        });
        expect(state?.upstream).toBeUndefined();
    });

    // git push treats such a remote as a repository path and fails; the dialog must not pick origin.
    it("refuses an upstream on a remote that is not configured, and invalid names", async () => {
        const { executor } = fakeExecutor({
            "for-each-ref": row(["refs/heads/main", OID, "gone", "refs/heads/main", "gone", ""]),
            remote: "origin\n",
            config: "",
        });
        await expect(readPushBranchState(executor, "main")).rejects.toThrow("'gone'");
        await expect(readPushBranchState(executor, "-bad")).rejects.toThrow();
    });

    it("has no default target without any remote", async () => {
        const { executor } = fakeExecutor({
            "for-each-ref": row(["refs/heads/main", OID, "", "", "", ""]),
            remote: "",
            config: "",
        });
        expect((await readPushBranchState(executor, "main"))?.defaultTarget).toBeUndefined();
    });
});

describe("readOutgoingCommits", () => {
    it("reads the commits on none of the remote-tracking tips the target was read with", async () => {
        const { executor, calls, inputs } = fakeExecutor({ log: "" });
        const tip = "c".repeat(40);
        await readOutgoingCommits(executor, OID, undefined, 500, {
            pageSize: 10,
            remoteTips: [tip],
        });
        expect(calls[0]).toEqual([
            "log",
            "-z",
            "--max-count=11",
            expect.stringMatching(/^--pretty=format:/),
            "--skip=500",
            "--stdin",
            "--",
        ]);
        expect(inputs[0]).toBe(`${OID}\n^${tip}\n`);
    });

    it("refuses anything but a full object ID and a whole page offset", async () => {
        const { executor } = fakeExecutor({});
        await expect(readOutgoingCommits(executor, "HEAD", undefined, 0)).rejects.toThrow();
        await expect(readOutgoingCommits(executor, OID, undefined, -1)).rejects.toThrow();
    });
});
