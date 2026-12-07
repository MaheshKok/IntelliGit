# Plan: Move the CI caches from globalState to workspaceState
_Written by opus-planner (D1) from BRIEF.md on 7 December 2026; facts corrected by Root; attacked by Fable (D3, 4 findings fixed); Codex round 1 (gpt-6.2-sol, xhigh) returned REVISE with 12 findings, all triaged in one fix round (PLAN.review-log.md). The owner resolved PENDING-OWNER-1 on 7 December 2026 (accepted; follow-up #513). Codex round 2 (same model and effort) returned REVISE with 12 findings, all triaged in one fix round (PLAN.review-log.md). The round 2 fixes have not been re-reviewed by Codex._

## Goal

VS Code 1.144.0 can replace an extension's whole globalState copy with an older one, and a write made during that window saves the old copy for good [FACT: BRIEF.md:13-18]. G9 measured it on main 00e457be, with #511's write queue in place: when a third write came during the window, 19 of 72 trials lost a value for good [FACT: BRIEF.md:21]. IntelliGit keeps its CI result caches in globalState [CODE: src/activation/repositoryMode.ts:305, :309, :323]. A lost save costs a refetch. A restored older copy can bring back an entry that a later write removed, or undo a clear's generation. The owner decided to "move the CI caches to workspaceState" before Phase 18 (#412) ships the CI Checks tab [FACT: BRIEF.md:7].

In scope:
- the six CI keys (`intelligit.commitChecks.cache.v1` and its `.generation`, `intelligit.commitChecks.detailCache.v1` and its `.generation`, `intelligit.commitChecks.usualDurations`, `intelligit.commitChecks.usualDurationsEpoch`);
- the old global copies of those keys: the three payload keys are deleted, and the three small generation and epoch markers are deliberately left in place (D2);
- a decision on the legacy `intelligit.ci.commitStamp.v1:*` cleanup;
- a slow-echo regression E2E that is red before the move and green after;
- the unit tests, allowlist changes and E2E handler changes that go with them.

reviewPrompt keys stay global [FACT: BRIEF.md:8].

**Next deliverable:** one pull request that holds Phase 1 (the red regression spec, plus a neutral scope selector) and Phase 2 (the move). Phase 1 never merges on its own.

**Ambitious mode (two bars and the scheme):**
- **Baseline:** move the six CI keys to workspaceState, delete the three old global payloads once, and add the red-then-green slow-echo E2E.
- **Ambitious:** also restore "sign-out and CI settings changes clear saved CI results in every workspace" with a clear-token file under `globalStorageUri`. That is the echo-free channel the commit-stamp files already use [CODE: src/activation/repositoryMode.ts:291-299]. It would remove PENDING-OWNER-1's narrowing. Expected gain: no saved results of a signed-out account stay on disk in other workspaces. Extra work: about one phase (estimate), meaning one file read on each store read, one write on each clear, and tests. The owner deferred it to follow-up issue https://github.com/MaheshKok/IntelliGit/issues/513.
- **Scheme:** `baseline`. The owner settled the scope on 7 December 2026: the narrowing is accepted (PENDING-OWNER-1, RESOLVED), and the clear marker file is follow-up #513, outside this plan and not a blocker for Phase 18. No gate check is needed.

## Reference behaviour

There is no product reference. The behaviour comes from VS Code 1.144.0's storage implementation. The saved source was read by earlier lanes; this plan cites it through the brief and did not re-read it.

- **globalState is echoed.**
  - The window flushes storage 100 ms after a write.
  - The main process debounces for 100 ms, re-reads the value and sends it to every window, the writer included.
  - `acceptExternal` overwrites the cache with no newer-or-older check.
  - `mainThreadStorage` forwards only PROFILE-scope changes, and only for shared (globalState) mementos.
  - The extension host swaps its whole globalState copy, and the next write flushes that whole copy.
  - [FACT: BRIEF.md:14-18, citing `vs/storage.ts:117,:292,:179-187`, `vs/em_storageIpc.ts:19,:43-68,:92-99`, `vsc/mainThreadStorage.ts:32-39,:50-52`, `vsc/extHostMemento.ts:37,:46`]
- **workspaceState is never echoed.**
  - `MainThreadStorage` listens only to PROFILE scope.
  - The main-process change channel has only application and profile emitters.
  - `WorkspaceStorageDatabaseClient.onDidChangeItemsExternal = Event.None`, with the comment "we only ever write from one window".
  - The wholesale swap runs only for `shared === true`.
  - [FACT: BRIEF.md:23-27, citing `vsc/mainThreadStorage.ts:32`, `vs/em_storageIpc.ts:77-100`, `vs/common_storageIpc.ts:191`, `vsc/extHostMemento.ts:35-39`]
- **workspaceState identity.**
  - There is one store per workspace: a folder is keyed by md5(fsPath + ctime/inode), a `.code-workspace` by md5 of its path, and an untitled workspace by a random id.
  - One workspace cannot be open in two windows.
  - An empty window has its own id. Survival across restart is unconfirmed.
  - A profile switch does not touch workspaceState.
  - [FACT: BRIEF.md:76-78, :86]
- **Write semantics.** `update()` changes memory at once and sends the whole object over RPC. The renderer flushes after 100 ms, every 60 s when idle, and with `flush(0)` at shutdown [FACT: BRIEF.md:85].
- **Size.** No hard cap exists. VS Code logs a warning above 512 KB of an extension's state string, and the same check runs for both scopes [FACT: BRIEF.md:79].

## Current state and gap

Code read on origin/main 00e457be in this worktree.

- **Stores:**
  - `CommitChecksPersistentCache` keeps one payload under `DEFAULT_STORAGE_KEY = "intelligit.commitChecks.cache.v1"` [CODE: src/services/commitChecks/persistentCache.ts:12] and a clear generation under `${storageKey}.generation` [CODE: persistentCache.ts:83-85].
  - `clear()` writes a random generation, then deletes the payload [CODE: persistentCache.ts:277-292].
  - `read()` treats a payload whose generation differs as empty [CODE: persistentCache.ts:303-308].
  - `set()` refuses a write whose captured generation differs [CODE: persistentCache.ts:180].
  - `CiDetailPersistentCache` mirrors this under `"intelligit.commitChecks.detailCache.v1"` and reuses `clearGenerationKey` [CODE: src/services/commitChecks/detailPersistentCache.ts:11-21, :250-265].
  - `UsualDurationCache` keeps `STORE_KEY = "intelligit.commitChecks.usualDurations"` and `EPOCH_KEY = "intelligit.commitChecks.usualDurationsEpoch"` [CODE: src/services/commitChecks/ciTiming.ts:20, :28]. Its `clear()` writes both without awaiting [CODE: ciTiming.ts:176-189].
  - None of these four key constants is exported today (each is a plain `const`). The brief's "existing exported constants" is not accurate [CODE: persistentCache.ts:12; detailPersistentCache.ts:21; ciTiming.ts:20, :28].
- **Construction:**
  - The CI stores are constructed only in `activateRepositoryMode`, each over `context.globalState` [CODE: repositoryMode.ts:305, :309, :323].
  - `context` is the queue-wrapped child, so its `globalState` is the write-queued wrapper and its `workspaceState` is unwrapped [FACT: BRIEF.md:47].
  - The fence store already uses `context.workspaceState`, guarded as optional because "activation test contexts omit it" [CODE: repositoryMode.ts:289-296]. It moves the legacy global stamps through `legacyState: context.globalState` [CODE: repositoryMode.ts:302; ciActionFence.ts:298, :771-797].
- **Clear paths:**
  - A configuration change under `intelligit.commitChecks` calls `commitChecksService.clear()` and `commitCiDetailService.clear()` [CODE: repositoryMode.ts:368-374].
  - Sign-in and sign-out run `refreshCommitCheckBadges`, which calls `clearChecksCache()` on each graph [CODE: repositoryMode.ts:1498-1505].
  - `clearChecksCache()` calls `this.commitChecks.clear()` on a `CommitChecksCoordinator` [CODE: src/views/CommitGraphViewProvider.ts:121, :279-282; src/views/UndockedViewProvider.ts:271, :460-464].
  - `CommitChecksCoordinator.clear()` calls `this.service.clear()`, `this.detailService.clear()`, `requiredChecks.clear()` and `attemptReads.clear()` [CODE: src/services/commitChecks/coordinator.ts:297-303].
- **Account binding:**
  - Every snapshot and detail cache key ends in the account read at that moment: `${keyFor(ref)}@${hash}:${settingsFingerprint}|account` [CODE: coordinator.ts:1191-1198].
  - The account is never memoized [CODE: coordinator.ts:1200-1203].
  - Detail keys append `#detail` [CODE: coordinator.ts:746].
  - When a provider returns no account, the suffix is empty [CODE: coordinator.ts:1196].
- **E2E:**
  - `MEMENTO_ALLOWLIST.global` lists `"intelligit.commitChecks.cache.v1"` as a literal [CODE: src/e2e/allowlist.ts:48-54].
  - `allowlist.ts` must stay free of `vscode` and `node` imports because webview bundles include it [CODE: allowlist.ts:4-6].
  - The memento handler checks the allowlist first, then sends a seed of the echo trigger to `runGlobalStateEchoTrials` [CODE: src/e2e/handlers/mementoHandler.ts:25-43].
  - The committed echo spec covers delays 0-25 ms only, so it guards the fast echo [FACT: BRIEF.md:122].
  - G9's lasting probe is preserved as "the G9 patch": `.git/intelligit-archive/g9-lasting-echo-probe.patch` in the main checkout (base 00e457be). Its worktree was removed. Every `G9 patch` citation below gives a file and a line *in the patched file*; to read one, apply the patch to a scratch copy of the base files, never to a working tree.
  - The probe's trial: baseline, settle 1500 ms, A to k1, wait D, B to k2, wait 40 ms, C to k3, settle 1500 ms, check k2 and k3 [CODE: G9 patch, src/e2e/globalStateEcho.ts:182-248]. It asserts nothing and only logs counts [CODE: G9 patch, tests/e2e/globalStateLastingEcho.spec.ts:48-53].

| Needed behaviour | Exists | Missing |
|---|---|---|
| CI caches in a store VS Code never echoes | All three stores over globalState (repositoryMode.ts:305, :309, :323) | Move to workspaceState through one selector |
| Key constants tests and cleanup can import | Module-local `const`s | `export` on the four constants (no rename) |
| Old global copies removed | Nothing | Delete once per activation while present |
| Slow-echo regression guard | Fast-echo spec only (delays 0-25) | Spec through the real CI stores, red before and green after |
| Allowlist matches the store scope | cache.v1 in `global` (allowlist.ts:51) | Move to `workspace`; add the probe trigger |
| Clear reaches other workspaces | One global generation and payload (persistentCache.ts:277-292) | Narrowed, accepted by the owner (PENDING-OWNER-1, RESOLVED); a clear for every workspace is follow-up #513 |

## User journeys

Each journey names the test that walks it. The test ids refer to the Edge cases table below.

1. **Normal use, one window.** The user opens a repository folder. CI badges, the CI Checks tab and the HEAD notice fetch, then save to the workspace's store. After **Developer: Reload Window** or a full restart, the same views fill from the saved store wherever today's code would hit its cache.
   - A cache hit needs a saved entry under the same key (provider ref, commit, settings fingerprint and account), younger than its TTL, matching the store's generation, and not refused by stamps or fences [CODE: coordinator.ts:1195-1197; persistentCache.ts:303-308].
   - A persistent hit shows in the CI trace as the `hit-l2` outcome [CODE: src/services/commitChecks/ciTrace.ts:17; service.ts:186; detailService.ts:376].
   - Expected fetches stay as today. For example, the HEAD notice forces a settlement-detail read when a saved pending observation exists [CODE: src/services/commitChecks/headStatus.ts:1033-1060].
   - Today the HEAD notice and CI diagnostics run only while the E2E control channel is active [CODE: src/activation/headChecks.ts:89, :140]. For users the surfaces are the badges and the Checks tab; the HEAD surface is checked under the E2E gate (Phase 2 review gate).
   - Covered by E2 (the stores write workspaceState), the existing store unit tests (behaviour over any memento) and the Phase 2 review-gate manual check, which covers all three surfaces after a reload and after a fresh process launch. No automated restart E2E exists; see Risks R7.
2. **Slow echo.** CI cache writes 100-200 ms apart, followed by a third write, all keep their values. Covered by E1, the slow-echo E2E spec.
3. **Sign-out in window A while window B (another workspace) is open, and workspace C is closed.**
   - A clears its own store. For a GitHub session change, every open window, B included, also clears its own store through the `onDidChangeSessions` listener [CODE: repositoryMode.ts:1550-1555; cross-window firing ASSUMED, see journey 4]. For GitLab and Bitbucket, only A clears.
   - B's next *read* builds keys with the identity read at that moment (`signed-out`, or another identity), so B's saved entries never match on a fresh read while that identity differs [CODE: coordinator.ts:1191-1203]. The identity is the account id for GitHub [CODE: githubProvider.ts:351-356] and a SHA-256 fingerprint of the token for GitLab, Bitbucket Cloud and Bitbucket Server [CODE: credentialStore.ts:20-34; gitlabProvider.ts:403-405; bitbucketCloudProvider.ts:227-228; bitbucketServerProvider.ts:172-173]. When the same identity returns, see PENDING-OWNER-1 impact (iv).
   - Results B has *already rendered* are a separate case. When A's sign-out does not reach B (GitLab and Bitbucket), B's open Checks detail keeps showing completed detail until its next invalidation or read [CODE: src/webviews/react/commit-info/checks/useCommitCiDetail.ts:121-145; it drops the shown detail only on a `commitCiDetailInvalidated` message, :122-125]. This is unchanged from today, because today's global clear does not refresh B's views either. It is listed under PENDING-OWNER-1 so the owner sees it.
   - C behaves the same way when it is reopened.
   - B's and C's saved entries stay on disk until each store trims them (a read hit or a write in that workspace) or clears. A workspace that is never reopened keeps them as long as VS Code keeps its workspaceStorage folder [ASSUMED].
   - This is narrower than today: PENDING-OWNER-1. Covered by E13 (account-bound keys, existing test plus a mutation).
4. **Clear the CI cache.**
   - A change to `intelligit.commitChecks` settings fires the configuration event in each open window, and each window clears its own workspace store [CODE: repositoryMode.ts:368-374]. That every window gets the event for user-level settings is [ASSUMED]; Phase 2 Build step 2b checks it.
   - Closed workspaces are not cleared. The settings fingerprint in each key [CODE: coordinator.ts:1197] covers only `ciCdPattern` (its source and flags) [CODE: src/services/commitChecks/settingsConfig.ts:78-81; CommitGraphViewProvider.ts:266; UndockedViewProvider.ts:446]. So a `ciCdPattern` change makes a closed workspace's entries unmatchable while the pattern differs. If the pattern is changed back while that workspace stays closed, its old entries match again. They were computed under that same pattern, so they are not wrong for it.
   - A change to any other `intelligit.commitChecks` setting (for example `enabled` or `providers`) clears every open window that sees the change [CODE: repositoryMode.ts:368-375], but leaves a closed workspace's entries matchable when it is reopened. This is part of PENDING-OWNER-1 (impact vi); see R4.
   - These settings may also be set per workspace [CODE: package.json:1579-1632]. A workspace-level edit fires the configuration event only in that workspace's window and clears only that workspace's store. That store is the only one the setting applies to, so the scope is correct.
   - Settings read once at activation stay in use until reload, as today.
   - What stays visible right after a settings edit: the listener clears the stores but posts no `commitCiDetailInvalidated` [CODE: repositoryMode.ts:368-374]. That message is posted only from `clearChecksCache` and `refreshChecksTab` [CODE: CommitGraphViewProvider.ts:281; UndockedViewProvider.ts:463; CommitInfoViewProvider.ts:338]. So completed detail already shown in the Checks tab of the window where the setting changed stays visible until its next read or invalidation. The next detail request, the badges' next read and a reload all read the cleared store. The HEAD monitor restarts separately [CODE: src/activation/headChecks.ts:248-253]. This is unchanged from today. The Phase 2 manual check tells the states apart by the CI trace: no `hit-l2` for an entry saved before the edit.
   - Sign-in and sign-out reach depends on the provider:
     - GitHub: every window registers `vscode.authentication.onDidChangeSessions` and runs `refreshCommitCheckBadges` for the `github` provider [CODE: repositoryMode.ts:1550-1555]. So a GitHub session change clears every *open* window's own store. That VS Code fires this event in every window's extension host is [ASSUMED]; Phase 2 Build step 2b checks it in the saved 1.144.0 source.
     - GitLab and Bitbucket: their tokens are in SecretStorage, and the commands run `refreshCommitCheckBadges` only in the command's window [CODE: commitChecksAuthCommands.ts:82, :107, :136]. So other open windows are not cleared.
     - Closed workspaces are never cleared, whatever the provider (PENDING-OWNER-1).
   - Covered by E14 (the activation wiring test asserts the clear lands in workspaceState).
5. **Two workspaces open.** Each has its own store, and neither overwrites the other [FACT: BRIEF.md:77-78]. Today they share one global payload. This is a platform fact; no IntelliGit test adds evidence beyond E2.
6. **No-folder window and multi-root workspace.**
   - A no-folder window builds no CI store [FACT: BRIEF.md:53].
   - A multi-root workspace has one store for all its repositories, kept apart by keys that carry provider, host, owner/repo and commit [FACT: BRIEF.md:70]. The caps (2000 snapshots, 200 details, 200 baselines) are shared by that workspace's repositories, as today's global caps are shared by all.
   - An untitled workspace's store is dropped when the workspace is deleted [FACT: BRIEF.md:77], which costs a cold cache.
   - No new test; see E15 and E19.
7. **Upgrade from a version with global caches.** On the first activation in each workspace, the new stores read an empty workspaceState and the badges and tab refetch once (a cold cache). The three old global payload keys are deleted if present. The generation and epoch markers stay (D2). The user sees one loading pass per workspace. Covered by E4 and E7.
8. **Crash or reload mid-cleanup.** The cleanup deletes only keys still present and runs on every repository-mode activation, so the next repository-mode activation finishes it. An empty window or a folder without a repository does not run it [CODE: src/extension.ts:55-69]; the retry waits for the next window that opens a repository. Nothing the new version reads depends on it. Covered by E5 and E6.
9. **Downgrade after upgrading.** The previous version reads the global payloads.
   - If the cleanup converged, they are gone and it shows a cold cache.
   - If a delete failed, or an old-version window wrote them again, the previous version reads those surviving global payloads under its own generation, account and fingerprint checks, exactly as it would have without this change.
   - A clear performed while downgraded (sign-out, settings) touches only globalState. It never reaches the workspaceState copies. A later re-upgrade reads those copies when they are 24 h old or younger, still subject to the account, fingerprint, stamp and generation checks. This is PENDING-OWNER-1 impact (viii).
   - The stamp files are shared across versions [CODE: ciActionFence.ts:46-51]. There is no automated test, because a unit test cannot run two extension versions. This is a manual check at the Phase 2 review gate (downgrade, clear, re-upgrade, confirm which scope each read used).

## Failure and recovery

| Boundary written | Failure before the write | Failure after the write | During a refresh | After a restart |
|---|---|---|---|---|
| workspaceState: snapshot and detail stores (payload and generation) | Fetch result not saved; the next view refetches (as today) | Lost if the window dies inside the 100 ms flush delay [FACT: BRIEF.md:85]; that entry refetches | `clear()` failing writes an empty payload and rejects, so the caller fails closed for the session [CODE: persistentCache.ts:270-291; detailPersistentCache.ts:250-260]; unchanged | Payload read; TTL, generation, stamp, fence, account and fingerprint checks apply; a new workspace id (recreated folder) means a cold cache |
| workspaceState: usualDurations and its epoch | A failed save only costs a refetch; the chain continues [CODE: ciTiming.ts:221-225] | Same flush window | A failed epoch write leaves the epoch pending, and this window ignores saved baselines [CODE: ciTiming.ts:191-199]; unchanged | Baselines 24 h old or younger, per workspace |
| globalState: one-time delete of the three old payload keys (queue-wrapped) | Key stays; the next repository-mode activation retries | An echo can put a deleted key back; the next repository-mode activation deletes it again | Not involved | Remaining keys deleted at the next repository-mode activation (not in an empty window or a folder without a repository); the user sees nothing, because the new version never reads them |
| globalState: legacy stamp deletes (unchanged code) | Kept for the next start [CODE: ciActionFence.ts:794-796] | An old window may put a key back; moved at the next start [CODE: ciActionFence.ts:766-770] | Not involved | As today |
| workspaceState: a clear racing a reload or quit (sign-out or a settings change, then reload or quit within milliseconds) | (a) Shutdown before the clear's generation marker reaches VS Code, for example while the clear waits behind another store operation in `enqueue` [CODE: persistentCache.ts:321-329]: the pre-clear payload and generation persist. On restart they are readable as far as the generation goes. A sign-out is still covered, because the restarted window reads a different account and the keys no longer match [CODE: coordinator.ts:1195-1203]. A `ciCdPattern` change is covered by the fingerprint. Other settings changes are not (the same exposure as PENDING-OWNER-1 impact vi) | (b) The marker landed but the payload delete did not: the payload carries the old generation and stays unreadable after restart [CODE: persistentCache.ts:303-308] | (c) The marker write fails and the fallback empty-payload write also fails: the store rejects. That window fails closed for the session (the service's readable promise [CODE: service.ts:303-313]). After a restart the outcome is case (a). Today's globalState has the same outcome for this case | Two layers. (1) A clear still waiting in a store's own `enqueue` chain has issued no `update` yet [CODE: persistentCache.ts:277-278, :322-323], and `deactivate` drains only the globalState wrapper's queue [CODE: extension.ts:78-79; globalStateQueue.ts:12-13, :34-38]. Such a clear is lost on quit: case (a). This is unchanged from today (R14). (2) Whether VS Code flushes a workspaceState `update` already issued during extension-host shutdown is [ASSUMED]. Phase 2 Build step 2a checks the saved 1.144.0 source and, if such an update can be dropped, awaits the services' pending clears in `deactivate`, which drains layer (1) as well |
| E2E probe (E2E host only) | The spec fails with the probe's error | Probe store writes stay in the throwaway E2E profile; a `finally` clears both stores | Not involved | Not applicable: each run launches a fresh host [ASSUMED] |
| Mixed versions (an old-version window still open after the update) | Not involved | The old window writes the global payloads again; the next new-version repository-mode activation deletes them. The generation and epoch markers are never deleted, so the old window's clear ordering keeps working: a payload an echo restores from before its last clear still carries the old generation and stays unreadable [CODE: persistentCache.ts:296, :303-308] | The old window's reads hit a cold cache and refetch | Converges once every window runs the new version |

