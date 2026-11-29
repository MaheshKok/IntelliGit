import { describe, expect, it, vi } from "vitest";
import type { GitOps } from "../../../../src/git/operations";
import type { CommitChecksSnapshot } from "../../../../src/types";
import type {
    CommitChecksProvider,
    HostMap,
    ProviderRepoRef,
} from "../../../../src/services/commitChecks/types";

vi.mock("vscode", () => ({
    l10n: { t: (message: string) => message },
}));

import { CommitChecksCoordinator } from "../../../../src/services/commitChecks/coordinator";

const HASH = "abc1234";

function coordinatorWith(getChecks: CommitChecksProvider["getChecks"]): CommitChecksCoordinator {
    const gitOps = {
        getRemotes: vi.fn(async () => ["origin"]),
        getRemoteUrl: vi.fn(async () => "git@github.com:owner/repo.git"),
    } as unknown as GitOps;
    const provider: CommitChecksProvider = {
        id: "github",
        match: (_url: string, _hostMap: HostMap): ProviderRepoRef => ({ host: "github.com" }),
        keyFor: (ref: ProviderRepoRef) => `github:${ref.host}`,
        getChecks,
    };
    return new CommitChecksCoordinator(gitOps, [provider]);
}

function success(): CommitChecksSnapshot {
    return { hash: HASH, state: "success", summary: "success", items: [] };
}

describe("CommitChecksCoordinator.getChecks caller liveness (#449 item 3)", () => {
    it("returns the no-badge snapshot when the caller goes stale during the provider request", async () => {
        let current = true;
        const coordinator = coordinatorWith(async () => {
            current = false;
            return success();
        });

        const result = await coordinator.getChecks(HASH, { isCurrent: () => current });

        expect(
            result.state,
            "a caller that went stale while the request ran must get the no-badge snapshot",
        ).toBe("none");
    });

    it("returns the provider's snapshot while the caller stays current", async () => {
        const coordinator = coordinatorWith(async () => success());

        const result = await coordinator.getChecks(HASH, { isCurrent: () => true });

        expect(result.state, "a caller that stays current must get the answer").toBe("success");
    });
});
