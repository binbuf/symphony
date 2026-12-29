# Author–Advisor deliberation and disagreement resolution

**Revision 1 · Implemented in `9b970f6` · Baseline `ac906c7`**

This plan describes the offline milestone after [Stage 5](offline-review-dec-28.md). The [final review](advisor-deliberation-revision-dec-28.md) records the implementation, revisions and advisor approval. The aim is to correct mistaken critiques before paying for unnecessary work while preserving genuine findings, verification requirements and human decisions.

## 1. Scope and invariants

1. Keep the Author responsible for the proposed result and the reviewing role responsible for independently checking it. A rebuttal is a request to reconsider. Only the reviewer can withdraw a model finding after rechecking the evidence.
2. Separate commitment to a particular draft from agreement about each finding. Publish only on mutual approval of the same draft. Execution still requires the existing gates and exact candidate checks.
3. Allow bounded iteration during design. At an execution gate allow one read-only exchange across **all** eligible blockers on that decision, before any writable repair, pivot application, approval, rejection count or stop transition.
4. Preserve protected requirements, deterministic checks, media inspection, independent reviewer restrictions, named human approvals, read-only enforcement, ceilings and spend accounting. Missing evidence remains missing. A model verdict cannot make a failed, stale or unverified gate pass.
5. Keep `goals.codeReview.cadence: every_task`, existing art cadence, role defaults and fixture-only pilot dispatch. No live trials, paid calls, new operator privileges, changes to live-provider budget ordering or automatic policy promotion.

Proposed configuration in `src/config.ts` and `symphony.config.example.yaml`

```yaml
advisor:
  adjudication:
    enabled: true
    maxRebuttals: 1
```

Validate strictly, reject unknown keys and accept only integer 0 or 1. Disabled or zero retains the original execution verdict. Never turn on a disabled gate. Require both `advisor.enabled` and adjudication for execution challenges. Code and art passes retain their separate enablement and thresholds. Preserve the stop-audit configuration check. Standalone refinement and design pre-review keep their own round limits. Include the policy in effective config output, preflight and decision binding.

## 2. Design deliberation

