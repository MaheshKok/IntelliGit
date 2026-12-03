// Issue #499 items 2 and 5: when the coordinator's detail reply is read again. Item 2: this
// window's own invalidate() while the reply waits for the merge-rule read. Item 5: a re-read
// that joins another caller's fetch which then stops keeps the one re-read budget.

import { describe, expect, it, vi } from "vitest";
import type { CiJob, CiRun, CommitCiDetailData } from "../../../../src/types";
import type { GitOps } from "../../../../src/git/operations";
import type { CommitChecksProvider } from "../../../../src/services/commitChecks/types";
import { CiGenerations } from "../../../../src/services/commitChecks/ciGenerations";
import {
    ACCOUNT_ATTEMPTS,
    CommitChecksCoordinator,
} from "../../../../src/services/commitChecks/coordinator";
import type { RequiredChecks } from "../../../../src/services/commitChecks/requiredChecks";
import { CommitCiDetailService } from "../../../../src/services/commitChecks/detailService";
import { NO_CI_CAPABILITIES } from "../../../../src/shared/ci/capabilities";

// The coordinator's messages go through VS Code's l10n.
vi.mock("vscode", () => ({
    l10n: { t: (message: string) => message },
}));

const HASH = "abc1234";
const REPO = "/repo";

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function job(overrides: Partial<CiJob> = {}): CiJob {
    return {
        id: "100",
        logicalId: "pipe\0test",
        name: "test",
        checkName: "test",
        state: "failure",
        steps: [],
        ...overrides,
    };
}

function run(overrides: Partial<CiRun> = {}): CiRun {
    return {
        id: "77",
        name: "ci",
        state: "failure",
        attempt: 1,
        jobs: [job()],
        jobsCoverage: "full",
        ...overrides,
    };
}

function detail(runs: CiRun[], overrides: Partial<CommitCiDetailData> = {}): CommitCiDetailData {
    return {
        hash: HASH,
        provider: "github",
        complete: true,
        outcome: "failure",
        runs,
        runsCoverage: "full",
        otherChecks: [],
        otherChecksCoverage: "full",
        ...overrides,
    };
}

const OLD_DETAIL = detail([run()]);
const NEW_DETAIL = detail([run({ state: "success", jobs: [job({ state: "success" })] })], {
    outcome: "success",
});
/** A detail with a job still going: the coordinator looks up its usual duration. */
const RUNNING_DETAIL = detail([run({ state: "running", jobs: [job({ state: "running" })] })], {
    complete: false,
    outcome: "pending",
});

function setUp(
    getDetail: CommitChecksProvider["getDetail"],
    getRequiredChecks: () => Promise<RequiredChecks>,
    accountKey?: CommitChecksProvider["accountKey"],
) {
    const provider: CommitChecksProvider = {
        id: "github",
        capabilities: { ...NO_CI_CAPABILITIES, requiredChecks: true, usualDuration: true },
        match: () => ({ host: "github.com", owner: "o", repo: "r" }),
        keyFor: () => "github:github.com:o/r",
        accountKey,
        getChecks: vi.fn(),
        getDetail,
        getRequiredChecks: vi.fn(getRequiredChecks),
        getUsualDuration: vi.fn(async () => undefined),
    };
    const gitOps = {
        getRemotes: vi.fn(async () => ["origin"]),
        getRemoteUrl: vi.fn(async () => "https://github.com/o/r.git"),
        readDefaultBranch: vi.fn(async () => ({ name: "main" })),
    } as unknown as GitOps;
    const generations = new CiGenerations();
    const details = new CommitCiDetailService();
    const coordinator = new CommitChecksCoordinator(
        gitOps,
        [provider],
        {},
        { detailService: details, generations },
    );
    return { coordinator, details, generations };
}

