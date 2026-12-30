import * as vscode from "vscode";
import { GitExecutor } from "../git/executor";
import { GitOps } from "../git/operations";
import { WorkingFileStatsLoader } from "./workingFileStatsLoader";
import { IgnoredFilesLoader } from "./ignoredFilesLoader";
import type { DiscoveredRepository } from "../services/repositoryDiscovery";
import type { ShelfService } from "../services/shelfService";
import type { ShelfEntry } from "../webviews/protocol/commitPanelMessages";
import type { StashEntry, ThemeFolderIconMap, WorkingFile } from "../types";

/**
 * Holds mutable commit-panel state for one discovered repository.
 *
 * The provider still owns behavior in this phase; this object only keeps the state and Git facade
 * that must not bleed between repositories while the webview UI is still single-repository.
 */
export class CommitPanelRepositoryRuntime {
    repository: DiscoveredRepository;
    readonly repoRootUri: vscode.Uri;
    readonly gitOps: GitOps;
    readonly fileStats = new WorkingFileStatsLoader();
    /** Reads ignored paths only while this repository's Ignored Files group is expanded. */
    readonly ignoredFiles = new IgnoredFilesLoader();
    files: WorkingFile[] = [];
    /** The changelist store's epoch from before `files` were read. */
    filesEpoch = 0;
    stashes: StashEntry[] = [];
    selectedStashIndex: number | null = null;
    stashFiles: WorkingFile[] = [];
    /** Per-repository host service; it never shares a shelf store with another Git root. */
    readonly shelfService?: ShelfService;
    shelves: ShelfEntry[] = [];
    catalogGeneration = 0;
    selectedShelfId: string | null = null;
    readonly shelfRemoveOnUnshelve: boolean;
    folderIconsByName: ThemeFolderIconMap = {};
    currentBranch: string | null = null;
    currentBranchHasUpstreamCache = false;
    hasRemotesCache = false;
    currentBranchAheadCache = 0;
    currentBranchBehindCache = 0;
    currentBranchNameCache: string | null = null;
    currentBranchUpstreamCache: string | null = null;
    filterText = "";
    offset = 0;
    loadingMore = false;
    requestSeq = 0;
    dataRefreshSeq = 0;
    countRefreshSeq = 0;
    hasScannedFileCount = false;
    /**
     * Holds a persisted or freshly scanned changed-file count until `files` becomes authoritative.
     *
     * `null` means no count has been restored or scanned yet. A non-null value is safe to display
     * while a status request is pending; successful scans replace it with the unique file count.
     */
    lastKnownChangedFileCount: number | null = null;

    /**
     * Creates a runtime for one repository root.
     *
     * `gitOps` is injectable only so the existing single-repository activation path can keep using
     * its already-constructed facade; newly discovered roots get an executor bound to their root.
     */
    constructor(
        repository: DiscoveredRepository,
        gitOps?: GitOps,
        shelfService?: ShelfService,
        shelfRemoveOnUnshelve = true,
    ) {
        this.repository = repository;
        this.repoRootUri = vscode.Uri.file(repository.root);
        this.gitOps = gitOps ?? new GitOps(new GitExecutor(repository.root));
        this.shelfService = shelfService;
        this.shelfRemoveOnUnshelve = shelfRemoveOnUnshelve;
    }
}
