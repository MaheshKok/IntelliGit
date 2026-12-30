// @vitest-environment jsdom

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ChakraProvider } from "@chakra-ui/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

let reactRoot: Root | undefined;
let postMessage: ReturnType<typeof vi.fn>;

function setupRoot(): HTMLElement {
    document.body.innerHTML = "";
    const root = document.createElement("div");
    root.id = "root";
    document.body.appendChild(root);
    return root;
}

async function render(element: React.ReactElement): Promise<void> {
    const rootElement = document.getElementById("root");
    if (!rootElement) throw new Error("Missing root");
    await act(async () => {
        reactRoot = createRoot(rootElement);
        reactRoot.render(element);
        await Promise.resolve();
    });
}

function click(element: Element | null): void {
    if (!element) throw new Error("Missing clickable element");
    act(() => {
        element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
}

beforeAll(() => {
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
        value: true,
        configurable: true,
    });
    Object.defineProperty(window, "matchMedia", {
        value: vi.fn().mockImplementation((query: string) => ({
            matches: false,
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        })),
        configurable: true,
    });
});

beforeEach(() => {
    reactRoot = undefined;
    vi.clearAllMocks();
    vi.resetModules();
    postMessage = vi.fn();
    setupRoot();
});

afterEach(() => {
    if (!reactRoot) return;
    act(() => {
        reactRoot?.unmount();
    });
    reactRoot = undefined;
});

