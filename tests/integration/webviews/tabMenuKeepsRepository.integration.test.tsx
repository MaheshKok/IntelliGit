// @vitest-environment jsdom

// #544: in the IntelliGit tab a menu can stay open while the folder of its repository is removed
// from the workspace. The tab then shows the next repository, and a click in the old menu must not
// act on that one.

import { act } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { flush } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

const HASH = "a".repeat(40);
let postMessage: ReturnType<typeof vi.fn>;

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
    await act(async () => {
        await import("../../../src/webviews/react/UndockedApp");
    });
    await flush();
    showRepositories("/A", "/B");
    showBranches();
    receive(COMMITS);
    await flush();
});

function showBranches(): void {
    const branch = { isRemote: false, isCurrent: false, ahead: 0, behind: 0 };
    receive({
        type: "setBranches",
        branches: [
            { ...branch, name: "main", hash: HASH, isCurrent: true },
            { ...branch, name: "develop", hash: HASH },
            { ...branch, name: "feature", hash: HASH },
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

it("empties both lists of the tab with the switch, before the new rows arrive (#544)", () => {
    const rows = () => document.querySelectorAll(`.branch-row, ${COMMIT_ROW}`).length;
    expect(rows(), "control").toBeGreaterThan(0);
    showRepositories("/B");
    expect(rows()).toBe(0);
});

describe("An open menu of the tab (#544)", () => {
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
        showRepositories("/B");
        await flush();
        pick();

        expect(actions(), "a menu opened on a row of A acts after the switch").toEqual([]);
    });
});
