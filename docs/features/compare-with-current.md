# Compare with Current

**Compare with 'main'** in a branch's context menu (local branches, remote
branches and the tracked-branch submenu) switches the Git log to the commits
that branch has and the current branch lacks. The filter bar shows which side
is listed and how many commits it has:

- **Swap Branches** lists the current branch's own commits instead.
- **Close Comparison** returns to the branch filter the graph had before.
  Picking a branch in the branch tree also ends the comparison.
- Commit search, commit details, the commit menu and CI checks work as usual on
  the listed commits. Cherry-pick is offered only on the compared branch's own
  commits.
- Parents where the listed side's history stops are drawn as short stubs, not
  as lanes that run to the bottom of the list.

The comparison follows both tips: after a commit, fetch or checkout it compares
the new tips. If the compared branch is deleted, the comparison closes and says
so.

## Log and Files

The banner has two tabs, as JetBrains IDEs' branch comparison does. **Log** is
the commit list above. **Files** lists the files the listed side's commits
changed: the listed branch's tip against the merge base of both branches, what
`git diff main...feature` and a pull request's changed files show. So for
`Compare with 'main'` on `feature`, Files holds the changes `feature` made since
it left `main`, not the changes `main` made meanwhile, and the Log and Files tabs
always describe the same commits:

- **Swap Branches** flips both tabs: Files then lists the current branch's own
  changes since the same merge base.
- A branch that is **behind** (its tip is already in the current branch) lists
  no commits and no files; swapped, it lists everything the current branch added
  since that tip.
- Branches with **no common history** have no merge base, so Files says so and
  lists nothing, as `git diff A...B` refuses to.
- Renames are detected (`-M`). When too many files changed for Git to pair
  renames, Files says so and lists them as added and deleted.
- The list shows as a folder tree or, with Group by Directory off, as a flat list
  with each file's folder, like the commit details' changed files. Enter, a
  double-click, Show Diff or ⌘D / Ctrl+D opens the file's diff: the merge-base
  version on the left, the listed tip's version on the right, both read by commit
  ID. A renamed file shows its old path on the left.
- The search box and the User, Date and Paths filters belong to the Log tab and
  are hidden on Files; Files ignores them. The Log keeps its rows and scroll
  position while Files is shown.

Nothing is read for Files until the tab is opened, and the Log tab pages exactly
as before. When it opens, Files reuses the tips the Log's first page resolved,
runs one `git merge-base` (shared by both directions) and one
`git diff-tree -r --name-status -M <merge-base> <tip>`; it never touches the
index or the working tree. Line counts (`git diff-tree --numstat`) are read only
for rows on screen, at most 32 files per Git run and one run at a time. The list
holds at most 10,000 files (by path) and 8 MB of Git output, and says when it is
cut short. A swap, a new pair of tips, the Log tab or closing the comparison
stops the reads in flight; the last four lists stay cached, so swapping back and
forth does not ask Git again. A refresh after a commit or fetch keeps the list on
screen until the new one is read.

The host serves only what it listed: line counts and diffs are refused for a
path that is not in the list it last sent, or for a list it has replaced since.

## How it stays fast

For `git log X ^Y`, Git walks every commit unique to either side before it
prints the first one, and `--skip` repeats that walk for every later page. So:

1. The first page is read with `git log X ^Y` while one
   `git rev-list --left-right --boundary X...Y` lists both sides in the
   background.
2. Once that listing exists, later pages, the swapped direction and refreshes
   with unchanged tips are read by object ID (`git log --no-walk=unsorted
   --stdin`), about 20 ms per 500 commits however far the branches diverged.
   The listing is used only when its start matches the first page.
3. A search, a failed listing, or a listing over 500,000 commits pages with
   `--skip` instead, without a total.

Listings are cached per pair of tips, and reads that a newer request
supersedes are stopped. Measured on Apple Git 2.39 (12 cores, no commit-graph):

| Divergence (selected / current) | First page | Later page or swap |
| ------------------------------- | ---------- | ------------------ |
| 10k / 0 (git/git)               | 141 ms     | about 20 ms        |
| 110k / 110k (synthetic)         | 791 ms     | about 20 ms        |

A commit-graph file makes the first page about 10 times faster (25 ms and
83 ms above). When a first page takes a second or more and the repository has
no commit-graph file, IntelliGit offers once per repository to run
`git commit-graph write --reachable`. It never writes one, or changes Git
configuration, without that click.
