# Commit Checks

IntelliGit shows a CI/CD status badge next to each commit in the commit graph. The
badge aggregates the build / check results that the commit's host (GitHub, GitLab,
Bitbucket Cloud, or Bitbucket Server / Data Center) reports for that commit SHA, and
opens a popover listing the individual checks with links back to the host.

This document covers setup (tokens, scopes, self-hosted host mapping), the available
settings, and the rate-limit / caching behavior.

## How it works

For each visible commit the extension resolves a provider from the repository's
remotes (origin first), fetches that commit's checks from the provider's API, and maps
the host-specific states into one shared snapshot:

- `success` — all aggregated checks passed.
- `failure` — at least one check failed.
- `pending` — checks are still running (re-polled until they settle).
- `none` — the provider returned no checks for the commit, or the feature/provider is
  disabled for that remote.
- `unavailable` — the checks could not be fetched. When this is caused by a missing or
  rejected token for a known host, the popover offers a host-targeted **Sign in**
  button; for generic network/HTTP errors it just shows the error.

Provider resolution is a hard stop: the first remote (origin first) that matches a
registered provider claims the commit. If that provider is disabled, the badge is
`none` — the extension does not fall through to a different remote whose provider is
enabled.

## Checks tab

The Checks tab is still being built and stays hidden in released versions until it is
finished; this section describes it as it will appear. While it is hidden, no Checks tab
detail is fetched; the commit-list CI badges still fetch as before.

The commit-details pane has two tabs, **Files** (the default) and **Checks**. The pane
remembers the tab you chose. The Checks tab shows the selected commit's CI as a tree:
workflow or pipeline, then its jobs, then each job's steps, each with its state,
duration and start time. Failed jobs open down to the step that failed. Statuses and
third-party checks that belong to no workflow sit under **Other checks**. Selecting a
job shows its details beside the tree when the pane is at least 760 px wide, and below
it in a narrower pane.

- The header shows the overall state, the duration and, when the provider reports it,
  "push by <actor> · <ref> · #<run>". **Refresh** always fetches again; **Open in
  browser** appears when the provider gives a link.
- Controls appear only for what the provider can do. GitLab shows pipelines and their
  jobs, grouped by stage; its API reports no steps, so jobs have none. Bitbucket Cloud
  shows pipelines with their steps as the jobs. Bitbucket Server / Data Center, whose
  workflow detail this release does not read, shows a flat list with no empty sections.
  When your Bitbucket Cloud token cannot read pipelines, the tab keeps the flat list and
  says **Steps need the pipeline scope.** with a link to
  [the scope section](#bitbucket-cloud-pipeline-scope).
- A very large run shows a note when its list was cut short, with a link to the rest
  in the browser. Failed jobs past that limit are still listed as they are found.
- The tab shows the same signed-out, error and rate-limit states as the popover, and a
  link to the setting when CI checks are turned off. Signing in or out reloads an open
  tab, so it never keeps showing the previous account's checks.
- The popover's **Open in Checks** button selects the commit and switches to this tab.

The tab asks for detail only while it is open. A reply for a commit or repository that
is no longer selected, or an older reply for the same commit, is dropped.

### Required and optional checks

A required job or check that failed or has not finished yet carries a red **blocks
merge** tag. A GitLab job that is allowed to fail (`allow_failure`) carries a muted
**optional** tag. When IntelliGit cannot tell which checks are required, the header says
**required: unknown**; that is a fact about what the provider shares, not an error.

- The rule is read for the repository's default branch, which IntelliGit takes from
  `origin/HEAD` every time, never from a cache or a guessed `main`. The header names
  that branch (**required checks from trunk**), whatever branch the run was on. When
  `origin/HEAD` is missing, the header says so: run `git remote set-head origin --auto`
  to set it.
- GitHub: a check is required when the branch's rulesets or its branch protection name
  it. Both are always read. A branch with no protection keeps the answer complete; when
  your token may not read the protection settings, the header shows
  **required: unknown** and only the ruleset checks can carry the tag.
- GitLab: with **Pipelines must succeed** on in the project's merge request settings,
  every job not allowed to fail is required. When the project setting cannot be read,
  the header shows **required: unknown**.
- Bitbucket Cloud and Bitbucket Server / Data Center always show **required: unknown**
  in this release.
- The rule is kept in memory for one hour per repository and branch; signing in or out
  drops it. A network or server error is not kept, so the next look asks again.

### Running time

A running workflow, pipeline or job shows how long it has been running, counted up once a
second in the tab itself with no request to the provider; the counting stops when nothing
runs. While it is queued or running it also shows **usually ~Xm**: how long the same
workflow's (GitLab: the same ref's) latest successful run before it took. A job's usual time
comes from the job with the same name in that run, and only when exactly one job there has
that name. Past one and a half times its usual time an item carries an **overdue** tag. With
no earlier successful run to compare with, the tab says **usually: unknown**; it never
guesses a time.

