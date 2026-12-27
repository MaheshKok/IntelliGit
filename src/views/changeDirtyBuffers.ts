import * as vscode from "vscode";
import path from "node:path";
import { realpathOrResolve } from "../utils/realpath";
import { areSameRepositoryRoot } from "../utils/repositoryRoot";

/** Matches canonical file identities, including macOS /var and /private/var aliases. */
export async function assertChangeBuffersSaved(
    root: string,
    files: readonly string[],
): Promise<void> {
    const targets = await Promise.all(
        files.map((file) => realpathOrResolve(path.join(root, file))),
    );
    const documents = [
        ...vscode.workspace.textDocuments,
        ...(vscode.workspace.notebookDocuments ?? []),
    ];
    for (const document of documents) {
        if (!document.isDirty || !["file", "vscode-remote"].includes(document.uri.scheme)) continue;
        const current = await realpathOrResolve(document.uri.fsPath)
            .catch(async () =>
                path.join(
                    await realpathOrResolve(path.dirname(document.uri.fsPath)),
                    path.basename(document.uri.fsPath),
                ),
            )
            .catch(() => undefined);
        // A lexical fallback keeps each caller's letter case, such as VS Code's lowercase drive.
        if (current && targets.some((target) => areSameRepositoryRoot(target, current))) {
            throw new Error(
                vscode.l10n.t("Save the native editor before selecting partial changes."),
            );
        }
    }
}
