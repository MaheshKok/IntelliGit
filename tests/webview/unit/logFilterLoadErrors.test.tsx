// @vitest-environment jsdom

// The bottom Git log keeps or clears its rows on a failed read by the page the host says failed,
// never by its own guess of whether more rows were loading.

import React, { act } from "react";
import { ChakraProvider } from "@chakra-ui/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Commit } from "../../../src/types";
import {
    EMPTY_LOG_FILTERS,
    type CommitLogFilters,
} from "../../../src/webviews/protocol/logFilters";
import { CommitGraphPanel } from "../../../src/webviews/react/CommitGraphPanel";
import theme from "../../../src/webviews/react/commit-panel/theme";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

interface ListProps {
    commits: Commit[];
    onLoadMore: () => void;
    onLogFiltersChange?: (filters: CommitLogFilters) => void;
}

const list = vi.hoisted(() => ({ props: undefined as ListProps | undefined }));

vi.mock("../../../src/webviews/react/shared/vscodeApi", () => ({
    getVsCodeApi: () => ({ postMessage: vi.fn(), getState: () => undefined, setState: vi.fn() }),
}));
vi.mock("../../../src/webviews/react/CommitList", () => ({
    CommitList: (props: ListProps) => {
        list.props = props;
        return null;
    },
}));

initReactDomTestEnvironment();
installWebviewI18n();

beforeEach(() => {
    list.props = undefined;
});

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

function fromHost(data: Record<string, unknown>): void {
    act(() => {
        window.dispatchEvent(new MessageEvent("message", { data }));
    });
}

function mountPanel() {
    const postMessage = vi.fn();
    const mounted = mount(
        <ChakraProvider theme={theme}>
            <CommitGraphPanel
                vscode={{ postMessage, getState: () => undefined, setState: vi.fn() } as never}
                sendReady={false}
            />
        </ChakraProvider>,
    );
    fromHost({ type: "logFilters", filters: EMPTY_LOG_FILTERS, epoch: 0 });
    fromHost({
        type: "loadCommits",
        append: false,
        hasMore: true,
        commits: [commit("c1"), commit("c2")],
    });
    return { ...mounted, postMessage };
}

const shown = () => list.props?.commits.map((row) => row.hash);
const authors = Array.from({ length: 21 }, (_, index) => `author ${index}`);

describe("bottom Git log on a failed read", () => {
    it("keeps the rows when more rows fail after a filter the host refused", () => {
        const { root, container } = mountPanel();
        act(() => list.props!.onLoadMore());
        act(() => list.props!.onLogFiltersChange!({ ...EMPTY_LOG_FILTERS, authors }));
        // Too many authors: the host refuses and posts what still holds; nothing is reloaded.
        fromHost({ type: "logFilters", filters: EMPTY_LOG_FILTERS, epoch: 0 });
        fromHost({ type: "loadError", message: "boom", append: true });
        expect(shown()).toEqual(["c1", "c2"]);
        unmount(root, container);
    });

    it("clears the unfiltered rows when the filtered first page fails after a scroll", () => {
        const { root, container } = mountPanel();
        const lastWeek = {
            ...EMPTY_LOG_FILTERS,
            date: { kind: "preset", preset: "last7Days" },
        } as CommitLogFilters;
        act(() => list.props!.onLogFiltersChange!(lastWeek));
        fromHost({ type: "logFilters", filters: lastWeek, epoch: 0 });
        // A scroll to the bottom before the first page: the host ignores it.
        act(() => list.props!.onLoadMore());
        fromHost({ type: "loadError", message: "boom", append: false });
        expect(shown(), "rows listed without the filter that is set").toEqual([]);
        unmount(root, container);
    });
});
