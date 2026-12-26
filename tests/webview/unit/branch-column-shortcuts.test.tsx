// @vitest-environment jsdom

import React, { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch } from "../../../src/types";
import { BranchColumn } from "../../../src/webviews/react/BranchColumn";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

vi.mock("../../../src/webviews/react/shared/vscodeApi", () => ({
    getVsCodeApi: () => ({
        // Everything expanded, so remote rows render.
        getState: () => ({
            branchColumn: {
                branchFilter: "",
                expandedSections: ["local", "remote"],
                expandedFolders: ["remote-origin", "local/origin"],
            },
        }),
        setState: vi.fn(),
        postMessage: vi.fn(),
    }),
}));

initReactDomTestEnvironment();

beforeEach(() => {
    installWebviewI18n();
});

function branch(overrides: Partial<Branch> & Pick<Branch, "name">): Branch {
    return {
        hash: "abc1234",
        isRemote: false,
        isCurrent: false,
        ahead: 0,
        behind: 0,
        ...overrides,
    };
}

const BRANCHES: Branch[] = [
    branch({ name: "main", isCurrent: true, upstream: "origin/main", remote: "origin" }),
    branch({ name: "feature", upstream: "origin/feature", remote: "origin" }),
    branch({ name: "other" }),
    // Tracks a remote branch that no longer exists.
    branch({ name: "stale", upstream: "origin/gone", remote: "origin" }),
    // A local branch spelled like a remote branch: only the row's kind tells them apart.
    branch({ name: "origin/feature" }),
    branch({ name: "origin/main", isRemote: true, remote: "origin" }),
    branch({ name: "origin/feature", isRemote: true, remote: "origin" }),
];

function renderColumn(branches: Branch[] = BRANCHES) {
    const onBranchAction = vi.fn();
    const onCompareWithCurrent = vi.fn();
    const onDeleteBranches = vi.fn();
    const mounted = mount(
        <BranchColumn
            branches={branches}
            selectedBranch={null}
            onSelectBranch={vi.fn()}
            onBranchAction={onBranchAction}
            onCompareWithCurrent={onCompareWithCurrent}
            onDeleteBranches={onDeleteBranches}
        />,
    );
    return { ...mounted, onBranchAction, onCompareWithCurrent, onDeleteBranches };
}

function row(container: HTMLElement, name: string, isRemote: boolean): HTMLElement {
    const match = container.querySelector<HTMLElement>(
        `.branch-row[data-branch-name="${name}"][data-branch-remote="${isRemote}"]`,
    );
    if (!match) throw new Error(`Missing branch row ${name}`);
    return match;
}

function press(target: HTMLElement, init: KeyboardEventInit): void {
    act(() => {
        target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
    });
}

function menuRows(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>(".intelligit-context-item"));
}

