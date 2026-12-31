# Push Dialog

Push opens a dialog for the branch being pushed, as **Push…** (Ctrl+Shift+K /
⇧⌘K) does in JetBrains IDEs. It opens from:

- **Push** in the Changes toolbar, the Git log toolbar and the file context
  menu (the checked-out branch),
- **Push…** in a local branch's menu, or ⇧⌘K / Ctrl+Shift+K on a focused
  branch row (that branch, checked out or not),
- **Force Push…** in the Push button's menu (Force push starts checked),
- **Commit and Push**, after the commit lands. Set
  `intelligit.commitAndPush.showPushDialog` to `false` to push right after the
  commit instead, as JetBrains' "Show Push dialog for Commit and Push" does.

The dialog shows:

- **Target**: `branch → remote : remote branch`. It points at the tracked
  branch; without one at the same name on Git's push remote
  (`branch.<name>.pushRemote`, `remote.pushDefault`), `origin` or the first
  remote. A push remote configured apart from the upstream's remote wins, as it
  does for `git push`. The remote branch is editable; **New** marks a branch the
  remote is not known to have. A branch without an upstream starts tracking its
  target: once its remote-tracking ref shows the pushed commit, even when a tag
  was rejected, IntelliGit sets `branch.<name>.remote` and `branch.<name>.merge`,
  as `--set-upstream` would. A branch that tracks a local branch keeps that
  upstream. `HEAD` is refused as a remote branch.
