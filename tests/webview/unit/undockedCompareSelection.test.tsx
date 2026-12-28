// @vitest-environment jsdom

// The undocked view selects the first row after a comparison opens, swaps or closes, like the
// docked Git log; a count update alone keeps the selection.

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Commit } from "../../../src/types";

const postMessage = vi.hoisted(() => vi.fn());
vi.mock("../../../src/webviews/react/shared/vscodeApi", () => ({
    getVsCodeApi: () => ({ postMessage, getState: () => undefined, setState: vi.fn() }),
}));

import { useUnifiedMessages } from "../../../src/webviews/react/undocked/useUnifiedMessages";

beforeAll(() => {
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
        value: true,
        configurable: true,
    });
});

function commit(hash: string): Commit {
    return {
        hash,
        shortHash: hash,
        message: hash,
        author: "A",
        email: "a@example.test",
        date: "2026-01-01T00:00:00Z",
        parentHashes: [],
        refs: [],
    };
}

const COMPARE = {
    selected: "feature",
    selectedIsRemote: false,
    current: "main",
    direction: "selected",
    count: { kind: "counting" },
    boundary: [],
};

function Harness({
    graphDispatch,
    loadingMore = { current: false },
}: {
    graphDispatch: (action: unknown) => void;
    loadingMore?: { current: boolean };
}): null {
    useUnifiedMessages({
        graphDispatch,
        cpDispatch: vi.fn(),
        applyCommitPanelAction: vi.fn(),
        cpStateRef: { current: {} as never },
        loadingMore,
        selectedHash: "bb22",
        selectedRepositoryRoot: "/repo",
        setRepositories: vi.fn(),
        setSelectedRepositoryRoot: vi.fn(),
        markWidthsHydrated: vi.fn(),
        setSectionWidths: vi.fn(),
        layoutRef: { current: null },
        setCommitPanelPosition: vi.fn(),
        setViewVisible: vi.fn(),
        onShowRebaseDialog: vi.fn(),
    });
    return null;
}

function post(data: unknown): void {
    act(() => {
        window.dispatchEvent(new MessageEvent("message", { data }));
    });
}

describe("undocked comparison selection", () => {
    it.each([
        [true, "aa11"],
        [false, "bb22"],
    ])(
        "selects the first row only when a comparison reloads (reloads=%s)",
        async (reloads, expected) => {
            const host = document.createElement("div");
            document.body.appendChild(host);
            const root = createRoot(host);
            const graphDispatch = vi.fn();
            postMessage.mockClear();
            try {
                await act(async () => {
                    root.render(<Harness graphDispatch={graphDispatch} />);
                });
                post({ type: "setCompare", compare: COMPARE, reloads });
                expect(graphDispatch).toHaveBeenCalledWith({
                    type: "setCompare",
                    compare: COMPARE,
                    reloads,
                });
                post({
                    type: "loadCommits",
                    append: false,
                    hasMore: false,
                    commits: [commit("aa11"), commit("bb22")],
                });
                expect(graphDispatch).toHaveBeenCalledWith(
                    expect.objectContaining({ type: "loadCommits", selectedHash: expected }),
                );
                if (reloads) {
                    expect(postMessage).toHaveBeenCalledWith({
                        type: "selectCommit",
                        hash: "aa11",
                    });
                } else {
                    expect(postMessage).not.toHaveBeenCalledWith(
                        expect.objectContaining({ type: "selectCommit" }),
                    );
                }
            } finally {
                await act(async () => {
                    root.unmount();
                });
                host.remove();
            }
        },
    );
});

describe("undocked log filters", () => {
    it("takes the log filters the host applies", async () => {
        const host = document.createElement("div");
        document.body.appendChild(host);
        const root = createRoot(host);
        const graphDispatch = vi.fn();
        const filters = {
            authors: [],
            me: false,
            date: { kind: "preset", preset: "last24Hours" },
            paths: [],
        };
        try {
            await act(async () => {
                root.render(<Harness graphDispatch={graphDispatch} />);
            });
            post({ type: "logFilters", filters });
            expect(graphDispatch).toHaveBeenCalledWith({ type: "setLogFilters", filters });
        } finally {
            await act(async () => {
                root.unmount();
            });
            host.remove();
        }
    });

    it("keeps more of the list on a failed read when the post reloads nothing", async () => {
        const host = document.createElement("div");
        document.body.appendChild(host);
        const root = createRoot(host);
        const graphDispatch = vi.fn();
        // A page of more rows is loading, as after a scroll.
        const loadingMore = { current: true };
        const filters = { authors: [], me: false, date: null, paths: [] };
        try {
            await act(async () => {
                root.render(<Harness graphDispatch={graphDispatch} loadingMore={loadingMore} />);
            });
            // The host refusing a request, or failing to read "me", re-posts what holds.
            post({ type: "logFilters", filters, epoch: 0 });
            post({ type: "loadError", message: "boom" });
            expect(graphDispatch).toHaveBeenLastCalledWith({
                type: "loadError",
                clearCommits: false,
            });
        } finally {
            await act(async () => {
                root.unmount();
            });
            host.remove();
        }
    });
});
