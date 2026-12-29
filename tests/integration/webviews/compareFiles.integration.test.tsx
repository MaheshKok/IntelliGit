// @vitest-environment jsdom

// "Compare with Current" → Files in both graph webviews: the tabs address every request to the
// compared repository, the Files view asks for its list only once shown, its rows open a diff of
// the list they came from, and the Log comes back with its rows when the Log tab is picked.

import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

const postMessage = vi.fn();
let unmount = (): void => undefined;

function receive(data: Record<string, unknown>): void {
    act(() => {
        window.dispatchEvent(new MessageEvent("message", { data }));
    });
}

function showCompare(view: "log" | "files", repoKey: string | undefined): void {
    receive({
        type: "setCompare",
        compare: {
            selected: "feature",
            selectedIsRemote: false,
            current: "main",
            direction: "selected",
            view,
            count: { kind: "counted", selected: 1, current: 0 },
            boundary: [],
        },
        reloads: false,
        ...(repoKey === undefined ? {} : { repoKey }),
    });
}

function showCommit(message: string): void {
    const hash = "1".repeat(40);
    receive({
        type: "loadCommits",
        append: false,
        hasMore: false,
        unpushedHashes: [],
        commits: [
            {
                hash,
                shortHash: hash.slice(0, 7),
                message,
                author: "T",
                email: "t@example.com",
                date: "2026-12-23T12:00:00.000Z",
                parentHashes: [],
                refs: [],
            },
        ],
    });
}

function posted(type: string): Record<string, unknown>[] {
    return postMessage.mock.calls
        .map(([message]) => message as Record<string, unknown>)
        .filter((message) => message.type === type);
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

/** Each webview mounts, and names the repository the host checks requests against. */
const mount = {
    async "the Git log"(): Promise<string | undefined> {
        const { createRoot } = await import("react-dom/client");
        const { CommitGraphPanel } = await import("../../../src/webviews/react/CommitGraphPanel");
        const root = createRoot(document.getElementById("root")!);
        act(() => root.render(createElement(CommitGraphPanel, { vscode: acquireVsCodeApi() })));
        await flush();
        return "/docked";
    },
    async "the IntelliGit tab"(): Promise<string | undefined> {
        await act(async () => {
            await import("../../../src/webviews/react/UndockedApp");
        });
        await flush();
        receive({
            type: "repositories",
            repositories: [{ root: "/A", label: "A" }],
            selectedRepositoryRoot: "/A",
        });
        return "/A";
    },
};

describe.each(Object.keys(mount) as (keyof typeof mount)[])("Compare Files in %s", (surface) => {
    let repository: string | undefined;
    beforeEach(async () => {
        repository = await mount[surface]();
    });

    it("switches to Files, lists and opens a file, and returns to the Log's rows", async () => {
        showCommit("a commit only feature has");
        showCompare("log", surface === "the Git log" ? repository : undefined);
        await flush();
        expect(posted("requestCompareFiles")).toEqual([]);

        const filesTab = document.querySelector<HTMLButtonElement>(
            '[data-testid="commit-compare-view-files"]',
        )!;
        act(() => filesTab.click());
        expect(posted("showCompareView")).toEqual([
            { type: "showCompareView", view: "files", repositoryRoot: repository },
        ]);
        // Nothing changes until the host echoes the view.
        expect(document.querySelector('[data-testid="commit-compare-files"]')).toBeNull();

        showCompare("files", surface === "the Git log" ? repository : undefined);
        await flush();
        expect(posted("requestCompareFiles")).toEqual([
            { type: "requestCompareFiles", repositoryRoot: repository },
        ]);
        receive({
            type: "setCompareFiles",
            generation: 7,
            direction: "selected",
            files: {
                kind: "listed",
                base: "2".repeat(40),
                files: [{ path: "docs/guide.md", status: "A" }],
                truncated: false,
                limit: 10_000,
                renameDetectionSkipped: false,
                icons: [],
                folderIconsByName: {},
            },
        });
        await flush();
        const file = document.querySelector<HTMLElement>(
            '[data-compare-file-path="docs/guide.md"]',
        )!;
        expect(file).not.toBeNull();
        act(() => {
            file.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        });
        expect(posted("openCompareFile")).toEqual([
            {
                type: "openCompareFile",
                generation: 7,
                path: "docs/guide.md",
                repositoryRoot: repository,
            },
        ]);

        showCompare("log", surface === "the Git log" ? repository : undefined);
        await flush();
        expect(document.querySelector('[data-testid="commit-compare-files"]')).toBeNull();
        expect(document.body.textContent).toContain("a commit only feature has");
    });
});
