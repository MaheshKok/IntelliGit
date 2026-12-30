import { createElement } from "react";

import type { Branch, GitWorktree } from "../../../types";
import {
    isBranchAction,
    isBranchViewAction,
    type BranchMenuAction,
    type WorktreeAction,
} from "../../protocol/commitGraphTypes";
import type { MenuItem } from "../shared/components/ContextMenu";
import type { TagAction, TagRow } from "../../protocol/tags";
import { t } from "../shared/i18n";
import { isMacWebview } from "../shared/platform";
import { resolveIconColor } from "../shared/settings";
import { ICON_ACCENTS } from "../shared/tokens";

/** Sentinel action namespace for visual separators in branch context menus. */
type SeparatorAction = `sep-${string}`;
/** Row action that only opens the tracked-branch submenu; it is never selected itself. */
const TRACKED_BRANCH_ACTION = "trackedBranch";
/** Tracked-branch submenu actions, which act on the selected local branch's upstream. */
type UpstreamBranchAction = `upstream:${BranchMenuAction}`;
/** Menu entry whose executable actions are limited to `A`, with typed separators and submenu rows. */
type MenuEntry<A extends string> = Omit<MenuItem, "action" | "children"> & {
    action: A | SeparatorAction;
    children?: MenuEntry<UpstreamBranchAction>[];
};
/** Branch menu entry type that allows separators without widening executable actions. */
type BranchMenuItem = MenuEntry<BranchMenuAction | typeof TRACKED_BRANCH_ACTION | "deleteBranches">;
/** Worktree menu entry type that allows separators without widening executable actions. */
type WorktreeMenuItem = Omit<MenuItem, "action"> & { action: WorktreeAction | SeparatorAction };
/** Tag menu entry type that allows separators without widening executable actions. */
type TagMenuItem = MenuEntry<TagAction>;

const UPSTREAM_ACTION_PREFIX = "upstream:";

/** Reads the branch action a tracked-branch submenu row carries, or `undefined` for other rows. */
export function parseUpstreamBranchAction(action: string): BranchMenuAction | undefined {
    if (!action.startsWith(UPSTREAM_ACTION_PREFIX)) return undefined;
    const value = action.slice(UPSTREAM_ACTION_PREFIX.length);
    return isBranchAction(value) || isBranchViewAction(value) ? value : undefined;
}

/** Inputs beyond the selected branch that shape its menu. */
export interface BranchMenuOptions {
    /** Remote-tracking branch the selected local branch tracks, when it is in the branch list. */
    upstream?: Branch;
    /**
     * Looks up a local branch by name, so a remote branch's menu knows which local branch Checkout
     * and Update would use. Without it, that row is offered and the host decides.
     */
    localBranch?: (name: string) => Branch | undefined;
    /** Platform used for shortcut labels and keys; defaults to the webview's platform. */
    isMac?: boolean;
}

/** Branch actions with JetBrains keyboard shortcuts, used both by the menu and the branch tree. */
type ShortcutAction = "pushBranch" | "renameBranch" | "deleteBranch";

/** The shortcut and its menu label for a branch action, per platform. */
function branchShortcut(
    action: ShortcutAction,
    isMac: boolean,
): Pick<MenuItem, "hint" | "shortcut"> {
    switch (action) {
        case "pushBranch":
            return {
                hint: isMac ? "⇧⌘K" : "Ctrl+Shift+K",
                shortcut: { keys: ["k"], primary: true, shift: true },
            };
        case "renameBranch":
            return { hint: "F2", shortcut: { keys: ["F2"] } };
        case "deleteBranch":
            // ⌫ is the Mac Delete key; elsewhere Backspace is not a delete gesture.
            return isMac
                ? { hint: "⌫", shortcut: { keys: ["Backspace", "Delete"] } }
                : { hint: "Delete", shortcut: { keys: ["Delete"] } };
        default: {
            const exhaustive: never = action;
            return exhaustive;
        }
    }
}

const STANDARD_MENU_ICON_COLOR = "var(--vscode-menu-foreground, var(--vscode-icon-foreground))";

/** Builds the branch menu pull icon from the commit panel's pull glyph. */
function pullBranchIcon() {
    return createElement(
        "svg",
        {
            width: "14",
            height: "14",
            viewBox: "0 0 16 16",
            "aria-hidden": true,
            style: { color: resolveIconColor(ICON_ACCENTS.nativeOrange, STANDARD_MENU_ICON_COLOR) },
        },
        createElement("path", {
            fill: "currentColor",
            d: "M7.5 1h1v8.1l2.15-2.15.7.7L8 11 4.65 7.65l.7-.7L7.5 9.1V1z",
        }),
        createElement("path", { fill: "currentColor", d: "M3 13h10v1H3v-1z" }),
    );
}

