import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "./fixtureWorkspace";
import { launchPullFixture, pullFixtureGit } from "./hostFixtures/pullLocalChanges";
import { IntelliGitView } from "./pageObjects/intelliGitView";
import { Workbench } from "./pageObjects/workbench";

test.use({ scenario: "clean" });

for (const strategy of ["rebase", "merge"] as const) {
    test(`Pull into the current branch Using ${strategy} fetches only the selected remote branch`, async ({
        fixtureWorkspace,
    }) => {
        test.setTimeout(120_000);
        const workspace = fixtureWorkspace.workspace;
        const git = (args: string[], cwd?: string) => pullFixtureGit(workspace, args, cwd);
        // The setting names the other strategy: the menu item, not the setting, must decide.
        await mkdir(path.join(workspace.root, ".vscode"), { recursive: true });
        await writeFile(
            path.join(workspace.root, ".vscode/settings.json"),
            JSON.stringify({
                "intelligit.updateStrategy": strategy === "rebase" ? "merge" : "rebase",
            }),
        );
        git(["add", "--", ".vscode/settings.json"]);
        git(["commit", "-m", "Set the opposite update strategy"]);
        git(["push", "origin", "HEAD:refs/heads/main"]);
        const author = path.join(path.dirname(workspace.profileDir), "pull-into-author");
        git(["clone", "--quiet", "--branch", "main", workspace.originRoot, author]);
        git(["checkout", "-b", "release"], author);
        await writeFile(path.join(author, "release.txt"), "first release work\n");
        git(["add", "--", "release.txt"], author);
        git(["commit", "-m", "First release work"], author);
        git(["push", "origin", "HEAD:refs/heads/release"], author);
        git(["fetch", "origin"]);
        // Pushed after the fetch, so the action has to fetch the branch itself.
        await writeFile(path.join(author, "release.txt"), "latest release work\n");
        git(["commit", "-am", "Latest release work"], author);
        git(["push", "origin", "HEAD:refs/heads/release"], author);
        const latestRelease = git(["rev-parse", "HEAD"], author).trim();
        await writeFile(path.join(workspace.root, "local-main.txt"), "local main work\n");
        git(["add", "--", "local-main.txt"]);
        git(["commit", "-m", "Local main work"]);
        const localHead = git(["rev-parse", "HEAD"]).trim();
        const trackingMain = git(["rev-parse", "refs/remotes/origin/main"]).trim();
        const { app, page } = await launchPullFixture(fixtureWorkspace);
        try {
            await new Workbench(page).runCommand("IntelliGit: Show Git Log");
            const frame = await new IntelliGitView(page).revealPanel();
            const originHeader = frame.getByRole("button", { name: "origin", exact: true });
            if ((await originHeader.getAttribute("aria-expanded")) !== "true") {
                await originHeader.click();
            }
            await frame
                .locator(
                    '.branch-row[data-branch-name="origin/release"][data-branch-remote="true"]',
                )
                .click({ button: "right" });
            await frame
                .getByRole("menuitem", {
                    name: `Pull into 'main' Using ${strategy === "rebase" ? "Rebase" : "Merge"}`,
                    exact: true,
                })
                .click();
            await expect
                .poll(() => git(["rev-parse", "refs/remotes/origin/release"]).trim())
                .toBe(latestRelease);
            const containsRelease = () => {
                try {
                    git(["merge-base", "--is-ancestor", latestRelease, "HEAD"]);
                    return true;
                } catch {
                    return false;
                }
            };
            // A rebase checks out the release tip before it replays the local commit, so HEAD
            // contains the release while still detached; wait until the branch is back on main.
            await expect
                .poll(
                    () => git(["branch", "--show-current"]).trim() === "main" && containsRelease(),
                )
                .toBe(true);
            const parents = git(["show", "-s", "--format=%P", "HEAD"]).trim().split(" ");
            if (strategy === "merge") expect(parents).toEqual([localHead, latestRelease]);
            else expect(parents).toHaveLength(1);
            expect(git(["branch", "--show-current"]).trim()).toBe("main");
            expect(git(["show", "-s", "--format=%s", "HEAD"]).trim()).toEqual(
                strategy === "merge" ? expect.stringContaining("Merge") : "Local main work",
            );
            expect(
                git(["rev-parse", "refs/remotes/origin/main"]).trim(),
                "only the selected remote branch may be fetched",
            ).toBe(trackingMain);
            expect(git(["status", "--porcelain"])).toBe("");
        } finally {
            await app.close();
        }
    });
}
