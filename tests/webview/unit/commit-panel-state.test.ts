import { describe, expect, it } from "vitest";
import {
    commitPanelReducer,
    initialCommitPanelState,
} from "../../../src/webviews/react/undocked/commitPanelState";

describe("commitPanelReducer", () => {
    it("counts each repository selection through the reset, so an open Ignored Files group asks again", () => {
        const state = { ...initialCommitPanelState, commitMessage: "draft" };
        const once = commitPanelReducer(state, { type: "RESET_REPOSITORY" });
        const twice = commitPanelReducer(once, { type: "RESET_REPOSITORY" });

        expect(once).toEqual({ ...initialCommitPanelState, repositorySelection: 1 });
        expect(twice.repositorySelection).toBe(2);
    });

    it("counts a host repository switch that keeps the root once, and keeps its number through a reset", () => {
        const action = { type: "REPOSITORY_SWITCHED", repositorySwitch: 4 } as const;
        const switched = commitPanelReducer(initialCommitPanelState, action);

        expect(switched.repositorySelection).toBe(1);
        expect(commitPanelReducer(switched, action)).toBe(switched);
        const reset = commitPanelReducer(switched, { type: "RESET_REPOSITORY" });
        expect(commitPanelReducer(reset, action)).toBe(reset);
    });

    it.each([
        [true, ""],
        [undefined, ""],
        [false, "fix: retain draft"],
    ])(
        "clears only when clearCommitMessage is not false (%s)",
        (clearCommitMessage, commitMessage) => {
            const state = {
                ...initialCommitPanelState,
                commitMessage: "fix: retain draft",
                isAmend: true,
                amendBranchCommits: [
                    {
                        hash: "deadbee".padEnd(40, "0"),
                        shortHash: "deadbee",
                        subject: "feat: amend",
                        date: "2026-07-23T00:00:00Z",
                    },
                ],
                amendBranchHistoryLoaded: true,
            };

            expect(
                commitPanelReducer(state, { type: "COMMITTED", clearCommitMessage }),
            ).toMatchObject({
                commitMessage,
                isAmend: false,
                amendBranchCommits: [],
                amendBranchHistoryLoaded: false,
            });
        },
    );
});
