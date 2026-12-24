// @vitest-environment jsdom
// A panel compares its check marks with the saved lists whenever it gets them, so an old check mark
// commits nothing after an unfinished operation was closed (#581).
import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useChangelists } from "../../../src/webviews/react/commit-panel/hooks/useChangelists";
import type { CommitTabProps } from "../../../src/webviews/react/commit-panel/components/CommitTabController";
import type { ChangelistState } from "../../../src/webviews/protocol/changeSelection";
import type { WorkingFile } from "../../../src/types";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";

const root = "/repo";
let saved: Record<string, unknown> = {};
const api = vi.hoisted(() => ({ postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() }));
vi.mock("../../../src/webviews/react/shared/vscodeApi", () => ({ getVsCodeApi: () => api }));
initReactDomTestEnvironment();

const files = [{ path: "a.txt", status: "M" }] as WorkingFile[];
const lists = [
    { id: "default", name: "Changes" },
    { id: "work", name: "work" },
];
const before: ChangelistState = {
    revision: 1,
    activeId: "default",
    lists,
    files: { "a.txt": "default" },
    changes: { "a.txt": { contentId: "x", lines: {} } },
};
const withdrawn = { contentId: "x", lineIds: [], total: 0, reviewRequired: true };
const closed: ChangelistState = {
    ...before,
    revision: 2,
    changes: {
        "a.txt": { contentId: "x", lines: {}, selections: { all: withdrawn, default: withdrawn } },
    },
};

let workflow: ReturnType<typeof useChangelists>;
let mounted: ReturnType<typeof mount> | undefined;

function open(checked: string[]): void {
    function Harness() {
        workflow = useChangelists({
            repositoryRoot: root,
            files,
            checkedPaths: new Set(checked),
            isAmend: false,
            commitMessage: "",
        } as unknown as CommitTabProps);
        return null;
    }
    mounted = mount(<Harness />);
}

function close(): void {
    if (mounted) unmount(mounted.root, mounted.container);
    mounted = undefined;
}

const receive = (state: ChangelistState) =>
    act(() =>
        window.dispatchEvent(
            new MessageEvent("message", {
                data: { type: "setChangelists", repositoryRoot: root, state },
            }),
        ),
    );

afterEach(() => {
    close();
    saved = {};
});

describe.each(["all", "default"])("a file checked in %s", (view) => {
    it.each([
        ["stays open", false],
        ["is closed meanwhile and opened again", true],
    ])("cannot be committed after the close when the panel %s", (_, reopens) => {
        api.getState.mockImplementation(() => saved);
        api.setState.mockImplementation((next: Record<string, unknown>) => (saved = next));
        const checked = view === "all" ? ["a.txt"] : [];
        open(checked);
        receive(before);
        if (view !== "all") {
            act(() => workflow.choose(view));
            act(() => workflow.toggleFile("a.txt"));
        }
        expect(workflow.hasEligibleSelection, "control: it could not be committed").toBe(true);

        if (reopens) {
            close();
            open(checked);
        }
        receive(closed);

        expect(workflow.filter, "control: another view is shown").toBe(view);
        expect([...workflow.checkedPaths], "control: the check mark is gone").toEqual(["a.txt"]);
        expect(workflow.hasEligibleSelection, "the old check mark still commits").toBe(false);
        expect([...workflow.partialPaths], "the file looks fully chosen").toEqual(["a.txt"]);
    });
});
