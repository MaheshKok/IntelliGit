// @vitest-environment jsdom

// "Compare with Current" → Files in the commit list: the banner's Log and Files tabs, the Files
// view that covers the Log's rows, its lazily counted rows and the diff it opens per file.

import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Commit } from "../../../src/types";
import type {
    CommitCompareFilesRequest,
    CommitCompareFilesState,
    CommitCompareView,
} from "../../../src/webviews/protocol/commitCompare";
import { CommitList } from "../../../src/webviews/react/CommitList";
import { CompareBanner } from "../../../src/webviews/react/commit-list/CompareBanner";
import {
    compareFilesReducer,
    INITIAL_COMPARE_FILES_STATE,
} from "../../../src/webviews/react/commit-list/compareFilesModel";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

const vscodeApi = vi.hoisted(() => ({
    postMessage: vi.fn(),
    getState: vi.fn((): unknown => undefined),
    setState: vi.fn(),
}));

vi.mock("../../../src/webviews/react/shared/vscodeApi", () => ({
    getVsCodeApi: () => vscodeApi,
}));

initReactDomTestEnvironment();
installWebviewI18n();

const BASE = "3".repeat(40);

function view(overrides: Partial<CommitCompareView> = {}): CommitCompareView {
    return {
        selected: "feature",
        selectedIsRemote: false,
        current: "main",
        direction: "selected",
        view: "files",
        count: { kind: "counted", selected: 2, current: 1 },
        boundary: [],
        ...overrides,
    };
}

function commit(hash: string): Commit {
    return {
        hash,
        shortHash: hash,
        message: `subject ${hash}`,
        author: "A",
        email: "a@example.test",
        date: "2026-01-01T00:00:00Z",
        parentHashes: [],
        refs: [],
    };
}

function listed(
    files: Extract<CommitCompareFilesState, { kind: "listed" }>["files"],
    extra: Partial<Extract<CommitCompareFilesState, { kind: "listed" }>> = {},
): CommitCompareFilesState {
    return {
        kind: "listed",
        base: BASE,
        files,
        truncated: false,
        limit: 10_000,
        renameDetectionSkipped: false,
        icons: [],
        folderIconsByName: {},
        ...extra,
    };
}

const FILES = [
    { path: "src/a.ts", status: "M" as const },
    { path: "src/new.ts", oldPath: "src/old.ts", status: "R" as const },
];

function receive(data: unknown): void {
    act(() => {
        window.dispatchEvent(new MessageEvent("message", { data }));
    });
}

function renderList(compare: CommitCompareView, onCompareRequest = vi.fn()) {
    const mounted = mount(listElement(compare, onCompareRequest));
    return { ...mounted, onCompareRequest };
}

function listElement(
    compare: CommitCompareView,
    onCompareRequest: ReturnType<typeof vi.fn>,
): React.ReactElement {
    return (
        <CommitList
            commits={[commit("c1")]}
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
            onSwapCompare={vi.fn()}
            onCloseCompare={vi.fn()}
            onCompareRequest={onCompareRequest}
        />
    );
}

function requests(spy: ReturnType<typeof vi.fn>): CommitCompareFilesRequest[] {
    return spy.mock.calls.map(([request]) => request as CommitCompareFilesRequest);
}

function row(container: HTMLElement, path: string): HTMLElement {
    const found = container.querySelector<HTMLElement>(`[data-compare-file-path="${path}"]`);
    expect(found, `row for ${path}`).not.toBeNull();
    return found!;
}

