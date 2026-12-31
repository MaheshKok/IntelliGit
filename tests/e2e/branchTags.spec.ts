import type { FrameLocator, Locator } from "@playwright/test";
import enCatalog from "../../src/webviews/i18n/en.json";
import { FIXTURE_REFS } from "../fixtures/repo/seed";
import { expect, test } from "./fixtureWorkspace";
import { launchPullFixture, pullFixtureGit } from "./hostFixtures/pullLocalChanges";
import { IntelliGitView } from "./pageObjects/intelliGitView";
import { Workbench } from "./pageObjects/workbench";

test.use({ scenario: "clean" });

/** The fixture's annotated release tag, which is already on origin. */
const ANNOTATED = FIXTURE_REFS.tag;
/** A lightweight tag this test adds, grouped under the `release` folder. */
const LIGHTWEIGHT = "release/e2e-light";
const SEPARATOR = "|";
const DELETE_HINT = process.platform === "darwin" ? "⌫" : "Delete";

/** An English menu label with its `{placeholders}` filled the way the menu quotes ref names. */
function label(key: keyof typeof enCatalog, args: Record<string, string> = {}): string {
    const template = enCatalog[key];
    if (typeof template !== "string") throw new Error(`${key} is not a plain string`);
    return Object.entries(args).reduce(
        (text, [name, value]) => text.replaceAll(`{${name}}`, `'${value}'`),
        template,
    );
}

/** Reads one menu level's rows in order, `|` for each separator. */
async function layout(menu: Locator): Promise<string[]> {
    return menu.evaluate((element) =>
        Array.from(element.children)
            .filter((child) => child.tagName === "HR" || child.getAttribute("role") === "menuitem")
            .map((child) => (child.tagName === "HR" ? "|" : (child.textContent ?? ""))),
    );
}

function tagRow(frame: FrameLocator, name: string): Locator {
    return frame.locator(`[data-tag-name="${name}"]`);
}

async function openMenu(frame: FrameLocator, name: string): Promise<Locator> {
    await tagRow(frame, name).click({ button: "right" });
    const menu = frame.locator('[role="menu"]').first();
    await expect(menu).toBeVisible();
    return menu;
}

test("the Tags section lists tags, filters the log by one, and pushes, deletes and checks them out", async ({
    fixtureWorkspace,
}, testInfo) => {
    test.setTimeout(180_000);
    const { workspace } = fixtureWorkspace;
    const git = (args: string[], cwd?: string): string =>
        pullFixtureGit(workspace, args, cwd).trim();
    const onOrigin = (ref: string): string => git(["ls-remote", "origin", ref]);
    const lightTarget = git(["rev-parse", "main~1"]);
    git(["tag", LIGHTWEIGHT, lightTarget]);

    const { app, page } = await launchPullFixture(fixtureWorkspace);
    try {
        await new Workbench(page).runCommand("IntelliGit: Show Git Log");
        const frame = await new IntelliGitView(page).revealPanel();

        // Closed by default, so nothing is listed until the section opens.
        const tagsHeader = frame
            .locator("button[aria-expanded]")
            .filter({ hasText: /^Tags$/ })
            .first();
        await expect(tagsHeader).toHaveAttribute("aria-expanded", "false");
        await expect(tagRow(frame, ANNOTATED)).toHaveCount(0);
        await tagsHeader.click();
        await expect(tagRow(frame, ANNOTATED)).toBeVisible();
        await frame
            .locator("[data-tag-section] button")
            .filter({ hasText: /^release$/ })
            .click();
        await expect(tagRow(frame, LIGHTWEIGHT)).toBeVisible();

        // The branch search filters the tags too.
        const search = frame.locator(".branch-search-input");
        await search.fill("e2e");
        await expect(tagRow(frame, ANNOTATED)).toHaveCount(0);
        await expect(tagRow(frame, LIGHTWEIGHT)).toBeVisible();
        await search.fill("");
        await expect(tagRow(frame, ANNOTATED)).toBeVisible();

        // A click shows the tag's history, as a branch row does.
        await tagRow(frame, ANNOTATED).click();
        await expect(frame.getByTestId("commit-branch-scope")).toHaveText(`Tag: ${ANNOTATED}`);
        await page.screenshot({ path: testInfo.outputPath("tags-section.png") });

        const menu = await openMenu(frame, LIGHTWEIGHT);
        expect(await layout(menu)).toEqual([
            label("branch.menu.checkout"),
            label("branch.menu.newBranchFrom", { branch: LIGHTWEIGHT }),
            SEPARATOR,
            label("branch.menu.showDiffWithWorkingTree"),
            SEPARATOR,
            label("branch.menu.mergeInto", { selected: LIGHTWEIGHT, current: "main" }),
            SEPARATOR,
            label("branch.menu.pushTag"),
            SEPARATOR,
            `${label("branch.menu.delete")}${DELETE_HINT}`,
            label("branch.menu.deleteOnServer"),
        ]);

        // Push Tag sends refs/tags/<name> to the only remote.
        await menu.getByRole("menuitem", { name: label("branch.menu.pushTag") }).click();
        await expect.poll(() => onOrigin(`refs/tags/${LIGHTWEIGHT}`)).toContain(lightTarget);

        // Delete asks first and deletes only the local tag; the note then offers Delete on Server.
        const annotatedMenu = await openMenu(frame, ANNOTATED);
        // The shortcut hint is no part of the name, and Delete on Server is another row.
        await annotatedMenu.getByRole("menuitem", { name: /^Delete(?! on Server)/ }).click();
        const dialog = page.locator(".monaco-dialog-box");
        await expect(dialog).toContainText(`Delete tag ${ANNOTATED}?`);
        await dialog.getByRole("button", { name: "Delete", exact: true }).click();
        await expect.poll(() => git(["tag", "--list", ANNOTATED])).toBe("");
        expect(onOrigin(`refs/tags/${ANNOTATED}`)).not.toBe("");
        await expect(tagRow(frame, ANNOTATED)).toHaveCount(0);
        // The log no longer shows the history of a tag that is gone.
        await expect(frame.getByTestId("commit-branch-scope")).toHaveText(
            label("commit.scope.allBranches"),
        );

        await page
            .locator(".notifications-toasts .notification-toast")
            .filter({ hasText: `Deleted tag ${ANNOTATED}` })
            .getByRole("button", { name: "Delete on Server", exact: true })
            .click();
        await expect(dialog).toContainText(`Delete tag ${ANNOTATED} on origin?`);
        await expect(dialog).toContainText(
            `IntelliGit deletes refs/tags/${ANNOTATED} on origin only while it still points at`,
        );
        await dialog.getByRole("button", { name: "Delete on Server", exact: true }).click();
        await expect.poll(() => onOrigin(`refs/tags/${ANNOTATED}`)).toBe("");

        // Checkout detaches HEAD at the tag after the same question Checkout Revision asks.
        const lightweightMenu = await openMenu(frame, LIGHTWEIGHT);
        await lightweightMenu
            .getByRole("menuitem", { name: label("branch.menu.checkout"), exact: true })
            .click();
        await expect(dialog).toContainText(
            `Checkout tag ${LIGHTWEIGHT}? This creates a detached HEAD state.`,
        );
        await dialog.getByRole("button", { name: "Checkout", exact: true }).click();
        await expect.poll(() => git(["rev-parse", "HEAD"])).toBe(lightTarget);
        expect(git(["status"])).toContain(`HEAD detached at ${LIGHTWEIGHT}`);
    } finally {
        await app.close();
    }
});
