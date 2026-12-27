# Symphony v2.1 Proposal: Goal-Driven Execution Mode (Live Gap Analysis + Review/Art Passes)

## 1. Executive Summary

Symphony v2 established a lean, daemon-first **Ralph-loop + Advisor** harness backed by SQLite memory, strict fail-closed read-only auxiliary sessions, and revision-bound commits. However, v2 still assumes a **static, pre-authored task list** (`docs/ROADMAP.md` + `docs/tasks/NN-*.md`). On non-trivial projects, pre-defining every task upfront creates a brittle planning waterfall:

- Early tasks routinely uncover architectural realities, API constraints, or UX defects that invalidate downstream task specs written hours or days earlier.
- Humans spend significant upfront time decomposing specs into dozens of numbered tasks and still have to audit whether the resulting codebase actually satisfies the original design intent after a long run.
- Cross-cutting quality concerns—holistic architecture hygiene and visual/UX craft—fall into the cracks between isolated per-task diffs.

This proposal adds a first-class **Goal-Driven Execution Mode (`execution.mode: goals`)** alongside full, zero-regression support for the existing **Pre-Defined Roadmap Mode (`execution.mode: roadmap`)**:

1. **Specs + Goals instead of upfront task lists**: Operators provide only the intended design (`docs/design/**`, including ADRs) and a human-authored **`docs/GOALS.md`** defining desired outcomes, priorities (`must` / `should` / `nice`), non-goals, and "good enough" stop criteria. Human-authored planning docs are **protected from agent edits, harness commits, and rollback restores**.
2. **Live Gap Analysis prestep at start and between every task boundary**: Before Cycle 1, after every completed task, and after the final permitted task, a strictly read-only **Gap Analyzer** inspects the live codebase, git history, `docs/GOALS.md`, design docs, SQLite memory, and durable review passes to produce a complete 1:1 Goal Scorecard, select one bounded next task (`D01`, `D02`, …), or propose stopping (`GOALS_MET`).
3. **Full reuse of the v2 Ralph + Advisor execution engine**: Lifecycle controls, budgets, hooks, Slack alerts, failure isolation, and `runTask` are extracted into a shared `src/ralph/executor.ts` module used by both `roadmap` and `goals` loops, with strict **`mode_scope`** isolation in SQLite so dynamic tasks (`D01..`) never affect roadmap scheduling, pivots, or exit status.
4. **Durable Holistic Code Review Pass & Art Pass between task boundaries**: Dedicated, strictly read-only post-task quality passes (`code_review` and `art_pass`, leveraging `models.advisor` and `models.art`) are durably recorded in a **`review_passes`** table (proving coverage even on zero-finding runs, tracking exact tree and input hashes, and resuming pending passes after crashes before planning another task).
5. **Multi-Gate "Good Enough" Stop Protocol & Human-Only Verification Authority**: Stopping with `GOALS_MET` enforces a strict 1:1 active-goal scorecard (every `must` goal explicitly `met` with evidence), additive human-authored deterministic verification & `version: 2` JSON acceptance gates (never executing arbitrary LLM-generated shell commands in the daemon), durable clean Code Review / Art Pass coverage, independent **Two-Key Advisor Stop Audit** (`goal_stop_audit`), and independent anti-thrash/convergence ceilings beyond `HEAD` changes.

### High-Level Architecture (Dual-Mode Composition)

```mermaid
flowchart TD
    CLI["CLI: run [--mode roadmap|goals] / attach / goals / status / steer / stop"]
    TUI["Ink TUI Client (attach-only; Goal Scorecard strip + g drawer in goals mode)"]
    CLI --> Daemon["Headless Symphony Daemon\n(atomic lock, crash recovery, Watch, control_queue)"]
    CLI -->|"if TTY"| TUI
    Daemon <--> DB[("SQLite .symphony/symphony.db\n(runs, tasks[mode_scope], goals, gap_assessments,\nreview_passes, review_findings, memory + FTS5)")]
    TUI <--> DB

    Daemon --> Mode{"execution.mode"}
    Mode -->|"roadmap (default)"| RoadmapLoop["Roadmap Loop (mode_scope='roadmap')\ndocs/ROADMAP.md + docs/tasks/*.md -> T01, T02..."]
    Mode -->|"goals"| GoalLoop

    subgraph GoalLoop["Goal-Driven Outer Loop (mode_scope='goals', docs/GOALS.md + docs/design/**)"]
        Resume["Step 0: Resume unfinished Dxx (unless --replan)\n-> Resume any pending review_passes\n-> Optional Cycle 1 baseline verify"]
        Gap["Live Gap Analysis (read-only)\nExact 1:1 active-goal scorecard + gaps + decision"]
        Decide{"Decision"}
        Synth["Materialize D01, D02... (spec_markdown, goal_ids,\nallowlisted verifyProfiles only)"]
        Review["Durable Post-Task Quality Passes (read-only)\n1. Code Review (every_task default)\n2. Art Pass (on_ui_touch default, models.art)\nPersisted in review_passes + review_findings"]
        StopGate["Multi-Gate Stop Protocol\n1. 1:1 scorecard (all must == met) + no doc drift\n2. Additive human-authored verify + GOALS.md JSON gates\n3. Durable Code Review / Art Pass on exact tree+inputs\n4. Two-Key Advisor Stop Audit (fail-closed config)"]
        Done(["Run DONE (exit 0)\ngoals_approved_tree_sha"])
        Blocked(["Blocked / Human Needed (exit 2)"])

        Resume --> Gap --> Decide
        Decide -->|"NEXT_TASK (within task cap)"| Synth
        Decide -->|"NEXT_TASK (task cap reached)"| Blocked
        Decide -->|"BLOCKED"| Blocked
        Decide -->|"GOALS_MET"| StopGate
        StopGate -->|"APPROVED"| Done
        StopGate -->|"NEEDS_WORK / blockers\n(within stop-attempt caps)"| Gap
        StopGate -->|"BLOCKED / stop cap exceeded"| Blocked
    end

    RoadmapLoop --> SharedExec
    Synth --> SharedExec["Shared Execution Layer (src/ralph/executor.ts)\nLifecycle controls, budgets, hooks, protected-doc guard,\nisolateFailedWork, runTask (Advisor + Ralph + Verify + Commit)"]
    SharedExec -->|"goals mode"| Review --> Gap
    SharedExec -->|"roadmap mode"| RoadmapLoop
```

---

## 2. Resolved Design Decisions & Dual-Mode Isolation

### Confirmed Design Decisions

| Decision | Confirmed Policy |
|---|---|
| **Pre-review in `goals` mode** | `goals.preReviewMode: auto` (default): resolves to `advisor_only` when `goals.plannerRole === advisor.authorRole`, otherwise `full`. Explicit `advisor_only \| full \| off` overrides supported. |
| **Quality review structure & cadence** | Separate `codeReview` and `artPass` passes (independent of task-local `advisor_post`). `codeReview.cadence` defaults to `every_task`; `artPass.cadence` defaults to `on_ui_touch` (configurable to `every_task`). |
| **Cycle exhaustion (`goals.onMaxCycles`)** | `block` (exit `2`) by default, always preceded by a final Gap Assessment after the last permitted task so a run that succeeds on its last task exits `0`. |
| **Art provider read-only enforcement** | Fail closed (exit `4`) at preflight and `symphony doctor` whenever `artPass` is active and `goals.artPass.role` maps to a provider with `readOnlyEnforcement === 'none'`. |
| **Goal status persistence** | SQLite only (`goals`, `gap_assessments`, `review_passes`, `review_findings`). `docs/GOALS.md` and `docs/design/**` are strictly human-authored and never modified by the harness. |

### Mode Selection & Precedence
Execution mode resolves with strict precedence:
1. **CLI flag**: `symphony run --mode roadmap | goals` (or `--goals <path>`, which implies `--mode goals`).
2. **Task-set override**: `taskSets[].mode` in `symphony.config.yaml`.
3. **Global config**: `execution.mode: roadmap | goals | auto` (default: **`roadmap`**).

**Fail-Closed `auto` Mode**:
- Only `paths.roadmap` exists → `roadmap`.
- Only `paths.goals` exists → `goals`.
- **Both exist** → **fail closed (exit `4`)** asking the operator to choose `execution.mode: roadmap | goals` or pass `--mode`.
- **Neither exists** → fail closed (exit `4`) pointing to `symphony init` / `symphony init --mode goals`.

### Strict Mode Isolation (`mode_scope`) & Shared Execution Extraction
Existing roadmap scheduling (`src/ralph/index.ts`), exit-status aggregation (`listTasks(taskSet)`), and pivot validation (`src/ralph/pivot.ts`) currently query every task row in a `task_set`. If a repository switches between `roadmap` and `goals` on the same `task_set`, unpartitioned queries would allow a blocked/superseded dynamic task `D03` to poison roadmap exit codes, topological ordering, or pivot validation.

To eliminate cross-mode interference completely:

1. **Shared Execution Layer (`src/ralph/executor.ts`)**: Extract the common runtime plumbing alongside `runTask` so neither loop duplicates or diverges on lifecycle semantics:
   - `runTask(ctx, task, opts)` — single-task Ralph + Advisor + Verify + Tree-Bound Commit engine, accepting `origin`, `specMarkdown`, `protectedPaths`, `preReviewMode`, and an explicit additive `VerifyPlan`.
   - `checkLoopControlsAndBudgets(ctx, state)` — unified handling for `forceStopRequested`, `pauseRequested`, `stopRequested`, `pauseAtTask`, `maxCostUsdPerRun` (including 80% `budgetClose` Slack alert and `budgetExceeded` halt), and `maxTasksPerRun`.
   - `finalizeTaskOutcome(ctx, task, outcome, state)` — unified `isolateFailedWork` (respecting `protectedPaths`), `afterTask` / `onBlocked` / `onHalt` hooks, `taskStart` / `taskDone` / `taskBlocked` / `taskFailed` Slack notifications, and `consecutiveFailures >= halt.maxConsecutiveFailures`.
   - `makeAuxiliaryRunner(ctx)` — unified retry backoff and fatal-category halt handling for all read-only auxiliary sessions.
2. **Mandatory `mode_scope` Partitioning on `tasks`**:
   - Every row in `tasks` carries `mode_scope TEXT NOT NULL DEFAULT 'roadmap'` (`'roadmap' | 'goals'`), alongside `origin TEXT NOT NULL DEFAULT 'roadmap'` (`'roadmap' | 'goal_gap' | 'code_review' | 'art_pass' | 'remediation'`).
   - All roadmap tasks (`T01`, …) and their Ralph subtasks (`T01.1`, …) have `mode_scope = 'roadmap'`. All goal-mode synthesized tasks (`D01`, …) and their Ralph subtasks (`D01.1`, …) have `mode_scope = 'goals'`.
   - **`store.listTasks(taskSet, { modeScope })`**, **`store.allDependencies(taskSet, { modeScope })`**:
     - `runRoadmapLoop` (task sync, `currentTopoOrder`, dependency checks, `--dry-run`, and final exit-code check) queries **exclusively** `modeScope: 'roadmap'`. Dynamic tasks can **never** affect roadmap scheduling, dependencies, or exit status.
     - `runGoalLoop` (resumption, `--replan`, `nextDynamicTaskId`, history, exit status) queries **exclusively** `modeScope: 'goals'`.
     - `validatePivotProposal` / `applyPivotProposal` require `modeScope`: roadmap pivots operate strictly within `mode_scope = 'roadmap'`; goal-mode Ralph pivots set `allowCrossTaskPivot: false` so Ralph may only create/reorder subtasks under the active `D{nn}` (cross-task planning belongs exclusively to Live Gap Analysis).
     - `store.setTaskDependencies` enforces that `task_id` and every `depends_on` share the same `mode_scope` (rejecting cross-mode edges).
     - `reconcileOrphans` reads `run.mode` on the crashed run and reconciles only tasks with `mode_scope = run.mode`.

