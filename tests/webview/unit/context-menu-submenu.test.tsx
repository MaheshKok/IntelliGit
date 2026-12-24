// @vitest-environment jsdom

import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    ContextMenu,
    matchesMenuShortcut,
    type MenuItem,
} from "../../../src/webviews/react/shared/components/ContextMenu";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";

initReactDomTestEnvironment();

const ITEMS: MenuItem[] = [
    { label: "Checkout", action: "checkout" },
    { label: "Rename", action: "rename", hint: "F2", shortcut: { keys: ["F2"] } },
    { label: "", action: "sep-1", separator: true },
    {
        label: "Tracked Branch",
        action: "tracked",
        children: [
            { label: "Pull", action: "upstream:pull" },
            {
                label: "Delete",
                action: "upstream:delete",
                hint: "Delete",
                shortcut: { keys: ["Delete"] },
            },
        ],
    },
    { label: "Delete", action: "delete", hint: "Delete", shortcut: { keys: ["Delete"] } },
];

function rows(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>(".intelligit-context-item"));
}

function row(label: string): HTMLElement {
    const match = rows().find((candidate) => candidate.textContent?.startsWith(label));
    if (!match) throw new Error(`Missing menu row ${label}`);
    return match;
}

function key(target: EventTarget, init: KeyboardEventInit): void {
    act(() => {
        target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
    });
}

function renderMenu(props: Partial<React.ComponentProps<typeof ContextMenu>> = {}) {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const mounted = mount(
        <ContextMenu
            x={10}
            y={10}
            items={ITEMS}
            onSelect={onSelect}
            onClose={onClose}
            {...props}
        />,
    );
    return { ...mounted, onSelect, onClose };
}

