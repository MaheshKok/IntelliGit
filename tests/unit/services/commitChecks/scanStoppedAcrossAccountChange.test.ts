// #473 item 1: a view whose Refresh failed keeps showing the failed-jobs scan it last saw. When a
// later read's save is rejected because the signed-in account changed, the cache tells that view
// the scan stopped. That message must reach the view: a view left on "running" waits for a scan
// that no page loop reads any more.

import { describe, expect, it, vi } from "vitest";
import type { GitOps } from "../../../../src/git/operations";
import type {
    CommitChecksProvider,
    ProviderRepoRef,
} from "../../../../src/services/commitChecks/types";
import type { CommitCiDetail, CommitCiDetailData } from "../../../../src/types";

vi.mock("vscode", () => ({
    authentication: { getSession: vi.fn() },
    l10n: { t: (message: string) => message },
}));

import { CiGenerations } from "../../../../src/services/commitChecks/ciGenerations";
import { CommitChecksCoordinator } from "../../../../src/services/commitChecks/coordinator";
import { CiDetailPersistentCache } from "../../../../src/services/commitChecks/detailPersistentCache";
import { CommitCiDetailService } from "../../../../src/services/commitChecks/detailService";
import { NO_CI_CAPABILITIES } from "../../../../src/shared/ci/capabilities";

const HASH = "abc";
const ref = { host: "github.com", owner: "octo", repo: "app" } as ProviderRepoRef;

/** A detail whose only run stopped at the job page bound, so a failed-job scan continues it. */
const OVERFLOW_DETAIL = {
    hash: HASH,
    provider: "github",
    complete: true,
    outcome: "failure",
    runs: [
        {
            id: "1",
            name: "CI",
            attempt: 1,
            state: "failure",
            jobs: [],
            jobsCoverage: { reason: "pageBound", shown: 1000 },
        },
    ],
    runsCoverage: "full",
    otherChecks: [],
    otherChecksCoverage: "full",
    scanCursors: [{ runId: "1", runAttempt: 1, runName: "CI", url: "page-11" }],
} as unknown as CommitCiDetailData;

