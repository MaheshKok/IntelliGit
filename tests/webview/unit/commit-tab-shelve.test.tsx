// @vitest-environment jsdom

import React, { act } from "react";
import { ChakraProvider } from "@chakra-ui/react";
import { describe, expect, it, vi } from "vitest";
import type { WorkingFile } from "../../../src/types";
import { CommitTab } from "../../../src/webviews/react/commit-panel/components/CommitTab";
import theme from "../../../src/webviews/react/commit-panel/theme";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";

const vscode = vi.hoisted(() => ({
    postMessage: vi.fn(),
    getState: vi.fn(() => ({})),
    setState: vi.fn(),
}));

vi.mock("../../../src/webviews/react/shared/vscodeApi", () => ({ getVsCodeApi: () => vscode }));

initReactDomTestEnvironment();

const files: WorkingFile[] = [
    { path: "src/a.ts", status: "M", staged: false, additions: 1, deletions: 0 },
    { path: "src/b.ts", status: "A", staged: false, additions: 1, deletions: 0 },
];

// A second list turns on the changelist UI; one list keeps the plain panel.
const twoLists = [
    { id: "default", name: "Default" },
    { id: "feature", name: "Feature" },
];

function click(element: Element): void {
    act(() => element.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}

function menuItem(label: string): HTMLElement {
    const item = Array.from(
        document.querySelectorAll<HTMLElement>(".intelligit-context-item"),
    ).find((candidate) => candidate.textContent?.trim() === label);
    if (!item) throw new Error(`Missing menu item: ${label}`);
    return item;
}

function renderCommitTab({
    commitMessage = "draft shelf",
    activeOperation = "none",
    rebaseControl = undefined,
    checkedPaths = new Set(["src/a.ts"]),
    workingFiles = files,
    showIgnoredFiles = false,
}: {
    commitMessage?: string;
    activeOperation?: "none" | "merge" | "cherry-pick" | "revert" | "rebase";
    rebaseControl?: "owned" | "unowned" | "foreign";
    checkedPaths?: Set<string>;
    workingFiles?: WorkingFile[];
    showIgnoredFiles?: boolean;
} = {}) {
    return mount(
        <ChakraProvider theme={theme}>
            <CommitTab
                repositoryRoot="/repo"
                files={workingFiles}
                commitMessage={commitMessage}
                isAmend={false}
                amendBranchCommits={[]}
                amendBranchHistoryLoaded
                isRefreshing={false}
                checkedPaths={checkedPaths}
                onToggleFile={vi.fn()}
                onToggleFolder={vi.fn()}
                onToggleSection={vi.fn()}
                isAllChecked={() => false}
                isSomeChecked={() => false}
                onMessageChange={vi.fn()}
                onAmendChange={vi.fn()}
                onCommit={vi.fn()}
                canCommit={false}
                onPush={vi.fn()}
                canPush={false}
                pushLabel="Push"
                currentBranchName={null}
                currentBranchUpstream={null}
                groupByDir={false}
                showIgnoredFiles={showIgnoredFiles}
                onToggleGroupBy={vi.fn()}
                onToggleShowIgnoredFiles={vi.fn()}
                catalogGeneration={12}
                activeOperation={activeOperation}
                rebaseControl={rebaseControl}
            />
        </ChakraProvider>,
    );
}

describe("CommitTab Collapse All", () => {
    it.each([
        [true, false],
        [false, true],
    ])(
        "with no changes, the shown Ignored Files group (%s) decides whether Collapse All is disabled (%s)",
        (showIgnoredFiles, disabled) => {
            const { root, container } = renderCommitTab({ workingFiles: [], showIgnoredFiles });
            const button = (label: string) =>
                container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

            expect(button("Collapse All")?.disabled).toBe(disabled);
            // Nothing else has rows to expand or diff.
            expect(button("Expand All")?.disabled).toBe(true);
            unmount(root, container);
        },
    );
});

describe("CommitTab shelving", () => {
    it("one changelist keeps the plain panel with only a New changelist entry", () => {
        vscode.postMessage.mockReset();
        const { root, container } = renderCommitTab();
        act(() =>
            window.dispatchEvent(
                new MessageEvent("message", {
                    data: {
                        type: "setChangelists",
                        repositoryRoot: "/repo",
                        state: {
                            revision: 1,
                            activeId: "default",
                            lists: [{ id: "default", name: "Default" }],
                            files: {},
                            changes: {},
                        },
                    },
                }),
            ),
        );
        expect(container.querySelector('select[aria-label="Changelists"]')).toBeNull();
        expect(container.querySelector("[data-changelist-id]")).toBeNull();
        expect(container.textContent).not.toContain("Save Selected Whole Files to Shelf");
        const create = container.querySelector<HTMLButtonElement>(
            'button[aria-label="New changelist"]',
        );
        expect(create, "New changelist toolbar entry").not.toBeNull();
        click(create!);
        expect(vscode.postMessage).toHaveBeenLastCalledWith(
            expect.objectContaining({ type: "changelistAction", action: "create", revision: 1 }),
        );
        unmount(root, container);
    });
    it("explicit whole-file Save is absent with zero selected files", () => {
        vscode.postMessage.mockReset();
        const { root, container } = renderCommitTab({ checkedPaths: new Set() });
        act(() =>
            window.dispatchEvent(
                new MessageEvent("message", {
                    data: {
                        type: "setChangelists",
                        repositoryRoot: "/repo",
                        state: {
                            revision: 1,
                            activeId: "default",
                            lists: twoLists,
                            files: {},
                            changes: {},
                        },
                    },
                }),
            ),
        );
        const button = Array.from(container.querySelectorAll("button")).find(
            (item) => item.textContent === "Save Selected Whole Files to Shelf",
        );
        expect(container.querySelector("[data-changelist-id]"), "list UI is on").not.toBeNull();
        expect(button).toBeUndefined();
        expect(
            vscode.postMessage.mock.calls.some(
                ([message]) => message.type === "saveChangelistShelf",
            ),
        ).toBe(false);
        unmount(root, container);
    });
    it("scoped Save sends captured list or explicit whole-file identity and ignores stale replies", () => {
        vscode.postMessage.mockReset();
        const { root, container } = renderCommitTab();
        act(() =>
            window.dispatchEvent(
                new MessageEvent("message", {
                    data: {
                        type: "setChangelists",
                        repositoryRoot: "/repo",
                        state: {
                            revision: 7,
                            activeId: "default",
                            lists: twoLists,
                            files: { "src/a.ts": "default", "src/b.ts": "default" },
                            changes: {},
                        },
                    },
                }),
            ),
        );
        const save = Array.from(container.querySelectorAll("button")).find(
            (button) => button.textContent === "Save Selected Whole Files to Shelf",
        );
        expect(save, "explicit whole-file Save is available").toBeDefined();
        click(save!);
        const request = vscode.postMessage.mock.calls
            .map(([value]) => value)
            .find((value) => value.type === "saveChangelistShelf");
        expect(request).toMatchObject({
            repositoryRoot: "/repo",
            revision: 7,
            scope: "files",
            listId: "all",
            paths: ["src/a.ts"],
            requestId: expect.any(String),
        });
        act(() =>
            window.dispatchEvent(
                new MessageEvent("message", {
                    data: {
                        type: "changelistShelfResult",
                        repositoryRoot: "/repo",
                        requestId: "stale",
                        message: "wrong result",
                    },
                }),
            ),
        );
        expect(container.textContent).not.toContain("wrong result");
        act(() =>
            window.dispatchEvent(
                new MessageEvent("message", {
                    data: {
                        type: "changelistShelfResult",
                        repositoryRoot: "/repo",
                        requestId: request.requestId,
                        message: "Shelf saved",
                    },
                }),
            ),
        );
        expect(container.textContent).toContain("Shelf saved");
        act(() =>
            window.dispatchEvent(
                new MessageEvent("message", {
                    data: {
                        type: "setChangelists",
                        repositoryRoot: "/repo",
                        state: {
                            revision: 7,
                            activeId: "default",
                            lists: twoLists,
                            files: { "src/a.ts": "default", "src/b.ts": "default" },
                            changes: {},
                        },
                    },
                }),
            ),
        );
        expect(
            container.textContent,
            "terminal Save notice survives the host metadata refresh",
        ).toContain("Shelf saved");
        const actions =
            container.querySelector('[aria-label="Changelist actions: Default"]') ??
            Array.from(container.querySelectorAll("button")).find(
                (button) =>
                    button.getAttribute("aria-label")?.includes("Default") &&
                    button.getAttribute("aria-expanded") === null &&
                    button.getAttribute("aria-pressed") === null,
            );
        expect(actions).toBeDefined();
        click(actions!);
        click(menuItem("Save to Shelf"));
        expect(vscode.postMessage).toHaveBeenLastCalledWith(
            expect.objectContaining({
                type: "saveChangelistShelf",
                scope: "list",
                listId: "default",
                revision: 7,
                repositoryRoot: "/repo",
                requestId: expect.any(String),
            }),
        );
        unmount(root, container);
    });

    it("posts repository-scoped Continue Rebase and Abort Rebase commands", () => {
        vscode.postMessage.mockReset();
        const { root, container } = renderCommitTab({
            activeOperation: "rebase",
            rebaseControl: "owned",
        });

        const continueButton = Array.from(container.querySelectorAll("button")).find(
            (button) => button.textContent === "Continue Rebase",
        );
        const abortButton = Array.from(container.querySelectorAll("button")).find(
            (button) => button.textContent === "Abort Rebase",
        );
        if (!continueButton || !abortButton) throw new Error("Missing rebase controls");
        click(continueButton);
        click(abortButton);

        expect(vscode.postMessage).toHaveBeenNthCalledWith(1, {
            type: "loadChangelists",
            repositoryRoot: "/repo",
        });
        expect(vscode.postMessage).toHaveBeenNthCalledWith(2, {
            type: "continueRebase",
            repositoryRoot: "/repo",
        });
        expect(vscode.postMessage).toHaveBeenNthCalledWith(3, {
            type: "abortRebase",
            repositoryRoot: "/repo",
        });
        unmount(root, container);
    });

    it("suggests a date-free default shelf name when the menu opens", () => {
        const { root, container } = renderCommitTab({ commitMessage: "" });
        const tab = container.querySelector('[data-testid="commit-tab"]') as HTMLElement;
        act(() =>
            tab.dispatchEvent(
                new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }),
            ),
        );
        click(menuItem("Shelve Changes…"));
        // The shelf row prints its creation date in the meta column, so the name is a
        // plain label rather than a second copy of the same timestamp.
        expect(
            (document.querySelector('input[aria-label="Shelf name"]') as HTMLInputElement).value,
        ).toBe("Uncommitted changes");
        unmount(root, container);
    });

    it("leaves FileRow context menus to VS Code and opens shelf actions at the cursor elsewhere", () => {
        const { root, container } = renderCommitTab();
        const tab = container.querySelector('[data-testid="commit-tab"]') as HTMLElement;
        const fileRow = container.querySelector("[data-vscode-context]") as HTMLElement;
        expect(fileRow).not.toBeNull();

        const fileEvent = new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 13,
            clientY: 17,
        });
        act(() => fileRow.dispatchEvent(fileEvent));
        expect(fileEvent.defaultPrevented).toBe(false);
        expect(document.querySelector(".intelligit-context-menu")).toBeNull();

        const emptyEvent = new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 31,
            clientY: 47,
        });
        act(() => tab.dispatchEvent(emptyEvent));
        const menu = document.querySelector('[role="menu"]') as HTMLElement;
        expect(emptyEvent.defaultPrevented).toBe(true);
        expect(menu.style.left).toBe("31px");
        expect(menu.style.top).toBe("47px");
        unmount(root, container);
    });

    it("leaves the commit message box to its native context menu", () => {
        const { root, container } = renderCommitTab();
        const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
        expect(textarea).not.toBeNull();

        const event = new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 5,
            clientY: 7,
        });
        act(() => textarea.dispatchEvent(event));
        // Shelving acts on the file list; hijacking the editor would also cost the
        // message box its native cut/copy/paste menu.
        expect(event.defaultPrevented).toBe(false);
        expect(document.querySelector('[role="menu"]')).toBeNull();
        unmount(root, container);
    });

    it("suppresses every context menu on the generate button", () => {
        const { root, container } = renderCommitTab();
        const generate = container.querySelector(
            '[aria-label="Generate commit message"]',
        ) as HTMLElement;
        expect(generate).not.toBeNull();

        const event = new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 5,
            clientY: 7,
        });
        act(() => generate.dispatchEvent(event));
        // An icon button has nothing to cut, copy, or paste, so the native menu is noise.
        expect(event.defaultPrevented).toBe(true);
        expect(document.querySelector('[role="menu"]')).toBeNull();
        unmount(root, container);
    });

    it("opens a per-file shelve dialog from the context menu and preserves draft-name whitespace", () => {
        vscode.postMessage.mockReset();
        const { root, container } = renderCommitTab();
        const tab = container.querySelector('[data-testid="commit-tab"]') as HTMLElement;

        act(() =>
            tab.dispatchEvent(
                new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }),
            ),
        );
        click(menuItem("Shelve Changes…"));
        const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
        expect(
            (dialog.querySelector('input[aria-label="Shelf name"]') as HTMLInputElement).value,
        ).toBe("draft shelf");
        click(
            Array.from(dialog.querySelectorAll("button")).find(
                (button) => button.textContent === "Shelve Changes",
            )!,
        );

        expect(vscode.postMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                type: "shelveSave",
                repositoryRoot: "/repo",
                name: "draft shelf",
                paths: ["src/a.ts"],
                silent: false,
                keepLocal: false,
                expectedCatalogGeneration: 12,
            }),
        );
        unmount(root, container);
    });

    it("offers silent and keep-local shelf actions", () => {
        vscode.postMessage.mockReset();
        const { root, container } = renderCommitTab();
        const tab = container.querySelector('[data-testid="commit-tab"]') as HTMLElement;

        act(() =>
            tab.dispatchEvent(
                new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }),
            ),
        );
        click(menuItem("Shelve Silently"));
        expect(vscode.postMessage).toHaveBeenLastCalledWith(
            expect.objectContaining({
                type: "shelveSave",
                paths: ["src/a.ts"],
                silent: true,
                keepLocal: false,
            }),
        );
        act(() =>
            tab.dispatchEvent(
                new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }),
            ),
        );
        click(menuItem("Save to Shelf"));
        expect(vscode.postMessage).toHaveBeenLastCalledWith(
            expect.objectContaining({
                type: "shelveSave",
                paths: ["src/a.ts"],
                keepLocal: true,
            }),
        );
        unmount(root, container);
    });

    it("exposes a focusable horizontal resize separator with clamped arrow controls", () => {
        const { root, container } = renderCommitTab();
        const tab = container.querySelector('[data-testid="commit-tab"]') as HTMLElement;
        Object.defineProperty(tab, "clientHeight", { configurable: true, value: 600 });
        const separator = container.querySelector('[role="separator"]') as HTMLElement;
        const bottomArea = separator.nextElementSibling as HTMLElement;

        expect(separator.getAttribute("aria-orientation")).toBe("horizontal");
        expect(separator.tabIndex).toBe(0);
        act(() =>
            separator.dispatchEvent(
                new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowUp" }),
            ),
        );
        expect(getComputedStyle(bottomArea).height).toBe("190px");
        act(() =>
            separator.dispatchEvent(
                new KeyboardEvent("keydown", {
                    bubbles: true,
                    cancelable: true,
                    key: "ArrowDown",
                }),
            ),
        );
        expect(getComputedStyle(bottomArea).height).toBe("180px");
        act(() =>
            separator.dispatchEvent(
                new KeyboardEvent("keydown", {
                    bubbles: true,
                    cancelable: true,
                    key: "ArrowDown",
                }),
            ),
        );
        expect(getComputedStyle(bottomArea).height).toBe("180px");
        act(() => {
            for (let count = 0; count < 50; count += 1) {
                separator.dispatchEvent(
                    new KeyboardEvent("keydown", {
                        bubbles: true,
                        cancelable: true,
                        key: "ArrowUp",
                    }),
                );
            }
        });
        expect(getComputedStyle(bottomArea).height).toBe("540px");
        const unhandled = new KeyboardEvent("keydown", {
            bubbles: true,
            cancelable: true,
            key: "Enter",
        });
        act(() => separator.dispatchEvent(unhandled));
        expect(unhandled.defaultPrevented).toBe(false);
        unmount(root, container);
    });
});

