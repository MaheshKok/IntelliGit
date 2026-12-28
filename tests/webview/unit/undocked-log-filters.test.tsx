// @vitest-environment jsdom

// The IntelliGit tab keeps the host's filter epoch across a repository switch: the epoch belongs to
// the host's view, which posts it before it names the new repository.

import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, initReactDomTestEnvironment } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

initReactDomTestEnvironment();

interface ListProps {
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
});