describe("issue #499 item 2: this window's invalidate() while the merge rule is read", () => {
    it("reads the detail again instead of sending the invalidated one as current", async () => {
        const rule = deferred();
        const getDetail = vi
            .fn<() => Promise<CommitCiDetailData>>()
            .mockResolvedValueOnce(OLD_DETAIL)
            .mockResolvedValue(NEW_DETAIL);
        const { coordinator, details, generations } = setUp(getDetail, async () => {
            await rule.promise;
            return { status: "known", names: ["test"] };
        });
        // The detail read finishes first; only the merge-rule read spans the invalidate().
        const detailRead = deferred();
        const read = details.getOrFetch.bind(details);
        vi.spyOn(details, "getOrFetch").mockImplementation(async (...args) => {
            const served = await read(...args);
            detailRead.resolve();
            return served;
        });

        const reply = coordinator.getDetail(HASH, {}, generations.capture(REPO));
        await detailRead.promise;
        // This window's Refresh drops the commit's detail.
        await coordinator.invalidate(HASH);
        rule.resolve();

        expect(
            (await reply)?.outcome,
            "a reply whose detail this window invalidated during the merge-rule read must not carry that detail",
        ).toBe("success");
        expect(getDetail, "the detail is fetched again after the invalidate").toHaveBeenCalledTimes(
            2,
        );
    });

    it("reads the detail again when the invalidate() lands during the last account check", async () => {
        const checking = deferred();
        const checked = deferred();
        let holdNextCheck = false;
        const accountKey = async (): Promise<string> => {
            if (holdNextCheck) {
                holdNextCheck = false;
                checking.resolve();
                await checked.promise;
            }
            return "account";
        };
        const getDetail = vi
            .fn<() => Promise<CommitCiDetailData>>()
            .mockResolvedValueOnce(OLD_DETAIL)
            .mockResolvedValue(NEW_DETAIL);
        const { coordinator, details, generations } = setUp(
            getDetail,
            async () => ({ status: "known", names: ["test"] }),
            accountKey,
        );
        // The account is read once more after the reply is built; Refresh lands then.
        const servable = details.isStillServable.bind(details);
        vi.spyOn(details, "isStillServable").mockImplementationOnce((entry) => {
            holdNextCheck = true;
            return servable(entry);
        });

        const reply = coordinator.getDetail(HASH, {}, generations.capture(REPO));
        await checking.promise;
        await coordinator.invalidate(HASH);
        checked.resolve();

        expect(
            (await reply)?.outcome,
            "a reply whose detail this window invalidated during the last account check must not carry that detail",
        ).toBe("success");
    });

    it("sends the account-change answer, not a re-read, once every account try has ended", async () => {
        let account = 0;
        let switchNext = false;
        // Each try's last account read sees another account: the sign-in changed every time.
        const accountKey = async (): Promise<string> => {
            if (switchNext) {
                switchNext = false;
                account += 1;
            }
            return `account-${account}`;
        };
        const getDetail = vi.fn<() => Promise<CommitCiDetailData>>().mockResolvedValue(OLD_DETAIL);
        const { coordinator, details, generations } = setUp(
            getDetail,
            async () => ({ status: "known", names: ["test"] }),
            accountKey,
        );
        let checks = 0;
        vi.spyOn(details, "isStillServable").mockImplementation(() => {
            checks += 1;
            if (checks > ACCOUNT_ATTEMPTS) return false;
            switchNext = true;
            return true;
        });

        await coordinator.getDetail(HASH, {}, generations.capture(REPO));

        expect(
            getDetail,
            "the account-change answer ends the read: an earlier try's detail starts no new one",
        ).toHaveBeenCalledTimes(ACCOUNT_ATTEMPTS);
    });
});

describe("issue #499 item 5: a re-read that joins another caller's fetch which then stops", () => {
    it("reads once more under the same budget: never a fresh re-read, never no read", async () => {
        const otherFetch = deferred();
        const otherFetchStarted = deferred();
        const getDetail = vi
            .fn<() => Promise<CommitCiDetailData>>()
            // Caller Y's first read.
            .mockResolvedValueOnce(OLD_DETAIL)
            // Caller X's fetch, which Y's re-read joins.
            .mockImplementationOnce(async () => {
                otherFetchStarted.resolve();
                await otherFetch.promise;
                return RUNNING_DETAIL;
            })
            .mockResolvedValue(NEW_DETAIL);
        const { coordinator, details, generations } = setUp(getDetail, async () => ({
            status: "known",
            names: ["test"],
        }));
        // Every read of Y comes back outdated, as when another window re-runs during each.
        vi.spyOn(details, "isStillServable").mockReturnValue(false);
        let xLive = true;
        const yLive = (): boolean => true;
        let yReads = 0;
        let xReply: Promise<unknown> | undefined;
        const read = details.getOrFetch.bind(details);
        vi.spyOn(details, "getOrFetch").mockImplementation((...args) => {
            if ((args[3] as { isCurrent?: unknown }).isCurrent !== yLive) return read(...args);
            yReads += 1;
            if (yReads !== 2) return read(...args);
            // Y's re-read: X's forced fetch is running, so Y joins it; then X goes stale.
            return (async () => {
                xReply = coordinator.getDetail(
                    HASH,
                    { force: true, isCurrent: () => xLive },
                    generations.capture(REPO),
                );
                await otherFetchStarted.promise;
                const joined = read(...args);
                xLive = false;
                otherFetch.resolve();
                return joined;
            })();
        });

        const reply = await coordinator.getDetail(
            HASH,
            { force: true, isCurrent: yLive },
            generations.capture(REPO),
        );
        await xReply;

        expect(
            reply?.mayBeOld,
            "a caller whose joined fetch stopped must read again itself and send that answer marked",
        ).toBe(true);
        expect(
            yReads,
            "the read after the stopped join keeps the one re-read already used: three reads, not four",
        ).toBe(3);
    });
});
