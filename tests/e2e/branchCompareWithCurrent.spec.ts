import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, test } from "./fixtureWorkspace";
import { waitForE2eChannelReady } from "./controlChannelClient";
import {
    dismissFirstRunDialogs,
    launchFixtureWorkspace,
} from "./hostFixtures/electronLaunchHelpers";
import { resolveVSCodeExecutable } from "./hostFixtures/resolveVSCodeExecutable";
import { IntelliGitView } from "./pageObjects/intelliGitView";
import { Workbench } from "./pageObjects/workbench";

const REPO_ROOT = path.resolve(__dirname, "../..");
/** More than one 500-commit page, so the second page is read from the comparison's listing. */
const BULK_COMMITS = 650;

test.use({ scenario: "clean" });

test("Compare with Current lists each side's own commits, pages, swaps and closes", async ({
    fixtureWorkspace,
}, testInfo) => {
    test.setTimeout(180_000);
    const { workspace } = fixtureWorkspace;
    const git = (args: string[], input?: string): string =>
        execFileSync("git", args, {
            cwd: workspace.root,
            env: workspace.env,
            encoding: "utf8",
            ...(input === undefined ? {} : { input }),
        });
    // `bulk` grows 650 empty commits on top of `main`, and `main` gets one of its own.
    const lines: string[] = [];
    for (let index = 0; index < BULK_COMMITS; index += 1) {
        const message = `bulk ${index}`;
        lines.push(
            "commit refs/heads/bulk",
            `committer E2E <e2e@example.test> ${1_800_000_000 + index * 60} +0000`,
            `data ${message.length}`,
            message,
            ...(index === 0 ? ["from refs/heads/main^0"] : []),
            "",
        );
    }
    git(["fast-import", "--quiet"], `${lines.join("\n")}\n`);
    git(["commit", "--allow-empty", "-m", "main only"]);

    const app = await launchFixtureWorkspace({
        executablePath: await resolveVSCodeExecutable(REPO_ROOT),
        repoRoot: REPO_ROOT,
        workspace,
        channelDir: fixtureWorkspace.channelDir,
        timeout: 60_000,
    });
    try {
        const page = await app.firstWindow();
        await page.waitForLoadState("domcontentloaded");
        await dismissFirstRunDialogs(page);
        await waitForE2eChannelReady(fixtureWorkspace.channelDir);
        await new Workbench(page).runCommand("IntelliGit: Show Git Log");
        const frame = await new IntelliGitView(page).revealPanel();

        await frame
            .locator(".branch-row")
            .filter({ has: frame.getByText("bulk", { exact: true }) })
            .first()
            .click({ button: "right" });
        await frame.getByRole("menuitem", { name: "Compare with 'main'", exact: true }).click();

        const banner = frame.getByTestId("commit-compare-banner");
        const viewport = frame.getByTestId("commit-list-viewport");
        const rowText = (text: string) => viewport.getByText(text, { exact: true });
        await expect(banner).toBeVisible();
        await expect(banner).toContainText("Commits in 'bulk' not in 'main'");
        await expect(frame.getByTestId("commit-compare-count")).toHaveText(
            `${BULK_COMMITS} commits`,
        );
        await expect(rowText("bulk 649")).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("compare-open.png") });

        // Scrolling to the end asks for the second page, which comes from the listing.
        await expect(async () => {
            await viewport.evaluate((element) => {
                element.scrollTop = element.scrollHeight;
            });
            await expect(rowText("bulk 0")).toBeVisible({
                timeout: 1_000,
            });
        }).toPass({ timeout: 30_000 });

        await banner.getByRole("button", { name: "Swap Branches" }).click();
        await expect(banner).toContainText("Commits in 'main' not in 'bulk'");
        await expect(frame.getByTestId("commit-compare-count")).toHaveText("1 commit");
        await expect(rowText("main only")).toBeVisible();
        await expect(rowText("bulk 649")).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath("compare-swapped.png") });

        await banner.getByRole("button", { name: "Close Comparison" }).click();
        await expect(frame.getByTestId("commit-compare-banner")).toHaveCount(0);
        // The scope label is back in the filter bar (a narrow list may squeeze it out of view).
        await expect(frame.getByTestId("commit-branch-scope")).toHaveCount(1);
        await expect(rowText("bulk 649")).toBeVisible();
    } finally {
        await app.close();
    }
});
