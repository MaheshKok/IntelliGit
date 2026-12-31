// @vitest-environment jsdom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PushDialogState } from "../../../src/webviews/protocol/pushDialog";
import { initReactDomTestEnvironment, mount, unmount } from "../../helpers/reactDomTestUtils";
import { installWebviewI18n } from "../../helpers/webviewI18nTestUtils";

const postMessage = vi.hoisted(() => vi.fn());
vi.mock("../../../src/webviews/react/shared/vscodeApi", () => ({
    getVsCodeApi: () => ({ postMessage }),
}));

import { PushDialogApp } from "../../../src/webviews/react/push-dialog/PushDialogApp";

initReactDomTestEnvironment();
// jsdom lays nothing out, so it has no scrolling either.
Element.prototype.scrollIntoView = vi.fn();

const HASH_A = "a".repeat(40);
const HASH_B = "b".repeat(40);

function dialogState(overrides: Partial<PushDialogState> = {}): PushDialogState {
    return {
        revision: 1,
        session: 1,
        repository: "repo",
        branch: "main",
        remotes: ["origin", "fork"],
        target: { remote: "origin", remoteBranch: "main", isNew: false },
        upstream: "origin/main",
        setUpstream: false,
        commits: [
            {
                hash: HASH_A,
                shortHash: "aaaaaaa",
                subject: "Second change",
                author: "Ada",
                date: "2026-12-02T10:00:00Z",
            },
            {
                hash: HASH_B,
                shortHash: "bbbbbbb",
                subject: "First change",
                author: "Ada",
                date: "2026-12-01T10:00:00Z",
            },
        ],
        hasMore: true,
        commitTotal: 7,
        removed: [],
        removedHasMore: false,
        force: false,
        ...overrides,
    };
}

let mounted: ReturnType<typeof mount> | null = null;

function send(data: unknown): void {
    act(() => {
        window.dispatchEvent(new MessageEvent("message", { data }));
    });
}

function posted(type: string): Array<Record<string, unknown>> {
    return postMessage.mock.calls
        .map(([message]) => message as Record<string, unknown>)
        .filter((message) => message.type === type);
}

function byText(selector: string, text: string): HTMLElement {
    const element = [...document.querySelectorAll<HTMLElement>(selector)].find(
        (candidate) => candidate.textContent?.trim() === text,
    );
    expect(element, `${selector} "${text}"`).toBeDefined();
    return element!;
}

function byLabel<T extends HTMLElement>(label: string): T {
    const element = document.querySelector<T>(`[aria-label="${label}"]`);
    expect(element, label).not.toBeNull();
    return element!;
}

function type(input: HTMLInputElement | HTMLSelectElement, value: string): void {
    act(() => {
        const prototype =
            input instanceof HTMLInputElement
                ? HTMLInputElement.prototype
                : HTMLSelectElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(
            new Event(input instanceof HTMLInputElement ? "input" : "change", { bubbles: true }),
        );
    });
}

function check(label: string): HTMLInputElement {
    const box = byText("label", label).querySelector<HTMLInputElement>("input")!;
    act(() => box.click());
    return box;
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    postMessage.mockReset();
    installWebviewI18n();
    mounted = mount(<PushDialogApp />);
});

afterEach(() => {
    if (mounted) unmount(mounted.root, mounted.container);
    mounted = null;
    vi.useRealTimers();
});

