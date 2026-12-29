import type { CSSProperties } from "react";
import { ROW_HEIGHT } from "../graph";
import { JETBRAINS_UI, MOTION, SHADOW, Z_INDEX } from "../shared/tokens";

export const AUTHOR_COL_WIDTH = 104;
export const DATE_COL_WIDTH = 118;
/** The two user-resizable metadata columns to the right of the commit message. */
export type MetaColumnKey = "author" | "date";
/** Current pixel width of each metadata column. */
export type MetaColumnWidths = Record<MetaColumnKey, number>;
/** Default widths; the user can drag either column and the choice persists. */
export const DEFAULT_META_COLUMN_WIDTHS: MetaColumnWidths = {
    author: AUTHOR_COL_WIDTH,
    date: DATE_COL_WIDTH,
};
export const CHECKS_COL_WIDTH = 28;
/** The optional CI column (Figma frame 1:2): 99 px, an 8 px inset, a 44 × 8 px bar, a 6 px gap. */
export const CI_COL_WIDTH = 99;
export const CI_CELL_INSET = 8;
export const CI_BAR_WIDTH = 44;
export const CI_BAR_HEIGHT = 8;
export const CI_BAR_GAP = 6;
/** Gap between the fixed metadata columns in rows and their header. */
export const METADATA_COLUMN_MARGIN = 4;
/** Minimum width reserved for the message cell, including refs, before metadata. */
export const MESSAGE_MIN_WIDTH = 180;
export const ROW_SIDE_PADDING = 8;

/**
 * Whether a requested CI column shows in place of the check badge: only when it fits beside the
 * metadata columns that `visibleMetaColumns` shows without it. The CI column gives way first, so
 * turning it on never hides Author or Date.
 */
export function ciColumnFits(
    requested: boolean,
    availableWidth: number,
    widths: MetaColumnWidths,
    shown: { author: boolean; date: boolean },
): boolean {
    const meta =
        (shown.author ? widths.author + METADATA_COLUMN_MARGIN : 0) +
        (shown.date ? widths.date + METADATA_COLUMN_MARGIN : 0);
    return (
        requested &&
        availableWidth >= MESSAGE_MIN_WIDTH + CI_COL_WIDTH + METADATA_COLUMN_MARGIN + meta
    );
}

/**
 * Chooses the metadata columns that fit beside the minimum message-and-ref cell.
 *
 * The thresholds are derived from the current metadata widths and their shared margin,
 * including the optional checks column, so a width change cannot silently make
 * the message cell collapse again.
 */
export function visibleMetaColumns(
    availableWidth: number,
    showChecks: boolean,
    widths: MetaColumnWidths = DEFAULT_META_COLUMN_WIDTHS,
): { author: boolean; date: boolean } {
    const checksWidth = showChecks ? CHECKS_COL_WIDTH + METADATA_COLUMN_MARGIN : 0;
    const authorThreshold =
        MESSAGE_MIN_WIDTH + widths.author + METADATA_COLUMN_MARGIN + checksWidth;
    const bothColumnsThreshold = authorThreshold + widths.date + METADATA_COLUMN_MARGIN;

    return {
        author: availableWidth >= authorThreshold,
        date: availableWidth >= bothColumnsThreshold,
    };
}

export const ROOT_STYLE: CSSProperties = {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    background: JETBRAINS_UI.color.editor,
    color: JETBRAINS_UI.color.foreground,
};

/**
 * Header plus rows. Containing block for the column-resize guide, so the guide
 * starts at the header and never runs up into the search bar above it.
 */
export const LIST_BODY_STYLE: CSSProperties = {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    flex: 1,
    minHeight: 0,
};

/**
 * The header and rows while the comparison's Files view covers them: hidden from sight, focus and
 * assistive technology, but laid out, so the Log keeps its scroll position and graph.
 */
export const HIDDEN_LIST_BODY_STYLE: CSSProperties = {
    ...LIST_BODY_STYLE,
    visibility: "hidden",
};

export const FILTER_BAR_STYLE: CSSProperties = {
    minHeight: 32,
    padding: "2px 8px",
    borderBottom: `1px solid ${JETBRAINS_UI.color.border}`,
    background: JETBRAINS_UI.color.toolbar,
    display: "flex",
    alignItems: "center",
    gap: "6px",
    flexShrink: 0,
};

