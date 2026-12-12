# CI cache workspace state: handoff

Accepted phases: 1 (accepted ac9b16e1; history in PLAN.review-log.md, "Phase 1: Root acceptance checks"), 2 (accepted e4c2fce1; history in PLAN.review-log.md, "Phase 2: Root acceptance").
Phase 2: accepted e4c2fce1, started at ac9b16e1af3b550a444636252160518feb604f0c; built as `89293b27`, fix round 1 as `3c2dc513`, fix round 2 as `33db13c4`, Opus takeover as `e4c2fce1`. The owner accepted the last review finding as R14 and chose to leave the four pre-existing E2E specs to CI (choice B, 11 December 2026).
Next phase: none (the plan has two phases); next is the PR.

## Current state

- `ciCacheState` returns `context.workspaceState`; `deleteGlobalCiCaches` deletes the three old global payload keys while present, leaves the markers, once per repository-mode activation.
- Activation order matches the spec: fence store, the three stores, cleanup, the two services.
- `deactivate` awaits `whenShutdownDrained()` (src/activation/shutdownDrain.ts), then the globalState queue. The drain covers both services' `whenClearSettled()` and is capped at `SHUTDOWN_DRAIN_TIMEOUT_MS` (2 s), so a clear that never settles cannot use up VS Code's ~5 s or skip the globalState queue.
- Round 2 tests: "stops waiting for a %s cache clear that never settles and still drains the global queue" (snapshot, detail). Takeover pinned the bound in them: the CI wait's timer is pending at 1_999 ms and gone at 2_000 ms (a literal, not the constant). Mutants 4_999 and 1_000 each go red naming their assertion. `SHUTDOWN_DRAIN_TIMEOUT_MS` is module-private (knip strict).
- Gates GREEN: typecheck, lint, lint:strict, lint:complexity, format:check, test, architecture:check, deps:check, deps:check:strict, verify:manifest, build, l10n:validate, l10n:audit. test:e2e: 104 passed, 4 failed (changelistLifecycle:251, gitLogPersistence:16, worktreeDeleteRefresh:44 docked and undocked), the BASE_HEAD failure set (log line 343).

## Decisions and why

- Bound is 2 s: VS Code gives `deactivate` about 5 s, and the globalState queue needs its turn after the CI wait. A plain design constant.
- The test pins 2 s with a literal: importing the constant made the test follow any mutation of it (a 4_999 mutant stayed green that way), so the constant stays private instead.
- Drain is still a single replaceable slot (`setShutdownDrain`).
- The `deactivate` comment says the drain only waits for promises to settle; VS Code 1.144.0 disposes the RPC before calling deactivate (extHostExtensionService.ts:265, :267), so a write issued after that may never be delivered.

## Open risks

- R14: a clear queued inside a CI store before shutdown can still be lost when VS Code 1.144.0 disposes the RPC before `deactivate`.
- This machine (Node v26): unit tests need `NODE_OPTIONS=--no-experimental-webstorage`.
- E2E is load-sensitive here; failures match the BASE_HEAD set.
- Fable R1 ran on ac9b16e1..e4c2fce1 and raised nothing new (PLAN.review-log.md, "Phase 2: Fable R1").
- Root's manual host checks (journey 1, E17, journey 9) are reported in the PR, including what could not be done.
- The cached E2E VS Code (`~/.cache/intelligit-vscode-test/vscode-darwin-arm64-1.144.0`) updates itself to 1.150.0 between runs, even with its folder read-only; turning updates off in the E2E launch is the fix (local branch repro/PLAN-7 has a version check).

## Found outside scope

- Make the webview unit tests independent of Node's built-in `localStorage` (Node 25+).
- `deactivate` -> `whenGlobalStateWritesSettled()` cannot get an unsent globalState write out either once the RPC is disposed, and has no time bound of its own. Worth an issue.

## Facts from the owner's control session (elephant E8), still binding

- Never touch the main checkout; work only in this worktree on `fix/ci-cache-workspace-state`. Never push, never `--no-verify`, no attribution lines.
- No `.githooks` in this worktree: run the main checkout's pre-commit and pre-push checks by hand.
- GitNexus: `node /Users/maheshkokare/PycharmProjects/IntelliGit/.gitnexus/run.cjs <cmd> --repo <this worktree>`; re-run `analyze --index-only` after new commits.
- E2E: wrap in `caffeinate -i`; known flakes (#442): `changelistKeyboard.spec.ts:264`, the e2e-full blank panel `.2`, the launch hang.
