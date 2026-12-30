// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileHistoryState } from "../../../src/webviews/protocol/fileHistory";
import type { DiffViewerHost } from "../../../src/webviews/react/diff-viewer/diffViewerHost";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

// Contract tests mock only the existing viewer; its rendering has a separate integration suite.
vi.mock("../../../src/webviews/react/diff-viewer/DiffViewer", () => ({
    DiffViewer: ({ host }: { host: DiffViewerHost }) => (
        <div data-testid="shared-viewer" data-editable={host.data?.editablePane ?? "none"}>
            {host.data?.leftLabel ?? host.error ?? "pending"}
            <button onClick={host.handleIgnoreMode}>whitespace</button>
        </div>
    ),
}));

const labels = Object.fromEntries(
    "branch refresh search more empty select details copy open local diff affected author date subject resize actions"
        .split(" ")
        .map((key) => [key, key]),
);
const state: FileHistoryState = {
    path: "src/main.ts",
    root: "/repo",
    ref: "HEAD",
    branches: ["main"],
    hasMore: true,
    labels,
    entries: ["Newest", "Middle", "Oldest"].map((subject, index) => ({
        hash: String(index + 1).repeat(40),
        parents: [],
        subject,
        authorName: "A Person",
        authorEmail: "a@example.test",
        authoredAt: "2026-09-12T10:00:00Z",
        committerName: "A Person",
        committerEmail: "a@example.test",
        committedAt: "2026-09-12T10:00:00Z",
        pathAtRevision: "src/main.ts",
        status: "modified",
    })),
};
let root: import("react-dom/client").Root | null;
let postMessage: ReturnType<typeof vi.fn>;

/** Delivers a host response inside React's update boundary. */
function message(data: unknown): void {
    act(() => window.dispatchEvent(new MessageEvent("message", { data })));
}
/** Clicks one history row with platform selection modifiers. */
function row(index: number, options: MouseEventInit = {}): void {
    const item = document.querySelectorAll('[role="option"]')[index];
    expect(item).toBeDefined();
    act(() => item.dispatchEvent(new MouseEvent("click", { bubbles: true, ...options })));
}
/** Returns the latest request posted by selection. */
function selection(): {
    hashes: string[];
    requestId: number;
    local?: boolean;
    ignoreWhitespace?: boolean;
} {
    return postMessage.mock.calls
        .map(([value]) => value)
        .filter((value) => value.type === "historySelect")
        .at(-1);
}
/** Activates a localized toolbar action. */
function button(label: string): void {
    const target = [...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]')].find(
        (node) => node.textContent === label || node.getAttribute("aria-label") === label,
    );
    expect(target).toBeDefined();
    act(() => target!.click());
}

beforeEach(async () => {
    vi.resetModules();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    postMessage = vi.fn();
    Object.defineProperty(globalThis, "acquireVsCodeApi", {
        configurable: true,
        value: () => ({ postMessage, getState: () => null, setState: vi.fn() }),
    });
    installWebviewI18n();
    document.body.innerHTML = '<div id="root"></div>';
    await act(async () => {
        root = (await import("../../../src/webviews/react/file-history/FileHistoryApp")).root;
    });
});
afterEach(() => {
    act(() => root?.unmount());
    document.body.innerHTML = "";
});

