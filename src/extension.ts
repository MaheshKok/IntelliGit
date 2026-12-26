// Extension entry point. Registers coordinated IntelliGit webviews:
// commit graph (with integrated branch column/details) and commit panel.
// The extension host is the sole data coordinator -- views never talk directly.

import * as vscode from "vscode";
import { registerReadonlyDiffContentProvider } from "./services/diffService";
import { discoverGitRepositories } from "./services/repositoryDiscovery";
import { activateNoRepositoryMode } from "./activation/noRepositoryMode";
import { activateNoWorkspaceMode } from "./activation/onboarding";
import { activateRepositoryMode } from "./activation/repositoryMode";
import { registerCommitChecksAuthCommands } from "./activation/commitChecksAuthCommands";
import { registerReviewPrompt } from "./services/reviewPrompt";
import { warnIfGitTooOld } from "./services/gitVersionCheck";
import { activateE2eControlChannel } from "./e2e/controlChannel";
import { setDiffViewerExtensionUri } from "./diff/diffViewerOpener";
import { setPushDialogExtensionUri } from "./views/PushDialogPanel";
import { registerDiffViewSwitch } from "./diff/diffViewSwitch";
import { registerEditableDiffEditorProvider } from "./views/EditableDiffEditorProvider";
import { assertWorkspaceExtensionHost } from "./activation/workspaceHost";
import { whenShutdownDrained } from "./activation/shutdownDrain";
import {
    queueGlobalStateWrites,
    whenGlobalStateWritesSettled,
} from "./activation/globalStateQueue";
import {
    HAS_MERGE_CONFLICTS_CONTEXT,
    registerStaleUndockedPanelSerializer,
    setViewContext,
    workspaceRoots,
} from "./activation/common";

/**
 * Activates IntelliGit and dispatches to the startup mode that matches the workspace.
 *
 * Runs for all VS Code activation paths. Common providers and context keys are
 * registered first, then startup continues in no-workspace, no-repository, or
 * repository mode based on workspace folders and repository discovery. Disposables
 * created here or by delegated modes are owned by `context.subscriptions`.
 */
export async function activate(vscodeContext: vscode.ExtensionContext): Promise<void> {
    // First, so no code ever holds the unqueued globalState.
    const context = queueGlobalStateWrites(vscodeContext);
    if (!assertWorkspaceExtensionHost(context)) return;
    setDiffViewerExtensionUri(context.extensionUri);
    setPushDialogExtensionUri(context.extensionUri);
    const e2eControlChannel = activateE2eControlChannel(context);
    context.subscriptions.push({ dispose: () => e2eControlChannel.dispose() });

    registerStaleUndockedPanelSerializer(context);
    registerReadonlyDiffContentProvider(context);
    registerEditableDiffEditorProvider(context);
    registerDiffViewSwitch(context);
    registerCommitChecksAuthCommands(context);
    void registerReviewPrompt(context);
    void warnIfGitTooOld();
    void setViewContext(HAS_MERGE_CONFLICTS_CONTEXT, false);

    if (!vscode.workspace.workspaceFolders?.length) {
        activateNoWorkspaceMode(context);
        return;
    }

    const repositories = await discoverGitRepositories(workspaceRoots());
    if (repositories.length === 0) {
        activateNoRepositoryMode(context, {
            activateRepositoryMode: (discoveredRepositories, viewProviders) =>
                activateRepositoryMode(context, discoveredRepositories, viewProviders),
        });
        return;
    }

    await activateRepositoryMode(context, repositories);
}

/**
 * Provides VS Code's extension shutdown hook.
 *
 * Disposables registered in `context.subscriptions` do the teardown; the returned promise keeps
 * VS Code waiting until CI cache clears still writing (for a bounded time) and globalState writes
 * still in the write queue have settled. It only waits for those promises: VS Code 1.144.0 shuts
 * the extension host's RPC down before it calls `deactivate`, so a write issued after that point
 * may never be delivered.
 */
export async function deactivate(): Promise<void> {
    await whenShutdownDrained();
    await whenGlobalStateWritesSettled();
}
