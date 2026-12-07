// Regression spec for VS Code's globalState echo: the extension host's whole globalState copy
// is replaced by every main-thread echo, so a write that starts before an earlier write's echo
// lands can be rolled back. The trials run inside the extension (src/e2e/globalStateEcho.ts)
// through the context its own code receives.
import path from "node:path";
import { expect, test } from "./fixtureWorkspace";
import { E2eControlChannelClient, waitForE2eChannelReady } from "./controlChannelClient";
import {
    dismissFirstRunDialogs,
    launchFixtureWorkspace,
} from "./hostFixtures/electronLaunchHelpers";
import { resolveVSCodeExecutable } from "./hostFixtures/resolveVSCodeExecutable";
import type { GlobalStateEchoSummary } from "../../src/e2e/globalStateEcho";

const REPO_ROOT = path.resolve(__dirname, "../..");
/** Gaps between writes, in ms: 0 lands writes inside one echo, 25 lands them across several. */
const DELAYS = [0, 1, 2, 5, 10, 25];
/**
 * 75 s above the old 240 s for the 73.2 s of echo quiet time the trials now wait; leaves a minute
 * of the 375 s test budget for launching and closing VS Code.
 */
const TRIALS_TIMEOUT_MS = 315_000;

test.describe("globalState echo", () => {
    test.use({ scenario: "clean" });

    test("a newer globalState write is never rolled back by an older echo", async ({
        fixtureWorkspace,
    }, testInfo) => {
        test.setTimeout(375_000);
        const app = await launchFixtureWorkspace({
            executablePath: await resolveVSCodeExecutable(REPO_ROOT),
            repoRoot: REPO_ROOT,
            workspace: fixtureWorkspace.workspace,
            channelDir: fixtureWorkspace.channelDir,
            timeout: 60_000,
        });
        try {
            const page = await app.firstWindow();
            await dismissFirstRunDialogs(page);
            await waitForE2eChannelReady(fixtureWorkspace.channelDir);
            // The trials can outlast the client's default 30 s response wait on a busy runner.
            const response = await new E2eControlChannelClient(fixtureWorkspace.channelDir, {
                responseTimeoutMs: TRIALS_TIMEOUT_MS,
            }).request({
                store: "memento",
                scope: "global",
                operation: "seed",
                // An unlisted or misspelt key fails the request: the allowlist checks it.
                key: "intelligit.e2e.globalStateEcho",
                value: { run: `r${testInfo.repeatEachIndex}`, delays: DELAYS, perDelay: 4 },
            });
            expect(response.ok, JSON.stringify(response)).toBe(true);
            const summary = (response as { result: { value: GlobalStateEchoSummary } }).result
                .value;
            const echoed = summary.globalReverts.filter((r) => r.earlierWrite);
            console.log(
                `GLOBAL-STATE-ECHO run=${testInfo.repeatEachIndex} trials=${summary.trials} ` +
                    `echoReverts=${echoed.length} otherReverts=${summary.globalReverts.length - echoed.length} ` +
                    `workspaceReverts=${summary.workspaceReverts.length}`,
            );

            expect(summary.refreshErrors, "the refresh command failed").toEqual([]);
            expect(
                summary.workspaceReverts,
                "workspaceState, which VS Code never echoes, lost a write: the trials are broken",
            ).toEqual([]);
            expect(
                echoed,
                "an older echo rolled a newer globalState write back to a value this test wrote earlier",
            ).toEqual([]);
            expect(summary.globalReverts, "a globalState write was lost").toEqual([]);
        } finally {
            await app.close();
        }
    });
});
