import { lstat, realpath } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { appendIgnorePatterns, gitignorePattern } from "../git/ignoreRules";
import type { GitOps } from "../git/operations";
import { getErrorMessage } from "../utils/errors";
import { showTimedInformationMessage } from "../utils/notifications";
import { assertRepoRelativePath } from "../utils/repoRelativePath";
import { resolveFileCommandContext } from "./fileContextCommands";

/** One selected path and whether it is a real folder on disk (a symlink counts as a file). */
interface IgnoreSelection {
    path: string;
    directory: boolean;
}

/** An ignore file the user can add the rules to. */
interface IgnoreTarget {
    filePath: string;
    label: string;
    description: string;
    /** Repository-relative folder the patterns are relative to; empty for the root. */
    base: string;
    /** Working-tree files must resolve inside the repository; `info/exclude` comes from Git. */
    inWorkTree: boolean;
}

/** A validated Add to .gitignore request for one repository. */
interface AddToGitignoreRequest {
    repoRoot: string;
    gitOps: GitOps;
    paths: readonly string[];
}

/** What the entry points need from repository mode. */
export interface AddToGitignoreDeps {
    gitOps: GitOps;
    isKnownRepositoryRoot: (repositoryRoot: string) => boolean;
    refresh: (repositoryRoot: string) => Promise<void>;
}

/** Rejects a path whose leaf is gone, so no rule is written for a name that no longer exists. */
async function readSelection(repoRoot: string, relativePath: string): Promise<IgnoreSelection> {
    try {
        const entry = await lstat(path.join(repoRoot, relativePath));
        return { path: relativePath, directory: entry.isDirectory() };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        throw new Error(vscode.l10n.t("{path} no longer exists.", { path: relativePath }));
    }
}

async function isRegularFile(filePath: string): Promise<boolean> {
    try {
        return (await lstat(filePath)).isFile();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
    }
}

/**
 * The root `.gitignore`, the `.gitignore` already in the selection's folder (when every selected
 * path shares that folder), and `info/exclude` for rules that stay in this clone.
 */
async function ignoreTargets(
    repoRoot: string,
    gitOps: GitOps,
    selections: readonly IgnoreSelection[],
): Promise<IgnoreTarget[]> {
    const targets: IgnoreTarget[] = [
        {
            filePath: path.join(repoRoot, ".gitignore"),
            label: ".gitignore",
            description: vscode.l10n.t("Repository root"),
            base: "",
            inWorkTree: true,
        },
    ];
    const folders = new Set(selections.map((selection) => path.posix.dirname(selection.path)));
    const [folder] = folders;
    if (folders.size === 1 && folder !== ".") {
        const folderIgnore = path.join(repoRoot, ...folder.split("/"), ".gitignore");
        if (await isRegularFile(folderIgnore)) {
            targets.push({
                filePath: folderIgnore,
                label: `${folder}/.gitignore`,
                description: vscode.l10n.t("In the same folder"),
                base: folder,
                inWorkTree: true,
            });
        }
    }
    targets.push({
        filePath: await gitOps.getInfoExcludePath(repoRoot),
        label: ".git/info/exclude",
        description: vscode.l10n.t("Only in this clone, never committed"),
        base: "",
        inWorkTree: false,
    });
    return targets;
}

function patternsFor(target: IgnoreTarget, selections: readonly IgnoreSelection[]): string[] {
    return selections.map((selection) =>
        gitignorePattern(
            target.base ? selection.path.slice(target.base.length + 1) : selection.path,
            selection.directory,
        ),
    );
}

function previewPatterns(patterns: readonly string[]): string {
    return patterns.length === 1
        ? patterns[0]
        : vscode.l10n.t("{pattern} and {count} more", {
              pattern: patterns[0],
              count: patterns.length - 1,
          });
}

async function pickTarget(
    targets: readonly IgnoreTarget[],
    selections: readonly IgnoreSelection[],
): Promise<IgnoreTarget | undefined> {
    const picked = await vscode.window.showQuickPick(
        targets.map((target) => ({
            label: target.label,
            description: target.description,
            detail: previewPatterns(patternsFor(target, selections)),
            target,
        })),
        {
            title: vscode.l10n.t("Add to .gitignore"),
            placeHolder: vscode.l10n.t("Choose the file to add the ignore rule to"),
        },
    );
    return picked?.target;
}

