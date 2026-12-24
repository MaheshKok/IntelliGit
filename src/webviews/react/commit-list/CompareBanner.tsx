// The commit list's banner while "Compare with Current" is open: which side's own commits are
// listed, how many there are, and the swap and close buttons. It sits on its own row under the
// filter bar, whose branch-scope label it replaces because the comparison replaces the filter.

import React from "react";
import { LuArrowLeftRight, LuGitCompareArrows, LuX } from "react-icons/lu";
import type { CommitCompareView } from "../../protocol/commitCompare";
import { t } from "../shared/i18n";
import {
    COMPARE_BANNER_BUTTON_CLASS,
    COMPARE_BANNER_BUTTON_STYLE,
    COMPARE_BANNER_CSS,
    COMPARE_BANNER_COUNT_STYLE,
    COMPARE_BANNER_LABEL_STYLE,
    COMPARE_BANNER_STYLE,
} from "./styles";

interface Props {
    compare: CommitCompareView;
    onSwap: () => void;
    onClose: () => void;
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

/** Renders the comparison banner; the names follow the listed direction. */
export function CompareBanner({ compare, onSwap, onClose }: Props): React.ReactElement {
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
            style={COMPARE_BANNER_STYLE}
        >
            <style>{COMPARE_BANNER_CSS}</style>
            <LuGitCompareArrows
                size={14}
                aria-hidden="true"
                style={{ flexShrink: 0, color: "var(--vscode-icon-foreground)" }}
            />
            {/* One live region, so a swap announces the new branch names, not only the count. */}
            <span
                aria-live="polite"
                style={COMPARE_BANNER_LABEL_STYLE}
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
        </div>
    );
}
