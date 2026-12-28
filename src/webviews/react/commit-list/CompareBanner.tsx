// The commit list's banner while "Compare with Current" is open: which side's own commits are
// listed, how many there are, the Log and Files tabs, and the swap and close buttons. It sits on
// its own row under the filter bar, whose branch-scope label it replaces because the comparison
// replaces the filter.

import React, { useRef } from "react";
import { LuArrowLeftRight, LuGitCompareArrows, LuX } from "react-icons/lu";
import type { CommitCompareView, CommitCompareViewMode } from "../../protocol/commitCompare";
import { t } from "../shared/i18n";
import {
    COMPARE_BANNER_ACTIONS_STYLE,
    COMPARE_BANNER_BUTTON_CLASS,
    COMPARE_BANNER_BUTTON_STYLE,
    COMPARE_BANNER_CSS,
    COMPARE_BANNER_COUNT_STYLE,
    COMPARE_BANNER_LABEL_STYLE,
    COMPARE_BANNER_STYLE,
    COMPARE_BANNER_TABBED_LABEL_STYLE,
    COMPARE_BANNER_TABBED_STYLE,
    COMPARE_VIEW_TAB_CLASS,
    COMPARE_VIEW_TABS_STYLE,
    COMPARE_VIEW_TAB_STYLE,
} from "./styles";

interface Props {
    compare: CommitCompareView;
    onSwap: () => void;
    onClose: () => void;
    /** Switches between the Log and Files views; the tabs show only when set. */
    onShowView?: (view: CommitCompareViewMode) => void;
    /** Prefix of the ids that tie each tab to its panel, from {@link compareViewIds}. */
    idPrefix?: string;
}

const VIEWS: readonly { view: CommitCompareViewMode; labelKey: string }[] = [
    { view: "log", labelKey: "commit.compare.view.log" },
    { view: "files", labelKey: "commit.compare.view.files" },
];

/** The ids of one view's tab and of the panel it shows, so each can name the other. */
export function compareViewIds(
    prefix: string,
    view: CommitCompareViewMode,
): { tab: string; panel: string } {
    return { tab: `${prefix}-tab-${view}`, panel: `${prefix}-panel-${view}` };
}

function quoted(name: string): string {
    return `'${name}'`;
}

/** Text for the listed side's count, or why there is no count. */
function countText(compare: CommitCompareView): string {
    const { count } = compare;
    switch (count.kind) {
        case "counting":
            return t("commit.compare.counting");
        case "counted": {
            const listed = compare.direction === "selected" ? count.selected : count.current;
            // Its own string: several locales' plural rules file 0 under "one" ("0 commit").
            return listed === 0
                ? t("commit.compare.none")
                : t("commit.compare.count", { count: listed });
        }
        case "overLimit":
            return t("commit.compare.overLimit", { limit: count.limit.toLocaleString() });
        case "unavailable":
            return t("commit.compare.unavailable");
    }
}

/** The Log and Files tabs; arrow keys move between them, as in any tab list. */
function CompareViewTabs({
    view,
    onShowView,
    idPrefix,
}: {
    view: CommitCompareViewMode;
    onShowView: (view: CommitCompareViewMode) => void;
    idPrefix: string | undefined;
}): React.ReactElement {
    const tabs = useRef<Array<HTMLButtonElement | null>>([]);
    const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
        const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
        if (step === 0) return;
        event.preventDefault();
        const next = (index + step + VIEWS.length) % VIEWS.length;
        tabs.current[next]?.focus();
        onShowView(VIEWS[next].view);
    };
    return (
        <div role="tablist" aria-label={t("commit.compare.view")} style={COMPARE_VIEW_TABS_STYLE}>
            {VIEWS.map((tab, index) => {
                const selected = tab.view === view;
                const ids = idPrefix === undefined ? undefined : compareViewIds(idPrefix, tab.view);
                return (
                    <button
                        key={tab.view}
                        id={ids?.tab}
                        // The Log stays mounted under Files, but Files is only there while shown.
                        aria-controls={tab.view === "log" || selected ? ids?.panel : undefined}
                        ref={(element) => {
                            tabs.current[index] = element;
                        }}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        tabIndex={selected ? 0 : -1}
                        data-testid={`commit-compare-view-${tab.view}`}
                        className={COMPARE_VIEW_TAB_CLASS}
                        onClick={() => {
                            if (!selected) onShowView(tab.view);
                        }}
                        onKeyDown={(event) => onKeyDown(event, index)}
                        style={COMPARE_VIEW_TAB_STYLE}
                    >
                        {t(tab.labelKey)}
                    </button>
                );
            })}
        </div>
    );
}

/** Renders the comparison banner; the names follow the listed direction. */
export function CompareBanner({
    compare,
    onSwap,
    onClose,
    onShowView,
    idPrefix,
}: Props): React.ReactElement {
    const [has, lacks] =
        compare.direction === "selected"
            ? [compare.selected, compare.current]
            : [compare.current, compare.selected];
    const label = t("commit.compare.label", { selected: quoted(has), current: quoted(lacks) });
    const count = countText(compare);
    return (
        <div
            data-testid="commit-compare-banner"
            data-compare-direction={compare.direction}
            data-compare-view={compare.view}
            style={onShowView ? COMPARE_BANNER_TABBED_STYLE : COMPARE_BANNER_STYLE}
        >
            <style>{COMPARE_BANNER_CSS}</style>
            <LuGitCompareArrows
                size={14}
                aria-hidden="true"
                style={{ flexShrink: 0, color: "var(--vscode-icon-foreground)" }}
            />
            {onShowView ? (
                <CompareViewTabs view={compare.view} onShowView={onShowView} idPrefix={idPrefix} />
            ) : null}
            {/* One live region, so a swap announces the new branch names, not only the count. */}
            <span
                aria-live="polite"
                style={onShowView ? COMPARE_BANNER_TABBED_LABEL_STYLE : COMPARE_BANNER_LABEL_STYLE}
                title={`${label} · ${count}`}
            >
                {label}
                <span aria-hidden="true" style={COMPARE_BANNER_COUNT_STYLE}>
                    {" · "}
                </span>
                <span data-testid="commit-compare-count" style={COMPARE_BANNER_COUNT_STYLE}>
                    {count}
                </span>
            </span>
            {/* Kept together, so a wrapping banner never strands Close on a line of its own. */}
            <span style={COMPARE_BANNER_ACTIONS_STYLE}>
                <button
                    type="button"
                    className={COMPARE_BANNER_BUTTON_CLASS}
                    aria-label={t("commit.compare.swap")}
                    title={t("commit.compare.swap")}
                    onClick={onSwap}
                    style={COMPARE_BANNER_BUTTON_STYLE}
                >
                    <LuArrowLeftRight size={14} aria-hidden="true" />
                </button>
                <button
                    type="button"
                    className={COMPARE_BANNER_BUTTON_CLASS}
                    aria-label={t("commit.compare.close")}
                    title={t("commit.compare.close")}
                    onClick={onClose}
                    style={COMPARE_BANNER_BUTTON_STYLE}
                >
                    <LuX size={14} aria-hidden="true" />
                </button>
            </span>
        </div>
    );
}
