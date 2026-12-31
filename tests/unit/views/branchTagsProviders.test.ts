/**
 * The Tags section through the real graph hosts over a real seeded repository: the bottom Git
 * log's `CommitGraphViewProvider` and the IntelliGit tab's `UndockedViewProvider`. Built like
 * `CommitGraphViewProvider.test.ts`, but on its own seeded root, because these tests add and
 * delete tags.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createCommitInfoVscodeDouble } from "../../visual/recorder/commitInfoVscodeDouble";

vi.mock("../../../src/services/updateStrategy", () => ({
    readPullUpdateStrategy: vi.fn(async () => "rebase"),
}));

vi.mock("vscode", () => {
    const api = createCommitInfoVscodeDouble();
    Object.assign(api.window, { showWarningMessage: vi.fn() });
    Object.assign(api.commands, { registerCommand: vi.fn() });
    return api;
});

vi.mock("../../../src/utils/notifications", () => ({
    showTimedInformationMessage: vi.fn(),
    showTimedWarningMessage: vi.fn(),
    runWithNotificationProgress: vi.fn(async (_title, task) => task({ report: vi.fn() })),
}));

import type * as vscode from "vscode";
import * as vscodeRuntime from "vscode";
import { createFakeExtensionUri } from "../../visual/recorder/commitInfoVscodeDouble";
import { throwingDouble } from "../../visual/recorder/throwingDouble";
import { toGitEnvironment } from "../../visual/recorder/recordingGitEnvironment";
import { buildProviderOptions } from "../../visual/recorder/recordCommitGraphWebviewFixture";
import { buildUndockedProviderConstructorArguments } from "../../visual/recorder/recordUndockedWebviewFixture";
import {
    getCreatedWebviewPanels,
    resetCreatedWebviewPanelsForTests,
} from "../../visual/recorder/webviewPanelDouble";
import { GitExecutor } from "../../../src/git/executor";
import { GitOps } from "../../../src/git/operations";
import { CredentialStore } from "../../../src/services/commitChecks/credentialStore";
import { CommitGraphViewProvider } from "../../../src/views/CommitGraphViewProvider";
import { UndockedViewProvider } from "../../../src/views/UndockedViewProvider";
import type { TagActionRequest } from "../../../src/webviews/protocol/tags";
import { FIXTURE_REFS, seedFixtureTemplate, type FixtureTemplate } from "../../fixtures/repo/seed";
import { createScratchWorkspaces } from "../fixtures/scratchWorkspaces";
import { createNoopNativeCommitInputBridge } from "../../helpers/nativeCommitInputBridgeDouble";

const INERT_CONTEXT = {} as vscode.WebviewViewResolveContext;
const INERT_TOKEN = {} as vscode.CancellationToken;

let workspace: FixtureTemplate;
const scratch = createScratchWorkspaces();

beforeAll(async () => {
    const parentDir = await mkdtemp(path.join(tmpdir(), "intelligit-branch-tags-test-"));
    scratch.register(parentDir);
    workspace = await seedFixtureTemplate(path.join(parentDir, "root"));
    scratch.register(workspace.home);
}, 60_000);

afterAll(async () => {
    await scratch.removeAll();
});

function git(...args: string[]): string {
    return execFileSync("git", args, {
        cwd: workspace.root,
        env: { ...process.env, ...toGitEnvironment(workspace.env) },
        encoding: "utf8",
    }).trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function messagesOf(posted: readonly unknown[], type: string): Record<string, unknown>[] {
    return posted.filter(
        (message): message is Record<string, unknown> => isRecord(message) && message.type === type,
    );
}

function loadedHashes(posted: readonly unknown[]): string[] {
    const page = messagesOf(posted, "loadCommits")
        .filter((message) => message.append === false)
        .at(-1);
    return ((page?.commits as Array<{ hash: string }> | undefined) ?? []).map(
        (commit) => commit.hash,
    );
}

function inspectableView() {
    let handler: ((message: unknown) => unknown) | undefined;
    const posted: unknown[] = [];
    const webviewView = {
        webview: {
            options: {} as vscode.WebviewOptions,
            html: "",
            cspSource: "vscode-webview://fake-branch-tags-test",
            asWebviewUri: (uri: vscode.Uri) => uri,
            onDidReceiveMessage: (listener: (message: unknown) => unknown) => {
                handler = listener;
                return { dispose(): void {} };
            },
            postMessage: (message: unknown) => {
                posted.push(message);
                return Promise.resolve(true);
            },
        },
        visible: true,
        onDidDispose: () => ({ dispose(): void {} }),
        onDidChangeVisibility: () => ({ dispose(): void {} }),
    } as unknown as vscode.WebviewView;
    return {
        webviewView,
        posted,
        receiveMessage: async (message: unknown) => {
            await handler?.(message);
        },
    };
}

async function resolveGraph() {
    const gitOps = new GitOps(
        new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
    );
    const provider = new CommitGraphViewProvider(
        createFakeExtensionUri(),
        gitOps,
        new CredentialStore(throwingDouble<vscode.SecretStorage>("secretStorage", {})),
        { ...buildProviderOptions("card"), relayRepoKey: () => workspace.root },
    );
    const view = inspectableView();
    const listTagRefs = vi.spyOn(gitOps, "listTagRefs");
    provider.setBranches(await gitOps.getBranches(), [], workspace.root);
    provider.resolveWebviewView(view.webviewView, INERT_CONTEXT, INERT_TOKEN);
    await view.receiveMessage({ type: "ready" });
    return { provider, gitOps, listTagRefs, ...view };
}

describe("CommitGraphViewProvider Tags section", () => {
    it("reads tags only when the webview asks, and names the repository of the rows", async () => {
        const { provider, posted, receiveMessage, listTagRefs } = await resolveGraph();
        try {
            expect(listTagRefs).not.toHaveBeenCalled();
            await receiveMessage({ type: "requestTags", requestId: 4, filter: "", limit: 200 });
            expect(listTagRefs).toHaveBeenCalledTimes(1);
            expect(messagesOf(posted, "setTags")).toEqual([
                {
                    type: "setTags",
                    requestId: 4,
                    tags: [
                        {
                            name: FIXTURE_REFS.tag,
                            hash: git("rev-parse", `${FIXTURE_REFS.tag}^{commit}`),
                            objectHash: git("rev-parse", `refs/tags/${FIXTURE_REFS.tag}`),
                            annotated:
                                git("cat-file", "-t", `refs/tags/${FIXTURE_REFS.tag}`) === "tag",
                        },
                    ],
                    matched: 1,
                    total: 1,
                    repoKey: workspace.root,
                },
            ]);
        } finally {
            provider.dispose();
        }
    });

    it("filters the log by a tag's full ref, and drops the filter once the tag is gone", async () => {
        const { provider, gitOps, posted, receiveMessage } = await resolveGraph();
        const target = git("rev-parse", `${FIXTURE_REFS.feature}^{commit}`);
        git("tag", "provider/history", target);
        try {
            await receiveMessage({ type: "filterBranch", branch: "refs/tags/provider/history" });
            expect(messagesOf(posted, "setSelectedBranch").at(-1)).toEqual({
                type: "setSelectedBranch",
                branch: "refs/tags/provider/history",
            });
            expect(loadedHashes(posted)).toEqual(
                git("log", "--format=%H", "refs/tags/provider/history").split("\n"),
            );

            git("tag", "-d", "provider/history");
            provider.setBranches(await gitOps.getBranches(), [], workspace.root);
            await provider.refresh();
            expect(messagesOf(posted, "setSelectedBranch").at(-1)).toEqual({
                type: "setSelectedBranch",
                branch: null,
            });
            expect(loadedHashes(posted)).toEqual(git("log", "--format=%H", "--all").split("\n"));
        } finally {
            provider.dispose();
        }
    });

    it("passes a validated tag action on, and refuses an invalid name or another repository", async () => {
        const { provider, posted, receiveMessage } = await resolveGraph();
        const actions: TagActionRequest[] = [];
        provider.onTagAction((request) => actions.push(request));
        const showErrorMessage = vi
            .spyOn(vscodeRuntime.window, "showErrorMessage")
            .mockResolvedValue(undefined);
        try {
            await receiveMessage({
                type: "tagAction",
                action: "pushTag",
                tagName: FIXTURE_REFS.tag,
                seenCurrentBranch: "main",
                repositoryRoot: workspace.root,
            });
            await receiveMessage({
                type: "tagAction",
                action: "deleteTag",
                tagName: "--delete",
                repositoryRoot: workspace.root,
            });
            await receiveMessage({
                type: "tagAction",
                action: "deleteTag",
                tagName: FIXTURE_REFS.tag,
                repositoryRoot: "/another/repository",
            });

            expect(actions).toEqual([
                { action: "pushTag", tagName: FIXTURE_REFS.tag, seenCurrentBranch: "main" },
            ]);
            expect(messagesOf(posted, "error")).toHaveLength(2);
            expect(
                showErrorMessage.mock.calls.map(([message]) => message),
                "a refused tag action is named as one",
            ).toEqual([
                expect.stringMatching(/^Tag action error: /),
                expect.stringMatching(/^Tag action error: /),
            ]);
        } finally {
            showErrorMessage.mockRestore();
            provider.dispose();
        }
    });
});

describe("UndockedViewProvider Tags section", () => {
    it("answers with the selected repository and requires it on a tag action", async () => {
        const gitOps = new GitOps(
            new GitExecutor(workspace.root, undefined, toGitEnvironment(workspace.env)),
        );
        const args: ConstructorParameters<typeof UndockedViewProvider> = [
            ...buildUndockedProviderConstructorArguments({ repoRoot: workspace.root, gitOps }),
        ];
        args[7] = { ...args[7], nativeCommitInputBridgeFactory: createNoopNativeCommitInputBridge };
        const provider = new UndockedViewProvider(...args);
        resetCreatedWebviewPanelsForTests();
        provider.open();
        const panel = getCreatedWebviewPanels().at(-1)!;
        const post = vi.spyOn(
            provider as unknown as { postToWebview(message: unknown): void },
            "postToWebview",
        );
        const actions: TagActionRequest[] = [];
        provider.onTagAction((request) => actions.push(request));
        const showErrorMessage = vi
            .spyOn(vscodeRuntime.window, "showErrorMessage")
            .mockResolvedValue(undefined);
        try {
            await panel.receiveMessage({
                type: "requestTags",
                requestId: 1,
                filter: "v1",
                limit: 200,
            });
            const answers = messagesOf(
                post.mock.calls.map(([message]) => message),
                "setTags",
            );
            expect(answers).toEqual([
                expect.objectContaining({
                    requestId: 1,
                    matched: 1,
                    total: 1,
                    repoKey: workspace.root,
                }),
            ]);

            await panel.receiveMessage({
                type: "tagAction",
                action: "checkoutTag",
                tagName: FIXTURE_REFS.tag,
            });
            await panel.receiveMessage({
                type: "tagAction",
                action: "checkoutTag",
                tagName: FIXTURE_REFS.tag,
                repositoryRoot: workspace.root,
            });
            expect(actions).toEqual([{ action: "checkoutTag", tagName: FIXTURE_REFS.tag }]);
            expect(showErrorMessage).toHaveBeenCalledTimes(1);
        } finally {
            showErrorMessage.mockRestore();
            provider.dispose();
        }
    });
});
