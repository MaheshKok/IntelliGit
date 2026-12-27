import * as path from "node:path";
import * as vscode from "vscode";
import { openedSpelling, realSpelling } from "./repositoryRoot";

/**
 * Finds the open document for a file, including one VS Code opened through a workspace folder
 * that is a link. One file can be open under several spellings; the one holding unsaved typing is
 * the one the user works in, so it wins, and with none or both dirty the exact address wins.
 */
export function findOpenTextDocument(target: vscode.Uri): vscode.TextDocument | undefined {
    const exact = vscode.workspace.textDocuments.find(
        (document) => document.uri.toString() === target.toString(),
    );
    if (exact?.isDirty) return exact;
    const aliased = aliasedOpenTextDocuments(target).filter((document) => document !== exact);
    return aliased.find((document) => document.isDirty) ?? exact ?? aliased[0];
}

/**
 * Open documents whose file is `target` spelled through an opened workspace folder that leads
 * somewhere else: VS Code names a document by the path it was opened through, while repository
 * roots are real paths. Reads no disk, so a file deleted on disk still matches. A file opened
 * through a link that is not a workspace folder is not recognised. A query or fragment makes a
 * separate document in VS Code, so those must equal the target's.
 */
function aliasedOpenTextDocuments(target: vscode.Uri): vscode.TextDocument[] {
    if (target.scheme !== "file") return [];
    const real = fileKey(realSpelling(target.fsPath));
    return vscode.workspace.textDocuments.filter(
        (document) =>
            document.uri.scheme === "file" &&
            document.uri.query === target.query &&
            document.uri.fragment === target.fragment &&
            fileKey(realSpelling(document.uri.fsPath)) === real,
    );
}

/**
 * Spells a file path for comparison. Only a Windows drive letter ignores case, as VS Code's
 * lowercase drive needs; names keep theirs, because a case-sensitive Windows folder (made by WSL,
 * or by `fsutil setCaseSensitiveInfo`) can hold both `Makefile` and `makefile`. The opened folder's
 * own case is already settled by {@link realSpelling}.
 */
function fileKey(filePath: string): string {
    // A drive path or a share, spelled the Windows way on any host.
    if (!/^[A-Za-z]:[\\/]|^[\\/]{2}[^\\/]/.test(filePath)) return path.resolve(filePath);
    const normalized = path.win32.normalize(filePath);
    return normalized.charAt(1) === ":"
        ? normalized.charAt(0).toLowerCase() + normalized.slice(1)
        : normalized;
}

/**
 * The address to open a working-tree file at, so the diff and the user's typing edit one
 * document: the open document's own address, else the file spelled through the workspace folder
 * the user opened. Anything else keeps `fileUri`.
 */
export function editorUriFor(fileUri: vscode.Uri): vscode.Uri {
    const open = findOpenTextDocument(fileUri);
    if (open !== undefined) return open.uri;
    if (fileUri.scheme !== "file") return fileUri;
    const opened = openedSpelling(fileUri.fsPath);
    return opened === fileUri.fsPath
        ? fileUri
        : vscode.Uri.file(opened).with({ query: fileUri.query, fragment: fileUri.fragment });
}
