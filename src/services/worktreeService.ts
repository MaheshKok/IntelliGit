import * as fs from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";
import { GitExecutor } from "../git/executor";
import { branchRevision } from "../git/branchRefs";
import {
    addWorktree,
    assertWorktreePathSafe,
    listWorktrees as readWorktrees,
    lockWorktree as lockGitWorktree,
    moveWorktree as moveGitWorktree,
    pruneWorktrees as pruneGitWorktrees,
    repairWorktrees as repairGitWorktrees,
    removeWorktree as removeGitWorktree,
    unlockWorktree as unlockGitWorktree,
} from "../git/worktrees";
import type { Branch, GitWorktree } from "../types";
import { getLocalNameFromRemote } from "./gitHelpers";
import { assertValidBranchName } from "../utils/gitRefs";

/** User-confirmed worktree creation request after UI prompting. */
export interface CreateWorktreeOptions {
    path: string;
    branch?: Branch;
    newBranch?: string;
    base?: string;
    detach?: boolean;
}

/** Validated copy pair for one configured include-file entry. */
interface IncludedWorktreeFile {
    source: string;
    target: string;
}

/** Read-only worktree cache for the active repository root. */
export class WorktreeService implements vscode.Disposable {
    private readonly _onDidChangeWorktrees = new vscode.EventEmitter<GitWorktree[]>();
    readonly onDidChangeWorktrees = this._onDidChangeWorktrees.event;
    private cache: GitWorktree[] | undefined;
    /** Counts the reads, and which of them the last kept list came from. */
    private reads = 0;
    private keptRead = 0;

    private readonly createExecutor: (repoRoot: string) => GitExecutor;

    /** Bind worktree reads to the shared executor and active root lookup. */
    constructor(
        private readonly executor: GitExecutor,
        private readonly getCurrentRoot: () => string,
        createExecutor?: (repoRoot: string) => GitExecutor,
    ) {
        this.createExecutor = createExecutor ?? ((repoRoot) => this.executor.deriveFor(repoRoot));
    }

    /** Return cached worktrees, loading them from Git on first use. */
    async listWorktrees(): Promise<GitWorktree[]> {
        return this.cache ?? (await this.refresh());
    }

    /** Reload worktrees from Git and notify native views. */
    async refresh(): Promise<GitWorktree[]> {
        this.cache = undefined;
        const read = ++this.reads;
        const root = this.getCurrentRoot();
        const worktrees = await readWorktrees(this.executor, root);
        // Another repository was selected meanwhile, or a newer read was faster: its list must stay.
        if (root !== this.getCurrentRoot() || read < this.keptRead) return worktrees;
        this.keptRead = read;
        this.cache = worktrees;
        this._onDidChangeWorktrees.fire(worktrees);
        return worktrees;
    }

    /**
     * Returns fresh branch objects annotated from `worktrees`, by default the current cache.
     *
     * Callers that read the worktrees together with the branches pass them: a newer refresh
     * empties the cache when it begins. This method stays synchronous so one decorated branch
     * snapshot can be shared consistently across host state and every webview provider.
     */
    decorateBranches(branches: Branch[], worktrees: GitWorktree[] = this.cache ?? []): Branch[] {
        const worktreesByBranch = new Map(
            worktrees
                .filter((worktree) => worktree.branch !== null)
                .map((worktree) => [worktree.branch as string, worktree]),
        );

        return branches.map((branch) => {
            const worktree = branch.isRemote ? undefined : worktreesByBranch.get(branch.name);
            return {
                ...branch,
                isCheckedOutInWorktree: worktree !== undefined,
                worktreePath: worktree?.path,
                isCurrentWorktree: worktree?.isCurrent ?? false,
            };
        });
    }

    /** Create a worktree after validating path and branch inputs. */
    async createWorktree(opts: CreateWorktreeOptions): Promise<GitWorktree[]> {
        const existing = await this.listWorktrees();
        const repoRoot = this.getCurrentRoot();
        assertWorktreePathSafe(opts.path, repoRoot, existing);
        if (opts.newBranch) assertValidBranchName(opts.newBranch, "new branch name");
        const includeFiles = getIncludedWorktreeFiles(repoRoot, opts.path);

        if (opts.detach) {
            await addWorktree(this.executor, {
                path: opts.path,
                base: opts.base ?? opts.branch?.hash ?? opts.branch?.name ?? "HEAD",
                detach: true,
            });
            await copyIncludedWorktreeFiles(includeFiles);
            return this.refresh();
        }

        if (opts.branch?.isRemote) {
            assertValidBranchName(opts.branch.name, "remote branch name");
            const localName =
                opts.newBranch ?? getLocalNameFromRemote(opts.branch.name, opts.branch.remote);
            assertValidBranchName(localName, "local branch name");
            // Worktree must exist before upstream config and optional file copy run.
            // react-doctor-disable-next-line react-doctor/async-parallel
            await addWorktree(this.executor, {
                path: opts.path,
                newBranch: localName,
                base: branchRevision(opts.branch),
            });
            await this.executor.run([
                "branch",
                `--set-upstream-to=${branchRevision(opts.branch)}`,
                localName,
            ]);
            await copyIncludedWorktreeFiles(includeFiles);
            return this.refresh();
        }

        if (opts.branch) assertValidBranchName(opts.branch.name);
        await addWorktree(this.executor, {
            path: opts.path,
            branch: opts.branch?.name,
            newBranch: opts.newBranch,
            // A new branch starts from the selected one, which a same-named tag must not replace.
            base:
                opts.base ??
                (opts.newBranch && opts.branch ? branchRevision(opts.branch) : undefined),
        });
        await copyIncludedWorktreeFiles(includeFiles);
        return this.refresh();
    }