/**
 * A working-tree ignore file must not be a symlink (Git does not read those) and must resolve
 * inside the repository, so a rule is never written outside it.
 */
async function assertWritableTarget(repoRoot: string, target: IgnoreTarget): Promise<void> {
    if (!target.inWorkTree) return;
    const notWritable = () =>
        new Error(
            vscode.l10n.t(
                "IntelliGit won't write to {file} because it is a symbolic link or leads outside the repository.",
                { file: target.label },
            ),
        );
    const entry = await lstat(target.filePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
    });
    if (entry?.isSymbolicLink()) throw notWritable();
    const [root, folder] = await Promise.all([
        realpath(repoRoot),
        realpath(path.dirname(target.filePath)),
    ]);
    const relative = path.relative(root, folder);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
        throw notWritable();
}

function hasDirtyDocument(filePath: string): boolean {
    const target = path.normalize(filePath);
    return vscode.workspace.textDocuments.some(
        (document) =>
            document.isDirty &&
            document.uri.scheme === "file" &&
            path.normalize(document.uri.fsPath) === target,
    );
}

/** Explains that an ignore rule leaves tracked files tracked; true means add the rule anyway. */
async function confirmTrackedPaths(
    tracked: readonly string[],
    selections: readonly IgnoreSelection[],
): Promise<boolean> {
    if (tracked.length === 0) return true;
    const [first] = tracked;
    const message =
        tracked.length > 1
            ? vscode.l10n.t(
                  "{count} of the selected paths are tracked by Git, and an ignore rule won't untrack them.",
                  { count: tracked.length },
              )
            : selections.find((selection) => selection.path === first)?.directory
              ? vscode.l10n.t(
                    "{path} contains files tracked by Git, and an ignore rule won't untrack them.",
                    { path: first },
                )
              : vscode.l10n.t("{path} is tracked by Git, and an ignore rule won't untrack it.", {
                    path: first,
                });
    const addAnyway = vscode.l10n.t("Add Anyway");
    const choice = await vscode.window.showWarningMessage(
        message,
        {
            modal: true,
            detail: vscode.l10n.t(
                "Ignore rules apply only to untracked files. To stop tracking a file, remove it from the index yourself, for example with git rm --cached.",
            ),
        },
        addAnyway,
    );
    return choice === addAnyway;
}

function reportAppended(
    target: IgnoreTarget,
    added: readonly string[],
    present: readonly string[],
) {
    const file = target.label;
    if (added.length === 0) {
        showTimedInformationMessage(
            present.length === 1
                ? vscode.l10n.t("{file} already contains {pattern}.", { file, pattern: present[0] })
                : vscode.l10n.t("{file} already contains these rules.", { file }),
        );
        return;
    }
    showTimedInformationMessage(
        added.length === 1
            ? vscode.l10n.t("Added {pattern} to {file}.", { pattern: added[0], file })
            : vscode.l10n.t("Added {count} rules to {file}.", { count: added.length, file }),
    );
}

/**
 * Adds root-anchored, escaped rules for the selected paths to the ignore file the user picks.
 *
 * Paths an existing rule already covers are skipped; tracked paths get an explanation that a rule
 * won't untrack them, and nothing is removed from the index. The file is appended to without
 * duplicating a rule, and the repository refreshes only after something was written.
 */