export const FILTER_ICON_STYLE: CSSProperties = {
    opacity: 0.95,
    flexShrink: 0,
};

export const FILTER_INPUT_WRAP_STYLE: CSSProperties = {
    position: "relative",
    // The field, not the branch-scope label beside it, yields first. Flex shrink is
    // weighted by flex-basis, so a 420px basis against the label's ~108px would take
    // a fifth of any deficit out of the label while the field still had 250px to
    // give — truncating the label on panes that fit it today. Basing the field at its
    // own floor and letting it grow makes it the last item to freeze. The 420px cap
    // is the width `0 1 420px` already resolved to whenever there was room (grow was
    // 0, so the old 460px cap was unreachable), so every layout that fits renders
    // identically.
    flex: "1 1 170px",
    minWidth: 170,
    maxWidth: 420,
};

/**
 * Focus ring for the commit filter, matching the branch search input beside it.
 *
 * The field previously set `outline: none` and defined no focus style, so a
 * keyboard user tabbing into the commit graph had no way to see where focus
 * had landed — WCAG 2.4.7. The transparent outline reserves the ring's space so
 * focusing does not shift the 26px-tall field, and `:focus-visible` only paints
 * it for keyboard entry, never for a click.
 */
export const FILTER_INPUT_CLASS = "commit-filter-input";

/**
 * Hover feedback for commit rows. A class rather than React state so a pointer
 * sweeping the list never re-renders a row; the selected row keeps its own fill.
 */
export const COMMIT_ROW_CLASS_CSS = `
/* A commit row is a list row, not a text surface: shift-click is the range-selection
   gesture, and without this the browser also extends the document text selection from
   the previous click, painting the messages, refs and metadata of every row in between. */
.commit-row { transition: background-color ${MOTION.state}; user-select: none; }
.commit-row:hover:not([aria-current="true"]) { background-color: ${JETBRAINS_UI.color.hover}; }
.commit-column-resize { border: 0; padding: 0; background-color: transparent; }
.commit-column-resize::before,
.commit-column-resize::after { content: ""; position: absolute; left: 50%; pointer-events: none; }
.commit-column-resize::before {
    top: 50%; width: 3px; height: 10px; transform: translate(-50%, -50%);
    border-left: 1px solid ${JETBRAINS_UI.color.muted}; border-right: 1px solid ${JETBRAINS_UI.color.muted};
    opacity: 0.55; transition: opacity ${MOTION.state};
}
.commit-column-resize::after {
    top: 2px; bottom: 2px; width: 2px; border-radius: 1px; transform: translateX(-50%) scaleY(0);
    background: ${JETBRAINS_UI.color.focus};
    box-shadow: 0 0 6px color-mix(in srgb, ${JETBRAINS_UI.color.focus} 55%, transparent);
    opacity: 0; transition: transform ${MOTION.transform}, opacity ${MOTION.state};
}
.commit-column-resize:hover::before,
.commit-column-resize:focus-visible::before,
.commit-column-resize[data-resizing]::before { opacity: 0; }
.commit-column-resize:hover::after,
.commit-column-resize:focus-visible::after,
.commit-column-resize[data-resizing]::after { transform: translateX(-50%) scaleY(1); opacity: 1; }
.commit-column-resize:focus-visible { outline: 1px solid ${JETBRAINS_UI.color.focus}; outline-offset: -1px; }
.commit-column-guide {
    position: absolute; top: 0; bottom: 0; width: 2px; pointer-events: none; z-index: ${Z_INDEX.tooltip};
    background: linear-gradient(to bottom, ${JETBRAINS_UI.color.focus} 0%, ${JETBRAINS_UI.color.focus} 55%, transparent 100%);
    box-shadow: 0 0 8px color-mix(in srgb, ${JETBRAINS_UI.color.focus} 45%, transparent);
    animation: commit-column-guide-in ${MOTION.state};
}
@keyframes commit-column-guide-in { from { opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
    .commit-column-resize::before, .commit-column-resize::after, .commit-column-guide { transition: none; animation: none; }
}
.commit-filter-input::placeholder {
    color: var(--vscode-input-placeholderForeground, ${JETBRAINS_UI.color.muted});
    opacity: 1;
}
`;

