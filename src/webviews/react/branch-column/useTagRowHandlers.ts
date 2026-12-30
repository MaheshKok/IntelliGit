import type React from "react";
import { useCallback } from "react";
import { isTagAction, tagHistoryFilter, type TagAction, type TagRow } from "../../protocol/tags";
import { matchesMenuShortcut } from "../shared/components/ContextMenu";
import { isMacWebview } from "../shared/platform";
import { computeAnchorPosition } from "./menuAnchor";
import { getTagMenuItems } from "./menu";

/** An open tag context menu: where it opens and for which tag. */
export interface TagContextMenuState {
    x: number;
    y: number;
    tag: TagRow;
    /** Opened from the keyboard, so focus moves into the menu and back afterwards. */
    fromKeyboard?: boolean;
}

/** Branch-column state and callbacks the tag rows act through. */
interface TagRowHandlerOptions {
    /** A branch, worktree or tag menu is open; it handles its own keys. */
    menuOpen: boolean;
    currentBranchName: string;
    /** The current branch the menus name, empty for a detached HEAD. */
    seenCurrentBranch: string;
    /** The tag whose menu is open. */
    menuTag: TagRow | undefined;
    /** Shows the history of a tag, given its commit-history filter. */
    onSelectTag: (filter: string) => void;
    openTagContextMenu: (menu: TagContextMenuState) => void;
    runTagAction: (action: TagAction, tagName: string, seenCurrentBranch: string) => void;
}

/**
 * Click, context-menu and keyboard handling for the Tags section's rows. A shortcut only runs when
 * the tag's menu offers that action, so a key can never reach an action the menu hides.
 */
export function useTagRowHandlers({
    menuOpen,
    currentBranchName,
    seenCurrentBranch,
    menuTag,
    onSelectTag,
    openTagContextMenu,
    runTagAction,
}: TagRowHandlerOptions) {
    const handleSelectTag = useCallback(
        (tag: TagRow): void => {
            // A tag of a tree or a blob has no commit history to show.
            if (!tag.targetType) onSelectTag(tagHistoryFilter(tag.name));
        },
        [onSelectTag],
    );

    const handleTagContextMenu = useCallback(
        (event: React.MouseEvent, tag: TagRow): void => {
            event.preventDefault();
            event.stopPropagation();
            const row = event.currentTarget as HTMLElement;
            const { anchorX, anchorY } = computeAnchorPosition(row, event.clientX + 2);
            openTagContextMenu({ x: anchorX, y: anchorY, tag });
        },
        [openTagContextMenu],
    );

    /** Opens a tag's menu from the keyboard, or runs the menu action whose shortcut was pressed. */
    const handleTagKeyDown = useCallback(
        (event: React.KeyboardEvent<HTMLElement>, tag: TagRow): void => {
            // A held key would repeat a delete.
            if (event.defaultPrevented || event.repeat || menuOpen) return;
            if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                event.preventDefault();
                const row = event.currentTarget;
                const rowRect = row.getBoundingClientRect();
                const { anchorX, anchorY } = computeAnchorPosition(row, rowRect.left + 22);
                openTagContextMenu({ x: anchorX, y: anchorY, tag, fromKeyboard: true });
                return;
            }
            const match = getTagMenuItems(tag, currentBranchName).find(
                (item) =>
                    !item.separator &&
                    item.shortcut !== undefined &&
                    matchesMenuShortcut(event, item.shortcut, isMacWebview),
            );
            if (!match || !isTagAction(match.action)) return;
            event.preventDefault();
            runTagAction(match.action, tag.name, seenCurrentBranch);
        },
        [currentBranchName, menuOpen, openTagContextMenu, runTagAction, seenCurrentBranch],
    );

    const handleTagContextMenuAction = useCallback(
        (action: string): void => {
            if (!menuTag || !isTagAction(action)) return;
            runTagAction(action, menuTag.name, seenCurrentBranch);
        },
        [menuTag, runTagAction, seenCurrentBranch],
    );

    return { handleSelectTag, handleTagContextMenu, handleTagKeyDown, handleTagContextMenuAction };
}
