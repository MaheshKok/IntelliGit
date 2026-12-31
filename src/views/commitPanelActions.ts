import * as vscode from "vscode";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { GitOps } from "../git/operations";
import type {
    PullBranchChange,
    PullUpdateContext,
    PullUpdateRefusal,
    PullUpdateResult,
    PullUpdateSource,
    PullUpdateStrategy,
} from "../git/updateWithLocalChanges";
import { readPullUpdateStrategy } from "../services/updateStrategy";
import { getErrorMessage } from "../utils/errors";
import { RepositoryLockBusyError } from "../git/repositoryLock";
import {
    ShelfRecoveryFullError,
    ShelfStaleCatalogError,
    ShelfStaleShelfError,
    type ShelfMutationResult,
    type ShelfService,
} from "../services/shelfService";
import { logShelfOperation, logShelfWarning } from "../services/shelfObservability";
import type { TargetShelfMutationResult } from "../services/shelfTargetRestore";
import type { ChangelistStore } from "../changes/changelistStore";
import { prepareShelfRestore, type ShelfRestoreRequest } from "../commands/shelfRestoreTarget";
import { currentBranchChangedMessage } from "../commands/seenCurrentBranch";
import { promptRebaseAfterPushRejection } from "../services/gitHelpers";
import { openPushDialog } from "./PushDialogPanel";
import { assertValidBranchName } from "../utils/gitRefs";
import type {
    InboundMessage,
    PerEntryResult,
    ShelfMutationStatus,
} from "../webviews/protocol/commitPanelMessages";
import { assertRepoRelativePath } from "../utils/fileOps";
import { assertStashIndex, logGitOpsWarning } from "../git/operationSupport";
import {
    assertNumber,
    assertBoolean,
    assertRepoPathArray,
    assertShelfChangeId,
    assertShelfGeneration,
    assertShelfId,
    assertShelfName,
    assertShelfToken,
    assertString,
    assertStringArray,
} from "./messageValidation";
import {
    runWithNotificationProgress,
    showTimedWarningMessage,
    showTimedInformationMessage,
} from "../utils/notifications";
import { showShelfDiffFromPanel } from "./shelfDiffActions";

interface CommitPanelActionDeps {
    gitOps: GitOps;
    refreshData: () => Promise<void>;
    refreshGraphData?: () => Promise<void>;
    fireWorkingTreeChanged: () => void;
    postCommitted: () => void | Promise<void>;
    maybeOfferPublishBranch: () => Promise<void>;
    publishBranch?: () => Promise<void>;
    /** Opens conflicts for the repository captured before Pull's consent dialog. */
    openConflictSession?: (context: PullUpdateContext) => Promise<void>;
}

/** Describes one validated stash mutation initiated by either commit-panel provider. */
export type StashMutation =
    | { action: "apply" | "pop"; index: number; reinstateIndex: boolean }
    | { action: "branch"; index: number; branchName: string }
    | { action: "cherryPickFile"; index: number; stashHash: string; path: string }
    | { action: "delete"; index: number }
    | { action: "clear" };

/** Validates a typed single-file stash request before any repository mutation begins. */
function stashFileMutationFromMessage(
    message: Record<string, unknown>,
): Extract<StashMutation, { action: "cherryPickFile" }> {
    const index = assertNumber(message.index, "index");
    assertStashIndex(index);
    const stashHash = assertString(message.stashHash, "stashHash").trim();
    if (!/^[0-9a-fA-F]{40}$/.test(stashHash)) {
        throw new Error("Invalid stash hash received from webview.");
    }
    const path = assertRepoRelativePath(assertString(message.path, "path"));
    return { action: "cherryPickFile", index, stashHash, path };
}

/** Maps safe preflight refusals to complete translatable recovery instructions. */
function pullRefusalMessage(reason: PullUpdateRefusal): string {
    const messages: Record<PullUpdateRefusal, string> = {
        detached: vscode.l10n.t("Check out a branch before pulling; HEAD is detached."),
        unborn: vscode.l10n.t("Create the first commit and configure an upstream before pulling."),
        "no-upstream": vscode.l10n.t(
            "The current branch has no upstream. Publish it or configure tracking before pulling.",
        ),
        "upstream-gone": vscode.l10n.t(
            "The current branch's upstream no longer exists on the remote. Publish the branch again or configure tracking before pulling.",
        ),
        "active-operation": vscode.l10n.t(
            "Finish or abort the current Git operation before pulling.",
        ),
        unmerged: vscode.l10n.t("Resolve the unmerged files before pulling."),
        "unsupported-submodule": vscode.l10n.t(
            "Commit or stash changes inside submodules and restore any changed submodule pointers before pulling.",
        ),
        "nested-repository": vscode.l10n.t(
            "Move or separately save the untracked nested repository before pulling. Its contents cannot be included in this backup.",
        ),
        "context-changed": vscode.l10n.t(
            "The repository, branch, upstream, or HEAD changed. Review the selected repository and start Pull again.",
        ),
    };
    return messages[reason];
}

/** Names the branch checked out now, when Pull refused because it is not the one Pull was for. */
function pullBranchChangeMessage({ checkedOut, expected, fromMenu }: PullBranchChange): string {
    if (fromMenu) return currentBranchChangedMessage(checkedOut, expected);
    return vscode.l10n.t(
        "Pull started on '{seen}', but '{current}' is checked out now, so nothing was pulled.",
        { seen: expected, current: checkedOut },
    );
}