export const FILTER_INPUT_CLASS_CSS = `
    .${FILTER_INPUT_CLASS}:focus-visible {
        outline-color: ${JETBRAINS_UI.color.focus};
    }
`;

export const FILTER_INPUT_STYLE: CSSProperties = {
    width: "100%",
    height: 26,
    padding: "0 22px 0 8px",
    background: JETBRAINS_UI.color.input,
    color: "var(--vscode-input-foreground)",
    border: `1px solid ${JETBRAINS_UI.color.inputBorder}`,
    borderRadius: `${JETBRAINS_UI.size.radius}px`,
    fontSize: "12px",
    outline: "2px solid transparent",
    outlineOffset: "-1px",
};

export const FILTER_CLEAR_BUTTON_STYLE: CSSProperties = {
    position: "absolute",
    right: 4,
    top: "50%",
    transform: "translateY(-50%)",
    width: 14,
    height: 14,
    border: "none",
    background: "transparent",
    color: "var(--vscode-descriptionForeground)",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
    cursor: "pointer",
    lineHeight: "14px",
};

export const BRANCH_SCOPE_STYLE: CSSProperties = {
    maxWidth: 300,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    // No `opacity` and no `marginLeft`: this label is already painted in the muted
    // foreground, and fading muted text a further 18% pushed it under the 4.5:1 that
    // WCAG 1.4.3 asks of body text. The 6px margin sat on top of the filter bar's own
    // 6px flex gap, so this one chip stood 12px off its neighbour while everything
    // else in the row sat at 6px.
    color: JETBRAINS_UI.color.muted,
    fontSize: "11px",
    // Shrinkable on purpose. `flex-shrink: 0` held this label at its full content
    // width, so once the filter bar ran out of room the span extended past the bar and
    // the pane's own `overflow: hidden` cut it mid-glyph — the `text-overflow:
    // ellipsis` above never fired, because an element that is never shrunk never
    // overflows ITSELF. The `title` on the span still carries the full string.
    //
    // `min-width: 0` is inert today and no test covers it — removing it keeps the
    // suite green, measured. It is here because the automatic minimum size is only 0
    // while `overflow` stays non-visible: setting `overflow: visible` above would
    // restore `min-width: auto` and this whole defect with it, silently.
    minWidth: 0,
};

/**
 * With the filter buttons beside it, the search field yields down to this, so that the buttons
 * keep their icons in the narrowest pane instead of running over the branch-scope label.
 */
export const LOG_FILTER_SEARCH_WRAP_STYLE: CSSProperties = {
    ...FILTER_INPUT_WRAP_STYLE,
    minWidth: 64,
};

const LOG_FILTER_GAP = 2;
/** A filter button shrinks to its icon, and a set one keeps its clear button too. */
const LOG_FILTER_CHIP_MIN_WIDTH = 24;
const LOG_FILTER_ACTIVE_CHIP_MIN_WIDTH = 42;

/**
 * The User, Date and Paths filter buttons, kept together after the search field. They shrink with
 * the branch-scope label once the search field is at its floor; each button's text yields to its
 * own ellipsis, and the group never gets narrower than the buttons' icons.
 */
export function logFilterGroupStyle(active: readonly boolean[]): CSSProperties {
    const icons = active.reduce(
        (width, set) =>
            width + (set ? LOG_FILTER_ACTIVE_CHIP_MIN_WIDTH : LOG_FILTER_CHIP_MIN_WIDTH),
        0,
    );
    return {
        display: "flex",
        alignItems: "center",
        gap: LOG_FILTER_GAP,
        flex: "0 1 auto",
        minWidth: icons + LOG_FILTER_GAP * Math.max(active.length - 1, 0),
    };
}

/**
 * Narrower than this, a commit list shows its filter buttons as icons, which the search field and
 * the branch-scope label leave room for down to the narrowest pane. The name and value stay in the
 * button's accessible name and tooltip.
 */
export const LOG_FILTER_LABELS_MIN_LIST_WIDTH = 560;

