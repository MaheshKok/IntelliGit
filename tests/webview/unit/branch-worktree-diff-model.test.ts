import { describe, expect, it } from "vitest";
import type { ThemeTreeIcon } from "../../../src/types";
import { applyStats, toDisplayFile } from "../../../src/webviews/react/branch-worktree-diff/model";

const icons: ThemeTreeIcon[] = [{ glyph: "T" }, { glyph: "J" }];
const renamed = {
    path: "src/view.tsx",
    oldPath: "src/view.js",
    status: "R" as const,
    additions: 4,
    deletions: 1,
    iconIndex: 0,
    oldIconIndex: 1,
};

describe("branch ↔ working-tree display model", () => {
    it("shows a rename branch → working tree with the destination's icon", () => {
        expect(toDisplayFile(renamed, false, icons)).toEqual({
            id: "src/view.tsx",
            path: "src/view.tsx",
            oldPath: "src/view.js",
            status: "R",
            additions: 4,
            deletions: 1,
            statsState: "ready",
            icon: icons[0],
        });
    });

    it("swaps a rename's direction, counts and icon to the path it now shows", () => {
        expect(toDisplayFile(renamed, true, icons)).toEqual({
            id: "src/view.tsx",
            path: "src/view.js",
            oldPath: "src/view.tsx",
            status: "R",
            additions: 1,
            deletions: 4,
            statsState: "ready",
            icon: icons[1],
        });
    });

    it("turns adds into deletes when swapped and marks uncounted rows pending", () => {
        const added = toDisplayFile({ path: "new.ts", status: "A" }, true, icons);
        expect(added).toMatchObject({ id: "new.ts", status: "D", statsState: "pending" });
        expect(added.icon).toBeUndefined();
    });

    it("applies counts without replacing rows it did not count", () => {
        const files = [renamed, { path: "other.ts", status: "M" as const }];
        const next = applyStats(files, [["other.ts", 2, 3]]);
        expect(next[0]).toBe(files[0]);
        expect(next[1]).toEqual({ path: "other.ts", status: "M", additions: 2, deletions: 3 });
        expect(applyStats(files, [])).toBe(files);
    });
});