describe("comparison Log and Files tabs", () => {
    it("shows no tabs for a host without the Files view", () => {
        const { container, root } = mount(
            <CompareBanner compare={view({ view: "log" })} onSwap={vi.fn()} onClose={vi.fn()} />,
        );
        expect(container.querySelector('[role="tablist"]')).toBeNull();
        unmount(root, container);
    });

    it("marks the shown view and switches on click and with the arrow keys", () => {
        const onShowView = vi.fn();
        const { container, root } = mount(
            <CompareBanner
                compare={view({ view: "log" })}
                onSwap={vi.fn()}
                onClose={vi.fn()}
                onShowView={onShowView}
            />,
        );
        const log = container.querySelector<HTMLButtonElement>(
            '[data-testid="commit-compare-view-log"]',
        )!;
        const files = container.querySelector<HTMLButtonElement>(
            '[data-testid="commit-compare-view-files"]',
        )!;
        expect(log.getAttribute("aria-selected")).toBe("true");
        expect(log.tabIndex).toBe(0);
        expect(files.getAttribute("aria-selected")).toBe("false");
        expect(files.tabIndex).toBe(-1);
        act(() => log.click());
        expect(onShowView).not.toHaveBeenCalled();
        act(() => files.click());
        expect(onShowView).toHaveBeenLastCalledWith("files");
        act(() => {
            log.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
        });
        expect(onShowView).toHaveBeenCalledTimes(2);
        expect(document.activeElement).toBe(files);
        unmount(root, container);
    });

    it("ties the shown tab to its panel, and no tab to a panel that is not there", () => {
        for (const shown of ["log", "files"] as const) {
            const { container, root } = renderList(view({ view: shown }));
            const tab = container.querySelector<HTMLElement>(
                `[data-testid="commit-compare-view-${shown}"]`,
            )!;
            const panelId = tab.getAttribute("aria-controls");
            expect(panelId, `${shown} tab aria-controls`).toBeTruthy();
            const panel = document.getElementById(panelId!);
            expect(panel?.getAttribute("role"), `${shown} panel role`).toBe("tabpanel");
            expect(tab.id, `${shown} tab id`).toBeTruthy();
            expect(panel?.getAttribute("aria-labelledby"), `${shown} panel label`).toBe(tab.id);
            for (const other of container.querySelectorAll<HTMLElement>('[role="tab"]')) {
                const controls = other.getAttribute("aria-controls");
                if (controls) expect(document.getElementById(controls), controls).not.toBeNull();
            }
            unmount(root, container);
        }
    });
});

