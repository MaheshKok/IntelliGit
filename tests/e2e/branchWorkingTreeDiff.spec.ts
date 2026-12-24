import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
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

test.use({ scenario: "clean" });

test("lists a branch's differences from the working tree, swaps them and opens one", async ({
    fixtureWorkspace,
}, testInfo) => {
    test.setTimeout(150_000);
    const { workspace } = fixtureWorkspace;
    const root = workspace.root;
    const git = (args: string[]) => runGitRaw(root, args, workspace.env);
    const write = async (file: string, content: string) => {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), content);
    };
    await write("compare/shared.txt", "base version\n");
    await git(["add", "--", "compare"]);
    await git(["commit", "-m", "Shared base"]);
    await git(["checkout", "-b", "compare-target"]);
    await write("compare/only-on-branch.txt", "branch only\n");
    await write("compare/shared.txt", "branch version\n");
    await git(["add", "--", "compare"]);
    await git(["commit", "-m", "Branch to compare"]);
    await git(["checkout", "main"]);
    await write("compare/shared.txt", "working tree version\n");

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
        const view = new IntelliGitView(page);
        const graph = await view.revealPanel();
        await graph
            .locator(".branch-row")
            .filter({ has: graph.getByText("compare-target", { exact: true }) })
            .first()
            .click({ button: "right" });
        await graph
            .getByRole("menuitem", { name: "Show Diff with Working Tree", exact: true })
            .click();

        const frame = await view.revealBranchWorkingTreeDiff();
        const direction = frame.getByTestId("worktree-diff-direction");
        await expect(direction).toHaveText("'compare-target' → Working Tree");
        const row = (file: string) => frame.locator(`[data-worktree-diff-path="${file}"]`);
        await expect(row("compare/only-on-branch.txt")).toBeVisible();
        await expect(row("compare/shared.txt")).toBeVisible();
        await expect(row("compare/only-on-branch.txt")).toContainText("D");
        await expect(row("compare/shared.txt")).toContainText("M");
        await expect(row("compare/shared.txt")).toContainText("+1");
        await expect(row("compare/shared.txt")).toContainText("-1");
        await page.screenshot({ path: testInfo.outputPath("branch-working-tree-diff.png") });

        await frame.getByRole("button", { name: "Swap Sides", exact: true }).click();
        await expect(direction).toHaveText("Working Tree → 'compare-target'");
        await expect(row("compare/only-on-branch.txt")).toContainText("A");

        // A plain save refreshes from status; staging refreshes the branch ↔ index side too.
        await write("topic.txt", "edited in the working tree\n");
        await expect(row("topic.txt")).toBeVisible({ timeout: 15_000 });
        await write("compare/late.txt", "late\n");
        await git(["add", "--", "compare/late.txt"]);
        await expect(row("compare/late.txt")).toBeVisible({ timeout: 15_000 });

        await row("compare/shared.txt").dblclick();
        const diff = await view.revealDiffViewer();
        await expect(diff.getByTestId("diff-pane-left")).toContainText("working tree version");
        await expect(diff.getByTestId("diff-pane-right")).toContainText("branch version");
    } finally {
        await app.close();
    }
});