describe("CommitTab changelist actions", () => {
    it("Select whole file sends only the checked files that showed a selection", () => {
        vscode.postMessage.mockReset();
        const { root, container } = renderCommitTab({
            checkedPaths: new Set(["src/a.ts", "src/b.ts"]),
        });
        act(() =>
            window.dispatchEvent(
                new MessageEvent("message", {
                    data: {
                        type: "setChangelists",
                        repositoryRoot: "/repo",
                        state: {
                            revision: 3,
                            activeId: "default",
                            lists: twoLists,
                            files: { "src/a.ts": "default", "src/b.ts": "default" },
                            changes: {
                                "src/a.ts": {
                                    contentId: "a",
                                    lines: {},
                                    selections: { all: { contentId: "a", lineIds: [], total: 1 } },
                                },
                                "src/b.ts": { contentId: "b", lines: {} },
                            },
                        },
                    },
                }),
            ),
        );
        const reset = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Select whole file"]',
        );
        expect(reset?.disabled, "a shown selection enables Select whole file").toBe(false);
        click(reset!);
        expect(
            vscode.postMessage,
            "a file shown without a selection must not be sent, so a selection added since stays",
        ).toHaveBeenLastCalledWith(
            expect.objectContaining({
                type: "changelistAction",
                action: "resetSelection",
                listId: "all",
                paths: ["src/a.ts"],
            }),
        );
        unmount(root, container);
    });

    it("Select whole file sends only the files that showed a selection in the shown list", () => {
        vscode.postMessage.mockReset();
        vscode.getState.mockReturnValue({
            changelistViews: {
                "/repo": { filter: "feature", checked: { feature: ["src/a.ts", "src/b.ts"] } },
            },
        });
        const { root, container } = renderCommitTab({ checkedPaths: new Set() });
        try {
            act(() =>
                window.dispatchEvent(
                    new MessageEvent("message", {
                        data: {
                            type: "setChangelists",
                            repositoryRoot: "/repo",
                            state: {
                                revision: 3,
                                activeId: "default",
                                lists: twoLists,
                                files: { "src/a.ts": "feature", "src/b.ts": "feature" },
                                changes: {
                                    "src/a.ts": {
                                        contentId: "a",
                                        lines: {},
                                        selections: {
                                            feature: { contentId: "a", lineIds: [], total: 1 },
                                        },
                                    },
                                    // Selected only in the All view, so this list shows it whole.
                                    "src/b.ts": {
                                        contentId: "b",
                                        lines: {},
                                        selections: {
                                            all: { contentId: "b", lineIds: [], total: 1 },
                                        },
                                    },
                                },
                            },
                        },
                    }),
                ),
            );
            click(container.querySelector('button[aria-label="Select whole file"]')!);
            expect(
                vscode.postMessage,
                "only a selection shown in this list may be sent",
            ).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    type: "changelistAction",
                    action: "resetSelection",
                    listId: "feature",
                    paths: ["src/a.ts"],
                }),
            );
        } finally {
            vscode.getState.mockReturnValue({});
            unmount(root, container);
        }
    });
});
