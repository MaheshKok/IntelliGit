import React, {
    useRef,
    useEffect,
    useLayoutEffect,
    useState,
    useCallback,
    useInsertionEffect,
} from "react";
import { createPortal } from "react-dom";
import { SYSTEM_FONT_STACK } from "../../../../utils/constants";
import { isMacWebview } from "../platform";
import { JETBRAINS_UI, SHADOW, Z_INDEX } from "../tokens";

const ITEM_HEIGHT = 28;
const ITEM_FONT_SIZE = 13;
const CONTEXT_MENU_STYLE_ID = "intelligit-ctx-styles";
const CONTEXT_MENU_STYLE_RULES = `
    .intelligit-context-item[data-disabled="false"]:hover,
    .intelligit-context-item[data-disabled="false"]:focus-visible,
    .intelligit-context-item[data-submenu-open="true"] {
        background: var(--vscode-menu-selectionBackground, ${JETBRAINS_UI.color.menuSelection});
        /* HC Light and HC Black omit --vscode-menu-selectionForeground; the
           light fallback reverses selection polarity and lowers contrast. */
        color: var(--vscode-menu-selectionForeground, var(--vscode-foreground, #DFE1E5));
    }
    .intelligit-context-item[data-disabled="false"]:focus-visible {
        outline: 1px solid ${JETBRAINS_UI.color.focus};
        box-shadow: 0 0 0 1px ${JETBRAINS_UI.color.focus};
        outline-offset: -1px;
    }
`;
const CONTEXT_MENU_BASE_STYLE: React.CSSProperties = {
    position: "fixed",
    // Portal context menus must float above all VS Code webview panes/popovers.
    // react-doctor-disable-next-line react-doctor/no-z-index-9999
    zIndex: Z_INDEX.menu,
    background: JETBRAINS_UI.color.panel,
    border: `1px solid var(--vscode-menu-border, ${JETBRAINS_UI.color.menuBorder})`,
    // 5px, not 8. A menu is a floating control surface, not a card; at 8px it
    // was the softest corner in a product whose every other edge is 4-5px, and
    // it read as a web dropdown pasted into an IDE.
    borderRadius: JETBRAINS_UI.size.floatingRadius,
    padding: "4px 0",
    // A webview cannot draw past its own edges, so a menu taller than a short panel scrolls
    // instead of hiding its last rows. Nested levels are fixed-positioned and are not clipped.
    maxHeight: "calc(100vh - 8px)",
    overflowY: "auto",
    boxSizing: "border-box",
    fontFamily: SYSTEM_FONT_STACK,
    boxShadow: SHADOW.menu,
};
const SEPARATOR_STYLE: React.CSSProperties = {
    height: 1,
    margin: "4px 8px",
    background: `var(--vscode-menu-separatorBackground, ${JETBRAINS_UI.color.menuSeparator})`,
    border: 0,
};
const CONTEXT_MENU_ITEM_BASE_STYLE: React.CSSProperties = {
    display: "flex",
    alignItems: "center",
    minHeight: ITEM_HEIGHT,
    margin: 0,
    borderRadius: 0,
    fontSize: ITEM_FONT_SIZE,
    lineHeight: `${ITEM_HEIGHT}px`,
    whiteSpace: "nowrap",
};
const ICON_SLOT_STYLE: React.CSSProperties = {
    width: 16,
    height: 16,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
};
const TRAILING_BASE_STYLE: React.CSSProperties = {
    minWidth: 58,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "flex-end",
    flexShrink: 0,
    overflow: "visible",
    fontSize: 12,
    paddingLeft: 16,
};

function contextMenuStyle(
    pos: { left: number; top: number },
    minWidth: number,
): React.CSSProperties {
    return { ...CONTEXT_MENU_BASE_STYLE, left: pos.left, top: pos.top, minWidth };
}

function contextMenuItemStyle(
    hasAnyIcon: boolean,
    hasAnyTrailing: boolean,
    disabled: boolean | undefined,
): React.CSSProperties {
    return {
        ...CONTEXT_MENU_ITEM_BASE_STYLE,
        gap: hasAnyIcon ? 8 : 0,
        padding: `0 ${hasAnyTrailing ? 12 : 8}px 0 ${hasAnyIcon ? 12 : 8}px`,
        cursor: disabled ? "default" : "pointer",
        color: disabled
            ? "var(--vscode-disabledForeground, rgba(187,191,196,1))"
            : `var(--vscode-menu-foreground, ${JETBRAINS_UI.color.menuForeground})`,
    };
}

