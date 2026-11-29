import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ realpath: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:fs/promises")>()),
    realpath: mocks.realpath,
}));

import { realpathOrResolve } from "../../../src/utils/realpath";

describe("realpathOrResolve", () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it("returns the native canonical path when the volume is recognized", async () => {
        mocks.realpath.mockResolvedValue("/canonical/repository");
        const requested = path.join("workspace", "..", "repository");

        await expect(realpathOrResolve(requested)).resolves.toBe("/canonical/repository");
        expect(mocks.realpath).toHaveBeenCalledExactlyOnceWith(requested);
    });

    it("keeps the lexical absolute path when Windows does not recognize the volume", async () => {
        mocks.realpath.mockRejectedValue(
            Object.assign(new Error("unrecognized volume"), { code: "UNKNOWN" }),
        );
        const requested = path.join("workspace", "..", "repository");

        await expect(realpathOrResolve(requested)).resolves.toBe(path.resolve(requested));
    });

    it("propagates failures that are not an unrecognized volume", async () => {
        const error = Object.assign(new Error("missing"), { code: "ENOENT" });
        mocks.realpath.mockRejectedValue(error);

        await expect(realpathOrResolve("/missing/repository")).rejects.toBe(error);
    });
});
