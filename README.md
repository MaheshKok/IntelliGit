<h1 align="center">IntelliGit</h1>

<p align="center">
  <a href="package.nls.json">🇬🇧 English</a> •
  <a href="package.nls.de.json">🇩🇪 Deutsch</a> •
  <a href="package.nls.es.json">🇪🇸 Español</a> •
  <a href="package.nls.fr.json">🇫🇷 Français</a> •
  <a href="package.nls.ja.json">🇯🇵 日本語</a> •
  <a href="package.nls.ko.json">🇰🇷 한국어</a> •
  <a href="package.nls.pl.json">🇵🇱 Polski</a> •
  <a href="package.nls.pt-br.json">🇧🇷 Português</a> •
  <a href="package.nls.pt-pt.json">🇵🇹 Português</a> •
  <a href="package.nls.ru.json">🇷🇺 Русский</a> •
  <a href="package.nls.zh-cn.json">🇨🇳 简体中文</a> •
  <a href="package.nls.zh-tw.json">🇹🇼 繁體中文</a>
</p>

<p align="center">
  <img src="media/intelligit-icon.png" alt="IntelliGit logo" width="96" />
</p>

<p align="center">
  <strong>The best Git features from JetBrains, VS Code, and Visual Studio IDE.</strong><br />
  A focused commit panel, readable branch graph, shelf workflow, and merge tooling for developers who want powerful IDE Git inside VS Code.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg" /></a>
  <a href="package.json"><img alt="Package version" src="https://img.shields.io/github/package-json/v/MaheshKok/IntelliGit?label=version&color=2ea043" /></a>
  <a href="package.json"><img alt="Supported VS Code versions" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FMaheshKok%2FIntelliGit%2Fmain%2Fpackage.json&query=%24.engines.vscode&label=VS%20Code&color=007ACC" /></a>
</p>

<p align="center">
  <img src="media/screenshots/commit-actions.png" alt="IntelliGit commit action menu" />
</p>

IntelliGit brings the best Git workflow ideas from PyCharm, VS Code, and Visual Studio IDE into one VS Code extension: a real commit panel, a readable branch graph, branch actions where the history is, shelf-style parking for unfinished work, and merge-conflict tools that do not make you rebuild context from terminal output.

It does not try to replace Git. It gives the daily Git work a better cockpit.

## Why IntelliGit Exists

VS Code is fast and flexible, but Git work often ends up split across the Source Control view, terminal commands, diff tabs, branch pickers, and third-party graph extensions. That is fine for small changes. It gets tiring when you are shaping commits, checking history, moving branches, or cleaning up before a push.

IntelliGit pulls those workflows into one JetBrains-inspired surface:

- A focused commit panel for staging, rollback, amend, commit, and push.
- An actionable commit graph with branch and history operations.
- Shelf/stash and worktree workflows.
- A three-pane merge-conflict editor — **Yours, editable Result, and Theirs side by side**.
- **CI check status for GitHub, GitLab, and Bitbucket.**
- A unified workbench that can be moved to another monitor.

## Feature Gallery

### Editor Blame Annotations

Right-click a tracked file, editor tab, or source editor and choose
**IntelliGit > Annotate with Git Blame** to toggle a fixed-width annotation
column before the source on each line. It shows the short commit, author date,
and author; hover for the full commit and message. The source remains editable,
and annotations refresh after buffer edits, saves, and repository changes.
Unsaved lines are labeled **Uncommitted changes**, without writing the file.

Committed annotations also show age through their background: the oldest author
date present in the file blends into the active editor background, and the most
recent is green (`#83bf54`). Equal timestamps share a shade; a single-age file is all
green. Uncommitted or unknown dates stay neutral. Untinted annotations keep the
theme's muted label text; tinted annotations use contrasting text. Colors follow
theme changes and custom editor backgrounds without another Git read.

VS Code's public extension API places this column inside the text area, after
the line numbers; it cannot add a separate JetBrains-style gutter outside them.

### Three-Pane Merge Editor

![IntelliGit three-pane merge editor showing Yours, editable Result, and Theirs side by side](media/screenshots/three-pane-merge-editor.png)

Resolve complex conflicts without stacking or switching editors. Yours, the
editable Result, and Theirs stay visible side by side, with aligned conflict
bands, visual connectors, conflict navigation, and explicit apply or abort
controls.