/** Builds the branch menu push icon from the commit panel's push glyph. */
function pushBranchIcon() {
    return createElement(
        "svg",
        {
            width: "14",
            height: "14",
            viewBox: "0 0 16 16",
            "aria-hidden": true,
            style: { color: resolveIconColor(ICON_ACCENTS.green, STANDARD_MENU_ICON_COLOR) },
        },
        createElement("path", {
            fill: "currentColor",
            d: "M8 1l3.35 3.35-.7.7L8.5 2.9V11h-1V2.9L5.35 5.05l-.7-.7L8 1z",
        }),
        createElement("path", { fill: "currentColor", d: "M3 13h10v1H3v-1z" }),
    );
}

/** Shortens branch names for menu labels while preserving the distinguishing suffix. */
function trim(name: string, max = 40): string {
    if (name.length <= max) return name;
    // Keep output readable for tiny max values while never expanding beyond input length.
    const safeMax = Math.min(name.length, Math.max(4, max));
    const endLen = Math.min(8, Math.max(1, safeMax - 3));
    const startLen = Math.max(0, safeMax - 3 - endLen);
    return name.slice(0, startLen) + "..." + name.slice(-endLen);
}

/** Wraps compact branch labels in quotes for menu text that embeds another ref name. */
function quoted(name: string): string {
    return `'${trim(name)}'`;
}

/**
 * Joins menu groups in order, dropping groups that have no item for this branch and putting one
 * separator between the groups that remain. Keeping each group's position fixed is what keeps
 * every branch kind's menu in the same JetBrains order.
 */
function composeGroups<A extends string>(groups: readonly MenuEntry<A>[][]): MenuEntry<A>[] {
    const items: MenuEntry<A>[] = [];
    groups.forEach((group, index) => {
        if (group.length === 0) return;
        if (items.length > 0) items.push({ label: "", action: `sep-${index}`, separator: true });
        items.push(...group);
    });
    return items;
}

/** Whether a local branch is checked out in a worktree other than this window's. */
function isCheckedOutElsewhere(branch: Branch): boolean {
    return branch.isCheckedOutInWorktree === true && branch.isCurrentWorktree !== true;
}

/** The local name a remote branch checks out as, matching the host's checkout rule. */
function remoteLocalName(remote: Branch): string {
    const prefix = remote.remote ? `${remote.remote}/` : undefined;
    if (prefix && remote.name.startsWith(prefix)) return remote.name.slice(prefix.length);
    return remote.name.split("/").slice(1).join("/");
}

/** Creates typed separator rows for worktree context menus. */
function worktreeSeparator(action: SeparatorAction): WorktreeMenuItem {
    return { label: "", action, separator: true };
}

/**
 * Builds the context-menu model for command/ctrl-selected branch rows.
 *
 * Bulk actions are intentionally kept outside `BranchAction` so single-branch
 * command validation cannot accidentally accept multi-branch payloads. The
 * returned items use action identifiers that the extension host recognizes
 * through the commit-graph webview protocol.
 */
export function getBulkBranchMenuItems(isMac: boolean = isMacWebview): BranchMenuItem[] {
    return [
        {
            label: t("branch.menu.deleteBranches"),
            action: "deleteBranches",
            ...branchShortcut("deleteBranch", isMac),
        },
    ];
}

/** Builds the context-menu model for one worktree row using the native tree's capability rules. */
export function getWorktreeMenuItems(worktree: GitWorktree): WorktreeMenuItem[] {
    const items: WorktreeMenuItem[] = [
        { label: t("branch.menu.openWorktree"), action: "open", disabled: worktree.isCurrent },
    ];
    const canMutate = !worktree.isMain && !worktree.isCurrent;
    if (canMutate || worktree.isLocked) {
        items.push(worktreeSeparator("sep-worktree-open"));
    }
    if (canMutate) {
        items.push({ label: t("worktree.menu.delete"), action: "delete" });
    }
    if (worktree.isLocked) {
        items.push({ label: t("worktree.menu.unlock"), action: "unlock" });
    } else if (canMutate) {
        items.push({ label: t("worktree.menu.lock"), action: "lock" });
    }
    if (canMutate) {
        items.push({ label: t("worktree.menu.move"), action: "move" });
    }
    return items;
}

/**
 * Builds the context-menu model for one tag row, in the order JetBrains IDEs use for a tag:
 * checkout, compare, merge, push, delete. Delete removes the local tag; Delete on Server removes
 * it on a remote. Labels are localized while action IDs stay aligned with `TagAction`, which the
 * host validates before it runs anything.
 */