describe("comparison Files view", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vscodeApi.getState.mockReturnValue(undefined);
        vscodeApi.setState.mockClear();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it("keeps the Log mounted underneath and asks for the list only once Files is shown", () => {
        const logView = renderList(view({ view: "log" }));
        expect(logView.container.querySelector('[data-testid="commit-compare-files"]')).toBeNull();
        expect(logView.container.querySelector('input[type="text"]')).not.toBeNull();
        expect(logView.onCompareRequest).not.toHaveBeenCalled();
        unmount(logView.root, logView.container);

        const { container, root, onCompareRequest } = renderList(view());
        expect(requests(onCompareRequest)).toEqual([{ type: "requestCompareFiles" }]);
        expect(container.querySelector('[data-testid="commit-compare-files"]')).not.toBeNull();
        // The search and log filters belong to the Log view.
        expect(container.querySelector('input[type="text"]')).toBeNull();
        const header = container.querySelector<HTMLElement>('[data-testid="commit-list-header"]')!;
        expect(header.parentElement?.style.visibility).toBe("hidden");
        expect(
            container.querySelector('[data-testid="commit-compare-files-summary"]')?.textContent,
        ).toBe("Listing changed files…");
        unmount(root, container);
    });

    it("closes a commit's menu once Files covers the Log", () => {
        const { container, root, onCompareRequest } = renderList(view({ view: "log" }));
        const commitRow = Array.from(container.querySelectorAll<HTMLElement>("*")).findLast(
            (element) => element.textContent?.includes("subject c1"),
        );
        expect(commitRow, "commit row").toBeDefined();
        act(() => {
            commitRow!.dispatchEvent(
                new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
            );
        });
        expect(document.querySelector('[role="menu"]')).not.toBeNull();

        act(() => {
            root.render(listElement(view(), onCompareRequest));
        });
        expect(document.querySelector('[role="menu"]')).toBeNull();
        unmount(root, container);
    });

    it("lists the files, counts visible rows and opens a file's diff", () => {
        const { container, root, onCompareRequest } = renderList(view());
        receive({
            type: "setCompareFiles",
            generation: 4,
            direction: "selected",
            files: listed(FILES),
        });
        expect(
            container.querySelector('[data-testid="commit-compare-files-summary"]')?.textContent,
        ).toBe(`2 files · since merge base ${BASE.slice(0, 7)}`);
        expect(row(container, "src/a.ts").textContent).toContain("a.ts");

        act(() => {
            vi.advanceTimersByTime(30);
        });
        expect(requests(onCompareRequest)).toContainEqual({
            type: "requestCompareFileStats",
            generation: 4,
            paths: ["src/a.ts", "src/new.ts"],
        });
        receive({ type: "compareFileStats", generation: 4, stats: [["src/new.ts", 7, 2]] });
        receive({ type: "compareFileStats", generation: 3, stats: [["src/a.ts", 99, 99]] });
        expect(row(container, "src/new.ts").textContent).toContain("+7");
        expect(row(container, "src/a.ts").textContent).not.toContain("99");

        act(() => {
            row(container, "src/new.ts").dispatchEvent(
                new MouseEvent("dblclick", { bubbles: true }),
            );
        });
        expect(requests(onCompareRequest).at(-1)).toEqual({
            type: "openCompareFile",
            generation: 4,
            path: "src/new.ts",
        });
        act(() => {
            row(container, "src/a.ts").dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        act(() => {
            row(container, "src/a.ts").dispatchEvent(
                new KeyboardEvent("keydown", {
                    key: "d",
                    ctrlKey: true,
                    metaKey: true,
                    bubbles: true,
                }),
            );
        });
        expect(requests(onCompareRequest).at(-1)).toEqual({
            type: "openCompareFile",
            generation: 4,
            path: "src/a.ts",
        });
        unmount(root, container);
    });

    it("lists flat with each file's folder once the tree is ungrouped, and remembers it", () => {
        const { container, root } = renderList(view());
        receive({
            type: "setCompareFiles",
            generation: 1,
            direction: "selected",
            files: listed(FILES),
        });
        expect(container.querySelector('[role="treeitem"][aria-expanded]')).not.toBeNull();
        const toggle = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Ungroup Files"]',
        )!;
        act(() => toggle.click());
        expect(container.querySelector('[role="treeitem"][aria-expanded]')).toBeNull();
        expect(vscodeApi.setState).toHaveBeenLastCalledWith(
            expect.objectContaining({ commitCompareFilesGroupByDir: false }),
        );
        unmount(root, container);
    });

    it("keeps a deleted file apart from the added folder of the same name, grouped and flat", () => {
        const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const { container, root } = renderList(view());
        const files = listed([
            { path: "foo", status: "D" },
            { path: "foo/bar", status: "A" },
        ]);
        const shown = () => ({
            folders: container.querySelectorAll('[role="treeitem"][aria-expanded]').length,
            files: [...container.querySelectorAll("[data-compare-file-path]")]
                .map((element) => element.getAttribute("data-compare-file-path"))
                .sort(),
        });
        const toggle = (label: string) =>
            act(() =>
                container
                    .querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
                    .click(),
            );
        receive({ type: "setCompareFiles", generation: 1, direction: "selected", files });
        expect(shown(), "grouped").toEqual({ folders: 1, files: ["foo", "foo/bar"] });
        toggle("Ungroup Files");
        expect(shown(), "flat").toEqual({ folders: 0, files: ["foo", "foo/bar"] });
        toggle("Group by Directory");
        expect(shown(), "regrouped").toEqual({ folders: 1, files: ["foo", "foo/bar"] });
        receive({ type: "setCompareFiles", generation: 2, direction: "selected", files });
        expect(shown(), "listed again").toEqual({ folders: 1, files: ["foo", "foo/bar"] });
        const duplicateKeys = errors.mock.calls.filter((call) =>
            call.some((part) => String(part).includes("same key")),
        );
        expect(duplicateKeys, "duplicate React keys").toEqual([]);
        errors.mockRestore();
        unmount(root, container);
    });

    it("shows the other side's list only once the host answered the swap", () => {
        const { container, root } = renderList(view({ direction: "current" }));
        receive({
            type: "setCompareFiles",
            generation: 1,
            direction: "selected",
            files: listed(FILES),
        });
        expect(container.querySelector("[data-compare-file-path]")).toBeNull();
        expect(
            container.querySelector('[data-testid="commit-compare-files-summary"]')?.textContent,
        ).toBe("Listing changed files…");
        unmount(root, container);
    });

    it.each([
        [listed([]), "No files changed", undefined],
        [{ kind: "unrelated" } as const, "No merge base", "have no commit in common"],
        [
            { kind: "error", message: "fatal: bad object" } as const,
            "Could not list",
            "fatal: bad object",
        ],
        [listed(FILES, { truncated: true, limit: 2 }), "2 files", "The first 2 by path"],
        [listed(FILES, { renameDetectionSkipped: true }), "2 files", "detect renames"],
    ])("explains %j", (files, summary, notice) => {
        const { container, root } = renderList(view());
        receive({ type: "setCompareFiles", generation: 1, direction: "selected", files });
        const root$ = container.querySelector<HTMLElement>('[data-testid="commit-compare-files"]')!;
        expect(
            container.querySelector('[data-testid="commit-compare-files-summary"]')?.textContent,
        ).toContain(summary);
        if (notice) expect(root$.textContent).toContain(notice);
        unmount(root, container);
    });
});

