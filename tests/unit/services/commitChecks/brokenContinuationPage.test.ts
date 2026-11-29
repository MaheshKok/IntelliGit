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

type Endpoint = "check-runs" | "status";
const listKey = (endpoint: Endpoint) => (endpoint === "check-runs" ? "check_runs" : "statuses");
const row = (endpoint: Endpoint, i: number, state: "success" | "failure") =>
    endpoint === "check-runs"
        ? { id: i, name: `job ${i}`, status: "completed", conclusion: state }
        : { context: `job ${i}`, state };

// Page 1 holds 100 of 101 rows, all passing; page 2 holds the 101st, the failing one. The
// "valid" control shows the fake can reach a whole snapshot only by reading both pages.
const githubPages =
    (endpoint: Endpoint, second: unknown) =>
    async (url: string): Promise<unknown> => {
        const page = Number(new URL(url).searchParams.get("page"));
        const asked: Endpoint = url.includes("/check-runs?") ? "check-runs" : "status";
        if (asked !== endpoint) return { total_count: 0, [listKey(asked)]: [] };
        if (page === 2) return second;
        return {
            total_count: 101,
            [listKey(asked)]: Array.from({ length: 100 }, (_, i) => row(asked, i + 1, "success")),
        };
    };
const validSecond = (endpoint: Endpoint) => ({
    total_count: 101,
    [listKey(endpoint)]: [row(endpoint, 101, "failure")],
});

const ENDPOINTS: Endpoint[] = ["check-runs", "status"];
const MALFORMED: [string, (endpoint: Endpoint) => unknown][] = [
    ["no list", () => ({})],
    ["a null list", (endpoint) => ({ [listKey(endpoint)]: null })],
    ["a null row", (endpoint) => ({ [listKey(endpoint)]: [null] })],
];

describe("a broken continuation page never certifies a complete check list (#438)", () => {
    it.each(ENDPOINTS)(
        "GitHub valid second %s page gives a whole snapshot (control)",
        async (endpoint) => {
            const snapshot = await new GitHubProvider(
                githubPages(endpoint, validSecond(endpoint)),
                /./,
                fewSuites,
            ).getChecks({ host: "github.com", owner: "o", repo: "r" } as never, HASH);
            expect(snapshot.state, "the failing check on page 2 is read").toBe("failure");
            expect(snapshot.partial, "a valid continuation leaves nothing unread").toBeUndefined();
        },
    );

    it.each(
        ENDPOINTS.flatMap((endpoint) =>
            MALFORMED.map(([what, body]) => [endpoint, what, body] as const),
        ),
    )(
        "GitHub malformed second %s page (%s) cannot certify complete history",
        async (endpoint, _, body) => {
            const snapshot = await new GitHubProvider(
                githubPages(endpoint, body(endpoint)),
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

    it("Server null marker with a next start ends the read unread, not paged on", async () => {
        let calls = 0;
        const fetch = async () =>
            calls++ === 0
                ? {
                      values: [{ key: "unit", name: "unit", state: "FAILED" }],
                      isLastPage: null,
                      nextPageStart: 100,
                  }
                : {
                      values: [{ key: "lint", name: "lint", state: "SUCCESSFUL" }],
                      isLastPage: true,
                  };
        const snapshot = await new BitbucketServerProvider(fetch, credentials()).getChecks(
            serverRepo,
            HASH,
        );
        expect(snapshot.partial, "a null marker is no proof the list goes on or ends").toBe(true);
    });
});
