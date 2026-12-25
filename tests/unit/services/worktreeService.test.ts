import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixturePath } from "../../helpers/fixturePaths";
import type { GitExecutor } from "../../../src/git/executor";
import { WorktreeService } from "../../../src/services/worktreeService";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const showWarningMessage = vi.hoisted(() => vi.fn());
const includeFiles = vi.hoisted(() => ({ value: [] as string[] }));
const tempRoots: string[] = [];

vi.mock("vscode", () => {
    /** EventEmitter mock used by WorktreeService cache-change assertions. */
    class EventEmitter<T> {
        private listeners: Array<(event: T) => void> = [];
        readonly event = (listener: (event: T) => void) => {
            this.listeners.push(listener);
            return { dispose: vi.fn() };
        };
        /** Emits service change events synchronously for cache refresh assertions. */
        fire(event: T): void {
            for (const listener of this.listeners) listener(event);
        }
        /** Clears listeners between tests to match VS Code emitter disposal. */
        dispose(): void {
            this.listeners = [];
        }
    }
    return {
        EventEmitter,
        window: {
            showWarningMessage,
        },
        l10n: { t: (message: string) => message },
        workspace: {
            getConfiguration: () => ({
                get: <T>(_key: string, defaultValue: T) =>
                    (includeFiles.value.length > 0 ? includeFiles.value : defaultValue) as T,
            }),
        },
    };
});

/** Builds a one-worktree porcelain fixture for service cache tests. */
function porcelain(branch: string): string {
    return [
        "worktree /repo",
        "HEAD 1111111111111111111111111111111111111111",
        `branch refs/heads/${branch}`,
        "",
    ].join("\0");
}

/** Builds multi-worktree porcelain fixtures while keeping generated HEADs deterministic. */
function porcelainRecords(records: Array<{ path: string; branch: string }>): string {
    return records
        .flatMap((record, index) => [
            `worktree ${record.path}`,
            `HEAD ${String(index + 1)
                .repeat(40)
                .slice(0, 40)}`,
            `branch refs/heads/${record.branch}`,
            "",
        ])
        .join("\0");
}

/** Creates an executor mock that consumes queued Git stdout values in call order. */
function createExecutor(outputs: string[]): GitExecutor {
    return {
        run: vi.fn(async () => outputs.shift() ?? porcelain("fallback")),
    } as unknown as GitExecutor;
}

/** Creates scoped executors so dirty-check tests can assert the worktree root used. */
function createScopedExecutor(statusOutput: string): {
    factory: (repoRoot: string) => GitExecutor;
    runs: Array<{ repoRoot: string; run: ReturnType<typeof vi.fn> }>;
} {
    const runs: Array<{ repoRoot: string; run: ReturnType<typeof vi.fn> }> = [];
    return {
        runs,
        factory: (repoRoot: string) => {
            const run = vi.fn(async () => statusOutput);
            runs.push({ repoRoot, run });
            return { run } as unknown as GitExecutor;
        },
    };
}