## Technical design

### Keys after this plan

| Key | Today | After | Written by | Old global copy |
|---|---|---|---|---|
| `intelligit.commitChecks.cache.v1` | globalState | workspaceState | `CommitChecksPersistentCache` | Deleted once while present |
| `intelligit.commitChecks.cache.v1.generation` | globalState | workspaceState (with its payload) | `clear()` | Left in place (D2) |
| `intelligit.commitChecks.detailCache.v1` | globalState | workspaceState | `CiDetailPersistentCache` | Deleted once while present |
| `intelligit.commitChecks.detailCache.v1.generation` | globalState | workspaceState (with its payload) | `clear()` | Left in place (D2) |
| `intelligit.commitChecks.usualDurations` | globalState | workspaceState | `UsualDurationCache` | Deleted once while present |
| `intelligit.commitChecks.usualDurationsEpoch` | globalState | workspaceState | `UsualDurationCache.clear()` | Left in place (D2) |
| `intelligit.ci.commitStamp.v1:*` (legacy) | globalState, read and deleted only | Unchanged | `moveLegacyStamps` | Unchanged (decision D3) |
| `intelligit.ci.actionFence.v1:*`, `intelligit.ci.pendingObserved.v1`, `intelligit.e2e.ciFixture` | workspaceState | Unchanged | — | — |
| reviewPrompt keys | globalState | Unchanged (owner) | `reviewPrompt.ts` | — |

