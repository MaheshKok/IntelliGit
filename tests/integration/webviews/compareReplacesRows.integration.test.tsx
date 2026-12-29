// @vitest-environment jsdom

// #594: opening, swapping or closing a comparison names the new side in the banner at once, while
// its commits are still being read. The rows of the previous side must not stay under that banner,
// where they could be paged or cherry-picked; a count update alone keeps them.

import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

const COMMIT_ROW = "div[style*='cursor: pointer']";
const postMessage = vi.fn();
let unmount = (): void => undefined;

function receive(data: Record<string, unknown>): void {
    act(() => {
        window.dispatchEvent(new MessageEvent("message", { data }));
    });
}

function showCommits(...messages: string[]): void {
    receive({
        type: "loadCommits",
        append: false,
        hasMore: true,
        unpushedHashes: [],
        commits: messages.map((message, index) => {
            const hash = String(index + 1).repeat(40);
            return {
                hash,
                shortHash: hash.slice(0, 7),
                message,
                author: "T",
                email: "t@example.com",
                date: "2026-12-23T12:00:00.000Z",
                parentHashes: [],
                refs: [],
            };
        }),
    });
}

function showCompare(direction: "selected" | "current", reloads: boolean): void {
    receive({
        type: "setCompare",
        compare: {
            selected: "feature",
            selectedIsRemote: false,
            current: "main",
            direction,
            view: "log",
            count: { kind: "counted", selected: 1, current: 1 },
            boundary: [],
        },
        reloads,
    });
}

function rows(): string[] {
    return [...document.querySelectorAll<HTMLElement>(COMMIT_ROW)]
        .map((row) => row.textContent ?? "")
        .filter((text) => /commit/.test(text));
}

beforeAll(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe = vi.fn();
            unobserve = vi.fn();
            disconnect = vi.fn();
        },
    );
    vi.stubGlobal("matchMedia", () => ({
        matches: false,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    }));
});

beforeEach(() => {
    vi.resetModules();
    postMessage.mockClear();
    document.body.innerHTML = '<div id="root"></div>';
    vi.stubGlobal("acquireVsCodeApi", () => ({
        postMessage,
        getState: () => ({}),
        setState: vi.fn(),
    }));
    installWebviewI18n();
    // The IntelliGit tab mounts itself; its root is kept here so each test can unmount it.
    vi.doMock("react-dom/client", async (original) => {
        const { createRoot } = await original<typeof import("react-dom/client")>();
        return {
            createRoot: (container: HTMLElement) => {
                const root = createRoot(container);
                unmount = () => root.unmount();
                return { render: (page: ReactNode) => root.render(page) };
            },
        };
    });
});

afterEach(() => act(() => unmount()));

const mount = {
    async "the Git log"(): Promise<void> {
        const { createRoot } = await import("react-dom/client");
        const { CommitGraphPanel } = await import("../../../src/webviews/react/CommitGraphPanel");
        const root = createRoot(document.getElementById("root")!);
        act(() => root.render(createElement(CommitGraphPanel, { vscode: acquireVsCodeApi() })));
        await flush();
    },
    async "the IntelliGit tab"(): Promise<void> {
        await act(async () => {
            await import("../../../src/webviews/react/UndockedApp");
        });
        await flush();
        receive({
            type: "repositories",
            repositories: [{ root: "/A", label: "A" }],
            selectedRepositoryRoot: "/A",
        });
    },
};

describe.each(Object.keys(mount) as (keyof typeof mount)[])("A comparison in %s", (view) => {
    beforeEach(() => mount[view]());

    it("drops the old rows when it opens, swaps or closes, and keeps them on a count update", async () => {
        showCommits("a commit of the log");
        await flush();
        expect(rows()).toEqual(["a commit of the log"]);

        showCompare("current", true);
        await flush();
        expect(rows(), "opened: the log's rows are gone").toEqual([]);
        showCommits("a commit only main has");
        await flush();
        showCompare("current", false);
        await flush();
        expect(rows(), "a count update keeps the rows").toEqual(["a commit only main has"]);

        showCompare("selected", true);
        await flush();
        expect(rows(), "swapped: main's rows are not offered for cherry-pick").toEqual([]);
        expect(document.body.textContent).not.toContain("Loading more");

        receive({ type: "setCompare", compare: null, reloads: true });
        await flush();
        expect(rows(), "closed").toEqual([]);
    });
});
