import * as path from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import * as vscode from "vscode";
import { GitExecutor } from "../git/executor";
import { resolveCommittedLineRange } from "../git/lineHistory";
import { diffLineHunks, mapLineRangeToOlder, splitTextLines } from "../git/lineRangeMapping";
import {
    FileHistoryPanel,
    historyKey,
    type FileHistoryPanelOptions,
} from "../views/FileHistoryPanel";
import { getErrorMessage } from "../utils/errors";

/**
 * Finds the repository that owns `directory` and Git's slash-separated path of `target` in it.
 * The repository comes from the clicked resource, never from the active graph, so nested and
 * multi-root repositories each answer for their own files. Undefined when `target` is outside.
 */
async function locateInRepository(
    directory: string,
    target: string,
): Promise<{ repoRoot: string; relativePath: string } | undefined> {
    const executor = new GitExecutor(directory);
    const output = await executor.run(["rev-parse", "--show-toplevel"]);
    const repoRoot = output.replace(/\r?\n$/, "");
    const relativePath = path.relative(repoRoot, target);
    if (
        !repoRoot ||
        relativePath === ".." ||
        relativePath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativePath)
    ) {
        return undefined;
    }
    return { repoRoot, relativePath: relativePath.split(path.sep).join("/") };
}

/** Normalizes a symlinked parent directory without resolving the file itself. */
async function locateFile(
    fsPath: string,
): Promise<{ repoRoot: string; relativePath: string } | undefined> {
    const directory = await realpath(path.dirname(fsPath));
    const located = await locateInRepository(
        directory,
        path.join(directory, path.basename(fsPath)),
    );
    return located?.relativePath ? located : undefined;
}

/** Reports a history command failure the same way for every history kind. */
async function showHistoryError(error: unknown): Promise<void> {
    await vscode.window.showErrorMessage(
        vscode.l10n.t("Unable to show Git history: {message}", {
            message: getErrorMessage(error),
        }),
    );
}

/**
 * Captures the clicked file before asynchronous discovery, including inactive editor tabs.
 * Repository ownership comes from that file's directory, independently of the active graph.
 * Unsupported resources and discovery failures surface errors without changing repositories.
 */
export async function showFileHistory(extensionUri: vscode.Uri, uri?: vscode.Uri): Promise<void> {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    try {
        if (!target || target.scheme !== "file" || typeof target.fsPath !== "string") {
            throw new Error(vscode.l10n.t("Select a local file to show Git history."));
        }
        const located = await locateFile(target.fsPath);
        if (!located) {
            throw new Error(vscode.l10n.t("The selected file is outside its Git repository."));
        }
        await FileHistoryPanel.open({
            extensionUri,
            repoRoot: located.repoRoot,
            filePath: located.relativePath,
        });
    } catch (error) {
        await showHistoryError(error);
    }
}

/**
 * The newest selection command that opened each history window. Keeps one small entry per window
 * opened in the session.
 */
const openedBy = new Map<string, number>();
let selectionCommands = 0;

/** Records `command` as the newest to open `options`' window; false when a newer one did. */
function claimWindow(options: FileHistoryPanelOptions, command: number): boolean {
    const key = historyKey(options);
    if ((openedBy.get(key) ?? 0) > command) return false;
    openedBy.set(key, command);
    return true;
}

/**
 * Opens the history of the selected lines, or of the caret's line without a selection.
 *
 * The selection, text and dirty state are captured before any await. Git only sees the saved
 * file, so unsaved edits are mapped back to saved lines in memory and the user is told; local
 * changes are then mapped to the last commit, where `git log -L` starts. Lines that exist only
 * locally have no history and are reported instead of silently showing other lines.
 */
