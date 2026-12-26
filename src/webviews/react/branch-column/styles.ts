import type { CSSProperties } from "react";
import { SYSTEM_FONT_STACK } from "../../../utils/constants";
import { BASE_ICON_STYLE } from "../shared/components/iconStyles";
import { JETBRAINS_UI, MOTION, SHADOW } from "../shared/tokens";

export const TREE_INDENT_STEP = JETBRAINS_UI.size.treeIndent;
export const BRANCH_TREE_INDENT_BASE = 18;
export const BRANCH_TREE_INDENT_STEP = 14;
export const BRANCH_TREE_GUIDE_BASE = BRANCH_TREE_INDENT_BASE + 16 / 2;
export const DEFAULT_BRANCH_ICON_YELLOW = "var(--vscode-charts-yellow, #f2c94c)";

export const BRANCH_ROW_CLASS_CSS = `
    button.branch-row {
        width: 100%;
        border: none;
        background: transparent;
        color: inherit;
        font: inherit;
        text-align: left;
    }
    /* Hover and selection paint on a box that starts before the row's first glyph
       (see branchRowPaintStyle), not on the row itself: the row spans the pane and
       indents with padding, so painting it ran the ring across the indent guides. */
    .branch-row::after {
        content: "";
        position: absolute;
        top: 0;
        right: 0;
        bottom: 0;
        left: var(--branch-row-paint-left, 0px);
        border-radius: ${JETBRAINS_UI.size.selectedRadius}px;
        pointer-events: none;
        z-index: -1;
    }
    .branch-row:hover::after {
        background: ${JETBRAINS_UI.color.hover};
    }
    .branch-row.selected {
        color: ${JETBRAINS_UI.color.selectedForeground} !important;
    }
    .branch-row.selected::after {
        background: ${JETBRAINS_UI.color.selected};
        /* The fill is host-owned and measures as low as 1.15:1 against the panel,
           so the boundary comes from the ring. See SHADOW.selectedRing. */
        box-shadow: ${SHADOW.selectedRing};
    }
    .branch-track-push {
        color: var(--vscode-gitDecoration-addedResourceForeground, #73c991) !important;
    }
    .branch-track-pull {
        color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39) !important;
    }
    .branch-search-input:focus-visible {
        outline-color: ${JETBRAINS_UI.color.focus};
    }
    .branch-search-input::placeholder {
        color: var(--vscode-input-placeholderForeground, ${JETBRAINS_UI.color.muted});
        opacity: 1;
    }
`;

export const PANEL_STYLE: CSSProperties = {
    height: "100%",
    overflow: "auto",
    fontSize: "13px",
    fontFamily: SYSTEM_FONT_STACK,
    background: JETBRAINS_UI.color.panel,
    color: JETBRAINS_UI.color.foreground,
    borderRight: `1px solid ${JETBRAINS_UI.color.border}`,
    userSelect: "none",
};

export const SEARCH_CONTAINER_STYLE: CSSProperties = {
    minHeight: 32,
    display: "flex",
    alignItems: "center",
    gap: 6,
    padding: "2px 8px",
    color: JETBRAINS_UI.color.muted,
    background: JETBRAINS_UI.color.toolbar,
    borderBottom: `1px solid ${JETBRAINS_UI.color.border}`,
    flexShrink: 0,
};

export const SEARCH_INPUT_STYLE: CSSProperties = {
    flex: 1,
    minWidth: 0,
    height: 26,
    borderRadius: JETBRAINS_UI.size.radius,
    border: `1px solid ${JETBRAINS_UI.color.inputBorder}`,
    background: JETBRAINS_UI.color.input,
    color: "var(--vscode-input-foreground, #d8dbe2)",
    padding: "0 6px",
    fontSize: 12,
    fontFamily: SYSTEM_FONT_STACK,
    outline: "2px solid transparent",
};

export const SEARCH_CLEAR_BUTTON_STYLE: CSSProperties = {
    width: 16,
    height: 16,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    color: "var(--vscode-descriptionForeground, #9ea4b3)",
    background: "transparent",
    border: "none",
    padding: 0,
    cursor: "pointer",
    flexShrink: 0,
    lineHeight: "14px",
};

export const HEAD_WRAPPER_STYLE: CSSProperties = {
    padding: "2px 10px 1px",
};

export const TREE_SECTION_STYLE: CSSProperties = {
    paddingLeft: 4,
};

export const BRANCH_SECTION_GUIDE_WRAPPER_STYLE: CSSProperties = {
    position: "relative",
};

export const NO_MATCH_STYLE: CSSProperties = {
    padding: "6px 12px",
    fontSize: 11,
    opacity: 0.7,
};

