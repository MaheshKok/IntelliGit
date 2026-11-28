// "Find where CI broke" in the Changed Files view (PLAN.md section 13): disposing the provider
// cancels the bisect it hosts, so no queued read can still send a request afterwards.

import { afterEach, describe, expect, it, vi } from "vitest";

import { createCommitInfoVscodeDouble } from "../../visual/recorder/commitInfoVscodeDouble";

vi.mock("vscode", () => createCommitInfoVscodeDouble());

import type * as vscode from "vscode";
import { createFakeExtensionUri } from "../../visual/recorder/commitInfoVscodeDouble";
import { setE2eControlChannelActive } from "../../../src/e2e/activationState";
import { CommitInfoViewProvider } from "../../../src/views/CommitInfoViewProvider";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

afterEach(() => setE2eControlChannelActive(false));

describe("CommitInfoViewProvider disposal", () => {
    it("provider disposal stops the sidebar bisect before a queued read sends", async () => {
        setE2eControlChannelActive(true);
        const provider = new CommitInfoViewProvider(createFakeExtensionUri());
        let receive: ((message: unknown) => unknown) | undefined;
        const view = {
            webview: {
                options: {},
                html: "",
                cspSource: "vscode-webview://fake",
                asWebviewUri: (uri: vscode.Uri) => uri,
                onDidReceiveMessage: (listener: (message: unknown) => unknown) => {
                    receive = listener;
                    return { dispose(): void {} };
                },
                postMessage: () => Promise.resolve(true),
            },
            onDidDispose: () => ({ dispose(): void {} }),
        } as unknown as vscode.WebviewView;
        provider.resolveWebviewView(view, {} as never, {} as never);
        await receive?.({ type: "ready" });

        const guards: Array<() => boolean> = [];
        const commit = { hash: "a".repeat(40), parents: ["b".repeat(40)] };
        provider.setCiSource({
            enabled: true,
            repoKey: () => "/repo",
            getDetail: vi.fn(),
            bisect: {
                source: {
                    // The read waits as a request queued behind the gate would.
                    getChecks: async (_hash: string, options: { sendGuard: () => boolean }) => {
                        guards.push(options.sendGuard);
                        await new Promise(() => undefined);
                    },
                    capabilities: async () => undefined,
                    attemptHistory: async () => [],
                },
                loaded: () => [commit],
            },
        } as never);
        void receive?.({
            type: "startCiBisect",
            requestId: 1,
            repoKey: "/repo",
            commits: [commit],
        });
        await flush();
        expect(guards, "the read is queued").toHaveLength(1);

        provider.dispose();

        expect(guards[0](), "disposed provider must invalidate queued CI work").toBe(false);
    });
});