The key strings do not change. Only the Memento changes. Every reference in new code and tests goes through the exported constants and `clearGenerationKey()`, never a retyped string.

### Components (numbered steps)

1. **Export the four key constants without renaming them.** Add `export` to `DEFAULT_STORAGE_KEY` (persistentCache.ts:12), `DEFAULT_STORAGE_KEY` (detailPersistentCache.ts:21), `STORE_KEY` (ciTiming.ts:20) and `EPOCH_KEY` (ciTiming.ts:28). Importers alias them (`import { DEFAULT_STORAGE_KEY as SNAPSHOT_CACHE_KEY } from ".../persistentCache"`). [PROPOSED]
2. **Scope selector** in a new file, `src/services/commitChecks/ciCacheState.ts`:
   - Phase 1 (neutral): `export function ciCacheState(context: Pick<vscode.ExtensionContext, "globalState">): vscode.Memento { return context.globalState; }`
   - Phase 2: `export function ciCacheState(context: Pick<vscode.ExtensionContext, "workspaceState">): vscode.Memento { return context.workspaceState; }`. Its one-line comment says why: VS Code never echoes workspaceState back over newer writes.
   - Use `import type * as vscode from "vscode"` (type-only).
   - It is the single place the scope is chosen. Production and the E2E probe both go through it, so the regression spec follows production's choice. [PROPOSED]
3. **Production call sites** (`repositoryMode.ts`):
   - :305 `new CommitChecksPersistentCache(ciCacheState(context), {…})`
   - :309 `new CiDetailPersistentCache(ciCacheState(context), {…})`
   - :323 `new UsualDurationCache({ store: ciCacheState(context) })`
   - The options stay byte-for-byte as they are. :302 `legacyState: context.globalState` stays.
4. **One-time cleanup** (Phase 2), in `ciCacheState.ts`:
   ```ts
   export async function deleteGlobalCiCaches(globalState: Pick<vscode.Memento, "get" | "update">): Promise<void>
   ```
   - The key list is `[SNAPSHOT_CACHE_KEY, DETAIL_CACHE_KEY, USUAL_DURATIONS_KEY]`, built from the imports. The three markers (`clearGenerationKey(SNAPSHOT_CACHE_KEY)`, `clearGenerationKey(DETAIL_CACHE_KEY)` and `USUAL_DURATIONS_EPOCH_KEY`) are deliberately not deleted (D2). A one-line comment says why: an old-version window still open must keep its clear ordering.
   - For each key, inside one `try`: when `globalState.get(key) !== undefined`, `await globalState.update(key, undefined)`.
   - The `catch` is empty, with the comment "left for the next activation".
   - It runs sequentially. It writes nothing when no key is present, so once it has converged it adds no globalState writes and no echo windows.
   - Called as `void deleteGlobalCiCaches(context.globalState);` in `activateRepositoryMode` right after the three stores are constructed. `context.globalState` is the queue-wrapped memento, so the deletes go through #511's queue.
5. **E2E trigger** (Phase 1), `allowlist.ts`:
   - Add `export const CI_CACHE_ECHO_TRIGGER_KEY = "intelligit.e2e.ciCacheEcho";`.
   - Add `exact(CI_CACHE_ECHO_TRIGGER_KEY)` to `MEMENTO_ALLOWLIST.workspace`, with the comment "E2E-only trigger of the CI cache slow-echo trials (src/e2e/ciCacheEcho.ts); routing only, never written; the probe picks its memento through ciCacheState".
6. **Allowlist scope** (Phase 2): move `exact("intelligit.commitChecks.cache.v1")` from `global` to `workspace`, and update the header comment (allowlist.ts:33-38) to say the commit-checks cache is workspace-scoped. The literal stays because allowlist.ts cannot import persistentCache.ts, which imports `node:crypto` [CODE: persistentCache.ts:4; allowlist.ts:4-6]. A unit test binds the literal to the constant (E11).
7. **Probe helpers** (Phase 1), in `src/e2e/globalStateEcho.ts` on main:
   - Export `readConfig`, adding a second parameter `triggerKey = GLOBAL_STATE_ECHO_TRIGGER_KEY` that is used in its error message.
   - Export `sleep` and `same`.
   - The existing callers stay unchanged. Main's file has all three, unexported: `sleep` [CODE: src/e2e/globalStateEcho.ts:42], `same` [CODE: globalStateEcho.ts:43] and `readConfig(value: unknown): Config` [CODE: globalStateEcho.ts:45]. Its only exports today are `GlobalStateEchoSummary` (:27) and `runGlobalStateEchoTrials` (:108).
   - `src/e2e` may import `src/services/commitChecks`: no dependency-cruiser rule restricts `src/e2e/**` [CODE: .dependency-cruiser.cjs], and `src/e2e/ciFixture.ts:8` already imports `../services/commitChecks/types`.
8. **Slow-echo probe** (Phase 1), new file `src/e2e/ciCacheEcho.ts`, `export async function runCiCacheEchoTrials(context: Pick<vscode.ExtensionContext, "globalState" | "workspaceState">, value: unknown): Promise<CiCacheEchoSummary>`:
   - The header comment says it is E2E-only and reached only through the control channel's gates. Unlike `globalStateEcho.ts`, it deliberately writes the production CI keys, through real store instances.
   - `const { run, delays, perDelay } = readConfig(value, CI_CACHE_ECHO_TRIGGER_KEY);`
   - `const memento = ciCacheState(context);` then `const snapshots = new CommitChecksPersistentCache(memento);` and `const details = new CiDetailPersistentCache(memento);`. The default keys mean the same keys as production, with no copied strings. There is no fence, so no store refuses on stamps.
   - Named constants, each with a one-line reason: `SETTLE_MS = 1500` (G9's settle, long enough for every echo of a trial to land; G9 patch, src/e2e/globalStateEcho.ts:183) and `GAP_BEFORE_C_MS = 40` (G9's gap; same file :184).
   - Each trial `i` at delay `D`, with tag `${run}:d${D}:${i}`:
     1. Baseline: `await snapshots.clear()`, `await snapshots.set(key(tag,"base"), noneSnapshot(tag,"base"))`, `await details.set(key(tag,"base#detail"), completeDetail(tag,"base"))`. Then `sleep(SETTLE_MS)`.
     2. A: `await snapshots.set(key(tag,"A"), noneSnapshot(tag,"A"))` writes the snapshot key. Then `sleep(D)`.
     3. B: `await details.set(key(tag,"B#detail"), completeDetail(tag,"B"))` writes the detail key. Then `sleep(GAP_BEFORE_C_MS)`. Count `staleAtC` when `memento.get(DETAIL)` no longer equals the value recorded after B.
     4. C: `await snapshots.clear()` writes the snapshot generation key, then deletes the snapshot key. Then `sleep(SETTLE_MS)`.
     5. Check the raw memento: the detail key must equal its value after B, the snapshot generation key its value after C, and the snapshot key its value after C (`undefined`).
   - **Disposable-store precondition:** before the first trial, the probe requires both payload keys (`SNAPSHOT_CACHE_KEY`, `DETAIL_CACHE_KEY`) to be `undefined` in `ciCacheState(context)`. Otherwise it throws `Error("CI cache echo probe: the CI cache already holds data; run it only on a fresh E2E workspace")` and writes nothing. The E2E gate checks development mode, `INTELLIGIT_E2E=1` and a writable channel directory, but not a throwaway profile [CODE: src/e2e/gate.ts:38-72]. Without this check, the probe's clears could wipe a developer's real CI cache.
   - Each mismatch is a loss `{ trial, delay, key: "detail" | "generation" | "snapshot", expected, equals, gotEntryKeys }`. `expected` is the label of the recorded intended value. `equals` names the label of the earlier recorded value the memento's value matches (for example `…:base`), or `"none"`. `gotEntryKeys` lists the entry keys of a payload value (empty for a generation). Raw payloads are never returned: they are whole cache maps, so returning them could copy other cached CI data into the test output.
   - **Expected values come from the memento call boundary, never from a read-back.** The stores are built over a thin recording wrapper around `ciCacheState(context)`. Its `get` passes straight through. Its `update(key, value)` records `structuredClone(value)` as that key's intended value, then forwards the call unchanged. Every write still goes through the real (echo-exposed or not) memento, so the trial's timing and exposure are production's. The wrapper exists because reading the memento back after a store call could itself observe an echo. That would mislabel a valid write as an invalid fixture, or accept a rolled-back value as C's generation.
   - **Write-took-effect guard:** after every store call, check the call's postcondition on the *recorded* intended values, not merely that the key changed. A `clear()` on an already-empty store writes `undefined` over `undefined` [CODE: persistentCache.ts:280-281], so "changed" would throw on trial 1. The postconditions:
     - after `set(k, v)`, the stored payload holds an entry for `k`;
     - after `clear()`, the generation key holds a value different from the one recorded before the call, and the payload key is `undefined`.
     - A failed postcondition throws `Error("CI cache echo probe: <store>.<op> did not take effect on <key>; the probe's fixture is not persistable")`.
     - Without this guard, a store refusing an invalid fixture would make a blind green. It covers C as well (the clear's generation must change).
   - `noneSnapshot` and `completeDetail` build values that pass the stores' own guards (`isPersistableSnapshot` [CODE: persistentCache.ts:353-356], and the detail store's completeness checks [CODE: detailPersistentCache.ts:1-8]). Their exact shape is [ASSUMED]. The builder takes it from `src/shared/ci/persistedShape.ts` and `completion.ts`. The guard above turns a wrong shape into a loud error.
   - A `finally` runs `await snapshots.clear(); await details.clear();`.
   - It returns `{ trials, delayMs: delays, staleAtC, losses }`, where `trials` is the number of trials it actually ran.
   - Why this maps to G9's trial: A, B and C each touch a different globalState key (cache.v1, detailCache.v1, cache.v1.generation), at G9's offsets (0, D, D+40 ms), each as one awaited store call that issues its first `update` at once. That matches G9's three distinct keys and awaited updates [CODE: G9 patch, src/e2e/globalStateEcho.ts:199-222]. C issues a second `update` (the payload delete) right after the first. Whether this changes the loss rate is [ASSUMED]; Phase 1 measures it.
