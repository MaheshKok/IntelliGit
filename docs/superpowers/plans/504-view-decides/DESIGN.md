# #504 design: let the CI details view decide when a late account-changed error is stale

Status: the owner's re-read rule ("doorbell") is built (GO 12 Dec, commits 3df62e91, 650dcb4a
and the review fixes in 8a153eb7); "Build results" below records what the build changed from the design.
The `servedAfter` rule built at 115eb0ba/af52badc (sections 6 and 7) is superseded: Codex's review
found a regression against main there (F1). Base: `origin/main` 3483464d (0.43.57).

## 1. The rule in one paragraph

A scan update's account-changed error is a doorbell, not news. The view never shows it and never
compares it. When one arrives, the view raises its floor, `newest = max(newest, snapshotsSoFar())`,
and makes sure one re-read starts at or after that moment; if one is already out, one more is
queued behind it (at most one). Only a re-read's own failure is shown: its out-of-tries error
(shown when `newest <= asOf`, then `newest = asOf`, the mark the private `readDetail` already
carries), or, when the re-read comes back empty while the view is still current, the error that
rang. One monotone number, no entry, scan id or per-error state.

## 2. Why one number is enough, and where it is not

The stop is written to the cache before its error is posted, in the case that matters: a page's
own account check fails in `continueScan` (`coordinator.ts:716-720`), `runScan` applies it with
`applyPage` (`detailService.ts:939`, which sets `stopped` at `:1146-1149`) and publishes with no
await between (`:941`, numbered by `served()` at `:1242`). So every copy numbered above the count
at the error's arrival was built after the stop, and a re-read begun after that point replaces
whatever the floor refused.

Two places where the invariant does not hold, and why the rule survives them:

- **The update wrapper's own check fails** (`coordinator.ts:747`, error posted at `:758`) while the
  page's check passed. Nothing is written to the cache (`:752-761`); the scan is still running
  there, truthfully, and stops at its next page. The rule does not need the stop here: the error
  only rings, and the re-read reads the current account's entry.
