// The Git log's User, Date and Paths filters, JetBrains style: one button each in the filter bar
// that opens its menu, reads "User: me" while set, and has its own button to clear it.

import React, { useCallback, useRef, useState } from "react";
import {
    VscCalendar,
    VscCheck,
    VscChevronDown,
    VscClose,
    VscFolder,
    VscPerson,
} from "react-icons/vsc";
import {
    LOG_DATE_PRESETS,
    type CommitLogFilters,
    type LogAuthor,
    type LogDateFilter,
} from "../../protocol/logFilters";
import { ContextMenu, type MenuItem } from "../shared/components/ContextMenu";
import { t } from "../shared/i18n";
import {
    authorFilterValue,
    dateFilterValue,
    datePresetLabel,
    isFilteredAuthor,
    namesAuthor,
    userFilterValues,
} from "./logFilterModel";
import { DateFilterForm, UserFilterForm } from "./LogFilterPopover";
import { useLogAuthors, type LogAuthorsState } from "./useLogAuthors";
import {
    LOG_FILTER_BUTTON_STYLE,
    LOG_FILTER_CHIP_CLASS,
    LOG_FILTER_CLEAR_STYLE,
    LOG_FILTER_CSS,
    logFilterGroupStyle,
    LOG_FILTER_LABEL_STYLE,
    logFilterChipStyle,
} from "./styles";

type FilterKind = "user" | "date" | "paths";

/** What is open under a filter button: its menu, or the form its "Select…" opened. */
type OpenSurface =
    | { kind: FilterKind; surface: "menu"; x: number; y: number; byKeyboard: boolean }
    | { kind: "user" | "date"; surface: "form"; anchor: HTMLElement };

interface Props {
    filters: CommitLogFilters;
    /** Shows each button as its icon alone, for a narrow list. */
    compact?: boolean;
    onChange: (filters: CommitLogFilters) => void;
    /** Opens the host's picker; the picked files or folders are added to the Paths filter. */
    onPickPaths: () => void;
    /** Greys the buttons out while a filter change could not yet be sent. */
    disabled?: boolean;
}

const CHECK = <VscCheck size={14} aria-hidden="true" />;
const SELECT_ACTION = "select";

const FILTER_KEYS: Record<FilterKind, { label: string; active: string; clear: string }> = {
    user: {
        label: "commit.filter.user",
        active: "commit.filter.user.active",
        clear: "commit.filter.user.clear",
    },
    date: {
        label: "commit.filter.date",
        active: "commit.filter.date.active",
        clear: "commit.filter.date.clear",
    },
    paths: {
        label: "commit.filter.paths",
        active: "commit.filter.paths.active",
        clear: "commit.filter.paths.clear",
    },
};

const FILTER_ICONS: Record<FilterKind, React.ReactElement> = {
    user: <VscPerson size={14} aria-hidden="true" style={{ flexShrink: 0 }} />,
    date: <VscCalendar size={14} aria-hidden="true" style={{ flexShrink: 0 }} />,
    paths: <VscFolder size={14} aria-hidden="true" style={{ flexShrink: 0 }} />,
};

/** One filter's button, its value while set, and the button that clears it. */
function LogFilterChip({
    kind,
    value,
    compact,
    expanded,
    disabled,
    onPress,
    onOpen,
    onClear,
}: {
    kind: FilterKind;
    value: string | null;
    compact: boolean;
    expanded: boolean;
    disabled: boolean;
    onPress: (kind: FilterKind) => void;
    onOpen: (kind: FilterKind, button: HTMLButtonElement, byKeyboard: boolean) => void;
    onClear: (kind: FilterKind) => void;
}): React.ReactElement {
    const active = value !== null;
    const keys = FILTER_KEYS[kind];
    const text = active ? t(keys.active, { value }) : t(keys.label);
    return (
        <span
            className={LOG_FILTER_CHIP_CLASS}
            data-testid={`commit-filter-${kind}`}
            data-active={active ? "true" : "false"}
            style={logFilterChipStyle(active)}
        >
            <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={expanded}
                aria-label={text}
                title={text}
                disabled={disabled}
                onMouseDown={() => onPress(kind)}
                onClick={(event) => onOpen(kind, event.currentTarget, event.detail === 0)}
                style={LOG_FILTER_BUTTON_STYLE}
            >
                {FILTER_ICONS[kind]}
                {compact ? null : (
                    <>
                        <span style={LOG_FILTER_LABEL_STYLE}>{text}</span>
                        <VscChevronDown
                            size={12}
                            aria-hidden="true"
                            data-chevron=""
                            style={{ flexShrink: 0 }}
                        />
                    </>
                )}
            </button>
            {active ? (
                <button
                    type="button"
                    aria-label={t(keys.clear)}
                    title={t(keys.clear)}
                    disabled={disabled}
                    onClick={() => onClear(kind)}
                    style={LOG_FILTER_CLEAR_STYLE}
                >
                    <VscClose size={12} aria-hidden="true" />
                </button>
            ) : null}
        </span>
    );
}

