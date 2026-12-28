// The small forms behind the User and Date filters' "Select…": names or emails typed by hand, and
// a chosen range of days. Each floats under its filter's button, like JetBrains' filter popups.

import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CommitLogFilters, LogDateFilter } from "../../protocol/logFilters";
import { t } from "../shared/i18n";
import {
    formatLocalDay,
    formatUserFilterInput,
    localDayEnd,
    localDayStart,
    parseUserFilterInput,
} from "./logFilterModel";
import {
    LOG_FILTER_ACTIONS_STYLE,
    LOG_FILTER_ERROR_STYLE,
    LOG_FILTER_FIELD_STYLE,
    LOG_FILTER_HINT_STYLE,
    LOG_FILTER_INPUT_STYLE,
    LOG_FILTER_POPOVER_CSS,
    LOG_FILTER_POPOVER_STYLE,
    LOG_FILTER_POPOVER_TITLE_STYLE,
    LOG_FILTER_PRIMARY_STYLE,
    LOG_FILTER_SECONDARY_STYLE,
} from "./styles";

const EDGE = 8;

interface PopoverProps {
    /** The filter button the form belongs to; the form opens under it and focus returns to it. */
    anchor: HTMLElement;
    title: string;
    testId: string;
    onClose: () => void;
    children: React.ReactNode;
}

/**
 * Under the button when the form fits there; otherwise moved up just far enough, never above the
 * panel's top margin. A form taller than the panel scrolls inside it.
 */
function popoverPosition(
    anchor: HTMLElement,
    panel: HTMLElement | null,
): { left: number; top: number; maxHeight: number } {
    const rect = anchor.getBoundingClientRect();
    const width = panel?.getBoundingClientRect().width ?? 0;
    // scrollHeight is the whole form, however much of it a maxHeight cuts off; plus its border.
    const height = panel ? panel.scrollHeight + panel.offsetHeight - panel.clientHeight : 0;
    const top = Math.max(EDGE, Math.min(rect.bottom + 4, window.innerHeight - EDGE - height));
    return {
        left: Math.max(EDGE, Math.min(rect.left, window.innerWidth - width - EDGE)),
        top,
        maxHeight: window.innerHeight - top - EDGE,
    };
}

/**
 * A form floating under its filter button. Escape or a click elsewhere closes it, its first field
 * takes focus, and focus goes back to the button when it closes.
 */
function LogFilterPopover({
    anchor,
    title,
    testId,
    onClose,
    children,
}: PopoverProps): React.ReactElement {
    const ref = useRef<HTMLDialogElement | null>(null);
    const titleId = useId();
    const [position, setPosition] = useState(() => popoverPosition(anchor, null));

    useLayoutEffect(() => {
        const panel = ref.current;
        if (!panel) return;
        const place = (): void => setPosition(popoverPosition(anchor, panel));
        place();
        window.addEventListener("resize", place);
        panel.querySelector<HTMLInputElement>("input")?.focus();
        return () => {
            window.removeEventListener("resize", place);
            if (anchor.isConnected) anchor.focus();
        };
    }, [anchor]);

    useEffect(() => {
        const onMouseDown = (event: MouseEvent): void => {
            if (ref.current && !ref.current.contains(event.target as Node)) onClose();
        };
        document.addEventListener("mousedown", onMouseDown);
        return () => document.removeEventListener("mousedown", onMouseDown);
    }, [onClose]);

    const onKeyDown = (event: React.KeyboardEvent): void => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
    };

    return createPortal(
        // Open without `showModal()`: the form floats beside the list like a menu, and the rest
        // of the view stays usable.
        <dialog
            ref={ref}
            open
            aria-labelledby={titleId}
            data-testid={testId}
            className="commit-log-filter-popover"
            style={{ ...LOG_FILTER_POPOVER_STYLE, ...position }}
            onKeyDown={onKeyDown}
        >
            <style>{LOG_FILTER_POPOVER_CSS}</style>
            <h2 id={titleId} style={LOG_FILTER_POPOVER_TITLE_STYLE}>
                {title}
            </h2>
            {children}
        </dialog>,
        document.body,
    );
}

function FormActions({
    canApply,
    onCancel,
}: {
    canApply: boolean;
    onCancel: () => void;
}): React.ReactElement {
    return (
        <div style={LOG_FILTER_ACTIONS_STYLE}>
            <button type="button" style={LOG_FILTER_SECONDARY_STYLE} onClick={onCancel}>
                {t("common.cancel")}
            </button>
            <button type="submit" style={LOG_FILTER_PRIMARY_STYLE} disabled={!canApply}>
                {t("common.apply")}
            </button>
        </div>
    );
}

