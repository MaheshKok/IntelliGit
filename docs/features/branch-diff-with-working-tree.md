# Show Diff with Working Tree

**Show Diff with Working Tree** in a branch's menu opens an editor tab listing every file
that differs between that branch and your working tree. It is in the menu of local branches,
remote branches and the Tracked Branch submenu, in the same group as JetBrains IDEs put it.

## What is listed

- Files added, deleted, modified, renamed or retyped between the branch and the working tree,
  the same list `git diff -M <branch>` prints. Staged and unstaged changes both count.
- Untracked files are not listed, as in `git diff`. The tab says so.
- When too many files changed for Git to detect renames, the tab says so and renamed files
  show as added and deleted.

## Using the list

- **Swap Sides** turns the direction around: adds become deletes, renames point the other way
  and line counts swap. It only relabels the list; Git is not asked again.
- Double-click, **Enter** or **⌘D** (**Ctrl+D**) opens one file's diff. The working-tree side is
  the real file and can be edited. A renamed file is compared with its old path on the branch.
- **Group by Directory** switches between a tree and a flat list.
- Line counts appear after the list. A short list is counted at once. In a long list,
  rows on screen whose file is unchanged in the working tree are counted first; files
  edited in the working tree get theirs from one count of the whole list.

## How it stays current

The tab re-reads the repository only while it is visible, 200 ms after the last change:

- Saving a file re-reads the working tree only; the branch ↔ index half is reused.
- Staging, committing or switching branches re-reads the branch ↔ index half too.
- The branch moving re-reads everything. If the branch is deleted, the tab says so and keeps
  the last list.

Reopening a branch's tab shows its last list at once and then checks it.

## Why it never writes the index

Plain `git diff <branch>` refreshes Git's index and rewrites it under `index.lock`, even with
`GIT_OPTIONAL_LOCKS=0`. A background read doing that could make your own commit fail. The tab
instead combines branch ↔ index (which never touches the working tree) with the files status
reports as changed in the working tree. When every such file is a plain edit of a file the
branch ↔ index side does not add, delete or rename, status alone gives the answer. Anything
else -- a file deleted or added in the working tree, an edit to a file the branch side adds,
deletes or renames, a submodule, or a staged edit the working tree put back to the branch's
content -- re-reads the working-tree comparison once without refreshing the index. The result is the same
list `git diff -M <branch>` prints.

## Not included

Opening every file's diff at once is not offered: VS Code's multi-file diff editor loads and
diffs every file up front, which does not scale to large lists.
