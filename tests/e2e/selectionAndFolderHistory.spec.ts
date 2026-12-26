import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "./fixtureWorkspace";
import { waitForE2eChannelReady } from "./controlChannelClient";
import {
    dismissFirstRunDialogs,
    launchFixtureWorkspace,
} from "./hostFixtures/electronLaunchHelpers";
import { resolveVSCodeExecutable } from "./hostFixtures/resolveVSCodeExecutable";
import { IntelliGitView } from "./pageObjects/intelliGitView";

type Workspace = Parameters<typeof launchFixtureWorkspace>[0]["workspace"];

/** Writes and commits only the named files, leaving the scenario's own changes alone. */
async function commit(
    workspace: Workspace,
    files: Record<string, string>,
    subject: string,
): Promise<void> {
    const gitOptions = { cwd: workspace.root, env: workspace.env };
    for (const [file, text] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(workspace.root, file)), { recursive: true });
        await writeFile(path.join(workspace.root, file), text);
        execFileSync("git", ["add", file], gitOptions);
    }
    execFileSync("git", ["commit", "--only", ...Object.keys(files), "-m", subject], gitOptions);
}

/** Starts VS Code on the fixture and runs `body` with its first window. */
async function withVSCode(
    fixture: { workspace: Workspace; channelDir: string },
    body: (app: ElectronApplication, page: Page) => Promise<void>,
): Promise<void> {
    const repoRoot = path.resolve(__dirname, "../..");
    const app = await launchFixtureWorkspace({
        executablePath: await resolveVSCodeExecutable(repoRoot),
        repoRoot,
        workspace: fixture.workspace,
        channelDir: fixture.channelDir,
        timeout: 60_000,
    });
    try {
        const page = await app.firstWindow();
        await page.waitForLoadState("domcontentloaded");
        await dismissFirstRunDialogs(page);
        await waitForE2eChannelReady(fixture.channelDir);
        await body(app, page);
    } finally {
        // Auxiliary VS Code windows can hold graceful context shutdown open after assertions.
        app.process().kill("SIGTERM");
        await app.close();
    }
}

/** Opens a workspace file through Quick Open, which also reveals it in the Explorer. */
async function quickOpen(page: Page, file: string): Promise<void> {
    await page.keyboard.press(`${process.platform === "darwin" ? "Meta" : "Control"}+P`);
    const input = page.locator(".quick-input-widget .quick-input-box input").first();
    await expect(input).toBeVisible();
    await input.fill(file);
    await page
        .getByRole("option")
        .filter({ hasText: path.basename(file) })
        .first()
        .click();
    await expect(input).toBeHidden();
}

/** Clicks an IntelliGit context-menu action and returns the history window it moves into. */
async function openHistoryWindow(app: ElectronApplication, page: Page, action: string) {
    await page.getByRole("menuitem", { name: "IntelliGit", exact: true }).hover();
    const item = page.getByRole("menuitem", { name: new RegExp(`^${action}(?:$|\\s)`) });
    await expect(item).toBeVisible();
    const nextWindow = app.waitForEvent("window", { timeout: 30_000 });
    // A click right after the submenu opens can be swallowed; the hovered item runs on Enter.
    await item.hover();
    await item.press("Enter");
    const historyWindow = await nextWindow.catch(async (error: unknown) => {
        await page.screenshot({ path: test.info().outputPath("history-open-failure.png") });
        console.log(
            "History windows:",
            await app.evaluate(({ BrowserWindow }) =>
                BrowserWindow.getAllWindows().map((window: { getTitle(): string }) =>
                    window.getTitle(),
                ),
            ),
        );
        throw error;
    });
    await historyWindow.waitForLoadState("domcontentloaded");
    const frame = await new IntelliGitView(historyWindow).revealFileHistory();
    await expect(frame.locator(".file-history")).toBeVisible({ timeout: 30_000 });
    return { historyWindow, frame };
}

test.use({ scenario: "dirty" });