/** Shows a truthful Git outcome without awaiting nonmodal notifications or retrying mutations. */
function reportPullOutcome(result: PullUpdateResult): void {
    if (result.kind === "refused") {
        showTimedWarningMessage(
            "branchChange" in result
                ? pullBranchChangeMessage(result.branchChange)
                : pullRefusalMessage(result.reason),
        );
        return;
    }
    if (result.kind === "confirmation-required") {
        showTimedWarningMessage(pullRefusalMessage("context-changed"));
        return;
    }
    const backup = result.backup;
    const values = {
        stashName: backup?.message ?? "",
        shortHash: backup?.oid.slice(0, 8) ?? "",
        hash: backup?.oid ?? "",
    };
    if (result.kind === "complete") {
        showTimedInformationMessage(
            backup
                ? vscode.l10n.t(
                      "Pull completed and your local changes were restored. A backup remains in {stashName} ({shortHash}); you can remove it through stash management after checking your changes.",
                      values,
                  )
                : vscode.l10n.t("Pulled successfully."),
        );
        return;
    }
    if (result.kind === "integration-conflict") {
        showTimedWarningMessage(
            backup
                ? vscode.l10n.t(
                      "Pull stopped for conflicts. Your local changes remain in {stashName} ({shortHash}). After Continue or Abort and a clean worktree, use Unstash Changes, Apply, and Reinstate Index to restore them.",
                      values,
                  )
                : vscode.l10n.t(
                      "Pull stopped for conflicts. Resolve the current Git operation before continuing.",
                  ),
        );
        return;
    }
    const message = getErrorMessage(result.error);
    if (result.kind === "restore-failed") {
        void vscode.window.showErrorMessage(
            result.integration === "failed"
                ? vscode.l10n.t(
                      "The pull failed, and local changes could not be fully restored. Your saved copy is {stashName} ({shortHash}). Inspect current files and recover needed files to separate paths before reconciling them; do not reapply the whole stash. Pull error: {pullError}. Restore error: {message}. Backup object: {hash}.",
                      { ...values, pullError: getErrorMessage(result.integrationError), message },
                  )
                : vscode.l10n.t(
                      "The pull completed, but some local changes could not be restored. Your saved copy is {stashName} ({shortHash}). Inspect current files and recover needed files to separate paths before reconciling them; do not reapply the whole stash. Restore error: {message}. Backup object: {hash}.",
                      { ...values, message },
                  ),
        );
        return;
    }
    if (result.localChanges === "restored" && backup) {
        void vscode.window.showErrorMessage(
            vscode.l10n.t(
                "The pull failed. Your local changes were restored, and a backup remains in {stashName} ({shortHash}). {message}. Backup object: {hash}.",
                { ...values, message },
            ),
        );
    } else if (backup) {
        void vscode.window.showErrorMessage(
            vscode.l10n.t(
                "The pull stopped. Your backup is {stashName} ({shortHash}). Inspect the current files and Git state before manual recovery; restoration was not confirmed. {message}. Backup object: {hash}.",
                { ...values, message },
            ),
        );
    } else if (result.backupName) {
        void vscode.window.showErrorMessage(
            vscode.l10n.t(
                "The pull stopped. Inspect your files and look for backup {stashName} in Unstash Changes; its object ID could not be verified. {message}",
                { stashName: result.backupName, message },
            ),
        );
    } else {
        void vscode.window.showErrorMessage(vscode.l10n.t("Pull failed: {message}", { message }));
    }
}

/** Repository-bound services one Pull uses; every member must target the clicked repository. */
export type PanelPullDeps = Pick<
    CommitPanelActionDeps,
    "gitOps" | "refreshData" | "refreshGraphData" | "fireWorkingTreeChanged" | "openConflictSession"
>;

/** What one Pull integrates and how. The defaults are a plain Pull of the current upstream. */
export interface PanelPullRequest {
    source?: PullUpdateSource;
    /** Fixed by the action, as in Pull into … Using Rebase; otherwise `intelligit.updateStrategy`. */
    strategy?: PullUpdateStrategy;
}

/** Obtains explicit consent only before mutations, clearly naming the captured repository and branch. */
async function confirmPullLocalChanges(context: PullUpdateContext): Promise<boolean> {
    const action = vscode.l10n.t("Save Changes and Pull");
    return (
        (await vscode.window.showWarningMessage(
            vscode.l10n.t("Pull with local changes?"),
            {
                modal: true,
                detail: vscode.l10n.t(
                    "Repository: {path}\nBranch: {branch}\n\nYour saved tracked and untracked changes will be stashed, then restored after the pull. Staged changes will stay staged when restoration succeeds. A named backup will remain until you remove it through stash management. Ignored files and unsaved editor changes are not included.",
                    { path: context.repositoryRoot, branch: context.branch },
                ),
            },
            action,
        )) === action
    );
}

/** Whether Pull ran its transaction and refreshed the views, or stopped before changing anything. */
export type PanelPullOutcome = "refreshed" | "not-started";

/**
 * Owns Pull's consent and presentation; every dependency must already be bound to the clicked
 * repository. Once the transaction has run, the views refresh once whatever its outcome.
 */
export async function pullFromPanel(
    deps: PanelPullDeps,
    request: PanelPullRequest = {},
): Promise<PanelPullOutcome> {
    const gitOps = deps.gitOps;
    const preparation = await gitOps.preparePullWithLocalChanges(request.source);
    if (preparation.kind !== "ready") {
        reportPullOutcome(preparation);
        return "not-started";
    }
    const context = preparation.context;
    let strategy: PullUpdateStrategy;
    try {
        strategy = request.strategy ?? (await readPullUpdateStrategy(context.repositoryRoot));
    } catch (error) {
        void vscode.window.showErrorMessage(
            vscode.l10n.t("Pull could not start: {message}", { message: getErrorMessage(error) }),
        );
        return "not-started";
    }
    if (context.dirty && !(await confirmPullLocalChanges(context))) return "not-started";
    const run = (saveLocalChanges: boolean): Promise<PullUpdateResult> =>
        runWithNotificationProgress(vscode.l10n.t("Pulling..."), async (progress) =>
            gitOps.pullPreservingLocalChanges({
                expected: context,
                saveLocalChanges,
                strategy,
                ...(request.source ? { source: request.source } : {}),
                onProgress: (phase) =>
                    progress.report({
                        message: {
                            saving: vscode.l10n.t("Saving local changes..."),
                            pulling: vscode.l10n.t("Pulling..."),
                            restoring: vscode.l10n.t("Restoring local changes..."),
                        }[phase],
                    }),
            }),
        );
    let result: PullUpdateResult;
    try {
        result = await run(context.dirty);
        if (result.kind === "confirmation-required") {
            if (!(await confirmPullLocalChanges(result.context))) return "not-started";
            result = await run(true);
        }
    } catch (error) {
        void vscode.window.showErrorMessage(
            vscode.l10n.t("Pull could not start: {message}", { message: getErrorMessage(error) }),
        );
        return "not-started";
    }
    reportPullOutcome(result);
    if (result.kind === "refused" || result.kind === "confirmation-required") return "not-started";
    try {
        await deps.refreshData();
        await deps.refreshGraphData?.();
        deps.fireWorkingTreeChanged();
    } catch (error) {
        void vscode.window.showErrorMessage(
            vscode.l10n.t("Pull finished, but the view could not refresh: {message}", {
                message: getErrorMessage(error),
            }),
        );
    }
    if (
        (result.kind === "integration-conflict" || result.kind === "restore-failed") &&
        result.hasUnmergedPaths
    ) {
        try {
            await (deps.openConflictSession?.(context) ??
                vscode.commands.executeCommand("intelligit.openConflictSession", {
                    repositoryRoot: context.repositoryRoot,
                }));
        } catch (error) {
            void vscode.window.showErrorMessage(
                vscode.l10n.t("The conflict view could not open: {message}", {
                    message: getErrorMessage(error),
                }),
            );
        }
    }
    return "refreshed";
}

/**
 * Validates an untrusted typed unstash payload and translates it into a host mutation.
 *
 * Current-branch mode accepts only apply/pop plus an explicit index-restoration flag. Branch mode
 * validates the new branch name and rejects an independent index-restoration option because
 * `git stash branch` restores the index by definition.
 */
