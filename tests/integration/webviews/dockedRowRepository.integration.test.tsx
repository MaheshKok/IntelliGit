// @vitest-environment jsdom

// #544: the docked graph's branch rows and commit rows arrive in separate messages, each naming its
// repository. A click sends the name of the row it was made on, also from a menu that was open while
// the rows were replaced; the host refuses it when another repository is active by then.

import { act, createElement } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

const HASH = "a".repeat(40);
const postMessage = vi.fn();

function receive(data: Record<string, unknown>): void {
    act(() => {
        window.dispatchEvent(new MessageEvent("message", { data }));
    });
}

function showBranches(repoKey: string): void {
    const branch = { hash: HASH, isRemote: false, isCurrent: false, ahead: 0, behind: 0 };
    receive({
        type: "setBranches",
        repoKey,
        branches: [
            { ...branch, name: "main", isCurrent: true },
            { ...branch, name: "develop" },
            { ...branch, name: "feature" },
        ],
        worktrees: [
            { path: "/tree", branch: "treed", head: HASH, isMain: false, isCurrent: false },
        ],
    });
}

function showCommits(
    page: { repoKey?: string; append?: boolean; hasMore?: boolean },
    hash = HASH,
): void {
    receive({
        type: "loadCommits",
        append: false,
        hasMore: false,
        unpushedHashes: [],
        ...page,
        commits: [
            {
                hash,
                shortHash: hash.slice(0, 7),
                message: "a commit",
                author: "T",
                email: "t@example.com",
                date: "2026-12-23T12:00:00.000Z",
                parentHashes: [],
                refs: [],
            },
        ],
    });
}

function row(text: string, selector: string): HTMLElement {
    const found = [...document.querySelectorAll<HTMLElement>(selector)].find((element) =>
        element.textContent?.includes(text),
    );
    if (!found) throw new Error(`No row "${text}"`);
    return found;
}

function openMenu(text: string, selector: string): void {
    act(() => {
        row(text, selector).dispatchEvent(
            new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
        );
    });
}

function pick(item: string): void {
    act(() => row(item, ".intelligit-context-item").click());
}

/** The repositories named by the clicks of this type since the last call. */
function named(type: string): unknown[] {
    const clicks = postMessage.mock.calls
        .map(([message]) => message)
        .filter((m) => m.type === type);
    postMessage.mockClear();
    return clicks.map((message) => message.repositoryRoot);
}

const BRANCH_ROW = ".branch-row";
const COMMIT_ROW = "div[style*='cursor: pointer']";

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

async function show(view: "CommitGraphPanel" | "NativeCommitGraph"): Promise<void> {
    vi.resetModules();
    document.body.innerHTML = '<div id="root"></div>';
    const vscode = { postMessage, getState: () => ({}), setState: vi.fn() };
    vi.stubGlobal("acquireVsCodeApi", () => vscode);
    installWebviewI18n();
    const { createRoot } = await import("react-dom/client");
    const Graph =
        view === "CommitGraphPanel"
            ? (await import("../../../src/webviews/react/CommitGraphPanel")).CommitGraphPanel
            : (await import("../../../src/webviews/react/NativeCommitGraph")).NativeCommitGraph;
    act(() => {
        createRoot(document.getElementById("root") as HTMLElement).render(
            createElement(Graph, { vscode: vscode as never }),
        );
    });
    await flush();
    showBranches("/A");
    showCommits({ repoKey: "/A" });
    await flush();
    postMessage.mockClear();
}

describe("A click in the docked graph names the repository of its row (#544)", () => {
    beforeEach(() => show("CommitGraphPanel"));

    it.each([
        ["branchAction", "develop", "Rename"],
        ["worktreeAction", "tree", "Lock"],
    ])("%s: the list it was read with, and the menu keeps it", async (type, text, item) => {
        openMenu(text, BRANCH_ROW);
        showBranches("/B");
        await flush();
        pick(item);
        expect(named(type), "a menu opened on a row of A").toEqual(["/A"]);

        openMenu(text, BRANCH_ROW);
        pick(item);
        expect(named(type), "a menu opened on a row of B").toEqual(["/B"]);
    });

    it("deleteBranches: the list the selection was made in", async () => {
        for (const name of ["develop", "feature"])
            act(() => {
                row(name, BRANCH_ROW).dispatchEvent(
                    new MouseEvent("click", { bubbles: true, ctrlKey: true }),
                );
            });
        openMenu("develop", BRANCH_ROW);
        showBranches("/B");
        await flush();
        pick("Delete");
        expect(named("deleteBranches")).toEqual(["/A"]);
    });

    it("commits and branches each name their own list", async () => {
        showBranches("/B");
        await flush();
        openMenu("a commit", COMMIT_ROW);
        pick("Copy Revision Number");
        expect(named("commitAction"), "the commits are still those of A").toEqual(["/A"]);
    });
});

describe.each(["CommitGraphPanel", "NativeCommitGraph"] as const)(
    "A commit row in %s (#544)",
    (view) => {
        // The host ignores a request for more commits while another repository is active.
        it("asks for more commits again after an unanswered request", async () => {
            await show(view);
            showCommits({ repoKey: "/A", hasMore: true });
            await flush();
            const requests = async () => {
                postMessage.mockClear();
                let element: HTMLElement | null = row("a commit", COMMIT_ROW);
                act(() => {
                    for (; element; element = element.parentElement)
                        element.dispatchEvent(new Event("scroll"));
                });
                await flush();
                return postMessage.mock.calls.filter(([m]) => m.type === "loadMore").length;
            };
            expect(await requests(), "scrolling to the end").toBe(1);
            expect(await requests(), "the first request is not answered yet").toBe(0);

            showCommits({ repoKey: "/A", hasMore: true });
            await flush();
            expect(await requests(), "after a new page").toBe(1);
        });

        it("names the page it was read with, and the menu keeps it", async () => {
            await show(view);
            showCommits({ append: true }, "b".repeat(40));
            await flush();
            openMenu("a commit", COMMIT_ROW);
            showCommits({ repoKey: "/B" });
            await flush();
            pick("Copy Revision Number");
            expect(named("commitAction"), "a menu opened on a row of A").toEqual(["/A"]);

            openMenu("a commit", COMMIT_ROW);
            pick("Copy Revision Number");
            expect(named("commitAction"), "a menu opened on a row of B").toEqual(["/B"]);
        });
    },
);
