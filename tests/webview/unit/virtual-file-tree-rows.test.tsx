// @vitest-environment jsdom
import React from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualFileTreeRows } from "../../../src/webviews/react/shared/components/VirtualFileTreeRows";
import type { TreeEntry } from "../../../src/webviews/react/shared/fileTree";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";

// Windowed rows below other content in one scroller: the content above can shrink, or mount
// later, without the scroller scrolling or resizing, and the rows must still be drawn.

initReactDomTestEnvironment();

interface File {
    path: string;
    status: string;
    additions: number;
    deletions: number;
}

const entries: TreeEntry<File>[] = Array.from({ length: 5 }, (_, index) => ({
    type: "file",
    file: { path: `ignored${index}.log`, status: "!", additions: 0, deletions: 0 },
}));

/** Fires only for elements the component asked to watch, as a real ResizeObserver does. */
class FakeResizeObserver {
    static all: FakeResizeObserver[] = [];
    readonly targets = new Set<Element>();
    constructor(readonly callback: ResizeObserverCallback) {
        FakeResizeObserver.all.push(this);
    }
    observe(target: Element): void {
        this.targets.add(target);
    }
    unobserve(target: Element): void {
        this.targets.delete(target);
    }
    disconnect(): void {
        this.targets.clear();
    }
}

let frames: FrameRequestCallback[] = [];
let rowsTop = 0;
let mounted: ReturnType<typeof mount> | undefined;

beforeEach(() => {
    FakeResizeObserver.all = [];
    frames = [];
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
        frames.push(callback);
        return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(260);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement,
    ) {
        const top = this.dataset.testid === "rows" ? rowsTop : 0;
        return {
            top,
            bottom: top,
            left: 0,
            right: 0,
            height: 0,
            width: 0,
            x: 0,
            y: top,
        } as DOMRect;
    });
});

afterEach(() => {
    if (mounted) unmount(mounted.root, mounted.container);
    mounted = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

function panel(above: boolean): React.ReactElement {
    return (
        <div style={{ overflowY: "auto" }}>
            {above ? <div data-testid="above" /> : null}
            <VirtualFileTreeRows
                virtualize
                testId="rows"
                entries={entries}
                depth={0}
                isDirectoryExpanded={() => false}
                onToggleDirectory={() => undefined}
                fileWiring={() => ({ isSelected: false, onSelect: () => undefined })}
            />
        </div>
    );
}

function drawn(): number {
    return mounted!.container.querySelectorAll("[data-virtual-row-index]").length;
}

/** Reports a size change of `element` to the observers watching it, then runs the frame. */
function resize(element: Element): void {
    act(() => {
        for (const observer of FakeResizeObserver.all) {
            if (observer.targets.has(element)) observer.callback([], observer);
        }
        for (const frame of frames.splice(0)) frame(0);
    });
}

describe("VirtualFileTreeRows below other content", () => {
    it("draws its rows once the content above shrinks, with the scroller still at the top", () => {
        // Mounted 944px down in a 260px scroller, as under 40 expanded Changes rows.
        rowsTop = 944;
        mounted = mount(panel(true));
        expect(drawn(), "nothing is in view yet").toBe(0);

        rowsTop = 62;
        resize(mounted.container.querySelector('[data-testid="above"]')!);

        expect(drawn(), "rows in view after Changes collapses").toBe(5);
    });

    it("also follows content that mounts above it later", async () => {
        rowsTop = 944;
        mounted = mount(panel(false));
        act(() => mounted!.root.render(panel(true)));
        // A MutationObserver reports the new child in a microtask; its frame measures at once.
        await act(async () => undefined);
        act(() => {
            for (const frame of frames.splice(0)) frame(0);
        });
        expect(drawn(), "nothing is in view after the group mounts").toBe(0);

        rowsTop = 62;
        resize(mounted.container.querySelector('[data-testid="above"]')!);

        expect(drawn(), "rows in view after the later group shrinks").toBe(5);
    });

    it("stops watching content removed from above it", async () => {
        mounted = mount(panel(true));
        const above = mounted.container.querySelector('[data-testid="above"]')!;
        act(() => mounted!.root.render(panel(false)));
        await act(async () => undefined);

        expect(FakeResizeObserver.all.some((observer) => observer.targets.has(above))).toBe(false);
    });

    it("stops watching everything when it unmounts", async () => {
        mounted = mount(panel(true));
        const scroller = mounted.container.firstElementChild!;
        unmount(mounted.root, mounted.container);
        mounted = undefined;
        // Nothing may start watching what is added to the old scroller afterwards.
        scroller.append(document.createElement("div"));
        await act(async () => undefined);

        expect(FakeResizeObserver.all.every((observer) => observer.targets.size === 0)).toBe(true);
    });
});
