import React from "react";
import { IoMdRefresh } from "react-icons/io";
import { TbCherryFilled } from "react-icons/tb";
import type { Commit } from "../../../types";
import type { CommitAction } from "../../protocol/commitGraphTypes";
import { isChecksTabEnabled } from "../commit-info/checks/checksTabState";
import type { MenuItem } from "../shared/components/ContextMenu";
import { t } from "../shared/i18n";
import { resolveIconColor } from "../shared/settings";
import { ICON_ACCENTS } from "../shared/tokens";

type SeparatorAction = `sep-${string}`;
/** The webview's own row action: it opens the bisect view instead of asking the host to run a Git command. */
export const FIND_CI_BREAK_ACTION = "findCiBreak";
/** The webview's own row action: the list names the two selected rows to compare. */
export const COMPARE_VERSIONS_ACTION = "compareVersions";
type CommitMenuItem = Omit<MenuItem, "action"> & {
    action:
        | CommitAction
        | SeparatorAction
        | typeof FIND_CI_BREAK_ACTION
        | typeof COMPARE_VERSIONS_ACTION;
};
const STANDARD_MENU_ICON_COLOR = "var(--vscode-menu-foreground, var(--vscode-icon-foreground))";

function commitMenuIcon(color: string, path: React.ReactNode): React.ReactElement {
    return (
        <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            aria-hidden
            style={{ color: resolveIconColor(color, STANDARD_MENU_ICON_COLOR) }}
        >
            {path}
        </svg>
    );
}

/**
 * Builds the commit-row context menu for history actions.
 *
 * Edit/rebase-style mutations are disabled for pushed commits and merge commits,
 * while reset/copy actions remain available according to their own command rules.
 * `canSquashSelection` adds only the multi-row eligibility gate; omitting it
 * preserves the existing single-row squash behavior. `canFindCiBreak` adds
 * "Find where CI broke" for a selected range, and only while the Checks tab
 * switch is on. `canCompareVersions` adds Compare Versions, for exactly two
 * selected rows, beside Checkout Revision as JetBrains IDEs place it.
 */
export function getCommitMenuItems(
    commit: Commit,
    isUnpushed: boolean,
    canCherryPick: boolean,
    canSquashSelection = true,
    canFindCiBreak = false,
    canCompareVersions = false,
): CommitMenuItem[] {
    const isPushed = !isUnpushed;
    const isMergeCommit = commit.parentHashes.length > 1;

    const items: CommitMenuItem[] = [
        { label: t("commit.menu.copyRevision"), action: "copyRevision", icon: iconCopy() },
        { label: t("commit.menu.createPatch"), action: "createPatch", icon: iconPatch() },
        {
            label: t("commit.menu.cherryPick"),
            action: "cherryPick",
            disabled: !canCherryPick,
            icon: iconCherry(),
        },
        {
            label: t("commit.menu.cherryPickToChangelist"),
            action: "cherryPickToChangelist",
            disabled: !canCherryPick,
        },
        { separator: true, label: "", action: "sep-checkout" },
    ];

    items.push({ label: t("commit.menu.checkoutRevision"), action: "checkoutRevision" });
    if (canCompareVersions) {
        items.push({ label: t("commit.menu.compareVersions"), action: COMPARE_VERSIONS_ACTION });
    }

    items.push({ separator: true, label: "", action: "sep-reset" });
    items.push({
        label: t("commit.menu.resetCurrentToHere"),
        action: "resetCurrentToHere",
        icon: iconReset(),
    });
    items.push({ label: t("commit.menu.revertCommit"), action: "revertCommit" });
    items.push({ label: t("commit.menu.revertToChangelist"), action: "revertToChangelist" });
    items.push({
        label: t("commit.menu.pushAllUpToHere"),
        action: "pushAllUpToHere",
        disabled: isPushed,
        icon: iconPush(),
    });
    items.push({
        label: t("commit.menu.undoCommit"),
        action: "undoCommit",
        disabled: isPushed || isMergeCommit,
    });

    items.push({ separator: true, label: "", action: "sep-history" });
    items.push({
        label: t("commit.menu.editMessage"),
        action: "editCommitMessage",
        disabled: isPushed || isMergeCommit,
    });
    items.push({
        label: t("commit.menu.squashCommits"),
        action: "squashCommits",
        disabled: isPushed || isMergeCommit || !canSquashSelection,
    });
    items.push({
        label: t("commit.menu.dropCommit"),
        action: "dropCommit",
        disabled: isPushed || isMergeCommit,
    });
    items.push({
        label: t("commit.menu.interactiveRebaseFromHere"),
        action: "interactiveRebaseFromHere",
        disabled: isMergeCommit,
    });

    items.push({ separator: true, label: "", action: "sep-create" });
    items.push({ label: t("commit.menu.newBranch"), action: "newBranch" });
    items.push({ label: t("commit.menu.newTag"), action: "newTag" });

    if (canFindCiBreak && isChecksTabEnabled()) {
        items.push({ separator: true, label: "", action: "sep-ci" });
        items.push({ label: t("commit.menu.findCiBreak"), action: FIND_CI_BREAK_ACTION });
    }

    return items;
}

function iconCopy(): React.ReactElement {
    return commitMenuIcon(
        ICON_ACCENTS.sky,
        <path
            fill="currentColor"
            d="M3 2h8a1 1 0 0 1 1 1v1h-1V3H3v8H2V3a1 1 0 0 1 1-1zm2 3h8a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm0 1v8h8V6H5z"
        />,
    );
}

function iconPatch(): React.ReactElement {
    return commitMenuIcon(
        ICON_ACCENTS.violet,
        <path
            fill="currentColor"
            d="M6.5 1a2.5 2.5 0 0 0 0 5h1V4h1v2h1a2.5 2.5 0 1 0 0-5h-1v2h-1V1h-1zm-4 7h4v1h-4V8zm0 3h7v1h-7v-1zm6 1.5a2.5 2.5 0 1 0 5 0 2.5 2.5 0 0 0-5 0zm1 0a1.5 1.5 0 1 1 3 0 1.5 1.5 0 0 1-3 0z"
        />,
    );
}

function iconCherry(): React.ReactElement {
    return (
        <TbCherryFilled
            aria-hidden
            focusable="false"
            size={14}
            style={{ color: resolveIconColor(ICON_ACCENTS.danger, STANDARD_MENU_ICON_COLOR) }}
        />
    );
}

function iconReset(): React.ReactElement {
    return (
        <IoMdRefresh
            aria-hidden
            focusable="false"
            size={14}
            style={{ color: resolveIconColor(ICON_ACCENTS.orange, STANDARD_MENU_ICON_COLOR) }}
        />
    );
}

function iconPush(): React.ReactElement {
    return commitMenuIcon(
        ICON_ACCENTS.green,
        <path
            fill="currentColor"
            d="M8 1l3 3H9v5H7V4H5l3-3zm-4 9h8a2 2 0 0 1 2 2v3h-1v-3a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v3H2v-3a2 2 0 0 1 2-2z"
        />,
    );
}
