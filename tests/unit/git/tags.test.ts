import { describe, expect, it, vi } from "vitest";
import {
    MAX_TAG_LIST_BYTES,
    parseTagRefs,
    readTagRef,
    readTagRefs,
    tagNameOfRef,
    tagRef,
} from "../../../src/git/tags";

const FORMAT = "%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)";
const COMMIT = "1".repeat(40);
const TAG_OBJECT = "2".repeat(40);

function row(...fields: string[]): string {
    return fields.join("\0");
}

function executorAnswering(stdout: string) {
    return {
        runBinary: vi.fn(async () => ({
            stdout: Buffer.from(stdout),
            stderr: Buffer.alloc(0),
            truncated: false,
        })),
    };
}

describe("parseTagRefs", () => {
    it("peels an annotated tag to its commit and keeps a lightweight tag's own commit", () => {
        const output = [
            row("refs/tags/v2.0", TAG_OBJECT, "tag", COMMIT),
            row("refs/tags/release/v1.0", COMMIT, "commit", ""),
        ].join("\n");
        expect(parseTagRefs(`${output}\n`)).toEqual([
            { name: "v2.0", objectHash: TAG_OBJECT, hash: COMMIT, annotated: true },
            { name: "release/v1.0", objectHash: COMMIT, hash: COMMIT, annotated: false },
        ]);
    });

    it("leaves out a tag whose name IntelliGit would refuse to pass to Git", () => {
        const output = [
            row("refs/tags/-x", COMMIT, "commit", ""),
            row("refs/tags/ok", COMMIT, "commit", ""),
        ].join("\n");
        expect(parseTagRefs(output).map((tag) => tag.name)).toEqual(["ok"]);
    });

    it("refuses a row that is not a tag ref instead of guessing", () => {
        expect(() => parseTagRefs(row("refs/heads/main", COMMIT, "commit", ""))).toThrow(
            "Unexpected git for-each-ref output for tags.",
        );
    });

    it("reads nothing from empty output", () => {
        expect(parseTagRefs("")).toEqual([]);
    });

    it("keeps the type of what a tag points at when it is no commit", () => {
        const TREE = "3".repeat(40);
        const output = [
            row("refs/tags/snapshot", TREE, "tree", "", ""),
            row("refs/tags/annotated-snapshot", TAG_OBJECT, "tag", TREE, "tree"),
            row("refs/tags/v1", COMMIT, "commit", "", ""),
            row("refs/tags/v2", TAG_OBJECT, "tag", COMMIT, "commit"),
        ].join("\n");
        expect(parseTagRefs(output).map((tag) => [tag.name, tag.targetType])).toEqual([
            ["snapshot", "tree"],
            ["annotated-snapshot", "tree"],
            ["v1", undefined],
            ["v2", undefined],
        ]);
    });
});

describe("tag refs", () => {
    it("names a tag by its full ref and reads the tag back from it", () => {
        expect(tagRef("release/v1")).toBe("refs/tags/release/v1");
        expect(tagNameOfRef("refs/tags/release/v1")).toBe("release/v1");
    });

    it("reads no tag from a branch, a bare name or an invalid name", () => {
        expect(tagNameOfRef("refs/heads/v1")).toBeUndefined();
        expect(tagNameOfRef("v1")).toBeUndefined();
        expect(tagNameOfRef("refs/tags/bad..name")).toBeUndefined();
        expect(tagNameOfRef("refs/tags/")).toBeUndefined();
    });
});

describe("readTagRefs", () => {
    it("lets Git sort newest first, then by name, and passes the signal on", async () => {
        const executor = executorAnswering(row("refs/tags/v1", COMMIT, "commit", "", ""));
        const controller = new AbortController();
        await expect(readTagRefs(executor, controller.signal)).resolves.toEqual({
            tags: [expect.objectContaining({ name: "v1" })],
            truncated: false,
        });
        expect(executor.runBinary).toHaveBeenCalledWith(
            [
                "for-each-ref",
                "--sort=refname",
                "--sort=-creatordate",
                `--format=${FORMAT}`,
                "refs/tags/",
            ],
            { signal: controller.signal, maxOutputBytes: MAX_TAG_LIST_BYTES },
        );
    });

    it("stops at the output budget and keeps the newest tags, without the row it cut off", async () => {
        const executor = {
            runBinary: vi.fn(async () => ({
                stdout: Buffer.from(
                    `${row("refs/tags/v2", COMMIT, "commit", "", "")}\n${row("refs/tags/v1", "1".repeat(12))}`,
                ),
                stderr: Buffer.alloc(0),
                truncated: true,
            })),
        };
        await expect(readTagRefs(executor)).resolves.toEqual({
            tags: [expect.objectContaining({ name: "v2" })],
            truncated: true,
        });
    });
});