function authorItems(state: LogAuthorsState, filters: CommitLogFilters): MenuItem[] {
    const listed = state.status === "loaded" ? state.authors : [];
    // Names typed by hand that the recent authors do not cover stay in view, ticked. Each keeps
    // its index in the filter, which is what choosing it reads back.
    const items: MenuItem[] = filters.authors.flatMap((value, index) =>
        listed.some((author) => namesAuthor(value, author))
            ? []
            : [{ label: value, action: `typed:${index}`, icon: CHECK }],
    );
    items.push(
        ...listed.map((author: LogAuthor, index) => ({
            label: authorFilterValue(author),
            action: `author:${index}`,
            ...(author.name && author.email ? { hint: author.email } : {}),
            ...(isFilteredAuthor(filters, author) ? { icon: CHECK } : {}),
        })),
    );
    if (state.status === "loading" || state.status === "idle") {
        items.push({ label: t("common.loading"), action: "loading", disabled: true });
    } else if (state.status === "failed") {
        items.push({ label: t("commit.filter.user.failed"), action: "failed", disabled: true });
    }
    return items;
}

function userMenuItems(state: LogAuthorsState, filters: CommitLogFilters): MenuItem[] {
    const me = state.status === "loaded" ? state.me : undefined;
    return [
        {
            label: t("commit.filter.user.me"),
            action: "me",
            // Unknown until the list arrives; unavailable without a configured Git user.
            disabled: me === null,
            ...(me ? { hint: me.name || me.email } : {}),
            ...(filters.me ? { icon: CHECK } : {}),
        },
        { label: "", action: "separator-me", separator: true },
        ...authorItems(state, filters),
        { label: "", action: "separator-select", separator: true },
        { label: t("commit.filter.select"), action: SELECT_ACTION },
    ];
}

function dateMenuItems(date: LogDateFilter | null): MenuItem[] {
    return [
        ...LOG_DATE_PRESETS.map((preset) => ({
            label: datePresetLabel(preset),
            action: preset,
            ...(date?.kind === "preset" && date.preset === preset ? { icon: CHECK } : {}),
        })),
        { label: "", action: "separator", separator: true },
        {
            label: t("commit.filter.select"),
            action: SELECT_ACTION,
            ...(date?.kind === "range" ? { icon: CHECK } : {}),
        },
    ];
}

function pathMenuItems(paths: readonly string[]): MenuItem[] {
    return [
        ...paths.map((path, index) => ({ label: path, action: `path:${index}`, icon: CHECK })),
        ...(paths.length > 0 ? [{ label: "", action: "separator", separator: true }] : []),
        { label: t("commit.filter.paths.select"), action: SELECT_ACTION },
    ];
}

const FILTER_KINDS: readonly FilterKind[] = ["user", "date", "paths"];

/** What a filter's button shows after its name, or `null` while the filter is unset. */
function chipValue(kind: FilterKind, filters: CommitLogFilters): string | null {
    if (kind === "user") {
        const users = userFilterValues(filters);
        return users.length > 0 ? users.join(", ") : null;
    }
    if (kind === "date") return filters.date ? dateFilterValue(filters.date) : null;
    return filters.paths.length > 0 ? filters.paths.join(", ") : null;
}

/** The filters with one of them cleared. */
function withoutFilter(kind: FilterKind, filters: CommitLogFilters): CommitLogFilters {
    if (kind === "user") return { ...filters, authors: [], me: false };
    if (kind === "date") return { ...filters, date: null };
    return { ...filters, paths: [] };
}

function menuItemsFor(
    kind: FilterKind,
    authors: LogAuthorsState,
    filters: CommitLogFilters,
): MenuItem[] {
    if (kind === "user") return userMenuItems(authors, filters);
    if (kind === "date") return dateMenuItems(filters.date);
    return pathMenuItems(filters.paths);
}

/** The user an author row of the User menu stands for: a listed author or a typed name. */
function chosenUser(
    action: string,
    authors: LogAuthorsState,
    filters: CommitLogFilters,
): string | undefined {
    const [kind, index] = action.split(":");
    if (kind === "typed") return filters.authors[Number(index)];
    if (kind !== "author" || authors.status !== "loaded") return undefined;
    const author = authors.authors[Number(index)];
    return author ? authorFilterValue(author) : undefined;
}

