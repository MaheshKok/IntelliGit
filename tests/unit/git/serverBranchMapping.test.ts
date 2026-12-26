import { describe, expect, it, vi } from "vitest";
import {
    findServerBranchOfTrackingRef,
    findTrackedServerBranch,
    parseBranchMappingConfig,
    readBranchMappingConfig,
} from "../../../src/git/serverBranchMapping";

/** Settings as `git config --null --get-regexp` prints them. */
function configOutput(...entries: [string, string][]): string {
    return entries.map(([key, value]) => `${key}\n${value}\0`).join("");
}

function config(...entries: [string, string][]) {
    return parseBranchMappingConfig(configOutput(...entries));
}

const DEFAULT: [string, string] = ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"];
const TEAM: [string, string] = ["remote.origin.fetch", "+refs/heads/team/*:refs/remotes/origin/*"];

describe("parseBranchMappingConfig", () => {
    it("keeps every fetch refspec, every merge value and the last remote of a branch", () => {
        const parsed = config(
            DEFAULT,
            ["remote.Up.Stream.fetch", "+refs/heads/*:refs/remotes/Up.Stream/*"],
            TEAM,
            ["branch.feature.v2.remote", "origin"],
            ["branch.feature.v2.remote", "Up.Stream"],
            ["branch.feature.v2.merge", "refs/heads/a"],
            ["branch.feature.v2.merge", "refs/heads/b"],
        );
        expect(parsed.fetch).toEqual(
            new Map([
                ["origin", [DEFAULT[1], TEAM[1]]],
                ["Up.Stream", ["+refs/heads/*:refs/remotes/Up.Stream/*"]],
            ]),
        );
        expect(parsed.remotes).toEqual(new Map([["feature.v2", "Up.Stream"]]));
        expect(parsed.merges).toEqual(new Map([["feature.v2", ["refs/heads/a", "refs/heads/b"]]]));
    });

    it("ignores a key without a value", () => {
        const parsed = parseBranchMappingConfig("branch.empty.merge\0branch.empty.remote\0");
        expect(findTrackedServerBranch(parsed, "empty")).toEqual({ kind: "untracked" });
    });
});

describe("readBranchMappingConfig", () => {
    it("asks Git once and takes exit code 1 as no settings", async () => {
        const runBinary = vi.fn(async () => ({
            stdout: Buffer.from(""),
            stderr: Buffer.from(""),
            exitCode: 1,
            truncated: false,
        }));
        const parsed = await readBranchMappingConfig({ runBinary });
        expect(runBinary).toHaveBeenCalledExactlyOnceWith(
            [
                "config",
                "--null",
                "--get-regexp",
                "--",
                String.raw`^(remote\..+\.fetch|branch\..+\.(remote|merge))$`,
            ],
            { expectedExitCodes: [0, 1] },
        );
        expect(parsed.fetch.size + parsed.remotes.size + parsed.merges.size).toBe(0);
    });
});