9. **Handler dispatch** (Phase 1), `mementoHandler.ts`: after the existing echo dispatch (:38-43), add a branch for `request.key === CI_CACHE_ECHO_TRIGGER_KEY`.
   - `seed`: return `okValueResponse(request.nonce, await runCiCacheEchoTrials(context, request.value))`.
   - Any other operation (`snapshot`, `reset`): return an error response naming the trigger key, before the generic dispatch at :45-55 can read or write the memento. This keeps C7's "seed only, never written". The handler already receives the queue-wrapped context [FACT: BRIEF.md:121], so before the move the probe writes through the same queue production uses.
10. **Spec** (Phase 1), new file `tests/e2e/ciCacheSlowEcho.spec.ts`:
    - Modelled on the G9 spec's launch block [CODE: G9 patch, tests/e2e/globalStateLastingEcho.spec.ts:21-56], with `test.describe("CI cache slow echo")` and `test.use({ scenario: "clean" })`.
    - Named constants with reasons:
      - `DELAY_MS = 200`: G9's 200 ms arm lost 15 of 24 lasting trials, against 4 of 24 at 150 ms and 0 of 24 at 100 ms [FACT: BRIEF.md:21].
      - `TRIALS = 16`: at G9's worst 200 ms run (2 of 6), all 16 trials survive with probability (2/3)^16 ≈ 0.15%; at the pooled rate (15/24) it is about 1.5×10^-7 (estimates).
      - `TRIALS_TIMEOUT_MS = 120_000`: over twice the trials' run time (16 × about 3.24 s ≈ 52 s, estimate).
      - `LAUNCH_TIMEOUT_MS = 60_000`: as G9.
      - `test.setTimeout(240_000)`.
    - Request: `{ store: "memento", scope: "workspace", operation: "seed", key: CI_CACHE_ECHO_TRIGGER_KEY, value: { run: \`r${testInfo.repeatEachIndex}\`, delays: [DELAY_MS], perDelay: TRIALS } }`. The constant is imported from `src/e2e/allowlist`, never as a literal.
    - Assertions: `expect(response.ok).toBe(true)`, `expect(summary.trials).toBe(TRIALS)` and `expect(summary.losses).toEqual([])`. A failing diff prints every loss with its `equals`.
    - It logs one line, `CI-CACHE-ECHO run=… trials=… staleAtC=… losses=…`, for the Phase 1 evidence.
11. **Inventories** (Phase 1): add the spec to the explicit spec list in the `test:e2e` script [CODE: package.json:1673]. `tests/unit/e2e/coverageManifest.test.ts:119-130` checks that every spec in that list exists on disk. `tests/e2e/coverage-manifest.ts` indexes commands and webview actions, not spec files [CODE: tests/e2e/coverage-manifest.ts:4-12], so this spec needs no entry there. `test:e2e:container` runs `bun run test:e2e` inside Docker and keeps no list of its own [CODE: package.json:1676].
12. **Comments made false by the move** (Phase 2, comment-only):
    - persistentCache.ts:78-82 (`clearGenerationKey` doc: "Every window shares globalState…"), :87 ("globalState-backed"), :100 ("globalState-compatible"), :176-178 ("A clear … in any window"), :251-252 ("another window may have saved it"), :270-275 and :299-302 ("another window").
    - detailPersistentCache.ts:243-248 and :267-269.
    - ciTiming.ts:21-27 (EPOCH_KEY across windows), :34 ("the extension's global state"), :171-175 ("in every window").
    - Rewrite each to say the store is per workspace and the generation or epoch guards clears and fetches in this window. Stamps are still cross-window (files), so wording about re-runs or cancels "in any window" stays.
    - The builder finds them with a search for `globalState|every window|another window|any window` in the three files.

### Answers to the brief's six questions