export function getTagMenuItems(
    tag: Pick<TagRow, "name" | "targetType">,
    currentBranchName: string,
    isMac: boolean = isMacWebview,
): TagMenuItem[] {
    const selected = quoted(tag.name);
    const current = quoted(currentBranchName);
    // A tag of a tree or a blob names no commit to check out, compare or merge.
    const commitGroups: TagMenuItem[][] = tag.targetType
        ? []
        : [
              [
                  { label: t("branch.menu.checkout"), action: "checkoutTag" },
                  {
                      label: t("branch.menu.newBranchFrom", { branch: selected }),
                      action: "newBranchFromTag",
                  },
              ],
              [
                  {
                      label: t("branch.menu.showDiffWithWorkingTree"),
                      action: "showTagDiffWithWorkingTree",
                  },
              ],
              [
                  {
                      label: t("branch.menu.mergeInto", { selected, current }),
                      action: "mergeTagIntoCurrent",
                  },
              ],
          ];
    return composeGroups<TagAction>([
        ...commitGroups,
        [{ label: t("branch.menu.pushTag"), action: "pushTag", icon: pushBranchIcon() }],
        [
            {
                label: t("branch.menu.delete"),
                action: "deleteTag",
                ...branchShortcut("deleteBranch", isMac),
            },
            { label: t("branch.menu.deleteOnServer"), action: "deleteTagOnServer" },
        ],
    ]);
}

/**
 * Builds the menu of a remote branch, which is also the tracked-branch submenu of the local branch
 * that tracks it. `action` maps each branch action into the caller's action space.
 */
function getRemoteBranchMenuItems<A extends string>(
    remote: Branch,
    currentBranchName: string,
    isMac: boolean,
    action: (value: BranchMenuAction) => A,
    localBranch?: BranchMenuOptions["localBranch"],
): MenuEntry<A>[] {
    const current = quoted(currentBranchName);
    const selected = quoted(remote.name);
    // Checkout resolves a remote branch to the local branch of the same name, so for the current
    // branch's own remote these rows would only check out what is already checked out.
    const checksOutCurrent = remoteLocalName(remote) === currentBranchName;
    // Checkout and Update updates that same-name local branch from this remote branch, so it is
    // offered only when the local branch is missing or tracks exactly this remote branch, and is
    // not checked out in another worktree.
    const local = localBranch?.(remoteLocalName(remote));
    const canCheckoutAndUpdate =
        !checksOutCurrent &&
        (!local || (local.upstream === remote.name && !isCheckedOutElsewhere(local)));
    const checkoutGroup: MenuEntry<A>[] = [
        ...(checksOutCurrent
            ? []
            : [{ label: t("branch.menu.checkout"), action: action("checkout") }]),
        {
            label: t("branch.menu.newBranchFrom", { branch: selected }),
            action: action("newBranchFrom"),
        },
        ...(checksOutCurrent
            ? []
            : [
                  {
                      label: t("branch.menu.checkoutAndRebase", { branch: current }),
                      action: action("checkoutAndRebase"),
                  },
              ]),
        ...(canCheckoutAndUpdate
            ? [{ label: t("branch.menu.checkoutAndUpdate"), action: action("checkoutAndUpdate") }]
            : []),
    ];
    const compareGroup: MenuEntry<A>[] = [
        {
            label: t("branch.menu.compareWith", { branch: current }),
            action: action("compareWithCurrent"),
        },
        {
            label: t("branch.menu.showDiffWithWorkingTree"),
            action: action("showDiffWithWorkingTree"),
        },
    ];
    const integrateGroup: MenuEntry<A>[] = [
        {
            label: t("branch.menu.rebaseOnto", { current, selected }),
            action: action("rebaseCurrentOnto"),
        },
        {
            label: t("branch.menu.mergeInto", { selected, current }),
            action: action("mergeIntoCurrent"),
        },
    ];
    const worktreeGroup: MenuEntry<A>[] = [
        {
            label: t("branch.menu.createWorktreeFrom", { branch: quoted(remoteLocalName(remote)) }),
            action: action("createWorktreeFromBranch"),
        },
    ];
    const pullGroup: MenuEntry<A>[] = [
        {
            label: t("branch.menu.pullIntoUsingRebase", { branch: current }),
            action: action("pullIntoCurrentWithRebase"),
        },
        {
            label: t("branch.menu.pullIntoUsingMerge", { branch: current }),
            action: action("pullIntoCurrentWithMerge"),
        },
    ];
    const deleteGroup: MenuEntry<A>[] = [
        {
            label: t("branch.menu.delete"),
            action: action("deleteBranch"),
            ...branchShortcut("deleteBranch", isMac),
        },
    ];
    return composeGroups([
        checkoutGroup,
        compareGroup,
        integrateGroup,
        worktreeGroup,
        pullGroup,
        deleteGroup,
    ]);
}

