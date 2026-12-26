const path = require("path");
const { readFile } = require("node:fs/promises");

const WEBVIEW_CONFIGS = [
    { entry: "react/shared/reactRuntime", out: "webview-react" },
    { entry: "react/diff-core/shikiHighlighter", out: "webview-shiki" },
    { entry: "react/CommitGraphApp", out: "webview-commitgraph" },
    { entry: "react/CompactCommitGraphApp", out: "webview-compactcommitgraph" },
    { entry: "react/commit-panel/CommitPanelApp", out: "webview-commitpanel" },
    { entry: "react/partial-changes/PartialChangesApp", out: "webview-partialchanges" },
    { entry: "react/CommitInfoApp", out: "webview-commitinfo" },
    { entry: "react/merge-editor/MergeEditorApp", out: "webview-mergeeditor" },
    { entry: "react/diff-viewer/DiffViewerApp", out: "webview-diffviewer" },
    { entry: "react/file-history/FileHistoryApp", out: "webview-filehistory" },
    {
        entry: "react/branch-worktree-diff/BranchWorkingTreeDiffApp",
        out: "webview-branchworktreediff",
    },
    {
        entry: "react/merge-conflicts-session/MergeConflictSessionApp",
        out: "webview-mergeconflictsession",
    },
    { entry: "react/manage-remotes/ManageRemotesApp", out: "webview-manage-remotes" },
    { entry: "react/push-dialog/PushDialogApp", out: "webview-push-dialog" },
    { entry: "react/UndockedApp", out: "webview-undocked" },
];

// Substitute only the existing highlighter module in the three consuming apps.
// The shared classic script must execute before these bundles capture its API.
const sharedHighlighterPlugin = {
    name: "shared-shiki-highlighter",
    /**
     * Replaces the resolved highlighter module with the preloaded browser API.
     *
     * @param {import("esbuild").PluginBuild} build Active bundle's module resolver.
     * @returns {void} Registers the narrow module substitution.
     */
    setup(build) {
        const highlighterPath = path.resolve(
            __dirname,
            "../src/webviews/react/diff-core/shikiHighlighter",
        );
        build.onResolve({ filter: /(?:^|\/)shikiHighlighter(?:\.ts)?$/ }, (args) => {
            if (path.resolve(args.resolveDir, args.path).replace(/\.ts$/, "") === highlighterPath) {
                return { path: highlighterPath, namespace: "shared-shiki" };
            }
        });
        build.onLoad({ filter: /.*/, namespace: "shared-shiki" }, () => ({
            contents: "module.exports = globalThis.IntelliGitSyntax;",
            loader: "js",
        }));
    },
};

const grammarDataPlugin = {
    name: "shiki-grammar-data",
    /**
     * Decodes generated grammar JSON strings before minification to avoid shipping
     * their extra escaping; module exports and the grammar's Object.freeze remain.
     *
     * @param {import("esbuild").PluginBuild} build Active highlighter bundle loader.
     * @returns {void} Registers the installed grammar-data transformation.
     */
    setup(build) {
        build.onLoad({ filter: /@shikijs[\\/]langs[\\/]dist[\\/].*\.mjs$/ }, async (args) => ({
            contents: (await readFile(args.path, "utf8")).replace(
                /JSON\.parse\(("(?:[^"\\]|\\.)*")\)/g,
                (_, literal) => JSON.parse(literal),
            ),
            loader: "js",
        }));
    },
};

/**
 * Creates the shared IIFE esbuild options used by every browser webview bundle.
 * React and its renderer execute once before an app, preserving one hooks identity.
 *
 * @param {{entry: string, out: string, production?: boolean}} options Entry module
 *   and output name, with optional production minification.
 * @returns {import("esbuild").BuildOptions} Browser-safe bundled options.
 */
function createWebviewBuildOptions({ entry, out, production = false }) {
    const sharedReactPlugin = {
        name: "shared-react-runtime",
        setup(build) {
            const modules = {
                react: "React",
                "react/jsx-runtime": "JSX",
                "react-dom/client": "Client",
                "react-dom": "DOM",
            };
            build.onResolve(
                { filter: /^(?:react|react\/jsx-runtime|react-dom(?:\/client)?)$/ },
                (args) => ({ path: modules[args.path], namespace: "shared-react" }),
            );
            build.onLoad({ filter: /.*/, namespace: "shared-react" }, (args) => ({
                contents: `module.exports = globalThis.IntelliGitReact.${args.path};`,
                loader: "js",
            }));
        },
    };
    const sharedHighlighter = out === "webview-shiki";
    const sharedReact = out === "webview-react";
    const consumesHighlighter = [
        "webview-diffviewer",
        "webview-mergeeditor",
        "webview-filehistory",
        "webview-partialchanges",
    ].includes(out);
    return {
        entryPoints: [
            path.resolve(
                __dirname,
                `../src/webviews/${entry}.${sharedHighlighter || sharedReact ? "ts" : "tsx"}`,
            ),
        ],
        bundle: true,
        outfile: path.resolve(__dirname, `../dist/${out}.js`),
        format: "iife",
        platform: "browser",
        target: "es2022",
        sourcemap: true,
        minify: production,
        treeShaking: true,
        ...(sharedHighlighter ? { globalName: "IntelliGitSyntax" } : {}),
        ...(sharedReact ? { globalName: "IntelliGitReact" } : {}),
        plugins: sharedHighlighter
            ? [grammarDataPlugin]
            : sharedReact
              ? []
              : [...(consumesHighlighter ? [sharedHighlighterPlugin] : []), sharedReactPlugin],
        define: {
            "process.env.NODE_ENV": production ? '"production"' : '"development"',
        },
    };
}

module.exports = { WEBVIEW_CONFIGS, createWebviewBuildOptions };
