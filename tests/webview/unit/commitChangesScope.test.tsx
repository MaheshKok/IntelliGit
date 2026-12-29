// @vitest-environment jsdom
// The Changed Files pane for lists that are not a commit against its first parent: "Changes to
// Parents" for a merge commit, Compare Versions, and consecutive selected commits together, with
// their line counts loaded per visible row and diffs opened between the two compared sides.

import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommitDetail } from "../../../src/types";
import { CommitInfoPane } from "../../../src/webviews/react/commit-info/CommitInfoPane";
import { openChecksTab } from "../../../src/webviews/react/commit-info/checks/checksTabState";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

const mockVscodeApi = vi.hoisted(() => ({
    postMessage: vi.fn(),
    getState: vi.fn((): unknown => undefined),
    setState: vi.fn(),
}));

vi.mock("../../../src/webviews/react/shared/vscodeApi", () => ({
    getVsCodeApi: () => mockVscodeApi,
}));

initReactDomTestEnvironment();

beforeEach(() => {
    vi.useRealTimers();
    installWebviewI18n();
    mockVscodeApi.postMessage.mockReset();
    mockVscodeApi.getState.mockReturnValue({ commitInfoGroupByDir: false });
});

const P1 = "1".repeat(40);
const P2 = "2".repeat(40);
const MERGE = "a".repeat(40);
const OLDER = "b".repeat(40);
const NEWER = "c".repeat(40);

const merge: CommitDetail = {
    hash: MERGE,
    shortHash: "aaaaaaa",
    message: "Merge topic",
    body: "",
    author: "Ada",
    email: "ada@example.test",
    date: "2026-07-08T12:00:00.000Z",
    parentHashes: [P1, P2],
    refs: [],
    files: [{ path: "docs/guide.md", status: "A", additions: 2, deletions: 0 }],
};

const NEWER_SUMMARY = {
    hash: NEWER,
    shortHash: "ccccccc",
    message: "Newer",
    author: "Ada",
    date: merge.date,
};

const versions: CommitDetail = {
    ...merge,
    hash: NEWER,
    shortHash: "ccccccc",
    message: "Newer",
    parentHashes: [OLDER],
    files: [
        {
            path: "src/core.ts",
            oldPath: "src/lib.ts",
            status: "R",
            additions: 0,
            deletions: 0,
            statsState: "pending",
        },
        { path: "src/app.ts", status: "M", additions: 0, deletions: 0, statsState: "pending" },
    ],
    scope: {
        kind: "versions",
        from: OLDER,
        to: NEWER,
        commits: [
            NEWER_SUMMARY,
            { hash: OLDER, shortHash: "bbbbbbb", message: "Older", author: "Bo", date: merge.date },
        ],
        truncated: true,
    },
};

function fileRow(container: HTMLElement, path: string): HTMLElement {
    const row = container.querySelector<HTMLElement>(`[role="treeitem"][title="${path}"]`);
    expect(row, `file row for ${path}`).not.toBeNull();
    return row!;
}

const posted = (type: string): unknown[] =>
    mockVscodeApi.postMessage.mock.calls
        .map(([message]) => message as { type?: string })
        .filter((message) => message.type === type);