function iconSlotStyle(hasIcon: boolean): React.CSSProperties {
    return { ...ICON_SLOT_STYLE, opacity: hasIcon ? 0.95 : 0 };
}

function trailingStyle(disabled: boolean | undefined): React.CSSProperties {
    return {
        ...TRAILING_BASE_STYLE,
        color: disabled
            ? `var(--vscode-disabledForeground, ${JETBRAINS_UI.color.menuHint})`
            : `var(--vscode-descriptionForeground, ${JETBRAINS_UI.color.menuHint})`,
    };
}

/**
 * Key binding that selects a menu item while that item's menu level is the active one.
 *
 * `keys` holds `KeyboardEvent.key` values compared case-insensitively. `primary` means Command on
 * macOS and Control elsewhere; modifiers that are not requested must be up, so a binding never
 * fires for a chord it does not name.
 */
export interface MenuShortcut {
    readonly keys: readonly string[];
    readonly primary?: boolean;
    readonly shift?: boolean;
}

/**
 * Menu item contract consumed by shared JetBrains-style context menus.
 *
 * `action` is the stable command identifier returned through `onSelect`, while
 * `label`, `icon` and `hint` are display-only metadata. An item with `children`
 * opens a nested menu instead of being selected; its own `action` only keys the row.
 * `shortcut` lets the open menu select the item from the keyboard, and `hint` is the
 * text that names that key. Separator rows ignore action handling and are rendered as
 * visual dividers.
 */
export interface MenuItem {
    label: string;
    action: string;
    separator?: boolean;
    icon?: React.ReactNode;
    disabled?: boolean;
    hint?: string;
    children?: MenuItem[];
    shortcut?: MenuShortcut;
}

interface Props {
    x: number;
    y: number;
    items: MenuItem[];
    minWidth?: number;
    /** Moves focus to the first enabled item, and back to the opener on close (keyboard opening). */
    focusFirstItem?: boolean;
    onSelect: (action: string) => void;
    onClose: () => void;
}

/** Hover delay before a pointer opens or switches a nested menu, so sweeping past rows does not flicker. */
const SUBMENU_HOVER_DELAY_MS = 120;
const VIEWPORT_PAD = 4;
/** The nested menu overlaps its parent by this much, like native and JetBrains menus. */
const SUBMENU_OVERLAP = 2;

/** Whether a keyboard event is exactly the chord a menu shortcut names. */
export function matchesMenuShortcut(
    event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
    shortcut: MenuShortcut,
    isMac: boolean,
): boolean {
    const key = event.key.toLowerCase();
    if (!shortcut.keys.some((candidate) => candidate.toLowerCase() === key)) return false;
    const primaryDown = isMac ? event.metaKey : event.ctrlKey;
    const otherModifierDown = isMac ? event.ctrlKey : event.metaKey;
    return (
        primaryDown === Boolean(shortcut.primary) &&
        event.shiftKey === Boolean(shortcut.shift) &&
        !event.altKey &&
        !otherModifierDown
    );
}

/** Index of the enabled, selectable row whose shortcut is exactly this key chord, or -1. */
function findShortcutIndex(
    items: readonly MenuItem[],
    event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
): number {
    return items.findIndex(
        (item) =>
            !item.separator &&
            !item.disabled &&
            !item.children &&
            item.shortcut !== undefined &&
            matchesMenuShortcut(event, item.shortcut, isMacWebview),
    );
}

/** The enabled item rows of exactly one menu level, in display order. */
function enabledRows(level: HTMLElement): HTMLElement[] {
    return Array.from(level.children).filter(
        (child): child is HTMLElement =>
            child instanceof HTMLElement &&
            child.dataset.menuIndex !== undefined &&
            child.dataset.disabled === "false",
    );
}

