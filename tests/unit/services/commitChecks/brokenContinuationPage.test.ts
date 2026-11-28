// #438: a page after the first that is not a valid page, or a Bitbucket Server isLastPage that is
// neither true nor false, must never leave a check list treated as complete.

import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
    l10n: { t: (s: string) => s },
    authentication: { getSession: async () => ({ accessToken: "token", account: { id: "a" } }) },
}));

import { BitbucketServerProvider } from "../../../../src/services/commitChecks/bitbucketServerProvider";
import { CredentialStore } from "../../../../src/services/commitChecks/credentialStore";
import { GitHubProvider } from "../../../../src/services/commitChecks/githubProvider";

const HASH = "a".repeat(40);
const credentials = () =>
    new CredentialStore({
        get: async () => "token",
        store: vi.fn(),
        delete: vi.fn(),
        onDidChange: () => ({ dispose() {} }),
    } as never);
const serverRepo = { host: "bb.example", project: "P", repo: "r" } as never;

// The suite-limit lookup goes through the Link-paged boundary; a commit far below the limit, so
// only the two paged listings decide whether the snapshot is whole.
const fewSuites = async () => ({ body: { total_count: 1 }, headers: {} }) as never;

// "valid" answers page 2 properly: the control that shows the fake can reach a whole snapshot.
const githubPages =
    (endpoint: string, second: "valid" | "malformed") =>
    async (url: string): Promise<unknown> => {
        const page = Number(new URL(url).searchParams.get("page"));
        if (url.includes(`/${endpoint}?`) && page === 2) {
            if (second === "malformed") return {};
            return endpoint === "check-runs"
                ? { total_count: 101, check_runs: [] }
                : { total_count: 101, statuses: [] };
        }
        return url.includes("/check-runs?")
            ? {
                  total_count: endpoint === "check-runs" ? 101 : 0,
                  check_runs:
                      endpoint === "check-runs"
                          ? [{ id: 1, name: "unit", status: "completed", conclusion: "failure" }]
                          : [],
              }
            : {
                  total_count: endpoint === "status" ? 101 : 0,
                  statuses: endpoint === "status" ? [{ context: "unit", state: "failure" }] : [],
              };
    };

describe("a broken continuation page never certifies a complete check list (#438)", () => {
    it.each(["check-runs", "status"])(
        "GitHub valid second %s page gives a whole snapshot (control)",
        async (endpoint) => {
            const snapshot = await new GitHubProvider(
                githubPages(endpoint, "valid"),
                /./,
                fewSuites,
            ).getChecks({ host: "github.com", owner: "o", repo: "r" } as never, HASH);
            expect(snapshot.state, "a valid continuation reads the failing check").toBe("failure");
            expect(snapshot.partial, "a valid continuation leaves nothing unread").toBeUndefined();
        },
    );

    it.each(["check-runs", "status"])(
        "GitHub malformed second %s page cannot certify complete history",
        async (endpoint) => {
            const snapshot = await new GitHubProvider(
                githubPages(endpoint, "malformed"),
                /./,
                fewSuites,
            ).getChecks({ host: "github.com", owner: "o", repo: "r" } as never, HASH);
            expect(
                snapshot.state === "unavailable" || snapshot.partial === true,
                "malformed GitHub continuation cannot certify the population",
            ).toBe(true);
        },
    );

    it("Server malformed final marker cannot certify full coverage", async () => {
        const fetch = async () => ({
            values: [{ key: "unit", name: "unit", state: "FAILED" }],
            isLastPage: "false",
            nextPageStart: 100,
        });
        const snapshot = await new BitbucketServerProvider(fetch, credentials()).getChecks(
            serverRepo,
            HASH,
        );
        expect(snapshot.partial, "a malformed terminal marker is not proof of exhaustion").toBe(
            true,
        );
    });
});
