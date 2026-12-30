// @vitest-environment jsdom
import React from "react";
import { act } from "react";
import { ChakraProvider } from "@chakra-ui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IgnoredFilesSection } from "../../../src/webviews/react/commit-panel/components/IgnoredFilesSection";
import type { IgnoredFilesReply } from "../../../src/webviews/protocol/ignoredFiles";
import type { WorkingFile } from "../../../src/types";
import theme from "../../../src/webviews/react/commit-panel/theme";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";

const api = vi.hoisted(() => ({
    postMessage: vi.fn(),
    getState: vi.fn((): Record<string, unknown> => ({})),
    setState: vi.fn(),
}));
vi.mock("../../../src/webviews/react/shared/vscodeApi", () => ({ getVsCodeApi: () => api }));
initReactDomTestEnvironment();

const root = "/repo";
const folderIcon = { uri: "folder.svg" };
let mounted: ReturnType<typeof mount> | undefined;

beforeEach(() => api.postMessage.mockClear());
afterEach(() => {
    if (mounted) unmount(mounted.root, mounted.container);
    mounted = undefined;
});

function section(
    props: Partial<React.ComponentProps<typeof IgnoredFilesSection>> = {},
): React.ReactElement {
    return (
        <ChakraProvider theme={theme}>
            <IgnoredFilesSection
                shown
                repositoryRoot={root}
                files={[]}
                groupByDir={false}
                folderIcon={folderIcon}
                refreshSignal={0}
                collapseAllSignal={0}
                {...props}
            />
        </ChakraProvider>
    );
}

function header(): HTMLElement {
    return mounted!.container.querySelector<HTMLElement>('[role="button"][aria-expanded]')!;
}

function posted(type: string): Record<string, unknown>[] {
    return api.postMessage.mock.calls
        .map(([message]) => message as Record<string, unknown>)
        .filter((message) => message.type === type);
}

function reply(message: Partial<IgnoredFilesReply>): void {
    const request = posted("loadIgnoredFiles").at(-1)!;
    act(() => {
        window.dispatchEvent(
            new MessageEvent("message", {
                data: {
                    type: "ignoredFiles",
                    repositoryRoot: root,
                    requestId: request.requestId,
                    files: [],
                    truncated: false,
                    ...message,
                },
            }),
        );
    });
}

function rowContexts(): Record<string, unknown>[] {
    return Array.from(
        mounted!.container.querySelectorAll<HTMLElement>("[data-vscode-context]"),
    ).map((row) => JSON.parse(row.dataset.vscodeContext ?? "{}") as Record<string, unknown>);
}