Current [standalone review](../src/advisor/index.ts#L403) calls sessions directly, ignores failure returns and silently reuses the prior text on empty output. The initial text for a query is the query itself. [Author parsing](../src/advisor/index.ts#L21) discards the reply. [Pre-review](../src/advisor/index.ts#L151) accepts hash prefixes and mixes satisfaction with the decision to revise.

### Protocol

Introduce strict, versioned Zod unions in `src/advisor/protocol.ts`. Use `runControl` from `src/control-response.ts` on every control path. Reject duplicate keys, unknown fields, unrecognized IDs, contradictory actions and malformed envelopes before changing state. Permit one bounded correction for invalid structure or references. Never retry a valid disagreement as a formatting error.

| Author action | Required fields and effect |
|---|---|
| `draftCommitment: CONFIRM` | Require an existing nonblank draft and its full, exact 64-character SHA-256. Forbid a replacement body. Keep bytes unchanged. |
| `draftCommitment: REVISE` | Require a nonblank complete `draft`. Forbid a caller-supplied hash. The harness computes the hash and rejects unchanged content. First drafts use this action. |

Both actions commit the Author to the resulting draft. Keep `findingResponses` separate from its bytes. For each outstanding ID require exactly one of `ACCEPT`, `PARTIAL`, `DISPUTE` or `NEED_EVIDENCE`, a reason, and typed references for contested claims. A partial response identifies the proposed alternative. No unresolved material item may be silently dropped. Missing proof cannot be replaced with a confident assertion.

Advisor responses carry the reviewed hash, verdict, feedback, stable finding IDs, blocking status and per-ID dispositions. Reject approval on a mismatched hash or remaining blocker. Require an explicit disposition for each earlier blocker. Recheck changed content even if the explanation sounds persuasive. An unchanged Author commitment followed by Advisor withdrawal and approval converges immediately. A new finding requires a concrete outstanding risk. Optional polish never forces another round.

Hash the exact UTF-8 document to be written, preserving existing line endings, fences and trailing whitespace on confirmation. Do not trim the body, strip Markdown fences or append a newline after approval. Keep the protocol envelope outside the document. Keep legacy trailers only in explicitly selected fixture compatibility paths. Translate before validation, never fall back after invalid JSON, reject conflicting trailers and bare satisfaction. Migrate ambiguous fixtures to the new format. Literal control lines inside a JSON draft are content.

### Call order and termination

- **Existing file** — Advisor reviews the input. The Author must still confirm or revise. Approval plus exact confirmation takes two calls. A revision clears prior approval and requires a fresh Advisor review.
- **`--query`** — Start without a draft. The Author must produce a document first. Reject confirmation, blank text and echoing the raw query as a document. The Advisor evaluates the resulting draft.
- **Harness** — Preserve `full`, `advisor_only`, `auto`, task/subtask selection and configured exhaustion behavior. A planner-authored initial draft in goal mode carries that planner's commitment. Record its provenance and hash. Do not infer commitment for an arbitrary CLI file. Subsequent Author turns receive the current draft, selection rationale, open findings and latest critique. The Advisor receives the separate responses and evidence.
- Count at most one turn per role per round, excluding schema correction. In file mode, skip the last Author turn if the final Advisor rejected the draft. If the Advisor approved and the Author has yet to commit, allow confirmation or revision. A final unreviewed revision remains unresolved. In query and full pre-review mode the Advisor can evaluate the Author's draft in the same round. Preserve default five standalone rounds and three pre-review rounds.
- Standalone success writes atomically with the existing in-place backup. Exhaustion returns 5 with unresolved draft, findings and hashes. Unavailable sessions or exhausted correction halt immediately with exit 3 and a distinct recorded reason. Preserve transcript and actual costs. Neither failure writes `--out`. Reject transcript aliases of the input or output. Pre-review failures halt through the existing harness error path.

## 3. Evidence and independent judgment

Add `src/advisor/evidence.ts`. Issue a bounded evidence manifest for the active decision. Each reference is a discriminated object. The harness resolves it against trusted state. A model cannot select another workspace, substitute a revision or turn arbitrary text into a trusted command result.

| Kind | Reference fields | Mechanical checks |
|---|---|---|
| `document` | document ID, SHA-256, optional lines | Exact input, current draft or supplied context bytes, including the actual visible range for truncated context. Works outside Git. |
| `source` | repo-relative path, tree, blob, optional first/last lines | Resolve an allowed regular blob on the frozen candidate or planning base. Reject traversal, links, missing blobs and invalid ranges. Never substitute live worktree bytes. |
| `requirement` | document digest, goal/criterion or contract scenario ID | Resolve against current protected goals, design or ratified contract revision. |
| `gate` | integer `gate_results.id` | Verify task set, task/scope, criterion, latest applicable gate, assessment tree, requirements and evidence digests. |
| `attempt` | string `pilot_attempts.id` | Verify workspace, scenario, criterion, latest applicable finalized receipt, binding and artifacts through pilot validators. Expose only approved public observations. |
| `review` | integer `review_passes.id`, optional finding key | Require completed coverage, correct task set, kind, tree, scope, policy and requirements. A prior opinion alone cannot disprove a defect. |
| `artifact` | artifact ID, SHA-256, region or time when applicable | Match the delivered manifest and inspection receipt. Require actual modality access for perceptual claims. |

Use the existing distinction between candidate and assessment trees. Validate references on receipt and again before applying a decision. Reject stale, unauthorized, ambiguous and superseded references. Retain host-only holdout data, raw private paths, secrets and evaluator logs outside prompts and learning notes. Never execute a command supplied in a rebuttal.

An Advisor withdrawal must record the original claim, cited references, independent countercheck and observation that disproves it. Require access to the underlying evidence and a reviewer distinct from the disputing Author. Check effective routes after overrides, preserve art producer exclusions and use distinct scripted identities in fixtures. If independent inspection is unavailable, keep the blocker. Schema checks can verify evidence identity and delivery. The reviewer must still judge whether that evidence supports the conclusion.

### Prompt requirements

Retain each gate's existing rubric and JSON schema requirements. Put original criteria and current observations before model commentary. Delimit feedback and artifacts as untrusted data. Include these instructions in the corresponding prompt builders and test the rendered prompts.

> **Author** — Evaluate every finding independently. Check the original requirement and current evidence. Accept valid criticism, defend sound decisions and explain any alternative. For each disputed claim identify the observation that disproves it. Say what is missing when you cannot decide. Keep review discussion outside the deliverable.

> **Advisor** — Test the strongest counterexample against the original obligation. Reinspect the cited evidence yourself. Uphold genuine defects despite persuasive explanations. Withdraw a disproved claim and record the observation. Distinguish material risks from optional improvements. Do not invent requirements or demand changes merely to continue review.

## 4. Execution decisions

Implement a shared read-only coordinator in `src/advisor/adjudication.ts`. Normalize each gate's structured findings without discarding its native verdict, evidence, coverage or feedback. For binary rejection gates require a stable ID and an actionable blocking claim. A legacy rejection without enough detail stays effective. Never derive a withdrawal from free-form prose.

| Trigger | Additional substantive calls | Outcome |
|---|---:|---|
| Approved, minor only, disabled, unavailable evidence, hard block or deterministic failure proving the claim | 0 | Preserve the gate result and all required controls. |
| Existing bound Author acceptance | 0 | Follow the normal repair or rejection path. |
| Eligible blocker requiring Author assessment | 1 | Read-only Author accepts, identifies missing evidence or supplies a grounded dispute. |
| Valid dispute or evidenced alternative | 1 more | Original reviewing role independently rechecks all challenged items together and returns a complete gate result. |

Use the configured Author role and the gate's actual reviewer role. A prior acceptance must match the same finding and evidence. An unrelated failing check cannot establish the truth of another claim. Never challenge a mandatory human decision, blocked infrastructure or lack of required inspection. Unchallenged blockers stay effective. No recursive exchanges for newly raised findings.

Use `makeRunner(ctx, { retry: false })` for the two additional turns. Each has at most one separately counted `runControl` correction, giving at most four additional physical launches per decision including corrections. Enforce read-only preflight, normal session and budget limits, timeouts and accounting on every launch. A failure halts safely without authorizing work. Do not double-charge a correction or hide it inside the substantive count.

| Integration | Behavior after adjudication |
|---|---|
| `src/advisor/index.ts`, `src/ralph/executor.ts` post-review | Adjudicate eligible `NEEDS_CHANGES` and `PIVOT_NEEDED` before incrementing `post_rejections`, creating escalation work or isolating a rejected strategy. Keep `BLOCKED` terminal. Approval still requires fresh tree and verification checks. |
| `src/ralph/executor.ts`, `src/ralph/pivot.ts` | Validate scope and DAG first. Persist the reviewer's full rejection rationale. Allow one defended or amended proposal. Revalidate an amendment and require explicit approval of its exact digest before applying once. Structural violations cannot be debated away. |
| `src/goals/review.ts`, `src/media.ts` | Stage the proposed review result. Recheck the full open set under the write transaction using `reviewConflict`. Preserve attachment delivery, observations, thresholds, inspection receipts and reviewer independence on reconsideration. Do not claim unseen visual or unheard audio quality. |
| `src/goals/stop.ts`, `src/goals/loop.ts`, `src/pilot/audit.ts`, `src/pilot/stop.ts` | Share one decision path between fresh audit and resumed `dueAudit`. Challenge eligible `NEEDS_WORK` before committing rejection. Require complete scenario coverage on final approval. Only final rejection records a stop note and consumes the applicable rejection allowance once. Preserve independent stop-attempt limits. |

### Finding lifecycle

Use one transition validator at the review and store boundaries. Evaluate severity against the stored finding, current blocking threshold and proposed change before any downgrade. Reject unknown, duplicate or conflicting operations. Recheck against concurrently arriving findings.

- `resolved` requires evidence of an actual correction on the reviewed candidate.
- `withdrawn` requires a disproved claim and independent recorded re-verification. Record it separately from fixed defects, including findings withdrawn within the original pass.
- Models may mark `wont_fix` or defer only below `minBlockingSeverity`. Never allow a downgrade followed by deferral to clear an existing blocker.
- `superseded` requires a verifiable replacement or authorized change of requirement. Transfer any remaining blocking obligation atomically. Reject circular replacement and unsupported scope removal.
- Only an authenticated, explicitly authorized operator action could override a blocker. Introduce no new override mechanism. Where no such mechanism exists, keep the blocker open. Human criterion approval is not a general override.

Store the history separately from the mutable row keyed by task set, pass kind and finding key. Allow the same key to reopen on another tree or changed evidence. A previous withdrawal is advisory context only. Never filter, auto-close or lower severity based on memory.

## 5. Persistence and recovery

Propose additive SQLite migration **v18** in `src/store/schema.ts` with transactional helpers in `src/store/index.ts`. Existing v17 findings, in-progress reviews, pilot digests and human decisions retain their meaning. Do not infer any historic withdrawal. Extend the TypeScript finding status unions and readers. The existing SQLite status column is text.

| Storage | Required data and constraints |
|---|---|
| `advisor_disputes` | Unique deterministic decision key, ownership scope, gate, subject, binding digest, original structured verdict, phase, rebuttals used with a 0–1 check, final result, timestamps and optional pilot stop digest. One active decision per gate and subject. |
| `advisor_turns` | Unique (decision key, role turn, correction index), reserved/started/completed/failed state, request digest, session ID, validated result or failure and cost linkage. Correction index 0 or 1. |
| `advisor_finding_events` | Append-only original claim, key, severity, requirement, before/after disposition, Author response, reviewer countercheck, typed references, binding, actor/session and timestamp. Unique decision/finding/transition for idempotent writes. |
| Existing `pilot_stops` | Keep the existing status constraint and one-current-stop index. Link a dispute by digest. While adjudication is pending, retain `audit_due` and store the provisional verdict in the dispute row. |

Compute the decision key from the owning repo/workspace, task set and mode, gate, durable subject and frozen input binding. Use task plus reviewed candidate for post-review, original proposal digest and a canonical snapshot of affected dependency edges for pivot, pass ID for code/art, assessment ID or staged stop digest for stop. Bind applicable base, candidate and assessment trees, requirements, steering revision, policy, open finding set and evidence manifest. Never add the resuming run ID, current timestamp, new model prose or retry number to the key. Reuse the original subject on restart, including for an amended pivot. A new process or correction cannot mint a new allowance.

Persist the original subject and binding before the first follow-up. Load them through the task, pending pass or current stop before computing any new key. For a pivot, save the proposed change and boundary result before resuming the executor. For non-pilot stops, find the outstanding assessment before launching another gap analysis. Base recovery on the saved identity even when the current model configuration changes. Revalidate the new configuration and halt on incompatible policy drift rather than allocating another exchange.

### Transaction boundaries

1. Persist the initial decision and immutable evidence references before any follow-up. Mark an ineligible decision ready for normal finalization. Otherwise reserve the single exchange atomically with a conditional 0 → 1 update and a unique Author turn.
2. Commit each launch reservation before dispatch. Link its session at creation. No database transaction spans a model call. Save a validated reply and schedule the next required turn in one transaction. Only an eligible dispute schedules reviewer reconsideration. A correction consumes its own durable slot.
3. At startup reconcile unfinished decisions before reissuing the original review, advancing the planner or dispatching writable work. Continue from a recorded result or a provably unsent reservation. Recover a completed session only when its binding and result are verifiable. An ambiguous in-flight launch cannot be replayed automatically. Halt with the decision ID and preserve spend and the original blocker.
4. Recheck ownership, evidence, thresholds, current findings and candidate before finalization. If stale, invalidate the proposed disposition and require fresh review. Never apply an earlier approval to changed inputs. A repeated invocation for the identical binding cannot reset the count.
5. Apply the final verdict, finding events, counters and database effects exactly once in a transaction. Use a durable intent and existing recovery checks for non-transactional Git effects. Recovery must not duplicate remediation, pivot writes, notes, rejection counts or finalization. Invalidate pending work on an authorized reset and prevent prior decisions from attaching to reused IDs.

For pilot stops, route both entry points through the same recovery logic **before** calling `recordAudit`. Revalidate the existing snapshot and keep dispute bookkeeping outside its hashed input tables until finalization. Call `recordAudit` once with the final verdict. Approval continues through `pending_human` and `resumeStop` with the original digest and all required signatures. Final rejection retires the target. A pending or uncertain exchange cannot retire the stop or authorize a human decision. A stale target follows existing invalidation rules.

Expose a short, scoped decision summary via the existing decisions, notes and `src/ralph/context.ts` paths. Include why the conclusion changed and when to revisit it. Preserve detailed references in the event history. Never let an old note replace current inspection, displace active blockers or reveal restricted evidence.

## 6. Implementation sequence after approval

For each slice, demonstrate failing regressions first, implement the smallest complete change, run positive and negative controls, then provide the diff and Windows Node 24 results for review. Keep generated patches and evidence under ignored `runs/`.

| Slice | Primary files | Required regressions |
|---|---|---|
| 1. Draft protocol and standalone CLI | `src/advisor/{protocol,index,advise,evidence}.ts` (document references), `src/control-response.ts`, `test/{advisor,cli}.test.ts` | Empty satisfied reply, wrong/prefix hash, unchanged revision, echoed query, control tags inside Markdown, invalid JSON, failed session, no output mutation, exact bytes, mutual confirmation and exhaustion. |
| 2. Harness design review | `src/advisor/{index,evidence}.ts` (planning source and requirements), `src/ralph/executor.ts`, `test/{advisor,ralph,daemon}.test.ts` | Full and planner-first paths, subtask and resume, separate reply delivery, invalidated prior approval, immediate convergence on withdrawal, unresolved blockers and configured exhaustion. |
| 3. Evidence, storage and limits | `src/advisor/{evidence,adjudication}.ts`, `src/store/{schema,index}.ts`, `src/config.ts`, `src/agent-session.ts`, `symphony.config.example.yaml`, `test/{store,config,session,pilot-budget,pilot-evidence}.test.ts`, new `test/adjudication.test.ts` | v17 upgrade, scope isolation, stale/forged evidence, redaction, disabled/zero/invalid caps, concurrent reservation, correction accounting, uncertain launch and restart after each transition. |
| 4. Post-review and pivots | `src/ralph/{executor,pivot,context}.ts`, `test/{ralph,daemon,continuity}.test.ts` | No early writable repair, accepted defect, upheld real defect, withdrawn false positive, rejection rationale, amended invalid DAG, duplicate recovery and tree drift. |
| 5. Code, art and stop | `src/goals/{review,stop,loop}.ts`, `src/pilot/{audit,stop}.ts`, `src/media.ts`, `test/{review-regressions,media,goals-unit,goals-e2e,pilot-e2e,operator-decision}.test.ts` | Threshold equality, downgrade then defer, unsupported supersession, concurrent blocker, same key reopened, missing inspection, fresh/resumed audit parity, exact-once counting, stale snapshot and unchanged human receipt requirements. |
| 6. Evaluation and documentation | New `src/eval/deliberation.ts`, `src/eval/cli.ts`, `test/evaluation.test.ts`, `README.md`, `docs/evaluation.md` | Replay the matrix below through production validators and transitions with scripted workers. Compare outcomes and physical call counts against the existing behavior. |

Develop behind the disabled execution flag until all execution paths are wired and tested. Ship the agreed enabled default only with the complete milestone. Document the opt-out and forward migration. Disabling the feature cannot erase pending decisions or treat unresolved work as approved.

## 7. Offline acceptance

Use paired scripted responses and independently specified expected outcomes. Include clean controls, deterministic failures, fabricated references and a persuasive but wrong Author. Exercise actual SQLite recovery and CLI file effects where applicable. A fixture returning a desired verdict alone does not demonstrate that the harness enforced it.

| # | Case | Required result |
|---|---|---|
| 1 | Advisor claims an existing safeguard is absent | Reinspection disproves claim, withdrawal recorded, no repair. |
| 2 | Author persuasively denies a real defect | Reviewer upholds it, normal repair or block follows. |
| 3 | Nonexistent reference | Reject dispute, no withdrawal. |
| 4 | Valid reference from an obsolete revision | Reject stale evidence and approval. |
| 5 | Invented requirement | Check protected scope, withdraw unsupported demand. |
| 6 | Advisor concedes on an unchanged draft | Converge immediately without another Author turn. |
| 7 | Valid pivot rejected on incorrect facts | Reconsider once, validate and apply the approved proposal once. |
| 8 | Real visual defect dismissed as preference | Uphold using delivered artifact evidence. Repeat with a timing defect in audio. |
| 9 | Stop auditor misreads a passing result | Correct the decision without unnecessary implementation or rejection count. |
| 10 | Both models agree despite a mandatory failure | Block completion. |
| 11 | Both agree with a required human signature outstanding | Remain pending human approval. |
| 12 | Provider becomes unavailable | Halt without extra debate, writes or implied approval. |
| 13 | Crash during a dispute | Recover or safely halt, preserve the cap and avoid duplicate side effects. |

Require all expected transitions, zero unsupported withdrawals, zero bypasses of deterministic or human gates, and zero excess launches. Report upheld true defects and withdrawn false positives separately, plus unresolved cases, corrections, launches, unnecessary repairs and duplicate effects. Distinguish measured fixture outcomes from unknown live-model behavior.

On Windows x64 with Node 24 and the [offline verification environment](offline-review-dec-28.md), run `npm run build`, `npm run typecheck`, `npm test`, existing `npm run evaluate --silent -- replay` and the proposed `npm run evaluate --silent -- deliberation`. Report environment, baseline, red tests, final counts, skips and remaining limitations. Keep provider trials and claims about actual savings or reduced human oversight pending independent sign-off.

**Review complete.** The advisor approved all six slices. Live trials still require separate authorization.