export const LOG_FILTER_CHIP_CLASS = "commit-log-filter";

/** One filter: the button that opens its menu and, while it is set, the button that clears it. */
export function logFilterChipStyle(active: boolean): CSSProperties {
    return {
        display: "inline-flex",
        alignItems: "center",
        height: 22,
        maxWidth: 220,
        // The icon, and the clear button of a set filter, always stay whole.
        minWidth: active ? LOG_FILTER_ACTIVE_CHIP_MIN_WIDTH : LOG_FILTER_CHIP_MIN_WIDTH,
        flex: "0 1 auto",
        overflow: "hidden",
        borderRadius: JETBRAINS_UI.size.radius,
        border: `1px solid ${active ? JETBRAINS_UI.color.inputBorder : "transparent"}`,
        // A set filter reads as a value, like JetBrains' "User: me"; an unset one recedes.
        background: active
            ? `color-mix(in srgb, ${JETBRAINS_UI.color.focus} 14%, transparent)`
            : "transparent",
        color: active ? JETBRAINS_UI.color.foreground : JETBRAINS_UI.color.muted,
        fontSize: "12px",
    };
}

export const LOG_FILTER_BUTTON_STYLE: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    height: "100%",
    flex: "0 1 auto",
    minWidth: 0,
    overflow: "hidden",
    padding: "0 4px",
    border: "none",
    borderRadius: JETBRAINS_UI.size.radius,
    background: "transparent",
    color: "inherit",
    font: "inherit",
    cursor: "pointer",
};

export const LOG_FILTER_LABEL_STYLE: CSSProperties = {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    minWidth: 0,
};

export const LOG_FILTER_CLEAR_STYLE: CSSProperties = {
    width: 18,
    height: 18,
    marginRight: 2,
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
    border: "none",
    borderRadius: JETBRAINS_UI.size.badgeRadius,
    background: "transparent",
    color: "var(--vscode-icon-foreground)",
    cursor: "pointer",
};

export const LOG_FILTER_CSS = `
.${LOG_FILTER_CHIP_CLASS} button { transition: background-color ${MOTION.state}; }
.${LOG_FILTER_CHIP_CLASS} button:hover,
.${LOG_FILTER_CHIP_CLASS} button[aria-expanded="true"] { background-color: ${JETBRAINS_UI.color.toolbarHover}; }
.${LOG_FILTER_CHIP_CLASS} button:disabled { opacity: 0.5; background-color: transparent; }
.${LOG_FILTER_CHIP_CLASS} button:focus-visible { outline: 1px solid ${JETBRAINS_UI.color.focus}; outline-offset: -1px; }
.${LOG_FILTER_CHIP_CLASS} button:hover > svg[data-chevron] { transform: translateY(1px); }
.${LOG_FILTER_CHIP_CLASS} svg[data-chevron] { transition: transform ${MOTION.transform}; }
@media (prefers-reduced-motion: reduce) {
    .${LOG_FILTER_CHIP_CLASS} button, .${LOG_FILTER_CHIP_CLASS} svg[data-chevron] { transition: none; }
}
`;

/** The small form a filter's "Select…" opens under its button. */
export const LOG_FILTER_POPOVER_STYLE: CSSProperties = {
    position: "fixed",
    // A `<dialog>` is centred by its default styles; this one is placed under its button.
    right: "auto",
    bottom: "auto",
    margin: 0,
    zIndex: Z_INDEX.popover,
    width: 300,
    maxWidth: "calc(100vw - 16px)",
    overflowY: "auto",
    boxSizing: "border-box",
    padding: 12,
    display: "flex",
    flexDirection: "column",
    gap: 10,
    background: JETBRAINS_UI.color.panel,
    color: JETBRAINS_UI.color.foreground,
    border: `1px solid var(--vscode-menu-border, ${JETBRAINS_UI.color.menuBorder})`,
    borderRadius: JETBRAINS_UI.size.floatingRadius,
    boxShadow: SHADOW.menu,
    fontSize: "12px",
};

export const LOG_FILTER_POPOVER_TITLE_STYLE: CSSProperties = {
    margin: 0,
    fontSize: "12px",
    fontWeight: 600,
};