/** The User filter typed by hand: names or emails separated by commas, "me" for the user. */
export function UserFilterForm({
    anchor,
    filters,
    onApply,
    onClose,
}: {
    anchor: HTMLElement;
    filters: CommitLogFilters;
    onApply: (users: { authors: string[]; me: boolean }) => void;
    onClose: () => void;
}): React.ReactElement {
    const [text, setText] = useState(() => formatUserFilterInput(filters));
    const hintId = useId();
    const submit = (event: React.FormEvent): void => {
        event.preventDefault();
        onApply(parseUserFilterInput(text));
        onClose();
    };
    return (
        <LogFilterPopover
            anchor={anchor}
            title={t("commit.filter.user.dialogTitle")}
            testId="commit-filter-user-form"
            onClose={onClose}
        >
            <form onSubmit={submit} style={{ display: "contents" }}>
                <label style={LOG_FILTER_FIELD_STYLE}>
                    {t("commit.filter.user.field")}
                    <input
                        type="text"
                        value={text}
                        aria-describedby={hintId}
                        onChange={(event) => setText(event.target.value)}
                        style={LOG_FILTER_INPUT_STYLE}
                    />
                </label>
                <p id={hintId} style={LOG_FILTER_HINT_STYLE}>
                    {t("commit.filter.user.hint")}
                </p>
                <FormActions canApply onCancel={onClose} />
            </form>
        </LogFilterPopover>
    );
}

/** The first day the host takes: it refuses instants before 1970. */
const FIRST_DAY = "1970-01-01";

function initialDay(date: LogDateFilter | null, end: "since" | "until"): string {
    if (date?.kind !== "range") return "";
    const instant = date[end];
    return instant === undefined ? "" : formatLocalDay(instant);
}

/** The Date filter's chosen range: a first and a last day, either of which may stay open. */
export function DateFilterForm({
    anchor,
    date,
    onApply,
    onClose,
}: {
    anchor: HTMLElement;
    date: LogDateFilter | null;
    onApply: (date: LogDateFilter) => void;
    onClose: () => void;
}): React.ReactElement {
    const [from, setFrom] = useState(() => initialDay(date, "since"));
    const [to, setTo] = useState(() => initialDay(date, "until"));
    const since = from ? localDayStart(from) : undefined;
    const until = to ? localDayEnd(to) : undefined;
    const reversed = since !== undefined && until !== undefined && since > until;
    // A first day is never before 1970 (localDayStart); a last day before it is refused.
    const beforeFirstDay = until !== undefined && until < 0;
    const canApply = (since !== undefined || until !== undefined) && !reversed && !beforeFirstDay;
    const submit = (event: React.FormEvent): void => {
        event.preventDefault();
        if (!canApply) return;
        onApply({
            kind: "range",
            ...(since !== undefined && { since }),
            ...(until !== undefined && { until }),
        });
        onClose();
    };
    return (
        <LogFilterPopover
            anchor={anchor}
            title={t("commit.filter.date.dialogTitle")}
            testId="commit-filter-date-form"
            onClose={onClose}
        >
            <form onSubmit={submit} style={{ display: "contents" }}>
                <label style={LOG_FILTER_FIELD_STYLE}>
                    {t("commit.filter.date.from")}
                    <input
                        type="date"
                        value={from}
                        min={FIRST_DAY}
                        max={to || undefined}
                        onChange={(event) => setFrom(event.target.value)}
                        style={LOG_FILTER_INPUT_STYLE}
                    />
                </label>
                <label style={LOG_FILTER_FIELD_STYLE}>
                    {t("commit.filter.date.to")}
                    <input
                        type="date"
                        value={to}
                        min={from > FIRST_DAY ? from : FIRST_DAY}
                        onChange={(event) => setTo(event.target.value)}
                        style={LOG_FILTER_INPUT_STYLE}
                    />
                </label>
                {reversed ? (
                    <p role="alert" style={LOG_FILTER_ERROR_STYLE}>
                        {t("commit.filter.date.reversed")}
                    </p>
                ) : (
                    <p style={LOG_FILTER_HINT_STYLE}>{t("commit.filter.date.hint")}</p>
                )}
                <FormActions canApply={canApply} onCancel={onClose} />
            </form>
        </LogFilterPopover>
    );
}