describe("CommitInfoViewProvider sidebar relay", () => {
    it("sidebar click while the previously ready Changed Files webview is unavailable survives its reload", async () => {
        setE2eControlChannelActive(true);
        const provider = new CommitInfoViewProvider(createFakeExtensionUri());
        let receive: ((message: unknown) => unknown) | undefined;
        let available = true;
        const delivery = vi.fn(async (_message: { type: string }) => available);
        const view = {
            webview: {
                options: {},
                html: "",
                cspSource: "vscode-webview://fake",
                asWebviewUri: (uri: vscode.Uri) => uri,
                onDidReceiveMessage: (listener: (message: unknown) => unknown) => {
                    receive = listener;
                    return { dispose(): void {} };
                },
                postMessage: delivery,
            },
            onDidDispose: () => ({ dispose(): void {} }),
        } as unknown as vscode.WebviewView;
        provider.resolveWebviewView(view, {} as never, {} as never);
        const commits = [
            { hash: "a".repeat(40), parents: ["b".repeat(40)] },
            { hash: "b".repeat(40), parents: [] },
        ];
        provider.setCiSource({
            enabled: true,
            repoKey: () => "/A",
            getDetail: vi.fn(),
            bisect: {
                source: {
                    getChecks: async () => undefined,
                    capabilities: async () => undefined,
                    attemptHistory: async () => [],
                },
                loaded: () => commits,
            },
        } as never);
        const relays = () =>
            delivery.mock.calls.flat().filter((msg) => msg.type === "startCiBisectInChecks");
        try {
            await receive?.({ type: "ready", pageId: "page-1" });
            available = false;
            provider.startCiBisect(commits);
            await flush();
            expect(await delivery.mock.results.at(-1)?.value, "the view refused the relay").toBe(
                false,
            );
            available = true;
            await receive?.({ type: "ready", pageId: "page-2" });
            expect(
                relays(),
                "undelivered relay should be sent again after the view reloads",
            ).toEqual([
                expect.objectContaining({ repoKey: "/A", commits }),
                expect.objectContaining({ repoKey: "/A", commits }),
            ]);
            await flush();
            await receive?.({
                type: "ciBisectRelayReceived",
                relayId: (relays()[1] as { relayId?: unknown }).relayId,
                pageId: "page-2",
            });
            await receive?.({ type: "ready", pageId: "page-3" });
            expect(relays(), "a delivered relay is not sent a third time").toHaveLength(2);
        } finally {
            provider.dispose();
        }
    });

    /** A ready view whose every post waits until the test answers it. */
    function heldRelay() {
        setE2eControlChannelActive(true);
        const provider = new CommitInfoViewProvider(createFakeExtensionUri());
        let receive!: (message: unknown) => Promise<unknown>;
        const answers: Array<{ type: string; answer: (delivered: boolean) => void }> = [];
        const delivery = vi.fn(
            (message: { type: string }) =>
                new Promise<boolean>((answer) => answers.push({ type: message.type, answer })),
        );
        provider.resolveWebviewView(
            {
                webview: {
                    options: {},
                    html: "",
                    cspSource: "vscode-webview://fake",
                    asWebviewUri: (uri: vscode.Uri) => uri,
                    onDidReceiveMessage: (listener: typeof receive) => {
                        receive = listener;
                        return { dispose(): void {} };
                    },
                    postMessage: delivery,
                },
                onDidDispose: () => ({ dispose(): void {} }),
            } as unknown as vscode.WebviewView,
            {} as never,
            {} as never,
        );
        provider.setCiSource({
            enabled: true,
            repoKey: () => "/A",
            getDetail: vi.fn(),
            bisect: { source: {}, loaded: () => [] },
        } as never);
        const relays = () =>
            delivery.mock.calls.flat().filter((msg) => msg.type === "startCiBisectInChecks");
        const relayAnswers = () => answers.filter(({ type }) => type === "startCiBisectInChecks");
        return { provider, receive: (msg: unknown) => receive(msg), answers, relays, relayAnswers };
    }

    const first = [{ hash: "a".repeat(40), parents: ["b".repeat(40)] }];
    const second = [{ hash: "c".repeat(40), parents: ["d".repeat(40)] }];

    it("one click is relayed once even when ready re-runs while it is in flight", async () => {
        const { provider, receive, answers, relays } = heldRelay();
        try {
            await receive({ type: "ready" });
            let initDone!: () => void;
            const iconTheme = (provider as unknown as { iconTheme: object }).iconTheme as {
                initIconThemeData(): Promise<void>;
            };
            vi.spyOn(iconTheme, "initIconThemeData").mockImplementationOnce(
                () => new Promise<void>((resolve) => (initDone = resolve)),
            );
            const reload = receive({ type: "ready" });
            provider.startCiBisect(first);
            initDone();
            await reload;
            answers.forEach(({ answer }) => answer(true));
            await flush();
            expect(
                relays(),
                "one click is relayed once even when ready re-runs while it is in flight",
            ).toHaveLength(1);
        } finally {
            provider.dispose();
        }
    });

    const commitsOf = (msg: unknown) => (msg as { commits?: unknown }).commits;
    const relayIdOf = (msg: unknown) => (msg as { relayId?: unknown }).relayId;

    it("a click posted to a page torn down before its listener ran goes to the reloaded page", async () => {
        const { provider, receive, relays, relayAnswers } = heldRelay();
        try {
            await receive({ type: "ready", pageId: "page-1" });
            provider.startCiBisect(first);
            // VS Code resolves `true` once the message is handed to the webview, not once the page
            // read it; page-1 is torn down before its listener runs, so it never answers.
            relayAnswers()[0].answer(true);
            await flush();
            await receive({ type: "ready", pageId: "page-2" });
            expect(
                relays().map(commitsOf),
                "the click page-1 never received is relayed to page-2",
            ).toEqual([first, first]);
            expect(
                relayIdOf(relays()[1]),
                "the click keeps its relay id, so a page given both copies starts it once",
            ).toBe(relayIdOf(relays()[0]));

            // The control: once the page that is current answers, the click is not sent again.
            await receive({
                type: "ciBisectRelayReceived",
                relayId: relayIdOf(relays()[0]),
                pageId: "page-1",
            });
            await receive({ type: "ready", pageId: "page-3" });
            expect(relays(), "a retired page's answer does not settle the click").toHaveLength(3);
            await receive({
                type: "ciBisectRelayReceived",
                relayId: relayIdOf(relays()[2]),
                pageId: "page-3",
            });
            await receive({ type: "ready", pageId: "page-4" });
            expect(relays(), "a click the current page answered is not sent again").toHaveLength(3);
        } finally {
            provider.dispose();
        }
    });

    it("the replaced page's answer, arriving while the reloaded page gets ready, does not settle the click", async () => {
        const { provider, receive, relays } = heldRelay();
        try {
            await receive({ type: "ready", pageId: "page-1" });
            provider.startCiBisect(first);
            let initDone!: () => void;
            const iconTheme = (provider as unknown as { iconTheme: object }).iconTheme as {
                initIconThemeData(): Promise<void>;
            };
            vi.spyOn(iconTheme, "initIconThemeData").mockImplementationOnce(
                () => new Promise<void>((resolve) => (initDone = resolve)),
            );
            const reload = receive({ type: "ready", pageId: "page-2" });
            // page-1 answers the relay it got, but the reload has already ended its bisect.
            await receive({
                type: "ciBisectRelayReceived",
                relayId: relayIdOf(relays()[0]),
                pageId: "page-1",
            });
            initDone();
            await reload;
            expect(relays().map(commitsOf), "page-2 still gets the click page-1 answered").toEqual([
                first,
                first,
            ]);
        } finally {
            provider.dispose();
        }
    });

    it("two overlapping ready messages from one page relay one click once", async () => {
        const { provider, receive, relays } = heldRelay();
        try {
            provider.startCiBisect(first);
            await receive({ type: "ready", pageId: "page-1" });
            // The same page says ready again while the relay to it is still in flight.
            await receive({ type: "ready", pageId: "page-1" });
            expect(relays(), "one page's second ready does not send the click again").toHaveLength(
                1,
            );
        } finally {
            provider.dispose();
        }
    });

    it("a late answer to an earlier click does not settle a newer click", async () => {
        const { provider, receive, relays } = heldRelay();
        try {
            await receive({ type: "ready", pageId: "page-1" });
            provider.startCiBisect(first);
            provider.startCiBisect(second);
            await receive({
                type: "ciBisectRelayReceived",
                relayId: relayIdOf(relays()[0]),
                pageId: "page-1",
            });
            await receive({ type: "ready", pageId: "page-2" });
            expect(
                relays().map(commitsOf),
                "the second click, which no page answered, goes to the reloaded page",
            ).toEqual([first, second, second]);
        } finally {
            provider.dispose();
        }
    });

    it("a replaced view's answer does not settle the click", async () => {
        setE2eControlChannelActive(true);
        const provider = new CommitInfoViewProvider(createFakeExtensionUri());
        const delivery = vi.fn(async (_message: { type: string }) => true);
        const resolve = () => {
            let receive!: (message: unknown) => Promise<unknown>;
            provider.resolveWebviewView(
                {
                    webview: {
                        options: {},
                        html: "",
                        cspSource: "vscode-webview://fake",
                        asWebviewUri: (uri: vscode.Uri) => uri,
                        onDidReceiveMessage: (listener: typeof receive) => {
                            receive = listener;
                            return { dispose(): void {} };
                        },
                        postMessage: delivery,
                    },
                    onDidDispose: () => ({ dispose(): void {} }),
                } as unknown as vscode.WebviewView,
                {} as never,
                {} as never,
            );
            return (msg: unknown) => receive(msg);
        };
        provider.setCiSource({
            enabled: true,
            repoKey: () => "/A",
            getDetail: vi.fn(),
            bisect: { source: {}, loaded: () => [] },
        } as never);
        const relays = () =>
            delivery.mock.calls.flat().filter((msg) => msg.type === "startCiBisectInChecks");
        try {
            const oldView = resolve();
            await oldView({ type: "ready", pageId: "page-1" });
            provider.startCiBisect(first);
            const newView = resolve();
            // The old view's page answers after VS Code has already replaced the view.
            await oldView({
                type: "ciBisectRelayReceived",
                relayId: relayIdOf(relays()[0]),
                pageId: "page-1",
            });
            await newView({ type: "ready", pageId: "page-2" });
            expect(
                relays().map(commitsOf),
                "the new view gets the click the replaced view answered",
            ).toEqual([first, first]);
        } finally {
            provider.dispose();
        }
    });

    it("a second click made while the first relay is in flight survives the first delivery", async () => {
        const { provider, receive, relays, relayAnswers } = heldRelay();
        try {
            await receive({ type: "ready" });
            provider.startCiBisect(first);
            provider.startCiBisect(second);
            const [firstPost, secondPost] = relayAnswers();
            firstPost.answer(true);
            secondPost.answer(false);
            await flush();
            await receive({ type: "ready" });
            expect(
                relays().map((msg) => (msg as { commits?: unknown }).commits),
                "the undelivered second click is sent again after the reload",
            ).toEqual([first, second, second]);
        } finally {
            provider.dispose();
        }
    });
});