/** Moves focus within one menu level and wraps at either end. */
function focusRelative(level: HTMLElement, current: Element | null, step: 1 | -1): void {
    const rows = enabledRows(level);
    if (rows.length === 0) return;
    const index = rows.findIndex((row) => row === current);
    const next = index < 0 ? (step > 0 ? 0 : rows.length - 1) : index + step;
    rows[(next + rows.length) % rows.length]?.focus();
}

/** Positions a nested menu beside its parent row, flipping left when the right side lacks room. */
function placeSubmenu(
    menu: DOMRect,
    parentLevel: DOMRect,
    parentRow: DOMRect,
): {
    left: number;
    top: number;
} {
    let left = parentLevel.right - SUBMENU_OVERLAP;
    if (left + menu.width > window.innerWidth - VIEWPORT_PAD) {
        left = Math.max(VIEWPORT_PAD, parentLevel.left - menu.width + SUBMENU_OVERLAP);
    }
    // Align the first item with the parent row: the level's top padding sits above it.
    let top = parentRow.top - VIEWPORT_PAD;
    if (top + menu.height > window.innerHeight - VIEWPORT_PAD) {
        top = Math.max(VIEWPORT_PAD, window.innerHeight - menu.height - VIEWPORT_PAD);
    }
    return { left, top };
}

/** Clamps the root menu so it never renders off-screen. */
function placeRoot(menu: DOMRect, x: number, y: number): { left: number; top: number } {
    let left = x;
    let top = y;
    if (top + menu.height > window.innerHeight - VIEWPORT_PAD) {
        top = Math.max(VIEWPORT_PAD, window.innerHeight - menu.height - VIEWPORT_PAD);
    }
    if (left + menu.width > window.innerWidth - VIEWPORT_PAD) {
        left = Math.max(VIEWPORT_PAD, window.innerWidth - menu.width - VIEWPORT_PAD);
    }
    return { left, top };
}

/** The nested menu a level shows, with the row it hangs from. */
interface OpenSubmenu {
    index: number;
    row: HTMLElement;
    /** Set when the keyboard opened it, so focus moves into the nested menu. */
    focusFirstItem: boolean;
}

interface MenuLevelProps {
    items: MenuItem[];
    minWidth: number;
    /** Root placement; nested levels are placed beside `parentRow` instead. */
    anchor: { x: number; y: number } | { parentRow: HTMLElement };
    focusFirstItem: boolean;
    levelRef?: React.MutableRefObject<HTMLDivElement | null>;
    onSelect: (action: string) => void;
    onClose: () => void;
    /** Closes this nested level and returns focus to its parent row; absent at the root. */
    onCloseLevel?: () => void;
    /** Tells the parent level the pointer arrived, cancelling a pending close on the way here. */
    onPointerEnterLevel?: () => void;
    /**
     * Reports the rows of the innermost open nested level below this one, or `null` when this
     * level is the innermost, so shortcuts typed outside the menu act on the level in view.
     */
    onInnermostChange?: (items: MenuItem[] | null) => void;
}

/**
 * One level of a context menu: its rows, keyboard navigation, shortcuts, and at most one open
 * nested level. A nested level renders inside its parent's element, so outside-click detection
 * on the root covers every level, and stops the keys it handles so the parent never sees them.
 */
