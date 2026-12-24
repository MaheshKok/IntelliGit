import type { Branch } from "../types";

/**
 * The revision Git should read for a branch row. A remote branch is passed as its full
 * `refs/remotes/` ref: its bare name would resolve to a local branch spelled the same way,
 * such as a local `origin/main`.
 */
export function branchRevision(branch: Pick<Branch, "name" | "isRemote">): string {
    return branch.isRemote ? `refs/remotes/${branch.name}` : branch.name;
}

/**
 * Whether a commit-history filter still names one of `branches`. A remote branch whose name a
 * local branch also has is filtered by Git's own unambiguous name, `remotes/origin/main`.
 */
export function isBranchHistoryFilter(branches: readonly Branch[], filter: string): boolean {
    return branches.some(
        (branch) =>
            branch.name === filter || (branch.isRemote && `remotes/${branch.name}` === filter),
    );
}

/** A branch a webview selected: its name and, when the row carried it, its kind. */
export interface BranchSelection {
    name: string;
    isRemote?: boolean;
}

/** Reads current and legacy bulk-delete event payloads; legacy names carry no kind. */
export function toBranchSelection(branch: Branch | string): BranchSelection {
    if (typeof branch === "string") return { name: branch };
    return typeof branch.isRemote === "boolean"
        ? { name: branch.name, isRemote: branch.isRemote }
        : { name: branch.name };
}

/**
 * Resolves selections to the host's trusted branch rows, once per branch. A selection with a
 * kind matches only that kind; a name-only selection from an older payload matches only when
 * no local and remote branch share the name. Unmatched selections are returned by name.
 */
export function resolveBranchSelections(
    branches: readonly Branch[],
    selections: readonly BranchSelection[],
): { selected: Branch[]; missing: string[] } {
    const selected = new Set<Branch>();
    const missing: string[] = [];
    for (const selection of selections) {
        const matches = branches.filter(
            (branch) =>
                branch.name === selection.name &&
                (selection.isRemote === undefined || branch.isRemote === selection.isRemote),
        );
        if (matches.length === 1) selected.add(matches[0]);
        else missing.push(selection.name);
    }
    return { selected: [...selected], missing };
}
