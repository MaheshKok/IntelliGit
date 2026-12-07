# Plan Review Log: move the CI caches from globalState to workspaceState
Started 7 December 2026. MAX_ROUNDS=1 (the run brief allows one review round and one fix round). Reviewer: gpt-6.2-sol/xhigh.

## Round 0a — Comprehension pass: SKIPPED (run brief cost rule: one review round only)
## Round 0 — Codex zoom-out: SKIPPED (run brief cost rule: one review round only)

## Pre-review fact corrections (Root, from a reader lane, before D3)
- R3, R4, R5, R7, R10, R11, E3, E12, E13 and design steps 7 and 11 were settled from code: the [ASSUMED] labels were replaced with [CODE] citations.
- R4 found that the settings fingerprint covers only `ciCdPattern`. This became PENDING-OWNER-1 impact (vi).
- E13 found no existing snapshot-key account test, so Phase 2 now adds one.
- Phase 1's red-run command was changed from `test:e2e -- --grep` to a direct build plus Playwright run of the one spec.

## D3 — Fable attack (fable-consult, TRIGGER: D3), one call
Question: "break this plan: which user journey, failure case or claim is wrong, and which of its own checks would still pass if it were".

### Root's triage
- F1 (I1 hole: a call site inlined back to globalState passes E1, E2 and E3's cleanup half; step 3 allowed dropping E3's clear half) — FIXED. E3 now fires the config change, which reaches all three stores (repositoryMode.ts:371; detailService.ts:570-571), and asserts the snapshot generation, the detail generation and the usual-durations epoch land in workspaceState. Mutations e1-e3 inline `context.globalState` at :305, :309 and :323 one at a time. The fallback to the cleanup half is removed; failing to fire the listener now halts the phase.
- F2 (the write-took-effect guard throws on `clear()` of an already-empty store, persistentCache.ts:280-281) — FIXED. The guard now checks each call's postcondition (set: the entry is present; clear: the generation changed and the payload is undefined), not just "the key changed".
- F3 (missed clear path: `onDidChangeSessions` → `refreshCommitCheckBadges` for GitHub, repositoryMode.ts:1550-1555) — FIXED. Verified in code. Journeys 3 and 4 and PENDING-OWNER-1 impact (i) now split GitHub (every open window clears) from GitLab and Bitbucket (only the command's window clears). Cross-window firing of the event is labelled [ASSUMED], with a check named.
- F4 (mixed versions: deleting `.generation` under a running old-version window resets its generation, so an echo-restored pre-clear payload becomes readable) — FIXED. The cleanup deletes only the three payload keys and leaves the generation and epoch markers (D2, C3, I5, E4, E7, the keys table and the Failure table row updated).
Fable changed the plan: yes, on all four findings.

## Round 1 — Codex (gpt-6.2-sol, effort xhigh)
SID: 01a250a2-83bd-73a0-87a6-92b391dab78f. RC 0.

R1 MET — Goal, `PLAN.md:4–22`  
R2 MET — Reference behaviour, `PLAN.md:24–48`  
R3 MET — Current state and gap, `PLAN.md:50–90`  
R4 PARTIAL — User journeys, `PLAN.md:96–111`  
R5 PARTIAL — Technical design and contract C7, `PLAN.md:182–203,264`  
R6 PARTIAL — Failure and recovery and rollout, `PLAN.md:124–131,338–360`  
R7 PARTIAL — Edge cases and acceptance evidence, `PLAN.md:370–388`  
R8 PARTIAL — Phase scope, `PLAN.md:215,393–406,434–447`  
R9 PARTIAL — Phase completion gates, `PLAN.md:420–426,461–466`  
R10 PARTIAL — PENDING-OWNER-1 decision evidence, `PLAN.md:474–487`

1. [CRITICAL] PENDING-OWNER-1(ii), (iv) — If a GitHub user loses access to a private repository while signed out and then signs back in as the same account, a closed workspace can serve the old private CI detail because `githubProvider.ts:351–356` keys by account ID and `detailService.ts:347–352` can serve a disk hit without checking repository access. Fix: Put the revoked-access case explicitly in the owner decision and add an acceptance case where the same account now receives a provider denial.
2. [CRITICAL] Failure and recovery, `PLAN.md:126–127` — An immediate reload or quit can leave the pre-clear payload readable on restart because the clear can still be queued behind another store operation, `extension.ts:78–79` drains only globalState writes, and the fail-closed promise in `service.ts:303–313` exists only in the old host. Fix: Define and verify recovery when shutdown starts before the marker reaches VS Code, after the marker lands, and when both the clear and fallback write fail.
3. [REQUIRED] User journey 3 and PENDING-OWNER-1(ii) — A GitLab or Bitbucket sign-out in A leaves B’s already-rendered completed Checks detail visible because the command refreshes only A and `useCommitCiDetail.ts:121–145` retains completed detail until invalidation or another read. Fix: Distinguish fresh-read isolation from already-visible results and walk the open detail sequence in the owner evidence.
4. [REQUIRED] User journey 4 and contract C4 — The plan treats workspace-scoped settings edits as clears in every open window and treats changed filter fingerprints as permanent misses, although `package.json:1579–1632` permits workspace settings and a filter changed from X to Y and back to X while a workspace is closed matches its old keys again. Fix: Separate user-level and workspace-level edits, and document the reverted-filter case and the activation-time settings that remain in use until reload.
5. [REQUIRED] Failure and recovery and rollback, `PLAN.md:128–131,351,385` — The cold-downgrade guarantee assumes cleanup landed even though failed deletes or old-version writes can leave valid global payloads, and a clear performed after downgrade never touches the workspace copies read on re-upgrade. Fix: Make the cold-cache outcome conditional and add a downgrade → clear → re-upgrade check for both scopes.
6. [REQUIRED] Technical design step 8 and Phase 1 gate — The probe records its expected values by reading the same echo-exposed memento after each store call, so an echo before that read can be mislabeled an invalid fixture or accepted as C’s generation when an older marker happens to differ from the pre-call marker. Fix: Capture each intended update at the memento call boundary and test a valid write whose readback has already rolled back.
7. [REQUIRED] Technical design steps 5 and 9 and contract C7 — The allowlist permits the trigger for all operations, so a reset falls through to `memento.update(triggerKey, undefined)` in `mementoHandler.ts:45–55` and violates the seed-only, never-written contract. Fix: Reject snapshot and reset for the trigger before generic dispatch and assert that neither operation touches the memento.
8. [REQUIRED] Edge cases E2 and E6 — E2 asks for all six keys to remain after the snapshot and detail clears delete their payloads, while E6 expects five successful deletes from a three-key cleanup whose first delete fails. Fix: Assert payload writes before clear and marker writes after clear in E2, then assert two successful deletes and preserved markers in E6.
9. [REQUIRED] User journey 1 and Phase 2 review gate — The manual reload neither exercises a full restart nor checks the HEAD surface, and the promised zero-fetch behavior overlooks the forced settlement-detail path in `headStatus.ts:1033–1060`. Fix: Define cache-hit conditions and verify all three surfaces after reload and a fresh process launch with the same profile, including the expected fetch after a saved pending observation.
10. [REQUIRED] Phases, `PLAN.md:215,403,440–447` — Phase 1 lists a coverage-manifest edit that step 11 says is unnecessary, while Phase 2’s scope and Tests omit E13 even though its Build and mutation gates require it. Fix: Remove the manifest from Phase 1’s edit scope and list E13 in Phase 2’s scope and Tests.
11. [REQUIRED] Phase 2 definition of done, `PLAN.md:424,461–466` — “Every Phase 1 gate passes” imports a gate that requires the unchanged slow-echo spec to fail three times, while Phase 2 requires that spec to pass. Fix: Carry forward the shared build and quality commands explicitly and keep the three red runs as evidence from the Phase 1 commit.
12. [REQUIRED] PENDING-OWNER-1 reproduction, `PLAN.md:476,482–487` — The reproduction leaves B open during GitHub sign-out, so under the plan’s own event-delivery assumption B receives the clear and reopening it cannot demonstrate the promised retained hit. Fix: Close B before sign-out and verify that the saved result survives reopening while signed out and becomes matchable only after the original account returns.

Source review at `00e457be`. Token snapshot at 13:16:25 UTC, excluding this reply and later usage.

| Scope | Input | Cached input | Output | Total | Root total | Subagent total | Included subagents |
|---|---:|---:|---:|---:|---:|---:|---:|
| Turn | 1,723,717 | 1,592,448 | 9,138 | 1,732,855 | 1,732,855 | 0 | 0 |
| Session | 1,723,717 | 1,592,448 | 9,138 | 1,732,855 | 1,732,855 | 0 | 0 |

Skills used: plan-standard for the ten requirements, code-review-and-quality for source-backed findings.

VERDICT: REVISE

### Claude's response (fix round 1 of 1)
- #1 CRITICAL (revoked repository access plus sign-out and return of the same account: a closed workspace can serve old private CI detail) — PENDING-OWNER. This is a CRITICAL finding that narrows a promise, so it cannot be settled on Root's word. It was added to PENDING-OWNER-1 as impact (vii), with evidence (githubProvider.ts:351-356; detailService.ts:347-352) and the note that a revocation without a sign-out already allows it today for up to 24 h. The fix that removes it is the owner's alternative (the clear-token file, the ambitious bar).
- #2 CRITICAL (a clear racing a reload or quit can leave the pre-clear payload readable on restart) — FIXED. A Failure and recovery row now covers shutdown before the marker lands, after the marker, and both writes failing, with the account and fingerprint guard and the remaining settings exposure (impact vi). Phase 2 Build step 2a checks the saved VS Code source for workspaceState flush during deactivation and, if updates can be dropped, extends `deactivate` (extension.ts:78-79) with a mutation-tested await.
- #3 REQUIRED (already-rendered detail in B stays visible after a GitLab or Bitbucket sign-out in A) — FIXED. Journey 3 now separates fresh reads from already-rendered results (useCommitCiDetail.ts:121-145), notes this is unchanged from today, and lists it under PENDING-OWNER-1.
- #4 REQUIRED (workspace-level settings; a filter changed and reverted while closed) — FIXED. Journey 4 covers workspace-scoped edits (package.json:1579-1632, `scope: "window"`), the reverted-pattern case (entries computed under the same pattern), and settings read once at activation.
- #5 REQUIRED (downgrade outcome is conditional; a clear while downgraded never reaches the workspace copies) — FIXED. Journey 9 and Rollback are now conditional. The downgrade, clear, re-upgrade case is PENDING-OWNER-1 impact (viii), plus a Phase 2 manual check (no unit test can run two versions).
- #6 REQUIRED (the probe derives expected values from an echo-exposed read-back) — FIXED. The stores are built over a recording wrapper that captures each `update`'s intended value at the call boundary. The guard checks postconditions on the recorded values. New test E8b (a read-back already rolled back is a loss, not a fixture error).
- #7 REQUIRED (`reset` of the trigger falls through to the generic write) — FIXED. Step 9 rejects `snapshot` and `reset` for the trigger before the generic dispatch, and E12 asserts neither touches the memento.
- #8 REQUIRED (E2 and E6 contradict the clears and the three-key cleanup) — FIXED. E2 asserts the recorded update calls (payloads before the clear, markers after it), and E6 asserts two successful deletes with the markers kept.
- #9 REQUIRED (manual check misses the full restart, the HEAD surface and expected fetches) — FIXED. Journey 1 defines the cache-hit conditions and names the expected HEAD settlement fetch (headStatus.ts:1033-1060). The Phase 2 manual check covers all three surfaces after a reload and after a fresh process launch.
- #10 REQUIRED (the coverage-manifest edit is listed but unnecessary; E13 is missing from Phase 2's scope and tests) — FIXED.
- #11 REQUIRED (Phase 2's done-when imported Phase 1's red gate) — FIXED. Phase 2 lists its commands explicitly, and the red runs stay Phase 1 evidence.
- #12 REQUIRED (the reproduction leaves B open during a GitHub sign-out) — FIXED. B is closed before the sign-out, reopened while signed out (no hit), and hits only after the same account returns.
- Plan-standard R4-R10 PARTIAL — addressed through #2-#12. The run brief allows one review round, so there was no Round 2 to re-rate them.
Round cap reached (MAX_ROUNDS=1). The verdict stays REVISE until a later round; the fixes above are unreviewed by Codex.

## Owner decisions (7 December 2026, relayed by the elephant E8)
- PENDING-OWNER-1 RESOLVED: impacts (i)-(viii) accepted as written; the clear-everywhere fix is follow-up issue https://github.com/MaheshKok/IntelliGit/issues/513 (checked: OPEN), not a blocker for Phase 18. Contract C4 is RESOLVED.
- G9's worktree was removed; its probe is preserved as `.git/intelligit-archive/g9-lasting-echo-probe.patch` (base 00e457be). Every `ci-lasting-echo` citation now points into the patched files. The line numbers were re-checked by applying the patch to a scratch copy: `globalStateEcho.ts` has 302 lines (the old citation said 303), and the lasting spec has 58 (it said 59).
- Phase 1 starts from main after the separate flake-fix PR for `globalStateEcho.spec.ts:24` merges, and keeps its wait constant.

## Round 2 — Codex (gpt-6.2-sol, effort xhigh), the whole plan
Second review round, authorised by the owner on 7 December 2026 (one more round, one fix round). SID: 01a252b5-6f06-7df0-b3eb-377e2432978a. RC 0.

R1 MET — Goal, `PLAN.md:4–22`
R2 MET — Reference behaviour, `PLAN.md:24–48`
R3 MET — Current state and gap, `PLAN.md:50–91`
R4 PARTIAL — User journeys 1, 3 and 4, `PLAN.md:97–119`
R5 PARTIAL — Technical design, question 1 and contract C4, `PLAN.md:241–248,277`
R6 PARTIAL — Failure and recovery, activation order and rollback, `PLAN.md:134–144,353–373`
R7 PARTIAL — Edge cases E9 and E16, `PLAN.md:394,401`
R8 PARTIAL — Phase 1 dependencies, `PLAN.md:421–422`
R9 PARTIAL — Phase mutation and manual verification gates, `PLAN.md:430–448,471–496`
R10 PARTIAL — Goal, owner decision and provenance, `PLAN.md:2,19–22,500–516,545–560`

1. [CRITICAL] Failure and recovery and Phase 2 step 2a — A clear still queued inside a CI store can be lost on shutdown even if VS Code flushes every update it receives, and the services’ existing clear promises omit the usual-duration writes (`persistentCache.ts:277–291,321–329`, `ciTiming.ts:176–199`, `detailService.ts:563–577`). Fix: Specify a drain for already-requested clears in all three stores and prove it with a reload test that begins while a clear is queued.
2. [CRITICAL] Technical design step 8 and E2E recovery — The E2E gate verifies development mode, an opt-in flag and a writable channel directory (`gate.ts:38–71`), so the probe can erase existing CI caches in a non-disposable development profile and include prior detail entries in its failure response. Fix: Require a verified disposable fixture before touching the production keys and report fixture labels or digests in place of raw payloads.
3. [REQUIRED] Owner impacts (ii), (iv) and (vii) and reproduction steps 3–4 — Reopening B before GitHub sign-in lets B’s session listener clear the retained entry the reproduction expects to hit, and the claim that other workspaces “never show” those entries contradicts the accepted case where the original identity returns to an uncleared workspace (`repositoryMode.ts:1498–1506,1550–1555`). Fix: Close B again before restoring the GitHub session, reopen it after the change, and describe the hit in terms of a matching cache identity, including the token fingerprint used by GitLab and Bitbucket.
4. [REQUIRED] Contract C4, technical design question 1 and owner impact (i) — The contract still says a settings change clears every open window despite journey 4 limiting workspace-level edits to the affected workspace, and it omits the GitHub session path that clears other open windows when the event reaches them. Fix: Align C4, question 1 and the impact record with the workspace-setting, user-setting and provider-specific cases, and put the two cross-window delivery checks in the Phase 2 gate.
5. [REQUIRED] User journey 4 — The configuration listener clears the services and log store without sending `commitCiDetailInvalidated`, so completed detail can stay visible in the very window where the user changed settings while the HEAD monitor separately restarts (`repositoryMode.ts:368–374,1506`, `headChecks.ts:248–253`, `useCommitCiDetail.ts:121–145`). Fix: Document what remains visible immediately after the edit, what changes on the next request or reload, and how the manual check distinguishes those states.
6. [REQUIRED] Edge case E9 and Phase 1 review gate — A no-op underlying `update` still lets the wrapper record the intended value, so E9 cannot exercise the fixture guard and can produce a rollback loss instead of the specified error. Fix: Drive E9 with an unpersistable fixture that causes the real store to skip `update`, then verify that removing the guard eliminates the named fixture error.
7. [REQUIRED] User journey 1 and Phase 2 manual review gate — An ordinary development host leaves the HEAD monitor gated off, while seeding the existing CI fixture can bypass the persistent reads the check is supposed to prove (`headChecks.ts:132–162`, `coordinator.ts:324–330,612–620`). Fix: Specify the gated host launch with a disposable profile and real CI data, enable trace logging, and record `hit-l2` outcomes and expected settlement fetches after reload and restart.
8. [REQUIRED] Failure and recovery, contract C3 and activation order — Cleanup runs only in repository mode, so restarting into an empty window or a folder with no repository does not retry an interrupted deletion despite the plan’s “next activation” guarantee (`extension.ts:55–69`, `PLAN.md:185`). Fix: Qualify the retry as the next repository-mode activation throughout and test a retry with the first payload left by E6.
9. [REQUIRED] Safety rollout sweep, E16 and Phase 2 downgrade check — The sweep and E16 still promise a cold downgrade despite the corrected rollback section, and signing out before re-upgrading masks any surviving workspace entry behind the account check. Fix: Make the cold outcome conditional everywhere and verify survival at the storage layer or with a settings clear that leaves the account and fingerprint eligible for the re-upgrade read.
10. [REQUIRED] Phase 1 dependencies — `Depends on: no earlier phase` is outside the plan standard’s `phase-run` grammar, and the prose about the separate flake fix has no start check. Fix: Use `Depends on: none` and require verification that the Phase 1 base contains the merged flake-fix PR before editing.
11. [REQUIRED] Phase 1 and Phase 2 completion gates — Several listed mutations have no execution gate, including removal of the trigger’s non-seed rejection, moving the cleanup `try` outside the loop, and leaving the snapshot allowlist entry under `global`. Fix: List every required mutation in its phase’s completion checks and require the named failing assertion and a green rerun after restoration.
12. [REQUIRED] Goal and Sources and provenance — The Goal still calls the owner’s preference uncertain after recording the binding resolution, and the provenance line says round 2 is complete while the cited review log ends at round 1. Fix: State the settled scope directly, retain #513 solely as the accepted follow-up, and update the review provenance when the round 2 result is recorded.

VERDICT: REVISE

### Claude's response (fix round 2 of 2)
The code claims behind #1, #2, #3, #5, #7 and #8 were checked against the source by a reader lane before triage. All were confirmed. The HEAD monitor lives in `src/activation/headChecks.ts`, not under `services/`.
- #1 CRITICAL — FIXED (text), with the proposed drain REJECTED for this plan. Confirmed: `clear()` runs in the store's `enqueue` chain (persistentCache.ts:277-278, :322-323), and `deactivate` drains only the globalState wrapper's queue (extension.ts:78-79; globalStateQueue.ts:12-13, :34-38). Today the globalState stores have the same exposure, so the move does not widen it, and its outcome was already Failure row (a). The Failure row now names both layers (still queued in a store; already issued to VS Code). Step 2a now drains through the services' `persistentReadable` promises (service.ts:307; detailService.ts:571-576), which also covers queued clears. It notes that the usual-duration clear issues its updates synchronously (ciTiming.ts:184, :186). The unconditional drain is new risk R14 [DEFERRED: follow-up if the owner wants it]. Rejected as a plan requirement, because it fixes a pre-existing shutdown gap that is not part of "move the CI caches to workspaceState". I also rate it below CRITICAL for the same reason.
- #2 CRITICAL — FIXED. Severity disagreement: the data is refetchable cache, reachable only behind an explicit developer opt-in (`INTELLIGIT_E2E=1`, gate.ts:38-72), so REQUIRED. The probe now refuses a store whose payload keys are not empty, and writes nothing. Losses carry labels and entry keys, never raw payloads. New test E9b, with its mutation in Phase 1.
- #3 REQUIRED — FIXED. The reproduction closes B again before the GitHub sign-in and reopens it after. Impacts (ii) and (iv) and journey 3 describe the cache identity: the GitHub account id, or the GitLab or Bitbucket token SHA-256 fingerprint (credentialStore.ts:20-34). (iv) now says which workspaces keep entries per provider. This is a factual refinement of an accepted impact; it narrows the GitHub case and does not widen any exposure.
- #4 REQUIRED — FIXED. C4, question 1 and impact (i) now separate user-level from workspace-level settings, and the GitHub session path from the GitLab and Bitbucket paths. New Phase 2 Build step 2b checks both cross-window deliveries in the saved 1.144.0 source, and halts to the owner if impact (i) proves wrong.
- #5 REQUIRED — FIXED. Journey 4 now states that the config listener posts no `commitCiDetailInvalidated` (repositoryMode.ts:368-374; it is posted only from `clearChecksCache` and `refreshChecksTab`), so shown detail stays until its next read, as today. The manual check now covers this case.
- #6 REQUIRED — FIXED. E9 now `vi.mock`s the fixture builder so the real store refuses the fixture and skips `update`. The row explains why a no-op memento is E8b's case instead.
- #7 REQUIRED — FIXED. The manual check launches with the E2E gate open (the HEAD monitor runs only then; headChecks.ts:89, :140), a disposable user-data-dir, real CI data, no seeded fixture (it answers before the stores; coordinator.ts:330-331, :620-622) and the CI trace. It records `hit-l2` (ciTrace.ts:17) after a reload and after a restart. Journey 1 notes the HEAD surface is E2E-gated today.
- #8 REQUIRED — FIXED. "Next activation" is now "next repository-mode activation" everywhere it concerns the cleanup (extension.ts:55-69). E6 adds a retry call that deletes the payload left behind.
- #9 REQUIRED — FIXED. The safety sweep and E16 are conditional. The downgrade check clears with a settings toggle (the identity and fingerprint stay eligible) instead of a sign-out, and confirms survival through the `workspace` memento snapshot and the trace.
- #10 REQUIRED — FIXED. The phase now reads `Depends on: none`. Phase 1 Build step 0 verifies the flake-fix PR's merge commit is an ancestor of the base, and halts if not.
- #11 REQUIRED — FIXED. Both phases' Done-when lines now require every mutation in the Tests list, red on its named assertion and green again after restore. E12's non-seed-rejection mutation was added.
- #12 REQUIRED — FIXED. The Goal states the settled scope, with #513 as the accepted follow-up. The provenance line records round 2 and this fix round.
- Plan-standard R4-R10 PARTIAL — addressed through #1-#12.
No new PENDING-OWNER item. R14 is a DEFERRED follow-up, not a narrowing, because the behaviour is unchanged from today.
Round cap reached (owner-authorised round 2 of 2). The verdict stays REVISE until a later round; the fixes above are unreviewed by Codex.