---

## 3. Goals Input Contract, Versioned Acceptance & Protected Docs

### `docs/GOALS.md` Format (Version 2 JSON Acceptance Contract)
`docs/GOALS.md` is human-authored, git-tracked markdown. Any embedded `symphony-acceptance` blocks MUST use the exact **`version: 2` JSON contract** already enforced by [src/acceptance.ts](file:///c:/Users/dan/repos/binbuf/symphony/src/acceptance.ts#L165) (never YAML):

````markdown
---
# Optional front matter (all fields optional; human-authored)
verify: npm run typecheck && npm test
designDocs:
  - docs/design/
  - docs/spec.md
maxCycles: 20
---
# Project Goals

## Intent
Build a local-first personal finance dashboard that imports bank CSVs, categorizes transactions
automatically, and renders monthly cash-flow charts with a clean, responsive UI.

## Goals

### G01 [must] — CSV import and deduplicated SQLite persistence
- **Design**: `docs/design/data-model.md`, `docs/design/import-pipeline.md`
- **Good enough when**: Imports Chase and Amex CSVs idempotently; re-importing the same file
  produces zero duplicate rows; malformed rows produce actionable error reports.

```symphony-acceptance
{
  "version": 2,
  "criteria": [
    {
      "id": "csv-tests",
      "text": "CSV import and deduplication integration tests pass",
      "gates": [
        { "kind": "verify", "command": "npm test -- test/import.test.ts" },
        { "kind": "diff", "paths": ["src/import/"] }
      ]
    }
  ]
}
```

### G02 [must] [art] — Monthly cash-flow dashboard UI
- **Design**: `docs/design/ui.md`
- **Good enough when**: Clean responsive layout on desktop and mobile widths, clear typography,
  accessible contrast, interactive month selector, and zero console/layout errors.

### G03 [should] — Category rule editor with bulk re-categorization
- **Design**: `docs/design/rules.md`
- **Good enough when**: Users can add/edit/delete regex rules and preview affected transactions.

### G04 [nice] — Keyboard shortcuts for transaction triage
- **Good enough when**: `j/k` navigation and `c` quick-categorize work smoothly.

## Non-Goals (Do Not Build)
- Bank API / Plaid live sync (CSV import only).
- Multi-user authentication or cloud sync.

## Stop Criteria ("Good Enough")
Stop when all `[must]` goals meet their criteria, the test suite and build pass cleanly, and no
critical or high-severity code review or art pass issues remain.

```symphony-acceptance
{
  "version": 2,
  "criteria": [
    {
      "id": "release-build",
      "text": "Production bundle builds cleanly",
      "gates": [
        { "kind": "verify", "command": "npm run build" }
      ]
    }
  ]
}
```
````

### Per-Goal Parsing, Global Gates, `diff` Baseline & Optional Goal Rules
1. **Structural Section Parsing (`src/goals/parser.ts`)**:
   - `GOALS.md` is split by H2 sections (`## Intent`, `## Goals`, `## Non-Goals`, `## Stop Criteria`), and `## Goals` is split into individual goal blocks (`### G01 [must] [art] — Title` or top-level `- G01 [must] — Title`).
   - At least one active goal is required; an empty `GOALS.md` fails closed (exit `4`).
   - Duplicate goal IDs fail closed (exit `4`).
   - Simple untagged bullets under `## Goals` without `GNN` IDs receive deterministic sequential IDs (`G01`, `G02`, …) with a `lint` warning recommending explicit IDs. **Untagged goals always default to priority `must`** so they can never be silently skipped as optional.
2. **Per-Goal & Global `symphony-acceptance` Identification**:
   - Each goal block `GNN`'s markdown body is passed independently to `parseAcceptanceSpec(goalBody)` (`src/acceptance.ts`), allowing at most **one** `version: 2` JSON `symphony-acceptance` block per goal. Any parse error (including YAML syntax or `version !== 2`) fails closed at startup and in `symphony lint` (exit `4` / `2`).
   - All content **outside** individual goal blocks (specifically `## Stop Criteria` and non-goal sections) is scanned for global `symphony-acceptance` blocks: at most **one** global `version: 2` JSON block is allowed (more than one fails closed). It is stored as the global contract under scope ID **`__goals_global__`** in `gate_results` and `approvals` (approvable via `symphony approve --global <criterion>` or `symphony approve __goals_global__ <criterion>`).
   - Per-goal gates persist in `gate_results` / `approvals` under `task_id = 'G01'`, etc. (approvable via `symphony approve G01 <criterion>`).
   - **Requirement-Bound Human Approvals**: Because `protectedPaths` (`GOALS.md`, `docs/design/**`) are excluded from non-protected tree hashes, binding an approval solely to `nonProtectedTreeSha` would allow old approvals to survive changed requirements. Therefore, in `goals` mode every approval in `approvals` binds to **all four** values: `(revision_tree = nonProtectedTreeSha, evidence_hash, goals_sha256, design_manifest_sha256)` (with `goals_sha256` and `design_manifest_sha256` also folded into `criterionEvidenceHash` and stored as dedicated columns on `approvals` and `gate_results`). Any edit to code, deterministic evidence, `GOALS.md`, or `docs/design/**` immediately invalidates prior approvals and forces re-approval.
3. **Immutable `diff` Gate Baseline (`goals_base_sha`)**:
   - In `roadmap` mode, `diff` gates compare against a single task's `base_sha`. In `goals` mode, a goal may be fulfilled across multiple dynamic tasks (`D01`, `D03`, `D05`) and across daemon restarts.
   - Therefore, Migration 4 adds a **`goal_set_state`** table storing an immutable **`base_sha`** per `task_set`, captured once when the first `goals`-mode run starts on that `task_set` (`headSha(root) ?? EMPTY_TREE_SHA`, reset only by `symphony reset --all` or explicit `--baseline <sha>`).
   - Every `diff` gate declared in `GOALS.md` (per-goal or `__goals_global__`) evaluates `changedFilesSince(root, goalSetBaseSha, exclude)` against this stable baseline, guaranteeing deterministic results across tasks and restarts.
4. **Priority-Aware Optional Goal Gate Semantics (`should` / `nice`)**:
   - **`__goals_global__` gates**: Always evaluated and blocking (respecting each criterion's `blocking` flag).
   - **`must` goal gates**: Always evaluated and blocking at stop verification.
   - **`should` / `nice` goal gates**:
     - If assessed as `unmet`, `partial`, or `deferred`: **NOT evaluated as stop blockers** (even if the optional goal declares a `verify` or `human` gate!). An explicit audit entry (`skipped: optional goal not claimed met`) is logged so optional goals can never inadvertently block completion.
     - If explicitly claimed **`met`** in the Goal Scorecard: its acceptance gates **ARE** evaluated to keep the scorecard honest. If a deterministic gate fails, the unsubstantiated `met` claim is rejected and `GOALS_MET` downgrades to `CONTINUE` (so the Gap Analyzer either fixes it or honestly reclassifies the optional goal as `partial` / `deferred`). If a `human` gate on a claimed-`met` optional goal is `pending_human`, it either parks for human approval (`symphony approve G03 <criterion>`) or lets the operator steer/defer it—never silently treating an unapproved human gate as `met`.

### Protected Human-Authored Documents & Git Isolation Contract
In v2, `commitAll` ([src/git.ts:372](file:///c:/Users/dan/repos/binbuf/symphony/src/git.ts#L372)) executes `git add -A && git commit`, `stageWorktree` ([src/git.ts:74](file:///c:/Users/dan/repos/binbuf/symphony/src/git.ts#L74)) stages all non-excluded files into the candidate tree, and `restoreCheckpoint` ([src/git.ts:179](file:///c:/Users/dan/repos/binbuf/symphony/src/git.ts#L179)) replaces the worktree with `pre_task_ref`. Without explicit git-layer guards, boundary-only hash checks cannot stop accidental commits of operator edits, accidental commits of agent edits to `GOALS.md`, or rollback erasure of operator edits during failure isolation, crash recovery, or `--replan`.

Therefore, in `goals` mode, Symphony enforces a **Protected Paths Git Contract**:

1. **Protected Path Set & Two Distinct Tree Identities (`commitTreeSha` vs. `nonProtectedTreeSha`)**:
   - `protectedPaths` is deterministically derived as `[rel(root, paths.goals), rel(root, paths.designDir), ...resolvedExtraDesignDocs]` (normalized POSIX relative paths, deduplicated).
   - Every execution and repair prompt explicitly instructs the agent not to modify `protectedPaths`.
   - **Strict separation of tree hashes** (preventing tracked planning docs from ever being deleted by `commitExactTree`!):
     - **`commitTreeSha`** (built in an isolated temp index via `stageWorktree(root, dir, ['.symphony', '.stop'], { preserveHeadFor: protectedPaths })`): stages worktree changes, removes `.symphony`/`.stop`, and restores `HEAD`'s exact tracked entries for every path in `preserveHeadFor` (`git rm -r --cached --ignore-unmatch -- <protectedPaths>` followed by injecting `git ls-tree -r HEAD -- <protectedPaths>` via `git update-index --index-info` inside the temp index—zero worktree touches). `commitTreeSha` therefore **retains all tracked `GOALS.md` and `docs/design/**` files at their exact `HEAD` blobs** while incorporating only non-protected worktree changes. Used **exclusively** for Git finalization and recovery: `commitExactTree`, `approved_tree_sha`, `finalizing_tree_sha`, `final_commit_tree_sha`, `createCheckpoint`, and `HEAD^{tree}` verification.
     - **`nonProtectedTreeSha`** (built via `worktreeRevision(root, acceptanceExcludes(paths))` where `acceptanceExcludes` excludes `protectedPaths`): omits `protectedPaths` so assessment hashes are unaffected by uncommitted operator edits in `GOALS.md`/`docs/design/**`. Used **exclusively** for assessment, approval, review coverage, and convergence: `gate_results.revision_tree`, `approvals.revision_tree`, `review_passes.reviewed_tree_sha`, `gap_assessments.tree_sha`, `runs.goals_approved_tree_sha`, and visited-tree A→B→A oscillation detection. **`nonProtectedTreeSha` is NEVER passed to `commitExactTree` or compared to `HEAD^{tree}`.**
2. **Durable Pre-Task Protected & Requirement Snapshots (`snapshotProtectedDocs`)**:
   - Before starting every task `D{nn}`, the daemon captures **both** working-tree file hashes AND staged Git index blob entries (`git ls-files --stage -- <protectedPaths>`) for every path under `protectedPaths` (`{ relPath: { worktreeSha256, indexBlobSha, indexMode, exists } }`) and **persists this snapshot durably in SQLite (`tasks.pre_protected_snapshot_json`)** alongside `tasks.planning_goals_sha256` and `tasks.planning_design_sha256`. Persisting it in SQLite guarantees crash recovery (`reconcileOrphans`) and post-restart checks retain the exact pre-task baseline.
3. **Zero Accidental Commits & Crash-Safe Atomic Index Preservation**:
   - **Never mutate or reset the real `.git/index` in place** (no `git add -A`, `git reset -q`, or `git read-tree` on the real index, because a crash between reset and restore would lose staged operator edits!).
   - Define `atomicReplaceIndexPreserving(root, baseTreeSha, preserveIndexFor, { runId })` in `src/git.ts`:
     1. **Acquire lock FIRST (eliminating concurrent `git add` TOCTOU races)**: Resolve `realIndexPath` via `git rev-parse --git-path index` (worktree-safe) and atomically create `lockPath = "${realIndexPath}.lock"` using `openSync(lockPath, 'wx')` (`O_CREAT | O_EXCL`). If `EEXIST`, **fail closed immediately** without removing or overwriting the lock. Immediately write the self-identifying sentinel `SYMPHONY_INDEX_LOCK v1 pid=${process.pid} run=${runId}\n`, `fsyncSync`, and close the fd (keeping `lockPath` on disk as the exclusive Git index mutex). Any concurrent `git add`/`git reset`/`git commit` now blocks/fails cleanly with `EEXIST` instead of racing against our read.
     2. **Capture staged entries inside the held lock**: Run `git ls-files --stage -- <protectedPaths>` (read-only against `realIndexPath`, guaranteed serialized with respect to all mutating Git commands).
     3. **Build the complete replacement index in a sibling temp file**: Create `tmpIndex = join(dirname(realIndexPath), "index.symphony-${runId}-${process.pid}.tmp")` and populate it with `GIT_INDEX_FILE = tmpIndex`:
        - `git read-tree <baseTreeSha>`
        - `git rm -r --cached --ignore-unmatch -- <protectedPaths>`
        - Re-inject captured live staged entries via `git update-index --index-info` (preserving staged modifications, additions, and deletions).
        - Run `git update-index --unmerged --refresh` (still against `GIT_INDEX_FILE = tmpIndex`) and **handle expected exit `1` explicitly**:
          - Exit `0`: all entries clean and refreshed.
          - Exit `1` with no `fatal:`/`error:` stderr (stdout contains only expected `<path>: needs update` lines—for example, intentionally unstaged working-tree edits on `protectedPaths` or preserved pre-task dirty files): **treat as expected non-fatal success** (Git still refreshed stat entries for all clean files).
          - Exit `> 1` or any `fatal:`/`error:` stderr: treat as hard failure, abort before replacing `realIndexPath`, and clean up `tmpIndex` + `lockPath` in `finally`.
     4. **Atomic swap & lock release**: `fsyncSync` `tmpIndex`, atomically replace `realIndexPath` via `renameSync(tmpIndex, realIndexPath)` while `lockPath` is still held (with brief bounded retry on Windows `EPERM`/`EBUSY` from transient readers, failing closed if still busy), then `unlinkSync(lockPath)` to release the mutex. On any error before `renameSync`, unlink `tmpIndex` and unlink `lockPath` only if acquired by this invocation.
   - **Safe Stale `index.lock` Recovery (`reconcileStaleIndexLock`, serialized under `.symphony/daemon.lock`)**:
     - During daemon startup (`reconcileOrphans`), if `<realIndexPath>.lock` exists:
       - Read its header bytes.
       - **Unattributed or foreign lock** (0-byte file, Git `DIRC` binary header, or non-Symphony content): **NEVER remove it**—fail closed (exit `4`) instructing the operator to verify no other Git process is running before removing it manually.
       - **Symphony sentinel with live PID** (`SYMPHONY_INDEX_LOCK v1 pid=<P> run=<R>` where `pidAlive(P)` is true): **NEVER remove it**—fail closed (exit `4`).
       - **Verified dead Symphony daemon lock** (`SYMPHONY_INDEX_LOCK v1 pid=<P> run=<R>` where `P` is confirmed dead via `ESRCH` AND `R` matches a crashed Symphony run in SQLite): re-verify the lock content matches `(P, R)`, safely unlink the stale `lockPath` and any leftover sibling `index.symphony-<R>-*.tmp`, and log the recovery event. Because `.git/index` was either untouched (crash before `renameSync`) or already atomically replaced with preserved staged entries (crash after `renameSync`), staged operator edits survive intact in every case!
   - **`commitExactTree(root, commitTreeSha, message, { expectedBranch, preserveIndexFor, runId })`**: runs `commit-tree` + `update-ref` against `commitTreeSha`, then updates the real index via `atomicReplaceIndexPreserving(root, commitTreeSha, preserveIndexFor, { runId })` instead of `git reset -q`.
   - **`commitAll(root, message, log, { ..., preserveHeadFor, preserveIndexFor, runId })`**: when `preserveHeadFor` is set, builds `commitTreeSha` in an isolated temp index and delegates directly to `commitExactTree(..., { preserveIndexFor, runId })`—never touching the real index with `git add -A` or `git reset -q`.
   - **Result**: Concurrent `git add` cannot race and be overwritten, intentionally unstaged protected edits never fail index refresh, stale Symphony `index.lock` files recover safely after crashes without ever touching another process's lock, and `.git/index` never exists without the operator's staged edits on `docs/GOALS.md` or `docs/design/**`.
4. **Fail-Closed Mid-Task Mutation Guard**:
   - Before every slice commit, Advisor post-review, final commit, or automatic rollback during `D{nn}`, recompute `currentProtectedSnapshot` (worktree + index) and compare against SQLite `tasks.pre_protected_snapshot_json`.
   - If **any** file under `protectedPaths` changed, was staged/unstaged, added, or deleted while `D{nn}` was running (whether due to an agent violating instructions OR an operator hot-editing `GOALS.md` mid-task):
     - **Refuse to commit** and **refuse automatic restoration**.
     - Preserve the agent's non-protected code edits in `refs/symphony/checkpoints/D{nn}/protected-drift-...` (built with `preserveHeadFor: protectedPaths`).
     - Park `D{nn}` and the run as **`blocked` (exit `2`)** with reason `protected_docs_modified` naming the exact modified file(s), directing the operator either to keep the edits and run `symphony run --replan` (explicit recovery path below) or revert accidental agent edits (`git checkout -- <path>`) and retry.
5. **Protected Rollback, Crash Recovery, Stale-Plan Invalidation & Explicit `--replan` Recovery**:
   - Extend `restoreCheckpoint(root, ref, saved, expectedBranch, { skipPaths?: string[]; allowProtectedDrift?: boolean; preProtectedSnapshot?: ProtectedSnapshot })`:
     - **Crash-safe index + worktree preservation**: Runs `git read-tree -m -u` in an isolated temp index using a target tree that overlays live worktree bytes of `skipPaths` (`protectedPaths`) onto `ref`'s tree (so zero bytes of `protectedPaths` are touched on disk), then updates the real index atomically via `atomicReplaceIndexPreserving(root, savedPreTaskIndexTree, skipPaths)` instead of running `git read-tree` on the real index! Staged protected entries are therefore preserved atomically across crashes.
     - **Automatic rollback (`allowProtectedDrift: false` — default for `isolateFailedWork` and `reconcileOrphans`)**: Compares live `currentProtectedSnapshot` against persisted `tasks.pre_protected_snapshot_json`. If protected docs drifted mid-task, **aborts automatic restoration** and fails closed (`protected_docs_modified`) so unattended automation never guesses about mid-task doc changes. If unchanged, restores non-protected code while leaving pre-existing staged/unstaged edits on `protectedPaths` intact.
     - **Explicit operator recovery (`symphony run --replan` → `allowProtectedDrift: true`)**: Because `--replan` is explicit operator intent to keep the current `GOALS.md` / `docs/design/**` (both staged and working files) and replan from them:
       1. Marks any unfinished/blocked/interrupted `mode_scope = 'goals'` task `D{nn}` (including `protected_docs_modified`) as `superseded`.
       2. If non-protected files are dirty and `D{nn}` has a valid `pre_task_ref` on the current branch (`headSha(root) === pre_task_ref_parent`): checkpoints dirty non-protected code to `refs/symphony/checkpoints/D{nn}/replan-...` (with `preserveHeadFor: protectedPaths`), logs a recovery handoff note, and invokes `restoreCheckpoint(..., { skipPaths: protectedPaths, allowProtectedDrift: true })`—cleanly restoring non-protected code while preserving 100% of both working-tree AND staged operator edits on `protectedPaths`! (If `HEAD`/branch diverged so safe non-protected restoration is impossible, fails closed with exit `4`.)
       3. Re-reads live `docs/GOALS.md` + `docs/design/**`, re-syncs `goals`, and launches fresh Live Gap Analysis.
   - **Stale Synthesized Plan Invalidation on Normal Resume (without `--replan`)**:
     - When Step 0a encounters an unfinished `mode_scope = 'goals'` task `D{nn}` and live `(goals_sha256, design_manifest_sha256)` differs from persisted `(D{nn}.planning_goals_sha256, D{nn}.planning_design_sha256)`:
       - **Never resume `D{nn}` against stale requirements.**
       - If non-protected code is clean and `D{nn}` has not yet begun review/finalization (`status === 'pending'`): automatically mark `D{nn}` `superseded` (`reason: 'requirements_changed'`), log `goals_changed`, and proceed directly to fresh Live Gap Analysis.
       - If `D{nn}` has in-progress non-protected changes (`reviewing` / `finalizing` / dirty non-protected code / `protected_docs_modified`): park as **`blocked` (exit `2`, `stale_plan_requirements_changed`)** instructing the operator to run `symphony run --replan` (to supersede `D{nn}` cleanly while keeping doc edits) or revert the doc edits before resuming.

### Design Doc Discovery, Budgeting & Mid-Run Drift Detection
- `src/goals/design.ts` scans `paths.designDir` (`docs/design/**/*.md`, including `adr/*.md`) plus any extra paths in `GOALS.md` front matter `designDocs` or `goals.designDocs`, producing a sorted manifest `{ relPath, bytes, sha256, headings[] }` and aggregate `design_manifest_sha256`.
- `GOALS.md` (capped at `goals.maxGoalsBytes`, default `32768`) + full manifest are always included. Design docs are inlined up to `goals.inlineDesignBudgetChars` (default `24000`, prioritizing docs referenced by open `must` goals); tool-enabled read-only providers (`readOnlyEnforcement === 'flags'`) read additional docs from the manifest via read-only tools, while evidence-only providers (`fake`) receive bounded excerpts.
- At every task boundary, changing `goals_sha256` or `design_manifest_sha256` non-destructively re-syncs the `goals` table (marking removed goals `superseded`), invalidates any prior `review_passes` coverage or pending `GOALS_MET` decision, logs `goals_changed`, and feeds a concise diff into the next Gap Analysis.

---

## 4. End-to-End Goal-Driven Loop, Verification Authority & Convergence

### Authoritative Cycle Sequence

```mermaid
sequenceDiagram
    participant D as Daemon (Goal Loop)
    participant DB as SQLite Store
    participant GAP as Gap Analyzer (read-only)
    participant EX as Shared Executor (Ralph + Advisor)
    participant REV as Durable Review Passes (read-only)
    participant ADV as Advisor Stop Audit (read-only)

    D->>DB: Sync GOALS.md + design manifest + immutable goal_set_state.base_sha
    opt Step 0a: Unfinished Dxx (mode_scope='goals')
        alt Dxx status == finalizing & HEAD^{tree} == finalizing_tree_sha (commitTreeSha)
            D->>DB: Sync index atomically + reconcile in 1 tx: mark Dxx done + enqueue due review_passes (reviewed_tree_sha=nonProtectedTreeSha)
        else --replan passed
            D->>DB: Supersede Dxx; restore non-protected code (allowProtectedDrift=true, skipPaths=protectedPaths)
        else requirements changed (goals_sha256 or design_manifest_sha256 != Dxx planning hashes)
            D->>DB: Supersede if clean pending, else block (stale_plan_requirements_changed)
        else normal resume
            D->>EX: Resume Dxx cleanly
        end
    end
    opt Step 0b: Outstanding pending review_passes for current tree
        D->>REV: Complete all pending code_review / art_pass rows BEFORE planning next task
        D->>DB: Atomically mark review_passes completed + persist review_findings
    end
    opt Step 0c: Cycle 1 & baselineVerifyOnStart & human verify resolvable
        D->>D: Run baseline verify (non-fatal; captured as Cycle 1 evidence)
    end

    loop While assessments continue (task executions <= maxCycles, stop attempts bounded)
        D->>GAP: Live Gap Analysis (GOALS.md, design manifest, repo map, git log, verify baseline, SQLite memory, durable review_passes + open findings, global/goal steering)
        GAP-->>D: Strict JSON: exact 1:1 goalStatuses[], gaps[], decision, nextTask?, lookahead?
        D->>D: Validate 1:1 bijection, recognized IDs, no must==deferred, allowlisted verifyProfiles
        D->>DB: Persist gap_assessments + update goals + consume global/goal steering

        alt decision == BLOCKED
            D->>DB: Log blocked event + Watch/Slack -> exit 2
        else decision == GOALS_MET
            D->>D: Multi-Gate Stop Protocol (all must==met, additive human verify + GOALS.md JSON gates, durable review_passes on exact tree+inputs)
            alt Any deterministic gate fails OR blocking findings remain
                D->>DB: Increment stopAttempt counters; downgrade GOALS_MET -> CONTINUE (park exit 2 if stop cap exceeded)
            else Gates green & durable reviews clean on exact tree+inputs
                opt goals.requireAdvisorStopApproval == true
                    D->>ADV: Independent Stop Audit (goal_stop_audit)
                end
                alt APPROVED (or explicit requireAdvisorStopApproval=false)
                    D->>DB: Verify non-protected tree + goals_sha256 + design_manifest_sha256 unchanged; record goals_approved_tree_sha; status=done -> exit 0
                else NEEDS_WORK (within maxStopRejections & stop-attempt caps)
                    D->>DB: Record Advisor critique -> loop back to Gap Analysis
                else BLOCKED or stop cap exceeded
                    D->>DB: Park for human attention -> exit 2
                end
            end
        else decision == NEXT_TASK
            D->>D: Evaluate Semantic Progress Vector (using freshly updated goals + findings) & maxNoProgressCycles / maxSameGapRepeats
            alt Task cap reached (tasksExecuted >= maxCycles or maxTasksPerRun)
                Note over D: Final Gap Assessment ran after last task and work still remains!
                D->>DB: Apply goals.onMaxCycles (default: block, exit 2)
            else Budget allows next task & progress checks pass
                D->>DB: Materialize D{nn} (mode_scope='goals', origin, goal_ids_json, spec_markdown, verify_profiles_json, planning hashes)
                D->>EX: Execute D{nn} (persisted pre_protected_snapshot, preReviewMode, Ralph, timeoutCheck, additive verify, Advisor post-review, finalizing_tree_sha=commitTreeSha -> exact-tree commit + atomic index swap -> 1-tx done + enqueue review_passes on nonProtectedTreeSha)
                EX-->>D: TaskOutcome + effectiveCommitSha + commitTreeSha + nonProtectedTreeSha
                alt D{nn} done
                    D->>D: Check visited-tree A->B->A oscillation on nonProtectedTreeSha
                    D->>REV: Execute already-enqueued pending review_passes -> atomically mark completed + upsert/resolve review_findings
                    Note over D,GAP: Loop to next Gap Analysis (even if tasksExecuted == maxCycles!) so goals refresh BEFORE semantic progress evaluation
                else D{nn} blocked/failed/paused/halted
                    D->>EX: Shared finalizeTaskOutcome (protected-safe isolateFailedWork, hooks, Slack, consecutiveFailures)
                end
            end
        end
    end
```

### Step 1: Strict Live Gap Analysis (`kind: 'gap_analysis'`)
- **Role & isolation**: `goals.plannerRole` (default: `author`). Strictly `readOnly: true`, fail-closed.
- **Required Structured JSON Output** (validated by strict Zod schema + semantic validator):
  ```json
  {
    "decision": "next_task | goals_met | blocked",
    "rationale": "Concise explanation of current state and why this decision was chosen",
    "goalStatuses": [
      {
        "id": "G01",
        "status": "met | partial | unmet | deferred | blocked",
        "evidence": "Concrete file paths, commit SHAs, or test/gate results",
        "remaining": "What is still missing (empty if met)"
      }
    ],
    "gaps": [
      {
        "key": "normalized-short-slug",
        "goalIds": ["G01"],
        "severity": "critical | high | medium | low",
        "summary": "Specific missing capability, defect, or quality gap"
      }
    ],
    "nextTask": {
      "title": "Bounded, single-task title",
      "origin": "goal_gap | code_review | art_pass",
      "goalIds": ["G01"],
      "gapKey": "normalized-short-slug",
      "recommendedRole": "workhorse | art | escalation",
      "addressesFindings": ["finding_key_1"],
      "verifyProfiles": ["unit"],
      "suggestedChecks": ["Run test/import.test.ts for Chase and Amex fixtures"],
      "specMarkdown": "## Goal\n...\n## Context\n...\n## Scope\n...\n## Out of scope\n...\n## Design notes\n...\n## Done when\n..."
    },
    "lookahead": [
      { "title": "Tentative subsequent step (non-binding)", "goalIds": ["G02"] }
    ],
    "blockReason": "Required only when decision == blocked"
  }
  ```
- **Deterministic Scorecard & Schema Invariants** (closing all premature-stop loopholes):
  1. **Exact 1:1 active-goal bijection**: `goalStatuses` MUST contain **exactly one** entry for every active (`status !== 'superseded'`) goal in `goals`, with zero duplicate IDs, zero omitted goals, and zero unknown/superseded IDs.
  2. **Mandatory priority rule**: A `must` goal may **never** have `status === 'deferred'` (rejected as schema-invalid).
  3. **Strict `goals_met` precondition**: `decision === 'goals_met'` is **valid only if** EVERY active `must` goal has `status === 'met'` AND a non-empty `evidence` string! Any `must` goal that is `unmet`, `partial`, `blocked`, or lacks evidence fails validation immediately.
  4. **Verification authority validation**: `nextTask.verifyProfiles` may contain ONLY keys defined in human-authored `verify.profiles` in `symphony.config.yaml` (any unknown profile name fails validation). No arbitrary shell command field exists in the planner schema.
  5. **1× Repair Retry**: On any Zod or semantic invariant failure, Symphony runs **one** read-only repair retry citing the exact violations. A second failure halts cleanly (`category: 'planner_unavailable'`, exit `3`).

### Step 2: Shared Task Execution & Verification Authority (`resolveGoalVerifyPlan`)
When `decision === 'next_task'`:
1. **Materialization**: Assigns next monotonic `D{nn}` within `(task_set, mode_scope = 'goals')`, persists `spec_markdown`, `origin`, `goal_ids_json`, `gap_key`, `verify_profiles_json`, `cycle_num`, and `assigned_role`, and archives a gitignored copy at `.symphony/runs/tasks/D{nn}.md`.
2. **Pre-Review Mode (`goals.preReviewMode`, default `'auto'`)**:
   - Resolves to **`advisor_only`** when `goals.plannerRole === advisor.authorRole` (treating `spec_markdown` as Author's Round 1 draft and going directly to Advisor critique, invoking Author only if Advisor returns `NEEDS_CHANGES`, up to `advisor.maxPreRounds`).
   - Resolves to **`full`** when `goals.plannerRole !== advisor.authorRole` (standard Author → Advisor loop).
   - Skipped when `preReviewMode: 'off'` or `!advisor.enabled || !advisor.preReview`.
3. **Human-Only Additive Verification Authority (NEVER overriding global verify, NEVER running LLM shell commands)**:
   - In `roadmap` mode, `resolveVerify` remains unchanged.
   - In `goals` mode, `verifyAndGate` executes an explicit, ordered **`VerifyPlan`** built strictly from **human-authored sources**:
     1. **Global Baseline Verify (mandatory, never replaced)**:
        - `config.verify.command` (if non-empty), **plus**
        - `GOALS.md` front matter `verify` (if non-empty and distinct from `config.verify.command`), **or**
        - inferred `package.json` `npm test` (only when neither is configured and `verify.infer: true`).
     2. **Additive Allowlisted Task Profiles (optional, strictly additive)**:
        - Each profile name in `nextTask.verifyProfiles` looks up its human-authored command in `config.verify.profiles[name]` and runs **after** the global baseline verify passes (never replacing or bypassing it).
     3. **Zero LLM Shell Execution in Daemon**:
        - Any `symphony-acceptance` block accidentally emitted by the planner inside `spec_markdown` is **ignored by the daemon** (logged as a warning) so LLM-generated text can never inject arbitrary shell commands into `evaluateAcceptance` or `runVerify`.
        - `nextTask.suggestedChecks` is advisory prose passed only into the execution agent's prompt (running inside the agent's own configured sandbox, never executed directly by the daemon).

### Step 3: Crash-Safe Durable Code Review Pass & Art Pass (`review_passes` + `review_findings`)
To eliminate any crash window between landing a commit, marking `D{nn}` done, and scheduling its reviews—while keeping `commitTreeSha` (full Git commit tree preserving tracked `protectedPaths`) strictly separate from `nonProtectedTreeSha` (assessment/review/approval tree)—task finalization and review scheduling are coupled atomically:

1. **Two-Phase Commit + Single SQLite Finalization Transaction**:
   - Before calling `commitExactTree`, `runTask` computes **both**:
     - `commitTreeSha` (full tree preserving `HEAD` blobs for `protectedPaths` + non-protected worktree changes; verified equal to `approved_tree_sha` when Advisor post-review ran).
     - `nonProtectedTreeSha` (assessment tree excluding `protectedPaths`).
   - Immediately before `commitExactTree`, `runTask` persists `tasks.status = 'finalizing'`, `tasks.finalizing_tree_sha = commitTreeSha`, and `tasks.finalizing_non_protected_tree_sha = nonProtectedTreeSha` in SQLite.
   - `commitExactTree(root, commitTreeSha, message, { expectedBranch, preserveIndexFor: protectedPaths })` commits **`commitTreeSha`** (never `nonProtectedTreeSha`!), verifies `HEAD^{tree} === commitTreeSha`, and updates `.git/index` atomically via `atomicReplaceIndexPreserving` so staged protected entries are never lost.
     - **Handling `commitExactTree` returning `clean`**: When `checkpointMode: commit` has already committed green slices to `HEAD` (so `HEAD^{tree}` already equals `commitTreeSha`), `commitExactTree` returns `{ status: 'clean' }` without a new commit SHA. Symphony resolves `effectiveCommitSha = commit.status === 'committed' ? commit.sha : (headSha(root) ?? null)` and keys reviews to **`reviewed_tree_sha = nonProtectedTreeSha`** (never requiring a newly created commit SHA). Review diffs compare `baseSha..commitTreeSha` excluding `protectedPaths` (never falsely reporting `GOALS.md` as deleted).
   - Immediately after `commitExactTree` succeeds (`committed` or `clean`), `runTask` executes a **single `store.transaction(...)`** that atomically:
     1. Marks `D{nn}` `status = 'done'`, sets `final_commit_sha = effectiveCommitSha`, `final_commit_tree_sha = commitTreeSha`, `final_non_protected_tree_sha = nonProtectedTreeSha`, and clears `finalizing_tree_sha = null` / `finalizing_non_protected_tree_sha = null`.
     2. Evaluates due review passes (`code_review`, `art_pass`) and inserts their `review_passes` rows (`status = 'pending'`, or `status = 'skipped', verdict = 'skipped_not_applicable'` for non-applicable `art_pass`) keyed to `(source_task_id = D{nn}, reviewed_tree_sha = nonProtectedTreeSha, goals_sha256, design_manifest_sha256)`.
2. **Crash Recovery for Git-Committed / DB-Unfinalized Tasks**:
   - If the daemon crashes *after* `commitExactTree` moved `HEAD` (or between `update-ref` and the atomic index swap) *before* the SQLite finalization transaction committed, `D{nn}` remains in `status = 'finalizing'` with `finalizing_tree_sha = commitTreeSha` and `finalizing_non_protected_tree_sha = nonProtectedTreeSha`.
   - On restart (`reconcileOrphans` / Step 0a):
     - Check `git rev-parse HEAD^{tree} === finalizing_tree_sha`:
       - If equal (the exact full `commitTreeSha` already landed in Git!): first ensure `.git/index` is atomically synced to `commitTreeSha` via `atomicReplaceIndexPreserving(root, commitTreeSha, protectedPaths)` (preserving any staged operator edits on `protectedPaths`!), then complete the idempotent SQLite finalization transaction in-place—marking `D{nn}` `done` (`final_commit_sha = headSha(root)`, `final_commit_tree_sha = commitTreeSha`, `final_non_protected_tree_sha = nonProtectedTreeSha`) AND atomically enqueueing its due `review_passes` keyed to `reviewed_tree_sha = nonProtectedTreeSha` (skipping any pass already recorded), without re-running `D{nn}`!
       - If `HEAD^{tree}` did not yet land `finalizing_tree_sha` (crash occurred before `update-ref`): resets `D{nn}` to `status = 'reviewing'` so normal resumption re-verifies and finishes finalization cleanly.
   - As an additional recovery safeguard in Step 0b, any `review_passes` row left `running` from a dead `run_id` is reset to `pending`, and Step 0b completes all outstanding `pending` passes **before** entering Live Gap Analysis.

- **Code Review Pass (`kind: 'code_review'`)**:
  - Separate from task-local `advisor_post`. Role: `goals.codeReview.role` (default: `advisor`).
  - Cadence (`goals.codeReview.cadence`): **`every_task` (default)** | `periodic` (`everyNTasks`) | `before_stop` | `off`.
  - Focus: cross-task architectural coherence, design/ADR compliance, dead code/duplication, invariants, security, and test depth across `baseSha..reviewedTreeSha` and touched modules.
- **Art Pass (`kind: 'art_pass'`)**:
  - Role: `goals.artPass.role` (default: `art`, fail-closed read-only).
  - Cadence (`goals.artPass.cadence`): **`on_ui_touch` (default)** | `every_task` | `periodic` | `before_stop` | `off`.
  - When `cadence: on_ui_touch`: runs if `D{nn}` changed files matching `goals.artPass.pathGlobs` OR targeted an `[art]`-tagged goal. Otherwise records an explicit `review_passes` row with `status = 'skipped', verdict = 'skipped_not_applicable'` so coverage is auditable.
  - Focus: UI/UX polish, visual hierarchy, responsiveness, typography, contrast/accessibility, copy, empty/error/loading states, and visual/layout gate outputs.
- **Durable Completion**:
  - Each pass transitions `pending` → `running` (recording `session_id`) → `completed` inside a single SQLite transaction alongside `review_findings` upserts and resolutions (`resolvedFindingKeys[]`).
  - Even when **0 findings** are produced, `review_passes(status='completed', verdict='clean', findings_new=0, blocking_open_count=0, reviewed_tree_sha=T, goals_sha256=G, design_manifest_sha256=M)` durably proves the review completed on that exact tree and inputs.
  - Review LLM fatal/exhausted errors halt cleanly (`category: 'review_unavailable'`, exit `3`), never silently skipping configured reviews.

### Step 4: Multi-Gate "Good Enough" Stop Protocol
When Gap Analysis returns `decision: 'goals_met'`, the daemon executes four strict gates on the current worktree (`candidateTree` = non-protected tree SHA):

1. **Scorecard, Drift & Worktree Pre-Check**:
   - Re-verify `goals_sha256` and `design_manifest_sha256` match the assessment (if drifted, invalidate stop and re-run Gap Analysis).
   - Re-verify exact 1:1 active-goal bijection and every active `must` goal `=== 'met'` with evidence.
   - Verify **non-protected worktree is clean** (zero uncommitted changes outside `protectedPaths`; dirty non-protected files block stop).
2. **Human-Authored Deterministic Verification & `GOALS.md` Acceptance Gates**:
   - Resolve the global baseline `VerifyPlan` + all applicable `GOALS.md` `version: 2` JSON acceptance blocks (`__goals_global__`, every `must` goal, and any `should`/`nice` goal explicitly claimed `met`).
   - **Unverified Stop Policy (`goals.requireVerificationOnStop`, default `true`)**:
     - If **neither** a global verify command **nor** at least one deterministic non-`diff` acceptance gate exists:
       - If `goals.requireVerificationOnStop === true` (default): **refuse to accept `GOALS_MET`**. When `verify.infer === true` and `tasksExecuted < maxCycles`, downgrade once to `CONTINUE` with a critical blocker instructing the planner to establish a runnable test suite; if `verify.infer === false` or the gap repeats, park as **`blocked` (exit `2`)** explaining how to configure `verify.command`, add a test script, or explicitly set `goals.requireVerificationOnStop: false`.
       - If `goals.requireVerificationOnStop === false` (explicit opt-in): proceed and record `verify_status = 'unconfigured (explicitly allowed)'` in `gap_assessments` and the Advisor audit bundle.
   - Execute global verify + evaluate all applicable `GOALS.md` acceptance gates (`diff` gates using `goal_set_state.base_sha`).
   - Any `pending_human` gate parks cleanly as `blocked` (exit `2`) with `symphony approve` instructions. Any failing deterministic gate downgrades `GOALS_MET` → `CONTINUE` (incrementing stop-attempt counters) and loops back to Gap Analysis with exact failure evidence.
3. **Durable Final Code Review & Art Pass Coverage**:
   - Query `review_passes` for `(task_set, pass_kind, reviewed_tree_sha = candidateTree, goals_sha256, design_manifest_sha256, status = 'completed')`.
   - If `codeReview` is enabled (`cadence !== 'off'`) and no matching `completed` row exists: schedule and run `code_review` now (`trigger_reason = 'before_stop'`).
   - If `artPass` is enabled (`cadence !== 'off'`) and applicable (repo has files matching `pathGlobs` OR any active `[art]` goal exists) and no matching `completed` row exists: schedule and run `art_pass` now (`trigger_reason = 'before_stop'`).
   - If open findings with `severity >= minBlockingSeverity` remain in either pass: downgrade `GOALS_MET` → `CONTINUE` (incrementing stop-attempt counters) and loop back to Gap Analysis with those findings!
4. **Two-Key Advisor Stop Audit (`kind: 'goal_stop_audit'`, read-only)**:
   - **Fail-Closed Config Consistency**: If `goals.requireAdvisorStopApproval === true` and `advisor.enabled === false`, **preflight and `symphony doctor` fail closed (exit `4`)**—never silently weakening two-key approval!
   - When `goals.requireAdvisorStopApproval === true` (and `advisor.enabled === true`):
     - `goals.stopAuditRole` (default `advisor.advisorRole`) audits `GOALS.md`, Design Manifest, the 1:1 Goal Scorecard, deterministic verify/gate results, durable `review_passes` summaries + open non-blocking findings, and `D01..Dn` commits, returning `VERDICT: APPROVED | NEEDS_WORK | BLOCKED`.
     - **`APPROVED`**: Re-verify non-protected tree `=== candidateTree` AND `(goals_sha256, design_manifest_sha256)` unchanged; record `runs.goals_approved_tree_sha = candidateTree`, mark run `done`, notify `goalsMet`, exit **`0`**.
     - **`NEEDS_WORK`**: Increment `stopRejections` and stop-attempt counters, record Advisor critique as a critical note/decision, emit `goal_stop_rejected` (triggering Watch), and loop back to Gap Analysis (unless `stopRejections > maxStopRejections` or stop-attempt cap exceeded → park exit `2`).
     - **`BLOCKED`**: Park for human attention (exit `2`).
   - When `goals.requireAdvisorStopApproval === false` (explicit single-key opt-in):
     - Still requires Gates 1–3 above, records `stop_audit_verdict = 'SKIPPED_BY_CONFIG'`, logs a warning event, binds `runs.goals_approved_tree_sha = candidateTree` after drift re-check, and exits **`0`**.

### Convergence & Anti-Thrash Semantics
1. **Final Gap Assessment After Last Permitted Task**:
   - `goals.maxCycles` (default `20`) and `limits.maxTasksPerRun` bound the number of **synthesized tasks executed** (`tasksExecuted`), NOT assessments!
   - After task #`maxCycles` (or #`maxTasksPerRun`) completes and its durable `review_passes` finish, the loop **always executes one final Live Gap Analysis**:
     - If it returns `GOALS_MET` and clears the Multi-Gate Stop Protocol → run succeeds (**`status = 'done'`, exit `0`**).
     - If it returns `NEXT_TASK` (more work needed) → apply `goals.onMaxCycles` (**`block`, exit `2`** by default) or `maxTasksPerRun` (`paused`, exit `0`).
2. **Independent Stop-Attempt Ceilings** (bounding unsuccessful stop loops independently of task execution):
   - `goals.maxConsecutiveStopAttempts` (default `2`): max consecutive `GOALS_MET` decisions that fail Gates 2–4 without an intervening executed task.
   - `goals.maxStopAttemptsPerRun` (default `6`): total unsuccessful `GOALS_MET` attempts across the entire run.
   - `goals.maxStopRejections` (default `2`): max Advisor Stop Audit `NEEDS_WORK` rejections.
   - Exceeding any of these parks the run as **`blocked` (exit `2`)** with exact blocker details.
3. **Semantic Progress Vector & Exact Evaluation Timing (HEAD changes alone do NOT count as progress)**:
   - **Immediate post-commit check (Tree Oscillation)**: Immediately after `D{nn}` lands `nonProtectedTreeSha`, check the set of visited `nonProtectedTreeSha` values in the run. If a task lands on a `nonProtectedTreeSha` already visited in an earlier cycle (an A → B → A revert cycle), immediately park as **`blocked` (exit `2`, `oscillation_detected`)**.
   - **Post-Assessment Semantic Progress Evaluation (ONLY after the subsequent validated Gap Analysis refreshes `goals`)**: Because goal statuses (`unmet → partial → met`) are refreshed during Live Gap Analysis, evaluating `ProgressVector` before the next Gap Analysis would read stale pre-task goal statuses and risk prematurely halting after a genuinely successful task! Therefore, `ProgressVector = { goalStatusVector, mustMetCount, totalMetCount, openBlockingCount, openBlockingKeySetHash, passingGatesCount }` is evaluated **only after** the subsequent Gap Analysis #k validates and persists the updated `goals` table:
     - If Gap Analysis #k returns `GOALS_MET`, skip no-progress tracking and enter the Multi-Gate Stop Protocol.
     - If Gap Analysis #k returns `NEXT_TASK` after a completed task `D{nn}`: compare `currentProgress` (post-assessment #k) against `previousProgress` (post-assessment #k-1). Strict improvement requires at least one goal advancing (`unmet → partial → met` or `blocked → partial|met`), `mustMetCount`/`totalMetCount` increasing, `openBlockingCount` strictly decreasing, or `passingGatesCount` strictly increasing.
     - **Consecutive No-Progress Ceiling (`goals.maxNoProgressCycles`, default `3`)**: If improvement occurred, reset `noProgressStreak = 0`; otherwise increment `noProgressStreak`. When `noProgressStreak >= goals.maxNoProgressCycles`—even if `HEAD` changed every cycle—park deterministically as **`blocked` (exit `2`, `no_measurable_progress`)** BEFORE synthesizing another task, and alert Watch/Slack.
     - **Same-Gap Repeat Ceiling (`goals.maxSameGapRepeats`, default `2`)**: Evaluated at the same post-assessment point using refreshed goal status and open blocking findings (regardless of `HEAD` changes). Repeating the same `gapKey` without advancing its target goal or shrinking its blocking findings escalates once to `models.escalation`, then parks as **`blocked` (exit `2`)**.
   - **Review-Fix Churn Ceiling (`goals.maxReviewFixCycles`, default `2`)**: Max consecutive tasks with `origin IN ('code_review', 'art_pass')` without advancing a primary goal or clearing all blocking findings.

---

## 5. Failure & Invariant Matrix

| Condition / Failure Mode | Deterministic Guarantee |
|---|---|
| **Invalid or YAML `symphony-acceptance` in `GOALS.md`** | `parseAcceptanceSpec` requires `version: 2` JSON per goal (max 1) and globally (max 1). Any YAML, malformed JSON, or duplicate block fails closed at startup (exit `4`) and `lint` (exit `2`). |
| **Omitted / duplicate / unknown goal or `must` marked `deferred`** | Exact 1:1 bijection against active `goals` enforced in code on every Gap Analysis; `must` goals cannot be `deferred`; `GOALS_MET` requires every `must` goal `=== 'met'` with non-empty `evidence`. |
| **Optional (`should`/`nice`) goal with failing or `human` gate** | Skipped when `unmet`/`partial`/`deferred` (never blocks stop); evaluated when claimed `met` to prevent dishonest scorecards. |
| **Operator dirty or staged edits to `GOALS.md` or `docs/design/**`** | Strict separation of `commitTreeSha` (retains tracked `protectedPaths` at exact `HEAD` blobs, used for `commitExactTree` / `HEAD^{tree}`) vs. `nonProtectedTreeSha` (excludes `protectedPaths`, used for reviews/approvals/convergence). `atomicReplaceIndexPreserving` acquires `<git-dir>/index.lock` (`O_CREAT \| O_EXCL`, `SYMPHONY_INDEX_LOCK` sentinel) **before** reading `git ls-files --stage`, builds a sibling temp index handling expected exit `1` from `update-index --refresh`, atomically renames over `index`, and unlinks `index.lock`. Stale-lock recovery removes only locks with a verified dead-Symphony sentinel (`ESRCH` + crashed run) and fails closed on foreign/empty/live locks. |
| **Mid-task edit to `GOALS.md` or `docs/design/**` & `--replan` recovery** | `pre_protected_snapshot_json` persisted in SQLite across crashes; mid-task drift blocks unattended commits/rollbacks (`protected_docs_modified`, exit `2`, `allowProtectedDrift: false`). Explicit `symphony run --replan` uses `allowProtectedDrift: true` + `skipPaths: protectedPaths` to restore non-protected code while keeping staged & working doc edits intact. Normal resume invalidates stale synthesized plans when `planning_goals_sha256` / `planning_design_sha256` drift. |
| **Crash between task commit, DB `done`, and review scheduling** | `finalizing_tree_sha` (`commitTreeSha`) + `finalizing_non_protected_tree_sha` (`nonProtectedTreeSha`) persisted before `commitExactTree`; task `done` + due `review_passes` enqueue occur in **one** SQLite transaction; `commitExactTree` returning `clean` uses `headSha(root)` + `nonProtectedTreeSha`; crash recovery checks `HEAD^{tree} === finalizing_tree_sha`, atomically syncs the index preserving staged protected entries, and reconciles `done` + pending `review_passes` before Step 0b runs reviews and before the next Gap Analysis. |
| **Human approvals when `GOALS.md` or `docs/design/**` changes** | Approvals bind to `(nonProtectedTreeSha, evidence_hash, goals_sha256, design_manifest_sha256)`; editing requirements invalidates prior approvals immediately. |
| **Last permitted task completes all goals** | Final Gap Assessment always runs after task #`maxCycles` + reviews; if `GOALS_MET` passes all stop gates, run exits `0` (`done`) instead of falsely blocking on `maxCycles`. |
| **Planner loops on failing `GOALS_MET` without executing tasks** | Bounded independently by `maxConsecutiveStopAttempts`, `maxStopAttemptsPerRun`, and `maxStopRejections` → parks as `blocked` (exit `2`). |
| **Changing `HEAD` with zero goal/quality progress or A→B→A revert** | Visited-tree A→B→A oscillation caught immediately after commit; `ProgressVector` (`maxNoProgressCycles`) and `maxSameGapRepeats` evaluated **after** the subsequent validated Gap Analysis refreshes `goals` so successful tasks never prematurely halt. |
| **LLM attempts to inject shell commands or bypass global verify** | Daemon executes ONLY human-authored `verify.command`, `GOALS.md` front matter `verify`, `GOALS.md` JSON gates, and allowlisted `verify.profiles` (strictly additive). LLM `spec_markdown` acceptance blocks are ignored by daemon; no raw shell field in planner schema. |
| **`requireVerificationOnStop: true` with no verify/gates** | Refuses silent `GOALS_MET`: downgrades once when `verify.infer: true` so planner can add tests, otherwise parks `blocked` (exit `2`). |
| **`requireAdvisorStopApproval: true` + `advisor.enabled: false`** | Fails closed at preflight & `symphony doctor` (exit `4`)—never silently downgrades to single-key stop. |
| **Auxiliary role (`plannerRole`/`codeReview`/`artPass`/`stopAudit`) lacks read-only** | `assertAuxiliaryReadOnly` and `doctor` fail closed (exit `4`). |
| **Mixed `roadmap` and `goals` runs on same `task_set`** | Strict `mode_scope` partitioning on `tasks`, dependencies, pivots, scheduling, resumption, and exit codes. |

---

## 6. SQLite Schema Extension (Migration 4)

Migration 4 (`goal-driven-mode`) runs inside a single `BEGIN IMMEDIATE ... COMMIT` transaction and upgrades existing v3 databases seamlessly:

```sql
-- Migration 4: goal-driven-mode

ALTER TABLE runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'roadmap'; -- roadmap | goals
ALTER TABLE runs ADD COLUMN goals_sha256 TEXT;
ALTER TABLE runs ADD COLUMN design_manifest_sha256 TEXT;
ALTER TABLE runs ADD COLUMN goals_approved_tree_sha TEXT;

ALTER TABLE tasks ADD COLUMN mode_scope TEXT NOT NULL DEFAULT 'roadmap'; -- roadmap | goals
ALTER TABLE tasks ADD COLUMN origin TEXT NOT NULL DEFAULT 'roadmap';     -- roadmap | goal_gap | code_review | art_pass | remediation
ALTER TABLE tasks ADD COLUMN goal_ids_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE tasks ADD COLUMN spec_markdown TEXT;
ALTER TABLE tasks ADD COLUMN verify_profiles_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE tasks ADD COLUMN cycle_num INTEGER;
ALTER TABLE tasks ADD COLUMN gap_key TEXT;
ALTER TABLE tasks ADD COLUMN planning_goals_sha256 TEXT;
ALTER TABLE tasks ADD COLUMN planning_design_sha256 TEXT;
ALTER TABLE tasks ADD COLUMN pre_protected_snapshot_json TEXT;
ALTER TABLE tasks ADD COLUMN finalizing_tree_sha TEXT;
ALTER TABLE tasks ADD COLUMN finalizing_non_protected_tree_sha TEXT;
ALTER TABLE tasks ADD COLUMN final_commit_tree_sha TEXT;
ALTER TABLE tasks ADD COLUMN final_non_protected_tree_sha TEXT;
CREATE INDEX IF NOT EXISTS idx_tasks_mode_scope ON tasks(task_set, mode_scope, sort_order);

ALTER TABLE gate_results ADD COLUMN goals_sha256 TEXT;
ALTER TABLE gate_results ADD COLUMN design_manifest_sha256 TEXT;

ALTER TABLE approvals ADD COLUMN goals_sha256 TEXT;
ALTER TABLE approvals ADD COLUMN design_manifest_sha256 TEXT;

CREATE TABLE IF NOT EXISTS goal_set_state (
  task_set                TEXT PRIMARY KEY,
  base_sha                TEXT NOT NULL,          -- immutable baseline commit/tree for GOALS.md diff gates
  last_goals_sha256       TEXT,
  last_design_sha256      TEXT,
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS goals (
  id                  TEXT NOT NULL,
  task_set            TEXT NOT NULL DEFAULT 'default',
  priority            TEXT NOT NULL DEFAULT 'must', -- must | should | nice
  tags_json           TEXT NOT NULL DEFAULT '[]',   -- e.g. ["art"]
  title               TEXT NOT NULL,
  description         TEXT NOT NULL,
  acceptance_json     TEXT,                         -- parsed version:2 JSON AcceptanceSpec if present
  sort_order          INTEGER NOT NULL DEFAULT 0,
  status              TEXT NOT NULL DEFAULT 'unmet', -- unmet | partial | met | deferred | blocked | superseded
  evidence_summary    TEXT,
  remaining_summary   TEXT,
  last_assessed_cycle INTEGER,
  content_hash        TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (task_set, id)
);

CREATE TABLE IF NOT EXISTS gap_assessments (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id                  TEXT NOT NULL REFERENCES runs(id),
  task_set                TEXT NOT NULL DEFAULT 'default',
  assessment_num          INTEGER NOT NULL,
  tasks_executed          INTEGER NOT NULL DEFAULT 0,
  session_id              TEXT REFERENCES sessions(id),
  head_sha                TEXT,
  tree_sha                TEXT,
  goals_sha256            TEXT NOT NULL,
  design_manifest_sha256  TEXT NOT NULL,
  decision                TEXT NOT NULL, -- next_task | goals_met | blocked
  rationale               TEXT NOT NULL,
  selected_task_id        TEXT,
  goal_snapshot_json      TEXT NOT NULL DEFAULT '[]',
  gaps_json               TEXT NOT NULL DEFAULT '[]',
  lookahead_json          TEXT NOT NULL DEFAULT '[]',
  progress_vector_json    TEXT,
  verify_status           TEXT,          -- pass | fail | unconfigured_allowed | not_run
  stop_audit_verdict      TEXT,          -- APPROVED | NEEDS_WORK | BLOCKED | SKIPPED_BY_CONFIG
  stop_audit_feedback     TEXT,
  created_at              TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gap_assessments_run ON gap_assessments(run_id, assessment_num);

CREATE TABLE IF NOT EXISTS review_passes (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id                  TEXT NOT NULL REFERENCES runs(id),
  task_set                TEXT NOT NULL DEFAULT 'default',
  cycle_num               INTEGER NOT NULL,
  pass_kind               TEXT NOT NULL,     -- code_review | art_pass
  trigger_reason          TEXT NOT NULL,     -- every_task | periodic | on_ui_touch | before_stop | resume
  source_task_id          TEXT,
  base_sha                TEXT,
  reviewed_tree_sha       TEXT NOT NULL,     -- exact non-protected tree SHA evaluated
  goals_sha256            TEXT NOT NULL,
  design_manifest_sha256  TEXT NOT NULL,
  covered_files_json      TEXT NOT NULL DEFAULT '[]',
  session_id              TEXT REFERENCES sessions(id),
  status                  TEXT NOT NULL,     -- pending | running | completed | failed | interrupted | skipped | superseded
  verdict                 TEXT,              -- clean | minor_only | needs_work | skipped_not_applicable
  findings_new            INTEGER NOT NULL DEFAULT 0,
  findings_resolved       INTEGER NOT NULL DEFAULT 0,
  blocking_open_count     INTEGER NOT NULL DEFAULT 0,
  summary                 TEXT,
  created_at              TEXT NOT NULL,
  completed_at            TEXT
);
CREATE INDEX IF NOT EXISTS idx_review_passes_coverage
  ON review_passes(task_set, pass_kind, reviewed_tree_sha, status);
CREATE INDEX IF NOT EXISTS idx_review_passes_pending
  ON review_passes(task_set, status, id);

CREATE TABLE IF NOT EXISTS review_findings (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id              TEXT NOT NULL REFERENCES runs(id),
  review_pass_id      INTEGER NOT NULL REFERENCES review_passes(id),
  task_set            TEXT NOT NULL DEFAULT 'default',
  cycle_num           INTEGER NOT NULL,
  pass_kind           TEXT NOT NULL,     -- code_review | art_pass
  session_id          TEXT REFERENCES sessions(id),
  reviewed_tree_sha   TEXT NOT NULL,
  source_task_id      TEXT,
  finding_key         TEXT NOT NULL,
  severity            TEXT NOT NULL,     -- critical | high | medium | low
  category            TEXT NOT NULL,
  title               TEXT NOT NULL,
  detail              TEXT NOT NULL,
  files_json          TEXT NOT NULL DEFAULT '[]',
  recommendation      TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'open', -- open | resolved | wont_fix | superseded
  resolved_by_task_id TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_review_findings_key
  ON review_findings(task_set, pass_kind, finding_key);
CREATE INDEX IF NOT EXISTS idx_review_findings_open
  ON review_findings(task_set, status, severity);
```

### Memory, `SessionKind` & Event Integration
- Major gap decisions (`goals_met`, `blocked`) and Advisor Stop Audit verdicts are mirrored into `decisions` (auto-indexed by `decisions_fts`); `critical`/`high` review findings and stop rejections are mirrored into `knowledge_notes` (auto-indexed by `knowledge_fts` and included in Ralph Context Packs).
- `src/providers/types.ts` `SessionKind`: add `'gap_analysis' | 'code_review' | 'art_pass' | 'goal_stop_audit'`.
- `events.type`: add `'gap_analysis' | 'code_review' | 'art_pass' | 'goals_met' | 'goals_changed' | 'goal_stop_rejected' | 'protected_docs_modified'`.
- `CRITICAL_WATCH_EVENTS` (`src/monitors/watch.ts`): add `'goal_stop_rejected'`, `'goals_changed'`, and `'protected_docs_modified'`.

---

## 7. YAML Configuration Schema (`symphony.config.yaml`)

All new fields are strictly validated with Zod (`z.strictObject`) in [src/config.ts](file:///c:/Users/dan/repos/binbuf/symphony/src/config.ts) with safe defaults so existing v2 configs require **zero changes**.

```yaml
execution:
  mode: roadmap                    # roadmap (default) | goals | auto (fail-closed if both ROADMAP.md & GOALS.md exist)
  autoApprove: true                # Applies ONLY to execution sessions; auxiliary sessions are always read-only
  onBlocked: stop                  # stop | continue
  nudgeOnMissingResult: true

verify:
  command: ""
  infer: true
  timeoutMin: 30
  retries: 1
  repair: false
  repairAttempts: 1
  repairTimeoutMin: 45
  profiles: {}                     # Human-authored allowlisted additive check commands selectable by Gap Analyzer
    # unit: "npm test -- --test-name-pattern=unit"
    # typecheck: "npm run typecheck"
    # lint: "npm run lint"

goals:
  plannerRole: author              # Read-only role conducting Live Gap Analysis
  preReviewMode: auto              # auto (advisor_only if plannerRole==advisor.authorRole, else full) | advisor_only | full | off
  requireAdvisorStopApproval: true # Two-key stop audit (fail-closed at preflight if true while advisor.enabled is false)
  stopAuditRole: advisor           # Read-only role for independent GOALS_MET sign-off
  requireVerificationOnStop: true  # Fail-closed: require human-authored verify or deterministic gate before GOALS_MET
  designDocs: []                   # Optional extra design/spec paths beyond docs/design/**
  inlineDesignBudgetChars: 24000   # Max inline design bytes; larger sets use manifest + read-only tools
  maxGoalsBytes: 32768             # Cap for GOALS.md
  baselineVerifyOnStart: true      # Run baseline verify once before Cycle 1 Gap Analysis when resolvable
  maxCycles: 20                    # Hard cap on synthesized tasks executed per run (final Gap Assessment always runs after #maxCycles)
  onMaxCycles: block               # block (default, exit 2) | pause (exit 0)
  maxStopRejections: 2             # Max Advisor Stop Audit NEEDS_WORK rejections before parking (exit 2)
  maxConsecutiveStopAttempts: 2    # Max consecutive failed GOALS_MET attempts with no intervening task (exit 2)
  maxStopAttemptsPerRun: 6         # Total failed GOALS_MET attempts per run (exit 2)
  maxReviewFixCycles: 2            # Max consecutive code_review/art_pass-only tasks without advancing a goal
  maxSameGapRepeats: 2             # Anti-oscillation cap on repeating gapKey without advancing goal/findings
  maxNoProgressCycles: 3           # Max consecutive completed tasks with zero Semantic Progress Vector improvement
  timeoutMin: 15                   # Per-session cap for gap_analysis / code_review / art_pass / goal_stop_audit
  codeReview:
    enabled: true
    role: advisor                  # Read-only holistic Code Review role (separate from advisor_post)
    cadence: every_task            # every_task (default) | periodic | before_stop | off
    everyNTasks: 1
    minBlockingSeverity: high      # critical | high | medium | low
  artPass:
    enabled: true
    role: art                      # Read-only Art/UX Pass role (fail-closed if provider lacks read-only)
    cadence: on_ui_touch           # on_ui_touch (default) | every_task | periodic | before_stop | off
    everyNTasks: 2
    pathGlobs:
      - "**/*.{tsx,jsx,vue,svelte,html,css,scss,less,svg,glsl,wgsl}"
      - "**/styles/**"
      - "**/ui/**"
      - "**/components/**"
      - "**/assets/**"
    minBlockingSeverity: high      # critical | high | medium | low

paths:
  # goals: docs/GOALS.md           # Default: <docs>/GOALS.md

taskSets: []
  # - name: polish
  #   mode: goals
  #   docs: docs/polish

slack:
  events:
    # ... existing v2 events ...
    gapAnalysis: false
    codeReview: false
    artPass: false
    goalsMet: true
```

---

## 8. CLI, TUI, Watch, Doctor & Lint Integration

- **`symphony run` / `symphony start`**:
  - `--mode roadmap|goals`, `--goals <path>` (implies `--mode goals`), `--baseline <sha>` (optional explicit `diff`-gate baseline when initializing `goal_set_state`).
  - `--dry-run` in `goals` mode: runs read-only Cycle 1 Live Gap Analysis and prints the 1:1 Goal Scorecard, gaps, and proposed `D01` (or `GOALS_MET`) without mutating files.
  - `--replan`: marks unfinished `mode_scope = 'goals'` task `D{nn}` (including `protected_docs_modified`) as `superseded`, restores only non-protected code (`allowProtectedDrift: true`, `skipPaths: protectedPaths`) preserving both working AND staged operator edits on `GOALS.md`/`docs/design/**`, and re-runs Live Gap Analysis fresh.
- **`symphony goals [--json] [--findings]`**: Read-only view of the Goal Scorecard (`G01..`), latest `gap_assessments` rationale & lookahead, `review_passes` coverage history, and open `review_findings`.
- **Unified ID Parsing & Mode-Scoped Commands**:
  - Support `TNN[suffix]`, `DNN[.sub]`, `GNN`, and `--global` (`__global__` / `__goals_global__`) across `logs`, `accept`, `approve`, `steer`, and `reset`, querying SQLite directly rather than requiring `ROADMAP.md` in `goals` mode.
  - `symphony steer D02 "..."`, `symphony steer G02 "..."`, `symphony steer --global "..."` (consumed at the next Live Gap Analysis).
  - `symphony approve G01 <criterion>` and `symphony approve --global <criterion>` bind human approvals to **all four** values: `(nonProtectedTreeSha, evidence_hash, goals_sha256, design_manifest_sha256)` in SQLite so any change to code, evidence, `GOALS.md`, or `docs/design/**` invalidates prior approvals.
- **`symphony init --mode goals`** & **`symphony brief --mode goals`**: Scaffold/generate `docs/GOALS.md` (with `version: 2` JSON acceptance example), `docs/design/`, ADRs, and `execution.mode: goals`. `symphony advise docs/GOALS.md --out docs/GOALS.md` already works standalone for refining goals and design docs before running.
- **Ink TUI (`src/tui/app.tsx`)**: When `run.mode === 'goals'`, shows a compact Goals & Review status strip (`must 2/3 · should 0/1 · CodeRev: clean · ArtPass: 1 high · [g] Details`), displays `mode_scope = 'goals'` tasks (`D01`, `D02`, … with `[gap|rev|art · G01]` badges and Ralph subtasks `D02.1`), and binds `g` to toggle a Goal Scorecard, Review Coverage & Open Findings drawer.
- **`doctor`, `lint`, `watch`**:
  - `doctor`: mode-aware; validates `GOALS.md` (including `version: 2` JSON acceptance blocks), `docs/design/`, live catalog & fail-closed read-only enforcement for `plannerRole`, `codeReview.role`, `artPass.role`, `stopAuditRole`, and fail-closed `requireAdvisorStopApproval && !advisor.enabled` contradiction.
  - `lint`: validates `GOALS.md` structure, unique `GNN` IDs, per-goal and global `version: 2` JSON acceptance blocks (max 1 each), design links, and `auto`-mode ambiguity.
  - `watch`: includes Goal Scorecard, latest `gap_assessments` decision, `review_passes` coverage, and open blocking findings in `buildWatchContext`.

---

## 9. Module Layout & Refactoring Plan

```text
src/
  ralph/
    executor.ts      # Extracted shared execution runtime: runTask, checkLoopControlsAndBudgets,
                     # finalizeTaskOutcome, isolateFailedWork (protected-doc safe), makeAuxiliaryRunner
    index.ts         # Roadmap loop (mode_scope='roadmap') delegating to executor.ts + barrel exports
    pivot.ts         # Scoped by mandatory modeScope + allowCrossTaskPivot option
  goals/
    index.ts         # Mode resolution (roadmap|goals|auto), protectedPaths helper, public exports
    parser.ts        # Parse GOALS.md: front matter, G01.. goals, priorities, per-goal & global v2 JSON acceptance
    design.ts        # Design manifest, SHA-256 hashing, inlineDesignBudgetChars, protected doc snapshots & drift diff
    verify.ts        # resolveGoalVerifyPlan: additive human-authored verify + allowlisted verify.profiles
    gap.ts           # Live Gap Analysis prompt, strict Zod + 1:1 bijection validator, 1x repair retry
    review.ts        # Durable review_passes scheduling, Code Review & Art Pass runners, finding dedup/resolution
    stop.ts          # Multi-Gate Stop Protocol (scorecard, additive verify/gates, durable review coverage, stop audit)
    loop.ts          # runGoalLoop: Step 0 resume/replan/pending-reviews -> Gap -> executor.ts -> Review -> Final Gap -> Stop
  prompts/
    brief-goals.md   # Planning prompt for `symphony brief --mode goals`
  git.ts             # Separate commitTreeSha (preserveHeadFor) vs nonProtectedTreeSha; lock-first atomicReplaceIndexPreserving (sentinel index.lock + sibling temp rename + exit-1 refresh handling + dead-Symphony stale-lock recovery) + skipPaths/allowProtectedDrift
  advisor/index.ts   # Extend assertAuxiliaryReadOnly for goal-mode roles; support advisor_only preReviewMode
  daemon/index.ts    # Mode dispatch, mode-scoped orphan reconciliation + pending review_passes recovery
  store/
    schema.ts        # Migration 4: runs/tasks columns + goal_set_state, goals, gap_assessments, review_passes, review_findings
    index.ts         # Mode-scoped task/dependency queries + CRUD for goal_set_state, goals, gap_assessments, review_passes, review_findings
  config.ts          # Zod schemas: execution.mode, verify.profiles, goals.*, paths.goals, taskSets[].mode, slack events
  paths.ts           # Add paths.goals
  providers/types.ts # Add SessionKind: gap_analysis | code_review | art_pass | goal_stop_audit
  cli.ts / commands.ts / doctor.ts / lint.ts / monitors/watch.ts / tui/app.tsx
```

---

## 10. Phased Implementation Plan & Failure-Oriented Test Gates

| Phase | Scope | Verification & Failure-Oriented Acceptance Tests |
|---|---|---|
| **Phase 1: Config, Mode Isolation, Protected Git & Migration 4** | Add `execution.mode`, `verify.profiles`, `goals.*`, `paths.goals`, `taskSets[].mode`, new `SessionKind`s, and `assertAuxiliaryReadOnly` + `requireAdvisorStopApproval && !advisor.enabled` fail-closed validation. Implement Migration 4 (`mode_scope`, `planning_*_sha256`, `pre_protected_snapshot_json`, `finalizing_tree_sha`, `finalizing_non_protected_tree_sha`, `final_commit_tree_sha`, `final_non_protected_tree_sha`, `approvals`/`gate_results` requirement hashes, `goal_set_state`, `goals`, `gap_assessments`, `review_passes`, `review_findings`) and mode-scoped store queries. Extend `src/git.ts` with `preserveHeadFor` (`commitTreeSha` vs. `nonProtectedTreeSha`), lock-first `atomicReplaceIndexPreserving` (`SYMPHONY_INDEX_LOCK` sentinel + sibling temp rename + exit-`1` refresh handling + `reconcileStaleIndexLock`), `skipPaths`, and `allowProtectedDrift`. Implement `src/goals/parser.ts`, `src/goals/design.ts`, and `src/goals/verify.ts`. | **Tests:** (1) Existing v2 configs default to `roadmap` with zero changes; `mode: auto` fails closed (exit `4`) when both `ROADMAP.md` and `GOALS.md` exist. (2) Any active goal auxiliary role (`plannerRole`/`codeReview`/`artPass`/`stopAudit`) on `readOnlyEnforcement: 'none'` fails closed (exit `4`); `requireAdvisorStopApproval: true && advisor.enabled === false` fails closed (exit `4`). (3) Acceptance parser accepts `version: 2` JSON per goal + max 1 global block, rejects YAML syntax, rejects >1 block per goal or >1 global block, defaults untagged goals to `must`, and rejects duplicate goal IDs. (4) **Separate commit vs. assessment trees**: committing via `commitAll` / `commitExactTree` with `commitTreeSha` preserves every tracked `docs/GOALS.md` and `docs/design/**` file at its exact `HEAD` blob in `git ls-tree -r HEAD` (never deleting tracked planning docs, even when uncommitted or staged edits exist!), while `nonProtectedTreeSha` excludes `protectedPaths` for assessments/approvals/reviews. (5) **Lock-first atomic index preservation, refresh exit `1` & stale-lock recovery**: (a) **Concurrent `git add` prevention**: while `atomicReplaceIndexPreserving` holds `index.lock` (acquired *before* `git ls-files --stage`), a concurrent `git add docs/GOALS.md` fails with `index.lock` contention rather than silently losing staged edits; (b) **Expected refresh exit `1`**: with intentionally unstaged edits on `docs/GOALS.md` (causing `git update-index --unmerged --refresh` to exit `1` with `needs update`), `atomicReplaceIndexPreserving` succeeds cleanly while still aborting on exit `> 1` or `fatal:` stderr; (c) **Stale `index.lock` recovery**: a leftover `index.lock` containing `SYMPHONY_INDEX_LOCK v1 pid=<dead> run=<crashed>` is recovered cleanly by `reconcileStaleIndexLock` (preserving staged protected entries in `.git/index`), whereas a foreign `index.lock` (0-byte, `DIRC` binary bytes, or live Symphony PID) is **never** removed and fails closed with exit `4`; (d) `allowProtectedDrift: false` aborts on mid-task doc drift while `allowProtectedDrift: true` safely recovers non-protected code during `--replan`. (6) Cross-mode dependency edges (`T01` ↔ `D01`) rejected by store; `listTasks(set, { modeScope: 'roadmap' })` completely ignores `D01` rows. |
| **Phase 2: Shared `executor.ts`, Gap Analysis & Durable Review Passes** | Extract `src/ralph/executor.ts` (`runTask` with `finalizing_tree_sha` (`commitTreeSha`) + `finalizing_non_protected_tree_sha` (`nonProtectedTreeSha`) + single-tx `done` & review enqueue + `clean` commit handling, controls/budgets, hooks, Slack, protected-safe `isolateFailedWork`, persisted `pre_protected_snapshot_json` mid-task guard, `preReviewMode: auto`, additive `VerifyPlan`). Scope `src/ralph/pivot.ts` by `modeScope` + `allowCrossTaskPivot`. Implement `src/goals/gap.ts` and `src/goals/review.ts`. | **Tests:** (1) Synthesized `D01` runs through full Ralph + Advisor + Verify + exact-tree commit (`commitTreeSha`) without `ROADMAP.md`, keeping tracked `docs/GOALS.md` and `docs/design/**` intact in `HEAD^{tree}`; `preReviewMode: auto` uses `advisor_only` when `plannerRole === advisor.authorRole` and `full` otherwise. (2) **Mid-task protected-doc mutation & persisted snapshot**: editing or staging `GOALS.md`/`docs/design/*.md` during `D01` blocks with `protected_docs_modified` (exit `2`), preserves non-protected code in a checkpoint ref, survives daemon restart via `pre_protected_snapshot_json`, and neither commits, reverts, nor unstages the doc. (3) **Atomic finalization & `clean` commit**: task `done` (`final_commit_tree_sha = commitTreeSha`, `final_non_protected_tree_sha = nonProtectedTreeSha`) and due `review_passes` (`reviewed_tree_sha = nonProtectedTreeSha`) commit in one SQLite transaction; when `commitExactTree` returns `clean` (e.g., `checkpointMode: commit` after slice commits), `review_passes` still records `reviewed_tree_sha = nonProtectedTreeSha` and `effectiveCommitSha = headSha(root)`. (4) **Verification authority**: `verifyProfiles` run strictly *after* global verify (global failure fails task even if profile passes); unknown profile name rejected by schema; `GOALS.md` front matter `verify` runs additively alongside `config.verify.command`; LLM-emitted `symphony-acceptance` blocks inside `spec_markdown` are never executed by daemon. (5) **Strict scorecard validation**: omitted goal, duplicate goal ID, unknown/superseded goal ID, `must` marked `deferred`, or `GOALS_MET` with any non-`met` `must` goal / empty evidence triggers 1× repair retry then halts (`planner_unavailable`). (6) **Durable reviews**: zero-finding `code_review` / `art_pass` persists `review_passes(status='completed', verdict='clean', findings_new=0)` with exact `(reviewed_tree_sha = nonProtectedTreeSha, goals_sha256, design_manifest_sha256)`; `on_ui_touch` records `skipped_not_applicable` on backend-only changes and runs on `.tsx`/`.css` or `[art]` goals; unavailable review LLM halts (`review_unavailable`). (7) Blocked/failed `D01` in `mode_scope='goals'` does not affect `roadmap` scheduling, pivots, or exit code on the same `task_set`. |
| **Phase 3: Goal Loop, Multi-Gate Stop Protocol, Convergence & Crash Recovery** | Implement `src/goals/stop.ts` and `src/goals/loop.ts`. Wire daemon dispatch and crash recovery (`reconcileOrphans` for `mode_scope` tasks, `HEAD^{tree} === finalizing_tree_sha` Git-vs-DB reconciliation + atomic index sync, stale-plan requirement invalidation, and `review_passes` reset to `pending`) in `src/daemon/index.ts`. | **Tests:** (1) End-to-end fixture run: Cycle 1 Gap → `D01` → Code Review (`1 high`) → Cycle 2 Gap (`D02` fix) → Code Review (`clean`, 0 findings) → Cycle 3 `GOALS_MET` → additive verify + `GOALS.md` JSON gates (`diff` checked against immutable `goal_set_state.base_sha`) + Advisor Stop Audit `APPROVED` → exit `0` with `goals_approved_tree_sha = nonProtectedTreeSha` and tracked `docs/GOALS.md` intact in `HEAD`. (2) **Optional goal non-blocking**: `should`/`nice` goal marked `deferred` or `partial` with a failing `verify` or unapproved `human` gate does NOT block `GOALS_MET`; `should`/`nice` goal falsely claimed `met` with a failing gate downgrades `GOALS_MET` → `CONTINUE`. (3) **Stop verification edge cases**: `requireVerificationOnStop: true` refuses `GOALS_MET` when no verify/deterministic gate exists; `requireAdvisorStopApproval: false` still enforces deterministic gates + durable reviews and records `SKIPPED_BY_CONFIG`. (4) **Convergence & post-assessment progress timing**: task #`maxCycles` finishes the last goal → mandatory final Gap Assessment runs and confirms `GOALS_MET` → exit `0`; if work still remains → `onMaxCycles: block` exits `2`; with `maxNoProgressCycles: 1`, a task that fulfills `G01` does **not** prematurely halt because `ProgressVector` is evaluated *after* the subsequent Gap Analysis refreshes `G01: unmet → met`. (5) **Independent stop-attempt caps & anti-oscillation**: repeated failing `GOALS_MET` with zero tasks hits `maxConsecutiveStopAttempts` (exit `2`); A→B→A tree revisit on `nonProtectedTreeSha` immediately blocks (`oscillation_detected`); `maxNoProgressCycles` consecutive tasks changing `HEAD` with unchanged refreshed `ProgressVector` blocks (exit `2`). (6) **Crash recovery, Git-vs-DB finalization & `--replan`**: simulated crash after `commitExactTree` updated `HEAD` (before atomic index swap and before DB finalization) reconciles `HEAD^{tree} === finalizing_tree_sha` → atomically syncs index preserving staged `GOALS.md` edits + marks `D02` `done` + enqueues and runs `review_passes` on `nonProtectedTreeSha` BEFORE Cycle 3 Gap Analysis; crash mid-`code_review` resets `review_passes` to `pending` and finishes it BEFORE planning; normal resume after `GOALS.md` edit invalidates stale `D02` (auto-superseding clean `pending` or blocking dirty `stale_plan_requirements_changed`); `--replan` after `protected_docs_modified` cleanly restores non-protected code while preserving both working AND staged edits on `GOALS.md`/`docs/design/**`. |
| **Phase 4: CLI, TUI, Watch, Doctor, Lint & Docs** | Add `symphony goals`, `--mode`, `--goals`, `--baseline`, `--replan`, goals `--dry-run`, `init/brief --mode goals`, unified `TNN`/`DNN`/`GNN`/`--global` steering & approvals. Update Ink TUI, `watch.ts`, `doctor.ts`, `lint.ts`, `README.md`, and `symphony.config.example.yaml`. | **Tests:** `symphony run --mode goals --dry-run` runs read-only Cycle 1 Gap Analysis with zero worktree mutations; `symphony goals --json` outputs scorecard, `review_passes`, and open `review_findings`; `symphony steer --global` and `steer G01` are consumed by next Gap Analysis; **requirement-bound human approvals**: `symphony approve G01 <criterion>` and `symphony approve --global <criterion>` pass on matching `(nonProtectedTreeSha, evidence_hash, goals_sha256, design_manifest_sha256)` and are **automatically invalidated** when `GOALS.md` or `docs/design/**` changes even though `nonProtectedTreeSha` is unchanged; Ink TUI renders Goal strip, `[gap|rev|art]` badges, and toggles `g` drawer; `doctor` and `lint` pass on a goals-only repo; full `npm run build && npm run typecheck && npm test` green with zero regressions in `roadmap` mode. |
