# Changelog

All notable changes to IntelliGit will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.51.7] - 2027-01-01

### Fixed

- The **Files** tab of **Compare with Current** now shows the new file icons when you change the file icon theme. Before, it kept the old theme's icons until the compared branches moved or you switched repository.

## [0.51.6] - 2027-01-01

### Fixed

- When **Delete Branch** or **Delete Branches** removes a branch but the views then fail to refresh, IntelliGit now says that the delete worked and only the refresh failed. The **Deleted** message still offers **Restore**, and Delete Branches still tells you how many branches it deleted. Before, it said "Delete failed" although the branch was gone, and Restore was not offered.

## [0.51.5] - 2027-01-01

### Fixed

- After you delete a local branch, the **Deleted** message no longer offers **Restore** when IntelliGit could not read the branch's last commit. It now says that Restore is not available. Before, the button was offered anyway and only said that it could not restore the branch once you clicked it.

## [0.51.4] - 2026-12-31

### Fixed

- A remote with a slash in its name, such as `team/sub`, now works like any other remote. Its branches are listed under its own name, **Checkout** of `team/sub/topic` makes the local branch `topic`, and **Push**, **Commit and Push**, **Push All up to Here** and deleting one of its branches on the server now go to that remote. Before, Checkout made `sub/topic`, and the others failed or went to a remote named `team`.

## [0.51.3] - 2026-12-31

### Fixed

- On Windows, **Add to .gitignore** now writes the file name exactly as it is saved on disk, even when the editor shows it in different letter case (for example `É.LOG` for `é.log`). The new rule now really hides the file, so it no longer stays in Changes after the command says it worked.

## [0.51.2] - 2026-12-31

### Fixed

- When **Drop Commit** cannot start, for example because of unsaved changes, the message now shows only what Git said. It suggests `git rebase --abort` only when the drop itself stopped halfway, so following the advice no longer cancels a rebase of your own.

## [0.51.1] - 2026-12-31

### Fixed

- **Commit and Push** now always opens the Push dialog for the branch you committed on, even if another branch gets checked out while the views refresh.
- While a push runs, clicking or arrowing to another commit in the Push dialog no longer clears its file list, so a failed push no longer leaves the files stuck on "Loading…".

## [0.51.0] - 2026-12-31

### Added

- **Push**, **Push…** (⇧⌘K on a branch row), **Force Push…** and **Commit and Push** open a **Push dialog** that lists the outgoing commits and the files of the selected one, with an editable remote and remote branch, **Push tags** (current branch or all) and a **Force push** option that always uses `--force-with-lease` bound to the server commit read right before the push. Before its own push the dialog reads the server branch at every push URL; if it moved since the commits were listed, nothing is pushed and the list is refreshed, and success is reported only when the listed commit landed. The new setting `intelligit.commitAndPush.showPushDialog` turns the dialog off for Commit and Push.

### Changed

- Push no longer runs straight away from the toolbar, the file menu or the branch menu; it opens the Push dialog. Sync still pushes directly.
- Push settings that make `git push` send more or other refs than the one branch (several or `+` push refspecs, `push.default=matching`, a mirror remote) show a notice of what `git push` would update. Where it would not force, **Push as Git would** runs a plain `git push` after checking that nothing changed; otherwise push those refs from a terminal.

## [0.50.0] - 2026-12-31

### Added

- The branch tree has a **Tags** section: local tags newest first, grouped by prefix and filtered by the branch search, read only while the section is open and shown 200 at a time. Clicking a tag shows its history; its menu checks it out, creates a branch from it, shows its diff with the working tree, merges it, pushes it, and deletes it locally or on the server. After a local delete, **Restore** brings back exactly the deleted tag.

## [0.49.0] - 2026-12-30

### Added

- **Add to .gitignore** on unversioned files and folders in the Changes panel and in the Explorer's IntelliGit menu asks for the root `.gitignore`, the folder's `.gitignore` or `.git/info/exclude`, writes an anchored, escaped rule only once, and explains instead of untracking when a file is already tracked.

### Changed

- The **Ignored Files** view option shows a collapsed Ignored Files group that reads ignored paths only when opened, with ignored folders as single rows (up to 1,000). Ordinary refreshes no longer list every file inside ignored folders.

## [0.48.1] - 2026-12-30

### Fixed

- **Cancel** in selection and folder history now stops the search at once, even while IntelliGit is still looking up the branch and tag names of the commits it found.
- The history of selected lines now shows a change that only adds or removes the line break at the end of the file, instead of showing the two sides as identical.
- A folder comparison that changed thousands of files now opens and scrolls quickly, and the arrow, Home and End keys still move through the whole list.

## [0.48.0] - 2026-12-29

### Added

- Right-click selected lines and choose **IntelliGit → Show History for Selection** to see only the commits that changed them, following the lines through edits above them and through renames, with each commit's change to just those lines. Right-click a folder or the repository root in the Explorer and choose **Show Folder History** to list the commits that touched it, with their changed files. Long histories load page by page and **Cancel** stops the search.

## [0.47.1] - 2026-12-29

### Fixed

- While an Undo Commit, Cherry-pick, Revert or Unshelve into a changelist is unfinished, commands that would move the current branch now wait and tell you how to finish it, so it can still be continued or aborted. This covers Checkout, Checkout and Update, Merge into Current and New Branch from another branch in the branch tree, and Branches > Checkout, Merge, Rebase, Reset HEAD, Pull and Commit in a file's Git menu. Other repositories are not affected.

## [0.47.0] - 2026-12-29

### Added

- Select two commits in the Git log and choose **Compare Versions** to see the files that differ between them, with each file's diff and line counts. A merge commit's details have a **Changes to** picker for each parent.

### Changed

- A merge commit lists its changes against its first parent; **Changes to** switches to another parent, and its file diffs open against that parent without asking.

### Fixed

