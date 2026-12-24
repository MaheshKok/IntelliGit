import type React from "react";
import { useCallback } from "react";

import type { Branch } from "../../../types";
import { isBranchAction, type BranchAction, type BranchRef } from "../../protocol/commitGraphTypes";
import { matchesMenuShortcut } from "../shared/components/ContextMenu";
import { isMacWebview } from "../shared/platform";
import { getBranchMenuItems, getBulkBranchMenuItems } from "./menu";

/** Map key that keeps a local branch and a same-named remote-tracking branch apart. */
export function branchKey(name: string, isRemote: boolean): string {
    return `${isRemote ? "remote" : "local"}:${name}`;
}

/** Branch-column state and callbacks the row keyboard handler reads. */
interface BranchRowKeyboardOptions {
    /** A branch or worktree menu is open; it handles its own keys. */
    menuOpen: boolean;
    branchesByKey: ReadonlyMap<string, Branch>;
    currentBranchName: string;
    getBulkBranches: (branch: Branch) => Branch[] | undefined;
    getUpstream: (branch: Branch) => Branch | undefined;
    onBranchAction: (action: BranchAction, branch: BranchRef) => void;
    onDeleteBranches?: (branches: Branch[]) => void;
    openBranchContextMenuFromRow: (row: HTMLElement, branch: Branch) => void;
}

/**
 * Runs a focused branch row's JetBrains shortcut (F2, Delete/⌫, ⇧⌘K) and opens its menu from
 * the keyboard. A shortcut only runs when the row's own menu offers that action, so the keys
 * can never reach an action the menu hides. Rows are found by their `data-branch-*` attributes,
 * so the tree needs no per-row listener.
 */
export function useBranchRowKeyboard({
    menuOpen,
    branchesByKey,
    currentBranchName,
    getBulkBranches,
    getUpstream,
    onBranchAction,
    onDeleteBranches,
    openBranchContextMenuFromRow,
}: BranchRowKeyboardOptions): (event: React.KeyboardEvent<HTMLElement>) => void {
    return useCallback(
        (event: React.KeyboardEvent<HTMLElement>) => {
            if (event.defaultPrevented || menuOpen) return;
            const target = event.target as HTMLElement;
            if (
                target.isContentEditable ||
                target.closest(
                    '[role="menu"], [role="dialog"], [role="alertdialog"], input, textarea, select',
                )
            ) {
                return;
            }
            const row = target.closest<HTMLElement>("[data-branch-name]");
            const name = row?.dataset.branchName;
            if (!row || name === undefined) return;
            const branch = branchesByKey.get(branchKey(name, row.dataset.branchRemote === "true"));
            if (!branch) return;
            if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                event.preventDefault();
                openBranchContextMenuFromRow(row, branch);
                return;
            }
            const bulk = getBulkBranches(branch);
            const items = bulk
                ? getBulkBranchMenuItems()
                : getBranchMenuItems(branch, currentBranchName, { upstream: getUpstream(branch) });
            const match = items.find(
                (item) =>
                    !item.separator &&
                    !item.disabled &&
                    !item.children &&
                    item.shortcut !== undefined &&
                    matchesMenuShortcut(event, item.shortcut, isMacWebview),
            );
            if (!match) return;
            event.preventDefault();
            if (match.action === "deleteBranches") {
                if (bulk) onDeleteBranches?.(bulk);
                return;
            }
            if (isBranchAction(match.action)) onBranchAction(match.action, branch);
        },
        [
            branchesByKey,
            currentBranchName,
            getBulkBranches,
            getUpstream,
            menuOpen,
            onBranchAction,
            onDeleteBranches,
            openBranchContextMenuFromRow,
        ],
    );
}
