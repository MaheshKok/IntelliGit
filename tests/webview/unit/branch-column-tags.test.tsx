// @vitest-environment jsdom

import React, { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch } from "../../../src/types";
import {
    MAX_TAG_FILTER_LENGTH,
    MAX_TAG_WINDOW,
    type TagRow,
    type TagsInbound,
} from "../../../src/webviews/protocol/tags";
import { BranchColumn } from "../../../src/webviews/react/BranchColumn";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

const api = vi.hoisted(() => ({
    expandedSections: ["local", "remote", "tags"] as string[],
    postMessage: vi.fn(),
}));

vi.mock("../../../src/webviews/react/shared/vscodeApi", () => ({
    getVsCodeApi: () => ({
        getState: () => ({
            branchColumn: {
                branchFilter: "",
                expandedSections: api.expandedSections,
                expandedFolders: [],
            },
        }),
        setState: vi.fn(),
        postMessage: api.postMessage,
    }),
}));

initReactDomTestEnvironment();

beforeEach(() => {
    installWebviewI18n();
    api.postMessage.mockClear();
    api.expandedSections = ["local", "remote", "tags"];
});

const BRANCHES: Branch[] = [
    { name: "main", hash: "abc1234", isRemote: false, isCurrent: true, ahead: 0, behind: 0 },
];

function tagRow(name: string, annotated = false): TagRow {
    const hash = `${name.length}`.repeat(40).slice(0, 40);
    return { name, hash, objectHash: annotated ? "a".repeat(40) : hash, annotated };
}

const TAGS: TagRow[] = [
    tagRow("release/side"),
    tagRow("v2.0", true),
    tagRow("release/old"),
    tagRow("v1.0"),
];

function posted(type: string): Array<Record<string, unknown>> {
    return api.postMessage.mock.calls
        .map(([message]) => message as Record<string, unknown>)
        .filter((message) => message.type === type);
}

function lastRequestId(): number {
    const request = posted("requestTags").at(-1);
    if (!request) throw new Error("No tag request was posted.");
    return request.requestId as number;
}

function answer(message: Omit<TagsInbound, "type" | "requestId">, requestId = lastRequestId()) {
    act(() => {
        window.dispatchEvent(
            new MessageEvent("message", { data: { type: "setTags", requestId, ...message } }),
        );
    });
}

function renderColumn(props: Partial<React.ComponentProps<typeof BranchColumn>> = {}) {
    const onSelectBranch = vi.fn();
    const element = (overrides: Partial<React.ComponentProps<typeof BranchColumn>> = {}) => (
        <BranchColumn
            branches={BRANCHES}
            selectedBranch={null}
            onSelectBranch={onSelectBranch}
            onBranchAction={vi.fn()}
            onCompareWithCurrent={vi.fn()}
            {...props}
            {...overrides}
        />
    );
    const mounted = mount(element());
    return {
        ...mounted,
        onSelectBranch,
        rerender: (overrides: Partial<React.ComponentProps<typeof BranchColumn>>) =>
            act(() => mounted.root.render(element(overrides))),
    };
}

function tagRows(container: HTMLElement): string[] {
    return Array.from(container.querySelectorAll<HTMLElement>("[data-tag-section] button")).map(
        (button) => button.textContent ?? "",
    );
}

function tagButton(container: HTMLElement, name: string): HTMLElement {
    const match = container.querySelector<HTMLElement>(`[data-tag-name="${name}"]`);
    if (!match) throw new Error(`Missing tag row ${name}`);
    return match;
}

function sectionHeader(container: HTMLElement, label: string): HTMLElement {
    const header = Array.from(
        container.querySelectorAll<HTMLElement>("button[aria-expanded]"),
    ).find((button) => button.textContent === label);
    if (!header) throw new Error(`Missing section ${label}`);
    return header;
}

function menuLayout(): string[] {
    const menu = document.querySelector('[role="menu"]');
    return Array.from(menu?.children ?? [])
        .filter((child) => child.tagName === "HR" || child.getAttribute("role") === "menuitem")
        .map((child) => (child.tagName === "HR" ? "|" : (child.textContent ?? "")));
}