### Commit Panel

<p align="center">
  <img src="media/screenshots/commit-panel.png" alt="IntelliGit commit panel with staged, changed, and unversioned files" width="70%" />
</p>

The commit panel keeps the daily commit loop in one focused view. Stage by file,
folder, or whole section; keep tracked changes and unversioned files separated;
review per-file status and line deltas; then commit, push, or amend without
leaving the Git surface. File context actions cover rollback, jump to source,
delete, shelve changes, show history, and refresh.

### Ignore Files

Right-click unversioned files or folders in the Changes panel, or use the
Explorer's IntelliGit menu, and choose **Add to .gitignore**: pick the root
`.gitignore`, the `.gitignore` in the file's folder, or `.git/info/exclude`, and
IntelliGit appends an anchored, escaped rule without duplicating it. A tracked
file is explained rather than untracked. **View Options → Ignored Files** shows
an optional, collapsed Ignored Files group that reads ignored paths only when
opened, with ignored folders as single rows. See
[Ignore Files](docs/features/ignore-files.md).

### Push Dialog

Push, the branch menu's Push… (⇧⌘K or Ctrl+Shift+K on a focused branch row) and
Commit and Push open a Push dialog as in JetBrains IDEs: the commits the push
sends, the files the selected commit changes, an editable remote and remote
branch, Push tags (current branch or all) and Force push, which always uses
`--force-with-lease` bound to the remote-tracking tip IntelliGit read. A branch
without an upstream starts tracking its target. See
[Push Dialog](docs/features/push-dialog.md).

### Shelf Workflow

<p align="center">
  <img src="media/screenshots/shelf-workflow.png" alt="IntelliGit shelf workflow with apply, pop, drop, and show diff actions" width="70%" />
</p>

The Shelf/Stash tab is built for interrupted work. Park partial or full changes,
preview the files inside a shelved entry, show a diff before restoring it, then
apply, pop, or drop the entry from the same panel. This gives VS Code a workflow
closer to JetBrains shelf handling than raw terminal stash juggling.

### Shelve (Patch-Based)

**Shelve is separate from Git stash.** Stash remains Git-native; IntelliGit
Shelve captures selected working-tree changes as named patches, stores them
outside the repository, and can later restore them without changing stash
entries. Start from a changed-file context menu in the `Commit` panel, or use
the Command Palette commands `IntelliGit: Shelve Changes`, `IntelliGit: Shelve
Silently`, `IntelliGit: Save to Shelf`, `IntelliGit: Unshelve`, `IntelliGit:
Import Patch`, `IntelliGit: Clean Up Shelf`, and `IntelliGit: Purge Shelf
Recovery` (frees retained recovery snapshots ahead of their retention window).

The default **flattened** unshelve applies content to the working tree and
leaves the current index untouched. **Exact state** is an IntelliGit extension
that restores both staged and unstaged layers when their preconditions hold.
Untracked files are another visibly labeled IntelliGit extension; PyCharm's
unversioned-file behavior is not implied. A `.patch` export is flattened and
therefore lossy for staging metadata; full-fidelity data remains in IntelliGit's
internal shelf storage.

Shelf settings use these defaults:

- `intelligit.shelf.recordBaseRevisions`: `true`.
- `intelligit.shelf.path`: empty (use the default location); this override is
  machine-scoped.
- `intelligit.shelf.removeOnUnshelve`: `true`.
- `intelligit.shelf.recoveryRetentionHours`: `24` (minimum `1`).
- `intelligit.shelf.cleanupAfterDays`: `0` (never clean up automatically).

By default, storage is under VS Code `globalStorage`, in `shelves/<repoId>/`,
where `<repoId>` is derived from the normalized repository-root path hash. The
machine-scoped path override still appends that repository identifier. Shelf
patches are plaintext and can contain source or secrets: IntelliGit creates
shelf directories with `0700` permissions and files with `0600`, but this is
not encryption. See the [Shelf security notes](docs/shelve/security-notes.md)
before placing shelves on shared or synced storage.

### Commit Graph, Changed Files, And CI Checks

![IntelliGit commit graph with branch lanes, changed files, and commit check popover](media/screenshots/commit-checks.png)

