# Tags

The branch tree in the Git log and in the IntelliGit tab has a **Tags** section
below the remote branches, as in the branches pane of JetBrains IDEs. It lists
the repository's local tags, newest first, grouped by their slash prefixes like
branches (`release/1.0` sits in a `release` folder). The branch search filters
the tags too. Hovering a tag says whether it is annotated or lightweight and
what it points to.

Clicking a tag shows its history in the log, like clicking a branch; the filter
bar then reads "Tag: v1.0". When the tag is deleted, the log shows every branch
again.

Most tags point at a commit, but a tag can also point at a tree or a blob. Such
a tag is listed too, but it has no history to show, and its menu offers only
Push Tag and Delete: Checkout, New Branch, Show Diff with Working Tree and Merge
need a commit.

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
  name on the remote. The push names the remote itself, so your pre-push hook
  gets its own name and address. Known limit: as with `git push origin <tag>`, a
  fetch rule that maps tags onto branches (`+refs/tags/*:refs/heads/*`) lets Git
  move a local branch named like the tag after the push.
- **Delete** (Delete or ⌫ on a focused tag) deletes the local tag after a
  question that says a remote keeps its copy. Afterwards a note offers
  **Restore**, which brings back exactly the tag that was deleted (an annotated
  tag stays annotated), and **Delete on Server**.
- **Delete on Server** deletes the tag on the remote you pick, after a question
  that names the remote and the tag. It asks Git for the addresses a push to the
  remote goes to (`git remote get-url --push --all`, already rewritten by any
  `insteadOf` or `pushInsteadOf` rule), and for each one runs
  `git push --porcelain --no-follow-tags --force-with-lease=refs/tags/<name>:<object> <temporary remote> :refs/tags/<name>`
  with the object your tag holds (or held, after a local delete), so a server tag
  that someone moved, or that was another tag of that name, is kept and Git's
  refusal is shown. The temporary remote has that one address, a rule that stops
  Git rewriting it a second time, and the chosen remote's other settings, passed
  to Git in its environment, but none of its fetch, push or mirror rules, so no
  local tag changes.
- Delete on Server refuses before its question, and deletes nothing, when the
  remote sets `remote.<name>.receivepack`, `uploadpack` or `vcs` (also from an
  included config file), because each picks the program Git runs for it, or when
  `GIT_NAMESPACE` is set where VS Code runs, because Git would then delete a tag
  inside that namespace, or when `GIT_CONFIG` is set, because `git config` then
  reads only that file while a push reads every config file, or when your config
  has an `includeIf.hasconfig:remote.*.url` section, which the address of the
  push's own remote may switch on.
- An address is skipped, and the message says why, when:
  - it may be this repository. For a local path or `file://` address, Git itself
    says which repository each name it would try opens; the address is pushed to
    only when Git finds another repository there. A `file://` address with a
    `[` before its path counts as this repository too, because Git skips a
    bracketed part there that may itself hold slashes. The folder checked is the
    one Git opens: on Windows, `file://C:/...` is that drive and `file://host/...`
    the network share `\\host\...`; elsewhere Git drops the host.
  - the repository there may keep its refs in a folder or file of this one: a
    folder or file in its `refs/`, `logs/` or `reftable/`, or its `packed-refs`
    (a push may pack or remove any of them, not only the tag's), is one of the
    folders or files in this
    repository's Git folder or this worktree's own Git folder (the files in
    `objects/` aside), through links in either direction. When a folder there or
    here cannot be read, or those Git folders hold more than 10,000 folders and
    files (a submodule's objects count too), or a link there or here leads to
    nothing (Git may still write through it), that counts as shared too.
  - this repository borrows objects from the repository there, or shares its
    object folder or a folder in it (such as `objects/pack`, through a link in
    either direction), because once the tag is gone there, its `git gc` may remove
    objects your tags and branches need. Git itself lists the folders this
    repository uses (`git rev-parse --git-path objects`, then
    `git count-objects -v`), so `objects/info/alternates` as `git clone --shared`
    or `--reference` writes it, the lenders' own, `GIT_OBJECT_DIRECTORY` and
    `GIT_ALTERNATE_OBJECT_DIRECTORIES` all count. When Git cannot list them, or
    lists a path in quotes, that counts as borrowing too.
  - it names a remote helper (`<transport>::<address>`), a program Git would run
    for it.
  - a dry run of the same push, without the pre-push hook, shows Git would delete
    another ref there than `refs/tags/<name>` (a server without that tag can
    have, say, a branch whose name ends in it).
  - `refs/tags/<name>` there is a symbolic ref, whose push would delete the ref
    it points at, or Git cannot show that it is not: only Git's protocol v2
    shows symbolic refs, so `git ls-remote` must speak v2 and list the tag as a
    plain ref holding your tag's object.
  - a `url.<base>.insteadOf` rule names the address itself, so Git would push
    somewhere else.
- A remote with a line break in an address is refused as a whole, because Git
  lists its addresses one a line.
- An address Git cannot reach does not stop the others. The message names every
  address where the tag was deleted, and why it was not deleted at any other,
  without any user name, password, query or fragment of an address. From the
  note after a local delete, Delete on Server stops if the tag exists here
  again.
- Not checked: a server whose own folders are links to each other (say, its
  reflog folder for tags is a link to its own branches), which a delete there
  can reach through. A network server's folders cannot be seen from here, so this
  is the server's own setup to keep sound. Nor is an SSH command you configured
  (`core.sshCommand`, `GIT_SSH_COMMAND`) that leads an SSH address back to this
  repository: IntelliGit trusts it as Git does. Nor, on a file system that
  ignores letter case, is a server tag whose name differs only in case (say
  `V1.0` beside `v1.0`) and is a link to one of the server's own branches.
- The push runs your pre-push hook with a temporary remote name
  (`intelligit-delete-…`) as its first argument, not the remote's own, so a hook
  that decides by remote name will not recognise it; the address, its second
  argument, is the real one. The temporary remote is what pins the push to one
  checked address, and Git 2.31, the oldest IntelliGit supports, has no way to
  run the hook with the remote's name instead (`git hook run` came in 2.36).
- A change to the server, its hooks or your Git config between the dry run and
  the push is out of scope for these checks. The defence there is the lease,
  which keeps a moved tag, and a check after the push, which reports a push that
  deleted another ref than the tag.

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
- When it opens, one `git for-each-ref refs/tags/` reads the tags with their
  targets; Git sorts them by date. IntelliGit reads at most 4 MiB of that
  output: in a repository with more tags than fit, the section lists only the
  newest and says so, and the older tags are missing from it and from its
  search. That list answers every later request (searching, Show More, a
  reloaded view) until the branch lists are read again, which is when tags may
  have changed.
- The webview first receives up to 200 matching tags; **Show More** grows the
  visible list by 200, so each later answer resends the tags already shown. It
  renders more tags only when you ask for more, so a repository with thousands
  of tags never sends or renders them all at once.
- While the log is filtered by a tag, each refresh looks that one tag up, unless
  the open section already has the list.
