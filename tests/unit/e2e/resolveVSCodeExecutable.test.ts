import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    resolveVSCodeExecutable,
    resolveVSCodeVersion,
} from "../../e2e/hostFixtures/resolveVSCodeExecutable";
import { VSCODE_VERSION } from "../../e2e/hostFixtures/vscodeVersion";
import { removeScratchDirectories } from "../../helpers/scratchDirectories";

/**
 * Records the state the downloader was handed, standing in for the real one. The guarantee under
 * test is invisible from the outside -- `resolveVSCodeExecutable` returns the same path either way
 * -- so it has to be observed at the moment it matters, which is the call itself.
 */
const download = vi.hoisted(() => ({
    cacheWasDirectory: undefined as boolean | undefined,
    executablePath: "",
}));

vi.mock("@vscode/test-electron", () => ({
    downloadAndUnzipVSCode: async ({ cachePath }: { readonly cachePath: string }) => {
        const { stat } = await import("node:fs/promises");
        download.cacheWasDirectory = await stat(cachePath).then(
            (entry) => entry.isDirectory(),
            () => false,
        );
        return download.executablePath;
    },
}));

describe("resolveVSCodeVersion", () => {
    it("keeps the extension minimum at VS Code 1.107 while the host fixture stays current", () => {
        const packageJson = JSON.parse(
            readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
        ) as { readonly engines: { readonly vscode: string } };

        expect(packageJson.engines.vscode).toBe("^1.107.0");
        expect(VSCODE_VERSION).toBe("1.144.0");
    });

    it("uses the pinned version when the override is unset", () => {
        expect(resolveVSCodeVersion({})).toBe(VSCODE_VERSION);
    });

    it.each(["", " ", " \t\n "])(
        "uses the pinned version for whitespace-only value %j",
        (value) => {
            expect(resolveVSCodeVersion({ INTELLIGIT_VSCODE_VERSION: value })).toBe(VSCODE_VERSION);
        },
    );

    it("uses a non-empty override without downloading VS Code", () => {
        expect(resolveVSCodeVersion({ INTELLIGIT_VSCODE_VERSION: "insiders" })).toBe("insiders");
    });

    // A padded value is judged non-empty by the same `trim()` the emptiness check uses, so
    // returning the raw string would hand the downloader " insiders " and resolve no build at all.
    it.each([" insiders", "insiders ", " insiders\n"])(
        "returns the trimmed override for padded value %j",
        (value) => {
            expect(resolveVSCodeVersion({ INTELLIGIT_VSCODE_VERSION: value })).toBe("insiders");
        },
    );
});