The graph view combines branch search, branch lanes, commit search, changed
files, commit metadata, and CI/CD checks. Commit check badges show provider
status directly in history, and the popover exposes individual GitHub, GitLab,
Bitbucket Cloud, or Bitbucket Server checks with links back to the provider.
User, Date and Paths filters beside the commit search narrow the history to
your own commits or anyone else's, a time range, or the files and folders you
pick, as in JetBrains IDEs. See [Git Log Filters](docs/features/git-log-filters.md).
Changed Files shows several selected commits together when they are one line of
history, and a merge commit's changes to the parent you choose; **Compare
Versions** on two selected commits lists the files between them. See
[Compare Versions and Changes to Parents](docs/features/compare-versions.md).

### Branch Actions

<p align="center">
  <img src="media/screenshots/branch-actions.png" alt="IntelliGit branch action menu in the commit graph" width="70%" />
</p>

Branch actions live where branch decisions happen. The branch tree groups
current, local, remote, and worktree branches, then exposes context-aware actions
such as checkout, new branch, checkout-and-rebase, checkout-and-update, compare
with the current branch, rebase, merge, update, pull into the current branch,
push, rename, delete, and worktree creation, in the same order as JetBrains IDEs.
A local branch whose remote-tracking branch still exists has a Tracked Branch
submenu with that remote branch's actions. Where the branch's menu offers the
action, the focused row answers F2 (rename), Delete or ⌫ (delete) and ⇧⌘K or
Ctrl+Shift+K (push). Compare with Current has a Log tab, the commits one side
has and the other lacks, and a Files tab, the files those commits changed since
the branches diverged, with line counts and a per-file diff; see
[Compare with Current](docs/features/compare-with-current.md). Show Diff with
Working Tree lists every tracked file that differs between a branch and your
working tree in an editor tab, with line counts, a swap of the two sides and a
per-file diff; untracked files are left out, as in `git diff`.

Below the branches, a Tags section lists local tags grouped by prefix, read only
while it is open, and filters the log by the tag you click. Its menu checks a
tag out, creates a branch from it, shows its diff with the working tree, merges
it, pushes it, and deletes it locally or on the server. See
[Tags](docs/features/tags.md).

### Commit Actions

![IntelliGit commit action menu with patch, cherry-pick, reset, revert, rebase, branch, and tag actions](media/screenshots/commit-actions.png)

Commit history is actionable, not read-only. Right-click a commit to copy its
hash, create a patch, cherry-pick, checkout the revision, compare two selected
commits (Compare Versions), reset the current
branch, revert, push up to that commit, undo, edit the message, squash, drop,
start an interactive rebase, create a branch, or create a tag. Risky actions are
guarded by context and confirmations.

### Interactively Rebase from Here

Right-click a commit and choose **Interactively Rebase from Here...** to rewrite
the commits from that point through `HEAD`. The dialog lists commits in Git's
todo order and lets you reorder them or choose `pick`, `reword`, `squash`,
`fixup`, or `drop` before IntelliGit starts Git's native interactive rebase.

If Git pauses for conflicts, resolve and stage the files, then use **Continue**;
use **Abort Rebase** to restore the pre-rebase branch and history. IntelliGit
warns when the selected range includes published commits and, after a successful
rewrite, offers **Force Push** for the affected branch. See the
[interactive rebase guide](docs/interactive-rebase/README.md) for session,
recovery, and safety details.

### File, Selection, and Folder History

