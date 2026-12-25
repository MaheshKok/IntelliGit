import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { Branch, Commit } from "../../../src/types";
import { renderHighlightedLabel } from "../../../src/webviews/react/branch-column/highlight";
import {
    getBranchMenuItems,
    parseUpstreamBranchAction,
} from "../../../src/webviews/react/branch-column/menu";
import {
    buildPrefixTree,
    buildRemoteGroups,
} from "../../../src/webviews/react/branch-column/treeModel";
import {
    BRANCH_ACTION_VALUES,
    COMMIT_ACTION_VALUES,
    isBranchAction,
    isCommitAction,
} from "../../../src/webviews/protocol/commitGraphTypes";
import { canCherryPickFromBranchScope } from "../../../src/webviews/react/CommitList";
import { getCommitMenuItems } from "../../../src/webviews/react/commit-list/commitMenu";
import { ICON_ACCENTS } from "../../../src/webviews/react/shared/tokens";
import {
    buildFileTree,
    collectDirPaths,
    countFiles,
} from "../../../src/webviews/react/shared/fileTree";

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");

afterEach(() => {
    if (originalWindowDescriptor) {
        Object.defineProperty(globalThis, "window", originalWindowDescriptor);
        return;
    }
    Reflect.deleteProperty(globalThis, "window");
});

function stubWindowSettings(intelligitSettings: unknown): void {
    Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: { intelligitSettings },
        writable: true,
    });
}

/** Builds a branch fixture for menu and branch-scope utility tests. */
function makeBranch(overrides: Partial<Branch> = {}): Branch {
    return {
        name: "main",
        hash: "abc1234",
        isRemote: false,
        isCurrent: false,
        ahead: 0,
        behind: 0,
        ...overrides,
    };
}

/** Builds a commit fixture with a realistic parent/ref shape for menu tests. */
function makeCommit(overrides: Partial<Commit> = {}): Commit {
    return {
        hash: "abcdef1234567890",
        shortHash: "abcdef1",
        message: "feat: message",
        author: "Mahesh",
        email: "mahesh@example.com",
        date: "2026-02-19T00:00:00Z",
        parentHashes: ["1234abcd"],
        refs: [],
        ...overrides,
    };
}

