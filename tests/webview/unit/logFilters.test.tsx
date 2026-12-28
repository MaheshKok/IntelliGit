// @vitest-environment jsdom

// The Git log's User, Date and Paths filters in the commit list: the buttons and their values,
// the menus and "Select…" forms, the lazily read author list, and the graph of a filtered list.

import React, { act } from "react";
import { ChakraProvider } from "@chakra-ui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Commit } from "../../../src/types";
import {
    EMPTY_LOG_FILTERS,
    type CommitLogFilters,
} from "../../../src/webviews/protocol/logFilters";
import { CommitGraphPanel } from "../../../src/webviews/react/CommitGraphPanel";
import { CommitList } from "../../../src/webviews/react/CommitList";
import theme from "../../../src/webviews/react/commit-panel/theme";
import {
    dateFilterValue,
    formatLocalDay,
    formatUserFilterInput,
    graphStubParents,
    listIsFiltered,
    localDayEnd,
    localDayStart,
    parseUserFilterInput,
} from "../../../src/webviews/react/commit-list/logFilterModel";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";
import deCatalog from "../../../src/webviews/i18n/de.json";
import enCatalog from "../../../src/webviews/i18n/en.json";

const vscode = vi.hoisted(() => ({ postMessage: vi.fn() }));
vi.mock("../../../src/webviews/react/shared/vscodeApi", () => ({
    getVsCodeApi: () => ({
        postMessage: vscode.postMessage,
        getState: () => undefined,
        setState: vi.fn(),
    }),
}));

initReactDomTestEnvironment();
installWebviewI18n();

beforeEach(() => {
    vscode.postMessage.mockReset();
});

function commit(hash: string, parentHashes: string[]): Commit {
    return {
        hash,
        shortHash: hash,
        message: `subject ${hash}`,
        author: "A",
        email: "a@example.test",
        date: "2026-01-01T00:00:00Z",
        parentHashes,
        refs: [],
    };
}

function filters(overrides: Partial<CommitLogFilters> = {}): CommitLogFilters {
    return { ...EMPTY_LOG_FILTERS, ...overrides };
}

function renderList(
    logFilters: CommitLogFilters = filters(),
    handlers: { onChange?: (next: CommitLogFilters) => void; onPick?: () => void } = {},
) {
    const onChange = vi.fn(handlers.onChange);
    const onPick = vi.fn(handlers.onPick);
    const mounted = mount(
        <CommitList
            commits={[commit("c2", ["c1"]), commit("c1", [])]}
            selectedHash={null}
            filterText=""
            hasMore={false}
            unpushedHashes={new Set()}
            selectedBranch={null}
            onSelectCommit={vi.fn()}
            onFilterText={vi.fn()}
            onLoadMore={vi.fn()}
            onCommitAction={vi.fn()}
            logFilters={logFilters}
            onLogFiltersChange={onChange}
            onPickLogPaths={onPick}
            logFiltersEpoch={0}
        />,
    );
    return { ...mounted, onChange, onPick };
}

function chip(container: HTMLElement, kind: "user" | "date" | "paths"): HTMLElement {
    const element = container.querySelector<HTMLElement>(`[data-testid="commit-filter-${kind}"]`);
    if (!element) throw new Error(`no ${kind} filter`);
    return element;
}