export function stashMutationFromUnstashMessage(message: Record<string, unknown>): StashMutation {
    const index = assertNumber(message.index, "index");
    if (message.mode === "currentBranch") {
        if (message.action !== "apply" && message.action !== "pop") {
            throw new Error("Invalid stash unstash action received from webview.");
        }
        if (typeof message.reinstateIndex !== "boolean") {
            throw new Error("Expected boolean for 'reinstateIndex'.");
        }
        return {
            action: message.action,
            index,
            reinstateIndex: message.reinstateIndex,
        };
    }
    if (message.mode !== "branch") {
        throw new Error("Invalid stash unstash mode received from webview.");
    }
    if ("reinstateIndex" in message) {
        throw new Error("Branch stash unstash cannot set 'reinstateIndex'.");
    }
    const branchName = assertString(message.branchName, "branchName");
    assertValidBranchName(branchName);
    return { action: "branch", index, branchName };
}

/**
 * Executes one optionally correlated stash mutation and always posts its completion acknowledgement.
 *
 * Request IDs cross the untrusted webview boundary here. Missing IDs preserve legacy behavior;
 * present IDs must be non-empty strings and are echoed exactly once from an outer `finally`, after
 * mutation confirmation, conflict handling, and refresh have either completed or thrown.
 */
export async function executeStashMutationRequest(
    deps: Pick<CommitPanelActionDeps, "gitOps" | "refreshData" | "fireWorkingTreeChanged">,
    mutation: StashMutation,
    requestIdValue: unknown,
    postCompleted: (requestId: string) => void,
): Promise<void> {
    const requestId =
        requestIdValue === undefined ? undefined : assertString(requestIdValue, "requestId");
    if (requestId !== undefined && requestId.trim().length === 0) {
        throw new Error("Expected non-empty string for 'requestId'.");
    }
    try {
        await stashMutationFromPanel(deps, mutation);
    } finally {
        if (requestId !== undefined) postCompleted(requestId);
    }
}

/** Narrow host dependency surface used by both commit-panel providers for shelf requests. */
export interface ShelfActionDeps {
    shelfService: ShelfService;
    /** Shared metadata store; restore destinations are read for the service's repository only. */
    changelists: ChangelistStore;
    refreshData: () => Promise<void>;
    fireWorkingTreeChanged: () => void;
    /** Resolves an export destination from a host-owned picker, never from webview input. */
    selectExportDestination?: () => Promise<string | undefined>;
    /** Resolves import sources from a host-owned picker, never from webview input. */
    selectImportSources?: () => Promise<readonly string[] | undefined>;
}

/** Narrow host dependency surface for the non-mutating shelf merge-editor launch. */
export interface ShelfConflictEditorActionDeps {
    shelfService: ShelfService;
    openShelfConflictEditor: (shelfId: string, changeId: string) => Promise<void>;
}

/** Revalidates an untrusted shelf conflict launch before opening the host-owned panel. */
export async function openShelfConflictEditorFromMessage(
    deps: ShelfConflictEditorActionDeps,
    message: Record<string, unknown>,
): Promise<void> {
    if (message.type !== "shelfOpenConflictEditor") {
        throw new Error("Invalid shelf conflict editor request received from webview.");
    }
    const shelfId = await assertExistingShelf(deps.shelfService, message.shelfId);
    const changeId = assertShelfChangeId(message.changeId, "changeId");
    await assertExistingChangeIds(deps.shelfService, shelfId, [changeId]);
    await deps.openShelfConflictEditor(shelfId, changeId);
}

type ShelfMutationCompleted = Extract<InboundMessage, { type: "shelfMutationCompleted" }>;

/** Renderer restore requests already admitted per repository service; duplicates never repeat Git. */
type KnownRestoreRequest = {
    readonly key: string;
    readonly completion: Promise<ShelfMutationCompleted>;
};
const restoreRequests = new WeakMap<ShelfService, Map<string, KnownRestoreRequest>>();
const MAX_KNOWN_RESTORE_REQUESTS = 64;

const TARGETED_RESTORE_STATUS: Record<TargetShelfMutationResult["status"], ShelfMutationStatus> = {
    applied: "ok",
    notApplied: "partial",
    conflicted: "conflicts",
    stale: "staleShelf",
    busy: "busy",
    appliedNeedsReview: "needsReview",
};

/**
 * Validates a renderer restore synchronously, then admits it once per request ID. A repeated ID
 * with the same intent shares the first completion; a reused ID with different intent is stale.
 */
function admitShelfRestore(
    deps: ShelfActionDeps,
    message: Record<string, unknown>,
    requestId: string,
): { readonly first: boolean; readonly completion: Promise<ShelfMutationCompleted> } {
    if ("targetOperation" in message || "operationId" in message)
        throw new Error("Restore operations are issued by the host.");
    const request: ShelfRestoreRequest = {
        shelfId: assertShelfId(message.shelfId, "shelfId"),
        expectedShelfGeneration: assertShelfGeneration(
            message.expectedGeneration,
            "expectedGeneration",
        ),
        ...(message.changeIds === undefined
            ? {}
            : {
                  changeIds: assertStringArray(message.changeIds, "changeIds").map((id) =>
                      assertShelfChangeId(id, "changeIds"),
                  ),
              }),
        removeFromShelf: assertBoolean(message.removeFromShelf, "removeFromShelf"),
        mode: assertUnshelveMode(message.mode),
    };
    const key = JSON.stringify(request);
    let known = restoreRequests.get(deps.shelfService);
    if (!known)
        restoreRequests.set(deps.shelfService, (known = new Map<string, KnownRestoreRequest>()));
    const previous = known.get(requestId);
    if (previous)
        return {
            first: false,
            completion:
                previous.key === key
                    ? previous.completion
                    : Promise.resolve({
                          type: "shelfMutationCompleted",
                          requestId,
                          status: "staleShelf",
                          entries: [],
                          message: vscode.l10n.t(
                              "This request ID was already used for a different restore.",
                          ),
                      }),
        };
    const completion = runShelfRestore(deps, request, requestId);
    known.set(requestId, { key, completion });
    if (known.size > MAX_KNOWN_RESTORE_REQUESTS) known.delete(known.keys().next().value!);
    return { first: true, completion };
}

