import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FrameLocator } from "@playwright/test";
import { runGitRaw } from "../fixtures/repo/gitRun";
import { waitForE2eChannelReady } from "./controlChannelClient";
import { expect, test } from "./fixtureWorkspace";
import {
    dismissFirstRunDialogs,
    launchFixtureWorkspace,
} from "./hostFixtures/electronLaunchHelpers";
import { resolveVSCodeExecutable } from "./hostFixtures/resolveVSCodeExecutable";
import { IntelliGitView } from "./pageObjects/intelliGitView";
import { Workbench } from "./pageObjects/workbench";

const REPO_ROOT = path.resolve(__dirname, "../..");
const LONG_FILE = Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n") + "\n";

test.use({ scenario: "clean" });

/** Opens Compare with 'main' for `files-feature` from the branch tree of `frame`. */
async function compareWithMain(frame: FrameLocator): Promise<void> {
    await frame
        .locator(".branch-row")
        .filter({ has: frame.getByText("files-feature", { exact: true }) })
        .first()
        .click({ button: "right" });
    await frame.getByRole("menuitem", { name: "Compare with 'main'", exact: true }).click();
    await expect(frame.getByTestId("commit-compare-banner")).toBeVisible();
}

/** The Files view's rows, the selected branch's changes since the merge base. */
async function expectFeatureFiles(frame: FrameLocator): Promise<void> {
    const banner = frame.getByTestId("commit-compare-banner");
    await banner.getByRole("tab", { name: "Files", exact: true }).click();
    await expect(banner.getByRole("tab", { name: "Files", exact: true })).toHaveAttribute(
        "aria-selected",
        "true",
    );
    const files = frame.getByTestId("commit-compare-files");
    const row = (file: string) => files.locator(`[data-compare-file-path="${file}"]`);
    await expect(frame.getByTestId("commit-compare-files-summary")).toContainText("3 files");
    await expect(row("compare/added.txt")).toContainText("A");
    await expect(row("compare/new-name.txt")).toContainText("R");
    await expect(row("compare/shared.txt")).toContainText("M");
    // Line counts are read for rows in view.
    await row("compare/shared.txt").scrollIntoViewIfNeeded();
    await expect(row("compare/shared.txt")).toContainText("+1");
    await expect(row("compare/shared.txt")).toContainText("-1");
    // main's own change is not one of the selected branch's changes.
    await expect(row("compare/main-only.txt")).toHaveCount(0);
}

test("Compare with Current lists the changed files, swaps them and opens a file's diff", async ({
    fixtureWorkspace,
}, testInfo) => {
    test.setTimeout(180_000);
    const root = fixtureWorkspace.workspace.root;
    const git = (args: string[]) => runGitRaw(root, args, fixtureWorkspace.workspace.env);
    const write = async (file: string, content: string) => {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), content);
    };
    await write("compare/shared.txt", "base version\n");
    await write("compare/old-name.txt", LONG_FILE);
    await git(["add", "--", "compare"]);
    await git(["commit", "-m", "Compare base"]);
    await git(["checkout", "-b", "files-feature"]);
    await git(["mv", "compare/old-name.txt", "compare/new-name.txt"]);
    await write("compare/new-name.txt", `${LONG_FILE}renamed and edited\n`);
    await write("compare/shared.txt", "feature version\n");
    await write("compare/added.txt", "added on the branch\n");
    await git(["add", "--", "compare"]);
    await git(["commit", "-m", "Feature changes"]);
    await git(["checkout", "main"]);
    await write("compare/main-only.txt", "main only\n");
    await git(["add", "--", "compare"]);
    await git(["commit", "-m", "Main only change"]);

    const app = await launchFixtureWorkspace({
        executablePath: await resolveVSCodeExecutable(REPO_ROOT),
        repoRoot: REPO_ROOT,
        workspace: fixtureWorkspace.workspace,
        channelDir: fixtureWorkspace.channelDir,
        timeout: 60_000,
    });
    try {
        const page = await app.firstWindow();
        await page.waitForLoadState("domcontentloaded");
        await dismissFirstRunDialogs(page);
        await waitForE2eChannelReady(fixtureWorkspace.channelDir);
        // The window CI runs in, where the side bars leave the IntelliGit tab little width.
        const hostWindow = await app.browserWindow(page);
        await hostWindow.evaluate((browserWindow) => browserWindow.setContentSize(1280, 900));
        await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(1280);
        const workbench = new Workbench(page);
        await workbench.runCommand("IntelliGit: Show Git Log");
        const view = new IntelliGitView(page);
        const frame = await view.revealPanel();
        // On macOS the newly opened graph can swallow the command palette shortcut.
        await page.getByRole("button", { name: "Maximize Panel", exact: true }).click();
        await compareWithMain(frame);
        const banner = frame.getByTestId("commit-compare-banner");
        await expect(banner).toHaveAttribute("data-compare-view", "log");
        await expect(
            frame.getByTestId("commit-list-viewport").getByText("Feature changes"),
        ).toBeVisible();

        await expectFeatureFiles(frame);
        await page.screenshot({ path: testInfo.outputPath("compare-files.png") });

        // Swap lists main's own change since the same merge base.
        await banner.getByRole("button", { name: "Swap Branches" }).click();
        const files = frame.getByTestId("commit-compare-files");
        await expect(
            files.locator('[data-compare-file-path="compare/main-only.txt"]'),
        ).toContainText("A");
        await expect(files.locator('[data-compare-file-path="compare/shared.txt"]')).toHaveCount(0);
        await banner.getByRole("button", { name: "Swap Branches" }).click();

        await files.locator('[data-compare-file-path="compare/shared.txt"]').dblclick();
        const diff = await view.revealDiffViewer();
        await expect(diff.getByTestId("diff-pane-left")).toContainText("base version");
        await expect(diff.getByTestId("diff-pane-right")).toContainText("feature version");
        await page.screenshot({ path: testInfo.outputPath("compare-files-diff.png") });

        const graph = await view.revealPanel();
        const graphBanner = graph.getByTestId("commit-compare-banner");
        await graphBanner.getByRole("tab", { name: "Log", exact: true }).click();
        await expect(graph.getByTestId("commit-compare-files")).toHaveCount(0);
        await expect(
            graph.getByTestId("commit-list-viewport").getByText("Feature changes"),
        ).toBeVisible();

        // The IntelliGit tab has its own comparison with the same Files view. It drops its branch
        // column below about 668 px, so the side bars (Explorer, Chat) give the editor the width.
        for (const name of [/^Toggle Primary Side Bar/, /^Toggle Secondary Side Bar/]) {
            const toggle = page.getByRole("button", { name });
            if ((await toggle.getAttribute("aria-pressed")) === "true") await toggle.click();
        }
        await workbench.runCommand("IntelliGit: Undock...");
        await page.getByRole("option", { name: /^Undock in Editor Tab/ }).click();
        const undocked = await view.revealUndocked();
        await expect(undocked.getByTestId("undocked-branch-section")).toBeVisible();
        await compareWithMain(undocked);
        await expectFeatureFiles(undocked);
    } finally {
        await app.close();
    }
});
