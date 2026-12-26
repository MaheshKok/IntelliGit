import React from "react";
import { BRANCH_TREE_GUIDE_BASE, BRANCH_TREE_INDENT_STEP, INDENT_GUIDE_STYLE } from "../styles";

/** Draws branch tree indentation guides without adding focusable elements to the row. */
export function BranchIndentGuides({ depth }: { depth: number }): React.ReactElement | null {
    const guideStyles = React.useMemo<React.CSSProperties[]>(
        () =>
            Array.from({ length: Math.max(0, depth) }, (_, index) => ({
                ...INDENT_GUIDE_STYLE,
                left: BRANCH_TREE_GUIDE_BASE + index * BRANCH_TREE_INDENT_STEP,
            })),
        [depth],
    );

    if (depth <= 0) return null;
    return (
        <>
            {guideStyles.map((style, index) => (
                <span key={index} aria-hidden="true" style={style} />
            ))}
        </>
    );
}
