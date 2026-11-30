import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkOrCopyExclusive } from "../../../src/utils/exclusiveFile";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

const mocks = vi.hoisted(() => ({ link: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs/promises")>();
    mocks.link.mockImplementation(actual.link);
    return { ...actual, link: mocks.link };
});

const directories: string[] = [];

async function temporaryFile(contents: string): Promise<{ directory: string; file: string }> {
    const directory = await mkdtemp(path.join(tmpdir(), "intelligit-exclusive-"));
    directories.push(directory);
    const file = path.join(directory, "temporary");
    await writeFile(file, contents);
    return { directory, file };
}

beforeEach(() => {
    mocks.link.mockClear();
});

afterEach(async () => {
    await removeScratchDirectories(...directories.splice(0));
});

describe("linkOrCopyExclusive", () => {
    it("hard-links the target and leaves the temporary file for its caller", async () => {
        const { directory, file } = await temporaryFile("payload");
        const target = path.join(directory, "target");

        await linkOrCopyExclusive(file, target);

        expect(await readFile(target, "utf8")).toBe("payload");
        expect(await readFile(file, "utf8")).toBe("payload");
        expect(mocks.link).toHaveBeenCalledWith(file, target);
        const [linked, temporary] = await Promise.all([stat(target), stat(file)]);
        expect(linked.ino, "the target is the same file, not a copy").toBe(temporary.ino);
        expect(linked.nlink).toBe(2);
    });

    it("copies the temporary file when the filesystem rejects hard links", async () => {
        const { directory, file } = await temporaryFile("payload");
        const target = path.join(directory, "target");
        mocks.link.mockRejectedValueOnce(
            Object.assign(new Error("hard links unsupported"), { code: "ENOTSUP" }),
        );

        await linkOrCopyExclusive(file, target);

        expect(await readFile(target, "utf8")).toBe("payload");
        expect(await readFile(file, "utf8"), "the caller still owns the temporary file").toBe(
            "payload",
        );
    });

    it("keeps an existing target when the filesystem rejects hard links", async () => {
        const { directory, file } = await temporaryFile("new payload");
        const target = path.join(directory, "target");
        await writeFile(target, "existing payload");
        mocks.link.mockRejectedValueOnce(
            Object.assign(new Error("hard links unsupported"), { code: "ENOTSUP" }),
        );

        await expect(linkOrCopyExclusive(file, target)).rejects.toMatchObject({
            code: "EEXIST",
        });
        expect(await readFile(target, "utf8")).toBe("existing payload");
        expect(await readFile(file, "utf8")).toBe("new payload");
    });

    it("propagates a hard-link failure that is not a filesystem limitation", async () => {
        const { directory, file } = await temporaryFile("payload");
        const target = path.join(directory, "target");
        const error = Object.assign(new Error("denied"), { code: "EACCES" });
        mocks.link.mockRejectedValueOnce(error);

        await expect(linkOrCopyExclusive(file, target)).rejects.toBe(error);
        await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
    });
});
