import * as vscode from "vscode";
import { realpathOfFileOrParent } from "./realpath";
import { areSameRepositoryRoot } from "./repositoryRoot";

/**
 * Finds the open document for a file, including one VS Code opened through another spelling of
 * its path. The exact address wins without touching the disk.
 */
export async function findOpenTextDocument(
    target: vscode.Uri,
): Promise<vscode.TextDocument | undefined> {
    return (
        vscode.workspace.textDocuments.find(
            (document) => document.uri.toString() === target.toString(),
        ) ?? (await findCanonicalOpenTextDocument(target))
    );
}

/**
 * Finds an open document whose file is `target` under another spelling, such as a symlinked
 * workspace folder: VS Code names a document by the path it was opened through, while repository
 * roots are realpaths. Only file URIs are compared, and a path that cannot be resolved matches
 * nothing.
 */
export async function findCanonicalOpenTextDocument(
    target: vscode.Uri,
): Promise<vscode.TextDocument | undefined> {
    if (target.scheme !== "file") return undefined;
    const candidates = vscode.workspace.textDocuments.filter(
        (document) => document.uri.scheme === "file",
    );
    if (candidates.length === 0) return undefined;
    const canonicalTarget = await canonicalPath(target.fsPath);
    if (canonicalTarget === undefined) return undefined;
    const canonicalCandidates = await Promise.all(
        candidates.map((document) => canonicalPath(document.uri.fsPath)),
    );
    // Windows spellings compare without case, as VS Code's lowercase drive letter needs.
    return candidates.find((_, index) => {
        const candidate = canonicalCandidates[index];
        return candidate !== undefined && areSameRepositoryRoot(canonicalTarget, candidate);
    });
}

function canonicalPath(file: string): Promise<string | undefined> {
    return realpathOfFileOrParent(file).catch(() => undefined);
}
