# Stage 2A · Trusted local goal runs

**Revision 2 · Ready for advisor sign-off against `e2f5c33`.** The advisor accepted the dedicated task set and private-branch handoff. This revision separates provider spending limits from active time, defines durable storage and contract protection, and limits Slice 5 to deterministic tooling. All new options and commands below are proposed.

[Approved scope](temp-proposal-dec-28.md#two-levels-of-isolation) · [Milestone 1](temp-proposal-dec-28.md#co-design-the-acceptance-contract-at-the-first-milestone) · [Stage 1 verification](stage-1-verification-dec-28.md)

## What success looks like

An owner agrees once on observable outcomes, allowed local actions and a finite budget. Symphony works on a private branch, tests a reproducible candidate, survives a restart and hands back a specific commit with evidence. The owner can keep editing the original checkout. Uncovered requirements and broken evaluators block `GOALS_MET`. Exhausting a compute allowance prevents new work while preserving decisions already earned. A failing product check normally goes back to the worker without interrupting the owner.

**First pilot.** Use a dependency-free Node 24 CSV importer in a disposable fixture repository. It exercises persistence, transactions, recovery and a plausible false success. Start with deterministic fake sessions and real Git, SQLite and subprocesses. No paid model trial, deployment, publication, merge or branch switch in the owner's checkout. Leave existing goals and roadmap defaults unchanged.

**Trust boundary.** This profile limits accidental interference on a trusted machine. A linked worktree shares Git objects, refs and configuration. Processes under one account can read other paths or choose to open a network connection. A local name records attribution. For hostile inputs, confidentiality against a worker or authenticated release authority, require Stage 2B and refuse to downgrade.

## Findings that determine the design

I ran a temporary two-worktree probe on Windows with Node 24.22.1 at the Stage 1 commit. It used synthetic data and a dummy environment variable, with no provider call.

| Observation | Consequence |
|---|---|
| `resolvePaths(worker)` produced a different DB and daemon lock. Indexes were separate, yet a worker checkpoint was visible from the owner's checkout. | Keep one controller and lock. Record the worktree explicitly. Namespace private refs and validate ownership before recovery. |
| Editing only the worker changed its assessment tree from `56c85d02` to `24dd63be`. The owner HEAD and working status stayed unchanged. | `approveCommand` currently hashes the invoking checkout. In the pilot it must resolve the candidate recorded for the selected workspace. |
| `runVerify(..., {})` inherited the dummy variable. Check A wrote an ignored marker under `.symphony/`. Check B saw it while the assessment tree stayed identical. | Sending an empty extra environment and comparing tree hashes are insufficient. Give each invocation its own inputs, writable scratch and explicit environment. |
| The same public API check exited 7 on a stub returning 0 and 0 on the implementation returning 42. | Require a known-good control and a failure for the intended assertion. A generic nonzero exit provides no evidence of sensitivity. |

## Milestone 1 · Agree on what to prove

Keep `GOALS.md` and v2 gates authoritative. Add a versioned, human-readable companion next to the selected goals file, proposed `GOALS.contract.json`. It maps obligations to checks and owners. It contains no task queue, mutable completion fields, private fixture content or executable command strings. Resolve paths using the selected `--set`, `--goals` and `--config`. Give the global stop scope its existing `__goals_global__` identity.

1. **Draft.** Extend the opt-in brief template. For each must and each substantive global stop clause, the author quotes the source, assigns a stable scenario ID, names the actor, setup, action, oracle, near miss, platforms or media, threshold, evidence and owner. Reference existing v2 criterion IDs by scope. Explicitly list non-goals and ambiguities. Preserve the ordinary brief output outside this profile.
2. **Challenge.** Ask an independent reviewer to propose a falsifiable check and the smallest plausible defect it should catch. Drafting and critique can happen outside Symphony. A model proposal is text until a maintainer reviews and registers a local adapter and fixtures. Neither a proposed command nor a changed package script automatically becomes a deciding oracle.
3. **Calibrate.** Execute the same frozen evaluator on a known-good control and a missing behavior, stub or deliberate mutation in separate snapshots. Require the expected assertion ID and actual observation on the negative case. A crash, missing dependency, wrong failure, timeout or identical outcomes mean `inconclusive`. An ineffective check goes back for revision. Record both attempts, data and evaluator digests. Reserve separate holdouts for the candidate.
4. **Ratify.** Show a compact coverage table, unresolved clauses, examples, exceptions, spend and allowed actions. The owner can edit prose or ask for a redraft. Freeze the reviewed bytes and record the exact digest shown. Recheck the digest in the ratification transaction. Reject stale or ambiguous targeting. Explicit owner acceptance is the only route from draft to authorized work.

Illustrative coverage table for the pilot

| Clause | Public example and expected outcome | Negative control | Evidence for the owner |
|---|---|---|---|
| G01 / import-once | Import the same CSV twice, close and reopen. Exactly 12 distinct transactions total 123,750 cents. | Append duplicates on the second import. | Fresh-process database query shows count, unique keys and integer total. |
| G01 / invalid-row | Malformed row 4 reports line 4 and leaves persisted state unchanged. | Write rows 1–3 before reporting the error. | Error location and before/after state digest. |
| Global / retain-data | Reopen after a failed import and query the original records. | Keep data only in memory. | Second process reads the same keys and values. |

Withhold a different ordering and quoting variant from the worker. Report a failure category and a public reproducer, without copying private rows into notes, prompts, repair output or Slack. Check this with a canary in stored prompts and event payloads.

**Minimum data model.** Version 1 of the companion contains a goals digest and a list of scenarios. Each scenario keys on `(scopeId, scenarioId)`, names its source clause and optional v2 criterion IDs, and binds the public example, expected observation, applicable platforms, evidence type and decision owner. The evaluator registry resolves a check ID to a reviewed adapter and version. Include the exact companion file digest alongside the goals and design digests. Keep fixture digests, private bindings, calibration results and approved limits in the controller's frozen manifest. Hash canonical, sorted records with explicit schema versions. Pass only the public scenario and current obligation IDs to the planner, worker and reviewer.

**Coverage rules.** A must with only a file diff or an always-green command remains uncovered. Reject missing or synthetic IDs, duplicate or orphan mappings, stale source hashes, unmapped blocking gates and skipped required platforms. Require a passing sensitivity pair for each objective obligation. A subjective obligation needs a named decision maker, an example or reference and a matching v2 human gate. Missing media support stays unassessed. An objective failure cannot be converted to a taste judgment. At least one qualifying deterministic stop check is still required.

Lint can establish structural coverage. It cannot infer every implied behavior from prose. Present the complete source alongside mapped clauses, with an explicit owner decision for omissions and non-goals. The Stage 1 `greet` fixture should be refused before work when only a path check is mapped. A calibrated public import and result assertion should unblock it.

## Execution design

### One controller, separate locations

Propose an opt-in `execution.profile: trusted_local` for goals only. Require a dedicated named task set for the first pilot. Existing task rows key on `(task_set, id)` and the goal set has one baseline. Refuse to bind a nonempty legacy set or reopen a bound set through ordinary execution. This keeps prior approvals and completed tasks from silently acquiring new meaning. A new pilot gets a new set. No automatic conversion of existing projects.

| Location | Allowed use | Must stay out |
|---|---|---|
| Operator checkout and controller state | Original config, requirements, lock, SQLite, session audit logs, control queue, operator commands and immutable evidence | Product commits, restores, check outputs and worker edits |
| Private linked worktree outside the checkout | Worker, nudge, repair and repository review cwd. Ref checkpoints and reviewed task commits on `symphony/pilot/<id>` | Authoritative DB, signed approvals, private tests, inherited owner dependencies |
| Fresh check directory outside both checkouts | Exact candidate files, declared inputs, isolated temp/home, output staging and logs | Shared writable caches, owner Git metadata, credentials, prior outputs |
| Controller-owned storage outside the worker | Frozen evaluator and reference copies, private holdouts, calibration results, admitted content-addressed artifacts | Writable paths passed directly to product processes |

Use separate typed controller and workspace paths. Keep `openStore`, lock, stop sentinels, logs, config and CLI lookup anchored to the operator. Route all candidate Git operations, repository maps, checkpoints, branch comparisons and product inspections to the private worktree. Keep the original approved requirements as controller inputs. Supply a read-only-by-policy public copy to workers and check its hash before and after writes. For long prompts, stage only the session's public prompt where the provider can read it. Never direct a worker to browse the controller's runs directory.

**Durable layout.** Resolve proposed `paths.workspacesDir` once in the controller, defaulting to `~/.symphony/workspaces` using the user's home. Persist the canonical absolute path. Under `<repo-hash>/<workspace-id>/` use sibling directories `worktree/`, `checks/<attempt-id>/`, `frozen/` and `evidence/`. Derive the repository key from the canonical common Git directory and verify the stored identity on resume. Keep controller state, worktrees, frozen inputs and admitted outputs out of OS temp directories. Reject overlaps with checkouts, unsafe aliases and temporary durable roots in `doctor` and at launch. A changed root or missing directory on resume requires reconciliation. Never create a replacement over existing history.

Start from a pinned commit. For the pilot require a committed product baseline and reject dirty product inputs at creation with a path list. Allow protected planning edits by freezing them separately, without staging them. Reject unsupported links, path escapes, overlapping roots, submodules and unmaterializable dependencies in preflight. Verify canonical paths and Windows junctions, including custom overrides. Do not copy ignored secrets, local configuration or `node_modules`. Use the private branch only for reviewed commits. `git.checkpointMode: ref` is required. Never automatically update the owner branch.

**Protect the companion.** For this profile add `GOALS.contract.json` beside the resolved goals file to `resolveProtectedPaths` in `src/goals/design.ts`. Include it in pre-task snapshots, recovery unions, exclusions and drift checks, including custom goals locations. Freeze the owner's exact working bytes separately from their index. Project only public copies into the worker and compare both the projection and the operator inputs against their frozen digests. A worker edit blocks promotion and preserves diagnostics. Any owner edit, deletion or replacement invalidates ratification, review reuse and approvals, even when the product tree is unchanged. Include the companion byte digest and frozen manifest revision in each lookup and final guarded recheck. Keep historical records.

For every checkpoint and final candidate, preserve the private HEAD blobs for protected paths via `preserveHeadFor`. Before `commitExactTree`, verify those entries still match the pinned product baseline, including absence for an untracked companion. Pass the protected paths to `commitTreeRevision` and the index preservation option `preserveIndexFor` to `commitExactTree`. Refuse unexpected protected changes in branch history. Projected dirty documents never enter product commits or modify the owner's index.

### Clean checks and durable evidence

**Stop invariant.** Derive the required set from the ratified contract, independently of the planner's scorecard. For each required scenario and platform, require the latest matching candidate attempt for every designated check, including holdouts. Missing, interrupted, failed, inconclusive or stale results block approval even if every v2 gate passes. Calibration results never count as candidate results. Preserve existing v2 requirements in addition to these checks. Record unresolved public IDs and route product failures to gap analysis, infrastructure failures to bounded recovery and scope changes to the owner.

- Bind the **assessment tree** from `worktreeRevision` with exclusions, the **full candidate tree** from `commitTreeRevision`, the goal-set base and protected input hashes. Keep the two trees distinct. Materialize checks from the exact assessed blobs, including staged, unstaged and eligible untracked content. Preserve modes and account for checkout transformations. Verify the resulting file manifest against the expected bytes. Pin reachable objects with an owned ref before scheduling.
- Run startup verification, every baseline/profile step, retries, full replays after repairs, v2 gates, calibration and final checks through one service. No fallback to the live checkout. A fresh snapshot per sample prevents order effects. Pass capture output into a separate compare invocation by verified digest. For a multi-step scenario such as reopen, share only that scenario's declared state between its steps.
- Use a fixed toolchain and explicit setup recipe. The first fixture needs only Node. Skip dependency installation unless a separately approved recipe is available. Distinguish product assertions (`failed`) from setup, tool, timeout, missing output or input drift (`inconclusive`). Only a product failure can spend the normal repair allowance. Invalidate all previous passes after any product write.
- Check product and evaluator manifests again after execution. Admit only declared regular files from the attempt directory, with bounded bytes, safe paths and verified hashes. Reject symlinks, junctions, missing outputs and changes during copy. Stream the output into an exclusively created staging file beside its final digest path in controller storage, including when a check runs on another drive. Verify the staged size and digest, flush and close, then atomically rename within that same directory before linking results in SQLite. Verify any existing digest target before reuse. On `EXDEV` or publication failure, leave the attempt incomplete and preserve diagnostics. Never copy directly into a visible final path. An interruption can leave an unreferenced blob, never a usable receipt for missing content.
- Evidence identity includes workspace, task set, scenario, criterion, both trees, contract and requirements hashes, evaluator and fixture versions, toolchain, environment policy, invocation and artifact digests. Keep raw logs private and cap output. Use digest references for new evidence since current `completeApprovalEvidence` joins relative paths to `paths.root`. Preserve legacy readers. A missing or modified blob invalidates dependent evidence at issuance and consumption.
- On changed requirements, retire the old authorization, show the changed clauses and retain unaffected calibration only when all its dependencies match. A new ratification covers the delta and binds the complete new manifest. Unknown dependencies invalidate the whole scope. Never carry release approval across candidates. Keep Stage 1 holistic coverage, every-task code review, art independence and stop checks. The Stage 4 provisional audit protocol remains separate.

### Processes and budget

A replacement environment must reach the final spawn. Today `src/session.ts`, `src/verify.ts` and `src/hooks.ts` merge `process.env`. Use provider-specific allowlists for model sessions and a separate minimal environment for product checks. Resolve tool paths explicitly. Include required Windows system variables and private temp/home locations. Exclude Git redirection, agent sockets, user startup files, provider tokens, package credentials and ambient runtime injection options from check environments. Disable arbitrary lifecycle hooks in the pilot. Test with dummy canaries. Never log secret values.

A provider CLI may pass credentials to commands it launches. Prefer a provider credential broker or scoped local session outside the product environment. If a provider cannot keep secrets out of model-launched product commands, restrict it to a supported route or refuse that configuration. Environment filtering alone cannot enforce host access restrictions. Use fake sessions for the first trial.

#### Spend policy per resolved provider

At `doctor`, ratification and dispatch, resolve the actual route including CLI and environment overrides. Show the USD policy for each role, the least restrictive guarantee across the run, and the effective limits. Bind them to ratification. Reject an unapproved downgrade. Budget support, USD reporting and read-only enforcement are independent capabilities. Keep all existing read-only checks.

| Route | Admission and accounting | Owner disclosure |
|---|---|---|
| Metered with `supportsBudget: true` | Compute remaining USD as the ceiling less settled spend and outstanding reservations. Reserve a positive amount at most that remainder and pass `budgetUsd` no greater than the reservation or any smaller operator cap. Require actual provider enforcement. | Provider-enforced per-call maximum. Claude exposes this flag. Fake simulates it only in tests. |
| Metered with cost reporting and `supportsBudget: false` | Gate each launch on `settledUsd + reservedUsd < limits.maxCostUsdPerRun`. Reserve the remaining USD for that call until settlement so a second uncapped call cannot race it. Queue competing spend or skip an optional monitor while preserving the hard timeout. Record the full actual cost, including any excess. | A launch threshold only. The final in-flight call can overshoot the dollar ceiling. Show the risk before ratification. |
| Unmetered or no reliable USD reporting | Require explicit owner acknowledgement bound to the route. Enforce the same finite session and time limits. Record unknown cost separately from zero. | No dollar guarantee. Codex can return token usage without a USD cost. |

Require a positive `limits.maxCostUsdPerRun` for metered routes. Proposed `limits.strictPerCallBudget: true` permits only enforceably capped routes. Otherwise use the table above. OpenCode and Antigravity can report cost without a per-call cap. If an expected report is missing or invalid, retain the reservation and block further metered dispatch pending reconciliation. Never silently reclassify a missing report as free usage. A crash cannot release unresolved spend. Settle each reservation once.

#### Active execution time and calendar expiry

Require finite positive `limits.maxSessionsPerRun`, proposed `limits.maxMinutesPerRun`, `flex.maxWaitMin` and an effective timeout for each session and check. Freeze task, retry and repair allowances. In the controller transaction reserve session slots and applicable spend before every launch, including corrections, retries, watch and timeout checks. Keep `assertRunCeilings` as a second guard. New daemon run IDs inherit the workspace's remaining allowances.

Start a timed interval on first authorized execution. Accumulate `activeElapsedMs` once per workspace while running, including verification, retries, backoff and flex waits. Overlapping children count once for time and separately for sessions. Use a monotonic clock within a process and persist elapsed time plus a UTC heartbeat and active interval marker. On recovery charge an unclosed interval conservatively through confirmed shutdown, without double counting persisted time. A clock rollback or ambiguous process state blocks automatic continuation. Only a confirmed clean pause can suspend accounting.

Drain children and timers before atomically saving elapsed time and entering `waiting_for_decision` or `pending_human`. No active time accrues while parked. A 120-minute allowance with 40 minutes consumed still has 80 minutes after an overnight wait. Optional `limits.workspaceTtlHours` sets a separate calendar expiry from workspace creation, for example 72 hours. It continues through pauses. Expiry suspends new execution pending explicit renewal, preserves data and does not refill any allowance. Leave it unset by default.

Clamp work to remaining active time and any configured calendar expiry. At either limit, stop dispatch, signal cancellation, confirm process-tree exit and preserve recoverable state. A failed exit confirmation blocks reuse or cleanup. `runVerify` currently resolves on abort before a confirmed close. Handle that race explicitly. Session or spending exhaustion prevents new provider calls. It does not prevent an owner from recording a decision.

**Resume without unnecessary spend.** Before calling the planner, resolve the pending candidate and recheck its bindings, freshness, open findings and required decisions. Recording approval and finalizing an unchanged, fully evidenced candidate require no budget extension or provider call. Do not infer a completed audit from `pending_human`. Today `src/goals/stop.ts` can pause before the required Advisor audit. If that audit or another check remains due, resume at that step with the remaining allowance. Request more authority only if required work cannot fit. Never bypass verification, reuse stale evidence or skip a required audit. Stage 4 still owns the broader provisional audit protocol.

## Lifecycle and crash recovery

Use additive migrations after v7. Keep one controller SQLite database. Add a workspace record keyed by opaque ID with a unique task set, canonical common Git directory, owner location, branch, worktree path, pinned base, current commit, expected trees, contract revision, status, active time, interval marker, heartbeat and optional calendar expiry. Link every daemon run to its workspace. Keep separate immutable contract revisions, ratifications, check attempts, artifact references and budget reservations. Link to existing gates, approvals and review passes rather than copying the task graph or scorecard. Legacy rows have no workspace authority.

| Transition | Persist first | Recovery rule |
|---|---|---|
| Prepare | Under the controller lock, record creation intent, generated paths and expected base. | On interruption verify Git registration, location, identity and branch tip. Finish a missing step once. Quarantine a mismatched or ambiguous directory. |
| Calibrate and authorize | Store input manifest, control results, coverage and pending digest. | Before ratification allow only deterministic inspection and authorized local calibration. A stale digest cannot authorize a launch. |
| Execute or pause | Record run ownership, reservations, attempt IDs, private branch and checkpoint refs. | Resolve each dead run from its own recorded workspace before index or task recovery. Distinguish the live daemon from its subprocesses. Never restore an orphan into the checkout that happened to restart it. |
| Check | Record the expected snapshot and output location before spawning. | An interrupted attempt cannot pass. Confirm termination, retain diagnostics, discard incomplete outputs and retry only within budget on fresh inputs. |
| Finalize a task | Reuse Stage 1's `finalizing` intent, expected branch and exact tree on the private branch. | Crash before ref movement resumes review. Matching ref movement reconciles exactly one completion and review enqueue. Unexpected commit, parent obligation or changed input prevents promotion. |
| Approve and finish | Resolve the selected workspace from the controller. Show commit, candidate digest, scope, artifact previews and outstanding human gates. | Require the target digest on approval. Recheck the candidate and evidence under the controller guard, consume once, and bind final status to the private commit. Owner edits elsewhere never substitute a candidate. |
| Retire | Retain the private result ref, evidence and audit history. | Remove only a positively owned, clean inactive worktree after explicit retirement. Keep dirty, moved, ambiguous or live workspaces for inspection. Never force-remove or broadly prune refs. |

Reject a second controller launch from the managed worktree. Guard `reset --revert`, `--baseline`, `--replan` and profile changes so a pilot cannot silently revert owner commits, reset a budget or reuse a stale decision. Validate workspace ownership **before** the current daemon's stale-index handling. Maintain the existing single-checkout lock. A failed or absent workspace lookup is a stop condition, never an invitation to use the operator root.

### Proposed operator flow

Use the existing `brief`, `lint`, `doctor`, `run`, `status` and `approve` commands. Slice 5 delivers four deterministic pieces, all testable with local fixtures and zero model sessions.

1. An opt-in `src/prompts/brief-goals.md` template for the owner or an external drafting tool.
2. A versioned `GOALS.contract.json` schema, parser and coverage linter.
3. A reviewed local check-adapter registry and `symphony contract check` for known-good and negative controls under a separate finite calibration timeout.
4. `symphony contract ratify --digest <digest>` to record the owner's acceptance of the exact checked manifest.

Scope both new commands to the selected task set. No automated `contract draft` runner or model orchestration is included. The template can be used manually. Lint and doctor must not create a worktree, execute checks, reserve funds or ratify. For the new profile, `run --dry-run` reports readiness and prospective work without launching sessions. Existing goals dry-run can invoke a planner and remains unchanged outside the profile.

Status should answer four questions without opening logs. Which private commit is under review? Which outcomes remain unproved and why? What time and authorization remain? What is the next automatic action or the single decision needed from me? Include the exact resume command with current set, goals and config flags. Keep product approval separate from contract ratification and external release authority.

## Implementation order and regression gates

Each slice starts with a failing test and ends with a positive control. New filenames below are proposals. Keep the profile unavailable for ordinary execution until all gates pass.

| Slice | Main files | Proof required before moving on |
|---|---|---|
| 1 · Profile and identity | `src/config.ts`, `src/cli.ts`, `src/doctor.ts`, `src/paths.ts`, `src/store/{schema,index}.ts`, example config | `test/{config,doctor,store,cli}.test.ts` migrate populated v7 rows. Reject missing limits, non-ref mode, disabled required checks, ambiguous roots, unsupported routes and reused sets. Check `doctor` disclosures for capped, reporting-only, strict and unmetered routes after overrides. Assert legacy behavior and no pilot side effects on inspection. |
| 2 · Workspace routing | New `src/pilot/workspace.ts`, `src/daemon/{index,lock}.ts`, `src/git.ts`, `src/goals/design.ts`, `src/ralph/executor.ts`, `src/goals/loop.ts` | New `test/pilot-workspace.test.ts` reproduces the two-root probe, interrupts creation and finalization, edits the owner's staged and unstaged files mid-run, restarts under another set and confirms no owner file, index or branch changes from Symphony. Exercise custom roots on a different drive, junction rejection, cleared temporary storage and dirty or untracked protected projections. Compare private commit blobs to the pinned baseline. |
| 3 · Child policy and reservations | New `src/pilot/{environment,budget}.ts`, `src/{agent-session,session,spawn,verify,hooks,process-tree}.ts`, provider adapters, daemon and executor | New `test/pilot-budget.test.ts` plus session, flex and daemon tests. Reserve the last slot concurrently, interrupt before settlement, restart, expire during flex and a long-running check, prove no new launch or surviving child. Test Windows environment key casing, long prompt delivery, cost overruns, strict rejection, acknowledgement and missing reports. Use a fake clock for the overnight pause, overlapping children, crash accounting and independent TTL. |
| 4 · Snapshots and evidence | New `src/pilot/{snapshot,evidence}.ts`, `src/verify.ts`, `src/acceptance.ts`, `src/goals/{verify,loop,stop}.ts`, `src/ralph/executor.ts` | New `test/pilot-evidence.test.ts` runs the ignored-marker and canary probes. Cover every dispatch site, visual capture/compare, metric samples, mutated assertions, output escape, missing blob, interrupted copy, toolchain drift and full replay after repair. Test cross-volume inputs, injected `EXDEV` and a crash between blob publication and DB commit. No partial receipt may survive. |
| 5 · Coverage and authorization | New `src/goals/contract.ts`, `src/prompts/brief-goals.md`, `src/{lint,commands,cli}.ts`, `src/goals/{parser,gap,design}.ts` | New `test/goal-contract.test.ts` covers the weak greet contract, negative control failing for the wrong reason, owner edits, stale ratification, holdout leakage and changed reference bytes. Exercise both contract commands with zero provider launches. Existing v2 examples still parse. |
| 6 · Stop, approval and restart | `src/goals/{loop,review,stop}.ts`, `src/commands.ts`, `src/store/index.ts`, `README.md` | New `test/pilot-e2e.test.ts` runs the built CLI in foreground and detached mode. Confirm a wrong CSV importer fails despite a clean reviewer, corrected behavior passes, pending human decisions survive restart, and approval cannot target owner HEAD or a different workspace. Verify no-dispatch completion with spent allowances, a still-required audit using remaining time, and invalidation on a companion-only edit. |

**Exit evidence.** Run Node 24 build, typecheck and full concurrent tests. Include Windows and POSIX process and path coverage before claiming both platforms. Attach a before/after record with candidate and owner commits, covered and uncovered IDs, mutant failures, check and session counts, active human decisions, active minutes, calendar expiry and spend, crash recovery actions, residual files and exact refusal reasons. Use local fixtures only. Inject cross-volume faults everywhere and report actual two-drive testing separately when available. The pilot passes when the correct result survives restart, every planted false success fails for the intended reason, and the owner checkout is preserved. A flaky or inconclusive case stays open.

## Advisor decisions and sign-off

1. **Agreed.** Use a dedicated fresh named task set and committed product baseline. Freeze protected owner edits separately.
2. **Agreed.** Return the private branch and evidence package. Integration and publication require separate authority.
3. **Revised for confirmation.** Use provider-enforced caps where available, a disclosed cumulative launch threshold for reporting-only routes, and explicit acknowledgement for unmetered use. Count active execution time and allow a separate optional calendar expiry.

**Requested verdict** — `AGREE & COMMIT` for revision 2 and authorization to start Slice 1, or `REVISE` with a counterexample. The live benchmark projects, budgets and evaluation criteria remain separate decisions.