function openMenu(container: HTMLElement, kind: "user" | "date" | "paths"): void {
    const button = chip(container, kind).querySelector<HTMLButtonElement>("button[aria-haspopup]");
    act(() => {
        button?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        button?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
}

function menuItems(): HTMLElement[] {
    return [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}

function menuItem(label: string): HTMLElement {
    const item = menuItems().find((row) => row.textContent?.startsWith(label));
    if (!item)
        throw new Error(`no menu item "${label}" in ${menuItems().map((row) => row.textContent)}`);
    return item;
}

function click(element: Element | null | undefined): void {
    act(() => {
        (element as HTMLElement | null)?.click();
    });
}

function answerAuthors(data: Record<string, unknown>): void {
    act(() => {
        window.dispatchEvent(
            new MessageEvent("message", { data: { type: "logAuthors", ...data } }),
        );
    });
}

function setInput(input: HTMLInputElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
        setter?.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
}

describe("log filter buttons", () => {
    it("show each filter's name while unset, and nothing to clear", () => {
        const { container, root } = renderList();
        expect(chip(container, "user").textContent).toBe("User");
        expect(chip(container, "date").textContent).toBe("Date");
        expect(chip(container, "paths").textContent).toBe("Paths");
        expect(container.querySelector('button[aria-label^="Clear"]')).toBeNull();
        unmount(root, container);
    });

    it("show the values of set filters and clear one filter at a time", () => {
        const set = filters({
            me: true,
            authors: ["Bob"],
            date: { kind: "preset", preset: "last7Days" },
            paths: ["src", "docs/guide.md"],
        });
        const { container, root, onChange } = renderList(set);
        expect(chip(container, "user").textContent).toBe("User: me, Bob");
        expect(chip(container, "date").textContent).toBe("Date: Last 7 days");
        expect(chip(container, "paths").textContent).toBe("Paths: src, docs/guide.md");

        click(container.querySelector('button[aria-label="Clear User filter"]'));
        click(container.querySelector('button[aria-label="Clear Date filter"]'));
        click(container.querySelector('button[aria-label="Clear Paths filter"]'));
        expect(onChange.mock.calls.map(([next]) => next)).toEqual([
            { ...set, authors: [], me: false },
            { ...set, date: null },
            { ...set, paths: [] },
        ]);
        unmount(root, container);
    });

    it("are left out where the host does not apply them", () => {
        const { container, root } = mount(
            <CommitList
                commits={[]}
                selectedHash={null}
                filterText=""
                hasMore={false}
                unpushedHashes={new Set()}
                selectedBranch={null}
                onSelectCommit={vi.fn()}
                onFilterText={vi.fn()}
                onLoadMore={vi.fn()}
                onCommitAction={vi.fn()}
                logFilters={filters()}
            />,
        );
        expect(container.querySelector('[data-testid="commit-filter-user"]')).toBeNull();
        unmount(root, container);
    });
});

describe("User filter", () => {
    it("asks for the authors only when its menu opens, and lists them with their emails", () => {
        const { container, root, onChange } = renderList();
        expect(vscode.postMessage).not.toHaveBeenCalled();
        openMenu(container, "user");
        const request = vscode.postMessage.mock.calls[0]?.[0] as {
            type: string;
            requestId: number;
        };
        expect(request.type).toBe("requestLogAuthors");
        expect(menuItem("Loading…").getAttribute("aria-disabled")).toBe("true");

        answerAuthors({
            requestId: request.requestId,
            authors: [
                { name: "Bob Smith", email: "bob@example.test" },
                { name: "", email: "ci@example.test" },
            ],
            me: { name: "Jane Doe", email: "jane@example.test" },
        });
        expect(menuItem("Bob Smith").textContent).toContain("bob@example.test");
        expect(menuItem("me").textContent).toContain("Jane Doe");
        expect(menuItems().some((row) => row.textContent === "Loading…")).toBe(false);

        click(menuItem("Bob Smith"));
        expect(onChange).toHaveBeenLastCalledWith(filters({ authors: ["Bob Smith"] }));
        unmount(root, container);
    });

    it("replaces the users with me, and offers no me without a configured Git user", () => {
        const { container, root, onChange } = renderList(filters({ authors: ["Bob"] }));
        openMenu(container, "user");
        const { requestId } = vscode.postMessage.mock.calls[0]?.[0] as { requestId: number };
        answerAuthors({ requestId, authors: [], me: { name: "Jane", email: "" } });
        // The typed name stays in view, ticked.
        expect(menuItem("Bob").querySelector("svg")).not.toBeNull();
        click(menuItem("me"));
        expect(onChange).toHaveBeenLastCalledWith(filters({ me: true }));

        openMenu(container, "user");
        const second = vscode.postMessage.mock.calls.at(-1)?.[0] as { requestId: number };
        answerAuthors({ requestId: second.requestId, authors: [], me: null });
        expect(menuItem("me").getAttribute("aria-disabled")).toBe("true");
        unmount(root, container);
    });

    it("ignores an answer to an older request and says when the list cannot be read", () => {
        const { container, root } = renderList();
        openMenu(container, "user");
        const { requestId } = vscode.postMessage.mock.calls[0]?.[0] as { requestId: number };
        answerAuthors({
            requestId: requestId - 1,
            authors: [{ name: "Stale", email: "" }],
            me: null,
        });
        expect(menuItems().some((row) => row.textContent?.startsWith("Stale"))).toBe(false);
        answerAuthors({ requestId, authors: [], me: null, failed: true });
        expect(menuItem("Could not read the authors").getAttribute("aria-disabled")).toBe("true");
        unmount(root, container);
    });

    it("takes several users and me from its text field", () => {
        const { container, root, onChange } = renderList(filters({ authors: ["Bob"] }));
        openMenu(container, "user");
        click(menuItem("Select…"));
        const form = document.body.querySelector('[data-testid="commit-filter-user-form"]');
        const input = form?.querySelector<HTMLInputElement>("input");
        expect(input?.value).toBe("Bob");
        expect(document.activeElement).toBe(input);
        setInput(input!, "me, Alice ,, alice, bob@example.test");
        act(() => {
            form?.querySelector("form")?.requestSubmit();
        });
        expect(onChange).toHaveBeenLastCalledWith(
            filters({ me: true, authors: ["Alice", "bob@example.test"] }),
        );
        expect(document.body.querySelector('[data-testid="commit-filter-user-form"]')).toBeNull();
        unmount(root, container);
    });

    it("chooses the typed name that was clicked when a listed author hides another", () => {
        const { container, root, onChange } = renderList(filters({ authors: ["Bob", "Old"] }));
        openMenu(container, "user");
        const { requestId } = vscode.postMessage.mock.calls[0]?.[0] as { requestId: number };
        answerAuthors({ requestId, authors: [{ name: "Bob", email: "" }], me: null });
        click(menuItem("Old"));
        expect(onChange).toHaveBeenLastCalledWith(filters({ authors: ["Old"] }));
        unmount(root, container);
    });

    it("keeps a name with a comma whole when its form is applied unchanged", () => {
        const { container, root, onChange } = renderList(filters({ authors: ["Doe, Jane"] }));
        openMenu(container, "user");
        click(menuItem("Select…"));
        const form = document.body.querySelector('[data-testid="commit-filter-user-form"]');
        expect(form?.querySelector<HTMLInputElement>("input")?.value).toBe('"Doe, Jane"');
        act(() => {
            form?.querySelector("form")?.requestSubmit();
        });
        expect(onChange).toHaveBeenLastCalledWith(filters({ authors: ["Doe, Jane"] }));
        unmount(root, container);
    });

    it("never gets narrower than the buttons' icons, so it cannot run over the label", () => {
        const { container, root } = renderList(filters({ paths: ["src"] }));
        const group = container.querySelector<HTMLElement>('[role="group"]');
        // Two unset buttons at their icons, a set one with its clear button, and the gaps.
        expect(group?.style.minWidth).toBe(`${24 + 24 + 42 + 2 * 2}px`);
        unmount(root, container);
    });

    it("closes the menu when its own button is pressed again", () => {
        const { container, root } = renderList();
        openMenu(container, "user");
        expect(menuItems().length).toBeGreaterThan(0);
        openMenu(container, "user");
        expect(menuItems()).toEqual([]);
        unmount(root, container);
    });
});

describe("Date filter", () => {
    it("offers the presets and ticks the one in use", () => {
        const { container, root, onChange } = renderList(
            filters({ date: { kind: "preset", preset: "last30Days" } }),
        );
        openMenu(container, "date");
        expect(menuItems().map((row) => row.textContent)).toEqual([
            "Last 24 hours",
            "Last 7 days",
            "Last 30 days",
            "Select…",
        ]);
        expect(menuItem("Last 30 days").querySelector("svg")).not.toBeNull();
        click(menuItem("Last 24 hours"));
        expect(onChange).toHaveBeenLastCalledWith(
            filters({ date: { kind: "preset", preset: "last24Hours" } }),
        );
        unmount(root, container);
    });

    it("takes a range of whole days and refuses one that ends before it starts", () => {
        const { container, root, onChange } = renderList();
        openMenu(container, "date");
        click(menuItem("Select…"));
        const form = document.body.querySelector<HTMLElement>(
            '[data-testid="commit-filter-date-form"]',
        );
        // A short panel scrolls the form instead of hiding Apply below its edge.
        expect(form?.style.overflowY).toBe("auto");
        expect(form?.style.maxHeight).toMatch(/^\d+(\.\d+)?px$/);
        const [from, to] = [...(form?.querySelectorAll<HTMLInputElement>("input") ?? [])];
        const apply = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
        expect(apply?.disabled).toBe(true);

        setInput(from!, "2026-12-10");
        setInput(to!, "2026-12-01");
        expect(form?.querySelector('[role="alert"]')?.textContent).toBe(
            "The last day is before the first day.",
        );
        expect(apply?.disabled).toBe(true);

        setInput(to!, "2026-12-24");
        act(() => {
            form?.querySelector("form")?.requestSubmit();
        });
        expect(onChange).toHaveBeenLastCalledWith(
            filters({
                date: {
                    kind: "range",
                    since: new Date(2026, 11, 10).getTime(),
                    until: new Date(2026, 11, 25).getTime() - 1,
                },
            }),
        );
        unmount(root, container);
    });

    it("ends a range no earlier than 1 January 1970, in a zone ahead of UTC", () => {
        const savedTimezone = process.env.TZ;
        process.env.TZ = "Asia/Kolkata";
        try {
            const { container, root, onChange } = renderList();
            openMenu(container, "date");
            click(menuItem("Select…"));
            const form = document.body.querySelector<HTMLElement>(
                '[data-testid="commit-filter-date-form"]',
            );
            const [from, to] = [...(form?.querySelectorAll<HTMLInputElement>("input") ?? [])];
            const apply = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
            expect([from?.min, to?.min]).toEqual(["1970-01-01", "1970-01-01"]);

            // Its last millisecond is before 1970, which the host refuses.
            expect(localDayEnd("1969-12-31")).toBeLessThan(0);
            setInput(to!, "1969-12-31");
            expect(apply?.disabled, "a range the host refuses").toBe(true);

            setInput(to!, "1970-01-01");
            expect(apply?.disabled).toBe(false);
            act(() => {
                form?.querySelector("form")?.requestSubmit();
            });
            expect(onChange).toHaveBeenLastCalledWith(
                filters({ date: { kind: "range", until: localDayEnd("1970-01-01") } }),
            );
            unmount(root, container);
        } finally {
            if (savedTimezone === undefined) delete process.env.TZ;
            else process.env.TZ = savedTimezone;
        }
    });

    it("fits its form in a short panel and scrolls inside it", () => {
        const fullHeight = window.innerHeight;
        Object.defineProperty(window, "innerHeight", { value: 180, configurable: true });
        try {
            const { container, root } = renderList();
            const button = chip(container, "date").querySelector("button[aria-haspopup]")!;
            button.getBoundingClientRect = () =>
                ({ left: 10, top: 30, right: 40, bottom: 56, width: 30, height: 26 }) as DOMRect;
            openMenu(container, "date");
            click(menuItem("Select…"));
            const form = document.body.querySelector<HTMLElement>(
                '[data-testid="commit-filter-date-form"]',
            );
            expect(form?.style.top).toBe("60px");
            // The panel's 180px less the form's top and an 8px margin: Apply stays reachable.
            expect(form?.style.maxHeight).toBe("112px");
            expect(form?.style.overflowY).toBe("auto");
            unmount(root, container);
        } finally {
            Object.defineProperty(window, "innerHeight", { value: fullHeight, configurable: true });
        }
    });

    /** Opens the Date form in a panel `height` tall, its button ending at `bottom`. */
    function openDateFormIn(height: number, bottom: number, formHeight: number) {
        Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
        Object.defineProperty(HTMLDialogElement.prototype, "scrollHeight", {
            get: () => formHeight,
            configurable: true,
        });
        const { container, root } = renderList();
        const button = chip(container, "date").querySelector("button[aria-haspopup]")!;
        button.getBoundingClientRect = () =>
            ({ left: 10, top: bottom - 26, right: 40, bottom, width: 30, height: 26 }) as DOMRect;
        openMenu(container, "date");
        click(menuItem("Select…"));
        const form = document.body.querySelector<HTMLElement>(
            '[data-testid="commit-filter-date-form"]',
        )!;
        return { container, root, form };
    }

    describe("in a short panel", () => {
        let fullHeight = 0;
        beforeEach(() => {
            fullHeight = window.innerHeight;
        });
        afterEach(() => {
            Object.defineProperty(window, "innerHeight", { value: fullHeight, configurable: true });
            Reflect.deleteProperty(HTMLDialogElement.prototype, "scrollHeight");
        });

        it("moves a form with no room under its button up into the panel", () => {
            const { container, root, form } = openDateFormIn(100, 88, 150);
            // Too tall for the panel: it starts at the top margin and scrolls in the 84px left.
            expect(form.style.top).toBe("8px");
            expect(form.style.maxHeight).toBe("84px");
            unmount(root, container);
        });

        it("keeps a form whose button sits at the panel's bottom inside the panel", () => {
            const { container, root, form } = openDateFormIn(100, 96, 60);
            expect(form.style.top).toBe("32px");
            expect(form.style.maxHeight).toBe("60px");
            unmount(root, container);
        });

        it("places an open form again when the panel is resized", () => {
            const { container, root, form } = openDateFormIn(400, 56, 150);
            expect(form.style.top).toBe("60px");
            expect(form.style.maxHeight).toBe("332px");
            Object.defineProperty(window, "innerHeight", { value: 180, configurable: true });
            act(() => {
                window.dispatchEvent(new Event("resize"));
            });
            expect(form.style.top).toBe("22px");
            expect(form.style.maxHeight).toBe("150px");
            unmount(root, container);
        });
    });

    it("closes its form on Escape without changing the filter", () => {
        const { container, root, onChange } = renderList();
        openMenu(container, "date");
        click(menuItem("Select…"));
        const form = document.body.querySelector('[data-testid="commit-filter-date-form"]');
        act(() => {
            form?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
        expect(document.body.querySelector('[data-testid="commit-filter-date-form"]')).toBeNull();
        expect(onChange).not.toHaveBeenCalled();
        unmount(root, container);
    });
});

describe("Paths filter", () => {
    it("lists the paths in use, takes one out when chosen, and opens the host's picker", () => {
        const { container, root, onChange, onPick } = renderList(
            filters({ paths: ["src", "docs"] }),
        );
        openMenu(container, "paths");
        expect(menuItems().map((row) => row.textContent)).toEqual([
            "src",
            "docs",
            "Select Files or Folders…",
        ]);
        click(menuItem("src"));
        expect(onChange).toHaveBeenLastCalledWith(filters({ paths: ["docs"] }));

        openMenu(container, "paths");
        click(menuItem("Select Files or Folders…"));
        expect(onPick).toHaveBeenCalledTimes(1);
        unmount(root, container);
    });
});

describe("log filter model", () => {
    it("reads the User filter's text field", () => {
        expect(parseUserFilterInput(" me ,Bob, bob,,  Alice ")).toEqual({
            me: true,
            authors: ["Bob", "Alice"],
        });
        expect(parseUserFilterInput("")).toEqual({ me: false, authors: [] });
        const authors = ["Doe, Jane", 'say "hi"', "Bob"];
        expect(parseUserFilterInput(' "Doe, Jane" , "say ""hi""", Bob')).toEqual({
            me: false,
            authors,
        });
        expect(parseUserFilterInput(formatUserFilterInput(filters({ authors })))).toEqual({
            me: false,
            authors,
        });
    });

    it("keeps an author named like the user's own word apart from it", () => {
        const named = filters({ me: true, authors: ["Me"] });
        expect(formatUserFilterInput(named)).toBe('me, "Me"');
        expect(parseUserFilterInput(formatUserFilterInput(named))).toEqual({
            me: true,
            authors: ["Me"],
        });
        expect(parseUserFilterInput(' "me" ')).toEqual({ me: false, authors: ["me"] });
        expect(parseUserFilterInput("ME")).toEqual({ me: true, authors: [] });

        // German: "ich" stands for the user as well as "me".
        Object.defineProperty(window, "intelligitI18n", {
            configurable: true,
            value: {
                locale: "de",
                fallbackLocale: "en",
                catalog: deCatalog,
                fallbackCatalog: enCatalog,
            },
        });
        try {
            const german = filters({ me: true, authors: ["Ich", "me"] });
            expect(formatUserFilterInput(german)).toBe('ich, "Ich", "me"');
            expect(parseUserFilterInput(formatUserFilterInput(german))).toEqual({
                me: true,
                authors: ["Ich", "me"],
            });
            expect(parseUserFilterInput("ich")).toEqual({ me: true, authors: [] });
        } finally {
            installWebviewI18n();
        }
    });

    it("converts calendar days to and from instants in this time zone", () => {
        const start = localDayStart("2026-03-01")!;
        expect(formatLocalDay(start)).toBe("2026-03-01");
        expect(formatLocalDay(localDayEnd("2026-03-01")!)).toBe("2026-03-01");
        expect(localDayEnd("2026-03-01")! + 1).toBe(localDayStart("2026-03-02"));
        expect(localDayStart("2026-02-30")).toBeUndefined();
        expect(localDayStart("yesterday")).toBeUndefined();
    });

    it("starts a range no earlier than the host accepts, in a zone ahead of UTC", () => {
        const savedTimezone = process.env.TZ;
        process.env.TZ = "Asia/Kolkata";
        try {
            expect(new Date(1970, 0, 1).getTime(), "the zone is set").toBe(-19_800_000);
            expect(localDayStart("1970-01-01")).toBe(0);
            expect(localDayStart("1970-01-02")).toBe(86_400_000 - 19_800_000);
        } finally {
            if (savedTimezone === undefined) delete process.env.TZ;
            else process.env.TZ = savedTimezone;
        }
    });

    it("names a chosen range by its days", () => {
        const since = localDayStart("2026-12-01")!;
        const until = localDayEnd("2026-12-24")!;
        expect(dateFilterValue({ kind: "range", since, until })).toBe("2026-12-01 – 2026-12-24");
        expect(dateFilterValue({ kind: "range", since })).toBe("since 2026-12-01");
        expect(dateFilterValue({ kind: "range", until })).toBe("until 2026-12-24");
    });

    it("counts a list as filtered by its search text or any log filter", () => {
        expect(listIsFiltered("", filters())).toBe(false);
        expect(listIsFiltered("ab", undefined)).toBe(false);
        expect(listIsFiltered("abc", undefined)).toBe(true);
        expect(listIsFiltered("", filters({ paths: ["src"] }))).toBe(true);
    });

    it("draws a filtered list's missing parents as stubs and keeps listed ones as lanes", () => {
        const commits = [commit("c3", ["c2", "x"]), commit("c2", ["y"])];
        expect(graphStubParents(commits, false, undefined)).toBeUndefined();
        expect(graphStubParents(commits, false, ["b"])).toEqual(new Set(["b"]));
        expect(graphStubParents(commits, true, ["b"])).toEqual(new Set(["b", "x", "y"]));
    });
});

describe("bottom Git log filter requests", () => {
    function mountPanel() {
        const postMessage = vi.fn();
        const mounted = mount(
            <ChakraProvider theme={theme}>
                <CommitGraphPanel
                    vscode={{ postMessage, getState: () => undefined, setState: vi.fn() } as never}
                    sendReady={false}
                />
            </ChakraProvider>,
        );
        return { ...mounted, postMessage };
    }

    function fromHost(data: Record<string, unknown>): void {
        act(() => {
            window.dispatchEvent(new MessageEvent("message", { data }));
        });
    }

    function firstPage(repoKey: string): void {
        fromHost({
            type: "loadCommits",
            append: false,
            hasMore: false,
            commits: [commit("c1", [])],
            repoKey,
        });
    }

    /** What the host posts on "ready" and on every repository switch. */
    function hostFilters(epoch: number, set: Partial<CommitLogFilters> = {}): void {
        fromHost({ type: "logFilters", filters: filters(set), epoch });
    }

    const filterRequests = (postMessage: ReturnType<typeof vi.fn>) =>
        postMessage.mock.calls
            .map(([message]) => message as { type: string })
            .filter(
                (message) => message.type === "setLogFilters" || message.type === "pickLogPaths",
            );

    it("wait for the host's epoch, which comes before any page, and echo it", () => {
        const { root, container, postMessage } = mountPanel();
        const buttons = () => [...chip(container, "date").querySelectorAll("button")];
        expect(buttons().every((button) => button.disabled)).toBe(true);
        openMenu(container, "date");
        expect(menuItems()).toEqual([]);
        expect(filterRequests(postMessage)).toEqual([]);

        // The first page may still be reading, or may never come.
        hostFilters(3);
        expect(buttons().some((button) => button.disabled)).toBe(false);
        openMenu(container, "date");
        click(menuItem("Last 24 hours"));
        openMenu(container, "paths");
        click(menuItem("Select Files or Folders"));
        expect(filterRequests(postMessage)).toEqual([
            {
                type: "setLogFilters",
                filters: filters({ date: { kind: "preset", preset: "last24Hours" } }),
                epoch: 3,
            },
            { type: "pickLogPaths", epoch: 3 },
        ]);
        unmount(root, container);
    });

    it("drop a filter the host refused, close a menu left open, and send the new epoch", () => {
        const { root, container, postMessage } = mountPanel();
        hostFilters(0);
        firstPage("/repo-a");
        openMenu(container, "date");
        click(menuItem("Last 7 days"));
        expect(chip(container, "date").dataset.active).toBe("true");
        openMenu(container, "user");
        expect(menuItems().length).toBeGreaterThan(0);

        // The host had switched repositories: it refuses the request and posts what holds.
        hostFilters(1);
        expect(chip(container, "date").dataset.active).toBe("false");
        expect(menuItems(), "the old repository's menu").toEqual([]);
        postMessage.mockClear();
        openMenu(container, "user");
        click(menuItem("me"));
        expect(filterRequests(postMessage)).toEqual([
            { type: "setLogFilters", filters: filters({ me: true }), epoch: 1 },
        ]);
        unmount(root, container);
    });

    it("keep the filters the host posts before a reloaded webview's first page", () => {
        const { root, container } = mountPanel();
        hostFilters(0, { date: { kind: "preset", preset: "last7Days" } });
        firstPage("/repo-a");
        expect(chip(container, "date").dataset.active).toBe("true");
        unmount(root, container);
    });

    it("let a reloaded webview whose first read failed clear the host's filters", () => {
        const { root, container, postMessage } = mountPanel();
        hostFilters(2, { date: { kind: "preset", preset: "last7Days" } });
        const clear = chip(container, "date").querySelector<HTMLButtonElement>(
            'button[aria-label="Clear Date filter"]',
        )!;
        expect(clear.disabled).toBe(false);
        click(clear);
        expect(filterRequests(postMessage)).toEqual([
            { type: "setLogFilters", filters: EMPTY_LOG_FILTERS, epoch: 2 },
        ]);
        unmount(root, container);
    });
});