describe("BranchColumn shortcuts", () => {
    it("renames with F2 and deletes with Delete on a focused local branch", () => {
        const { root, container, onBranchAction } = renderColumn();
        press(row(container, "feature", false), { key: "F2" });
        press(row(container, "feature", false), { key: "Delete" });

        expect(onBranchAction.mock.calls).toEqual([
            ["renameBranch", expect.objectContaining({ name: "feature", isRemote: false }), "main"],
            ["deleteBranch", expect.objectContaining({ name: "feature", isRemote: false }), "main"],
        ]);
        unmount(root, container);
    });

    it("pushes with the primary-Shift-K chord on a local branch only", () => {
        const { root, container, onBranchAction } = renderColumn();
        // jsdom is not macOS, so the primary modifier is Control.
        press(row(container, "feature", false), { key: "K", ctrlKey: true, shiftKey: true });
        press(row(container, "origin/feature", true), {
            key: "K",
            ctrlKey: true,
            shiftKey: true,
        });

        expect(onBranchAction.mock.calls).toEqual([
            ["pushBranch", expect.objectContaining({ name: "feature", isRemote: false }), "main"],
        ]);
        unmount(root, container);
    });

    it("keeps a remote branch and a same-named local branch apart", () => {
        const { root, container, onBranchAction } = renderColumn();
        press(row(container, "origin/feature", true), { key: "Delete" });
        press(row(container, "origin/feature", true), { key: "F2" });
        press(row(container, "origin/feature", false), { key: "F2" });

        expect(onBranchAction.mock.calls).toEqual([
            [
                "deleteBranch",
                expect.objectContaining({ name: "origin/feature", isRemote: true }),
                "main",
            ],
            [
                "renameBranch",
                expect.objectContaining({ name: "origin/feature", isRemote: false }),
                "main",
            ],
        ]);
        unmount(root, container);
    });

    it("shows the history of the clicked row when a local branch shares its name", () => {
        const onSelectBranch = vi.fn();
        const view = (selectedBranch: string | null) => (
            <BranchColumn
                branches={BRANCHES}
                selectedBranch={selectedBranch}
                onSelectBranch={onSelectBranch}
                onBranchAction={vi.fn()}
            />
        );
        const { root, container } = mount(view(null));
        act(() => {
            row(container, "origin/feature", true).click();
            row(container, "origin/feature", false).click();
            row(container, "origin/main", true).click();
        });
        expect(onSelectBranch.mock.calls).toEqual([
            ["remotes/origin/feature"],
            ["origin/feature"],
            ["origin/main"],
        ]);

        const selected = (): boolean[] =>
            [true, false].map((isRemote) =>
                row(container, "origin/feature", isRemote).classList.contains("selected"),
            );
        act(() => root.render(view("remotes/origin/feature")));
        expect(selected()).toEqual([true, false]);
        act(() => root.render(view("origin/feature")));
        expect(selected()).toEqual([false, true]);
        unmount(root, container);
    });

    it("does not delete the current branch, and ignores keys typed in the search box", () => {
        const { root, container, onBranchAction } = renderColumn();
        press(row(container, "main", false), { key: "Delete" });
        const search = container.querySelector<HTMLInputElement>("input");
        expect(search).toBeTruthy();
        press(search!, { key: "F2" });
        press(search!, { key: "Delete" });

        expect(onBranchAction).not.toHaveBeenCalled();
        unmount(root, container);
    });

    it("ignores a held key", () => {
        const { root, container, onBranchAction } = renderColumn();
        press(row(container, "feature", false), { key: "Delete", repeat: true });
        expect(onBranchAction).not.toHaveBeenCalled();
        unmount(root, container);
    });

    it("keeps the kind of every selected row in a bulk delete", () => {
        const { root, container, onDeleteBranches } = renderColumn();
        act(() => {
            row(container, "origin/feature", true).dispatchEvent(
                new MouseEvent("click", { bubbles: true, ctrlKey: true }),
            );
            row(container, "other", false).dispatchEvent(
                new MouseEvent("click", { bubbles: true, ctrlKey: true }),
            );
        });
        // The local branch spelled `origin/feature` was not selected and stays unselected.
        expect(row(container, "origin/feature", false).classList.contains("selected")).toBe(false);
        press(row(container, "other", false), { key: "Delete" });

        expect(onDeleteBranches).toHaveBeenCalledWith([
            expect.objectContaining({ name: "origin/feature", isRemote: true }),
            expect.objectContaining({ name: "other", isRemote: false }),
        ]);
        unmount(root, container);
    });

    it("deletes every selected branch when Delete is pressed on one of them", () => {
        const { root, container, onBranchAction, onDeleteBranches } = renderColumn();
        act(() => {
            row(container, "feature", false).dispatchEvent(
                new MouseEvent("click", { bubbles: true, ctrlKey: true }),
            );
            row(container, "other", false).dispatchEvent(
                new MouseEvent("click", { bubbles: true, ctrlKey: true }),
            );
        });
        press(row(container, "other", false), { key: "Delete" });

        expect(onDeleteBranches).toHaveBeenCalledWith([
            expect.objectContaining({ name: "feature" }),
            expect.objectContaining({ name: "other" }),
        ]);
        expect(onBranchAction).not.toHaveBeenCalled();
        unmount(root, container);
    });
});

