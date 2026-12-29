# Author–Advisor deliberation · Response to implementation review

28 December 2026 · Windows x64 · Node 24.22.1 · npm 10.9.2

**Approved and committed in `9b970f6`.** The advisor returned `AGREE & COMMIT` after verifying all eight fixes and the additional refinements. The [delta](../runs/advisor-deliberation-delta.patch) starts at the tree from the [first review](advisor-deliberation-verification-dec-28.md). The [original patch](../runs/advisor-deliberation.patch) remains unchanged. Patch and log links under `runs/` are local review artifacts.

The independent Windows x64 review on Node 24.24.0 passed build, typecheck, replay (24/24), deliberation (14/14), and the recovery suite (11/11). Ten other suites recorded 106 passes and one skip because Chromium and FFmpeg were unconfigured. The full run below included the media test. The default code review cadence remains `every_task`. Live trials require separate authorization.

## Blocking findings

| # | Change | Regression coverage |
|---|---|---|
| 1 | [Session delivery](../src/agent-session.ts) permits attachments on read-only `author_review` and `art_pass`. The [coordinator](../src/advisor/adjudication.ts) always uses `author_review` for the rebuttal. Only the independent reviewer can withdraw a claim. Capability, digest and delivery checks apply to both. | [Runner test](../test/advisor-recovery.test.ts) uses an actual fake-provider subprocess via `makeRunner` with the producer and Author sharing a model. The producer cannot act as the reviewer. Two read-only sessions complete the exchange. |
| 2 | [Design protocol](../src/advisor/protocol.ts) rejects `CONFIRM` plus `ACCEPT` on any open blocker. The reviewer cannot claim a resolution on the same bytes as its last rejection. An independent withdrawal is still possible. | [Draft tests](../test/deliberation.test.ts) exercise unchanged rejection, failed correction, a changed draft, and an unchanged plan defended with evidence. |
| 3 | [SQLite](../src/store/schema.ts) retires active and ready task disputes on deletion, acceptance or supersession in the task write transaction. A durable generation separates reused IDs even for identical content and timestamps. [Roadmap sync](../src/ralph/index.ts) refuses edits with a pending review and advances the generation on a legitimate reopen. | [Lifecycle tests](../test/advisor-recovery.test.ts) cover both task gates, applied and pending history, explicit terminal transitions, deletion and reuse, an edited task, and upgrade from the earlier v18 preview. |
| 4 | The [roadmap scheduler](../src/ralph/index.ts) joins the held decision to its task set and a task with roadmap scope. | A pending goal dispute in the same set leaves a roadmap task eligible. An outstanding roadmap pivot still protects its own work. |
| 5 | [Executor](../src/ralph/executor.ts) freshness checks only read protected state. A stale apply rolls back before a protected edit is checkpointed and marked blocked. Other stale inputs halt review. [Review passes](../src/goals/review.ts) and [fresh and resumed stop audits](../src/goals/loop.ts) handle stale decisions without treating unrelated exceptions as drift. | Tests edit a protected document immediately before both pivot and post-review application. Each preserves the operator file, records one blocked event and applies no remediation. [Review tests](../test/goals-unit.test.ts) inject a critical finding before a withdrawal commits and verify the pass stays pending. |
| 6 | [Pivot recovery](../src/ralph/executor.ts) reuses the original task checkpoint and protected snapshot. It counts recovered children toward the subtask allowance and halts if the recovery baseline is missing. | A SQLite trigger interrupts pivot application after the verdict is saved. Restart creates one child with zero additional model sessions. Failure isolation then removes the dirty slice using the original checkpoint. |
| 7 | [Daemon recovery](../src/daemon/index.ts) discovers running passes independently of orphan sessions and active run status. Only passes belonging to dead owners are reset. | [Daemon test](../test/daemon.test.ts) pairs a terminal dead owner with a live owner that has an active dispute. Only the dead owner's pass returns to pending. |
| 8 | [README](../README.md) lists SQLite v18 and the three deliberation tables plus `advisor_task_epochs`. | The inventory test compares the README with the migrated schema and enumerates all advisor tables. |