/** The form a "Select…" opened, if any. */
function OpenFilterForm({
    open,
    filters,
    onChange,
    onClose,
}: {
    open: OpenSurface | null;
    filters: CommitLogFilters;
    onChange: (filters: CommitLogFilters) => void;
    onClose: () => void;
}): React.ReactElement | null {
    if (open?.surface !== "form") return null;
    if (open.kind === "user") {
        return (
            <UserFilterForm
                anchor={open.anchor}
                filters={filters}
                onApply={(users) => onChange({ ...filters, ...users })}
                onClose={onClose}
            />
        );
    }
    return (
        <DateFilterForm
            anchor={open.anchor}
            date={filters.date}
            onApply={(date) => onChange({ ...filters, date })}
            onClose={onClose}
        />
    );
}

/**
 * Renders the three filter buttons and whatever one of them has open. Choosing from a menu
 * replaces that filter, as in JetBrains IDEs; "Select…" takes several users or a range of days.
 * The User menu asks the host for the recent authors each time it opens, never before.
 */
export function LogFilterBar({
    filters,
    compact = false,
    onChange,
    onPickPaths,
    disabled = false,
}: Props): React.ReactElement {
    const [open, setOpen] = useState<OpenSurface | null>(null);
    const authors = useLogAuthors();
    const requestAuthors = authors.request;
    // A press on the button of the open menu: the menu closes itself on that mousedown, and the
    // click that follows must not open it again.
    const closingFrom = useRef<FilterKind | null>(null);
    const buttons = useRef<Partial<Record<FilterKind, HTMLButtonElement>>>({});
    const menu = open?.surface === "menu" ? open : null;
    const openMenuKind = menu?.kind ?? null;

    const notePress = useCallback(
        (kind: FilterKind) => {
            closingFrom.current = openMenuKind === kind ? kind : null;
        },
        [openMenuKind],
    );

    const openMenu = useCallback(
        (kind: FilterKind, button: HTMLButtonElement, byKeyboard: boolean) => {
            const closing = closingFrom.current === kind && !byKeyboard;
            closingFrom.current = null;
            if (closing) return;
            buttons.current[kind] = button;
            const rect = button.getBoundingClientRect();
            setOpen({ kind, surface: "menu", x: rect.left, y: rect.bottom + 2, byKeyboard });
            if (kind === "user") requestAuthors();
        },
        [requestAuthors],
    );

    const clear = useCallback(
        (kind: FilterKind) => {
            setOpen(null);
            onChange(withoutFilter(kind, filters));
        },
        [filters, onChange],
    );

    // Choosing "Select…" replaces the menu with its form before the menu reports that it closed.
    const closeMenu = useCallback(() => {
        setOpen((current) => (current?.surface === "menu" ? null : current));
    }, []);
    const closeForm = useCallback(() => setOpen(null), []);

    const openForm = useCallback((kind: "user" | "date") => {
        const anchor = buttons.current[kind];
        if (anchor) setOpen({ kind, surface: "form", anchor });
    }, []);

    const selectFromMenu = useCallback(
        (action: string) => {
            if (!openMenuKind) return;
            if (action === SELECT_ACTION) {
                if (openMenuKind === "paths") onPickPaths();
                else openForm(openMenuKind);
                return;
            }
            if (openMenuKind === "user") {
                if (action === "me") return onChange({ ...filters, authors: [], me: true });
                const user = chosenUser(action, authors.state, filters);
                if (user) onChange({ ...filters, authors: [user], me: false });
                return;
            }
            if (openMenuKind === "date") {
                const preset = LOG_DATE_PRESETS.find((candidate) => candidate === action);
                if (preset) onChange({ ...filters, date: { kind: "preset", preset } });
                return;
            }
            // A ticked path is in the filter; choosing it takes it out.
            const index = Number(action.replace(/^path:/, ""));
            onChange({ ...filters, paths: filters.paths.filter((_, at) => at !== index) });
        },
        [authors.state, filters, onChange, onPickPaths, openForm, openMenuKind],
    );

    return (
        <div
            role="group"
            aria-label={t("commit.filter.group")}
            style={logFilterGroupStyle(
                FILTER_KINDS.map((kind) => chipValue(kind, filters) !== null),
            )}
        >
            <style>{LOG_FILTER_CSS}</style>
            {FILTER_KINDS.map((kind) => (
                <LogFilterChip
                    key={kind}
                    kind={kind}
                    value={chipValue(kind, filters)}
                    compact={compact}
                    expanded={openMenuKind === kind}
                    disabled={disabled}
                    onPress={notePress}
                    onOpen={openMenu}
                    onClear={clear}
                />
            ))}
            {menu ? (
                <ContextMenu
                    x={menu.x}
                    y={menu.y}
                    items={menuItemsFor(menu.kind, authors.state, filters)}
                    focusFirstItem={menu.byKeyboard}
                    minWidth={menu.kind === "user" ? 240 : 200}
                    onSelect={selectFromMenu}
                    onClose={closeMenu}
                />
            ) : null}
            <OpenFilterForm open={open} filters={filters} onChange={onChange} onClose={closeForm} />
        </div>
    );
}
