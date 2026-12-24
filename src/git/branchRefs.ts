import type { Branch } from "../types";

/**
 * The full ref Git should read for a branch row. A bare name can resolve to something else: a
 * tag named like a local branch, or a local branch named like a remote one, such as `origin/main`.
 * Commands that need a branch name rather than a revision, like `checkout`, keep the name.
 */
export function branchRevision(branch: Pick<Branch, "name" | "isRemote">): string {
    return `${branch.isRemote ? "refs/remotes" : "refs/heads"}/${branch.name}`;
}

/**
 * The full ref a commit-history filter names among `branches`. A remote branch whose name a local
 * branch also has is filtered by Git's own unambiguous name, `remotes/origin/main`.
 */
function findHistoryFilterRef(branches: readonly Branch[], filter: string): string | undefined {
    const branch =
        branches.find((candidate) => !candidate.isRemote && candidate.name === filter) ??
        branches.find(
            (candidate) =>
                candidate.isRemote &&
                (candidate.name === filter || `remotes/${candidate.name}` === filter),
        );
    return branch ? branchRevision(branch) : undefined;
}

/** Whether a commit-history filter still names one of `branches`. */
export function isBranchHistoryFilter(branches: readonly Branch[], filter: string): boolean {
    return findHistoryFilterRef(branches, filter) !== undefined;
}

/**
 * The revision `git log` reads for a commit-history filter: the full ref of the branch it names,
 * or the filter itself while the branch list does not have it.
 */
export function historyFilterRevision(
    branches: readonly Branch[],
    filter: string | null,
): string | undefined {
    return filter === null ? undefined : (findHistoryFilterRef(branches, filter) ?? filter);
}

/** A branch a webview selected: its name and, when the row carried it, its kind. */
export interface BranchSelection {
    name: string;
    isRemote?: boolean;
    /** The commit the selected row showed. */
    seenHash?: string;
}

/** Reads current and legacy bulk-delete event payloads; legacy names carry no kind. */
export function toBranchSelection(branch: Branch | string): BranchSelection {
    if (typeof branch === "string") return { name: branch };
    return {
        name: branch.name,
        ...(typeof branch.isRemote === "boolean" ? { isRemote: branch.isRemote } : {}),
        ...(branch.seenHash === undefined ? {} : { seenHash: branch.seenHash }),
    };
}

/**
 * Resolves selections to the host's trusted branch rows, once per branch, with the commit each
 * selected row showed. A selection with a kind matches only that kind; a name-only selection from
 * an older payload matches only when no local and remote branch share the name. Unmatched
 * selections are returned by name.
 */
export function resolveBranchSelections(
    branches: readonly Branch[],
    selections: readonly BranchSelection[],
): { selected: Branch[]; missing: string[] } {
    const selected = new Map<Branch, Branch>();
    const missing: string[] = [];
    for (const selection of selections) {
        const matches = branches.filter(
            (branch) =>
                branch.name === selection.name &&
                (selection.isRemote === undefined || branch.isRemote === selection.isRemote),
        );
        const [match] = matches;
        if (matches.length !== 1 || !match) missing.push(selection.name);
        else if (!selected.has(match)) {
            selected.set(
                match,
                selection.seenHash === undefined
                    ? match
                    : { ...match, seenHash: selection.seenHash },
            );
        }
    }
    return { selected: [...selected.values()], missing };
}