function MenuLevel({
    items,
    minWidth,
    anchor,
    focusFirstItem,
    levelRef,
    onSelect,
    onClose,
    onCloseLevel,
    onPointerEnterLevel,
    onInnermostChange,
}: MenuLevelProps): React.ReactElement {
    const ref = useRef<HTMLDivElement | null>(null);
    const [pos, setPos] = useState(() =>
        "x" in anchor ? { left: anchor.x, top: anchor.y } : { left: -9999, top: -9999 },
    );
    const [open, setOpen] = useState<OpenSubmenu | null>(null);
    const openIndex = open?.index ?? null;
    const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    /** Rows of the innermost nested menu open below this level; `null` while none is open. */
    const innermostBelow = useRef<MenuItem[] | null>(null);
    /** The row the open nested menu hangs from, read by the hover timer. */
    const openRow = useRef<HTMLElement | null>(null);
    useLayoutEffect(() => {
        openRow.current = open?.row ?? null;
    }, [open]);
    const hasAnyIcon = items.some((item) => !item.separator && !!item.icon);
    const hasAnyTrailing = items.some(
        (item) => !item.separator && (!!item.hint || !!item.children),
    );

    const setRefs = useCallback(
        (node: HTMLDivElement | null) => {
            ref.current = node;
            if (levelRef) levelRef.current = node;
        },
        [levelRef],
    );

    const anchorX = "x" in anchor ? anchor.x : undefined;
    const anchorY = "x" in anchor ? anchor.y : undefined;
    const parentRow = "parentRow" in anchor ? anchor.parentRow : undefined;
    useLayoutEffect(() => {
        const menu = ref.current;
        if (!menu) return;
        const rect = menu.getBoundingClientRect();
        if (parentRow) {
            const parentLevel = parentRow.parentElement;
            if (!parentLevel) return;
            setPos(
                placeSubmenu(
                    rect,
                    parentLevel.getBoundingClientRect(),
                    parentRow.getBoundingClientRect(),
                ),
            );
            return;
        }
        if (anchorX === undefined || anchorY === undefined) return;
        setPos(placeRoot(rect, anchorX, anchorY));
    }, [anchorX, anchorY, parentRow, items.length]);

    useEffect(() => {
        if (!focusFirstItem || !ref.current) return;
        enabledRows(ref.current)[0]?.focus();
    }, [focusFirstItem]);

    useEffect(
        () => () => {
            if (hoverTimer.current) clearTimeout(hoverTimer.current);
        },
        [],
    );

    const clearHoverTimer = useCallback(() => {
        if (hoverTimer.current) {
            clearTimeout(hoverTimer.current);
            hoverTimer.current = null;
        }
    }, []);

    /**
     * Replaces the open nested menu. Focus inside the one that closes goes back to its row, as
     * Escape does, so the keys keep working.
     */
    const replaceOpen = useCallback((next: OpenSubmenu | null) => {
        const active = document.activeElement;
        if (
            active &&
            ref.current?.contains(active) &&
            active.closest("[data-menu-level]") !== ref.current
        ) {
            openRow.current?.focus({ preventScroll: true });
        }
        setOpen(next);
    }, []);

    const scheduleOpen = useCallback(
        (next: OpenSubmenu | null) => {
            clearHoverTimer();
            hoverTimer.current = setTimeout(() => {
                hoverTimer.current = null;
                replaceOpen(next);
            }, SUBMENU_HOVER_DELAY_MS);
        },
        [clearHoverTimer, replaceOpen],
    );

    const openNow = useCallback(
        (next: OpenSubmenu) => {
            clearHoverTimer();
            setOpen(next);
        },
        [clearHoverTimer],
    );

    const closeChild = useCallback(() => {
        const row = open?.row;
        setOpen(null);
        row?.focus();
    }, [open]);

    const activate = useCallback(
        (item: MenuItem, index: number, row: HTMLElement, fromKeyboard: boolean) => {
            if (item.disabled) return;
            if (item.children) {
                openNow({ index, row, focusFirstItem: fromKeyboard });
                return;
            }
            onSelect(item.action);
            onClose();
        },
        [onClose, onSelect, openNow],
    );

    const handleKeyDown = useCallback(
        (event: React.KeyboardEvent<HTMLDivElement>) => {
            const level = ref.current;
            const target = event.target as HTMLElement;
            // Keys pressed inside a nested level bubble here when that level leaves them alone.
            if (!level || target.closest("[data-menu-level]") !== level) return;
            const handled = (): void => {
                event.preventDefault();
                event.stopPropagation();
            };
            const row = target.closest<HTMLElement>("[data-menu-index]");
            const index = row ? Number(row.dataset.menuIndex) : -1;
            const item = index >= 0 ? items[index] : undefined;
            switch (event.key) {
                case "ArrowDown":
                    handled();
                    focusRelative(level, row, 1);
                    return;
                case "ArrowUp":
                    handled();
                    focusRelative(level, row, -1);
                    return;
                case "Home":
                    handled();
                    enabledRows(level)[0]?.focus();
                    return;
                case "End": {
                    handled();
                    const rows = enabledRows(level);
                    rows[rows.length - 1]?.focus();
                    return;
                }
                case "ArrowRight":
                    if (row && item?.children && !item.disabled) {
                        handled();
                        openNow({ index, row, focusFirstItem: true });
                    }
                    return;
                case "ArrowLeft":
                case "Escape":
                    // At the root, Escape falls through to the document handler that closes all.
                    if (onCloseLevel) {
                        handled();
                        onCloseLevel();
                    }
                    return;
                case "Enter":
                case " ":
                    if (row && item) {
                        handled();
                        activate(item, index, row, true);
                    }
                    return;
                default:
                    break;
            }
            // A nested menu the pointer opened while focus stayed here is the one on screen, so
            // its rows answer the shortcut.
            const shortcutRows = innermostBelow.current ?? items;
            const shortcutItem = event.repeat
                ? undefined
                : shortcutRows[findShortcutIndex(shortcutRows, event)];
            if (shortcutItem) {
                handled();
                onSelect(shortcutItem.action);
                onClose();
            }
        },
        [activate, items, onClose, onCloseLevel, onSelect, openNow],
    );

    const openItem = open ? items[open.index] : undefined;
    const openChildren = openItem?.children;
    useEffect(() => {
        innermostBelow.current = openChildren ?? null;
        onInnermostChange?.(openChildren ?? null);
    }, [onInnermostChange, openChildren]);
    const reportFromChild = useCallback(
        (innermost: MenuItem[] | null) => {
            innermostBelow.current = innermost ?? openChildren ?? null;
            onInnermostChange?.(innermostBelow.current);
        },
        [onInnermostChange, openChildren],
    );

    return (
        <div
            ref={setRefs}
            role="menu"
            data-menu-level=""
            style={contextMenuStyle(pos, minWidth)}
            onKeyDown={handleKeyDown}
            onMouseEnter={onPointerEnterLevel}
            // The open nested menu hangs from a row that scrolling just moved.
            onScroll={open ? () => replaceOpen(null) : undefined}
        >
            {items.map((item, i) => {
                if (item.separator) {
                    return <hr key={`sep-${i}`} style={SEPARATOR_STYLE} />;
                }
                const isOpen = openIndex === i;
                return (
                    <div
                        key={item.action}
                        className="intelligit-context-item"
                        role="menuitem"
                        data-menu-index={i}
                        data-disabled={item.disabled ? "true" : "false"}
                        data-submenu-open={isOpen ? "true" : undefined}
                        aria-disabled={item.disabled}
                        aria-haspopup={item.children ? "menu" : undefined}
                        aria-expanded={item.children ? isOpen : undefined}
                        tabIndex={item.disabled ? -1 : 0}
                        onClick={
                            item.disabled
                                ? undefined
                                : (event) => activate(item, i, event.currentTarget, false)
                        }
                        onMouseEnter={(event) => {
                            // Any other row, disabled or not, takes the pointer off the open one.
                            if (item.children && !item.disabled) {
                                if (openIndex === i) clearHoverTimer();
                                else
                                    scheduleOpen({
                                        index: i,
                                        row: event.currentTarget,
                                        focusFirstItem: false,
                                    });
                            } else if (openIndex === null) {
                                // The pointer left a submenu row before its menu opened.
                                clearHoverTimer();
                            } else {
                                scheduleOpen(null);
                            }
                        }}
                        style={contextMenuItemStyle(hasAnyIcon, hasAnyTrailing, item.disabled)}
                    >
                        {hasAnyIcon && (
                            <span style={iconSlotStyle(Boolean(item.icon))}>{item.icon}</span>
                        )}
                        <span style={{ flex: 1, flexShrink: 1 }}>{item.label}</span>
                        {hasAnyTrailing && (
                            <span style={trailingStyle(item.disabled)}>
                                {item.children ? (
                                    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden>
                                        <path fill="currentColor" d="M6 4l4 4-4 4z" />
                                    </svg>
                                ) : (
                                    (item.hint ?? "")
                                )}
                            </span>
                        )}
                    </div>
                );
            })}
            {open && openItem?.children && (
                <MenuLevel
                    key={openItem.action}
                    items={openItem.children}
                    minWidth={minWidth}
                    anchor={{ parentRow: open.row }}
                    focusFirstItem={open.focusFirstItem}
                    onSelect={onSelect}
                    onClose={onClose}
                    onCloseLevel={closeChild}
                    onPointerEnterLevel={clearHoverTimer}
                    onInnermostChange={reportFromChild}
                />
            )}
        </div>
    );
}

