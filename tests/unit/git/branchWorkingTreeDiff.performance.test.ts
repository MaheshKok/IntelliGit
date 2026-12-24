// Bounds the branch ↔ working-tree list on a wide repository: the list itself, a working-tree-only
// refresh that reuses branch ↔ index, one visible-row line-count batch, and no index write even
// when thousands of files changed only their timestamps.

import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    combineWithWorkingTree,
    readRevisionIndexDiff,
    readAllWorkingTreeDiffStats,
    readIndexSideDiffStats,
    readWorkingTreeChangedPaths,
} from "../../../src/git/branchWorkingTreeDiff";
import { GitExecutor } from "../../../src/git/executor";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";
import { timingBudgetsApply } from "../../helpers/timingBudgets";

const execFileAsync = promisify(execFile);
const FILES = 20_000;
const BRANCH_CHANGES = 2_000;
const TOUCHED = 5_000;
let root: string;
let oid: string;

async function git(args: string[]): Promise<string> {
    return (await execFileAsync("git", args, { cwd: root, maxBuffer: 256 * 1024 * 1024 })).stdout;
}

const file = (index: number) => `d${index % 40}/s${index % 7}/f${index}.txt`;
const content = (index: number, tag = "") =>
    `${Array.from({ length: 12 }, (_, line) => `file ${index} line ${line}`).join("\n")}\n${tag}`;

async function writeAll(indexes: number[], tag = ""): Promise<void> {
    for (let start = 0; start < indexes.length; start += 500)
        await Promise.all(
            indexes.slice(start, start + 500).map(async (index) => {
                const target = path.join(root, file(index));
                await mkdir(path.dirname(target), { recursive: true });
                await writeFile(target, content(index, tag));
            }),
        );
}

/** One fast-import commit; a single pack instead of tens of thousands of loose objects. */
function commitStream(
    branch: string,
    message: string,
    indexes: number[],
    tag: string,
    from?: string,
): string {
    const files = indexes
        .map((index) => {
            const body = Buffer.from(content(index, tag));
            return `M 100644 inline ${file(index)}\ndata ${body.byteLength}\n${body.toString()}\n`;
        })
        .join("");
    return (
        `commit refs/heads/${branch}\ncommitter Test User <test@example.invalid> 1700000000 +0000\n` +
        `data ${Buffer.byteLength(message)}\n${message}\n${from ? `from ${from}\n` : ""}${files}\n`
    );
}

async function median(run: () => Promise<unknown>, times = 3): Promise<number> {
    const samples: number[] = [];
    for (let index = 0; index < times; index++) {
        const started = performance.now();
        await run();
        samples.push(performance.now() - started);
    }
    return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
}

beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "intelligit-worktree-diff-wide-"));
    await git(["init", "-q", "-b", "main"]);
    await git(["config", "user.name", "Test User"]);
    await git(["config", "user.email", "test@example.invalid"]);
    const all = Array.from({ length: FILES }, (_, index) => index);
    const changed = all.filter((index) => index % (FILES / BRANCH_CHANGES) === 0);
    execFileSync("git", ["fast-import", "--quiet"], {
        cwd: root,
        input:
            commitStream("main", "wide base", all, "") +
            commitStream("wide", "branch changes", changed, "on branch\n", "refs/heads/main"),
        maxBuffer: 64 * 1024 * 1024,
    });
    // Parallel checkout: writing twenty thousand files one by one dominates the fixture otherwise.
    await git(["-c", "checkout.workers=8", "checkout", "-q", "-f", "main"]);
    oid = (await git(["rev-parse", "wide"])).trim();
    // A few real edits, and thousands of files whose timestamps alone moved.
    await writeAll([1, 2, 3, 4, 5, 6, 7, 8], "local edit\n");
    const future = new Date(Date.now() + 120_000);
    await Promise.all(
        all
            .filter((index) => index % 4 === 1)
            .slice(0, TOUCHED)
            .map((index) => utimes(path.join(root, file(index)), future, future)),
    );
}, 180_000);

afterAll(async () => {
    await removeScratchDirectories(root);
});

describe("branch ↔ working-tree list on a wide repository", () => {
    it("lists, refreshes and counts within budget without writing the index", async () => {
        const executor = new GitExecutor(root);
        const index = path.join(root, ".git", "index");
        const fingerprint = async () => {
            const info = await stat(index, { bigint: true });
            return `${info.ino}:${info.mtimeNs}:${(await readFile(index)).toString("base64")}`;
        };
        const before = await fingerprint();
        let entries = 0;
        const list = await median(async () => {
            const [revisionIndex, changed] = await Promise.all([
                readRevisionIndexDiff(executor, oid),
                readWorkingTreeChangedPaths(executor),
            ]);
            entries = (await combineWithWorkingTree(executor, root, revisionIndex, changed)).entries
                .length;
        });
        const revisionIndex = await readRevisionIndexDiff(executor, oid);
        const workingTreeOnly = await median(async () => {
            const changed = await readWorkingTreeChangedPaths(executor);
            await combineWithWorkingTree(executor, root, revisionIndex, changed);
        });
        const result = await combineWithWorkingTree(
            executor,
            root,
            revisionIndex,
            await readWorkingTreeChangedPaths(executor),
        );
        const unchanged = result.entries.filter(
            (entry) => !result.workingTreePaths.has(entry.path),
        );
        const batch = await median(() =>
            readIndexSideDiffStats(executor, oid, unchanged.slice(0, 32)),
        );
        const allCounts = await median(() => readAllWorkingTreeDiffStats(executor, oid));
        console.info(
            `[branch working-tree diff] ${FILES} files, ${entries} listed: list ${list.toFixed(0)} ms, ` +
                `working-tree refresh ${workingTreeOnly.toFixed(0)} ms, 32-row counts ${batch.toFixed(0)} ms, ` +
                `all counts ${allCounts.toFixed(0)} ms`,
        );
        expect(entries).toBe(BRANCH_CHANGES + 8);
        expect(await fingerprint()).toBe(before);
        if (timingBudgetsApply) {
            // Measured on an M-series Mac: see the console line above; the budgets keep 4x headroom.
            expect(list, "first list").toBeLessThan(2_000);
            expect(workingTreeOnly, "working-tree refresh").toBeLessThan(2_000);
            expect(batch, "one visible-row batch").toBeLessThan(500);
            expect(allCounts, "one full count").toBeLessThan(2_000);
        }
    }, 120_000);
});
