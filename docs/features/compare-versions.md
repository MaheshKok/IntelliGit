# Compare Versions and Changes to Parents

The Changed Files pane of the Git log (bottom panel, sidebar graph with its
Changed Files view, and the IntelliGit tab) shows more than one commit's own
changes, as JetBrains IDEs do:

- **Compare Versions** in the commit menu, when exactly two commits are
  selected, lists the files that differ between them, the lower row on the left
  and the upper row on the right (`git diff-tree -M <older> <newer>`). The bar
  above the files reads "Changes between abc1234 and def5678", and Commit
  Details lists both commits. Clicking another commit returns to that commit's
  own changes.
- **Several selected commits** (⌘/Ctrl-click or Shift-click) show their changes
  together when they are one line of history: each selected commit is the first
  parent of the one above it. The list then holds the changes from the first
  parent of the oldest selected commit to the newest one, which is what the
  selected commits did between them; Commit Details lists every selected
  commit. Any other selection (commits from different branches, a gap in the
  line, or more than 500 commits) keeps showing the commit you clicked last, as
  before. The line is read from Git, not from the rows, so a Paths filter that
  skips commits does not make a selection look consecutive.
- **Changes to Parents**: a merge commit lists its changes against its first
  parent, the branch it was merged into. The "Changes to" picker above its files
  switches to another parent, for example to see what the merge brought from
  the main branch into a feature branch.

Double-click or Enter on a row opens that file's diff between the
two sides the list compares, in IntelliGit's diff viewer. A renamed file shows
its old path on the left. A merge commit's diff uses the chosen parent instead
of asking for one.

A comparison is not one commit, so Compare with Local, Cherry-pick Selected
Change and Revert Selected Change are not offered on its rows. The Checks tab
stays with the commit you clicked last, and **Find where CI broke** over the
selected commits shows its result there, as with any selection.

## How it stays fast

Nothing is read until the selection or the menu asks for it, and a newer
selection stops the Git reads of the list it replaces.

- Compare Versions: one `git show` for the clicked commit, one `git log
  --no-walk` for the two compared commits and one `git diff-tree
  --name-status -M` between them.
- Several selected commits: one `git show` and one `git log --no-walk` for the
  selected commits, which also proves they are one line, then one `git diff-tree
  --name-status -M`.
- Another parent of a merge commit: one `git show` and one `git diff-tree
  --name-status -M` against that parent. The first parent is read as any
  commit's changes are, with its line counts.

These lists stop at 2,000 files (and 4 MB of Git output) and say so. Their line
counts are read afterwards, only for rows that scroll into view, at most 128
files per `git diff-tree --numstat` and with a rename's old path, so Git pairs
it as it did for the list. A failed count shows as unavailable on its rows
only.
