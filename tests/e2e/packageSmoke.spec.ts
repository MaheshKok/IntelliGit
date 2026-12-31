import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { expect, test, type ElectronApplication, _electron as electron } from "@playwright/test";
import { resolveCliArgsFromVSCodeExecutablePath } from "@vscode/test-electron";

import {
    cleanupDirectories,
    createSanitizedGitEnv,
    createThrowawayGitRepo,
    dismissFirstRunDialogs,
    seedProfileSettings,
    toElectronLaunchEnv,
} from "./hostFixtures/electronLaunchHelpers";
import {
    resolveVSCodeExecutable,
    resolveVSCodeVersion,
} from "./hostFixtures/resolveVSCodeExecutable";
import {
    assertExactInstalledExtensionVersion,
    buildInstalledExtensionLaunchArgs,
    buildPackageCliInvocation,
} from "./hostFixtures/packageSmokeHelpers";
import { ChangesPanel } from "./pageObjects/changesPanel";
import { IntelliGitView } from "./pageObjects/intelliGitView";
import { Workbench } from "./pageObjects/workbench";
import { runGitRaw } from "../fixtures/repo/gitRun";
import { readPackageSmokeHostLogs } from "./hostFixtures/packageSmokeLogs";
import { selectSoleVsix, verifyVsixPackage } from "../../scripts/verifyVsixPackage.js";
import en from "../../src/webviews/i18n/en.json";
import { createBlameAgeFixture } from "./hostFixtures/blameAgeFixture";
import { expectBlameAgeColors } from "./pageObjects/blameAnnotations";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, "../..");

interface PackageManifest {
    readonly name: string;
    readonly publisher: string;
    readonly version: string;
}

/**
 * Runs one package-management command against the smoke test's fresh profile.
 *
 * @param options Resolved VS Code executable, isolated directories, and operation.
 * @returns Raw stdout and stderr from the CLI process.
 */
async function runPackageCli(options: {
    readonly executablePath: string;
    readonly directories: {
        readonly userDataDir: string;
        readonly extensionsDir: string;
    };
    readonly operation:
        { readonly kind: "install"; readonly vsixPath: string } | { readonly kind: "list" };
    readonly environment: NodeJS.ProcessEnv;
}): Promise<{ readonly stdout: string; readonly stderr: string }> {
    const cliArgs = resolveCliArgsFromVSCodeExecutablePath(options.executablePath, {
        reuseMachineInstall: true,
    });
    const invocation = buildPackageCliInvocation({
        cliArgs,
        userDataDir: options.directories.userDataDir,
        extensionsDir: options.directories.extensionsDir,
        operation: options.operation,
    });
    return execFileAsync(invocation.executablePath, [...invocation.args], {
        env: toElectronLaunchEnv(options.environment),
        maxBuffer: 2 * 1024 * 1024,
        shell: invocation.useShell,
    });
}

