import { existsSync, readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { TOOLBAR_ICON_ACCENTS } from "../../../src/webviews/react/shared/tokens";

/**
 * The light-theme counterpart of a title-bar icon, and proof it ships.
 *
 * VS Code paints `icon` contributions as images, not masks, so it never
 * recolors them: a white glyph stays white on a light title bar, and a
 * dark-tuned accent keeps its dark-tuned lightness. Every family therefore
 * ships two files — `-white` pairs with `-ink`, `-color` with `-color-light` —
 * and pointing both manifest entries at the same file is the bug this guards.
 */
function expectLightVariant(darkIcon: string): string {
    const light = darkIcon.endsWith("-white.svg")
        ? darkIcon.replace(/-white\.svg$/, "-ink.svg")
        : darkIcon.replace(/-color\.svg$/, "-color-light.svg");
    expect(light).not.toBe(darkIcon);
    expect(existsSync(path.join(process.cwd(), light))).toBe(true);
    return light;
}

/** WCAG 2.1 contrast ratio between two `#rrggbb` colors. */
function contrastRatio(a: string, b: string): number {
    const luminance = (hex: string): number => {
        const [r, g, b2] = [1, 3, 5].map((i) => {
            const channel = parseInt(hex.slice(i, i + 2), 16) / 255;
            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b2;
    };
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
}

type WebviewContextMenuItem = {
    command?: string;
    submenu?: string;
    when?: string;
    group?: string;
};

type CommandContribution = {
    command?: string;
    icon?: string | { light: string; dark: string };
};

type ExtensionManifest = {
    extensionKind?: string[];
    capabilities?: { virtualWorkspaces?: { supported?: boolean } };
    activationEvents?: string[];
    contributes?: {
        commands?: CommandContribution[];
        menus?: {
            [key: string]: WebviewContextMenuItem[] | undefined;
            commandPalette?: WebviewContextMenuItem[];
            "webview/context"?: WebviewContextMenuItem[];
            "view/title"?: WebviewContextMenuItem[];
        };
        configuration?: {
            properties?: Record<
                string,
                {
                    type?: string;
                    default?: unknown;
                    scope?: string;
                    enum?: unknown[];
                    enumDescriptions?: string[];
                    markdownDescription?: string;
                    properties?: Record<string, { type?: string; default?: unknown }>;
                }
            >;
        };
    };
};

describe("extension manifest", () => {
    it("contributes native partial changes only to editor context surfaces", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const command = "intelligit.openPartialChanges";
        expect(
            manifest.contributes?.commands?.filter((entry) => entry.command === command),
        ).toEqual([{ command, title: "%command.openPartialChanges%", category: "%intelligit%" }]);
        const menus = manifest.contributes?.menus ?? {};
        // A Git diff's left side reports the right side's file scheme, so it needs its own guard.
        for (const [surface, when] of [
            ["intelligit.editorContext", "resourceScheme == file && !isInDiffLeftEditor"],
            ["editor/title/context", "resourceScheme == file"],
        ] as const) {
            expect(menus[surface]?.filter((entry) => entry.command === command)).toEqual([
                { command, when, group: "0_commit@3" },
            ]);
        }
        for (const surface of [
            "editor/title",
            "intelligit.fileContext",
            "explorer/context",
            "commandPalette",
        ]) {
            expect(menus[surface]?.filter((entry) => entry.command === command) ?? []).toEqual([]);
        }
        expect(menus["editor/title/context"]).toContainEqual(
            expect.objectContaining({ submenu: "intelligit.fileContext" }),
        );
        expect(menus["editor/context"]).toContainEqual(
            expect.objectContaining({ submenu: "intelligit.editorContext" }),
        );
        expect(menus["explorer/context"]).toContainEqual(
            expect.objectContaining({ submenu: "intelligit.fileContext" }),
        );
        const catalog = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.nls.json"), "utf8"),
        );
        expect(catalog["command.openPartialChanges"]).toBe("Open Partial Changes");
    });

    it("requires the workspace extension host and refuses virtual-only filesystem workspaces", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        expect(manifest.extensionKind).toEqual(["workspace"]);
        expect(manifest.capabilities?.virtualWorkspaces?.supported).toBe(false);
    });
    it("contributes commit file context actions to the undocked webview", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const contextMenu = manifest.contributes?.menus?.["webview/context"] ?? [];
        const commitFileCommands = [
            "intelligit.commitFileCompareWithLocal",
            "intelligit.commitFileCherryPickChange",
            "intelligit.commitFileRevertChange",
        ];

        for (const command of commitFileCommands) {
            const item = contextMenu.find((entry) => entry.command === command);
            expect(item?.when).toContain("webviewId == 'intelligit.commitGraph'");
            expect(item?.when).toContain("webviewId == 'intelligit.commitFiles'");
            expect(item?.when).toContain("webviewId == 'intelligit.undocked'");
            expect(item?.when).toContain("webviewSection == 'commitInfoFile'");
        }
    });

    it("limits ignored commit-panel file context actions to delete and refresh", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const commands = manifest.contributes?.commands ?? [];
        const contextMenu = manifest.contributes?.menus?.["webview/context"] ?? [];
        const itemFor = (command: string): WebviewContextMenuItem | undefined =>
            contextMenu.find((entry) => entry.command === command);

        expect(commands.some((entry) => entry.command === "intelligit.fileShowHistory")).toBe(
            false,
        );
        expect(commands.some((entry) => entry.command === "intelligit.fileRefreshing")).toBe(false);
        expect(itemFor("intelligit.fileShowHistory")).toBeUndefined();
        expect(itemFor("intelligit.fileDelete")?.when).toBe(
            "webviewId == 'intelligit.commitPanel' && webviewSection == 'file'",
        );
        expect(itemFor("intelligit.fileRefresh")?.when).toBe(
            "webviewId == 'intelligit.commitPanel' && webviewSection == 'file'",
        );
        expect(itemFor("intelligit.fileRefreshing")).toBeUndefined();

        for (const command of [
            "intelligit.fileRollback",
            "intelligit.fileJumpToSource",
            "intelligit.fileShelve",
        ]) {
            expect(itemFor(command)?.when).toContain("&& !webviewIgnoredFile");
        }
    });

    it("contributes Add to VCS only for unversioned rows in both commit-panel webviews", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const commands = manifest.contributes?.commands ?? [];
        const contextMenu = manifest.contributes?.menus?.["webview/context"] ?? [];
        const commandPalette = manifest.contributes?.menus?.commandPalette ?? [];
        const item = contextMenu.find((entry) => entry.command === "intelligit.fileAddToVcs");
        const paletteItem = commandPalette.find(
            (entry) => entry.command === "intelligit.fileAddToVcs",
        );

        expect(commands.some((entry) => entry.command === "intelligit.fileAddToVcs")).toBe(true);
        expect(item?.when).toContain("webviewId == 'intelligit.commitPanel'");
        expect(item?.when).toContain("webviewId == 'intelligit.undocked'");
        expect(item?.when).toContain("webviewSection == 'file'");
        expect(item?.when).toContain("webviewUnversionedFile == true");
        expect(paletteItem?.when).toBe("false");
    });

    it("contributes Add to .gitignore for unversioned rows and folders, and open/reveal for ignored rows", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const commands = manifest.contributes?.commands ?? [];
        const contextMenu = manifest.contributes?.menus?.["webview/context"] ?? [];
        const commandPalette = manifest.contributes?.menus?.commandPalette ?? [];
        const itemFor = (command: string) => contextMenu.find((entry) => entry.command === command);
        const ignoreCommands = [
            "intelligit.fileAddToGitignore",
            "intelligit.ignoredFileOpen",
            "intelligit.ignoredFileReveal",
        ];

        for (const command of ignoreCommands) {
            expect(commands.some((entry) => entry.command === command)).toBe(true);
            expect(commandPalette.find((entry) => entry.command === command)?.when).toBe("false");
            expect(itemFor(command)?.when).toContain("webviewId == 'intelligit.commitPanel'");
            expect(itemFor(command)?.when).toContain("webviewId == 'intelligit.undocked'");
        }
        expect(itemFor("intelligit.fileAddToGitignore")?.when).toContain(
            "(webviewSection == 'file' && webviewUnversionedFile == true) || webviewSection == 'unversionedFolder'",
        );
        expect(itemFor("intelligit.ignoredFileOpen")?.when).toContain(
            "webviewSection == 'ignoredFile' && !webviewIgnoredDirectory",
        );
        expect(itemFor("intelligit.ignoredFileReveal")?.when).toContain(
            "webviewSection == 'ignoredFile'",
        );
        // Ignored rows never offer anything that would commit, roll back or shelve them.
        for (const entry of contextMenu) {
            if (entry.when?.includes("'ignoredFile'"))
                expect(ignoreCommands).toContain(entry.command);
        }
        expect(manifest.contributes?.menus?.["intelligit.fileContext"]).toContainEqual({
            command: "intelligit.fileAddToGitignore",
            when: "resourceScheme == file",
            group: "0_commit@3",
        });
    });

    it("contributes graph git actions to the native sidebar view title", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const commands = manifest.contributes?.commands ?? [];
        const commandPalette = manifest.contributes?.menus?.commandPalette ?? [];
        const titleMenu = manifest.contributes?.menus?.["view/title"] ?? [];

        const actions = [
            [
                "intelligit.graph.sync",
                "intelligit.graph.sync.color",
                "navigation@1",
                "media/icons/git-sync-white.svg",
                "media/icons/git-sync-color.svg",
            ],
            [
                "intelligit.graph.fetch",
                "intelligit.graph.fetch.color",
                "navigation@2",
                "media/icons/git-fetch-white.svg",
                "media/icons/git-fetch-color.svg",
            ],
            [
                "intelligit.graph.pull",
                "intelligit.graph.pull.color",
                "navigation@3",
                "media/icons/git-pull-white.svg",
                "media/icons/git-pull-color.svg",
            ],
            [
                "intelligit.graph.push",
                "intelligit.graph.push.color",
                "navigation@4",
                "media/icons/git-push-white.svg",
                "media/icons/git-push-color.svg",
            ],
        ] as const;

        for (const [command, colorCommand, group, icon, colorIcon] of actions) {
            const item = titleMenu.find((entry) => entry.command === command);
            const colorItem = titleMenu.find((entry) => entry.command === colorCommand);
            const commandContribution = commands.find((entry) => entry.command === command);
            const colorCommandContribution = commands.find(
                (entry) => entry.command === colorCommand,
            );
            const paletteItem = commandPalette.find((entry) => entry.command === command);
            const colorPaletteItem = commandPalette.find((entry) => entry.command === colorCommand);

            expect(item?.when).toBe(
                "view == intelligit.sidebarGraph && config.intelligit.icons != color",
            );
            expect(colorItem?.when).toBe(
                "view == intelligit.sidebarGraph && config.intelligit.icons == color",
            );
            expect(item?.group).toBe(group);
            expect(colorItem?.group).toBe(group);
            expect(commandContribution?.icon).toEqual({
                light: expectLightVariant(icon),
                dark: icon,
            });
            expect(colorCommandContribution?.icon).toEqual({
                light: expectLightVariant(colorIcon),
                dark: colorIcon,
            });
            expect(paletteItem?.when).toBe("false");
            expect(colorPaletteItem?.when).toBe("false");
        }

        const indicator = titleMenu.find(
            (entry) => entry.command === "intelligit.sidebarRepositoryIndicator",
        );
        const colorIndicator = titleMenu.find(
            (entry) => entry.command === "intelligit.sidebarRepositoryIndicator.color",
        );
        const indicatorContribution = commands.find(
            (entry) => entry.command === "intelligit.sidebarRepositoryIndicator",
        );
        const colorIndicatorContribution = commands.find(
            (entry) => entry.command === "intelligit.sidebarRepositoryIndicator.color",
        );
        const indicatorPalette = commandPalette.find(
            (entry) => entry.command === "intelligit.sidebarRepositoryIndicator",
        );
        const colorIndicatorPalette = commandPalette.find(
            (entry) => entry.command === "intelligit.sidebarRepositoryIndicator.color",
        );

        expect(indicator).toBeUndefined();
        expect(colorIndicator).toBeUndefined();
        expect(indicatorContribution?.icon).toEqual({
            light: "media/icons/select-repository-ink.svg",
            dark: "media/icons/select-repository-white.svg",
        });
        expect(colorIndicatorContribution?.icon).toEqual({
            light: "media/icons/select-repository-color-light.svg",
            dark: "media/icons/select-repository-color.svg",
        });
        expect(indicatorPalette?.when).toBe("false");
        expect(colorIndicatorPalette?.when).toBe("false");
        expect(
            titleMenu.find(
                (entry) =>
                    entry.command === "intelligit.selectRepository" &&
                    entry.when?.includes("intelligit.sidebarGraph"),
            ),
        ).toBeUndefined();
        expect(
            titleMenu.find(
                (entry) =>
                    entry.command === "intelligit.selectRepository.color" &&
                    entry.when?.includes("intelligit.sidebarGraph"),
            ),
        ).toBeUndefined();
    });

    it("contributes color variants for native commit graph title actions", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const commands = manifest.contributes?.commands ?? [];
        const activationEvents = manifest.activationEvents ?? [];
        const commandPalette = manifest.contributes?.menus?.commandPalette ?? [];
        const titleMenu = manifest.contributes?.menus?.["view/title"] ?? [];

        const actions = [
            [
                "intelligit.refresh",
                "intelligit.refresh.color",
                "view == intelligit.commitGraph",
                "media/icons/refresh-white.svg",
                "media/icons/refresh-color.svg",
            ],
            [
                "intelligit.selectRepository",
                "intelligit.selectRepository.color",
                "view == intelligit.commitGraph",
                "media/icons/select-repository-white.svg",
                "media/icons/select-repository-color.svg",
            ],
            [
                "intelligit.openUndocked",
                "intelligit.openUndocked.color",
                "(view == intelligit.commitGraph || view == intelligit.sidebarGraph) && config.intelligit.undockableWindowButtonVisability",
                "media/icons/undock-white.svg",
                "media/icons/undock-color.svg",
            ],
        ] as const;

        for (const [command, colorCommand, baseWhen, icon, colorIcon] of actions) {
            const item = titleMenu.find((entry) => entry.command === command);
            const colorItem = titleMenu.find((entry) => entry.command === colorCommand);
            const commandContribution = commands.find((entry) => entry.command === command);
            const colorCommandContribution = commands.find(
                (entry) => entry.command === colorCommand,
            );
            const colorPaletteItem = commandPalette.find((entry) => entry.command === colorCommand);

            expect(item?.when).toBe(`${baseWhen} && config.intelligit.icons != color`);
            expect(colorItem?.when).toBe(`${baseWhen} && config.intelligit.icons == color`);
            expect(item?.group).toBe("navigation");
            expect(colorItem?.group).toBe("navigation");
            expect(commandContribution?.icon).toEqual({
                light: expectLightVariant(icon),
                dark: icon,
            });
            expect(colorCommandContribution?.icon).toEqual({
                light: expectLightVariant(colorIcon),
                dark: colorIcon,
            });
            expect(colorPaletteItem?.when).toBe("false");
            expect(activationEvents).toContain(`onCommand:${command}`);
            expect(activationEvents).toContain(`onCommand:${colorCommand}`);
        }
    });

    it("contributes the open-repository action to the sidebar graph title", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const commands = manifest.contributes?.commands ?? [];
        const activationEvents = manifest.activationEvents ?? [];
        const commandPalette = manifest.contributes?.menus?.commandPalette ?? [];
        const titleMenu = manifest.contributes?.menus?.["view/title"] ?? [];

        for (const [command, iconSuffix, iconsClause] of [
            ["intelligit.openRepository", "white", "!="],
            ["intelligit.openRepository.color", "color", "=="],
        ] as const) {
            const item = titleMenu.find((entry) => entry.command === command);
            expect(item?.when).toBe(
                `view == intelligit.sidebarGraph && config.intelligit.icons ${iconsClause} color`,
            );
            // Sits after push (@4) in the same toolbar as sync/fetch/pull/push.
            expect(item?.group).toBe("navigation@5");

            const icon = `media/icons/open-repository-${iconSuffix}.svg`;
            expect(commands.find((entry) => entry.command === command)?.icon).toEqual({
                light: expectLightVariant(icon),
                dark: icon,
            });
            expect(activationEvents).toContain(`onCommand:${command}`);
        }

        // The color duplicate exists only to swap the icon; two identical entries in the
        // palette is the bug every other icon pair here hides the same way.
        expect(
            commandPalette.find((entry) => entry.command === "intelligit.openRepository.color")
                ?.when,
        ).toBe("false");
        expect(
            commandPalette.find((entry) => entry.command === "intelligit.openRepository"),
        ).toBeUndefined();
    });

    it("keeps the commit tab bar's open-repository button in step with the native icon", () => {
        // The action ships twice — a static SVG in the view title, and an inline glyph in
        // the webview tab bar. Nothing links them at runtime, so editing one and not the
        // other is silent. Same guard the sync/fetch/pull/push pair gets below.
        const tabBarSource = readFileSync(
            path.join(process.cwd(), "src/webviews/react/commit-panel/components/TabBar.tsx"),
            "utf8",
        );
        const start = tabBarSource.indexOf('label={t("common.openRepository")}');
        expect(start).toBeGreaterThanOrEqual(0);
        const end = tabBarSource.indexOf("</GitActionButton>", start);
        expect(end).toBeGreaterThan(start);
        const iconBlock = tabBarSource.slice(start, end);

        expect(iconBlock).toContain("color={TOOLBAR_ICON_ACCENTS.openRepository}");
        // The tab bar resolves its accent through a host token; the native icon is a static
        // file and cannot, so they meet at the token's fallback value.
        expect(TOOLBAR_ICON_ACCENTS.openRepository).toContain("#8fd5ff");

        const darkSvg = readFileSync(
            path.join(process.cwd(), "media/icons/open-repository-color.svg"),
            "utf8",
        );
        const lightSvg = readFileSync(
            path.join(process.cwd(), "media/icons/open-repository-color-light.svg"),
            "utf8",
        );
        expect(darkSvg).toContain("#8fd5ff");
        const lightFill = lightSvg.match(/#[0-9a-f]{6}/)?.[0];
        expect(lightFill).toBeDefined();
        expect(contrastRatio(lightFill as string, "#f3f3f3")).toBeGreaterThanOrEqual(3);

        for (const pathData of [
            "M1.5 1H6v1H2v12h12v-4h1v4.5l-.5.5h-13l-.5-.5v-13l.5-.5z",
            "M15 1.5V6h-1V2.707L8.354 8.354l-.707-.707L13.293 2H10V1h4.5l.5.5z",
        ]) {
            expect(iconBlock).toContain(`d="${pathData}"`);
            expect(darkSvg).toContain(`d="${pathData}"`);
            expect(lightSvg).toContain(`d="${pathData}"`);
        }
    });

    it("keeps native sidebar color icons matching the commit tab toolbar icons", () => {
        const tabBarSource = readFileSync(
            path.join(process.cwd(), "src/webviews/react/commit-panel/components/TabBar.tsx"),
            "utf8",
        );
        const icons = [
            {
                name: "sync",
                color: "#c8a2ff",
                paths: [
                    "M13 2v4H9l1.55-1.55A4.4 4.4 0 0 0 3.9 6.2l-.94-.34A5.4 5.4 0 0 1 11.25 3.75L13 2zM3 14v-4h4l-1.55 1.55A4.4 4.4 0 0 0 12.1 9.8l.94.34a5.4 5.4 0 0 1-8.29 2.11L3 14z",
                ],
            },
            {
                name: "fetch",
                color: "#4ec7d6",
                paths: [
                    "M5 12.5h-.5a2.8 2.8 0 0 1-.35-5.58A4.1 4.1 0 0 1 12 5.8a2.9 2.9 0 0 1 .5 5.7H11",
                    "M8 6.7v5.6m-2.1-2L8 12.4l2.1-2.1",
                ],
            },
            {
                name: "pull",
                color: "#ff9e64",
                paths: [
                    "M7.5 1h1v8.1l2.15-2.15.7.7L8 11 4.65 7.65l.7-.7L7.5 9.1V1z",
                    "M3 13h10v1H3v-1z",
                ],
            },
            {
                name: "push",
                color: "#a6e3a1",
                paths: [
                    "M8 1l3.35 3.35-.7.7L8.5 2.9V11h-1V2.9L5.35 5.05l-.7-.7L8 1z",
                    "M3 13h10v1H3v-1z",
                ],
            },
        ] as const;

        for (const icon of icons) {
            const labelNeedle = `label={t("common.${icon.name}")}`;
            const start = tabBarSource.indexOf(labelNeedle);
            expect(start).toBeGreaterThanOrEqual(0);
            const end = tabBarSource.indexOf("</GitActionButton>", start);
            expect(end).toBeGreaterThan(start);
            const iconBlock = tabBarSource.slice(start, end);
            const svg = readFileSync(
                path.join(process.cwd(), `media/icons/git-${icon.name}-color.svg`),
                "utf8",
            );
            const lightSvg = readFileSync(
                path.join(process.cwd(), `media/icons/git-${icon.name}-color-light.svg`),
                "utf8",
            );
            // The webview resolves its accent through a host token; the native icon is a
            // static file and cannot. They stay in sync through the token's fallback,
            // which is the value the dark-theme SVG paints. The tab bar names the
            // *action* rather than a hue, so reassigning an accent in
            // `TOOLBAR_ICON_ACCENTS` fails here until the native icon follows.
            expect(iconBlock).toContain(`color={TOOLBAR_ICON_ACCENTS.${icon.name}}`);
            expect(TOOLBAR_ICON_ACCENTS[icon.name]).toContain(icon.color);
            expect(svg).toContain(icon.color);
            // The light variant is a different file because a static SVG cannot follow
            // the theme. It has to clear 3:1 (WCAG 1.4.11) on the light title bar.
            const lightFill = lightSvg.match(/#[0-9a-f]{6}/)?.[0];
            expect(lightFill).toBeDefined();
            expect(contrastRatio(lightFill as string, "#f3f3f3")).toBeGreaterThanOrEqual(3);
            for (const pathData of icon.paths) {
                expect(iconBlock).toContain(`d="${pathData}"`);
                expect(svg).toContain(`d="${pathData}"`);
                expect(lightSvg).toContain(`d="${pathData}"`);
            }
        }
    });

    it("offers every host-config provider id in the commitChecks.hosts enum", () => {
        // The setting schema's enum is what VS Code validates user input against. If a
        // provider id is accepted by the runtime host-map normalizer but missing from this
        // enum, users get a red squiggle and cannot configure it. This guards that drift:
        // the manifest enum must list exactly the self-hosted (host-configurable) ids.
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const hostsSetting = manifest.contributes?.configuration?.properties?.[
            "intelligit.commitChecks.hosts"
        ] as { additionalProperties?: { enum?: string[] } } | undefined;
        const providerEnum = hostsSetting?.additionalProperties?.enum ?? [];

        expect(providerEnum).toContain("gitlab");
        expect(providerEnum).toContain("bitbucket-server");
        // Fixed-host SaaS ids must NOT be configurable here (mapping a host to them is
        // meaningless and the normalizer drops them).
        expect(providerEnum).not.toContain("github");
        expect(providerEnum).not.toContain("bitbucket-cloud");
        expect([...providerEnum].sort()).toEqual(["bitbucket-server", "gitlab"]);
    });

    it("offers Merge from Explorer, editor tab, and editor file menus", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        for (const menu of ["intelligit.fileContext", "intelligit.editorContext"]) {
            expect(manifest.contributes?.menus?.[menu]).toContainEqual({
                command: "intelligit.fileMerge",
                when: "resourceScheme == file",
                group: "4_branch@1",
            });
        }
    });

    it("offers localized Rebase beside Merge in native file menus", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        expect(manifest.contributes?.commands).toContainEqual(
            expect.objectContaining({
                command: "intelligit.fileRebase",
                title: "%command.rebase%",
            }),
        );
        for (const menu of ["intelligit.fileContext", "intelligit.editorContext"]) {
            expect(manifest.contributes?.menus?.[menu]).toContainEqual({
                command: "intelligit.fileRebase",
                when: "resourceScheme == file",
                group: "4_branch@2",
            });
        }
    });

    it("offers localized Branches after Rebase in all native Git file menus", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        expect(manifest.contributes?.commands).toContainEqual(
            expect.objectContaining({
                command: "intelligit.fileBranches",
                title: "%command.branches%",
            }),
        );
        for (const menu of ["intelligit.fileContext", "intelligit.editorContext"]) {
            expect(manifest.contributes?.menus?.[menu]).toContainEqual({
                command: "intelligit.fileBranches",
                when: "resourceScheme == file",
                group: "4_branch@3",
            });
        }
        expect(
            manifest.contributes?.commands?.filter(
                (entry) => entry.command === "intelligit.fileBranches",
            ),
        ).toHaveLength(1);
    });

    it("offers localized New Branch after Branches in both file-menu contributions", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        expect(manifest.contributes?.commands).toContainEqual(
            expect.objectContaining({
                command: "intelligit.fileNewBranch",
                title: "%command.fileNewBranch%",
            }),
        );
        for (const menu of ["intelligit.fileContext", "intelligit.editorContext"]) {
            expect(manifest.contributes?.menus?.[menu]).toContainEqual({
                command: "intelligit.fileNewBranch",
                when: "resourceScheme == file",
                group: "4_branch@4",
            });
        }
        expect(
            manifest.contributes?.commands?.filter(
                (entry) => entry.command === "intelligit.fileNewBranch",
            ),
        ).toHaveLength(1);
    });

    it("offers Add to VCS from Explorer, editor tab, and editor file menus", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        for (const menu of ["intelligit.fileContext", "intelligit.editorContext"]) {
            expect(manifest.contributes?.menus?.[menu]).toContainEqual({
                command: "intelligit.fileAddToVcs",
                when: "resourceScheme == file",
                group: "0_commit@2",
            });
        }
    });

    it("offers Commit File from Explorer, editor tab, and editor file menus", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        expect(manifest.contributes?.commands).toContainEqual({
            command: "intelligit.fileCommit",
            title: "%command.commitFile%",
            category: "%intelligit%",
            icon: "$(git-commit)",
        });
        for (const menu of ["intelligit.fileContext", "intelligit.editorContext"]) {
            expect(manifest.contributes?.menus?.[menu]).toContainEqual({
                command: "intelligit.fileCommit",
                when: "resourceScheme == file",
                group: "0_commit@1",
            });
        }
    });

    it("offers file comparison actions from Explorer and editor tab file menus", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const commands = manifest.contributes?.commands ?? [];
        const fileMenu = manifest.contributes?.menus?.["intelligit.fileContext"] ?? [];
        const command = commands.find(
            (entry) => entry.command === "intelligit.compareWithRevision",
        );
        const branchOrTagCommand = commands.find(
            (entry) => entry.command === "intelligit.compareWithBranch",
        );

        expect(command?.icon).toBe("$(compare-changes)");
        expect(branchOrTagCommand?.icon).toBe("$(git-compare)");
        expect(commands.find((entry) => entry.command === "intelligit.fileRollback")?.icon).toBe(
            "$(discard)",
        );
        expect(commands.find((entry) => entry.command === "intelligit.fileFetch")).toEqual({
            command: "intelligit.fileFetch",
            title: "%command.fetch%",
            category: "%intelligit%",
            icon: {
                light: "media/icons/git-fetch-ink.svg",
                dark: "media/icons/git-fetch-white.svg",
            },
        });
        expect(commands.find((entry) => entry.command === "intelligit.filePull")).toEqual({
            command: "intelligit.filePull",
            title: "%command.pull%",
            category: "%intelligit%",
            icon: {
                light: "media/icons/git-pull-ink.svg",
                dark: "media/icons/git-pull-white.svg",
            },
        });
        expect(commands.find((entry) => entry.command === "intelligit.filePush")).toEqual({
            command: "intelligit.filePush",
            title: "%command.push%",
            category: "%intelligit%",
            icon: {
                light: "media/icons/git-push-ink.svg",
                dark: "media/icons/git-push-white.svg",
            },
        });

        expect(manifest.contributes?.menus?.["editor/title/context"]).toContainEqual({
            submenu: "intelligit.fileContext",
            when: "resourceScheme == file",
            group: "2_history@1",
        });
        expect(manifest.contributes?.menus?.["explorer/context"]).toContainEqual({
            submenu: "intelligit.fileContext",
            when: "resourceScheme == file && !explorerResourceIsFolder",
            group: "2_history@1",
        });
        expect(manifest.contributes?.menus?.["explorer/context"]).toContainEqual({
            submenu: "intelligit.folderContext",
            when: "resourceScheme == file && explorerResourceIsFolder",
            group: "2_history@1",
        });
        expect(manifest.contributes?.menus?.["intelligit.folderContext"]).toEqual([
            {
                command: "intelligit.fileAddToGitignore",
                when: "resourceScheme == file",
                group: "0_commit@3",
            },
            {
                command: "intelligit.showFolderHistory",
                when: "resourceScheme == file",
                group: "2_history@1",
            },
        ]);
        expect(fileMenu).toContainEqual({
            command: "intelligit.compareWithRevision",
            when: "resourceScheme == file",
            group: "1_compare@1",
        });
        expect(fileMenu).toContainEqual({
            command: "intelligit.compareWithBranch",
            when: "resourceScheme == file",
            group: "1_compare@2",
        });
        expect(fileMenu.filter((entry) => entry.command === "intelligit.showFileDiff")).toEqual([
            {
                command: "intelligit.showFileDiff",
                when: "resourceScheme == file",
                group: "1_compare@3",
            },
        ]);
        expect(
            (manifest.contributes?.menus?.["intelligit.editorContext"] ?? []).filter(
                (entry) => entry.command === "intelligit.showFileDiff",
            ),
        ).toEqual([
            {
                command: "intelligit.showFileDiff",
                when: "resourceScheme == file",
                group: "1_compare@3",
            },
        ]);
        expect(manifest.contributes?.commands).toContainEqual(
            expect.objectContaining({
                command: "intelligit.showFileDiff",
                title: "%command.showFileDiff%",
                icon: "$(diff)",
            }),
        );
        expect(
            fileMenu.filter((entry) => entry.command === "intelligit.showCurrentRevision"),
        ).toEqual([
            {
                command: "intelligit.showCurrentRevision",
                when: "resourceScheme == file",
                group: "2_history@2",
            },
        ]);
        // The editor menu has Show History for Selection right after Show File History.
        expect(
            (manifest.contributes?.menus?.["intelligit.editorContext"] ?? []).filter(
                (entry) =>
                    entry.command === "intelligit.showSelectionHistory" ||
                    entry.command === "intelligit.showCurrentRevision",
            ),
        ).toEqual([
            {
                command: "intelligit.showSelectionHistory",
                when: "resourceScheme == file",
                group: "2_history@2",
            },
            {
                command: "intelligit.showCurrentRevision",
                when: "resourceScheme == file",
                group: "2_history@3",
            },
        ]);
        const showCurrentRevision = manifest.contributes?.commands?.find(
            (entry) => entry.command === "intelligit.showCurrentRevision",
        );
        expect(showCurrentRevision).toEqual(
            expect.objectContaining({ command: "intelligit.showCurrentRevision" }),
        );
        expect(showCurrentRevision).not.toHaveProperty("icon");

        const annotateCommands = commands.filter(
            (entry) => entry.command === "intelligit.annotateWithGitBlame",
        );
        expect(annotateCommands).toEqual([
            {
                command: "intelligit.annotateWithGitBlame",
                title: "%command.annotateWithGitBlame%",
                category: "%intelligit%",
                icon: "$(git-commit)",
            },
        ]);
        for (const [menu, annotateGroup] of [
            [fileMenu, "2_history@3"],
            [manifest.contributes?.menus?.["intelligit.editorContext"] ?? [], "2_history@4"],
        ] as const) {
            expect(
                menu.filter((entry) => entry.command === "intelligit.annotateWithGitBlame"),
            ).toEqual([
                {
                    command: "intelligit.annotateWithGitBlame",
                    when: "resourceScheme == file",
                    group: annotateGroup,
                },
            ]);
            expect(menu.filter((entry) => entry.command === "intelligit.fileFetch")).toEqual([
                {
                    command: "intelligit.fileFetch",
                    when: "resourceScheme == file",
                    group: "3_actions@2",
                },
            ]);
            expect(menu.filter((entry) => entry.command === "intelligit.filePull")).toEqual([
                {
                    command: "intelligit.filePull",
                    when: "resourceScheme == file",
                    group: "3_actions@3",
                },
            ]);
            expect(menu.filter((entry) => entry.command === "intelligit.filePush")).toEqual([
                {
                    command: "intelligit.filePush",
                    when: "resourceScheme == file",
                    group: "3_actions@4",
                },
            ]);
        }
        for (const menu of [
            fileMenu,
            manifest.contributes?.menus?.["intelligit.editorContext"] ?? [],
        ]) {
            expect(menu.filter((entry) => entry.command === "intelligit.fileRollback")).toEqual([
                {
                    command: "intelligit.fileRollback",
                    when: "resourceScheme == file",
                    group: "3_actions@1",
                },
            ]);
        }
        expect(
            (manifest.contributes?.menus?.["explorer/context"] ?? []).filter(
                (entry) => entry.submenu === "intelligit.fileContext",
            ),
        ).toHaveLength(1);
        expect(
            (manifest.contributes?.menus?.["editor/title/context"] ?? []).filter(
                (entry) => entry.submenu === "intelligit.fileContext",
            ),
        ).toHaveLength(1);
        expect(
            (manifest.contributes?.menus?.["editor/context"] ?? []).filter(
                (entry) => entry.submenu === "intelligit.editorContext",
            ),
        ).toHaveLength(1);
    });

    it("contributes the commitChecks.enabled feature toggle as a window-scoped boolean", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const setting =
            manifest.contributes?.configuration?.properties?.["intelligit.commitChecks.enabled"];

        expect(setting?.type).toBe("boolean");
        expect(setting?.default).toBe(true);
        // Window scope: read once at activation, takes effect after a reload (like hosts).
        expect(setting?.scope).toBe("window");
        expect(setting?.markdownDescription).toBe(
            "%configuration.commitChecks.enabled.markdownDescription%",
        );
    });

    it("contributes a per-provider commitChecks.providers object defaulting all to true", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const setting =
            manifest.contributes?.configuration?.properties?.["intelligit.commitChecks.providers"];

        expect(setting?.type).toBe("object");
        expect(setting?.scope).toBe("window");
        // The default object must enable every provider id the runtime understands, so an
        // empty/absent setting and the documented default agree.
        expect(setting?.default).toEqual({
            github: true,
            gitlab: true,
            "bitbucket-cloud": true,
            "bitbucket-server": true,
        });
        expect(setting?.markdownDescription).toBe(
            "%configuration.commitChecks.providers.markdownDescription%",
        );
    });

    it("contributes a commitChecks.ciCdFilter string defaulting to empty (built-in pattern)", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const setting =
            manifest.contributes?.configuration?.properties?.["intelligit.commitChecks.ciCdFilter"];

        expect(setting?.type).toBe("string");
        expect(setting?.default).toBe("");
        expect(setting?.scope).toBe("window");
        expect(setting?.markdownDescription).toBe(
            "%configuration.commitChecks.ciCdFilter.markdownDescription%",
        );
    });

    it("defines manifest NLS keys for the three new commitChecks settings", () => {
        const nls = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.nls.json"), "utf8"),
        ) as Record<string, string>;

        for (const key of [
            "configuration.commitChecks.enabled.markdownDescription",
            "configuration.commitChecks.providers.markdownDescription",
            "configuration.commitChecks.ciCdFilter.markdownDescription",
        ]) {
            expect(typeof nls[key]).toBe("string");
            expect(nls[key].length).toBeGreaterThan(0);
        }
        // Each description must tell the user the value is read at activation.
        expect(nls["configuration.commitChecks.enabled.markdownDescription"]).toMatch(/reload/i);
    });

    it("keeps the commit-check badge refresh reachable from the Command Palette", () => {
        // The badge popover's only other recovery path is a window reload: refreshBadges
        // clears the coordinator cache and the per-origin rate-limit buckets, so a bucket
        // parked by a bad provider response is unstuck from here. It was registered but
        // never contributed, which is invisible -- the palette simply does not list it.
        //
        // Targeted rather than derived: "registered" and "contributed" are deliberately
        // different sets (the `.color` duplicates are contributed and hidden; plenty of
        // internal ids are registered and never shown), so no general rule separates them.
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const nls = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.nls.json"), "utf8"),
        ) as Record<string, string>;
        const id = "intelligit.commitChecks.refreshBadges";

        const contributed = (manifest.contributes?.commands ?? []).find(
            (entry) => entry.command === id,
        );
        expect(contributed?.title).toBe("%command.commitChecksRefreshBadges%");
        expect(nls["command.commitChecksRefreshBadges"]).toBeTruthy();
        expect(
            (manifest.contributes?.menus?.commandPalette ?? []).find(
                (entry) => entry.command === id,
            ),
        ).toBeUndefined();

        // Listing it in the palette means it can be invoked in every activation mode, so
        // each mode must own a handler. Without the two placeholders VS Code answers the
        // palette entry with "command not found" whenever no repository is open.
        for (const file of [
            "src/activation/repositoryMode.ts",
            "src/activation/onboarding.ts",
            "src/activation/noRepositoryMode.ts",
        ]) {
            expect(readFileSync(path.join(process.cwd(), file), "utf8")).toContain(`"${id}"`);
        }
    });

    it("exposes the undock shortcut on both graph views with a visible-by-default setting", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const titleMenu = manifest.contributes?.menus?.["view/title"] ?? [];
        const setting =
            manifest.contributes?.configuration?.properties?.[
                "intelligit.undockableWindowButtonVisability"
            ];
        const undockButton = titleMenu.find((entry) => entry.command === "intelligit.openUndocked");
        const colorUndockButton = titleMenu.find(
            (entry) => entry.command === "intelligit.openUndocked.color",
        );

        expect(setting?.type).toBe("boolean");
        expect(setting?.default).toBe(true);
        expect(setting?.markdownDescription).toBe(
            "%configuration.undockableWindowButtonVisability.markdownDescription%",
        );
        expect(undockButton?.when).toBe(
            "(view == intelligit.commitGraph || view == intelligit.sidebarGraph) && config.intelligit.undockableWindowButtonVisability && config.intelligit.icons != color",
        );
        expect(colorUndockButton?.when).toBe(
            "(view == intelligit.commitGraph || view == intelligit.sidebarGraph) && config.intelligit.undockableWindowButtonVisability && config.intelligit.icons == color",
        );
    });

    it("contributes the commit file check-state bootstrap setting", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const setting =
            manifest.contributes?.configuration?.properties?.["intelligit.commitCheckState"];

        expect(setting).toMatchObject({
            type: "string",
            enum: ["allChecked", "noneChecked", "preserveSelection"],
            default: "noneChecked",
            scope: "window",
            markdownDescription: "%configuration.commitCheckState.markdownDescription%",
        });
        expect(setting?.enumDescriptions).toEqual([
            "%configuration.commitCheckState.enum.allChecked%",
            "%configuration.commitCheckState.enum.noneChecked%",
            "%configuration.commitCheckState.enum.preserveSelection%",
        ]);

        const nls = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.nls.json"), "utf8"),
        ) as Record<string, string>;
        for (const key of [
            "configuration.commitCheckState.enum.allChecked",
            "configuration.commitCheckState.enum.noneChecked",
            "configuration.commitCheckState.enum.preserveSelection",
            "configuration.commitCheckState.markdownDescription",
        ]) {
            expect(nls[key]).toBeTruthy();
        }
    });

    it("contributes the commit-list time format setting defaulting to the 12-hour clock", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const setting = manifest.contributes?.configuration?.properties?.["intelligit.timeFormat"];

        expect(setting).toMatchObject({
            type: "string",
            enum: ["12h", "24h"],
            default: "12h",
            scope: "window",
            markdownDescription: "%configuration.timeFormat.markdownDescription%",
        });
        expect(setting?.enumDescriptions).toEqual([
            "%configuration.timeFormat.enum.12h%",
            "%configuration.timeFormat.enum.24h%",
        ]);

        const nls = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.nls.json"), "utf8"),
        ) as Record<string, string>;
        for (const key of [
            "configuration.timeFormat.enum.12h",
            "configuration.timeFormat.enum.24h",
            "configuration.timeFormat.markdownDescription",
        ]) {
            expect(nls[key]).toBeTruthy();
        }
    });
    it("contributes the ordered GitHub submenu after Unstash on both shared native file menus", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as {
            contributes: {
                commands: Array<{ command: string; title: string }>;
                submenus: Array<{ id: string; label: string }>;
                menus: Record<
                    string,
                    Array<{ command?: string; submenu?: string; group?: string }>
                >;
            };
            activationEvents: string[];
        };
        const children = [
            "createPullRequest",
            "viewPullRequests",
            "syncFork",
            "createGist",
            "viewInBrowser",
            "shareProject",
            "cloneRepository",
            "manageAccounts",
        ].map((name) => `intelligit.github.${name}`);
        expect(manifest.contributes.submenus).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    id: "intelligit.githubContext",
                    label: "%submenu.github%",
                }),
            ]),
        );
        for (const menuName of ["intelligit.fileContext", "intelligit.editorContext"]) {
            const menu = manifest.contributes.menus[menuName];
            const unstash = menu.findIndex(
                (item) => item.command === "intelligit.fileContextUnstashChanges",
            );
            expect(menu[unstash + 1]).toMatchObject({
                submenu: "intelligit.githubContext",
                group: "4_branch@9",
            });
            expect(menu[unstash + 2]).toMatchObject({
                command: "intelligit.fileManageRemotes",
                when: "resourceScheme == file",
                group: "4_branch@10",
            });
            expect(menu[unstash + 3]).toEqual({
                command: "intelligit.cloneRepository",
                when: "resourceScheme == file",
                group: "4_branch@11",
            });
        }
        expect(manifest.contributes.menus["intelligit.githubContext"]).toEqual(
            children.map((command, index) => ({
                command,
                when: "resourceScheme == file",
                group: `${index < 5 ? "1_browse" : index < 7 ? "2_share" : "3_accounts"}@${index < 5 ? index + 1 : index < 7 ? index - 4 : 1}`,
            })),
        );
        for (const command of children) {
            expect(manifest.contributes.commands.some((entry) => entry.command === command)).toBe(
                true,
            );
            expect(manifest.activationEvents).toContain(`onCommand:${command}`);
        }
        const nls = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.nls.json"), "utf8"),
        ) as Record<string, string>;
        expect(nls["submenu.github"]).toBe("GitHub");
        expect(nls["command.fileManageRemotes"]).toBe("Manage Remotes…");
        expect(nls["command.cloneRepository"]).toBe("Clone Repository");
        expect(manifest.activationEvents).toContain("onCommand:intelligit.fileManageRemotes");
        for (const command of children) {
            expect(nls[`command.github.${command.split(".").at(-1)}`]).toBeTruthy();
        }
    });

    it("contributes the repository scan max depth setting", () => {
        const manifest = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
        ) as ExtensionManifest;
        const setting =
            manifest.contributes?.configuration?.properties?.["intelligit.repositoryScanMaxDepth"];

        expect(setting).toMatchObject({
            type: "integer",
            default: 2,
            minimum: -1,
            scope: "resource",
            markdownDescription: "%configuration.repositoryScanMaxDepth.markdownDescription%",
        });

        const nls = JSON.parse(
            readFileSync(path.join(process.cwd(), "package.nls.json"), "utf8"),
        ) as Record<string, string>;
        expect(nls["configuration.repositoryScanMaxDepth.markdownDescription"]).toBeTruthy();
    });
});