/** Captures source and destination before Git; every failure becomes the request's completion. */
async function runShelfRestore(
    deps: ShelfActionDeps,
    request: ShelfRestoreRequest,
    requestId: string,
): Promise<ShelfMutationCompleted> {
    try {
        await assertExistingShelf(deps.shelfService, request.shelfId);
        const result = await prepareShelfRestore(
            deps.shelfService,
            deps.changelists,
            request,
            (input) => deps.shelfService.unshelve(input),
        );
        if (!result)
            return {
                type: "shelfMutationCompleted",
                requestId,
                status: "ok",
                entries: [],
                message: vscode.l10n.t("Unshelve cancelled."),
            };
        const catalogGeneration = await deps.shelfService.listShelves().then(
            (catalog) => catalog.catalogGeneration,
            (error: unknown) => {
                logShelfWarning("shelf catalog read after unshelve failed", error);
                return undefined;
            },
        );
        return {
            type: "shelfMutationCompleted",
            requestId,
            status: TARGETED_RESTORE_STATUS[result.status],
            entries: result.entries.map(protocolEntry),
            shelfId: result.shelfId,
            newGeneration: result.newGeneration,
            ...(catalogGeneration === undefined ? {} : { newCatalogGeneration: catalogGeneration }),
            ...(result.status === "stale"
                ? {
                      message: vscode.l10n.t(
                          "The shelf or changelists changed. Nothing was unshelved; try again.",
                      ),
                  }
                : {}),
        };
    } catch (error) {
        logShelfWarning("unshelve failed", error);
        return completionForShelfError(requestId, error);
    }
}

/** Executes all correlated shelf mutations and posts a typed completion even after failures. */
export async function executeShelfMutationRequest(
    deps: ShelfActionDeps,
    message: Record<string, unknown>,
    postCompleted: (message: ShelfMutationCompleted) => void,
): Promise<void> {
    const requestId = assertShelfToken(message.requestId, "requestId");
    let completion: ShelfMutationCompleted = {
        type: "shelfMutationCompleted",
        requestId,
        status: "error",
        entries: [],
    };
    let workingTreeChanged = false;
    const isPatchExport =
        message.type === "shelfExportPatch" || message.type === "shelfCopyPatchToClipboard";
    try {
        if (isPatchExport) {
            completion = await exportShelfPatchFromMessage(deps, message, requestId);
            return;
        }
        if (message.type === "unshelve") {
            const admitted = admitShelfRestore(deps, message, requestId);
            completion = await admitted.completion;
            workingTreeChanged =
                admitted.first &&
                completion.message === undefined &&
                !["staleShelf", "busy", "error"].includes(completion.status);
            return;
        }
        const importFileUris =
            message.type === "shelfImportPatch" ? await deps.selectImportSources?.() : undefined;
        if (message.type === "shelfImportPatch" && importFileUris === undefined) {
            completion = {
                type: "shelfMutationCompleted",
                requestId,
                status: "ok",
                entries: [],
                message: "Patch import cancelled.",
            };
            return;
        }
        const result = await shelfMutationFromMessage(deps.shelfService, message, importFileUris);
        workingTreeChanged = changesWorkingTree(message.type) && result.status !== "error";
        completion = await shelfCompletion(requestId, result, deps.shelfService);
    } catch (error) {
        completion = completionForShelfError(requestId, error);
        logShelfWarning(`${String(message.type)} failed`, error);
        throw error;
    } finally {
        logShelfOperation(
            { operation: String(message.type), repositoryRoot: deps.shelfService.repositoryRoot },
            completion,
        );
        try {
            // A refresh failure is reported separately and never relabels the mutation outcome.
            if (!isPatchExport)
                await deps.refreshData().catch((error: unknown) => {
                    logShelfWarning(`refresh after ${String(message.type)} failed`, error);
                });
            if (workingTreeChanged) deps.fireWorkingTreeChanged();
        } finally {
            postCompleted(completion);
        }
    }
}

/** Exports a captured immutable generation without updating shelf history or repository state. */
async function exportShelfPatchFromMessage(
    deps: ShelfActionDeps,
    message: Record<string, unknown>,
    requestId: string,
): Promise<ShelfMutationCompleted> {
    const completion: ShelfMutationCompleted = {
        type: "shelfMutationCompleted",
        requestId,
        status: "ok",
        entries: [],
    };
    const toFile = message.type === "shelfExportPatch";
    const destination = toFile ? await deps.selectExportDestination?.() : undefined;
    if (toFile && destination === undefined) return completion;
    const shelfId = assertShelfId(message.shelfId, "shelfId");
    const expectedGeneration = assertShelfGeneration(
        message.expectedGeneration,
        "expectedGeneration",
    );
    const manifest = await deps.shelfService.getShelfManifest(shelfId);
    if (manifest.generation !== expectedGeneration) {
        throw new ShelfStaleShelfError(expectedGeneration, manifest.generation);
    }
    const changeIds =
        message.changeIds === undefined
            ? undefined
            : assertStringArray(message.changeIds, "changeIds").map((id) =>
                  assertShelfChangeId(id, "changeIds"),
              );
    const known = new Set(manifest.files.map((entry) => entry.changeId));
    if (changeIds?.some((id) => !known.has(id))) throw new Error("Shelf change ID does not exist.");
    if (manifest.metadata.selection) {
        const action = toFile ? vscode.l10n.t("Export Patch") : vscode.l10n.t("Copy Patch");
        const selected = await vscode.window.showInformationMessage(
            vscode.l10n.t(
                "Plain patches include file changes only. Changelist names and draft messages stay in the shelf.",
            ),
            { modal: true },
            action,
        );
        if (selected !== action) return completion;
    }
    const patch = await deps.shelfService.exportPatch({
        id: shelfId,
        changeIds,
        expectedShelfGeneration: manifest.generation,
        expectedShelfChecksum: manifest.checksum,
    });
    if (toFile) await writeFile(assertAbsolutePath(destination, "host export destination"), patch);
    else await vscode.env.clipboard.writeText(patch.toString("utf8"));
    return completion;
}

/** A service result in the panel's status vocabulary, which also covers a restore's outcomes. */
type ShelfMutationReply = Omit<ShelfMutationResult, "status"> & {
    readonly status: ShelfMutationStatus;
};

