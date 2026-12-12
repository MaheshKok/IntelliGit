# #504 design: let the CI details view decide when a late account-changed error is stale

Status: design step (no source change yet). Base: `origin/main` 3483464d (0.43.57).

## 1. The rule in one paragraph

The coordinator keeps posting the account-changed error at once, as main does, and holds nothing.
It only labels the error with what it stands in for. The view handler (`show` in
`src/views/ciDetailHandler.ts`) compares that label with what it shows and drops the error when
it shows something newer. While it shows the error, it also refuses older data of the same cache
entry, so the reply of the scan that just stopped cannot bring "running" back.

## 2. What "newer" means

Every cache entry gets a birth number, `born`, taken from the same counter that numbers served
copies (`++snapshots` in `detailService.ts`). A newer fetch therefore always has a larger `born`
than any entry, or any served copy, that existed before it. Within one entry, served copies are
ordered by their existing snapshot number.

Each error post carries a hidden label (a new symbol, like `SNAPSHOT` and `ENTRY`; it never
reaches the webview):

| Error source | Label |
|---|---|
| Scan update whose account check failed (`coordinator.ts:739`) | the replaced update's entry `E` and snapshot `s` |
| Same, when the replaced update has a number but no entry (the fence-end stop copy, `detailService.ts:1008`) | no entry, `s` = that number |
| Out of account tries (`withAccount`, `coordinator.ts:1270`) | no entry, `s` = the counter's value when the public `getDetail` call began, captured once and passed down both recursions (`coordinator.ts:785`, `:789`) |

The handler keeps what it keeps today (`newest`, `shownEntry`) plus `shownBorn` (the birth number
of `shownEntry`) and `floor` (the label of the error it shows now, if any).

**An error is dropped** when the view shows something newer:
- it has an entry `E`: `shownBorn > born(E)`, or `shownEntry === E && newest > s`;
- it has no entry: `shownBorn > s`.
Otherwise it is shown and becomes the `floor`. It never moves `newest` or `shownEntry`. That is
the difference from round 1 of #503, which numbered the error and so raised the bar for every
entry.

**Data is dropped**, besides today's rule, while a `floor` is set and the data is older than the
error:
- `floor` has an entry `E`: the data's entry was born before `E`, or it is `E` with `snapshot <= s`;
- `floor` has no entry: the data's entry was born at or before `s`.
Data that passes clears the `floor`.

An error with no label at all (no provider, a sign-in failure) is posted as it comes, as today.

The coordinator also stops posting the error to a caller that has closed: the update wrapper's
`stale()` check gains the caller's own `options.isCurrent` (today it checks only the window's
generations and the newest-update number). This is a check at post time, not a hold.

## 3. The in-flight case (a newer reply still on its way when an error arrives)

This is the case that sank the view-side rule in #503's round-3 design (the newer entry's reply
is still on its way and that entry's scan error arrives first, so the view was stuck "running").
New test: `#504: a newer entry's reply that lands after its own scan's account-changed error does
not show the stopped scan running`.

