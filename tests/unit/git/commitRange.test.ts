import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    PackedObjectIds,
    parseSymmetricDifference,
    readCommitGraphState,
    readCommitsByObjectId,
    readRangeLog,
    readSymmetricDifference,
    resolveCommitObjectId,
    writeCommitGraph,
} from "../../../src/git/commitRange";
import { GitExecutor } from "../../../src/git/executor";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

describe("parseSymmetricDifference", () => {
    it("splits fixed-width rev-list lines into packed sides and a boundary", () => {
        const output = Buffer.from(`<${A}\n>${B}\n<${C}\n-${B.replace(/b/g, "d")}\n`);
        const difference = parseSymmetricDifference(output, 40);
        expect(difference.left.slice(0, 10)).toEqual([A, C]);
        expect(difference.right.slice(0, 10)).toEqual([B]);
        expect(difference.boundary).toEqual(["d".repeat(40)]);
    });

    it.each([
        ["a truncated line", `<${A}\n<${A.slice(1)}\n`],
        ["an unknown marker", `*${A}\n`],
        ["a missing line feed", `<${A}x`],
        ["a non-hex object ID", `<${"g".repeat(40)}\n`],
    ])("rejects %s instead of reading an empty side", (_label, text) => {
        expect(() => parseSymmetricDifference(Buffer.from(text), 40)).toThrow(/rev-list output/);
    });

    it("slices packed object IDs with clamped bounds", () => {
        const ids = new PackedObjectIds(Buffer.from(`${A}${B}`, "hex"), 20);
        expect(ids.length).toBe(2);
        expect(ids.slice(-5, 1)).toEqual([A]);
        expect(ids.slice(1, 99)).toEqual([B]);
        expect(ids.slice(2, 3)).toEqual([]);
    });
});

describe("commit range reads with real Git", () => {
    let directory: string;
    let executor: GitExecutor;
    const tips: Record<string, string> = {};
    let tick = 0;

    async function commit(subject: string): Promise<string> {
        tick += 1;
        await writeFile(path.join(directory, "file.txt"), `${subject}\n`);
        await executor.run(["add", "--all"]);
        const date = `2026-01-01T00:${String(tick).padStart(2, "0")}:00Z`;
        await executor.run(["commit", "-m", subject], {
            env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
        });
        return (await executor.run(["rev-parse", "HEAD"])).trim();
    }

    beforeAll(async () => {
        directory = await mkdtemp(path.join(tmpdir(), "intelligit-commit-range-"));
        executor = new GitExecutor(directory);
        await executor.run(["init", "-b", "main"]);
        await executor.run(["config", "user.name", "Range Author"]);
        await executor.run(["config", "user.email", "range@example.test"]);
        tips.base = await commit("base");
        await executor.run(["branch", "feature"]);
        tips.main1 = await commit("main one");
        await executor.run(["checkout", "-q", "feature"]);
        tips.feature1 = await commit("feature one");
        tips.feature2 = await commit("feature two");
        tips.feature3 = await commit("feature three");
        await executor.run(["checkout", "-q", "main"]);
    });

    afterAll(async () => {
        await removeScratchDirectories(directory);
    });

    it("resolves full ref names and reports a missing ref as undefined", async () => {
        expect(await resolveCommitObjectId(executor, "refs/heads/feature")).toBe(tips.feature3);
        expect(await resolveCommitObjectId(executor, "HEAD")).toBe(tips.main1);
        expect(await resolveCommitObjectId(executor, "refs/heads/gone")).toBeUndefined();
        await expect(resolveCommitObjectId(executor, "--all")).rejects.toThrow(/full ref names/);
    });

    it("lists both sides and the boundary in one walk", async () => {
        const read = await readSymmetricDifference(executor, tips.feature3, tips.main1);
        expect(read.kind).toBe("listed");
        if (read.kind !== "listed") return;
        const { left, right, boundary } = read.difference;
        expect(left.slice(0, 10)).toEqual([tips.feature3, tips.feature2, tips.feature1]);
        expect(right.slice(0, 10)).toEqual([tips.main1]);
        expect(boundary).toEqual([tips.base]);
    });

    it("reports a listing over the limit instead of truncating a side", async () => {
        const read = await readSymmetricDifference(executor, tips.feature3, tips.main1, {
            limit: 2,
        });
        expect(read).toEqual({ kind: "overLimit" });
    });

    it("stops the listing when aborted", async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(
            readSymmetricDifference(executor, tips.feature3, tips.main1, {
                signal: controller.signal,
            }),
        ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("pages a range with --skip and searches it literally", async () => {
        const page = await readRangeLog(executor, tips.feature3, tips.main1, {
            maxCount: 2,
            skip: 1,
        });
        expect(page.map((commit) => commit.message)).toEqual(["feature two", "feature one"]);
        const found = await readRangeLog(executor, tips.feature3, tips.main1, {
            maxCount: 10,
            skip: 0,
            filterText: "THREE",
        });
        expect(found.map((commit) => commit.hash)).toEqual([tips.feature3]);
        // As a regular expression this would match every feature commit; as literal text, none.
        const literal = await readRangeLog(executor, tips.feature3, tips.main1, {
            maxCount: 10,
            skip: 0,
            filterText: "feature.*",
        });
        expect(literal).toEqual([]);
        const swapped = await readRangeLog(executor, tips.main1, tips.feature3, {
            maxCount: 10,
            skip: 0,
        });
        expect(swapped.map((commit) => commit.hash)).toEqual([tips.main1]);
    });

    it("reads a range while a file is named like one of its object IDs", async () => {
        const named = path.join(directory, tips.feature3);
        await writeFile(named, "same name as a commit\n");
        try {
            const page = await readRangeLog(executor, tips.feature3, tips.main1, {
                maxCount: 10,
                skip: 0,
            });
            expect(page.map((commit) => commit.message)).toEqual([
                "feature three",
                "feature two",
                "feature one",
            ]);
        } finally {
            await rm(named);
        }
    });

    it("reads commits by object ID in the listed order", async () => {
        const commits = await readCommitsByObjectId(executor, [tips.feature1, tips.feature3]);
        expect(commits.map((commit) => commit.hash)).toEqual([tips.feature1, tips.feature3]);
        expect(commits[0].parentHashes).toEqual([tips.base]);
        expect(await readCommitsByObjectId(executor, [])).toEqual([]);
        await expect(readCommitsByObjectId(executor, ["HEAD"])).rejects.toThrow(/object ID/);
    });

    it("reports the commit-graph as absent, present once written, and disabled by config", async () => {
        expect(await readCommitGraphState(executor)).toBe("absent");
        await writeCommitGraph(executor);
        expect(await readCommitGraphState(executor)).toBe("present");
        await executor.run(["config", "core.commitGraph", "false"]);
        expect(await readCommitGraphState(executor)).toBe("disabled");
        await executor.run(["config", "--unset", "core.commitGraph"]);
    });
});
