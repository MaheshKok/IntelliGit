// @vitest-environment jsdom

// #544: the docked graph's branch rows and commit rows arrive in separate messages, each naming its
// repository. A click sends the name of the row it was made on, also from a menu that was open while
// the rows were replaced; the host refuses it when another repository is active by then.

import { act, createElement, Profiler } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

const HASH = "a".repeat(40);
const PARENT = "c".repeat(40);
const postMessage = vi.fn();

function receive(data: Record<string, unknown>): void {
    act(() => {
        window.dispatchEvent(new MessageEvent("message", { data }));
    });
}

function showBranches(repoKey?: string, hash = HASH): void {
    const branch = { hash, isRemote: false, isCurrent: false, ahead: 0, behind: 0 };
    receive({
        type: "setBranches",
        repoKey,
        branches: [
            { ...branch, name: "main", isCurrent: true },
            { ...branch, name: "develop" },
            { ...branch, name: "feature", hash: `c${hash.slice(1)}` },
        ],
        worktrees: [
            { path: "/tree", branch: "treed", head: HASH, isMain: false, isCurrent: false },
        ],
    });
}

function showCommits(
    page: { repoKey?: string; append?: boolean; hasMore?: boolean },
    ...hashes: string[]
): void {
    if (hashes.length === 0) hashes.push(HASH);
    receive({
        type: "loadCommits",
        append: false,
        hasMore: false,
        unpushedHashes: hashes,
        ...page,
        commits: hashes.map((hash, index) => ({
            hash,
            shortHash: hash.slice(0, 7),
            message: index === 0 ? "a commit" : "its parent",
            author: "T",
            email: "t@example.com",
            date: "2026-12-23T12:00:00.000Z",
            parentHashes: hashes.slice(index + 1, index + 2),
            refs: [],
        })),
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

/** Adds the row to the selection. */
function select(text: string, selector: string): void {
    act(() => {
        row(text, selector).dispatchEvent(
            new MouseEvent("click", { bubbles: true, ctrlKey: true }),
        );
    });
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

let unmount = (): void => undefined;
/** What was marked as selected each time React changed the page, before any effect ran. */
let drawn: string[][] = [];

afterEach(() => act(() => unmount()));

function marked(): string[] {
    const rows = document.querySelectorAll('.branch-row.selected, [aria-pressed="true"]');
    // The row of the current branch is always marked.
    return [...rows].map((row) => row.textContent ?? "").filter((text) => text !== "HEAD (main)");
}

function menuIsOpen(): boolean {
    return document.querySelector(".intelligit-context-item") !== null;
}

/** The scrolled element around a row. */
function scroller(text: string, selector: string): HTMLElement {
    return row(text, selector).closest<HTMLElement>('[style*="overflow: auto"]')!;
}

async function show(
    view: "CommitGraphPanel" | "NativeCommitGraph",
    withPage = true,
): Promise<void> {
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
    const root = createRoot(document.getElementById("root") as HTMLElement);
    unmount = () => root.unmount();
    act(() => {
        root.render(
            createElement(
                Profiler,
                { id: "graph", onRender: () => void drawn.push(marked()) },
                createElement(Graph, { vscode: vscode as never }),
            ),
        );
    });
    await flush();
    if (withPage) {
        showBranches("/A");
        showCommits({ repoKey: "/A" });
        await flush();
    }
    postMessage.mockClear();
}

describe("A click in the docked graph names the repository of its row (#544)", () => {
    beforeEach(() => show("CommitGraphPanel"));

    it.each([
        ["branchAction", "develop", "Rename"],
        ["worktreeAction", "tree", "Lock"],
    ])("%s: the list it was read with; a switch closes the menu", async (type, text, item) => {
        openMenu(text, BRANCH_ROW);
        showBranches("/A");
        await flush();
        pick(item);
        expect(named(type), "a menu opened on a row of A").toEqual(["/A"]);

        openMenu(text, BRANCH_ROW);
        showBranches("/B");
        await flush();
        expect(menuIsOpen(), "the menu of A is still open").toBe(false);

        openMenu(text, BRANCH_ROW);
        pick(item);
        expect(named(type), "a menu opened on a row of B").toEqual(["/B"]);
    });

    it("deleteBranches: the list the selection was made in", async () => {
        for (const name of ["develop", "feature"]) select(name, BRANCH_ROW);
        openMenu("develop", BRANCH_ROW);
        pick("Delete");
        expect(named("deleteBranches")).toEqual(["/A"]);
    });

    it.each([
        ["branchAction", []],
        ["deleteBranches", ["develop", "feature"]],
    ])(
        "%s names the commit its row showed, although a newer list came (#563)",
        async (type, names) => {
            for (const name of names) select(name, BRANCH_ROW);
            openMenu("develop", BRANCH_ROW);
            showBranches("/A", "b".repeat(40));
            await flush();
            pick("Delete");
            const click = postMessage.mock.calls
                .map(([message]) => message)
                .find((m) => m.type === type);
            const branches = [{ hash: HASH }, { hash: `c${HASH.slice(1)}` }].map((row, index) =>
                expect.objectContaining({ ...row, name: names[index] }),
            );
            expect(click).toMatchObject(names.length > 0 ? { branches } : { seenHash: HASH });
        },
    );

    it("keeps selection, scroll position and menu over a refresh of the same repository", async () => {
        for (const name of ["develop", "feature"]) select(name, BRANCH_ROW);
        scroller("develop", BRANCH_ROW).scrollTop = 40;
        openMenu("develop", BRANCH_ROW);
        const before = marked();
        showBranches("/A");
        receive({ type: "setFilterText", text: "commit" });
        showCommits({ repoKey: "/A" });
        await flush();
        expect(marked()).toEqual(before);
        expect(scroller("develop", BRANCH_ROW).scrollTop).toBe(40);
        expect(menuIsOpen()).toBe(true);
    });

    it("never draws the branches of another repository as selected", async () => {
        for (const name of ["develop", "feature"]) select(name, BRANCH_ROW);
        expect(marked().join(), "control: both are marked").toMatch(/develop.*feature/);
        drawn = [];
        showBranches("/B");
        await flush();
        expect(drawn[0], "in the step that drew the rows of B").toEqual(["a commit"]);
    });

    it.each([
        ["/A", ["deleteBranches"]],
        ["/B", ["branchAction"]],
    ])("deletes the branches selected in /A only there: rows of %s", async (repoKey, sent) => {
        for (const name of ["develop", "feature"]) select(name, BRANCH_ROW);
        showBranches(repoKey);
        await flush();
        openMenu("develop", BRANCH_ROW);
        pick("Delete");
        const types = postMessage.mock.calls.map(([message]) => message.type);
        expect(types.filter((type) => /^(deleteBranches|branchAction)$/.test(type))).toEqual(sent);
    });

    it("two lists without a name in a row: the selection stays, and its click names nothing", async () => {
        showBranches();
        for (const name of ["develop", "feature"]) select(name, BRANCH_ROW);
        showBranches();
        openMenu("develop", BRANCH_ROW);
        pick("Delete");
        // The host refuses it: checkout-remote-branch.integration.test.ts, "names no repository".
        expect(named("deleteBranches")).toEqual([undefined]);
    });

    it("commits and branches each name their own list", async () => {
        showBranches("/B");
        await flush();
        openMenu("a commit", COMMIT_ROW);
        pick("Copy Revision Number");
        expect(named("commitAction"), "the commits are still those of A").toEqual(["/A"]);
    });

    it("Swap and Close name the compared repository, also before its commits arrive", async () => {
        showBranches("/B");
        receive({
            type: "setCompare",
            compare: {
                selected: "feature",
                selectedIsRemote: false,
                current: "main",
                direction: "selected",
                view: "log",
                count: { kind: "counting" },
                boundary: [],
            },
            reloads: true,
            repoKey: "/B",
        });
        await flush();
        const button = (label: string) =>
            document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
        act(() => button("Swap Branches").click());
        expect(named("swapCompare"), "no commits of B have arrived").toEqual(["/B"]);
        act(() => button("Close Comparison").click());
        expect(named("closeCompare")).toEqual(["/B"]);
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

        it.each([
            ["/A", "both commits", PARENT],
            ["/B", "only the commit clicked on", HASH],
        ])("squashes with a page of %s %s", async (repoKey, _, hash) => {
            await show(view);
            showCommits({ repoKey: "/A" }, HASH, PARENT);
            await flush();
            act(() => row("its parent", COMMIT_ROW).click());
            select("a commit", COMMIT_ROW);
            showCommits({ repoKey }, HASH, PARENT);
            await flush();
            postMessage.mockClear();
            openMenu("a commit", COMMIT_ROW);
            pick("Squash");
            expect(postMessage).toHaveBeenCalledWith(
                expect.objectContaining({ action: "squashCommits", hash }),
            );
        });

        /** Selects in /A, shows /B, which has the same commits, and returns what Squash is sent for. */
        async function squashAfterSwitch(inA: () => void, inB: () => void): Promise<unknown> {
            await show(view);
            showCommits({ repoKey: "/A" }, HASH, PARENT);
            await flush();
            act(() => row("its parent", COMMIT_ROW).click());
            inA();
            showCommits({ repoKey: "/B" }, HASH, PARENT);
            await flush();
            inB();
            await flush();
            postMessage.mockClear();
            openMenu("a commit", COMMIT_ROW);
            pick("Squash");
            return postMessage.mock.calls.map(([m]) => m).find((m) => m.type === "commitAction")
                ?.hash;
        }

        it("starts no Shift-click range at a commit of another repository", async () => {
            const shiftClick = (): void =>
                act(() => {
                    row("a commit", COMMIT_ROW).dispatchEvent(
                        new MouseEvent("click", { bubbles: true, shiftKey: true }),
                    );
                });
            const squashed = await squashAfterSwitch(() => {
                shiftClick();
                // The second one asks for a commit that is already the selected one.
                shiftClick();
            }, shiftClick);
            expect(squashed).toBe(HASH);
        });

        it("brings no selection of another repository back after a failed read", async () => {
            const squashed = await squashAfterSwitch(
                () => {
                    receive({ type: "setSelectedBranch", branch: null });
                    receive({ type: "loadError", message: "unreadable" });
                },
                () => select("a commit", COMMIT_ROW),
            );
            expect(squashed).toBe(HASH);
        });

        /** The detail of a commit selected in another list. */
        const selectElsewhere = (hash: string, ciRepoKey: string): void =>
            receive({
                type: "setCommitDetail",
                ciRepoKey,
                detail: {
                    hash,
                    shortHash: hash.slice(0, 7),
                    message: "m",
                    body: "",
                    author: "T",
                    email: "t@example.com",
                    date: "2026-12-23T12:00:00.000Z",
                    parentHashes: [],
                    refs: [],
                    files: [],
                },
            });

        it.each(["/A", "/B"])(
            "keeps a commit selected elsewhere after a failed read of %s",
            async (repoKey) => {
                await show(view);
                showCommits({ repoKey: "/A" }, HASH, PARENT);
                receive({ type: "setSelectedBranch", branch: null });
                receive({ type: "loadError", message: "unreadable" });
                selectElsewhere(PARENT, repoKey);
                await flush();
                postMessage.mockClear();
                showCommits({ repoKey }, HASH, PARENT);
                await flush();
                expect(postMessage).not.toHaveBeenCalledWith(
                    expect.objectContaining({ type: "selectCommit" }),
                );
            },
        );

        it("a click on the selected commit is forgotten in another repository", async () => {
            const squashed = await squashAfterSwitch(
                () => {
                    act(() => row("a commit", COMMIT_ROW).click());
                    act(() => row("a commit", COMMIT_ROW).click());
                },
                () => {
                    selectElsewhere(PARENT, "/B");
                    selectElsewhere(HASH, "/B");
                    select("a commit", COMMIT_ROW);
                },
            );
            expect(squashed).toBe(HASH);
        });

        it("keeps selection, scroll position and menu within the same repository", async () => {
            await show(view);
            showCommits({ repoKey: "/A", hasMore: true }, HASH, PARENT);
            await flush();
            act(() => row("its parent", COMMIT_ROW).click());
            select("a commit", COMMIT_ROW);
            scroller("a commit", COMMIT_ROW).scrollTop = 1;
            openMenu("a commit", COMMIT_ROW);
            const before = marked();
            expect(before.join(), "control: both are marked").toMatch(/a commit.*its parent/);
            const steps: [string, () => void][] = [
                ["refresh", () => showCommits({ repoKey: "/A", hasMore: true }, HASH, PARENT)],
                ["Load More", () => showCommits({ append: true }, "b".repeat(40))],
                [
                    "filter",
                    () => {
                        receive({ type: "setFilterText", text: "commit" });
                        showCommits({ repoKey: "/A" }, HASH, PARENT);
                    },
                ],
            ];
            for (const [name, step] of steps) {
                step();
                await flush();
                expect(marked(), name).toEqual(before);
                expect(scroller("a commit", COMMIT_ROW).scrollTop, name).toBe(1);
                expect(menuIsOpen(), name).toBe(true);
            }
        });

        it("never draws two commits of another repository as selected", async () => {
            await show(view);
            showCommits({ repoKey: "/A" }, HASH, PARENT);
            await flush();
            act(() => row("its parent", COMMIT_ROW).click());
            select("a commit", COMMIT_ROW);
            drawn = [];
            showCommits({ repoKey: "/B" }, HASH, PARENT);
            await flush();
            expect(drawn[0], "in the step that drew the rows of B").toHaveLength(1);
        });

        it("names the page it was read with; a switch closes the menu", async () => {
            await show(view);
            showCommits({ append: true }, "b".repeat(40));
            await flush();
            openMenu("a commit", COMMIT_ROW);
            pick("Copy Revision Number");
            expect(named("commitAction"), "a menu opened on a row of A").toEqual(["/A"]);

            openMenu("a commit", COMMIT_ROW);
            showCommits({ repoKey: "/B" });
            await flush();
            expect(menuIsOpen(), "the menu of A is still open").toBe(false);

            openMenu("a commit", COMMIT_ROW);
            pick("Copy Revision Number");
            expect(named("commitAction"), "a menu opened on a row of B").toEqual(["/B"]);
        });

        // #605: the host drops a selection made on rows another repository has replaced.
        it("a selection names the page its row came with (#605)", async () => {
            await show(view);
            // A page of more commits carries no name: its rows belong to the list it is added to.
            showCommits({ append: true }, "b".repeat(40), PARENT);
            await flush();
            postMessage.mockClear();
            act(() => row("its parent", COMMIT_ROW).click());
            expect(named("selectCommit"), "a click on a row of A").toEqual(["/A"]);

            showCommits({ repoKey: "/B" }, HASH, PARENT);
            await flush();
            act(() => row("its parent", COMMIT_ROW).click());
            expect(
                named("selectCommit"),
                "B's first commit, selected on its own, then a click on a row of B",
            ).toEqual(["/B", "/B"]);
        });
    },
);

describe.each(["CommitGraphPanel", "NativeCommitGraph"] as const)(
    "The CI badges of %s belong to the repository of the rows (#558)",
    (view) => {
        const NO_RESULT = "Commit Checks";
        const badge = () =>
            document.querySelector<HTMLElement>(`[data-testid="commit-checks-button-${HASH}"]`);

        /** Answers as the host does: only the commits of the latest request. */
        async function answer(repo: string): Promise<void> {
            const asked = postMessage.mock.calls
                .map(([message]) => message)
                .findLast((message) => message.type === "requestVisibleCommitChecks");
            for (const hash of asked?.hashes ?? [])
                receive({
                    type: "setCommitChecks",
                    snapshot: {
                        hash,
                        state: "success",
                        summary: `CI of ${repo}`,
                        items: [
                            {
                                id: "1",
                                name: "build",
                                state: "success",
                                url: `https://ci.example${repo}`,
                            },
                        ],
                    },
                });
            await flush();
        }

        async function showPage(...page: Parameters<typeof showCommits>): Promise<void> {
            postMessage.mockClear();
            showCommits(...page);
            await flush();
        }

        async function showEmptyPage(repoKey: string): Promise<void> {
            const page = { append: false, hasMore: false, commits: [], unpushedHashes: [] };
            receive({ type: "loadCommits", ...page, repoKey });
            await flush();
        }

        /** Opens the badge, clicks its check and returns the pages that were opened. */
        function openedPages(): unknown[] {
            act(() => badge()?.click());
            const panel = document.querySelector('[data-testid="commit-checks-popover"]');
            for (const button of panel?.querySelectorAll<HTMLElement>("button, a") ?? [])
                if (button.textContent?.includes("build")) act(() => button.click());
            act(() => badge()?.click());
            return postMessage.mock.calls
                .map(([message]) => message)
                .filter((message) => message.type === "openCommitCheckUrl")
                .map((message) => message.url);
        }

        beforeEach(async () => {
            await show(view, false);
            await showPage({ repoKey: "/A" });
            expect(badge()?.title, "the first page, before the answer").toBe(NO_RESULT);
            await answer("/A");
            expect(badge()?.title, "the first page, answered").toBe("CI of /A");
        });

        it("a switch: no badge shows or opens A's result, and B's arrives", async () => {
            await showPage({ repoKey: "/B" });
            const shown = { title: badge()?.title, pages: openedPages() };
            expect(shown, "before B's answer").toEqual({ title: NO_RESULT, pages: [] });
            await answer("/B");
            expect(badge()?.title).toBe("CI of /B");
            expect(openedPages()).toEqual(["https://ci.example/B"]);
        });

        it("a refresh, a filter and more commits of the same repository keep them", async () => {
            await showPage({ repoKey: "/A" });
            expect(badge()?.title, "refresh").toBe("CI of /A");
            expect(openedPages()).toEqual(["https://ci.example/A"]);
            receive({ type: "setFilterText", text: "commit" });
            await showPage({ repoKey: "/A" }, HASH, PARENT);
            expect(badge()?.title, "filter").toBe("CI of /A");
            // The host names no repository on an appended page.
            await showPage({ append: true }, "b".repeat(40));
            expect(badge()?.title, "more commits").toBe("CI of /A");
            await showPage({ repoKey: "/A" });
            expect(badge()?.title, "a refresh after more commits").toBe("CI of /A");
        });

        it("A, B and back to A: no result of B, and A's is asked for again", async () => {
            await showPage({ repoKey: "/B" });
            await answer("/B");
            await showPage({ repoKey: "/A" });
            expect(badge()?.title, "back in A").toBe(NO_RESULT);
            await answer("/A");
            expect(badge()?.title).toBe("CI of /A");
        });

        it("B could not be read at first: its later page shows nothing of A", async () => {
            await showEmptyPage("/B");
            expect(badge(), "the empty page").toBeNull();
            await showPage({ repoKey: "/B" });
            expect(badge()?.title, "B's first rows").toBe(NO_RESULT);
            await answer("/B");
            expect(badge()?.title).toBe("CI of /B");
        });

        it("a page without a name is not A's; the next one without a name keeps its own", async () => {
            await showPage({});
            expect(badge()?.title, "after A").toBe(NO_RESULT);
            await answer("/unnamed");
            await showPage({});
            expect(badge()?.title, "a refresh without a name").toBe("CI of /unnamed");
        });
    },
);