export const LOG_FILTER_FIELD_STYLE: CSSProperties = {
    display: "flex",
    flexDirection: "column",
    gap: 4,
    color: JETBRAINS_UI.color.muted,
};

export const LOG_FILTER_INPUT_STYLE: CSSProperties = {
    height: 26,
    padding: "0 8px",
    background: JETBRAINS_UI.color.input,
    color: "var(--vscode-input-foreground)",
    border: `1px solid ${JETBRAINS_UI.color.inputBorder}`,
    borderRadius: JETBRAINS_UI.size.radius,
    fontSize: "12px",
    // The date fields' picker follows the theme instead of a white popup on a dark panel.
    colorScheme: "light dark",
};

export const LOG_FILTER_HINT_STYLE: CSSProperties = {
    margin: 0,
    color: JETBRAINS_UI.color.muted,
    lineHeight: "16px",
};

export const LOG_FILTER_ERROR_STYLE: CSSProperties = {
    margin: 0,
    color: "var(--vscode-errorForeground, #f48771)",
    lineHeight: "16px",
};

export const LOG_FILTER_ACTIONS_STYLE: CSSProperties = {
    display: "flex",
    justifyContent: "flex-end",
    gap: 8,
};

const LOG_FILTER_ACTION_BASE: CSSProperties = {
    height: JETBRAINS_UI.size.rowHeight,
    padding: "0 10px",
    borderRadius: JETBRAINS_UI.size.radius,
    fontSize: "12px",
    cursor: "pointer",
};

export const LOG_FILTER_PRIMARY_STYLE: CSSProperties = {
    ...LOG_FILTER_ACTION_BASE,
    border: "1px solid transparent",
    background: JETBRAINS_UI.color.primary,
    color: JETBRAINS_UI.color.primaryForeground,
    fontWeight: 600,
};

export const LOG_FILTER_SECONDARY_STYLE: CSSProperties = {
    ...LOG_FILTER_ACTION_BASE,
    border: "1px solid var(--vscode-button-border, rgba(176, 186, 205, 0.62))",
    background: "var(--vscode-button-secondaryBackground, rgba(255,255,255,0.03))",
    color: JETBRAINS_UI.color.foreground,
};

export const LOG_FILTER_POPOVER_CSS = `
.commit-log-filter-popover input:focus-visible,
.commit-log-filter-popover button:focus-visible { outline: 1px solid ${JETBRAINS_UI.color.focus}; outline-offset: -1px; }
.commit-log-filter-popover button[type="submit"]:hover:not(:disabled) { background: ${JETBRAINS_UI.color.primaryHover}; }
.commit-log-filter-popover button[type="submit"]:disabled { opacity: 0.55; cursor: default; }
.commit-log-filter-popover { animation: commit-log-filter-in 120ms cubic-bezier(0.25, 1, 0.5, 1); }
@keyframes commit-log-filter-in { from { opacity: 0; transform: translateY(-3px); } }
@media (prefers-reduced-motion: reduce) { .commit-log-filter-popover { animation: none; } }
`;

/** The "Compare with Current" banner: a full-width row under the filter bar. */
export const COMPARE_BANNER_STYLE: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: 6,
    minHeight: 26,
    padding: "0 4px 0 10px",
    borderBottom: `1px solid ${JETBRAINS_UI.color.border}`,
    background: JETBRAINS_UI.color.toolbar,
    color: JETBRAINS_UI.color.foreground,
    fontSize: "12px",
    flexShrink: 0,
};

export const COMPARE_BANNER_LABEL_STYLE: CSSProperties = {
    flex: 1,
    minWidth: 0,
    // Wraps instead of truncating: the two branch names are the point of the label, and a
    // narrow list would otherwise cut them off first.
    overflowWrap: "anywhere",
    lineHeight: "16px",
    padding: "4px 0",
};

/**
 * With the Log and Files tabs the banner wraps: in a narrow list the label moves under the tabs
 * instead of being squeezed into a column of broken words.
 */
export const COMPARE_BANNER_TABBED_STYLE: CSSProperties = {
    ...COMPARE_BANNER_STYLE,
    flexWrap: "wrap",
};

