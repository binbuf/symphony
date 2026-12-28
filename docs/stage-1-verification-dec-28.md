# Goal mode Stage 1 and Tier 1 verification

28 December 2026 · Author implementation review, revision 2

**Scope.** The [approved checklist](temp-proposal-dec-28.md#stage-1-implementation-checklist) is committed at `d1185bb`. Its runtime baseline is `4173e50`. The implementation and this report are a working-tree diff against `d1185bb`. The proposal stays unchanged as the review record.

**Decision requested.** Review Stage 1 for merge. Keep `goals.codeReview.cadence: every_task` and existing release authority. The tests measure controller behavior with deterministic providers, real Git repositories, SQLite and local commands. They provide no estimate of live model quality, cost, human workload or the quality of rendered media.

## Verification

Windows, Node 24.22.1, npm 10.9.2. The test script uses four concurrent test files and a 180-second per-test timeout. The one skip in each run is the opt-in live Slack send.

| Checkout | Passed | Failed | Skipped | Duration |
|---|---:|---:|---:|---:|
| Original, first run recorded in proposal | 244 | 1 | 1 | — |
| Original, rerun | 245 | 0 | 1 | — |
| Stage 1, intermediate run 1 | 266 | 0 | 1 | 458.4 s |
| Stage 1, intermediate run 2 | 271 | 0 | 1 | 485.6 s |
| Stage 1, first advisor submission | 273 | 0 | 1 | 517.6 s |
| Advisor revision, first run | 280 | 0 | 1 | 423.5 s |
| Advisor revision, final run | 280 | 0 | 1 | 417.5 s |

Build and project typecheck passed before each revised run. The runs overlapped. The final run kept timeout monitor prompts aligned with their own launch settings and pinned rename detection in the test repository.

The first submission included a human approval over inline metric samples and a repeated-gap escalation through a child, including an operator override. A separate strict TypeScript check covered the nine edited test files because the project typecheck targets source.

## Changes since the advisor's first implementation review

The advisor delta `runs/stage-1-advisor-delta.patch` starts at the exact Git tree of the first submission, `9cca5f2ecc9763ac9bd4c0c6b7de4d9bca7bbd8b`. The full patch `runs/stage-1-review-revised.patch` starts at `d1185bb`. Both patch files stay under ignored `runs/`. The current working tree already contains the revision.

Eight targeted regressions failed on the first submission and passed after the changes. The earlier ambiguous-verdict test remained green. A separate rename and provider-override test also passed.

| Finding | Change and verification |
|---|---|
| Control input | Accept a single plain or fenced JSON object. Reject prose around a fence, multiple fences, non-objects and duplicate keys including escaped spellings. Legacy decisions require one terminal Symphony label. The `advise` convergence test preserves ordinary HTTP status and next action prose in both the critique and draft. |
| Retry size | Preserve the original prompt. Quote at most 12,000 characters of the previous answer and 2,000 of the validation error, and signal truncation. A test supplies 100,000 characters in each field. |
| Inconsistent review | Check the proposed finding set before retry and again inside the write transaction. A wrong clean verdict gets the exact conflict reason and one correction. A persistent contradiction fails after two calls. A new critical finding arriving during correction invalidates the response without another retry. |
| Large reviews | `src/review-diff.ts` reads the patch and NUL-delimited Git file statistics together. Tests exceed 1 MiB, exclude a protected file, include a late file with a space in its path, and exercise a rename. CLI and environment provider overrides determine actual read-only access. Unavailable diffs fail in both modes. |
| Operator actions | A pending child prevents a parent from becoming `accepted` through the store update path. An explicitly declared missing design reference raises `UsageError` with exit code 4. |

I also replayed the first submission itself through the diff reader. All 30 paths in the 191,585-character diff matched an independent `git diff --name-only` listing. At 50,000 characters the manifest marked 10 files included, 1 partial and 19 omitted. At 60,000 it marked 11 included, 1 partial and 18 omitted. Both evidence-only paths refused the excerpt. This checks the inputs available to a reviewer. It cannot prove a live model actually opened each omitted file.

## Six observations replayed

The before column records failures from the [proposal](temp-proposal-dec-28.md#six-reproducible-observations) and red tests. Session counts include read-only calls and come from the fixture databases. Tree IDs are abbreviated non-protected Git tree hashes. A dash in the approval column means `runs.goals_approved_tree_sha` was null.

| Probe | Before | After and positive control |
|---|---|---|
| 1 · False finish | An unrelated export and `needs_work` with no findings still produced approval `dd6f05f9` in 9 sessions. | The pass fails. The task may be done but the run has no approval. With a clean reviewer, a required import and `greet() === 42` check blocks the missing function and accepts the correct implementation. |
| 2 · Hidden blocker | Critical rows beyond 200 low findings were omitted. | The query returns 2 blockers across code and art, 0 in another task set and 202 when only the art threshold changes to low. |
| 3 · Stale receipt | Changing only an image digest preserved approval. | The digest changes with image data, evaluator version, metric samples or protected binary reference bytes. Identical image bytes under a new temporary path preserve it. A missing gate or later failure blocks issuance. A metric of 5 is accepted again at 5 and needs fresh approval at 6 even though both pass. |
| 4 · Stale verification | Repairing B broke A and D01 still finished. An early fix also allowed three repairs across retries. | A single repair restarts the whole plan. Incompatible A and B fail. Compatible checks pass together. Stop rechecks the completed task's selected profile even with a green baseline. |
| 5 · Lost pivot | End discarded the requested D01.1 while promoting D01. | Both `done` and `continue` with `sliceComplete` now execute the child first, then complete D01 and enqueue one task code review. Crash fixtures on both sides of commit leave D01 running, D01.1 pending and no reviews while paused. |
| 6 · Stale history | The planner saw passes 8–15 out of 20. | Live and dry-run planners share the 13–20 query in chronological order. Pending passes still start with 1 and 2. |

### End-to-end observations

| Scripted scenario | Sessions | Observed outcome | Approved tree |
|---|---:|---|---|
| Contradictory task review | 8 | One correction, then failed review and no stop approval | — |
| Clean review, missing behavior | 10 | D01 blocked | — |
| Correct behavior | 10 | D01 done, task and holistic code reviews | `3596d604` |
| Incompatible checks | 12 | D01 failed after one repair | — |
| Compatible checks | 11 | D01 passed after one repair | `e59a3a5f` |
| Empty plan | 8 | D01 done, unverified | — |
| Task cap of one writable session | 4 | No repair launched | — |
| Failed repair with protected edit | 5 | D01 blocked, operator edit preserved | — |
| End child, both completion variants | 14 each | Both tasks done, one task and one holistic code review | `74bfac35` |
| Repeated gap, default and explicit role | 17 each | D02 and child assigned escalation, actual child session and prompt agree with operator selection | `3596d604` |

The missing-behavior example depends on an explicit behavioral check. A weak brief, a weak check and a mistaken clean reviewer can still agree. The extra holistic review costs a session on the one-task positive path. No comparison here justifies reducing review frequency.

### Supplemental checks outside the suite totals

- A populated v5 database migrated through v7 with SQLite integrity intact. The legacy review remained visible with null scope and could not satisfy release coverage. D01 remained done with unverified evidence.
- Comparing HEAD with itself yielded an empty diff. A nonexistent baseline yielded an unavailable diff. A candidate with over 51,000 characters followed by a separate late regression failed the evidence-only review limit before any reviewer call.
- Code and art findings shared one key and each had an additional distinct key. A mixed valid and cross-kind resolution, a duplicate resolution and a silent downgrade all left four blockers. Resolving the two code keys left exactly the two art blockers.
- A simulated visual capture and comparison exercised SQLite receipt reuse across different temporary paths. Changing only the captured bytes or only the baseline bytes required fresh approval. A changed file also failed the issuance check. The fixtures test binary identity, without an image decoder or any judgment about the image.
- Five additional runs of the three orphan tests passed during concurrent suite execution.

## Checklist trace

| Item | Implementation and evidence |
|---|---|
| 1 | Separate SQL for severity-filtered blockers, recent history and FIFO work in `src/store/index.ts`. See `test/store.test.ts` for threshold, scope and order. |
| 2 | `src/goals/review.ts` validates the resulting open set inside the resolution transaction. Unknown, duplicate and conflicting keys, silent blocker downgrades and incompatible verdicts fail. See `test/goals-unit.test.ts` and `test/goals-e2e.test.ts`. |
| 3 | Migration 6 records review scope and policy. Stop checks kind, baseline, candidate, requirements and policy on the latest matching attempt. A later failure defeats an earlier clean pass. Art applicability is checked again. |
| 4 | `src/acceptance.ts`, `src/commands.ts` and `src/goals/design.ts` bind digest v2 to current evidence and check the required approver. Samples are inline data. Image and file artifacts must still match their stored digests. See `test/acceptance.test.ts` and `test/goals-unit.test.ts`. |
| 5 | Migration 7 stores verification state and verified tree. `src/goals/verify.ts` rejects missing selected profiles. The executor replays the plan on writes and stop reruns current requirements. No configured task check leaves provisional work unverified. |
| 6 | Repairs use the monitored execution path, drift checks and parent allowance. The default repair deadline is 45 minutes, previously 240, and the 7-minute override passes. Existing run ceilings remain in `src/agent-session.ts`. See `test/session.test.ts`, `test/goals-e2e.test.ts` and the shutdown and timeout regressions. |
| 7 | `src/control-response.ts` and per-step schemas validate a single decision. Legacy terminal formats are detected at entry. Multiple labels, duplicate JSON keys, malformed JSON, conflicting child aliases and invalid IDs cannot authorize action. Eligible read-only calls get one correction with original evidence. Invalid timeout advice is inconclusive. See `test/advisor.test.ts` and `test/ralph.test.ts`. |
| 8 | Model assignments are limited to workhorse, art and escalation. A repeated gap forces escalation even when Start suggests a downgrade. Child and repair fixtures inspect actual launches. The operator override regression also checks the execution prompt. |
| 9 | `src/ralph/pivot.ts` limits the active-parent exception to appending children. Dependency checks include implicit parent waits. The store guards promotion during review, finalization and recovery. Rejected pivots leave a blocked task and a decision. See the store, Ralph, goal and existing recovery tests. |
| 10 | End sees staged and untracked paths. Task post-review sees the current check summary. Integration review uses the wider baseline at stop. Art defaults to Advisor and dispatch checks resolved provider/model against producers. `doctor` warns about independence and unverified media delivery. Defaults are tested in `test/doctor.test.ts`. |
| 11 | Startup compares stored hashes before updating them. The design-edit fixture records one change, invalidates prior goal assessments and keeps the baseline across an unchanged restart. |
| 12 | The daemon tests now use a verified absent daemon PID and retain a real worker subprocess. See the diagnosis below. |

## Orphan reconciliation diagnosis

The previous fixture returned the PID of a process that had just exited. Under Windows process churn, PID 43312 was reused after 665 ms. There was one active run and one orphan session row. Reconciliation correctly skipped the live PID and reported zero interruptions. Once the replacement process exited, reconciliation reported one. This reproduces the failure mechanism. The original failing run had no PID trace, so its specific cause cannot be proved retrospectively.

The test now checks that a fixed positive sentinel PID is absent. Runtime liveness checks are unchanged. Tests retain real child termination, live-run protection, one interruption and reset, two preserved task attempts and an idempotent second recovery. PID identity beyond liveness remains a runtime limitation.

## Upgrade and operating limits

- Preserve the existing SQLite database. Additive migrations retain history. Re-run reviews with unknown scope and regenerate evidence before signing stale receipts. A local approver name is attribution only. The design walk retains its depth limit of six. Declare deeper references explicitly.
- Restore a missing required profile or revise the goal deliberately. Reconcile blocked pivots and protected edits before resuming. Check the baseline if a diff is unavailable. Git output is capped at 64 MiB and failed or incomplete reads halt review. The inline limits are 60,000 characters for task post-review and 50,000 for code and art passes. Above them, evidence-only reviews stop. Reviewers with read-only tools get the complete manifest plus an excerpt and instructions to inspect omitted changes and flag missing coverage. Very large manifests still consume prompt space.
- Repair and writable session counters are scoped to the current task execution. Restarting can create a new allowance. Existing run ceilings still apply. This stage adds no adversarial isolation, authenticated approvals, native media delivery, holdout testing or live-model benchmarks. Keep human judgment for critical creative and release decisions.

## Replay

From the checkout with Node 24 and installed dependencies, run the following in PowerShell. The verification host used Node 24 to invoke npm's CLI directly because the system PowerShell shim selected Node 22.

```powershell
node -v
npm run build
npm run typecheck
npm test
node --import tsx --test --test-name-pattern "orphan" test/daemon.test.ts
```

The supplemental test typecheck used the following command.

```powershell
node node_modules/typescript/bin/tsc --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --esModuleInterop --skipLibCheck --jsx react-jsx --types node test/acceptance.test.ts test/advisor.test.ts test/daemon.test.ts test/store.test.ts test/goals-unit.test.ts test/goals-e2e.test.ts test/ralph.test.ts test/doctor.test.ts test/session.test.ts
```