describe("standalone file history message and shared viewer contract", () => {
    it("subscribes before announcing ready and previews the first commit", () => {
        expect(postMessage).toHaveBeenCalledWith({ type: "historyReady" });
        message({ type: "historyState", state });
        expect(selection().hashes).toEqual([state.entries[0].hash]);
        expect(document.querySelectorAll('[role="option"]')).toHaveLength(3);
    });
    it("clears the existing preview immediately and rejects a late previous response", () => {
        message({ type: "historyState", state });
        const first = selection().requestId;
        message({
            type: "historyDiff",
            requestId: first,
            data: { leftLabel: "first-preview", segments: [] },
        });
        expect(document.body.textContent).toContain("first-preview");
        row(1);
        expect(document.body.textContent).not.toContain("first-preview");
        message({
            type: "historyDiff",
            requestId: first,
            data: { leftLabel: "stale-preview", segments: [] },
        });
        expect(document.body.textContent).not.toContain("stale-preview");
        message({
            type: "historyDiff",
            requestId: selection().requestId,
            data: { leftLabel: "current-preview", segments: [], editablePane: "left" },
        });
        expect(document.querySelector('[data-testid="shared-viewer"]')?.textContent).toContain(
            "current-preview",
        );
        expect(
            document.querySelector('[data-testid="shared-viewer"]')?.getAttribute("data-editable"),
        ).toBe("none");
    });
    it("compares ordered selection endpoints for modifier and range selection", () => {
        message({ type: "historyState", state });
        row(2, { metaKey: true });
        expect(selection().hashes).toEqual([state.entries[0].hash, state.entries[2].hash]);
        row(0);
        row(2, { shiftKey: true });
        expect(document.querySelectorAll('[aria-selected="true"]')).toHaveLength(3);
        expect(selection().hashes).toEqual([state.entries[0].hash, state.entries[2].hash]);
    });
    it("reloads whitespace and local comparison through history messages and delegates actions", () => {
        message({ type: "historyState", state });
        button("actions");
        button("local");
        expect(selection().local).toBe(true);
        message({
            type: "historyDiff",
            requestId: selection().requestId,
            data: { leftLabel: "local-preview", segments: [] },
        });
        button("whitespace");
        expect(selection()).toMatchObject({ local: true, ignoreWhitespace: true });
        button("actions");
        button("copy");
        expect(postMessage).toHaveBeenCalledWith({
            type: "historyAction",
            action: "copy",
            hash: state.entries[0].hash,
        });
        button("more");
        expect(postMessage).toHaveBeenCalledWith({ type: "historyMore" });
    });
    it("refreshes the selected revision preview when the ref is unchanged", () => {
        message({ type: "historyState", state });
        row(1);
        const oldRequest = selection().requestId;
        message({
            type: "historyDiff",
            requestId: oldRequest,
            data: { leftLabel: "old-preview", segments: [] },
        });
        button("refresh");
        expect(document.body.textContent).not.toContain("old-preview");
        message({ type: "historyState", state });
        expect(document.querySelectorAll('[aria-selected="true"]')).toHaveLength(1);
        expect(selection().hashes).toEqual([state.entries[1].hash]);
        expect(selection().requestId).toBeGreaterThan(oldRequest);
        message({
            type: "historyDiff",
            requestId: selection().requestId,
            data: { leftLabel: "refreshed-preview", segments: [] },
        });
        expect(document.body.textContent).toContain("refreshed-preview");
    });
    it("invalidates preview on refresh and renders host failures", () => {
        message({ type: "historyState", state });
        const oldRequest = selection().requestId;
        button("refresh");
        expect(postMessage).toHaveBeenCalledWith({ type: "historyRefresh", ref: "HEAD" });
        message({
            type: "historyDiff",
            requestId: oldRequest,
            data: { leftLabel: "stale-refresh", segments: [] },
        });
        expect(document.body.textContent).not.toContain("stale-refresh");
        message({ type: "historyError", message: "Git unavailable" });
        expect(document.querySelector('[role="alert"]')?.textContent).toContain("Git unavailable");
    });
    it("filters loaded rows, clears the preview, and rejects its late response", () => {
        message({ type: "historyState", state });
        const oldRequest = selection().requestId;
        button("search");
        const input = document.querySelector("input")!;
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
                input,
                "Oldest",
            );
            input.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
        expect(document.querySelector('[data-testid="shared-viewer"]')).toBeNull();
        const messagesBeforeReload = postMessage.mock.calls.length;
        message({ type: "historyState", state });
        expect(document.querySelectorAll('[aria-selected="true"]')).toHaveLength(0);
        expect(postMessage.mock.calls).toHaveLength(messagesBeforeReload);
        message({
            type: "historyDiff",
            requestId: oldRequest,
            data: { leftLabel: "stale-search", segments: [] },
        });
        row(0);
        expect(selection().hashes).toEqual([state.entries[2].hash]);
        expect(document.body.textContent).not.toContain("stale-search");
        const visibleRow = document.querySelector<HTMLElement>('[role="option"]')!;
        act(() => {
            visibleRow.focus();
            visibleRow.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        });
        expect(document.activeElement).toBe(visibleRow);
        button("search");
        expect(document.querySelector("input")).toBeNull();
        expect(document.querySelectorAll('[role="option"]')).toHaveLength(3);
    });
    it("changes branch through the host and disables old rows until the new snapshot", () => {
        message({ type: "historyState", state });
        const select = document.querySelector("select")!;
        act(() => {
            select.value = "main";
            select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        expect(postMessage).toHaveBeenCalledWith({ type: "historyRefresh", ref: "main" });
        expect(document.querySelectorAll('[role="option"]')).toHaveLength(0);
        message({ type: "historyState", state: { ...state, ref: "main" } });
        expect(selection().hashes).toEqual([state.entries[0].hash]);
    });
    it("releases divider pointer capture when resizing is cancelled", () => {
        message({ type: "historyState", state });
        const divider = document.querySelector<HTMLElement>('[role="separator"]')!;
        const setPointerCapture = vi.fn();
        const releasePointerCapture = vi.fn();
        Object.assign(divider, {
            hasPointerCapture: vi.fn(() => true),
            setPointerCapture,
            releasePointerCapture,
        });
        const pointerDown = new Event("pointerdown", { bubbles: true });
        Object.defineProperty(pointerDown, "pointerId", { value: 7 });
        const pointerCancel = new Event("pointercancel", { bubbles: true });
        Object.defineProperty(pointerCancel, "pointerId", { value: 7 });

        act(() => divider.dispatchEvent(pointerDown));
        act(() => divider.dispatchEvent(pointerCancel));

        expect(setPointerCapture).toHaveBeenCalledWith(7);
        expect(releasePointerCapture).toHaveBeenCalledWith(7);
    });
    it("extends keyboard selection, resizes with arrow keys, and preserves selection on more history", () => {
        message({ type: "historyState", state });
        row(0);
        const first = document.querySelector<HTMLElement>('[role="option"]')!;
        act(() => {
            first.focus();
            first.dispatchEvent(
                new KeyboardEvent("keydown", { key: "ArrowDown", shiftKey: true, bubbles: true }),
            );
        });
        expect(selection().hashes).toEqual([state.entries[0].hash, state.entries[1].hash]);
        expect(document.activeElement?.textContent).toContain("Middle");
        message({ type: "historyState", state: { ...state, hasMore: false } });
        expect(selection().hashes).toEqual([state.entries[0].hash, state.entries[1].hash]);
        const divider = document.querySelector('[role="separator"]')!;
        act(() =>
            divider.dispatchEvent(
                new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
            ),
        );
        expect(divider.getAttribute("aria-valuenow")).toBe("43");
    });
    it("keeps the compact controls in the list and hides details until requested", () => {
        message({ type: "historyState", state });
        expect(
            document.querySelector(".file-history-list-panel .file-history-toolbar"),
        ).not.toBeNull();
        expect(
            document.querySelector(
                ".file-history-path, .file-history-columns, .file-history-actions",
            ),
        ).toBeNull();
        expect(document.querySelector(".file-history-details")).toBeNull();
        expect(document.querySelector('[role="option"] time')?.textContent).toBe(
            new Date(state.entries[0].authoredAt).toLocaleString(undefined, {
                year: "2-digit",
                month: "numeric",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
            }),
        );
        button("details");
        expect(document.querySelector(".file-history-details")?.textContent).toContain(
            state.entries[0].hash,
        );
    });
    it("opens revision actions from the row with keyboard focus and preserves disabled multi-selection", () => {
        message({ type: "historyState", state });
        const second = document.querySelectorAll<HTMLElement>('[role="option"]')[1];
        act(() =>
            second.dispatchEvent(
                new MouseEvent("contextmenu", { bubbles: true, clientX: 20, clientY: 50 }),
            ),
        );
        expect(selection().hashes).toEqual([state.entries[1].hash]);
        expect(document.activeElement?.getAttribute("role")).toBe("menuitem");
        act(() =>
            document.activeElement?.dispatchEvent(
                new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
            ),
        );
        expect(document.activeElement?.textContent).toBe("open");
        button("open");
        expect(postMessage).toHaveBeenCalledWith({
            type: "historyAction",
            action: "open",
            hash: state.entries[1].hash,
        });
        expect(document.querySelector('[role="menu"]')).toBeNull();
        expect(document.activeElement).toBe(second);
        row(0, { metaKey: true });
        button("actions");
        expect(document.querySelectorAll('[role="menuitem"][aria-disabled="true"]')).toHaveLength(
            5,
        );
        const before = postMessage.mock.calls.length;
        button("copy");
        expect(postMessage).toHaveBeenCalledTimes(before);
        act(() =>
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
        );
        expect(document.querySelector('[role="menu"]')).toBeNull();
        button("actions");
        const overflow = document.querySelector<HTMLElement>('button[aria-label="actions"]')!;
        act(() => overflow.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
        act(() => overflow.click());
        expect(document.querySelector('[role="menu"]')).toBeNull();
    });
    it("uses graph ref presentation with overflow and only known parent edges", () => {
        message({
            type: "historyState",
            state: {
                ...state,
                entries: state.entries.map((entry, index) => ({
                    ...entry,
                    parents: index === 0 ? [state.entries[1].hash] : [],
                    refs:
                        index === 0
                            ? [
                                  { name: "v1.2.3", kind: "tag" },
                                  { name: "main", kind: "branch" },
                                  { name: "origin/main", kind: "remote" },
                                  { name: "v2", kind: "tag" },
                                  { name: "v3", kind: "tag" },
                              ]
                            : [],
                })),
            },
        });
        const cell = document.querySelector("[data-commit-tooltip]")!;
        expect(cell).not.toBeNull();
        expect(cell.textContent).toBe("Newest2v1.2.3v2+1");
        expect(cell.getAttribute("data-commit-tooltip")).toContain("origin/main");
        expect(cell.getAttribute("data-commit-tooltip")).toContain("v3");
        expect(cell.querySelector('[title="v1.2.3"] svg')).not.toBeNull();
        act(() => cell.dispatchEvent(new MouseEvent("click", { bubbles: true })));
        expect(selection().hashes).toEqual([state.entries[0].hash]);
        expect(document.querySelectorAll(".file-history-graph line")).toHaveLength(2);
        expect(
            document
                .querySelectorAll('[role="option"]')[2]
                .querySelector(".file-history-graph line"),
        ).toBeNull();
    });
});

describe("selection and folder history in the shared window", () => {
    const selectionState: FileHistoryState = {
        ...state,
        ref: "c".repeat(40),
        branches: [],
        hasMore: false,
        labels: { ...labels, lines: "Lines 3–4" },
        scope: { kind: "selection", startLine: 3, endLine: 4, notices: ["Unsaved notice"] },
    };
    const folderState: FileHistoryState = {
        ...state,
        path: "src",
        hasMore: false,
        labels: { ...labels, files: "Changed files", noChanges: "No changes here" },
        scope: { kind: "folder" },
        entries: state.entries.map(
            ({ pathAtRevision: _path, status: _status, ...commit }) => commit,
        ),
    };
    const folderFiles = [
        { path: "src/a.ts", status: "modified" },
        { path: "src/b.ts", previousPath: "src/old.ts", status: "renamed" },
    ];

    it("pins selection history to its lines and shows what it leaves out", () => {
        message({ type: "historyState", state: selectionState });
        expect(document.querySelector("select")).toBeNull();
        expect(document.querySelector('button[aria-label="refresh"]')).toBeNull();
        expect(document.querySelector(".file-history-scope")?.textContent).toBe("Lines 3–4");
        expect(document.querySelector('[role="note"]')?.textContent).toBe("Unsaved notice");
        expect(selection().hashes).toEqual([selectionState.entries[0].hash]);
    });

    it("keeps saying a selection's history was cut short while its previews load or fail", () => {
        const cutShort = "Cut short";
        message({
            type: "historyState",
            state: {
                ...selectionState,
                truncated: true,
                labels: { ...selectionState.labels, truncated: cutShort },
            },
        });
        const notice = () => document.querySelector('[role="note"]')?.textContent;
        expect(notice(), "the cut-short page says so").toContain(cutShort);
        message({
            type: "historyDiff",
            requestId: selection().requestId,
            data: { leftLabel: "a-preview", segments: [] },
        });
        expect(document.body.textContent).toContain("a-preview");
        expect(notice(), "a loaded preview keeps the notice").toContain(cutShort);
        message({ type: "historyDiff", requestId: selection().requestId, error: "No preview" });
        expect(document.querySelector('[role="alert"]')?.textContent).toBe("No preview");
        expect(notice(), "a failed preview keeps the notice").toContain(cutShort);
    });

    it("updates the notices of the shown lines without ending a running read", () => {
        message({ type: "historyState", state: { ...selectionState, hasMore: true } });
        message({ type: "historyLoading", message: "Searching history…", cancellable: true });
        message({
            type: "historyScope",
            scope: { kind: "selection", startLine: 3, endLine: 4, notices: ["Newer notice"] },
        });
        expect(document.querySelector('[role="note"]')?.textContent).toBe("Newer notice");
        expect(document.querySelector(".file-history-progress button")?.textContent).toBe("Cancel");
        expect(document.querySelectorAll('[role="option"]')).toHaveLength(3);
    });

    it("shows cancellable progress before the first page and while loading more", () => {
        message({ type: "historyLoading", message: "Searching history…", cancellable: true });
        expect(document.querySelector('[role="status"]')?.textContent).toContain(
            "Searching history…",
        );
        button("Cancel");
        expect(postMessage).toHaveBeenCalledWith({ type: "historyCancel" });
        message({ type: "historyError", message: "History search cancelled." });
        expect(document.querySelector('[role="alert"]')?.textContent).toBe(
            "History search cancelled.",
        );

        message({ type: "historyState", state: { ...selectionState, hasMore: true } });
        button("more");
        message({ type: "historyLoading", message: "Searching history…", cancellable: true });
        expect(document.querySelectorAll('[role="option"]')).toHaveLength(3);
        expect(document.querySelector(".file-history-more")).toBeNull();
        expect(document.querySelector(".file-history-progress button")?.textContent).toBe("Cancel");
        message({ type: "historyState", state: { ...selectionState, hasMore: true } });
        expect(document.querySelector(".file-history-progress")).toBeNull();
        expect(document.querySelector(".file-history-more")).not.toBeNull();
    });

    it("shows the progress and Cancel of a search started again after a cancelled first one", () => {
        message({ type: "historyLoading", message: "Searching history…", cancellable: true });
        button("Cancel");
        message({ type: "historyError", message: "History search cancelled." });
        message({ type: "historyLoading", message: "Searching again…", cancellable: true });
        expect(
            document.querySelector('[role="status"]')?.textContent,
            "the new search shows its progress",
        ).toContain("Searching again…");
        expect(document.querySelector('[role="alert"]'), "the old cancel is gone").toBeNull();
        button("Cancel");
        expect(postMessage).toHaveBeenLastCalledWith({ type: "historyCancel" });
    });

    it("keeps a preview's error while more history loads beside it", () => {
        message({ type: "historyState", state: { ...selectionState, hasMore: true } });
        message({ type: "historyDiff", requestId: selection().requestId, error: "No preview" });
        message({ type: "historyLoading", message: "Searching history…", cancellable: true });
        expect(document.querySelector('[role="alert"]')?.textContent).toBe("No preview");
    });

    it("lists a folder comparison's files and previews another file of the same comparison", () => {
        message({ type: "historyState", state: folderState });
        const first = selection();
        expect(first.hashes).toEqual([folderState.entries[0].hash]);
        expect(document.querySelector(".file-history-placeholder")?.textContent).toContain(
            "Loading",
        );
        message({
            type: "historyDiff",
            requestId: first.requestId,
            files: folderFiles,
            file: "src/a.ts",
            data: { leftLabel: "a-preview", segments: [] },
        });
        const files = document.querySelectorAll<HTMLElement>(
            '[aria-label="Changed files"] [role="option"]',
        );
        expect([...files].map((file) => file.textContent)).toEqual(["Ma.ts", "Rb.ts← old.ts"]);
        expect(files[0].getAttribute("aria-selected")).toBe("true");
        expect(document.body.textContent).toContain("a-preview");

        act(() => files[1].dispatchEvent(new MouseEvent("click", { bubbles: true })));
        const second = selection() as ReturnType<typeof selection> & { file?: string };
        expect(second).toMatchObject({ hashes: first.hashes, file: "src/b.ts" });
        expect(second.requestId).toBeGreaterThan(first.requestId);
        expect(document.body.textContent).not.toContain("a-preview");
        message({
            type: "historyDiff",
            requestId: first.requestId,
            files: folderFiles,
            file: "src/a.ts",
            data: { leftLabel: "stale-preview", segments: [] },
        });
        expect(document.body.textContent).not.toContain("stale-preview");
        message({
            type: "historyDiff",
            requestId: second.requestId,
            files: folderFiles,
            file: "src/b.ts",
            data: { leftLabel: "b-preview", segments: [] },
        });
        expect(document.body.textContent).toContain("b-preview");
        expect(
            document
                .querySelectorAll('[aria-label="Changed files"] [role="option"]')[1]
                .getAttribute("aria-selected"),
        ).toBe("true");

        button("actions");
        const actions = [...document.querySelectorAll('[role="menuitem"]')].map(
            (item) => item.textContent,
        );
        expect(actions).toEqual(["copy", "affected", "local"]);
    });

    it("says when a folder comparison lists only its first files", () => {
        message({ type: "historyState", state: folderState });
        const notice = () => document.querySelector(".file-history-folder [role='note']");
        message({
            type: "historyDiff",
            requestId: selection().requestId,
            files: folderFiles,
            file: "src/a.ts",
            truncated: true,
            data: { leftLabel: "a-preview", segments: [] },
        });
        // Git's diff.orderFile can reorder a working-tree comparison, so no path order is claimed.
        expect(notice()?.textContent, "a cut list says so").toBe(
            "Only the first 2 files are listed.",
        );
        message({
            type: "historyDiff",
            requestId: selection().requestId,
            files: folderFiles,
            file: "src/a.ts",
            truncated: false,
            data: { leftLabel: "a-preview", segments: [] },
        });
        expect(notice(), "a whole list shows no notice").toBeNull();
    });

    it("mounts only the visible files of a long comparison and keeps keyboard focus on the chosen one", () => {
        message({ type: "historyState", state: folderState });
        const many = Array.from({ length: 10_000 }, (_, index) => ({
            path: `src/f${String(index).padStart(5, "0")}.ts`,
            status: "modified",
        }));
        message({
            type: "historyDiff",
            requestId: selection().requestId,
            files: many,
            file: many[0].path,
            data: { leftLabel: "a-preview", segments: [] },
        });
        const list = document.querySelector<HTMLElement>(
            '[role="listbox"][aria-label="Changed files"]',
        )!;
        const options = () => list.querySelectorAll<HTMLElement>('[role="option"]');
        expect(options().length, "only a window of rows is mounted").toBeLessThan(100);
        expect(options()[0].textContent).toBe("Mf00000.ts");
        expect(options()[0].getAttribute("aria-setsize")).toBe("10000");

        act(() => list.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
        expect(selection()).toMatchObject({ file: "src/f09999.ts" });
        expect(options().length, "still a window after jumping to the end").toBeLessThan(100);
        const focused = document.activeElement as HTMLElement;
        expect(focused.getAttribute("role"), "the last file has focus").toBe("option");
        expect(focused.textContent).toBe("Mf09999.ts");
        expect(focused.getAttribute("aria-selected")).toBe("true");
        expect(focused.getAttribute("aria-posinset")).toBe("10000");

        act(() =>
            focused.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })),
        );
        expect((document.activeElement as HTMLElement).textContent).toBe("Mf09998.ts");
        act(() =>
            (document.activeElement as HTMLElement).dispatchEvent(
                new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
            ),
        );
        expect((document.activeElement as HTMLElement).textContent).toBe("Mf00000.ts");
    });

    /** Lists `count` changed files for the selected commit and returns the file list. */
    function listFiles(count: number): HTMLElement {
        const files = Array.from({ length: count }, (_, index) => ({
            path: `src/f${String(index).padStart(5, "0")}.ts`,
            status: "modified",
        }));
        message({
            type: "historyDiff",
            requestId: selection().requestId,
            files,
            file: files[0].path,
            data: { leftLabel: "a-preview", segments: [] },
        });
        return document.querySelector<HTMLElement>('[role="listbox"][aria-label="Changed files"]')!;
    }

    it("keeps the space of unmounted files inside the scroller, not on it", () => {
        message({ type: "historyState", state: folderState });
        const list = listFiles(10_000);
        // Padding on the scroller would grow it past its max-height and push the viewer away.
        expect(list.style.paddingTop, "the scroller carries no top padding").toBe("");
        expect(list.style.paddingBottom, "the scroller carries no bottom padding").toBe("");
        const rows = list.querySelectorAll<HTMLElement>('[role="option"]');
        const spacers = [...list.querySelectorAll<HTMLElement>('[aria-hidden="true"]')];
        const spacerHeight = spacers.reduce(
            (sum, spacer) => sum + parseFloat(spacer.style.height),
            0,
        );
        const rowHeight = parseFloat(rows[0].style.height);
        expect(rowHeight, "each row sets its own height").toBeGreaterThan(0);
        expect(spacerHeight + rows.length * rowHeight, "spacers and rows span every file").toBe(
            10_000 * rowHeight,
        );
    });

    it("shows the files of a short comparison picked after scrolling a long one", () => {
        message({ type: "historyState", state: folderState });
        const long = listFiles(10_000);
        act(() => long.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
        row(1);
        const short = listFiles(4);
        expect(
            [...short.querySelectorAll('[role="option"]')].map((option) => option.textContent),
            "the short list starts at its first file",
        ).toEqual(["Mf00000.ts", "Mf00001.ts", "Mf00002.ts", "Mf00003.ts"]);
    });

    it("keeps focus in the list when scrolling unmounts the focused file", () => {
        message({ type: "historyState", state: folderState });
        const list = listFiles(10_000);
        act(() => list.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
        expect((document.activeElement as HTMLElement).textContent).toBe("Mf09999.ts");
        act(() => {
            list.scrollTop = 0;
            list.dispatchEvent(new Event("scroll"));
        });
        expect(
            list.querySelector('[aria-posinset="10000"]'),
            "the focused file scrolled out of the window",
        ).toBeNull();
        expect(document.activeElement, "focus moves to the list, not the page").toBe(list);
        // Exactly one tab stop: the list while its chosen file is unmounted, then that file.
        const tabStops = () =>
            [list, ...list.querySelectorAll<HTMLElement>("[tabindex]")].filter(
                (element) => element.getAttribute("tabindex") === "0",
            );
        expect(list.getAttribute("tabindex"), "the list is the tab stop").toBe("0");
        expect(tabStops(), "the only tab stop while the file is away").toEqual([list]);
        act(() => {
            list.scrollTop = 10_000 * 22;
            list.dispatchEvent(new Event("scroll"));
        });
        const chosen = list.querySelector<HTMLElement>('[aria-posinset="10000"]');
        expect(chosen, "the chosen file is back").not.toBeNull();
        expect(list.getAttribute("tabindex"), "the focused list stays focusable").toBe("-1");
        expect(chosen!.getAttribute("tabindex"), "the chosen file is the tab stop").toBe("0");
        expect(tabStops(), "the only tab stop once the file is back").toEqual([chosen]);
    });

    it("keeps focus in the list when the list shrinks and unmounts the focused file", () => {
        let height = 320;
        const original = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!;
        Object.defineProperty(Element.prototype, "clientHeight", {
            configurable: true,
            get(this: Element) {
                return this.classList.contains("file-history-files") ? height : 0;
            },
        });
        const observers: Array<{ callback: () => void; targets: Element[] }> = [];
        vi.stubGlobal(
            "ResizeObserver",
            class {
                targets: Element[] = [];
                constructor(callback: () => void) {
                    observers.push({ callback, targets: this.targets });
                }
                observe(target: Element) {
                    this.targets.push(target);
                }
                disconnect() {}
            },
        );
        try {
            message({ type: "historyState", state: folderState });
            const list = listFiles(10_000);
            act(() =>
                list.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
            );
            // 180px up, the last file sits in the overscan below the visible rows.
            act(() => {
                list.scrollTop = 10_000 * 22 - 320 - 180;
                list.dispatchEvent(new Event("scroll"));
            });
            expect((document.activeElement as HTMLElement).textContent).toBe("Mf09999.ts");
            height = 208;
            act(() =>
                observers.filter((o) => o.targets.includes(list)).forEach((o) => o.callback()),
            );
            expect(
                list.querySelector('[aria-posinset="10000"]'),
                "the smaller list unmounts the focused file",
            ).toBeNull();
            expect(document.activeElement, "focus moves to the list, not the page").toBe(list);
            act(() =>
                list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })),
            );
            expect(selection(), "arrow keys still move through the files").toMatchObject({
                file: "src/f09998.ts",
            });
        } finally {
            vi.unstubAllGlobals();
            Object.defineProperty(Element.prototype, "clientHeight", original);
        }
    });

    it("sets the file row height only where the list measures it", () => {
        const css = readFileSync(
            resolve(__dirname, "../../../src/webviews/react/file-history/file-history.css"),
            "utf8",
        );
        const rule = /\.file-history-file\s*\{([^}]*)\}/.exec(css)?.[1];
        expect(rule, ".file-history-file is styled").toBeDefined();
        // The windowing math uses the row height; a second copy in CSS could drift from it.
        expect(rule, "no CSS height to drift from the list's row height").not.toMatch(
            /(^|[;\s])height\s*:/,
        );
    });

    it("says when a folder comparison changed no files under the folder", () => {
        message({ type: "historyState", state: folderState });
        message({ type: "historyDiff", requestId: selection().requestId, files: [] });
        expect(document.body.textContent).toContain("No changes here");
        expect(document.querySelector('[data-testid="shared-viewer"]')).toBeNull();
    });
});