- GitHub: the latest successful run of the same workflow on the same branch created before
  the one shown; the run took from its start to its last update.
- GitLab: the latest successful pipeline on the same ref created before the one shown,
  found with `created_before` and newest id first, so a pipeline that was still running
  when the shown one began still counts. Its own duration and its jobs' durations are used.
- Bitbucket Cloud: the latest successful pipeline on the same branch or tag created before
  the one shown, read newest first. Its duration and its steps' durations are used.
- A found earlier run is kept for a day, in memory and across restarts, per repository,
  account and shown run; signing in or out drops it. "No earlier run" and a failed lookup
  are not kept, so the next look asks again.

### Compared with the parent and the default branch

Each job and check is compared with the same check on the commit's first parent (a merge
commit is compared with its first parent only):

- **new**: it failed here and passed on the parent;
- **still**: it failed here and on the parent;
- **fixed**: it passed here and failed on the parent;
- **unknown**: it failed here, and the parent has no check that is surely the same one.

A check still running, or whose parent run has not finished, gets no tag. A failed check also
red on the default branch's newest commit carries **also red on &lt;branch&gt;**, with the
branch's real name. The default branch is what `origin/HEAD` points at, read again for every
comparison, so a `git fetch` that moves it is seen at once; when `origin/HEAD` is missing the
header says **default branch unknown — run git remote set-head origin --auto** and no
"also red" tag is shown. The parent's and the tip's checks come from the same cache the
Git Log badges use. A snapshot that cannot be read tags nothing.

Two checks are the same check when they belong to the same workflow (GitLab: pipeline) and
job. Job and check-run ids are never compared across commits, because every run gives them
new ones. GitHub's and GitLab's per-commit check lists do not name the workflow or pipeline,
so the parent's check is matched by name instead, and only when exactly one check on the
parent and exactly one on the commit carry that name; anything else is **unknown**.

### Flaky jobs

A job carries **flaky n/m** when, along the first-parent line of the commits the Git Log has
loaded, it flaked on `n` of the `m` commits where it passed or failed. A commit counts when the
job failed there between two commits where it passed, or when it failed and then passed on a
re-run of the same commit. A commit that meets both counts once. The older commits' results
come from the cache only, so scrolling the Git Log further back lengthens the line.

GitHub and GitLab list re-runs: a GitHub run started again (`run_attempt` above 1) is read
with `filter=all`, and a GitLab pipeline with `include_retried=true`, 100 jobs per page. Each
run or pipeline keeps its own history per job, so two workflows with a job of the same name
never mix. For providers that cannot list re-runs the tag reads **flaky n/m (estimated)**, and
its tooltip says **estimated from loaded commits; re-runs not counted for this provider**.

