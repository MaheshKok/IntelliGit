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
const LINES = Array.from({ length: 12 }, (_, index) => `line ${index}`).join("\n");

test.use({ scenario: "clean" });

test("compares two commits, shows consecutive commits together and a merge's changes to each parent", async ({
    fixtureWorkspace,
}, testInfo) => {
    test.setTimeout(180_000);
    const { workspace } = fixtureWorkspace;
    const root = workspace.root;
    const git = (args: string[]) => runGitRaw(root, args, workspace.env);
    const write = async (file: string, content: string) => {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), content);
    };
    // main: add lib -> rename lib -> main work -> merge topic (topic branched at rename lib)
    await write("lib/old-name.txt", `${LINES}\n`);
    await git(["add", "--", "lib"]);
    await git(["commit", "-m", "e2e: add lib"]);
    await git(["mv", "lib/old-name.txt", "lib/new-name.txt"]);
    await write("lib/new-name.txt", `${LINES}\nrenamed and edited\n`);
    await git(["add", "-A", "--", "lib"]);
    await git(["commit", "-m", "e2e: rename lib"]);
    await git(["checkout", "-b", "e2e-topic"]);
    await write("docs/topic.md", "topic guide\n");
    await git(["add", "--", "docs"]);
    await git(["commit", "-m", "e2e: topic guide"]);
    await git(["checkout", "main"]);
    await write("main.txt", "main work\n");
    await git(["add", "--", "main.txt"]);
    await git(["commit", "-m", "e2e: main work"]);
    await git(["merge", "--no-ff", "-m", "e2e: merge topic", "e2e-topic"]);
    const short = async (rev: string) => (await git(["rev-parse", "--short", rev])).trim();
    const addLib = await short("HEAD~3");
    const merge = await short("HEAD");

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
        const frame = await view.revealPanel();

        const viewport = frame.getByTestId("commit-list-viewport");
        const commitRow = (subject: string) =>
            viewport.locator(".commit-row").filter({ hasText: subject }).first();
        const pane = frame.getByTestId("commit-info-pane");
        const fileRow = (title: string) => pane.locator(`[role="treeitem"][title="${title}"]`);
        const scope = pane.getByTestId("commit-changes-scope");

        // A merge commit lists its changes against the first parent; the picker switches parents.
        await commitRow("e2e: merge topic").click();
        const parent = pane.getByTestId("commit-parent-select");
        await expect(parent).toHaveValue("1");
        await expect(fileRow("docs/topic.md")).toBeVisible();
        await expect(fileRow("main.txt")).toHaveCount(0);
        await parent.selectOption("2");
        await expect(fileRow("main.txt")).toBeVisible();
        await expect(fileRow("docs/topic.md")).toHaveCount(0);
        await fileRow("main.txt").scrollIntoViewIfNeeded();
        await expect(fileRow("main.txt")).toContainText("+1");
        await page.screenshot({ path: testInfo.outputPath("changes-to-parent-2.png") });

        // Compare Versions of two commits that are not one line: the files between them.
        await commitRow("e2e: add lib").click();
        await commitRow("e2e: merge topic").click({ modifiers: ["ControlOrMeta"] });
        await commitRow("e2e: merge topic").click({ button: "right" });
        await frame.getByRole("menuitem", { name: "Compare Versions", exact: true }).click();
        await expect(scope).toContainText(`Changes between ${addLib} and ${merge}`);
        const renamed = fileRow("lib/old-name.txt → lib/new-name.txt");
        await expect(renamed).toBeVisible();
        await expect(fileRow("docs/topic.md")).toBeVisible();
        await expect(fileRow("main.txt")).toBeVisible();
        // Line counts load for rows on screen; the short panel shows only the first rows.
        await renamed.scrollIntoViewIfNeeded();
        await expect(renamed).toContainText("+1");
        await page.screenshot({ path: testInfo.outputPath("compare-versions.png") });

        await renamed.dblclick();
        const diff = await view.revealDiffViewer();
        await expect(diff.getByTestId("diff-pane-left")).toContainText("line 11");
        await expect(diff.getByTestId("diff-pane-right")).toContainText("renamed and edited");

        // Two consecutive commits show their changes together (#525).
        const log = await view.revealPanel();
        const logRow = (subject: string) =>
            log
                .getByTestId("commit-list-viewport")
                .locator(".commit-row")
                .filter({ hasText: subject })
                .first();
        await logRow("e2e: rename lib").click();
        await logRow("e2e: add lib").click({ modifiers: ["ControlOrMeta"] });
        const combinedPane = log.getByTestId("commit-info-pane");
        await expect(combinedPane.getByTestId("commit-changes-scope")).toContainText(
            "Combined changes of 2 commits",
        );
        await expect(
            combinedPane.locator('[role="treeitem"][title="lib/new-name.txt"]'),
        ).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("combined-changes.png") });
    } finally {
        await app.close();
    }
});