describe("resolveVSCodeExecutable", () => {
    /** Restored rather than deleted: CI legitimately sets this, and this file does not own it. */
    const realCacheOverride = process.env.INTELLIGIT_VSCODE_CACHE;
    const realExecutableOverride = process.env.INTELLIGIT_VSCODE_EXECUTABLE;
    const scratchRoots: string[] = [];

    beforeEach(() => {
        delete process.env.INTELLIGIT_VSCODE_EXECUTABLE;
        download.cacheWasDirectory = undefined;
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        if (realCacheOverride === undefined) delete process.env.INTELLIGIT_VSCODE_CACHE;
        else process.env.INTELLIGIT_VSCODE_CACHE = realCacheOverride;
        if (realExecutableOverride === undefined) delete process.env.INTELLIGIT_VSCODE_EXECUTABLE;
        else process.env.INTELLIGIT_VSCODE_EXECUTABLE = realExecutableOverride;
        await removeScratchDirectories(...scratchRoots.splice(0));
    });

    // Windows has no `~/.cache`. `%USERPROFILE%\.cache` does not exist and nothing on that platform
    // creates it, while `downloadAndUnzipVSCode` makes its cache directory with a NON-recursive
    // `mkdirSync` that needs the parent already present. That held on macOS only because the
    // darwin-only Spotlight opt-out created it first, and on Linux only because XDG guarantees it --
    // two accidents wearing the shape of a guarantee. The Windows leg died in `globalSetup` with
    // `ENOENT: no such file or directory, mkdir 'C:\Users\runneradmin\.cache\intelligit-vscode-test'`
    // before one smoke test ran (#223).
    //
    // Platform is stubbed rather than the test skipped off Windows: skipping would assert the
    // guarantee only where it already held by accident, which is precisely backwards.
    it("creates the download cache directory on a platform with no ~/.cache", async () => {
        vi.spyOn(process, "platform", "get").mockReturnValue("win32");
        const scratchRoot = await mkdtemp(path.join(os.tmpdir(), "intelligit-cache-"));
        scratchRoots.push(scratchRoot);
        // Two levels deep, so the ABSENT parent is what a non-recursive `mkdirSync` would trip on --
        // one level would be created by either implementation and prove nothing.
        const cachePath = path.join(scratchRoot, ".cache", "intelligit-vscode-test");
        process.env.INTELLIGIT_VSCODE_CACHE = cachePath;
        download.cacheWasDirectory = undefined;
        download.executablePath = path.join(cachePath, "Code.exe");

        await resolveVSCodeExecutable(path.join(scratchRoot, "repo"));

        expect(download.cacheWasDirectory, "cache directory present at download time").toBe(true);
    });

    // The downloader picks its cached build by folder name alone. A macOS `.app` can update
    // itself in place, and the local cache `vscode-darwin-arm64-1.144.0` was found holding a
    // 1.150.0 app, so every "pinned 1.144.0" E2E run there silently ran 1.150.0.
    /** Lays out a cached macOS 1.144.0 build whose manifest claims `manifestVersion`. */
    async function cachedMacBuild(manifestVersion: string): Promise<string> {
        vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        const scratchRoot = await mkdtemp(path.join(os.tmpdir(), "intelligit-mislabelled-"));
        scratchRoots.push(scratchRoot);
        const cachePath = path.join(scratchRoot, "cache");
        process.env.INTELLIGIT_VSCODE_CACHE = cachePath;
        const contents = path.join(
            cachePath,
            "vscode-darwin-arm64-1.144.0",
            "Visual Studio Code.app",
            "Contents",
        );
        await mkdir(path.join(contents, "Resources", "app"), { recursive: true });
        await writeFile(
            path.join(contents, "Resources", "app", "package.json"),
            JSON.stringify({ version: manifestVersion }),
        );
        download.executablePath = path.join(contents, "MacOS", "Code");
        return scratchRoot;
    }

    it("rejects a cached macOS build whose manifest version differs from the requested one", async () => {
        const scratchRoot = await cachedMacBuild("1.150.0");

        await expect(
            resolveVSCodeExecutable(path.join(scratchRoot, "repo"), "1.144.0"),
        ).rejects.toThrow("expected 1.144.0, got 1.150.0");
    });

    it("returns a cached macOS build whose manifest version matches the requested one", async () => {
        const scratchRoot = await cachedMacBuild("1.144.0");

        expect(await resolveVSCodeExecutable(path.join(scratchRoot, "repo"), "1.144.0")).toBe(
            download.executablePath,
        );
    });

    it("uses an installed executable outside the repository without downloading", async () => {
        const root = await mkdtemp(path.join(os.tmpdir(), "intelligit-installed-code-"));
        scratchRoots.push(root);
        const executable = path.join(root, "Code");
        await writeFile(executable, "");
        process.env.INTELLIGIT_VSCODE_EXECUTABLE = ` ${executable} `;
        expect(await resolveVSCodeExecutable(path.join(root, "repo"))).toBe(executable);
        expect(download.cacheWasDirectory).toBeUndefined();
    });

    it("rejects an installed executable inside the repository", async () => {
        process.env.INTELLIGIT_VSCODE_EXECUTABLE = path.resolve("repo", "Code");
        await expect(resolveVSCodeExecutable(path.resolve("repo"))).rejects.toThrow(
            "inside the repository",
        );
        expect(download.cacheWasDirectory).toBeUndefined();
    });

    it("rejects a missing installed executable without falling back to a download", async () => {
        const root = await mkdtemp(path.join(os.tmpdir(), "intelligit-missing-code-"));
        scratchRoots.push(root);
        process.env.INTELLIGIT_VSCODE_EXECUTABLE = path.join(root, "missing");
        await expect(resolveVSCodeExecutable(path.join(root, "repo"))).rejects.toThrow();
        expect(download.cacheWasDirectory).toBeUndefined();
    });
});