A job's re-run list stops at 10 pages, or earlier when the provider's next-page link is
refused. Each list that stopped early for that job, the commit's own and each loaded
ancestor's, puts its own note in the job row: **Showing the first N attempts — open the run in
the browser for the rest** (or **… — the provider's next-page link was refused**), whether or
not a tag shows, since the re-runs not read may hold a flake. Only the commit's own run's note
has **Open in browser**.

When the provider could not be reached for a loaded ancestor's re-runs, that ancestor's re-runs
count as unknown, not as none: the row of every job with a result there says **Re-runs on some
loaded commits could not be read — the flaky count may be incomplete**, with **Refresh** to read
them again.

### Changed since last green

A failed job's detail lists **Changed since last green (a1b2c3d)**: the files changed between
the newest first-parent ancestor, inside the loaded Git Log, where the same job passed, and the
selected commit (`git diff --name-status -M`). Clicking a file opens a read-only diff of its two
versions; an added file has an empty left side, a deleted one an empty right side, and a
renamed one its old name on the left. Older commits' results come from the cache only, so
nothing is asked of the provider. With no such ancestor it says **No passing run of this job in
the loaded history**; when the job cannot be told apart from another of the same name in older
commits it says **Cannot match this job in older commits**; a Git failure shows **Could not
compare: &lt;error&gt;**. This works for every provider.

### Write actions

On GitHub and GitLab the tab can **Re-run failed** jobs of a failed run, **Re-run job**
for one finished job, and **Cancel run** for a queued or running run. On Bitbucket Cloud
it can **Cancel run** (stop a pipeline) only. Cancel asks once
more (**Confirm cancel** or **Keep running**) before anything is sent. While a request is
on its way every action button waits, so a second click sends nothing. Afterwards the
tab shows "Waiting for re-run to start" (or "Waiting for cancel to take effect") until
the provider shows the new state; after 10 minutes without it, the label turns into a
**Refresh** link.

These actions need a token that can write:

- GitHub uses the same built-in VS Code session and its `repo` scope; no new scope is
  asked for. You also need permission to run workflows in the repository.
- GitLab needs a personal access token with the `api` scope; a `read_api` token can only
  read. Create one in GitLab under **Preferences → Access tokens**, then store it with
  `IntelliGit: Sign in to Commit Checks Provider`.
- Bitbucket Cloud needs a token with the `pipeline:write` scope to stop a pipeline.

When the token cannot write, the tab says so, keeps the checks on screen, and links to
this section.

### Bitbucket Cloud pipeline scope

IntelliGit asks for no extra scope up front. Your Bitbucket Cloud token always shows the
commit's build statuses; to see pipelines with their steps, timings and logs it also needs
the `pipeline` scope (read). Without it the Checks tab keeps the flat list of build statuses
and says **Steps need the pipeline scope.** Stopping a pipeline also needs `pipeline:write`.

Create a repository, project or workspace access token in Bitbucket with the **Pipelines:
Read** permission (add **Pipelines: Write** to stop pipelines), then store it with
`IntelliGit: Sign in to Commit Checks Provider`. The tab shows the steps at its next read.

## Current commit in the status bar

> Planned: the status bar item and the notification stay off until the Checks tab ships.
> This section describes how they will behave.

The status bar shows the CI of the commit you have checked out: failed, running and passed
counts, and while anything still runs, how long it has been running. Clicking it opens the
Checks tab for that commit. During a rate-limit pause of the commit's own provider it reads
**CI paused**, and clicking it asks again once the pause is over. When the provider cannot
be read it reads **CI unavailable** with the error as its tooltip, asks again only when you
click it or the checked-out commit changes. It hides when commit checks are off, when the
commit has no checks and is not pushed yet, or when no provider serves the repository.

IntelliGit asks the provider again after 3, 5, 10, 20 and 30 seconds, then twice a minute
apart, then every 2 minutes for as long as the commit's checks are still running, so an
hour of running checks costs 36 status requests, plus the detail requests that read when the
checks started and the job counts. It stops once every check has finished. A commit
whose re-run or cancel is still on its way keeps being watched until the provider shows
the new state.

When a commit you saw running finishes, one notification names the commit and, when it failed,
the first failed job ("CI passed on a1b2c3d" or "CI failed on a1b2c3d: unit-tests"), or the first cancelled job when none failed ("CI cancelled on a1b2c3d: deploy"), with **Open Checks**, **Open log** (when the provider has logs and a job failed)
and **Re-run failed** (when you can re-run). It is shown once per commit, even across a
reload or with several VS Code windows open on the same repository: the first focused
window to claim it shows it, and a window that is not focused waits until you switch to
it. A commit that finished while VS Code was closed still gets its notification the next
time IntelliGit sees it, as long as IntelliGit had seen it running.

Two settings turn the parts off: `intelligit.commitChecks.statusBar` (the item) and
`intelligit.commitChecks.notifyOnSettle` (the notification). Both are on by default; with
both off, IntelliGit stops watching the current commit.

## CI failure notes in the Problems panel

> Planned: the Problems panel entries and the Annotations section stay off until the Checks
> tab ships. This section describes how they will behave.

When the commit you have checked out finished with failed GitHub jobs, IntelliGit reads the
notes those jobs left (GitHub calls them annotations) and puts each one on its file and line
in the Problems panel, with `CI: <job name>` as its source. Failures show as errors, warnings
as warnings, and notices as information. The Checks tab lists the same notes under
**Annotations**; clicking one opens its file at its line.

Only the checked-out commit gets notes, and only jobs that failed and report notes are read.
A note is dropped when its path is not a relative path inside the repository (an absolute
path, a drive letter, a `..` step, or a link that leads outside), when the file does not
exist, or when its line numbers are not whole numbers from 1 up; the tab then says how many
could not be placed. A job with more than 1 000 notes shows the first 1 000, and the tab
says so. The entries disappear when the checked-out commit changes, when you sign out, when
commit checks or the provider are turned off, and when the repository closes.

GitHub's documentation names the Checks read permission for GitHub App tokens and the `repo`
scope for OAuth and classic tokens on private repositories. IntelliGit uses VS Code's GitHub
session, so it needs classic `repo`. When GitHub refuses the token, the Problems panel stays
empty and the tab shows **Annotations unavailable with this token**.

`intelligit.commitChecks.problemsDiagnostics` turns the Problems panel entries off. It is on by
default.

## CI column in the Git Log

> Planned: the CI column stays off until the Checks tab ships. This section describes how it
> will behave.

With `intelligit.commitChecks.showCiColumn` on (it is off by default), the Git Log adds a **CI**
column between the commit message and Author. Each row shows a small bar split into passed
(green), failed (red) and running (yellow) checks, and the passed count out of the total, such
as `2/3`; a commit with no checks shows a dash. Hovering shows the same summary as the checks
badge, and clicking selects the commit and opens its Checks tab. While the column is on, the
row does not also show the checks badge.

When the pane is too narrow to fit the column beside Author and Date, the column steps aside
and the row shows the badge instead, so Author and Date never lose space to it. The setting is
read when IntelliGit starts; reload the window after changing it.

## Find where CI broke

> Planned: the row menu entry and the bisect view stay off until the Checks tab ships. This
> section describes how they will behave.

Select a range of rows in the Git Log, right-click and choose **Find where CI broke**. In the
compact sidebar Git Log the result appears in the Changed Files view's Checks tab. The
Checks tab shows the progress ("12 / 40 commits") with **Cancel**, then one row per CI job: a
small square per commit (newest on the left; green passed, red failed, yellow running or a
lone red in a flaky job) and where the job broke, such as "broke at 9e8d7c6 · 4 commits ago".
The break point is the oldest red of the newest run of reds that follows a green.

- Commits already in the cache cost no request; the rest go through the same request limits
  as the checks badges, at most four at a time. **Cancel** stops every request not yet sent,
  including ones already waiting for a free slot.
- A selection that is not one first-parent line (it reaches into a merged side branch) shows
  the squares with "not a straight line — no break point".
- Only commits the Git Log has loaded are checked; a larger selection shows "Limited to the
  40 loaded commits".
- A job that went red for a single commit between greens carries the flaky tag described
  under [Flaky jobs](#flaky-jobs).
- Signing in again or changing a CI setting while the check runs stops it; the view says so
  and offers **Run again**. Switching to another repository ends it without a message.
- A square with no colour means "no result": the commit was not read, or it was read and has
  no run of that job. When some CI data could not be read (a commit's checks or its re-run
  history), the view counts the commits with incomplete CI data and offers **Retry**.

## Authentication per provider

| Provider | Credential | How to provide it | Scope / permission |
|----------|------------|-------------------|--------------------|
| GitHub (`github.com`) | Built-in VS Code GitHub session | Existing VS Code session only — automatic checks do not open a GitHub sign-in prompt | `repo` |
| GitLab (`gitlab.com` + self-hosted) | Personal access token | `IntelliGit: Sign in to Commit Checks Provider` command | `read_api` |
| Bitbucket Cloud (`bitbucket.org`) | Access token or OAuth Bearer token (app passwords are not supported) | `IntelliGit: Sign in to Commit Checks Provider` command | `repository` (read); `pipeline` (read) for steps, see [pipeline scope](#bitbucket-cloud-pipeline-scope) |
| Bitbucket Server / Data Center (self-hosted) | HTTP access token | `IntelliGit: Sign in to Commit Checks Provider` command | Repository read |

GitHub uses the editor's built-in account, so it never needs a stored token. The other
three read a per-host token from VS Code SecretStorage. Use the command palette:

- `IntelliGit: Sign in to Commit Checks Provider` — stores a token for a host. You can
  also reach this directly from the badge popover's **Sign in** button, which targets
  the exact host of the commit you are looking at (no host picker).
- `IntelliGit: Sign out of Commit Checks Provider` — clears the stored token for a host.

Tokens are passed only to the request `Authorization` / `PRIVATE-TOKEN` header. They
are never written to logs, error messages, or the check snapshots.

## Self-hosted host mapping

Self-hosted GitLab and Bitbucket Data Center run on custom hostnames, so the extension
cannot guess which provider a host speaks. Map each self-hosted host to its provider
with `intelligit.commitChecks.hosts`:

```jsonc
{
  "intelligit.commitChecks.hosts": {
    "gitlab.acme.com": "gitlab",
    "bitbucket.acme.com": "bitbucket-server"
  }
}
```

Allowed provider ids in this map are `gitlab` and `bitbucket-server` (the fixed-host
SaaS providers — GitHub and Bitbucket Cloud — are matched automatically and are not
configurable here). After mapping a host, sign in for that host with the command above.

## Settings

All commit-check settings are read once at activation and **take effect after a window
reload** (`Developer: Reload Window`).

| Setting | Type | Default | Effect |
|---------|------|---------|--------|
| `intelligit.commitChecks.enabled` | boolean | `true` | Master switch. When `false`, no badge renders and no check network calls are made. |
| `intelligit.commitChecks.providers` | object | all `true` | Per-provider toggles keyed `github`, `gitlab`, `bitbucket-cloud`, `bitbucket-server`. A disabled provider yields no badge for its remotes. |
| `intelligit.commitChecks.ciCdFilter` | string | `""` | Regex (case-insensitive) selecting which check names count as CI/CD on GitHub and GitLab. Empty keeps the built-in pattern. |
| `intelligit.commitChecks.hosts` | object | `{}` | Self-hosted host-to-provider map (see above). |

Notes:

- `ciCdFilter` only overrides the *include* half of the filter. Review-bot checks
  (CodeRabbit, reviewdog, and similar) are always excluded regardless of the pattern,
  and an invalid regex falls back to the built-in pattern and shows a one-time warning.
- The `ciCdFilter` allowlist applies to GitHub and GitLab only. Bitbucket Cloud and
  Server intentionally aggregate every reported build status (no allowlist) so a
  failing non-keyword tool such as Jenkins or SonarCloud is never hidden.

## Rate limits and caching

Commit checks share runtime caching and in-flight request de-duplication across graph
surfaces. Cache keys remain provider and repository scoped (as well as commit and
settings scoped), so snapshots from different providers or repositories are never
shared. Eligible settled and no-check snapshots can also be retained across extension
restarts; pending and unavailable snapshots are not persisted.

A snapshot counts as settled only when every check in it has finished. A failure
reported while other checks are still running stays on the short pending refresh
interval and is not kept across restarts, so the badge keeps updating until the last
job ends. The detailed CI view uses its own cache with the same intervals; it keeps a
detail across restarts only when the run is finished and every run, job and check was
listed in full.

For GitHub, the detailed view reads the commit's workflow runs and each run's latest
jobs and steps from the Actions API, 100 items per page and at most 10 pages (1,000
items) per list. A longer list comes back marked as cut short at 1,000 items; when that run failed,
IntelliGit keeps reading the pages past the limit one at a time, keeping only failed
jobs, so a scan that reaches the end of the list shows every failed job. That scan
pauses while the rate-limit gate cools down and resumes when the cooldown ends; if a
page fails, a next-page link is refused or the job budget runs out, it stops and the
failed jobs it found so far may be only part of the list. Refresh continues from the
page it stopped at. If the run was re-run while the scan was reading, the scan stops
instead and Refresh reads the run again from the start. Its progress is kept in memory only. Next-page
links are followed only when they stay on `https://api.github.com` under the
repository's own path; any other link stops paging, is never requested, and the list
is marked as cut short, so the token is never sent anywhere else.

For GitLab, the detailed view reads the commit's pipelines, each pipeline's own header
(who started it, when it started and finished) and its latest jobs, plus the commit's
statuses, with the same `read_api` token, 100 items per page and at most 10 pages per
list. A status that is none of the pipelines' jobs, such as an external CI's, is listed
under **Other checks**. When a failed pipeline has more than 1,000 jobs, IntelliGit
then reads the pipeline's failed jobs on their own, one page at a time, and adds the
ones not already listed, and their statuses leave **Other checks**; the scan pauses,
stops and resumes the same way as GitHub's. If the pipeline is retried while the scan is
reading, even when the retry fails again, the scan stops and Refresh reads it again. A
pipeline retried while its first 1,000 jobs are read is shown as still settling and read
again shortly. If GitLab gives the pipeline no update time, a retry that fails again
cannot be seen while the scan reads, so the scan ends as stopped with that reason instead
of done, and Refresh reads the failed jobs again from the start. For the same reason, a
pipeline with no update time is kept for the session only and read again after a
restart, and the copy saved before it is deleted. If that delete fails, the older copy
can come back after a restart, until you press Refresh.

After a re-run or cancel, the window you started it from waits for the new run and
never shows the old result again. Every other VS Code window open on the same repository
stops using its old copy too, the next time it looks that commit up after the change
reaches it, and an older copy
saved by another window is normally not brought back after a restart. A finished result
is kept on disk for up to a day; a copy read back from disk is kept in memory for up to a
day from that read, and then read again. Either copy is dropped as soon as the window
holding it sees that some window re-ran or cancelled that commit.

Each re-run or cancel gives the commit a new stamp, and a saved copy is used only while
its stamp is still the commit's. Each commit's stamp is a small file of its own in
IntelliGit's storage folder, which every window reads directly, so a window no longer puts
back an old stamp from its own stale copy of the extension's storage, or misses a new one
because that copy has not caught up. Two windows that rewrite one commit's stamp within the
same few milliseconds can still race: the later write wins and may drop the other's token
or hold.
From the moment a re-run or cancel starts, the commit is held in every window: any
answer read while it is held may still be the old one, so it is kept in memory for a few
seconds only and never saved. The hold ends when the window that started the action sees
the new run, when the action plainly failed (the request was never sent, or the provider
refused it), or ten minutes after the start if that window closed or crashed first. Two
actions on one commit each keep their own hold, so the commit stays held until both end.
A stamp file that cannot be read (Windows refuses reads while another window replaces it)
counts as held, and an action that ends while it cannot read the file keeps the commit
held for up to ten minutes rather than risk dropping another window's hold.
Stamps no longer needed are deleted once there are more than a thousand. Stamps saved by
0.43.36 are moved into files at start, with a new value, so nothing saved under them is
shown again.

A GitLab 403 is treated as a missing permission, never as a rate limit.
Next-page links are followed only on the GitLab host under the project's own API path.

While the last read of a commit was incomplete (checks still pending, none reported yet,
or the read failed), GitHub, GitLab and Bitbucket (Cloud and Server) requests for it are
conditional:
IntelliGit remembers each answer's `ETag` and sends it back as `If-None-Match`, so an
unchanged list comes back as a body-less `304 Not Modified` (free against GitHub's
request allowance) and the remembered answer, with its next-page links, is used again.
A commit's first read is always a full one, and requests for a commit whose last read
was complete are never conditional. The remembered answers live in memory only, at most 500
per window, keyed by the request URL and the current sign-in. Each answer also records
a digest of the request headers it was read with, so a request with another token (a
sign-in change, or a token saved from another window) is never conditional and never
gets another token's answer. A `304` with nothing remembered is sent again once without
`If-None-Match`, as a request of its own: it waits for a rate-limit cooldown and counts
against the request allowance like any other.

Diagnostic lines for CI requests go to the **IntelliGit CI** output channel. They name
the operation, provider and short commit hash; they never contain tokens, request
headers or log text.

Automatic HTTP requests pass through a gate for each provider/API-origin pair. Every
gate allows four concurrent requests and starts no more than 300 automatic requests in
an hour. It also honors provider-specific response signals:

- **GitHub:** one shared `api.github.com` scope. GitHub quota metadata preserves a
  reserve, and reset or retry signals start a cooldown.
- **GitLab:** one scope per configured API host. It uses the same concurrency and
  client budget, then honors server `RateLimit` remaining/reset data and `Retry-After`.
  It does not assume a server quota when that metadata is absent.
- **Bitbucket Cloud:** one shared `api.bitbucket.org` scope. It uses the same
  concurrency and client budget, with `X-RateLimit-NearLimit` and `Retry-After`
  driving cooldowns.
- **Bitbucket Server/Data Center:** one scope per configured API host. It uses the
  same concurrency and client budget, then cools down on HTTP 429 and `Retry-After`;
  if no retry time is supplied, the fallback is 60 seconds. It does not infer an
  instance quota.

A bare HTTP 403 from GitLab or either Bitbucket provider remains an authentication or
availability result, not a quota cooldown.

## CI logs

> Planned: like the Checks tab itself, the log view below stays hidden in released versions
> until the tab is finished. GitHub, GitLab and Bitbucket Cloud logs work today; Bitbucket
> Server / Data Center logs come later.

In the Checks tab, a finished failed job shows why it failed when the provider says so
(GitHub: the check run's title and summary; GitLab: the job's failure reason; Bitbucket
Cloud: the step's error message, else the pipeline's), and a short
excerpt of its log around the first error line: GitHub's `##[error]` line, GitLab's
`ERROR:` line, else the first line that says error or failed. The summary and the
excerpt are shown as plain text, at most 2 000 characters for the summary and 40 lines or
8 KB for the excerpt, with colour codes and control characters removed. Only the excerpt
reaches the tab; the full log stays in the extension.

**Open full log in editor** opens the whole log in a read-only editor tab at the first
error line, with a progress notification you can cancel. The log is downloaded once: the
excerpt and the editor share it. A job that is still queued or running shows "Log
available when the job finishes" and downloads nothing. A token that may not read logs
shows "Your token cannot read this log". A log cut at 50 MB shows a note with **Open in
browser** for the rest.

CI logs are held in memory, one store per VS Code window, and are never written to disk.
A window keeps the three most recently used logs; opening a fourth drops the oldest, and
asking for a dropped log downloads it again. Two windows never share a downloaded log,
and a window reload or a VS Code restart empties the store. A log tab that VS Code
restores after a reload says the log is no longer loaded until you open it again from
the Checks tab.

Each log keeps at most its first 50 MB. A log that reaches 50 MB ends with the line
`[IntelliGit: log truncated at 50 MB — open the run in the browser for the rest]`.

Log downloads follow redirects (such as GitHub's short-lived log links and Bitbucket Cloud's
step log storage) only to `https:`
addresses and at most five times. When a redirect leads to another host, scheme or port,
IntelliGit removes the `Authorization`, `Cookie`, `Private-Token` and `Job-Token` headers
and does not send them again for the rest of that download.

## Re-run and cancel

> Planned: the Re-run and Cancel actions are not available yet. This section describes
> how they will behave; the note store below is in place, but nothing creates a note yet.

Before IntelliGit sends a re-run or cancel request, it saves a note for that run or job
in the workspace and waits for the save to finish; if the note cannot be saved, the
request is not sent. While a note exists for a commit, that commit's check results are
kept in memory only and count as out of date after 30 seconds (the short pending cache
lifetime), so the next look at the commit fetches it again; how often the commit is
polled is a separate schedule. The results are never written to the caches that survive
a restart, so an old result cannot come back while the new run starts.

The note itself is kept across a restart. It ends when a result fetched after the click
shows the action took effect, or at once when the request definitely fails, for example
when the provider refuses it. What counts as taking effect depends on the action:

- Re-run on GitHub: the run gets a new attempt, or moves back to queued or running.
- Retry of a GitLab job: a newer job with the same name appears in the pipeline.
- Retry of a GitLab pipeline: a job newer than any the pipeline had appears.
- Cancel: the run is cancelled or finished.

A result for an older run attempt than the one clicked never ends a note. Nothing
removes a note by age: after 10 minutes without that evidence the target reads
"not seen yet - Refresh", and clicking Refresh then ends the note and fetches the
commit again. A Refresh before then keeps the note.
