# Tags

The branch tree in the Git log and in the IntelliGit tab has a **Tags** section
below the remote branches, as in the branches pane of JetBrains IDEs. It lists
the repository's local tags, newest first, grouped by their slash prefixes like
branches (`release/1.0` sits in a `release` folder). The branch search filters
the tags too. Hovering a tag says whether it is annotated or lightweight and
which commit it points to.

Clicking a tag shows its history in the log, like clicking a branch; the filter
bar then reads "Tag: v1.0". When the tag is deleted, the log shows every branch
again.

Right-clicking a tag opens its menu in JetBrains order:

- **Checkout** checks the tag out as a detached HEAD, after the same question
  Checkout Revision asks.
- **New Branch from 'v1.0'…** creates a branch at the tag's commit and checks it
  out.
- **Show Diff with Working Tree** lists the files that differ between the tag
  and your working tree, as it does for a branch.
- **Merge 'v1.0' into 'main'** merges the tag into the current branch, with
  Git's "Merge tag 'v1.0'" message. Like Merge for a branch, it is refused when
  another branch is checked out than the menu named.
- **Push Tag** pushes `refs/tags/<name>` to the repository's remote, or to the
  one you pick when there are several (`origin` first), and only that tag, even
  with `push.followTags` set. Git refuses to replace a different tag of the same
  name on the remote.
- **Delete** (Delete or ⌫ on a focused tag) deletes the local tag after a
  question that says a remote keeps its copy. Afterwards a note offers
  **Restore**, which brings back exactly the tag that was deleted (an annotated
  tag stays annotated), and **Delete on Server**.
- **Delete on Server** deletes the tag on the remote you pick, after a question
  that names the remote and the tag. For each push address of the remote (each
  push URL, or else each URL) it runs
  `git push --porcelain --no-follow-tags --force-with-lease=refs/tags/<name>:<object> <temporary remote> :refs/tags/<name>`
  with the object your tag holds (or held, after a local delete), so a server tag
  that someone moved, or that was another tag of that name, is kept and Git's
  refusal is shown. The temporary remote has that one address and the chosen
  remote's other settings, passed to Git in its environment, but none of its
  fetch, push or mirror rules. So Git rewrites the address as a push to the
  remote would, but changes no local tag.
- Before each push, a dry run of the same push checks the address. It is
  skipped when Git would delete another ref there than `refs/tags/<name>` (a
  server without that tag can have, say, a branch whose name ends in it), or when
  the address is this repository itself. An address Git cannot reach does not
  stop the others. The message names, for each address, whether the tag was
  deleted or why not, without any user name, password, query or fragment of the
  address. From the note after a local delete, Delete on Server stops if the tag
  exists here again.

Every action names the tag by its full ref, `refs/tags/<name>`, so a branch or a
file with the same name is never used instead. The host checks each request
from the webview: a known action, a valid tag name, and a tag that still exists
when the action runs. A tag that is moved while the Delete question is open is
not deleted, and Checkout, New Branch from and Merge refuse a tag moved while
their question is open. Those three are refused while a rebase or merge is in
progress or an Undo Commit, Cherry-pick, Revert or Unshelve into a changelist is
unfinished, checked again after their question.

Compare with Current is not offered for tags yet: the comparison view takes
branches only.

## How it stays fast

- Nothing is read while the Tags section is closed, which is its default.
- When it opens, one `git for-each-ref refs/tags/` reads every tag with its
  target commit; Git sorts them by date. That list answers every later request
  (searching, Show More, a reloaded view) until the branch lists are read again,
  which is when tags may have changed.
- The webview receives one window of 200 matching tags at a time and **Show
  More** asks for the next one, so a repository with thousands of tags never
  sends or renders them all.
- While the log is filtered by a tag, each refresh looks that one tag up, unless
  the open section already has the list.