test("shows only the commits that changed the selected lines, with each commit's line diff", async ({
    fixtureWorkspace,
}, testInfo) => {
    const workspace = fixtureWorkspace.workspace;
    const body = (three: string) =>
        ["one", "two", three, "four", "five", "six"]
            .map((name) => `export const ${name} = 1;\n`)
            .join("");
    const file = "selection-history.ts";
    await commit(workspace, { [file]: body("three") }, "Add selection example");
    await commit(workspace, { [file]: `// header\n// more\n${body("three")}` }, "Insert header");
    await commit(
        workspace,
        { [file]: `// header\n// more\n${body("threeChanged")}` },
        "Rename three",
    );
    await commit(
        workspace,
        { [file]: `// HEADER\n// more\n${body("threeChanged")}` },
        "Edit header",
    );

    await withVSCode(fixtureWorkspace, async (app, page) => {
        // Select lines 5-6 ("threeChanged" and "four"): the header moved them down two lines.
        await quickOpen(page, file);
        await page.keyboard.press("Control+G");
        const goToLine = page.locator(".quick-input-widget .quick-input-box input").first();
        await expect(goToLine).toBeVisible();
        await goToLine.fill(":5");
        await goToLine.press("Enter");
        await expect(goToLine).toBeHidden();
        await page.keyboard.press("Shift+ArrowDown");
        await page.keyboard.press("Shift+ArrowDown");
        // A right-click inside the selection keeps it.
        await page
            .locator(".monaco-editor .view-lines")
            .getByText("threeChanged")
            .click({ button: "right" });
        const { historyWindow, frame } = await openHistoryWindow(
            app,
            page,
            "Show History for Selection",
        );
        const rows = frame.getByRole("listbox").getByRole("option");
        await expect(rows).toHaveCount(2);
        await expect(rows.first()).toContainText("Rename three");
        await expect(rows.nth(1)).toContainText("Add selection example");
        await expect(frame.locator(".file-history-scope")).toHaveText(/5.6/);
        await expect(frame.locator("select")).toHaveCount(0);
        await expect(frame.getByTestId("diff-pane-right")).toContainText("threeChanged");
        await expect(frame.getByTestId("diff-pane-left")).toContainText("three = 1");
        await expect(frame.getByTestId("diff-pane-right")).not.toContainText("one");
        await historyWindow.screenshot({ path: testInfo.outputPath("selection-history.png") });
    });
});

test("shows the commits under a folder with each commit's changed files", async ({
    fixtureWorkspace,
}, testInfo) => {
    const workspace = fixtureWorkspace.workspace;
    await commit(workspace, { "history-folder/alpha.txt": "alpha 1\n" }, "Add alpha");
    await commit(workspace, { "history-folder/beta.txt": "beta 1\n" }, "Add beta");
    await commit(workspace, { "outside-folder.txt": "outside\n" }, "Outside the folder");
    await commit(workspace, { "history-folder/alpha.txt": "alpha 2\n" }, "Edit alpha");

    await withVSCode(fixtureWorkspace, async (app, page) => {
        await quickOpen(page, "history-folder/alpha.txt");
        await page
            .getByRole("treeitem", { name: "history-folder", exact: true })
            .click({ button: "right" });
        const { historyWindow, frame } = await openHistoryWindow(app, page, "Show Folder History");
        const commits = frame.getByRole("listbox", { name: "history-folder" }).getByRole("option");
        await expect(commits).toHaveCount(3);
        const files = frame.getByRole("listbox", { name: "Changed files" }).getByRole("option");
        await expect(files).toHaveText(["Malpha.txt"]);
        await expect(frame.getByTestId("diff-pane-right")).toContainText("alpha 2");
        await commits.nth(1).click();
        await expect(files).toHaveText(["Abeta.txt"]);
        await expect(frame.getByTestId("diff-pane-right")).toContainText("beta 1");
        await historyWindow.screenshot({ path: testInfo.outputPath("folder-history.png") });
    });
});