describe("Push dialog webview", () => {
    it("names how many commits the push sends while only some are listed", () => {
        send({ type: "state", state: dialogState() });
        expect(document.body.textContent).toContain("Pushes 7 commits, 2 listed");
        send({
            type: "state",
            state: dialogState({ revision: 2, hasMore: false, commitTotal: 2 }),
        });
        expect(document.body.textContent, "a complete list needs no total").not.toContain("Pushes");
    });

    it("announces ready, shows the target and lists the outgoing commits", () => {
        expect(postMessage).toHaveBeenCalledWith({ type: "ready" });
        expect(document.body.textContent).toContain("Loading commits…");
        send({ type: "state", state: dialogState() });

        expect(document.querySelector("h1")?.textContent).toBe("Push Commits to repo");
        expect(byLabel<HTMLSelectElement>("Remote").value).toBe("origin");
        expect(byLabel<HTMLInputElement>("Remote branch").value).toBe("main");
        const rows = [...document.querySelectorAll('[role="option"]')];
        expect(rows.map((row) => row.querySelector(".push-dialog__subject")?.textContent)).toEqual([
            "Second change",
            "First change",
        ]);
        expect(document.body.textContent).toContain("Select a commit to see the files it changes.");
        expect(document.body.textContent).not.toContain("New");
    });

    it("requests the files of a clicked commit and shows only that commit's answer", () => {
        send({ type: "state", state: dialogState() });
        act(() => byText(".push-dialog__subject", "First change").click());
        expect(posted("selectCommit")).toEqual([
            { type: "selectCommit", revision: 1, hash: HASH_B },
        ]);
        send({
            type: "files",
            revision: 1,
            hash: HASH_A,
            files: [{ path: "stale.ts", status: "M" }],
            truncated: false,
        });
        expect(document.body.textContent).not.toContain("stale.ts");
        send({
            type: "files",
            revision: 1,
            hash: HASH_B,
            files: [
                { path: "src/feature/new.ts", status: "A" },
                { path: "src/renamed.ts", oldPath: "src/old.ts", status: "R" },
            ],
            truncated: true,
        });
        const files = document.querySelector('[data-testid="push-dialog-files"]')!;
        expect(files.textContent).toContain("new.ts");
        expect(files.textContent).toContain("src/feature");
        expect(files.querySelectorAll("li")[1].getAttribute("title")).toBe(
            "src/old.ts → src/renamed.ts",
        );
        expect(document.body.textContent).toContain("Only the first 2 files are shown.");
    });

    it("moves the selection with the arrow keys and loads the next page", () => {
        send({ type: "state", state: dialogState() });
        const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
        act(() =>
            list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
        );
        act(() =>
            list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
        );
        expect(posted("selectCommit").map((message) => message.hash)).toEqual([HASH_A, HASH_B]);

        act(() => byText("button", "Load more commits").click());
        expect(posted("loadMore")).toEqual([{ type: "loadMore", revision: 1 }]);
        send({
            type: "commits",
            revision: 1,
            commits: [
                {
                    hash: "c".repeat(40),
                    shortHash: "ccccccc",
                    subject: "Oldest change",
                    author: "Ada",
                    date: "2026-11-30T10:00:00Z",
                },
            ],
            hasMore: false,
        });
        expect(document.querySelectorAll('[role="option"]')).toHaveLength(3);
        expect(document.body.textContent).not.toContain("Load more commits");
    });

    it("sends an edited target once typing pauses and blocks Push until the host read it", () => {
        send({ type: "state", state: dialogState() });
        const push = byText("button", "Push") as HTMLButtonElement;
        expect(push.disabled).toBe(false);
        type(byLabel<HTMLInputElement>("Remote branch"), "bad..name");
        expect(document.body.textContent).toContain("Enter a valid branch name.");
        expect(push.disabled).toBe(true);
        act(() => vi.advanceTimersByTime(1000));
        expect(posted("setTarget")).toEqual([]);

        type(byLabel<HTMLInputElement>("Remote branch"), "review/main");
        type(byLabel<HTMLSelectElement>("Remote"), "fork");
        expect(push.disabled).toBe(true);
        act(() => vi.advanceTimersByTime(299));
        expect(posted("setTarget")).toEqual([]);
        act(() => vi.advanceTimersByTime(1));
        expect(posted("setTarget")).toEqual([
            { type: "setTarget", remote: "fork", remoteBranch: "review/main" },
        ]);
        send({ type: "loading" });
        send({
            type: "state",
            state: dialogState({
                revision: 2,
                target: { remote: "fork", remoteBranch: "review/main", isNew: true },
                commits: [],
                hasMore: false,
            }),
        });
        expect(document.querySelector(".push-dialog__new")?.textContent).toBe("New");
        expect(document.body.textContent).toContain("No commits to push.");
        expect((byText("button", "Push") as HTMLButtonElement).disabled).toBe(false);
    });

    it("pushes the listed target with the chosen tag mode", () => {
        send({ type: "state", state: dialogState() });
        check("Push tags");
        type(byLabel<HTMLSelectElement>("Tags to push"), "all");
        act(() => byText("button", "Push").click());
        expect(posted("push")).toEqual([
            {
                type: "push",
                revision: 1,
                remote: "origin",
                remoteBranch: "main",
                tags: "all",
                force: false,
            },
        ]);
        send({ type: "pushing", pushing: true });
        expect((byText("button", "Pushing…") as HTMLButtonElement).disabled).toBe(true);
    });

    it("keeps the shown files while a push runs, by mouse and keyboard, and after it fails", () => {
        send({ type: "state", state: dialogState() });
        act(() => byText(".push-dialog__subject", "Second change").click());
        send({
            type: "files",
            revision: 1,
            hash: HASH_A,
            files: [{ path: "src/second.ts", status: "M" }],
            truncated: false,
        });
        send({ type: "pushing", pushing: true });

        act(() => byText(".push-dialog__subject", "First change").click());
        const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
        act(() =>
            list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
        );
        send({ type: "pushing", pushing: false });

        expect(
            posted("selectCommit").map((message) => message.hash),
            "no selection is sent while the host ignores it",
        ).toEqual([HASH_A]);
        const files = document.querySelector('[data-testid="push-dialog-files"]')!;
        expect(files.textContent, "the selected commit's files stay listed").toContain("second.ts");
    });

    it("turns Push into Force Push… with the lease hint, and never forces a new branch", () => {
        send({ type: "state", state: dialogState() });
        check("Force push");
        expect(document.body.textContent).toContain(
            "Uses --force-with-lease: Git refuses if origin/main moved since IntelliGit read it.",
        );
        act(() => byText("button", "Force Push…").click());
        expect(posted("push")[0]).toMatchObject({ force: true, tags: "none" });

        send({
            type: "state",
            state: dialogState({
                revision: 2,
                target: { remote: "origin", remoteBranch: "main", isNew: true },
            }),
        });
        const force = byText("label", "Force push").querySelector("input")!;
        expect(force.checked).toBe(false);
        expect(force.disabled).toBe(true);
    });

    it("offers no Push with nothing to send, unless it forces, creates the branch or sends every tag", () => {
        send({
            type: "state",
            state: dialogState({
                commits: [],
                hasMore: false,
                removed: [
                    {
                        hash: HASH_B,
                        shortHash: "bbbbbbb",
                        subject: "Their change",
                        author: "Bo",
                        date: "2026-12-03T10:00:00Z",
                    },
                ],
            }),
        });
        expect(document.body.textContent).toContain("No commits to push.");
        expect((byText("button", "Push") as HTMLButtonElement).disabled).toBe(true);
        // Tags of the current branch can still be missing on the server.
        check("Push tags");
        expect((byText("button", "Push") as HTMLButtonElement).disabled).toBe(false);
        type(byLabel<HTMLSelectElement>("Tags to push"), "all");
        expect((byText("button", "Push") as HTMLButtonElement).disabled).toBe(false);
        check("Push tags");
        expect((byText("button", "Push") as HTMLButtonElement).disabled).toBe(true);

        // Force push lists what it removes from the server branch, and can push.
        expect(document.querySelector('[data-testid="push-dialog-removed"]')).toBeNull();
        check("Force push");
        const removed = document.querySelector('[data-testid="push-dialog-removed"]');
        expect(removed?.textContent).toContain("Force push removes these commits from origin/main");
        expect(removed?.textContent).toContain("bbbbbbb Their change");
        expect((byText("button", "Force Push…") as HTMLButtonElement).disabled).toBe(false);
    });

    it("offers Push to set the upstream of a branch the server already has", () => {
        send({
            type: "state",
            state: dialogState({
                commits: [],
                hasMore: false,
                upstream: undefined,
                setUpstream: true,
            }),
        });
        expect(document.body.textContent).toContain("No commits to push.");
        expect((byText("button", "Push") as HTMLButtonElement).disabled).toBe(false);
    });

    it("keeps a branch name ending in a no-break space as the host read it", () => {
        const name = "feat\u00a0";
        send({
            type: "state",
            state: dialogState({ target: { remote: "origin", remoteBranch: name, isNew: false } }),
        });
        act(() => vi.advanceTimersByTime(1000));
        expect(posted("setTarget"), "no other target is asked for").toEqual([]);
        act(() => byText("button", "Push").click());
        expect(posted("push")[0]).toMatchObject({ remoteBranch: name });
    });

    it("keeps Push off after a read that failed, until the host lists the commits again", () => {
        send({ type: "state", state: dialogState() });
        send({ type: "loading" });
        send({ type: "error", message: "Could not read origin/main" });
        expect((byText("button", "Push") as HTMLButtonElement).disabled).toBe(true);
        send({ type: "state", state: dialogState({ revision: 2 }) });
        expect((byText("button", "Push") as HTMLButtonElement).disabled).toBe(false);
    });

    it("keeps newer typing when an older target's answer arrives late", () => {
        send({ type: "state", state: dialogState() });
        type(byLabel<HTMLInputElement>("Remote branch"), "one");
        act(() => vi.advanceTimersByTime(300));
        type(byLabel<HTMLInputElement>("Remote branch"), "two");
        act(() => vi.advanceTimersByTime(300));
        expect(posted("setTarget").map((message) => message.remoteBranch)).toEqual(["one", "two"]);
        send({
            type: "state",
            state: dialogState({
                revision: 2,
                target: { remote: "origin", remoteBranch: "one", isNew: true },
            }),
        });
        expect(byLabel<HTMLInputElement>("Remote branch").value).toBe("two");
        send({
            type: "state",
            state: dialogState({
                revision: 3,
                target: { remote: "origin", remoteBranch: "two", isNew: true },
            }),
        });
        expect(byLabel<HTMLInputElement>("Remote branch").value).toBe("two");
        expect((byText("button", "Push") as HTMLButtonElement).disabled).toBe(false);
    });

    it("says what git push would update, and offers Git's own push", () => {
        send({
            type: "state",
            state: dialogState({
                gitPush: {
                    refs: ["HEAD:refs/heads/review", "refs/heads/main:refs/heads/release"],
                    canPushAsGit: true,
                },
            }),
        });
        expect(document.body.textContent).toContain(
            "git push would update HEAD → review, main → release here.",
        );
        byText("button", "Push as Git would").click();
        expect(posted("pushAsGit")).toHaveLength(1);
    });

    it("sends the shown revision with Push as Git would, and holds it while an error shows", () => {
        send({
            type: "state",
            state: dialogState({
                gitPush: { refs: ["HEAD:refs/heads/review"], canPushAsGit: true },
            }),
        });
        byText("button", "Push as Git would").click();
        expect(posted("pushAsGit")).toEqual([
            { type: "pushAsGit", revision: dialogState().revision },
        ]);
        send({ type: "error", message: "The server has origin/main at 1234abcd." });
        expect(byText("button", "Push as Git would").disabled).toBe(true);
    });

    it("says to push from a terminal when git push would force-update refs", () => {
        send({
            type: "state",
            state: dialogState({
                gitPush: {
                    refs: ["refs/heads/release:refs/heads/release"],
                    forced: true,
                    canPushAsGit: false,
                },
            }),
        });
        expect(document.body.textContent).toContain(
            "git push may force-update or delete refs here, so push those from a terminal.",
        );
        expect(document.body.textContent).not.toContain("Push as Git would");
    });

    it("checks Push tags at the start when push.followTags is set", () => {
        send({ type: "state", state: dialogState({ followTags: true }) });
        expect(byText("label", "Push tags").querySelector("input")!.checked).toBe(true);
    });

    it("starts a reopened session with its own options and notes the new upstream", () => {
        send({ type: "state", state: dialogState() });
        check("Push tags");
        send({
            type: "state",
            state: dialogState({ session: 2, force: true, setUpstream: true, upstream: undefined }),
        });
        expect(byText("label", "Push tags").querySelector("input")!.checked).toBe(false);
        expect(byText("label", "Force push").querySelector("input")!.checked).toBe(true);
        expect(document.body.textContent).toContain("main will track origin/main after the push.");
    });

    it("shows errors with Retry, and Escape cancels", () => {
        send({ type: "state", state: dialogState() });
        send({ type: "error", message: "Push failed: hook declined" });
        expect(document.querySelector('[role="alert"]')?.textContent).toContain(
            "Push failed: hook declined",
        );
        act(() => byText("button", "Retry").click());
        expect(posted("reload")).toHaveLength(1);
        act(() =>
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
        );
        expect(posted("cancel")).toHaveLength(1);
    });
});