describe("ContextMenu nested menus", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it("opens a nested menu on hover and selects its item without closing on the way", () => {
        const { root, container, onSelect, onClose } = renderMenu();
        const parent = row("Tracked Branch");
        expect(parent.getAttribute("aria-haspopup")).toBe("menu");
        expect(parent.getAttribute("aria-expanded")).toBe("false");

        act(() => {
            parent.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            vi.advanceTimersByTime(200);
        });
        expect(parent.getAttribute("aria-expanded")).toBe("true");
        expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);

        const pull = row("Pull");
        act(() => {
            // A press inside the nested menu is inside the menu: it must not dismiss it.
            pull.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        });
        expect(onClose).not.toHaveBeenCalled();
        act(() => {
            pull.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(onSelect).toHaveBeenCalledWith("upstream:pull");
        expect(onSelect).not.toHaveBeenCalledWith("tracked");
        expect(onClose).toHaveBeenCalledTimes(1);

        unmount(root, container);
    });

    it("closes a hover-opened nested menu when the pointer moves to another row", () => {
        const { root, container } = renderMenu();
        act(() => {
            row("Tracked Branch").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            vi.advanceTimersByTime(200);
        });
        expect(rows().some((candidate) => candidate.textContent === "Pull")).toBe(true);

        act(() => {
            row("Checkout").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            vi.advanceTimersByTime(200);
        });
        expect(rows().some((candidate) => candidate.textContent === "Pull")).toBe(false);

        unmount(root, container);
    });

    it("closes a hover-opened nested menu when the pointer moves to a disabled row", () => {
        const { root, container } = renderMenu({
            items: [...ITEMS, { label: "Unavailable", action: "unavailable", disabled: true }],
        });
        act(() => {
            row("Tracked Branch").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            vi.advanceTimersByTime(200);
        });
        expect(rows().some((candidate) => candidate.textContent === "Pull")).toBe(true);

        act(() => {
            row("Unavailable").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            vi.advanceTimersByTime(200);
        });
        expect(rows().some((candidate) => candidate.textContent === "Pull")).toBe(false);

        unmount(root, container);
    });

    it.each(["Checkout", "Unavailable"])(
        "does not open a nested menu the pointer left for %s before it opened",
        (target) => {
            const { root, container } = renderMenu({
                items: [...ITEMS, { label: "Unavailable", action: "unavailable", disabled: true }],
            });
            act(() => {
                row("Tracked Branch").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
                vi.advanceTimersByTime(50);
                row(target).dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
                vi.advanceTimersByTime(200);
            });
            expect(rows().some((candidate) => candidate.textContent === "Pull")).toBe(false);

            unmount(root, container);
        },
    );

    it("moves with the arrow keys, enters with ArrowRight and leaves with Escape", () => {
        const { root, container, onClose, onSelect } = renderMenu({ focusFirstItem: true });
        act(() => {
            vi.runAllTimers();
        });
        expect(document.activeElement).toBe(row("Checkout"));

        const focused = (): HTMLElement => document.activeElement as HTMLElement;
        key(focused(), { key: "ArrowDown" });
        expect(focused()).toBe(row("Rename"));
        key(focused(), { key: "ArrowDown" });
        expect(focused()).toBe(row("Tracked Branch"));
        row("Checkout").focus();
        key(focused(), { key: "ArrowUp" });
        expect(focused()).toBe(row("Delete"));

        row("Tracked Branch").focus();
        key(row("Tracked Branch"), { key: "ArrowRight" });
        act(() => {
            vi.runAllTimers();
        });
        expect(document.activeElement).toBe(row("Pull"));

        // Escape inside the nested menu closes only that level and returns to its row.
        key(row("Pull"), { key: "Escape" });
        expect(onClose).not.toHaveBeenCalled();
        expect(rows().some((candidate) => candidate.textContent === "Pull")).toBe(false);
        expect(document.activeElement).toBe(row("Tracked Branch"));

        key(row("Tracked Branch"), { key: "Enter" });
        act(() => {
            vi.runAllTimers();
        });
        expect(onSelect).not.toHaveBeenCalled();
        key(row("Pull"), { key: "ArrowLeft" });
        expect(document.activeElement).toBe(row("Tracked Branch"));

        key(row("Tracked Branch"), { key: "Escape" });
        expect(onClose).toHaveBeenCalledTimes(1);

        unmount(root, container);
    });

    it("returns focus to the row when the pointer closes a keyboard-opened nested menu", () => {
        const { root, container } = renderMenu({ focusFirstItem: true });
        act(() => {
            vi.runAllTimers();
        });
        row("Tracked Branch").focus();
        key(row("Tracked Branch"), { key: "ArrowRight" });
        act(() => {
            vi.runAllTimers();
        });
        expect(document.activeElement).toBe(row("Pull"));

        act(() => {
            row("Checkout").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            vi.advanceTimersByTime(200);
        });
        expect(rows().some((candidate) => candidate.textContent === "Pull")).toBe(false);
        expect(document.activeElement).toBe(row("Tracked Branch"));

        unmount(root, container);
    });

    it("returns focus to the row when scrolling closes a keyboard-opened nested menu", () => {
        const { root, container } = renderMenu({ focusFirstItem: true });
        act(() => {
            vi.runAllTimers();
        });
        row("Tracked Branch").focus();
        key(row("Tracked Branch"), { key: "ArrowRight" });
        act(() => {
            vi.runAllTimers();
        });
        expect(document.activeElement).toBe(row("Pull"));

        act(() => {
            row("Checkout").parentElement?.dispatchEvent(new Event("scroll"));
        });
        expect(rows().some((candidate) => candidate.textContent === "Pull")).toBe(false);
        expect(document.activeElement).toBe(row("Tracked Branch"));

        unmount(root, container);
    });

    it("runs a shortcut for the level that has focus", () => {
        const { root, container, onSelect } = renderMenu({ focusFirstItem: true });
        act(() => {
            vi.runAllTimers();
        });
        row("Tracked Branch").focus();
        key(row("Tracked Branch"), { key: "ArrowRight" });
        act(() => {
            vi.runAllTimers();
        });

        key(row("Pull"), { key: "Delete" });
        expect(onSelect).toHaveBeenCalledTimes(1);
        expect(onSelect).toHaveBeenCalledWith("upstream:delete");

        unmount(root, container);
    });

    it("runs the shortcut of a nested menu the pointer opened, not the root's", () => {
        const { root, container, onSelect } = renderMenu();
        act(() => {
            row("Tracked Branch").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            vi.advanceTimersByTime(200);
        });
        // Focus never moved into the menu, so the document listener answers the key.
        key(document.body, { key: "Delete" });
        expect(onSelect.mock.calls).toEqual([["upstream:delete"]]);

        unmount(root, container);
    });

    it("runs the shortcut of a nested menu the pointer opened while the root kept focus", () => {
        const { root, container, onSelect } = renderMenu({ focusFirstItem: true });
        act(() => {
            vi.runAllTimers();
        });
        expect(document.activeElement).toBe(row("Checkout"));
        act(() => {
            row("Tracked Branch").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            vi.advanceTimersByTime(200);
        });
        expect(document.activeElement).toBe(row("Checkout"));

        key(row("Checkout"), { key: "Delete" });
        expect(onSelect.mock.calls).toEqual([["upstream:delete"]]);

        unmount(root, container);
    });

    it("ignores held keys and keys typed into a field", () => {
        const { root, container, onSelect } = renderMenu();
        const input = document.createElement("input");
        document.body.appendChild(input);
        key(input, { key: "Delete" });
        key(document.body, { key: "F2", repeat: true });
        expect(onSelect).not.toHaveBeenCalled();
        input.remove();

        unmount(root, container);
    });

    it("runs a root shortcut when the menu was opened with the mouse", () => {
        const { root, container, onSelect, onClose } = renderMenu();
        key(document.body, { key: "F2" });
        expect(onSelect).toHaveBeenCalledWith("rename");
        expect(onClose).toHaveBeenCalledTimes(1);

        unmount(root, container);
    });

    it("returns focus to the opener after a keyboard-opened menu closes", () => {
        const opener = document.createElement("button");
        document.body.appendChild(opener);
        opener.focus();
        const { root, container } = renderMenu({ focusFirstItem: true });
        act(() => {
            vi.runAllTimers();
        });
        expect(document.activeElement).toBe(row("Checkout"));

        unmount(root, container);
        expect(document.activeElement).toBe(opener);
        opener.remove();
    });
});

describe("matchesMenuShortcut", () => {
    const base = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
    const push = { keys: ["k"], primary: true, shift: true } as const;

    it("uses Command on macOS and Control elsewhere", () => {
        expect(
            matchesMenuShortcut({ ...base, key: "K", metaKey: true, shiftKey: true }, push, true),
        ).toBe(true);
        expect(
            matchesMenuShortcut({ ...base, key: "K", ctrlKey: true, shiftKey: true }, push, true),
        ).toBe(false);
        expect(
            matchesMenuShortcut({ ...base, key: "K", ctrlKey: true, shiftKey: true }, push, false),
        ).toBe(true);
    });

    it("rejects modifiers the shortcut does not name", () => {
        expect(matchesMenuShortcut({ ...base, key: "F2" }, { keys: ["F2"] }, true)).toBe(true);
        expect(
            matchesMenuShortcut({ ...base, key: "F2", shiftKey: true }, { keys: ["F2"] }, true),
        ).toBe(false);
        expect(
            matchesMenuShortcut({ ...base, key: "F2", altKey: true }, { keys: ["F2"] }, true),
        ).toBe(false);
        expect(matchesMenuShortcut({ ...base, key: "k", metaKey: true }, push, true)).toBe(false);
    });
});