describe("findServerBranchOfTrackingRef", () => {
    it.each([
        ["the default refspec", [DEFAULT], "refs/remotes/origin/topic", "topic"],
        ["a nested branch", [DEFAULT], "refs/remotes/origin/fresh/work", "fresh/work"],
        ["a renaming refspec", [TEAM], "refs/remotes/origin/topic", "team/topic"],
        [
            "a glob in the middle",
            [["remote.origin.fetch", "+refs/heads/*-ci:refs/remotes/origin/ci/*"]],
            "refs/remotes/origin/ci/build",
            "build-ci",
        ],
        [
            "a refspec for one branch",
            [["remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/trunk"]],
            "refs/remotes/origin/trunk",
            "main",
        ],
        [
            "a refspec without force",
            [["remote.origin.fetch", "refs/heads/*:refs/remotes/origin/*"]],
            "refs/remotes/origin/topic",
            "topic",
        ],
    ] as [string, [string, string][], string, string][])(
        "maps back through %s",
        (_name, settings, trackingRef, branch) => {
            expect(findServerBranchOfTrackingRef(config(...settings), trackingRef)).toEqual({
                kind: "found",
                remote: "origin",
                branch,
            });
        },
    );

    it("takes the remote from the refspec, not from the name before the first slash", () => {
        const parsed = config(DEFAULT, [
            "remote.team/sub.fetch",
            "+refs/heads/*:refs/remotes/team/sub/*",
        ]);
        expect(findServerBranchOfTrackingRef(parsed, "refs/remotes/team/sub/feature")).toEqual({
            kind: "found",
            remote: "team/sub",
            branch: "feature",
        });
    });

    it("refuses when two refspecs write the same remote-tracking branch", () => {
        expect(
            findServerBranchOfTrackingRef(config(DEFAULT, TEAM), "refs/remotes/origin/topic"),
        ).toEqual({
            kind: "ambiguous",
            candidates: [
                { remote: "origin", ref: "refs/heads/topic" },
                { remote: "origin", ref: "refs/heads/team/topic" },
            ],
        });
    });

    it("refuses when two remotes write the same remote-tracking branch", () => {
        const parsed = config(DEFAULT, [
            "remote.mirror.fetch",
            "+refs/heads/*:refs/remotes/origin/*",
        ]);
        expect(findServerBranchOfTrackingRef(parsed, "refs/remotes/origin/topic")).toMatchObject({
            kind: "ambiguous",
        });
    });

    it("leaves out a branch a negative refspec keeps from being fetched", () => {
        const parsed = config(DEFAULT, TEAM, ["remote.origin.fetch", "^refs/heads/topic"]);
        expect(findServerBranchOfTrackingRef(parsed, "refs/remotes/origin/topic")).toEqual({
            kind: "found",
            remote: "origin",
            branch: "team/topic",
        });
        const globbed = config(DEFAULT, ["remote.origin.fetch", "^refs/heads/secret/*"]);
        expect(findServerBranchOfTrackingRef(globbed, "refs/remotes/origin/secret/x")).toEqual({
            kind: "none",
        });
    });

    it.each([
        ["no refspec maps to it", [TEAM], "refs/remotes/upstream/topic"],
        ["the remote has no refspec", [], "refs/remotes/origin/topic"],
        [
            "it holds something other than a branch",
            [["remote.origin.fetch", "+refs/pull/*/head:refs/remotes/origin/pr/*"]],
            "refs/remotes/origin/pr/7",
        ],
        [
            "the refspec names its source without refs/heads/",
            [["remote.origin.fetch", "main:refs/remotes/origin/main"]],
            "refs/remotes/origin/main",
        ],
        [
            "the refspec has no destination",
            [["remote.origin.fetch", "refs/heads/main"]],
            "refs/remotes/origin/main",
        ],
        [
            "Git would refuse the refspec",
            [["remote.origin.fetch", "refs/heads/*:refs/remotes/origin/main"]],
            "refs/remotes/origin/main",
        ],
    ] as [string, [string, string][], string][])(
        "finds nothing when %s",
        (_name, settings, trackingRef) => {
            expect(findServerBranchOfTrackingRef(config(...settings), trackingRef)).toEqual({
                kind: "none",
            });
        },
    );

    it("copies the matched part as it is", () => {
        expect(findServerBranchOfTrackingRef(config(TEAM), "refs/remotes/origin/$&x")).toEqual({
            kind: "found",
            remote: "origin",
            branch: "team/$&x",
        });
    });
});

describe("findTrackedServerBranch", () => {
    it("names the branch the tracking settings name", () => {
        const parsed = config(
            ["branch.topic.remote", "origin"],
            ["branch.topic.merge", "refs/heads/team/topic"],
        );
        expect(findTrackedServerBranch(parsed, "topic")).toEqual({
            kind: "found",
            remote: "origin",
            branch: "team/topic",
        });
    });

    it.each([
        ["nothing is set", []],
        ["the remote is missing", [["branch.topic.merge", "refs/heads/topic"]]],
        ["the merge setting is missing", [["branch.topic.remote", "origin"]]],
    ] as [string, [string, string][]][])("is untracked when %s", (_name, settings) => {
        expect(findTrackedServerBranch(config(...settings), "topic")).toEqual({
            kind: "untracked",
        });
    });

    it.each([
        ["two branches", "origin", ["refs/heads/a", "refs/heads/b"]],
        ["something other than a branch", "origin", ["refs/tags/v1"]],
        ["two local branches", ".", ["refs/heads/a", "refs/heads/b"]],
    ])("is unclear when it names %s", (_name, remote, merges) => {
        const parsed = config(
            ["branch.topic.remote", remote],
            ...merges.map((merge): [string, string] => ["branch.topic.merge", merge]),
        );
        expect(findTrackedServerBranch(parsed, "topic")).toEqual({ kind: "unclear" });
    });

    it("takes the same branch written twice as one", () => {
        const parsed = config(
            ["branch.topic.remote", "origin"],
            ["branch.topic.merge", "refs/heads/team/topic"],
            ["branch.topic.merge", "refs/heads/team/topic"],
        );
        expect(findTrackedServerBranch(parsed, "topic")).toEqual({
            kind: "found",
            remote: "origin",
            branch: "team/topic",
        });
    });

    it("tells a local branch apart from a branch on a remote", () => {
        const parsed = config(
            ["branch.topic.remote", "."],
            ["branch.topic.merge", "refs/heads/main"],
        );
        expect(findTrackedServerBranch(parsed, "topic")).toEqual({ kind: "local", branch: "main" });
    });
});
