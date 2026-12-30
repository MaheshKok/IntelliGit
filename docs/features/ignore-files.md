# Ignore Files

IntelliGit adds the JetBrains Commit tool window's ignore actions to the Changes
panel: **Add to .gitignore** for unversioned files and folders, and an optional
**Ignored Files** group.

## Add to .gitignore

Right-click an unversioned file, a selection of unversioned files, or an
unversioned folder in the Changes panel and choose **Add to .gitignore**. The
same action is in the Explorer's **IntelliGit** menu for files and folders.
Then pick where the rule goes:

- **.gitignore** at the repository root;
- the **.gitignore** already in the selection's folder, when every selected
  path is in that folder and the file exists;
- **.git/info/exclude**, for rules that stay in this clone and are never
  committed (linked worktrees share it with the main worktree).

Each picker row previews the rule it writes. The rule is anchored to the ignore
file's folder, so it matches exactly the selected path: `/notes/todo.txt` for a
file and `/build/` for a folder (which never matches a file of that name).
Glob characters (`*`, `?`, `[`) and backslashes are escaped, trailing spaces are
kept with `\ `, and the leading `/` means a name starting with `#` or `!` is
never read as a comment or a negation. Git has no escape for a line break, so a
name containing one is refused.

The rule is appended on its own line, after a newline if the file did not end
with one (CRLF files get CRLF); the file and its folder are created when
needed. A rule the file already has is not added again, and a path an existing
rule already ignores is reported instead; a rule a later `!` line overrides is
added again after it. When a rule Git reads later, such as a `!` line in a
deeper `.gitignore`, still keeps an untracked path in, IntelliGit says so. Before
writing, IntelliGit refuses a symlinked ignore file
(or `info` folder for `info/exclude`) and a `.gitignore` outside the repository,
and asks you to save or revert an ignore file that has unsaved edits first.

A tracked path stays tracked when it is ignored. As in JetBrains IDEs,
IntelliGit says so before adding a rule for a tracked file (or a folder holding
tracked files) and adds it only after **Add Anyway**. It never runs
`git rm --cached` for you.

## Ignored Files

Turn on **View Options → Ignored Files** in the Changes toolbar (off by default;
the Commit panel remembers it per repository, the undocked window once for all
its repositories) to show an **Ignored Files** group under the changes. The
group starts collapsed. Its rows only open a file (click, or **Open File**) or
reveal a file or folder in the Explorer view (**Reveal in Explorer View**); they
cannot be checked, committed, rolled back or shelved.

## How it stays fast

- The working-tree status never asks Git for ignored files. With the group off
  or collapsed, IntelliGit runs no extra Git command.
- Expanding the group runs `git status --porcelain=v2 -z --ignored=matching
  --untracked-files=normal --no-renames --ignore-submodules=all`. A folder an
  ignore rule names (such as `node_modules/` or `build/`) is one row and Git does
  not walk into it. The listing stops at 1,000 rows and 8 MiB of output and
  says when it was cut short.
- While the group is open it reads again only when the changed-file list
  changes or you click Refresh; line-count updates do not trigger it.
  Collapsing the group, a newer read, or closing the panel stops a running read.

Before this change, the **Ignored Files** view option added `--ignored` to every
status refresh, which listed each file of an ignored folder one by one. The
option is kept; saved values still apply.