export const COMPARE_BANNER_TABBED_LABEL_STYLE: CSSProperties = {
    ...COMPARE_BANNER_LABEL_STYLE,
    flex: "1 1 120px",
};

/** Swap and Close, at the end of the banner's last line. */
export const COMPARE_BANNER_ACTIONS_STYLE: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
    marginLeft: "auto",
};

export const COMPARE_BANNER_COUNT_STYLE: CSSProperties = {
    color: JETBRAINS_UI.color.muted,
    whiteSpace: "nowrap",
};

export const COMPARE_BANNER_BUTTON_CLASS = "commit-compare-button";

export const COMPARE_BANNER_BUTTON_STYLE: CSSProperties = {
    width: 18,
    height: 18,
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
    border: "none",
    borderRadius: JETBRAINS_UI.size.badgeRadius,
    background: "transparent",
    color: "var(--vscode-icon-foreground)",
    cursor: "pointer",
};

/** The Log and Files tabs in the comparison banner. */
export const COMPARE_VIEW_TAB_CLASS = "commit-compare-view-tab";

export const COMPARE_BANNER_CSS = `
.${COMPARE_BANNER_BUTTON_CLASS}:hover { background-color: ${JETBRAINS_UI.color.toolbarHover}; }
.${COMPARE_BANNER_BUTTON_CLASS}:focus-visible { outline: 1px solid ${JETBRAINS_UI.color.focus}; outline-offset: -1px; }
.${COMPARE_VIEW_TAB_CLASS} { color: ${JETBRAINS_UI.color.muted}; border-bottom: 2px solid transparent; }
.${COMPARE_VIEW_TAB_CLASS}[aria-selected="true"] { color: ${JETBRAINS_UI.color.foreground}; border-bottom-color: ${JETBRAINS_UI.color.focus}; }
.${COMPARE_VIEW_TAB_CLASS}:hover { color: ${JETBRAINS_UI.color.foreground}; }
.${COMPARE_VIEW_TAB_CLASS}:focus-visible { outline: 1px solid ${JETBRAINS_UI.color.focus}; outline-offset: -1px; }
`;

export const COMPARE_VIEW_TABS_STYLE: CSSProperties = {
    display: "flex",
    alignSelf: "stretch",
    flexShrink: 0,
    gap: 2,
};

/**
 * A tab's layout. Its colours and the underline of the selected tab, as on the commit details'
 * Files and Checks tabs, come from {@link COMPARE_BANNER_CSS} so hover can restyle them.
 */
export const COMPARE_VIEW_TAB_STYLE: CSSProperties = {
    padding: "0 8px",
    borderTop: "none",
    borderLeft: "none",
    borderRight: "none",
    background: "transparent",
    font: "inherit",
    cursor: "pointer",
    whiteSpace: "nowrap",
};

/** Creates a header row offset that keeps text columns aligned after the graph lanes. */
export function headerRowStyle(graphWidth: number): CSSProperties {
    return {
        display: "flex",
        alignItems: "center",
        height: 22,
        fontSize: "11px",
        fontWeight: 500,
        borderBottom: `1px solid ${JETBRAINS_UI.color.border}`,
        background: JETBRAINS_UI.color.toolbar,
        color: JETBRAINS_UI.color.muted,
        paddingLeft: graphWidth + ROW_SIDE_PADDING,
        paddingRight: ROW_SIDE_PADDING,
        flexShrink: 0,
    };
}

export const SCROLL_VIEWPORT_STYLE: CSSProperties = {
    flex: 1,
    overflow: "auto",
};

/** Sizes the virtualized commit-list content to the total number of fixed-height rows. */
export function contentContainerStyle(rowCount: number): CSSProperties {
    return {
        position: "relative",
        height: rowCount * ROW_HEIGHT,
    };
}

export const CANVAS_STYLE: CSSProperties = {
    position: "absolute",
    left: 0,
    top: 0,
    pointerEvents: "none",
    zIndex: Z_INDEX.raised,
};

export const LOADING_MORE_STYLE: CSSProperties = {
    padding: "8px",
    textAlign: "center",
    fontSize: "11px",
    opacity: 0.5,
};
