// Performance gate for "Compare with Current" on a synthetic history: two branches of 30,000 own
// commits each over a 2,000-commit base, no commit-graph file. Git walks both sides' history before
// the first commit of `left ^right`, so a `--skip` page costs the whole walk again; the session's
// pages after the first, and the swapped direction, are read by object ID from one listing.

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
    window: {},
    l10n: { t: (message: string) => message },
}));

import { GitExecutor } from "../../../src/git/executor";
import { GitOps } from "../../../src/git/operations";
import { CommitCompareSession } from "../../../src/views/commitCompareSession";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";
import { timingBudgetsApply } from "../../helpers/timingBudgets";

const BASE = 2_000;
const SIDE = 30_000;
const PAGE = 500;
/** A page read by object ID took 17–20 ms on the 12-core development machine; CI gets headroom. */
const LISTED_PAGE_BUDGET_MS = 250;

/** A fast-import stream: one file on the first commit, then empty commits on three branches. */
function historyStream(): Buffer {
    const lines: string[] = [];
    let mark = 0;
    let time = 1_700_000_000;
    const commit = (ref: string, parent: number | undefined, message: string): number => {
        mark += 1;
        time += 60;
        lines.push(
            `commit ${ref}`,
            `mark :${mark}`,
            `committer Perf <perf@example.test> ${time} +0000`,
            `data ${Buffer.byteLength(message)}`,
            message,
        );
        if (parent === undefined) lines.push("M 644 inline file.txt", "data 5", "base");
        else lines.push(`from :${parent}`);
        lines.push("");
        return mark;
    };
    let base = commit("refs/heads/base", undefined, "base 0");
    for (let index = 1; index < BASE; index += 1)
        base = commit("refs/heads/base", base, `base ${index}`);
    let left = base;
    let right = base;
    // Interleaved dates, so a date-ordered walk has to merge both sides as it goes.
    for (let index = 0; index < SIDE; index += 1) {
        left = commit("refs/heads/left", left, `left ${index}`);
        right = commit("refs/heads/right", right, `right ${index}`);
    }
    return Buffer.from(`${lines.join("\n")}\n`);
}

describe("Compare with Current performance", () => {
    let directory: string;
    let gitOps: GitOps;

    beforeAll(async () => {
        directory = await mkdtemp(path.join(tmpdir(), "intelligit-compare-perf-"));
        const executor = new GitExecutor(directory);
        await executor.run(["init", "-q", "-b", "right"]);
        await executor.runBinary(["fast-import", "--quiet"], { input: historyStream() });
        gitOps = new GitOps(executor);
    }, 120_000);

    afterAll(async () => {
        await removeScratchDirectories(directory);
    });

    async function timed<T>(read: () => Promise<T>): Promise<{ value: T; ms: number }> {
        const started = performance.now();
        const value = await read();
        return { value, ms: performance.now() - started };
    }

    it("pages and swaps by object ID instead of repeating the walk", async () => {
        const session = new CommitCompareSession({
            git: () => gitOps,
            currentLabel: () => "right",
            onViewChanged: () => undefined,
        });
        session.start({ name: "left", isRemote: false });

        const first = await timed(() => session.page(0, PAGE, ""));
        expect(first.value.commits).toHaveLength(PAGE);
        expect(first.value.commits[0].message).toBe(`left ${SIDE - 1}`);

        const second = await timed(() => session.page(PAGE, PAGE, ""));
        expect(second.value.commits[0].message).toBe(`left ${SIDE - 1 - PAGE}`);
        expect(session.view()?.count).toEqual({ kind: "counted", selected: SIDE, current: SIDE });

        const third = await timed(() => session.page(2 * PAGE, PAGE, ""));
        expect(third.value.commits[0].message).toBe(`left ${SIDE - 1 - 2 * PAGE}`);

        session.swap();
        const swapped = await timed(() => session.page(0, PAGE, ""));
        expect(swapped.value.commits[0].message).toBe(`right ${SIDE - 1}`);

        const [left, right] = await Promise.all([
            gitOps.resolveCommitObjectId("refs/heads/left"),
            gitOps.resolveCommitObjectId("HEAD"),
        ]);
        const skipPage = await timed(() =>
            gitOps.getRangeLog(left!, right!, { maxCount: PAGE, skip: 2 * PAGE }),
        );
        expect(skipPage.value[0].message).toBe(third.value.commits[0].message);

        // Printed for the record; the gate is the budget below.
        console.info(
            `[compare perf] ${SIDE}/${SIDE} own commits, no commit-graph: first page ` +
                `${first.ms.toFixed(0)} ms, second page (waits for the listing) ` +
                `${second.ms.toFixed(0)} ms, third page ${third.ms.toFixed(0)} ms, swapped first page ` +
                `${swapped.ms.toFixed(0)} ms; the same third page with --skip ${skipPage.ms.toFixed(0)} ms`,
        );
        if (!timingBudgetsApply) return;
        expect(third.ms).toBeLessThan(LISTED_PAGE_BUDGET_MS);
        expect(swapped.ms).toBeLessThan(LISTED_PAGE_BUDGET_MS);
        expect(third.ms * 3).toBeLessThan(skipPage.ms);
    }, 120_000);
});