async function flush(): Promise<void> {
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function setup(rules?: { onBranchRead: () => void }) {
    let account = "reader";
    let refreshFails = false;
    // Account reads left before another window signs in as `switchTo`.
    let readsBeforeSwitch = Infinity;
    let switchTo = account;
    // Account reads left before this window changes its own token, keeping the same account.
    let readsBeforeOwnChange = Infinity;
    const values = new Map<string, unknown>();
    const store = {
        get: <T>(key: string) => values.get(key) as T | undefined,
        update: async (key: string, value: unknown) => {
            if (value === undefined) values.delete(key);
            else values.set(key, value);
        },
    };
    // The scan's page answers only when the test lands it, so the scan stays running until then.
    let landPage = (): void => {};
    const continueFailedScan = vi.fn(
        () => new Promise((resolve) => (landPage = () => resolve({ failed: [] }))),
    );
    const provider = {
        id: "github",
        // With `rules`, the merge rule is read too; it fails, so it is never cached.
        capabilities: { ...NO_CI_CAPABILITIES, requiredChecks: rules !== undefined },
        getRequiredChecks: vi.fn(async () => {
            throw new Error("rule unreachable");
        }),
        match: () => ref,
        keyFor: () => "github:github.com:octo/app",
        accountKey: async () => {
            readsBeforeSwitch -= 1;
            if (readsBeforeSwitch === 0) account = switchTo;
            readsBeforeOwnChange -= 1;
            if (readsBeforeOwnChange === 0) generations.bumpAuth();
            return `account-${account}`;
        },
        getChecks: vi.fn(),
        getDetail: vi.fn(async () => {
            if (refreshFails) throw new Error("forge unreachable");
            return OVERFLOW_DETAIL;
        }),
        continueFailedScan,
    } as unknown as CommitChecksProvider;
    const gitOps = {
        getRemotes: vi.fn(async () => ["origin"]),
        getRemoteUrl: vi.fn(async () => "https://github.com/octo/app.git"),
        readDefaultBranch: vi.fn(async () => {
            if (!rules) return null;
            rules.onBranchRead();
            return { name: "main" };
        }),
    } as unknown as GitOps;
    const generations = new CiGenerations();
    const coordinator = new CommitChecksCoordinator(
        gitOps,
        [provider],
        {},
        {
            generations,
            detailService: new CommitCiDetailService({
                persistentCache: new CiDetailPersistentCache(store),
            }),
        },
    );
    return {
        continueFailedScan,
        landPage: () => landPage(),
        failRefresh: (fails: boolean) => (refreshFails = fails),
        // Another window signs in as `next` just before the `nth` account read from now; this
        // window's sign-in generation does not move.
        signInBeforeRead: (nth: number, next: string) => {
            readsBeforeSwitch = nth;
            switchTo = next;
        },
        // This window changes its token, same account, just before the `nth` account read from now.
        changeOwnTokenBeforeRead: (nth: number) => {
            readsBeforeOwnChange = nth;
        },
        detail: (
            force: boolean,
            onScanUpdate?: (detail: CommitCiDetail) => void,
            isCurrent?: () => boolean,
        ) =>
            coordinator.getDetail(
                HASH,
                { force, isCurrent },
                generations.capture("/repo"),
                onScanUpdate,
            ),
    };
}

describe("a scan-stopped message after an account change (#473 item 1)", () => {
    it("#473 item 1: a failed Refresh's view learns its scan stopped when a later save is rejected by an account change", async () => {
        const c = setup();
        // View 1 opens the detail; its scan starts and stays running.
        await c.detail(false, () => {});
        await vi.waitFor(() => expect(c.continueFailedScan).toHaveBeenCalledTimes(1));

        // View 2's Refresh fails: it keeps the shown detail, its scan still running.
        c.failRefresh(true);
        const updates: CommitCiDetail[] = [];
        const kept = await c.detail(true, (update) => updates.push(update));
        expect(kept?.refreshError, "control: view 2's Refresh failed").toBeDefined();
        expect(kept?.runs[0]?.failedScan?.state, "control: view 2 shows the scan running").toBe(
            "running",
        );

        // View 3's Refresh succeeds, but the account changes once its answer passed the fetch's
        // account check (reads 1 and 2) and before the cache's save check (read 3), so the cache
        // rejects the save and stops the scans of the failed Refresh.
        c.failRefresh(false);
        c.signInBeforeRead(3, "admin");
        await c.detail(true, () => {});
        await flush();

        // With no update, view 2 still shows the scan running it was last sent.
        const shown = updates.at(-1)?.runs.map((run) => run.failedScan?.state) ?? ["running"];
        expect(shown, "view 2 is not left on a scan that stopped").not.toContain("running");
    });

    it("#473 item 1: a token change in this window does not leave the failed Refresh's view on the account-changed error once the re-read lands", async () => {
        const c = setup();
        await c.detail(false, () => {});
        await vi.waitFor(() => expect(c.continueFailedScan).toHaveBeenCalledTimes(1));

        c.failRefresh(true);
        const shown: (CommitCiDetail | undefined)[] = [];
        const kept = await c.detail(true, (update) => shown.push(update));
        expect(kept?.runs[0]?.failedScan?.state, "control: view 2 shows the scan running").toBe(
            "running",
        );

        // Another window's sign-in makes the cache reject view 3's save (read 3) and stop view 2's
        // scan; at the stop message's own account check (read 4) this window's token changes
        // (same account), and its invalidation path re-reads view 2.
        c.failRefresh(false);
        c.signInBeforeRead(3, "admin");
        c.changeOwnTokenBeforeRead(4);
        await c.detail(true, () => {});
        const reread = await c.detail(true, (update) => shown.push(update));
        shown.push(reread);
        await flush();

        expect(reread?.hash, "control: the re-read returned a detail").toBe(HASH);
        expect(reread?.error, "control: the re-read landed with the detail").toBeUndefined();
        expect(
            shown.at(-1)?.error,
            "view 2 is not left on the account-changed error after its re-read",
        ).not.toBe("The signed-in account changed during the request.");
        expect(
            shown.filter((each) => each?.error !== undefined),
            "no error-only post reaches view 2 for its own window's sign-in change",
        ).toEqual([]);
    });

    /** Runs twice: as a plain test, so a broken setup or control line turns the suite red, and as
     * `it.fails` with `bugCheck`, so the expected failure can only come from the bug line. */
    const viewClosesDuringRuleRead = async (bugCheck: (shown: CommitCiDetail[]) => void) => {
        let viewOpen = true;
        let closeOnBranchRead = false;
        const c = setup({
            onBranchRead: () => {
                if (!closeOnBranchRead) return;
                viewOpen = false;
                // Another window signs in too, so the update's account check then fails.
                c.signInBeforeRead(1, "admin");
            },
        });
        const shown: CommitCiDetail[] = [];
        await c.detail(
            false,
            (update) => shown.push(update),
            () => viewOpen,
        );
        await vi.waitFor(() => expect(c.continueFailedScan).toHaveBeenCalledTimes(1));

        // The scan's last page lands; the view closes while its update reads the merge rule, and
        // another window signs in at the same time.
        closeOnBranchRead = true;
        c.landPage();
        await flush();

        expect(viewOpen, "control: the view closed during the update's rule read").toBe(false);
        bugCheck(shown);
    };
    it("#504 setup: a view closes while an update reads the merge rule and another window signs in", () =>
        viewClosesDuringRuleRead(() => {}));
    // #504: a view that closed while an update was reading the merge rule is still sent the account-changed message.
    it.fails(
        "#473 item 1: a view that closes while an update reads the merge rule gets no account-changed post",
        () =>
            viewClosesDuringRuleRead((shown) => {
                expect(
                    shown.map((each) => each.error),
                    "a closed view is not told the account changed",
                ).not.toContain("The signed-in account changed during the request.");
            }),
    );
});
