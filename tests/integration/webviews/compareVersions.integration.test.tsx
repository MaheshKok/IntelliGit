// @vitest-environment jsdom
// Compare Versions and several selected rows in the Git log: the menu offers Compare Versions for
// exactly two rows and names them older and newer; every change of a multi-row selection reaches
// the host, which shows their changes together when they are one line of history (#525).

import React, { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Commit } from "../../../src/types";
import { NativeCommitGraph } from "../../../src/webviews/react/NativeCommitGraph";
import { CommitGraphPanel } from "../../../src/webviews/react/CommitGraphPanel";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

initReactDomTestEnvironment();

const commit = (hash: string, parent: string, message: string): Commit => ({
    hash,
    shortHash: hash.slice(0, 7),
    message,
    author: "Ada",
    email: "ada@example.com",
    date: "2026-02-18T00:00:00Z",
    parentHashes: [parent],
    refs: [],
});

const H = (digit: string) => digit.repeat(40);
const COMMITS = [
    commit(H("a"), H("b"), "feat: head"),
    commit(H("b"), H("c"), "feat: middle"),
    commit(H("c"), H("d"), "feat: oldest"),
];

function send(data: unknown): void {
    act(() => {
        window.dispatchEvent(new MessageEvent("message", { data }));
    });
}

function row(container: HTMLElement, message: string): HTMLElement {
    const found = Array.from(container.querySelectorAll<HTMLElement>(".commit-row")).find((el) =>
        el.textContent?.includes(message),
    );
    if (!found) throw new Error(`Missing commit row containing ${message}`);
    return found;
}

function click(container: HTMLElement, message: string, init: MouseEventInit = {}): void {
    act(() => {
        row(container, message).dispatchEvent(new MouseEvent("click", { bubbles: true, ...init }));
    });
}

function openMenu(container: HTMLElement, message: string): void {
    act(() => {
        row(container, message).dispatchEvent(
            new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40 }),
        );
    });
}

function menuItem(label: string): HTMLElement | undefined {
    return Array.from(document.querySelectorAll<HTMLElement>(".intelligit-context-item")).find(
        (item) => item.textContent?.includes(label),
    );
}

function closeMenu(): void {
    act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
}

beforeEach(() => installWebviewI18n());

describe.each([
    [
        "the sidebar Git log",
        (vscode: unknown) => <NativeCommitGraph vscode={vscode as never} sendReady={false} />,
    ],
    [
        "the bottom Git log",
        (vscode: unknown) => <CommitGraphPanel vscode={vscode as never} sendReady={false} />,
    ],
])("Compare Versions in %s", (_name, render) => {
    function renderLog() {
        const vscode = { postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() };
        const mounted = mount(render(vscode));
        send({ type: "setBranches", branches: [] });
        send({
            type: "loadCommits",
            commits: COMMITS,
            append: false,
            hasMore: false,
            unpushedHashes: [],
            repoKey: "/repo",
        });
        vscode.postMessage.mockClear();
        return { ...mounted, vscode };
    }

    it("offers Compare Versions only for two rows and sends them older and newer", () => {
        const { root, container, vscode } = renderLog();
        click(container, "feat: head");
        openMenu(container, "feat: head");
        expect(menuItem("Checkout Revision"), "control: the row menu opened").toBeDefined();
        expect(menuItem("Compare Versions")).toBeUndefined();
        closeMenu();

        click(container, "feat: oldest", { metaKey: true });
        openMenu(container, "feat: head");
        const item = menuItem("Compare Versions");
        expect(item).toBeDefined();
        act(() => item!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
        expect(vscode.postMessage).toHaveBeenCalledWith({
            type: "compareVersions",
            hash: H("c"),
            older: H("c"),
            newer: H("a"),
            repositoryRoot: "/repo",
        });

        click(container, "feat: middle", { metaKey: true });
        openMenu(container, "feat: head");
        expect(menuItem("Compare Versions"), "three rows are no two versions").toBeUndefined();
        unmount(root, container);
    });

    it("sends every selected row, top to bottom, with each change of the selection", () => {
        const { root, container, vscode } = renderLog();
        click(container, "feat: head");
        expect(vscode.postMessage).toHaveBeenLastCalledWith({
            type: "selectCommit",
            hash: H("a"),
            repositoryRoot: "/repo",
        });

        click(container, "feat: oldest", { shiftKey: true });
        expect(vscode.postMessage).toHaveBeenLastCalledWith({
            type: "selectCommit",
            hash: H("c"),
            repositoryRoot: "/repo",
            selection: [H("a"), H("b"), H("c")],
        });

        // Leaving a row out keeps the clicked row and tells the host the rows that remain.
        click(container, "feat: middle", { metaKey: true });
        expect(vscode.postMessage).toHaveBeenLastCalledWith({
            type: "selectCommit",
            hash: H("c"),
            repositoryRoot: "/repo",
            selection: [H("a"), H("c")],
        });

        click(container, "feat: middle");
        expect(vscode.postMessage).toHaveBeenLastCalledWith({
            type: "selectCommit",
            hash: H("b"),
            repositoryRoot: "/repo",
        });
        unmount(root, container);
    });
});