/**
 * Renders a JetBrains-style floating context menu as a React portal.
 *
 * The menu is positioned at the caller-supplied coordinates and clamped to the
 * viewport so it never renders off-screen. Click-outside, Escape, and window
 * blur all dismiss the menu without propagating to parent handlers. Items with
 * `children` open a nested menu on hover, click, Enter, Space or ArrowRight;
 * ArrowLeft and Escape close only that nested menu. Arrow keys, Home and End move
 * between rows, and an item's `shortcut` selects it while its level is active, or
 * from anywhere while focus is outside the menu.
 *
 * @remarks A `<style>` element with hover/focus-visible rules is injected once
 * per document via `useInsertionEffect` to avoid per-menu style duplication.
 * Item keyboard activation supports Enter and Space.
 */
export function ContextMenu({
    x,
    y,
    items,
    minWidth = 180,
    focusFirstItem = false,
    onSelect,
    onClose,
}: Props): React.ReactElement {
    const ref = useRef<HTMLDivElement | null>(null);

    useInsertionEffect(() => {
        if (typeof document === "undefined") return;
        if (document.getElementById(CONTEXT_MENU_STYLE_ID)) return;
        const style = document.createElement("style");
        style.id = CONTEXT_MENU_STYLE_ID;
        style.textContent = CONTEXT_MENU_STYLE_RULES;
        document.head.appendChild(style);
    }, []);

    // A keyboard-opened menu hands focus back to its opener; a layout cleanup runs before the
    // next screen's autofocus, so it never takes focus from a field the action just opened.
    useLayoutEffect(() => {
        if (!focusFirstItem) return undefined;
        const opener = document.activeElement;
        const menu = ref.current;
        return () => {
            const active = document.activeElement;
            const focusLeftWithMenu =
                active === null || active === document.body || (menu?.contains(active) ?? false);
            if (focusLeftWithMenu && opener instanceof HTMLElement && opener.isConnected) {
                opener.focus();
            }
        };
    }, [focusFirstItem]);

    // The document listeners read the newest rows and callback without re-subscribing whenever
    // a caller rebuilds its item array.
    const latest = useRef({ items, onSelect });
    /** Rows of the innermost open nested level; `null` while only the root is open. */
    const innermost = useRef<MenuItem[] | null>(null);
    const setInnermost = useCallback((items: MenuItem[] | null) => {
        innermost.current = items;
    }, []);
    useLayoutEffect(() => {
        latest.current = { items, onSelect };
    });

    useEffect(() => {
        const handleClick = (e: MouseEvent) => {
            if (ref.current && !ref.current.contains(e.target as Node)) {
                onClose();
            }
        };
        const handleKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                onClose();
                return;
            }
            // Keys pressed inside the menu are handled by their level; this covers a menu
            // opened with the mouse, whose focus is still on the row that opened it. Typing in
            // a field keeps its own keys, and a held key never repeats an action.
            if (e.repeat || ref.current?.contains(document.activeElement)) return;
            const target = e.target instanceof HTMLElement ? e.target : null;
            if (target?.isContentEditable || target?.closest("input, textarea, select")) return;
            const rows = innermost.current ?? latest.current.items;
            const match = rows[findShortcutIndex(rows, e)];
            if (!match) return;
            e.preventDefault();
            e.stopPropagation();
            latest.current.onSelect(match.action);
            onClose();
        };
        const handleBlur = () => onClose();
        document.addEventListener("mousedown", handleClick);
        document.addEventListener("keydown", handleKey);
        window.addEventListener("blur", handleBlur);
        return () => {
            document.removeEventListener("mousedown", handleClick);
            document.removeEventListener("keydown", handleKey);
            window.removeEventListener("blur", handleBlur);
        };
    }, [onClose]);

    return createPortal(
        <MenuLevel
            levelRef={ref}
            items={items}
            minWidth={minWidth}
            anchor={{ x, y }}
            focusFirstItem={focusFirstItem}
            onSelect={onSelect}
            onClose={onClose}
            onInnermostChange={setInnermost}
        />,
        document.body,
    );
}