/** Validates and executes a single shelf request without pre-checking any service CAS input. */
async function shelfMutationFromMessage(
    shelfService: ShelfService,
    message: Record<string, unknown>,
    hostImportFileUris?: readonly string[],
): Promise<ShelfMutationReply> {
    switch (message.type) {
        case "shelveSave": {
            if ("shelfId" in message) throw new Error("Shelf IDs are generated by the host.");
            return shelfService.shelve({
                name: assertShelfName(message.name, "name"),
                paths: assertRepoPathArray(message.paths, "paths"),
                silent: assertBoolean(message.silent, "silent"),
                keepLocal: assertBoolean(message.keepLocal, "keepLocal"),
                idempotencyToken: assertShelfToken(message.idempotencyToken, "idempotencyToken"),
                expectedCatalogGeneration: assertShelfGeneration(
                    message.expectedCatalogGeneration,
                    "expectedCatalogGeneration",
                ),
            });
        }
        case "shelfDelete":
            return shelfService.deleteShelf({
                id: await assertExistingShelf(shelfService, message.shelfId),
                expectedShelfGeneration: assertShelfGeneration(
                    message.expectedGeneration,
                    "expectedGeneration",
                ),
            });
        case "shelfRename":
            return shelfService.renameShelf({
                id: await assertExistingShelf(shelfService, message.shelfId),
                expectedShelfGeneration: assertShelfGeneration(
                    message.expectedGeneration,
                    "expectedGeneration",
                ),
                name: assertShelfName(message.name, "name"),
            });
        case "shelfImportPatch":
            return shelfService.importPatch({
                fileUris: assertAbsolutePaths(hostImportFileUris, "host import sources"),
                idempotencyToken: assertShelfToken(message.idempotencyToken, "idempotencyToken"),
                expectedCatalogGeneration: assertShelfGeneration(
                    message.expectedCatalogGeneration,
                    "expectedCatalogGeneration",
                ),
            });
        case "shelfRestoreGhost":
            return shelfService.restoreGhost({
                id: await assertExistingShelf(shelfService, message.shelfId),
                expectedShelfGeneration: assertShelfGeneration(
                    message.expectedGeneration,
                    "expectedGeneration",
                ),
            });
        case "shelfCleanUp": {
            const shelfIds = assertStringArray(message.shelfIds, "shelfIds").map((value) =>
                assertShelfId(value, "shelfIds"),
            );
            await Promise.all(
                shelfIds.map((shelfId) => assertExistingShelf(shelfService, shelfId)),
            );
            return shelfService.cleanUp({
                shelfIds,
                expectedCatalogGeneration: assertShelfGeneration(
                    message.expectedCatalogGeneration,
                    "expectedCatalogGeneration",
                ),
            });
        }
        case "shelfResolveStructural": {
            const shelfId = await assertExistingShelf(shelfService, message.shelfId);
            const changeId = assertShelfChangeId(message.changeId, "changeId");
            await assertExistingChangeIds(shelfService, shelfId, [changeId]);
            const result = await shelfService.resolveStructural({
                id: shelfId,
                changeId,
                expectedShelfGeneration: assertShelfGeneration(
                    message.expectedGeneration,
                    "expectedGeneration",
                ),
                expectedPathFingerprint: assertShelfToken(
                    message.expectedPathFingerprint,
                    "expectedPathFingerprint",
                ),
                action: assertStructuralAction(message.action),
                targetPath:
                    message.targetPath === undefined
                        ? undefined
                        : assertRepoPathArray([message.targetPath], "targetPath")[0],
            });
            // A choice that ended a pending restore reports that restore's outcome.
            return "operationId" in result
                ? { ...result, status: TARGETED_RESTORE_STATUS[result.status] }
                : result;
        }
        case "shelfPurgeRecovery":
            await shelfService.purgeRecovery();
            return { status: "ok", entries: [] };
        default:
            throw new Error("Invalid shelf mutation received from webview.");
    }
}

/** Validates and opens immutable shelf artifacts as read-only diff documents. */
export async function shelfReadFromMessage(
    shelfService: ShelfService,
    message: Record<string, unknown>,
    getWorkspaceRoot: () => vscode.Uri,
): Promise<void> {
    const shelfId = await assertExistingShelf(shelfService, message.shelfId);
    assertShelfGeneration(message.expectedGeneration, "expectedGeneration");
    const changeId =
        message.changeId === undefined
            ? undefined
            : assertShelfChangeId(message.changeId, "changeId");
    if (changeId !== undefined) await assertExistingChangeIds(shelfService, shelfId, [changeId]);
    const mode =
        message.type === "shelfDiff"
            ? "baseToShelved"
            : message.type === "shelfCompareWithLocal"
              ? "shelvedToLocal"
              : undefined;
    if (!mode) throw new Error("Invalid shelf diff request received from webview.");
    const newTab =
        message.type === "shelfDiff" && message.newTab !== undefined
            ? assertBoolean(message.newTab, "newTab")
            : false;
    await showShelfDiffFromPanel(
        { shelfReader: shelfService, getWorkspaceRoot },
        shelfId,
        changeId,
        mode,
        newTab,
    );
}

/** Converts service outcomes into the protocol's explicit per-entry contract. */
async function shelfCompletion(
    requestId: string,
    result: ShelfMutationReply,
    shelfService: ShelfService,
): Promise<ShelfMutationCompleted> {
    const catalog = await shelfService.listShelves();
    return {
        type: "shelfMutationCompleted",
        requestId,
        status: result.status,
        entries: result.entries.map(protocolEntry),
        shelfId: result.shelfId,
        newGeneration: result.newGeneration,
        newCatalogGeneration: catalog.catalogGeneration,
    };
}

function protocolEntry(entry: PerEntryResult): PerEntryResult {
    return { ...entry };
}

function completionForShelfError(requestId: string, error: unknown): ShelfMutationCompleted {
    return {
        type: "shelfMutationCompleted",
        requestId,
        status: shelfStatusForError(error),
        entries: [],
        message: error instanceof Error ? error.message : String(error),
    };
}

function shelfStatusForError(error: unknown): ShelfMutationStatus {
    if (error instanceof RepositoryLockBusyError) return "busy";
    if (error instanceof ShelfStaleShelfError) return "staleShelf";
    if (error instanceof ShelfStaleCatalogError) return "staleCatalog";
    if (error instanceof ShelfRecoveryFullError) return "recoveryFull";
    return "error";
}

function changesWorkingTree(type: unknown): boolean {
    return type === "shelveSave" || type === "shelfResolveStructural";
}

async function assertExistingShelf(shelfService: ShelfService, value: unknown): Promise<string> {
    const shelfId = assertShelfId(value, "shelfId");
    const catalog = await shelfService.listShelves();
    if (!catalog.shelves.some((shelf) => shelf.id === shelfId)) {
        throw new Error("Shelf does not exist.");
    }
    return shelfId;
}

async function assertExistingChangeIds(
    shelfService: ShelfService,
    shelfId: string,
    value: unknown,
): Promise<string[] | undefined> {
    if (value === undefined) return undefined;
    const changeIds = assertStringArray(value, "changeIds").map((changeId) =>
        assertShelfChangeId(changeId, "changeIds"),
    );
    const known = new Set(
        (await shelfService.getShelfFiles(shelfId)).map((entry) => entry.changeId),
    );
    if (changeIds.some((changeId) => !known.has(changeId))) {
        throw new Error("Shelf change ID does not exist.");
    }
    return changeIds;
}

function assertUnshelveMode(value: unknown): "flattened" | "exactState" {
    if (value === "flattened" || value === "exactState") return value;
    throw new Error("Invalid shelf unshelve mode received from webview.");
}

function assertStructuralAction(
    value: unknown,
): "keepLocal" | "useShelved" | "deleteLocal" | "renameLocal" {
    if (
        value === "keepLocal" ||
        value === "useShelved" ||
        value === "deleteLocal" ||
        value === "renameLocal"
    ) {
        return value;
    }
    throw new Error("Invalid structural shelf action received from webview.");
}