| Step | Event | View shows | Handler state |
|---|---|---|---|
| 1 | View A's first read serves entry E1 (account reader) at snapshot s1 | E1, run 1 and run 2 running | newest s1, entry E1 |
| 2 | Another window signs in as admin. A's ladder re-read builds E2 (born after s1), serves it at s2, and waits on its merge-rule read | unchanged | unchanged |
| 3 | Another window signs in as a third account. E2's run-1 page lands; the scan's account check stops run 1; that publication (E2, s3) fails its account check, so the error goes out labelled (E2, s3) | the account-changed error (E2 was born after E1, so the error is not older) | floor (E2, s3); newest s1, entry E1 kept |
| 4 | The other window signs back in as admin; the held reply (E2, s2) passes its account check and arrives | still the error: E2 with s2 <= s3 is older than the error. On main it is accepted and shows run 1 running with nothing left to stop it | unchanged |
| 5 | Any later copy of E2 (run 2's page, a re-read) served after s3 | E2 with run 1 stopped | floor cleared |
| 4' | Instead the account stays the third one: the reply fails its check, `withAccount` retries and serves E3 | E3 (born after E2, so not older than the error) | floor cleared |

The mirror case, an old error arriving while the newer reply is on its way, is the existing guard
`a re-read that brings a detail back after an old account's update waited on it keeps that detail`
(green on main, red on round 1):

| Step | Event | View shows |
|---|---|---|
| 1 | A shows E1 at s1 | E1 running |
| 2 | Another window signs in; A's re-read builds E2 at s2 and waits on its merge-rule read | E1 |
| 3 | E1's page lands; its update fails its check: error labelled (E1, s3), s3 > s2 | the error (same entry, s1 <= s3) |
| 4 | The reply (E2, s2) arrives | E2: `s2 > newest s1`, and the floor only blocks E1 and entries born before it. Round 1 dropped it because the error had raised `newest` to s3 + 0.5 |

## 4. #504's five problems

| # | Problem | Why it does not apply here |
|---|---|---|
| 1 | A reply that is returned isn't necessarily accepted by the view | The coordinator decides nothing from what it returned. The view compares the error with what it actually accepted (`shownEntry`, `shownBorn`, `newest`). |
| 2 | A reply is numbered when the cache builds it, before the final account check, so served later is not numbered later | The error never takes a number in the data order and never moves `newest`, so a reply built earlier and delivered later still replaces it unless it is the same entry and older than the error (step 4 of both tables). Entry birth order is set when the fetch stores the entry, so it does not depend on delivery time. |
| 3 | A read can register as the newest before it started | Nothing registers reads. The only per-read value is the out-of-tries rank, read from the counter at the public `getDetail` call, with no ownership attached. |
| 4 | A newer dispatch doesn't mean a newer delivery (a provider reset blocks a later post) | No new sequence is added. The wrapper's existing newest-update gate is unchanged, and a reset that blocks the newer update fails the same `isCurrent` check for every older update of that read, so no older one is dropped in its favour. |
| 5 | The out-of-tries rank resets when a read retries | The rank is captured once, as a default parameter of the public call, and passed to both recursions (`outdated` and the stopped-join retry). New test planned (section 7, N3). |

## 5. The second failure direction: a dropped error must not leave a scan "running"

An error is dropped only when the view shows something newer, and in each case that newer thing
carries its own way to report a stop:
- **A newer entry is shown** (`shownBorn > born(E)`, or a newer entry than an unlabelled-entry
  error's `s`): the scans the view shows running are that entry's own. Their pages and stops reach
  the view under that entry, and an error from them is labelled with it, so it passes.
- **A newer copy of the same entry is shown** (`newest > s`): the copy was served after the
  replaced update, so it already holds that page. A scan it still shows running sends its later
  page or stop, which is served after the copy and passes the same-entry check.
- **A plain view also has its ladder**: it re-reads while any scan shows running, and a re-read
  serves the cache's current state.

Existing green tests pin this direction: `a view is not left showing a stopped scan running after
its fence re-read runs out of tries`, the failed-Refresh version of it, `a view whose re-read under
the new account brings nothing back is not left on the retired scans`, and `when one copy of a page
arrives and the other then fails its account check, A shows the account-changed error`.

## 6. Files and symbols, with impact

| Symbol | Change | GitNexus |
|---|---|---|
| `answerCommitCiDetailRequest` (`ciDetailHandler.ts`, local `show`) | error branch, `shownBorn`, `floor` | LOW, 3 direct callers, 1 flow (`handleRepositoryMessage`) |
| `CommitChecksCoordinator.getDetail` | label the wrapper's error; `live()` in `stale()`; out-of-tries rank as a defaulted internal parameter | LOW, but the index dropped 19 call sites it could not resolve, so I read this as UNKNOWN and will confirm by text search. The public signature does not change. |
| `withAccount` | the out-of-tries error takes the rank (through its `unavailable` callback) | LOW, 2 direct callers |
| `detailService.ts`: `DetailEntry` (2 creation sites, `:368`, `:427`), new `standInOf` / label helper, `withoutSnapshot` | `born` field; the label symbol; `withoutSnapshot` also strips the label | `withoutSnapshot` is not in the index; text search finds one caller (`ciDetailHandler.ts:230`) |

Index caveat: the GitNexus index was built on `feat/ci-checks-tab` 3d70e16, not on main 3483464d,
and its own status says stale. I will re-check impact against the worktree before the commit.

## 7. Tests

Existing `it.fails` tests that name #504, with their twins (5 expected fails, 18 passing, on
3483464d):

| | Test | File | Covered by |
|---|---|---|---|
| a | a held update whose account check fails does not cover the newer detail A already shows | failedRefreshOrdering | same entry, `newest > s` |
| b | a plain view whose ladder re-read showed the new account's detail keeps it when the old account's scan stops | failedRefreshOrdering | `shownBorn > born(E)` |
| c | a waiting account-changed error is not sent to a caller that closed before its read came back empty | failedRefreshOrdering | **cannot pass without a hold: open question for E8, section 9** |
| d | a re-read that runs out of account tries does not cover a newer detail of the same view | failedRefreshOrdering | out-of-tries rank vs `shownBorn` |
| e | a view that closes while an update reads the merge rule gets no account-changed post | scanStoppedAcrossAccountChange | `live()` in the wrapper's `stale()` |

New tests:
- **N1** (committed now as a `#504 setup` twin plus `it.fails`): a newer entry's reply that lands
  after its own scan's account-changed error does not show the stopped scan running. The in-flight
  case of section 3.
- **N3** (to write in Step 2): a read that retries through the outdated path and then runs out of
  tries does not cover a detail served after the read began (problem 5).

Mutations (Step 2 proves each; the test named must go red on its own assertion):

| Guard | Mutation | Goes red |
|---|---|---|
| birth order for a different entry | drop `shownBorn > born(E)` (show every other-entry error) | b |
| birth order, not plain identity | drop every other-entry error (the issue's literal "differs" rule) | N1 |
| floor | remove the floor | N1 |
| floor scoped to the entry | let the error raise `newest` (round 1's shape) | `a re-read that brings a detail back ... keeps that detail` |
| same entry, strict | `newest >= s` instead of `newest > s` | `when one copy of a page arrives and the other then fails its account check, A shows the account-changed error` |
| same entry check | show every same-entry error | a |
| out-of-tries rank | show every unlabelled-entry error | d |
| out-of-tries rank, other side | drop every unlabelled-entry error | `a re-read that runs out of account tries tells a view that holds only older data` |
| rank captured once | capture the rank inside each recursion | N3 |
| closed caller | remove `live()` from `stale()` | e |

## 8. Gate 1

- Baseline: the rule above (labels, `born`, handler error branch and floor, `live()` in the
  wrapper, rank captured once). Every #504 test green except (c), whose fate E8 decides.
- Ambitious: none worth its cost inside this issue. A property-style test that enumerates every
  arrival order of {old error, newer reply, sign-in change} would test the rule as a whole; it goes
  under Next, not here.
- Scheme: baseline.

## 9. Open question for E8: test (c)

Probe (a one-off print inside the test, reverted): the caller receives the account-changed error
while it is still open, before the test closes it. At that moment the caller still shows the old
account's scans running, so the error is correct. The test's assertion, "a closed caller is not
told", can only pass if the coordinator holds the error until the caller's newer read ends, which
is the hold-and-release machinery this issue rules out. The handler cannot help either: (c) reads
through `coordinator.getDetail` directly, with no view.

Options:
- **A (my pick):** restate (c) as what the design guarantees: no account-changed error reaches the
  caller after it closes. Test (e) already proves that at the post point; (c) would prove it for a
  caller whose newer read comes back empty. Cost: one test's assertion changes meaning.
- **B:** keep (c) as written and hold the error in the coordinator until the newer read ends.
  Breaks the issue's "the coordinator holds nothing" and brings back #503's five problems.

## 10. Side observation (not in scope)

While writing a guard test, a scan page that landed after another window signed in passed its
account check and asked for a next page (`heldUpdateAfterNewerDetail` shape, then run 1's page).
The account read is not cached (`readAccount`, `coordinator.ts:1201`), so I could not explain it
within the design step. I dropped that test. It may be harmless (a scan owned by a hook whose try
ran under the new account); it is not needed for #504's guards.