describe("WorktreeService", () => {
    afterEach(async () => {
        // `mockResolvedValueOnce` queues survive the test that set them. A row whose prompt
        // never fires would hand its unconsumed answer to the next row, so a single defect
        // reds two tests and the second red accuses the wrong code.
        showWarningMessage.mockReset();
        includeFiles.value = [];
        await Promise.all(tempRoots.splice(0).map((root) => removeScratchDirectories(root)));
    });

    it("caches worktree lists until refresh repulls and emits", async () => {
        const executor = createExecutor([porcelain("main"), porcelain("feature/x")]);
        const service = new WorktreeService(executor, () => fixturePath("/repo"));
        const listener = vi.fn();
        service.onDidChangeWorktrees(listener);

        await expect(service.listWorktrees()).resolves.toMatchObject([{ branch: "main" }]);
        await expect(service.listWorktrees()).resolves.toMatchObject([{ branch: "main" }]);
        expect(executor.run).toHaveBeenCalledTimes(1);

        await expect(service.refresh()).resolves.toMatchObject([{ branch: "feature/x" }]);
        expect(executor.run).toHaveBeenCalledTimes(2);
        expect(listener).toHaveBeenCalledWith([expect.objectContaining({ branch: "feature/x" })]);
    });

    it.each(["listWorktrees", "refresh"] as const)(
        "%s forgets a list that arrives after another repository was selected (#542)",
        async (read) => {
            let root = "/old";
            let answer = (_list: string): void => undefined;
            const run = vi
                .fn(async () => porcelain("new"))
                .mockReturnValueOnce(new Promise<string>((resolve) => (answer = resolve)));
            const service = new WorktreeService({ run } as unknown as GitExecutor, () => root);
            const emitted = vi.fn();
            service.onDidChangeWorktrees(emitted);
            const late = service[read]();
            root = "/new";
            answer(porcelain("old"));

            expect((await late)[0].branch).toBe("old");
            expect(emitted).not.toHaveBeenCalled();
            expect((await service.listWorktrees())[0].branch).toBe("new");
        },
    );

    describe("when two lists are read at once (#542)", () => {
        /** Two reads of one repository. Selecting another one and coming back looks the same. */
        const start = () => {
            const answers: PromiseWithResolvers<string>[] = [];
            const run = vi.fn(() => {
                const answer = Promise.withResolvers<string>();
                answers.push(answer);
                return answer.promise;
            });
            const service = new WorktreeService({ run } as unknown as GitExecutor, () => "/repo");
            const emitted: (string | null)[] = [];
            service.onDidChangeWorktrees((worktrees) => emitted.push(worktrees[0].branch));
            const older = service.refresh();
            const newer = service.refresh();
            return { service, answers, older, newer, emitted, run };
        };

        it("keeps the newer list when the older one arrives last", async () => {
            const { service, answers, older, newer, emitted, run } = start();
            answers[1].resolve(porcelain("newer"));
            await newer;
            answers[0].resolve(porcelain("older"));
            await older;

            expect((await service.listWorktrees())[0].branch).toBe("newer");
            expect(emitted).toEqual(["newer"]);
            expect(run, "control: the list was read again").toHaveBeenCalledTimes(2);
        });

        it("shows the older list until the newer one arrives", async () => {
            const { service, answers, older, newer, emitted } = start();
            answers[0].resolve(porcelain("older"));
            await older;
            expect(emitted, "the older list was dropped").toEqual(["older"]);
            expect((await service.listWorktrees())[0].branch).toBe("older");
            answers[1].resolve(porcelain("newer"));
            await newer;

            expect((await service.listWorktrees())[0].branch).toBe("newer");
            expect(emitted).toEqual(["older", "newer"]);
        });

        it("keeps the older list when the newer read fails", async () => {
            const { service, answers, older, newer, emitted, run } = start();
            answers[1].reject(new Error("cannot read"));
            await expect(newer).rejects.toThrow("cannot read");
            answers[0].resolve(porcelain("older"));
            await older;

            expect(emitted, "the older list was dropped").toEqual(["older"]);
            expect((await service.listWorktrees())[0].branch).toBe("older");
            expect(run).toHaveBeenCalledTimes(2);
        });
    });

    it("decorates matching local branches without mutating the source list", async () => {
        const executor = createExecutor([
            porcelainRecords([
                { path: fixturePath("/repo"), branch: "main" },
                { path: fixturePath("/repo-feature"), branch: "feature/x" },
            ]),
        ]);
        const service = new WorktreeService(executor, () => fixturePath("/repo"));
        const branches = [
            {
                name: "main",
                hash: "a1",
                isRemote: false,
                isCurrent: true,
                ahead: 0,
                behind: 0,
            },
            {
                name: "feature/x",
                hash: "b2",
                isRemote: false,
                isCurrent: false,
                ahead: 0,
                behind: 0,
            },
            {
                name: "origin/feature/x",
                hash: "b2",
                isRemote: true,
                isCurrent: false,
                ahead: 0,
                behind: 0,
            },
            {
                name: "unused",
                hash: "c3",
                isRemote: false,
                isCurrent: false,
                ahead: 0,
                behind: 0,
            },
        ];

        await service.refresh();
        const decorated = service.decorateBranches(branches);

        expect(decorated).not.toBe(branches);
        expect(decorated[0]).toMatchObject({
            isCheckedOutInWorktree: true,
            isCurrentWorktree: true,
            worktreePath: fixturePath("/repo"),
        });
        expect(decorated[1]).toMatchObject({
            isCheckedOutInWorktree: true,
            isCurrentWorktree: false,
            worktreePath: fixturePath("/repo-feature"),
        });
        expect(decorated[2]).toMatchObject({
            isCheckedOutInWorktree: false,
            isCurrentWorktree: false,
        });
        expect(decorated[3]).toMatchObject({
            isCheckedOutInWorktree: false,
            isCurrentWorktree: false,
        });
        expect(branches[0]).not.toHaveProperty("isCheckedOutInWorktree");
        expect(branches[1]).not.toHaveProperty("worktreePath");
    });

    it("creates a remote-branch worktree and sets upstream explicitly", async () => {
        const executor = createExecutor([porcelain("main"), porcelain("feature/x")]);
        const service = new WorktreeService(executor, () => fixturePath("/repo"));

        await service.createWorktree({
            path: fixturePath("/worktrees/feature-x"),
            branch: {
                name: "origin/feature/x",
                hash: "b2",
                isRemote: true,
                isCurrent: false,
                ahead: 0,
                behind: 0,
            },
        });

        expect(executor.run).toHaveBeenNthCalledWith(1, ["worktree", "list", "--porcelain", "-z"]);
        expect(executor.run).toHaveBeenNthCalledWith(2, [
            "worktree",
            "add",
            "-b",
            "feature/x",
            fixturePath("/worktrees/feature-x"),
            "refs/remotes/origin/feature/x",
        ]);
        expect(executor.run).toHaveBeenNthCalledWith(3, [
            "branch",
            "--set-upstream-to=refs/remotes/origin/feature/x",
            "feature/x",
        ]);
        expect(executor.run).toHaveBeenNthCalledWith(4, ["worktree", "list", "--porcelain", "-z"]);
    });

    it("copies configured include files into a new worktree and skips missing entries", async () => {
        const root = await mkdtemp(path.join(tmpdir(), "intelligit-include-"));
        tempRoots.push(root);
        const sourceRoot = path.join(root, "source");
        const worktreeRoot = path.join(root, "feature");
        await mkdir(path.join(sourceRoot, ".vscode"), { recursive: true });
        await writeFile(path.join(sourceRoot, ".env"), "TOKEN=1\n", "utf8");
        await writeFile(path.join(sourceRoot, ".vscode", "settings.json"), '{"x":true}\n', "utf8");
        includeFiles.value = [".env", ".vscode/settings.json", "missing.local"];
        const executor = createExecutor([porcelain("main"), porcelain("feature/x")]);
        const service = new WorktreeService(executor, () => sourceRoot);

        await service.createWorktree({
            path: worktreeRoot,
            branch: {
                name: "feature/x",
                hash: "b2",
                isRemote: false,
                isCurrent: false,
                ahead: 0,
                behind: 0,
            },
        });

        await expect(readFile(path.join(worktreeRoot, ".env"), "utf8")).resolves.toBe("TOKEN=1\n");
        await expect(
            readFile(path.join(worktreeRoot, ".vscode", "settings.json"), "utf8"),
        ).resolves.toBe('{"x":true}\n');
    });

    it("rejects unsafe include-file paths before adding a worktree", async () => {
        const executor = createExecutor([porcelain("main")]);
        includeFiles.value = ["../secret.env"];
        const service = new WorktreeService(executor, () => fixturePath("/repo"));

        await expect(
            service.createWorktree({
                path: fixturePath("/worktrees/feature"),
                branch: {
                    name: "feature/x",
                    hash: "b2",
                    isRemote: false,
                    isCurrent: false,
                    ahead: 0,
                    behind: 0,
                },
            }),
        ).rejects.toThrow("include file path");
        expect(executor.run).not.toHaveBeenCalledWith([
            "worktree",
            "add",
            fixturePath("/worktrees/feature"),
            "feature/x",
        ]);
    });

    it("rejects removing main, detached main, or current worktrees", async () => {
        const executor = createExecutor([
            porcelainRecords([
                { path: fixturePath("/repo"), branch: "main" },
                { path: fixturePath("/worktrees/feature"), branch: "feature/x" },
            ]),
            [
                "worktree /repo",
                "HEAD 1111111111111111111111111111111111111111",
                "detached",
                "",
            ].join("\0"),
            porcelainRecords([
                { path: fixturePath("/repo"), branch: "main" },
                { path: fixturePath("/worktrees/current"), branch: "feature/current" },
            ]),
        ]);
        const service = new WorktreeService(executor, () => fixturePath("/repo"));

        await expect(service.removeWorktree(fixturePath("/repo"))).rejects.toThrow("main worktree");
        await service.refresh();
        await expect(service.removeWorktree(fixturePath("/repo"))).rejects.toThrow("main worktree");
        const currentLinked = new WorktreeService(executor, () =>
            fixturePath("/worktrees/current"),
        );
        await expect(
            currentLinked.removeWorktree(fixturePath("/worktrees/current")),
        ).rejects.toThrow("current worktree");
        await expect(service.removeWorktree(fixturePath("/missing"))).rejects.toThrow(
            "Worktree not found",
        );
    });

    it("removes a clean worktree without force and leaves branches untouched", async () => {
        const executor = createExecutor([
            porcelainRecords([
                { path: fixturePath("/repo"), branch: "main" },
                { path: fixturePath("/worktrees/feature"), branch: "feature/x" },
            ]),
            "",
            porcelain("main"),
        ]);
        const scoped = createScopedExecutor("");
        const service = new WorktreeService(executor, () => fixturePath("/repo"), scoped.factory);

        showWarningMessage.mockResolvedValueOnce("Delete Worktree");
        await service.removeWorktree(fixturePath("/worktrees/feature"));

        expect(scoped.runs).toHaveLength(1);
        expect(scoped.runs[0]).toMatchObject({ repoRoot: fixturePath("/worktrees/feature") });
        expect(scoped.runs[0]?.run).toHaveBeenCalledWith(["status", "--porcelain"]);
        expect(executor.run).toHaveBeenCalledWith([
            "worktree",
            "remove",
            fixturePath("/worktrees/feature"),
        ]);
        expect(executor.run).not.toHaveBeenCalledWith(expect.arrayContaining(["branch"]));
    });

    // Deleting a worktree throws away a checkout, and until now a clean one went without a
    // word (#150). The dirty path already confirmed, so this covers the case that did not:
    // declining must leave the worktree on disk.
    it("asks before removing a clean worktree and leaves it alone when the answer is no", async () => {
        const executor = createExecutor([
            porcelainRecords([
                { path: fixturePath("/repo"), branch: "main" },
                { path: fixturePath("/worktrees/feature"), branch: "feature/x" },
            ]),
            "",
            porcelain("main"),
        ]);
        const scoped = createScopedExecutor("");
        const service = new WorktreeService(executor, () => fixturePath("/repo"), scoped.factory);

        showWarningMessage.mockResolvedValueOnce(undefined);
        const result = await service.removeWorktree(fixturePath("/worktrees/feature"));

        expect(
            showWarningMessage,
            "a clean worktree was deleted without asking",
        ).toHaveBeenCalled();
        expect(result, "declining the prompt still removed the worktree").toBeUndefined();
        expect(executor.run).not.toHaveBeenCalledWith([
            "worktree",
            "remove",
            fixturePath("/worktrees/feature"),
        ]);
    });

    it("requires explicit confirmation before force-removing a dirty worktree", async () => {
        const executor = createExecutor([
            porcelainRecords([
                { path: fixturePath("/repo"), branch: "main" },
                { path: fixturePath("/worktrees/dirty"), branch: "dirty" },
            ]),
            "",
            porcelain("main"),
        ]);
        const scoped = createScopedExecutor(" M file.txt\n");
        const service = new WorktreeService(executor, () => fixturePath("/repo"), scoped.factory);

        showWarningMessage.mockResolvedValueOnce(undefined);
        await expect(
            service.removeWorktree(fixturePath("/worktrees/dirty")),
        ).resolves.toBeUndefined();
        expect(executor.run).not.toHaveBeenCalledWith([
            "worktree",
            "remove",
            "--force",
            fixturePath("/worktrees/dirty"),
        ]);

        showWarningMessage.mockResolvedValueOnce("Delete Worktree");
        await service.removeWorktree(fixturePath("/worktrees/dirty"));
        expect(executor.run).toHaveBeenCalledWith([
            "worktree",
            "remove",
            "--force",
            fixturePath("/worktrees/dirty"),
        ]);
    });

    it("runs advanced worktree operations and refreshes after each one", async () => {
        const executor = createExecutor([
            porcelain("main"),
            porcelain("main"),
            porcelain("main"),
            porcelain("main"),
            porcelain("main"),
        ]);
        const service = new WorktreeService(executor, () => fixturePath("/repo"));

        await service.lockWorktree(fixturePath("/worktrees/feature"), "hold");
        await service.unlockWorktree(fixturePath("/worktrees/feature"));
        await service.pruneWorktrees();
        await service.repairWorktrees();

        expect(executor.run).toHaveBeenCalledWith([
            "worktree",
            "lock",
            "--reason",
            "hold",
            fixturePath("/worktrees/feature"),
        ]);
        expect(executor.run).toHaveBeenCalledWith([
            "worktree",
            "unlock",
            fixturePath("/worktrees/feature"),
        ]);
        expect(executor.run).toHaveBeenCalledWith(["worktree", "prune"]);
        expect(executor.run).toHaveBeenCalledWith(["worktree", "repair"]);
    });

    it("validates move destinations before running git worktree move", async () => {
        const root = await mkdtemp(path.join(tmpdir(), "intelligit-move-"));
        tempRoots.push(root);
        const repo = path.join(root, "repo");
        await mkdir(repo);
        const executor = createExecutor([
            porcelainRecords([
                { path: repo, branch: "main" },
                { path: path.join(root, "feature"), branch: "feature/x" },
            ]),
        ]);
        const service = new WorktreeService(executor, () => repo);

        await expect(
            service.moveWorktree(path.join(root, "feature"), path.join(repo, "nested")),
        ).rejects.toThrow("inside the current repository");
        expect(executor.run).not.toHaveBeenCalledWith([
            "worktree",
            "move",
            path.join(root, "feature"),
            path.join(repo, "nested"),
        ]);
    });
});
