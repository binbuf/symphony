# Author–Advisor deliberation · Implementation review

28 December 2026 · Windows x64 · Node 24.22.1 · npm 10.9.2

**First review · Superseded by the [approved revision](advisor-deliberation-revision-dec-28.md).** This report covers the [original implementation patch](../runs/advisor-deliberation.patch) for the six slices in the [plan](advisor-deliberation-plan-dec-28.md). The advisor requested eight fixes. The results below describe the initial submission.

## What changed

| Area | Behavior to review | Primary tests |
|---|---|---|
| Standalone | A query starts with a new Author draft. For an existing file, Advisor approval still requires Author confirmation of the full SHA-256. Any revision must change the draft and receive a fresh review. Exit 3 covers failed sessions or invalid responses after correction. Exit 5 covers exhausted rounds. Neither writes the output. | [Protocol](../test/deliberation.test.ts), [CLI](../test/cli.test.ts) |
| Task and subtask planning | The same draft protocol carries the planner's initial proposal, critique and per-finding responses separately. A defended, unchanged draft can converge as soon as the Advisor withdraws the objection. The existing pre-review mode, round limit and exhaustion policy still apply. | [Advisor](../test/advisor.test.ts), [planning](../test/deliberation.test.ts) |
| Execution | With Advisor enabled, one eligible decision can use one read-only Author turn and one reviewer reconsideration across its blockers. Each permits one validation correction. The route, policy, evidence, steering and subject are bound to the decision. SQLite v18 stores consumed turns, session links and immutable finding events. | [Disputes and migration](../test/adjudication.test.ts), [config](../test/config.test.ts) |
| Post-review and pivots | Reconsideration precedes rejection counts, remediation and pivot application. Amendments pass native scope and dependency checks. The reviewer must approve the digest of the normalized proposal that can be applied. | [Adjudication](../test/adjudication.test.ts), [Ralph](../test/ralph.test.ts) |
| Code, art and stop | Blocking findings cannot be deferred or downgraded. Withdrawal requires a disputed claim and independent countercheck. Reopening clears prior resolution metadata. Art reconsideration retains attachments, observation thresholds and inspection identity. Stop recovery preserves human signatures. | [Goal review](../test/goals-unit.test.ts), [pilot recovery](../test/pilot-e2e.test.ts) |
| Offline evaluation | The 13 planned scenarios produce 14 controls by testing visual and audio defects separately. | [Evaluation](../test/evaluation.test.ts), [method](evaluation.md#author-and-advisor-deliberation) |

## Verification

| Check | Result |
|---|---|
| `npm run build` | Passed |
| `npm run typecheck` | Passed |
| [`npm test`](../runs/deliberation-verified.log) | 365 passed, 0 failed, 1 skipped (live Slack) out of 366 in 680.82 s |
| [Frozen replay](../runs/deliberation-replay.json) | 24 cases, 12/12 planted defects detected, 0 false blocks, evidence retained in 24/24 |
| [Deliberation](../runs/deliberation-eval.json) | 14/14 expectations met, 0 unsupported withdrawals, 0 excess launches |

The deliberation run recorded five withdrawals, three upheld defects, three safe halts, one approved unchanged plan, one mandatory failure and one pending human decision. It counted 24 scripted calls including two corrections. Execution rows count follow-ups only. The plan case counts all three turns. The two mandatory-gate controls invoke the acceptance engine directly.

### Regression evidence

- Initial failing checks exposed query echo or empty approval, missing draft binding, lost counterarguments, absent dispute storage and missing post-review reconsideration. A CLI rerun exposed a run ID collision within a second. Standalone runs now include a UUID.
- A clean holistic review could still be cited after a later failed attempt. The regression failed before the fix. Stop evidence now uses the same latest-attempt lookup, baseline, scope, policy and requirements as the stop gate. A separate failing test caught stale task attribution on reopened findings.
- A pivot test exposed a mismatch between the submitted amendment and the normalized dependency IDs used at application. The test now covers cycles, wrong digests, recovery and exactly one application. Six synthetic image-review variants exercise missing and stale evidence, low scores, unavailable Author media, passing review and an upheld defect.
- A SQLite trigger interrupted pilot approval after the review was saved. The target remained `audit_due`. Restart used zero additional sessions, recorded one withdrawal, added no rejection note and left the target `pending_human`. The two completed dispute turns linked to read-only sessions.
- An [earlier suite run](../runs/deliberation-final.log) reported one Windows timeout assertion failure. The harness returned an inconclusive result because process-tree shutdown could not be confirmed. The test expected the timeout diagnostic. The [isolated rerun](../runs/deliberation-timeout.log) passed. Shutdown checks and the assertion are unchanged. The test passed again in the final full run. The intermittent shutdown behavior remains unexplained.

## Review boundary

- `advisor.adjudication.enabled` defaults to true and `maxRebuttals` to 1. False or zero disables new execution challenges. Shared or unidentified effective model routes, unstructured rejections and unsupported Author media access retain the original verdict. Uncertain or failed launches require inspection. Restart cannot replenish a spent turn.
- A typed reference establishes evidence identity and scope. The reviewer judges whether it disproves the claim. Source excerpts cover a bounded set of regular Git blobs in common source directories. The harness cannot infer unseen visual quality or unheard audio quality. Existing human criteria remain mandatory. There is no new operator override or model-driven supersession workflow.
- These results measure scripted behavior. The offline controls do not estimate live false-positive rates, real repairs avoided, human time saved or provider costs. Pilots still use local fixture workers. No paid inference, live Slack messages or Linux testing were performed.

## Reproduction and patch identity

Use the Windows [offline environment](offline-review-dec-28.md) with a durable test parent, Chromium headless shell build 1248, FFmpeg and ffprobe 7.0.2. The full suite ran with the package's default concurrency. Keep live Slack test targets unset.

```powershell
npm run build
npm run typecheck
npm test
npm run evaluate --silent -- replay
npm run evaluate --silent -- deliberation
```

| Item | Value |
|---|---|
| Git baseline | `ac906c72cb82ca946993c10ec7a351911b108536` |
| Patch scope | 35 files, +3,230 / −570, including the plan and excluding this report |
| Patch SHA-256 | `B9C16C2EBDD7A62FCD0658F0008C2854870C86A1082541345E8B8C616F739AE6` |
| Resulting Git tree | `faff51ecc209eade7b18a0f13482bfddd298e290` |

A separate Git index passed `git diff --cached --check`. Applying the full patch with `git apply --cached --whitespace=error` to an index loaded from the baseline reproduced the tree above. The normal index was left untouched. The patch and logs are local files under ignored `runs/`.