1. **Sign-out and "clear CI cache".**
   - **Design:** the existing account-bound and settings-bound keys [CODE: coordinator.ts:1191-1203], plus a per-workspace clear in the window that runs the command. A user-level settings change also clears every open window that receives the configuration event (a workspace-level edit reaches only its workspace). A GitHub session change also clears every open window that receives `onDidChangeSessions`. Phase 2 Build step 2b checks both deliveries.
   - The generation keys move with their payloads into workspaceState. None is left in globalState, so no echo can roll a generation back.
   - In workspaceState the generation still guards one window's clear against that window's fetch in flight. The generation is captured at fetch start (service.ts:374, detailService.ts:642 [FACT: BRIEF.md:34, :36]), and `set()` refuses on a mismatch [CODE: persistentCache.ts:180].
   - Had a generation stayed global, a stale echoed read would have done two things: it would make fresh payloads look mismatched (a cold cache, the safe direction), and after a clear it could make a restored pre-clear payload readable again (stale results served). Moving the generation avoids both.
   - No cross-workspace purge is added. A SecretStorage signal was not shown to be echo-free from source.
   - The narrowing (other workspaces keep entries on disk, and signing back in as the same account within 24 h shows them) is **PENDING-OWNER-1**, accepted by the owner on 7 December 2026 (follow-up #513).
   - A provider with no `accountKey` would produce unsuffixed keys [CODE: coordinator.ts:1196]. All four `CommitChecksProvider` implementations define one: GitHub [CODE: githubProvider.ts:205, :351], Bitbucket Cloud [CODE: bitbucketCloudProvider.ts:156, :227], GitLab [CODE: gitlabProvider.ts:244, :403] and Bitbucket Server [CODE: bitbucketServerProvider.ts:120, :172] (R3).
2. **No-folder windows and multi-root.**
   - Repository mode builds the stores; no-workspace mode does not [FACT: BRIEF.md:53].
   - If repository mode can run in an empty window [ASSUMED it cannot], its store is keyed by the empty window's id and may not survive a restart. The cost is a cold cache, not wrong data.
   - Multi-root: one store per workspace; keys keep repositories apart (journey 6).
3. **Old global keys.**
   - Delete the three payload keys once per activation while present, through the queued globalState (step 4; decision D2). Leave the three generation and epoch markers.
   - Leaving them was rejected. The dead payload (up to 2000 snapshots and 200 details) would stay in globalState for good, be shipped whole on every later globalState write (extHostMemento :46 [FACT: BRIEF.md:18]), sit in every window's memory, and count toward the 512 KB warning.
   - Seeding was rejected. It would copy every repository's entries into each workspace (duplication), for one warm start within 24 h.
4. **Size.**
   - Caps are unchanged and apply per workspace [FACT: BRIEF.md:80-84].
   - The 512 KB warning check runs for both scopes, so a full payload risks it as much as today [FACT: BRIEF.md:79].
   - Duplication: the same repository open in two workspaces is fetched and saved twice.
   - Closed workspaces keep their last payload until reopened (R6). No numbers were measured.
5. **Tests and E2E:** see Edge cases and Phases.
6. **Legacy commitStamp cleanup.**
   - Keep it unchanged (decision D3). It writes globalState only while legacy keys exist, one delete per key, once.
   - After the move it protects nothing new, because no old global cache entry is read any more. Removing it would still touch `CiActionFenceStore` (MEDIUM impact, 6 direct callers [FACT: BRIEF.md:152]) and four test files for no user-visible gain.
   - Its remaining exposure, its deletes opening echo windows for reviewPrompt keys, is recorded in R1.

## Key decisions & tradeoffs

### Contract table

| # | Contract | Value | Source | Status |
|---|---|---|---|---|
| C1 | Memento of the CI caches | `context.workspaceState`, chosen only in `ciCacheState()` | Owner: BRIEF.md:7 | RESOLVED |
| C2 | Key strings | Unchanged; the four constants exported unrenamed; generation key = `clearGenerationKey(storageKey)` | persistentCache.ts:12, :83-85; detailPersistentCache.ts:21; ciTiming.ts:20, :28 | RESOLVED |
| C3 | Old global copies | The three payload keys are deleted once per activation while present, through the queued globalState. The three generation and epoch markers are left. Nothing old is read or seeded | This plan, D2 | RESOLVED |
| C4 | Reach of sign-out and clear | A clear reaches the store of the window where it runs. A user-level settings change also clears every other open window that receives the configuration event; a workspace-level edit clears only its workspace. A GitHub session change clears every open window that receives `onDidChangeSessions`; a GitLab or Bitbucket sign-in or sign-out clears only the command's window. Both cross-window deliveries are checked in Phase 2 Build step 2b. Closed workspaces are never cleared: they are protected only by identity-bound keys (GitHub account id; GitLab and Bitbucket token fingerprint) and settings-bound keys, and their data stays on disk | Owner, 7 December 2026: PENDING-OWNER-1 impacts (i)-(viii) accepted as written; a clear for every workspace is follow-up https://github.com/MaheshKok/IntelliGit/issues/513, not a blocker for Phase 18 | RESOLVED |
| C5 | reviewPrompt keys | Stay in globalState; not moved | Owner: BRIEF.md:8 | RESOLVED |
| C6 | Legacy `intelligit.ci.commitStamp.v1:*` migration | Unchanged | This plan, D3 | RESOLVED |
| C7 | E2E trigger | `CI_CACHE_ECHO_TRIGGER_KEY = "intelligit.e2e.ciCacheEcho"`, workspace allowlist, seed only, never written | This plan, D11 | RESOLVED |
| C8 | Regression trial parameters | D = 200 ms, 16 trials, settle 1500 ms, gap 40 ms, no control arm | G9: BRIEF.md:21, :124-126 | RESOLVED |
| C9 | Caps and TTLs | Unchanged: 2000 / 200 / 200 entries; 24 h; 1 h for "none" snapshots | BRIEF.md:80-84 | RESOLVED |
| C10 | Allowlist scope of cache.v1 | `workspace` (moved from `global`) | Follows C1 | RESOLVED |

### Contestable choices

- **D1 — Where the scope is chosen.**
  - Chosen: a one-function selector `ciCacheState(context)`, used by the three production call sites and the probe.
  - Rejected: inline `context.workspaceState` at the three sites. The probe would then pick its memento itself, and a regression that put a production store back on globalState would leave the spec green, which breaks rule 7.
  - Rejected: a factory that returns all three stores. It adds a return-shape contract and closes no further gap, because the call-site gap is closed by the activation wiring test (E3) either way.
- **D2 — Old global keys.**
  - Chosen: delete while present.
  - Rejected: leave them (permanent dead payload in every globalState flush) and seed once (duplication across workspaces for one warm start).
  - Cost accepted: up to three queued globalState deletes per activation until they converge. Each can open an echo window for reviewPrompt keys (R1).
  - Markers kept (from the D3 attack): deleting a generation marker under a still-running old-version window resets that window's generation to `undefined`. A payload an echo restores from before that window's last clear, stamped `undefined`, would then read as valid there [CODE: persistentCache.ts:296, :303-308]. The markers are a UUID string each, plus the epoch, so leaving them costs nothing measurable. The new version never reads them.
- **D3 — Legacy stamp migration.**
  - Chosen: unchanged.
  - Rejected: remove it (touches the fence store and four test files for no user-visible gain).
  - Rejected: fold it into the D2 cleanup (same globalState writes, plus a behaviour change in a MEDIUM-impact class).
- **D4 — Cross-workspace clear.**
  - Chosen: no purge; rely on account- and settings-bound keys; PENDING-OWNER-1, accepted by the owner on 7 December 2026.
  - Rejected: a SecretStorage signal (not shown echo-free from source).
  - Deferred by the owner to follow-up issue #513: a clear marker file under `globalStorageUri` (the ambitious bar).
- **D5 — Generation keys.**
  - Chosen: they move with their payloads (same Memento).
  - Rejected: keep them in globalState (echo-exposed, see Q1).
  - Rejected: drop them. They still order one window's clear against its fetches in flight [CODE: persistentCache.ts:180]. Dropping them would also change store code the owner did not ask to change.
- **D6 — Key names.**
  - Chosen: the same strings in the new scope.
  - Rejected: new names (`…v2`). No collision exists, because the scopes are separate stores. Renaming would add a second set of constants and orphan the old names in tests.
- **D7 — Regression trial.**
  - Chosen: real store instances over the production memento and keys; three distinct keys at G9's offsets; 16 trials at 200 ms; no control arm.
  - Rejected: G9's synthetic keys. The brief requires the real stores [FACT: BRIEF.md:137].
  - Rejected: a control arm. It doubles run time; G9 already showed the instrument (0 of 72 without C [FACT: BRIEF.md:21]); the probe's unit test proves the detector (E8).
  - Rejected: mixed delays. G9 shows 100 ms lost 0 of 24, so it adds time and no red.
- **D8 — Keeping the spec fast after the move.**
  - Chosen: identical parameters before and after, about 52 s of trials (estimate) plus one launch, in the PR `test:e2e` list.
  - Rejected: fewer trials or a shorter settle after the move. Either would weaken the guard's ability to go red if the caches went back to globalState.
  - It stays green after the move because workspaceState has no external-change channel and no wholesale swap (Reference behaviour). Timing does not matter for it.
- **D9 — Allowlist literal.**
  - Chosen: keep the literal, with a unit test that imports the store constant (E11).
  - Rejected: a dependency-free shared constants module. That moves four constants out of their stores for one consumer whose design is a checked-in literal list [CODE: allowlist.ts:1-6, :36-38].
- **D10 — Phasing.**
  - Chosen: the red spec and the neutral selector first (Phase 1), then the move (Phase 2). The same spec, unedited, goes from red to green.
  - Rejected: one phase. The red-before evidence would then rest on a reverted working copy instead of a reviewed commit.
- **D11 — Trigger.**
  - Chosen: a new allowlisted key.
  - Rejected: a flag on `GLOBAL_STATE_ECHO_TRIGGER_KEY`, as G9's uncommitted probe did. That would mix production-key trials into the synthetic-key probe and its error messages.

## Safety, migrations and rollout

**Invariants**, each with the test that goes red when it is broken:

| Invariant | Test | Mutation that turns it red |
|---|---|---|
| I1. No CI store reads or writes globalState | E2 `ciCacheState.test.ts`; E3 activation wiring test; E1 spec | `ciCacheState` returns `globalState`; one call site at repositoryMode.ts:305, :309 or :323 inlines `context.globalState` |
| I2. Old global CI payload keys are removed when present | E4 | Drop one payload key from the cleanup list |
| I3. The cleanup writes nothing when no key is present | E5 | Remove the `get(key) !== undefined` check |
| I4. One failed delete does not stop the rest | E6 | Move the `try` outside the loop |
| I5. Only the three payload keys are deleted; the markers and other keys survive | E4 (an unrelated sentinel key and the three markers survive) | Delete every key from `keys()`; add a marker to the list |
| I6. The probe sees a rollback | E8 | Remove the after-settle comparison |
| I7. The probe cannot pass blind | E9 | Remove the write-took-effect guard |
| I8. Saved results of another account never match | E13 (existing test) | Remove the suffix at coordinator.ts:1196 |

**Migration.** There is no schema change; the payload shapes are unchanged. The scope change is a cold start per workspace, plus the cleanup of the global copies (C3).

**External changes:**
- `package.json`: the version bump and the `test:e2e` list (the container script reuses that list).
- `CHANGELOG.md`.

No settings, env vars or workflows change. `e2e.yml:66` picks up the spec through `bun run test:e2e` [ASSUMED; BRIEF.md:135].

**Activation order.**
1. Fence store.
2. The three CI stores over `ciCacheState(context)`.
3. `void deleteGlobalCiCaches(context.globalState)`.
4. The services.

The cleanup is independent of the new stores. Its race with an old-version window writing a key between `get` and `update` is harmless: either the key is deleted, or it is deleted at the next repository-mode activation. No lock is needed, because no new value depends on the check.

**Half-finished rollout:**
- Phase 1 alone is behaviour-neutral in production and red in E2E, so it never merges alone.
- If Phase 2 is interrupted mid-build, revert to the Phase 1 commit.
- In the field, a crash mid-cleanup converges at the next repository-mode activation (journey 8).

**Rollback** (downgrade): the previous version reads the global payloads. If the cleanup converged it runs on a cold cache; otherwise it reads whatever global payloads survived, under its own checks. The workspaceState copies stay on disk, unread, until a re-upgrade, and a clear done while downgraded never reaches them (journey 9; PENDING-OWNER-1 impact viii).

**Failure-mode sweep:**
- **Data loss:** only cache data, refetchable. Old global copies are deleted on purpose. No user-authored data is touched.
- **Security and authorisation:** tokens stay in SecretStorage [FACT: BRIEF.md:52]. The new E2E trigger is allowlisted and reachable only through the control channel's gates [CODE: G9 patch, src/e2e/globalStateEcho.ts:4-5, describing the same channel]. Saved results of a signed-out account stay on disk in other workspaces (PENDING-OWNER-1, accepted by the owner; follow-up #513).
- **Version compatibility:** old and new versions use disjoint scopes for the same key names. Mixed windows converge (Failure table). A downgrade gives a cold cache only if the cleanup converged; otherwise the previous version reads the surviving global payloads under its own checks (journey 9).
- **Races and concurrent writers:** workspaceState has one writer window [FACT: BRIEF.md:78]. The in-store `enqueue` ordering is unchanged [CODE: persistentCache.ts:321-329].
- **Partial failure:** covered in the Failure table.
- **Deployment order:** one PR, one release.
- **User experience during failure:** a cold cache shows the existing loading states, then results. There is no new error UI.

**l10n:** no user-facing strings are added. The probe errors are E2E-only and unlocalized like the existing probe's [CODE: G9 patch, src/e2e/globalStateEcho.ts:54-56].

## Edge cases and acceptance evidence

Every mutation below is a prediction until Root runs it and reads the red line naming the assertion.

| ID | Criterion or edge case | Test | Layer | Mutation that turns it red |
|---|---|---|---|---|
| E1 | Slow echo: B and C keep their values after 1500 ms (journey 2) | `tests/e2e/ciCacheSlowEcho.spec.ts` "CI cache writes 100-200 ms apart keep their values" | Host E2E | `ciCacheState` returns `context.globalState` (with its type widened): `losses` is non-empty, each with an `equals` naming an earlier probe write |
| E2 | All three stores write only workspaceState | `tests/unit/services/commitChecks/ciCacheState.test.ts`: context with a recording workspace memento and a globalState whose `get`/`update` throw. Build each store over `ciCacheState(ctx)`. Run `snapshots.set` and `details.set`, then assert the recording workspace memento received updates for both payload keys. Run a `usualDurations` save (through the cache's public record path), then assert an update for `USUAL_DURATIONS_KEY`. Run the three `clear()`s, then assert updates for `clearGenerationKey(SNAPSHOT_CACHE_KEY)`, `clearGenerationKey(DETAIL_CACHE_KEY)` and `USUAL_DURATIONS_EPOCH_KEY`. Assert on the recorded update calls, not on final contents, because a clear deletes its payload. All keys come from imported constants and `clearGenerationKey`, and globalState was never touched | Unit | Return `globalState`: the throwing memento fails the test, naming the store |
| E3 | Production call sites use the selector | Activation wiring test in `tests/integration/extension/view-providers.integration.test.ts`. That is the file that calls `activateRepositoryMode(` (:1901, :1968, :2025). Its vscode mock records `onDidChangeConfiguration` listeners (:371; read back at :2619, :2673, :2720), and its fake contexts carry `workspaceState: createMemento()` (:1906). Fire the `intelligit.commitChecks` configuration change through the vscode mock. This reaches all three stores: `CommitChecksService.clear()` [CODE: repositoryMode.ts:371], and `CommitCiDetailService.clear()`, which also clears the usual-duration cache [CODE: detailService.ts:570-571]. After flushing promises, workspaceState holds `clearGenerationKey(SNAPSHOT_CACHE_KEY)`, `clearGenerationKey(DETAIL_CACHE_KEY)` and `USUAL_DURATIONS_EPOCH_KEY`, and globalState got no update for any of the six CI keys after the cleanup | Unit (vitest integration file) | Inline `context.globalState` at repositoryMode.ts:305, :309 **or** :323. Each of the three is a separate mutation run at the Phase 2 gate (mutations e1-e3), and each names its own key's assertion |
| E4 | Cleanup deletes the three present payload keys and leaves the markers and others (I2, I5) | `ciCacheState.test.ts` "deletes the old global CI payloads": global memento seeded with all six CI keys and a sentinel key; afterwards the three payloads are gone, and the three markers and the sentinel remain | Unit | Drop one payload key from the list (names it); add a marker to the list; delete all keys |
| E5 | No writes when nothing is present (I3) | Same file, "writes nothing when no old key is present": `update` spy never called | Unit | Remove the presence check |
| E6 | A failing delete does not stop the others (I4) | Same file: global memento seeded with all six CI keys; `update` rejects for the first payload key. The other two payload keys are still deleted, the three markers remain, and the promise resolves. Then, with `update` succeeding, a second call (the next repository-mode activation's retry) deletes the payload left behind | Unit | `try` outside the loop; remove the presence check (the retry then also rewrites absent keys, caught by E5) |
| E7 | Cleanup is wired at activation | E3's test: global memento pre-seeded with the six CI keys; after activation and a promise flush the three payloads are absent and the three markers present | Unit | Remove the `deleteGlobalCiCaches` call |
| E8 | Probe detects a rollback (I6) | `tests/unit/e2e/ciCacheEcho.test.ts` "reports a rolled-back detail write": fake memento that, on the generation-key write following a detail write, restores the detail key's previous value; fake timers; `{run:"u", delays:[200], perDelay:2}` | Unit | Remove the after-settle check: no loss reported |
| E8b | Probe expectations come from the call boundary, not a read-back | Same file, "a valid write whose read-back has already rolled back is a loss, not a fixture error": fake memento whose `get` of the detail key returns the pre-B value immediately after B's `update`. The probe records B's intended value, raises no fixture error, and reports a `detail` loss whose `equals` names the baseline | Unit | Record expected values by `memento.get` after the call: the probe throws the fixture error instead of reporting the loss |
| E9 | Probe cannot pass blind (I7) | Same file, "throws when a store refuses the fixture": `vi.mock` the probe's detail fixture builder (`completeDetail`) to return a value the real `CiDetailPersistentCache` refuses (for example an incomplete detail), so the store skips `update` and the recording wrapper records nothing for B. Expected: the named fixture error (`details.set did not take effect on <key>`). A memento whose `update` is a no-op is *not* this case: the wrapper still records the intended value, so it surfaces as a loss (E8b's territory) | Unit | Remove the guard: the expected value stays at the earlier record, the check passes and the probe resolves with zero losses (a blind green) |
| E9b | Probe refuses a store that already holds CI data | Same file, "refuses a non-empty CI store": the workspace memento is seeded with a snapshot payload. The probe throws the precondition error, and the memento's `update` is never called | Unit | Remove the precondition: the probe's first baseline clear deletes the seeded payload |
| E10 | Probe runs every trial | Same file, "runs perDelay trials per delay with zero losses on a faithful memento": `trials === 2`, `losses` empty | Unit | Loop bound off by one, or ignoring `perDelay` |
| E11 | Allowlist matches the store scope | `tests/unit/e2e/allowlist.test.ts`: `isAllowedMementoKey("workspace", SNAPSHOT_CACHE_KEY)` true and `("global", SNAPSHOT_CACHE_KEY)` false (Phase 2); `("workspace", CI_CACHE_ECHO_TRIGGER_KEY)` true and `("global", CI_CACHE_ECHO_TRIGGER_KEY)` false (Phase 1) | Unit | Leave cache.v1 under `global`; put the trigger under `global` |
| E12 | Trigger routes to the probe | Extend the existing `tests/unit/e2e/handlers/mementoHandler.test.ts` (it already covers allowlist rejection at :50, :70 and round-trips at :84, :133, :164): a workspace seed of `CI_CACHE_ECHO_TRIGGER_KEY` with value `{}` rejects with an error naming the trigger key, and the workspace memento was not written. A `snapshot` and a `reset` of the trigger key each return an error naming the key, and neither calls the memento's `get` or `update` | Unit | Remove the dispatch: the seed is written and acknowledged; remove the non-seed rejection: `reset` writes `undefined` to the trigger key |
| E13 | Another account's saved results never match (journey 3) | Existing `accountBoundToToken.test.ts` covers account-bound reads (the #467 block from :365; :396 is the summary case, "#467 … never shown or saved under A"). No existing test asserts that the persisted snapshot key carries the account. Phase 2 adds one in `accountBoundToToken.test.ts`: save a snapshot under account A into a shared memento, switch the provider's `accountKey` to B (and to `signed-out`), and assert a fresh coordinator over the same memento does not return A's snapshot | Unit | Remove `\|${account}` at coordinator.ts:1196: the new test returns A's snapshot under B |
| E14 | Settings change clears this workspace's store (journey 4) | E3's test | Unit | Remove `commitChecksService.clear()` at repositoryMode.ts:371 |
| E15 | Two repositories in one multi-root store stay apart | Existing key composition (githubProvider.ts:345-348 [FACT: BRIEF.md:70]); no new test, because the scope change does not touch keys | — | — |
| E16 | Downgrade reads only what the previous version would read: a cold cache if the cleanup converged, otherwise the surviving global payloads under its own checks (journey 9) | No automated test (a unit test cannot run two versions); the Phase 2 manual downgrade check | Manual | — |
| E17 | Upgrade shows one cold load per workspace (journey 7) | E2 + E4; manual check at the Phase 2 review gate | Unit + manual | — |
| E18 | Profile switch keeps the workspace's CI cache, guarded by account and fingerprint keys | Platform fact [FACT: BRIEF.md:86]; no test | — | — |
| E19 | No-folder window builds no CI store | Platform and code fact [FACT: BRIEF.md:53]; no test | — | — |

## Phases

### Phase 1 — Red slow-echo regression spec through the real CI stores
- Scope:
  - `src/services/commitChecks/ciCacheState.ts` (new; selector returning `globalState`)
  - `src/activation/repositoryMode.ts` (:305, :309, :323 call `ciCacheState(context)`; import)
  - `export` added to persistentCache.ts:12, detailPersistentCache.ts:21, ciTiming.ts:20, :28
  - `src/e2e/globalStateEcho.ts` (export `readConfig` with a `triggerKey` parameter, `sleep` and `same`)
  - `src/e2e/allowlist.ts` (trigger constant and workspace entry)
  - `src/e2e/ciCacheEcho.ts` (new probe)
  - `src/e2e/handlers/mementoHandler.ts` (dispatch)
  - `tests/e2e/ciCacheSlowEcho.spec.ts` (new)
  - `package.json` (`test:e2e` list only; `tests/e2e/coverage-manifest.ts` needs no entry, see Technical design step 11)
  - unit tests E8, E8b, E9, E9b, E10, E11 (trigger half) and E12
  - No production behaviour change: the stores stay on globalState.
- Depends on: none
  - C2, C7 and C8 are resolved.
  - Starts from `main` **after** the separate flake-fix PR for `tests/e2e/globalStateEcho.spec.ts:24` merges. That PR edits `tests/e2e/globalStateEcho.spec.ts` and the waits in `src/e2e/globalStateEcho.ts` (a longer settle after the baseline writes and between trials, as one named constant). The builder keeps that wait constant unchanged, and re-reads the line numbers Technical design step 7 cites (`sleep`, `same`, `readConfig`, the exports), because they were taken on 00e457be and may move.
- Build:
  0. Start check: `git fetch origin` and confirm the phase's base is `origin/main` and contains the merged flake-fix PR for `globalStateEcho.spec.ts:24` (`gh pr list --state merged --search "globalStateEcho"` names it, and `git merge-base --is-ancestor <its merge commit> HEAD` exits 0). If it has not merged, halt and report; do not start from an older base.
  1. GitNexus impact before editing (`impact({target, direction: "upstream"})`, or `node .gitnexus/run.cjs impact "<symbol>" --direction upstream --repo .`) for `activateRepositoryMode`, `handleMementoRequest`, `MEMENTO_ALLOWLIST` and `readConfig`. Report callers and risk. Root warns the user on HIGH or CRITICAL before editing, and treats UNKNOWN as unresolved (confirm by text search).
  2. Technical design steps 1, 2 (Phase 1 form), 3, 5, 7, 8, 9, 10 and 11.
  3. Write the unit tests E8, E8b, E9, E9b, E10, E11 (trigger half) and E12. Every key in tests comes from the imported constants.
  4. Run the gates below. Then run the spec three times on the Phase 1 tree and keep each run's `CI-CACHE-ECHO` line and failure diff in the phase's build log.
  5. `detect_changes({scope: "all"})` (or `node .gitnexus/run.cjs detect-changes --scope all --repo .`). Re-run if `partial` or `truncated`.
  6. Commit `test: add a slow-echo regression spec for the CI caches`. No version bump in this commit; the PR bumps once, in Phase 2. Never `--no-verify`.
- Tests:
  - E8: mutation removes the after-settle check.
  - E8b: mutation records expected values by read-back.
  - E9: mutation removes the write-took-effect guard.
  - E9b: mutation removes the disposable-store precondition.
  - E10: mutation breaks the trial loop bound.
  - E11 trigger half: mutation moves the trigger to `global`.
  - E12: mutation removes the dispatch; a second mutation removes the non-seed rejection (`reset` then writes `undefined` to the trigger key).
  - E1 is expected **red** here (it is this phase's evidence, not a pass).
  - Existing suites stay green unchanged: the selector returns the same memento as before.
- Done when:
  - `bun run typecheck`, `bun run lint`, `bun run lint:strict`, `bun run lint:complexity`, `bun run format:check`, `bun run test`, `bun run architecture:check`, `bun run deps:check`, `bun run verify:manifest` and `bun run build` pass.
  - `bun run build && node_modules/.bin/playwright test --config playwright.e2e.config.ts tests/e2e/ciCacheSlowEcho.spec.ts` fails in **3 of 3** runs. This runs the one spec directly, because `test:e2e` is a fixed Playwright spec list that does not build [CODE: package.json:1673]. The build comes first so the host loads this tree's code. Each run fails on `expect(summary.losses).toEqual([])`, and at least one listed loss has an `equals` naming an earlier probe write (the echo fingerprint), not `"none"`.
  - No run fails on the write-took-effect error or on `trials`.
  - Every mutation in this phase's Tests list turns its named test red, with the red line naming that assertion, and the tree is green again after each mutation is restored. Each result is recorded in the build log.
  - If any run is green, or fails for another reason, the phase halts and reports `trials`, `staleAtC` and the losses. The trial count is not raised inside the phase (Risks R2).
- Review gate: reviewer (the executor's reviewer: Codex through `build-verifier` under claudex-build) checks:
  - the production diff in repositoryMode.ts is only the three `ciCacheState(context)` substitutions and the import;
  - no test or spec retypes a key string;
  - the red evidence in the log matches the Done when (3 runs, a failing `losses` assertion, an earlier-write fingerprint);
  - the probe's guard throws on an unpersistable fixture (E9 run).

### Phase 2 — Move the CI caches to workspaceState and delete the old global copies
- Scope:
  - `src/services/commitChecks/ciCacheState.ts` (returns `workspaceState`; adds `deleteGlobalCiCaches`)
  - `src/activation/repositoryMode.ts` (the cleanup call after the stores)
  - `src/e2e/allowlist.ts` (cache.v1 to `workspace`; header comment)
  - any E2E spec or helper that uses cache.v1 with `scope: "global"` (found by searching `commitChecks.cache.v1` and `DEFAULT_STORAGE_KEY` under `tests/` and `src/e2e/`) switches to `workspace`
  - the comment corrections in Technical design step 12
  - unit tests E2-E7, E11 (cache.v1 half), E13 (new snapshot-key test in `accountBoundToToken.test.ts`) and E14
  - `src/extension.ts` `deactivate`, only if Build step 2a finds that workspaceState updates issued during shutdown can be dropped
  - any activation unit test whose fake context lacks `workspaceState` and now fails gets a memento fake (mechanical)
  - `package.json` version and `CHANGELOG.md`
- Depends on: 1. C1 and C3-C6, C9 and C10 are resolved; C4 was resolved by the owner on 7 December 2026 (PENDING-OWNER-1 accepted; follow-up #513).
- Build:
  1. GitNexus impact for `ciCacheState`, `activateRepositoryMode`, `CommitChecksPersistentCache`, `CiDetailPersistentCache` and `MEMENTO_ALLOWLIST`. For `UsualDurationCache` (not in the index, risk UNKNOWN [FACT: BRIEF.md:153]), confirm its callers by text search; repositoryMode.ts:323 and detailService.ts:225 are known [CODE]. The brief reports HIGH and CRITICAL for the two store classes [FACT: BRIEF.md:150-151], so Root warns the user before editing. Their class code changes only in comments.
  2. Technical design steps 2 (Phase 2 form), 4, 6 and 12.
  2a. Shutdown flush check (Failure and recovery, the clear-racing-shutdown row). Read the saved VS Code 1.144.0 source (`vsc/extHostMemento.ts`, `vsc/extHostExtensionService.ts`, `vsc/mainThreadStorage.ts`) for what happens to a workspaceState `update` issued after `deactivate` starts. Record the finding with file:line in the build log.
     - If such an update can be dropped, extend `deactivate` (`src/extension.ts:78-79`, today `whenGlobalStateWritesSettled()`) to also await the two services' pending clear promises (`persistentReadable`, set by `clear()` at service.ts:307 and detailService.ts:571-576). That also drains clears still queued inside the stores. The usual-duration clear issues its updates synchronously (ciTiming.ts:184, :186), so it needs only VS Code's flush. Add a unit test whose mutation (remove the await) turns it red.
     - If it cannot be dropped, change nothing and cite the line that guarantees it. Clears still queued inside a store stay unprotected at quit, as today (R14).
  2b. Cross-window delivery check (contract C4; PENDING-OWNER-1 impact i). Read the saved 1.144.0 source for (1) whether `vscode.authentication.onDidChangeSessions` fires in every window's extension host when a GitHub session is added or removed (`extHostAuthentication`, `mainThreadAuthentication`), and (2) whether a user-level settings change fires `onDidChangeConfiguration` in every window. Record each finding with file:line in the build log. If either does not hold, accepted impact (i) is factually wrong: halt and report to the owner before continuing.
  3. Write tests E2, E3/E7/E14 (one activation test), E4, E5, E6, E13 (the new snapshot-key test) and the E11 cache.v1 half. The view-providers integration harness records `onDidChangeConfiguration` listeners [CODE: tests/integration/extension/view-providers.integration.test.ts:371, :2619]. E3's call-site half is binding, because nothing else catches a call site inlined back to `globalState` (D3 attack). If firing the listener does not reach all three stores' clears, the phase halts with the reason; it does not fall back to the cleanup half.
  4. Version: read `version` from `package.json` at build time and bump the patch, following the repository's existing bump commits (for example 00e457be). Add a plain-language CHANGELOG entry, for example: "CI results IntelliGit has loaded are now saved per workspace, so VS Code can no longer replace them with an older copy. After updating, each workspace loads its CI results fresh once." The owner accepted PENDING-OWNER-1, so the entry promises no clear across workspaces.
  5. Run the gates below, then the full host E2E suite.
  6. Mutation runs, each reverted after: (a) `ciCacheState` returns `context.globalState` (widen the `Pick`): E1 and E2 go red; (b) remove the cleanup call: E7 goes red; (c) remove the cleanup presence check: E5 goes red; (d) remove `|${account}` at coordinator.ts:1196: E13 goes red; (e1-e3) with `ciCacheState` unchanged, inline `context.globalState` at repositoryMode.ts:305, then :309, then :323, one at a time: E3 goes red each time, naming that store's key. Record which assertion each red line names.
  7. `detect_changes({scope: "all"})`; commit `fix: keep CI results in workspace storage so VS Code cannot roll them back (<version>)`. Never `--no-verify`.
- Tests:
  - E2: mutation returns `globalState`.
  - E3: mutation inlines `context.globalState` at :305.
  - E4: mutation drops a key.
  - E5: mutation removes the presence check.
  - E6: mutation moves the `try`.
  - E7: mutation removes the call.
  - E11 cache.v1 half: mutation leaves it in `global`.
  - E14: mutation removes the clear at :371.
  - E13: mutation removes `|${account}` at coordinator.ts:1196.
  - E1 now **green**: mutation (a).
  - Existing store unit tests (`persistentCache*.test.ts`, `ciTiming.test.ts:888-974`, the detail-cache tests listed in BRIEF.md:129-133) stay unchanged and green. They test the classes over their own memento fakes. `ciTiming.test.ts`'s "two windows" case now models two instances over one memento, which production no longer creates for one workspace; it is kept, since the class still supports it.
- Done when:
  - `bun run typecheck`, `bun run lint`, `bun run lint:strict`, `bun run lint:complexity`, `bun run format:check`, `bun run test`, `bun run architecture:check`, `bun run deps:check`, `bun run verify:manifest`, `bun run build`, `bun run l10n:validate` and `bun run l10n:audit` pass. Phase 1's three red runs stay as evidence from the Phase 1 commit and are not repeated here.
  - `bun run test:e2e` passes in full, including `ciCacheSlowEcho.spec.ts` with `losses` empty and `trials` = 16.
  - Every mutation in this phase's Tests list, plus mutations (a)-(d) and (e1)-(e3), turns its named test red, with the red line naming that assertion, and the tree is green again after each mutation is restored. Each result is recorded in the build log.
- Review gate:
  - Codex through `build-verifier` checks: no CI store construction or probe memento reaches `globalState`; the three cleanup keys come from constants and the three markers are not deleted; the comments no longer claim cross-window sharing for the stores; the CHANGELOG is plain language and the version is bumped.
  - Fable R1 (Review 1) applies, because the diff changes where persisted data lives.
  - Root manual check (journey 1, E17 and journey 9):
    - Launch a development host with the E2E gate open (`INTELLIGIT_E2E=1` and a writable `INTELLIGIT_E2E_CHANNEL_DIR` [CODE: src/e2e/gate.ts:38-72]), so the HEAD notice runs [CODE: src/activation/headChecks.ts:89, :140]. Use a disposable `--user-data-dir` and a repository with real CI. Do **not** seed the E2E CI fixture: it answers before the persistent stores are read [CODE: coordinator.ts:330-331, :620-622]. Turn CI trace logging on.
    - Load the badges, the CI Checks tab and the HEAD notice.
    - Run **Developer: Reload Window**, then quit and launch a fresh process with the same user-data-dir. After each, record the CI trace's `hit-l2` outcomes for the snapshot and detail reads, and confirm the only fetches are the expected ones, such as the HEAD settlement read after a saved pending observation.
    - Confirm the three old global payloads are gone and the three markers remain, using the E2E memento snapshot (`global` scope).
    - Change an `intelligit.commitChecks` setting in this window and confirm journey 4's visible state: the shown detail stays until its next read, and the next read has no `hit-l2` for entries saved before the edit.
    - Downgrade check (journey 9, impact viii): with the new version's saved entries in place, downgrade to the previous version. Clear while downgraded with a settings change that leaves the identity and the `ciCdPattern` fingerprint as they were (for example, toggle `intelligit.commitChecks.enabled` off and back on). Re-upgrade, and confirm with the E2E memento snapshot (`workspace` scope) and the trace that the pre-downgrade workspace entries survived and are read (`hit-l2`). Do not sign out for this check: the identity check would hide a surviving entry.

## Risks / open questions

- **PENDING-OWNER-1 — Sign-out and clear no longer reach other workspaces' saved CI data** (contract C4). **RESOLVED by the owner on 7 December 2026: impacts (i)-(viii) are accepted as written.** The "clear everywhere" fix (a clear marker file under `globalStorageUri`) is tracked as follow-up issue https://github.com/MaheshKok/IntelliGit/issues/513 and is not a blocker for Phase 18. Phase 2 is not blocked by it. The impacts below stay as the record of what was accepted.
  - **Impact:**
    - (i) A GitHub sign-in or sign-out clears every *open* window's own store (onDidChangeSessions, repositoryMode.ts:1550-1555; cross-window firing [ASSUMED]). A GitLab or Bitbucket sign-in or sign-out clears only the window where the command runs [CODE: commitChecksAuthCommands.ts:82, :107, :136]. A user-level `intelligit.commitChecks` settings change clears every open window's own store; a workspace-level edit clears only its workspace's store. Both cross-window deliveries are checked in Phase 2 Build step 2b. None of them reaches closed workspaces.
    - (ii) Other workspaces never *show* those entries while the identity read at that moment differs. Every key ends in that identity (GitHub: the account id; GitLab and Bitbucket: a SHA-256 fingerprint of the token [CODE: credentialStore.ts:20-34]) and in the settings fingerprint [CODE: coordinator.ts:1191-1203]. When the same identity returns, see (iv).
    - (iii) The entries stay *on disk* in each other workspace's `state.vscdb`. They go when that workspace's store next trims (a read hit or a write) or clears; a workspace never reopened keeps them as long as VS Code keeps its workspaceStorage folder [ASSUMED]. Today a clear removes them from the one global store at once [CODE: persistentCache.ts:277-292].
    - (iv) Signing back in with the same identity (the same GitHub account, or the same GitLab or Bitbucket token) within 24 h shows a workspace's earlier saved results if that workspace was not cleared. For GitHub, that is a workspace closed during both the sign-out and the sign-in, because an open one clears itself on each session change. For GitLab and Bitbucket, it is any workspace other than the command's window. Still subject to stamps and TTL. Today it shows a cold cache.
    - (v) Usual-duration baselines become per workspace, and their clear no longer reaches "every window" [CODE: ciTiming.ts:171-175].
    - (vi) A change to an `intelligit.commitChecks` setting other than `ciCdPattern` (for example `enabled` or `providers`) is not in the settings fingerprint [CODE: settingsConfig.ts:78-81]. A workspace that was closed during the change shows its earlier saved results when reopened, still subject to stamps and the 24 h TTL. Today the global clear removes them.
    - (vii) Revoked access: if the account loses access to a private repository during the sign-out, a closed workspace that held that repository's CI detail can show it again after the same account signs back in. The detail store can serve a disk hit without re-checking access [CODE: githubProvider.ts:351-356 keys by account id; detailService.ts:347-352]. Today a revocation *without* a sign-out already allows this for up to 24 h in every window. The new exposure is only the sign-out-and-return path, which today's global clear closed.
    - (viii) Downgrade: a clear done on the previous version never reaches the workspaceState copies, which a re-upgrade within 24 h reads (journey 9).
    - Already-rendered results in an open window that a GitLab or Bitbucket sign-out did not reach stay visible until their next read. This is unchanged from today (journey 3).
  - **Reproduction after Phase 2** (the accepted behaviour; a manual record, not a gate):
    1. Open workspaces A and B on the same GitHub repository, signed in, and let the badges load in both.
    2. **Close B**, then sign out in A. B must be closed first: an open B receives the GitHub session event and clears itself (impact i).
    3. Reopen B while signed out. B shows no saved result, because the keys carry `signed-out`. **Close B again.**
    4. Sign back in as the same account in A within 24 h, *then* reopen B. B must be closed during the sign-in, because an open B receives the session event and clears itself (impact i). B's badges fill from its saved store with no fetch (`hit-l2` in the CI trace). Before this change they refetch, because the global clear removed them.
  - **Decision (owner, 7 December 2026):** accept (i)-(viii) as written. The display guarantee holds by key design, and the data on disk is CI status data with no tokens. The clear-everywhere fix is follow-up #513.
- **R1 — reviewPrompt keys stay echo-exposed** [FACT: BRIEF.md:8]. Their writes (reviewPrompt.ts:185-186, :294, :377, :391, :415, :505, :569-570 [FACT: BRIEF.md:8]) can still be rolled back by the slow echo. This plan adds two bounded global writers that can open echo windows next to them: the D2 cleanup (until it converges) and the unchanged legacy stamp deletes (only while legacy keys exist). Cheapest early test: none in scope; the owner accepted this exposure.
- **R2 — G9's loss rate may not carry over to the store-based trial or the build machine** [ASSUMED]. G9 ran at load average 43 [FACT: BRIEF.md:21]. C here issues two updates, and B carries a larger value. Cheapest test: Phase 1's three runs. If any run is green, the phase halts with `trials`, `staleAtC` and the losses, and the owner chooses between more trials (each about 3.24 s, estimate) and a heavier machine. The spec's post-move green does not depend on this.
- **R3 — A provider without `accountKey`** would save unsuffixed keys that match across sign-outs [CODE: coordinator.ts:1196]. Checked: all four providers define it (Answers, question 1). A future provider without it would widen PENDING-OWNER-1. Callers treat it as optional (`accountKey?.(`, coordinator.ts:1202), so nothing enforces this.
- **R4 — Settings fingerprint coverage.** Checked: the fingerprint covers only `ciCdPattern` [CODE: settingsConfig.ts:78-81]. Closed workspaces are therefore protected against other setting changes only by the 24 h TTL. This is recorded as PENDING-OWNER-1 impact (vi).
- **R5 — `clearChecksCache()` reaching `coordinator.clear()`.** Checked and true [CODE: CommitGraphViewProvider.ts:279-282; UndockedViewProvider.ts:460-464; coordinator.ts:297-303].
- **R6 — Disk growth.** Each workspace keeps up to its caps, and closed workspaces are never trimmed. No measurement exists. Cheapest test: after Phase 2, size the IntelliGit row in one busy workspace's `state.vscdb` against the 512 KB warning.
- **R7 — No automated restart test for journey 1.** It rests on VS Code's documented flush [FACT: BRIEF.md:85], the scope-agnostic store tests and the Phase 2 manual reload. `launchFixtureWorkspace` passes `userDataDir: workspace.profileDir`, which belongs to the workspace and is reused on a second launch [CODE: tests/e2e/hostFixtures/electronLaunchHelpers.ts:247-283]. A second launch has not been tried. A restart leg is a cheap follow-up [DEFERRED: a follow-up issue after Phase 2].
- **R8 — Foreign writers in the E2E scenario.** The spec assumes the "clean" scenario has no remote a CI provider matches, so production stores never write the same keys during the trials [ASSUMED]. A foreign write shows as a loss with `equals: "none"`. Cheapest test: Phase 2's green runs. Any `"none"` loss after the move means a foreign writer, not the echo.
- **R9 — Activation test contexts that omit `workspaceState`** [CODE: repositoryMode.ts:290]. They may now fail on CI paths. Fix: add a memento fake per failing test. Cheapest test: `bun run test` right after step 2 of Phase 2.
- **R10 — Phase 1's red spec and the pre-commit hook.** Checked: `.pre-commit-config.yaml` runs format, lint, deps, architecture, l10n, typecheck, build and `vsce package`, and no unit or E2E tests. Phase 1 can commit with its spec red and without `--no-verify`. The PR's E2E workflow (`e2e.yml`) would go red on Phase 1 alone, which is why Phase 1 never merges alone.
- **R11 — `src/e2e` importing `src/services/commitChecks`.** Checked: allowed (Technical design step 7).
- **R12 — The GitNexus index is stale** (built on `feat/ci-checks-tab` 3d70e160) [FACT: BRIEF.md:149]. The builder re-indexes or re-runs impact on its own tree.
- **R13 — Remote workspaces.** That workspaceState lives on the client machine is inferred, not confirmed [FACT: BRIEF.md:87]. Either way, a remote window keeps its own store; there is no correctness impact.
- **R14 — A clear still queued inside a store is lost on quit (unchanged from today).** `clear()` runs in the store's own `enqueue` chain [CODE: persistentCache.ts:277-278, :322-323]. `deactivate` drains only the globalState wrapper's queue, which never contains writes the chain has not issued yet [CODE: extension.ts:78-79; globalStateQueue.ts:12-13, :34-38]. So a sign-out or settings clear followed within milliseconds by a quit can leave the pre-clear payload, which is readable on restart except where the identity or `ciCdPattern` changed (Failure and recovery, case a). The move does not widen this. Phase 2 step 2a closes it as a side effect only if VS Code can drop issued workspaceState updates. Otherwise a drain in `deactivate` is a cheap follow-up [DEFERRED: a follow-up issue after Phase 2, if the owner wants it].

## Out of scope

- Moving the reviewPrompt keys (owner).
- Removing or changing the legacy commitStamp migration (D3).
- A cross-workspace clear signal (the ambitious bar; deferred by the owner to follow-up issue #513).
- The `globalStateEcho.spec.ts:24` flake (fixed by a separate PR that Phase 1 starts after; see Phase 1, Depends on).
- Two-window cases beyond question 1.
- #504, #506, #507, #509, #442.
- Phase 18 (#412) itself.
- Any change to cache key composition, TTLs or caps.
- Changes to the write queue (`globalStateQueue.ts`).

## Sources and provenance

- `docs/superpowers/plans/2026-12-07-ci-cache-workspace-state/BRIEF.md` (read in full, 7 December 2026). VS Code 1.144.0 source facts are cited through it (BRIEF.md:13-27, :74-87); the saved source under `/private/tmp/claude-501/s/321052482560/scratchpad/` was **not** re-read for this plan.
- G9 measurements: BRIEF.md:21 (run log at `/private/tmp/claude-501/s/898887326311/scratchpad/batches/b4-lasting/run.log`, not read).
- Code read for this plan, on origin/main 00e457be in `.claude/worktrees/ci-wsstate-plan`:
  - `src/services/commitChecks/persistentCache.ts:1-408`
  - `src/services/commitChecks/detailPersistentCache.ts:1-30, :245-305`
  - `src/services/commitChecks/ciTiming.ts:15-45, :170-270`
  - `src/services/commitChecks/ciActionFence.ts:36-55, :280-310, :765-800`
  - `src/services/commitChecks/coordinator.ts:294-302, :740-750, :1185-1206`
  - `src/activation/repositoryMode.ts:285-330, :360-380, :405-415, :1495-1510`
  - `src/e2e/allowlist.ts:1-109`
  - `src/e2e/handlers/mementoHandler.ts:1-57`
  - a text search for `clearChecksCache(`, `clearGenerationKey`, `CommitChecksPersistentState` and the store constructors under `src/`
- G9's uncommitted probe, read only, first in its worktree (since removed) and re-checked on 7 December 2026 by applying the G9 patch (`.git/intelligit-archive/g9-lasting-echo-probe.patch`, base 00e457be) to a scratch copy: `src/e2e/globalStateEcho.ts:1-302` and `tests/e2e/globalStateLastingEcho.spec.ts:1-58` in the patched files.
- Not read; facts taken from the brief and labelled where used: `service.ts`, `detailService.ts` (except the constructor line found by search), `globalStateQueue.ts`, `extension.ts`, provider files, `reviewPrompt.ts`, `package.json`, `tests/e2e/coverage-manifest.ts`, main's `src/e2e/globalStateEcho.ts`, and the unit test files listed in BRIEF.md:128-134.
- Check commands: BRIEF.md:156-164. GitNexus commands: repository `CLAUDE.md`.
- Plan structure: `~/.claude/skills/plan-standard/SKILL.md`.
