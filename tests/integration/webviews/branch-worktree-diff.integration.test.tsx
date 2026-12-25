// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkingTreeDiffState } from "../../../src/webviews/protocol/branchWorkingTreeDiff";
import { initReactDomTestEnvironment } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

// Chakra reads `matchMedia` and the virtual rows observe resizes; jsdom provides neither.
initReactDomTestEnvironment();

let root: import("react-dom/client").Root | null;
let postMessage: ReturnType<typeof vi.fn>;
let setState: ReturnType<typeof vi.fn>;

const list = (overrides: Partial<WorkingTreeDiffState> = {}): WorkingTreeDiffState => ({
    generation: 1,
    branch: "feature",
    revision: "abcdef12",
    files: [
        { path: "src/added.ts", status: "A" },
        { path: "src/changed.ts", status: "M" },
        { path: "src/new-name.ts", oldPath: "lib/old-name.ts", status: "R" },
    ],
    renameDetectionSkipped: false,
    icons: [],
    folderIconsByName: {},
    iconFonts: [],
    ...overrides,
});

function message(data: unknown): void {
    act(() => window.dispatchEvent(new MessageEvent("message", { data })));
}

function rows(): HTMLElement[] {
    return [...document.querySelectorAll<HTMLElement>("[data-worktree-diff-path]")];
}

function rowFor(id: string): HTMLElement {
    const row = document.querySelector<HTMLElement>(`[data-worktree-diff-path="${id}"]`);
    expect(row, id).not.toBeNull();
    return row!;
}

function button(label: string): HTMLElement {
    const target = document.querySelector<HTMLElement>(`button[aria-label="${label}"]`);
    expect(target, label).not.toBeNull();
    return target!;
}

function posted(type: string) {
    return postMessage.mock.calls.map(([value]) => value).filter((value) => value.type === type);
}

beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    postMessage = vi.fn();
    setState = vi.fn();
    Object.defineProperty(globalThis, "acquireVsCodeApi", {
        configurable: true,
        value: () => ({ postMessage, getState: () => null, setState }),
    });
    installWebviewI18n();
    document.body.innerHTML = '<div id="root"></div>';
    await act(async () => {
        root = (
            await import("../../../src/webviews/react/branch-worktree-diff/BranchWorkingTreeDiffApp")
        ).root;
    });
});

afterEach(() => {
    act(() => root?.unmount());
    vi.useRealTimers();
    document.body.innerHTML = "";
});