- **A scan update reaches the view inside the scan's account scope.** The wrapper calls
  `onScanUpdate` inside `scoped(...)`, so a re-read started from that callback inherits the old
  account's `withTokenAccount` scope and `withAccount` throws before the provider is asked
  (`coordinator.ts:1260-1264`). Found by the prototype: its first re-read never reached the
  provider and its rejection was swallowed. The kick must run in the request's own async context
  (`AsyncResource.bind` at the handler's start). Mutation D7 pins it.

What the floor costs: between the error and the re-read's reply the view keeps the copy it showed
before the error, which may still show the stopped scan running. The re-read ends that state; a
re-read that never returns does not (risk (b)).

## 3. Timelines under the rule (scratch prototype, 12 Dec)

The prototype is the rule in `ciDetailHandler.ts` only (diff:
`.git/intelligit-archive/g14-doorbell-prototype-handler.diff`), run in a scratch copy of dc55c0fb.
"Shows" is A's last post. "Settled" means every scan page still out was then landed under the final
account, as the provider does when its request returns.

**Falsifying test** (`#504 doorbell: a scan's account-changed error starts a re-read, ...`):

| Step | Event | A shows |
|---|---|---|
| 1 | A's forced Refresh fails over the cached detail (s3) | run 1, run 2 running, Refresh error |
| 2 | Fence end: P1 builds a new entry (scans on pages 3, 4); its listed-hook copy and its reply wait on merge-rule reads | unchanged |
| 3 | Third account signs in; run 1's page fails its account check, the scan stops, both copies of the update fail their check | unchanged (floor 5 → 7); re-read K1 starts; the second error queues K2 |
| 4 | K1 runs out of tries (fourth, then reader) | the out-of-tries error (mark 7, `7 <= 7`) |
| 4' | K2, back under reader, hits the cached entry (s9) | run 1 stopped, run 2 running |
| 5 | P1's held copies (s5) arrive | unchanged (`5 <= 9`) |

End: run 1 stopped, run 2 running, which is the cache. Not the error E8 predicted: the queued
re-read is the rule's own second ring.

**N1** (`#504: a newer entry's reply that lands after its own scan's account-changed error ...`):
step 3's error rings while the third account is signed in, so K1 reads the third account's new
entry, whose scans start running (pages 5, 6). Admin signs back in; the held admin reply is
refused by the floor. Before settling A shows the third account's entry, both scans running, while
admin is signed in. **Settled**: the third account's pages fail their checks under admin, that
error rings again, the re-read reads admin's entry: run 1 stopped, run 2 running. Ends right only
once those pages return (risk (b)); in the test as written (no settle) it ends "running".

**Condition 2** (`#504: a re-read of a still-cached older entry served after the newer entry's
scan error replaces it`): admin's scan error is not shown; A ends on reader's still-cached entry,
its scans running in that entry.

**Late-error mirror** (`#504: a newer entry's late scan error does not cover the still-cached older
entry A shows`): the late error rings, the re-read serves reader's entry again; A ends on it.

**Codex F1** (carried scan): before settling A shows run 1 running from the entry that carried it;
**settled**, the cache under admin has no stopped scan left (the carried scan resumed under admin),
so the test's precondition "the cache has a stopped scan" fails, not its check. Ends on truthful
data.

**Codex F2** (older error after newer): before settling A shows run 1 running; **settled**: run 1
stopped. Green.

**Codex F3** (unrelated data first): A ends on the fresh reader data, no scan running. Green.

No timeline ends on a stale error. Two end "running" unless the old account's pages come back
(N1 and F2, unsettled). I report them, I have not patched around them: whether a page's return is
an acceptable dependency is the owner's call (risk (b)). Superseded by the build: both settle
whether those pages land or time out ("Build results" below).

## 4. #504's five problems

Written for the superseded `servedAfter` rule. Under the re-read rule problems 1-4 do not arise
(the view compares no error with anything), and problem 5's single `asOf` mark is what the
re-read's own out-of-tries error carries.

| # | Problem | Why it does not apply here |
|---|---|---|
| 1 | A reply that is returned isn't necessarily accepted by the view | The coordinator decides nothing from what it returned. The view compares the error with what it actually accepted (`shownEntry`, `newest`). |
| 2 | A reply is numbered when the cache builds it, before the final account check, so served later is not numbered later | The error never takes a number in the data order and never moves `newest`. A copy of another entry is trusted because of its own post-time account check, not its number (section 2, last part). |
| 3 | A read can register as the newest before it started | Nothing registers reads. The only per-read value is the out-of-tries rank, read from the counter at the public `getDetail` call, with no ownership attached. |
| 4 | A newer dispatch doesn't mean a newer delivery (a provider reset blocks a later post) | No new sequence is added. The wrapper's existing newest-update gate is unchanged. |
| 5 | The out-of-tries rank resets when a read retries | The rank is captured once in the public `getDetail` and passed to both recursions through the private `readDetail`; no caller can pass it. Test N3 (`#504: a re-read that reads again and runs out of account tries ...`). |

## 5. The second failure direction: a dropped error must not leave a scan "running"

The error is never shown, so it is never "dropped" in the old sense: every ring ends in a re-read
whose reply is shown, or whose own failure is. The gap is the re-read itself:

- **It reads the account signed in when the bell rang.** If that account changes back before the
  view hears again, A shows the other account's fresh scans until one of their pages returns and
  rings again (N1, F2 above).
- **It never returns.** A keeps the copy from before the error. See risk (b).
- **A plain view also has its ladder**: the error is never shown, so `scanInProgress` stays true
  and the ladder re-reads on its own (risk (e)).

## Open risks (a)-(e)

(a) **A `failedRefreshShown` copy numbered after a stop that still shows it running.** Yes, one
path. A page held while its entry is confirming posts nothing (`detailService.ts:994-997`), so
`failedRefreshShown` keeps the old state. A subset retire of another run (`:898`, `:919`, `:974`)
then builds from it with `++snapshots` (`:1057`), above the floor, still showing the held run
running. It ends when the confirm passes: the fetch's fan-out carries the entry with the stop,
numbered later (`:319`, `:328`). On a rejection `confirmSaved` retires every run (`:848`, no
`runIds`) and deletes the entry (`:849`). The same window exists on main; the rule does not widen
it. Built as the test "#504 risk (a): a retire during a held save confirmation shows an ended
scan running only until the confirm passes" (see "Build results").

(b) **Do provider requests time out?** Each HTTP request has a 15 s socket idle timeout
(`http.ts:343-345`), and a timed-out detail read comes back as an unavailable snapshot with no
scans (`coordinator.ts:656-663`). Not bounded: the silent sign-in read
(`githubProvider.ts:1075`; "The sign-in can wait without bound", `:1100`) and the gate's queue
wait (`requestGate.ts:647-653`, bounded in practice by the 15 s requests it waits on). A re-read
stuck in the sign-in read leaves A on its last copy, which may show the stopped scan running, and
the queued re-read never runs. Owner's call: accept, or bound the kick with a time limit that
then shows the error (not designed here). Not built: the owner chose no time limit in this PR,
and PR #520 names it as a known limit.

(c) **Cost.** Measured in the falsifying test (one view, accounts reader → third → fourth →
reader): two re-reads started (one, plus one queued), two provider detail fetches (K1's two
tries, both cache misses under new accounts), K2 none (a 30 s L1 hit). Per account switch per
open view: at most two re-reads. Under a new account each is a cache miss: by the code, about 7
requests for a 2-run commit at the floor, up to about 25 when both runs page their jobs (estimate
from `githubProvider.ts:596-746`, not measured), plus 2 or more for the merge rule, which the
1 h cache answers only for an account it has seen (`requiredChecks.ts:22`, `:48`). The detail
itself is fresh only 30 s while a scan runs (`DETAIL_PENDING_TTL_MS`, `detailService.ts:187`),
so the 1 h cache does not answer the detail. A `withAccount` retry doubles it when the account
moves again mid-read. Views on the same commit and account join one in-flight fetch
(`detailService.ts:392`).

(d) **Tests whose expected end changes.** See "Tests that change" below.

(e) **Is the kick needed in a plain view?** Not for correctness. Mutation D6 (no kick at all)
turns 6 tests red, all failed-Refresh views or the `shownBy` caller, none a plain view: the
plain view's ladder re-reads on its own because the unshown error leaves `scanInProgress` true
(`ciDetailHandler.ts:309-315`; first rung 3 s, then up to 120 s, `pollSchedule.ts:5-7`). The
kick stays in every view: one code path, and it cuts the wait from up to 120 s to now.

## Tests that change (risk (d))

Found by running all of `tests/unit` on the prototype (7554 tests, 27 red). Eleven are in
`failedRefreshOrdering.test.ts` and listed here; `scanStoppedAcrossAccountChange.test.ts` stays
green. The other 16 (`editorHelper`, `executor`, `operations`, `harnessPage`) need a git checkout
and a built `dist`, which the scratch copy lacks; not caused by the rule (assumed, not rerun on a
same-layout copy of dc55c0fb). One reason covers most rows: the scan's error is never shown, so a
setup line "A shows the error" becomes "the error reached A" (`c.delivered`), and an end of "the
error" becomes the re-read's reply.

| Test | Old expected | New expected | Why |
|---|---|---|---|
| when one copy of a page arrives and the other then fails its account check, A shows the account-changed error | ends on the error | ends on the re-read's reply under the signed-in account | the error only rings |
| the re-read served right after a stop update's account-changed error replaces it | setup: A shows the error | setup: the error reached A; end unchanged | same |
| N1 (`a newer entry's reply that lands after its own scan's account-changed error ...`) | setup 3: 4 pages; end: run 1 not running | setup 3: 6 pages (the re-read under the third account builds its entry); end: after the third account's pages return under admin, no scan shown running that admin's cache stopped | the re-read reads the account signed in when the bell rang |
| condition 2 (`a re-read of a still-cached older entry ...`) | setup 3: A shows admin's error | setup 3: the error reached A; end unchanged | the error only rings |
| late-error mirror (`a newer entry's late scan error ...`) | setup 3: A shows admin's error | same change; end unchanged | same |
| a view is not left showing a stopped scan running after its fence re-read runs out of tries | ends on the error or on no scan running | ends on the third account's fresh entry, its scans running in that entry; check: no scan shown running that the signed-in account's cache stopped | the queued re-read serves the signed-in account after the out-of-tries error |
| its failed-Refresh twin | same | same | same |
| Codex F1 setup and bug test | setup 4: pages `1,2,1`; setup 5: B shows the error; check needs a stopped scan in the cache | setup 4 gains the re-read's pages; setup 5: the error reached B; check without that precondition | the carried scan resumes under admin, so admin's cache has nothing stopped |
| Codex F2 setup and bug test | setup 2: A shows admin's error | setup 2: the error reached A; check after the old account's pages return | N1's reason |
| Codex F3 setup and bug test | setup 2: A shows admin's error | setup 2: the error reached A; end unchanged (green) | the error only rings |
| the falsifying test | `it.fails` | `it` | the rule makes it green |

Codex F4 and F5 stay red on the prototype and stay out of scope.

## Mutation plan (run on the scratch prototype, 12 Dec)

Each mutation is one edit to the prototype's handler, run against `failedRefreshOrdering.test.ts`
(the script named the second #504 file under the wrong folder, so it did not run there; that file
is green under the unmutated prototype in the full-suite run). "Killed" means
a test green on the prototype goes red, and the line is its assertion message. D1, D2 and D4 were
first survivors; the falsifying test then gained its coalescing and end-state lines, and D2 a
planned witness (`.git/intelligit-archive/g14-doorbell-d2-witness.snippet.ts`).

| # | Mutation | Result | Red test and assertion |
|---|---|---|---|
| D1 | skip the kick while a re-read is in flight (nothing queued) | killed | falsifying test: "A ends on reader's cached detail: run 1 stopped, run 2 still on its page" |
| D2 | do not raise `newest` | survives the committed tests; killed by the planned witness | witness: "no copy from before the stop is shown while the re-read is out". Final states agree because the re-read's reply is numbered above every older copy; only the time between the bell and that reply differs |
| D3 | show the scan error directly (today's shape) | killed, 6 tests | falsifying test (no re-read); "A keeps the re-read detail after the old account's scan stops"; "A keeps the re-read's detail over the waiting error"; "A keeps reader's entry over admin's late scan error"; Codex F3 setup 3 |
| D4 | no coalescing: every error starts its own re-read | killed | falsifying test: "one re-read starts after the scan's account-changed error; the second error queues one: expected 2 to be 1" |
| D5 | an empty re-read does not show the error | killed | "the caller ends on the account-changed error, not a stopped scan shown running" |
| D6 | no kick at all (risk (e)) | killed, 6 tests | "A is not left showing the retired entry's scans running"; Codex F2 "A does not show a scan running that the cache has stopped"; falsifying test; Codex F3 setup 3 |
| D7 | kick not bound to the request's own context | killed, 4 tests | falsifying test setup 5; Codex F3 setup 3 |

## Build results (12 Dec, after GO)

- **Where it lives.** `ciDetailHandler.ts` only: `onScan`, `rereadAfterError` (bound with
  `AsyncResource.bind`), `rang`, `rereading`/`rereadAgain`. `admits` keeps only the out-of-tries
  mark. `standingInFor`, the entry `born` count and `servedAfter` are gone; the coordinator posts
  the scan's error unmarked.
- **N1 and F2 settle either way the old account's pages end.** Each now has a test where those
  pages land and one where they fail as a timed-out request does (`settlePages`). In F2 a failed
  page of a replaced requester is asked again under the newer one (`detailService.ts:905`), so the
  settle runs until no page is left open; it ends on admin's stopped scan with nothing in flight.
- **The fence out-of-tries tests** end on the shown scans equal to the signed-in (third) account's
  cache once admin's pages time out: `[stopped, stopped]`, not the third account's fresh entry this
  note predicted.
- **F1, F3** are now plain tests; F1 checks A against the signed-in account's cache, since that
  cache has no stopped scan. F4 and F5 stay `it.fails`, out of scope.
- **Risk (a)** is a plain test: the retire shows the ended run 1 running only until the save
  confirmation passes; its fan-out ends the window.
- **Codex review (one round, REJECT, 2 REQUIRED, 2 MINOR), all fixed in 8a153eb7.** A re-read
  that rejects no longer drops the one queued behind it; the re-read passes the view's
  `isCurrent`, so a view closed during it starts no scan pages; the queued re-read does not start
  once the view closed; the changelog says the error shows when the new read cannot finish. Its
  four surviving mutations (M3, M5, M9, M11) each got a witness. M9's line, a current check after
  the re-read's await, was deleted: `show()` and the loop condition already check, so no test
  could tell it apart.
- **Mutations**, both #504 files, 47 tests, final code: D1 2, D2 1, D3 20, D4 4, D5 1, D6 17, D7
  21, D8 1, D9 1, D10 2, D11 1, D12 1, D13 1, D14 2 killed; no survivor. D5 needed its own witness
  (a re-read that comes back empty after a provider reset): the `shownBy` replay hands its read
  the scan error as the reply, so it could not see D5.

## 6. Files and symbols, with impact (the superseded `servedAfter` build)

| Symbol | Change | GitNexus |
|---|---|---|
| `answerCommitCiDetailRequest` (`ciDetailHandler.ts`, local `admits`, top-level `servedAfter`) | error mark check, `shownStandIn` | LOW, 3 direct callers |
| `CommitChecksCoordinator.getDetail` / new private `readDetail` | mark the wrapper's error; `live()` in `stale()`; rank captured once | the index dropped 19 call sites it could not resolve, so read as UNKNOWN; text search finds 10 `.getDetail(` call sites, none passing a 5th argument. The public signature does not change. |
| `withAccount` | unchanged; its error callback now marks the error | LOW, 2 direct callers |
| `detailService.ts`: `DetailEntry.born`, `STAND_IN`, `standingInFor`, `standingInAsOf`, `standInOf`, `snapshotsSoFar`, `withoutSnapshot` | `born` field; the mark; `withoutSnapshot` also strips the mark | `withoutSnapshot` is not in the index; text search finds one caller |

Index caveat: the GitNexus index was built on `feat/ci-checks-tab` 3d70e16, not on main 3483464d.

## 7. Tests and mutations (the superseded `servedAfter` build)

The five #504 `it.fails` tests (a)-(e) and the new N1, N3, condition-2 and late-error tests are
now normal tests; the `#504 setup` twins are gone. Test (c) was split per E8's option A (section 8).

Mutations, each run against both #504 files (`failedRefreshOrdering.test.ts`,
`scanStoppedAcrossAccountChange.test.ts`, 23 tests) with the verbose reporter. Every red line
below is the assertion message the test prints.

| # | Mutation | Result | Red tests and their assertion |
|---|---|---|---|
| M1 | other-entry branch never newer | 7 red | (b) "A keeps the re-read detail after the old account's scan stops"; "the re-read served after the error replaces it"; mirror "A keeps the re-read's detail over the waiting error"; N3 "A keeps run 2's page over the out-of-tries error"; condition 2 "A shows reader's entry, not admin's scan error"; late-error mirror "setup 4: A shows reader's entry"; (d) "A is not left on the out-of-tries error after its fresh detail" |
| M2 | other-entry branch always newer (the issue's literal "entry differs" rule) | 2 red | N1 "A does not show admin's stopped run 1 as running"; "A hears the account changed during its re-read" |
| M3 | no floor (data always replaces a shown error) | 1 red | N1 "A does not show admin's stopped run 1 as running" |
| M4 | a shown error raises `newest` (#503 round 1's shape) | 1 red | mirror "A keeps the re-read's detail over the waiting error" |
| M5 | same-entry `>` to `>=` | 1 red | "A hears the account changed after the copy it shows" |
| M6 | other-entry `>` to `>=` | 2 red | N1 "A does not show admin's stopped run 1 as running"; "A hears the account changed during its re-read" |
| M7 | same-entry branch never newer | 1 red | (a) "A is not left on the account-changed error after it showed the newer detail" |
| M8 | same-entry branch always newer | 8 red | e.g. "A hears the account changed after the copy it shows"; N1; "A is not left showing a stopped scan running after its re-read runs out of tries" |
| M9 | out-of-tries error left unmarked | 2 red | N3 "A keeps run 2's page over the out-of-tries error"; (d) "A is not left on the out-of-tries error after its fresh detail" |
| M10 | out-of-tries rank -1 | 1 red | "A hears the account changed during its re-read" |
| M11a | rank captured again on the outdated read-again | 1 red | N3 "A keeps run 2's page over the out-of-tries error" |
| M11b | rank captured again on the stopped-join read-again | **survives** | No test drives a stopped join into an out-of-tries error. The code passes `asOf` on both paths; the outdated path is the one N3 pins. |
| M12 | wrapper `stale()` without the caller's own `isCurrent` | 1 red | (e) "a closed view is not told the account changed" |
| M13 | scan update's error left unmarked | 4 red | (a); (b); N1; late-error mirror "A keeps reader's entry over admin's late scan error" |
| M14 | `born: snapshots + 1` at both sites | **survives** | Nearly equivalent: it only refuses another entry's copy numbered exactly `born(E) + 1`, and the first number after `E` is made is almost always `E`'s own first serve. No test interleaves another entry's serve there. |
| M15 | `born: snapshots - 1` at both sites | 1 red | N1 "A does not show admin's stopped run 1 as running" |
| M16 | data branch without `snapshot > newest` | **survives** | Not equivalent in theory: an older-numbered copy of another entry, born after the error's entry, would clear `shownStandIn` without being shown, so a later stale copy of the error's entry could replace the error. That needs three out-of-order arrivals; no test builds them. |
| M17 | `shownStandIn` never cleared when data passes | **survives** | Equivalent on every copy served after the passing one (`newest` only grows, so they all pass again). It differs only by also refusing a later copy of the error's own entry numbered at or below the error's mark, which is a copy the error already stood in for. |
| M18a | floor by birth order (condition 2's suggested one-line floor) | 2 red | condition 2 "A shows reader's entry, not admin's scan error"; late-error mirror "setup 4: A shows reader's entry" |
| M18b | drop by birth order of the shown entry (the design step's drop rule) | 3 red | N3 "A keeps run 2's page over the out-of-tries error"; late-error mirror "A keeps reader's entry over admin's late scan error"; (d) |
| E8(e) | drop the `entry !== undefined &&` guard in `servedAfter` | equivalent, guard deleted | An entry-less mark has `born === snapshot`, so both branches give the same answer. |

## 8. Test (c): changed done-criterion (E8's option A)

Probe (a one-off print inside the test, reverted): the caller receives the account-changed error
while it is still open, before the test closes it. At that moment the caller still shows the old
account's scans running, so the error is correct. The original assertion, "a closed caller is not
told", could only pass if the coordinator held the error until the caller's newer read ended,
which is the hold-and-release machinery this issue rules out. (c) is now two tests:

- (i) `the account-changed error reaches a caller while it is open, before its newer read comes
  back empty`: exactly one ACCOUNT_CHANGED before the close.
- (ii) `no account-changed error is sent to a caller after it closed before its read came back
  empty`: nothing after the close. This one is green on main, so it is a guard, not a red-first
  test.

## 9. Side observation (not in scope)

While writing a guard test, a scan page that landed after another window signed in passed its
account check and asked for a next page. Saved as a probe patch, not chased:
`.git/intelligit-archive/g14-account-check-probe.patch` (base f33f3987).
