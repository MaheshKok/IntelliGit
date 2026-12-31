import { describe, expect, it } from "vitest";
import { isValidRemoteName, remoteOfBranchName } from "../../../src/utils/gitRefs";

describe("isValidRemoteName (#569)", () => {
    it("accepts a slash in a remote name, as Git does", () => {
        expect(isValidRemoteName("team/sub")).toBe(true);
    });

    it.each(["/team", "team/", "team//sub", "team/.sub", "team/../sub", "-team/sub"])(
        "still refuses %s",
        (name) => {
            expect(isValidRemoteName(name)).toBe(false);
        },
    );
});

describe("remoteOfBranchName (#569)", () => {
    it("takes the longest remote that the name starts with", () => {
        expect(remoteOfBranchName("team/sub/topic", ["team", "team/sub"])).toBe("team/sub");
        expect(remoteOfBranchName("team/subway/topic", ["team", "team/sub"])).toBe("team");
    });

    it("reads up to the first slash when no remote matches", () => {
        expect(remoteOfBranchName("gone/topic", ["origin"])).toBe("gone");
    });
});
