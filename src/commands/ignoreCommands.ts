import { lstat, readdir, realpath } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { appendIgnorePatterns, gitignorePattern } from "../git/ignoreRules";
import type { GitOps } from "../git/operations";
import { getErrorMessage } from "../utils/errors";
import { showTimedInformationMessage } from "../utils/notifications";
import { assertListedRepoRelativePath, assertRepoRelativePath } from "../utils/repoRelativePath";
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

/**
 * The name as stored on disk, one part at a time from each folder's listing, so a link stays a
 * link. A case-insensitive volume opens `é.log` as `É.LOG`, and a macOS volume also opens a
 * decomposed `café.md` by its composed name, but Git matches rules against the stored name. The
 * stored entry is the one with the same device and inode, so no case or Unicode rule of the
 * volume is guessed.
 */
async function storedSpelling(
    repoRoot: string,
    relative: string,
    listings: Map<string, Promise<string[]>>,
): Promise<string> {
    // On a case-sensitive file system a name that differs in case or Unicode form is a different
    // file, and the name given is the one Git lists.
    if (process.platform !== "darwin" && process.platform !== "win32") return relative;
    const fileId = async (file: string) => {
        const entry = await lstat(file, { bigint: true }).catch(() => undefined);
        // A file system that reports no id (a zero device or inode) can never prove that two
        // names are the same entry, so the name given stands.
        if (!entry || entry.dev === 0n || entry.ino === 0n) return undefined;
        return `${entry.dev}:${entry.ino}`;
    };
    const parts: string[] = [];
    for (const part of relative.split("/")) {
        const folder = path.join(repoRoot, ...parts);
        // One listing per folder for the whole selection.
        let listing = listings.get(folder);
        if (!listing) {
            listing = readdir(folder).catch((error: unknown) => {
                // A missing name is reported once the selection is read.
                const code = (error as NodeJS.ErrnoException).code;
                if (code === "ENOENT" || code === "ENOTDIR") return [];
                throw error;
            });
            listings.set(folder, listing);
        }
        const names = await listing;
        const id = names.includes(part) ? undefined : await fileId(path.join(folder, part));
        let stored = part;
        if (id) {
            const composed = (name: string) => name.normalize("NFC");
            const folded = (name: string) => composed(name).toLowerCase();
            const sameEntry = async (name: string) =>
                (await fileId(path.join(folder, name))) === id;
            // A look-alike on the same entry is the name meant, the same form before another case.
            const lookAlikes = [
                ...names.filter((name) => composed(name) === composed(part)),
                ...names.filter(
                    (name) => composed(name) !== composed(part) && folded(name) === folded(part),
                ),
            ];
            let found: string | undefined;
            for (const name of lookAlikes) {
                if (await sameEntry(name)) {
                    found = name;
                    break;
                }
            }
            if (found === undefined) {
                // Otherwise the one other name on the same entry. Hard links share an entry, and
                // with two such names neither is known to be meant, so the name given stands.
                const others = names.filter((name) => !lookAlikes.includes(name));
                const same = await Promise.all(others.map(sameEntry));
                const matches = others.filter((_, index) => same[index]);
                if (matches.length === 1) found = matches[0];
            }
            stored = found ?? part;
        }
        parts.push(stored);
    }
    return parts.join("/");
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

async function isSymbolicLink(filePath: string): Promise<boolean> {
    try {
        return (await lstat(filePath)).isSymbolicLink();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
    }
}

/**
 * An ignore file must not be a symlink (Git does not read those for `.gitignore`), and a
 * working-tree one must resolve inside the repository. `info/exclude` and its `info` folder must
 * not be links either, so the rule stays in this clone's Git directory. Checked before writing.
 */
async function assertWritableTarget(repoRoot: string, target: IgnoreTarget): Promise<void> {
    const notWritable = () =>
        new Error(
            vscode.l10n.t(
                "IntelliGit won't write to {file} because it is a symbolic link or leads outside the repository.",
                { file: target.label },
            ),
        );
    if (await isSymbolicLink(target.filePath)) throw notWritable();
    if (!target.inWorkTree) {
        if (await isSymbolicLink(path.dirname(target.filePath))) throw notWritable();
        return;
    }
    const [root, folder] = await Promise.all([
        realpath(repoRoot),
        realpath(path.dirname(target.filePath)),
    ]);
    const relative = path.relative(root, folder);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
        throw notWritable();
}

/** The real path of a file, or of its folder joined with its name while the file does not exist. */
async function realOrNormalPath(filePath: string): Promise<string> {
    try {
        return await realpath(filePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // Not on disk (yet), but its folder may still be reached through a link.
    try {
        return path.join(await realpath(path.dirname(filePath)), path.basename(filePath));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return path.normalize(filePath);
        throw error;
    }
}

/** Compares real paths, so a buffer opened through a symlinked folder still counts. */
async function hasDirtyDocument(filePath: string): Promise<boolean> {
    const dirty = vscode.workspace.textDocuments.filter(
        (document) => document.isDirty && document.uri.scheme === "file",
    );
    if (dirty.length === 0) return false;
    const [target, ...open] = await Promise.all([
        realOrNormalPath(filePath),
        ...dirty.map((document) => realOrNormalPath(document.uri.fsPath)),
    ]);
    return open.includes(target);
}

/** Explains that an ignore rule leaves tracked files tracked; true means add the rule anyway. */
async function confirmTrackedPaths(
    tracked: readonly string[],
    selections: readonly IgnoreSelection[],
    aliases: ReadonlyMap<string, string>,
): Promise<boolean> {
    if (tracked.length === 0) return true;
    // A file renamed only in letter case stays tracked under the name the index holds.
    const first = aliases.get(tracked[0]) ?? tracked[0];
    const message =
        tracked.length > 1
            ? vscode.l10n.t(
                  "{count} of the selected paths are tracked by Git, and an ignore rule won't untrack them.",
                  { count: tracked.length },
              )
            : selections.find((selection) => selection.path === tracked[0])?.directory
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
    // A name read from disk can be decomposed (NFD); Git matches rules against its composed form.
    const compose = await gitOps.precomposesUnicode();
    const listings = new Map<string, Promise<string[]>>();
    const stored = await Promise.all(
        request.paths.map((selected) =>
            // Changes lists an untracked embedded repository as `name/`.
            storedSpelling(
                repoRoot,
                assertRepoRelativePath(selected.replace(/\/+$/, "")),
                listings,
            ),
        ),
    );
    // Only Git knows which characters it composes, so a name NFC would change is spelled the way
    // Git lists it, in one listing for the whole selection.
    const spelled = compose
        ? await gitOps.composedSpellings(stored.filter((name) => name !== name.normalize("NFC")))
        : new Map<string, string>();
    const paths = [...new Set(stored.map((name) => spelled.get(name) ?? name))];
    if (paths.some((selected) => selected === ".git" || selected.startsWith(".git/"))) {
        throw new Error(vscode.l10n.t("Files inside .git can't be ignored."));
    }
    const selections = await Promise.all(
        paths.map((selected) => readSelection(repoRoot, selected)),
    );
    const aliases = await gitOps.findTrackedAliases(repoRoot, paths);
    const ignored = new Set(await gitOps.findIgnoredPaths(paths));
    const pending = selections.filter(
        (selection) => aliases.has(selection.path) || !ignored.has(selection.path),
    );
    if (pending.length === 0) {
        showTimedInformationMessage(
            paths.length === 1
                ? vscode.l10n.t("{path} is already ignored.", { path: paths[0] })
                : vscode.l10n.t("The selected paths are already ignored."),
        );
        return;
    }
    const selected = pending.map((selection) => selection.path);
    const findTracked = async (known?: ReadonlyMap<string, string>) => {
        const [paths, names] = await Promise.all([
            gitOps.findTrackedPaths(selected),
            known ?? gitOps.findTrackedAliases(repoRoot, selected),
        ]);
        const tracked = new Set(paths);
        return {
            names,
            paths: selected.filter((candidate) => tracked.has(candidate) || names.has(candidate)),
        };
    };
    // The aliases just read still hold; only the check after the picker reads them again.
    const before = await findTracked(aliases);
    if (!(await confirmTrackedPaths(before.paths, pending, before.names))) return;
    const target = await pickTarget(await ignoreTargets(repoRoot, gitOps, pending), pending);
    if (!target) return;
    // A path staged while the picker or a question was open gets the same question, once.
    let confirmed = before.paths;
    for (;;) {
        const after = await findTracked();
        const staged = after.paths.filter((candidate) => !confirmed.includes(candidate));
        if (staged.length === 0) break;
        if (!(await confirmTrackedPaths(staged, pending, after.names))) return;
        confirmed = [...confirmed, ...staged];
    }
    await assertWritableTarget(repoRoot, target);
    if (await hasDirtyDocument(target.filePath)) {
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
    // Git decides: a rule in a file it reads later, such as a deeper .gitignore with a negation,
    // can still keep a path in, also a folder that holds tracked files next to untracked ones.
    const matchedNow = new Set(await gitOps.findRuleMatchedPaths(selected));
    const overridden = selected.find((candidate) => !matchedNow.has(candidate));
    if (overridden !== undefined) {
        void vscode.window.showWarningMessage(
            vscode.l10n.t(
                "{path} is still not ignored: another ignore rule, such as a ! line in a deeper .gitignore, overrides the new one.",
                { path: overridden },
            ),
        );
    }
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
    // Git lists names with line breaks too. A Windows name can't hold a backslash, which
    // path.join would read as a separator.
    const relative = assertListedRepoRelativePath(value);
    if (process.platform === "win32" && relative.includes("\\")) {
        throw new Error(`Rejected path Git never lists: ${relative}`);
    }
    const uri = vscode.Uri.file(path.join(repoRoot, ...relative.split("/")));
    const { directory } = await readSelection(repoRoot, relative);
    if (action === "open" && !directory) {
        await vscode.commands.executeCommand("vscode.open", uri);
        return;
    }
    await vscode.commands.executeCommand("revealInExplorer", uri);
}
