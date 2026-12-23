// Decides which commit a new page of the commit list selects.

/**
 * Whether a page selects its first commit instead of keeping the selected one: after a branch
 * change, or when the selected one was chosen in another repository.
 */
export function selectsFirstCommit(
    page: { append?: boolean; repoKey?: string },
    branchChanged: boolean,
    selectionRepoKey: string | undefined,
): boolean {
    return !page.append && (branchChanged || selectionRepoKey !== page.repoKey);
}