function assertAbsolutePaths(value: unknown, field: string): string[] {
    return assertStringArray(value, field).map((item) => assertAbsolutePath(item, field));
}

function assertAbsolutePath(value: unknown, field: string): string {
    const filePath = assertString(value, field);
    if (!path.isAbsolute(filePath)) throw new Error(`Expected absolute path for '${field}'.`);
    return filePath;
}

/**
 * Validates and executes a correlated single-file stash request.
 *
 * Payload validation stays inside the completion `finally`, ensuring malformed or stale requests
 * clear webview pending state without allowing an invalid index, hash, or path to reach Git.
 */
export async function executeStashFileMutationRequest(
    deps: Pick<CommitPanelActionDeps, "gitOps" | "refreshData" | "fireWorkingTreeChanged">,
    message: Record<string, unknown>,
    postCompleted: (requestId: string) => void,
): Promise<void> {
    const requestId = assertString(message.requestId, "requestId");
    if (requestId.trim().length === 0) {
        throw new Error("Expected non-empty string for 'requestId'.");
    }
    try {
        await stashMutationFromPanel(deps, stashFileMutationFromMessage(message));
    } finally {
        postCompleted(requestId);
    }
}

/**
 * Git operation identifiers accepted from the Changes toolbar.
 *
 * `fetch` updates remote-tracking refs, `pull` rebases the current branch onto its upstream,
 * `push` sends local commits to the upstream, and `sync` runs pull-rebase followed by push.
 */
export type CommitPanelGitOperation = "fetch" | "pull" | "push" | "sync";

/** Returns whether the current local branch has already been published upstream. */
async function currentBranchIsPublished(gitOps: GitOps): Promise<boolean> {
    const branches = await gitOps.getBranches();
    const currentBranch = branches.find((branch) => branch.isCurrent && !branch.isRemote);
    return currentBranch?.upstream !== undefined && currentBranch.upstream.length > 0;
}

/** Warns when repository-modifying actions should wait for a clean working tree. */
async function warnIfUncommittedChanges(gitOps: GitOps): Promise<boolean> {
    if (!(await gitOps.hasUncommittedChanges())) return false;
    showTimedWarningMessage(
        vscode.l10n.t("There are uncommitted changes, please commit or stash them first."),
    );
    return true;
}

/**
 * Commits the validated subset of selected Changes-panel files and optionally pushes it.
 *
 * Callers must pass repository-relative paths that have already crossed the webview validation
 * boundary. The action stages those paths, warns on missing commit input, retries push rejection via
 * the rebase prompt, and refreshes panel/working-tree state only after a successful commit path.
 * File-context callers opt into rejecting freshly detected Git operations on both commit routes;
 * panel callers retain the existing whole-index operation behavior when that policy is omitted.
 */
export async function commitSelectedFromPanel(
    deps: CommitPanelActionDeps,
    options: {
        message: string;
        amend: boolean;
        push: boolean;
        paths: string[];
        rejectActiveOperation?: boolean;
    },
): Promise<void> {
    const { gitOps, refreshData, fireWorkingTreeChanged, postCommitted } = deps;
    const { message, amend, push, paths } = options;
    if (!message && !amend) {
        showTimedWarningMessage(vscode.l10n.t("Enter a commit message."));
        return;
    }
    if (paths.length === 0 && !amend) {
        showTimedWarningMessage(vscode.l10n.t("Select files to commit."));
        return;
    }
    const statusSnapshot = await gitOps.getStatus({ withStats: false });
    const sourcePathByDestination = new Map(
        statusSnapshot.flatMap((file) =>
            file.status === "R" && file.sourcePath ? [[file.path, file.sourcePath] as const] : [],
        ),
    );
    const commitPaths = Array.from(
        new Set(
            paths.flatMap((filePath) => {
                const sourcePath = sourcePathByDestination.get(filePath);
                return sourcePath ? [filePath, sourcePath] : [filePath];
            }),
        ),
    );
    const commitPathSet = new Set(commitPaths);
    const hasCaseOnlyRename = paths.some((filePath) => {
        const sourcePath = sourcePathByDestination.get(filePath);
        return (
            sourcePath !== undefined &&
            sourcePath !== filePath &&
            sourcePath.toLowerCase() === filePath.toLowerCase()
        );
    });
    const stagedButUncheckedPaths = hasCaseOnlyRename
        ? Array.from(
              new Set(
                  statusSnapshot.flatMap((file) => {
                      if (!file.staged || commitPathSet.has(file.path)) return [];
                      return file.status === "R" && file.sourcePath
                          ? [file.path, file.sourcePath]
                          : [file.path];
                  }),
              ),
          )
        : [];
    if (commitPaths.length > 0) {
        await gitOps.stageFiles(commitPaths);
    }
    const progressTitle = push ? commitAndPushProgressTitle() : vscode.l10n.t("Committing...");
    await runWithNotificationProgress(progressTitle, async () => {
        if (!hasCaseOnlyRename) {
            if (options.rejectActiveOperation) {
                await gitOps.commit(message, amend, commitPaths, { rejectActiveOperation: true });
            } else {
                await gitOps.commit(message, amend, commitPaths);
            }
            return;
        }
        await gitOps.withIndexSnapshot(async () => {
            if (stagedButUncheckedPaths.length > 0) {
                await gitOps.unstageFiles(stagedButUncheckedPaths);
            }
            if (options.rejectActiveOperation) {
                await gitOps.commit(message, amend, undefined, { rejectActiveOperation: true });
            } else {
                await gitOps.commit(message, amend);
            }
        });
    });
    if (push) {
        try {
            await pushAfterCommitFromPanel(deps);
        } catch (err) {
            await postCommitted();
            await refreshData();
            fireWorkingTreeChanged();
            throw err;
        }
        await postCommitted();
    } else {
        showTimedInformationMessage(vscode.l10n.t("Committed successfully."));
        await postCommitted();
        await refreshData();
        fireWorkingTreeChanged();
    }
}

/**
 * Runs the commit-only button action for the current Changes-panel repository.
 *
 * The helper owns user-facing validation for empty messages, progress notification, success UI,
 * draft reset signaling, panel refresh, and working-tree change notification.
 */
export async function commitOnlyFromPanel(
    deps: CommitPanelActionDeps,
    message: string,
    amend: boolean,
): Promise<void> {
    if (!message && !amend) {
        showTimedWarningMessage(vscode.l10n.t("Enter a commit message."));
        return;
    }
    await runWithNotificationProgress(vscode.l10n.t("Committing..."), async () => {
        await deps.gitOps.commit(message, amend);
    });
    showTimedInformationMessage(vscode.l10n.t("Committed successfully."));
    await deps.postCommitted();
    await deps.refreshData();
    deps.fireWorkingTreeChanged();
}