- Selecting several commits that follow each other on one line of history now shows their changes together in Changed Files. Before, only the commit clicked last was shown (#525).
- A renamed file's diff in a commit now shows its old content on the left.
- Compare with Current's Files tab no longer loses its line counts when a submodule was renamed.

## [0.46.0] - 2026-12-29

### Added

- **Compare with Current** has **Log** and **Files** tabs. Files lists the files the compared branch changed since it diverged from the current branch, with renames, as a tree or flat list with line counts, and opens the merge-base version against the branch tip. It reads nothing until it is opened.

## [0.45.1] - 2026-12-28

### Fixed

- A branch action you click right after another one in the same repository, such as Delete Branches after Delete, now starts as soon as the earlier action has changed the repository, instead of waiting for all the views to finish reloading. On a slow machine that wait could stretch past half a minute. Reloading the views also no longer locks Git's index, so it cannot make the action you just clicked fail, and a reload that fails right after Delete no longer offers to force-delete the branch.

## [0.45.0] - 2026-12-28

### Added

- The Git log in the bottom panel and the IntelliGit tab now has **User**, **Date** and **Paths** filters beside the commit search, as in JetBrains IDEs. Show only your own commits ("me") or a recent author's, the commits of the last 24 hours, 7 days, 30 days or a range of days you pick, or the commits that changed the files and folders you choose. On Windows and Linux you first say whether you want to pick files or folders, because their file picker cannot show both at once. If your Git name and email can't be read, "me" is left out with a message and the other filters still apply. The filters work together with the search, the branch filter and Compare with Current.

### Changed

- When you search the commit list, the lines to commits the search hides now end in short stubs instead of running to the bottom of the graph.

## [0.44.22] - 2026-12-28

### Fixed

- When you check out a remote branch and IntelliGit switches to your existing local branch of the same name, it now tells you if that local branch does not track the remote branch, so you know it may hold other commits. Your local branch is still left exactly as it was.

## [0.44.21] - 2026-12-28

### Fixed

- When you click Checkout on one branch and then quickly on another, you now always end up on the branch you clicked last. Branch actions in the same repository now run one at a time, in the order you clicked them, and no click is skipped. Other repositories are not held up. While an action is waiting for your answer in a dialog, a list or an input box, your later branch clicks in that repository wait for it too. Push is not held in this line, and neither the "Deleted" notice with its Restore button nor a Merge error message holds anything up. When you do pick Restore or Delete Tracked Branch in that notice, or Checkout Only after a failed fetch, it waits its turn behind the branch actions you clicked before it. A branch action that waits for its turn now reads the repository's branches from Git when it starts, so it sees the branch you are on then, not the one you were on when you clicked. This also applies to branch actions run from the Command Palette or a menu: if the branch is gone by then, you are told that the selected branch is no longer available, and if Git cannot list the repository's worktrees, the action stops instead of guessing (Merge into Current and Update carry on without that list). A branch name a click does not mark as remote means the local branch, even when a remote branch has the same name. When you pick Checkout Only, Restore or Delete Tracked Branch later, the repository is read again when it takes its turn, so Checkout Only opens a worktree made for that branch in the meantime, and a Restore that cannot read the repository says Restore failed. Open on a worktree row opens that worktree's folder directly, so a detached worktree opens again, and an undocked tab opens the worktree of the repository it shows. Delete Branches given branch names now sees which of them another worktree has checked out. After a delete by branch name, the notice offers only Restore: Delete Tracked Branch needs the commit you saw, and a name shows none. Update on the current branch, Checkout and Rebase, and Rebase and Push after a rejected push, change nothing if another branch was checked out in the meantime, and Checkout and Rebase rebases onto the branch its menu named; Rebase and Push also waits its turn.

## [0.44.20] - 2026-12-27

### Fixed

- Checking out a remote branch that your repository is not set up to fetch, for example in a clone made with `--single-branch`, no longer leaves that branch's files staged on the branch you are still on. IntelliGit now stops before anything is staged and shows you Git's reason. Your own staged changes stay as they were, and no half-made branch is left behind. New Branch From still creates a branch from it.

## [0.44.19] - 2026-12-27

### Fixed

- When you open a project through a linked folder, such as a symlink to the real folder, diffs now show what you are typing instead of the last saved version of the file. This covers the working-tree diff, comparing with a stash or a shelf, and a file you deleted on disk but still have open. Open diffs also update while you type, not only when you save, and an editable diff now changes the same file you have open instead of a second copy of it.

## [0.44.18] - 2026-12-27

### Fixed

- When "Complete Without Commit" or "Discard Targeted Changes" has done its work, IntelliGit now says so, even if a lock file could not be removed afterwards, for example because another program holds it on Windows. Before, it said that the operation "requires review", and you looked for a problem that was not there. If the work itself fails, you still see the real reason, not the lock file. The next step tries to remove the lock file again.

## [0.44.17] - 2026-12-27

### Fixed

- The number on the IntelliGit icon in the activity bar counts the changed files in all your open repositories. The IntelliGit tab no longer replaces it with the count of the one repository the tab shows, and the number now also updates when you change a repository there that is collapsed in the Commit panel.

## [0.44.16] - 2026-12-27

### Fixed

- While an Undo Commit, Cherry-pick, Revert or Unshelve into a changelist is not finished yet, Reset Current Branch to Here, Rebase Current onto Selected, Checkout and Rebase onto Current, Update and Pull into Current now wait and tell you how to finish it. Before, they moved the branch, and the unfinished action could then only be closed, not finished. Drop Commit and Interactive Rebase from Here wait too.

## [0.44.15] - 2026-12-26

### Fixed

- With two repositories open, clicking a commit in the Git Log or the sidebar graph just after you switch repositories, while the old commits are still on screen, no longer shows "Failed to load commit: … bad object". That click is now ignored; click again once the new repository's commits appear.
- After "Filter by Branch" from the Command Palette, details that were still loading for the previously selected commit no longer come back.

## [0.44.14] - 2026-12-26

### Fixed

- When you open a folder without a repository, hide one of IntelliGit's views, and then create or find a repository there, IntelliGit now starts normally. Before, it stopped halfway: its commands answered with "Webview is disposed" until you reloaded the window.

## [0.44.13] - 2026-12-26

### Fixed

- When Git cannot list the branches while IntelliGit starts, IntelliGit now starts anyway and tells you why the list is missing. Before, the whole start failed, and it did not look for merge conflicts. The branches appear when a branch or commit changes, or when you refresh.
- The same now applies when you open a folder without a repository and create or find one there later.

## [0.44.12] - 2026-12-26

### Fixed

- When you open a project through another name, such as a symbolic link, a junction or a mapped drive, IntelliGit now switches to the repository of the file you open. Before, it stayed on the first repository.
- In such a project, the message you type in the Commit panel now also appears in VS Code's own Source Control box, and the other way round. The Commit panel now also updates when VS Code notices a change in the repository.
- On Windows, an earlier comparison of a file can no longer replace the content of a newer comparison in the same tab.
- When you compare a file both under its real name and through a link, both tabs now stay up to date. Before, the first one stopped updating.

## [0.44.11] - 2026-12-26

### Fixed

- When you close a changelist operation that nobody can finish, IntelliGit no longer says that it was not closed when it was. This could happen when a lock file could not be removed afterwards.
- The safety copies of a Discard stay out of Git's list of new files, also when VS Code ends in the middle of a close, or when you go on with a Discard that an older version began. If a `.gitignore` of your own in their folder does not hide everything there, IntelliGit now says so.
- A refresh that began before you closed the operation no longer makes IntelliGit forget to ask which changelist the changed files belong to.
- When another window closes the operation while IntelliGit asks you about it, IntelliGit no longer goes on with the normal rebase or merge step.

## [0.44.10] - 2026-12-26

### Fixed

- Merge into Current, Rebase Current Onto and Pull into … Using Rebase/Merge in a branch's menu now act only on the current branch the menu named. Before, if you had switched branches in a terminal and the list had not refreshed yet, Git merged, rebased or pulled into whatever branch was checked out at that moment. Now nothing changes and IntelliGit tells you which branch is checked out. The same actions from the Command Palette work as before.
- A remote whose fetch setting renames branches, for example `+refs/heads/team/*:refs/remotes/origin/*`, no longer makes Update, deleting a branch on the server, Delete Tracked Branch, Checkout and Update or Pull into use another branch of the same name on the server. IntelliGit follows the local branch's tracking setting or the remote's fetch setting, and when they do not name exactly one branch on the server, the action is refused and says why. Deleting such a branch on the server names the real branch in the question.
- Scrolling to the end of the commit list while it refreshes, filters, or opens, swaps or closes a comparison no longer shows the newest commits twice. This applies to the Git log, the sidebar, the Commit panel and the IntelliGit tab.
- Compare with Current no longer shows the old side's commits under the new heading while the new ones load, so they are not offered for Cherry-pick. Swap and Close work right after you switch the repository in the Git log, and a file named like a full commit ID no longer makes the comparison fail.
- After a slow comparison, the commit-graph offer appears only once and writes the file in the repository that was slow, even if you switched before answering. A comparison's background Git read stops when you go back to another comparison or close the view.

## [0.44.9] - 2026-12-26

### Fixed

- With several repositories open, the IntelliGit tab now shows new and deleted branches of its repository within a few seconds, also while you edit files of another one. Before, the tab showed the new commits after a fetch in a terminal, but kept the old branch list until you clicked something.

## [0.44.8] - 2026-12-26

### Fixed

- After you switch to another repository, the CI badges in the Git log and the sidebar no longer show or open the result of the repository you just left. This could happen when both contain the same commit, for example a fork and its original, until the new result had arrived. A refresh of the same repository still keeps its badges.

## [0.44.7] - 2026-12-26

### Fixed

- With several repositories open, commit details now always belong to the repository you are looking at. Before, if you switched while a commit was still loading, its details could show up over the other repository, sometimes with every file at +0 -0, or you got "Failed to load commit" for a commit you had already left. The Git log, the sidebar, the Commit panel and the IntelliGit tab all had this.
- When the repository you switch to cannot be read, IntelliGit now says so and empties the branch and commit lists. Before, the rows of the previous repository stayed on screen under the new name, without a word. A refresh of the same repository that fails still keeps your rows.

## [0.44.6] - 2026-12-26

### Fixed

- The branch list in the Git log and the Commit panel no longer goes back to an older state. Before, when two refreshes ran at the same time and the older one finished last, a branch you had just created or fetched disappeared again until the next refresh, and a deleted one came back.
- A branch with its own worktree keeps its worktree mark while IntelliGit refreshes. Before, the mark could disappear for a moment, or until the next refresh if Git could not be read.
- A branch you create or fetch in a terminal while IntelliGit is still starting now shows up by itself. Before, it could stay missing until the next refresh.

## [0.44.5] - 2026-12-25

### Fixed

- On Windows, the IntelliGit tab works again. It refused Push, Pull, Fetch, Sync and every branch action, with only one repository too, and said "The requested repository is no longer available". A commit message you typed there is now still in the box when the tab opens again.
- On Windows with several repositories in one window, the Commit panel keeps showing all of them. Before, it lost the others when you switched to another repository. Opening a file now also switches to its repository.
- The cause of both was the drive letter: VS Code writes it as `d:` and Git as `D:`, and IntelliGit took them for two different folders.

## [0.44.4] - 2026-12-25

### Fixed

- An Undo Commit, Cherry-pick, Revert or Unshelve into a changelist can no longer block your changelists for good. Before, when it got stuck, for example because VS Code closed in the middle or you committed in a terminal, you could not commit from the Commit panel or make a new list any more. Now "Complete Uncommitted History Action" lets you close it. It also lets you go on with a Discard that was interrupted. Closing changes no commits and no files, and what is still on the shelf stays there. Check your files again before the next commit.
- The messages about an unfinished operation now say what to do, and most of them have a Review button that takes you there.
- Edit Commit Message and Squash Commits wait while such an operation is unfinished. Before, they could make it impossible to finish.
- Rollback, Stash and committing everything no longer take the safety copies of a Discard with them. IntelliGit keeps the files it replaces in the folder `.intelligit-recovery` in your project. Before, that folder showed up as new files, and "Rollback all" deleted it.

## [0.44.3] - 2026-12-25

### Added

- **Show Diff with Working Tree** in a branch's menu, like JetBrains IDEs. It opens an editor tab listing every file that differs between that branch and your working tree, staged and unstaged changes included, with line counts. Double-click, **Enter** or **⌘D** (**Ctrl+D**) opens one file's diff, where you can edit the working-tree side; **Swap Sides** turns the direction around. Untracked files are not listed, the same as `git diff`. It is in the menu of local branches, remote branches and the Tracked Branch submenu.
- The list keeps up with your work while its tab is visible: saving a file re-reads only the working tree, and staging or a branch moving re-reads the rest. It never writes Git's index, so a commit you start at the same time cannot fail on `index.lock` because of it. Line counts load first for the rows on screen.

## [0.44.2] - 2026-12-25

### Added

- **Compare with 'main'** in a branch's menu (local branches, remote branches and the Tracked Branch submenu) switches the Git log to the commits that branch has and your current branch lacks, like JetBrains IDEs. A bar above the list names both branches and counts the commits; **Swap Branches** lists your current branch's own commits instead, and **Close Comparison** brings back the branch filter you had. Commit details, search, the commit menu and CI checks work on the listed commits, and cherry-pick is offered on the compared branch's commits. Where a branch's own history stops, the graph draws a short stub instead of a lane that runs to the bottom. Works in the bottom Git log and the undocked view.
- Comparing stays quick on long-diverged branches. The first page appears while IntelliGit lists both branches once in the background; every later page and the swapped view then take about 20 ms instead of repeating Git's whole walk. If a comparison takes a second or more and the repository has no commit-graph file, IntelliGit offers once to write one, which makes Git about 10 times faster here. Nothing is written unless you click.

## [0.44.1] - 2026-12-25

### Added

- **Checkout and Update** in the branch menu, like JetBrains IDEs. It fetches only that branch's upstream, then checks the branch out already up to date: a branch that is behind is fast-forwarded before the checkout, so your files change once instead of twice. A branch with its own commits is checked out and then rebased or merged following **intelligit.updateStrategy**, with the same local-changes backup and conflict handling as Pull. On a remote branch it checks out the local branch that tracks it, or creates one. If the fetch fails nothing changes, and the error offers **Checkout Only**.
- **Pull into 'branch' Using Rebase** and **Pull into 'branch' Using Merge** in the menu of a remote branch and in the Tracked Branch submenu. They fetch only that remote branch and rebase your current branch onto it or merge it in, whatever **intelligit.updateStrategy** says. Your current branch does not need an upstream for this.

### Changed

- Pull on a branch whose upstream was deleted on the remote now says so before changing anything, instead of failing with Git's "ambiguous argument '@{upstream}'" error.

## [0.44.0] - 2026-12-25

### Added

- A local branch that tracks a remote branch now has a **Tracked Branch 'origin/…'** submenu in its branch menu, like JetBrains IDEs. It holds the same actions as the remote branch's own menu, so you can check out, rebase onto, merge or delete the remote branch without scrolling to it in the Remote list. The submenu is missing when the remote branch no longer exists.
- Branch rows answer the JetBrains keys: **F2** renames, **Delete** (**⌫** on macOS) deletes, and **⇧⌘K** (**Ctrl+Shift+K**) pushes the focused branch. Delete on one of several selected branches deletes all of them. The menu shows each key next to its action, and the keys also work while the menu is open. They only act inside the branch list, so ⇧⌘K keeps deleting lines in the editor.
- Branch menus work from the keyboard: the Menu key or **Shift+F10** opens one, the arrow keys move through it, **→** opens the tracked-branch submenu and **←** or **Escape** leaves it.

### Changed

- Branch menus now list their actions in the same order as JetBrains IDEs, and every kind of branch keeps that order: check out, rebase or merge, worktree, update and push, then rename and delete. **Create Worktree…** is now **New Worktree from 'branch'…** and sits after Merge; **Open Worktree** takes its place when the branch is checked out in another worktree.
- A menu taller than its panel now scrolls, so its last actions are no longer cut off in a short bottom panel.

### Fixed

- The menu of a remote branch no longer shows **Update**, which did nothing when clicked.
- For your current branch's own remote branch, the menu no longer offers **Checkout** and **Checkout and Rebase**, which only checked out the branch you were already on.
- A branch action on a local branch named like a remote branch, such as a local `origin/main`, now acts on the branch you clicked instead of whichever of the two came first. Merge, rebase, new branch, checkout and worktrees from the remote branch use the remote branch, clicking it shows its own history, and selecting several branches and deleting them keeps them apart too.
- The remote branch behind such a name now belongs to its real remote. Before, Git shortened it to `remotes/origin/main`, so deleting it tried a remote called `remotes`.
- A branch that has a tag of the same name is listed under its own name, and merge, rebase, push, new branches and its history use the branch rather than the tag. Before, it was listed as `heads/name`, and Checkout left you on a detached HEAD.

## [0.43.74] - 2026-12-24

### Fixed

- Drop Commit, Undo Commit, Edit Commit Message and Squash Commits check again after you confirm. If the commit was pushed while the question was open, nothing changes and IntelliGit tells you so. Before, it rewrote the commit although others could already have it.
- Edit Commit Message no longer changes a different commit or branch when something else gets checked out or committed in a terminal while you type.
- Undo Commit and Squash Commits no longer change a different branch when you switch to it in a terminal while the question is open.
- Edit Commit Message only changes the message. Files you have staged stay staged. Before, they were added to the commit.
- Restore after deleting a local branch brings back the commit the branch really had. Before, it could bring back an older one when the branch moved while the question was open.

## [0.43.73] - 2026-12-24

### Fixed

- With several repositories open, a Git command that has to wait now stays in the repository you started it in. Before, when you opened a file of another repository while the command waited, it could run there instead: a view could show the wrong branches or commits for a moment, and a change could land in the other repository.
- Branches and worktrees that were still loading when you opened a file of another repository no longer replace the lists of that repository in the docked views.
- The Merge Conflicts list no longer shows files of the repository you left. Clicking such a file could open the wrong file.
- Open Conflict Session opens the conflicts of the repository you started it in, also when you open a file of another repository right after.

## [0.43.72] - 2026-12-24

### Fixed

- Deleting a branch on the server no longer deletes commits you have not seen. Before, when someone had pushed to the branch after your list was loaded, their commits were deleted with it. Now the branch stays and a message tells you why. This covers deleting one branch, several at once, and Delete Tracked Branch after a local delete. The same can happen after you push from a terminal: refresh the list and delete again.
- When a remote pushes to several servers and only some of them delete the branch, the message now shows what happened on each server.
- Restore after a local delete brings back the right commit, also when a tag has the same name as the short hash of that commit.

## [0.43.71] - 2026-12-24

### Fixed

- With several repositories open, Abort, Continue and starting an interactive rebase now stay in the repository you chose. Before, when you opened a file of another repository at that moment, they could run there instead. Starting a rebase could then remove a commit from the branch of the other repository.

## [0.43.70] - 2026-12-23

### Fixed

- Deleting several branches at once now asks first and lists every branch it would delete, those on the server as `origin/name`. Before, they were deleted right away, also on the server. You can delete up to 20 branches at once; with more, nothing is deleted and a message says so.

## [0.43.69] - 2026-12-23

### Fixed

- With several repositories open, a click in the docked graph or in the side bar graph can no longer change the wrong repository. Before, when you opened a file of another repository, the graph still showed the old branches and commits for a moment, and a Delete, Push or Reset clicked there ran in the other repository. Now nothing is changed and a message tells you why. Refresh in the view's title loads the right rows.
- Selections and open menus are cleared when the shown repository changes, also in the IntelliGit tab. A refresh of the same repository keeps them.
- Load More no longer adds commits of one repository to the list of another.

## [0.43.68] - 2026-12-23

### Fixed

- Drop Commit now really removes the commit from your branch, and you stay on that branch. Before, the message said the commit was dropped, but the branch still had it and you were no longer on any branch. If a merge came after the commit, Drop Commit now says that it cannot drop it. If the old behaviour happened to you, nothing was deleted: while you are still on no branch, `git switch -c <name>` keeps what you see on a new branch; if you have switched to a branch since, `git reflog` shows where it was.

## [0.43.67] - 2026-12-23

### Fixed

- Checkout, and every other action in a branch's right-click menu, now works in the IntelliGit tab for a branch that appeared while the tab was open, for example after a fetch. Before, nothing happened and no message was shown. If the branch is gone by the time you click, you now get a message, in the tab and in the docked graph.
- Opening, locking, moving or deleting a worktree that appeared while the IntelliGit tab was open now works too. Before, nothing happened and no message was shown.
- With several repositories open, the IntelliGit tab no longer shows another repository's branches after that repository was fetched.
- Unsaved changes are no longer lost when you check out a branch or a commit that was deleted a moment before and a file has exactly the same name. You now get a message and the file stays as it is. This covers Checkout, Checkout and Rebase, the branch list in the file menu and checking out a commit.

## [0.43.66] - 2026-12-22

### Fixed

- When the same commit's CI details are open in two places and the failed-jobs search has stopped, pressing Refresh in one of them now updates the other one too. Before, the other view kept showing "stopped" after the search had finished. It updates once every search for that commit has ended.

## [0.43.65] - 2026-12-22

### Fixed

- A commit's CI details no longer disappear when a background check fails while the failed-jobs search is still running. You keep seeing the jobs found so far with the error above them, and the search goes on from where it was. Before, one failed check could replace the details with an error for up to 15 minutes and lose the search's place. If the check failed because you need to sign in again, you still see the Sign in button instead.
- A safety net for a rare case: if an unexpected error interrupts a Refresh while the failed-jobs search is running, the CI details view still checks for updates instead of staying on "running".
- Opening a job's log while the failed-jobs search is running no longer makes the search request a failing page a second time, or keeps it going after you close the last CI details view.

## [0.43.64] - 2026-12-22

### Fixed

- When a GitHub error stops the failed-jobs search in a commit's CI details, the search now stays stopped until you press Refresh. Before, background re-checks and other open views kept requesting the same failing page, and the view could switch back to "running" on its own.
- A CI details view no longer stays on "stopped" while a search is running when you press Refresh twice in a row after re-running or canceling a CI run.

## [0.43.63] - 2026-12-20

### Fixed

- A CI details view no longer stays on "running" after its failed-jobs search has ended. Before, this could happen after a failed Refresh, or when another window signed in with a different GitHub account. While a search runs, the view now checks again on its own. A failed Refresh's error stays shown until newer results arrive, and the Refresh itself is never retried for you.

## [0.43.62] - 2026-12-18

### Fixed

- Closing a commit's CI details view now stops its GitHub requests even after you pressed Refresh in it, and also for its merge-rule and usual-duration lookups. Before, such a view could still send a request and keep loading failed-job pages after you closed it. Pressing Refresh many times in one view no longer makes each later page update the view many times over, and a failed-job search that keeps failing now shows it stopped instead of retrying on every background re-check.

## [0.43.61] - 2026-12-16

### Fixed

- Closing a commit's CI details view now stops its background GitHub requests. Reads started by Refresh are not covered yet: they can still send a request after the view closes and keep loading failed-job pages. Before, a view you had just closed could still start one more request and keep loading failed-job pages. Another view that is still open on the same commit now keeps getting those pages and sees the search finish, instead of being told it stopped.

## [0.43.60] - 2026-12-14

### Fixed

- A commit's CI details view no longer goes blank while a failed-job search is still running. Before, if one of the view's background re-checks was cancelled partway, for example because IntelliGit looked up the repository's CI provider again in the background, the view emptied out and stopped checking until you opened the commit again. The same happened when a first read or a Refresh was cancelled after it had already shown its first results. The view now keeps what it shows and keeps checking. When a re-check really finds no CI for the commit, the view still shows that.

## [0.43.59] - 2026-12-14

### Fixed

- Comparing a file with a revision that does not have it, such as a file added after that revision, no longer fails with `git show … exited with 128`. That side now opens empty. It failed when Git shows its messages in another language, such as Chinese, and whenever the comparison opened in VS Code's own diff editor. With Git in another language, the diff of an untracked file saved in a stash failed the same way and now opens too.

## [0.43.58] - 2026-12-12

### Fixed

- When you sign in to a different account in another VS Code window while a commit's CI details are open, the details view now reads the CI results again for the account that is signed in. It no longer shows a stale "The signed-in account changed" message, and in most cases it no longer shows a failed-job search as still running after the account change stopped it. The message shows only when that new read itself cannot finish and the view has no newer results to show, and it stays until a later read brings CI results back. A details view you have already closed is no longer sent that message.

## [0.43.57] - 2026-12-12

### Changed

- IntelliGit's automated end-to-end tests no longer let their test copy of VS Code update itself, so they keep testing the version they are set to use. On macOS, if a downloaded test copy has already changed version, the tests now stop with a clear message instead of quietly testing a different version. Nothing changes in the extension.

## [0.43.56] - 2026-12-10

### Fixed

- CI results IntelliGit has loaded are now saved per workspace, so VS Code can no longer replace them with an older copy. After updating, each workspace loads its CI results fresh once.

## [0.43.55] - 2026-12-07

### Changed

- The automated check that guards IntelliGit's saved state against being rolled back no longer fails now and then on slow test machines. It still catches the problem it was written for. Nothing changes in the extension.

## [0.43.54] - 2026-12-06

### Changed

- More automated checks for the fix that keeps IntelliGit's saved state from being rolled back, so a later change cannot quietly undo it. Nothing changes in the extension.

## [0.43.53] - 2026-12-06

### Fixed

- IntelliGit no longer loses things it saves for itself when it saves several of them close together, such as after you refresh the CI badges or sign out of a CI account. Before, VS Code could put an older copy back over the newer one, so stale CI badges could return after a refresh, saved CI results could be dropped, and the "rate IntelliGit" reminder could lose count.

## [0.43.52] - 2026-12-05

### Changed

- Groundwork for the coming Checks tab: the automated tests for the CI status notice and the other CI views no longer lose their test CI results partway through a run, so they stop failing at random and a real problem in the CI notice is easier to spot. Nothing changes in the extension yet.

## [0.43.51] - 2026-12-05

### Fixed

- Groundwork for the coming Checks tab: when IntelliGit tidies up its saved CI records while another VS Code window is re-running CI for an old commit, it no longer throws away that window's fresh record, so the old CI result is not shown as current while the re-run is starting. Windows still on 0.43.50 or older do not take part in this, so update every open window. Nothing else changes in the extension yet.

## [0.43.50] - 2026-12-05

### Fixed

- Groundwork for the coming Checks tab: after you re-run CI for the commit you are on, IntelliGit no longer pops up the old "CI finished" result from before the re-run, even when the re-run starts and finishes being set up while that notice is on its way. A re-run in one worktree or clone no longer holds back or delays the CI notice of another worktree or clone on the same commit. Nothing else changes in the extension yet.

## [0.43.49] - 2026-12-03

### Changed

- Groundwork for the coming Checks tab: added checks for how CI details behave when you switch accounts in another VS Code window. Nothing changes in the extension yet.

## [0.43.48] - 2026-12-02

### Fixed

- Groundwork for the coming Checks tab: when two VS Code windows re-run or cancel CI for the same commit at the same moment, neither window's action is forgotten any more, so no window shows an old CI result as current while either action is still starting. CI details you refresh in this window while IntelliGit is still loading them are now loaded again, instead of the older answer being shown. Nothing else changes in the extension yet.

## [0.43.47] - 2026-12-02

### Fixed

- If you switch GitHub, GitLab or Bitbucket accounts, in this window or another one, while IntelliGit is loading CI details, CI results no longer mix in the other account's runs, logs or problems. IntelliGit now loads them again for the account you are signed in with, or says the account changed. Re-run and Cancel are never sent as the other account: they stop and tell you the account changed, so you can try again.

## [0.43.46] - 2026-12-02

### Fixed

- On drives that cannot make hard links, such as WinFsp drives, a changelist file that was only half saved when VS Code closed or crashed no longer stops your changelists from saving. IntelliGit now finishes that file the next time. If the file holds anything other than the start of what IntelliGit was saving, IntelliGit still stops and asks you to check it.

## [0.43.45] - 2026-12-01

### Fixed

- Groundwork for the coming Checks tab: when another VS Code window re-runs or cancels CI for a commit while this window is reading its results, the view now says "Another window re-ran or canceled CI for this commit. Results may be out of date." instead of showing those results as current, hides Re-run and Cancel for them, and keeps checking for newer results. A read that another window's action overtakes is read once more before it is shown. Old CI re-run records are now kept exactly as long as the stored results that depend on them. Nothing else changes in the extension yet.

## [0.43.43] - 2026-12-01

### Fixed

- Groundwork for the coming Checks tab: the CI status in the status bar no longer stops updating, and the "CI finished" notification no longer goes missing, when you run "Refresh Commit Check Badges" while VS Code is also noticing a change in the repository.

## [0.43.42] - 2026-11-30

### Fixed

- Groundwork for the coming Checks tab: CI results read with one account's sign-in are never shown or saved under another account, even when another VS Code window switches accounts in the middle of a read and back again. Any CI request whose sign-in belongs to a different account than the read it serves is now stopped before it is sent, and the view says the signed-in account changed. A view whose Refresh failed now hears that its search for more failed jobs stopped when another window's sign-in change ends it. A GitHub "secondary rate limit" answer now pauses reads wherever the phrase appears in the reply, not only at its start. Nothing else changes in the extension yet.

## [0.43.39] - 2026-11-30

### Fixed

- IntelliGit now loads and works on repositories kept on WinFsp drives, such as an encrypted vault opened as a folder, instead of failing to start. Shelves, changelists and recovery work there too, including when your VS Code data folder sits behind a folder link, and one repository whose shelf cannot be set up no longer stops IntelliGit for your other repositories. On these drives IntelliGit still refuses to write through a folder link that leads outside your repository or into Git's own files, and never overwrites a file another program has just created. Exporting selected changes as a patch also works on these drives now, and IntelliGit still notices an unsaved editor there even when the drive letter is spelled in a different case.

## [0.43.38] - 2026-11-30

### Fixed

- Groundwork for the coming Checks tab: the search for more failed jobs no longer stays on "paused" forever after another VS Code window clears its saved CI results. It picks up again once its wait ends. A view whose Refresh failed now shows that search as stopped when a re-run or cancel ends in another window, or when another window clears its saved results while the search reads a page, instead of showing it as still running. Nothing else changes in the extension yet.

## [0.43.37] - 2026-11-30

### Fixed

- Groundwork for the coming Checks tab: the three rare cases from 0.43.36 are closed. After a re-run or cancel in one VS Code window, an old CI result is no longer saved, or brought back after a restart, when two windows save at almost the same moment, a window has not caught up yet, or the window that started the re-run closes in the middle of it. While a re-run or cancel is starting in any window, other windows keep what they read in memory for a few seconds only and save nothing, until the new run appears, the action fails, or ten minutes pass. Two windows changing the same commit within the same few milliseconds can still race. Nothing else changes in the extension yet.

## [0.43.36] - 2026-11-29

### Fixed

- Groundwork for the coming Checks tab: after a re-run or cancel in one VS Code window, other windows open on the same repository stop showing the old CI result once the change reaches them, and an older result saved by another window no longer comes back after a restart. In rare cases (two windows saving at almost the same moment, a window that has not received the change yet, or a window closing in the middle of a re-run) the old result can still show until the next Refresh. A finished CI result is now kept for up to a day, then read again. Nothing else changes in the extension yet.

## [0.43.35] - 2026-11-29

### Fixed

- Groundwork for the coming Checks tab: the "CI finished" notification now says "CI cancelled" instead of "CI passed" when a job or a whole run was cancelled, and "CI failed" for a run that failed before its jobs ran, waits for the result of a re-run you just started, and is no longer lost when the window closes, the repository changes, or a refresh comes in at the wrong moment. A commit is remembered as running from the last time it was seen running, and the status bar keeps checking a commit whose re-run is on its way, or whose list of checks was cut short, instead of stopping too early. Nothing else changes in the extension yet.

## [0.43.34] - 2026-11-29

### Fixed

- Groundwork for the coming Checks tab: if you switch to another repository while the status bar is still looking up or opening a commit's checks, it no longer shows the old repository's commit in the new one. A request to open the Checks tab for the repository you switched to is no longer lost, and it now opens even when the Git Log shows no commits (for example, when a filter matches nothing). Nothing else changes in the extension yet.

## [0.43.33] - 2026-11-29

### Fixed

- Groundwork for the coming Checks tab: when the status bar first sees a commit that already shows as failed but still has a job running (for example, a re-run that just started), it now tells you once when that job finishes, even after a restart. Loading the rest of a very long list of failed jobs also stops as soon as you close the repository or move to another commit, so it no longer uses up your GitHub, GitLab or Bitbucket request allowance for nothing. Nothing else changes in the extension yet.

## [0.43.32] - 2026-11-28

### Fixed

- When GitHub or Bitbucket Server sends a broken later page of a long check list, a commit's checks badge no longer keeps the first page as the whole list; it reads the list again later instead. Groundwork for the coming Checks tab: the "flaky" count, a job's tree and "changed since last passing" no longer trust lists that were cut short or changed while loading, and a job from another workflow with the same name is no longer taken as the last passing one. Nothing else changes in the extension yet.

## [0.43.31] - 2026-11-28

### Fixed

- Groundwork for the coming Checks tab: a Bitbucket Cloud pipeline where you re-ran only the failed steps now shows its steps instead of "Remote data changed. Reload and try again." every time. If a pipeline is re-run while its steps are still loading, you are asked to reload instead of seeing a mix of old and new results, and the search for failed steps starts over instead of showing the old run's failures. The Stop button no longer appears on a Bitbucket Cloud pipeline it could never stop. Nothing changes in the extension yet.

## [0.43.30] - 2026-11-28

### Fixed

- Groundwork for the coming Checks tab: "Find where CI broke" no longer names the wrong commit when a job was renamed, or when an unlabelled check could belong to two different jobs. A check that is still running or queued no longer lets a nearby failure be counted as flaky, and a re-run history that was only partly read now counts as unfinished and is read again on Retry. Clicking "Find where CI broke" in the sidebar Git Log now starts it exactly once, even if the Changed Files view reloads at that moment. Nothing changes in the extension yet.

## [0.43.29] - 2026-11-28

### Fixed

- Groundwork for the coming Checks tab: when GitHub says "slow down" without saying for how long, IntelliGit now waits at least a minute before asking again, and longer each time the limit comes straight back, instead of asking again at once or remembering the answer as "no access" for an hour. People who are not repository admins now see which checks are required to merge. A GitLab manual job that must run before merging is now marked "blocks merge". Nothing changes in the extension yet.

## [0.43.28] - 2026-11-28

### Fixed

- Groundwork for the coming Checks tab: the tab no longer shows new results before they are confirmed to belong to your current account, and after a failed Refresh it shows them once rather than twice. If they turn out not to, a scan for failed jobs no longer keeps showing as running with nothing left to update it. Nothing changes in the extension yet.

## [0.43.27] - 2026-11-28

### Fixed

- Groundwork for the coming Checks tab: if you switch accounts while checks are loading, results read under one account are no longer saved under the other. After a failed Refresh, the tab no longer keeps showing a scan for failed jobs as running once nothing is reading it any more, while a scan for another failed run that is still reading keeps showing as running. A page of failed jobs that could not be read because the account changed is read again under the new account instead of being shown as an error. Nothing changes in the extension yet.

## [0.43.26] - 2026-11-27

### Fixed

- Groundwork for the coming Checks tab: if a run is restarted while you are being asked to confirm Cancel, the confirmation now closes, so you cannot stop the new attempt by accident. Cancelling it needs a fresh click. Nothing changes in the extension yet.

## [0.43.25] - 2026-11-27

### Added

- Groundwork for the coming Checks tab: IntelliGit can now read Bitbucket Cloud pipelines with their steps, logs and usual run time, and stop a running pipeline, but only the exact run you confirmed and only in the repository you are looking at. The tab is still hidden, so nothing changes in the extension yet.

## [0.43.24] - 2026-11-27

### Fixed

- Groundwork for the coming Checks tab: when a Refresh fails while IntelliGit is still looking through a commit's failed CI jobs, the view now keeps its error and follows the search to its end, even after another view picks the search up. Another view's failed read no longer clears it either. Nothing changes in the extension yet.

## [0.43.23] - 2026-11-27

### Fixed

- In a short Git Log panel, a commit's checks popup no longer runs off the top or bottom of the panel. It now opens toward the side with more room and shrinks to fit, so every check in it stays within reach.

## [0.43.22] - 2026-11-26

### Added

- Groundwork for the coming Checks tab: IntelliGit can now check a range of commits in the Git Log and find, for each CI job, the commit where it started failing. Nothing changes in the extension yet.

## [0.43.21] - 2026-11-24

### Fixed

- A commit that renames files now lists them as renamed in its changed files, instead of as one added file and one deleted file. Hovering a renamed file shows its old and new name.

## [0.43.20] - 2026-11-24

### Fixed

- Shift-clicking to select a range of commits in the Git Log, or double-clicking a changed file to open its diff, no longer highlights the text of the rows in blue as well.

## [0.43.19] - 2026-11-22

### Added

- Groundwork for the coming Checks tab: IntelliGit can now draw a small bar of each commit's passed, failed and running checks in the Git Log. Nothing changes in the extension yet.

## [0.43.18] - 2026-11-22

### Added

- Groundwork for the coming Checks tab: IntelliGit can read GitHub's CI failure notes for your current commit and place them on the exact file and line in the Problems panel. It stays switched off until the tab ships, so nothing changes for you yet.

## [0.43.17] - 2026-11-21

### Added

- Groundwork for the coming Checks tab: IntelliGit can now watch your current commit's CI, show it in the status bar, and tell you once when everything has finished. Nothing changes in the extension yet.

## [0.43.16] - 2026-11-19

### Fixed

- Cloning a public GitHub repository by pasting its URL no longer asks you to sign in to GitHub. If you are already signed in, IntelliGit still uses your account, so private repositories keep working; signing in is only needed to browse your own repositories.
- Cloning by URL or SSH without credentials now fails at once with a clear error when the repository needs a sign-in, instead of waiting on a hidden terminal password prompt that could leave the "Cloning…" notification stuck.
- The GitHub choice in the clone picker now reads "Clone by URL, or sign in to browse your repositories" instead of "Sign in with your GitHub account", so it no longer suggests that cloning a public repository needs a sign-in.

## [0.43.15] - 2026-11-18

### Added

- Groundwork for the coming Checks tab: IntelliGit can now tell when a CI job passes and fails at random, and list the files changed since a failed job last passed, each opening a diff of the two versions. Nothing changes in the extension yet.

## [0.43.14] - 2026-11-15

### Fixed

- When IntelliGit loads more build statuses from Bitbucket Cloud, it now sends your sign-in only to Bitbucket's own API address. A next-page link pointing to another port or carrying a user name or password is skipped, and the list is shown as incomplete.

## [0.43.13] - 2026-11-15

### Added

- Groundwork for the coming Checks tab: IntelliGit can now tell whether a failed CI job broke in this commit, was already broken before it, was fixed by it, or is also failing on your default branch. Nothing changes in the extension yet.

## [0.43.12] - 2026-11-14

### Added

- Groundwork for the coming Checks tab: IntelliGit can now tell how long a running CI job has been going, how long it usually takes, and when it is running late. Nothing changes in the extension yet.

## [0.43.11] - 2026-11-14

### Added

- Groundwork for the coming Checks tab: IntelliGit can now tell which CI checks block merging and which jobs are allowed to fail, and says so plainly when your provider won't share it. Nothing changes in the extension yet.

## [0.43.10] - 2026-11-13

### Added

- Groundwork for the coming Checks tab: IntelliGit can now re-run failed CI jobs, re-run one job, or cancel a run on GitHub and GitLab, and explain how to get a token that can. Nothing changes in the extension yet.

### Fixed

- CI badges no longer stay stuck loading when the connection drops partway through the host's reply.

## [0.43.9] - 2026-11-12

### Added

- Groundwork for the coming Checks tab: IntelliGit can now find why a GitHub or GitLab CI job failed, show a short safe excerpt, and open the full log in an editor. Nothing changes in the extension yet.

## [0.43.8] - 2026-11-12

### Added

- Groundwork for the coming Checks tab: IntelliGit can now download CI logs safely and keep the latest few ready for the log viewer. Nothing changes in the extension yet.

## [0.43.7] - 2026-11-11

### Changed

- Watching running CI now uses less of your GitHub request allowance.

## [0.43.6] - 2026-11-11

### Added

- IntelliGit now reads GitLab pipelines and jobs for a commit, ready for the new Checks tab.

## [0.43.5] - 2026-11-10

### Changed

- Nothing changes in the extension yet. This is groundwork so that the coming Re-run and Cancel buttons can remember your click across a restart, and an old CI result never comes back while the new run starts.

## [0.43.4] - 2026-11-10

### Added

- Groundwork for a coming Checks tab that will show a commit's CI workflows, jobs and steps, opening straight to the step that failed. The tab stays hidden until it is finished.

### Changed

- Switching to another repository now clears the selected commit straight away, even when saving the new choice fails or another switch takes over.

## [0.43.3] - 2026-11-10

### Added

- IntelliGit now reads the workflows, jobs and steps behind a commit's GitHub checks, ready for the new Checks tab. Failed jobs are found even in very large runs, and GitHub page links are followed only on your GitHub server, so your sign-in never goes anywhere else.

## [0.43.2] - 2026-11-07

### Fixed

- A commit whose CI failed while other jobs were still running now keeps updating until every job finishes.
- Saved CI results now belong to the account that loaded them, so after you switch accounts the previous account's results are never shown, even after a restart, while results are still loading, or when you sign in again from another window.

## [0.43.1] - 2026-11-07

### Fixed

- New changelist, Rename, Set active, Save list to Shelf and Commit list no longer fail with "Changelists changed" while IntelliGit is still counting changed lines in the background. They still stop if a list, the active list or a file's list really changed since you clicked.

## [0.43.0] - 2026-11-06

### Added

- The Git Log's Changed Files pane can now list a commit's files as a flat list instead of a folder tree. Click the Group by Directory button in the pane's header to switch; each file then shows its folder beside its name. IntelliGit remembers your choice.

## [0.42.5] - 2026-11-05

### Changed

- Nothing changes in the extension itself. An automated screenshot test of the merge editor's scrollbar no longer fails at random, so real problems are easier to spot.

## [0.42.4] - 2026-11-05

### Changed

- Nothing changes in the extension itself. A new automated test deletes a worktree from its right-click menu in both the docked Git Log and the undocked Git Log tab, and checks that its row disappears straight away, so this stays working in future releases.

## [0.42.3] - 2026-11-05

### Fixed

- The Git Log branch list now updates by itself when a worktree is added or deleted outside IntelliGit, such as from a terminal or VS Code's own Git commands. Before, a deleted worktree stayed listed until you pressed Refresh.

## [0.42.2] - 2026-11-05

### Fixed

- Right-clicking the left (older) side of a Git diff no longer offers Open Partial Changes. That side shows the committed copy, not your local file, so the action could only answer with "only available for local files". It is still offered on the right side and in normal editors.

## [0.42.1] - 2026-11-05

### Fixed

- Releases recover by themselves from two slow-registry hiccups that used to need a manual rerun, sometimes several. If a rerun finds the VS Code Marketplace already holds the version but its public listing hasn't caught up, the release waits up to ten minutes for it, checks the uploaded file is byte-for-byte the one being released, and carries on. If Open VSX stops answering mid-upload, the release checks whether the upload landed anyway and tries again up to two more times if it didn't.

## [0.42.0] - 2026-11-04

### Added

- IntelliGit now warns you at startup when your Git is older than 2.31. Merge resolution, partial commits and shelf restore need Git 2.31 or later, and on older Git they used to fail with an unclear error. The warning names your Git version and the features affected. Everything else keeps working, and the README now lists Git 2.31 as the minimum.

## [0.41.4] - 2026-11-04

### Changed

- Shelving many modified files is faster. IntelliGit used to start two Git processes per file to check whether it must keep each file's exact bytes, so shelving 10,000 files started about 20,000 of them. It now checks and rebuilds all files in one go. If Git refuses part of the batch, IntelliGit splits it and falls back to the old one-file path only where needed, so each file still gets its own result. Saved shelves are unchanged.

## [0.41.3] - 2026-11-04

### Fixed

- Restoring or rolling back a shelf no longer overwrites a change another Git tool staged at the same moment. IntelliGit now takes Git's index lock before it checks the index, the same way Git does, so no other Git process can slip in between the check and the write. If another Git process holds the lock for more than a few seconds, the message now says so in Git's own words and tells you which lock file to remove if no Git process is running.

## [0.41.2] - 2026-11-04

### Fixed

- When a rebase or merge **Continue** or **Abort** can't go ahead because IntelliGit's changelist data is busy or unreadable, the message now tells you what to do. If another IntelliGit action is running, it asks you to try again in a moment. If the data can't be read, it explains that you can finish the step with Git in a terminal, which skips IntelliGit's own recovery. If an IntelliGit Unshelve or Undo Commit is still unfinished, it now names that action instead of pointing you to a terminal. And if the view fails to refresh after the step, it no longer claims that Git was not changed.

## [0.41.1] - 2026-11-03

### Fixed

- The end-to-end checks for moving the Commit panel out of its dock and back, creating a changelist, and saving selected lines to a shelf a second time no longer fail now and then. A shelf recovery test also no longer counts something that could never change, so it now checks only what matters: the shelf comes back with exactly the content it had. Nothing changes in the extension itself.

## [0.41.0] - 2026-11-01

### Added

- Editor blame annotations now use green shading to distinguish newer commits from older ones. Uncommitted lines remain untinted.

### Fixed

- **New changelist**, **Rename** and **Set active** no longer fail with "Changelists changed. Refresh before retrying." right after you switch repositories while IntelliGit is still reading your changes. They still stop when a changelist really changed since you last saw it.
- In the High Contrast Light theme, tags and the orange toolbar icons are orange again. Since VS Code 1.143 they had turned the same blue as branch names.
- **Move selected changes**, **Select whole file** and **Remove changelist** no longer fail with "Changelists changed. Refresh before retrying." when IntelliGit was still reading your changes in the background. Move still stops if another window already moved the file out of the list you were looking at, and Remove still stops if another window changed your changelists while its confirmation was open.
- The **Selected changes** editor no longer keeps showing the result of an earlier action. For example, after **Save to Shelf** and then **Stage selected**, it no longer still says the changes were saved in a shelf, and screen readers no longer read that old message out again.

## [0.40.0] - 2026-10-24

### Changed

- The Commit panel is simple again if you don't use changelists: one plain list of changed files, and clicking a file opens its normal diff. The changelist picker, list headers and extra shelf buttons appear only after you create a second changelist or pick individual lines to commit. Start one any time with the new **New changelist** toolbar button.
- The shelf buttons for checked files now appear only while files are checked, and the line-selection editor hides **Assign** and the "review assignments" notice when there is only one changelist.

### Fixed

- With two or more changelists, clicking a file opens its side-by-side diff (**HEAD ↔ Working Tree**) again instead of the **Selected changes** editor. Selected changes is still one click away on the **Partial changes** toolbar button.
- Each changelist header shows its own `+N -M` line total again, and an open changelist no longer repeats a second **Changes** header under its name.
- The whole-file **Shelve** buttons are no longer drawn in a faint grey that was hard to read.

## [0.39.6] - 2026-10-24

### Fixed

- The nightly end-to-end check for Open Partial Changes no longer fails at random. It now clicks the original side of a diff and waits for it to take focus before opening its menu, so the check tests the right menu every time. Nothing changes in the extension itself.

## [0.39.5] - 2026-10-24

### Fixed

- Shelve and Rollback on selected changes no longer fail with "Changelists changed. Reopen the selected changes." when the background line-count scan updates another file while the confirmation is open. They still refuse when a changelist, its files or its commit draft really changed in the meantime.

## [0.39.4] - 2026-10-24

### Fixed

- Shelving whole files and then removing them is no longer refused with "Whole-file capture source changed before publication." when nothing about those files changed. A routine `git status` (which VS Code's Git extension runs on its own) or staging an unrelated file while the removal prompt is open no longer counts as a change; staging a new version of a shelved file still does.

## [0.39.3] - 2026-10-24

### Fixed

- Where Git converts line endings (for example `core.autocrlf` on Windows), **Undo Commit…**, **Cherry-Pick to Changelist** and **Revert to Changelist** no longer treat an unchanged file as edited. Undo Commit now keeps the undone changes in the list you chose instead of falling back to a plain reset.
- If another Git tool stages a change while a shelve, unshelve or rollback is waiting to update the index, IntelliGit now notices that change and stops instead of overwriting it.

## [0.39.2] - 2026-10-24

### Fixed

- In a large repository with many small changelists open, the Commit panel no longer stalls after Expand All with line counts stuck on "...". Every open changelist now draws only the rows in view once the repository has more changed files than one list draws in full, so the counts for visible files fill in.

## [0.39.1] - 2026-10-24

### Fixed

- An unshelve into a changelist no longer gets stuck when it stops on a deleted, added or renamed file. Choosing keep, delete, rename or use shelved for that file now finishes the unshelve, keeps that file's change on the shelf, and lets other shelf actions run again.

## [0.39.0] - 2026-10-17

### Added

- Save a whole changelist or selected whole files to a shelf, with **Save and Remove…** and **Rollback…** next to it. Removal first shows exactly what was captured, removes only those changes, and always keeps the shelf; rollback also keeps a "Before rollback" shelf so you can bring the changes back.
- Choose which changelist receives an unshelved shelf, an applied patch, or an undone commit. You can create a new list on the way and copy a saved commit draft. Cancelling the choice changes nothing.
- **Apply Patch to Changelist…** imports a patch and applies it straight into the list you pick. **Import Patches…** still only imports.
- **Cherry-Pick to Changelist (Uncommitted)…** and **Revert to Changelist (Uncommitted)…** in the commit graph menu bring a commit's changes into a list without creating a commit. If Git stops on conflicts, finish or discard with **Complete Uncommitted History Action** or **Discard Uncommitted History Action**. Discard leaves your unrelated edits alone.

### Changed

- **Undo Commit…** now asks which changelist gets the undone changes. It refuses, before touching Git, when an affected file already belongs to a list or has local edits.
- The Changes panel shows files right away and loads line counts only for rows you can see. Large repositories open faster, and every visible row ends with counts or "unavailable" instead of loading forever.

### Fixed

- If something changes while a restore or history prompt is open, IntelliGit stops and asks you to try again instead of applying to the wrong repository, shelf version or list.

## [0.38.3] - 2026-10-16

### Added

- Open aggregate partial changes from local editor and native working-diff context menus, the editor-title context menu, or the command palette. The selected file's repository is used without changing the active changelist, commit scope, or drafts; existing selected-line assignment and partial workflows remain available.
- This first Phase 3 slice adds native entry points. Scoped chunk moves, drag/drop, ownership decoration, inclusion polish, and empty-list cleanup remain later Phase 3 work.

### Fixed

- Keep changelist drafts and assignments writable when aggregate range evidence exceeds the old metadata budget. Immutable per-file evidence preserves complete ownership mapping and recent undo/redo while keeping revision polling and metadata edits independent of unrelated line arrays.
- Upgrade existing worktree metadata losslessly with retained recovery backups; reject missing, corrupt or cross-worktree evidence without overwriting it.

## [0.38.2] - 2026-10-15

This release delivers the stable-ownership and persistence phase of changelists. Direct editor interactions and operation adapters remain separate follow-ups.

### Added

- Keep changelist ownership through unambiguous line shifts and edits within one owned insertion. New independent saved blocks go to the active list; recent exact undo/redo restores ownership without reviving earlier commit inclusion.
- Store changelist metadata atomically in each worktree's own Git directory, with cross-process locking and revision checks for ownership, drafts and selected-commit leases. Independent windows read the same authoritative state.
- Reconcile saved text after external staging, reset, commit, checkout and stash operations. Preserve unresolved ownership for review when edits overlap ambiguously, change both the base and local result, or become unsupported structural changes.

### Fixed

- Preserve explicit empty selections while mapping valid saved selections to current changes. Unknown ownership cannot silently fall through to a whole-file commit.
- Back up workspace metadata before schema-3 migration, preserve IDs and drafts, refuse corrupt or conflicting migration records, and leave a sentinel that older clients reject.

## [0.38.1] - 2026-10-15

This release adds the first changelist-management phase on top of 0.38.0. Four later implementation phases remain planned.

### Added

- Group changed files by changelist, show split files under each owning list, and remember expanded groups. The selected commit scope and the active list for new changes are shown separately.
- Create and edit list descriptions, optionally activate new lists, and create a destination while moving whole files. Rename or remove the original list, choose where removed-list changes go, and retain a valid active list when the last list is removed.
- Keep separate commit-message drafts for each worktree, changelist and the explicit All scope. Descriptions stay separate from messages, and the native SCM input follows the focused composer.

### Fixed

- Keep the commit panel readable when changelist metadata is refused, restoring only bounded legacy draft text while retaining write protection.
- Restore All-scope message-only amend and message generation without selected files, including amend-and-push, while keeping named-list amend disabled.
- Preserve drafts and explicit empty selections across list switches, delayed saves, concurrent panes and late generated-message replies. Completing a commit clears only its captured, unchanged draft when configured.
- Migrate version-1 changelist metadata only after saving its original record, preserving list IDs, ownership, stale-selection safeguards and legacy drafts. Corrupt, conflicting or unknown-version records are refused without being overwritten.
- Require an explicit choice when removing lists with conflicting drafts or combining ambiguous selections, and refuse whole-file moves that would discard partial ownership.

## [0.38.0] - 2026-10-15

This release delivers PR #333's changelist and selected-change foundation. Four follow-up phases remain planned and are not included in this release.

### Added

- Create, rename, delete and select worktree-scoped changelists, choose an active list, and assign files or selected lines while keeping ownership separate from commit inclusion.
- Review full-file, syntax-highlighted changes in supported tracked text files and select added or deleted lines and blocks to stage, unstage or commit only the chosen changes. Changelists and selections persist across reloads.
- Protect selected-change operations with repository, HEAD, index, working-file and unsaved-editor checks, isolated index transactions, and recoverable journals for interrupted publication. Selected commits preserve unrelated staged changes, run configured hooks and signing, and verify the resulting tree and parent before publication.

### Changed

- Large changed-file trees use virtualized rows to keep the commit panel responsive.

### Fixed

- Repository actions retain their originating repository across undocked windows and repository switches. Remote workspaces require the extension to run beside the remote Git repository.
- End-to-end sidebar reveal uses an idempotent Show command across window restoration. Merge selection checks wait for caret reveal before setting their test scroll position.
- Fixture validation records each real Git scenario within its own timeout budget while retaining complete missing-file and orphan checks on Windows and other platforms.

## [0.37.3] - 2026-10-13

### Fixed

- Background Git status reads skip optional index refresh locking by default, reducing lock contention with concurrent stash, add and commit operations.
- Reset Head end-to-end checks wait for the reset-mode picker before selecting a mode, avoiding races with the preceding revision input.
- Unstash end-to-end checks dismiss completed stash success notifications before the next action so stale notices cannot mask completion or cover the merge editor's Apply button.
- Git Log persistence checks wait for the VS Code workbench to be ready. Git Log and Stash checks capture host notifications, profile logs and window diagnostics when startup or native Git operations fail.

## [0.37.2] - 2026-10-12

### Added

- Filter merge navigation to conflicts, changes, unresolved blocks or automatic changes, and optionally advance after a resolution decision.
- Read merge files with soft wrap, synchronized folding, adjustable context lines and line, word or character highlighting. Compare Base with Yours, Theirs or the current Result.
- Review a repository's conflicted files in sequence with saved per-file reading and navigation state, automatic-change review and a saved-result preview.

### Changed

- The merge editor shows an explicit **Apply and next** button and names Base comparisons **Base vs Yours**, **Base vs Theirs** and **Base vs Result**.

### Fixed

- Merge result size validation measures UTF-8 bytes so non-ASCII results respect the existing size limit.
- Merge-editor visual checks wait for settled caret scrolling and verify the requested offsets before checking clipping at each edge.


## [0.37.1] - 2026-10-10

### Changed

- The merge editor is back to its familiar look, with the same colours, gutters, accept buttons and change markers as before 0.37.0, while keeping typing anywhere in the result, drafts, the Base view and Find.

### Fixed

- Closing the merge editor while Apply is still staging no longer leaves an old draft that comes back later.
- When the merge editor cannot load a conflict, it now offers VS Code's built-in resolver instead of only an error.
- You can scroll the three merge panes sideways with a trackpad swipe or Shift+mouse wheel, not just the thin bar at the bottom.
- A conflict you edit by hand in the middle pane now stays red, as in JetBrains IDEs, instead of turning green as if it were resolved.

## [0.37.0] - 2026-10-10

### Added

- Git conflicts open a full-document three-way merge workbench with immutable input panes, inline accept controls, linked change ribbons, base inspection, search, ordered combination choices, and shared undo/redo for decisions and manual edits. Drafts survive closing and reopening, and follow the current VS Code theme.

### Fixed

- Applying a merge result validates the captured Git stages, operation, working file, and unsaved editor state before replacing and staging a literal file path. Changed inputs retain the draft; unsupported binary, special-file, and deleted-side conflicts offer the native resolver. Shelf sessions keep the existing renderer.

## [0.36.5] - 2026-10-04

### Fixed

- Pull and current-branch Update now default to Rebase when `intelligit.updateStrategy` is unset instead of rejecting the missing setting.

## [0.36.4] - 2026-10-03

### Added

- Choose Rebase or Merge for manual Pull and current-branch Update with the workspace-folder-aware `intelligit.updateStrategy` setting. Rebase remains the default, and both strategies preserve the existing local-change backup and restoration flow.

## [0.36.3] - 2026-10-02

### Changed

- Diff viewers and file-history previews now follow the active VS Code color theme, including TextMate syntax rules, inherited and legacy themes, token-color customizations, and directional diff highlights. Theme changes update open views without replacing document content or discarding editable drafts. The three-way merge editor retains its existing palette.

## [0.36.2] - 2026-10-01

### Changed

- **Annotate with Git Blame** now toggles per-line annotations in the editable source editor instead of opening raw blame output. Shows commit, author date, author, and hover details; follows unsaved edits, saves, split editors, and repository changes.

## [0.36.1] - 2026-09-30

### Added

- Pull and Update on the current branch can save local changes with consent, rebase, and restore tracked edits, staged changes, and ordinary untracked files. A named recovery stash remains after the operation, with separate guidance when the pull or restoration cannot finish.

## [0.36.0] - 2026-09-30

### Added

- Added `intelligit.repositoryScanMaxDepth` to control repository discovery per workspace folder. The default is 2 directory levels; use `0` to scan only the workspace root or `-1` for unlimited depth.

### Changed

- Repository discovery now limits filesystem traversal by default, avoiding deep scans of large workspace trees. Set the scan depth higher if nested repositories are more than two levels below a workspace folder.

## [0.35.21] - 2026-09-28

### Added

- Added **Clone Repository** after Manage Remotes in the Explorer, editor-tab, and editor file menus. The existing clone flow lets users choose a provider and destination before cloning.

## [0.35.20] - 2026-09-27

### Added

- Added **Manage Remotes…** after GitHub in the Explorer, editor-tab, and editor file menus. A repository-bound Git Remotes dialog lists configured remotes and supports adding, editing, renaming, and confirmed removal while retaining other remote URLs and settings.

## [0.35.19] - 2026-09-27

### Added

- Added a **GitHub** submenu after Unstash Changes in Explorer, editor-tab, and editor file menus. Create or view pull requests, sync a fork, create a confirmed Gist, view the selected tracked file on GitHub, share a project, clone a GitHub repository, or manage GitHub accounts.

## [0.35.18] - 2026-09-27

### Added

- Added **Unstash Changes…** after Stash Changes in the Explorer, editor-tab, and editor file menus. Choose a stash to apply, pop, or restore on a new branch, with an option to reinstate staged changes for Apply and Pop.

## [0.35.17] - 2026-09-27

### Added

- Added **Stash Changes…** to IntelliGit file menus in Explorer, editor tabs, and the editor. The selected file chooses the repository; the stash includes its tracked and untracked changes.

## [0.35.16] - 2026-09-27

### Added

- Added **Reset HEAD…** to IntelliGit file menus in Explorer, editor tabs, and the editor. Choose a revision and reset the selected file's repository with any of IntelliGit's five reset modes.

## [0.35.15] - 2026-09-27

### Added

- Added **New Tag…** to IntelliGit file menus in Explorer, editor tabs, and the editor. Create a local tag at the selected file's repository HEAD without changing files or switching branches.

## [0.35.14] - 2026-09-26

### Added

- Added **New Branch…** to IntelliGit file menus in Explorer, editor tabs, and the editor. Create and check out a branch from the selected file's repository HEAD.

## [0.35.13] - 2026-09-26

### Added

- Added **Branches…** to IntelliGit file menus in Explorer, editor tabs, and the editor. Choose a branch to check out in the selected file's repository.

## [0.35.12] - 2026-09-26

### Added

- Added **Rebase...** to IntelliGit file menus in Explorer, editor tabs, and the editor. Choose a local or remote branch to rebase the selected file's repository onto, with conflicts kept in that repository's session.

## [0.35.11] - 2026-09-26

### Added

- Added **Merge...** to IntelliGit file menus in Explorer, editor tabs, and the editor. Choose a local or remote branch to merge into the selected file's repository.

### Fixed

- Keep merge-conflict sessions and same-path merge editors attached to their own repository when working across multiple repositories.

## [0.35.10] - 2026-09-26

### Added

- Added **Add to VCS** to IntelliGit file menus in Explorer, editor tabs, and the editor.
- Bring an untracked file into Changes without staging its contents or changing other files.

## [0.35.9] - 2026-09-26

### Added

- Added **Commit File...** to IntelliGit file menus in Explorer, editor tabs, and the editor.
- Enter a message to commit the selected file's saved changes without including other staged files.

## [0.35.8] - 2026-09-20

### Added

- Added **Push** to IntelliGit file menus in Explorer, editor tabs, and the editor.
- Push sends the selected file's repository current branch through IntelliGit's existing safe push, publish, and rebase-retry flow. It never force-pushes.

## [0.35.7] - 2026-09-20

### Added

- Added **Pull** to IntelliGit file menus in Explorer, editor tabs, and the editor.
- Pull updates the selected file's repository with rebase while preserving IntelliGit's dirty-worktree and unpublished-branch safeguards.

## [0.35.6] - 2026-09-20

### Added

- Added **Fetch** to IntelliGit file menus in Explorer, editor tabs, and the editor.
- Fetch updates remote branch information for the selected file's repository without changing local files.

## [0.35.5] - 2026-09-19

### Added

- Added **Rollback** to IntelliGit file menus in Explorer, editor tabs, and the editor.
- Rollback restores only the selected tracked file from the latest commit after showing the exact
  path for confirmation.
- Unsaved editor text, untracked files, and newly added files are protected from deletion.

## [0.35.4] - 2026-09-19

### Added

- Added **Annotate with Git Blame** to IntelliGit file menus in Explorer, editor tabs, and the editor.
- Right-click a tracked file and choose **IntelliGit → Annotate with Git Blame** to open a read-only view showing the commit, author, date, and source for each line.
- Unsaved editor text is included in the blame view without changing the file on disk or the repository.

### Changed

- Improved older release notes to explain where IntelliGit file actions are available and what they open.

## [0.35.3] - 2026-09-19

### Added

- Added **Show Current Revision** to IntelliGit file menus in Explorer, editor tabs, and the editor.
- Right-click a tracked file and choose **IntelliGit → Show Current Revision** to open the version from the latest commit in a read-only editor.
- Clear error messages explain when the committed version cannot be opened.

## [0.35.2] - 2026-09-19

### Added

- Added **Show Diff** to IntelliGit file menus in Explorer, editor tabs, and the editor.
- Right-click a tracked file and choose **IntelliGit → Show Diff** to compare the working file with its version from the latest commit.
- The comparison includes current local changes, making it easy to review edits before committing.

## [0.35.1] - 2026-09-19

### Added

- Added **Compare with Branch or Tag** to IntelliGit file menus in Explorer, editor tabs, and the editor.
- Right-click a tracked file, choose **IntelliGit → Compare with Branch or Tag**, then select a local branch, remote branch, or tag.
- IntelliGit opens a comparison between the selected version and the working file.

## [0.35.0] - 2026-09-19

### Added

- Added **Compare with Revision** to IntelliGit file menus in Explorer, editor tabs, and the editor.
- Right-click a tracked file and choose **IntelliGit → Compare with Revision** to select one of its recent commits.
- You can also enter a commit hash, tag, or Git reference manually before opening the comparison.

## [0.34.5] - 2026-09-18

### Fixed

- Git Log now keeps branches, commits, and changed files loaded when you switch between panels.
- Removed extra side spacing in Cursor and older VS Code versions so IntelliGit panels fill the available space.
- Softened red borders around modified and deleted code to match the highlighted area.

## [0.34.4] - 2026-09-17

### Changed

- Restored support for VS Code `1.107.0` and later while retaining package-smoke coverage on VS Code `1.137.0`.

## [0.34.3] - 2026-09-15

### Fixed

- Commit history now supports **Cmd/Ctrl** toggle selection and **Shift** range selection so a contiguous set of unpushed, non-merge commits through `HEAD` can be squashed together with an editable combined message.

## [0.34.2] - 2026-09-15

### Fixed

- **Squash Commits** now works with staged, unstaged, and untracked changes by temporarily stashing them, restoring their index state afterward, and retaining the backup if recovery cannot finish safely.
- Choosing an earlier local commit now squashes the contiguous range through `HEAD` and pre-fills an editable message with each commit subject in chronological order.

## [0.34.1] - 2026-09-13

### Added

- Right-click an untracked file in IntelliGit's Changes view and choose **Add to VCS** to start tracking it. When multiple untracked files are selected with **Cmd** or **Ctrl**, the command adds them together.

## [0.34.0] - 2026-09-13

### Changed

- IntelliGit now requires VS Code `1.137.0` or later. This is a breaking support-floor change for older VS Code installations.
- Upgraded React Doctor to 0.9.13 and aligned webview rendering, effects, and list handling with its stricter checks.

### Fixed

- Amend history now keeps full commit identities, so commits with the same abbreviated hash render as distinct rows.

## [0.33.0] - 2026-09-12

### Added

- Right-click a file and choose **IntelliGit → Show File History** to open its Git history in a separate window. Select a commit to see its changes in the same diff viewer used elsewhere in IntelliGit.
- File history uses the same commit rows as the graph, including branch and tag colors.
- Diff views now show the total number of differences at the top right. The three-pane merge editor shows how many conflicts remain and a check mark when all are resolved.

### Changed

- The merge editor has a cleaner toolbar and footer, with extra information under **Show Details** and file choices grouped beside **Cancel** and **Apply**.
- Whitespace options now use a dropdown. Keyboard shortcuts leave the dropdown alone while you use it.
- The difference count uses smaller text and the same font as the other toolbar controls.

### Fixed

- Fixed extension packaging by leaving out the development plan and sharing syntax-highlighting code between viewers. The package stays within the existing size limit.

## [0.32.9] - 2026-09-12

### Fixed

- The sidebar Graph now always shows the history of the branch you have checked out, in a Git worktree (an extra folder checked out from the same repository) and in a normal checkout alike. Before, it showed the commits of every branch at once, so commits from other branches could sit above your own. It moves to the new branch when you check out another one. Picking a branch to filter by no longer changes it; only the bottom panel's Graph switches to that branch.
- In both Graphs, the blue selection border now follows the commit whose changed files are showing: when a commit is listed in both graphs, both outline it, with the same rounded corners a selected branch row already has. Before, only the graph you picked the commit in kept the border, so a graph still showing the same commit gave no sign that it was the one whose files were open.

## [0.32.8] - 2026-09-11

### Fixed

- Update in the branch menu, used on the branch you have checked out, now does the same thing as the Pull buttons in the Changes toolbar and the graph toolbar. It pulls with rebase, so commits you have not pushed yet move on top of the new ones from the remote. When you have uncommitted changes, it stops and asks you to commit or stash them first. Before, it merged the remote branch instead, which could add an extra merge commit, and it did not check for uncommitted changes.
- With icons set to color, the Pull button in the Changes toolbar and Update in the branch menu now use the same bright orange as the Pull button in the graph toolbar. Before, they used a dim, brownish orange, so the three Pull controls did not look like the same button.

## [0.32.7] - 2026-09-11

### Fixed

- Deleting a Git worktree (an extra folder checked out from the same repository) now always asks you to confirm first. Before, IntelliGit only asked when the worktree had uncommitted changes, so a worktree without any was deleted straight away.
- Clicking the worktree you are already working in no longer asks whether to open it in the current window or in a new window. Both choices only opened the same folder again.

## [0.32.6] - 2026-09-10

### Fixed

- In a Git worktree (an extra folder checked out from the same repository), pushing now clears the ↑ count of commits waiting to be pushed as soon as the push is done. Before, the old count stayed until something else made IntelliGit refresh.
- A worktree now also updates straight away after other branch changes, such as a fetch or a deleted branch, even when they were made from another folder of the same repository.

## [0.32.5] - 2026-09-08

### Added

- The Push button now has a small arrow beside it. Click the arrow to choose between a normal push and a force push. A force push rewrites the branch on the remote, so IntelliGit asks you to confirm before it runs, and it uses Git's lease check so a push is refused when the remote moved in a way IntelliGit has not seen. The arrow only appears once the branch has an upstream — there is nothing to overwrite before that.

## [0.32.4] - 2026-09-07

### Added

- Commit messages written by other extensions into VS Code's own Source Control box now show up in IntelliGit's commit box too, and the other way round.

### Changed

- Loading your last commit message now also keeps it after a window reload.

### Fixed

- In the full workbench, a selected branch is highlighted from its own name instead of across the whole column, and a selected commit keeps a little space between the highlight and its message.

## [0.32.3] - 2026-09-07

### Changed

- The full workbench hides the repository column when only one repository is available, giving the remaining panes more room. Multi-repository selection and saved pane widths are preserved.
- Commit controls, tabs, diff views, and merge screens have quieter surfaces, clearer spacing, and more visible keyboard focus. Merge actions and filenames fit better in narrow layouts, and reduced-motion preferences remain respected.

### Fixed

- Restored the **Undock...** toolbar button in both IntelliGit Graph views, including when the sidebar Graph is moved into the bottom panel opened with VS Code's existing **Ctrl+J** shortcut (**Cmd+J** on macOS). The button offers **Undock in Editor Tab** and **Undock in New Window**. The existing `intelligit.undockableWindowButtonVisability` setting defaults to `true`; set it to `false` to hide the button. Both standard and color icons are supported.

## [0.32.2] - 2026-09-06

### Added

- You can now make the Author and Date columns in the commit list wider or narrower. Drag the small grip on the left edge of a column heading. A blue line follows your drag so you can see where the column will end. Double-click the grip to go back to the default width, or focus it and use the left and right arrow keys. IntelliGit remembers your widths.
- A new `intelligit.timeFormat` setting shows commit times on a 24-hour clock (14:30 instead of 2:30 PM). The 12-hour clock stays the default. Reload the window after changing it.

## [0.32.1] - 2026-09-05

### Changed

- The default undocked layout gives commit history more room, even after resizing or reopening the window. Saved pane sizes still work as before.
- The commit message box is larger and has a clear label. The Generate button now sits above the writing area.
- Commit and Apply stand out as the main actions. Push and Pop use a quieter style.
- Search boxes, toolbars and section headings have more consistent spacing. Search hints and keyboard focus are easier to see across themes.
- Commit messages and branch or tag labels get more room before author and date columns appear.
- Tabs and buttons use short animations. Reduced motion settings are respected.

### Fixed

- Old default pane sizes no longer get mistaken for custom sizes when reopening the undocked view.

## [0.32.0] - 2026-09-03

### Added

- Empty lists for changes, stashes and shelves now show a short title and a hint about what to do next.
- Hovered rows, buttons and chevrons change with one short, consistent motion. If your system asks for reduced motion, nothing moves at all.

### Changed

- Loading spinners are gone. The commit details pane shows grey placeholder bars while it loads, and a check that is still running shows a small clock.
- The commit message box now asks "What changed and why?" instead of "Commit Message".
- Menu items and labels use a real ellipsis (…) and arrow (→) in every language.
- Buttons in the merge editor, the diff viewer and the conflicts view are the same height and corner shape as the rest of the product.
- Abort Merge is a quiet red action at the far left of the merge editor footer, and at the bottom of the conflicts view, away from Apply and Merge.
- A commit row lights up softly when you hover it, and a tag badge has a thin ring so it stands out from a branch badge.
- The undocked view no longer paints a lone repository as selected.

### Fixed

- At very narrow widths the merge editor footer wraps its buttons instead of cutting off the last one in German, Spanish and Russian.
- The conflicts view no longer shows an empty folder label for files at the root of the repository.

## [0.31.2] - 2026-08-30

### Fixed

- A selected commit or stash entry now has a clear outline, so you can tell which row is selected in every theme.
- The key hints at the bottom of the merge editor and the shelf conflict editor no longer show stray marks around each key name.
- A file with both staged and unstaged changes now shows one row marked Staged and one marked Unstaged, instead of two rows that looked identical.
- The branch label above the commit list trails off with dots when the panel is too narrow, instead of being cut off at the edge.
- The diff viewer's horizontal scrollbar shows a handle you can grab at narrow widths, and a line now separates the line numbers from the code.
- Disabled Commit and Push buttons keep a visible outline instead of reading as plain grey text.
- The commit details pane no longer says no commit is selected while one is selected and its details are still loading.

## [0.31.1] - 2026-08-30

### Changed

- Editable diffs now refresh half a second after typing instead of one second.
- Unchanged diff blocks are reused across live updates, reducing redraw work in large files.
- Merge conflicts use a softer PyCharm-style dark red derived from the active VS Code theme.

### Fixed

- Editable panes keep their block fills, line numbers and revert arrows while focus moves and the live diff refreshes.
- Selection deletion and horizontal scrolling work without drawing a focus box or snapping the viewport.
- Intermediate live diffs no longer flicker, jump to the last change or repaint unchanged lines below an insertion.
- Repeated blank-line insertions stay attached to the new hunk instead of highlighting the following unchanged lines.

## [0.31.0] - 2026-08-27

### Added

- Each changed block has a revert arrow. Click it to send that block back to the other side.
- An open block re-diffs as you type, so the colours keep up with the edit.
- An edited pane saves itself two seconds after you stop typing.
- A file that exists on one side only now collapses to a single pane, with a marker where the missing side would be.
- Up and down buttons jump to the next and previous change, on Alt+Up and Alt+Down.
- Two buttons in the editor title bar switch a diff between the IntelliGit viewer and VS Code's own.

### Changed

- Diff blocks are painted the same way as the merge editor's.
- Clicking a read-only pane puts a caret where you clicked, and refuses the edit next to it instead of doing nothing.
- One click puts the caret in an editable block. The block keeps its colours while you type, and no longer gets a box drawn around it.
- A diff scrolls until its last line leaves the top of the screen, like a code editor.
- Commits in the pane headers are shown as seven characters instead of forty.
- The revert arrow sits on the pane the change came from, next to that pane's line number, in the same green as the change stripe.

### Removed

- The file path above the toolbar. The tab title and VS Code's breadcrumb bar already name the file.

### Fixed

- Opening a second file from the changed-files list no longer keeps the previous file's scroll position.
- A read-only pane no longer draws a box around itself when you click it.
- An editable diff session is released once instead of twice.

## [0.30.0] - 2026-08-27

### Added

- GitHub commit checks now have a Refresh button that shows when new results are loading, so you can update them without reopening the commit.

### Fixed

- GitHub commit checks now show every check, including commits with lots of checks.
- Finished GitHub workflows no longer stay stuck as "In progress", and the loading spinner stops when the latest checks are complete.

## [0.29.0] - 2026-08-26

### Added

- You can now edit the working-tree side of a diff directly. It is the real file, not a copy, so undo, the dirty marker and saving all behave like a normal editor tab. Double-click a block to edit it, Escape to cancel. Only working-tree sides are editable — a diff between two commits stays read-only.
- Editing works from the keyboard: Tab to a block, Enter or F2 to open it. Blocks have accessible names, and input methods that compose (Chinese, Japanese, Korean) no longer break when the file changes underneath.
- Stash and shelf diffs are editable on the local side, and now show the live file instead of a snapshot taken when the diff opened.
- Find is back. Both diff views enable VS Code's find widget: next and previous, match highlighting, regex and whole-word. Go-to-definition, the minimap and the inline-diff toggle are still missing.
- A stripe beside the scrollbar marks where the changes are, so you can see what is below the fold. Click a mark to jump to it, or use Alt+Down and Alt+Up.

### Changed

- Deletions are red instead of grey, matching PyCharm. The colour stays on the block edge and the changed words rather than washing the whole line, so syntax highlighting stays readable.

## [0.28.1] - 2026-08-26

### Changed

- When the end-to-end tests fail because the Changes panel never appeared, they print a short diagnostic trail. Each line now says which version of the panel's page it came from.

  This does not change the extension. The trail is only printed while the test control channel is on, never in a normal install.

  Why it was needed: every line already had a number, but that number names the view, not the page inside it. VS Code can reload a hidden view's page without rebuilding the view, so every page behind one view shared the same number. That made two different things look identical — the extension answering the live page, and the extension answering a page that no longer exists. Four investigations into the intermittent blank Changes panel could not tell them apart.

  The blank panel is still not fixed. What changes is that the next time it happens, the trail can say which of the two went wrong, which is what picking the right fix needs.

## [0.28.0] - 2026-08-25

### Added

- Added IntelliGit's own side-by-side diff viewer, and routed every read-only diff surface through it: changed files in the Commit panel, a file picked out of a commit in the Graph view, in commit info or in the undocked window, a single file from a stash or from a shelf entry, and comparing the open editor against a branch or a revision. Every one of those previously handed off to VS Code's built-in diff editor, so the extension showed merge conflicts in one visual language — the PyCharm-style panes the merge editor has always used — and every other comparison in another. The renderer behind the merge editor has been extracted into a shared core and the viewer built on top of it, so both surfaces now draw the same panes, the same centre line-number gutters, the same curved connectors between corresponding blocks, and the same Shiki syntax highlighting. The viewer keeps the merge editor's ignore-whitespace and word-highlight toggles, states explicitly when two sides differ only in their trailing newline rather than showing panes that look identical, and refreshes while it is open: saving the file, or moving `HEAD` or the branch a pane is labelled with, re-resolves only the sides that can actually have changed. A stash or shelf side is deliberately frozen when the diff opens, because the position that names it addresses a different object as soon as the list moves, and a refresh that re-ran it would silently swap the pane's subject.
- The size limits the viewer refuses to work above are measured rather than guessed, from a corpus spanning small, typical, large and pathological files: 210,094 bytes and 5,226 lines per side, nine million cells for the line-alignment matrix, and 439,048 bytes for the payload handed to the webview. All four are checked before any diff is computed, because the purpose of such a limit is to refuse the work rather than to survive it. The payload limit is the one no per-side check can stand in for — how large text becomes once serialized depends on what the text contains, and two sides that each pass the byte limit can still carry 420,188 bytes into a 439,048-byte budget with nothing left over.

### Changed

- The built-in diff editor is no longer reachable from any of the surfaces listed above, and there is no setting that brings it back. Showing one diff everywhere is the point of the change rather than a side effect of it, but the cost is real and worth stating plainly: find-in-editor, go-to-definition, the minimap and the inline-diff toggle are affordances of the built-in editor, and the viewer has none of them today. The built-in editor is still opened automatically, exactly as before, for content the viewer will not render — a binary file, one that is not valid UTF-8, a symbolic link, a submodule, a pair over the limits above, or a path present on neither side — so those cases behave as they always did instead of showing empty panes. Whole-stash and whole-shelf overviews are unchanged and still open natively; only single-file comparisons move. Renames are not modelled: a renamed file still appears as a separate deletion and addition, as it did before.

### Fixed

- Fixed the extension re-reading Git on every keystroke. The auto-refresh service subscribed to VS Code's text-document change event without asking whether the document was actually dirty, so typing a single character into any open file scheduled a refresh of the commit panels, the branch list, the worktree list and the merge-conflict badge. None of those can change until a write lands, so each of those refreshes recomputed the answer it already had. An edit still sitting in an unsaved buffer is now ignored, and the refresh runs on the write that follows it.
- Fixed syntax highlighting occasionally colouring part of a line wrongly in the merge editor, and then keeping it wrong for the rest of the session. Shiki's first tokenization against a freshly built grammar can classify identical input differently from every later one — measured over eight identical mounts, `const hd0 = 0;` came back three times with the semicolon swallowed into the number literal and painted as part of it, and five times correctly. Tokenized lines are cached per line, so one cold result stayed wrong until the webview was recreated, and which line happened to be tokenized first varied from run to run, so the damage landed somewhere different each time. A throwaway line is now tokenized once per language before any real one, spending the cold call where nobody sees it.

## [0.27.6] - 2026-08-25

### Fixed

- Fixed restoring the Git index after a commit failing outright on Windows instead of degrading as it was built to. Committing part of a file's changes snapshots the index first and puts it back afterwards, and putting it back creates an `<index>.lock` file exclusively, so that a concurrent `git status` never reads a half-written index. A lock that already exists means another Git process is mid-write, so the restore waits briefly and, if the contention outlasts that, falls back to copying the index directly — getting the user's index back matters more than strict atomicity. Whether the lock already existed was decided by one error code, `EEXIST`, which is what POSIX answers. Windows answers `EPERM` instead whenever the name is *delete-pending* — the state left behind every time Git removes the lock while a handle on it is still open, which is to say after every index write it performs. Read as a fault rather than as contention, that code skipped the wait and the fallback both, so the one path written to degrade gracefully failed outright, on the platform where Git holds that lock most often, and left the index with the commit's temporary unstaging still applied. The decision now uses the same shared check the repository lock uses, which accepts the second code on Windows alone.
- Fixed a repository lock being reported as a permission error rather than waited for, on Windows. The lock is claimed by creating its record exclusively, and a record that already exists means another window holds the lock — which callers recognise in order to wait briefly and retry, since the hold is normally momentary. That condition was recognised by the same POSIX-only error code, so on Windows a lock whose record was delete-pending surfaced as `EPERM: operation not permitted` and every waiting caller was skipped: the operation failed immediately, naming a permission problem that did not exist, instead of retrying and succeeding. Widening the check cannot widen what the lock grants, because every path it opens still ends at the same busy verdict.

## [0.27.5] - 2026-08-23

### Fixed

- Fixed applying a shelf entry failing on Windows for every user. Writing a file back into the working tree opened it with a flag combination — write-only plus truncate, with no create — that libuv turns into a Win32 `TRUNCATE_EXISTING` disposition, and Windows rejects it outright with `EINVAL: invalid argument`. Every one of the thirty-two `EINVAL` failures in the Windows run came from this one call, while the sibling write in the recovery path — same helper, same platform, but creating a file rather than opening an existing one — never failed. The payload is now written to a newly created temporary file and moved into place, so neither flag is involved any more.
- Fixed shelf and recovery writes failing on Windows for every user. Three places asked whether Node *defines* the `O_NOFOLLOW` open flag, which it does everywhere, rather than whether the platform *honours* it, which Windows does not, and `open` rejected the resulting flag word with `EINVAL`. The question is now asked in one place and answered per platform. That flag guards against a symbolic link being swapped in at the instant a file is opened, and returning zero for it on Windows widens that window rather than removing a check: each of those callers already confirms the target is an ordinary file both before and after writing, or creates it exclusively, which refuses to follow a link on its own.
- Closed a window in which applying a shelf entry could write through a symbolic link planted underneath it. The check that the destination is an ordinary file and the write that relies on that check are two separate operations, and a link substituted in between was followed — the repeat check, made after the write, could only report an escape that had already happened. On macOS and Linux an open flag closed that window; Windows does not honour that flag, so there it was never closed at all. The payload is now written to a newly created temporary file beside the destination and moved onto it, because a move replaces whatever sits at the path rather than writing through it, on every platform and without relying on a flag one of them ignores. The replaced file's permissions are carried across, so a file that was executable stays executable.
- Fixed recovery and rollback addressing files by a path Git cannot resolve on Windows. Repository-relative paths were normalised into the platform's own spelling, so on Windows they came back with backslashes and were then handed straight to Git — which addresses paths with forward slashes on every platform, so `blocked\one.txt` resolves to nothing and index lookups and base-blob reads found no entry rather than reporting a problem. The same value is what a rollback names as retained and what the recovery journal is keyed by, so it also has to be spelled the same way for a shelf exported on one platform to import on another. The check that a path does not escape the repository still runs first, against the platform's own spelling, so only the way the result is written down has changed.
- Fixed a Git command that produced more output than allowed being reported as a failure rather than as truncated output. Whether the command had been deliberately stopped was recorded from the result of the stop request, which says whether a signal was *sent* — and that is false once the process is already gone. A second oversized chunk arriving after the first stop had taken effect reset the record, and the command then reported the very termination it had itself asked for as an error. Windows produces exactly that sequence, because terminating a process there does not wait for it to end and the output pipe keeps draining behind it. What the record means is that the stop was requested, which is known without consulting the result at all.
- Fixed a repository lock held by another process being reported as a missing file. When a lock turns out to be busy, its record is moved back where it was found and the caller is told the lock is busy — but that move was allowed to fail loudly, replacing the verdict with whatever the filesystem raised, typically `ENOENT`. Callers recognise the busy error in order to wait and retry, so every one of those recovery paths was skipped and the operation surfaced “no such file” about a lock that was merely in use. The restore is now best-effort, matching the branch beside it, and a record left behind is reclaimed by the existing stale-lock takeover on the next attempt.
- The repository lock's heartbeat now reports a failure to publish its record instead of discarding it. The heartbeat runs on a timer, where a thrown error would take the extension host down, so failures were swallowed — but a heartbeat that stops publishing leaves its timestamp frozen, and a frozen timestamp is exactly what another process reads as an abandoned lock. It takes the lock over, two owners then write to one repository, and nothing anywhere said why. The cause is now logged once per distinct failure rather than at every tick.

### Changed

- The Windows leg of the compatibility check now runs to completion, which it had never done before. Reaching that took fourteen further changes, none of which alter what an installed extension does. The cache that VS Code is unpacked into was being created only as a side effect of a macOS-only step, so on Windows it did not exist and the run ended in setup before a single test executed. The packaged extension's command-line tool is a `.cmd` file, which Node has refused to start without a shell since a 2024 security fix, so the installed-package check produced `spawn EINVAL` for as long as the job has existed. Several tests asserted the wording, the path spelling, or the process-signal behaviour that only POSIX systems produce; two timeouts were sized for the fastest platform rather than the slowest; and the tests whose input Windows cannot represent at all — file permission bits, characters the filesystem rejects — are now skipped there by name rather than failing. Five test teardowns were also routed through the retrying delete this repository already uses for the race where Git keeps writing into the object store after its command has returned. The Windows run now reports the same 4,202 tests as macOS and Linux, forty-five of them skipped as inexpressible on that platform.

## [0.27.4] - 2026-08-23

### Fixed

- Fixed every Shelf operation failing on Windows. Saving a shelf writes each file to a temporary name, renames it into place, and then asks the operating system to flush the containing folder, which is what makes the rename durable if the machine loses power. Windows lets that folder be opened and then refuses to flush it, so the write raised `EPERM: operation not permitted` after the file had already been put in place: the operation reported failure, and saving, restoring and the recovery journal all failed with it. Windows offers no equivalent call — SQLite and LevelDB skip it there for the same reason — so the flush is now skipped on Windows alone and still performed on macOS and Linux, where it works and where leaving it out would risk losing a shelf on an unclean shutdown. This was found the first time the portability check got far enough to run the test suite on Windows: two hundred and six failures, every one of them this.
- Fixed the compatibility check reporting a code-style failure in every file in the repository when it ran on Windows. Line endings were pinned for the visual-test fixtures only, so on Windows — where Git converts to CRLF on checkout by default — the formatter found the whole repository non-conforming: seven hundred and eighty-six files, none of them touched by any change. Line endings are now pinned repository-wide, which matches what is already committed and leaves the binary image baselines alone.
- Fixed the same compatibility check failing on Linux and macOS because it ran a test that drives a real browser without installing one first. The failure named a missing browser executable rather than anything about the code under test, which is exactly what that test is written to say; the browser is now installed before the tests run, the same way the release workflow already does it.

### Changed

- The nightly comparison between the pinned VS Code build and Insiders now compares only the theme tokens this extension actually reads, scanned out of the source rather than kept as a list by hand. The previous rule ignored tokens the newer build had added, which turned out to be a stand-in for the real question and only half an answer: the run on 23 August failed on all four themes over three tokens that were redefined rather than added, and that no file in this extension names. A token nothing reads cannot change how anything renders. Tokens that are read are still reported when they are dropped, when they are given a different value, and now also when the newer build starts declaring one the pinned build did not — that last case changes appearance without anything being removed, because the newly declared value replaces the fallback the extension had been falling back to. The scan fails loudly rather than comparing a suspiciously small set, and refuses outright if it finds a token name assembled from a variable, since such a name cannot be read out of the source and would otherwise leave the comparison unnoticed. This is test infrastructure only — nothing an installed extension does changes.
- Extended the development-only handshake diagnostics so that each webview the extension host exchanges messages with carries its own number. The trace previously named only the channel, which left a request and its answer indistinguishable from a request answered to a different webview — precisely the distinction needed to explain an intermittent failure in which the Commit panel asks to be filled, is answered, and stays empty anyway. Gated on the same development-only flag as the rest of the test control channel: an installed extension records nothing and behaves identically.

## [0.27.3] - 2026-08-22

### Changed

- The nightly comparison between the pinned VS Code build and Insiders now reads the workbench's theme tokens one at a time instead of as a single string, and reports only the tokens the newer build dropped or gave a different value. Upstream adds theme tokens continuously — one night's run added twenty-five and changed two — and comparing the block as one string called every addition a difference, so the check stood red for a week over tokens this extension never reads, which is the same as having no check at all. A token that disappears or changes value underneath a webview can still break it, so those are still reported, and the failure now names just those tokens rather than printing nine hundred identical ones on either side of a truncation limit. The separate staleness check is deliberately unchanged and still compares byte for byte: both of its sides come from the same pinned build, so there an added token does mean the committed fixture needs recapturing. This is test infrastructure only — nothing an installed extension does changes.

## [0.27.2] - 2026-08-20

### Fixed

- Fixed a case where the Commit panel could sit empty indefinitely after asking the extension host for its contents. Which webview owns the panel is decided by reading whether each one is on screen, and a webview VS Code has already destroyed answers that question by raising an error rather than by answering it. That read happened before the surrounding error handling began, so the request was abandoned with nothing posted, nothing logged and no message shown — and every retry was abandoned the same way, which is why the panel stayed blank rather than recovering. A view that can no longer be read now yields the panel to the one actually asking, and a failure at that point is reported rather than silent.

### Changed

- Extended the development-only handshake diagnostics added in 0.27.1 to the extension host's side of the exchange, which is the half that says whether a request from the panel arrived at all. Message types only, never their contents, and gated on the same development-only flag as the rest of the test control channel: an installed extension records nothing and behaves identically.

## [0.27.1] - 2026-08-20

### Changed

- Added development-only diagnostics to the Commit panel's hydration handshake, so an intermittent CI failure in which the panel mounts and is never given anything to show can be told apart from one in which it is answered and fails to display the answer. The counters record how many times the panel asked the extension host to hydrate it and how many messages came back, and they are reported in the end-to-end suite's timeout message. They are gated on the same development-only flag as the rest of the test control channel: an installed extension allocates nothing and carries no global, and no behaviour a user can see changes.

## [0.27.0] - 2026-08-20

### Added

- Added `intelligit.commitCheckState` so the Commit panel's initial file selection is predictable instead of depending on whatever state the webview happened to retain. `noneChecked` is the safe default and matches JetBrains IDEs; `allChecked` selects every changed or untracked file; and `preserveSelection` restores each repository's previous choices. Explicit checks and unchecks survive refreshes while a file remains present, newly discovered files follow the selected policy, removed files are forgotten, and ignored files are never selected. The same repository-scoped behaviour applies to both the docked Commit panel and the undocked commit window; changing the setting takes effect when the webview is recreated or the VS Code window is reloaded.

## [0.26.0] - 2026-08-19

### Added

- Added an "Open Repository" action that opens the repository's page on its forge in the browser. It sits beside sync, fetch, pull and push in both toolbars that carry them — the Graph view's title bar and the Commit panel's tab bar — and is also available from the Command Palette. The remote is read from `origin`, falling back to the first configured remote so forks and mirrors whose only remote is named something else still work. Host detection is by URL shape rather than by hostname, so self-hosted GitLab, Gitea and Bitbucket Server instances are supported alongside the SaaS forges, across the scp-like (`git@host:owner/repo.git`), `ssh://`, `git://` and `https://` remote forms. Credentials embedded in a remote are stripped before anything reaches the browser: a URL cached by a credential helper carries the token in it, and handing that to the browser would write it into history and the referrer chain. An SSH port is dropped rather than carried onto the web URL, where it would address the wrong daemon; an explicit port on an `https://` remote is already a web port and is kept.

### Changed

- Open Repository is now blue and pull is orange, in both toolbars and in the branch menu. The two toolbars paint the same action from different sources — the Commit panel resolves a theme token, the Graph view's title bar can only load a static SVG — so the pair only agrees when the token's hue and the file's hue are the same one. Swapping rather than recolouring keeps the rule that no two actions in a bar share a hue, which pull's blue would otherwise have collided with.

### Fixed

- Stopped the Commit panel's tab labels breaking across two lines when the tab row runs out of width. The row now wraps its Git actions onto their own line instead, so "Stash (2)" stays intact and no action is pushed off the right edge where it cannot be clicked. This was already visible before the Open Repository action existed, in locales whose tab labels are longer than English — Polish renders "Chować na potem" where English renders "Stash".

## [0.25.12] - 2026-08-18

### Security

- Stopped the GitHub commit-check path posting an unredacted error into webview state. The three other providers already strip their stored token from error text before it reaches a snapshot, for the reason their shared normalizer documents: a transport, proxy, or SDK error may echo a request header verbatim, and the error type carries the first 200 bytes of the response body. GitHub did not, so an intercepting proxy whose error page reflects the request would put the user's token into the snapshot and from there into webview state.

### Added

- Added the commit-check badge refresh to the Command Palette. The command was registered but never contributed, which is invisible from the outside — the palette simply does not list it, and nothing fails. It is the only recovery a stuck badge has short of reloading the window, since it drops both the cached snapshots and the per-origin rate-limit buckets. It is now listed in every activation mode, so opening it without a repository explains itself instead of answering "command not found".
- Added a "Sign in" action to a GitHub badge whose session has been rejected. The other three providers already offered one; GitHub posted a bare error, so a revoked session, or a token an organization never authorized for SSO, left a dead-end badge whose only recovery was reloading the window. Sign-out for github.com also stops claiming it cleared a token — deleting a key that was never written succeeds, so the confirmation used to report a sign-out that had not happened while the built-in session stayed live.

### Changed

- Commit-check badges now appear about ten times sooner after a push. Both retry ladders opened at 30 seconds, so a commit whose CI was still pending — the common case immediately after a push — showed nothing for half a minute. They now open at 3 seconds and back off from there, and the pending ladder gained rungs so its total coverage still spans a real CI run.
- A viewport's commit checks are now fetched concurrently. The per-viewport loop awaited each hash in turn, so a 30-row viewport serialized 30 round trips and could never use the shared gate's existing allowance of four concurrent requests per provider origin.
- Providers that advertise their own rate limit are no longer held to the fallback cap of 300 automatic requests an hour. On GitHub that is roughly 6% of a 5000/hour budget, and since each commit costs two REST calls, a few repositories open at once exhausted the self-imposed cap and surfaced a cooldown the real quota was nowhere near. Bitbucket Server parses no quota at all and Bitbucket Cloud reports only a near-limit flag, so for those the cap remains the only guard.

### Fixed

- Fixed a repository switch pinning commit checks to the previous forge. A provider resolution suspended across the switch would complete afterwards and record the previous repository's provider and ref, and because that write also set the resolved flag, every later fetch reused it — querying the old forge with the new repository's commit hashes and caching the answers under the wrong key. Fetching a viewport concurrently is what made this routine rather than rare, since a coordinator previously had at most one resolution in flight at a time.
- Fixed a commit alternating between states polling forever. Per-hash retry bookkeeping reset its attempt counter whenever the snapshot state changed, so a commit flipping between pending and none re-armed the first rung on every transition: a sustained three-second poll, two HTTP calls per tick on GitHub, for as long as the alternation lasted. Reaching it needs no attacker — an intermittently failing GitHub endpoint empties the item list, and the aggregate then reads none for one poll and pending the next.
- Fixed a server's own numbers being able to unbound or park a rate-limit bucket. A reset header of `1e306` seconds is finite but overflows to Infinity once converted to milliseconds, and satisfied "the reset is in the future" forever; a bucket exempt from the cap had no request ceiling at all, leaving a cooldown computed entirely from server-supplied numbers as its only quantity guard; and a cooldown taken literally could park a bucket for a full day. Granting the bypass now requires a reset inside a day, cooldowns clamp to one request window and re-arm from the next response if the provider still wants more, and an exempt bucket's ceiling follows the advertised limit.
- Fixed the GitHub quota bypass being granted on a quota no server ever advertised. The limit, remaining and reset fields are each remembered independently, so a response carrying only a limit and a later one carrying only a remaining and a reset combined into a tuple that lifted the automatic ceiling from 300 requests an hour to the full advertised 5000. The bypass is now judged on a single response's own headers. The reserve cooldown deliberately still reads the remembered fields, because a raised ceiling is a permission and has to be earned outright, while a cooldown is a brake — withholding one from a response that proves the quota is nearly spent, merely because that response omitted the limit header, would fail in the unsafe direction.
- Fixed signing in to a rejected GitHub session reporting success while changing nothing. The recovery asked for an existing session, which returns the very session GitHub had just rejected without prompting, so the user saw "Signed in to github.com." and a badge that failed again for the same reason. It now forces a fresh consent flow.

## [0.25.11] - 2026-08-18

### Fixed

- Fixed the Commit panel coming up permanently blank while the Graph beside it filled in normally. When the panel loads it announces itself, IntelliGit answers with the list of repositories, and the panel keeps re-asking until that answer arrives. IntelliGit sent the answer to whichever panel it had recorded last, rather than to the panel that had just asked. It forgets that record when the view is closed, and the panel can be reloaded without IntelliGit being told — so once the two disagreed, every answer went nowhere. Nothing reported it, because sending to a panel that is not open is an ordinary thing to do and is not treated as a fault, so the panel re-asked for as long as the window stayed open and stayed empty throughout. A panel that has just sent a message is by definition there, so IntelliGit now treats it as the panel to answer whenever it is holding no record of one — while leaving an existing record untouched, so a panel that has since been replaced cannot take answers meant for the one actually on screen.

## [0.25.10] - 2026-08-18

### Fixed

- Published 0.25.9, which was built and then never released. A test covering how IntelliGit writes the marker that names the window currently changing a repository was checking the wrong thing: it identified the marker file by a number the operating system is free to hand out again once a file is gone, and every renewal of the marker releases the previous one. On Linux that number came straight back, so the test's verdict depended on how many renewals happened to fit in the moment it waited — it passed twice and then failed, which stopped the release. It now holds the file open and checks that the renewal leaves it untouched, which is the behaviour that actually matters. Nothing in the extension itself changed between the two versions.

## [0.25.9] - 2026-08-18

### Fixed

- Fixed shelf and repository actions refusing to run — permanently — after a crash left a damaged marker file behind. IntelliGit marks a repository as busy while it is changing it, and clears the mark when it finishes. If the extension died at the exact moment that mark was being rewritten, what it left behind could no longer be read. A mark that cannot be read names no owner, and IntelliGit treated that the same as one belonging to a process still working, so it waited for an owner that was never coming: every later shelf action reported the repository as busy, and no amount of waiting, retrying or reopening the window cleared it. Only deleting the file by hand did. An unreadable mark is now judged by when it was last written, exactly as a readable one is judged by its owner's last sign of life, and is cleared once nothing has touched it for thirty seconds. A mark that has only just appeared is left alone, so this never interrupts a window that has just started working.
- Fixed two windows being able to change the same repository at the same time when one of them stalled. IntelliGit refreshes its busy mark every few seconds, and it used to do that by emptying the file and then writing the new mark into it. A window frozen between those two steps — by a long operation, or by the machine being under load — left the mark empty for as long as the freeze lasted; an empty mark names no owner, so a second window could conclude the first was gone and take the repository over while it was still working. The mark is now written elsewhere and swapped into place complete, so it can never be seen half-written: a stalled window is still recognised as the owner and is left alone. A window that is interrupted before its own mark lands now checks the mark back before it starts, so it cannot go on believing it holds a repository that has since been handed to someone else.
- Fixed a repository being taken over from a window that was in fact still working. Before taking a repository over from a window that appears to have abandoned it, IntelliGit checks that the mark it is about to displace is still the one it examined. That check recognised a mark by its owner alone — and a window keeps the same owner for as long as it runs, so a window that renewed its mark in the moment between the examination and the takeover still looked unchanged and was displaced anyway. Renewing the mark is precisely the sign that the window is alive, and it is now part of what the check compares, so a repository is left alone whenever its owner renews the mark while a takeover is being decided. This could only arise where IntelliGit cannot see for itself whether the owning window is still running — a repository on a network share, or one open on another machine — because everywhere else it asks the system directly.

## [0.25.8] - 2026-08-18

### Fixed

- Fixed the extension stopping altogether when a Git command finishes before it has been given all of its input. Only the command itself was watched for failure, never the channel used to feed it, and a failure on that channel is not one the surrounding code is able to catch — so rather than that single command reporting a problem, everything came to a halt. Nothing is lost by ignoring that particular failure: the command's own exit status and error output already describe what happened. Any other failure to hand over the input is still reported, because a Git command finishes successfully on however much of its input it managed to read — so ignoring those too would have turned a command that ran on half its input into one that appears to have worked.
- Fixed the list of shelves failing outright instead of waiting whenever a shelf operation was already under way. Reading the list does not pass through the queue that shelf changes pass through, so it met a change in progress head-on and gave up at once, and the commit panel quietly showed the shelves it had last seen instead — stale contents, with nothing reported as wrong. A read now waits up to a second for the change to finish instead of giving up at once, and reports the store as busy only if it is still held after that. The wait is kept short on purpose: this read runs as part of the commit panel's periodic refresh, alongside the working-tree status and branch information, so a longer one would hold up everything else on the panel to little benefit.

## [0.25.7] - 2026-08-17

### Fixed

- Fixed a release that is waiting to publish holding up the checks on every change merged after it. The build, the visual suite and the end-to-end suite shared a queue with the publishing step, and because a release is deliberately never interrupted once it starts, anything merged behind one simply waited — in the case that prompted this, for thirteen hours, after which the change queued in between was dropped without reporting a failure. Releases still publish strictly one at a time; they no longer make anything else wait for them.
- Removed the manual approval a release had to be granted before it could publish. It gated nothing that the automated checks above it did not already gate, and an approval nobody clicked was what stalled the queue described above.
- Fixed a release being dropped when two further changes are merged while it is still publishing. Publishing is deliberately done one version at a time, but only a single release could wait its turn: a third merge silently cancelled the one waiting in between. Because the step that decides whether to publish reads the version on the newest commit, a version skipped that way was never reconsidered and simply never shipped — which is how 0.25.2 came to have no release. Up to a hundred releases now wait in line and publish in the order they were merged.

## [0.25.6] - 2026-08-17

### Fixed

- Fixed all four webview views throwing away the result of every message they send. VS Code answers a send three ways — delivered, accepted but not delivered, and failed outright — and each view discarded the answer, so a view that never received what it was sent looked, from the extension's side, exactly like one that did. This is the missing half of the blank commit panel addressed in 0.25.4: that release made the panel keep asking until it gets an answer, but when an answer never came there was no record anywhere of which direction the message was lost in, and the report left behind by a failed run could say only that the panel was empty. A send that does not land is now recorded with the view that sent it and the message that was lost.
- Fixed a failed send to a closed view surfacing as an unhandled promise rejection inside the extension host — a crash report about a message the user never needed to know had a promise behind it. The same send failing on the spot rather than asynchronously could also interrupt whatever the extension was doing at the time, including displacing an error that was in the middle of being reported.

## [0.25.5] - 2026-08-16

### Security

- Updated Vitest to 4.1.10 and esbuild to 0.25.12, closing two advisories that stood against the versions this project had pinned: a critical one where a listening Vitest UI server could be made to read and execute arbitrary files, and one where any website could issue requests to an esbuild development server. Both are development-time only and neither reaches a published extension, but both had been open with no proposal able to fix them — see below for why.
- Fixed Dependabot being unable to propose any dependency update this repository could merge. It was configured for the `npm` ecosystem while every job installs from `bun.lock` with a frozen lockfile, and the npm ecosystem edits `package.json` without writing that lockfile — so each proposal arrived with the two out of step and failed the install before a single test ran. Five open proposals, none of them mergeable by anyone, including the ones that would have closed the advisories above. It now uses the `bun` ecosystem, which updates the manifest and the lockfile together.
- Fixed every GitHub Actions version bump arriving permanently red. A test asserted the exact commit SHAs it was bumping, and Dependabot cannot edit that test in the same pull request, so the cheapest route to a green branch was to stop bumping — the opposite of what pinning is for. The pinning guarantee itself was never what those lines proved and is unchanged: a separate sweep still requires every action reference in the workflow directory to be a full commit SHA. What replaced them asserts instead that `codeql-action/init` and `analyze` remain on one commit, which is the failure an exact SHA could never tell apart from a correct bump.

## [0.25.4] - 2026-08-16

This release also carries everything listed under 0.25.2 and 0.25.3, neither of which ever reached the marketplace — the release-pipeline defect fixed below is the reason, and it would have swallowed this release too.

### Fixed

- Fixed the release pipeline silently skipping every publish. Two defects compounded. Runs were grouped so that a push to `main` cancelled the release still in flight from the previous merge, and a cancelled run reports no failure, shows no red cross and notifies nobody; `main` pushes now queue, while pull-request runs still supersede each other. Worse, the gate that decided whether to release compared `package.json` against the previous commit, which asks "did this commit bump the version" — a question that can never recover from a run that failed to reach it. Once 0.25.2's run failed and 0.25.3's run was cancelled, both bumps were orphaned and every later commit correctly reported "unchanged" and skipped, permanently and silently. The gate now asks whether the current version already has a GitHub Release, so a missed run is repaired by the next commit to land rather than stranding the release for good.
- Hardened that same self-healing path against republishing a version that already shipped. A run that reached a marketplace but died before creating its GitHub Release looks, to the gate above, exactly like one that never published at all — and the repair would then upload freshly rebuilt bytes under a version someone has already installed. Publishing now refuses that case and says which half already shipped, so a partial release fails loudly and is recovered from its original artifact instead of being quietly replaced.
- Fixed the commit panel intermittently rendering nothing at all. The panel's only route to content is a single `ready` message answered by a single repository list, and neither leg is acknowledged — VS Code drops messages to a webview that is not live, and its API contract states that even a successful send does not mean the message was received. One dropped message in either direction therefore left the panel permanently blank: React mounted, no repositories, no empty state, no error and nothing to retry it. The request is now repeated for as long as it goes unanswered, quickly at first and then as a slow heartbeat, and stops the moment the host replies — including when the reply is an empty repository list. It does not give up: a panel that stops asking has no other way back to content, because the messages sent when a view becomes visible again carry the working tree but never the repository list the panel is waiting for. Each request is numbered so the host can answer a repeat from state it already holds instead of repeating the startup Git reads, which is what makes waiting indefinitely affordable.
- Fixed the commit panel losing its state every time it was hidden, for workspaces that gained their first repository after startup. `retainContextWhenHidden` is fixed when a view is registered and cannot be added afterwards, and only one of the activation paths that register the panel was passing it.
- Fixed the end-to-end gate that guards a release running only after the merge that needed guarding. The job the release chain waits on was restricted to `main`, so it reported "skipping" on every pull request and first executed once the change was already in — which is how a green pull request was followed by a red `main` and a release that never went out. It now runs on pull requests against `main` as well, and the second workflow that had been running the identical suite in parallel without gating anything was narrowed to the pull requests this one does not see, so the same suite no longer runs twice per event.
- Fixed that gate itself failing intermittently on a race rather than on a defect. Toggling the editor panel open starts a terminal, which takes keyboard focus a moment later, and VS Code dismisses the command palette whenever it loses focus — so the palette could disappear with its filtered command list already on screen, leaving the test driving an element that was still present and no longer visible until it timed out. Driving the palette now re-opens it and starts over when it goes away, bounded, instead of waiting out an element that is never coming back.

## [0.25.3] - 2026-08-16

### Fixed

- Fixed the merge editor's and shelf conflict editor's hunk action arrow still clipping at the top and bottom, where an action row sits flush against the top of a scrolling area. Raising the button to 24px in 0.25.0 was not enough: a text range's client rectangle is the font box, not the line box, so a 22.5px glyph measured 29px tall and kept overhanging its button. The glyph is now sized so its font box fits inside the button on any font. The recurrence was invisible until the test fixtures were pinned to the container platform — `--vscode-editor-font-family` resolves to Menlo on macOS and Droid Sans Mono on Linux, and the two platforms' row metrics differ enough to hide it.

### Added

- Added release-package verification, SHA-256 artifacts, dual-version installed-package smoke coverage, and a weekly cross-platform installed-package portability sweep.
- Added a nightly staleness sweep over the committed VS Code host fixtures, one pinned editor launch per fixture, so drift in what those fixtures record surfaces on its own rather than as an unexplained failure somewhere downstream. It reports through the same single aggregated nightly issue.

### Security

- Added least-privilege CodeQL and dependency-review workflows, provenance attestation for the exact release VSIX, and Dependabot coverage for root Bun dependencies.
- A release published through the `skip_e2e_gate` override now records that override on the created GitHub Release itself. Recovery refuses to replace an existing release or marketplace version with rebuilt bytes, preventing one version from naming different packages across destinations.
- Every GitHub Actions reference in every workflow is now held to a full commit SHA, and a checkout may leave the workflow token in `.git/config` only in the job that pushes the release tag, by a guard that reads the workflow directory rather than a list of remembered files. The nightly staleness job above had reintroduced both — a floating tag and a persisted credential — because the controls were applied by sweep and nothing enforced them.

## [0.25.2] - 2026-08-15

### Added

- Added an end-to-end suite that exercises the mutating git operations — staging, committing, branching, shelving, conflict resolution — against a seeded fixture repository inside the same digest-pinned Linux container the visual suite uses. Each flow is checked against git itself rather than against the UI's own report, so a panel that renders the right thing after doing the wrong thing still fails. A small, high-value set runs on every pull request and gates releases; the full sweep runs nightly, sharded, with a single aggregated failure report that reuses the issue it already opened instead of filing one per shard per night.
- Added a non-gating nightly run against VS Code Insiders, so an upcoming change to the editor surfaces here before it reaches a release.

### Fixed

- Fixed the extension's development-only E2E control channel losing any request that arrived before its watcher attached. Filesystem events were being relied on as the delivery guarantee rather than as an optimisation; delivery is now reconciled by polling, requests already present at activation are drained, and a readiness marker gives clients something to wait on instead of an unexplained timeout.
- Fixed an unreadable request on that channel being discarded with nothing written to the host log, which left the caller with a timeout and no stated reason for it. The report withholds the request body, which can carry a secret value, and is emitted once per request rather than once per poll.

## [0.25.1] - 2026-08-15

### Fixed

- Selecting a commit posted its detail to the webview twice: once raw, then again unconditionally once asynchronous icon-theme decoration settled. With no icon resolver attached, or whenever decoration changed nothing, that second message was byte-identical to the first and the pane re-rendered for nothing. The follow-up post is now sent only when the fully-built outgoing payload actually differs. The comparison is deliberately made on the payload rather than on the decoration result, because awaiting the icon theme can populate folder-icon and icon-font data for the first time between the two posts, and a guard keyed on "did decoration change the commit detail" would have silently dropped that legitimately new data. The first post to a given webview is always sent, so a restored view can never render empty.

## [0.25.0] - 2026-08-15

### Added

- Added an automated visual regression suite that renders the commit panel, commit graph, merge editor, shelf conflict editor and undocked views against Dark Modern, Light Modern, High Contrast Black and High Contrast Light, at both a 320px and a 1200px viewport, and checks each one for clipped text, sub-4.5:1 contrast and missing accessible names. It runs inside a Linux container pinned by image digest so a rendering difference between a contributor's machine and CI cannot pass as a product change, and it gates releases. Every fix listed below was found by it.
- Added a 12-locale sweep across the same screens, which renders the localized UI and fails on text that only clips once translated — the class of defect that is invisible in English.

### Fixed

- Fixed secondary, added and deleted text falling below the WCAG 4.5:1 contrast floor on selected and high-contrast rows throughout the commit panel, commit graph, merge editor and conflict session. Each token is now mixed toward the host foreground far enough to clear the floor while keeping its semantic hue.
- Fixed muted, added and deleted text rendering as an unreadable hardcoded colour in High Contrast Black and High Contrast Light. VS Code emits a CSS variable only for colours the active theme defines, so a `var(--vscode-…, #literal)` fallback made the literal the real value in exactly the themes that most need contrast.
- Fixed the merge editor's line-number gutter falling below the contrast floor where it sits on top of the conflict and deleted-block ribbons, which tint the background the gutter colour was chosen against.
- Fixed the commit row's message collapsing to zero width with no ellipsis and no other signal in narrow panels, because the message cell absorbed the entire width deficit from siblings that could not shrink. The date and author columns are now dropped as the panel narrows, and the message keeps a minimum width.
- Fixed the undocked commit graph rendering all five panes at unusable widths at any viewport instead of dropping the lowest-priority pane, so a 320px viewport now keeps the commit list readable rather than collapsing it.
- Fixed the merge editor and commit panel toolbars being unable to wrap, which cut the labels off `Continue Rebase`, `Abort Rebase` and three merge-editor buttons at narrow widths.
- Fixed merge editor and shelf conflict editor buttons clipping their labels in German, Spanish, French, Japanese, Korean, Polish, Brazilian and European Portuguese, and Russian. The toolbar and footer groups were pinned against shrinking, so the wrap that was supposed to handle overflow could never engage.
- Fixed the conflict table's "theirs" column cutting branch names and paths with no ellipsis and no tooltip. Header and data cells now truncate visibly and carry the full text as a tooltip.
- Fixed the hunk action arrow being clipped at the top and bottom in every theme, where a 22.5px glyph was rendered inside a 20px-tall button.
- Fixed the pane divider moving further than the pointer on scaled displays, because the drag delta was applied in preference space while the user drags in rendered space.
- Fixed the branch sidebar's section headers cutting their names off with no ellipsis and no tooltip in Spanish, Polish, Brazilian and European Portuguese, and Russian, where `Worktrees` becomes a name two to three times its English length. The header label could not shrink at all, so the branch column narrowing on a 320px viewport removed the end of the word outright; it now truncates visibly and carries the full name as a tooltip.
- Fixed the published extension shipping the `.codebase-memory` directory, removing about 1 MB from the package.
- Fixed the published extension shipping GitNexus's `graphify-out` analysis directory. Version 0.24.3 carried 12 of its files, `graph.json` alone being 8.7 MB, which took the unpacked package from 6.3 MB to 15.8 MB.

### Security

- The packaging guard that keeps E2E control-channel commands out of the published manifest is now actually run in CI, as the `verify:manifest` build step. It previously existed with no callers.

## [0.24.3] - 2026-08-14

### Fixed

- The shelf conflict editor showed English regardless of the configured display language: its window title, the "shelf conflict changed while this editor was open" prompt, and that prompt's two buttons. All five strings are now translated across the twelve shipped locales.

### Security

- The extension bundle now also carries the webview-capture boundary the automated UI tests record through. It is inert in every published install, gated by the same three-gate check as the control channel: with the gate off, each host receives its own webview object back unchanged and identity-equal, and no capture buffer is allocated. Captured messages are held in memory only and are never logged, because a captured message can carry real repository data.

## [0.24.2] - 2026-08-14

### Security

- The extension bundle now carries an end-to-end control channel used only by the automated UI tests. It is inert in every published install: it activates only when all three of `ExtensionMode.Development`, `INTELLIGIT_E2E=1`, and a writable channel directory hold at once, and a released extension never runs in development mode. It answers only an explicit allowlist of keys — anything unlisted is rejected rather than passed through — and it reports secrets as presence and digest, never as values.

## [0.24.1] - 2026-08-13

### Security

- The E2E container image now installs Bun from a checksummed release artifact instead of piping a remote installer into a shell. That image gates releases, and the toolchain it produces is then handed a read-write mount of the checkout and the build caches, so an unverified install script was running inside the build whose success is a precondition for publishing.

## [0.24.0] - 2026-08-04

### Added

- Added an opt-out marketplace rating prompt that appears at most three times, only after 30 successful commits or pushes across 5 active days and 14 days since install, and never again once answered. Ratings route to the VS Marketplace on official VS Code builds and to Open VSX everywhere else, controlled by `intelligit.reviewPrompt.enabled`.
- Added `IntelliGit: Show Review Prompt Card`, which renders the rating card directly in the commit graph with no usage gating and no notification fallback, and says so plainly when no graph view is open to host it.
- Added `IntelliGit: Reset Review Prompt State`, which clears the recorded rating decision and the usage counters behind it on the current machine after a modal confirmation, either back to a fresh install or armed so the next successful commit asks. It never changes a rating already published to a marketplace.

### Fixed

- Fixed the repository lock treating an unrecognized process-liveness errno as proof that the owning window had exited, which could let a second window take over a lock that was still held.
- Fixed the shelf health banner and the shelf tab's warning count falling back to the editor background for their text colour, which rendered them as near-invisible light text on the pale warning band used by light themes.
- Fixed the sidebar Graph view offering to host the rating card it cannot render, which swallowed the request instead of letting the notification take over.
- Fixed the Git success hook reading the subcommand from the first argument, so every commit made with files selected in the Changes panel — which prepends a global option — went uncounted, and the usage gating behind the rating prompt could never advance.

### Changed

- The rating prompt now appears as a centered card in the commit graph rather than as a notification, with a five-star control that opens the marketplace review page on the star click itself for a high rating and asks a low one whether to send feedback instead — the marketplace link stays available either way. The notification is still used whenever no graph view is on screen, and the gating, the three-ask cap and the never-ask-again guarantee are unchanged.

## [0.23.0] - 2026-08-02

### Added

- Added PyCharm-style `Interactively Rebase from Here...` on commit graph entries, opening a dialog that lists the offered range oldest-first with per-commit pick, reword, squash, fixup, and drop actions, button and drag-and-drop reordering, reword and squash message prefill, a warning when the range contains pushed commits, and blocked submission while any reword or squash message is blank.
- Added a standalone interactive-rebase editor helper shipped as `dist/interactive-rebase-editor-helper.cjs`, which Git executes as `GIT_SEQUENCE_EDITOR` and `GIT_EDITOR` to install the generated todo and inject prepared messages, consuming each message exactly once and refusing with a machine-readable reason whenever the live rebase state does not match the submitting session.
- Added persisted rebase sessions reconciled against the repository on reload, classified as owned, discardable, or ambiguous with an explicit reason, defaulting to ambiguous whenever a Git probe fails, and leaving a rebase started outside IntelliGit visible but undriven.
- Added a post-rebase force-push offer for branches whose pushed commits were rewritten, retained across reloads while the rewritten head is still current, and dismissible from the notification.

### Changed

- Aligned the docked and undocked commit panels on one shared operation snapshot, so both surfaces derive their rebase controls and operation fence from the same host-side state instead of duplicating the derivation.

### Fixed

- Fixed abort dispatch running the wrong Git command after a completed rebase left `REBASE_HEAD` behind. Abort now dispatches on a single classification of the active operation rather than probing markers independently, so aborting a genuine merge conflict no longer fails with `fatal: no rebase in progress` and leaves the merge unresolved.
- Fixed 73 host-side messages that were shipping in English for every locale. They were wrapped for translation but never added to the English catalog the translation pipeline reads, so no locale ever received them; they are now catalogued and translated into all 11 supported locales.

## [0.22.0] - 2026-07-30

### Added

- Added GitHub Copilot commit-message generation to the docked and undocked Commit panels, with localized sparkle and stop controls, live streaming, cancellation, and support for normal, amend, and first-commit workflows.
- Added repository-aware prompt context from checked-file diffs, recent commit subjects, and `github.copilot.chat.commitMessageGeneration.instructions`, including bounded text and file instructions.

### Changed

- Limited Copilot input to host-validated checked paths and bounded diff acquisition, with support for tracked, untracked, deleted, renamed, symlink, special-character, SHA-1, and SHA-256 repository changes.
- Coordinated generation per repository across docked and undocked panels, preserving drafts after cancellation or errors and preventing generation from interleaving with commits and whole-index Git operations.

### Fixed

- Ensured Commit panel commits include exactly the checked changes while preserving staged-but-unchecked content, checked renames, literal paths, zero-path amend behavior, and whole-index operation semantics.
- Rejected unexpected non-zero Git exits even when stderr is empty, preventing failed Git operations from being reported as successful.

## [0.21.2] - 2026-07-28

### Changed

- Made the undocked repository/worktree selector a persisted, keyboard-accessible resizable column, and moved Dock into the existing Commit toolbar.

### Fixed

- Removed the redundant undocked IntelliGit header row and restored the worktree header icon and color.

## [0.21.1] - 2026-07-26

### Fixed

- Aligned multi-repository Commit, Stash, and Shelf sections with the repository chevron and matching inner tree guides.
- Unified expanded repository headers, tab strips, and toolbars with their content-panel background.

## [0.21.0] - 2026-07-26

### Changed

- Consolidated duplicated webview UI internals into shared components: one file-tree renderer (rows, folders, indent guides, tri-state checkboxes, drag wiring, keyboard handling) plus shared section headers, checkboxes, and toolbar icon buttons now serve the Commit, Stash, Shelf, and Commit Details panels. Rendered UI is unchanged and was verified byte-for-byte; commit-panel folder rows may carry different auto-generated style class names with identical computed styles.

## [0.20.0] - 2026-07-24

### Added

- Added separate patch-based Shelve workflows in the Commit panel and Command Palette, including flattened and exact-state restore modes, patch import/export, and recovery-aware shelf storage.
- Documented Shelve parity QA and security boundaries, including plaintext local storage, labeled IntelliGit extensions, and lossy flattened `.patch` exports.

## [0.19.1] - 2026-07-23

### Fixed

- Added optional `intelligit.clearLastCommit` setting (default `true`) to clear commit-message drafts after successful local commits; set it to `false` to retain drafts, including when a following push fails.

## [0.19.0] - 2026-07-21

### Added

- Added a PyCharm-style stash body with flat stash selection, a lower changed-file pane, keyboard navigation, and accessible resize and focus behavior.
- Added complete stash actions for apply, pop, advanced unstash options, branch restore, drop, clear, and whole-stash diff sessions.

### Fixed

- Included untracked files in stash listings and diffs while preserving absent before and after sides.
- Prevented duplicate stash mutations until the matching repository-scoped operation completes.
- Aligned stash file rows with Commit pane geometry, labeled stashed and local diff sides explicitly, and corrected branch and changed-file tree guides.

## [0.18.4] - 2026-07-20

### Added

- Added the three-pane merge editor screenshot as the first README feature gallery entry.

### Changed

- Updated README product positioning around IntelliGit's JetBrains-style three-pane merge workflow and unified Git workbench.

## [0.18.3] - 2026-07-14

### Changed

- Show progress notifications while deleting, locking, and moving worktrees.

## [0.18.2] - 2026-07-14

### Changed

- Added a versioned pre-push complexity gate backed by the shared ESLint configuration.
- Refactored working-tree parsing, word-diff alignment, webview setup, and icon-theme helpers as the first 20-point complexity-ratchet phase.

## [0.18.1] - 2026-07-13

### Added

- Added soft, mixed, hard, merge, and keep branch reset actions with localized labels and focused coverage.

### Fixed

- Prevented branch rename and deletion actions from targeting branches checked out in another worktree, including bulk deletion preflight.
- Replaced the untracked Python pre-commit pre-push wrapper with a versioned hook path so linked worktrees do not risk index corruption.

## [0.18.0] - 2026-07-13

### Changed

- Aligned merge-editor conflict colors, empty-middle lines, one-sided hunks, gutter measurement, and connector ribbons with PyCharm presentation.
- Added one-sided hunk coverage to the merge-editor preview fixture.

## [0.17.3] - 2026-07-11

### Fixed

- Show the worktree marker only beside the active worktree, remove it from branch rows, and omit the context menu for the active worktree.

## [0.17.2] - 2026-07-11

### Fixed

- Applied bounded, host-scoped commit-check request gates to GitLab, Bitbucket Cloud, and Bitbucket Server / Data Center, honoring provider rate-limit signals without assuming a server quota.
- Safely reset provider request gates after credential changes and ignored stale pre-refresh rate-limit responses so an old token cannot delay requests for a newly authenticated session.

## [0.17.1] - 2026-07-09

### Fixed

- Limited GitHub commit-check loading to exact visible graph rows with bounded pending and current-HEAD retries, preventing idle multi-repository workspaces from exhausting the shared REST quota.
- Cached no-check results across reloads and stopped background requests before GitHub's remaining quota reaches zero.
- Restored last-known multi-repository changed-file counts immediately on startup while fresh Git status scans reconcile the result.

## [0.17.0] - 2026-07-09

### Added

- Shared commit-check caching and in-flight request deduplication across graph, sidebar, and undocked views.
- Persisted terminal commit-check snapshots across window reloads with bounded age and LRU eviction.
- Batched visible commit-check requests from graph webviews to reduce host message bursts.

### Fixed

- Routed GitHub commit-check requests through a shared concurrency and cooldown gate to avoid duplicate rate-limit bursts across views.

## [0.16.1] - 2026-07-09

### Fixed

- Honored GitHub API rate-limit reset headers for commit-check requests, preventing repeated GitHub calls while the account is cooling down.
- Reused in-flight commit-check fetches for the same commit hash to avoid duplicate API calls during webview refresh bursts.

## [0.16.0] - 2026-07-08

### Added

- Added multi-repository workspace support with per-repository commit accordions and an undocked repository selector.

### Changed

- Scoped IntelliGit graph views to the active repository selected from the active editor or undocked repository list.

## [0.15.4] - 2026-07-07

### Changed

- Removed external JetBrains merge-tool configuration and command wiring from the active conflict-resolution flow.
- Updated merge-conflict file actions so the conflict tree offers IntelliGit's merge editor and VS Code's native merge editor as the two resolution paths.
- Pruned stale JetBrains merge-tool localization entries from generated catalogs during localization import.

## [0.15.3] - 2026-07-06

### Fixed

- Kept commit-panel file counts in sync with external file changes by adding repository file watching and a 5-second fallback refresh cadence matching VS Code Git's status throttle.
- Prevented light refreshes from being lost when they arrive during a full-refresh suppression window.
- Updated working-tree files and counts even when stash, branch, or icon metadata refreshes fail.
- Opened stash file diffs as read-only virtual documents instead of editable untitled buffers.

## [0.15.2] - 2026-07-05

### Changed

- Reworked the merge editor so each pane (ours, result, theirs) flows at its natural height instead of padding every hunk to the tallest pane, keeping a shorter change's next line directly beneath it while segment boundaries stay aligned across panes, PyCharm-style.
- Added SVG connector ribbons that link each conflict hunk across the three panes and track the scroll position.

### Fixed

- Aligned conflict connector ribbons with their colored bands by drawing hunk boundary rules as a zero-height inset shadow, so panes stay pixel-aligned as the file is scrolled.
- Removed a per-conflict scroll jitter that occurred when a hunk first scrolled into view under content-visibility virtualization.
- Sized the merge editor scrollbar correctly on the first paint instead of briefly rendering it one viewport too long.

## [0.15.1] - 2026-07-05

### Changed

- Renamed all user-facing "shelve"/"shelf" terminology to "stash" across the commit panel, menus, and messages to match Git's own vocabulary and remove confusion with PyCharm's separate shelve feature.
- Updated localized strings for the stash terminology across all 11 locales (de, es, fr, ja, ko, pl, pt-br, pt-pt, ru, zh-cn, zh-tw).

### Fixed

- Corrected the Squash Commits error message to instruct users to commit, stash, or rollback local changes.

### Notes

- The public command ID `intelligit.fileShelve` is intentionally unchanged so existing user keybindings keep working; only its display title was updated to "Stash Changes".

## [0.15.0] - 2026-07-05

### Added

- Added a commit-panel Abort Merge action that is visible only while unresolved merge-conflict files are present.
- Added a local merge-editor preview command for visual validation of merge editor changes.

### Changed

- Reworked the merge editor diff pipeline to group conflicts more like PyCharm/IntelliJ, using base-anchored line comparison, weighted important-line matching, gap re-diffing, and chunk-boundary cleanup.
- Updated the merge editor to render PyCharm-style contiguous hunks, synchronized horizontal scrolling, and simplified in-hunk controls.
- Tuned merge editor conflict and word-highlight colors to the requested PyCharm-style palette.

### Fixed

- Colored only the changed rows inside merge conflicts instead of expanding the color zone across filler lines used to align panes.
- Kept merge editor conflict backgrounds and word highlights spanning horizontally scrolled content.
- Refreshed the commit panel, commit graph, and conflict views after aborting a merge from the commit panel.

## [0.14.11] - 2026-07-02

### Added

- Added commit-panel view options for grouping files by directory and showing ignored files on demand.

### Changed

- Render ignored files as read-only commit-panel entries without selection checkboxes.
- Limit ignored-file context menus to Delete and Refresh, and remove the old Show History file action pending a rebuilt history workflow.

### Fixed

- Prevented the Show Ignored Files view option from hanging on large ignored directories by listing ignored directories instead of every ignored file.

## [0.14.10] - 2026-07-01

### Fixed

- Stopped automatic GitHub commit-check fetches from opening the VS Code GitHub sign-in prompt; IntelliGit now uses an existing GitHub session silently and refreshes commit-check badges when the GitHub session changes.

## [0.14.9] - 2026-06-30

### Changed

- Documented the Undock workflow in the README feature gallery.

### Fixed

- Defaulted new remote publication from local `master` to remote `main`.

## [0.14.8] - 2026-06-30

### Changed

- Moved the branch `Create Worktree` context-menu action to the bottom of the branch menu.
- Reused the commit-panel pull and push glyphs for branch update and push menu actions.

## [0.14.7] - 2026-06-30

### Changed

- Expanded the README with a screenshot-led feature gallery covering the commit panel, shelf workflow, commit graph, branch and commit actions, CI checks, unified workbench, and publish flow.
- Reduced the tall commit-panel and shelf screenshots so the README gallery scans better without overwhelming surrounding feature copy.

## [0.14.6] - 2026-06-29

### Added

- Added Bitbucket Cloud and Bitbucket Server / Data Center choices to the first-publish repository creation flow, so new remotes can be created from the same publish path as GitHub and GitLab.

### Changed

- Matched the graph toolbar fetch, pull, push, and sync icons to the commit-panel Git action icon set, including the colored icon-theme variants.

### Fixed

- Allowed push and publish actions to run when the working tree has uncommitted changes, while keeping the dirty-tree warning for pull and sync operations that can merge remote changes into local work.
- Kept Git warning and error notifications manually dismissible instead of auto-closing the dirty-tree warning after a timeout.
- Preserved the selected commit and Changed Files detail pane across graph refreshes when the selected commit is still present in the refreshed list.
- Hardened branch ordering by validating remote default-branch symrefs while preserving default-branch pinning and current `codex/...` branch ordering.
- Used the computed branch name as the publish prompt default while keeping the branch-name prompt at the end of the repository creation flow.
- Kept the push button disabled only for actual non-pushable states, not simply because the working tree is dirty.

## [0.14.5] - 2026-06-27

### Fixed

- Pinned default local and remote branches at the top of the branch tree while keeping current `codex/...` branches first inside their folder and sorting the rest by latest branch-tip date.
- Blocked push, pull, sync, and publish actions when the working tree has uncommitted changes, with the IDE-style warning while leaving fetch available.
- Moved the published branch-name prompt to the end of the create-repository prompt flow and right-aligned the commit-panel Git operation buttons.

## [0.14.4] - 2026-06-27

### Changed

- Cleared the Performance tier of read-only react-doctor warnings by documenting deliberate sequential async flows, small parser/theme transforms, cached `Intl.PluralRules` allocation, and commit-graph lane lookups with narrow inline suppressions.
- Hoisted the `BranchColumn` default `worktrees` array to a stable module constant and simplified commit-ref parsing with a single pass, preserving existing webview behavior while removing the remaining performance diagnostics.

## [0.14.3] - 2026-06-27

### Changed

- Cleared the Maintainability tier of read-only react-doctor warnings by hoisting pure helpers, moving merge-editor line-number helpers and shared icon style constants out of component modules, replacing the remaining host-side barrel import with a direct import, and documenting deliberate false positives with narrow inline suppressions.

### Fixed

- Documented the commit-check visibility polling and commit-graph message subscription as intentional effect patterns so react-doctor no longer reports Bugs-tier false positives while preserving the existing dependency arrays and webview message behavior.

## [0.14.2] - 2026-06-27

### Fixed

- Cleared the Accessibility tier of read-only react-doctor warnings in the webviews by making commit graph and undocked splitters keyboard-resizable, adding keyboard activation for commit rows and merge conflict hunks, and replacing context-menu separator markup with a native `<hr>`.
- Documented deliberate scanner false positives for merge-result autofocus, context-menu overlay stacking, and commit refresh feedback with narrow inline suppressions.

### Changed

- Added localized accessible names for resize controls and merge hunks, then regenerated the webview localization catalogs from the localization CSV.

## [0.14.1] - 2026-06-27

### Changed

- Reduced React static-analysis (react-doctor) warning noise across the webviews through a series of zero-behaviour-change refactors. Split six oversized components into focused presentational children and custom hooks: `CommitList` into `CommitListRows`; `FileTree` into `FileTreeEntries` plus the `useFileDrag` drag-and-drop hook; `CommitGraphPanel` into the `useCommitGraphMessages` message-handler hook; `BranchColumn` into `BranchColumnSections`; `ShelfTab` into `ShelfToolbar` and `ShelfStashList`; and the undocked `App` into `UndockedLayout` plus the `useUnifiedMessages` and `useUndockedActions` hooks. No component render output or webview message contract changed; dependency arrays were preserved verbatim during every extraction.
- Migrated `BranchColumn` and `NativeCommitGraph` to the `useReducer` pattern, pruned derived state in `FileTree` and the checked-files hook with `useMemo`, replaced inline style objects with stable constant references, and switched barrel imports to direct module paths to cut needless re-renders and import-cycle warnings.

### Fixed

- Fixed unstable React list keys and sequential-`await` race conditions in the commit-graph view-provider request handling that react-doctor flagged, reducing bug-class warnings from 33 to 5.
- Parallelised the bulk-branch-delete merge-safety preflight (the per-branch `merge-base --is-ancestor` check) and other independent refresh operations with `Promise.all`; the per-branch checks are independent, so deleting many branches no longer serialises them.

### Security

- Replaced `glpat-`-shaped fixture tokens in the GitLab provider tests with scanner-safe sentinel values so secret scanners stop flagging the test data as a leaked credential (test-only; no runtime change).

## [0.14.0] - 2026-06-25

### Added

- Added a GitLab commit-checks provider that reads the GitLab commit-statuses API (`gitlab.com` and self-hosted hosts via the host map), authenticating with the per-host token from SecretStorage and mapping pipeline statuses into the shared check snapshot. Tokens are passed only to the request header and are never written to logs, error messages, or snapshots.
- Added `Sign In to Commit Checks Provider` and `Sign Out of Commit Checks Provider` commands that securely store and clear per-host access tokens in VS Code SecretStorage, laying the groundwork for self-hosted commit-check providers.
- Added a `CredentialStore` that keys tokens by host with case-insensitive (lowercase) normalization so the same host resolves regardless of capitalization.
- Added the `intelligit.commitChecks.hosts` setting that maps self-hosted Git hostnames to a commit-check provider (`gitlab` or `bitbucket-server`), so self-hosted GitLab and Bitbucket Data Center remotes show CI status badges. The map is normalized and passed to both the docked and undocked commit-graph coordinators.
- Added a Bitbucket Cloud commit-checks provider that reads the `bitbucket.org` commit build-statuses API (following pagination up to a bounded page cap), authenticating with the per-host token from SecretStorage as an `Authorization: Bearer` access token. Every returned build status is aggregated (no CI/CD name allowlist, which could otherwise hide a failing Jenkins or SonarCloud run), Bitbucket states map into the shared check snapshot, and the token is passed only to the request header — never written to logs, error messages, or snapshots.
- Added a Bitbucket Server / Data Center commit-checks provider for self-hosted Bitbucket. It has no built-in host and only serves remotes whose host is mapped to `bitbucket-server` in `intelligit.commitChecks.hosts`; it reads the global `/rest/build-status/1.0/commits/<sha>` endpoint (keyed by commit SHA, following the Server `isLastPage`/`nextPageStart` offset pagination up to a bounded page cap so a failing build on a later page is never dropped) with an `Authorization: Bearer` HTTP access token, rejects plaintext `http://` remotes (SSRF guard), aggregates every build status without a name allowlist, and never writes the token to logs, error messages, or snapshots. The shared Bitbucket row-to-item and state mapping is extracted into one module so Cloud and Data Center cannot drift.
- Added `intelligit.commitChecks.enabled` (turn the whole badge feature off), `intelligit.commitChecks.providers` (per-provider `github`/`gitlab`/`bitbucket-cloud`/`bitbucket-server` toggles), and `intelligit.commitChecks.ciCdFilter` (override which check names count as CI/CD) settings. All are read once at activation and take effect after a window reload; an invalid or unsafe `ciCdFilter` regex falls back to the built-in pattern and shows a one-time warning. A disabled provider yields no badge for its remote and does not fall through to a secondary remote's enabled provider, and a disabled feature renders no badge button at all (no network calls).
- Added a host-targeted `Sign in` button inside the commit-checks badge popover. When a check is `unavailable` only because a token is missing or was rejected (401/403) for a known host, the popover offers a sign-in action that prompts for that exact host's token without re-asking which host — after sign-in the badge re-fetches without a window reload.

### Changed

- Refactored commit checks into a provider seam (`CommitChecksProvider`) and a `CommitChecksCoordinator` that resolves the matching provider per request and caches snapshots by commit hash, re-fetching pending and no-result states until they settle. GitHub, GitLab, Bitbucket Cloud, and Bitbucket Server / Data Center are all active providers behind the seam.
- Made the commit-checks "unavailable" summary provider-agnostic (`Checks unavailable` instead of `GitHub checks unavailable`) so the badge reads correctly for non-GitHub remotes.
- Renamed the badge popover title from `GitHub Commit Checks` to `Commit Checks` now that GitLab, Bitbucket Cloud, and Bitbucket Server are all supported.
- Bounded commit-check re-fetching with a coordinator TTL (15s): `pending`, `none`, and recoverable `unavailable` snapshots are served from cache within the TTL so scrolling and re-renders no longer re-hit a host on every poll, while the 15s graph poll still re-fetches once the TTL elapses. This is a throttle ("at most one request per TTL"), not server-`Retry-After` handling — a transient HTTP 429 auto-recovers after the TTL rather than wedging the badge. Terminal `success`/`failure` snapshots are still cached indefinitely.

### Fixed

- Changed the GitLab provider to return an `unavailable` snapshot with a sign-in hint (instead of a hidden `none`) when no token is stored for the host, so the badge invites authentication rather than disappearing. Sign-in and sign-out now clear the commit-check cache and refresh the graphs (via the new `intelligit.commitChecks.refreshBadges` command) so the badge recovers without a window reload.
- Required the `https:` scheme when parsing the HTTPS form of a GitLab remote URL, so a plaintext `http://` remote can never be queried (SSRF guard).
- Made the webview re-request a recoverable `unavailable` badge (token-missing or a transient host error) on the next graph poll instead of treating it as terminal, so the coordinator TTL recovery and a fresh sign-in are actually reflected without a manual refresh.

### Tests

- Added unit coverage for the GitLab provider (remote-URL parsing including non-`https` scheme rejection, request construction, status mapping, aggregate state, missing-token `unavailable` behavior, and token non-leakage across error paths), the credential store (host normalization, case-insensitivity, missing-host validation), the host-map config normalizer, the auth commands (sign-in/out flows, host validation, storage-failure handling), and the coordinator/provider seam; added view-provider integration tests that route a configured self-hosted GitLab remote through the real coordinator end-to-end.
- Added unit coverage for the Bitbucket Cloud provider (remote-URL parsing including non-`https` scheme rejection and the single fixed host, request construction against the `api.bitbucket.org` host, `Authorization: Bearer` header carrying the stored token verbatim even when it contains a colon, pagination including the page cap, the full Bitbucket state-mapping table, aggregate state, the no-allowlist guarantee that a failing non-keyword tool such as Jenkins still reports `failure`, empty/malformed-response handling, missing-token `unavailable` behavior, and token redaction when a transport error echoes the token verbatim).
- Added unit coverage for the Bitbucket Server / Data Center provider (remote-URL parsing across `https`, `ssh://`, and SCP forms with `http://` rejection, `/scm/` prefix stripping, and host normalization; host-map-gated `match` so the same remote only routes when its host maps to `bitbucket-server`; request construction against the global `https://<host>/rest/build-status/1.0/commits/<sha>` endpoint with the `Authorization: Bearer` token carried verbatim; offset pagination across multiple pages including the page cap and the single-page short-circuit; state mapping, aggregate state, the no-allowlist guarantee, empty/malformed-response handling, missing-token `unavailable` behavior, a network-timeout path, and token non-leakage including redaction); added coordinator tests that a `bitbucket-server`-mapped host selects this provider while an unmapped host does not, and a manifest test asserting the `intelligit.commitChecks.hosts` setting enum offers every host-configurable provider id (`gitlab`, `bitbucket-server`) while excluding the fixed-host SaaS ones.
- Added unit coverage for the settings normalizer (defaults from undefined/garbage input, unknown provider keys ignored, non-boolean coercion, a valid `ciCdFilter` compiling and an invalid one falling back without throwing while flagging `ciCdFilterInvalid`); coordinator tests with a fake clock for the TTL behavior (cache-served `pending`/`unavailable` within the TTL, re-fetch after it, terminal states cached indefinitely), the feature-disabled gate (no provider calls), and the per-provider hard-stop (a disabled origin provider yields `none` without consulting an enabled upstream remote); `shouldRequestCommitChecks` returning true for the recoverable `unavailable` state; `isCiCdCheckItem` honoring a custom include pattern while always keeping the review-bot exclusion; provider tests that `signInHost` is set only on token-missing/401/403 paths (including a self-hosted host) and unset for generic network errors; the host-aware `signIn` command skipping the host picker when given a host; manifest tests for the three new settings; and webview tests that the popover renders the `Sign in` button only for an `unavailable` snapshot carrying a `signInHost`.

## [0.13.9] - 2026-06-25

### Fixed

- Disabled the Commit action until a non-amend commit has both selected files and a non-empty commit message.
- Increased the default Commit input area height and kept Commit before Push/Publish in the action row.

### Tests

- Added webview regression coverage for whitespace-only commit messages and Commit/Push action order.

## [0.13.8] - 2026-06-24

### Fixed

- Routed Commit panel push actions through the shared publish-aware push flow so unpublished branches open publish behavior consistently.
- Allowed Fetch on unpublished branches while keeping unpublished-repository warnings limited to Pull and Sync.
- Added explicit no-remote guidance for branch push and Push All up to Here actions.
- Removed raw codicon placeholders from timed warning notifications.
- Showed local and upstream branch names together in the Commit area branch indicator.

### Tests

- Added and updated regression coverage for publish-aware push routing, unpublished Fetch behavior, no-remote push messages, codicon stripping, and Commit area branch labels.

## [0.13.7] - 2026-06-24

### Fixed

- Pushed tracked branches to their configured upstream target when local and remote branch names differ.
- Stopped showing the publish-branch notification after commit-only panel flows.
- Removed duplicated branch text from the native Commit header and showed the upstream branch leaf in the Commit area branch indicator.

### Tests

- Added and updated regression coverage for mismatched upstream Push, commit-only publish suppression, Commit header branch display, and Commit area upstream branch rendering.

## [0.13.6] - 2026-06-24

### Added

- Added publish-aware Push behavior that opens the publish branch flow when the current branch has no upstream, with the existing remote branch picker prefilled as `origin/<branch>`.
- Added Commit panel branch context by showing the upstream branch in the native Commit header and the local branch in the Commit area.

### Fixed

- Kept unpublished repository warnings on Fetch, Pull, and Sync while routing Push through publish-and-push behavior.
- Removed the raw `$(warning)` codicon placeholder from the unpublished repository warning text.

### Tests

- Added and updated regression coverage for publish branch defaults, Commit panel Git actions, Commit header branch display, and Commit area branch context.

## [0.13.5] - 2026-06-23

### Added

- Added the `intelligit.undockableWindowButtonVisability` setting, defaulting to `true`, to let users hide the IntelliGit undock button from the graph view title.

### Tests

- Added manifest regression coverage for the undock button visibility setting and view-title condition.

## [0.13.4] - 2026-06-23

### Changed

- Moved Fetch, Pull, Push, and Sync beside the Commit and Stash tabs while keeping the same actions available in the graph header.
- Matched the graph-header Git action icons with the toolbar icon style and increased spacing between the tab-row Git actions.
- Updated the Stash Apply and Pop buttons to use the same primary button style as Commit and Push.
- Refreshed README copy to position IntelliGit as bringing together the best Git features from PyCharm, VS Code, and Visual Studio IDE.

### Tests

- Updated webview integration coverage for the Commit panel tab-row Git actions and outbound messages.

## [0.13.3] - 2026-06-23

### Added

- Added right-aligned Fetch, Pull, Push, and Sync actions to the Commit panel file toolbar while keeping the graph header actions available.

### Tests

- Added webview regression coverage for the Commit panel Git action buttons and outbound messages.

## [0.13.2] - 2026-06-23

### Changed

- Moved Fetch, Pull, Push, and Sync from the Commit toolbar into the graph sidebar branch header so repository transport actions live with branch navigation.

### Fixed

- Wired graph/sidebar and undocked Git action handling through the existing Git operation flow so the moved actions run and refresh consistently across graph surfaces.
- Sent current upstream, ahead/behind, and remote state with graph branch snapshots so sidebar Git action enablement stays accurate.

### Tests

- Updated webview regression coverage for sidebar Git action placement and enablement.

## [0.13.1] - 2026-06-23

### Added

- Added Fetch, Pull, Push, and Sync actions to the Commit view toolbar, with Push enabled only when the current branch has commits ahead of its upstream.

### Changed

- Replaced the Commit and Push button in the Commit area with toolbar Git operations and made the Commit button reflect staged-change readiness.
- Changed non-error information and warning notifications to auto-dismiss after five seconds while keeping error messages permanent.

### Fixed

- Fixed Commit view Collapse All so it also collapses the top-level Changes and Unversioned Files sections.

## [0.13.0] - 2026-06-21

### Added

- Added Phase 0 Git worktree support with typed worktree metadata, a `git worktree list --porcelain -z` parser, and focused parser/integration coverage.
- Added Phase 1 read-only Worktrees view in the IntelliGit sidebar with cached worktree refreshes, localized view title, and native tree-provider coverage.
- Added Phase 2 branch worktree badges, Open Worktree branch action, and checkout guards that open an existing worktree instead of running a failing checkout.
- Added Phase 3 worktree creation from branch actions with path safety checks, remote-branch upstream tracking, and a Worktrees view title command.
- Added Phase 4 safe worktree deletion from the Worktrees view with main/current guards, dirty-worktree confirmation, and no branch deletion side effects.
- Added Phase 5 worktree include-file seeding so configured gitignored files such as `.env` or `.vscode/settings.json` can be copied into newly created worktrees.
- Added Phase 6 advanced worktree operations for lock, unlock, move, prune, and repair with refreshed Worktrees view state.

### Changed

- Moved the Worktrees list into the branch column below Remote branches while preserving sidebar worktree actions for open, delete, lock/unlock, and move from the new context menu.

### Tests

- Added branch-column regression coverage for worktree ordering, row opening, and locked/unlocked worktree context-menu action parity.

## [0.12.1] - 2026-06-21

### Fixed

- Refreshed pending GitHub commit checks for visible commits so rows no longer keep spinning after GitHub Actions completes.

### Tests

- Added regression coverage for pending-check retry behavior in the commit list and provider cache refresh path.

## [0.12.0] - 2026-06-21

### Added

- Added GitHub commit checks to commit graph rows, fetching Checks API runs and legacy commit statuses for visible commits and showing the result in a JetBrains-style popover.

### Changed

- Limited the commit checks popover to CI/CD-style signals such as build, release, guard, security, test, lint, deploy, and workflow checks, excluding review-bot rows such as CodeRabbit and code review statuses.
- Matched commit-check and context-menu popover surfaces to the IntelliGit panel background and centralized commit-check status icons through `react-icons`.

### Fixed

- Kept commit-check popovers inside the viewport so the header remains visible when opened near panel edges.
- Hid the commit-check indicator when GitHub returns no CI/CD checks for a commit.

### Tests

- Added service and webview regression coverage for GitHub check normalization, CI/CD filtering, click-open/outside-close behavior, viewport clamping, empty-check hiding, and visible-commit check requests.

## [0.11.4] - 2026-06-21

### Changed

- Updated the README header to use linked flag-language entries, the IntelliGit logo, tagline, badge row, and an auto-populated version badge sourced from `package.json`.

## [0.11.3] - 2026-06-20

### Changed

- Refreshed the README with clearer IntelliGit product positioning, grounded workflow copy, supported-language visibility, the project logo, marketplace links, setup guidance, and developer documentation links.

## [0.11.2] - 2026-06-18

### Fixed

- Fixed the extension entering no-repository mode when the workspace folder opened in the IDE is a subdirectory of the git root (e.g. opening `/root/client/project2` when `.git` lives at `/root/client`). Commits were blocked in this configuration even though IntelliJ IDE handled it correctly.

### CI

- Added a `workflow_dispatch` trigger to the publish workflow so a deploy silently skipped by GitHub can be re-triggered manually without a version bump (requires repo write access; a `force_publish` input bypasses only the version-change gate while the double-publish guard remains active).
- Added a `guard-no-skip-ci` required status check that scans every PR commit message, PR title, and PR body for CI-skip directives and blocks the merge, preventing a squash merge from carrying a skip token into main and suppressing the push-to-main deploy.

## [0.11.1] - 2026-06-18

### Added

- Added a native three-way merge editor that resolves conflicts directly inside VS Code without requiring an external JetBrains IDE, rendering base, ours, theirs, and an editable result pane in a single host panel.
- Added an editable result pane with IntelliJ-style manual merge editing: accept either side or both, drop a hunk, or type directly into the merged output, with Apply gated until every true conflict is resolved.
- Added token-level auto-resolution that composes non-overlapping intra-line edits from both sides, marking cleanly merged hunks as auto-resolved instead of requiring a manual decision while keeping them overridable.
- Added intra-hunk row alignment that injects spacer rows so equal indexes line up across the three panes, keeping the base, ours, and theirs views height-synchronized.
- Added keyboard-driven conflict resolution, an auto-resolved conflict count, and an overview gutter with per-conflict markers and navigation.
- Added lightweight, theme-colored syntax highlighting for merge code blocks via a single-line tokenizer that classifies comments, strings, keywords, constants, and numbers using VS Code theme variables.
- Added scroll synchronization, memoized render paths, and content-visibility virtualization so large conflicted files stay responsive.

### Changed

- Separated commit-panel drag selection from commit checkboxes and corrected Chromium drag-data handling so range selection no longer toggles staging.
- Reduced branch list and commit graph row spacing for tighter IntelliJ-style density.
- Reorganized the test suite into a domain-categorized directory hierarchy.

### Fixed

- Completed branch delete behavior and reset the cached current-branch upstream flag after branch operations so push-target resolution stays correct.
- Removed a hardcoded filename color so selected and unselected file rows follow theme foreground colors.

### Localized

- Synchronized merge editor strings, including conflict status and the auto-resolved label, across all 12 supported locales and the localization CSV.

### Tests

- Added spec-derived coverage for the syntax tokenizer, token-level auto-merge, and the row-alignment flow with spacer rows and line-number skips, and raised the coverage ratchet in the same change.

## [0.10.0] - 2026-06-07

### Added

- Added bulk branch deletion from branch graph, repository tree, and undocked views with guarded current-branch rejection, merged-branch preflight checks, partial-failure reporting, and focused command/provider coverage.

### Changed

- Refreshed branch and file-state flows so branch actions, commit-file diff requests, and intent-to-add updates keep graph, panel, and repository views synchronized without unnecessary visible refresh indicators.

### Tests

- Added and updated regression coverage for branch bulk-delete command payloads, provider protocols, branch/file refresh wiring, commit panel intent-to-add silent refresh behavior, and GitOps intent-to-add execution.

## [0.9.6] - 2026-06-06

### Added

- Added the TSDoc rollout baseline audit under `docs/tsdocs` with source counts, exported-symbol estimates, documentation block counts, boundary-heavy areas, plugin status, validation script availability, and confirmed phase order.
- Added the IntelliGit TSDoc standard under `docs/tsdocs`, including the standard block template, tag guidance, examples for the major extension areas, and the rule against type repetition.
- Added `eslint-plugin-jsdoc` and `eslint-plugin-tsdoc` with TSDoc syntax validation for extension TypeScript and React webview TypeScript/TSX files, without enabling global required-documentation enforcement.
- Added scoped TSDoc ratchet scaffolding and pilot locked globs for Git executor, shared domain types, shared React menu contracts, and commit graph canvas hook documentation.
- Documented Git operation contracts across status parsing, log/history loading, branch/remotes, staging, rollback, stash, and conflict helpers, then locked `src/git/**/*.ts` into the TSDoc ratchet.
- Documented webview protocol contracts for commit graph, commit info, commit panel, merge-conflict session, and undocked messages, then locked `src/webviews/protocol/**/*.ts` into the TSDoc ratchet.
- Documented service contracts for clone, publish, diff, askpass, Git helpers, JetBrains merge integration, and repository discovery workflows, then locked `src/services/**/*.ts` into the TSDoc ratchet.
- Documented extension activation lifecycle, repository/no-repository startup modes, command registration wiring, view-event forwarding, and disposable ownership, then locked `src/extension.ts` and `src/activation/**/*.ts` into the TSDoc ratchet.
- Documented command handler contracts for branch, commit context, basic commit actions, and history mutations, then locked `src/commands/**/*.ts` into the TSDoc ratchet.
- Documented view provider contracts for commit graph/info/panel, merge-conflict panels, onboarding, undocked views, refresh behavior, message validation, and webview HTML, then locked `src/views/**/*.ts` into the TSDoc ratchet.
- Documented utility, merge conflict parser, and webview i18n support contracts, then locked `src/utils/**/*.ts`, `src/mergeEditor/**/*.ts`, and `src/webviews/i18n/**/*.ts` into the TSDoc ratchet.
- Documented React shared settings, localization, VS Code API, file-tree, branch-column, and commit-list model contracts, then locked `src/webviews/react/shared/**/*.{ts,tsx}`, `src/webviews/react/branch-column/**/*.{ts,tsx}`, and `src/webviews/react/commit-list/**/*.{ts,tsx}` into the TSDoc ratchet.
- Documented commit panel React commit, shelf, file-tree selection, message bridge, and PyCharm-style UI helper contracts, then locked `src/webviews/react/commit-panel/**/*.{ts,tsx}` into the TSDoc ratchet.
- Documented remaining React app, graph, commit-info, merge-conflict session, merge-editor, and undocked layout contracts, then expanded the React TSDoc ratchet to `src/webviews/react/**/*.{ts,tsx}`.
- Closed the source documentation ratchet by replacing the piecemeal extension globs with full `src/**/*.ts` coverage while keeping the separate React TS/TSX ratchet and its presentational-component guard.
- Added long-term TSDoc governance guidance with contributor/reviewer checklists, good/bad comment examples, and stale-documentation maintenance commands.

### Changed

- Linked the TSDoc standard and rollout baseline from the README development documentation.
- Expanded README development documentation with TSDoc contributor and reviewer expectations.

### Fixed

- Pointed the localization CSV tooling, tests, and workflow documentation at `docs/localization/localization_translation_review.csv` so validation uses the current reviewed-translation source path.
- Updated existing comments that mentioned Git upstream refs, credential-bearing URLs, and placeholder examples so they pass TSDoc syntax validation without changing runtime behavior.

### Verification

- Verified the documentation baseline, TSDoc standard placement, release metadata, documentation syntax linting, scoped ratchet pilot enforcement, Git contract ratchet enforcement, protocol contract ratchet enforcement, service contract ratchet enforcement, activation-flow contract ratchet enforcement, command handler contract ratchet enforcement, view-provider contract ratchet enforcement, utility and merge-editor contract ratchet enforcement, commit panel React contract ratchet enforcement, remaining React app contract ratchet enforcement, closed source documentation ratchet enforcement, long-term documentation governance guidance, localization path correction, and repository validation gates for the TSDoc rollout phases.

## [0.9.5] - 2026-06-06

### Fixed

- Reject whitespace-only merge conflict session file paths before accepting either side, while preserving valid filenames that intentionally include leading or trailing spaces.
- Keep the real-Git pathspec magic regression test portable by skipping the invalid filename scenario on Windows.
- Strengthen repository discovery coverage for workspace Git root resolution.
- Exclude local GitNexus code-intelligence metadata from packaged VSIX artifacts.
- Use the checked-out branch name when updating the selected branch, so stale cached branch metadata still takes the current-branch fetch-then-merge path.

### Security

- Replaced machine-specific security scan paths in documentation with placeholders for the repository root, scan directory, scan id, Codex home, plugin directory, and scan artifact root.

### Verification

- Added regression coverage for whitespace-only conflict session paths being ignored without surfacing an error, and preserved coverage for trailing-space conflict filenames.
- Added regression coverage for stale current-branch metadata using the checked-out branch update path.
- Verified platform-safe pathspec behavior, repository discovery resolver expectations, security-doc path cleanup, full project validation, and release package generation.

## [0.9.4] - 2026-06-04

### Changed

- Replaced fictional 90% coverage thresholds with an enforceable coverage floor and wired CI to run `bun run test:coverage` so coverage gates are actually enforced.
- Promoted type-aware async and unsafe-value lint rules to errors, and restored a meaningful cognitive-complexity gate with explicit grandfathered hotspots.
- Split Git history and working-tree parsing into focused helper modules so `GitOps` can delegate pure parsing/planning logic without changing runtime behavior.

### Fixed

- Hardened Git log branch filtering by validating branch refs and passing branch filters after `--end-of-options`.
- Replaced conflict-marker detection with a linear scan so large non-conflicted files avoid regex backtracking risk.
- Excluded local Repowise metadata from packaged VSIX artifacts.

### Security

- Consolidated clone and publish `GIT_ASKPASS` credential plumbing into one shared helper so future credential-handling fixes cannot drift between flows.

### Verification

- Added regression coverage for branch-argument hardening, conflict-marker detection, JetBrains merge service/tool launch paths, diff service file operations, undocked provider protocols, file icon theme resolution, and merge/conflict webview behavior.
- Verified format, lint, strict lint, architecture, React Doctor, typecheck, build, localization validation, localization audit, CSV validation, tests, coverage, production build, package, and VSIX package-content audit.

## [0.9.3] - 2026-06-04

### Added

- Added an `Open in Current Window` action to the clone success prompt so users can open a cloned repository in the existing VS Code window without adding it to a multi-root workspace.

### Localized

- Added localized clone action labels for `Open in Current Window` across the host localization source catalog, locale bundles, and translation review CSV.

### Verification

- Added clone-flow regression coverage for opening a cloned repository in the current window without calling the workspace-folder API.

## [0.9.2] - 2026-06-04

### Added

- Added React Doctor as a repository validation tool with a `bun run react-doctor` script and a non-interactive, offline configuration that fails on error-level diagnostics.
- Added runtime-scoped ESLint quality gates for the extension host, React webviews, Node scripts, and typed TypeScript sources.
- Added React Hooks linting so Rules of Hooks violations fail lint while exhaustive dependency findings start as warnings.
- Added type-aware TypeScript ESLint recommendations with the initial noisy cleanup staged through targeted warning-level rules.
- Added Knip with both report-only and strict validation paths for unused files, exports, dependencies, and devDependencies.
- Added dependency-cruiser with a strict `bun run architecture:check` script for focused architecture validation.
- Added dependency-cruiser rules for unresolved imports, circular dependencies, extension-host/webview boundaries, domain-layer-to-UI boundaries, and webview imports of Node or VS Code runtime APIs.
- Added SonarJS lint rules for selected high-signal code-smell detection, with cognitive complexity starting as a warning at an intentionally high baseline threshold.

### Changed

- Updated the pre-commit validation checklist to run React Doctor and dependency-cruiser alongside format, lint, architecture, typecheck, build, localization, and tests.
- Split ESLint configuration by runtime so extension-host TypeScript, React webviews, Node scripts, and typed TypeScript sources use the correct globals, parser projects, and plugin sets.
- Wired the existing React ESLint plugin safely into the React webview lint path with flat config support and a pinned React version.
- Moved shared webview message protocol types into `src/webviews/protocol` so extension-host code no longer imports React UI modules.
- Moved the refresh coordinator into the views layer because it directly orchestrates view provider refreshes.
- Kept SonarJS code-smell checks warning-level for CI adoption while ensuring the local strict lint gate is already clean.

### Removed

- Removed unused files, exports, and dependencies identified during Knip cleanup.

### Fixed

- Fixed React Doctor error-level findings for conditional hook usage in the branch tracking badge.
- Fixed React Hooks exhaustive-dependency findings that were safe to address in the initial cleanup pass.
- Fixed type-aware TypeScript ESLint findings around async handling, unsafe values, unnecessary assertions, and promise usage.
- Fixed architecture boundary violations by moving shared protocols and refresh coordination to layers that match their runtime responsibilities.
- Enforced host/webview architecture boundaries while preserving message-based communication between the extension host and React webviews.

### Verification

- Verified React Doctor reports zero error-level diagnostics.
- Verified dependency-cruiser reports no architecture violations.
- Verified strict ESLint, strict Knip, typecheck, build, localization validation, localization audit, localization CSV validation, and the full test suite pass.

## [0.9.1] - 2026-06-04

### Fixed

- Updated the current-branch Update flow to fetch the tracked remote first, then merge the tracked remote ref with PyCharm-style Git arguments instead of failing on divergent histories with a fast-forward-only pull.
- Replaced raw divergent-branch Git output with a concise localized error message that removes fetch boilerplate, Git hints, and fatal/internal details.
- Open the Conflicts session when an Update merge produces unresolved conflict files, so merge conflicts enter the existing resolution workflow instead of surfacing as a generic failure.

### Preserved

- Non-current local branches still update through the existing fetch-refspec flow without checking out or merging those branches.

### Localized

- Added the new divergent-branch Update message to the localization source catalog, locale bundles, and translation review CSV.
- Applied reviewed translations for updated host locale bundles: `de`, `es`, `fr`, `ja`, `ko`, `pl`, `pt-br`, `pt-pt`, `ru`, `zh-cn`, and `zh-tw`.

### Verification

- Added regression coverage for current-branch fetch + merge behavior, concise divergence error messaging, and preserved non-current branch update behavior.
- Verified with format, lint, typecheck, build, localization validation, localization audit, CSV validation, and the full test suite.

## [0.9.0] - 2026-06-02

### Added

- Added full extension localization infrastructure across the VS Code manifest, extension host, and React webviews.
- Added localized catalogs for German, Spanish, French, Japanese, Korean, Polish, Portuguese (Brazil), Portuguese (Portugal), Russian, Simplified Chinese, and Traditional Chinese.
- Added VS Code manifest localization via `package.nls.*.json`, including command titles, view titles, configuration labels, configuration descriptions, and enum labels.
- Added extension-host localization via `l10n/bundle.l10n.*.json` for notifications, prompts, progress messages, quick-pick labels, validation errors, Git operation messages, merge-conflict actions, clone/publish/setup flows, and activity-bar badge tooltips.
- Added webview localization via `src/webviews/i18n/*.json` for the commit panel, commit graph, branch menus, changed-file UI, commit detail panel, merge editor, conflict session, onboarding, toolbar labels, empty states, status labels, and context menus.
- Added a single translation review CSV at `docs/localization/localization_translation_review.csv` as the source of truth for all manifest, host, and webview translations.
- Added CSV import and validation tooling so reviewed translations can be imported back into generated catalogs instead of editing every locale JSON file by hand.
- Added localization tests that verify required locale coverage, catalog synchronization, placeholder preservation, plural-category shape, manifest entries, host bundles, and webview bundles.
- Added a hardcoded-string audit for user-facing source code so new English UI strings are caught when they are not routed through `vscode.l10n.t(...)` or webview `t(...)`.
- Added a Git terminology glossary for translators and reviewers so terms such as Git, commit, branch, stash, rebase, remote, worktree, VS Code, JetBrains, and Squash remain consistent across languages.

### Changed

- Converted extension host strings from raw English literals to `vscode.l10n.t(...)`, including user-visible errors, confirmations, progress titles, branch/commit actions, merge conflict commands, and repository setup messages.
- Converted React webview UI strings to the shared webview `t(...)` helper, including placeholder interpolation and plural-aware messages.
- Replaced hardcoded manifest text with `%key%` references backed by `package.nls.json` and locale-specific `package.nls.*.json` files.
- Made the localization workflow reviewable: translators can update one CSV, validate placeholders and required columns, then regenerate all locale catalogs consistently.
- Preserved placeholder tokens such as `{count}`, `{path}`, `{branch}`, `{short}`, `{remote}`, `{remoteBranch}`, and codicon tokens so translated strings do not break runtime interpolation.
- Preserved product and technical terminology where translating it would reduce clarity, including IntelliGit, Git, VS Code, JetBrains product names, command-line flags, URLs, SSH, HTTPS, and common Git operation names.
- Preserved Git jargon intentionally in places where localized VS Code/Git users expect the English term, such as Squash, Rebase, Checkout, commit, branch, and stash.
- Preserved the PyCharm/JetBrains-style UI behavior while only changing string loading and translated display text.
- Preserved the real-time changed-file count refresh work from `main`, including VS Code Git state listeners, background refresh coalescing, activity-bar badge clearing, and the blue refresh indicator during background checks.
- Increased the minimum visible duration of the commit-panel refresh indicator to 600ms so background file-count checks are visible without changing the refresh logic.
- Preserved the branch-scope cherry-pick guard from `main` while keeping the commit context menu localized.

### Fixed

- Fixed the earlier partial-localization state where only manifest metadata was translated while host runtime strings and webview UI still fell back to English.
- Fixed missing non-English host and webview catalogs by generating and validating every supported locale.
- Fixed translation validation gaps so tests now fail when required locale catalogs or CSV rows are missing.
- Fixed machine-translation artifacts that corrupted placeholders or translated placeholder stand-ins instead of preserving the original tokens.
- Fixed several reviewed translation quality issues found during deep scans, including mistranslated Git terms, untranslated Squash labels, Korean hunk/conflict wording, German checkout/rebase wording, French JetBrains merge-tool wording, and merge-session subtitle spacing around branch names.
- Fixed the new changed-files badge view introduced from `main` so its view title and tooltip are localized instead of adding new raw English strings.
- Fixed webview HTML localization payload escaping so translated JSON embedded in webviews cannot break the generated HTML.
- Fixed duplicate or stale catalog drift by making the CSV validation compare generated catalogs against the review CSV.

### Verification

- Verified localization with `bun run l10n:validate`.
- Verified hardcoded UI string coverage with `bun run l10n:audit`.
- Verified focused localization tests with `bun vitest run tests/unit/localization.test.ts`.
- Verified the merged branch with `bun run typecheck`, `bun run build`, and `bun run test`.

## [0.8.18] - 2026-06-02

### Fixed

- Commit panel changed-file counts now refresh from VS Code Git repository state changes, keeping IntelliGit aligned with native Source Control without requiring the user to focus the IntelliGit view.
- Background changed-file/status refreshes now show the blue refresh indicator in docked and undocked commit panels while IntelliGit checks for updated file counts.

## [0.8.17] - 2026-06-01

### Fixed

- Restored a dedicated hidden changed-files badge carrier view so the IntelliGit activity icon count now clears correctly after commit/refresh cycles without double counting the Commit view.
- Removed the Commit view title-bar Refresh action entirely and made the in-panel Refresh button show an immediate, centered blue spin state while also routing refresh through VS Code's native view progress indicator.
- Graph commit context menus now disable `Cherry-Pick` when viewing the current branch or the all-branches graph, and only enable it for other branch scopes where the action is meaningful.

### Tests

- Added regression coverage for activity-bar changed-file badge clearing and branch-scope cherry-pick enablement.

## [0.8.16] - 2026-05-31

### Fixed

- Undocked window columns now use container-aware reflow via `ResizeObserver` and dynamic normalization so they continue to occupy the full available width after window resizing.
- Removed the hidden badge-only IntelliGit view and moved the changed-file count badge onto the real Commit view, preventing a blank panel from appearing in repository workspaces.

## [0.8.15] - 2026-05-31

### Fixed

- Undocked window sections now start with equal widths, preserve the full available width while resizing adjacent sections, and restore cached user widths across close/reopen.
- Legacy undocked width caches missing the Graph column width are migrated instead of being discarded.
- Re-running "Undock in New Window" while IntelliGit is already undocked now only reveals the existing window instead of moving the currently active editor.

## [0.8.14] - 2026-05-30

### Fixed

- Graph view onboarding now stays blank when no workspace or no Git repository is available, while IntelliGit and Changes keep the clone/open/initialize actions.
- Removed duplicate "Changes" display name on the hidden `intelligit.fileCountBadge` tree view that carries the activity bar badge — it no longer shares a name with the real Changes panel.
- Undocked window sections (Commit, Branches, Graph, Changes) now start with equal widths on first open. Resized widths persist across panel close/reopen via extension workspace state.
- `intelligit.commitWindowPosition` now defaults to `auto`, following VS Code's `workbench.sideBar.location` unless explicitly set to `left` or `right`.
- Commit panel now shows "Publish Branch..." instead of "Commit and Push..." when the current branch has no upstream, avoiding `git push` with no configured destination.
- Commit and Push now checks the configured upstream remote before committing, so deleted or inaccessible remote repositories fail preemptively instead of leaving a new local commit behind.
- Undocked window layout changes from sidebar-position settings now preserve graph selection/filter state and clamp restored pane widths to the visible viewport.

## [0.8.13] - 2026-05-30

### Fixed

- Removed duplicate display name from a hidden tree view element
  Fixed undocked window sections to open with equal starting widths and persist user resizing across close/reopen
  Improvements

- Updated onboarding interface based on workspace state
  Simplified repository initialization confirmation with instant feedback

## [0.8.12] - 2026-05-29

### Added

- Added `intelligit.commitWindowPosition` to place the undocked/tabbed Commit window on the left or right side, defaulting to `left`.

### Fixed

- Commit window Refresh button now spins only for explicit user-triggered refreshes, not for theme changes or background workspace updates.

## [0.8.11] - 2026-05-29

### Fixed

- Stash Panel now adheres to the color theme rather than a hardcoded color

## [0.8.10] - 2026-05-28

### Added

- `intelligit.icons` setting (`"color"` | `"standard"`, default `"color"`): `standard` renders toolbar icons and status-badge letters using VS Code's monochromatic `--vscode-icon-foreground` token, consistent with native VS Code panels; `color` keeps the existing coloured icon style.

### Fixed

- Activity bar badge showed double the correct file count (e.g. 6 instead of 3) because the commit-panel webview badge and the dedicated `intelligit.fileCountBadge` tree view each contributed the same count to the container. Removed the redundant webview badge so only the dedicated tree view drives the activity bar icon number.
- "Changes N files" section header in the commit panel counted a file twice when it had both staged and unstaged modifications. Count is now deduped by path.

## [0.8.9] - 2026-05-28

### Changed

- PyCharm theme CSS variables now delegate to VS Code's native CSS custom properties so they adapt to the active colour theme; each variable keeps a hardcoded fallback for environments where the VS Code variable is unavailable.
- Checkbox unchecked border and checked background now use centralized `--intelligit-pycharm-checkbox-*` variables with `--vscode-checkbox-*` fallbacks.

### Fixed

- Commit tab drag-handle accent switched from `var(--vscode-descriptionForeground)` to `var(--intelligit-pycharm-muted)` for consistent PyCharm theming.

## [0.8.8] - 2026-05-28

### Changed

- Restyled the Commit tool window to more closely match PyCharm's dark Git UI, including tabs, toolbar chrome, section rows, file tree spacing, status colours, and commit controls.
- Kept commit-panel toolbar actions in one compact, evenly spaced group instead of stretching actions across the full panel width.

### Fixed

- Aligned file and folder selection checkboxes in the Changes tree and increased checkbox border weight for a sharper PyCharm-style appearance.

## [0.8.7] - 2026-05-28

### Changed

- Extracted `CommitGraphPanel` into a reusable component shared by the main graph view and the commit panel's embedded graph area.
- Commit panel now renders a compact native-git-style graph below the commit message — graph lanes and commit message only, with an inline tooltip on hover matching the middle panel's tooltip.
- Added `showSearch`, `showAuthorDate`, and `headerLabel` props to `CommitList` for per-panel customization.
- Added `showAuthorDate` prop to `CommitRow` to conditionally hide the Author and Date columns.
- Left panel graph header shows bold "Graph" label; middle panel retains "Commit | Author | Date".
- Duplicate `intelligit.initializeRepository` command consolidated into a shared `initializeRepository()` handler using `GitOps.init()`.
- `fetchGitHubRepos` in clone service hardened with request timeout and pagination cap.
- New event emitters (`onDidChangeFileCount`, `onDidChangeWorkingTree`) and centralized refresh coordination keep docked and undocked UI instances in sync during repository mutations.

### Fixed

- Commit panel graph rendering: reuse the same proven `CommitList` component instead of custom canvas rendering.
- Synchronization of working-tree and commit state between docked Commit Panel and undocked views: docked panel now refreshes the commit graph when the undocked view modifies the working tree.

## [0.8.6] - 2026-05-27

### Added

- Interactive onboarding webview shown when no workspace folder is open or no Git repository exists, replacing the previous static placeholder text.
- "Initialize Repository" action that runs `git init` in the selected workspace folder and offers to reload the window to activate IntelliGit.
- Custom clone flow with three provider options: GitHub (OAuth via VS Code session, browse repos or enter URL), GitLab (PAT via SecretStorage), and SSH.
- "Open Folder" action that delegates to VS Code's built-in `vscode.openFolder` command.
- `GitOps.init()` method for initializing new Git repositories programmatically.
- New commands `intelligit.cloneRepository`, `intelligit.openFolder`, and `intelligit.initializeRepository` registered in the command palette.
- "Publish Branch" flow after first commit: detects unpublished branches, creates remote repositories on GitHub or GitLab, adds the remote, and pushes with `--set-upstream`.
- `intelligit.publishBranch` command for manually triggering the publish flow from the command palette.
- `GitOps` methods for publish support: `hasAnyCommits`, `getRemotes`, `branchHasUpstream`, `addRemote`, `removeRemote`, `pushWithUpstream`.

### Changed

- The empty-state webview providers now use `OnboardingViewProvider` with contextual actions instead of the static `EmptyIntelliGitWebviewProvider`.
- `intelligit.cloneRepository` now runs the custom IntelliGit clone flow instead of delegating to VS Code's built-in `git.clone`.

### Security

- GitLab personal access tokens are stored in VS Code SecretStorage, not in user settings.
- Clone and publish pushes use transient Git askpass credentials so provider tokens are not written into remote URLs or shell arguments.

### Tests

- Add focused activation, onboarding, Git command construction, clone command, and publish-flow coverage for the onboarding and publish workflows.

## [0.8.5] - 2026-05-26

### Changed

- Open commit Changed Files diffs on double-click instead of single-click, matching standard VS Code and PyCharm tree interactions.

### Fixed

- Render commit diff sides from read-only virtual documents so historical file snapshots cannot be edited accidentally and closing the diff does not prompt to save.

### Tests

- Add regression coverage for Changed Files single-click suppression, double-click diff opening, and read-only diff URI usage.

## [0.8.4] - 2026-05-26

### Fixed

- Register IntelliGit undock commands in empty VS Code workspaces so clicking Undock shows a no-repository message instead of a command-not-found error.
- Dispose stale restored undocked editor panels on activation to avoid blank hanging windows after reopening VS Code.
- Open the Changed Files diff editor on single-click from the commit detail file tree, matching the PyCharm interaction.

### Tests

- Add regression coverage for empty-workspace undock commands, stale restored undocked panels, and Changed Files single-click diff opening.

## [0.8.3] - 2026-05-25

### Added

- Undock button in the IntelliGit view title bar, next to "Select Repository", launching a command-palette picker with "Undock in Editor Tab" and "Undock in New Window" options.

### Changed

- Restyle all context menus to match the PyCharm New UI: neutral-dark `#2B2D30` background, solid `#43454A` border, flush items without inner radius, `#2E436E` selection highlight, softer shadow, and corrected hint/shortcut typography and colours.
- Extract undocked-panel creation from data loading so the lifecycle is cleanly split into `ensureUndockedPanel` (fast) and `loadUndockedData` (deferred).

### Fixed

- Eliminate the ~2-second editor-tab flicker when choosing "Undock in New Window" by opening the panel immediately, moving it to a floating VS Code window, and only then loading branch and commit data into the already-opened window.

### Removed

- Undock button and context menu from the commit-panel toolbar; these actions are now accessed exclusively from the title bar.

### Tests

- Update commit-panel integration test to remove assertions for the now-removed toolbar undock button.

## [0.8.2] - 2026-05-25

### Changed

- Restyle the stash panel to more closely match the PyCharm Git tool window, including toolbar actions, selected stash rows, branch labels, and bottom apply/pop controls.

### Added

- Add a PyCharm-style stash context menu with apply, pop, drop, and diff actions.

### Tests

- Update commit panel integration coverage for stash apply, pop, and context-menu drop interactions.

## [0.8.1] - 2026-05-25

### Fixed

- Decouple the undocked editor tab lifecycle from `intelligit.undockableWindow`, so the tab opens only from user action and closing it no longer edits settings or reloads VS Code.

### Tests

- Add regression coverage for undocked activation, manual opening, closing, and reopening without settings mutation or window reload.

## [0.8.0] - 2026-05-25

### Added

- Undockable window mode via `intelligit.undockableWindow` setting: renders the commit graph and commit panel as a single unified editor tab instead of sidebar + bottom panel, enabling native VS Code undocking to a second monitor.
- Horizontal-split layout in undocked mode: branch column, commit list, and commit details on the left; file changes, commit message, and shelf on the right, with resizable dividers between all columns.
- `IntelliGit: Toggle Undocked Window` command to switch between docked and undocked layouts without editing settings.json.

## [0.7.3] - 2026-05-25

### Fixed

- Fix commits failing when the selected file list includes paths that were already staged as deleted, avoiding Git pathspec errors during mixed commit flows.
- Restore selected files more completely during rollback by clearing staged index changes, restoring tracked working-tree changes, and removing selected untracked or newly staged files.
- Restore all changes more reliably by using a hard reset followed by cleanup, so staged edits, unstaged edits, staged additions, and untracked files are all returned to a clean repository state.
- Restore staged renames correctly when rolling back selected files by resetting both the destination and original path, restoring the original file, and cleaning the renamed path.
- Allow repo-relative filenames that look like command options, such as `--weird.txt`, when reading historical file content while still rejecting invalid refs and traversal paths.
- Validate commit-panel selected paths before staging or committing so malformed webview payloads cannot bypass repo-relative path checks.
- Validate file context-menu paths before rollback, shelve, and file-history operations to reject traversal payloads before any Git command is run.
- Validate commit graph and changed-files webview command payloads at runtime, including commit hashes, branch/commit action names, and repo-relative file paths.

### Tests

- Add regression coverage for committing selected deleted files, including unstaged deletions and already staged deletions.
- Add real temporary Git repository coverage for file staging, unstaging, deletion, and rollback state transitions across modified, deleted, untracked, newly added, staged-add-then-deleted, renamed, nested, space-containing, and option-like file paths.
- Add webview payload validation coverage for commit-panel selected paths.
- Add webview payload validation coverage for commit graph and changed-files command messages.
- Add extension command validation coverage for file rollback, shelve, and file-history context actions.

## [0.7.2] - 2026-05-25

### Fixed

- Fix commits failing when the selected files include a path that is already staged as deleted.

### Tests

- Add coverage for staging unstaged deletions while skipping already staged deleted paths.

## [0.7.1] - 2026-05-23

### Added

- Add the ability for tooltips in the IntelliGit window to respect the "editor.hover.delay" setting from VS Code's settings.json.
- Add "intelligit.tooltips.enabled" setting to optionally completely disable all tooltips inside the IntelliGit window.

### Changed

- Update the TypeScript toolchain to 6.0, switch the extension compiler configuration to Node16 module resolution, and remove a stale React default import surfaced by stricter compiler checks.

## [0.7.0] - 2026-05-23

### Added

- Discover Git repositories inside non-Git workspace folders and add an IntelliGit repository selector for multi-project workspaces.

## [0.6.8] - 2026-05-23

### Added

- Add a commit context menu action to squash an unpushed selected commit range into one commit.
- Add amend commit branch-history context and IntelliJ-style amend actions in the commit panel.

### Fixed

- Use VS Code input theme colors for the commit message box so light themes no longer render a dark textarea.
- Preserve amend commit subjects exactly when parsing branch history, including tabs and surrounding whitespace.
- Restore the original HEAD if squash commit creation fails after the soft reset.

### Tests

- Add coverage for the squash commit menu item and squash command flow.
- Add coverage for amend branch history loading, UI state, and commit subject parsing with separator-safe git log output.
- Add coverage for dismissed rebase prompts and failed push retries after rebase.

## [0.6.6] - 2026-04-30

### Added

- Show an immediate rebase-and-push prompt when a push is rejected because the remote branch contains commits missing locally, matching the IntelliJ IDEA-style recovery flow without requiring a second manual push.

### Tests

- Add coverage for non-fast-forward push rejection detection, the rebase-and-push prompt action, and the `git pull --rebase` GitOps wrapper.

## [0.6.5] - 2026-04-08

### Fixed

- Preserve the last typed commit message text after successful commit flows so reopening the same project restores the draft instead of showing an empty commit message box.

### Tests

- Update commit panel provider coverage to verify successful commit paths keep the persisted commit draft text.

## [0.6.4] - 2026-04-08

### Added

- Persist unsaved commit message drafts per repository so the Commit panel restores the last typed text after closing and reopening the project or restarting VS Code.

### Tests

- Add integration coverage for restoring, saving, and clearing persisted commit drafts in the commit panel provider.

## [0.6.3] - 2026-04-06

### Fixed

- Fix commits failing when VS Code opens a subfolder of a git repository (e.g. opening `/root/client/project2` when the git root is `/root/client`). The extension now discovers the actual git repository root via `git rev-parse --show-toplevel` instead of assuming the workspace folder is the repo root.
- Fix file paths being doubled (e.g. `project2/project2/file.ts`) when opening files, showing diffs, jumping to source, or deleting files from the commit panel in nested workspace scenarios.
- Fix `.git` directory file watchers silently failing to register when the workspace folder differs from the git root, causing auto-refresh to stop working.

## [0.6.2] - 2026-03-16

### Security

- Update `simple-git` to `^3.32.3` to close a remote code execution bypass (GHSA-r275-fr43-pm7q) where a malicious `.git/config` in an opened repository could trigger arbitrary code execution.
- Replace synchronous `spawnSync("git")` branch and tag name validation with a pure JavaScript implementation matching `git check-ref-format` rules, eliminating a 5-second extension host thread block.
- Quote commit hash refs in `terminal.sendText` calls to prevent PowerShell `^` metacharacter injection on Windows.
- Add `--fixed-strings` to `git log --grep` to prevent Regular Expression Denial of Service (ReDoS) via user-supplied search text.
- Add null byte, carriage return, and newline rejection to `assertRepoRelativePath` to close a path injection vector on platforms where null bytes in paths cause ambiguous git behavior.
- Sanitize embedded credentials from URLs in git error messages before displaying them in VS Code notifications, preventing accidental exposure of `https://user:password@host` patterns.
- Use exact equality for full-length (40-character) SHA hash comparison in `isHashMatch` to eliminate prefix collision risk in large repositories.

### Fixed

- Fix infinite loop in the merge editor conflict parser when both sides insert new lines at the same base position, causing the UI to hang permanently.
- Fix in-place mutation of `CommitFile` and `WorkingFile` objects in `getCommitDetail`, `getStatus`, and `getShelvedFiles`, replacing them with immutable spread operations to prevent silent data corruption from any future caching layer.
- Fix `CommitPanelViewProvider.onDidDispose` unconditionally disposing the icon theme even when a newer webview view has already replaced it, which caused the replacement view to lose its icon theme.
- Wrap `vscode.commands.executeCommand("setContext")` calls with `Promise.resolve().catch()` to handle `Thenable` rejection, preventing unhandled rejection crashes during extension host startup.
- Use `vscode.workspace.createFileSystemWatcher` for git refs directory watching on Linux, where `fs.watch` with `recursive: true` silently falls back to non-recursive watching and misses branch/tag changes.
- Fix `buildResultContent` returning a spurious `"\n"` instead of `""` when all merge segments resolve to empty lines with `hasTrailingNewline` enabled.
- Replace unsafe `as CommitFile["status"]` type cast in `getCommitDetail` with validated `mapStatusCode()` to correctly handle unknown git status codes instead of producing invalid runtime values.
- Remove duplicate `EMPTY_TREE_HASH` constant in `diffService.ts` and import from the shared `constants.ts` module.
- Consolidate 14 inline `err instanceof Error ? err.message : String(err)` patterns in `commitCommands.ts` and `CommitGraphViewProvider.ts` to use the centralized `getErrorMessage()` utility.

### Tests

- Add 60 new unit tests covering branch name validation edge cases (git check-ref-format rules), hash comparison with full-length equality, path traversal with control characters, credential URL sanitization, merge editor empty file handling, conflict parser loop safety, and `--fixed-strings` grep behavior.

## [0.6.1] - 2026-03-12

### Fixed

- Release workflow reruns now check whether the current extension version is already published to the VS Code Marketplace or Open VSX and skip that target instead of failing on duplicate publish attempts.
- GitHub release publishing is now idempotent for reruns: existing releases are reused and the VSIX asset is uploaded with overwrite support so partially failed release runs can be resumed safely.

## [0.6.0] - 2026-03-09

### Added

- IntelliJ-style stash accordion layout: each stash entry has a chevron toggle that expands its file tree inline directly below that entry, replacing the previous split list/tree layout.
- Draggable file tree height within expanded stash entries for resizing the file list area.
- Bottom "Coming..." placeholder panel below the Commit/Stash tabs with a draggable divider to resize.
- Bottom panel height persists across webview reloads via `vscode.getState()`.
- Loading indicator shown when stash entry is expanded but files are still being fetched from the extension host.
- Branch name validation with strict alphanumeric/dot/dash/underscore/slash rules for new branch and tag operations.
- Strict relative path assertions for all file operations dispatched from webviews to prevent path traversal.
- Stash shelving now supports untracked files (`--include-untracked` flag on `git stash push`).

### Changed

- Stash branch badge icon changed from tag icon to git branch icon, matching the branch panel.
- Stash branch badge color now uses `--vscode-gitDecoration-modifiedResourceForeground` instead of hardcoded `#d8ca64` for theme compatibility.

### Fixed

- Fixed stale branch metadata causing incorrect push-target resolution in "Push All up to Here": now refreshes branch cache on lookup miss instead of fabricating a synthetic branch object.
- Fixed potential leaked document event listeners and stuck body styles when ShelfTab unmounts mid-drag.

### Refactored

- Extracted `extension.ts` (2,021 lines) into focused modules, reducing it to ~520 lines (75% reduction):
    - `commands/branchCommands.ts`: 10 branch action handlers
    - `commands/commitCommands.ts`: 13 commit context actions
    - `services/diffService.ts`: file comparison and patch operations
    - `services/gitHelpers.ts`: shared git utilities (validation, resolution)
    - `services/jetbrainsMergeService.ts`: JetBrains merge tool orchestration
    - `services/refreshService.ts`: debounced refresh and file watchers
- Decomposed `MergeEditorApp.tsx` (1,477 lines) into focused modules:
    - `icons.tsx`: SVG icon components
    - `wordDiff.ts`: pure word-level diff algorithms
    - `mergeState.ts`: reducer and resolution helpers
    - `segments.tsx`: section components, code blocks, overview rail
- Extracted shared theme change listener utility (`themeListeners.ts`) to replace duplicated listener boilerplate across view providers.
- Removed duplicate stash/shelf method aliases (`stashSave`, `stashPop`, etc.) that were pure pass-throughs to canonical `shelve*` methods.

### Tests

- Added 65+ unit tests for extracted modules: `gitHelpers`, `wordDiff`, `mergeState` (increasing the total from ~131 to ~196).

## [0.5.5] - 2026-03-09

### Added

- Shared "Group by Directory" toggle across Commit and Stash tabs: the toggle state is now lifted to the top-level app so both tabs respect the same setting. (PR #18 by sivertillia)
- Stash tab label renamed from "Shelf" to "Stash" for consistency with standard Git terminology.

### Fixed

- Fixed duplicate "M" (Modified) status row appearing for newly staged files that were edited after staging. Only unstaged modifications are now suppressed for staged-add files; unstaged deletions (`AD` status) are still shown.
- Fixed `vscode.getState()` TypeError in test environments by using optional chaining (`vscode.getState?.()`) in the state initializer and effect.
- Fixed `useEffect` dependency array for `groupByDir` persistence to include `vscode` for React exhaustive-deps compliance.

### Tests

- Added test case verifying `groupByDir` defaults to `true` when `getState()` returns `undefined`.
- Updated VS Code API mocks to include `getState`/`setState` for `CommitPanelApp` test coverage.
- Narrowed overly broad DOM selectors (`querySelectorAll("*")`) in integration tests to use precise `title` attribute and `role="button"` selectors.
- Updated "Shelf" assertions and selectors to "Stash" across all test files.

## [0.5.4] - 2026-03-04

### Fixed

- Fixed commit graph Changed Files double-click behavior so file rows now open a commit-to-parent diff (`<parent> ↔ <commit>`) as expected.
- Wired commit graph webview `openCommitFileDiff` events through the provider and extension host to reuse the same diff-opening path as the Commit Files view.

### Tests

- Added integration coverage for commit graph Changed Files double-click to assert `openCommitFileDiff` messaging and provider event forwarding.

## [0.5.3] - 2026-03-04

### Fixed

- Fixed "ambiguous argument" error in commit graph when a branch used as filter is deleted. The stale branch reference is now cleared and the graph falls back to showing all branches.

## [0.5.2] - 2026-03-04

### Fixed

- Fixed `groupByDir` setting not persisting across webview reloads. The toggle state is now saved to and restored from `vscode.getState()`. (PR #13 by sivertillia)
- Fixed `useCheckedFiles` overwriting all webview state keys on every update. State writes now merge with existing keys instead of replacing them.

## [0.5.1] - 2026-03-04

### Fixed

- Fixed "Too many revisions specified 'stash@{N}'" error when clicking on a file in the shelf (stash) pane. Replaced `git stash show -p` with `git diff stash@{N}^ stash@{N}` for file-level patch retrieval, which correctly handles pathspec filtering across all git versions.

## [0.5.0] - 2026-02-22

### Added

- External JetBrains merge tool integration for merge conflicts (PyCharm/IntelliJ IDEA/WebStorm and other JetBrains IDEs) using Git conflict stages (`base/ours/theirs`) and the IDE `merge` command.
- macOS `.app` bundle path support for JetBrains merge tool configuration, including automatic executable resolution from `Contents/Info.plist` (`CFBundleExecutable`) with fallback scanning of `Contents/MacOS`.
- JetBrains IDE auto-detection for merge tool setup:
    - macOS: `/Applications`, `~/Applications`, and JetBrains Toolbox installs
    - Windows: standard JetBrains install directories and JetBrains Toolbox installs
- `IntelliGit: Detect JetBrains Merge Tool` command with Quick Pick selection of detected JetBrains IDEs and manual-entry fallback.
- Editor context submenu `IntelliGit` (right-click in file editor) with:
    - `Compare with Revision`
    - `Compare with Branch`
- Git file comparison helpers to load file content at a selected revision/branch and open VS Code diffs against the working tree file.

### Changed

- `Open Merge Conflict` now uses only two merge editor paths:
    - JetBrains merge tool (when `intelligit.jetbrainsMergeTool.preferExternal` is enabled and a JetBrains path is configured)
    - VS Code internal merge editor (default fallback)
- IntelliGit custom merge editor is no longer used in the merge-conflict open flow.
- JetBrains merge tool path prompt now validates the entered path immediately and shows the resolved executable path in the confirmation message for easier setup/debugging.
- `intelligit.jetbrainsMergeTool.preferExternal` setting description updated to document VS Code internal merge editor fallback behavior.

### Fixed

- Fixed macOS JetBrains `.app` path launch failures caused by trying to execute the app bundle directory directly (`EACCES`) by resolving the actual binary before launch.
- Fixed merge-conflict command registration syntax regression introduced while wiring JetBrains merge-tool commands.

## [0.4.0] - 2026-02-20

### Added

- Native VS Code file icon theme support across IntelliGit trees, including file, folder, and expanded-folder icons from the active `workbench.iconTheme`.
- Theme icon font support in webviews so icon themes that render glyph-based icons work correctly (not only SVG path icons).
- Folder name specific icon resolution (`folderNames`, `folderNamesExpanded`, `rootFolderNames`, `rootFolderNamesExpanded`) to match native explorer/source-control icon behavior.

### Changed

- Changed Files, Commit Files, Shelf Files, and Branch folder trees now resolve icons through the same native theme mapping path for consistent visuals.
- Commit panel file tree typography (row height, size, spacing, and weight) was adjusted to align with native Source Control list presentation.
- Commit panel now uses VS Code foreground color for commit file names instead of status-colored file-name text, matching native Source Control behavior.

### Fixed

- Fixed cases where folder icons were missing or mismatched in Changed Files and Commit Files despite icon theme support being enabled.
- Fixed icon mismatches for compact/derived folder labels by normalizing folder-name lookup keys and leaf-segment fallbacks.
- Fixed branch tree folder icons not following the active file icon theme mappings.

## [0.3.1] - 2026-02-19

### Added

- Commit graph action types are now strict literal unions (`BranchAction`, `CommitAction`) with runtime guards for safer webview-to-extension messaging.

### Changed

- Marketplace metadata tuned for discoverability while keeping package name/description genericized for safer trademark posture.
- README project structure updated to reflect current modular React layout (`branch-column`, `commit-list`, `commit-panel`, shared modules).
- Commit list rendering switched from full list rendering to viewport virtualization for large-history performance.
- Branch remote-group header rendering now reuses `BranchSectionHeader` for consistent structure and reduced duplication.
- `useCommitGraphCanvas` now derives size from `rows.length` and uses a named left-padding constant.
- `TabBar` shared tab style object hoisted to module scope to avoid per-render reallocation.
- Commit list canvas rendering now clamps to viewport+overscan and redraws on scroll/resize/theme changes.
- Commit list load-more flow now guards against repeated triggers while a prior load is still in flight.

### Fixed

- Branch remote grouping now strips the exact grouped remote prefix instead of always stripping the first path segment.
- Context menu keyboard focus now has an accessible visible indicator (outline + focus ring) instead of suppressing outline.
- Commit info webview message handler now uses explicit discriminant handling before accessing `detail`.
- Branch section headers are now keyboard-accessible (`role="button"`, `tabIndex`, `Enter/Space`, `aria-expanded`).
- HEAD row now supports keyboard activation and keyboard context-menu invocation.
- Main/master icon detection now uses normalized branch short names (handles `origin/main`, etc.).
- Branch highlight regex no longer uses unnecessary global flag.
- Branch name trimming logic now safely handles small max lengths without negative slicing.
- Branch selected-row background now follows VS Code theme token (`--vscode-list-activeSelectionBackground`).
- `useCheckedFiles` folder/section toggle wrappers consolidated through a shared callback.
- `DragResizeOptions` is now exported for external typing/re-export.
- Commit panel tree types no longer store redundant `fileCount`; callsites now derive from `descendantFiles.length`.
- `collectDirPaths` now uses an accumulator to avoid recursive array spreading overhead.
- Commit/branch/context-menu integration tests were hardened with shared jsdom React test utilities and more realistic interaction assertions.

- Extension branch command handlers and commit selection errors now consistently use shared `getErrorMessage(...)`.
- Git numstat/stash-show warnings now log via a shared IntelliGit output channel (with fallback) instead of silent/console-only catches.
- Status/numstat failures now provide short user-facing warnings when displayed diff statistics may be incomplete.

## [0.3.0] - 2026-02-18

### Added

- IntelliJ-style commit context menu actions in Commit Graph:
    - Copy Revision Number
    - Create Patch
    - Cherry-Pick
    - Checkout main/default branch
    - Checkout Revision
    - Reset Current Branch to Here
    - Revert Commit
    - New Branch
    - New Tag
    - Undo Commit (unpushed only)
    - Edit Commit Message (unpushed only)
    - Drop Commits (unpushed only)
    - Interactively Rebase from Here (unpushed only)
- Commit action enable/disable rules based on commit state (pushed/unpushed/merge) to match IntelliJ behavior.
- Merge-commit-specific handling in commit menus and disabled states.
- Branch panel inline search box with:
    - live case-insensitive substring filtering
    - highlighted match segments in branch names
    - clear (`x`) button
- `react-icons` integration for branch search/clear glyphs.

### Changed

- Major visual parity pass toward IntelliJ/PyCharm across:
    - Commit panel
    - Branch panel
    - Context menus
    - Shelf tab
- Branch context menu layout:
    - tighter left padding and reduced extra gutter
    - improved popup placement near branch row icon/right-click anchor
    - stronger shadow/depth treatment
- Branch panel header:
    - reduced spacing under search/header area
    - `HEAD` label now shows current branch name (`HEAD (<branch>)`)
- Branch panel typography/spacing:
    - reduced row vertical padding and margins for denser tree layout
    - improved indentation for nested branch folders and branch children
- Commit panel typography:
    - standardized Chakra fonts to VS Code font variables for consistent family across panels.
- Commit files tree and shelf list styling aligned closer to IntelliJ row heights, spacing, selection color, and button geometry.
- Toolbar/icon spacing and visual alignment across commit/shelf tabs.

### Removed

- Branch context menu option: `Compare with '<branch>'`.
- Branch context menu option: `Show Diff with Working Tree`.
- Related extension command contributions and handlers for both removed options.
- Extra icons/actions next to `Amend` in commit area (as requested).

### Fixed

- Commit files tree collapse behavior:
    - collapsed folders no longer auto-expand unexpectedly
    - collapse all now preserves expected root visibility behavior
- Checkbox visual/size consistency in commit files tree:
    - reduced size to better match folder icon scale and IntelliJ feel.
- Changed Files interactions:
    - clicking files opens diff reliably
    - context menus restored after regressions (instead of default browser menu)
- Commit files tree indentation:
    - reduced over-indentation for deeper nested paths.
- Branch tree indentation:
    - improved child branch indentation under grouped prefixes.
- Commit panel path wrapping/truncation:
    - long path segments use available width better, with reduced unwanted wrapping.
- Context menu layout regressions:
    - corrected item spacing, ordering, disabled-state styling, and alignment.
- Right-click context behavior on:
    - commit rows
    - changed files
    - branches
- Shelf panel behavior:
    - shelf actions and layout corrected
    - shelf file changes displayed in tree format like Changed Files
    - apply/pop/delete controls and styling aligned.
- Dotfile icon detection:
    - files like `.eslintrc.json` now resolve to correct extension icon (`json`) instead of generic dotfile fallback.
- JSON badge token conflict:
    - JSON label is now distinct from JavaScript badge text.
- Context menu viewport clamping:
    - reposition recalculates when menu item count/content changes.

- File context command handlers now have safer async error handling:
    - `fileRollback`
    - `fileShelve`
    - `fileShowHistory`
    - success/info and error feedback are surfaced consistently.
- `fileDelete` error handling now discriminates expected “not tracked/pathspec” cases from unexpected errors.
- Workspace safety guard added for webview file operations:
    - avoids crashes when no workspace folder is open.
- `git rm` behavior made safer:
    - `deleteFile` supports optional `force`
    - default path avoids forced deletion of modified files.

### Architecture and Maintainability

- Continued migration toward reusable React components and shared styling patterns.
- Centralized/shared context menu and tree rendering improvements used across panels.
- Multiple UI consistency passes to reduce raw/one-off styling divergence and improve production readiness.

## [0.1.2] - 2026-02-16

### Added

- Marketplace icon (256x256 PNG with dark blue background and git branch design)

### Fixed

- Extension displayed default placeholder icon on VS Code Marketplace

## [0.1.1] - 2026-02-16

### Fixed

- Triggered first marketplace release (version bump required after adding repository secrets)

## [0.1.0] - 2026-02-16

### Added

#### Commit Panel (Sidebar)

- Tabbed interface with Commit and Shelf tabs
- File tree with directory grouping, collapsible folders, and indent guide lines
- Per-file checkboxes for selective staging at section, folder, and individual file level
- Checkbox state persistence across navigation via webview state
- File type icon badges with colored backgrounds for 20+ file types
- Status-colored filenames (modified, added, deleted, renamed, conflicting, untracked)
- Addition/deletion stats per file
- Single-click file to open diff view
- Toolbar with Refresh, Rollback, Group by Directory, Shelve, Show Diff, Expand All, Collapse All
- Amend mode with auto-filled last commit message
- Commit and Commit & Push buttons
- Drag-resizable divider between file list and commit message area

#### Shelf (Stash) System

- Create shelves with custom messages
- Partial shelf support (stash only selected files)
- Apply, Pop (apply + remove), and Delete operations per shelf
- Formatted timestamps and stash count badge on tab

#### Commit Graph (Bottom Panel)

- Two-column resizable layout with branch tree and commit list
- Canvas-rendered lane-based commit graph with bezier merge curves
- Ring-style commit dots with 10 rotating lane colors
- Retina/HiDPI display support
- Ref badges for HEAD, tags, remote branches, and local branches
- Text and hash search with debounced filtering
- Infinite scroll with 500-commit pagination
- Click commit to load changed files and details

#### Branch Column

- Hierarchical branch tree with HEAD, Local, and Remote sections
- Prefix-based folder grouping for branch names
- Current branch highlighted with tracking info (ahead/behind badges)
- Click branch to filter graph; right-click for branch operations
- Custom context menu with full branch management
- Drag-resizable column width

#### Changed Files (Bottom Panel)

- Directory tree with status icons (Added, Modified, Deleted, Renamed, Copied)
- Per-file addition/deletion line counts
- Indent guide lines matching VS Code native tree style
- Drag-resizable divider between file tree and commit details
- Collapsible commit details section with message, hash, author, email, date

#### Branch Management (Sidebar Tree View)

- HEAD indicator with current branch and short hash
- Local and remote branches with tracking info
- Context menu: Checkout, New Branch, Checkout and Rebase, Compare, Show Diff, Rebase, Merge, Update, Push, Rename, Delete

#### General

- Activity bar icon with changed file count badge
- Auto-refresh via debounced file system watcher (300ms)
- Keyboard shortcut Alt+9 to open IntelliGit views
- Content Security Policy enforced in all webviews

#### CI/CD

- GitHub Actions workflow for build validation on PRs
- Dual marketplace publishing (VS Code Marketplace + Open VSX) on version bump to main
- Automatic git tagging and GitHub Release creation with VSIX attachment