Right-click a file and choose **IntelliGit → Show File History** to open its
history in a separate window. In the editor, **IntelliGit → Show History for
Selection** lists only the commits that changed the selected lines (or the
caret's line), following them through edits above them and through renames, and
shows how each commit changed just those lines. In the Explorer, **IntelliGit →
Show Folder History** on a folder or a repository root lists the commits that
touched it, with each commit's changed files and their diffs. See
[History for Selection and Folders](docs/features/history-for-selection-and-folders.md).

### Unified IntelliGit Workbench

![IntelliGit Undock picker with editor-tab and new-window options](media/screenshots/undock-workflow.png)

![Undocked IntelliGit workbench with commit panel, branch tree, graph, changed files, and details](media/screenshots/intelligit-workbench.png)

When you need room, IntelliGit can run as a unified workbench tab. The `Undock`
feature allows you to undock the Git window and move it to another screen. The
commit panel, branch tree, graph lanes, changed-file tree, and commit details
stay in one layout, with dock/undock support for monitor-heavy workflows.

Open **IntelliGit: Show Git Log**, then use the **Undock...** button in the Graph
view's toolbar to choose **Undock in Editor Tab** or **Undock in New Window**.
The button is available in both Graph views, including when the sidebar Graph
is moved into the bottom panel. With Graph in that panel, VS Code's existing
**Ctrl+J** shortcut (**Cmd+J** on macOS) toggles the panel; **Undock...** is the
button that opens the full workbench.

To show or hide this button, search VS Code Settings for
`intelligit.undockableWindowButtonVisability`. It defaults to `true`; set it to
`false` to hide the button in both Graph views. Both standard and color icons
are supported. This setting controls button visibility; `intelligit.undockableWindow`
controls whether **Show Git Log** opens the unified editor tab.

### Publish Branch

![IntelliGit publish branch provider picker for GitHub, GitLab, Bitbucket Cloud, and Bitbucket Server](media/screenshots/publish-branch.png)

Publishing is not limited to pushing an existing remote. IntelliGit can create a
repository or project on GitHub, GitLab, Bitbucket Cloud, or Bitbucket Server,
add the remote, and push the selected branch through one guided flow.

## Feature Support

| Area              | Supported                                                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Commit workflow   | Staging by section, folder, or file; rollback; delete; jump to source; amend; commit; push dialog with outgoing commits, target, tags and force-with-lease         |
| Shelf/Stash       | Git-native stash plus separate patch-based Shelve; preview files, show diff, apply, pop, drop, import/export                                                       |
| Graph and history | Branch lanes, branch search, commit search, branch, user, date and paths filters, pagination, changed files, commit metadata, file, selection, and folder history                                      |
| Branches          | Checkout, new branch, checkout-and-rebase, checkout-and-update, compare with current, rebase, merge, update, pull into current, push, rename, delete               |
| Tags              | List and search tags, filter the log by a tag, checkout, new branch, diff with working tree, merge, push, delete locally or on the server                          |
| Commits           | Copy hash, create patch, cherry-pick, checkout revision, reset, revert, push up to here, undo, edit message, squash, drop, interactive rebase, new branch, new tag |
| Worktrees         | Create, create from branch, delete, lock, unlock, move, prune, repair                                                                                              |
| Merge conflicts   | Conflict tree, conflict sessions, horizontal Yours/Result/Theirs editor, editable result, accept yours/theirs, VS Code native merge editor                         |
| Hosting           | Clone repository, initialize repository, publish branch, create remote repositories/projects                                                                       |
| Commit checks     | GitHub, GitLab, Bitbucket Cloud, Bitbucket Server, self-hosted host mapping, CI/CD status popovers                                                                 |
| Layout            | Activity bar view, bottom graph panel, unified undocked workbench tab                                                                                              |
| Localization      | English, German, Spanish, French, Japanese, Korean, Polish, Portuguese, Russian, Simplified Chinese, Traditional Chinese                                           |

## Quick Start

1. Install IntelliGit.
2. Open a Git repository in VS Code.
3. Open IntelliGit from the activity bar.
4. Use the `Commit` tab to stage files and commit.
5. Open the bottom IntelliGit panel to inspect history, filter branches, and act on commits.

## Installation

Search for **IntelliGit** in VS Code Extensions, or install from:

- [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=MaheshKok.intelligit)
- [Open VSX Registry](https://open-vsx.org/extension/MaheshKok/intelligit)

## Requirements

- VS Code `1.107.0` or later
- Git `2.31` or later, installed and available on `PATH`

## Settings

Configure IntelliGit from VS Code Settings or `settings.json`.

```jsonc
{
    // Enable tooltips inside IntelliGit webviews.
    "intelligit.tooltips.enabled": true,

    // Manual Pull and current-branch Update: "rebase" (default) or "merge".
    "intelligit.updateStrategy": "rebase",

    // Open IntelliGit as a unified editor tab when Show Git Log is invoked.
    "intelligit.undockableWindow": false,

    // Show the Undock... toolbar button in both Graph views; false hides it.
    "intelligit.undockableWindowButtonVisability": true,

    // Clear commit drafts after local commits; false retains the draft.
    "intelligit.clearLastCommit": true,

    // Open the Push dialog after Commit and Push; false pushes right after the commit.
    "intelligit.commitAndPush.showPushDialog": true,

    // Icon style used in IntelliGit panels: "standard" or "color".
    "intelligit.icons": "standard",

    // Commit panel position inside the undocked/tabbed IntelliGit window: "auto", "left", or "right".
    "intelligit.commitWindowPosition": "auto",

    // Ask for a marketplace rating after IntelliGit has been used for a while.
    "intelligit.reviewPrompt.enabled": true,
}
```

Set `intelligit.updateStrategy` to `merge` to preserve existing commits when Pull or current-branch Update integrates incoming work. Rebase is the default. Configure the setting at workspace-folder scope when different repositories need different strategies; repositories in the same folder share that folder's choice. Both options use the existing save-and-restore flow for local changes. Sync and Update on other branches retain their existing behavior.

If you open a subfolder of a Git repository, its folder setting applies. When multiple opened subfolders belong to the same repository, give them the same strategy; conflicting choices stop the update before saving or pulling.

## Development

```bash
bun install
bun run build
bun run watch
bun run lint
bun run typecheck
bun run test
bun run format
```

### Documentation Standards

Use the IntelliGit TSDoc standard in [docs/tsdocs/TSDOC.md](docs/tsdocs/TSDOC.md) when documenting exported or boundary-facing TypeScript/TSX symbols. Prefer comments that capture contracts, invariants, side effects, and trust boundaries over comments that repeat TypeScript types. The rollout plan is tracked in [docs/tsdocs/codex-tsdoc-rollout-plan.md](docs/tsdocs/codex-tsdoc-rollout-plan.md).

Contributor and reviewer checklist:

- Update TSDoc in the same change that adds or changes exported/boundary-facing TypeScript or TSX symbols.
- Reject comments that only restate types, use vague verbs such as "handles" or "returns", or describe behavior that is no longer true.
- Keep the source documentation ratchet enabled; do not weaken lint enforcement to land undocumented exports.
- During release maintenance, scan for stale `@todo`, `TODO`, `FIXME`, `@deprecated`, and `@remarks` notes in `src` and `docs`.

### Manual Extension Test

```bash
bun install
bun run build
bun run package
code --install-extension intelligit-*.vsix
```

### Test Suite

```bash
# Run all unit and integration tests.
bun run test

# Watch mode.
bun run test -- --watch

# Run a specific test file.
bun run test -- tests/unit/gitops.test.ts

# Run tests matching a pattern.
bun run test -- -t "CommitPanelApp"
```

The Electron E2E suite uses a pinned VS Code build by default. To validate with
an existing installation, set `INTELLIGIT_VSCODE_EXECUTABLE` to its executable
path (outside this checkout):

```bash
INTELLIGIT_VSCODE_EXECUTABLE="/Applications/Visual Studio Code.app/Contents/MacOS/Code" \
  bunx playwright test --config playwright.e2e.config.ts --project=e2e \
  tests/e2e/fileContextAnnotateWithGitBlame.spec.ts
```

## Architecture

```text
GitExecutor (src/git/executor.ts — spawns the Git binary directly)
    |
GitOps (operations layer)
    |
View Providers (extension host orchestration)
    |
Webviews (React apps for commit panel and commit graph)
```

Data flow highlights:

1. Commit selection in the graph requests commit details from the extension host and updates the detail pane.
2. Branch selection filters the graph and clears stale commit detail state.
3. Commit panel file count updates the activity badge.
4. Refresh reloads branch state, history, and commit panel data together.

## Tech Stack

| Component       | Technology                       |
| --------------- | -------------------------------- |
| Extension host  | TypeScript, ES2022               |
| Git operations  | Git CLI via `node:child_process` |
| Webviews        | React 18                         |
| Graph rendering | HTML5 Canvas                     |
| Bundler         | esbuild                          |
| Package manager | Bun                              |
| Testing         | Vitest                           |
| Linting         | ESLint                           |
| Formatting      | Prettier                         |

## License

[MIT](LICENSE)