describe("BranchColumn tracked-branch submenu", () => {
    it("has no submenu when the tracked remote branch is not in the list", () => {
        vi.useFakeTimers();
        try {
            const { root, container } = renderColumn();
            press(row(container, "stale", false), { key: "ContextMenu" });
            act(() => {
                vi.runAllTimers();
            });
            expect(menuRows().some((item) => item.textContent?.startsWith("Tracked Branch"))).toBe(
                false,
            );
            unmount(root, container);
        } finally {
            vi.useRealTimers();
        }
    });

    it("sends submenu actions for the upstream remote branch, not the local branch", () => {
        vi.useFakeTimers();
        try {
            const { root, container, onBranchAction } = renderColumn();
            press(row(container, "feature", false), { key: "ContextMenu" });
            act(() => {
                vi.runAllTimers();
            });
            const labels = menuRows().map((item) => item.textContent);
            expect(labels).toContain("Tracked Branch 'origin/feature'");
            // A keyboard-opened menu puts focus on its first row.
            expect(document.activeElement).toBe(menuRows()[0]);

            const tracked = menuRows().find(
                (item) => item.textContent === "Tracked Branch 'origin/feature'",
            );
            act(() => {
                tracked?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            });
            const remove = menuRows()
                .filter((item) => item.textContent?.startsWith("Delete"))
                .at(-1);
            act(() => {
                remove?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            });

            expect(onBranchAction).toHaveBeenCalledTimes(1);
            expect(onBranchAction).toHaveBeenCalledWith(
                "deleteBranch",
                expect.objectContaining({ name: "origin/feature", isRemote: true }),
                "main",
            );
            unmount(root, container);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("BranchColumn Compare with Current", () => {
    function openMenu(target: HTMLElement): void {
        press(target, { key: "ContextMenu" });
        act(() => {
            vi.runAllTimers();
        });
    }

    function click(label: string, which: "first" | "last" = "first"): void {
        const rows = menuRows().filter((item) => item.textContent === label);
        const target = which === "first" ? rows[0] : rows.at(-1);
        expect(target, `menu row ${label}`).toBeTruthy();
        act(() => {
            target?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
    }

    it("hands the compare row to the graph host instead of a branch command", () => {
        vi.useFakeTimers();
        try {
            const { root, container, onBranchAction, onCompareWithCurrent } = renderColumn();
            openMenu(row(container, "origin/feature", false));
            click("Compare with 'main'");
            openMenu(row(container, "origin/feature", true));
            click("Compare with 'main'");

            expect(onCompareWithCurrent.mock.calls).toEqual([
                [expect.objectContaining({ name: "origin/feature", isRemote: false })],
                [expect.objectContaining({ name: "origin/feature", isRemote: true })],
            ]);
            expect(onBranchAction).not.toHaveBeenCalled();
            unmount(root, container);
        } finally {
            vi.useRealTimers();
        }
    });

    it("compares the upstream from the current branch's tracked-branch submenu", () => {
        vi.useFakeTimers();
        try {
            const { root, container, onBranchAction, onCompareWithCurrent } = renderColumn();
            openMenu(row(container, "main", false));
            // The current branch itself has no compare row; its upstream does.
            expect(menuRows().map((item) => item.textContent)).not.toContain("Compare with 'main'");
            click("Tracked Branch 'origin/main'");
            click("Compare with 'main'", "last");

            expect(onCompareWithCurrent).toHaveBeenCalledWith(
                expect.objectContaining({ name: "origin/main", isRemote: true }),
            );
            expect(onBranchAction).not.toHaveBeenCalled();
            unmount(root, container);
        } finally {
            vi.useRealTimers();
        }
    });
});

// The host refuses these actions once another branch is checked out than the one the menu named.
describe("BranchColumn actions on the current branch (#591)", () => {
    function openMenu(target: HTMLElement): void {
        press(target, { key: "ContextMenu" });
        act(() => {
            vi.runAllTimers();
        });
    }

    function click(label: string, which: "first" | "last" = "first"): void {
        const rows = menuRows().filter((item) => item.textContent === label);
        const target = which === "first" ? rows[0] : rows.at(-1);
        expect(target, `menu row ${label}`).toBeTruthy();
        act(() => {
            target?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
    }

    it("sends the current branch the menu named, also from the Tracked Branch submenu", () => {
        vi.useFakeTimers();
        try {
            const { root, container, onBranchAction } = renderColumn();
            openMenu(row(container, "other", false));
            click("Merge 'other' into 'main'");
            openMenu(row(container, "origin/feature", true));
            click("Pull into 'main' Using Rebase");
            openMenu(row(container, "feature", false));
            click("Tracked Branch 'origin/feature'");
            click("Rebase 'main' onto 'origin/feature'", "last");

            const remote = expect.objectContaining({ name: "origin/feature", isRemote: true });
            expect(onBranchAction.mock.calls).toEqual([
                [
                    "mergeIntoCurrent",
                    expect.objectContaining({ name: "other", isRemote: false }),
                    "main",
                ],
                ["pullIntoCurrentWithRebase", remote, "main"],
                ["rebaseCurrentOnto", remote, "main"],
            ]);
            unmount(root, container);
        } finally {
            vi.useRealTimers();
        }
    });

    it("sends no branch name when the menu named a detached HEAD", () => {
        vi.useFakeTimers();
        try {
            const detached = BRANCHES.map((item) => ({ ...item, isCurrent: false }));
            const { root, container, onBranchAction } = renderColumn(detached);
            openMenu(row(container, "origin/feature", true));
            click("Pull into 'HEAD' Using Merge");

            expect(onBranchAction).toHaveBeenCalledExactlyOnceWith(
                "pullIntoCurrentWithMerge",
                expect.objectContaining({ name: "origin/feature", isRemote: true }),
                "",
            );
            unmount(root, container);
        } finally {
            vi.useRealTimers();
        }
    });
});
