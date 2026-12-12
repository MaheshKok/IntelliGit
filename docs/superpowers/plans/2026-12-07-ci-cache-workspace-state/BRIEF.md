# Brief: move the CI caches from globalState to workspaceState

_Written 7 December 2026 by goldfish G10 (CI Checks tab elephant E8) for the D1 planner. Every code pointer was read on `origin/main` 00e457be in the worktree `.claude/worktrees/ci-wsstate-plan`, unless marked otherwise._

## Locked intent

- The owner decided: **"move the CI caches to workspaceState"**. This happens before Phase 18 (#412), which turns the CI Checks tab and the HEAD CI notice on for users.
- **reviewPrompt keys stay global.** `src/services/reviewPrompt.ts` (setKeysForSync :182, get/update :185-186, :294, :377, :391, :415, :505, :569-570) is out of scope. The plan records its remaining exposure to the echo as a known risk and does not move it.
- This plan is for a later build. It must be complete enough that a builder can implement it without steering.

## Why (the mechanism, measured)

- VS Code 1.144.0 can overwrite an extension's **globalState** with an older copy, and the copy can stick. Saved VS Code source is in `/private/tmp/claude-501/s/321052482560/scratchpad/vs/` and `.../vsc/`. The chain:
  1. The window flushes storage 100 ms after a write (`vs/storage.ts:117`, `:292`).
  2. The main process debounces for 100 ms, re-reads the current value and sends it to every window, including the window that wrote it (`vs/em_storageIpc.ts:19`, `:43-68`, `:92-99`).
  3. `acceptExternal` overwrites the cache with no newer-or-older check (`vs/storage.ts:179-187`).
  4. `mainThreadStorage` forwards only PROFILE-scope changes, and only for extensions registered as shared. That covers globalState alone (`vsc/mainThreadStorage.ts:32-39`, `:50-52`).
  5. The extension host swaps its whole globalState copy (`vsc/extHostMemento.ts:37`), and the next write flushes that whole stale copy (`:46`).
- Measured on main 00e457be, with #511's write queue (`src/activation/globalStateQueue.ts:34-79`) in place:
  - **G8:** 168 of 384 trials read an old value when a second write came 100-200 ms after the first. Batches are in `/private/tmp/claude-501/s/902422686075/scratchpad/batches/`. With the queue off (b3), 100 ms and above lost 6-8 of 8.
  - **G9:** a third write inside that window made the loss permanent in 19 of 72 trials, against 0 of 72 without the third write. Logs are in `/private/tmp/claude-501/s/898887326311/scratchpad/batches/b4-lasting/run.log`. Per run at 150 ms: 2, 1, 1, 0. At 200 ms: 4, 4, 5, 2 (out of 6 each). The machine was heavily loaded, with a load average of 43 (`load.log`).
- The queue fixed only the fast echo.
- **workspaceState is never echoed:**
  - `MainThreadStorage` listens only to PROFILE scope (`vsc/mainThreadStorage.ts:32`).
  - The main-process change channel has only application and profile emitters (`vs/em_storageIpc.ts:77-100`).
  - `WorkspaceStorageDatabaseClient.onDidChangeItemsExternal = Event.None`, with the comment "unsupported for workspace storage because we only ever write from one window" (`vs/common_storageIpc.ts:191`).
  - The wholesale swap in `extHostMemento.ts:35-39` runs only for `shared === true`.

## Every CI globalState key today (re-verified on origin/main)

| Key (constant at) | Read | Write / clear | Awaited? |
|---|---|---|---|
| `intelligit.commitChecks.cache.v1` (`src/services/commitChecks/persistentCache.ts:12`) | `read()` :305 | `write()` :318; `clear()` :281 (`update(key, undefined)`) | awaited |
| `<cache.v1>.generation` (`clearGenerationKey`, persistentCache.ts:83-85) | `generation()` :296, called from `read()` :304; service.ts:374 at fetch start | `clear()` :280 (random UUID) | awaited |
| `intelligit.commitChecks.detailCache.v1` (`detailPersistentCache.ts:21`) | `read()` :274 | `write()` :299; `clear()` :254 | awaited |
| `<detailCache.v1>.generation` | `generation()` :264; detailService.ts:642 | `clear()` :253 | awaited |
| `intelligit.commitChecks.usualDurations` (`ciTiming.ts:20`) | `readStored()` :235 | `save()` :214 (serial queue); `clear()` :186 | save awaited; clear `void` |
| `intelligit.commitChecks.usualDurationsEpoch` (`ciTiming.ts:28`) | `readStored()` :234 | `writeEpoch()` :194, called with `void` from `clear()` :184 | `void` at the call site |
| legacy `intelligit.ci.commitStamp.v1:*` (`ciActionFence.ts:51`) | `moveLegacyStamps` :773-777 (`keys()` + `get`) | delete :794 (`.then(() => legacy.update(key, undefined))`, errors swallowed), called from the constructor :298 | not awaited |

- Construction is in one place, inline in `activateRepositoryMode` (`src/activation/repositoryMode.ts`):
  - :305 `new CommitChecksPersistentCache(context.globalState, …)`
  - :309 `new CiDetailPersistentCache(context.globalState, …)`
  - :323 `new UsualDurationCache({ store: context.globalState })`, with option type `Pick<vscode.Memento, "get" | "update">` (ciTiming.ts:35)
  - :296 `new CiActionFenceStore(context.workspaceState, …)` with :302 `legacyState: context.globalState`
- The persistent caches take a `CommitChecksPersistentState` (persistentCache.ts:104).
- `context` is the queue-wrapped child made by `queueGlobalStateWrites(vscodeContext)` (`src/extension.ts:40`). Its `globalState` is the write-queued wrapper. `workspaceState` is inherited unwrapped (`globalStateQueue.ts:34-79`).
- Already in workspaceState:
  - fence records under the prefix `intelligit.ci.actionFence.v1:` (ciActionFence.ts:38; load :301-306; write :640; key format :860, which carries the encoded repoKey)
  - `intelligit.ci.pendingObserved.v1` (headStatus.ts:33; read :340; write :359; gets workspaceState via headChecks.ts:170)
  - the E2E fixture `intelligit.e2e.ciFixture` (`src/e2e/ciFixture.ts:14`; read at repositoryMode.ts:410)
- Commit stamps are files under `globalStorageUri/ci-commit-stamps` (repositoryMode.ts:293-299). Tokens are in SecretStorage (`credentialStore.ts:74-94`).
- No-workspace mode (`activateNoWorkspaceMode`, `src/activation/onboarding.ts:93-95`) builds none of these stores. They exist only in `activateRepositoryMode`, which `activateNoRepositoryMode` gets as a callback (extension.ts:62-65). `registerCommitChecksAuthCommands` runs in every mode (extension.ts:50).

## Sign-out, clear, generation (facts for question 1)

- Sign-in and sign-out (`src/activation/commitChecksAuthCommands.ts:33`, then :82, :107, :136) touch only the credential store. They then call `refreshCommitCheckBadges`, which calls `clearChecksCache()` on commitGraph, sidebarGraph and undocked (repositoryMode.ts:1503-1505).
  - `CommitChecksService.clear()` (service.ts:303-313) and `CommitCiDetailService.clear()` (detailService.ts:563-571) call the persistent caches' `clear()`.
  - The planner must confirm that `clearChecksCache()` reaches `service.clear()`. The comment at commitChecksAuthCommands.ts:148 says refreshing clears the coordinator cache, but the lane did not trace the call. [ASSUMED]
- A config change under `intelligit.commitChecks` also calls both `clear()` methods (repositoryMode.ts:368-374).
- Generation semantics:
  - `read()` returns an empty payload when `payload.generation !== currentGeneration` (persistentCache.ts:306).
  - `set()` refuses a write whose captured generation differs (:180).
  - UsualDurationCache uses an epoch instead (ciTiming.ts:176-189, :254-265).
- **Every cache key already ends in the signed-in account** (`coordinator.ts:1191-1198`): `${provider.keyFor(ref)}@${hash}:${settingsFingerprint}[|account]`. Detail keys append `#detail` (:746). The comment there: saved results of another account, "including ones a failed clear left on disk, never match".
  - The account is read fresh on every operation, never memoized (coordinator.ts:1200-1203).
  - GitHub reads VS Code's own auth session, `account-<id>` or `signed-out` (`githubProvider.ts:350-360`).
  - GitLab and Bitbucket read their own `accountKey` (`gitlabProvider.ts:403`, `bitbucketCloudProvider.ts:227`, `bitbucketServerProvider.ts:172`), backed by SecretStorage tokens.
  - Every window of the profile shares both sources live.
- Keys carry provider + host + owner/repo + commit (`githubProvider.ts:345-348`), so one per-workspace store still keeps repos apart in a multi-root workspace.

## workspaceState facts (questions 2 and 4)

Sources are the saved 1.144.0 copies and the `microsoft/vscode` 1.144.0 tag, read 7 December 2026 by a triager lane.

- **Empty window:** workspaceState exists and is persisted. It is keyed by the empty window's own id: `basename(backupPath)`, `ext-dev`, or the constant `empty-window` (`desktop.main.ts resolveWorkspaceIdentifier`; storage at `workspaceStorageHome/<id>/state.vscdb`, `vs/storageMain.ts:418-420`, `:452-453`). Survival across restart for a plain empty window is **not confirmed**. In IntelliGit the CI stores are never built without a repository, so this matters only if repository mode can run in an empty window.
- **Multi-root:** one workspaceState per workspace, not per folder. The id is an md5 of the `.code-workspace` path. Untitled workspaces get a random id and their storage is marked obsolete on delete. A single folder's id is md5(fsPath + ctime/inode), so a deleted and recreated folder gets a new, empty state.
- **Two windows on one workspace:** not possible. Per `IBaseWorkspaceIdentifier`, "It is not possible to open a workspace with the same `id` in multiple windows", and `windowsMainService.doOpen` skips already-open folders.
- **Size:** no hard per-key or total cap was found. Above 512 KB of the extension's whole state string, VS Code logs a warning advising `storageUri` (`LARGE_STATE_WARNING_THRESHOLD`, `vsc/extensionStorage.ts:47`, `:163-164`). The same check runs for both scopes.
- Today's caps:
  - snapshot store: 2000 entries max (persistentCache.ts:13); "none" snapshots last 1 h (:14), others 24 h (`PERSISTED_MAX_AGE_MS`, ciActionFence.ts:44); trimmed by last access (:331-342)
  - detail store: 200 entries max (detailPersistentCache.ts:22), 24 h
  - usualDurations: 24 h (ciTiming.ts:19), 200 entries max (:30)
  - Each of these caps would now apply per workspace.
- **Write semantics:** `update()` changes the in-memory value at once. A zero-delay scheduler sends the whole object over RPC (`extHostMemento.ts:41-56`, `:78-84`). The renderer flushes after 100 ms, every 60 s when idle, and with `flush(0)` at shutdown.
- **Profiles:** a profile switch replaces only profile storage. workspaceState is unaffected (`vsc/platformStorage.ts:752`).
- **Remote:** workspaceState is stored on the client machine's `workspaceStorage/<id>` (inferred, not confirmed).

## User journeys and failure cases the plan must prove

1. **Normal use, one window:** CI badges, the CI Checks tab and the HEAD notice load from cache after a reload and a restart, exactly as today.
2. **Slow echo:** CI cache writes 100-200 ms apart, followed by a third write, never lose a value. This needs the regression E2E below.
3. **Sign-out in window A while window B (another workspace) is open:** B never shows the signed-out account's cached CI results. A **closed** workspace C, reopened later, never shows them either. The plan states what stays on disk and for how long.
4. **Clear the CI cache** (a settings change under `intelligit.commitChecks`, or sign-in/sign-out): what clears in this workspace, what clears in other workspaces, and why that is acceptable or PENDING-OWNER.
5. **Two workspaces open:** each keeps its own cache. Neither overwrites the other's. Note that today they share one global cache.
6. **No-folder window and multi-root workspace:** the expected behaviour, cited.
7. **Upgrade from a version with global caches:** the first activation after the upgrade, what happens to the old global keys, and what the user sees (a cold cache, or a seeded one).
8. **Crash or reload mid-migration** (for example during the old-key delete): the next activation converges, and nothing is lost that matters.
9. **Downgrade to the previous version after upgrading:** that version reads the global keys again. State what it sees.

## Questions the plan must answer with evidence

A promise the plan narrows or defers is PENDING-OWNER, never a default.

1. Sign-out and "clear CI cache". Today one global clear or generation bump reaches every workspace. Per-workspace caches need a design that keeps other workspaces from showing the signed-out account's cached results. A generation key left in globalState would itself be echo-exposed, so name the design and what a stale generation read would do. The account-bound keys above are the starting evidence. Any cross-workspace purge (for example a signal through SecretStorage, which every window shares) must be shown from source to be free of the echo, or be marked PENDING-OWNER.
2. No-folder windows and multi-root workspaces (facts above).
3. Existing users' old global keys: delete them once through the queue, leave them, or read them once to seed. Weigh data volume against a cold cache. Every entry has a TTL of at most 24 h.
4. Cache size per workspace database; duplication across workspaces.
5. Tests and E2E (see below).
6. Whether the legacy commitStamp cleanup (`ciActionFence.ts:771-794`, via repositoryMode.ts:302) should keep touching globalState at all. Its deletes are queued globalState writes, so they open echo windows for other global keys such as reviewPrompt's.

## Tests and E2E today

- `src/e2e/allowlist.ts:44-55`, `MEMENTO_ALLOWLIST: Record<"global"|"workspace", AllowlistEntry[]>`, is scope-aware (`tests/unit/e2e/allowlist.test.ts:46-47`).
  - Workspace: `intelligit.selectedRepositoryRoot`, `intelligit.undockedSelectedRepositoryRoot`, `intelligit.e2e.ciFixture`.
  - Global: `intelligit.reviewPrompt.status`, `intelligit.reviewPrompt.installedAt`, `intelligit.commitChecks.cache.v1`, and the echo trigger `intelligit.e2e.globalStateEcho`.
  - The detail-cache, ciTiming and generation keys are not listed.
- `src/e2e/handlers/mementoHandler.ts` takes `{scope, key, operation: seed|snapshot|reset}`.
  - It rejects keys not on the list (:25-30).
  - A global seed of the echo key runs `runGlobalStateEchoTrials` (:34-39).
  - It receives the queue-wrapped context (`src/extension.ts:40-43` → `src/e2e/controlChannel.ts:208`).
- `tests/e2e/globalStateEcho.spec.ts` covers delays `[0,1,2,5,10,25]` only, so it guards the queue (the fast echo), not the slow echo.
- G9's uncommitted probe is preserved as the patch `.git/intelligit-archive/g9-lasting-echo-probe.patch` in the main checkout (base 00e457be; 4 files: `src/e2e/globalStateEcho.ts`, `src/e2e/handlers/mementoHandler.ts`, `tests/e2e/globalStateLastingEcho.spec.ts`, `tests/e2e/globalStateLateEcho.spec.ts`). Its worktree `.claude/worktrees/ci-lasting-echo` was removed on 7 December 2026. Line numbers below are in the patched files: `runLastingEchoTrials` is `src/e2e/globalStateEcho.ts:182-248` (keys and constants :182-184, function :191-248), and the spec is `tests/e2e/globalStateLastingEcho.spec.ts:1-58`. To read it, apply the patch to a scratch copy of the base files; never apply it to a working tree, and never edit the archive.
  - Per trial: write a baseline to k1-k3, settle 1500 ms, write A to k1, sleep D, write B to k2, sleep 40 ms, write C to k3, settle 1500 ms, then check k2 and k3.
  - D is 100, 150 or 200 ms, 6 trials per delay. Each trial takes about 3.1 s plus D (estimate).
  - The control arm skips C.
  - It writes through the queue-wrapped globalState. The probe only logs counts and asserts nothing.
- Unit tests:
  - `tests/unit/services/commitChecks/persistentCache.test.ts`, `persistentCache.completion.test.ts`
  - detail cache in `changedSinceGreenCaches.test.ts:163`, `accountBoundToToken.test.ts:358`, `bitbucketCloudDetail.test.ts:1034,1083`
  - `ciTiming.test.ts:888-974` (restart, two windows)
  - `ciActionFence.test.ts:42,56,1205`
  - legacy stamps: `ciCommitStamp.test.ts:62`, `ciCommitStampWindows.test.ts:50`, `ciCommitStampFiles.test.ts:1049,1080`
  - There is no shared Memento fake; each test file defines its own `memento()`.
- Host E2E: `bun run test:e2e` lists its specs explicitly (package.json:1673), so a new spec must be added there. E2E workflows: `.github/workflows/e2e.yml:66` (PR), `publish.yml:243`, `e2e-nightly.yml:45`, `e2e-insiders.yml:38`. There is also an inventory at `tests/e2e/coverage-manifest.ts` (`e2e-nightly.yml:22`).

**Regression E2E requirement:** a committed spec that fails on today's main for the slow-echo reason and passes after the move. Model it on G9's lasting trial, but write through the real CI stores (or instances built over the same Memento and key), not synthetic keys. The loss rate varies from run to run, so the plan must state how many trials at which delay make "red on main" near-certain, using G9's numbers. It must also say how the spec stays green and fast after the move.

## Constraints

- **Hardcoded vs dynamic (binding):** a value with a source of truth (version, ids, storage keys, timeouts) is read at run time from that source and fails loudly when missing, never a guessed constant. Storage keys stay the existing module constants. They are not exported today (the planner checked this), so export them where tests need them. A test refers to the constant, never a copied string. Deliberate design constants (a trial count, a delay) stay named constants with a one-line reason.
- Smallest complete change. Keep the stores' structure and their `Memento`-shaped parameters. Do not add an abstraction nobody needs.
- Repository rules (`CLAUDE.md`, `AGENTS.md`, `.claude/CLAUDE.md`):
  - CHANGELOG entries in plain user language.
  - Every PR bumps the version and the CHANGELOG, including test-only PRs.
  - l10n ships with its phase.
  - GitNexus impact before editing a symbol, and `detect_changes` before committing.
  - Never `--no-verify`.
- GitNexus impact, run 7 December 2026 on the main checkout's index. That index was built on `feat/ci-checks-tab` 3d70e160, **not** origin/main, so treat counts as approximate:
  - `CommitChecksPersistentCache` HIGH (14 direct; flows `activateRepositoryMode`, `refreshCommitCheckBadges`)
  - `CiDetailPersistentCache` CRITICAL (12 direct; 38 flows, mostly reached through broad activation paths)
  - `CiActionFenceStore` MEDIUM (6 direct)
  - `UsualDurationCache` not found in the index (risk UNKNOWN; confirm callers by text search)
  - The builder re-runs impact on its own tree.

## Check commands (package.json:1637-1680)

- Unit: `bun run test` (builds first, then `bun vitest run`)
- Typecheck: `bun run typecheck`
- Lint: `bun run lint`, `bun run lint:strict`, `bun run lint:complexity`
- Format: `bun run format:check`
- Build: `bun run build`
- l10n and manifest: `bun run l10n:validate`, `bun run l10n:audit`, `bun run verify:manifest`; also `bun run deps:check`, `bun run architecture:check`
- E2E (host): `bun run test:e2e`. E2E (container): `bun run test:e2e:container`.

## Options already rejected

- **Fix it inside the write queue** (delay or space writes): this depends on VS Code's internal 100 ms timings, which are not an API and can change in any release. The queue already fixed the fast echo and cannot see the slow one.
- **Keep the caches in globalState:** measured permanent loss (G9, 19 of 72).

## Out of scope

Building anything; moving the reviewPrompt keys; the `globalStateEcho.spec.ts:24` flake (the owner is deciding separately); two-window cases beyond what question 1 needs; #504, #506, #507, #509, #442; Phase 18 itself.
