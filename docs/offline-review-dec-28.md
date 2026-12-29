# Symphony · Offline implementation review

28 December 2026 · Windows x64 · Local advisor package

**Approved and committed.** The advisor returned `AGREE & COMMIT` after reviewing the [response to all 18 findings](offline-advisor-revision-dec-28.md) and the [advisor delta](../runs/offline-advisor-delta.patch). The implementation ends at `47fc2dd`. This approval covers the offline scope through Stage 5. Live trials, paid inference, changes to `every_task` review, wider containment claims and release remain deferred.

The [roadmap](temp-proposal-dec-28.md#implementation-order-if-approved) has five numbered stages. Stage 2 comprises the [six-slice trusted pilot](stage-2a-plan-dec-28.md) and the separate hardened execution milestone. [Stage 1](stage-1-verification-dec-28.md) and [Slice 1](stage-2a-slice-1-verification-dec-28.md) were approved and committed in `e2f5c33` and `d4ee390`. Their historical reports predate those approvals. Intermediate reports describe behavior at each step. Use this index for current scope.

## Reproducible diff

The commit column identifies each source snapshot in Git. Links under `runs/` refer to the local review package and are excluded from version control. Intermediate reports preserve their original review status.

The [combined patch](../runs/stage-2a-through-5.patch) starts at `d4ee390df3923c11831e0476b93b1342d350228c`. It covers 81 implementation, documentation and test files (+6,494 / −507). Separate verification reports, scratch data, example captures and patches are outside the implementation tree. Use the combined patch **or** the sequence below. The source snapshot in the ZIP already includes the changes.

| Commit | Patch in order | Verification report | Resulting Git tree |
|---|---|---|---|
| `f2f59e5` | [2A · 2](../runs/stage-2a-slice-2.patch) | [Private workspace routing](stage-2a-slice-2-verification-dec-28.md) | `5fd8762f25bb151d396ad195bb8c7262efaac85c` |
| `5b24adb` | [2A · 3](../runs/stage-2a-slice-3.patch) | [Child policy, time and reservations](stage-2a-slice-3-verification-dec-28.md) | `667d69220b3791c1c4c5c8df13bbdc00902e8f8b` |
| `ce3e494` | [2A · 4](../runs/stage-2a-slice-4.patch) | [Clean snapshots and evidence](stage-2a-slice-4-verification-dec-28.md) | `4413bef840f55df352a7cf69a9c364e008c3256c` |
| `d53d37d` | [2A · 5](../runs/stage-2a-slice-5.patch) | [Contract coverage and controls](stage-2a-slice-5-verification-dec-28.md) | `0df388b99e5abb56d8d725740beffc8fe5c32116` |
| `712f310` | [2A · 6](../runs/stage-2a-slice-6.patch) | [Stop and restart](stage-2a-slice-6-verification-dec-28.md) | `4b4ebeca344967f38d81c8f8f219cb81f9872440` |
| `89f93ab` | [2B](../runs/stage-2b.patch) | [Windows isolation and authenticated decisions](stage-2b-verification-dec-28.md) | `b5eec6a1702a6e5fba94f852f257acb57d5e9eb9` |
| `69c57cb` | [3](../runs/stage-3.patch) | [Continuity and roadmap reconciliation](stage-3-verification-dec-28.md) | `d533f9fa3c847926e44e51ba1b2959e2e5e4482e` |
| `baceffa` | [4](../runs/stage-4.patch) | [Runtime and media review](stage-4-verification-dec-28.md) | `c1cc14cfbaac558f6edf4f167b8472c9d35662d1` |
| `b5f42a0` | [5](../runs/stage-5.patch) | [Offline evaluation](stage-5-verification-dec-28.md) | `10077219795539e9ae559fb93e7e1235afc95c8b` |
| `47fc2dd` | [Advisor revision](../runs/offline-advisor-delta.patch) | [Fixes and additional controls](offline-advisor-revision-dec-28.md) | `b6f63d278633371e518961bea421a049194be6d0` |

The sequential and combined patches were independently applied with `git apply --cached --whitespace=error` to a disposable index initialized from the base commit. Both produced the last tree above. Comparing all implementation and test paths with the workspace reproduced it again. Each implementation commit reproduced its corresponding reviewed tree. The Stage 3 and 4 trees incorporate corrections from integrated verification.

## What to challenge

1. **Authority and recovery.** Check that interrupted reservations, moved worktrees, active child processes, stale evidence, missed human decisions and changed scope always stop unsafe transitions. A paused workspace retains state. Pending human review and an unfinished audit have different resume costs.
2. **Execution boundary.** Confirm the distinction between trusted local work under one account and the Windows AppContainer fixture backend. Test the reviewed restrictions on allowed Node commands, environment, Git, signed decisions and child writes. Neither profile dispatches live model workers. No hostile-workload certification is requested.
3. **Continuity.** Inspect the handoff transaction, regression guard and stale dependencies. In particular, dry-run seeds the initial roadmap graph and rolls back an edited contract preview. Stored deadlocks return 2. Invalid human graph definitions fail preflight. Recovery must retain applied pivots and accepted history.
4. **Judgment.** Inspect the [matched media captures](stage-4-verification-dec-28.md#what-the-browser-found). Require evidence for each ratified scenario, actual delivery for media and a human decision for the fixture-based creative review. A synthetic inspection cannot establish subjective quality.
5. **Efficiency.** Inspect the [development replay and counterfactual counts](stage-5-verification-dec-28.md). The shorter schedule skips a unique critical catch in the planted example. Retain `every_task` and current execution defaults. No live savings have been established.

## Reproduce on Windows

Use Node 24 with the lockfile dependencies installed. The optional browser test requires the trusted toolchain described in the [runtime setup](../README.md#runtime-and-media-checks). Set `SYMPHONY_CHROMIUM`, `SYMPHONY_FFMPEG`, `SYMPHONY_FFPROBE` and `PLAYWRIGHT_BROWSERS_PATH` to absolute paths. Preserve the Playwright recorder at ffmpeg-1013. Keep live Slack disabled. Use a durable test parent outside OS temp. Our run used the ignored runs directory.

```powershell
$env:SYMPHONY_TEST_DURABLE_PARENT = (Resolve-Path runs).Path
npm run build
npm run typecheck
npm test
npm run evaluate --silent -- replay
npm run evaluate --silent -- shadow runs/stage-5-offline/synthetic-trace.json 3
```

## Integrated results

The first pass had 331 passes, three failures and one skipped opt-in Slack send in 618.50 seconds. The failures were the roadmap dependency-deadlock exit code, restart after a SQLite pivot, and forward references during the initial dry-run import. After correction those tests and the edited-contract preview passed 4/4. See the [continuity report](stage-3-verification-dec-28.md).

**Before the advisor revision.** Node 24.22.1 on Windows x64. `npm run build` and `npm run typecheck` passed. `npm test` completed in 598.03 s with 343 tests, 342 passes, zero failures or cancellations, and one intentionally skipped live Slack send. The rerun includes the additional offline evaluation and media regressions. All three original failures passed. The signed isolated pilot, actual browser capture and provisional decision flow, partial approval, rejection, and detached restart tests ran. See [test names, timings and before/after results](../runs/offline-test-results-dec-28.json). Counts in individual reports overlap and must not be added together.

**Revised integrated run.** On Windows x64 with Node 24.22.1, `npm run build` and `npm run typecheck` passed. `npm test` finished in 696.19 seconds with **345 passed, 0 failed, 0 cancelled and 1 skipped** across 346 tests. The only skip was the opt-in live Slack send. Both browser tests and the Windows AppContainer tests ran. See the [verification report](offline-advisor-revision-dec-28.md#verification) and [individual results](../runs/offline-test-results-dec-28.json).

## Independent sign-off

The advisor independently verified the build, typecheck, deterministic replay and shadow comparison on Node 24.24.0. Across 18 affected suites, 165 tests passed and two browser tests were skipped because the browser toolchain was unset. Both ran in the full Windows verification above.

## Deferred decisions

Before enabling a live capped provider, change [session setup](../src/agent-session.ts) so `provider.buildCommand` receives the actual reserved `budgetUsd`. Today the pilot only permits fake workers and constructs the fixture command before reservation. Test that the provider receives the smaller of the requested and remaining allowance, and that a failed command build or confirmed pre-spawn failure rolls back unused reservations without releasing uncertain spend.

A separate trial review must establish independent graders, accepted snapshots, budget enforcement and an authorized live worker path. The [trial template](../runs/stage-5-offline/unapproved-spec.json) intentionally contains no funding or operator authorization. The [evaluation guide](evaluation.md) explains the controls, telemetry and limits. The development examples in this package must remain separate from future held-out labels. There was no paid inference, external distribution, deployment, Linux test or change to the per-task review default.

Automatic approval review blocked recursive removal of 26 older routing test directories and two earlier timed-out pilot owner/workspace pairs. Those files remain outside this package. See the [routing](stage-2a-slice-2-verification-dec-28.md) and [restart](stage-2a-slice-6-verification-dec-28.md) reports.
