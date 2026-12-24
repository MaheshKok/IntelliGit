import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtureWorkspace";
import { launchPullFixture, pullFixtureGit } from "./hostFixtures/pullLocalChanges";
import { IntelliGitView } from "./pageObjects/intelliGitView";
import { Workbench } from "./pageObjects/workbench";
import type { FixtureWorkspace } from "../fixtures/repo/harness";

test.use({ scenario: "clean" });

/** Publishes `work`, tracks it locally, then lets another clone push one commit to it. */
async function prepareBehindBranch(workspace: FixtureWorkspace) {
    const git = (args: string[], cwd?: string) => pullFixtureGit(workspace, args, cwd);
    git(["push", "origin", "HEAD:refs/heads/main"]);
    git(["push", "origin", "HEAD:refs/heads/work"]);
    git(["fetch", "origin"]);
    git(["branch", "--track", "work", "origin/work"]);
    const author = path.join(path.dirname(workspace.profileDir), "checkout-update-author");
    git(["clone", "--quiet", "--branch", "work", workspace.originRoot, author]);
    await writeFile(path.join(author, "incoming.txt"), "incoming upstream work\n");
    git(["add", "--", "incoming.txt"], author);
    git(["commit", "-m", "Incoming upstream work"], author);
    git(["push", "origin", "HEAD:refs/heads/work"], author);
    return { git, incoming: git(["rev-parse", "HEAD"], author).trim() };
}

/** Opens the Git Log and chooses Checkout and Update on the local `work` row. */
async function checkoutAndUpdateWork(page: Page): Promise<void> {
    await new Workbench(page).runCommand("IntelliGit: Show Git Log");
    const frame = await new IntelliGitView(page).revealPanel();
    await frame
        .locator('.branch-row[data-branch-name="work"][data-branch-remote="false"]')
        .click({ button: "right" });
    await frame.getByRole("menuitem", { name: "Checkout and Update", exact: true }).click();
}

test("Checkout and Update fast-forwards a branch that is behind and switches to it once", async ({
    fixtureWorkspace,
}) => {
    test.setTimeout(120_000);
    const workspace = fixtureWorkspace.workspace;
    const { git, incoming } = await prepareBehindBranch(workspace);
    const headMoves = () => git(["reflog", "--format=%H", "HEAD"]).trim().split("\n").length;
    const movesBefore = headMoves();
    const { app, page } = await launchPullFixture(fixtureWorkspace);
    try {
        await checkoutAndUpdateWork(page);
        await expect.poll(() => git(["rev-parse", "HEAD"]).trim()).toBe(incoming);
        expect(git(["branch", "--show-current"]).trim()).toBe("work");
        expect(git(["rev-parse", "refs/remotes/origin/work"]).trim()).toBe(incoming);
        expect(headMoves() - movesBefore, "the working tree is switched exactly once").toBe(1);
        await expect(page.locator(".notifications-toasts")).toContainText(
            "Checked out work and updated it from origin/work.",
        );
    } finally {
        await app.close();
    }
});

test("Checkout and Update rebases a diverged branch onto the fetched upstream", async ({
    fixtureWorkspace,
}) => {
    test.setTimeout(120_000);
    const workspace = fixtureWorkspace.workspace;
    const { git, incoming } = await prepareBehindBranch(workspace);
    git(["checkout", "--quiet", "work"]);
    await writeFile(path.join(workspace.root, "local-work.txt"), "local work commit\n");
    git(["add", "--", "local-work.txt"]);
    git(["commit", "-m", "Local work commit"]);
    git(["checkout", "--quiet", "main"]);
    const { app, page } = await launchPullFixture(fixtureWorkspace);
    try {
        await checkoutAndUpdateWork(page);
        // The replayed commit sits on a detached HEAD until the rebase moves the branch to it.
        await expect
            .poll(() => [
                git(["branch", "--show-current"]).trim(),
                git(["rev-parse", "HEAD^"]).trim(),
            ])
            .toEqual(["work", incoming]);
        expect(git(["show", "-s", "--format=%s", "HEAD"]).trim()).toBe("Local work commit");
        expect(git(["status", "--porcelain"])).toBe("");
        await expect(page.locator(".notifications-toasts")).toContainText(/Pulled successfully/);
    } finally {
        await app.close();
    }
});
