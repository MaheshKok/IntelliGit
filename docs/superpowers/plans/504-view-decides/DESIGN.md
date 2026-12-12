# #504 design: let the CI details view decide when a late account-changed error is stale

Status: built (rule `servedAfter`, approved by E8 after the design step). Base: `origin/main`
3483464d (0.43.57).

## 1. The rule in one paragraph

The coordinator keeps posting the account-changed error at once, as main does, and holds nothing.
It only marks the error with the served copy it stands in for. The view handler
(`answerCommitCiDetailRequest` in `src/views/ciDetailHandler.ts`) compares that mark with what it
shows and drops the error when it shows a copy served after it. While it shows the error, only a
copy served after the error replaces it, so the reply of the scan that just stopped cannot bring
"running" back.

## 2. What "served after" means

Every served copy already carries a number from one counter (`++snapshots` in
`src/services/commitChecks/detailService.ts`). Every cache entry now also records `born`, the
counter's value when the entry was made (`detailService.ts:420` for a stored entry, `:480` for a
fetched one), so every copy served from it is numbered higher than `born`.

Each error post carries a hidden mark, `CiStandIn` (symbol `STAND_IN`, `detailService.ts:127`; it
is stripped by `withoutSnapshot` and never reaches the webview):

| Error source | Mark `{ entry, snapshot, born }` |
|---|---|
| Scan update whose account check failed (`coordinator.ts:758`, `standingInFor`) | the replaced update's entry `E`, its number `s`, and `born(E)` |
| Same, when the replaced update has a number but no entry (the fence-end stop copy) | no entry, `snapshot = born = s` |
| Out of account tries (`withAccount`'s callback, `coordinator.ts:800`, `standingInAsOf`) | no entry, `snapshot = born =` the counter when the public `getDetail` call began (`coordinator.ts:622`), passed down both recursions through the private `readDetail` (`:807`, `:812`) |

One comparison decides both directions (`servedAfter`, `ciDetailHandler.ts:434`). A copy numbered
`n` of entry `D` was served after the mark when:

- `D` is the mark's own entry: `n > mark.snapshot` (a later copy of the same entry);
- otherwise: `n > mark.born` (any copy served after the mark's entry was made).

With no entry on either side the two branches agree, because an entry-less mark has
`born === snapshot`.

The handler keeps what it kept before (`newest`, `shownEntry`) plus `shownStandIn`, the mark of
the error it shows now, if any (`admits`, `ciDetailHandler.ts:210`):

- **An error is dropped** when `servedAfter(mark, shownEntry, newest)`. Otherwise it is shown and
  its mark becomes `shownStandIn`. It never moves `newest` or `shownEntry`. That is the difference
  from round 1 of #503, which numbered the error and so raised the bar for every entry.
- **Numbered data newer than `newest`**, while `shownStandIn` is set, is dropped unless
  `servedAfter(shownStandIn, entry, n)`. Data that passes clears `shownStandIn`.
- Data at or below `newest` goes through today's rule unchanged. An error with no mark (no
  provider, a sign-in failure) is posted as it comes, as today.

The coordinator also stops posting the error to a caller that has closed: the update wrapper's
`stale()` check now uses `live()`, which adds the caller's own `options.isCurrent` to the window's
generations (`coordinator.ts:738`). This is a check at post time, not a hold.

### Problem 2 for other entries: a copy built before the error but numbered after the error's entry

A copy of another entry `D` can be numbered after `born(E)` yet built before the error was posted.
The rule shows it anyway. That is right, because the number is not what makes the copy current:
every numbered copy that reaches the view has passed its own account check at post time, after
it was built and with no await between that check and the post:

- a scan update: `await confirm()` at `coordinator.ts:747`, then `stale()` and `onScanUpdate` at
  `:750`-`:751`;
- a reply: `withAccount` runs `await confirm()` after `run` returns (`coordinator.ts:1287`) and
  returns the result to the handler with no further account read.

These are the only two ways a numbered copy reaches `show`. The handler reads through
`source.getDetail` (`ciDetailHandler.ts:272`, `:286`) or `source.actions.refresh`, which is
`coordinator.getDetail` with `force: true` (`src/services/commitChecks/ciActions.ts:161`). Its other
two `show` calls re-post the shown `detail`, which `withoutSnapshot` has already stripped of its
number (`ciDetailHandler.ts:256`, `:279`, `:290`). So a copy of `D` that arrives after the error
was posted was checked against the signed-in account later than the error's own failed check, and
it is the newer truth. The floor exists only for copies that cannot make that claim on their own
behalf: older copies of the error's own entry, whose post-time check may have passed before the
account changed again.

## 3. The in-flight case (a newer reply still on its way when an error arrives)

This is the case that sank the view-side rule in #503's round-3 design (the newer entry's reply
is still on its way and that entry's scan error arrives first, so the view was stuck "running").
Test: `#504: a newer entry's reply that lands after its own scan's account-changed error does not
show the stopped scan running`.

| Step | Event | View shows | Handler state |
|---|---|---|---|
| 1 | View A's first read serves entry E1 (account reader) at s1 | E1, run 1 and run 2 running | newest s1, entry E1 |
| 2 | Another window signs in as admin. A's ladder re-read builds E2 (born after s1), serves it at s2, and waits on its merge-rule read | unchanged | unchanged |
| 3 | Another window signs in as a third account. E2's run-1 page lands; the scan's account check stops run 1; that publication (E2, s3) fails its account check, so the error goes out marked (E2, s3) | the account-changed error: `servedAfter((E2, s3), E1, s1)` is false, since s1 < born(E2) | shownStandIn (E2, s3); newest s1, entry E1 kept |
| 4 | The other window signs back in as admin; the held reply (E2, s2) passes its account check and arrives | still the error: same entry, s2 <= s3. On main it is accepted and shows run 1 running with nothing left to stop it | unchanged |
| 5 | Any later copy of E2 (run 2's page, a re-read) served after s3 | E2 with run 1 stopped | shownStandIn cleared |
| 4' | Instead the account stays the third one: the reply fails its check, `withAccount` retries and serves E3 | E3 (born after s3, so served after the mark) | shownStandIn cleared |

The mirror case, an old error arriving while the newer reply is on its way, is the guard `a
re-read that brings a detail back after an old account's update waited on it keeps that detail`
(green on main, red on #503 round 1):

| Step | Event | View shows |
|---|---|---|
| 1 | A shows E1 at s1 | E1 running |
| 2 | Another window signs in; A's re-read builds E2 at s2 and waits on its merge-rule read | E1 |
| 3 | E1's page lands; its update fails its check: error marked (E1, s3), s3 > s2 | the error (same entry, s1 <= s3) |
| 4 | The reply (E2, s2) arrives | E2: `s2 > born(E1)`. Round 1 dropped it because the error had raised `newest` to s3 + 0.5 |

Condition 2 of E8's GO (reader, then admin, then the admin entry's error, then back to reader with
E1 still cached and re-served at s4) is the test `#504: a re-read of a still-cached older entry
served after the newer entry's scan error replaces it`: E1 at s4 passes because `s4 > born(E2)`.
A floor by birth order (E8's first one-line suggestion) keeps the error there; see row M18a.

## 4. #504's five problems

| # | Problem | Why it does not apply here |
|---|---|---|
| 1 | A reply that is returned isn't necessarily accepted by the view | The coordinator decides nothing from what it returned. The view compares the error with what it actually accepted (`shownEntry`, `newest`). |
| 2 | A reply is numbered when the cache builds it, before the final account check, so served later is not numbered later | The error never takes a number in the data order and never moves `newest`. A copy of another entry is trusted because of its own post-time account check, not its number (section 2, last part). |
| 3 | A read can register as the newest before it started | Nothing registers reads. The only per-read value is the out-of-tries rank, read from the counter at the public `getDetail` call, with no ownership attached. |
| 4 | A newer dispatch doesn't mean a newer delivery (a provider reset blocks a later post) | No new sequence is added. The wrapper's existing newest-update gate is unchanged. |
| 5 | The out-of-tries rank resets when a read retries | The rank is captured once in the public `getDetail` and passed to both recursions through the private `readDetail`; no caller can pass it. Test N3 (`#504: a re-read that reads again and runs out of account tries ...`). |

## 5. The second failure direction: a dropped error must not leave a scan "running"

An error is dropped only when the view shows a copy served after it:

- **Another entry, served after the error's entry was made**: the scans the view shows running are
  that entry's own. Their pages and stops reach the view under that entry.
- **A later copy of the same entry**: it was served after the replaced update, so it already holds
  that page. A scan it still shows running sends its later page or stop.
- **A plain view also has its ladder**: it re-reads while any scan shows running.

Tests that pin this direction: `a view is not left showing a stopped scan running after its fence
re-read runs out of tries`, its failed-Refresh twin, `a view whose re-read under the new account
brings nothing back is not left on the retired scans`, `when one copy of a page arrives and the
other then fails its account check, A shows the account-changed error`, and `a re-read that runs
out of account tries tells a view that holds only older data`.

## 6. Files and symbols, with impact

| Symbol | Change | GitNexus |
|---|---|---|
| `answerCommitCiDetailRequest` (`ciDetailHandler.ts`, local `admits`, top-level `servedAfter`) | error mark check, `shownStandIn` | LOW, 3 direct callers |
| `CommitChecksCoordinator.getDetail` / new private `readDetail` | mark the wrapper's error; `live()` in `stale()`; rank captured once | the index dropped 19 call sites it could not resolve, so read as UNKNOWN; text search finds 10 `.getDetail(` call sites, none passing a 5th argument. The public signature does not change. |
| `withAccount` | unchanged; its error callback now marks the error | LOW, 2 direct callers |
| `detailService.ts`: `DetailEntry.born`, `STAND_IN`, `standingInFor`, `standingInAsOf`, `standInOf`, `snapshotsSoFar`, `withoutSnapshot` | `born` field; the mark; `withoutSnapshot` also strips the mark | `withoutSnapshot` is not in the index; text search finds one caller |

Index caveat: the GitNexus index was built on `feat/ci-checks-tab` 3d70e16, not on main 3483464d.

## 7. Tests and mutations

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