describe("branch ↔ working-tree comparison webview", () => {
    it("announces ready, then lists the files branch → working tree", () => {
        expect(postMessage).toHaveBeenCalledWith({ type: "worktreeDiffReady" });
        expect(document.body.textContent).toContain("Loading…");
        message({ type: "worktreeDiffState", state: list() });
        expect(document.querySelector('[data-testid="worktree-diff-direction"]')?.textContent).toBe(
            "'feature' → Working Tree",
        );
        expect(document.body.textContent).toContain("3 files");
        expect(document.body.textContent).toContain("Untracked files are not included.");
        expect(rows().map((row) => row.getAttribute("data-worktree-diff-path"))).toEqual([
            "src/added.ts",
            "src/changed.ts",
            "src/new-name.ts",
        ]);
        expect(rowFor("src/new-name.ts").getAttribute("title")).toBe(
            "lib/old-name.ts → src/new-name.ts",
        );
    });

    it("swaps the direction without asking the host again", () => {
        message({ type: "worktreeDiffState", state: list() });
        const before = postMessage.mock.calls.length;
        act(() => button("Swap Sides").click());
        expect(document.querySelector('[data-testid="worktree-diff-direction"]')?.textContent).toBe(
            "Working Tree → 'feature'",
        );
        expect(rowFor("src/added.ts").textContent).toContain("D");
        expect(rowFor("src/new-name.ts").getAttribute("title")).toBe(
            "src/new-name.ts → lib/old-name.ts",
        );
        expect(postMessage.mock.calls.slice(before).map(([value]) => value.type)).toEqual([]);
        expect(setState).toHaveBeenLastCalledWith({ swapped: true, groupByDir: true });
    });

    it("opens a file on double-click, Enter and Cmd/Ctrl+D with the shown direction", () => {
        message({ type: "worktreeDiffState", state: list() });
        act(() =>
            rowFor("src/changed.ts").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })),
        );
        expect(posted("worktreeDiffOpen").at(-1)).toEqual({
            type: "worktreeDiffOpen",
            generation: 1,
            path: "src/changed.ts",
            swapped: false,
        });
        act(() => button("Swap Sides").click());
        act(() =>
            rowFor("src/added.ts").dispatchEvent(
                new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
            ),
        );
        expect(posted("worktreeDiffOpen").at(-1)).toMatchObject({
            path: "src/added.ts",
            swapped: true,
        });
        act(() => rowFor("src/changed.ts").click());
        const isMac = /mac/i.test(navigator.userAgent + navigator.platform);
        act(() =>
            rowFor("src/changed.ts").dispatchEvent(
                new KeyboardEvent("keydown", {
                    key: "d",
                    bubbles: true,
                    metaKey: isMac,
                    ctrlKey: !isMac,
                }),
            ),
        );
        expect(posted("worktreeDiffOpen").at(-1)).toMatchObject({
            path: "src/changed.ts",
            swapped: true,
        });
    });

    it("requests line counts for visible rows and applies only the current generation", () => {
        message({ type: "worktreeDiffState", state: list() });
        act(() => vi.advanceTimersByTime(30));
        expect(posted("worktreeDiffStats")).toEqual([
            {
                type: "worktreeDiffStats",
                generation: 1,
                paths: ["src/added.ts", "src/changed.ts", "src/new-name.ts"],
            },
        ]);
        message({
            type: "worktreeDiffStatsResult",
            generation: 0,
            read: "index",
            stats: [["src/changed.ts", 9, 9]],
        });
        expect(rowFor("src/changed.ts").textContent).not.toContain("+9");
        message({
            type: "worktreeDiffStatsResult",
            generation: 1,
            read: "index",
            stats: [["src/changed.ts", 3, 1]],
        });
        expect(rowFor("src/changed.ts").textContent).toContain("+3");
        expect(rowFor("src/changed.ts").textContent).toContain("-1");
        act(() => button("Swap Sides").click());
        expect(rowFor("src/changed.ts").textContent).toContain("+1");
        expect(rowFor("src/changed.ts").textContent).toContain("-3");
    });

    it("shows the rename warning, errors over the kept list, and an empty state", () => {
        message({ type: "worktreeDiffState", state: list({ renameDetectionSkipped: true }) });
        expect(document.body.textContent).toContain(
            "Too many files changed for Git to detect renames",
        );
        message({ type: "worktreeDiffError", message: "fatal: bad thing" });
        expect(document.querySelector('[role="alert"]')?.textContent).toBe("fatal: bad thing");
        expect(rows()).toHaveLength(3);
        message({ type: "worktreeDiffState", state: list({ generation: 2, files: [] }) });
        expect(document.body.textContent).toContain("No differences.");
        expect(document.querySelector('[role="alert"]')).toBeNull();
    });

    it("clears a line-count error only once the read that failed succeeds", () => {
        message({ type: "worktreeDiffState", state: list() });
        const alert = () => document.querySelector('[role="alert"]')?.textContent ?? null;
        const counts = (read: "full" | "index", additions: number) =>
            message({
                type: "worktreeDiffStatsResult",
                generation: 1,
                read,
                stats: [["src/changed.ts", additions, 0]],
            });
        message({ type: "worktreeDiffError", message: "fatal: open failed" });
        counts("full", 1);
        expect(alert()).toBe("fatal: open failed");
        message({ type: "worktreeDiffError", message: "fatal: full failed", read: "full" });
        counts("index", 2);
        expect(alert()).toBe("fatal: full failed");
        counts("full", 3);
        expect(alert()).toBeNull();
        expect(rowFor("src/changed.ts").textContent).toContain("+3");
        message({ type: "worktreeDiffError", message: "fatal: batch failed", read: "index" });
        counts("index", 4);
        expect(alert()).toBeNull();
    });

    it("windows a large list instead of rendering every row", () => {
        const files = Array.from({ length: 5_000 }, (_, index) => ({
            path: `dir-${index % 10}/file-${index}.ts`,
            status: "M" as const,
        }));
        message({ type: "worktreeDiffState", state: list({ files }) });
        expect(document.querySelector('[data-testid="worktree-diff-tree"]')).not.toBeNull();
        expect(rows().length).toBeGreaterThan(0);
        expect(rows().length).toBeLessThan(100);
    });

    it("selects a windowed file row on Space, so Cmd/Ctrl+D can open it", () => {
        const files = Array.from({ length: 300 }, (_, index) => ({
            path: `file-${index}.ts`,
            status: "M" as const,
        }));
        message({ type: "worktreeDiffState", state: list({ files }) });
        const wrapper = rowFor("file-0.ts").closest<HTMLElement>("[data-virtual-row-index]")!;
        act(() => wrapper.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })));
        const isMac = /mac/i.test(navigator.userAgent + navigator.platform);
        act(() =>
            wrapper.dispatchEvent(
                new KeyboardEvent("keydown", {
                    key: "d",
                    bubbles: true,
                    metaKey: isMac,
                    ctrlKey: !isMac,
                }),
            ),
        );
        expect(posted("worktreeDiffOpen")).toEqual([
            { type: "worktreeDiffOpen", generation: 1, path: "file-0.ts", swapped: false },
        ]);
    });
});