test.describe("installed VSIX package smoke", () => {
    test("installs the root VSIX and mounts IntelliGit from the installed extension", async ({}, testInfo) => {
        test.setTimeout(180_000);
        const directoriesToClean: string[] = [];
        const mergeErrors: string[] = [];
        let userDataDir: string | undefined;
        let electronApp: ElectronApplication | undefined;

        try {
            const packageManifest = JSON.parse(
                await readFile(path.join(REPO_ROOT, "package.json"), "utf8"),
            ) as PackageManifest;
            const expectedExtensionVersion = `${packageManifest.publisher}.${packageManifest.name}@${packageManifest.version}`;
            const vsixPath = selectSoleVsix(REPO_ROOT);
            const packageVerification = await verifyVsixPackage({
                cwd: REPO_ROOT,
                vsixPath,
                skipVsceSelection: true,
            });
            if (!packageVerification.ok) {
                throw new Error(
                    `Root VSIX failed package verification:\n${packageVerification.errors.join("\n")}`,
                );
            }

            const environment = await createSanitizedGitEnv(directoriesToClean);
            // The installed package path must not activate the development-only control channel,
            // even when a caller's ambient shell happens to carry those variables.
            delete environment.INTELLIGIT_E2E;
            delete environment.INTELLIGIT_E2E_CHANNEL_DIR;
            const workspacePath = await createThrowawayGitRepo(environment, directoriesToClean);
            // A real TypeScript revision proves packaged syntax assets load, beyond mounting React.
            await writeFile(
                path.join(workspacePath, "package-smoke.ts"),
                "export const answer = 42;\n",
            );
            await execFileAsync("git", ["add", "package-smoke.ts"], {
                cwd: workspacePath,
                env: environment,
            });
            await execFileAsync("git", ["commit", "--quiet", "-m", "Add syntax fixture"], {
                cwd: workspacePath,
                env: environment,
            });
            const blameFile = await createBlameAgeFixture(workspacePath, environment);
            userDataDir = await mkdtemp(path.join(tmpdir(), "intelligit-package-smoke-profile-"));
            const extensionsDir = await mkdtemp(
                path.join(tmpdir(), "intelligit-package-smoke-extensions-"),
            );
            directoriesToClean.push(userDataDir, extensionsDir);
            await seedProfileSettings(userDataDir);

            const requestedVSCodeVersion = resolveVSCodeVersion(process.env);
            const executablePath = await resolveVSCodeExecutable(REPO_ROOT, requestedVSCodeVersion);
            console.log(
                `[package smoke] resolved VS Code ${requestedVSCodeVersion}: ${executablePath}`,
            );
            console.log(`[package smoke] root VSIX: ${vsixPath}`);

            await runPackageCli({
                executablePath,
                directories: { userDataDir, extensionsDir },
                operation: { kind: "install", vsixPath },
                environment,
            });
            const listResult = await runPackageCli({
                executablePath,
                directories: { userDataDir, extensionsDir },
                operation: { kind: "list" },
                environment,
            });
            assertExactInstalledExtensionVersion(listResult.stdout, expectedExtensionVersion);
            const installedExtensionLine = listResult.stdout
                .split(/\r?\n/)
                .map((line) => line.trim())
                .find((line) =>
                    line
                        .toLowerCase()
                        .startsWith(
                            `${packageManifest.publisher}.${packageManifest.name}@`.toLowerCase(),
                        ),
                );
            console.log(
                `[package smoke] exact installed extension: ${installedExtensionLine} ` +
                    `(manifest: ${expectedExtensionVersion})`,
            );

            const launchArgs = buildInstalledExtensionLaunchArgs({
                userDataDir,
                extensionsDir,
                workspacePath,
            });
            expect(launchArgs).not.toContainEqual(
                expect.stringMatching(/^--extensionDevelopmentPath=/),
            );
            console.log("[package smoke] installed launch has no --extensionDevelopmentPath");

            electronApp = await electron.launch({
                executablePath,
                args: [...launchArgs],
                env: toElectronLaunchEnv(environment),
                timeout: 60_000,
            });
            const window = await electronApp.firstWindow();
            window.on("console", (message) => {
                if (message.text().includes("[IntelliGit] Merge editor operation failed:")) {
                    mergeErrors.push(message.text().slice(0, 16 * 1024));
                    if (mergeErrors.length > 16) mergeErrors.shift();
                }
            });
            await window.waitForLoadState("domcontentloaded");
            await dismissFirstRunDialogs(window);

            const intelliGitView = new IntelliGitView(window);
            const frame = await intelliGitView.reveal();
            const root = frame.locator("#root");
            await expect(root).toBeVisible();
            // The workbench may replace a webview's `#active-frame` after its document has already
            // rendered, and `locator.evaluate` does not retry across that swap -- it fails outright
            // with "Frame was detached". `toBeVisible` above survives it because web-first
            // assertions re-resolve; a bare `evaluate` between two of them does not, so the read
            // repeats under `toPass` and a swap becomes a retry rather than a red pipeline.
            // Observed on VS Code 1.96.0 in CI run 32411770447, green on an unmodified re-run.
            let childCount = 0;
            await expect(async () => {
                childCount = await root.evaluate((element) => element.children.length);
                expect(childCount).toBeGreaterThan(0);
            }).toPass({ timeout: 30_000, intervals: [250] });
            console.log(
                `[package smoke] IntelliGit activity-bar webview mounted (#root children: ${childCount})`,
            );
            const workbench = new Workbench(window);
            await workbench.openFile(blameFile);
            await workbench.runCommand("IntelliGit: Annotate with Git Blame");
            const nativeEditor = window
                .locator(".editor-group-container .monaco-editor:visible")
                .first();
            // This intermediate shade needs dark text even in Dark Modern, exercising relative-color support.
            const blameColors = await expectBlameAgeColors(nativeEditor, [0, 65, 100]);
            const runtime = await electronApp.evaluate(({ app }) => ({
                applicationVersion: app.getVersion(),
                node: process.versions.node,
                electron: process.versions.electron,
                chrome: process.versions.chrome,
            }));
            await testInfo.attach("installed-blame-age-colors.json", {
                body: JSON.stringify({ runtime, ...blameColors }),
                contentType: "application/json",
            });
            console.log(
                `[package smoke] installed blame age colors and contrast verified: ${JSON.stringify(runtime)}`,
            );
            await workbench.runCommand("IntelliGit: Annotate with Git Blame");
            await expectBlameAgeColors(nativeEditor, []);
            await workbench.openFile("package-smoke.ts");
            const [historyWindow] = await Promise.all([
                electronApp.waitForEvent("window", { timeout: 30_000 }),
                new Workbench(window).runCommand("IntelliGit: Show File History"),
            ]);
            const history = await new IntelliGitView(historyWindow).revealFileHistory();
            await expect(history.locator(".file-history")).toBeVisible({ timeout: 30_000 });
            await expect(history.locator(".code-lines").first()).toContainText(
                "export const answer = 42;",
            );
            // Shiki initializes after the first render; use the same startup bound as the window.
            await expect(history.locator('.code-lines span[style*="color"]').first()).toBeVisible({
                timeout: 30_000,
            });
            console.log(
                "[package smoke] installed History window renders syntax-highlighted revision",
            );
            await historyWindow.close();
            await runGitRaw(workspacePath, ["checkout", "-b", "incoming"], environment);
            await writeFile(
                path.join(workspacePath, "package-smoke.ts"),
                "export const answer = 43;\n",
            );
            await runGitRaw(workspacePath, ["commit", "-am", "Incoming edit"], environment);
            await runGitRaw(workspacePath, ["checkout", "main"], environment);
            await writeFile(
                path.join(workspacePath, "package-smoke.ts"),
                "export const answer = 44;\n",
            );
            await runGitRaw(workspacePath, ["commit", "-am", "Local edit"], environment);
            await runGitRaw(workspacePath, ["merge", "incoming"], environment).catch(
                () => undefined,
            );
            expect(await runGitRaw(workspacePath, ["ls-files", "-u"], environment)).not.toBe("");
            await new Workbench(window).runCommand("Open Conflict Session");
            const conflicts = await intelliGitView.revealConflictSession();
            await expect(conflicts.locator("tbody tr.row")).toHaveCount(1);
            await conflicts.locator("tbody tr.row").click();
            const merge = await intelliGitView.revealMergeWorkbench();
            await expect(
                merge.locator('[data-testid="merge-editor-1"] .cm-content'),
            ).toHaveAttribute("contenteditable", "true");
            await expect(merge.locator('.cm-content span[style*="color"]').first()).toBeVisible();
            // A lingering workbench tab tooltip can cover this webview toolbar on Linux.
            await window.mouse.move(0, 0);
            await window.keyboard.press("Escape");
            await expect(window.locator(".context-view .monaco-hover:visible")).toHaveCount(0);
            await merge
                .locator(".merge-toolbar")
                .getByRole("button", {
                    name: en["merge.toolbar.acceptAllYours.label"],
                    exact: true,
                })
                .click();
            await merge.getByRole("button", { name: "Apply", exact: true }).click();
            await expect
                .poll(() => runGitRaw(workspacePath, ["ls-files", "-u"], environment))
                .toBe("");
            expect(await runGitRaw(workspacePath, ["show", ":package-smoke.ts"], environment)).toBe(
                "export const answer = 44;\n",
            );
            console.log(
                "[package smoke] installed merge workbench resolves and stages a real conflict",
            );
            // On Windows the tab once refused Push and other actions, because VS Code and Git write
            // the drive letter differently (#597). Only a real host on a real drive shows that.
            await runGitRaw(workspacePath, ["commit", "-m", "Finish merge"], environment);
            const remotePath = await mkdtemp(
                path.join(tmpdir(), "intelligit-package-smoke-remote-"),
            );
            directoriesToClean.push(remotePath);
            await runGitRaw(remotePath, ["init", "--bare"], environment);
            await runGitRaw(workspacePath, ["remote", "add", "origin", remotePath], environment);
            await runGitRaw(workspacePath, ["push", "-u", "origin", "main"], environment);
            await writeFile(
                path.join(workspacePath, "package-smoke.ts"),
                "export const answer = 45;\n",
            );
            await workbench.runCommand("IntelliGit: Undock...");
            await workbench.pickQuickPick("Undock in Editor Tab");
            const tab = await intelliGitView.revealUndocked();
            const changes = new ChangesPanel(tab);
            await changes.stagePath("package-smoke.ts");
            await changes.typeCommitMessage("Commit from the tab");
            await changes.commit();
            // A refusal shows only as a notification that goes away, so each one seen is kept.
            const notices = new Set<string>();
            const expectLastCommit = (repository: string): Promise<void> =>
                expect
                    .poll(
                        async () => {
                            const shown = window.locator(
                                ".notifications-toasts .notification-toast",
                            );
                            for (const text of await shown.allInnerTexts()) notices.add(text);
                            const log = ["log", "-1", "--format=%s", "--name-only", "main"];
                            const last = await runGitRaw(repository, log, environment);
                            const lines = last.split("\n").filter(Boolean);
                            return lines[0] === "Commit from the tab"
                                ? lines
                                : [...lines, ...notices];
                        },
                        { timeout: 30_000 },
                    )
                    .toEqual(["Commit from the tab", "package-smoke.ts"]);
            await expectLastCommit(workspacePath);
            await tab
                .getByTestId("commit-panel-tab-row")
                .getByRole("button", { name: "Push", exact: true })
                .click();
            // Push opens the Push dialog; its Push sends the branch.
            const pushDialog = await intelliGitView.revealPushDialog();
            await expect(
                pushDialog.getByTestId("push-dialog-commits").getByRole("option"),
            ).toHaveText([/Commit from the tab/]);
            await pushDialog.getByRole("button", { name: "Push", exact: true }).click();
            await expectLastCommit(remotePath);
            console.log(
                "[package smoke] installed IntelliGit tab commits and pushes a ticked file",
            );
        } catch (error) {
            if (mergeErrors.length) {
                await testInfo.attach("merge-operation-errors.log", {
                    body: mergeErrors.join("\n"),
                    contentType: "text/plain",
                });
            }
            if (userDataDir) {
                try {
                    for (const log of await readPackageSmokeHostLogs(userDataDir)) {
                        await testInfo.attach(log.name, {
                            body: log.body,
                            contentType: "text/plain",
                        });
                    }
                } catch (diagnosticError) {
                    console.warn("Package smoke host logs unavailable:", diagnosticError);
                }
            }
            console.log(
                "Package smoke windows:",
                await electronApp
                    ?.evaluate(({ BrowserWindow }) =>
                        BrowserWindow.getAllWindows().map(
                            (window: {
                                getTitle(): string;
                                webContents: { getURL(): string };
                            }) => ({
                                title: window.getTitle(),
                                url: window.webContents.getURL(),
                            }),
                        ),
                    )
                    .catch(() => "unavailable"),
            );
            console.log(
                "Package smoke pages:",
                electronApp?.windows().map((page) => page.url()),
            );
            throw error;
        } finally {
            await electronApp?.close().catch(() => undefined);
            await cleanupDirectories(directoriesToClean);
        }
    });
});