describe("compareFilesReducer", () => {
    it("keeps the selection and folders of the same side, and drops them for the other", () => {
        let state = compareFilesReducer(INITIAL_COMPARE_FILES_STATE, {
            type: "setCompareFiles",
            generation: 1,
            direction: "selected",
            files: listed(FILES),
        });
        state = compareFilesReducer(state, { type: "select", id: "src/a.ts" });
        state = compareFilesReducer(state, { type: "toggleDir", path: "src" });
        const refreshed = compareFilesReducer(state, {
            type: "setCompareFiles",
            generation: 2,
            direction: "selected",
            files: listed(FILES),
        });
        expect(refreshed.selected).toBe("src/a.ts");
        expect([...refreshed.collapsed]).toEqual(["src"]);
        const swapped = compareFilesReducer(refreshed, {
            type: "setCompareFiles",
            generation: 3,
            direction: "current",
            files: listed([{ path: "main.txt", status: "A" }]),
        });
        expect(swapped.selected).toBeNull();
        expect(swapped.collapsed.size).toBe(0);
    });

    it("applies counts and unavailable rows of its own generation only, keeping other rows", () => {
        const state = compareFilesReducer(INITIAL_COMPARE_FILES_STATE, {
            type: "setCompareFiles",
            generation: 5,
            direction: "selected",
            files: listed([
                ...FILES,
                { path: "counted.txt", status: "A", additions: 3, deletions: 0 },
            ]),
        });
        expect(state.rows.map((file) => file.statsState)).toEqual(["pending", "pending", "ready"]);
        const counted = compareFilesReducer(state, {
            type: "compareFileStats",
            generation: 5,
            stats: [["src/a.ts", 1, 2]],
            unavailable: ["src/new.ts"],
        });
        expect(counted.rows[0]).toMatchObject({ additions: 1, deletions: 2, statsState: "ready" });
        expect(counted.rows[1].statsState).toBe("unavailable");
        expect(counted.rows[2]).toBe(state.rows[2]);
        expect(
            compareFilesReducer(state, {
                type: "compareFileStats",
                generation: 4,
                stats: [["src/a.ts", 1, 2]],
            }),
        ).toBe(state);
    });
});