export async function showSelectionHistory(
    extensionUri: vscode.Uri,
    uri?: vscode.Uri,
): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    try {
        const document = editor?.document;
        if (
            !editor ||
            !document ||
            document.uri.scheme !== "file" ||
            (uri !== undefined && uri.toString() !== document.uri.toString())
        ) {
            throw new Error(
                vscode.l10n.t("Select lines in a local file to show their Git history."),
            );
        }
        const { selection } = editor;
        const fsPath = document.uri.fsPath;
        const dirty = document.isDirty;
        // The saved and committed bytes are read in the editor's encoding, as its lines were.
        const { encoding } = document;
        const decode = async (bytes: Uint8Array): Promise<string> =>
            await vscode.workspace.decode(bytes, { encoding });
        const lines = splitTextLines(document.getText());
        let endLine = selection.end.line + 1;
        // A selection ending at column 0 does not include that last line, as in the editor.
        if (
            !selection.isEmpty &&
            selection.end.character === 0 &&
            endLine > selection.start.line + 1
        )
            endLine--;
        endLine = Math.min(endLine, lines.length);
        const startLine = Math.min(selection.start.line + 1, endLine);
        const notCommitted = vscode.l10n.t(
            "The selected lines are not committed yet, so they have no history.",
        );
        if (startLine < 1) throw new Error(notCommitted);
        // Numbered before the first await, so commands keep the order they were given in.
        const command = ++selectionCommands;
        const located = await locateFile(fsPath);
        if (!located) {
            throw new Error(vscode.l10n.t("The selected file is outside its Git repository."));
        }
        const notices: string[] = [];
        let range = { startLine, endLine };
        let moved = false;
        // One snapshot of the saved file serves both mappings, so a save meanwhile cannot mix them.
        let saved = lines;
        if (dirty) {
            saved = splitTextLines(await decode(await readFile(fsPath)));
            const mapped = mapLineRangeToOlder(diffLineHunks(saved, lines), range);
            if (!mapped.range) throw new Error(notCommitted);
            range = mapped.range;
            moved = mapped.changed;
            notices.push(
                vscode.l10n.t("This file has unsaved changes. History uses the saved file."),
            );
        }
        const committed = await resolveCommittedLineRange(
            new GitExecutor(located.repoRoot),
            located.relativePath,
            range,
            saved,
            { encoding, decode },
        );
        if (committed.status === "uncommitted-file") {
            throw new Error(vscode.l10n.t("This file is not committed yet, so it has no history."));
        }
        if (committed.status === "uncommitted-lines") throw new Error(notCommitted);
        if (committed.status === "lone-cr") {
            throw new Error(
                vscode.l10n.t(
                    "Git doesn't count a lone CR as a line break, so it can't show the history of these lines.",
                ),
            );
        }
        if (committed.status === "symlink") {
            throw new Error(
                vscode.l10n.t(
                    "Git stores this file as a symbolic link, so its lines have no history of their own.",
                ),
            );
        }
        if (committed.status === "filtered") {
            throw new Error(
                vscode.l10n.t(
                    "Git stores this file through a filter such as Git LFS, so it can't show the history of these lines.",
                ),
            );
        }
        if (committed.status === "utf16") {
            throw new Error(
                vscode.l10n.t(
                    "Git can't follow the lines of a file stored as UTF-16, so it can't show the history of these lines.",
                ),
            );
        }
        if (moved || committed.moved) {
            notices.push(
                vscode.l10n.t(
                    "Local changes affected the selected lines. History follows lines {start}–{end} of the last commit.",
                    { start: committed.range.startLine, end: committed.range.endLine },
                ),
            );
        }
        const options: FileHistoryPanelOptions = {
            kind: "selection",
            extensionUri,
            repoRoot: located.repoRoot,
            filePath: located.relativePath,
            selection: {
                ref: committed.ref,
                ...committed.range,
                notices,
                // The range patches are read in the committed text's encoding when it isn't UTF-8.
                ...(/^utf8(bom)?$/.test(committed.encoding)
                    ? {}
                    : { encoding: committed.encoding }),
            },
        };
        // Other lines can map to the same window, so an older command whose Git work ended last
        // gives way to a newer one that already opened it.
        if (!claimWindow(options, command)) return;
        await FileHistoryPanel.open(options);
    } catch (error) {
        await showHistoryError(error);
    }
}

/**
 * Opens the history of a folder from the Explorer. The folder's own repository answers, so a
 * workspace or nested repository root lists that repository's whole history. Without a folder
 * (Command Palette), the active IntelliGit repository's root is used.
 */
export async function showFolderHistory(
    extensionUri: vscode.Uri,
    uri?: vscode.Uri,
    activeRepositoryRoot?: string,
): Promise<void> {
    try {
        const notFolder = vscode.l10n.t("Select a local folder to show Git history.");
        if (uri !== undefined && (uri.scheme !== "file" || typeof uri.fsPath !== "string")) {
            throw new Error(notFolder);
        }
        const target = uri?.fsPath ?? activeRepositoryRoot;
        if (!target) throw new Error(notFolder);
        const directory = await realpath(target);
        if (!(await stat(directory)).isDirectory()) throw new Error(notFolder);
        const located = await locateInRepository(directory, directory);
        if (!located) {
            throw new Error(vscode.l10n.t("The selected folder is outside its Git repository."));
        }
        await FileHistoryPanel.open({
            kind: "folder",
            extensionUri,
            repoRoot: located.repoRoot,
            folderPath: located.relativePath,
        });
    } catch (error) {
        await showHistoryError(error);
    }
}
