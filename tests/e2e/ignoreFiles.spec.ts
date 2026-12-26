import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import l10nBundle from "../../l10n/bundle.l10n.json";
import enCatalog from "../../src/webviews/i18n/en.json";
import { waitForE2eChannelReady } from "./controlChannelClient";
import { expect, test } from "./fixtureWorkspace";
import {
    dismissFirstRunDialogs,
    launchFixtureWorkspace,
} from "./hostFixtures/electronLaunchHelpers";
import { resolveVSCodeExecutable } from "./hostFixtures/resolveVSCodeExecutable";
import { IntelliGitView } from "./pageObjects/intelliGitView";

test.use({ scenario: "clean" });

const SCRATCH = "scratch #1.txt";
const DRAFT = "drafts/one.md";

function hostText(key: string, args: Record<string, string> = {}): string {
    const template = (l10nBundle as Record<string, string>)[key];
    if (template === undefined) throw new Error(`l10n/bundle.l10n.json has no entry "${key}".`);
    return Object.entries(args).reduce(
        (text, [name, value]) => text.replace(`{${name}}`, value),
        template,
    );
}

function webviewText(key: keyof typeof enCatalog): string {
    const value = enCatalog[key];
    if (typeof value !== "string") throw new Error(`en.json has no string "${key}".`);
    return value;
}

function runGit(cwd: string, env: NodeJS.ProcessEnv, args: string[]): string {
    return execFileSync("git", args, { cwd, env, encoding: "utf8" });
}

/** Picks Add to .gitignore from the Explorer's IntelliGit submenu for one file. */
async function addToGitignoreFromExplorer(page: Page, name: string): Promise<void> {
    await page.getByRole("treeitem").filter({ hasText: name }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "IntelliGit", exact: true }).hover();
    await page.keyboard.press("ArrowRight");
    const action = page.getByRole("menuitem", { name: "Add to .gitignore", exact: true });
    await expect(action).toBeVisible();
    await action.hover();
    await page.keyboard.press("Enter");
}

test("adds unversioned paths to an ignore file and lists ignored files only once the group opens", async ({
    fixtureWorkspace,
}, testInfo) => {
    test.setTimeout(180_000);
    const repoRoot = path.resolve(__dirname, "../..");
    const root = fixtureWorkspace.workspace.root;
    const env = fixtureWorkspace.workspace.env;
    await writeFile(path.join(root, ".gitignore"), "build/\n");
    runGit(root, env, ["add", ".gitignore"]);
    runGit(root, env, ["commit", "-qm", "Ignore build output"]);
    await mkdir(path.join(root, "build", "nested"), { recursive: true });
    await writeFile(path.join(root, "build", "a.bin"), "a");
    await writeFile(path.join(root, "build", "nested", "b.bin"), "b");
    await mkdir(path.join(root, "drafts"));
    await writeFile(path.join(root, DRAFT), "draft\n");
    await writeFile(path.join(root, SCRATCH), "scratch\n");

    const app = await launchFixtureWorkspace({
        executablePath: await resolveVSCodeExecutable(repoRoot),
        repoRoot,
        workspace: fixtureWorkspace.workspace,
        channelDir: fixtureWorkspace.channelDir,
        timeout: 60_000,
    });
    try {
        const page = await app.firstWindow();
        await page.waitForLoadState("domcontentloaded");
        await dismissFirstRunDialogs(page);
        await waitForE2eChannelReady(fixtureWorkspace.channelDir);

        // Explorer: the root .gitignore gets an anchored rule for the clicked file.
        await addToGitignoreFromExplorer(page, SCRATCH);
        await page.getByRole("option", { name: /^\.gitignore/ }).click();
        await expect(
            page.getByText(
                `IntelliGit: ${hostText("Added {pattern} to {file}.", {
                    pattern: `/${SCRATCH}`,
                    file: ".gitignore",
                })}`,
                { exact: true },
            ),
        ).toBeVisible();
        expect(await readFile(path.join(root, ".gitignore"), "utf8")).toBe(`build/\n/${SCRATCH}\n`);
        expect(runGit(root, env, ["check-ignore", "--", SCRATCH])).toBe(`${SCRATCH}\n`);

        // Changes panel: an unversioned row goes to info/exclude through the native row menu.
        const frame = await new IntelliGitView(page).reveal();
        const draftRow = frame.locator(`[title="${DRAFT}"]`).first();
        await expect(draftRow).toBeVisible();
        await draftRow.click({ button: "right" });
        const rowAction = page.getByRole("menuitem", { name: "Add to .gitignore", exact: true });
        await expect(rowAction).toBeVisible();
        await rowAction.hover();
        await page.keyboard.press("Enter");
        await page.getByRole("option", { name: /^\.git\/info\/exclude/ }).click();
        await expect(frame.locator(`[title="${DRAFT}"]`)).toHaveCount(0);
        expect(await readFile(path.join(root, ".git", "info", "exclude"), "utf8")).toContain(
            `/${DRAFT}\n`,
        );

        // Ignored Files: off until the view option is on, collapsed until opened, a folder is one row.
        const section = frame.getByTestId("ignored-files-section");
        await expect(section).toHaveCount(0);
        await frame
            .getByRole("button", { name: webviewText("common.viewOptions"), exact: true })
            .click();
        await frame
            .getByRole("menuitem", { name: webviewText("commitPanel.ignoredFiles") })
            .click();
        const header = section.getByRole("button", {
            name: new RegExp(`^${webviewText("commitPanel.ignoredFiles")}`),
        });
        await expect(header).toHaveAttribute("aria-expanded", "false");
        await header.click();
        await expect(section.locator('[data-ignored-path="build"]')).toBeVisible();
        await expect(section.locator(`[data-ignored-path="${SCRATCH}"]`)).toBeVisible();
        await expect(section.locator(`[data-ignored-path="${DRAFT}"]`)).toBeVisible();
        await expect(section.locator('[data-ignored-path^="build/"]')).toHaveCount(0);
        await section.locator('[data-ignored-path="build"]').scrollIntoViewIfNeeded();
        await page.screenshot({ path: testInfo.outputPath("ignored-files-group.png") });
    } finally {
        await app.close();
    }
});
