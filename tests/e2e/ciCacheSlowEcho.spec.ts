// Regression spec for the CI caches' slow echo: VS Code can replace the extension host's whole
// globalState copy with an older one, and a write made in that window saves the old copy for
// good. The trials run inside the extension (src/e2e/ciCacheEcho.ts) through real CI store
// instances over the memento production picks, so this spec follows production's choice.
import path from "node:path";
import { expect, test } from "./fixtureWorkspace";
import { E2eControlChannelClient, waitForE2eChannelReady } from "./controlChannelClient";
import {
    dismissFirstRunDialogs,
    launchFixtureWorkspace,
} from "./hostFixtures/electronLaunchHelpers";
import { resolveVSCodeExecutable } from "./hostFixtures/resolveVSCodeExecutable";
import { CI_CACHE_ECHO_TRIGGER_KEY } from "../../src/e2e/allowlist";
import type { CiCacheEchoSummary } from "../../src/e2e/ciCacheEcho";

const REPO_ROOT = path.resolve(__dirname, "../..");
/** G9's 200 ms arm lost 15 of 24 lasting trials, against 4 of 24 at 150 ms and 0 of 24 at 100 ms. */
const DELAY_MS = 200;
/** At G9's worst 200 ms run (2 of 6 lost), all 16 trials survive with probability about 0.15%. */
const TRIALS = 16;
/** Over twice the trials' run time (16 trials of about 3.24 s each, about 52 s). */
const TRIALS_TIMEOUT_MS = 120_000;
/** As the G9 probe's launch. */
const LAUNCH_TIMEOUT_MS = 60_000;

test.describe("CI cache slow echo", () => {
    test.use({ scenario: "clean" });

    test("CI cache writes 100-200 ms apart keep their values", async ({
        fixtureWorkspace,
    }, testInfo) => {
        test.setTimeout(240_000);
        const app = await launchFixtureWorkspace({
            executablePath: await resolveVSCodeExecutable(REPO_ROOT),
            repoRoot: REPO_ROOT,
            workspace: fixtureWorkspace.workspace,
            channelDir: fixtureWorkspace.channelDir,
            timeout: LAUNCH_TIMEOUT_MS,
        });
        try {
            const page = await app.firstWindow();
            await dismissFirstRunDialogs(page);
            await waitForE2eChannelReady(fixtureWorkspace.channelDir);
            // The trials outlast the client's default 30 s response wait.
            const response = await new E2eControlChannelClient(fixtureWorkspace.channelDir, {
                responseTimeoutMs: TRIALS_TIMEOUT_MS,
            }).request({
                store: "memento",
                scope: "workspace",
                operation: "seed",
                key: CI_CACHE_ECHO_TRIGGER_KEY,
                value: {
                    run: `r${testInfo.repeatEachIndex}`,
                    delays: [DELAY_MS],
                    perDelay: TRIALS,
                },
            });
            expect(response.ok, JSON.stringify(response)).toBe(true);
            const summary = (response as { result: { value: CiCacheEchoSummary } }).result.value;
            console.log(
                `CI-CACHE-ECHO run=${testInfo.repeatEachIndex} trials=${summary.trials} ` +
                    `staleAtC=${summary.staleAtC} losses=${summary.losses.length}`,
            );

            expect(summary.trials).toBe(TRIALS);
            expect(summary.losses).toEqual([]);
        } finally {
            await app.close();
        }
    });
});
