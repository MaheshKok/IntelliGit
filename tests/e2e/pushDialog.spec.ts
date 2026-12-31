import path from "node:path";
import type { FrameLocator, Page } from "@playwright/test";
import { DIVERGENCE_FIXTURE } from "../fixtures/repo/scenarios";
import { FIXTURE_REFS } from "../fixtures/repo/seed";
import { runGitRaw } from "../fixtures/repo/gitRun";
import { waitForE2eChannelReady } from "./controlChannelClient";
import { expect, test, type FixtureWorkspaceFixture } from "./fixtureWorkspace";
import {
    dismissFirstRunDialogs,
    launchFixtureWorkspace,
} from "./hostFixtures/electronLaunchHelpers";
import { resolveVSCodeExecutable } from "./hostFixtures/resolveVSCodeExecutable";
import { IntelliGitView } from "./pageObjects/intelliGitView";
import { Workbench } from "./pageObjects/workbench";

const REPO_ROOT = path.resolve(__dirname, "../..");
const MAIN_REF = `refs/heads/${FIXTURE_REFS.main}`;

/** Runs Git in the fixture's isolated environment and returns trimmed stdout. */
async function git(cwd: string, env: NodeJS.ProcessEnv, args: string[]): Promise<string> {
    return (await runGitRaw(cwd, args, env)).trim();
}

/** Launches VS Code on the fixture and returns the Git Log panel's document. */
async function openGitLog(
    fixtureWorkspace: FixtureWorkspaceFixture,
    run: (page: Page, graph: FrameLocator, view: IntelliGitView) => Promise<void>,
): Promise<void> {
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
        await new Workbench(page).runCommand("IntelliGit: Show Git Log");
        const view = new IntelliGitView(page);
        await run(page, await view.revealPanel(), view);
    } finally {
        await app.close();
    }
}

/** The branch tree row of the local `main`. */
function mainRow(graph: FrameLocator) {
    return graph
        .locator('.branch-row[data-branch-name="main"][data-branch-remote="false"]')
        .first();
}

test.describe("Push dialog", () => {
    test.describe("reviewing and pushing", () => {
        test.use({ scenario: "ahead-only" });

        test("branch menu Push… lists the outgoing commit and its files, then pushes it with every tag", async ({
            fixtureWorkspace,
        }, testInfo) => {
            test.setTimeout(150_000);
            const { root, originRoot, env } = fixtureWorkspace.workspace;
            const head = await git(root, env, ["rev-parse", "HEAD"]);
            await git(root, env, ["tag", "-a", "-m", "Release", "v-push-dialog", head]);
            await git(root, env, ["tag", "light-push-dialog", head]);

            await openGitLog(fixtureWorkspace, async (page, graph, view) => {
                await mainRow(graph).click({ button: "right" });
                await graph.getByRole("menuitem", { name: /^Push…/ }).click();

                const dialog = await view.revealPushDialog();
                await expect(dialog.getByRole("heading", { level: 1 })).toHaveText(
                    `Push Commits to ${path.basename(root)}`,
                );
                await expect(dialog.getByLabel("Remote", { exact: true })).toHaveValue("origin");
                await expect(dialog.getByLabel("Remote branch")).toHaveValue("main");
                const commit = dialog.getByTestId("push-dialog-commits").getByRole("option");
                await expect(commit).toHaveText([new RegExp(DIVERGENCE_FIXTURE.localOnlySubject)]);
                await commit.click();
                await expect(dialog.getByTestId("push-dialog-files")).toContainText(
                    DIVERGENCE_FIXTURE.localAheadPath,
                );

                await dialog.getByLabel("Push tags").check();
                await dialog.getByLabel("Tags to push").selectOption("all");
                await page.screenshot({ path: testInfo.outputPath("push-dialog.png") });
                // The dialog's own editor tab, which a landed push closes.
                const dialogTab = page.getByRole("tab", { name: /^Push Commits to / });
                await expect(dialogTab).toHaveCount(1);
                await dialog.getByRole("button", { name: "Push", exact: true }).click();

                await expect.poll(() => git(originRoot, env, ["rev-parse", MAIN_REF])).toBe(head);
                await expect
                    .poll(() => git(originRoot, env, ["tag", "--list", "*push-dialog"]))
                    .toBe("light-push-dialog\nv-push-dialog");
                await expect(dialogTab).toHaveCount(0);
            });
        });
    });

    test.describe("force push", () => {
        test.use({ scenario: "stale-lease" });

        test("⇧⌘K opens the dialog; a force push bound to the read tip is refused once origin moved", async ({
            fixtureWorkspace,
        }, testInfo) => {
            test.setTimeout(150_000);
            const { root, originRoot, env } = fixtureWorkspace.workspace;
            const originBefore = await git(originRoot, env, ["rev-parse", MAIN_REF]);
            const lease = await git(root, env, ["rev-parse", "refs/remotes/origin/main"]);

            await openGitLog(fixtureWorkspace, async (page, graph, view) => {
                await mainRow(graph).click();
                await page.keyboard.press("ControlOrMeta+Shift+K");

                const dialog = await view.revealPushDialog();
                await expect(
                    dialog.getByTestId("push-dialog-commits").getByRole("option"),
                ).toHaveCount(1);
                await dialog.getByLabel("Force push").check();
                await expect(
                    dialog.getByText("Uses --force-with-lease", { exact: false }),
                ).toBeVisible();
                await dialog.getByRole("button", { name: "Force Push…", exact: true }).click();

                const confirmation = page.locator(".monaco-dialog-box");
                await expect(confirmation).toContainText("Force push main to origin/main?");
                await expect(confirmation).toContainText(lease.slice(0, 8));
                await confirmation.getByRole("button", { name: "Force Push", exact: true }).click();

                // The preflight sees the collaborator's unfetched commit before Git can push.
                await expect(dialog.getByRole("alert")).toContainText(
                    `The server has origin/main at ${originBefore.slice(0, 8)}, a commit this repository does not have. Fetch it, then push again.`,
                );
                await expect(
                    dialog.getByRole("button", { name: "Force Push…", exact: true }),
                ).toBeDisabled();
                await page.screenshot({ path: testInfo.outputPath("push-dialog-stale-lease.png") });
                expect(await git(originRoot, env, ["rev-parse", MAIN_REF])).toBe(originBefore);
            });
        });
    });
});