I used a separate generation table because pilot receipts hash complete task rows. This preserves those rows and avoids relying on timestamp precision. Opening the earlier v18 preview installs the missing table and triggers. Existing dispute events remain immutable. Additional checks in disposable repositories exercised [the CLI](../runs/advisor-revision-commands.log) for `accept T01`, `reset T01` and `reset --all`. A separate [goal-loop check](../runs/advisor-revision-replan.log) ran `--replan` and paused before planning. It superseded the task, retired both disputes and launched zero sessions.

## Additional refinements

- Route comparisons ignore case and surrounding whitespace. Evidence rejects another pilot task set or store. Invalid source path syntax no longer consumes the six Git lookups.
- A post-review can uphold a blocker and escalate to `BLOCKED`. A withdrawn finding cannot return under the same key at lower severity in that decision. Future reviews can raise the key again.
- Design review preserves budget and preflight failure categories and marks exhausted corrections failed in both histories. Context packs include pinned adjudication notes once. Stop-attempt reconstruction includes halted runs.
- The configuration test rejects unknown adjudication keys. Evaluation CLI usage lists `briefs` and `deliberation`. The image and audio scenarios pass PNG and WAV bytes through both turns with artifact references, locations, digest checks and score-floor controls.

## Verification

[Initial failures](../runs/advisor-revision-red.log), [apply-time failures](../runs/advisor-lifecycle-red.log) and [follow-up regressions](../runs/advisor-retry-red.log) document the failing controls. An initial checkpoint test used the wrong store arguments. After correcting the test, it reproduced the replacement of the original checkpoint. The [first focused rerun](../runs/advisor-revision-first.log) passed 15/15.

| Windows check | Result |
|---|---|
| `npm run build` and `npm run typecheck` | Passed |
| [`npm test`](../runs/advisor-revision-suite.log) | 380 passed, 0 failed, 1 live Slack test skipped out of 381 in 654.18 s |
| [`npm run evaluate --silent -- replay`](../runs/advisor-revision-replay.json) | 24 cases, 12/12 seeded defects detected, 0 false blocks, evidence kept in 24/24 |
| [`npm run evaluate --silent -- deliberation`](../runs/advisor-revision-eval.json) | 14/14 expectations, 0 unsupported withdrawals, 0 excess launches. Two deliveries per media case. |
| [Final focused rerun](../runs/advisor-revision-focused.log) | 92/92 passed in 23.84 s across advisor-recovery, adjudication, advisor, config, deliberation, evaluation, goals-unit and ralph |

The full suite used the [offline environment](offline-review-dec-28.md), including Chromium and FFmpeg. During that run I removed unrelated formatting churn in two source files and verified identical formatting-normalized source and minified JavaScript. I repeated build, typecheck and focused verification on the final files. The prior Windows timeout assertion passed in this run. The intermittent shutdown behavior from the first review remains unexplained.

The media examples use a one-pixel image and silent PCM. They test transport and enforcement. Live perception quality, cost and actual time saved remain unmeasured. No paid inference, live Slack messages, Linux tests or review-cadence changes were included.

## Patch verification

Use the delta on the original patch tree, or the full revised patch on the repository baseline. The two patches are alternatives. Each applied with `git apply --cached --whitespace=error` in a disposable index and reproduced the same tree. Review reports and ignored run artifacts are separate from both patches.

| Item | Value |
|---|---|
| [Delta](../runs/advisor-deliberation-delta.patch) | 27 files, +998 / −238 from `faff51ecc209eade7b18a0f13482bfddd298e290` |
| Delta SHA-256 | `69120D33DDE718C0FD4F4CBC227EAE658431F2E99F3B676ED16F324406807B7B` |
| [Complete revised patch](../runs/advisor-deliberation-revised.patch) | 37 files, +4,075 / −655 from `ac906c72cb82ca946993c10ec7a351911b108536` |
| Complete SHA-256 | `09AB5A0785CA94C1EBF19D028434F5E4BFD036E9DD4C8ECE4B731DD2381F9896` |
| Revised Git tree | `71282649ac40fe1ae9eb8b7b33cb33586c93c137` |
