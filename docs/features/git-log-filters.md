# Git Log Filters

The filter bar of the Git log in the bottom panel and of the IntelliGit tab has
three filters beside the commit search, as in JetBrains IDEs: **User**, **Date**
and **Paths**. A set filter reads like "User: me" and has its own button to clear
it. The filters combine with each other, with the commit search and with the
branch picked in the branch tree, and they also apply to
[Compare with Current](compare-with-current.md).

- **User** lists the authors of the repository's recent commits and **me**, the
  user that `user.name` and `user.email` in your Git config name. Picking one
  shows that person's commits. **Select…** takes several names or emails,
  separated by commas; "me" stands for you there too. An author matches when
  their name or email contains the text, without regard to case. When your Git
  config names no user, or cannot be read, "me" is left out with a message and
  the other filters still apply.
- **Date** offers the last 24 hours, the last 7 days and the last 30 days, or
  **Select…** for a first and a last day; both days are included and either may
  be left open. Dates are the commit dates Git compares with `--since` and
  `--until`.
- **Paths** opens VS Code's picker for files and folders inside the repository.
  On Windows and Linux, where that picker takes either files or folders, it asks
  which first. Picked paths are added to the filter, and choosing a path in the
  menu takes it out again. A commit is listed when it changed any of them. A
  picked name with a line break in it cannot filter the log, so it is left out
  with a message.

Each view keeps its own filters while it stays open, like its branch filter.
Switching to another repository clears them. In a narrow list the three filters
show as icons; their names and values stay in the tooltip.

A filtered list holds only the matching commits, so parents that it leaves out
are drawn as short stubs instead of lanes that run to the bottom of the list.
That holds for a Paths filter too: each commit keeps its real parents, so Find
where CI broke and Changed since last green never treat two listed commits as
adjacent when Git hid commits between them.

## How it stays fast

Git does the filtering, page by page, with the same 500-commit pages as the
unfiltered log:

- User: `--author=<text>` for each name, with `-i --fixed-strings` so the text
  is never read as a regular expression. "Me" becomes your whole name and
  `<email>`: the name has to start the author, so a longer name that merely
  contains yours is not listed. For that one anchor the patterns are escaped
  into `--extended-regexp` instead, which still matches only their text.
- Date: `--since` and `--until`. "Last 7 days" counts back from the moment the
  first page is read, and later pages reuse that moment, so paging never shifts.
- Paths: `-- :(top,literal)<path>…`. The pathspecs are literal, so
  `*`, `?` and `[` in a file name are not wildcards, and they follow
  `--end-of-options` and the branch.

The list of recent authors is read only when the User menu opens, from the
newest 1,000 commits of every branch, and holds at most 50 people. Reading
`user.name` and `user.email` is one `git config` call. A new first page stops
the Git process of a filtered read it replaces, so changing a filter on a large
repository never leaves a long walk running. Without a filter, the log is read
exactly as before.

A rarely touched path can still make Git walk far back to fill a page; that
cost is the same as running `git log -- <path>` yourself.