/**
 * Builds the context-menu model for a single branch row, in JetBrains order.
 *
 * Every branch kind shares one group order -- checkout, compare, rebase/merge, worktree,
 * update/push/tracked branch, rename/delete for local branches; checkout, compare, rebase/merge,
 * worktree, pull, delete for remote branches -- and only drops the rows that do not apply, so
 * menus never reorder between kinds. The current branch drops checkout, compare, rebase, merge
 * and delete; a branch checked out in another worktree offers Open Worktree in the worktree slot
 * and cannot be renamed or deleted here. A local branch whose upstream is in the branch list gets
 * a tracked-branch submenu with that remote branch's menu. Labels are localized while action IDs
 * stay aligned with the extension protocol's `BranchMenuAction` union so the extension host can
 * safely switch on them.
 */
export function getBranchMenuItems(
    branch: Branch,
    currentBranchName: string,
    options: BranchMenuOptions = {},
): BranchMenuItem[] {
    const isMac = options.isMac ?? isMacWebview;
    if (branch.isRemote) {
        return getRemoteBranchMenuItems(
            branch,
            currentBranchName,
            isMac,
            (action) => action,
            options.localBranch,
        );
    }

    const current = quoted(currentBranchName);
    const selected = quoted(branch.name);
    const upstream = options.upstream;
    const trackedBranchItems: BranchMenuItem[] = upstream
        ? [
              {
                  label: t("branch.menu.trackedBranch", { branch: quoted(upstream.name) }),
                  action: TRACKED_BRANCH_ACTION,
                  children: getRemoteBranchMenuItems(
                      upstream,
                      currentBranchName,
                      isMac,
                      (action): UpstreamBranchAction => `${UPSTREAM_ACTION_PREFIX}${action}`,
                      options.localBranch,
                  ),
              },
          ]
        : [];
    const updatePushGroup: BranchMenuItem[] = [
        { label: t("branch.menu.update"), action: "updateBranch", icon: pullBranchIcon() },
        {
            label: t("branch.menu.push"),
            action: "pushBranch",
            icon: pushBranchIcon(),
            ...branchShortcut("pushBranch", isMac),
        },
        ...trackedBranchItems,
    ];
    const renameItem: BranchMenuItem = {
        label: t("branch.menu.rename"),
        action: "renameBranch",
        ...branchShortcut("renameBranch", isMac),
    };

    if (branch.isCurrent) {
        return composeGroups<BranchMenuItem["action"]>([
            [
                {
                    label: t("branch.menu.newBranchFrom", { branch: current }),
                    action: "newBranchFrom",
                },
            ],
            updatePushGroup,
            [renameItem],
        ]);
    }

    const checkedOutElsewhere = isCheckedOutElsewhere(branch);
    const worktreeGroup: BranchMenuItem[] =
        checkedOutElsewhere && branch.worktreePath
            ? [{ label: t("branch.menu.openWorktree"), action: "openWorktree" }]
            : !branch.isCheckedOutInWorktree
              ? [
                    {
                        label: t("branch.menu.createWorktreeFrom", { branch: selected }),
                        action: "createWorktreeFromBranch",
                    },
                ]
              : [];
    const mutationGroup: BranchMenuItem[] = checkedOutElsewhere
        ? []
        : [
              renameItem,
              {
                  label: t("branch.menu.delete"),
                  action: "deleteBranch",
                  ...branchShortcut("deleteBranch", isMac),
              },
          ];

    const checkoutGroup: BranchMenuItem[] = [
        { label: t("branch.menu.checkout"), action: "checkout" },
        { label: t("branch.menu.newBranchFrom", { branch: selected }), action: "newBranchFrom" },
        {
            label: t("branch.menu.checkoutAndRebase", { branch: current }),
            action: "checkoutAndRebase",
        },
        // Updating needs the upstream ref, and a branch checked out elsewhere cannot be checked out.
        ...(upstream && !checkedOutElsewhere
            ? [{ label: t("branch.menu.checkoutAndUpdate"), action: "checkoutAndUpdate" as const }]
            : []),
    ];
    const compareGroup: BranchMenuItem[] = [
        { label: t("branch.menu.compareWith", { branch: current }), action: "compareWithCurrent" },
        { label: t("branch.menu.showDiffWithWorkingTree"), action: "showDiffWithWorkingTree" },
    ];
    const integrateGroup: BranchMenuItem[] = [
        { label: t("branch.menu.rebaseOnto", { current, selected }), action: "rebaseCurrentOnto" },
        { label: t("branch.menu.mergeInto", { selected, current }), action: "mergeIntoCurrent" },
    ];

    return composeGroups<BranchMenuItem["action"]>([
        checkoutGroup,
        compareGroup,
        integrateGroup,
        worktreeGroup,
        updatePushGroup,
        mutationGroup,
    ]);
}
