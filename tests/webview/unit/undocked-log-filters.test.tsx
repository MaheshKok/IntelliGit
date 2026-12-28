// @vitest-environment jsdom

// The IntelliGit tab keeps the host's filter epoch across a repository switch: the epoch belongs to
// the host's view, which posts it before it names the new repository. On a failed read it keeps or
// clears its rows by the page the host says failed.

import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, initReactDomTestEnvironment } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

initReactDomTestEnvironment();

interface ListProps {
    commits?: { hash: string }[];
    unpushedHashes?: Set<string>;
    onLoadMore?: () => void;
    logFiltersEpoch?: number;
    logFiltersDisabled?: boolean;
    onLogFiltersChange?: (filters: unknown) => void;
}

const list = vi.hoisted(() => ({ props: undefined as ListProps | undefined }));

beforeEach(() => {
    vi.resetModules();
    document.body.replaceChildren();
    list.props = undefined;
    vi.doMock("../../../src/webviews/react/BranchColumn", () => ({
        BranchColumn: () => <div>Branches</div>,
    }));
    vi.doMock("../../../src/webviews/react/CommitList", () => ({
        CommitList: (props: ListProps) => {
            list.props = props;
            return <div>Graph</div>;
        },
    }));
    vi.doMock("../../../src/webviews/react/commit-info/CommitInfoPane", () => ({
        CommitInfoPane: () => <div>Info</div>,
    }));
    vi.doMock("../../../src/webviews/react/commit-panel/components/TabBar", () => ({
        TabBar: ({ commitContent }: { commitContent: React.ReactNode }) => (
            <div>{commitContent}</div>
        ),
    }));
    vi.doMock("../../../src/webviews/react/commit-panel/components/CommitTab", () => ({
        CommitTab: () => <div>Commit</div>,
    }));
    vi.doMock("../../../src/webviews/react/commit-panel/components/StashTab", () => ({
        StashTab: () => <div>Stash</div>,
    }));
});

afterEach(() => {
    vi.doUnmock("../../../src/webviews/react/BranchColumn");
    vi.doUnmock("../../../src/webviews/react/CommitList");
    vi.doUnmock("../../../src/webviews/react/commit-info/CommitInfoPane");
    vi.doUnmock("../../../src/webviews/react/commit-panel/components/TabBar");
    vi.doUnmock("../../../src/webviews/react/commit-panel/components/CommitTab");
    vi.doUnmock("../../../src/webviews/react/commit-panel/components/StashTab");
});

async function mountUndocked() {
    const root = document.createElement("div");
    root.id = "root";
    document.body.appendChild(root);
    const api = { postMessage: vi.fn(), getState: vi.fn(() => ({})), setState: vi.fn() };
    Object.defineProperty(globalThis, "acquireVsCodeApi", {
        configurable: true,
        value: vi.fn(() => api),
    });
    installWebviewI18n();
    await act(async () => {
        await import("../../../src/webviews/react/UndockedApp");
    });
    await flush();
    return api;
}

function send(data: unknown): void {
    act(() => window.dispatchEvent(new MessageEvent("message", { data })));
}

const none = { authors: [], me: false, date: null, paths: [] };
const repositories = [
    { root: "/repo-a", label: "A", kind: "repository" },
    { root: "/repo-b", label: "B", kind: "repository" },
];

describe("IntelliGit tab log filters", () => {
    it("keep the host's epoch across a repository switch, in the host's own post order", async () => {
        const api = await mountUndocked();
        send({ type: "repositories", repositories, selectedRepositoryRoot: "/repo-a" });
        send({ type: "logFilters", filters: none, epoch: 0 });
        expect(list.props?.logFiltersEpoch).toBe(0);

        // UndockedViewProvider.setActiveRepositoryRoot resets the filters, then names B.
        send({ type: "logFilters", filters: none, epoch: 1 });
        send({ type: "repositories", repositories, selectedRepositoryRoot: "/repo-b" });
        expect(list.props?.logFiltersEpoch, "the buttons wait for an epoch").toBe(1);
        expect(list.props?.logFiltersDisabled).toBe(false);

        api.postMessage.mockClear();
        act(() => list.props?.onLogFiltersChange?.({ ...none, me: true }));
        expect(api.postMessage).toHaveBeenCalledWith({
            type: "setLogFilters",
            filters: { ...none, me: true },
            epoch: 1,
        });
    });

    function row(hash: string) {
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

    async function listed() {
        await mountUndocked();
        send({ type: "repositories", repositories, selectedRepositoryRoot: "/repo-a" });
        send({ type: "logFilters", filters: none, epoch: 0 });
        send({
            type: "loadCommits",
            append: false,
            hasMore: true,
            commits: [row("c1"), row("c2")],
        });
    }

    const shown = () => list.props?.commits?.map((commit) => commit.hash);
    const authors = Array.from({ length: 21 }, (_, index) => `author ${index}`);

    it("keep the rows when more rows fail after a filter the host refused", async () => {
        await listed();
        act(() => list.props!.onLoadMore!());
        act(() => list.props!.onLogFiltersChange!({ ...none, authors }));
        // Too many authors: the host refuses and posts what still holds; nothing is reloaded.
        send({ type: "logFilters", filters: none, epoch: 0 });
        send({ type: "loadError", message: "boom", append: true });
        expect(shown()).toEqual(["c1", "c2"]);
    });

    it("clear the unfiltered rows when the filtered first page fails after a scroll", async () => {
        await listed();
        const lastWeek = { ...none, date: { kind: "preset", preset: "last7Days" } };
        act(() => list.props!.onLogFiltersChange!(lastWeek));
        send({ type: "logFilters", filters: lastWeek, epoch: 0 });
        // A scroll to the bottom before the first page: the host ignores it.
        act(() => list.props!.onLoadMore!());
        send({ type: "loadError", message: "boom", append: false });
        expect(shown(), "rows listed without the filter that is set").toEqual([]);
    });

    it("keep the unpushed marks when a scroll is answered with no rows", async () => {
        await mountUndocked();
        send({ type: "repositories", repositories, selectedRepositoryRoot: "/repo-a" });
        send({ type: "logFilters", filters: none, epoch: 0 });
        send({
            type: "loadCommits",
            append: false,
            hasMore: true,
            commits: [row("c1"), row("c2")],
            unpushedHashes: ["c1"],
        });
        act(() => list.props!.onLoadMore!());
        // UndockedViewProvider.loadMore answers a scroll it cannot page yet with no rows.
        send({
            type: "loadCommits",
            append: true,
            hasMore: false,
            commits: [],
            unpushedHashes: [],
        });
        expect(shown()).toEqual(["c1", "c2"]);
        const unpushed = list.props?.unpushedHashes?.has("c1") ?? false;
        expect(unpushed, "c1 is shown as pushed").toBe(true);
        const { getCommitMenuItems } =
            await import("../../../src/webviews/react/commit-list/commitMenu");
        const undo = getCommitMenuItems(row("c1"), unpushed, true).find(
            (item) => item.action === "undoCommit",
        );
        expect(undo?.disabled).toBe(false);

        // A page with rows still says which are unpushed now.
        send({
            type: "loadCommits",
            append: true,
            hasMore: false,
            commits: [row("c3")],
            unpushedHashes: [],
        });
        expect(list.props?.unpushedHashes?.size).toBe(0);
    });
});
