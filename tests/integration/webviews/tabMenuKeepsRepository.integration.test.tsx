// @vitest-environment jsdom

// #544: in the IntelliGit tab a menu can stay open while the folder of its repository is removed
// from the workspace. The tab then shows the next repository, and a click in the old menu must not
// act on that one.

import { act, createElement, Profiler, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

const HASH = "a".repeat(40);
let postMessage: ReturnType<typeof vi.fn>;
let unmount = (): void => undefined;
/** Rows and menu entries on the page each time React changed it, before any effect ran. */
let drawn: number[] = [];

afterEach(() => act(() => unmount()));

function receive(data: Record<string, unknown>): void {
    act(() => {
        window.dispatchEvent(new MessageEvent("message", { data }));
    });
}

function showRepositories(...roots: string[]): void {
    const repositories = roots.map((root) => ({ root, label: root }));
    receive({ type: "repositories", repositories, selectedRepositoryRoot: roots[0] });
}

const COMMITS = {
    type: "loadCommits",
    commits: [
        {
            hash: HASH,
            shortHash: HASH.slice(0, 7),
            message: "commit of A",
            author: "T",
            email: "t@example.com",
            date: "2026-12-23T12:00:00.000Z",
            parentHashes: [],
            refs: [],
        },
    ],
    append: false,
    hasMore: false,
    unpushedHashes: [],
};

const COMMIT_ROW = "div[style*='cursor: pointer']";

function rowWith(text: string, selector: string): HTMLElement {
    const row = [...document.querySelectorAll<HTMLElement>(selector)].find((element) =>
        element.textContent?.includes(text),
    );
    if (!row) throw new Error(`No row "${text}"`);
    return row;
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

beforeEach(async () => {
    vi.resetModules();
    document.body.innerHTML = '<div id="root"></div>';
    postMessage = vi.fn();
    vi.stubGlobal("acquireVsCodeApi", () => ({
        postMessage,
        getState: () => ({}),
        setState: vi.fn(),
    }));
    installWebviewI18n();
    vi.doMock("react-dom/client", async (original) => {
        const { createRoot } = await original<typeof import("react-dom/client")>();
        const onRender = () => {
            const shown = `.branch-row, ${COMMIT_ROW}, .intelligit-context-item`;
            drawn.push(document.querySelectorAll(shown).length);
        };
        return {
            createRoot: (container: HTMLElement) => {
                const root = createRoot(container);
                unmount = () => root.unmount();
                return {
                    render: (page: ReactNode) =>
                        root.render(createElement(Profiler, { id: "tab", onRender }, page)),
                };
            },
        };
    });
    await act(async () => {
        await import("../../../src/webviews/react/UndockedApp");
    });
    await flush();
    showRepositories("/A", "/B");
    showBranches();
    receive(COMMITS);
    await flush();
});

function showBranches(hash = HASH): void {
    const branch = { hash, isRemote: false, isCurrent: false, ahead: 0, behind: 0 };
    receive({
        type: "setBranches",
        branches: [
            { ...branch, name: "main", isCurrent: true },
            { ...branch, name: "develop" },
            { ...branch, name: "feature", hash: `c${hash.slice(1)}` },
        ],
        worktrees: [
            { path: "/A", branch: "main", head: HASH, isMain: true, isCurrent: true },
            { path: "/A-tree", branch: "treed", head: HASH, isMain: false, isCurrent: false },
        ],
    });
}

describe("Branches selected in one repository of the tab (#544)", () => {
    it.each([
        ["/A", ["deleteBranches"]],
        ["/B", ["branchAction"]],
    ])("are deleted together only there: rows of %s", async (root, sent) => {
        for (const name of ["develop", "feature"])
            act(() => {
                rowWith(name, ".branch-row").dispatchEvent(
                    new MouseEvent("click", { bubbles: true, ctrlKey: true }),
                );
            });
        showRepositories(root);
        showBranches();
        await flush();
        postMessage.mockClear();
        act(() => {
            rowWith("develop", ".branch-row").dispatchEvent(
                new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
            );
        });
        act(() => rowWith("Delete", ".intelligit-context-item").click());
        const types = postMessage.mock.calls.map(([message]) => (message as { type: string }).type);
        expect(types.filter((type) => /^(deleteBranches|branchAction)$/.test(type))).toEqual(sent);
    });
});

describe("An open menu of the tab (#544)", () => {
    it.each([
        ["branchAction", []],
        ["deleteBranches", ["develop", "feature"]],
    ])(
        "%s names the commit its row showed, although a newer list came (#563)",
        async (type, names) => {
            const event = (name: string, kind: string) =>
                act(() => {
                    rowWith(name, ".branch-row").dispatchEvent(
                        new MouseEvent(kind, { bubbles: true, cancelable: true, ctrlKey: true }),
                    );
                });
            for (const name of names) event(name, "click");
            event("develop", "contextmenu");
            showBranches("b".repeat(40));
            await flush();
            act(() => rowWith("Delete", ".intelligit-context-item").click());
            const click = postMessage.mock.calls
                .map(([message]) => message)
                .find((m) => m.type === type);
            const branches = [{ hash: HASH }, { hash: `c${HASH.slice(1)}` }].map((row, index) =>
                expect.objectContaining({ ...row, name: names[index] }),
            );
            expect(click).toMatchObject(names.length > 0 ? { branches } : { seenHash: HASH });
        },
    );

    it.each([
        ["branch", "develop", ".branch-row", "Rename"],
        ["worktree", "A-tree", ".branch-row", "Lock"],
        ["commit", "commit of A", COMMIT_ROW, "Copy Revision Number"],
    ])("the %s menu survives a refresh, not a switch", async (kind, text, selector, item) => {
        const actions = () =>
            postMessage.mock.calls
                .map(([message]) => message as { type: string; repositoryRoot?: string })
                .filter(({ type }) => type === `${kind}Action`);
        const open = () =>
            act(() => {
                rowWith(text, selector).dispatchEvent(
                    new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
                );
            });
        const pick = () =>
            act(() => {
                document
                    .querySelectorAll<HTMLElement>(".intelligit-context-item")
                    .forEach((element) => element.textContent?.includes(item) && element.click());
            });
        open();
        showRepositories("/A", "/B");
        showBranches();
        receive({ ...COMMITS, commits: [...COMMITS.commits] });
        await flush();
        pick();
        expect(actions(), "the menu acts on the repository it shows").toEqual([
            expect.objectContaining({ repositoryRoot: "/A" }),
        ]);
        postMessage.mockClear();

        open();
        expect(drawn.at(-1), "control: rows and menu are there").toBeGreaterThan(0);
        drawn = [];
        showRepositories("/B");
        expect(drawn[0], "rows or menu of A in the step that shows B").toBe(0);
        await flush();
        pick();

        expect(actions(), "a menu opened on a row of A acts after the switch").toEqual([]);
    });
});

it("a changed branch list leaves alone what the user is doing in the tab (#546)", async () => {
    const show = (...names: string[]) =>
        receive({
            type: "setBranches",
            branches: names.map((name) => ({
                name,
                hash: HASH,
                isRemote: false,
                isCurrent: name === "main",
                ahead: 0,
                behind: 0,
            })),
            worktrees: [],
        });
    const row = (name: string) => rowWith(name, ".branch-row");
    const mouse = (name: string, kind: string, init: MouseEventInit = {}) =>
        act(() => {
            row(name).dispatchEvent(
                new MouseEvent(kind, { bubbles: true, cancelable: true, ...init }),
            );
        });
    show("main", "develop", "old", "team/one");
    await flush();
    mouse("team", "click");
    mouse("develop", "click");
    receive({ type: "setSelectedBranch", branch: "develop" });
    mouse("one", "click", { ctrlKey: true });
    mouse("develop", "contextmenu");
    const column = row("develop").parentElement!;
    let search: HTMLInputElement | null = null;
    for (let box: Element = column; !search; box = box.parentElement!)
        search = box.querySelector("input");
    const kept = [row("develop"), row("one"), search, rowWith("commit of A", COMMIT_ROW), column];
    // Every box from the rows up to the page: the one that scrolls is among them.
    const boxes = [column, kept[3]].flatMap((element) => {
        const parents: Element[] = [];
        for (let box: Element | null = element; box; box = box.parentElement) parents.push(box);
        return parents;
    });
    for (const box of boxes) box.scrollTop = 7;
    const menu = () =>
        [...document.querySelectorAll(".intelligit-context-item")].map((item) => item.textContent);
    const opened = menu();
    expect(opened.length, "control: the menu is open").toBeGreaterThan(0);

    show("main", "another", "develop", "team/new", "team/one");
    receive({ ...COMMITS, commits: [...COMMITS.commits] });
    await flush();

    expect(row("another"), "the new list is there").toBeDefined();
    expect(() => row("old")).toThrow();
    expect(menu(), "the open menu").toEqual(opened);
    expect(row("new"), "a new branch in the open folder").toBeDefined();
    expect(row("team").getAttribute("aria-expanded"), "the open folder").toBe("true");
    expect(row("develop").className, "the branch whose history is shown").toContain("selected");
    expect(row("one").className, "the branch selected with Ctrl").toContain("selected");
    expect(row("another").className).not.toContain("selected");
    for (const element of kept) expect(element.isConnected, "the same element").toBe(true);
    expect([...new Set(boxes.map((box) => box.scrollTop))], "scroll positions").toEqual([7]);

    act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
            search,
            "team",
        );
        search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(() => row("develop"), "control: the filter works").toThrow();
    show("main", "another", "develop", "team/new", "team/newer", "team/one");
    await flush();
    expect(search.value, "the filter").toBe("team");
    expect(row("newer"), "a new branch that matches").toBeDefined();
    expect(() => row("develop"), "a branch the filter hides").toThrow();
});

it("a reload of the same repository keeps the CI badges of the tab (#546)", async () => {
    const newest = "e".repeat(40);
    const title = (hash: string) =>
        document.querySelector<HTMLElement>(`[data-testid="commit-checks-button-${hash}"]`)?.title;
    const requests = () =>
        postMessage.mock.calls
            .map(([message]) => message as { type: string; hashes: string[] })
            .filter(({ type }) => type === "requestVisibleCommitChecks");
    const answerNewestRequest = () => {
        for (const hash of requests().at(-1)?.hashes ?? [])
            receive({
                type: "setCommitChecks",
                snapshot: { hash, state: "success", summary: `CI of ${hash}`, items: [] },
            });
    };
    answerNewestRequest();
    await flush();
    expect(title(HASH), "control: the badge is there").toBe(`CI of ${HASH}`);
    postMessage.mockClear();

    showBranches();
    receive({ ...COMMITS, commits: [...COMMITS.commits] });
    await flush();
    // Only the top row counts as visible here, so only it is asked for.
    expect(requests(), "the unchanged list is asked for once more").toMatchObject([
        { hashes: [HASH] },
    ]);
    expect(title(HASH), "the badge while it is asked for again").toBe(`CI of ${HASH}`);

    showBranches();
    receive({
        ...COMMITS,
        commits: [{ ...COMMITS.commits[0], hash: newest }, ...COMMITS.commits],
    });
    await flush();
    expect(title(HASH), "the badge below a new commit").toBe(`CI of ${HASH}`);
    expect(title(newest), "a commit nobody answered for").toBe("Commit Checks");

    answerNewestRequest();
    await flush();
    expect([title(newest), title(HASH)]).toEqual([`CI of ${newest}`, `CI of ${HASH}`]);
});

it("the CI badge of the tab does not outlive a change of repository (#558)", async () => {
    const title = () =>
        document.querySelector<HTMLElement>(`[data-testid="commit-checks-button-${HASH}"]`)?.title;
    const summary = "CI of /A";
    receive({
        type: "setCommitChecks",
        snapshot: { hash: HASH, state: "success", summary, items: [] },
    });
    receive(COMMITS);
    await flush();
    expect(title(), "control: a refresh of A keeps it").toBe(summary);
    showRepositories("/B");
    showBranches();
    receive(COMMITS);
    await flush();
    expect(title()).toBe("Commit Checks");
});
