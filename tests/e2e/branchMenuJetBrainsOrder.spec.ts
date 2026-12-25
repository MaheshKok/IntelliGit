import type { FrameLocator, Locator } from "@playwright/test";
import enCatalog from "../../src/webviews/i18n/en.json";
import { expect, test } from "./fixtureWorkspace";
import { launchPullFixture, pullFixtureGit } from "./hostFixtures/pullLocalChanges";
import { IntelliGitView } from "./pageObjects/intelliGitView";
import { Workbench } from "./pageObjects/workbench";

test.use({ scenario: "clean" });

const FEATURE = "feature/awesome";
const UPSTREAM = `origin/${FEATURE}`;
const SEPARATOR = "|";
/** The shortcut hints the menu shows on this platform, as JetBrains IDEs label them. */
const HINTS =
    process.platform === "darwin"
        ? { push: "⇧⌘K", rename: "F2", delete: "⌫" }
        : { push: "Ctrl+Shift+K", rename: "F2", delete: "Delete" };

/** An English menu label with its `{placeholders}` filled the way the menu quotes branch names. */
function label(key: keyof typeof enCatalog, args: Record<string, string> = {}): string {
    const template = enCatalog[key];
    if (typeof template !== "string") throw new Error(`${key} is not a plain string`);
    return Object.entries(args).reduce(
        (text, [name, value]) => text.replaceAll(`{${name}}`, `'${value}'`),
        template,
    );
}

/** Reads one menu level's rows in order, `|` for each separator. Row text ends with any hint. */
async function layout(menu: Locator): Promise<string[]> {
    return menu.evaluate((element) =>
        Array.from(element.children)
            .filter((child) => child.tagName === "HR" || child.getAttribute("role") === "menuitem")
            .map((child) => (child.tagName === "HR" ? "|" : (child.textContent ?? ""))),
    );
}

/** Asserts a menu level reads `expected` in order; each row may end with its shortcut hint. */
async function expectLayout(menu: Locator, expected: string[]): Promise<void> {
    await expect
        .poll(async () => {
            const rows = await layout(menu);
            return (
                rows.length === expected.length &&
                rows.every((row, index) => row.startsWith(expected[index] ?? "\u0000"))
            );
        })
        .toBe(true);
}

/** Asserts each labeled row of a menu level ends with its shortcut hint. */
async function expectHints(menu: Locator, hints: Record<string, string>): Promise<void> {
    const rows = await layout(menu);
    for (const [rowLabel, hint] of Object.entries(hints)) {
        expect(rows.find((row) => row.startsWith(rowLabel))).toBe(`${rowLabel}${hint}`);
    }
}

async function featureRow(frame: FrameLocator): Promise<Locator> {
    const folder = frame.getByRole("button", { name: "feature", exact: true }).first();
    if ((await folder.getAttribute("aria-expanded")) !== "true") await folder.click();
    return frame.locator(`.branch-row[data-branch-name="${FEATURE}"][data-branch-remote="false"]`);
}

test("branch menu follows JetBrains order, with a working tracked-branch submenu and shortcuts", async ({
    fixtureWorkspace,
}, testInfo) => {
    test.setTimeout(150_000);
    const { workspace } = fixtureWorkspace;
    pullFixtureGit(workspace, ["push", "--quiet", "-u", "origin", FEATURE]);
    const { app, page } = await launchPullFixture(fixtureWorkspace);
    try {
        await new Workbench(page).runCommand("IntelliGit: Show Git Log");
        const frame = await new IntelliGitView(page).revealPanel();
        const row = await featureRow(frame);
        await row.click({ button: "right" });

        const root = frame.locator('[role="menu"]').first();
        await expectLayout(root, [
            label("branch.menu.checkout"),
            label("branch.menu.newBranchFrom", { branch: FEATURE }),
            label("branch.menu.checkoutAndRebase", { branch: "main" }),
            label("branch.menu.checkoutAndUpdate"),
            SEPARATOR,
            label("branch.menu.compareWith", { branch: "main" }),
            label("branch.menu.showDiffWithWorkingTree"),
            SEPARATOR,
            label("branch.menu.rebaseOnto", { current: "main", selected: FEATURE }),
            label("branch.menu.mergeInto", { selected: FEATURE, current: "main" }),
            SEPARATOR,
            label("branch.menu.createWorktreeFrom", { branch: FEATURE }),
            SEPARATOR,
            label("branch.menu.update"),
            label("branch.menu.push"),
            label("branch.menu.trackedBranch", { branch: UPSTREAM }),
            SEPARATOR,
            label("branch.menu.rename"),
            label("branch.menu.delete"),
        ]);
        await expectHints(root, {
            [label("branch.menu.push")]: HINTS.push,
            [label("branch.menu.rename")]: HINTS.rename,
            [label("branch.menu.delete")]: HINTS.delete,
        });

        await root
            .getByRole("menuitem", {
                name: label("branch.menu.trackedBranch", { branch: UPSTREAM }),
            })
            .click();
        const submenu = frame.locator('[role="menu"] [role="menu"]');
        await expectLayout(submenu, [
            label("branch.menu.checkout"),
            label("branch.menu.newBranchFrom", { branch: UPSTREAM }),
            label("branch.menu.checkoutAndRebase", { branch: "main" }),
            label("branch.menu.checkoutAndUpdate"),
            SEPARATOR,
            label("branch.menu.compareWith", { branch: "main" }),
            label("branch.menu.showDiffWithWorkingTree"),
            SEPARATOR,
            label("branch.menu.rebaseOnto", { current: "main", selected: UPSTREAM }),
            label("branch.menu.mergeInto", { selected: UPSTREAM, current: "main" }),
            SEPARATOR,
            label("branch.menu.createWorktreeFrom", { branch: FEATURE }),
            SEPARATOR,
            label("branch.menu.pullIntoUsingRebase", { branch: "main" }),
            label("branch.menu.pullIntoUsingMerge", { branch: "main" }),
            SEPARATOR,
            label("branch.menu.delete"),
        ]);
        await expectHints(submenu, { [label("branch.menu.delete")]: HINTS.delete });
        await page.screenshot({ path: testInfo.outputPath("tracked-branch-submenu.png") });

        // Delete in the submenu acts on the remote branch, never on the local one.
        await submenu.getByRole("menuitem", { name: /^Delete/ }).click();
        const dialog = page.locator(".monaco-dialog-box");
        await expect(dialog).toContainText(`Delete branch ${UPSTREAM}?`);
        await dialog.getByRole("button", { name: "Delete", exact: true }).click();
        await expect
            .poll(() =>
                pullFixtureGit(workspace, ["ls-remote", "origin", `refs/heads/${FEATURE}`]).trim(),
            )
            .toBe("");
        expect(
            pullFixtureGit(workspace, ["rev-parse", "--verify", `refs/heads/${FEATURE}`]).trim(),
        ).not.toBe("");

        // F2 on the focused row opens Rename for that branch.
        await (await featureRow(frame)).focus();
        await page.keyboard.press("F2");
        await expect(page.locator(".quick-input-widget")).toContainText(`Rename ${FEATURE} to`);
        await page.keyboard.press("Escape");
    } finally {
        await app.close();
    }
});
