import {
    appendFile,
    chmod,
    link,
    mkdir,
    mkdtemp,
    open,
    readFile,
    stat,
    symlink,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { completeInterruptedCopy, linkOrCopyExclusive } from "../../../src/utils/exclusiveFile";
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

    it.skipIf(process.platform === "win32")(
        "keeps the temporary file's permission bits when the filesystem rejects hard links",
        async () => {
            const { directory, file } = await temporaryFile("#!/bin/sh\n");
            // Group-write survives only an explicit chmod, never the usual 022 umask.
            await chmod(file, 0o775);
            const target = path.join(directory, "target");
            mocks.link.mockRejectedValueOnce(
                Object.assign(new Error("hard links unsupported"), { code: "ENOTSUP" }),
            );

            await linkOrCopyExclusive(file, target);

            expect((await stat(target)).mode & 0o777).toBe(0o775);
        },
    );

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

describe("completeInterruptedCopy", () => {
    const bytes = Buffer.from("complete payload");

    it("finishes a target that holds the start of the bytes", async () => {
        const { directory } = await temporaryFile("");
        const target = path.join(directory, "target");
        await writeFile(target, bytes.subarray(0, 5));

        expect(await completeInterruptedCopy(target, bytes)).toBe(true);
        expect(await readFile(target)).toEqual(bytes);
    });

    it("finishes an empty target left right after the exclusive create", async () => {
        const { directory } = await temporaryFile("");
        const target = path.join(directory, "target");
        await writeFile(target, "");

        expect(await completeInterruptedCopy(target, bytes)).toBe(true);
        expect(await readFile(target)).toEqual(bytes);
    });

    it.each([
        ["other bytes", "complete PAY"],
        ["a full-size file", "complete paylo\0\0"],
        ["a longer file", "complete payload and more"],
    ])("leaves %s untouched", async (_label, contents) => {
        const { directory } = await temporaryFile("");
        const target = path.join(directory, "target");
        await writeFile(target, contents);

        expect(await completeInterruptedCopy(target, bytes)).toBe(false);
        expect(await readFile(target, "utf8")).toBe(contents);
    });

    it("leaves a link untouched", async () => {
        const { directory } = await temporaryFile("");
        const target = path.join(directory, "target");
        const elsewhere = path.join(directory, "elsewhere");
        await mkdir(elsewhere);
        await symlink(elsewhere, target, "junction");

        expect(await completeInterruptedCopy(target, bytes)).toBe(false);
    });

    it("leaves a hard-linked target untouched so another path never changes with it", async () => {
        const { directory } = await temporaryFile("");
        const target = path.join(directory, "target");
        const other = path.join(directory, "other");
        await writeFile(target, bytes.subarray(0, 5));
        await link(target, other);

        expect(await completeInterruptedCopy(target, bytes)).toBe(false);
        expect(await readFile(other)).toEqual(bytes.subarray(0, 5));
    });

    it("refuses a target longer than the bytes without reading it", async () => {
        const { directory, file } = await temporaryFile("");
        const target = path.join(directory, "target");
        await writeFile(target, Buffer.alloc(bytes.length + 1));
        const probe = await open(file);
        const handle = Object.getPrototypeOf(probe) as typeof probe;
        await probe.close();
        const read = vi.spyOn(handle, "read");
        const readWhole = vi.spyOn(handle, "readFile");
        try {
            expect(await completeInterruptedCopy(target, bytes)).toBe(false);
            expect(read, "an oversized target must not be read").not.toHaveBeenCalled();
            expect(readWhole, "an oversized target must not be read").not.toHaveBeenCalled();
        } finally {
            read.mockRestore();
            readWhole.mockRestore();
        }
    });

    it("reports failure when another writer appends while the copy is finished", async () => {
        const { directory, file } = await temporaryFile("");
        const target = path.join(directory, "target");
        await writeFile(target, bytes.subarray(0, 5));
        const probe = await open(file);
        const handle = Object.getPrototypeOf(probe) as typeof probe;
        await probe.close();
        const realSync = handle.sync;
        const sync = vi.spyOn(handle, "sync").mockImplementationOnce(async function (
            this: typeof probe,
        ) {
            await appendFile(target, "!");
            return realSync.call(this);
        });
        try {
            expect(await completeInterruptedCopy(target, bytes)).toBe(false);
        } finally {
            sync.mockRestore();
        }
    });

    it("reports failure when another writer changes the checked start while the copy is finished", async () => {
        const { directory, file } = await temporaryFile("");
        const target = path.join(directory, "target");
        await writeFile(target, bytes.subarray(0, 5));
        const probe = await open(file);
        const handle = Object.getPrototypeOf(probe) as typeof probe;
        await probe.close();
        const realSync = handle.sync;
        // Same length, different first byte: a size check alone cannot see it.
        const sync = vi.spyOn(handle, "sync").mockImplementationOnce(async function (
            this: typeof probe,
        ) {
            const other = await open(target, "r+");
            try {
                await other.write("X", 0);
            } finally {
                await other.close();
            }
            return realSync.call(this);
        });
        try {
            expect(await completeInterruptedCopy(target, bytes)).toBe(false);
        } finally {
            sync.mockRestore();
        }
    });
});
