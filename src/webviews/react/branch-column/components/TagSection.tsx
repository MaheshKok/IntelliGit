import React from "react";
import type { ThemeFolderIconMap, ThemeTreeIcon } from "../../../../types";
import { MAX_TAG_WINDOW, tagHistoryFilter, type TagRow } from "../../../protocol/tags";
import { ChevronIcon, TagIcon } from "../../shared/components/Icons";
import { TreeFolderIcon } from "../../shared/components/TreeIcons";
import { t } from "../../shared/i18n";
import { resolveFolderIcon } from "../../shared/utils/folderIcons";
import { renderHighlightedLabel } from "../highlight";
import {
    BRANCH_ICON_SPACER_ADVANCE,
    BRANCH_ICON_SPACER_STYLE,
    BRANCH_ROW_PAINT_INSET,
    BRANCH_SECTION_GUIDE_STYLE,
    BRANCH_SECTION_GUIDE_WRAPPER_STYLE,
    BRANCH_TREE_INDENT_BASE,
    BRANCH_TREE_INDENT_STEP,
    branchRowPaintStyle,
    FOLDER_ICON_WRAPPER_STYLE,
    NODE_LABEL_STYLE,
    NO_MATCH_STYLE,
    ROW_STYLE,
    TREE_SECTION_STYLE,
} from "../styles";
import { buildTagTree, type TagTreeNode } from "../tagTree";
import type { BranchTagsAnswer } from "../useBranchTags";
import { BranchIndentGuides } from "./BranchIndentGuides";
import { BranchSectionHeader } from "./BranchSectionHeader";

/** Row callbacks and display state shared by every row of the Tags section. */
interface TagRowsProps {
    /** The commit-history filter the graph shows; a tag's is its full ref. */
    selectedBranch: string | null;
    expandedFolders: Set<string>;
    filterNeedle: string;
    onToggleFolder: (key: string) => void;
    onSelectTag: (tag: TagRow) => void;
    onTagContextMenu: (event: React.MouseEvent, tag: TagRow) => void;
    onTagKeyDown: (event: React.KeyboardEvent<HTMLElement>, tag: TagRow) => void;
    folderIcon?: ThemeTreeIcon;
    folderExpandedIcon?: ThemeTreeIcon;
    folderIconsByName?: ThemeFolderIconMap;
}

/** Props of the Tags section: its header, its state and its rows. */
export interface TagSectionProps extends TagRowsProps {
    expanded: boolean;
    onToggle: () => void;
    /** The host's latest answer; `null` until the first one arrives. */
    answer: BranchTagsAnswer | null;
    onShowMore: () => void;
}

const SHOW_MORE_STYLE: React.CSSProperties = {
    ...ROW_STYLE,
    paddingLeft: BRANCH_TREE_INDENT_BASE + BRANCH_ICON_SPACER_ADVANCE,
    ...branchRowPaintStyle(
        BRANCH_TREE_INDENT_BASE + BRANCH_ICON_SPACER_ADVANCE - BRANCH_ROW_PAINT_INSET,
    ),
    opacity: 0.8,
};

/**
 * The Tags section: local tags grouped by slash prefixes, newest first, one window at a time.
 * Nothing is listed, or read, while the section is closed.
 */
export function TagSection({
    expanded,
    onToggle,
    answer,
    onShowMore,
    ...rows
}: TagSectionProps): React.ReactElement {
    const tree = React.useMemo(() => buildTagTree(answer?.tags ?? []), [answer]);
    let status: string | null = null;
    if (answer === null) status = t("branch.tags.loading");
    else if (answer.failed) status = t("branch.tags.failed");
    else if (answer.total === 0) status = t("branch.tags.empty");
    return (
        <>
            <BranchSectionHeader label={t("common.tags")} expanded={expanded} onToggle={onToggle} />
            {expanded && (
                <div style={BRANCH_SECTION_GUIDE_WRAPPER_STYLE} data-tag-section="">
                    {tree.length > 0 ? (
                        <span
                            aria-hidden="true"
                            data-branch-section-guide="tags"
                            style={BRANCH_SECTION_GUIDE_STYLE}
                        />
                    ) : null}
                    <div style={TREE_SECTION_STYLE}>
                        {status === null ? (
                            tree.map((node) => (
                                <TagTreeNodeRow
                                    key={node.tag ? `tag:${node.tag.name}` : `folder:${node.label}`}
                                    node={node}
                                    depth={0}
                                    prefix="tags"
                                    {...rows}
                                />
                            ))
                        ) : (
                            <div style={NO_MATCH_STYLE}>{status}</div>
                        )}
                        {answer?.truncated ? (
                            <div style={NO_MATCH_STYLE}>
                                {t("branch.tags.truncated", { count: answer.total })}
                            </div>
                        ) : null}
                        {answer &&
                        answer.matched > answer.tags.length &&
                        answer.tags.length >= MAX_TAG_WINDOW ? (
                            <div style={NO_MATCH_STYLE}>
                                {t("branch.tags.searchForMore", {
                                    count: answer.matched - answer.tags.length,
                                })}
                            </div>
                        ) : null}
                        {answer &&
                        answer.matched > answer.tags.length &&
                        answer.tags.length < MAX_TAG_WINDOW ? (
                            <button
                                type="button"
                                className="branch-row"
                                data-tag-show-more=""
                                onClick={onShowMore}
                                style={SHOW_MORE_STYLE}
                            >
                                {t("branch.tags.showMore", {
                                    shown: answer.tags.length,
                                    total: answer.matched,
                                })}
                            </button>
                        ) : null}
                    </div>
                </div>
            )}
        </>
    );
}