    /** Remove a non-current, non-main worktree after confirmation. */
    async removeWorktree(worktreePath: string): Promise<GitWorktree[] | undefined> {
        const worktrees = await this.listWorktrees();
        const target = path.resolve(worktreePath);
        const worktree = worktrees.find((candidate) => path.resolve(candidate.path) === target);
        if (!worktree) throw new Error(vscode.l10n.t("Worktree not found."));
        if (worktree.isMain) throw new Error(vscode.l10n.t("Cannot remove the main worktree."));
        if (worktree.isCurrent)
            throw new Error(vscode.l10n.t("Cannot remove the current worktree."));

        const dirtyOutput = await this.createExecutor(worktree.path).run(["status", "--porcelain"]);
        const force = dirtyOutput.trim().length > 0;
        // Removing a worktree deletes a checkout, so both paths confirm. The dirty one keeps its
        // stronger wording because it also discards uncommitted work.
        const confirm = vscode.l10n.t("Delete Worktree");
        const picked = await vscode.window.showWarningMessage(
            force
                ? vscode.l10n.t("Worktree has uncommitted changes. Delete it anyway?")
                : vscode.l10n.t("Delete {path}?", { path: worktree.path }),
            { modal: true },
            confirm,
        );
        if (picked !== confirm) return undefined;

        await removeGitWorktree(this.executor, worktree.path, force);
        return this.refresh();
    }

    /** Lock a worktree and refresh cached worktree state. */
    async lockWorktree(worktreePath: string, reason?: string): Promise<GitWorktree[]> {
        await lockGitWorktree(this.executor, worktreePath, reason);
        return this.refresh();
    }

    /** Unlock a worktree and refresh cached worktree state. */
    async unlockWorktree(worktreePath: string): Promise<GitWorktree[]> {
        await unlockGitWorktree(this.executor, worktreePath);
        return this.refresh();
    }

    /** Move a worktree after validating the destination path against known worktrees. */
    async moveWorktree(worktreePath: string, newPath: string): Promise<GitWorktree[]> {
        const existing = await this.listWorktrees();
        assertWorktreePathSafe(newPath, this.getCurrentRoot(), existing);
        await moveGitWorktree(this.executor, worktreePath, newPath);
        return this.refresh();
    }

    /** Prune stale worktree records and refresh cached worktree state. */
    async pruneWorktrees(): Promise<GitWorktree[]> {
        await pruneGitWorktrees(this.executor);
        return this.refresh();
    }

    /** Repair worktree records and refresh cached worktree state. */
    async repairWorktrees(): Promise<GitWorktree[]> {
        await repairGitWorktrees(this.executor);
        return this.refresh();
    }

    /** Release the change emitter owned by this cache. */
    dispose(): void {
        this._onDidChangeWorktrees.dispose();
    }
}

/** Resolves configured include-file entries into source/target pairs before copying local-only files. */
function getIncludedWorktreeFiles(repoRoot: string, worktreeRoot: string): IncludedWorktreeFile[] {
    const entries = vscode.workspace
        .getConfiguration("intelligit")
        .get<string[]>("worktree.includeFiles", []);
    return entries.map((entry) => resolveIncludedWorktreeFile(entry, repoRoot, worktreeRoot));
}

/** Rejects include-file entries that could escape either the source repo or target worktree. */
function resolveIncludedWorktreeFile(
    entry: string,
    repoRoot: string,
    worktreeRoot: string,
): IncludedWorktreeFile {
    if (!entry || path.isAbsolute(entry) || entry.includes("\0")) {
        throw new Error(`Invalid worktree include file path: ${entry}`);
    }
    const relativePath = path.normalize(entry);
    if (relativePath === "." || relativePath.split(path.sep).some((segment) => segment === "..")) {
        throw new Error(`Invalid worktree include file path: ${entry}`);
    }

    const sourceRoot = path.resolve(repoRoot);
    const targetRoot = path.resolve(worktreeRoot);
    const source = path.resolve(sourceRoot, relativePath);
    const target = path.resolve(targetRoot, relativePath);
    if (!isSameOrChildPath(source, sourceRoot) || !isSameOrChildPath(target, targetRoot)) {
        throw new Error(`Invalid worktree include file path: ${entry}`);
    }
    return { source, target };
}

/** Copies optional local files into the new worktree while treating missing entries as opt-in gaps. */
async function copyIncludedWorktreeFiles(files: IncludedWorktreeFile[]): Promise<void> {
    for (const file of files) {
        try {
            // Include-file copy is ordered so the first non-missing failure stops the operation.
            // react-doctor-disable-next-line react-doctor/async-await-in-loop
            await fs.mkdir(path.dirname(file.target), { recursive: true });
            await fs.cp(file.source, file.target, { recursive: true, force: true });
        } catch (err) {
            if (isMissingPathError(err)) continue;
            throw err;
        }
    }
}

/** Keeps path containment checks exact for both the root itself and descendants. */
function isSameOrChildPath(candidate: string, root: string): boolean {
    const relative = path.relative(root, candidate);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Identifies optional include-file misses without swallowing unrelated filesystem failures. */
function isMissingPathError(err: unknown): boolean {
    return (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code?: unknown }).code === "ENOENT"
    );
}