- **Commits**: what the target's remote-tracking branch lacks
  (`<tracking tip>..<branch>`), or for a target without one the commits on no
  remote-tracking branch of the target's remote, so a commit only another remote
  has is still listed, against the remote-tracking tips read with the target, so
  a fetch between pages changes no page. Pages of 500, like the Git log; while
  more are unlisted, the dialog names the total the push sends ("Pushes 502
  commits, 500 listed").
- **Changed files** of the selected commit, against its first parent.
- **Push tags**: *Current branch* is Git's `--follow-tags`: the annotated tags
  missing on the server whose commits the push sends or the server already has,
  which can include a tag on another published branch. *All* sends every local
  tag (`--tags`). The result names every tag that went up.
  Unchecked, it sends none (`--no-follow-tags`). With `push.followTags` set it
  starts checked on *Current branch*, as `git push` would send them.
- **Force push**: always `--force-with-lease=refs/heads/<remote branch>:<tip>`
  with the remote-tracking tip the dialog read, never a plain `--force`. A
  confirmation names the branch, the commit it sends, the server branch and the
  lease. When the server branch moved since then, Git refuses and the dialog
  says so. Force push is off for a new branch. With Force push checked, the
  dialog lists the commits the server branch has that the pushed branch does
  not (`<branch>..<tracking tip>`): what the push removes from the server. The
  confirmation names the first ten and how many there are in all, and in a
  shallow clone warns that the list may be incomplete.
- **Push** is off while there is nothing to send: no outgoing commits to a
  branch the remote has, without Force push or Push tags, unless the push also
  sets the branch's upstream.

The dialog points where `git push` would. A repository path, a remote that is
not configured, or a push remote of `.` makes it refuse to open, naming that
destination, rather than choose another remote. Under `push.default=current`
the dialog points at the same-named branch, as Git does, whatever the upstream
is called. A branch without an upstream
points at the same-named branch on the remote and sets the upstream with the
push (the toolbar's Push used to hand such a branch to **Publish Branch**). A
single push refspec of `HEAD` (for the checked-out branch) or of the branch's
own name points at the same-named branch, or at its full `refs/heads/`
destination, as in `HEAD:refs/heads/release`. A short destination such as
`main:release` is resolved by Git itself, with
`git push --no-verify --porcelain --dry-run`, and taken only when Git names
exactly one `refs/heads/` branch for it.

Push settings that send something other than this one branch get a notice
instead, saying what a plain `git push` would update and that the dialog pushes
only the listed branch to the listed target, which is then the upstream (or the
same-named branch). That covers several push refspecs, a refspec to a ref that
is not a branch (`HEAD:refs/for/main`), a short destination Git resolves to a
tag, a negative refspec, a `HEAD` refspec for a branch that is not checked
out, `push.default=matching`, and a mirror remote (`remote.<name>.mirror`),
whose push the dialog's own Push cannot make. For the checked-out branch the notice offers
**Push as Git would**, which runs a plain `git push`, exactly what the notice
describes, and reports Git's own result, without the dialog's server check. It
runs only while the branch is still checked out at the commit the dialog listed
and Git would still update the same refs from the same commits (otherwise the
dialog lists again). A preview where Git would force-update or delete a ref
offers no button and says to push from a terminal, as does a `+` push refspec
or a mirror remote, which let Git force whatever the preview showed. The button refuses `push.recurseSubmodules=only`
as Push does. A wildcard push refspec also gets the notice when Git would send
more than this branch. A branch whose
upstream no fetch refspec maps, as in a single-branch clone, points at its
configured `branch.<name>.merge`. An upstream the dialog cannot name, such as
`origin/+topic`, is refused rather than replaced by another branch.

The push sends the branch by its full name, as `git push` names it to
pre-push hooks, right after checking that it is still at the tip the dialog
listed: if the branch moved in the meantime, the dialog reloads instead of
pushing. A plain push carries no lease, so Git's own fast-forward check
refuses a branch rewritten after the check, as for `git push`. Success is
reported only when Git's report shows the branch landed at the listed commit;
a branch reset or amended after the check gets an error and a new list.
Right before pushing, it also reads the server branch with `git ls-remote`,
using the push's own credentials, at every URL the push goes to
(`git remote get-url --push --all`, which also lists every `url` of a remote
without a separate push URL). If that branch is not where it was when the
commits were listed (it moved, appeared or vanished), nothing is pushed and the
dialog lists the commits again against what the server has, so the next click
on Push sends exactly what is listed. That also covers a branch a single-branch
clone never fetches and one deleted on the server without a prune; a server
commit the repository lacks asks for a fetch first. If the push URLs disagree,
or one cannot be read, nothing is pushed. A force push's lease is that same commit, so the server refuses it if
the branch moves between the check and the push. When the server lacks the
exact branch but has a ref Git's push would update in its place, such as
`refs/heads/refs/heads/<name>`, the push is refused. The
dialog stays bound to the repository it was opened for, even when IntelliGit
switches to another repository while it is open. Branches and remote-tracking
refs are read by their exact names, so a tag or branch named like a missing
one (`refs/remotes/origin/x`, `refs/heads/x`) never stands in for it. A target
whose remote-tracking ref is symbolic, such as `origin/HEAD`, is refused when
the dialog reads it and again right before the push, also when a negative fetch
refspec excludes it, since the push updates it anyway. Under
`push.recurseSubmodules=on-demand` (or `submodule.recurse=true`) the dialog
first pushes the submodules with `--recurse-submodules=only`, naming them as
`git push` does (`HEAD` for a force push or a differently named server branch,
where a detached submodule is refused; the branch otherwise), then the reviewed
commit with `--recurse-submodules=check`, Git's own check that the submodule
commits are on some remote. Under `only`, which pushes the submodules alone,
the dialog pushes nothing and says to push from a terminal, and under `check`
Git's own check refuses, as for `git push`. Errors read as for any push; a
rejected fast-forward of the checked-out branch to its upstream offers
**Rebase and Push** when the remote pushes where it fetches (with a separate
push URL a pull would read another server, so only the error shows), which rebases onto the dialog's server branch only while
that branch is still checked out at the tip the dialog listed, checked under the
same lock (a commit made meanwhile reloads the dialog instead), and from the
branch menu waits for its turn behind earlier branch clicks. A rebase that
succeeds pushes nothing: the dialog lists the rebased commits, and only the next
click on Push sends them, after the usual server check. A rebase that fails,
stops on conflicts or is declined pushes nothing either.

Tags go up beside the branch, not atomically, so the server can take some and
refuse others. When it does, the result names each part from Git's per-ref
`--porcelain` report: whether the branch landed or was refused, which tags were
published and which were refused, as in "The server refused main. Tags
published: v1.2, v1.3." A push that lands names the tags it published too, as
in "Pushed main. Tags published: v1."; one where no tag moved says only "Pushed
main". When several push URLs fared differently, each is named on its own line,
and a push URL that gave no report, such as one a pre-push hook declined,
makes the push a failure that shows Git's error.

Without a remote, Push hands over to **Publish Branch**.

## Cost

Nothing is read until the dialog opens. Opening it runs `for-each-ref`, `git
remote` and one `git config` read for the branch, one `rev-parse` for the target
and one bounded `git log` page, plus a `rev-list --count` when the list runs
past one page; a different target repeats the last two and
cancels reads still running. Changed files are read only for the selected
commit (one `diff-tree`, bounded to 4 MB of output and 2,000 listed files).

The keyboard shortcut stays inside IntelliGit's branch tree: VS Code binds
Ctrl+Shift+K / ⇧⌘K to Delete Line in editors.
