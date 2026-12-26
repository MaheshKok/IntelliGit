import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    preparePullUpdate,
    pullUpdateWithinGate,
    type PullUpdateContext,
    type PullUpdateSource,
} from "../../../src/git/updateWithLocalChanges";
import { removeScratchDirectoriesSync } from "../../helpers/scratchDirectories";

describe("pull with local changes contract", () => {
    let root: string;
    let expected: PullUpdateContext;
    let dirty: boolean;
    let branch: string;
    let stashName: string;
    let stashes: string;
    let applyCalls: number;
    let upstreamHeaders: string;
    let upstreamTip: string;
    const owned = "a".repeat(40);
    const other = "b".repeat(40);
    const fetched = "d".repeat(40);
    const fetchedSource = { kind: "fetchedUpstream", branch: "main", tip: fetched } as const;
    let intercept: (args: string[]) => Promise<string | undefined>;
    let run: ReturnType<typeof vi.fn<(args: string[]) => Promise<string>>>;

    beforeEach(() => {
        root = mkdtempSync(path.join(tmpdir(), "intelligit-update-unit-"));
        expected = {
            repositoryRoot: root,
            branch: "main",
            head: "c".repeat(40),
            upstream: "refs/remotes/origin/main",
            dirty: true,
        };
        dirty = true;
        branch = "main";
        stashName = "";
        stashes = "";
        applyCalls = 0;
        upstreamHeaders = "# branch.upstream origin/main\0# branch.ab +0 -1\0";
        upstreamTip = fetched;
        intercept = async () => undefined;
        run = vi.fn(async (args: string[]): Promise<string> => {
            const overridden = await intercept(args);
            if (overridden !== undefined) return overridden;
            if (args[0] === "rev-parse") {
                if (args[1] === "--show-toplevel" || args[1] === "--absolute-git-dir") return root;
                if (args[1] === "--verify") return `${upstreamTip}\n`;
                return expected.upstream;
            }
            if (args[0] === "status")
                return `# branch.oid ${expected.head}\0# branch.head ${branch}\0${upstreamHeaders}${dirty ? "1 .M N... 100644 100644 100644 a b local.txt\0" : ""}`;
            if (args[0] === "fmt-merge-msg") return "Merge remote-tracking branch 'origin/main'\n";
            if (args[0] === "stash" && args[1] === "list") return stashes;
            if (args[0] === "stash" && args[1] === "push") {
                stashName = args[4];
                stashes = `${owned}\0On main: ${stashName}\0${stashes}`;
                dirty = false;
            }
            if (args[0] === "stash" && args[1] === "apply") {
                applyCalls++;
                dirty = true;
            }
            return "";
        });
    });

    afterEach(() => removeScratchDirectoriesSync(root));

    /** Runs the approved transaction and checks the permanent no-deletion boundary on every case. */
    async function update(
        saveLocalChanges = true,
        strategy: "rebase" | "merge" = "rebase",
        source?: PullUpdateSource,
    ) {
        const result = await pullUpdateWithinGate(run, {
            expected,
            saveLocalChanges,
            strategy,
            ...(source ? { source } : {}),
        });
        expect(
            run.mock.calls.some(
                ([args]) => args[0] === "stash" && ["drop", "pop", "clear"].includes(args[1]),
            ),
            "no outcome may delete a stash",
        ).toBe(false);
        return result;
    }

    it.each([
        ["rebase", ["pull", "--rebase", "--no-autostash"]],
        ["merge", ["pull", "--no-rebase", "--no-autostash", "--no-edit", "--ff"]],
    ] as const)("uses the explicit %s integration command", async (strategy, args) => {
        expect(await update(true, strategy)).toMatchObject({ kind: "complete" });
        expect(run).toHaveBeenCalledWith([...args]);
        expect(run).toHaveBeenCalledWith(["stash", "apply", "--index", owned]);
        expect(applyCalls, "exactly one indexed restoration").toBe(1);
    });

    it("dirty work without consent requires confirmation without mutating", async () => {
        expect(await update(false)).toMatchObject({ kind: "confirmation-required" });
        expect(run.mock.calls.some(([args]) => ["stash", "pull"].includes(args[0]))).toBe(false);
    });

    it("changed branch after consent refuses before saving and names the branch", async () => {
        branch = "another";
        expect(await update()).toEqual({
            kind: "refused",
            reason: "context-changed",
            branchChange: { checkedOut: "another", expected: "main", fromMenu: false },
        });
        expect(run.mock.calls.some(([args]) => args[0] === "stash")).toBe(false);
    });

    it("another repository stays a plain context change, whatever its branch", async () => {
        expected = { ...expected, repositoryRoot: path.join(root, "other"), branch: "elsewhere" };
        expect(await update()).toEqual({ kind: "refused", reason: "context-changed" });
        expect(run.mock.calls.some(([args]) => args[0] === "stash")).toBe(false);
    });

    it("stash ownership survives newer entries and duplicate references to the owned object", async () => {
        stashes = `${other}\0On main: prior stash\0`;
        intercept = async (args) => {
            if (args[0] === "pull")
                stashes = `${other}\0On main: later user stash\0${stashes}${owned}\0On main: ${stashName}\0`;
            return undefined;
        };
        const result = await update();
        expect(result).toMatchObject({ kind: "complete", backup: { oid: owned } });
        expect(run).toHaveBeenCalledWith(["pull", "--rebase", "--no-autostash"]);
        expect(run).toHaveBeenCalledWith(["stash", "apply", "--index", owned]);
        expect(applyCalls, "exactly one indexed restoration").toBe(1);
        expect(stashes).toContain(other);
        expect(stashes).toContain(owned);
    });

    it("failed stash enumeration is never treated as an empty stack", async () => {
        intercept = async (args) => {
            if (args[0] === "stash" && args[1] === "list") throw new Error("cannot read reflog");
            return undefined;
        };
        expect(await update()).toMatchObject({
            kind: "failed",
            phase: "save",
            localChanges: "untouched",
        });
        expect(run.mock.calls.some(([args]) => args[1] === "push" || args[0] === "pull")).toBe(
            false,
        );
    });

    it("failed save reports a backup already created and never pulls or blindly restores", async () => {
        intercept = async (args) => {
            if (args[0] === "stash" && args[1] === "push") {
                stashes = `${owned}\0On main: ${args[4]}\0`;
                throw new Error("cleanup failed after writing stash");
            }
            return undefined;
        };
        expect(await update()).toMatchObject({
            kind: "failed",
            phase: "save",
            localChanges: "uncertain",
            backup: { oid: owned },
        });
        expect(run.mock.calls.some(([args]) => args[0] === "pull" || args[1] === "apply")).toBe(
            false,
        );
    });

    it("a no-change save cannot claim an older stash by English output", async () => {
        stashes = `${other}\0On main: old user stash\0`;
        intercept = async (args) =>
            args[0] === "stash" && args[1] === "push" ? "Saved working directory" : undefined;
        expect(await update()).toMatchObject({
            kind: "failed",
            phase: "save",
            backupName: expect.stringContaining("IntelliGit update:"),
        });
        expect(run.mock.calls.some(([args]) => args[0] === "pull" || args[1] === "apply")).toBe(
            false,
        );
    });

    it("failed ownership inspection preserves the searchable name", async () => {
        intercept = async (args) => {
            if (args[0] === "stash" && args[1] === "list" && stashName)
                throw new Error("interrupted after saving");
            return undefined;
        };
        expect(await update()).toMatchObject({
            kind: "failed",
            phase: "save",
            backupName: expect.stringContaining("IntelliGit update:"),
        });
        expect(run.mock.calls.some(([args]) => args[0] === "pull")).toBe(false);
    });

    it("residual dirt after saving prevents integration and automatic restoration", async () => {
        intercept = async (args) => {
            if (args[0] === "status" && stashName) dirty = true;
            return undefined;
        };
        expect(await update()).toMatchObject({
            kind: "failed",
            phase: "save",
            backup: { oid: owned },
        });
        expect(run.mock.calls.some(([args]) => args[0] === "pull" || args[1] === "apply")).toBe(
            false,
        );
    });

    it("failed pull and failed indexed restoration without unmerged paths reports both failures", async () => {
        const pullError = new Error("network is down");
        const restoreError = new Error("index application failed");
        intercept = async (args) => {
            if (args[0] === "pull") throw pullError;
            if (args[0] === "stash" && args[1] === "apply") throw restoreError;
            return undefined;
        };
        const result = await update();
        expect(result, "failed restoration must never become complete").toMatchObject({
            kind: "restore-failed",
            integration: "failed",
            integrationError: pullError,
            error: restoreError,
            hasUnmergedPaths: false,
            backup: { oid: owned },
        });
        expect(run.mock.calls.filter(([args]) => args[1] === "apply")).toEqual([
            [["stash", "apply", "--index", owned]],
        ]);
    });

    it("missing owned object never falls back to another stash", async () => {
        intercept = async (args) => {
            if (args[0] === "cat-file") throw new Error("missing saved object");
            return undefined;
        };
        expect(await update()).toMatchObject({ kind: "restore-failed", backup: { oid: owned } });
        expect(applyCalls).toBe(0);
    });

    it("active rebase after pull retains backup without applying", async () => {
        intercept = async (args) => {
            if (args[0] === "pull") writeFileSync(path.join(root, "REBASE_HEAD"), "irrelevant");
            if (args[0] === "pull") writeFileSync(path.join(root, "rebase-merge"), "active");
            return undefined;
        };
        const result = await update();
        expect(applyCalls, "must not restore into an active rebase").toBe(0);
        expect(result).toMatchObject({
            kind: "integration-conflict",
            backup: { oid: owned },
        });
    });

    it("branch change during restoration cannot produce complete", async () => {
        intercept = async (args) => {
            if (args[0] === "stash" && args[1] === "apply") branch = "changed";
            return undefined;
        };
        expect(await update()).toMatchObject({ kind: "restore-failed", integration: "succeeded" });
    });

    it.each(["branch", "dirty"])(
        "unexpected %s after integration retains backup without restoration",
        async (change) => {
            intercept = async (args) => {
                if (args[0] === "pull") {
                    if (change === "branch") branch = "another";
                    else dirty = true;
                }
                return undefined;
            };
            expect(await update()).toMatchObject({
                kind: "failed",
                phase: "pull",
                localChanges: "saved",
                backup: { oid: owned },
            });
            expect(applyCalls).toBe(0);
        },
    );

    it("interruption while probing before pull retains the identified backup", async () => {
        intercept = async (args) => {
            if (args[0] === "status" && stashName)
                throw new Error("interrupted before integration");
            return undefined;
        };
        expect(await update()).toMatchObject({
            kind: "failed",
            phase: "save",
            backup: { oid: owned },
        });
        expect(run.mock.calls.some(([args]) => args[0] === "pull" || args[1] === "apply")).toBe(
            false,
        );
    });

    it.each([
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "sequencer",
        "rebase-merge",
        "rebase-apply",
    ])("%s refuses before creating any backup", async (marker) => {
        writeFileSync(path.join(root, marker), "active");
        expect(await preparePullUpdate(run)).toEqual({
            kind: "refused",
            reason: "active-operation",
        });
        expect(await update()).toEqual({ kind: "refused", reason: "active-operation" });
        expect(run.mock.calls.some(([args]) => args[0] === "stash")).toBe(false);
    });

    it.each([
        ["rebase", ["pull", "--rebase", "--no-autostash", "origin", "refs/heads/release/1.2"]],
        [
            "merge",
            [
                "pull",
                "--no-rebase",
                "--no-autostash",
                "--no-edit",
                "--ff",
                "origin",
                "refs/heads/release/1.2",
            ],
        ],
    ] as const)("a remote branch source pulls only that branch with %s", async (strategy, args) => {
        const source = { kind: "remoteBranch", remote: "origin", branch: "release/1.2" } as const;
        expect(await update(true, strategy, source)).toMatchObject({ kind: "complete" });
        expect(run.mock.calls.filter(([call]) => call[0] === "pull")).toEqual([[[...args]]]);
        expect(applyCalls, "local work is still restored exactly once").toBe(1);
    });

    it.each([
        ["rebase", ["rebase", "--no-autostash", "--onto", fetched, fetched]],
        [
            "merge",
            [
                "merge",
                "-m",
                "Merge remote-tracking branch 'origin/main'",
                "--no-autostash",
                "--no-edit",
                "--ff",
                "--no-log",
                fetched,
            ],
        ],
    ] as const)(
        "an already fetched upstream integrates with %s and never fetches again",
        async (strategy, args) => {
            expect(await update(true, strategy, fetchedSource)).toMatchObject({
                kind: "complete",
            });
            expect(run).toHaveBeenCalledWith([...args]);
            expect(run.mock.calls.some(([call]) => ["pull", "fetch"].includes(call[0]))).toBe(
                false,
            );
        },
    );

    it("rebases from the fork point the caller read before its fetch", async () => {
        const forkPoint = "e".repeat(40);
        intercept = async (args) =>
            args[0] === "merge-base" && args[1] === "HEAD" ? `${forkPoint}\n` : undefined;
        expect(await update(true, "rebase", { ...fetchedSource, forkPoint })).toMatchObject({
            kind: "complete",
        });
        expect(run).toHaveBeenCalledWith([
            "rebase",
            "--no-autostash",
            "--onto",
            fetched,
            forkPoint,
        ]);
    });

    it("rejects a fork point that is not a full object id before running Git", async () => {
        const source = { ...fetchedSource, forkPoint: "HEAD" };
        expect(await update(true, "rebase", source)).toMatchObject({
            kind: "failed",
            phase: "preflight",
            localChanges: "untouched",
        });
        expect(run).not.toHaveBeenCalled();
    });

    it("the current branch's Pull is refused once another branch is checked out", async () => {
        const source = { kind: "upstream", branch: "feature" } as const;
        const refused = {
            kind: "refused",
            reason: "context-changed",
            branchChange: { checkedOut: "main", expected: "feature", fromMenu: false },
        };
        expect(await preparePullUpdate(run, source)).toEqual(refused);
        expect(await update(true, "rebase", source)).toEqual(refused);
        expect(await update(true, "rebase", { kind: "upstream", branch: "main" })).toMatchObject({
            kind: "complete",
        });
    });

    it("Pull into the branch the menu named is refused once another branch is checked out", async () => {
        const source = { kind: "remoteBranch", remote: "origin", branch: "release" } as const;
        for (const into of ["feature", ""]) {
            // Named, so the user is told which branch is checked out instead.
            const refused = {
                kind: "refused",
                reason: "context-changed",
                branchChange: { checkedOut: "main", expected: into, fromMenu: true },
            };
            expect(await preparePullUpdate(run, { ...source, into })).toEqual(refused);
            expect(await update(true, "rebase", { ...source, into })).toEqual(refused);
        }
        expect(run.mock.calls.some(([args]) => ["stash", "pull"].includes(args[0]))).toBe(false);
        expect(await update(true, "rebase", { ...source, into: "main" })).toMatchObject({
            kind: "complete",
        });
    });

    it.each([
        [
            "another branch was checked out",
            { ...fetchedSource, branch: "feature" },
            { branchChange: { checkedOut: "main", expected: "feature", fromMenu: false } },
        ],
        ["another fetch moved the upstream", { ...fetchedSource, tip: other }, {}],
    ] as const)(
        "an already fetched upstream is refused before saving when %s",
        async (_name, source, named) => {
            const refused = { kind: "refused", reason: "context-changed", ...named };
            expect(await preparePullUpdate(run, source)).toEqual(refused);
            expect(await update(true, "rebase", source)).toEqual(refused);
            expect(
                run.mock.calls.some(([args]) => ["stash", "rebase", "merge"].includes(args[0])),
            ).toBe(false);
        },
    );

    it.each([
        ["the upstream", undefined],
        ["an already fetched upstream", fetchedSource],
    ])("Pull from %s is refused once the branch tracks another branch", async (_name, source) => {
        intercept = async (args) =>
            args[1] === "--symbolic-full-name" ? "refs/remotes/origin/other\n" : undefined;
        expect(await update(true, "rebase", source)).toEqual({
            kind: "refused",
            reason: "context-changed",
        });
        expect(run.mock.calls.some(([args]) => args[0] === "stash")).toBe(false);
    });

    it("asks Git for the upstream merge message and removes the file it used", async () => {
        let file = "";
        let line = "";
        intercept = async (args) => {
            if (args[0] !== "fmt-merge-msg") return undefined;
            file = args[2];
            line = readFileSync(file, "utf8");
            return undefined;
        };
        expect(await update(true, "merge", fetchedSource)).toMatchObject({ kind: "complete" });
        expect(line).toBe(`${fetched}\t\tremote-tracking branch 'origin/main' of .\n`);
        expect(existsSync(file)).toBe(false);
    });

    it("an already fetched upstream that moves while local changes are saved stops with the backup", async () => {
        intercept = async (args) => {
            if (args[0] === "stash" && args[1] === "push") upstreamTip = other;
            return undefined;
        };
        expect(await update(true, "merge", fetchedSource)).toMatchObject({
            kind: "failed",
            phase: "save",
            backup: { oid: owned },
        });
        expect(run.mock.calls.some(([args]) => ["rebase", "merge"].includes(args[0]))).toBe(false);
    });

    it("an invalid fetched commit fails before any Git call", async () => {
        expect(await update(true, "rebase", { ...fetchedSource, tip: "HEAD" })).toMatchObject({
            kind: "failed",
            phase: "preflight",
            localChanges: "untouched",
        });
        expect(run).not.toHaveBeenCalled();
    });

    it("a remote branch source needs no upstream, while the plain Pull still refuses", async () => {
        upstreamHeaders = "";
        expected = { ...expected, upstream: "" };
        expect(await preparePullUpdate(run)).toEqual({ kind: "refused", reason: "no-upstream" });
        expect(await update(true, "rebase", fetchedSource)).toEqual({
            kind: "refused",
            reason: "no-upstream",
        });
        const source = { kind: "remoteBranch", remote: "origin", branch: "main" } as const;
        expect(await preparePullUpdate(run, source)).toMatchObject({
            kind: "ready",
            context: { upstream: "" },
        });
        expect(await update(true, "merge", source)).toMatchObject({ kind: "complete" });
    });

    it("a gone upstream is refused by name without resolving it, unless another source is used", async () => {
        upstreamHeaders = "# branch.upstream origin/deleted\0";
        expected = { ...expected, upstream: "" };
        expect(await preparePullUpdate(run)).toEqual({ kind: "refused", reason: "upstream-gone" });
        expect(
            run.mock.calls.some(([args]) => args.includes("@{upstream}")),
            "a gone upstream cannot be resolved, so it must not be read",
        ).toBe(false);
        const source = { kind: "remoteBranch", remote: "origin", branch: "main" } as const;
        expect(await update(true, "rebase", source)).toMatchObject({ kind: "complete" });
    });

    it("an invalid remote branch source fails before any mutation", async () => {
        const result = await update(true, "rebase", {
            kind: "remoteBranch",
            remote: "origin",
            branch: "--upload-pack=evil",
        });
        expect(result).toMatchObject({
            kind: "failed",
            phase: "preflight",
            localChanges: "untouched",
        });
        expect(run).not.toHaveBeenCalled();
    });
});