/**
 * Commits the current panel changes and pushes the active branch with push-rejection recovery.
 *
 * Rebase retry prompts are handled here so both docked and undocked panels surface the same UX;
 * unrecovered errors are rethrown for the provider message handler to report to the webview.
 */
export async function commitAndPushFromPanel(
    deps: CommitPanelActionDeps,
    message: string,
    amend: boolean,
): Promise<void> {
    if (!message && !amend) {
        showTimedWarningMessage(vscode.l10n.t("Enter a commit message."));
        return;
    }
    await runWithNotificationProgress(commitAndPushProgressTitle(), async () => {
        await deps.gitOps.commit(message, amend);
    });
    try {
        await pushAfterCommitFromPanel(deps);
    } catch (error) {
        await deps.postCommitted();
        throw error;
    }
    await deps.postCommitted();
}

/** Dependencies of the Changes toolbar's remote operations. */
type PanelOperationDeps = Pick<
    CommitPanelActionDeps,
    | "gitOps"
    | "refreshData"
    | "refreshGraphData"
    | "fireWorkingTreeChanged"
    | "publishBranch"
    | "openConflictSession"
>;

/**
 * Runs a top-level Git operation requested from the Changes toolbar.
 *
 * The caller supplies `gitOps` for Git I/O, `refreshData` for the Changes snapshot,
 * optional `refreshGraphData` for the embedded graph, and `fireWorkingTreeChanged` for
 * extension listeners that react to repository updates. On success, the panel shows the
 * operation-specific completion message, refreshes panel data, refreshes graph data when
 * available, and fires the working-tree change event.
 *
 * Push opens the Push dialog for the checked-out branch, with Force push checked when `force` asks
 * for it; the dialog pushes and refreshes. Pull requires repository-bound dependencies and owns
 * consent, retained-backup outcomes, conflict presentation and refresh errors. Fetch updates
 * remote-tracking refs only; Sync retains its existing error propagation and optional rebase
 * retry. Dirty Sync refuses before any Git mutation, while clean Sync still runs raw pull-rebase
 * before push.
 */
export async function runGitOperationFromPanel(
    deps: PanelOperationDeps,
    operation: CommitPanelGitOperation,
    force: boolean = false,
): Promise<void> {
    if (operation === "pull") {
        await pullFromPanel(deps);
        return;
    }
    if (operation === "push") {
        await openPushDialogFromPanel(deps, force);
        return;
    }
    await runRemoteOperationFromPanel(deps, operation);
}

/** Whether Commit and Push hands over to the Push dialog, as JetBrains IDEs do by default. */
function showsPushDialogAfterCommit(): boolean {
    return (
        vscode.workspace
            .getConfiguration("intelligit")
            .get<boolean>("commitAndPush.showPushDialog", true) !== false
    );
}

/** Commit and Push only pushes inside its progress when no dialog follows the commit. */
function commitAndPushProgressTitle(): string {
    return showsPushDialogAfterCommit()
        ? vscode.l10n.t("Committing...")
        : vscode.l10n.t("Committing and pushing...");
}

/** Refreshes the Changes snapshot, the embedded graph and working-tree listeners in order. */
async function refreshAfterRemoteOperation(deps: PanelOperationDeps): Promise<void> {
    await deps.refreshData();
    await deps.refreshGraphData?.();
    deps.fireWorkingTreeChanged();
}

/**
 * Opens the Push dialog for `branch`, or the checked-out branch when omitted; Publish takes over
 * without a remote.
 */
async function openPushDialogFromPanel(
    deps: PanelOperationDeps,
    force: boolean,
    branch?: string,
): Promise<void> {
    await openPushDialog({
        gitOps: deps.gitOps,
        ...(branch === undefined ? {} : { branch }),
        force,
        refresh: () => refreshAfterRemoteOperation(deps),
        publish: async () => {
            // Publishing must finish before commit-panel and graph refresh read branch state.
            // react-doctor-disable-next-line react-doctor/async-parallel
            await (deps.publishBranch?.() ??
                vscode.commands.executeCommand("intelligit.publishBranch"));
            await refreshAfterRemoteOperation(deps);
        },
    });
}

/**
 * Pushes after a Commit and Push. By default the commit shows in the refreshed panels and the
 * Push dialog opens for review; with `intelligit.commitAndPush.showPushDialog` off, the current
 * branch is pushed right away with the rebase retry and publish fallback Push always had.
 * `committedViewsRefreshed` skips the refresh for a caller that already refreshed after the commit.
 */
export async function pushAfterCommitFromPanel(
    deps: PanelOperationDeps,
    committedViewsRefreshed = false,
): Promise<void> {
    if (!showsPushDialogAfterCommit()) {
        await runRemoteOperationFromPanel(deps, "push");
        return;
    }
    // Read before the refresh, so a checkout that lands meanwhile cannot change what is reviewed.
    // A failed read leaves the dialog to read the checked-out branch itself.
    const committedBranch = await deps.gitOps.readCheckedOutBranch().catch(() => undefined);
    if (!committedViewsRefreshed) {
        // The commit landed; a view that cannot refresh must not cost the Push dialog.
        await refreshAfterRemoteOperation(deps).catch((error: unknown) =>
            logGitOpsWarning("Refreshing the views after Commit failed", error),
        );
    }
    await openPushDialogFromPanel(deps, false, committedBranch);
}

/**
 * Fetches, syncs, or pushes the current branch without review. An unpublished branch is
 * published instead of pushed, and a rejected push or sync offers the rebase retry.
 */
async function runRemoteOperationFromPanel(
    deps: PanelOperationDeps,
    operation: "fetch" | "push" | "sync",
): Promise<void> {
    if (operation === "sync" && (await warnIfUncommittedChanges(deps.gitOps))) {
        return;
    }

    if (!(await currentBranchIsPublished(deps.gitOps))) {
        if (operation === "push") {
            // Publishing must finish before commit-panel and graph refresh read branch state.
            // react-doctor-disable-next-line react-doctor/async-parallel
            await (deps.publishBranch?.() ??
                vscode.commands.executeCommand("intelligit.publishBranch"));
            await refreshAfterRemoteOperation(deps);
            return;
        }
        if (operation === "sync") {
            showTimedWarningMessage(vscode.l10n.t("The repo has not been published yet."));
            return;
        }
    }

    const labels = {
        fetch: {
            progress: vscode.l10n.t("Fetching..."),
            success: vscode.l10n.t("Fetched successfully."),
        },
        push: {
            progress: vscode.l10n.t("Pushing..."),
            success: vscode.l10n.t("Pushed successfully."),
        },
        sync: {
            progress: vscode.l10n.t("Syncing..."),
            success: vscode.l10n.t("Synced successfully."),
        },
    }[operation];

    try {
        await runWithNotificationProgress(labels.progress, async () => {
            if (operation === "fetch") {
                await deps.gitOps.fetch();
            } else if (operation === "push") {
                await deps.gitOps.push();
            } else {
                await deps.gitOps.pullRebase();
                await deps.gitOps.push();
            }
        });
    } catch (err) {
        if (
            (operation === "push" || operation === "sync") &&
            (await promptRebaseAfterPushRejection(err, deps.gitOps, async () => {
                await deps.gitOps.push();
            }))
        ) {
            showTimedInformationMessage(labels.success);
            await refreshAfterRemoteOperation(deps);
            return;
        }
        throw err;
    }

    showTimedInformationMessage(labels.success);
    await refreshAfterRemoteOperation(deps);
}

