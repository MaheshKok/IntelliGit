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