async function addPathsToGitignore(
    request: AddToGitignoreRequest,
    refresh: () => Promise<void>,
): Promise<void> {
    const { repoRoot, gitOps } = request;
    const broken = request.paths.find((selected) => /[\r\n]/.test(selected));
    if (broken !== undefined) {
        throw new Error(
            vscode.l10n.t("A name with a line break can't be written to an ignore file."),
        );
    }
    const paths = [...new Set(request.paths.map((selected) => assertRepoRelativePath(selected)))];
    if (paths.some((selected) => selected === ".git" || selected.startsWith(".git/"))) {
        throw new Error(vscode.l10n.t("Files inside .git can't be ignored."));
    }
    const selections = await Promise.all(
        paths.map((selected) => readSelection(repoRoot, selected)),
    );
    const ignored = new Set(await gitOps.findIgnoredPaths(paths));
    const pending = selections.filter((selection) => !ignored.has(selection.path));
    if (pending.length === 0) {
        showTimedInformationMessage(
            paths.length === 1
                ? vscode.l10n.t("{path} is already ignored.", { path: paths[0] })
                : vscode.l10n.t("The selected paths are already ignored."),
        );
        return;
    }
    const tracked = await gitOps.findTrackedPaths(pending.map((selection) => selection.path));
    if (!(await confirmTrackedPaths(tracked, pending))) return;
    const target = await pickTarget(await ignoreTargets(repoRoot, gitOps, pending), pending);
    if (!target) return;
    await assertWritableTarget(repoRoot, target);
    if (hasDirtyDocument(target.filePath)) {
        throw new Error(
            vscode.l10n.t("Save or revert {file} first; it has unsaved changes.", {
                file: target.label,
            }),
        );
    }
    const { added, present } = await appendIgnorePatterns(
        target.filePath,
        patternsFor(target, pending),
    );
    reportAppended(target, added, present);
    if (added.length > 0) await refresh();
}

function readStringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value) || value.length === 0) return undefined;
    return value.every((item): item is string => typeof item === "string") ? value : undefined;
}

/**
 * Resolves a native context: a file or folder URI (or the active editor when absent) through the
 * repository that owns it, or a Changes row payload whose root must be a known repository.
 */
async function resolveRequest(
    ctx: unknown,
    deps: AddToGitignoreDeps,
): Promise<AddToGitignoreRequest | undefined> {
    if (ctx === undefined || ctx instanceof vscode.Uri) {
        if (ctx && deps.isKnownRepositoryRoot(ctx.fsPath)) {
            throw new Error(vscode.l10n.t("A repository root can't be ignored."));
        }
        const resolved = await resolveFileCommandContext(ctx, deps.gitOps);
        if (!resolved) return undefined;
        return {
            repoRoot: resolved.repoRoot,
            gitOps: resolved.gitOps,
            paths: [resolved.repoRelativePath],
        };
    }
    if (!ctx || typeof ctx !== "object") return undefined;
    const row = ctx as {
        repositoryRoot?: unknown;
        filePath?: unknown;
        filePaths?: unknown;
        folderPath?: unknown;
    };
    if (typeof row.repositoryRoot !== "string" || !deps.isKnownRepositoryRoot(row.repositoryRoot)) {
        throw new Error(
            vscode.l10n.t(
                "The requested repository is no longer available. Select it again and retry.",
            ),
        );
    }
    const single = typeof row.folderPath === "string" ? row.folderPath : row.filePath;
    const paths = readStringArray(row.filePaths) ?? (typeof single === "string" ? [single] : []);
    if (paths.length === 0) return undefined;
    return {
        repoRoot: row.repositoryRoot,
        gitOps: deps.gitOps.deriveFor(row.repositoryRoot),
        paths,
    };
}

/** Runs Add to .gitignore for an Explorer, editor or Changes context and reports any failure. */
export async function addToGitignoreFromContext(
    ctx: unknown,
    deps: AddToGitignoreDeps,
): Promise<void> {
    try {
        const request = await resolveRequest(ctx, deps);
        if (!request) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t("Add to .gitignore is only available for local files and folders."),
            );
            return;
        }
        await addPathsToGitignore(request, () => deps.refresh(request.repoRoot));
    } catch (error) {
        await vscode.window.showErrorMessage(
            vscode.l10n.t("Add to .gitignore failed: {message}", {
                message: getErrorMessage(error),
            }),
        );
    }
}

/**
 * Opens an ignored file in its default editor, or reveals an ignored file or folder in the
 * Explorer view. The path is validated against the repository before anything opens.
 */
export async function openIgnoredPath(
    repoRoot: string,
    value: unknown,
    action: "open" | "reveal",
): Promise<void> {
    if (typeof value !== "string") throw new Error("Invalid ignored path received from webview.");
    const relative = assertRepoRelativePath(value);
    const uri = vscode.Uri.file(path.join(repoRoot, relative));
    const { directory } = await readSelection(repoRoot, relative);
    if (action === "open" && !directory) {
        await vscode.commands.executeCommand("vscode.open", uri);
        return;
    }
    await vscode.commands.executeCommand("revealInExplorer", uri);
}
