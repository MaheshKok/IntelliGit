import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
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
const HOUR_S = 60 * 60;
const ME = { name: "Mia Me", email: "mia@example.test" };
const OTHER = { name: "Ola Other", email: "ola@example.test" };

test.use({ scenario: "clean" });

test("the Git log filters by user, date and paths, alone and together", async ({
    fixtureWorkspace,
}, testInfo) => {
    test.setTimeout(180_000);
    const { workspace } = fixtureWorkspace;
    const git = (args: string[], env: Record<string, string> = {}): string =>
        execFileSync("git", args, {
            cwd: workspace.root,
            env: { ...workspace.env, ...env },
            encoding: "utf8",
        });
    const now = Math.floor(Date.now() / 1000);
    const commit = async (
        author: typeof ME,
        agoSeconds: number,
        file: string,
        message: string,
    ): Promise<void> => {
        await mkdir(path.dirname(path.join(workspace.root, file)), { recursive: true });
        await writeFile(path.join(workspace.root, file), `${message}\n`);
        git(["add", "--", file]);
        const when = `@${now - agoSeconds} +0000`;
        git(["commit", "-qm", message], {
            GIT_AUTHOR_NAME: author.name,
            GIT_AUTHOR_EMAIL: author.email,
            GIT_AUTHOR_DATE: when,
            GIT_COMMITTER_NAME: author.name,
            GIT_COMMITTER_EMAIL: author.email,
            GIT_COMMITTER_DATE: when,
        });
    };
    // The fixture's own commits are from 2000. "Me" is this repository's configured user.
    git(["config", "user.name", ME.name]);
    git(["config", "user.email", ME.email]);
    await commit(OTHER, 3 * 24 * HOUR_S, "docs/notes.md", "ola: write notes");
    await commit(ME, 2 * HOUR_S, "src/feature.txt", "mia: add feature");
    // The newest of the fixture's own commits, listed right under the two above.
    const fixtureNewest = git(["log", "--all", "--format=%s", "--skip=2", "-n", "1"]).trim();
    // The simple dialog is VS Code's own picker drawn in the workbench, which a test can drive.
    await mkdir(path.join(workspace.root, ".vscode"), { recursive: true });
    await writeFile(
        path.join(workspace.root, ".vscode", "settings.json"),
        `${JSON.stringify({ "files.simpleDialog.enable": true })}\n`,
    );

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
        const workbench = new Workbench(page);
        await workbench.runCommand("IntelliGit: Show Git Log");
        const frame = await new IntelliGitView(page).revealPanel();

        const viewport = frame.getByTestId("commit-list-viewport");
        const row = (text: string) => viewport.getByText(text, { exact: true });
        const rows = viewport.locator(".commit-row");
        const filter = (kind: "user" | "date" | "paths") =>
            frame.getByTestId(`commit-filter-${kind}`);
        // A narrow list shows the filters as icons; the button's name always carries the value.
        const filterButton = (kind: "user" | "date" | "paths") =>
            filter(kind).locator("button[aria-haspopup]");
        const openFilter = (kind: "user" | "date" | "paths") => filterButton(kind).click();
        const menuItem = (name: string | RegExp) => frame.getByRole("menuitem", { name });

        await expect(row("mia: add feature")).toBeVisible();
        await expect(row("ola: write notes")).toBeVisible();
        await expect(row(fixtureNewest)).toBeVisible();

        // User: the menu lists the recent authors and offers "me".
        await openFilter("user");
        await expect(menuItem(new RegExp(`^${OTHER.name}`))).toBeVisible();
        await menuItem(new RegExp(`^me\\s*${ME.name}`)).click();
        await expect(filterButton("user")).toHaveAccessibleName("User: me");
        await expect(row("mia: add feature")).toBeVisible();
        await expect(rows).toHaveCount(1);
        await page.screenshot({ path: testInfo.outputPath("filter-user-me.png") });
        await filter("user").getByRole("button", { name: "Clear User filter" }).click();
        await expect(row("ola: write notes")).toBeVisible();

        // Date: the last 24 hours hold only the newest commit, the last 7 days both new ones.
        await openFilter("date");
        await menuItem("Last 24 hours").click();
        await expect(filterButton("date")).toHaveAccessibleName("Date: Last 24 hours");
        await expect(row("mia: add feature")).toBeVisible();
        await expect(rows).toHaveCount(1);
        await openFilter("date");
        await menuItem("Last 7 days").click();
        await expect(row("ola: write notes")).toBeVisible();
        await expect(rows).toHaveCount(2);

        // Paths, picked with VS Code's picker, combine with the date filter.
        await openFilter("paths");
        await menuItem("Select Files or Folders…").click();
        // Where VS Code's picker takes either files or folders, IntelliGit asks which first.
        if (process.platform !== "darwin") await workbench.pickQuickPick("Folders");
        const picker = page.getByText("Show the commits that changed these files or folders");
        await expect(picker).toBeVisible();
        await page
            .locator(".quick-input-widget input")
            .first()
            .fill(path.join(workspace.root, "docs"));
        // The simple dialog may first open the typed folder; accepting again picks it.
        await expect(async () => {
            await page.getByRole("button", { name: "Filter by Paths" }).click({ timeout: 2_000 });
            await expect(picker).toBeHidden({ timeout: 2_000 });
        }).toPass({ timeout: 20_000 });
        await expect(filterButton("paths")).toHaveAccessibleName("Paths: docs");
        await expect(row("ola: write notes")).toBeVisible();
        await expect(rows).toHaveCount(1);
        await page.screenshot({ path: testInfo.outputPath("filter-date-paths.png") });

        // A user filter that none of the remaining commits match leaves the list empty.
        await openFilter("user");
        await menuItem(new RegExp(`^me\\s*${ME.name}`)).click();
        await expect(filterButton("user")).toHaveAccessibleName("User: me");
        await expect(rows).toHaveCount(0);

        // Clearing every filter brings the whole history back.
        await filter("user").getByRole("button", { name: "Clear User filter" }).click();
        await filter("date").getByRole("button", { name: "Clear Date filter" }).click();
        await filter("paths").getByRole("button", { name: "Clear Paths filter" }).click();
        await expect(row(fixtureNewest)).toBeVisible();
        await expect(row("mia: add feature")).toBeVisible();
    } finally {
        await app.close();
    }
});