describe("undocked repository selector", () => {
    it("tags mutation messages with the repository that rendered their callbacks", async () => {
        vi.doMock("../../../src/webviews/react/shared/vscodeApi", () => ({
            getVsCodeApi: () => ({ postMessage }),
        }));
        const { useUndockedActions } =
            await import("../../../src/webviews/react/undocked/useUndockedActions");
        let actions: ReturnType<typeof useUndockedActions> | undefined;
        let selectRoot: React.Dispatch<React.SetStateAction<string>> | undefined;
        function Harness(): React.ReactElement {
            const [root, setRoot] = React.useState("/repo-a");
            selectRoot = setRoot;
            actions = useUndockedActions({
                graphDispatch: vi.fn(),
                cpDispatch: vi.fn(),
                loadingMore: { current: false },
                commitMessage: "",
                isAmend: false,
                generation: { status: "idle" },
                hasCommits: true,
                wholeIndexOperationInProgress: false,
                checkedPaths: new Set(),
                selectedRepositoryRoot: root,
                shouldPublishBranch: false,
                logFiltersEpoch: 4,
            });
            return <div />;
        }
        await render(<Harness />);
        const old = actions!;
        act(() => selectRoot!("/repo-b"));
        actions!.handleBranchAction(
            "mergeIntoCurrent",
            { name: "origin/topic", isRemote: true },
            "release",
        );
        old.handleBranchAction("updateBranch", { name: "main", isRemote: false }, "main");
        expect(postMessage).toHaveBeenNthCalledWith(1, {
            type: "branchAction",
            action: "mergeIntoCurrent",
            branchName: "origin/topic",
            isRemote: true,
            seenCurrentBranch: "release",
            repositoryRoot: "/repo-b",
        });
        expect(postMessage).toHaveBeenNthCalledWith(2, {
            type: "branchAction",
            action: "updateBranch",
            branchName: "main",
            isRemote: false,
            seenCurrentBranch: "main",
            repositoryRoot: "/repo-a",
        });
        for (const [source, repositoryRoot] of [
            [old, "/repo-a"],
            [actions!, "/repo-b"],
        ] as const) {
            postMessage.mockClear();
            source.handleWorktreeAction("lock", "/linked");
            source.handleCommitAction("revertCommit", "a".repeat(40));
            source.handleCommit();
            source.handlePush();
            source.handleForcePush();
            source.handleFetch();
            source.handlePull();
            source.handleSync();
            const filters = { authors: [], me: false, date: null, paths: ["src"] };
            source.handleLogFilters(filters);
            source.handlePickLogPaths();
            expect(postMessage).toHaveBeenCalledTimes(10);
            const messages = postMessage.mock.calls.map(([message]) => message);
            for (const message of messages.slice(0, -2))
                expect(message).toMatchObject({ repositoryRoot });
            // Filter requests carry the host's epoch instead, which a repository switch advances.
            expect(messages.slice(-2)).toEqual([
                { type: "setLogFilters", filters, epoch: 4 },
                { type: "pickLogPaths", epoch: 4 },
            ]);
        }
    });

    it("renders known repositories and emits the selected root", async () => {
        const onSelectRepository = vi.fn();
        const { RepositoryColumn } =
            await import("../../../src/webviews/react/undocked/RepositoryColumn");

        await render(
            <ChakraProvider>
                <RepositoryColumn
                    width={168}
                    repositories={[
                        { root: "/repo-a", label: "Repo A" },
                        { root: "/repo-b", label: "Repo B" },
                    ]}
                    selectedRepositoryRoot="/repo-a"
                    onSelectRepository={onSelectRepository}
                />
            </ChakraProvider>,
        );

        const rows = document.querySelectorAll('[data-testid="undocked-repository-row"]');
        expect(rows).toHaveLength(2);
        expect(rows[0]?.textContent).toContain("Repo A");
        expect(rows[0]?.getAttribute("aria-current")).toBe("true");

        click(document.querySelector('[data-repository-root="/repo-b"]'));

        expect(onSelectRepository).toHaveBeenCalledWith("/repo-b");
    });

    it("posts selectRepository and clears selected-repository webview state", async () => {
        vi.doMock("../../../src/webviews/react/shared/vscodeApi", () => ({
            getVsCodeApi: () => ({
                postMessage,
            }),
        }));
        const { useUndockedActions } =
            await import("../../../src/webviews/react/undocked/useUndockedActions");
        const graphDispatch = vi.fn();
        const cpDispatch = vi.fn();
        const loadingMore = { current: true };

        function Harness(): React.ReactElement {
            const actions = useUndockedActions({
                graphDispatch,
                cpDispatch,
                loadingMore,
                commitChecks: new Map(),
                commitMessage: "",
                isAmend: false,
                generation: { status: "idle" },
                hasCommits: false,
                wholeIndexOperationInProgress: false,
                checkedPaths: new Set(),
                selectedRepositoryRoot: "/repo-a",
                shouldPublishBranch: false,
            });
            return (
                <button
                    id="select-repository"
                    type="button"
                    onClick={() => actions.handleSelectRepository("/repo-b")}
                />
            );
        }

        await render(<Harness />);
        click(document.getElementById("select-repository"));

        expect(loadingMore.current).toBe(false);
        expect(graphDispatch).toHaveBeenCalledWith({ type: "resetRepository" });
        expect(cpDispatch).toHaveBeenCalledWith({ type: "RESET_REPOSITORY" });
        expect(postMessage).toHaveBeenCalledWith({
            type: "selectRepository",
            repositoryRoot: "/repo-b",
        });
    });

    // Proof of safety (#456 item 3): the undocked clear names no repository, and needs none. The
    // switch that precedes it retires the old repository's bisect and empties its rows, so a reply
    // of the old run arriving between the clear and the next page shows nowhere.
    it("a bisect reply of the old repository shows nowhere between the clear and the next page", async () => {
        vi.doMock("../../../src/webviews/react/shared/vscodeApi", () => ({
            getVsCodeApi: () => ({ postMessage, getState: vi.fn(), setState: vi.fn() }),
        }));
        const { useUnifiedMessages } =
            await import("../../../src/webviews/react/undocked/useUnifiedMessages");
        const { startCiBisect, useCiBisect } =
            await import("../../../src/webviews/react/commit-info/checks/ciBisect");
        const graphDispatch = vi.fn();
        const params = {
            graphDispatch,
            cpDispatch: vi.fn(),
            applyCommitPanelAction: vi.fn(),
            cpStateRef: { current: {} as never },
            loadingMore: { current: false },
            setRepositories: vi.fn(),
            setSelectedRepositoryRoot: vi.fn(),
            markWidthsHydrated: vi.fn(),
            setSectionWidths: vi.fn(),
            layoutRef: { current: null },
            setCommitPanelPosition: vi.fn(),
            setViewVisible: vi.fn(),
            onShowRebaseDialog: vi.fn(),
        };
        const shown: Record<string, string | undefined> = {};
        function Probe({ repoKey }: { repoKey: string }): null {
            shown[repoKey] = useCiBisect(repoKey)?.status;
            return null;
        }
        function Harness(): React.ReactElement {
            useUnifiedMessages({
                ...params,
                selectedHash: null,
                selectedRepositoryRoot: "/repo-a",
            });
            return (
                <>
                    <Probe repoKey="/repo-a" />
                    <Probe repoKey="/repo-b" />
                </>
            );
        }
        const send = (data: unknown): void =>
            act(() => {
                window.dispatchEvent(new MessageEvent("message", { data }));
            });
        await render(<Harness />);
        act(() => startCiBisect("/repo-a", [{ hash: "a".repeat(40), parents: [] }]));
        const requestId = (postMessage.mock.calls.at(-1)?.[0] as { requestId: number }).requestId;
        const progress = { type: "ciBisectProgress", requestId, repoKey: "/repo-a", done: 1 };
        send({ ...progress, total: 2 });
        expect(shown["/repo-a"], "the control: A's run shows A's replies").toBe("running");

        const repositories = [
            { root: "/repo-a", label: "A" },
            { root: "/repo-b", label: "B" },
        ];
        send({ type: "repositories", repositories, selectedRepositoryRoot: "/repo-b" });
        send({ type: "clearCommitDetail", loading: true });
        send({ ...progress, total: 1, stopped: true });

        expect(shown, "no pane shows the old repository's run after the clear").toEqual({
            "/repo-a": undefined,
            "/repo-b": undefined,
        });
        const actions = graphDispatch.mock.calls.map(([action]) => action as { type: string });
        expect(
            actions.map(({ type }) => type),
            "the switch emptied the old rows before the clear",
        ).toEqual(["resetRepository", "clearCommitDetail"]);
    });

    it("passes on a host repository switch that keeps the selected root", async () => {
        vi.doMock("../../../src/webviews/react/shared/vscodeApi", () => ({
            getVsCodeApi: () => ({ postMessage, getState: vi.fn(), setState: vi.fn() }),
        }));
        const { useUnifiedMessages } =
            await import("../../../src/webviews/react/undocked/useUnifiedMessages");
        const cpDispatch = vi.fn();
        const params = {
            graphDispatch: vi.fn(),
            cpDispatch,
            applyCommitPanelAction: vi.fn(),
            cpStateRef: { current: {} as never },
            loadingMore: { current: false },
            setRepositories: vi.fn(),
            setSelectedRepositoryRoot: vi.fn(),
            markWidthsHydrated: vi.fn(),
            setSectionWidths: vi.fn(),
            layoutRef: { current: null },
            setCommitPanelPosition: vi.fn(),
            setViewVisible: vi.fn(),
            onShowRebaseDialog: vi.fn(),
        };
        function Harness(): null {
            useUnifiedMessages({
                ...params,
                selectedHash: null,
                selectedRepositoryRoot: "/repo-a",
            });
            return null;
        }
        await render(<Harness />);

        act(() => {
            window.dispatchEvent(
                new MessageEvent("message", {
                    data: {
                        type: "repositories",
                        repositories: [{ root: "/repo-a", label: "A" }],
                        selectedRepositoryRoot: "/repo-a",
                        repositorySwitch: 3,
                    },
                }),
            );
        });

        expect(cpDispatch).not.toHaveBeenCalledWith({ type: "RESET_REPOSITORY" });
        expect(cpDispatch).toHaveBeenCalledWith({
            type: "REPOSITORY_SWITCHED",
            repositorySwitch: 3,
        });
    });

    it("renders a Dock action in the existing transport row only when requested", async () => {
        installWebviewI18n();
        const onDock = vi.fn();
        const { TabBar } =
            await import("../../../src/webviews/react/commit-panel/components/TabBar");

        await render(
            <ChakraProvider>
                <TabBar
                    stashCount={0}
                    onSync={vi.fn()}
                    onFetch={vi.fn()}
                    onPull={vi.fn()}
                    onPush={vi.fn()}
                    onDock={onDock}
                    commitContent={<div>Commit content</div>}
                    stashContent={<div>Stash content</div>}
                />
            </ChakraProvider>,
        );

        const tabRow = document.querySelector('[data-testid="commit-panel-tab-row"]');
        const labels = Array.from(tabRow?.querySelectorAll("button") ?? []).map((button) =>
            button.getAttribute("aria-label"),
        );

        const dockButton = Array.from(tabRow?.querySelectorAll("button") ?? []).find(
            (button) => button.getAttribute("aria-label") === "Dock IntelliGit",
        );
        expect(labels.filter((label) => label === "Dock IntelliGit")).toHaveLength(1);
        expect(labels.indexOf("Dock IntelliGit")).toBeGreaterThan(labels.indexOf("Push"));
        expect(dockButton?.getAttribute("title")).toBeNull();
        click(dockButton ?? null);
        expect(onDock).toHaveBeenCalledTimes(1);
    });

    it("omits Dock from the normal docked TabBar", async () => {
        installWebviewI18n();
        const { TabBar } =
            await import("../../../src/webviews/react/commit-panel/components/TabBar");

        await render(
            <ChakraProvider>
                <TabBar
                    stashCount={0}
                    onSync={vi.fn()}
                    onFetch={vi.fn()}
                    onPull={vi.fn()}
                    onPush={vi.fn()}
                    commitContent={<div>Commit content</div>}
                    stashContent={<div>Stash content</div>}
                />
            </ChakraProvider>,
        );

        expect(document.querySelector('[aria-label="Dock IntelliGit"]')).toBeNull();
    });
});