describe("BranchColumn Tags section", () => {
    it("asks for no tag while the section is closed, and for the first window once it opens", () => {
        api.expandedSections = ["local", "remote"];
        const { root, container } = renderColumn();
        const header = sectionHeader(container, "Tags");
        expect(header.getAttribute("aria-expanded")).toBe("false");
        expect(posted("requestTags")).toEqual([]);

        act(() => header.click());
        expect(posted("requestTags")).toEqual([
            { type: "requestTags", requestId: expect.any(Number), filter: "", limit: 200 },
        ]);
        expect(tagRows(container)).toEqual([]);
        expect(container.textContent).toContain("Loading tags…");
        unmount(root, container);
    });

    it("groups the answer by slash prefixes in the host's newest-first order", () => {
        const { root, container } = renderColumn();
        answer({ tags: TAGS, matched: 4, total: 4, repoKey: "/repo" });

        expect(tagRows(container)).toEqual(["release", "v2.0", "v1.0"]);
        act(() => sectionHeader(container, "release").click());
        expect(tagRows(container)).toEqual(["release", "side", "old", "v2.0", "v1.0"]);
        expect(tagButton(container, "v2.0").title).toBe(`Annotated tag on ${"4".repeat(8)}`);
        expect(tagButton(container, "v1.0").title).toBe(`Lightweight tag on ${"4".repeat(8)}`);
        unmount(root, container);
    });

    it("takes only the answer to the newest request", () => {
        const { root, container } = renderColumn();
        const first = lastRequestId();
        const search = container.querySelector<HTMLInputElement>("input")!;
        act(() => {
            const setValue = Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                "value",
            )!.set!;
            setValue.call(search, "V1 ");
            search.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(posted("requestTags").at(-1)).toMatchObject({ filter: "v1", limit: 200 });

        answer({ tags: TAGS, matched: 4, total: 4 }, first);
        expect(tagRows(container)).toEqual([]);
        answer({ tags: [tagRow("v1.0")], matched: 1, total: 4 });
        expect(tagRows(container)).toEqual(["v1.0"]);
        // The tag matches, so the branch tree does not claim that nothing does.
        expect(container.textContent).not.toContain("No matching branches");
        unmount(root, container);
    });

    it("claims no match only once the open Tags section has read that none matches", () => {
        const { root, container } = renderColumn();
        const search = container.querySelector<HTMLInputElement>("input")!;
        act(() => {
            const setValue = Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                "value",
            )!.set!;
            setValue.call(search, "zz");
            search.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(container.textContent, "the tags are still being read").not.toContain(
            "No matching branches",
        );
        answer({ tags: [], matched: 0, total: 0, failed: true });
        expect(container.textContent, "the tags could not be read").not.toContain(
            "No matching branches",
        );
        answer({ tags: [], matched: 0, total: 4 });
        expect(container.textContent).toContain("No matching branches");
        act(() => {
            const setValue = Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                "value",
            )!.set!;
            setValue.call(search, "z");
            search.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(
            container.textContent,
            "the answer kept from the last search is not this search's",
        ).not.toContain("No matching branches");
        unmount(root, container);
    });

    it("asks for the next window with Show More, and starts over for another search", () => {
        const { root, container } = renderColumn();
        answer({ tags: TAGS.slice(0, 2), matched: 5, total: 9 });
        const showMore = container.querySelector<HTMLElement>("[data-tag-show-more]");
        expect(showMore?.textContent).toBe("Show More (2 of 5)");

        act(() => showMore!.click());
        expect(posted("requestTags").at(-1)).toMatchObject({ filter: "", limit: 400 });

        const search = container.querySelector<HTMLInputElement>("input")!;
        act(() => {
            const setValue = Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                "value",
            )!.set!;
            setValue.call(search, "rel");
            search.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(posted("requestTags").at(-1)).toMatchObject({ filter: "rel", limit: 200 });
        unmount(root, container);
    });

    it("asks again when the branch lists arrive again, which is when tags may change", () => {
        const { root, container, rerender } = renderColumn();
        const before = posted("requestTags").length;
        rerender({ branches: [...BRANCHES] });
        expect(posted("requestTags")).toHaveLength(before + 1);
        unmount(root, container);
    });

    it("filters the log by the clicked tag's full ref and marks that row", () => {
        const { root, container, onSelectBranch, rerender } = renderColumn();
        answer({ tags: TAGS, matched: 4, total: 4 });
        act(() => tagButton(container, "v1.0").click());
        expect(onSelectBranch).toHaveBeenCalledWith("refs/tags/v1.0");

        rerender({ selectedBranch: "refs/tags/v1.0" });
        expect(tagButton(container, "v1.0").classList.contains("selected")).toBe(true);
        expect(tagButton(container, "v2.0").classList.contains("selected")).toBe(false);
        unmount(root, container);
    });

    it("opens the tag menu in JetBrains order and sends the action with the row's repository", () => {
        const { root, container } = renderColumn();
        answer({ tags: TAGS, matched: 4, total: 4, repoKey: "/repo" });
        act(() => {
            tagButton(container, "v2.0").dispatchEvent(
                new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }),
            );
        });
        const deleteHint = /Mac/.test(navigator.platform) ? "⌫" : "Delete";
        expect(menuLayout()).toEqual([
            "Checkout",
            "New Branch from 'v2.0'…",
            "|",
            "Show Diff with Working Tree",
            "|",
            "Merge 'v2.0' into 'main'",
            "|",
            "Push Tag",
            "|",
            `Delete${deleteHint}`,
            "Delete on Server",
        ]);

        const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
            (candidate) => candidate.textContent === "Delete on Server",
        )!;
        act(() => item.click());
        expect(posted("tagAction")).toEqual([
            {
                type: "tagAction",
                action: "deleteTagOnServer",
                tagName: "v2.0",
                seenCurrentBranch: "main",
                seenObjectHash: "a".repeat(40),
                repositoryRoot: "/repo",
            },
        ]);
        unmount(root, container);
    });

    it("deletes the focused tag with the Delete key, but not on a held key", () => {
        const { root, container } = renderColumn();
        answer({ tags: TAGS, matched: 4, total: 4, repoKey: "/repo" });
        const row = tagButton(container, "v1.0");
        act(() => {
            row.dispatchEvent(
                new KeyboardEvent("keydown", { bubbles: true, key: "Delete", repeat: true }),
            );
            row.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Delete" }));
        });
        expect(posted("tagAction")).toEqual([
            {
                type: "tagAction",
                action: "deleteTag",
                tagName: "v1.0",
                seenCurrentBranch: "main",
                seenObjectHash: tagRow("v1.0").objectHash,
                repositoryRoot: "/repo",
            },
        ]);
        unmount(root, container);
    });

    it("names each tag row by its full name and says which one is selected", () => {
        const { root, container, rerender } = renderColumn({
            selectedBranch: "refs/tags/release/v1",
        });
        answer({ tags: [tagRow("release/v1"), tagRow("preview/v1")], matched: 2, total: 2 });
        act(() => sectionHeader(container, "release").click());
        act(() => sectionHeader(container, "preview").click());
        const release = tagButton(container, "release/v1");
        const preview = tagButton(container, "preview/v1");
        expect(
            [release.getAttribute("aria-label"), preview.getAttribute("aria-label")],
            "two rows that both read v1 must not sound the same",
        ).toEqual(["release/v1", "preview/v1"]);
        expect(
            [release.getAttribute("aria-pressed"), preview.getAttribute("aria-pressed")],
            "the selected row must say so to a screen reader, not only in colour",
        ).toEqual(["true", "false"]);
        rerender({ selectedBranch: null });
        expect(tagButton(container, "release/v1").getAttribute("aria-pressed")).toBe("false");
        unmount(root, container);
    });

    it("offers only Push and Delete for a tag of a tree, and shows no history for it", () => {
        const { root, container, onSelectBranch } = renderColumn();
        const snapshot: TagRow = { ...tagRow("snapshot"), targetType: "tree" };
        answer({ tags: [snapshot, tagRow("v1.0")], matched: 2, total: 2, repoKey: "/repo" });
        const row = tagButton(container, "snapshot");
        expect(row.title).toBe(`Tag on ${"8".repeat(8)}, which is not a commit`);
        act(() => row.click());
        expect(onSelectBranch, "a tree has no history to show").not.toHaveBeenCalled();
        act(() => {
            row.dispatchEvent(
                new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }),
            );
        });
        const deleteHint = /Mac/.test(navigator.platform) ? "⌫" : "Delete";
        expect(menuLayout(), "the commit actions must be gone for a tag of a tree").toEqual([
            "Push Tag",
            "|",
            `Delete${deleteHint}`,
            "Delete on Server",
        ]);
        unmount(root, container);
    });

    it("says when only the newest tags could be listed", () => {
        const { root, container } = renderColumn();
        answer({ tags: TAGS, matched: 4, total: 4, truncated: true });
        expect(container.textContent).toContain("Only the newest 4 tags can be listed");
        answer({ tags: TAGS, matched: 4, total: 4 });
        expect(container.textContent).not.toContain("Only the newest");
        unmount(root, container);
    });

    it("points to the search once the largest window is shown", () => {
        const { root, container } = renderColumn();
        const many = Array.from({ length: MAX_TAG_WINDOW }, (_, index) => tagRow(`t${index}`));
        answer({ tags: many, matched: MAX_TAG_WINDOW + 5, total: MAX_TAG_WINDOW + 5 });
        expect(container.querySelector("[data-tag-show-more]")).toBeNull();
        expect(container.textContent).toContain("Search to find the other 5 tags");
        unmount(root, container);
    });

    it("says when there are no tags or they could not be read", () => {
        const { root, container } = renderColumn();
        answer({ tags: [], matched: 0, total: 0 });
        expect(container.textContent).toContain("No tags");
        answer({ tags: [], matched: 0, total: 0, failed: true });
        expect(container.textContent).toContain("Tags could not be read");
        unmount(root, container);
    });

    it("never asks for a larger window than the host shows", () => {
        const { root, container } = renderColumn();
        answer({ tags: TAGS.slice(0, 2), matched: MAX_TAG_WINDOW * 2, total: MAX_TAG_WINDOW * 2 });
        const showMore = container.querySelector<HTMLElement>("[data-tag-show-more]")!;
        for (let click = 0; click < MAX_TAG_WINDOW / 200 + 2; click++) act(() => showMore.click());
        const limits = posted("requestTags").map((request) => request.limit as number);
        expect(Math.max(...limits)).toBe(MAX_TAG_WINDOW);
        unmount(root, container);
    });

    it("answers a search longer than any tag name itself, with no match", () => {
        const { root, container } = renderColumn();
        answer({ tags: TAGS, matched: 4, total: 4 });
        const before = posted("requestTags").length;
        const search = container.querySelector<HTMLInputElement>("input")!;
        act(() => {
            const setValue = Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                "value",
            )!.set!;
            setValue.call(search, "x".repeat(MAX_TAG_FILTER_LENGTH + 1));
            search.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(posted("requestTags")).toHaveLength(before);
        expect(tagRows(container)).toEqual([]);
        unmount(root, container);
    });
});