describe("branch menu", () => {
    /** Reads a menu as action IDs with `|` for each separator, so order and grouping are visible. */
    function layout(items: ReturnType<typeof getBranchMenuItems> | undefined): string[] {
        return (items ?? []).map((item) => (item.separator ? "|" : item.action));
    }

    const upstream = makeBranch({ name: "origin/feature/x", isRemote: true, remote: "origin" });

    it("orders a local branch's menu like JetBrains, with the tracked branch after Push", () => {
        const items = getBranchMenuItems(
            makeBranch({ name: "feature/x", upstream: "origin/feature/x", remote: "origin" }),
            "main",
            { upstream, isMac: true },
        );

        expect(layout(items)).toEqual([
            "checkout",
            "newBranchFrom",
            "checkoutAndRebase",
            "checkoutAndUpdate",
            "|",
            "compareWithCurrent",
            "showDiffWithWorkingTree",
            "|",
            "rebaseCurrentOnto",
            "mergeIntoCurrent",
            "|",
            "createWorktreeFromBranch",
            "|",
            "updateBranch",
            "pushBranch",
            "trackedBranch",
            "|",
            "renameBranch",
            "deleteBranch",
        ]);
        const label = (action: string) => items.find((item) => item.action === action)?.label;
        expect(label("compareWithCurrent")).toBe("Compare with 'main'");
        expect(label("createWorktreeFromBranch")).toBe("New Worktree from 'feature/x'…");
        expect(label("trackedBranch")).toBe("Tracked Branch 'origin/feature/x'");
        expect(label("checkoutAndUpdate")).toBe("Checkout and Update");
    });

    it("gives the tracked-branch submenu the remote branch menu in JetBrains order", () => {
        const items = getBranchMenuItems(
            makeBranch({ name: "feature/x", upstream: "origin/feature/x", remote: "origin" }),
            "main",
            { upstream, isMac: true },
        );
        const tracked = items.find((item) => item.action === "trackedBranch");

        expect(layout(tracked?.children)).toEqual([
            "upstream:checkout",
            "upstream:newBranchFrom",
            "upstream:checkoutAndRebase",
            "upstream:checkoutAndUpdate",
            "|",
            "upstream:compareWithCurrent",
            "upstream:showDiffWithWorkingTree",
            "|",
            "upstream:rebaseCurrentOnto",
            "upstream:mergeIntoCurrent",
            "|",
            "upstream:createWorktreeFromBranch",
            "|",
            "upstream:pullIntoCurrentWithRebase",
            "upstream:pullIntoCurrentWithMerge",
            "|",
            "upstream:deleteBranch",
        ]);
        const worktree = tracked?.children?.find(
            (item) => item.action === "upstream:createWorktreeFromBranch",
        );
        // JetBrains names the worktree after the local branch name, not the remote ref.
        expect(worktree?.label).toBe("New Worktree from 'feature/x'…");
        expect(parseUpstreamBranchAction("upstream:deleteBranch")).toBe("deleteBranch");
        expect(parseUpstreamBranchAction("upstream:compareWithCurrent")).toBe("compareWithCurrent");
        expect(parseUpstreamBranchAction("deleteBranch")).toBeUndefined();
        expect(parseUpstreamBranchAction("upstream:runShell")).toBeUndefined();
    });

    it("shows no tracked-branch submenu without a resolved upstream branch", () => {
        const items = getBranchMenuItems(
            makeBranch({ name: "feature/gone", upstream: "origin/feature/gone", remote: "origin" }),
            "main",
            { isMac: true },
        );
        expect(layout(items)).not.toContain("trackedBranch");
        expect(layout(items), "updating needs the upstream ref").not.toContain("checkoutAndUpdate");
    });

    it("builds the current branch's menu without checkout, rebase, merge or delete", () => {
        const items = getBranchMenuItems(
            makeBranch({
                isCurrent: true,
                name: "main",
                upstream: "origin/main",
                remote: "origin",
            }),
            "main",
            { upstream: makeBranch({ name: "origin/main", isRemote: true, remote: "origin" }) },
        );

        expect(layout(items)).toEqual([
            "newBranchFrom",
            "|",
            "updateBranch",
            "pushBranch",
            "trackedBranch",
            "|",
            "renameBranch",
        ]);
        // Checking out the current branch's own remote would only re-check-out the current branch.
        expect(layout(items.find((item) => item.action === "trackedBranch")?.children)).toEqual([
            "upstream:newBranchFrom",
            "|",
            "upstream:compareWithCurrent",
            "upstream:showDiffWithWorkingTree",
            "|",
            "upstream:rebaseCurrentOnto",
            "upstream:mergeIntoCurrent",
            "|",
            "upstream:createWorktreeFromBranch",
            "|",
            "upstream:pullIntoCurrentWithRebase",
            "upstream:pullIntoCurrentWithMerge",
            "|",
            "upstream:deleteBranch",
        ]);

        const iconMarkup = (action: string): string => {
            const item = items.find((item) => item.action === action);
            expect(item?.icon).toBeDefined();
            return renderToStaticMarkup(item?.icon as React.ReactElement);
        };
        expect(iconMarkup("updateBranch")).toContain("M7.5 1h1v8.1");
        expect(iconMarkup("pushBranch")).toContain("M8 1l3.35 3.35");
    });

    it("builds a remote branch's menu without Update, Push or Rename", () => {
        const items = getBranchMenuItems(
            makeBranch({ name: "origin/feature/test", isRemote: true, remote: "origin" }),
            "main",
        );

        expect(layout(items)).toEqual([
            "checkout",
            "newBranchFrom",
            "checkoutAndRebase",
            "checkoutAndUpdate",
            "|",
            "compareWithCurrent",
            "showDiffWithWorkingTree",
            "|",
            "rebaseCurrentOnto",
            "mergeIntoCurrent",
            "|",
            "createWorktreeFromBranch",
            "|",
            "pullIntoCurrentWithRebase",
            "pullIntoCurrentWithMerge",
            "|",
            "deleteBranch",
        ]);
        const label = (action: string) => items.find((item) => item.action === action)?.label;
        expect(label("pullIntoCurrentWithRebase")).toBe("Pull into 'main' Using Rebase");
        expect(label("pullIntoCurrentWithMerge")).toBe("Pull into 'main' Using Merge");
    });

    it("offers Checkout and Update on a remote branch only when its local branch can take it", () => {
        const remote = makeBranch({
            name: "origin/feature/test",
            isRemote: true,
            remote: "origin",
        });
        const offered = (local?: Branch) =>
            layout(
                getBranchMenuItems(remote, "main", {
                    localBranch: (name) => (name === local?.name ? local : undefined),
                }),
            ).includes("checkoutAndUpdate");

        expect(offered(), "a missing local branch is created").toBe(true);
        expect(offered(makeBranch({ name: "feature/test", upstream: "origin/feature/test" }))).toBe(
            true,
        );
        expect(
            offered(makeBranch({ name: "feature/test", upstream: "upstream/feature/test" })),
            "a same-name branch that tracks something else",
        ).toBe(false);
        expect(offered(makeBranch({ name: "feature/test" })), "an untracked same-name branch").toBe(
            false,
        );
        expect(
            offered(
                makeBranch({
                    name: "feature/test",
                    upstream: "origin/feature/test",
                    isCheckedOutInWorktree: true,
                    isCurrentWorktree: false,
                    worktreePath: "/linked",
                }),
            ),
            "a branch checked out in another worktree",
        ).toBe(false);
    });

    it("labels JetBrains shortcuts per platform", () => {
        const branch = makeBranch({ name: "feature/x" });
        const hints = (isMac: boolean) =>
            Object.fromEntries(
                getBranchMenuItems(branch, "main", { isMac })
                    .filter((item) => item.hint)
                    .map((item) => [item.action, item.hint]),
            );

        expect(hints(true)).toEqual({ pushBranch: "⇧⌘K", renameBranch: "F2", deleteBranch: "⌫" });
        expect(hints(false)).toEqual({
            pushBranch: "Ctrl+Shift+K",
            renameBranch: "F2",
            deleteBranch: "Delete",
        });
    });

    it("puts Open Worktree in the worktree slot for a branch checked out in another worktree", () => {
        const checkedOutElsewhere = getBranchMenuItems(
            makeBranch({
                name: "feature/worktree",
                isCheckedOutInWorktree: true,
                isCurrentWorktree: false,
                worktreePath: "/repo-feature",
            }),
            "main",
        );
        const checkedOutHere = getBranchMenuItems(
            makeBranch({
                name: "main",
                isCurrent: true,
                isCheckedOutInWorktree: true,
                isCurrentWorktree: true,
                worktreePath: "/repo",
            }),
            "main",
        );

        expect(layout(checkedOutElsewhere)).toEqual([
            "checkout",
            "newBranchFrom",
            "checkoutAndRebase",
            "|",
            "compareWithCurrent",
            "showDiffWithWorkingTree",
            "|",
            "rebaseCurrentOnto",
            "mergeIntoCurrent",
            "|",
            "openWorktree",
            "|",
            "updateBranch",
            "pushBranch",
        ]);
        expect(layout(checkedOutHere)).not.toContain("openWorktree");
        expect(layout(checkedOutHere)).not.toContain("createWorktreeFromBranch");
    });

    it("trims long branch names in menu labels", () => {
        const veryLong = "feature/super-long-branch-name-that-should-be-trimmed-in-menu";
        const items = getBranchMenuItems(makeBranch({ name: veryLong }), "main");
        const newBranchFrom = items.find((item) => item.action === "newBranchFrom");
        expect(newBranchFrom?.label).not.toContain(veryLong);
        const untrimmedLabel = `New Branch from '${veryLong}'...`;
        expect((newBranchFrom?.label ?? "").length).toBeLessThan(untrimmedLabel.length);
    });
});

