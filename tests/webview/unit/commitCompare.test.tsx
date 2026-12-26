// @vitest-environment jsdom

// "Compare with Current" in the commit list: the banner that replaces the branch-scope label,
// its swap and close buttons, and the graph's stubs to parents where the listed side stops.

import React, { act } from "react";
import { describe, expect, it, vi } from "vitest";
import type { Commit } from "../../../src/types";
import type { CommitCompareView } from "../../../src/webviews/protocol/commitCompare";
import { CommitList } from "../../../src/webviews/react/CommitList";
import { computeGraph } from "../../../src/webviews/react/graph";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

vi.mock("../../../src/webviews/react/shared/vscodeApi", () => ({
    getVsCodeApi: () => ({ postMessage: vi.fn(), getState: () => undefined, setState: vi.fn() }),
}));

initReactDomTestEnvironment();
installWebviewI18n();

function commit(hash: string, parentHashes: string[]): Commit {
    return {
        hash,
        shortHash: hash,
        message: `subject ${hash}`,
        author: "A",
        email: "a@example.test",
        date: "2026-01-01T00:00:00Z",
        parentHashes,
        refs: [],
    };
}

function view(overrides: Partial<CommitCompareView> = {}): CommitCompareView {
    return {
        selected: "feature",
        selectedIsRemote: false,
        current: "main",
        direction: "selected",
        view: "log",
        count: { kind: "counted", selected: 12, current: 1 },
        boundary: [],
        ...overrides,
    };
}

function renderList(
    compare: CommitCompareView | null,
    handlers = { swap: vi.fn(), close: vi.fn() },
) {
    const mounted = mount(
        <CommitList
            commits={[commit("c2", ["c1"]), commit("c1", ["base"])]}
            selectedHash={null}
            filterText=""
            hasMore={false}
            unpushedHashes={new Set()}
            selectedBranch={null}
            onSelectCommit={vi.fn()}
            onFilterText={vi.fn()}
            onLoadMore={vi.fn()}
            onCommitAction={vi.fn()}
            compare={compare}
            onSwapCompare={handlers.swap}
            onCloseCompare={handlers.close}
        />,
    );
    return { ...mounted, handlers };
}

describe("commit list comparison banner", () => {
    it("shows the branch scope when not comparing", () => {
        const { container, root } = renderList(null);
        expect(container.querySelector('[data-testid="commit-branch-scope"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="commit-compare-banner"]')).toBeNull();
        unmount(root, container);
    });

    it("names the listed side first, counts it and follows a swap", () => {
        const selected = renderList(view());
        const banner = selected.container.querySelector('[data-testid="commit-compare-banner"]');
        expect(banner?.textContent).toContain("Commits in 'feature' not in 'main'");
        expect(banner?.textContent).toContain("12 commits");
        expect(selected.container.querySelector('[data-testid="commit-branch-scope"]')).toBeNull();
        unmount(selected.root, selected.container);

        const swapped = renderList(view({ direction: "current" }));
        const swappedBanner = swapped.container.querySelector(
            '[data-testid="commit-compare-banner"]',
        );
        expect(swappedBanner?.textContent).toContain("Commits in 'main' not in 'feature'");
        expect(swappedBanner?.textContent).toContain("1 commit");
        unmount(swapped.root, swapped.container);
    });

    it.each([
        [{ kind: "counted", selected: 0, current: 3 } as const, "no commits"],
        [{ kind: "counting" } as const, "Counting…"],
        [{ kind: "overLimit", limit: 500000 } as const, "Not counted"],
        [{ kind: "unavailable" } as const, "Count unavailable"],
    ])("explains a missing count: %j", (count, text) => {
        const { container, root } = renderList(view({ count }));
        expect(
            container.querySelector('[data-testid="commit-compare-count"]')?.textContent,
        ).toContain(text);
        unmount(root, container);
    });

    it("sends swap and close from the banner buttons", () => {
        const { container, root, handlers } = renderList(view());
        const swap = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Swap Branches"]',
        );
        const close = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Close Comparison"]',
        );
        act(() => swap?.click());
        act(() => close?.click());
        expect(handlers.swap).toHaveBeenCalledTimes(1);
        expect(handlers.close).toHaveBeenCalledTimes(1);
        unmount(root, container);
    });
});

describe("comparison graph stubs", () => {
    it("keeps a listed merge parent on its own lane when the first parent is a stub", () => {
        const rows = computeGraph(
            [commit("m", ["outside", "p2"]), commit("p2", [])],
            undefined,
            new Set(["outside"]),
        );
        expect(rows[0].connectionsDown).toEqual([
            expect.objectContaining({ fromCol: 0, toCol: 0, stub: true }),
            expect.objectContaining({ fromCol: 0, toCol: 1 }),
        ]);
        expect(rows[0].connectionsDown[1].stub).toBeUndefined();
        expect(rows[1].column).toBe(1);
    });

    it("draws a stub to a boundary parent instead of holding its lane", () => {
        const commits = [commit("c2", ["c1"]), commit("c1", ["base"]), commit("x1", ["base"])];
        const normal = computeGraph(commits);
        // Without the boundary, "base" holds a lane that the next row has to route around.
        expect(normal[2].column).toBe(1);

        const stubbed = computeGraph(commits, undefined, new Set(["base"]));
        expect(stubbed[1].connectionsDown).toEqual([
            expect.objectContaining({ fromCol: 0, toCol: 0, stub: true }),
        ]);
        expect(stubbed[2].column).toBe(0);
        expect(stubbed.every((row) => row.numColumns === 1)).toBe(true);
    });

    it("leans a merge parent's stub into the next column and counts its width", () => {
        const rows = computeGraph(
            [commit("m", ["p1", "outside"]), commit("p1", [])],
            undefined,
            new Set(["outside"]),
        );
        expect(rows[0].connectionsDown).toEqual([
            expect.objectContaining({ fromCol: 0, toCol: 0 }),
            expect.objectContaining({ fromCol: 0, toCol: 1, stub: true }),
        ]);
        expect(rows[0].connectionsDown[0].stub).toBeUndefined();
        expect(rows[0].numColumns).toBe(2);
        expect(rows[1].column).toBe(0);
    });
});
