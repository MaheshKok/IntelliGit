import type { IMPLEMENTED_FLOW_IDS } from "./flows/matrix";

/** A coverage decision for one contributed command or webview-dispatched action. */
export type CoverageEntry = {
    readonly kind: "command" | "webview";
    readonly id: string;
    readonly mutating: boolean;
    readonly aliasOf?: string;
    readonly coveredBy?: (typeof IMPLEMENTED_FLOW_IDS)[number];
    readonly coveredBySpec?: string;
    readonly notCovered?: string;
};

/** The explicit decision for a command that no implemented flow exercises yet. */
const COMMAND_NOT_COVERED = "No implemented flow exercises this contributed command.";

/** The explicit decision for a webview action that no implemented flow exercises yet. */
const WEBVIEW_NOT_COVERED = "No implemented flow exercises this webview action.";

const COMMAND_ENTRIES = [
    { kind: "command", id: "intelligit.showGitLog", mutating: false },
    // Read-only history UI; never dispatches the E2E control channel. Runtime scenario:
    // tests/e2e/fileHistory.spec.ts (registration here does not assert that scenario passed).
    { kind: "command", id: "intelligit.showFileHistory", mutating: false },
    // Read-only history UI. Runtime scenario: tests/e2e/selectionAndFolderHistory.spec.ts.
    { kind: "command", id: "intelligit.showSelectionHistory", mutating: false },
    { kind: "command", id: "intelligit.showFolderHistory", mutating: false },
    // Runtime scenario: tests/e2e/partialChanges.spec.ts (native partial entry).
    { kind: "command", id: "intelligit.openPartialChanges", mutating: false },
    // Runtime scenario: tests/e2e/fileContextAnnotateWithGitBlame.spec.ts.
    { kind: "command", id: "intelligit.annotateWithGitBlame", mutating: false },
    { kind: "command", id: "intelligit.openUndocked", mutating: false },
    {
        kind: "command",
        id: "intelligit.openUndocked.color",
        mutating: false,
        aliasOf: "intelligit.openUndocked",
    },
    { kind: "command", id: "intelligit.dockWindow", mutating: false },
    { kind: "command", id: "intelligit.refresh", mutating: false },
    {
        kind: "command",
        id: "intelligit.refresh.color",
        mutating: false,
        aliasOf: "intelligit.refresh",
    },
    {
        kind: "command",
        id: "intelligit.graph.sync",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.graph.sync.color",
        mutating: true,
        aliasOf: "intelligit.graph.sync",
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.graph.fetch",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.graph.fetch.color",
        mutating: true,
        aliasOf: "intelligit.graph.fetch",
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.graph.pull",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.graph.pull.color",
        mutating: true,
        aliasOf: "intelligit.graph.pull",
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.graph.push",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.graph.push.color",
        mutating: true,
        aliasOf: "intelligit.graph.push",
        notCovered: COMMAND_NOT_COVERED,
    },
    { kind: "command", id: "intelligit.filterByBranch", mutating: false },
    // Opens the remote's page in the user's browser. Reads `git remote`; changes nothing.
    { kind: "command", id: "intelligit.openRepository", mutating: false },
    {
        kind: "command",
        id: "intelligit.openRepository.color",
        mutating: false,
        aliasOf: "intelligit.openRepository",
    },
    { kind: "command", id: "intelligit.selectRepository", mutating: false },
    {
        kind: "command",
        id: "intelligit.selectRepository.color",
        mutating: false,
        aliasOf: "intelligit.selectRepository",
    },
    { kind: "command", id: "intelligit.sidebarRepositoryIndicator", mutating: false },
    {
        kind: "command",
        id: "intelligit.sidebarRepositoryIndicator.color",
        mutating: false,
        aliasOf: "intelligit.sidebarRepositoryIndicator",
    },
    {
        kind: "command",
        id: "intelligit.completeTargetedHistory",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.discardTargetedHistory",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    { kind: "command", id: "intelligit.checkout", mutating: true, coveredBy: "branch-checkout" },
    {
        kind: "command",
        id: "intelligit.newBranchFrom",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.checkoutAndRebase",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.checkoutAndUpdate",
        mutating: true,
        coveredBySpec: "tests/e2e/branchCheckoutAndUpdate.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.pullIntoCurrentWithRebase",
        mutating: true,
        coveredBySpec: "tests/e2e/branchPullIntoCurrent.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.pullIntoCurrentWithMerge",
        mutating: true,
        coveredBySpec: "tests/e2e/branchPullIntoCurrent.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.rebaseCurrentOnto",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.mergeIntoCurrent",
        mutating: true,
        coveredBySpec: "tests/e2e/branchRepositoryScope.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.updateBranch",
        mutating: true,
        // Current branch only; noncurrent Update remains covered by unit tests.
        coveredBySpec: "tests/e2e/currentBranchUpdate.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.pushBranch",
        mutating: true,
        // Branch menu Push… and ⇧⌘K open the Push dialog, which pushes and force-pushes.
        coveredBySpec: "tests/e2e/pushDialog.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.renameBranch",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.deleteBranch",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    // Read-only comparison panel. Runtime scenario: tests/e2e/branchWorkingTreeDiff.spec.ts.
    { kind: "command", id: "intelligit.showDiffWithWorkingTree", mutating: false },
    {
        kind: "command",
        id: "intelligit.worktree.create",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.worktree.delete",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.worktree.lock",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.worktree.unlock",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.worktree.move",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.worktree.prune",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.worktree.repair",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.createWorktreeFromBranch",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.fileMerge",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextMerge.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.fileRebase",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextRebase.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.fileBranches",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextBranches.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.fileNewBranch",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextNewBranch.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.fileNewTag",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextNewTag.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.fileResetHead",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextResetHead.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.fileStashChanges",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextStashChanges.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.fileContextUnstashChanges",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextUnstashChanges.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.fileManageRemotes",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextManageRemotes.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.github.createPullRequest",
        mutating: false,
    },
    {
        kind: "command",
        id: "intelligit.github.viewPullRequests",
        mutating: false,
    },
    {
        kind: "command",
        id: "intelligit.github.syncFork",
        mutating: true,
        notCovered:
            "Native menu visibility is tested; fork mutation is covered by unit and local Git tests.",
    },
    {
        kind: "command",
        id: "intelligit.github.createGist",
        mutating: true,
        // Native dispatch and cancellation only; HTTP publication is mocked in unit tests.
        coveredBySpec: "tests/e2e/fileContextGitHub.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.github.viewInBrowser",
        mutating: false,
    },
    {
        kind: "command",
        id: "intelligit.github.shareProject",
        mutating: true,
        notCovered: "Native menu visibility is tested; GitHub publication is mocked in unit tests.",
    },
    {
        kind: "command",
        id: "intelligit.github.cloneRepository",
        mutating: true,
        notCovered:
            "Native menu visibility is tested; GitHub clone routing is covered by unit tests.",
    },
    {
        kind: "command",
        id: "intelligit.github.manageAccounts",
        mutating: false,
    },
    {
        kind: "command",
        id: "intelligit.fileAddToVcs",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextAddToVcs.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.fileAddToGitignore",
        mutating: true,
        coveredBySpec: "tests/e2e/ignoreFiles.spec.ts",
    },
    // Ignored Files row actions only open an editor or reveal a path.
    { kind: "command", id: "intelligit.ignoredFileOpen", mutating: false },
    { kind: "command", id: "intelligit.ignoredFileReveal", mutating: false },
    {
        kind: "command",
        id: "intelligit.fileCommit",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextCommit.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.fileRollback",
        mutating: true,
        coveredBy: "discard-changes",
    },
    {
        kind: "command",
        id: "intelligit.fileFetch",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextFetch.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.filePull",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextPull.spec.ts",
    },
    {
        kind: "command",
        id: "intelligit.filePush",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextPush.spec.ts",
    },
    { kind: "command", id: "intelligit.fileJumpToSource", mutating: false },
    {
        kind: "command",
        id: "intelligit.fileDelete",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.fileShelve",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    { kind: "command", id: "intelligit.diff.showInIntelliGit", mutating: false },
    { kind: "command", id: "intelligit.diff.showInVsCode", mutating: false },
    { kind: "command", id: "intelligit.compareWithRevision", mutating: false },
    { kind: "command", id: "intelligit.compareWithBranch", mutating: false },
    { kind: "command", id: "intelligit.showCurrentRevision", mutating: false },
    { kind: "command", id: "intelligit.showFileDiff", mutating: false },
    { kind: "command", id: "intelligit.commitFileCompareWithLocal", mutating: false },
    {
        kind: "command",
        id: "intelligit.commitFileCherryPickChange",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.commitFileRevertChange",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    { kind: "command", id: "intelligit.fileRefresh", mutating: false },
    { kind: "command", id: "intelligit.openMergeConflict", mutating: false },
    { kind: "command", id: "intelligit.openMergeConflictInVsCode", mutating: false },
    {
        kind: "command",
        id: "intelligit.conflictAcceptYours",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.conflictAcceptTheirs",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    { kind: "command", id: "intelligit.mergeConflictsRefresh", mutating: false },
    { kind: "command", id: "intelligit.openConflictSession", mutating: false },
    { kind: "command", id: "intelligit.toggleUndocked", mutating: false },
    {
        kind: "command",
        id: "intelligit.cloneRepository",
        mutating: true,
        coveredBySpec: "tests/e2e/fileContextClone.spec.ts",
    },
    { kind: "command", id: "intelligit.openFolder", mutating: false },
    {
        kind: "command",
        id: "intelligit.initializeRepository",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.publishBranch",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.commitChecks.signIn",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.commitChecks.signOut",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    // Non-mutating like intelligit.refresh: it drops cached snapshots and rate-limit
    // buckets and re-renders, leaving no repository or credential state behind.
    { kind: "command", id: "intelligit.commitChecks.refreshBadges", mutating: false },
    // The HEAD status bar item's commands: one opens the Checks tab, one polls HEAD again.
    { kind: "command", id: "intelligit.ci.showHeadChecks", mutating: false },
    { kind: "command", id: "intelligit.ci.refreshHeadChecks", mutating: false },
    { kind: "command", id: "intelligit.showReviewPrompt", mutating: false },
    { kind: "command", id: "intelligit.showReviewPromptCard", mutating: false },
    {
        kind: "command",
        id: "intelligit.resetReviewPrompt",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.shelveChanges",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.shelveSilently",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.saveToShelf",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.fileSaveToShelf",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    { kind: "command", id: "intelligit.unshelve", mutating: true, notCovered: COMMAND_NOT_COVERED },
    {
        kind: "command",
        id: "intelligit.importPatch",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.applyPatchToChangelist",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.cleanUpShelf",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
    {
        kind: "command",
        id: "intelligit.purgeShelfRecovery",
        mutating: true,
        notCovered: COMMAND_NOT_COVERED,
    },
] satisfies readonly CoverageEntry[];

const WEBVIEW_ENTRIES = [
    { kind: "webview", id: "ready", mutating: false },
    { kind: "webview", id: "requestSyntaxTheme", mutating: false },
    // History reads repository data and opens inspection UI; historyAction also copies hashes.
    // Message contracts: tests/integration/webviews/file-history.integration.test.tsx.
    // Runtime scenario: tests/e2e/fileHistory.spec.ts; this inventory records no pass verdict.
    { kind: "webview", id: "historyReady", mutating: false },
    { kind: "webview", id: "historyRefresh", mutating: false },
    { kind: "webview", id: "historyMore", mutating: false },
    // Stops a slow selection or folder history read; it never changes the repository.
    { kind: "webview", id: "historyCancel", mutating: false },
    { kind: "webview", id: "historySelect", mutating: false },
    { kind: "webview", id: "historyAction", mutating: false },
    // Read-only comparison panel. Runtime scenario: tests/e2e/branchWorkingTreeDiff.spec.ts.
    { kind: "webview", id: "worktreeDiffReady", mutating: false },
    { kind: "webview", id: "worktreeDiffRefresh", mutating: false },
    { kind: "webview", id: "worktreeDiffStats", mutating: false },
    { kind: "webview", id: "worktreeDiffOpen", mutating: false },
    // Push dialog reads and closing; its `push` request is the mutating `push` action below.
    { kind: "webview", id: "reload", mutating: false },
    { kind: "webview", id: "cancel", mutating: false },
    { kind: "webview", id: "setTarget", mutating: false },
    {
        kind: "webview",
        id: "startInteractiveRebase",
        mutating: true,
        coveredBy: "interactive-rebase",
    },
    { kind: "webview", id: "cancelRebaseDialog", mutating: false },
    // Hands off to intelligit.openRepository, which only reads `git remote` and opens a browser.
    { kind: "webview", id: "openRepository", mutating: false },
    { kind: "webview", id: "refresh", mutating: false },
    { kind: "webview", id: "setExpandedRepositories", mutating: false },
    { kind: "webview", id: "abortMerge", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "continueRebase", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "abortRebase", mutating: true, coveredBy: "abort-active-operation" },
    // Ignored Files group: a read-only listing while expanded, its cancel, and opening a row.
    // Runtime scenario: tests/e2e/ignoreFiles.spec.ts.
    { kind: "webview", id: "loadIgnoredFiles", mutating: false },
    { kind: "webview", id: "cancelIgnoredFiles", mutating: false },
    { kind: "webview", id: "openIgnoredFile", mutating: false },
    { kind: "webview", id: "fetch", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "pull", mutating: true, coveredBy: "pull" },
    { kind: "webview", id: "push", mutating: true, coveredBy: "push" },
    // The Push dialog notice's plain `git push`; integration-tested, no e2e journey.
    { kind: "webview", id: "pushAsGit", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "sync", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "saveCommitDraft", mutating: false },
    // Visible-row line counts only; never writes. Runtime scenario: tests/e2e/changelistScale.spec.ts.
    { kind: "webview", id: "requestWorkingFileStats", mutating: false },
    {
        kind: "webview",
        id: "saveChangelistShelf",
        mutating: true,
        coveredBySpec: "tests/e2e/listAwareOperations.spec.ts",
    },
    { kind: "webview", id: "saveSelection", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "loadChangelists", mutating: false },
    { kind: "webview", id: "changelistAction", mutating: false },
    { kind: "webview", id: "changelistDraft", mutating: false },
    { kind: "webview", id: "openPartialChanges", mutating: false },
    { kind: "webview", id: "useSelection", mutating: false },
    { kind: "webview", id: "assignSelection", mutating: false },
    { kind: "webview", id: "openNative", mutating: false },
    {
        kind: "webview",
        id: "stageSelection",
        mutating: true,
        coveredBySpec: "tests/e2e/partialChanges.spec.ts",
    },
    {
        kind: "webview",
        id: "commitSelection",
        mutating: true,
        coveredBySpec: "tests/e2e/partialChanges.spec.ts",
    },
    {
        kind: "webview",
        id: "commitChangelist",
        mutating: true,
        coveredBySpec: "tests/e2e/partialChanges.spec.ts",
    },
    { kind: "webview", id: "stageFiles", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "unstageFiles", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    {
        kind: "webview",
        id: "trackUnversionedFiles",
        mutating: true,
        notCovered: WEBVIEW_NOT_COVERED,
    },
    { kind: "webview", id: "commitSelected", mutating: true, coveredBy: "commit" },
    { kind: "webview", id: "generateCommitMessage", mutating: false },
    { kind: "webview", id: "cancelCommitMessageGeneration", mutating: false },
    { kind: "webview", id: "commit", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "commitAndPush", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "publishBranch", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "getLastCommitMessage", mutating: false },
    { kind: "webview", id: "getAmendBranchCommits", mutating: false },
    { kind: "webview", id: "rollback", mutating: true, coveredBy: "discard-changes" },
    { kind: "webview", id: "showDiff", mutating: false },
    { kind: "webview", id: "stashSave", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "stashPop", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "stashApply", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "cherryPickStashFile", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "stashDelete", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "stashUnstash", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "stashClear", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "stashSelect", mutating: false },
    { kind: "webview", id: "showStashDiff", mutating: false },
    { kind: "webview", id: "openFile", mutating: false },
    { kind: "webview", id: "shelveSave", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "shelfSelect", mutating: false },
    { kind: "webview", id: "unshelve", mutating: true, coveredBy: "shelf-apply" },
    { kind: "webview", id: "shelfDelete", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "shelfRename", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "shelfDiff", mutating: false },
    { kind: "webview", id: "shelfCompareWithLocal", mutating: false },
    { kind: "webview", id: "shelfExportPatch", mutating: false },
    { kind: "webview", id: "shelfCopyPatchToClipboard", mutating: false },
    { kind: "webview", id: "shelfImportPatch", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "shelfRestoreGhost", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "shelfCleanUp", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    {
        kind: "webview",
        id: "shelfResolveStructural",
        mutating: true,
        notCovered: WEBVIEW_NOT_COVERED,
    },
    { kind: "webview", id: "shelfOpenConflictEditor", mutating: false },
    { kind: "webview", id: "shelfPurgeRecovery", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "deleteFile", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "selectCommit", mutating: false },
    { kind: "webview", id: "filterText", mutating: false },
    { kind: "webview", id: "loadMore", mutating: false },
    { kind: "webview", id: "filterBranch", mutating: false },
    // Read-only history view. Runtime scenario: tests/e2e/branchCompareWithCurrent.spec.ts.
    { kind: "webview", id: "compareWithCurrent", mutating: false },
    { kind: "webview", id: "swapCompare", mutating: false },
    { kind: "webview", id: "closeCompare", mutating: false },
    // The comparison's Log/Files switch, its read-only file list, line counts and per-file diff.
    // Runtime scenario: tests/e2e/branchCompareFiles.spec.ts.
    { kind: "webview", id: "showCompareView", mutating: false },
    { kind: "webview", id: "requestCompareFiles", mutating: false },
    { kind: "webview", id: "requestCompareFileStats", mutating: false },
    { kind: "webview", id: "openCompareFile", mutating: false },
    // Read-only branch tree section. Runtime scenario: tests/e2e/branchTags.spec.ts.
    { kind: "webview", id: "requestTags", mutating: false },
    {
        kind: "webview",
        id: "tagAction",
        mutating: true,
        // Checkout, push, delete and delete on the server from the Tags section's menu.
        coveredBySpec: "tests/e2e/branchTags.spec.ts",
    },
    // Read-only history view. Runtime scenario: tests/e2e/gitLogFilters.spec.ts.
    { kind: "webview", id: "setLogFilters", mutating: false },
    { kind: "webview", id: "requestLogAuthors", mutating: false },
    { kind: "webview", id: "pickLogPaths", mutating: false },
    { kind: "webview", id: "branchAction", mutating: true, coveredBy: "branch-checkout" },
    { kind: "webview", id: "deleteBranches", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "worktreeAction", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "commitAction", mutating: true, coveredBy: "interactive-rebase" },
    { kind: "webview", id: "openCommitFileDiff", mutating: false },
    // Read-only history views. Runtime scenario: tests/e2e/compareVersions.spec.ts.
    { kind: "webview", id: "compareVersions", mutating: false },
    { kind: "webview", id: "selectCommitParent", mutating: false },
    { kind: "webview", id: "requestCommitFileStats", mutating: false },
    { kind: "webview", id: "requestVisibleCommitChecks", mutating: false },
    { kind: "webview", id: "openCommitCheckUrl", mutating: false },
    { kind: "webview", id: "requestCommitCiDetail", mutating: false },
    { kind: "webview", id: "cancelCommitCiDetail", mutating: false },
    { kind: "webview", id: "openCommitChecksSettings", mutating: false },
    { kind: "webview", id: "openCommitInChecks", mutating: false },
    { kind: "webview", id: "findCiBreakInChecks", mutating: false },
    { kind: "webview", id: "previewCiLog", mutating: false },
    { kind: "webview", id: "openCiLog", mutating: false },
    { kind: "webview", id: "requestCiHistory", mutating: false },
    { kind: "webview", id: "requestChangedSinceGreen", mutating: false },
    { kind: "webview", id: "startCiBisect", mutating: false },
    { kind: "webview", id: "cancelCiBisect", mutating: false },
    { kind: "webview", id: "openCiRangeDiff", mutating: false },
    { kind: "webview", id: "openCiAnnotation", mutating: false },
    {
        kind: "webview",
        id: "runCiAction",
        mutating: true,
        coveredBySpec: "tests/e2e/ciActions.spec.ts",
    },
    {
        kind: "webview",
        id: "signInForCommitChecks",
        mutating: true,
        notCovered: WEBVIEW_NOT_COVERED,
    },
    { kind: "webview", id: "reviewPromptResult", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "selectRepository", mutating: false },
    { kind: "webview", id: "dock", mutating: false },
    { kind: "webview", id: "columnWidths", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "openMerge", mutating: false },
    { kind: "webview", id: "acceptYours", mutating: true, coveredBy: "merge-conflict-resolve" },
    { kind: "webview", id: "acceptTheirs", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "close", mutating: false },
    { kind: "webview", id: "editText", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "setIgnoreMode", mutating: false },
    {
        kind: "webview",
        id: "applyResolution",
        mutating: true,
        coveredBySpec: "tests/e2e/mergeWorkbench.spec.ts",
    },
    { kind: "webview", id: "openNativeMerge", mutating: false },
    { kind: "webview", id: "loadMergeDraft", mutating: false },
    {
        kind: "webview",
        id: "saveMergeDraft",
        mutating: true,
        coveredBySpec: "tests/e2e/mergeWorkbench.spec.ts",
    },
    { kind: "webview", id: "discardMergeDraft", mutating: true, notCovered: WEBVIEW_NOT_COVERED },
    { kind: "webview", id: "openConflictSession", mutating: false },
    { kind: "webview", id: "compareMergeVersion", mutating: false },
    { kind: "webview", id: "loadMergeFiles", mutating: false },
    { kind: "webview", id: "openMergeFile", mutating: false },
    { kind: "webview", id: "reviewMergeFile", mutating: false },
] satisfies readonly CoverageEntry[];

/**
 * The checked-in coverage decisions for every contributed command and outbound webview action.
 *
 * The manifest is intentionally static: deriving entries from package.json or protocol source
 * would make an added surface add itself to the allowlist. The test independently enumerates
 * those real registries and compares them in both directions.
 */
export const COVERAGE_MANIFEST: readonly CoverageEntry[] = [...COMMAND_ENTRIES, ...WEBVIEW_ENTRIES];
