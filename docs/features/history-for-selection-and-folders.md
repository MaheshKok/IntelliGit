# History for Selection and Folders

Next to **Show File History**, the history window has two more scopes, as in
JetBrains IDEs.

## Show History for Selection

Select lines in an editor, right-click, and choose **IntelliGit → Show History
for Selection**. Without a selection, the caret's line is used. The window
lists only the commits that changed those lines:

- The lines are followed through edits above them, which move them down or up,
  and through file renames.
- Selecting a commit shows how it changed just those lines, not the whole file.
  Selecting two commits compares the lines as each commit left them. A merge
  that changed nothing of its own shows the whole-file diff instead.
- **Open Revision**, **Show Diff** (the whole file), **Show All Affected Files**,
  **Compare with Local** and **Copy Revision** work as in file history.
- The window starts at the commit that was checked out when you opened it, so
  it has no branch picker. Open it again to include newer commits.

Git only knows the saved file and the last commit, so:

- Unsaved edits are matched back to the saved file, and the window says that
  unsaved changes are not included.
- Saved but uncommitted edits are matched back to the last commit, by comparing
  the saved file with the committed one in memory. When that moves the lines,
  the window says which lines of the last commit it follows.
- Lines that exist only locally have no history: if every selected line is new,
  IntelliGit says so instead of showing other lines. An untracked or newly added
  file has no history either, nor has a file whose lines end with a lone CR,
  which Git does not count as a line break.
- Git keeps a symbolic link, a file behind a filter such as Git LFS, and a file
  stored as UTF-16 in a form whose lines don't match the editor's, so IntelliGit
  says it can't show their line history. A file that `working-tree-encoding`
  makes Git store as UTF-8 works, and a file in another encoding is read in the
  editor's encoding, its diffs too.

## Show Folder History

Right-click a folder in the Explorer, or a workspace folder that is a repository
root, and choose **IntelliGit → Show Folder History**. From the Command Palette
the command shows the active repository. The window lists the commits that
changed anything under the folder; selecting one lists the files it changed
there, and selecting a file shows its diff. Two selected commits compare the
folder between them, and **Compare with Local** compares a commit with the
working tree. The branch picker works as in file history.

The folder belongs to the repository that contains it, so nested repositories
and multi-root workspaces each show their own history.

## How it stays fast

- Selection history runs `git log -L<start>,<end>:<file>` from a fixed commit.
  Git walks the history incrementally, so a page of 100 commits stops the walk
  there; **Load more** reruns it for a longer page, because the lines of an
  older commit depend on every newer one. Each page is capped at 64 MiB of Git
  output; a range too wide for that says so and asks for fewer lines. The patch
  of a commit is kept as text and read only when that commit is selected.
- Folder history runs `git log -- <folder>` for the list and reads the changed
  files of a commit (`git diff-tree --name-status`) only when it is selected.
  Switching files reuses that list; **Compare with Local** reads the working tree
  again each time.
- Both show progress while Git works. **Cancel** stops the Git process, a newer
  request or closing the window stops the older one, and a cancelled
  **Load more** keeps the rows already shown.
