import { describe, expect, it, vi } from "vitest";
import { parseTagRefs, readTagRef, readTagRefs, tagNameOfRef, tagRef } from "../../../src/git/tags";

const COMMIT = "1".repeat(40);
const TAG_OBJECT = "2".repeat(40);

function row(...fields: string[]): string {
    return fields.join("\0");
}

function executorAnswering(stdout: string) {
    return {
        runBinary: vi.fn(async () => ({ stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) })),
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
        const executor = executorAnswering(row("refs/tags/v1", COMMIT, "commit", ""));
        const controller = new AbortController();
        await expect(readTagRefs(executor, controller.signal)).resolves.toHaveLength(1);
        expect(executor.runBinary).toHaveBeenCalledWith(
            [
                "for-each-ref",
                "--sort=refname",
                "--sort=-creatordate",
                "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)",
                "refs/tags/",
            ],
            { signal: controller.signal },
        );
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
        await expect(readTagRef(executor, "v1")).resolves.toMatchObject({ name: "v1" });
        expect(executor.runBinary).toHaveBeenCalledWith([
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)",
            "refs/tags/v1",
        ]);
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