describe("Changes to Parents", () => {
    it("compares a merge commit with its first parent and opens diffs without asking", () => {
        const onOpenDiff = vi.fn();
        const { root, container } = mount(
            <CommitInfoPane detail={merge} onOpenDiff={onOpenDiff} />,
        );
        const select = container.querySelector<HTMLSelectElement>(
            '[data-testid="commit-parent-select"]',
        );
        expect(select?.value).toBe("1");
        expect(Array.from(select!.options).map((option) => option.textContent)).toEqual([
            "Parent 1 (1111111)",
            "Parent 2 (2222222)",
        ]);

        act(() => {
            fileRow(container, "docs/guide.md").dispatchEvent(
                new MouseEvent("dblclick", { bubbles: true }),
            );
        });
        expect(onOpenDiff).toHaveBeenCalledWith({
            type: "openCommitFileDiff",
            commitHash: MERGE,
            filePath: "docs/guide.md",
            parentNumber: 1,
        });
        unmount(root, container);
    });

    it("asks the host for another parent and follows the detail it sends", () => {
        const onOpenDiff = vi.fn();
        const { root, container } = mount(
            <CommitInfoPane detail={merge} onOpenDiff={onOpenDiff} />,
        );
        const select = container.querySelector<HTMLSelectElement>(
            '[data-testid="commit-parent-select"]',
        )!;
        act(() => {
            select.value = "2";
            select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        expect(posted("selectCommitParent")).toEqual([
            { type: "selectCommitParent", hash: MERGE, parent: 2 },
        ]);
        // The picker keeps naming the parent the files show until the host's detail arrives, so a
        // request that failed can be made again.
        expect(select.value).toBe("1");
        act(() => {
            select.value = "2";
            select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        expect(posted("selectCommitParent")).toHaveLength(2);
        unmount(root, container);

        const second: CommitDetail = {
            ...merge,
            files: [{ path: "src/core.ts", status: "M", additions: 0, deletions: 0 }],
            scope: { kind: "parent", parent: 2, from: P2, to: MERGE, truncated: false },
        };
        const next = mount(<CommitInfoPane detail={second} onOpenDiff={onOpenDiff} />);
        expect(
            next.container.querySelector<HTMLSelectElement>('[data-testid="commit-parent-select"]')
                ?.value,
        ).toBe("2");
        // Cherry-pick and Revert Selected Change read the parent the list shows from the row.
        const context = JSON.parse(
            fileRow(next.container, "src/core.ts").getAttribute("data-vscode-context") ?? "{}",
        ) as { webviewSection?: string; parentNumber?: number };
        expect(context).toMatchObject({ webviewSection: "commitInfoFile", parentNumber: 2 });
        act(() => {
            fileRow(next.container, "src/core.ts").dispatchEvent(
                new MouseEvent("dblclick", { bubbles: true }),
            );
        });
        expect(onOpenDiff).toHaveBeenLastCalledWith({
            type: "openCommitFileDiff",
            commitHash: MERGE,
            filePath: "src/core.ts",
            parentNumber: 2,
        });
        unmount(next.root, next.container);
    });

    it("shows no picker for a commit with one parent", () => {
        const { root, container } = mount(
            <CommitInfoPane detail={{ ...merge, parentHashes: [P1] }} />,
        );
        expect(container.querySelector('[data-testid="commit-changes-scope"]')).toBeNull();
        unmount(root, container);
    });
});

describe("Compare Versions in the Changed Files pane", () => {
    it("names both versions, lists them in the details and says the list stopped", () => {
        const { root, container } = mount(<CommitInfoPane detail={versions} ciRepoKey="/repo" />);
        const bar = container.querySelector('[data-testid="commit-changes-scope"]');
        expect(bar?.textContent).toContain("Changes between bbbbbbb and ccccccc");
        expect(bar?.textContent).toContain("Only the first 2 files are listed.");
        expect(container.textContent).toContain("Compare Versions");
        expect(container.textContent).toContain("Older");
        expect(container.textContent).toContain("by Bo");
        // A comparison is not one commit: no per-commit file actions on its rows.
        expect(
            fileRow(container, "src/lib.ts → src/core.ts").getAttribute("data-vscode-context"),
        ).not.toContain("commitInfoFile");
        unmount(root, container);
    });

    it("opens a row's diff between the two versions, from the old path of a rename", () => {
        const onOpenDiff = vi.fn();
        const { root, container } = mount(
            <CommitInfoPane detail={versions} onOpenDiff={onOpenDiff} />,
        );
        act(() => {
            fileRow(container, "src/lib.ts → src/core.ts").dispatchEvent(
                new MouseEvent("dblclick", { bubbles: true }),
            );
        });
        expect(onOpenDiff).toHaveBeenCalledWith({
            type: "openCommitFileDiff",
            commitHash: NEWER,
            fromHash: OLDER,
            filePath: "src/core.ts",
            oldPath: "src/lib.ts",
        });
        unmount(root, container);
    });

    it("asks for visible rows' line counts once and shows the host's answer", async () => {
        vi.useFakeTimers();
        const { root, container } = mount(<CommitInfoPane detail={versions} />);
        await act(async () => {
            vi.advanceTimersByTime(50);
        });
        expect(posted("requestCommitFileStats")).toEqual([
            {
                type: "requestCommitFileStats",
                from: OLDER,
                to: NEWER,
                files: [{ path: "src/core.ts", oldPath: "src/lib.ts" }, { path: "src/app.ts" }],
            },
        ]);
        expect(fileRow(container, "src/app.ts").textContent).toContain("...");

        await act(async () => {
            window.dispatchEvent(
                new MessageEvent("message", {
                    data: {
                        type: "commitFileStats",
                        from: OLDER,
                        to: NEWER,
                        files: [
                            {
                                path: "src/core.ts",
                                additions: 1,
                                deletions: 0,
                                statsState: "ready",
                            },
                            {
                                path: "src/app.ts",
                                additions: 0,
                                deletions: 0,
                                statsState: "unavailable",
                            },
                        ],
                    },
                }),
            );
            // Another list's answer changes nothing.
            window.dispatchEvent(
                new MessageEvent("message", {
                    data: {
                        type: "commitFileStats",
                        from: P1,
                        to: NEWER,
                        files: [
                            {
                                path: "src/core.ts",
                                additions: 9,
                                deletions: 9,
                                statsState: "ready",
                            },
                        ],
                    },
                }),
            );
        });
        expect(fileRow(container, "src/lib.ts → src/core.ts").textContent).toContain("+1");
        expect(fileRow(container, "src/lib.ts → src/core.ts").textContent).not.toContain("+9");
        expect(fileRow(container, "src/app.ts").textContent).toContain("-");
        await act(async () => {
            vi.advanceTimersByTime(50);
        });
        expect(posted("requestCommitFileStats"), "every row is asked for once").toHaveLength(1);
        unmount(root, container);
    });

    it("asks again for a list shown again before its counts arrived", async () => {
        vi.useFakeTimers();
        const { root, container } = mount(<CommitInfoPane detail={versions} />);
        await act(async () => {
            vi.advanceTimersByTime(50);
        });
        expect(posted("requestCommitFileStats")).toHaveLength(1);
        // Another list replaces it; the host stops the read and never answers it.
        act(() => {
            root.render(<CommitInfoPane detail={{ ...versions, scope: undefined }} />);
        });
        // The host sends that list again as a fresh detail.
        const again = { ...versions, files: versions.files.map((file) => ({ ...file })) };
        act(() => {
            root.render(<CommitInfoPane detail={again} />);
        });
        await act(async () => {
            vi.advanceTimersByTime(50);
        });
        expect(posted("requestCommitFileStats")).toHaveLength(2);
        unmount(root, container);
    });
});

describe("the Checks tab beside a comparison", () => {
    afterEach(() => {
        delete window.intelligitE2E;
    });

    it.each(["versions", "combined"] as const)(
        "stays with the clicked commit for a %s list, where Find where CI broke shows its run",
        (kind) => {
            window.intelligitE2E = true;
            const detail: CommitDetail = {
                ...versions,
                hash: OLDER,
                scope: {
                    kind,
                    from: OLDER,
                    to: NEWER,
                    commits: [NEWER_SUMMARY],
                    truncated: false,
                },
            };
            const { root, container } = mount(<CommitInfoPane detail={detail} ciRepoKey="/repo" />);
            expect(container.querySelector('[role="tablist"]')).not.toBeNull();
            // "Find where CI broke" over the selected rows opens the Checks tab.
            act(() => openChecksTab());
            expect(container.querySelector('[data-testid="checks-tab"]')).not.toBeNull();
            expect(posted("requestCommitCiDetail")).toContainEqual(
                expect.objectContaining({ repoKey: "/repo", hash: OLDER }),
            );
            unmount(root, container);
        },
    );
});

describe("consecutive selected commits together", () => {
    it("names how many commits the list combines", () => {
        const combined: CommitDetail = {
            ...versions,
            scope: {
                kind: "combined",
                from: OLDER,
                to: NEWER,
                commits: [
                    NEWER_SUMMARY,
                    { hash: P1, shortHash: "1111111", message: "Middle", author: "Cy", date: "" },
                ],
                truncated: false,
            },
        };
        const { root, container } = mount(<CommitInfoPane detail={combined} />);
        expect(
            container.querySelector('[data-testid="commit-changes-scope"]')?.textContent,
        ).toContain("Combined changes of 2 commits (1111111..ccccccc)");
        expect(container.textContent).toContain("2 selected commits");
        unmount(root, container);
    });
});
