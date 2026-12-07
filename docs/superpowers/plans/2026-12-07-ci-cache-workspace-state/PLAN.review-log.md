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