export const ROW_STYLE: CSSProperties = {
    position: "relative",
    display: "flex",
    alignItems: "center",
    width: "100%",
    padding: "1px 8px",
    border: "none",
    cursor: "pointer",
    background: "transparent",
    color: "inherit",
    font: "inherit",
    textAlign: "left",
    whiteSpace: "nowrap",
    overflow: "hidden",
    lineHeight: "20px",
    // Own stacking context, so the `::after` paint at z-index -1 sits under the
    // row's content instead of under the panel.
    isolation: "isolate",
};

/** Room kept between the paint's left edge and the row's first glyph. */
export const BRANCH_ROW_PAINT_INSET = 8;

/** Where a row's hover/selection paint starts, read by `.branch-row::after`. */
export function branchRowPaintStyle(paintLeft: number): CSSProperties {
    // React forwards `--*` keys to `style.setProperty`; CSSProperties has no slot for them.
    return { "--branch-row-paint-left": `${paintLeft}px` } as CSSProperties;
}

export const INDENT_GUIDE_STYLE: CSSProperties = {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: 1,
    background: "var(--vscode-tree-indentGuidesStroke, rgba(154, 169, 198, 0.22))",
    pointerEvents: "none",
};

export const FOLDER_ICON_WRAPPER_STYLE: CSSProperties = {
    display: "inline-flex",
    marginRight: 4,
    flexShrink: 0,
};

/** Stands where a folder row has its chevron, so a leaf row's icon lines up with the folder's. */
export const BRANCH_ICON_SPACER_STYLE: CSSProperties = {
    display: "inline-block",
    width: 14,
    marginRight: 4,
    flexShrink: 0,
};

/** How far the spacer above pushes a leaf row's icon past the indent. */
export const BRANCH_ICON_SPACER_ADVANCE =
    Number(BRANCH_ICON_SPACER_STYLE.width) + Number(BRANCH_ICON_SPACER_STYLE.marginRight);

export const BRANCH_SECTION_GUIDE_STYLE: CSSProperties = {
    ...INDENT_GUIDE_STYLE,
    left: 16,
};

export const HEAD_ROW_STYLE: CSSProperties = {
    ...ROW_STYLE,
    fontWeight: 600,
    fontSize: "13px",
    paddingLeft: 8,
};

export const SECTION_HEADER_STYLE: CSSProperties = {
    ...ROW_STYLE,
    fontWeight: 600,
    fontSize: "13px",
    opacity: 0.9,
    paddingLeft: 8,
    marginTop: 6,
    marginBottom: 2,
};

// The section header is a flex row, so its label needs `minWidth: 0` to be allowed to shrink at
// all -- without it the label keeps its full content width, overflows the button, and is cut by
// the button's own `overflow: hidden` with no ellipsis. Invisible in English, where every section
// name is short; the branch column only gets narrow enough to lose text once "Worktrees" is
// "Árvores de trabalho" or "Рабочие деревья".
export const SECTION_HEADER_LABEL_STYLE: CSSProperties = {
    overflow: "hidden",
    textOverflow: "ellipsis",
    minWidth: 0,
};

export const HEAD_LABEL_STYLE: CSSProperties = {
    opacity: 0.95,
    overflow: "hidden",
    textOverflow: "ellipsis",
    minWidth: 0,
};

export const NODE_LABEL_STYLE: CSSProperties = {
    overflow: "hidden",
    textOverflow: "ellipsis",
    minWidth: 0,
};

export const TRACKING_BADGE_STYLE: CSSProperties = {
    marginLeft: 6,
    fontSize: "11px",
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
};

export const TRACKING_PUSH_STYLE: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 2,
    color: "var(--vscode-gitDecoration-addedResourceForeground, #73c991)",
    opacity: 0.95,
    fontWeight: 700,
};

export const TRACKING_PULL_STYLE: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 2,
    color: "var(--vscode-gitDecoration-deletedResourceForeground, #c74e39)",
    opacity: 0.95,
    fontWeight: 700,
};

export const BRANCH_HIGHLIGHT_STYLE: CSSProperties = {
    background: "var(--vscode-editor-findMatchHighlightBackground, rgba(227, 196, 93, 0.95))",
    color: "var(--vscode-editor-foreground, #1b1b1b)",
    borderRadius: 3,
    padding: "0 1px",
};

/** Rotates the shared chevron glyph without changing its base icon metrics. */
export function getChevronIconStyle(expanded: boolean): CSSProperties {
    return {
        ...BASE_ICON_STYLE,
        opacity: 0.68,
        transform: expanded ? "rotate(90deg)" : "rotate(0deg)",
        transition: `transform ${MOTION.transform}`,
    };
}