describe("tags of tags", () => {
    const OUTER = "4".repeat(40);
    const TREE = "3".repeat(40);

    /** An executor whose for-each-ref peels a tag of a tag once, as Git before 2.44 does. */
    function peelingOnce(rows: string[], peeled: string) {
        return {
            runBinary: vi.fn(async (args: string[]) => ({
                stdout: Buffer.from(args[0] === "cat-file" ? peeled : rows.join("\n")),
                stderr: Buffer.alloc(0),
                truncated: false,
            })),
        };
    }

    it("peels an annotated tag of an annotated tag to the commit at its end", async () => {
        const executor = peelingOnce(
            [row("refs/tags/outer", OUTER, "tag", TAG_OBJECT, "tag")],
            `${COMMIT} commit\n`,
        );
        await expect(readTagRefs(executor)).resolves.toEqual({
            tags: [{ name: "outer", objectHash: OUTER, hash: COMMIT, annotated: true }],
            truncated: false,
        });
        expect(executor.runBinary).toHaveBeenLastCalledWith(
            ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
            { input: Buffer.from(`${OUTER}^{}\n`), signal: undefined },
        );
        await expect(readTagRef(executor, "outer")).resolves.toEqual({
            name: "outer",
            objectHash: OUTER,
            hash: COMMIT,
            annotated: true,
        });
    });

    it("keeps what a tag of a tag ends at when it is no commit", async () => {
        const executor = peelingOnce(
            [row("refs/tags/outer", OUTER, "tag", TAG_OBJECT, "tag")],
            `${TREE} tree\n`,
        );
        await expect(readTagRef(executor, "outer")).resolves.toEqual({
            name: "outer",
            objectHash: OUTER,
            hash: TREE,
            annotated: true,
            targetType: "tree",
        });
    });

    it("keeps a tag of a tag whose end Git cannot name as a tag, which no commit action takes", async () => {
        const executor = peelingOnce(
            [row("refs/tags/outer", OUTER, "tag", TAG_OBJECT, "tag")],
            `${OUTER}^{} missing\n`,
        );
        await expect(readTagRef(executor, "outer")).resolves.toEqual({
            name: "outer",
            objectHash: OUTER,
            hash: TAG_OBJECT,
            annotated: true,
            targetType: "tag",
        });
    });

    it("asks Git nothing more when every tag is peeled", async () => {
        const executor = peelingOnce(
            [row("refs/tags/v2", TAG_OBJECT, "tag", COMMIT, "commit")],
            "",
        );
        await readTagRefs(executor);
        expect(executor.runBinary).toHaveBeenCalledTimes(1);
    });
});

describe("readTagRef", () => {
    it("takes only the exact tag, not the refs a pattern also matches below it", async () => {
        const executor = executorAnswering(
            [
                row("refs/tags/v1/rc", COMMIT, "commit", ""),
                row("refs/tags/v1", COMMIT, "commit", ""),
            ].join("\n"),
        );
        const controller = new AbortController();
        await expect(readTagRef(executor, "v1", controller.signal)).resolves.toMatchObject({
            name: "v1",
        });
        expect(executor.runBinary).toHaveBeenCalledWith(
            ["for-each-ref", `--format=${FORMAT}`, "refs/tags/v1"],
            { signal: controller.signal },
        );
    });

    it("answers undefined for a tag the repository does not have", async () => {
        await expect(readTagRef(executorAnswering(""), "gone")).resolves.toBeUndefined();
    });

    it("refuses an invalid name before Git runs", async () => {
        const executor = executorAnswering("");
        await expect(readTagRef(executor, "--upload-pack=x")).rejects.toThrow("Invalid tag name");
        expect(executor.runBinary).not.toHaveBeenCalled();
    });
});