/** One folder of tags, with its children when open, or one tag. */
function TagTreeNodeRow({
    node,
    depth,
    prefix,
    ...rows
}: TagRowsProps & { node: TagTreeNode; depth: number; prefix: string }): React.ReactElement {
    const {
        selectedBranch,
        expandedFolders,
        filterNeedle,
        onToggleFolder,
        onSelectTag,
        onTagContextMenu,
        onTagKeyDown,
        folderIcon,
        folderExpandedIcon,
        folderIconsByName,
    } = rows;
    const indent = BRANCH_TREE_INDENT_BASE + depth * BRANCH_TREE_INDENT_STEP;
    const { tag } = node;

    if (!tag) {
        const folderKey = `${prefix}/${node.label}`;
        const isExpanded = expandedFolders.has(folderKey);
        return (
            <>
                <button
                    type="button"
                    className="branch-row"
                    onClick={() => onToggleFolder(folderKey)}
                    aria-expanded={isExpanded}
                    style={{
                        ...ROW_STYLE,
                        paddingLeft: indent,
                        ...branchRowPaintStyle(indent - 4),
                    }}
                >
                    <BranchIndentGuides depth={depth} />
                    <ChevronIcon expanded={isExpanded} />
                    <span data-branch-icon="folder" style={FOLDER_ICON_WRAPPER_STYLE}>
                        <TreeFolderIcon
                            isExpanded={isExpanded}
                            icon={resolveFolderIcon(
                                node.label,
                                isExpanded,
                                folderIconsByName,
                                folderIcon,
                                folderExpandedIcon,
                            )}
                        />
                    </span>
                    {/* Pure label highlighter, not a component invocation. */}
                    {/* react-doctor-disable-next-line react-doctor/no-render-in-render */}
                    <span style={NODE_LABEL_STYLE}>
                        {renderHighlightedLabel(node.label, filterNeedle)}
                    </span>
                </button>
                {isExpanded &&
                    node.children.map((child) => (
                        <TagTreeNodeRow
                            key={child.tag ? `tag:${child.tag.name}` : `folder:${child.label}`}
                            node={child}
                            depth={depth + 1}
                            prefix={folderKey}
                            {...rows}
                        />
                    ))}
            </>
        );
    }

    const selected = selectedBranch === tagHistoryFilter(tag.name);
    const paintLeft = indent + BRANCH_ICON_SPACER_ADVANCE - BRANCH_ROW_PAINT_INSET;
    return (
        <button
            type="button"
            className={`branch-row${selected ? " selected" : ""}`}
            data-tag-name={tag.name}
            // The row shows only the last part of the name, which other folders may share.
            aria-label={tag.name}
            aria-pressed={selected}
            title={t(
                tag.targetType
                    ? "branch.tag.noCommit"
                    : tag.annotated
                      ? "branch.tag.annotated"
                      : "branch.tag.lightweight",
                { hash: tag.hash.slice(0, 8) },
            )}
            onClick={() => onSelectTag(tag)}
            onContextMenu={(event) => onTagContextMenu(event, tag)}
            onKeyDown={(event) => onTagKeyDown(event, tag)}
            style={{ ...ROW_STYLE, paddingLeft: indent, ...branchRowPaintStyle(paintLeft) }}
        >
            <BranchIndentGuides depth={depth} />
            <span style={BRANCH_ICON_SPACER_STYLE} />
            <TagIcon />
            {/* Pure label highlighter, not a component invocation. */}
            {/* react-doctor-disable-next-line react-doctor/no-render-in-render */}
            <span style={NODE_LABEL_STYLE}>{renderHighlightedLabel(node.label, filterNeedle)}</span>
        </button>
    );
}