/**
 * Prompts before rolling back selected paths or the entire working tree from the panel.
 *
 * An empty path list intentionally means “rollback all changes.” Path values must already be
 * validated by the caller before this destructive Git operation is offered to the user.
 */
export async function rollbackFromPanel(
    deps: Pick<CommitPanelActionDeps, "gitOps" | "refreshData" | "fireWorkingTreeChanged">,
    paths: string[],
): Promise<void> {
    const rollbackAction = vscode.l10n.t("Rollback");
    if (paths.length === 0) {
        const confirm = await vscode.window.showWarningMessage(
            vscode.l10n.t("Rollback all changes?"),
            { modal: true },
            rollbackAction,
        );
        if (confirm !== rollbackAction) return;
        await deps.gitOps.rollbackAll();
    } else {
        const confirm = await vscode.window.showWarningMessage(
            vscode.l10n.t("Rollback {count} file(s)?", { count: paths.length }),
            { modal: true },
            rollbackAction,
        );
        if (confirm !== rollbackAction) return;
        await deps.gitOps.rollbackFiles(paths);
    }
    showTimedInformationMessage(vscode.l10n.t("Changes rolled back."));
    await deps.refreshData();
    deps.fireWorkingTreeChanged();
}

/**
 * Saves the current or selected working-tree changes to a stash entry from the panel.
 *
 * The caller supplies the UI-derived stash name and already validated optional paths; this helper
 * owns the success notification plus follow-up refresh/change events after Git mutates the stash.
 */
export async function stashSaveFromPanel(
    deps: Pick<CommitPanelActionDeps, "gitOps" | "refreshData" | "fireWorkingTreeChanged">,
    options: { name: string; paths?: string[] },
): Promise<void> {
    await deps.gitOps.stashSave(options.paths, options.name);
    showTimedInformationMessage(vscode.l10n.t("Changes stashed."));
    await deps.refreshData();
    deps.fireWorkingTreeChanged();
}

/**
 * Runs a stash mutation and opens the merge session when Git leaves conflict markers behind.
 */
async function runStashMutationWithConflicts(
    deps: Pick<CommitPanelActionDeps, "gitOps" | "refreshData" | "fireWorkingTreeChanged">,
    mutate: () => Promise<unknown>,
): Promise<boolean> {
    try {
        await mutate();
        return false;
    } catch (err) {
        const conflicts = await deps.gitOps.getConflictFilesDetailed();
        if (conflicts.length === 0) throw err;
        const repositoryRoot = await deps.gitOps.getRepositoryRoot();
        await vscode.commands.executeCommand("intelligit.openConflictSession", { repositoryRoot });
        return true;
    }
}

/**
 * Applies, pops, branches, deletes, or clears stashes selected in the panel.
 *
 * Destructive requests require a modal confirmation. Every attempt refreshes stash data in `finally`
 * so both providers clear their busy state even after cancellation, conflict, or failure; only actions
 * that changed the working tree notify working-tree listeners.
 */
export async function stashMutationFromPanel(
    deps: Pick<CommitPanelActionDeps, "gitOps" | "refreshData" | "fireWorkingTreeChanged">,
    mutation: StashMutation,
): Promise<void> {
    let workingTreeChanged = false;
    try {
        if (mutation.action === "delete") {
            const deleteAction = vscode.l10n.t("Delete");
            const confirm = await vscode.window.showWarningMessage(
                vscode.l10n.t("Delete this stashed change?"),
                { modal: true },
                deleteAction,
            );
            if (confirm !== deleteAction) return;
            await deps.gitOps.stashDelete(mutation.index);
            showTimedInformationMessage(vscode.l10n.t("Stashed change deleted."));
            return;
        }
        if (mutation.action === "clear") {
            const clearAction = vscode.l10n.t("Clear All Stashes");
            const confirm = await vscode.window.showWarningMessage(
                vscode.l10n.t(
                    "Clear all stashes? This is irreversible and may prevent recovery of saved work.",
                ),
                { modal: true },
                clearAction,
            );
            if (confirm !== clearAction) return;
            await deps.gitOps.stashClear();
            showTimedInformationMessage(vscode.l10n.t("All stashed changes cleared."));
            return;
        }
        if (mutation.action === "cherryPickFile") {
            const applyAction = vscode.l10n.t("Apply Change");
            const short = vscode.l10n.t("Stash {reference}", {
                reference: `{${mutation.index}}`,
            });
            const confirm = await vscode.window.showWarningMessage(
                vscode.l10n.t(
                    "Apply the change from {short} for {path} to your working tree and stage it?",
                    { short, path: mutation.path },
                ),
                { modal: true },
                applyAction,
            );
            if (confirm !== applyAction) return;
            const conflicted = await runStashMutationWithConflicts(deps, () =>
                deps.gitOps.applyStashFile(mutation.index, mutation.stashHash, mutation.path),
            );
            workingTreeChanged = true;
            if (conflicted) return;
            showTimedInformationMessage(
                vscode.l10n.t("Applied selected change from {short} for {path}.", {
                    short,
                    path: mutation.path,
                }),
            );
            return;
        }

        const conflicted =
            mutation.action === "branch"
                ? await runStashMutationWithConflicts(deps, () =>
                      deps.gitOps.stashBranch(mutation.branchName, mutation.index),
                  )
                : await runStashMutationWithConflicts(deps, () =>
                      mutation.action === "pop"
                          ? mutation.reinstateIndex
                              ? deps.gitOps.stashPop(mutation.index, true)
                              : deps.gitOps.stashPop(mutation.index)
                          : mutation.reinstateIndex
                            ? deps.gitOps.stashApply(mutation.index, true)
                            : deps.gitOps.stashApply(mutation.index),
                  );
        workingTreeChanged = true;
        if (conflicted) return;
        if (mutation.action === "branch") {
            showTimedInformationMessage(vscode.l10n.t("Stashed changes restored on new branch."));
        } else if (mutation.action === "pop") {
            showTimedInformationMessage(vscode.l10n.t("Unstashed changes."));
        } else {
            showTimedInformationMessage(vscode.l10n.t("Applied stashed changes."));
        }
    } finally {
        await deps.refreshData();
        if (workingTreeChanged) deps.fireWorkingTreeChanged();
    }
}
