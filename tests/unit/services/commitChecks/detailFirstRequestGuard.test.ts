// #521: a CI details view closed while its read waits for GitHub's sign-in sends no run-list
// request. The view's own liveness check is asked inside the request gate, right before the
// request is sent, as the overflow-scan pages already are (#447).

import { describe, expect, it, vi } from "vitest";
import type { FetchJson, FetchResponse } from "../../../../src/services/commitChecks/http";
import type {
    CommitChecksProvider,
    ProviderRepoRef,
} from "../../../../src/services/commitChecks/types";
import { NO_CI_CAPABILITIES } from "../../../../src/shared/ci/capabilities";
import type { CommitCiDetail } from "../../../../src/types";

const ui = vi.hoisted(() => ({ session: vi.fn() }));
vi.mock("vscode", () => ({
    authentication: { getSession: ui.session },
    l10n: {
        t: (message: string, ...args: unknown[]) =>
            message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])),
    },
    window: {},
    workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
}));

import { CiGenerations } from "../../../../src/services/commitChecks/ciGenerations";
import { CommitChecksCoordinator } from "../../../../src/services/commitChecks/coordinator";
import { GitHubProvider } from "../../../../src/services/commitChecks/githubProvider";
import {
    CommitChecksRequestGateRegistry,
    gatedFetchWithMeta,
} from "../../../../src/services/commitChecks/requestGate";

const HASH = "e".repeat(40);
const REPO = "/repo";
const REF = { host: "github.com", owner: "o", repo: "r" } as ProviderRepoRef;
const RUN_LIST = "/actions/runs?head_sha=";

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => (resolve = done));
    return { promise, resolve };
}

async function flush(): Promise<void> {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** The real GitHub provider behind the real request gate and coordinator; its sign-in waits. */
function setup() {
    const signIn = deferred();
    const entered = deferred();
    // A read refused while its view is open would retry without end; the sign-in gives up after
    // 20 reads so such a test ends on its assertion instead of hanging.
    let sessionReads = 0;
    ui.session.mockImplementation(async () => {
        if (++sessionReads > 20) throw new Error("sign-in read without end");
        entered.resolve();
        await signIn.promise;
        return {
            id: "session",
            accessToken: "gh-token",
            account: { id: "account", label: "GitHub User" },
            scopes: ["repo"],
        };
    });
    // The forge: every request that reaches it is recorded. A commit with no runs or checks.
    const requests = vi.fn(async (_url: string): Promise<FetchResponse> => ({
        statusCode: 200,
        headers: {},
        body: { total_count: 0, workflow_runs: [], check_runs: [], statuses: [] },
    }));
    const meta = gatedFetchWithMeta(
        new CommitChecksRequestGateRegistry("cooling down"),
        "github",
        (() => requests) as never,
    );
    const json: FetchJson = async (url, headers) => (await meta(url, headers)).body;
    const real = new GitHubProvider(json, undefined, meta);
    const provider = {
        id: "github",
        capabilities: { ...NO_CI_CAPABILITIES, runs: true, jobs: true },
        match: () => REF,
        keyFor: () => "github:o/r",
        accountKey: async () => "account-account",
        getChecks: async () => ({ hash: HASH, state: "none", summary: "", items: [] }),
        getDetail: real.getDetail.bind(real),
    } as CommitChecksProvider;
    const generations = new CiGenerations();
    const coordinator = new CommitChecksCoordinator(
        {
            getRemotes: async () => ["origin"],
            getRemoteUrl: async () => "https://github.com/o/r.git",
        } as never,
        [provider],
        {},
        { generations },
    );
    const read = (isCurrent: () => boolean): Promise<CommitCiDetail | undefined> =>
        coordinator.getDetail(HASH, { isCurrent }, generations.capture(REPO));
    const runListsSent = () => requests.mock.calls.filter(([url]) => url.includes(RUN_LIST)).length;
    return { signIn, entered, read, runListsSent, sessionReads: () => sessionReads };
}

describe("CI detail's first GitHub request after the sign-in wait (#521)", () => {
    it("#521 a view closed during the sign-in wait sends no run-list request", async () => {
        const s = setup();
        let open = true;
        const reply = s.read(() => open);
        await s.entered.promise;
        open = false;
        s.signIn.resolve();
        await reply;
        await flush();

        expect(s.runListsSent(), "a closed view's read sends no run-list request").toBe(0);
        expect(await reply, "a closed view's read answers nothing").toBeUndefined();
    });

    // Control: the same fixture with a view that stays open, so a guard that refused every read
    // cannot pass the test above.
    it("#521 control: an open view's read sends the run-list request and answers", async () => {
        const s = setup();
        const reply = s.read(() => true);
        await s.entered.promise;
        s.signIn.resolve();
        const answered = await reply;

        expect(s.runListsSent(), "an open view's read sends the run-list request").toBe(1);
        expect(answered, "an open view's read answers").toBeDefined();
    });

    // A second view that joined the first view's read is still open when the first one closes:
    // the refused request is not its answer, and it reads on its own.
    it("#521 a view that joined a read whose starter closed still gets its own answer", async () => {
        const s = setup();
        let firstOpen = true;
        const first = s.read(() => firstOpen);
        await s.entered.promise;
        const second = s.read(() => true);
        await flush();
        expect(s.sessionReads(), "setup: the second view joined the first view's read").toBe(1);
        firstOpen = false;
        s.signIn.resolve();

        expect(await second, "the joined view still gets an answer").toBeDefined();
        expect(await first, "the closed starter answers nothing").toBeUndefined();
        expect(s.runListsSent(), "only the joined view's own read sends a run list").toBe(1);
    });
});
