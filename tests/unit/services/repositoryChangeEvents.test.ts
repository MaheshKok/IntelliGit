import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    createLinkedWorkspaceFolder,
    LINKS_NEED_ADMIN,
    type LinkedWorkspaceFolder,
} from "../../helpers/linkedWorkspaceFolder";

/**
 * A fixture root that the production root normalizer leaves unchanged, on every platform.
 *
 * `/repo` is not an absolute path on Windows. `path.resolve` rewrites it against the current
 * drive and the normalizer then lowercases the result, so the watcher publishes `d:\repo` while
 * a literal `"/repo"` in an expectation still says `/repo` -- the assertion fails for a reason
 * that has nothing to do with what it is measuring. Applying the same two steps here makes the
 * constant a fixed point, so the assertions below can hold it directly.
 *
 * This does mirror the normalizer, which costs these tests the ability to notice a change to it.
 * `collapses two spellings of one root onto a single watcher` below buys that back by asserting
 * what the normalizer is FOR, rather than what it returns.
 */
function fixtureRoot(name: string): string {
    const resolved = path.resolve(name);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const REPO = fixtureRoot("/repo");
const REPO_A = fixtureRoot("/repo-a");
const REPO_B = fixtureRoot("/repo-b");

/** The shape of a real `fs.FSWatcher` this suite depends on: an emitter that can be closed. */
type FakeFsWatcher = EventEmitter & { close: ReturnType<typeof vi.fn>; target: string };

/** The two `TextDocument` members the workspace route reads. */
type FakeDocument = { uri: { fsPath: string; scheme?: string }; isDirty: boolean };

const mocks = vi.hoisted(() => ({
    disposables: [] as Array<{ dispose: ReturnType<typeof vi.fn> }>,
    watchers: [] as Array<{
        onDidChange: ReturnType<typeof vi.fn>;
        onDidCreate: ReturnType<typeof vi.fn>;
        onDidDelete: ReturnType<typeof vi.fn>;
        dispose: ReturnType<typeof vi.fn>;
    }>,
    fsWatchers: [] as unknown[],
    /** Every directory handed to a watcher, by whichever route the platform takes. */
    watchedPaths: [] as string[],
    /** Directories `fs.watch` refuses with ENOENT, as Node does for a path that does not exist. */
    missingPaths: new Set<string>(),
    /** Per-root overrides for the two Git directory resolvers, keyed by normalized root. */
    gitDirs: {} as Record<string, string>,
    commonDirs: {} as Record<string, string>,
    documentChangeHandlers: [] as Array<(event: { document: FakeDocument }) => void>,
    documentSaveHandlers: [] as Array<(document: FakeDocument) => void>,
}));

vi.mock("vscode", () => {
    const disposable = () => {
        const value = { dispose: vi.fn() };
        mocks.disposables.push(value);
        return value;
    };
    return {
        EventEmitter: class EventEmitter<T> {
            private readonly listeners = new Set<(value: T) => unknown>();
            readonly event = (listener: (value: T) => unknown) => {
                this.listeners.add(listener);
                return { dispose: () => this.listeners.delete(listener) };
            };
            fire(value: T): void {
                for (const listener of this.listeners) listener(value);
            }
            dispose(): void {
                this.listeners.clear();
            }
        },
        Uri: { file: (fsPath: string) => ({ fsPath }) },
        RelativePattern: class RelativePattern {
            constructor(
                readonly baseUri: { fsPath: string },
                readonly pattern: string,
            ) {}
        },
        workspace: {
            onDidChangeTextDocument: vi.fn(
                (handler: (event: { document: FakeDocument }) => void) => {
                    mocks.documentChangeHandlers.push(handler);
                    return disposable();
                },
            ),
            onDidSaveTextDocument: vi.fn((handler: (document: FakeDocument) => void) => {
                mocks.documentSaveHandlers.push(handler);
                return disposable();
            }),
            onDidCreateFiles: vi.fn(() => disposable()),
            onDidDeleteFiles: vi.fn(() => disposable()),
            onDidRenameFiles: vi.fn(() => disposable()),
            createFileSystemWatcher: vi.fn((pattern: { baseUri: { fsPath: string } }) => {
                mocks.watchedPaths.push(pattern.baseUri.fsPath);
                const watcher = {
                    onDidChange: vi.fn(() => disposable()),
                    onDidCreate: vi.fn(() => disposable()),
                    onDidDelete: vi.fn(() => disposable()),
                    dispose: vi.fn(),
                };
                mocks.watchers.push(watcher);
                return watcher;
            }),
        },
    };
});

// A real `EventEmitter`, not a stub with an `on` spy. The defect under test is Node's own
// rule that an `error` event with no listener is rethrown as an uncaught exception, so a
// hand-rolled fake would decide the outcome the assertion is supposed to measure. Node also
// attaches the listener passed to `fs.watch` to that emitter's `change` event, so a test
// reports a write inside a watched directory by emitting `change` on its handle.
// Everything else stays real: resolving a document opened through a link reads the disk.
vi.mock("fs", async () => {
    const { EventEmitter: NodeEventEmitter } = await import("node:events");
    return {
        ...(await vi.importActual<typeof import("fs")>("fs")),
        watch: vi.fn((target: string, ...rest: unknown[]) => {
            if (mocks.missingPaths.has(target))
                throw Object.assign(new Error(`ENOENT: ${target}`), { code: "ENOENT" });
            mocks.watchedPaths.push(target);
            const watcher = Object.assign(new NodeEventEmitter(), { close: vi.fn(), target });
            const listener = rest.find(
                (arg): arg is (...args: unknown[]) => void => typeof arg === "function",
            );
            if (listener) watcher.on("change", listener);
            mocks.fsWatchers.push(watcher);
            return watcher;
        }),
    };
});
vi.mock("../../../src/git/gitDirectory", () => ({
    resolveGitDir: (root: string) => mocks.gitDirs[root] ?? "/repo/.git",
    resolveGitCommonDir: (root: string) => mocks.commonDirs[root] ?? "/repo/.git",
}));

import { EventEmitter } from "node:events";
import { subscribeToRepositoryWorkingTreeChanges } from "../../../src/services/repositoryChangeEvents";

afterEach(() => {
    mocks.disposables.length = 0;
    mocks.watchers.length = 0;
    mocks.fsWatchers.length = 0;
    mocks.watchedPaths.length = 0;
    mocks.missingPaths.clear();
    for (const key of Object.keys(mocks.gitDirs)) delete mocks.gitDirs[key];
    for (const key of Object.keys(mocks.commonDirs)) delete mocks.commonDirs[key];
    mocks.documentChangeHandlers.length = 0;
    mocks.documentSaveHandlers.length = 0;
    vi.clearAllMocks();
});

/** The `fs.watch` handles the root watcher armed, in registration order. */
const fsWatchers = (): FakeFsWatcher[] => mocks.fsWatchers as FakeFsWatcher[];

describe("repository working-tree changes", () => {
    it("keeps a root watcher armed after an expanded row releases while a diff panel remains subscribed", () => {
        const row = subscribeToRepositoryWorkingTreeChanges(REPO, vi.fn());
        const panel = subscribeToRepositoryWorkingTreeChanges(REPO, vi.fn());
        try {
            const watcher = mocks.watchers[0];
            if (!watcher) throw new Error("Expected a root watcher");

            row.dispose();
            expect(watcher.dispose).not.toHaveBeenCalled();

            panel.dispose();
            expect(watcher.dispose).toHaveBeenCalledOnce();
        } finally {
            row.dispose();
            panel.dispose();
        }
    });

    // Two spellings of one root must not arm two watchers: the second subscription would watch
    // the same directory twice and every consumer would refresh twice per write. This asserts
    // the normalizer's purpose without reading its output, which is what lets `fixtureRoot`
    // above mirror it safely.
    it("collapses two spellings of one root onto a single watcher", () => {
        const canonical = subscribeToRepositoryWorkingTreeChanges(REPO, vi.fn());
        let alternate: { dispose(): void } | undefined;
        try {
            const armedForCanonical = mocks.watchers.length;
            alternate = subscribeToRepositoryWorkingTreeChanges(`${REPO}${path.sep}`, vi.fn());
            expect(
                mocks.watchers.length,
                "a trailing separator spelled a second root, so the same directory is now watched twice and every consumer refreshes twice per write",
            ).toBe(armedForCanonical);
        } finally {
            canonical.dispose();
            alternate?.dispose();
        }
    });

    // A linked worktree's own Git directory keeps `refs` permanently empty: Git writes every
    // ref -- including the remote-tracking ref a push moves -- into the shared common
    // directory. Watching the worktree's own `refs` arms a directory nothing ever writes to,
    // so a push from a worktree publishes no `git-refs` event, no full refresh runs, and the
    // branch column's ahead count keeps counting commits that are already pushed (#147).
    it("watches the shared refs directory for a linked worktree, not the worktree's own", () => {
        const worktree = fixtureRoot("/wt");
        mocks.gitDirs[worktree] = path.join(fixtureRoot("/main"), ".git", "worktrees", "wt");
        mocks.commonDirs[worktree] = path.join(fixtureRoot("/main"), ".git");
        const subscription = subscribeToRepositoryWorkingTreeChanges(worktree, vi.fn());
        try {
            expect(
                mocks.watchedPaths,
                "the refs watcher is armed on the worktree's own Git directory, whose refs tree Git never writes to",
            ).toContain(path.join(fixtureRoot("/main"), ".git", "refs"));
        } finally {
            subscription.dispose();
        }
    });

    // `packed-refs` is shared state too, but unlike `refs` a linked worktree's own Git directory
    // has no copy of it: Git keeps the one file in the common directory. Deleting a packed ref --
    // `fetch --prune` dropping a gone upstream, `push --delete` dropping its tracking ref -- leaves
    // its only lasting change in that file, so a worktree whose watcher cannot see it keeps a
    // stale ahead count. The common directory also holds the main checkout's own `HEAD` and
    // `index`, which say nothing about this worktree and must not refresh it.
    it("publishes a git-state change when a linked worktree's shared packed-refs is rewritten", () => {
        const worktree = fixtureRoot("/wt");
        const commonDir = path.join(fixtureRoot("/main"), ".git");
        mocks.gitDirs[worktree] = path.join(commonDir, "worktrees", "wt");
        mocks.commonDirs[worktree] = commonDir;
        const listener = vi.fn();
        const subscription = subscribeToRepositoryWorkingTreeChanges(worktree, listener);
        try {
            const commonDirWatcher = fsWatchers().find((watcher) => watcher.target === commonDir);
            expect(
                commonDirWatcher,
                "nothing watches the common directory, the only place a linked worktree's packed-refs lives",
            ).toBeDefined();

            commonDirWatcher?.emit("change", "rename", "packed-refs");
            expect(
                listener,
                "a packed-refs rewrite published no git-state change, so no full refresh recomputes the ahead count",
            ).toHaveBeenCalledWith({ repoRoot: worktree, source: "git-state" });

            listener.mockClear();
            commonDirWatcher?.emit("change", "change", "HEAD");
            expect(
                listener,
                "the main checkout's HEAD moved and refreshed a worktree whose HEAD did not",
            ).not.toHaveBeenCalled();
        } finally {
            subscription.dispose();
        }
    });

    // Git lists linked worktrees as entries of `<common dir>/worktrees`. `git worktree remove`
    // run outside IntelliGit -- a terminal, VS Code's own Git -- deletes one entry and touches no
    // file the other watchers see, so the branch column kept showing the deleted worktree until
    // a manual refresh (#264).
    it("publishes a git-state change when a worktree entry is added or removed outside IntelliGit", () => {
        const worktreesDir = path.join("/repo/.git", "worktrees");
        const listener = vi.fn();
        const subscription = subscribeToRepositoryWorkingTreeChanges(REPO, listener);
        try {
            const worktreesWatcher = fsWatchers().find(
                (watcher) => watcher.target === worktreesDir,
            );
            expect(
                worktreesWatcher,
                "nothing watches the worktrees directory, so a removed worktree stays listed",
            ).toBeDefined();

            worktreesWatcher?.emit("change", "rename", "feature-wt");
            expect(
                listener,
                "a removed worktree entry published no git-state change, so the worktree list never reloads",
            ).toHaveBeenCalledWith({ repoRoot: REPO, source: "git-state" });

            listener.mockClear();
            worktreesWatcher?.emit("change", "change", "feature-wt");
            expect(
                listener,
                "a write inside another worktree's entry refreshed a list that did not change",
            ).not.toHaveBeenCalled();
        } finally {
            subscription.dispose();
        }
    });

    // Git creates `worktrees` with the first linked worktree and deletes it with the last, so a
    // repository opened with none has nothing to watch yet. Once one is added, removing it while
    // another remains must still refresh.
    // Node does not promise a filename on every platform. An unnamed event in the Git directory
    // may be the one that created `worktrees`, so it must re-arm the watch too.
    it("starts watching the worktrees directory after an unnamed Git-directory event", () => {
        const commonDir = "/repo/.git";
        const worktreesDir = path.join(commonDir, "worktrees");
        mocks.missingPaths.add(worktreesDir);
        const listener = vi.fn();
        const subscription = subscribeToRepositoryWorkingTreeChanges(REPO, listener);
        try {
            mocks.missingPaths.delete(worktreesDir);
            fsWatchers()
                .find((watcher) => watcher.target === commonDir)
                ?.emit("change", "rename", null);
            listener.mockClear();
            fsWatchers()
                .find((watcher) => watcher.target === worktreesDir)
                ?.emit("change", "rename", "feature-wt");
            expect(
                listener,
                "an unnamed event never re-armed the worktrees watch, so a later removal stays listed",
            ).toHaveBeenCalledWith({ repoRoot: REPO, source: "git-state" });
        } finally {
            subscription.dispose();
        }
    });

    // Every unnamed event replaces the worktrees watch, so a retired handle kept until dispose
    // would pile up for as long as the repository stays open.
    it("releases each replaced worktrees watcher instead of retaining it until dispose", () => {
        const commonDir = "/repo/.git";
        const worktreesDir = path.join(commonDir, "worktrees");
        const subscription = subscribeToRepositoryWorkingTreeChanges(REPO, vi.fn());
        const gitDirWatcher = fsWatchers().find((watcher) => watcher.target === commonDir);
        for (let event = 0; event < 3; event++) gitDirWatcher?.emit("change", "rename", null);
        const retired = fsWatchers()
            .filter((watcher) => watcher.target === worktreesDir)
            .slice(0, -1);
        subscription.dispose();

        expect(retired.length, "the unnamed events replaced no worktrees watcher").toBe(3);
        for (const [index, watcher] of retired.entries()) {
            expect(
                watcher.close,
                `replaced worktrees watcher ${index} was still retained and closed again on dispose`,
            ).toHaveBeenCalledTimes(1);
        }
    });

    it("keeps a linked worktree's worktrees watch armed after an unnamed event in its own Git directory", () => {
        const worktree = fixtureRoot("/wt");
        const commonDir = path.join(fixtureRoot("/main"), ".git");
        const gitDir = path.join(commonDir, "worktrees", "wt");
        mocks.gitDirs[worktree] = gitDir;
        mocks.commonDirs[worktree] = commonDir;
        mocks.missingPaths.add(path.join(gitDir, "worktrees"));
        const listener = vi.fn();
        const subscription = subscribeToRepositoryWorkingTreeChanges(worktree, listener);
        try {
            const worktreesDir = path.join(commonDir, "worktrees");
            const worktreesWatcher = fsWatchers().find(
                (watcher) => watcher.target === worktreesDir,
            );
            fsWatchers()
                .find((watcher) => watcher.target === gitDir)
                ?.emit("change", "rename", null);
            expect(
                worktreesWatcher?.close,
                "an event in the worktree's own Git directory closed the shared worktrees watch",
            ).not.toHaveBeenCalled();
        } finally {
            subscription.dispose();
        }
    });

    it("starts watching the worktrees directory once Git creates it", () => {
        const commonDir = "/repo/.git";
        const worktreesDir = path.join(commonDir, "worktrees");
        mocks.missingPaths.add(worktreesDir);
        const listener = vi.fn();
        const subscription = subscribeToRepositoryWorkingTreeChanges(REPO, listener);
        try {
            mocks.missingPaths.delete(worktreesDir);
            fsWatchers()
                .find((watcher) => watcher.target === commonDir)
                ?.emit("change", "rename", "worktrees");
            expect(
                listener,
                "creating the worktrees directory published no git-state change",
            ).toHaveBeenCalledWith({ repoRoot: REPO, source: "git-state" });

            listener.mockClear();
            fsWatchers()
                .find((watcher) => watcher.target === worktreesDir)
                ?.emit("change", "rename", "feature-wt");
            expect(
                listener,
                "the worktrees directory was never watched after Git created it, so a later removal stays listed",
            ).toHaveBeenCalledWith({ repoRoot: REPO, source: "git-state" });
        } finally {
            subscription.dispose();
        }
    });

    it("emits the root and repository-relative path from the workspace watcher", () => {
        const listener = vi.fn();
        const subscription = subscribeToRepositoryWorkingTreeChanges(REPO, listener);
        try {
            const watcher = mocks.watchers[0];
            if (!watcher) throw new Error("Expected a root watcher");

            const onDidChange = watcher.onDidChange.mock.calls[0]?.[0] as
                ((uri: { fsPath: string }) => void) | undefined;
            onDidChange?.({ fsPath: path.join(REPO, "src", "example.ts") });

            expect(listener).toHaveBeenCalledWith({
                repoRoot: REPO,
                path: "src/example.ts",
                source: "workspace-file",
            });
        } finally {
            subscription.dispose();
        }
    });

    // A repository nested inside this root keeps its own `.git` here, and IntelliGit writes lock
    // files into it on every changelist operation. Git never tracks a path with a `.git`
    // component, so those writes cannot change this root's status. Publishing them refreshed this
    // root about once a second, and each refresh discarded its lazily loaded line statistics
    // before the visible rows received them.
    it("ignores writes inside a nested repository's Git directory but keeps its working files", () => {
        const listener = vi.fn();
        const subscription = subscribeToRepositoryWorkingTreeChanges(REPO, listener);
        try {
            const onDidChange = mocks.watchers[0]?.onDidChange.mock.calls[0]?.[0] as
                ((uri: { fsPath: string }) => void) | undefined;
            if (!onDidChange) throw new Error("Expected a workspace change route");

            onDidChange({ fsPath: path.join(REPO, "nested", ".git", "intelligit", "repo.lock") });
            expect(
                listener,
                "a lock written inside a nested repository's .git refreshed this root, discarding its line statistics",
            ).not.toHaveBeenCalled();

            onDidChange({ fsPath: path.join(REPO, "nested", "file.txt") });
            expect(
                listener,
                "a working file in the nested directory stopped publishing, so the filter drops more than Git metadata",
            ).toHaveBeenCalledWith({
                repoRoot: REPO,
                path: "nested/file.txt",
                source: "workspace-file",
            });
        } finally {
            subscription.dispose();
        }
    });

    // One route publishes changes that are not on disk. The diff viewer needs them -- it renders
    // an open document's unsaved text -- while every consumer that reads the filesystem or Git
    // gets an answer that cannot have changed. Marking is what lets the two share one stream; the
    // pair below is asserted in both directions, because a marker set on everything separates
    // nothing.
    it("marks a buffer edit as unsaved and leaves a written file unmarked", () => {
        const listener = vi.fn();
        const subscription = subscribeToRepositoryWorkingTreeChanges(REPO, listener);
        const changed = path.join(REPO, "src", "example.ts");
        const onDidChangeTextDocument = mocks.documentChangeHandlers[0];
        const onDidSaveTextDocument = mocks.documentSaveHandlers[0];
        if (!onDidChangeTextDocument || !onDidSaveTextDocument)
            throw new Error("Expected both document routes to be registered");

        // `finally`, because the root watcher is module-global and reference-counted: a failure
        // that skipped the release would leave it armed, the next test would reuse it instead of
        // arming its own, and that test would fail for a reason belonging to this one.
        try {
            onDidChangeTextDocument({
                document: { uri: { fsPath: changed }, isDirty: true },
            });

            expect(
                listener,
                "an edit still only in the buffer published as an ordinary write, so a consumer reading git status cannot tell it apart from one",
            ).toHaveBeenCalledWith({
                repoRoot: REPO,
                path: "src/example.ts",
                source: "workspace-file",
                unsaved: true,
            });

            listener.mockClear();
            onDidSaveTextDocument({ uri: { fsPath: changed }, isDirty: false });

            expect(
                listener,
                "the write that lands on disk carried the unsaved marker, which would skip the refresh the save exists to trigger",
            ).toHaveBeenCalledWith({
                repoRoot: REPO,
                path: "src/example.ts",
                source: "workspace-file",
            });
        } finally {
            subscription.dispose();
        }
    });

    it("keeps the old root watcher alive across an active-root switch while a panel is open", () => {
        const activeRootA = subscribeToRepositoryWorkingTreeChanges(REPO_A, vi.fn());
        const panel = subscribeToRepositoryWorkingTreeChanges(REPO_A, vi.fn());
        let activeRootB: { dispose(): void } | undefined;
        try {
            const watcherA = mocks.watchers[0];
            if (!watcherA) throw new Error("Expected the first root watcher");

            activeRootA.dispose();
            expect(watcherA.dispose).not.toHaveBeenCalled();

            activeRootB = subscribeToRepositoryWorkingTreeChanges(REPO_B, vi.fn());
            const watcherB = mocks.watchers[1];
            if (!watcherB) throw new Error("Expected the replacement root watcher");
            panel.dispose();
            expect(watcherA.dispose).toHaveBeenCalledOnce();

            activeRootB.dispose();
            expect(watcherB.dispose).toHaveBeenCalledOnce();
        } finally {
            activeRootA.dispose();
            panel.dispose();
            activeRootB?.dispose();
        }
    });

    // The `try`/`catch` around each `fs.watch` call covers only the synchronous
    // construction. A watch that succeeds and fails later -- the git dir replaced by a
    // checkout, an inotify limit reached, EPERM on Windows -- emits `error` on the
    // returned handle, and an `error` event with no listener is rethrown by Node as an
    // uncaught exception. That does not degrade this one optional watcher: it takes down
    // the extension host, and every other extension in it, with it.
    it("survives a watch that fails after it was armed instead of killing the extension host", () => {
        const subscription = subscribeToRepositoryWorkingTreeChanges(REPO, vi.fn());
        try {
            const watchers = fsWatchers();

            expect(
                watchers.length,
                "no fs.watch handle was armed, so this test is not exercising the failure it claims to",
            ).toBeGreaterThan(0);

            for (const [index, watcher] of watchers.entries()) {
                expect(() => {
                    watcher.emit("error", new Error("ENOSPC: inotify watch limit reached"));
                }, `fs.watch handle ${index} rethrew its error; an unhandled 'error' event terminates the extension host`).not.toThrow();
                expect(
                    watcher.close,
                    `fs.watch handle ${index} stayed open after failing, so it can raise again`,
                ).toHaveBeenCalled();
            }
        } finally {
            subscription.dispose();
        }
    });
});

// Repository discovery reports the realpath, while VS Code names a document by the path it was
// opened through. Typing in that document must still refresh an open diff; a save also reaches
// the disk watcher, but unsaved typing has no other route.
describe.skipIf(LINKS_NEED_ADMIN)(
    "repository working-tree changes with a workspace folder opened through a link",
    () => {
        let folder: LinkedWorkspaceFolder;

        beforeEach(async () => {
            folder = await createLinkedWorkspaceFolder({ "src/example.ts": "saved\n" });
        });

        afterEach(() => folder.dispose());

        /** Subscribes to the real root, then reports one unsaved edit per document root. */
        function editDocumentsUnder(
            listener: ReturnType<typeof vi.fn>,
            ...documentRoots: string[]
        ): { dispose(): void } {
            const subscription = subscribeToRepositoryWorkingTreeChanges(folder.realRoot, listener);
            const onDidChangeTextDocument = mocks.documentChangeHandlers[0];
            if (!onDidChangeTextDocument) throw new Error("Expected the document route");
            for (const root of documentRoots) {
                onDidChangeTextDocument({
                    document: {
                        uri: { scheme: "file", fsPath: path.join(root, "src", "example.ts") },
                        isDirty: true,
                    },
                });
            }
            return subscription;
        }

        const linkedEdit = () => ({
            repoRoot: folder.realRoot,
            path: "src/example.ts",
            source: "workspace-file",
            unsaved: true,
        });

        it("publishes an unsaved edit to a document opened through the link", async () => {
            const listener = vi.fn();
            const subscription = editDocumentsUnder(listener, folder.linkRoot);
            try {
                await vi.waitFor(() =>
                    expect(
                        listener,
                        "an edit to the document opened through the link was dropped, so an open diff kept the old text",
                    ).toHaveBeenCalledWith(linkedEdit()),
                );
            } finally {
                subscription.dispose();
            }
        });

        it("never publishes an edit to a document in a different folder with a similar path", async () => {
            const listener = vi.fn();
            // The decoy goes first, so on any route that resolves both alike it settles first.
            const subscription = editDocumentsUnder(listener, folder.decoyRoot, folder.realRoot);
            try {
                await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(linkedEdit()));
                expect(
                    listener,
                    "an edit in <root>-copy was published as the repository's file",
                ).toHaveBeenCalledOnce();
            } finally {
                subscription.dispose();
            }
        });

        // Events carry a path, not text: a consumer re-reads the document when one arrives. What
        // decides which text it ends on is the order, so a later save of the same file must not
        // overtake an earlier edit made through the link.
        it("keeps an edit made through the link ahead of a later save of the same file", async () => {
            const listener = vi.fn();
            const subscription = editDocumentsUnder(listener, folder.linkRoot);
            try {
                const onDidSaveTextDocument = mocks.documentSaveHandlers[0];
                if (!onDidSaveTextDocument) throw new Error("Expected the save route");
                onDidSaveTextDocument({
                    uri: {
                        scheme: "file",
                        fsPath: path.join(folder.realRoot, "src", "example.ts"),
                    },
                    isDirty: false,
                });
                await vi.waitFor(() =>
                    expect(
                        listener,
                        "the edit made through the link was dropped, so only the save arrived",
                    ).toHaveBeenCalledTimes(2),
                );
                const { unsaved: _unsaved, ...saved } = linkedEdit();
                expect(
                    listener.mock.calls.map(([event]) => event),
                    "the save overtook the earlier edit, so consumers ended on the edit's state",
                ).toEqual([linkedEdit(), saved]);
            } finally {
                subscription.dispose();
            }
        });
    },
);