describe("tree model", () => {
    it("builds a prefix tree with folders and leaf branches", () => {
        const tree = buildPrefixTree([
            makeBranch({ name: "main" }),
            makeBranch({ name: "feature/ui/list" }),
            makeBranch({ name: "feature/api" }),
        ]);

        expect(tree.some((node) => node.branch?.name === "main")).toBe(true);
        const featureFolder = tree.find((node) => node.label === "feature");
        expect(featureFolder).toBeTruthy();
        expect(featureFolder?.children.length).toBeGreaterThan(0);
    });

    it("groups remotes and strips the matching group remote prefix", () => {
        const groups = buildRemoteGroups([
            makeBranch({ name: "origin/feature/a", isRemote: true, remote: "origin" }),
            makeBranch({ name: "upstream/main", isRemote: true, remote: "upstream" }),
        ]);

        expect(groups.has("origin")).toBe(true);
        expect(groups.has("upstream")).toBe(true);
        const originTree = groups.get("origin")?.tree ?? [];
        expect(originTree[0]?.label).toBe("feature");
    });

    it("falls back to stripping first segment when remote metadata differs from name", () => {
        const groups = buildRemoteGroups([
            makeBranch({ name: "origin/feature/x", isRemote: true, remote: "upstream" }),
        ]);
        const upstreamTree = groups.get("upstream")?.tree ?? [];
        expect(upstreamTree[0]?.label).toBe("feature");
    });

    it("pins defaults and sorts branch folders by current branch then chronology", () => {
        const tree = buildPrefixTree([
            makeBranch({ name: "codex/older", committerDate: 10 }),
            makeBranch({ name: "codex/newer", committerDate: 30 }),
            makeBranch({ name: "main", isDefault: true, committerDate: 20 }),
            makeBranch({ name: "codex/current", isCurrent: true, committerDate: 15 }),
        ]);

        expect(tree[0]?.label).toBe("main");
        const codexFolder = tree.find((node) => node.label === "codex");
        expect(codexFolder?.children.map((child) => child.label)).toEqual([
            "current",
            "newer",
            "older",
        ]);
    });

    it("does not promote a folder because a child branch is current", () => {
        const tree = buildPrefixTree([
            makeBranch({ name: "codex/current", isCurrent: true, committerDate: 10 }),
            makeBranch({ name: "feature/newer", committerDate: 30 }),
        ]);

        expect(tree.map((node) => node.label)).toEqual(["feature", "codex"]);
        expect(tree.find((node) => node.label === "codex")?.children[0]?.label).toBe("current");
    });

    it("pins remote default branches at the top of each remote group", () => {
        const groups = buildRemoteGroups([
            makeBranch({
                name: "origin/codex/newer",
                isRemote: true,
                remote: "origin",
                committerDate: 30,
            }),
            makeBranch({
                name: "origin/main",
                isRemote: true,
                remote: "origin",
                isDefault: true,
                committerDate: 20,
            }),
            makeBranch({
                name: "origin/codex/current",
                isRemote: true,
                remote: "origin",
                isCurrent: true,
                committerDate: 10,
            }),
        ]);

        const originTree = groups.get("origin")?.tree ?? [];
        expect(originTree[0]?.label).toBe("main");
        expect(originTree.find((node) => node.label === "codex")?.children[0]?.label).toBe(
            "current",
        );
    });
});

