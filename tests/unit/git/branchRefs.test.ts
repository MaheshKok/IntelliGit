import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
    branchRevision,
    historyFilterRevision,
    isBranchHistoryFilter,
    resolveBranchSelections,
    toBranchSelection,
} from "../../../src/git/branchRefs";
import type { Branch } from "../../../src/types";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const execFileAsync = promisify(execFile);

function branch(name: string, isRemote: boolean): Branch {
    return { name, hash: "abc1234", isRemote, isCurrent: false, ahead: 0, behind: 0 };
}

const LOCAL = branch("origin/feature", false);
const REMOTE = branch("origin/feature", true);
const MAIN = branch("main", false);
const BRANCHES = [MAIN, LOCAL, REMOTE];

describe("resolveBranchSelections", () => {
    it("keeps a local and a remote branch with the same name apart", () => {
        expect(
            resolveBranchSelections(BRANCHES, [{ name: "origin/feature", isRemote: true }]),
        ).toEqual({ selected: [REMOTE], missing: [] });
        expect(
            resolveBranchSelections(BRANCHES, [
                { name: "origin/feature", isRemote: false },
                { name: "origin/feature", isRemote: true },
                { name: "origin/feature", isRemote: true },
            ]),
        ).toEqual({ selected: [LOCAL, REMOTE], missing: [] });
    });

    it("accepts a name without a kind only when it names one branch", () => {
        expect(resolveBranchSelections(BRANCHES, [{ name: "main" }])).toEqual({
            selected: [MAIN],
            missing: [],
        });
        expect(resolveBranchSelections(BRANCHES, [{ name: "origin/feature" }])).toEqual({
            selected: [],
            missing: ["origin/feature"],
        });
    });

    it("keeps the commit each selected row showed", () => {
        expect(
            resolveBranchSelections(BRANCHES, [
                { name: "origin/feature", isRemote: true, seenHash: "f".repeat(40) },
            ]).selected,
        ).toEqual([{ ...REMOTE, seenHash: "f".repeat(40) }]);
        expect(toBranchSelection({ ...REMOTE, seenHash: "f".repeat(40) })).toEqual({
            name: "origin/feature",
            isRemote: true,
            seenHash: "f".repeat(40),
        });
    });

    it("reads legacy names and rows with a kind", () => {
        expect(toBranchSelection("main")).toEqual({ name: "main" });
        expect(toBranchSelection(REMOTE)).toEqual({ name: "origin/feature", isRemote: true });
    });
});

describe("historyFilterRevision", () => {
    it("reads the full ref of the branch a filter names", () => {
        expect(historyFilterRevision(BRANCHES, null)).toBeUndefined();
        expect(historyFilterRevision(BRANCHES, "main")).toBe("refs/heads/main");
        expect(historyFilterRevision(BRANCHES, "origin/feature")).toBe("refs/heads/origin/feature");
        expect(historyFilterRevision(BRANCHES, "remotes/origin/feature")).toBe(
            "refs/remotes/origin/feature",
        );
        expect(historyFilterRevision(BRANCHES, "gone")).toBe("gone");
    });
});

describe("isBranchHistoryFilter", () => {
    it("accepts branch names and Git's name for a remote branch a local one shadows", () => {
        expect(isBranchHistoryFilter(BRANCHES, "main")).toBe(true);
        expect(isBranchHistoryFilter(BRANCHES, "remotes/origin/feature")).toBe(true);
        expect(isBranchHistoryFilter(BRANCHES, "remotes/main")).toBe(false);
        expect(isBranchHistoryFilter(BRANCHES, "gone")).toBe(false);
    });
});

describe("branchRevision", () => {
    it("reaches the remote branch when a local branch has the same name", async () => {
        const repo = await mkdtemp(path.join(tmpdir(), "intelligit-branch-refs-"));
        const git = async (...args: string[]): Promise<string> =>
            (await execFileAsync("git", args, { cwd: repo })).stdout.trim();
        try {
            await git("init", "-b", "main");
            await git("config", "user.email", "test@example.com");
            await git("config", "user.name", "Test");
            await git("remote", "add", "origin", "https://example.invalid/repo.git");
            await git("commit", "--allow-empty", "-m", "base");
            await git("branch", "origin/feature");
            await git("commit", "--allow-empty", "-m", "remote");
            await git("update-ref", "refs/remotes/origin/feature", "HEAD");
            const remoteTip = await git("rev-parse", "HEAD");
            await git("reset", "--hard", "HEAD~1");

            const revision = branchRevision(REMOTE);
            expect(await git("rev-parse", revision)).toBe(remoteTip);
            // A tag named like a local branch would win over the bare name.
            await git("tag", "main", remoteTip);
            expect(await git("rev-parse", branchRevision(MAIN))).not.toBe(remoteTip);

            await git("checkout", "--track", revision);
            expect(await git("rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
            expect(await git("rev-parse", "--symbolic-full-name", "@{upstream}")).toBe(
                "refs/remotes/origin/feature",
            );

            await git("checkout", "-b", "from-remote", revision);
            expect(await git("rev-parse", "HEAD")).toBe(remoteTip);
            await git("branch", `--set-upstream-to=${revision}`, "main");
            expect(await git("rev-parse", "--symbolic-full-name", "main@{upstream}")).toBe(
                "refs/remotes/origin/feature",
            );

            await git("checkout", "main", "--");
            await git("merge", "--ff-only", revision);
            expect(await git("rev-parse", "HEAD")).toBe(remoteTip);
        } finally {
            await removeScratchDirectories(repo);
        }
    });
});
