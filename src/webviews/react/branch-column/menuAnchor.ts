/** Where a row's context menu opens: just right of the row's first icon, at the row's top. */
export function computeAnchorPosition(
    row: HTMLElement,
    minimumX: number,
): { anchorX: number; anchorY: number } {
    const rowRect = row.getBoundingClientRect();
    const firstIcon = row.querySelector("[data-branch-icon], svg, img");
    const iconX = firstIcon ? firstIcon.getBoundingClientRect().right + 2 : rowRect.left + 20;
    return { anchorX: Math.max(iconX, minimumX), anchorY: rowRect.top + 1 };
}