describe("highlight rendering", () => {
    it("returns plain label when search needle is empty", () => {
        expect(renderHighlightedLabel("feature/main", "")).toBe("feature/main");
    });

    it("highlights case-insensitive matches and escapes regex characters", () => {
        const node = React.createElement(
            React.Fragment,
            null,
            renderHighlightedLabel("feature/right+click", "RIGHT+"),
        );
        const html = renderToStaticMarkup(node);
        expect(html).toContain("<mark");
        expect(html.toLowerCase()).toContain("right+");
    });
});

describe("commit menu", () => {
    it("disables history-rewrite actions for pushed merge commits", () => {
        const mergeCommit = makeCommit({ parentHashes: ["a", "b"] });
        const items = getCommitMenuItems(mergeCommit, false, false);
        const pushUpToHere = items.find((item) => item.action === "pushAllUpToHere");
        const undo = items.find((item) => item.action === "undoCommit");
        const edit = items.find((item) => item.action === "editCommitMessage");
        const squash = items.find((item) => item.action === "squashCommits");
        const drop = items.find((item) => item.action === "dropCommit");
        const rebase = items.find((item) => item.action === "interactiveRebaseFromHere");
        expect(pushUpToHere?.disabled).toBe(true);
        expect(undo?.disabled).toBe(true);
        expect(edit?.disabled).toBe(true);
        expect(squash?.disabled).toBe(true);
        expect(drop?.disabled).toBe(true);
        expect(rebase?.disabled).toBe(true);
    });

    it("enables actions for unpushed non-merge commits", () => {
        const items = getCommitMenuItems(makeCommit({ parentHashes: ["parent"] }), true, true);
        const disabledActions = items
            .filter((item) => !item.separator && item.disabled)
            .map((item) => item.action);
        expect(disabledActions).toEqual([]);
    });

    it("enables interactive rebase for pushed non-merge commits only", () => {
        const items = getCommitMenuItems(makeCommit({ parentHashes: ["parent"] }), false, true);
        const rebase = items.find((item) => item.action === "interactiveRebaseFromHere");
        const pushUpToHere = items.find((item) => item.action === "pushAllUpToHere");
        const undo = items.find((item) => item.action === "undoCommit");
        expect(rebase?.disabled).toBe(false);
        expect(pushUpToHere?.disabled).toBe(true);
        expect(undo?.disabled).toBe(true);
    });

    it("keeps checkout revision action in commit menu", () => {
        const items = getCommitMenuItems(makeCommit(), true, false);
        const checkoutRevision = items.find((item) => item.action === "checkoutRevision");
        const pushUpToHere = items.find((item) => item.action === "pushAllUpToHere");
        const squash = items.find((item) => item.action === "squashCommits");
        expect(checkoutRevision).toBeDefined();
        expect(pushUpToHere).toBeDefined();
        expect(squash).toBeDefined();
        expect(items.some((item) => item.action === "checkoutMain")).toBe(false);
    });

    it("colors commit action icons when color icons are enabled", () => {
        stubWindowSettings({ iconStyle: "color" });
        const items = getCommitMenuItems(makeCommit(), true, true);
        const iconMarkup = (action: string): string => {
            const item = items.find((item) => item.action === action);
            expect(item?.icon).toBeDefined();
            return renderToStaticMarkup(item?.icon as React.ReactElement);
        };

        expect(iconMarkup("copyRevision")).toContain(ICON_ACCENTS.sky);
        expect(iconMarkup("createPatch")).toContain(ICON_ACCENTS.violet);
        expect(iconMarkup("cherryPick")).toContain(ICON_ACCENTS.danger);
        expect(iconMarkup("resetCurrentToHere")).toContain(ICON_ACCENTS.orange);
        expect(iconMarkup("pushAllUpToHere")).toContain(ICON_ACCENTS.green);
        // Every accent resolves through a host token, so none of them ship a raw
        // hex that a light theme would render at ~1.5:1. The one exception is
        // `nativeOrange` (DESIGN.md, #218): it copies the sidebar Graph title's
        // Pull, a static SVG no token reaches, and `NATIVE_ORANGE_CSS` swaps in
        // that SVG's light fill; pullGlyphColor.spec.ts checks the painted color.
        for (const [name, accent] of Object.entries(ICON_ACCENTS)) {
            if (name === "nativeOrange") {
                expect(accent).toBe("var(--intelligit-native-orange, #ff9e64)");
                continue;
            }
            expect(accent).toMatch(
                /^color-mix\(in srgb, var\(--vscode-[\w-]+, #[0-9a-f]{6}\) 70%,/,
            );
        }
    });

    it("only enables cherry-pick when the selected graph scope can be cherry-picked", () => {
        const disabledItems = getCommitMenuItems(makeCommit(), true, false);
        const enabledItems = getCommitMenuItems(makeCommit(), true, true);

        expect(disabledItems.find((item) => item.action === "cherryPick")?.disabled).toBe(true);
        expect(enabledItems.find((item) => item.action === "cherryPick")?.disabled).toBe(false);
    });

    it("allows cherry-pick only when viewing a non-current branch scope", () => {
        expect(canCherryPickFromBranchScope(null, "main")).toBe(false);
        expect(canCherryPickFromBranchScope("main", "main")).toBe(false);
        expect(canCherryPickFromBranchScope("feature/work", "main")).toBe(true);
    });
});

describe("commit graph action typing guards", () => {
    it("accepts all known branch and commit actions", () => {
        for (const action of BRANCH_ACTION_VALUES) {
            expect(isBranchAction(action)).toBe(true);
        }
        for (const action of COMMIT_ACTION_VALUES) {
            expect(isCommitAction(action)).toBe(true);
        }
    });

    it("rejects unknown actions", () => {
        expect(isBranchAction("unknown")).toBe(false);
        expect(isCommitAction("unknown")).toBe(false);
    });
});

describe("shared file tree helpers", () => {
    const files = [
        { path: "src/index.ts", status: "M", staged: false, additions: 1, deletions: 0 },
        { path: "src/utils/math.ts", status: "A", staged: false, additions: 3, deletions: 0 },
        { path: "README.md", status: "M", staged: false, additions: 0, deletions: 1 },
    ];

    it("builds nested folder/file structure", () => {
        const tree = buildFileTree(files);
        expect(tree.some((entry) => entry.type === "folder" && entry.name === "src")).toBe(true);
        expect(tree.some((entry) => entry.type === "file" && entry.file.path === "README.md")).toBe(
            true,
        );
    });

    it("handles root-level files without creating folder entries", () => {
        const rootOnly = [
            { path: "README.md", status: "M", staged: false, additions: 1, deletions: 0 },
            { path: "LICENSE", status: "A", staged: false, additions: 1, deletions: 0 },
        ];
        const tree = buildFileTree(rootOnly);
        expect(tree.every((entry) => entry.type === "file")).toBe(true);
        expect(collectDirPaths(tree)).toEqual([]);
        expect(countFiles(tree)).toBe(2);
    });

    it("collects directory paths recursively with accumulator support", () => {
        const tree = buildFileTree(files);
        const acc: string[] = ["existing"];
        const dirs = collectDirPaths(tree, acc);
        expect(dirs).toBe(acc);
        expect(dirs).toContain("existing");
        expect(dirs).toContain("src");
        expect(dirs).toContain("src/utils");
    });

    it("counts file leaves correctly", () => {
        const tree = buildFileTree(files);
        expect(countFiles(tree)).toBe(3);
    });
});