describe("Ignored Files group", () => {
    it("renders nothing while the view option is off", () => {
        mounted = mount(section({ shown: false }));

        expect(mounted.container.textContent).toBe("");
        expect(api.postMessage).not.toHaveBeenCalled();
    });

    it("starts collapsed and asks the host nothing until it is expanded", () => {
        mounted = mount(section());

        expect(header().getAttribute("aria-expanded")).toBe("false");
        expect(mounted.container.textContent).toContain("Ignored Files");
        expect(mounted.container.textContent).not.toContain("files");
        expect(api.postMessage).not.toHaveBeenCalled();
    });

    it("loads on expand and lists folders as single rows that only open or reveal", () => {
        mounted = mount(section());
        act(() => header().click());

        expect(posted("loadIgnoredFiles")).toEqual([
            { type: "loadIgnoredFiles", repositoryRoot: root, requestId: expect.any(Number) },
        ]);
        expect(mounted.container.textContent).toContain("Loading ignored files…");

        reply({
            files: [
                { path: "node_modules", directory: true },
                { path: "logs/app.log", directory: false },
            ],
        });

        expect(mounted.container.textContent).toContain("2 files");
        expect(rowContexts()).toEqual([
            {
                webviewSection: "ignoredFile",
                filePath: "node_modules",
                repositoryRoot: root,
                webviewIgnoredDirectory: true,
                preventDefaultContextMenuItems: true,
            },
            {
                webviewSection: "ignoredFile",
                filePath: "logs/app.log",
                repositoryRoot: root,
                webviewIgnoredDirectory: false,
                preventDefaultContextMenuItems: true,
            },
        ]);
        // No row can be checked for a commit.
        expect(mounted.container.querySelector('input[type="checkbox"]')).toBeNull();
        const folderRow = mounted.container.querySelector<HTMLElement>(
            '[data-ignored-path="node_modules"]',
        )!;
        expect(folderRow.querySelector('[data-tree-icon="folder"]')?.getAttribute("src")).toBe(
            "folder.svg",
        );
        expect(
            mounted.container.querySelector(
                '[data-ignored-path="logs/app.log"] [data-tree-icon="file"]',
            ),
        ).not.toBeNull();

        act(() => folderRow.click());
        expect(posted("openIgnoredFile")).toEqual([]);
        act(() =>
            mounted!.container
                .querySelector<HTMLElement>('[data-ignored-path="logs/app.log"]')!
                .click(),
        );
        expect(posted("openIgnoredFile")).toEqual([
            { type: "openIgnoredFile", path: "logs/app.log", repositoryRoot: root },
        ]);
    });

    it("reaches ignored rows from the keyboard and opens a file on Enter", async () => {
        mounted = mount(section());
        act(() => header().click());
        reply({
            files: [
                { path: "build", directory: true },
                { path: "logs/app.log", directory: false },
            ],
        });
        const rows = Array.from(
            mounted.container.querySelectorAll<HTMLElement>("[data-virtual-row-index]"),
        );
        // One Tab stop for the group, on its first row.
        expect(rows.map((row) => row.tabIndex)).toEqual([0, -1]);

        act(() => rows[0]!.focus());
        act(() => {
            rows[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        });
        // A folder row only reveals, as a click does.
        expect(posted("openIgnoredFile")).toEqual([]);

        act(() => {
            rows[0]!.dispatchEvent(
                new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
            );
        });
        await vi.waitFor(() => expect(document.activeElement).toBe(rows[1]));
        act(() => {
            document.activeElement!.dispatchEvent(
                new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
            );
        });
        expect(posted("openIgnoredFile")).toEqual([
            { type: "openIgnoredFile", path: "logs/app.log", repositoryRoot: root },
        ]);
    });

    it("draws a folder glyph for an ignored folder when the theme has no folder icon", () => {
        mounted = mount(section({ folderIcon: undefined }));
        act(() => header().click());
        reply({ files: [{ path: "build", directory: true }] });

        expect(
            mounted.container.querySelector(
                '[data-ignored-path="build"] [data-tree-icon="folder"]',
            ),
        ).not.toBeNull();
    });

    it("says when the listing is capped, empty or failed", () => {
        mounted = mount(section());
        act(() => header().click());
        reply({ files: [{ path: "a.log", directory: false }], truncated: true });
        expect(mounted.container.textContent).toContain("Showing the first 1 ignored paths.");

        act(() => mounted!.root.render(section({ refreshSignal: 1 })));
        reply({ files: [] });
        expect(mounted.container.textContent).toContain("No ignored files");

        act(() => mounted!.root.render(section({ refreshSignal: 2 })));
        reply({ error: "fatal: bad" });
        expect(mounted.container.querySelector('[role="alert"]')?.textContent).toBe(
            "Couldn't list ignored files: fatal: bad",
        );
    });

    it("does not call a listing empty when its budget ran out before the first ignored path", () => {
        mounted = mount(section());
        act(() => header().click());
        reply({ files: [], truncated: true });

        expect(mounted.container.textContent).not.toContain("No ignored files");
        expect(mounted.container.textContent).toContain("Showing the first 0 ignored paths.");
    });

    it("reads again when the status or a toolbar refresh changes, but not for line counts", () => {
        const files: WorkingFile[] = [
            { path: "a.ts", status: "M", staged: false, additions: 1, deletions: 0 },
        ];
        mounted = mount(section({ files }));
        act(() => header().click());
        reply({});
        expect(posted("loadIgnoredFiles")).toHaveLength(1);

        act(() =>
            mounted!.root.render(
                section({ files: [{ ...files[0]!, additions: 9, deletions: 2 }] }),
            ),
        );
        expect(posted("loadIgnoredFiles")).toHaveLength(1);

        act(() =>
            mounted!.root.render(
                section({
                    files: [
                        ...files,
                        {
                            path: ".gitignore",
                            status: "?",
                            staged: false,
                            additions: 0,
                            deletions: 0,
                        },
                    ],
                }),
            ),
        );
        expect(posted("loadIgnoredFiles")).toHaveLength(2);
        reply({});

        act(() => mounted!.root.render(section({ files, refreshSignal: 1 })));
        expect(posted("loadIgnoredFiles")).toHaveLength(3);
    });

    it("shows progress instead of the last failure when reopened to retry", () => {
        mounted = mount(section());
        act(() => header().click());
        reply({ error: "fatal: bad" });
        act(() => header().click());
        act(() => header().click());

        expect(posted("loadIgnoredFiles")).toHaveLength(2);
        expect(mounted.container.querySelector('[role="alert"]')).toBeNull();
        expect(mounted.container.textContent).toContain("Loading ignored files…");
    });

    it("drops the previous repository's rows and lists again on each repository selection", () => {
        mounted = mount(section());
        act(() => header().click());
        reply({ files: [{ path: "a.log", directory: false }] });
        expect(rowContexts()).toHaveLength(1);

        act(() => mounted!.root.render(section({ repositoryRoot: "/other" })));
        expect(rowContexts()).toEqual([]);
        expect(mounted.container.textContent).toContain("Loading ignored files…");
        reply({ repositoryRoot: "/other", files: [] });
        expect(posted("loadIgnoredFiles")).toHaveLength(2);

        // Selecting the same repository again stops its listing on the host, so it is asked again.
        act(() =>
            mounted!.root.render(section({ repositoryRoot: "/other", repositorySelection: 1 })),
        );
        expect(posted("loadIgnoredFiles")).toHaveLength(3);
    });

    it("cancels a running listing when collapsed, by Collapse All or on unmount", () => {
        mounted = mount(section());
        act(() => header().click());
        act(() => header().click());
        expect(posted("cancelIgnoredFiles")).toEqual([
            { type: "cancelIgnoredFiles", repositoryRoot: root },
        ]);

        act(() => header().click());
        act(() => mounted!.root.render(section({ collapseAllSignal: 1 })));
        expect(header().getAttribute("aria-expanded")).toBe("false");
        expect(posted("cancelIgnoredFiles")).toHaveLength(2);

        act(() => header().click());
        reply({});
        unmount(mounted.root, mounted.container);
        mounted = undefined;
        // An answered listing has nothing left to stop.
        expect(posted("cancelIgnoredFiles")).toHaveLength(2);
    });

    it("cancels a pending listing when the section unmounts", () => {
        mounted = mount(section());
        act(() => header().click());
        unmount(mounted.root, mounted.container);
        mounted = undefined;
        expect(posted("cancelIgnoredFiles")).toEqual([
            { type: "cancelIgnoredFiles", repositoryRoot: root },
        ]);
    });

    it("ignores replies to other requests and other repositories", () => {
        mounted = mount(section());
        act(() => header().click());
        const request = posted("loadIgnoredFiles")[0]!;
        act(() => {
            window.dispatchEvent(
                new MessageEvent("message", {
                    data: {
                        type: "ignoredFiles",
                        repositoryRoot: "/other",
                        requestId: request.requestId,
                        files: [{ path: "x", directory: false }],
                        truncated: false,
                    },
                }),
            );
            window.dispatchEvent(
                new MessageEvent("message", {
                    data: {
                        type: "ignoredFiles",
                        repositoryRoot: root,
                        requestId: Number(request.requestId) + 100,
                        files: [{ path: "y", directory: false }],
                        truncated: false,
                    },
                }),
            );
        });

        expect(mounted.container.textContent).toContain("Loading ignored files…");
        expect(rowContexts()).toEqual([]);
    });
});
