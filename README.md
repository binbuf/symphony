# Symphony v2

Symphony is a **daemon-first, Ralph-loop + Advisor** task runner. It drives a fresh headless LLM coding
session over a markdown roadmap (`docs/ROADMAP.md`, `docs/tasks/*.md`) while keeping operational state,
learned memory, acceptance evidence, and IPC in a gitignored SQLite database
(`.symphony/symphony.db`).

## Requirements

- **Node.js >= 24.0 LTS** (`node:sqlite` with WAL and **FTS5** compiled in). Symphony fails fast with
  exit code `4` before opening or mutating any database if the runtime lacks `node:sqlite`/FTS5.
- Git on `PATH`.
- One of the supported agent CLIs: `opencode` (2.x), `codex`, `antigravity` (`agy`), `claude`,
  `cursor` (`agent`), `gemini`, or the `fake` fixture provider for tests.

## Install

Build the self-contained esbuild bundle and drop it into a target repository's gitignored `.symphony/`:

```bash
./install.sh /path/to/project      # macOS / Linux
./install.ps1 -Target C:\path\to\project   # Windows PowerShell
```

The installed directory needs **no `node_modules` and no native addons**. For development in this repo:

```bash
npm install
npm run build
npm run typecheck
npm test
```

## Configuration (`symphony.config.yaml`)

Configuration is YAML validated with Zod. Discovery order:

1. `--config <path>`
2. `<projectRoot>/.symphony/symphony.config.yaml` (or `.yml`) — installed target repo
3. `<projectRoot>/symphony.config.yaml` (or `.yml`) — main Symphony repo (gitignored)
4. `~/.config/symphony/config.yaml` — optional global defaults

If only a legacy `.symphony/symphony.config.json` exists, Symphony errors and directs you to
`symphony migrate`.

See [`symphony.config.example.yaml`](symphony.config.example.yaml) for the complete annotated
reference. Key sections:

- **`models`**: semantic roles `workhorse`, `art`, `escalation`, `author`, `advisor`, `utility`.
  Models are validated against each provider's live catalog in `symphony doctor` and at daemon
  startup. An unavailable slug fails loudly with the closest catalog entries — Symphony **never
  silently substitutes** another model.
- **`ralph`**: default execution engine (start/finish boundary manager, tracked subtasks,
  dependency-safe pivots, deterministic anti-thrash stall detection, caps).
- **`advisor`**: read-only Author ↔ Advisor pre-review and post-review with revision-bound
  (`approved_tree_sha`) approvals.
- **`goals`** *(v2.1)*: optional **Goal-Driven Execution Mode** (`execution.mode: goals`). Instead of
  pre-defining `docs/ROADMAP.md` and `docs/tasks/*.md`, author `docs/GOALS.md` + `docs/design/**` and
  let Symphony run a live Gap Analysis before the first task and after every completed task,
  synthesizing bounded dynamic tasks (`D01`, `D02`, …) with durable `code_review` and `art_pass`
  verification and a multi-gate stop protocol.
- **`timeoutCheck`**: non-overlapping read-only LLM health checks with `(session_id, check_seq)`
  verdict fencing and checkpoint-preserving `kill_and_rerun`.
- **`watch`**: critical-event-driven + hourly holistic SQLite digest.
- **`flex`**: explicit spend safety — `onUnavailable` defaults to `wait`, `onMaxWaitExceeded`
  defaults to `block`; standard pricing is only used when explicitly opted in.
- **`execution`, `context`, `verify`, `git`, `limits`, `retry`, `halt`, `ui`, `slack`, `hooks`,
  `paths`, `taskSets`**: clean consolidated blocks.

### Model roles & override precedence

1. CLI flags (`--role`, `--provider`, `--model`, `--model-provider`, `--variant`)
2. Environment variables (`SYMPHONY_ROLE`, `SYMPHONY_PROVIDER`, `SYMPHONY_MODEL`, …)
3. Human-authored task front matter (`role: art`, `provider:`, `model:`, `variant:`)
4. Ralph/Advisor dynamic role assignment
5. Default `models.workhorse`

## Commands

```bash
symphony run [--mode roadmap|goals|auto] [--goals PATH] [--baseline REF] [--replan] [--wait] [--detach|--no-tui] [--foreground] [flags]
symphony start [flags]               # alias: run --detach
symphony attach [--set NAME]         # Ink TUI (q / Ctrl-C detach; S opens Stop menu; g toggles Goals drawer)
symphony stop [--wrap-up] [--force]  # graceful pause at next boundary / wrap up now / force stop
symphony status [--json] [--mode M]  # run/task/goal status + role-level cost attribution
symphony goals [--json] [--findings] # live Goal Scorecard, Gap Analysis history, reviews & open findings
symphony logs [T05|D01]
symphony doctor [--mode M]           # Node>=24 FTS5, git, providers, catalog, read-only, verify
symphony lint [--mode M]
symphony init [--mode roadmap|goals] # scaffold docs/ROADMAP.md or docs/GOALS.md + design/ + YAML config
symphony accept T05|D01 [--note "..."]
symphony approve T05|G01|--global [criterion] [--by "name"] [--note "..."]
symphony attention [--json]
symphony steer T05|D01|G01|--global "note" [--by "name"]
symphony findings ack <key> --by NAME [--set SET]
symphony reset T05|D01 [--revert] | --all
symphony clear-halt
symphony memory search "<query>"
symphony memory notes [--task T05] [--path src/]
symphony memory decisions [--pivots]
symphony memory add --category learning --title "..." --content "..." [--task T05]
symphony memory export [--out docs/SUMMARY.md]
symphony advise <file.md> --out <final.md> [--max-rounds N] [--context a,b]
symphony advise --query "..." --out <doc.md>
symphony migrate [--no-seed]
symphony brief [--mode roadmap|goals]
```

Exit codes: `0` done/paused · `1` unexpected error · `2` blocked/failed · `3` halted ·
`4` usage/preflight · `5` `advise_unconverged`.

## Trusted local goal pilot

This opt-in profile runs dependency-free Node 24 fixtures on a **private Git branch**. It provides operational isolation under the same OS user. Use trusted code only. The pilot accepts the fake provider and runs local commands from the ratified brief. It cannot authorize release, spend on live models, merge, or publish.

Set `execution.profile` to `trusted_local`, create a new named goals set, choose `git.checkpointMode: ref`, and set finite session, active minute, USD and flex limits. Keep lifecycle hooks and Slack disabled. Configure every active role for the fake provider, supply fixtures via `SYMPHONY_FAKE_FIXTURES`, and include a numeric `total_cost_usd` on each result. The fixtures in [the CLI regression](test/pilot-e2e.test.ts) include the configuration, exact companion schema and example command responses.

1. Run `symphony brief --mode goals --set pilot` for the drafting instructions. Keep the version 2 gates in GOALS.md. Put the version 1 GOALS.contract.json in the same directory. Commit the product baseline. Protected planning edits may remain unstaged.
2. Inspect `symphony doctor --set pilot` and `symphony lint --set pilot`. Run `symphony contract check --set pilot` to exercise known good and deliberately faulty local controls. Review every obligation, rejected example, spending limit and omission. Use `symphony contract ratify --set pilot --digest HASH` only for the exact reviewed contract.
3. Run `symphony run --set pilot --foreground` or use `--wait` for the detached daemon. Stop verification runs public examples and held-out variations in separate snapshots. Check the product and artifacts via `symphony status --set pilot` after a pause. A zero exit code can indicate a pause.
4. For a human criterion, inspect the private commit and recorded evidence, then use the exact approval command printed by status. Its digest identifies the candidate, evidence, findings and pending criteria. The local name attributes the decision. It does not authenticate identity. Run the printed resume command. A fully audited candidate can finish with zero remaining sessions. A missing audit consumes remaining allowance and may halt.

Repeat any custom `--config`, `--goals`, provider and budget overrides consistently. A changed contract, protected input, policy or toolchain requires reconciliation. The controller keeps SQLite and logs in the owner checkout. By default durable files live under `~/.symphony/workspaces/<repo-hash>/<workspace-id>/`. Preserve the private branch, frozen inputs, checks and digest-addressed evidence for review. No automatic cleanup or owner-branch update takes place.

### Runtime and media checks

The opt-in `ui.confirmation` scenario serves the candidate's self-contained `confirmation.html` in Chromium. Install dev dependencies from the lockfile and provide absolute paths in `SYMPHONY_CHROMIUM`, `SYMPHONY_FFMPEG`, `SYMPHONY_FFPROBE` and `PLAYWRIGHT_BROWSERS_PATH` (including Playwright recorder ffmpeg-1013). Use only trusted products with `trusted_local`. Configure `goals.artPass.requiredModalities: [image, audio, video]` and a separate fake reviewer model `fixture-media`. See the [fixture](test/pilot-e2e.test.ts) for transport and [sample page](src/journey.ts) for the expected controls, local storage and inline WAV. The fixture exercises delivery. Leave creative quality with a named human gate.

The browser checks offline retry, persistence on reload, playback events, focus, mute, reduced motion and serious accessibility violations. Review both screenshots, silent video, separate cue, measurements and trace in digest-addressed evidence. The video does not record the audio mix. Browser scratch uses a short temporary path before verified copying. An unavailable tool leaves runtime quality unassessed.

Pilot auditors must cover every ratified scenario using the [scenario audit schema](src/pilot/audit.ts). Use the commands grouped by owner in status. Partial approval keeps the same digest. To retire the entire candidate, replace `approve` with `reject` on an outstanding decision. Stale evidence cannot authorize delivery. A changed contract or obsolete receipt may require a fresh named set.

### Windows isolated fixture pilot

Set `execution.profile` to `windows_appcontainer` for the same workflow on Windows x64 with Node 24 and the .NET Framework 4 compiler. Use the built distribution from a trusted location. The trusted controller owns the checkout, Git installation and settings, configuration, evaluator code, registry, evidence and SQLite database. Start with a reviewed baseline without secrets, hooks, submodules or Git attributes. Keep both `SYMPHONY_FAKE_FIXTURES` and `SYMPHONY_OPERATOR_KEYS` at absolute paths outside the project and workspace roots.

Workers replay external fixtures in fresh capability-free AppContainers. Only successful declared regular-file writes are copied into the private worktree. Shell and delete tools are disabled. Candidate commands must be `node relative-script.cjs` or `node relative-script.js`. Checks run on staged product files with a separate writable directory per process. The CSV and greet evaluators run their predicates in the controller. Each invocation has a one-process, 512 MiB Job Object and restricted Node permissions. Missing isolation prevents dispatch. This backend has no live model route, browser, native extensions, package installation or visual inspection. It has no disk quota. Use a dedicated test machine and review evidence independently before relying on it for hostile workloads.

The registry is a JSON object mapping named operators to Ed25519 public keys in PEM SPKI format. Each registered key may ratify a contract. Each human gate additionally requires its named approver. The registry bytes are bound to the contract. Keep private keys and signing software on a separate trusted device. Review the output of `contract check` or `status` before signing.

1. Create a JSON object called `payload` with string fields `repo` (the printed repository hash), `taskSet`, `purpose`, `workspace`, `digest`, `scope`, `criterion`, `principal`, and `nonce` (16 random bytes in lowercase hex). Add integer `issued` and `expires` UTC epoch milliseconds with a positive validity window of at most 15 minutes.
2. For ratification use `ratify`, `unbound`, the checked digest, `contract`, and `v1` for purpose, workspace, digest, scope and criterion respectively. For approval use `approve`, the workspace ID, candidate digest, goal ID (or `__goals_global__`) and criterion ID from status. For rejection use the same fields with purpose `reject` and sign a fresh decision.
3. Sign the UTF-8 bytes of `JSON.stringify(["symphony.operator.v1",repo,taskSet,purpose,workspace,digest,scope,criterion,principal,issued,expires,nonce])`. Return a JSON object containing `payload` and the padded base64 `signature`. Add `--by PRINCIPAL --decision-file ABSOLUTE_PATH` to the corresponding ratify or approval command. Use a fresh nonce for every decision.

The [signed Windows example](test/hardened-pilot.test.ts) uses disposable keys to exercise the entire exchange. A signature authorizes only that decision. Publication, deployment and spending remain separate.

## Always-headless daemon & attach-only TUI

Every run is a detached headless daemon with an atomic single-checkout lock
(`.symphony/daemon.lock`, `O_CREAT | O_EXCL`). Multiple task sets cannot race on the same checkout;
a second launcher exits `4` naming the live `runId`, `pid`, and `taskSet`. A **live PID lock is never
auto-reclaimed**, even if its heartbeat looks stale. A confirmed-dead PID (`ESRCH`) is recovered
under a serialized `.symphony/daemon.recovery.lock` with ownership revalidation, then orphaned
sessions/process trees are reconciled without burning an attempt. If either lock is malformed
or process termination cannot be confirmed, startup stops before launching another worker.

`symphony run` waits for the daemon's startup acknowledgement (up to 5 seconds, configurable via
`SYMPHONY_ACK_TIMEOUT_MS`), then attaches the Ink TUI on a TTY, waits with `--wait` (propagating the
daemon's exact exit code), or prints PID/run/attach/stop instructions with `--detach`/`--no-tui`.
The TUI is **attach-only**: `q`, `Ctrl-C`, or closing the terminal detaches the client while the
daemon and active LLM session continue. Stopping requires explicit intent (`S` Stop menu or
`symphony stop`).

Both `symphony attach` and the interactive view opened by `symphony run` follow
daemon restarts automatically. During a restart the previous run stays visible
until the next run registers. The view then switches to the new live output and
closes any open Stop menu. Use `--set NAME` to follow only that task set.

The TUI header shows the **Quit mode** for the attached run, including requests made from
another terminal. It distinguishes queued requests, active requests and completed stops.

| Stop menu | CLI | What happens |
|---|---|---|
| `S` then `1` | `symphony stop` | Pause at the next safe boundary. Let the current slice finish verification and checkpoint successful work. Pause between planning, review or audit steps. |
| `S` then `2` | `symphony stop --wrap-up` | Interrupt current work and pause. Save unfinished task edits in a private Git checkpoint without advancing the branch or approving the task. |
| `S` then `3` | `symphony stop --force` | Terminate active workers and checks immediately. Skip the wrap-up checkpoint and stop the daemon. Partial edits may remain in the worktree. |

Press `p` to request or cancel a boundary pause while the run is active. You can escalate
to wrap-up or force-stop. Once interruption begins, it cannot be cancelled. A paused run
exits the daemon. Start `symphony run` again with the same task set to resume. Interrupted
work does not consume a failed task attempt. Required verification and reviews still apply.
If a daemon cannot process a force request, the client checks lock ownership again before
terminating its process tree. The next run performs crash recovery in that case.

Run-scoped control commands and live stream events live in SQLite (`control_queue`, `events`).
A new daemon expires stale commands targeting a dead run.

## Reading live progress

Standard runs write progress to the daemon log, the configured project log and
the attach view. Press `f` to switch from all events to progress. The header
keeps the latest update visible while tool output scrolls. Selecting a parent
also shows its children. Completed subtask counts exclude superseded work.

```yaml
logging:
  level: progress
  heartbeatSeconds: 60
  showAgentActivity: true
  streamVerification: true
  showResourceUsage: true
```

These are the defaults. `quiet` suppresses routine progress but keeps the
existing session logs and failures. `verbose` allows more frequent activity
updates. Set `heartbeatSeconds` to zero to disable periodic messages.

Each heartbeat reports the foreground phase, elapsed time and time left.
Activity comes from agent events, verifier output or sampled process activity.
An interval without observed activity shows **Quiet**. Five such intervals
and at least five minutes of silence show **Possible stall**. This is advisory.
Existing timeout and stop policies still control the worker. Sampling uses
local OS tools and reports the cumulative CPU seconds and summed resident
memory of currently living processes. Child processes can exit between samples.
On Windows the sampler can also identify a running Godot validator.

Verification progress recognizes bracketed results such as `[passed ] smoke`
and reports test output as it arrives. Buffered tools can delay individual
results until exit. A command may succeed while a device check remains blocked.
The progress feed uses tool categories and short file names. Raw commands,
model replies and full check output stay out of activity summaries. No extra
model calls are needed. Isolated pilots keep their separate evidence workflow.

## Ralph loop, Advisor mode & read-only enforcement

Each execution session runs in a fresh context window. The read-only **Ralph Boundary Manager**
manages start/finish boundaries, bounded slices, tracked subtasks (`T05.1`, …), DAG-safe pivots for
pending tasks only, and SQLite knowledge notes/handoffs. Context Packs are assembled just in time
from SQLite (`decisions`, `knowledge_notes`, `steering`) under `context.memoryBudgetChars`.

**Advisor mode** pairs an Author LLM with a read-only Advisor LLM for pre-execution plan review
(requiring Author `SATISFIED` and Advisor `APPROVED` on the same draft hash)
and post-execution verification. Post-review diffs `taskBaseSha..candidateTree` (in `checkpointMode: ref`
this is the checkpoint ref tree, never an empty `..HEAD`), binds approval to `approved_tree_sha`, and
invalidates approval if any file or ref drifts before final commit. Control decisions use one
strict JSON object, optionally inside a single whole-message JSON fence. A malformed decision
or inconsistent review gets at most one read-only correction. Unambiguous
legacy terminal verdicts are accepted during migration. Invalid timeout advice never kills a worker.

With `execution.onBlocked: continue`, Symphony saves unsuccessful work under
`refs/symphony/checkpoints/` and restores the checkout before starting a different task.
The SQLite handoff note records the recovery ref. A retry takes a fresh snapshot of the
current worktree and index. Execution prompts forbid agent-created commits, but if a worker
committed its work on the expected branch, failed-work isolation captures that commit in the
failed-work checkpoint and rewinds the branch to the pre-task baseline so nothing is lost.
If the branch changed, HEAD moved in a way the failed-work checkpoint does not capture, or
Git cannot preserve the work, Symphony halts instead of restoring an unsafe snapshot.

Every auxiliary session (`ralph_start`, `ralph_end`, `author_review`, `advisor_pre`, `advisor_post`,
`timeout_check`, `watch`, `symphony advise`) is enforced **read-only, fail-closed**:

- Codex uses `codex --ask-for-approval never exec --sandbox read-only`
- OpenCode: `--standalone` with `OPENCODE_CONFIG_CONTENT` denying `edit`, `write`, `patch`, `bash`
- Claude: read-only permission mode with mutating tools disallowed
- Antigravity: read-only sandbox flags (never `--dangerously-skip-permissions`)
- Fake/test double: evidence-only prompt with tools disabled
- Providers with no enforceable read-only mode (e.g. Cursor/Gemini by default) cause `symphony doctor`
  and daemon startup to **fail closed with exit 4** when configured for an auxiliary role.

### `symphony advise`

Standalone refinement loop for proposals/RFCs/queries — no `ROADMAP.md`, no `init`, no daemon.
Author and Advisor must both report `SATISFIED` on the **exact same draft SHA-256** before `--out` is
written (atomically, with an in-place backup). If `--max-rounds` is exhausted without agreement,
`--out` is left untouched, the latest draft + open disagreements are written to
`.symphony/runs/advise-<stamp>/unresolved-draft.md`, and Symphony exits `5`.

For a file, the Advisor reviews first and the Author must explicitly confirm the full digest or
provide a changed draft. A query always starts with an Author draft. A model failure or a second
invalid response halts with exit 3. A transcript must be separate from both documents.
Approval covers the exact UTF-8 text written, including line endings.

### Proposal review and human decisions

Proposal review has a soft limit of 3 rounds (`advisor.preSoftLimit`) and a hard limit of 6
(`advisor.maxPreRounds`, or the explicit standalone `--max-rounds`). Starting at the soft limit,
the Advisor receives a stable-ID reminder. Each extension requires a new draft and fewer
blockers. One shrinking round may introduce one regression for the Author to repair.
Repeated drafts, a flat or growing count at the limit, or further new issues go to the operator.
Approval always requires agreement
on the same bytes. A saved turn can replay only for its exact request chain and review context.
A new standalone invocation starts a new discussion. A goals-mode impasse pauses for steering.
Inspect the stored review, then use `symphony steer D01 "decision"` and resume with `--retry`.
Never use a retry as a substitute for satisfying a failed check.

Post-review remediation and subsequent review-fix tasks each default to 2 ordinary attempts
and a maximum of 5. Use `advisor.postSoftLimit` and `advisor.maxPostRejections` for the
former, `goals.reviewFixSoftLimit` and `goals.maxReviewFixCycles` for the latter.
Extensions require fewer blockers. Post-review also requires a new candidate and stable
finding IDs. Explicit run, task, session and timeout limits still apply. Changing the
proposal cannot remove human-authored roadmap requirements, goals, steering or verification.

Standard runs with Advisor post-review default to 13 writable sessions and 13 subtasks.
`ralph.postReviewReserve: 5` holds five slots in each limit, leaving eight for planned work.
Each permitted remediation releases one slot. A rejection past the soft limit still needs
measurable progress. Run limits, timeouts and explicit task caps remain binding.
Setting either task cap in YAML opts out of the reserve unless you also set
`postReviewReserve`. Keep it below both caps. An explicit `--max-iterations` controls the
session ceiling directly. Private workspace budgets remain separate.

### Disputed findings during execution

`advisor.adjudication.enabled` defaults to true. `maxRebuttals` accepts 0 or 1 and defaults to 1.
Set either the switch to false or the cap to 0 to disable new execution challenges. Existing
review switches, design iteration limits and mandatory acceptance rules still apply.
A structured blocker can trigger one read-only Author assessment and one reconsideration by
the original reviewer. Both turns share the existing budgets. Each invalid response permits one
format correction. Approved work and ordinary nonblocking feedback cost no extra turns.
The Author and reviewing role need distinct effective provider/model routes for a challenge.
If those routes coincide, the original gate result stands. Check `symphony doctor` for the main pair.

For partial post-review diffs in standard mode, both participants with read-only repository
tools can inspect the changed files in the exact Git candidate. Source citations identify
the path, tree, blob and line range. Symphony checks these against regular text files in
the changed-file manifest, including omitted files. It rejects excluded paths, stale objects
and invalid ranges. Evidence-only providers receive no repository access.

Disputes are stored in SQLite. Restart with the original policy, evidence and workspace.
An uncertain launch halts for inspection instead of spending another turn. A withdrawal needs
an independent countercheck on the current evidence. It is recorded separately from a fix
and cannot suppress a later regression. Deterministic failures and named human decisions
remain binding. See [offline evaluation](docs/evaluation.md) for the local controls.

## Goal-Driven Execution Mode (`execution.mode: goals`)

When you want Symphony to plan and iterate directly from design docs and high-level goals rather than
a pre-defined task list, initialize or configure Goal-Driven Mode:

```bash
symphony init --mode goals
symphony doctor
symphony run
symphony goals          # inspect live Goal Scorecard, Gap Analysis history, reviews & open findings
```

How it works:

1. **Human-owned protected documents**: `docs/GOALS.md`, `docs/design/**`, and any configured
   `goals.designDocs` (and `GOALS.md` front matter `designDocs`) paths are strictly human-authored. Symphony never mutates them, never stages or commits operator
   edits to them, and never overwrites working or staged edits during checkpoint restore (recovery uses
   a lock-first atomic index swap that preserves protected index entries). If you edit protected docs
   mid-task, Symphony checkpoints the interrupted code and blocks cleanly until you run
   `symphony run --replan`.
2. **Live Gap Analysis**: Before the first task and after every completed task (plus a mandatory final
   assessment after the last permitted task), a read-only planner inspects the repo, `docs/GOALS.md`,
   design specs, SQLite memory, and open review findings. It emits a strict 1:1 assessment of every
   active goal and either synthesizes the single highest-leverage dynamic task (`D01`, `D02`, …,
   archived under gitignored `.symphony/runs/tasks/D01.md` and SQLite `tasks.spec_markdown`) or
   proposes `GOALS_MET`. Nested subsections can supply the text for Goal, Scope and
   Done when. Headings alone do not count. The planner gets one read-only correction.
   For isolated errors in task text, Symphony retains the original decision, replaces
   only the invalid fields and validates the whole result again. Invalid JSON and
   inconsistent decisions still require a complete corrected response.
3. **Shared Ralph + Advisor execution & additive verification**: Synthesized tasks run through the
   same Ralph + Advisor pipeline (`preReviewMode: auto` uses `advisor_only` when the planner is
   already the Author role, or `full` otherwise). Task verification is strictly **additive** over
   human-authored baseline commands and allowlisted `verify.profiles` — planner-generated tasks can
   never weaken or inject arbitrary verification shell commands. By default each intermediate subtask and
   `continue` slice runs the baseline. Use `done` for a finished subtask even if siblings remain.
   The last subtask or unsplit task runs the baseline and all selected profiles before review.
   If a boundary promotes a continuation, Symphony runs the full plan before review there too.
   In standard goals mode, operators may set `verify.intermediateCommand` to a faster
   check for a finished child with another child pending. This requires an explicit
   `verify.command` and no goals front-matter check. Continuations, blocked work,
   unsplit tasks and the last child retain the usual verification. A failed check
   stops advancement. A successful lightweight check permits a child checkpoint
   (including a commit if configured) without issuing a verification receipt for
   that child or its parent. The last child and parent still require the full
   plan. Schedule independent assessment of stable candidate evidence
   before optional qualification. Workers still run required project checks.
   Controller checks never rely on worker claims.
   A repair counts toward the task session limit, uses `verify.repairTimeoutMin` and restarts
   all checks for that stage. Work without checks is
   `unverified`. Completed tasks' selected profiles remain required at stop for that goals revision.
4. **Durable quality reviews**: Separate read-only `code_review` (default `every_task`) and `art_pass`
   (default `on_ui_touch`, fail-closed read-only) passes are scheduled atomically with task completion
   in SQLite (`review_passes` + `review_findings`) and drained after any crash before planning another
   task. The default art reviewer is `advisor`. Use a different provider/model identity from the
   producer. Source review cannot certify final visual or audio quality.
5. **Multi-Gate Stop Protocol & convergence**: `GOALS_MET` succeeds only when all `must` goals are
   explicitly `met` with evidence, deterministic verification and `GOALS.md` `version: 2` JSON
   acceptance gates pass (with batched human approvals bound to `(nonProtectedTreeSha, evidenceHash,
   goalsSha256, designManifestSha256)` via `symphony approve G01 <criterion>` / `--global`), required
   holistic reviews cover the current tree from the goal set baseline with zero open blocking
   findings, and the read-only Advisor
   Stop Audit returns `APPROVED`. Regression-aware semantic progress (`ProgressVector`), A→B→A tree
   oscillation, independent stop-attempt caps, and provider-independent execution ceilings
   (`limits.maxSessionsPerRun`, `limits.maxTokensPerRun` for unmetered providers such as Codex)
   prevent runaway loops.

After upgrading, old review rows with unknown scope cannot cover a release. Approval evidence now
includes gate policy, evaluator, metrics and artifact digests. Re-evaluate and sign again when an
older receipt no longer matches.

### Progress within a goal

Standard mode can run a trusted, read-only project check before each assessment. For example,

```yaml
goals:
  progressProbe: node tools/verified-items.js
  calibration:
    item: reference-approved-for-review
    approver: design-lead
    manifest: build/reference/manifest.json
```

The probe exits zero and writes only JSON such as `{"verified":["import/a","import/b"]}`.
Use stable, unique IDs derived from reproducible tests. Never use timestamps, build numbers,
a worker's self-reported checklist or generated prose. A new ID counts once. Missing IDs
are regressions and block final sign-off until restored. The probe never replaces verification.
Without a probe, a new tree delivered by a completed task with verification and clean independent
review on that same revision can count toward a partial goal. Revisited trees, self-review
and extra prose do not reset stagnation. Use a probe for stronger domain-specific guarantees.

Optional `calibration` pauses planning the first time its item is verified and blocking
findings are clear. Specify what should be completed first in the project's protected goals.
The operator inspects the reference and runs `symphony approve --global calibration --by design-lead`.
A fixed reference is checked against its own recorded revision, manifest and hashed files.
Later work and unrelated configuration changes preserve approval. Changing the item,
reference, goals or protected design invalidates it. The configured approver still applies.
Missing or malformed evidence pauses the run for repair. Older configuration-bound receipts
require a fresh approval. Final captures must still match the current candidate.
Keep the reference available. Use a separate manifest for the evolving final candidate.

### Reassess a disproven approach

Standard goal runs can opt in with `goals.onApproachBlocked: reassess`.
Keep `execution.onBlocked: stop`, Ralph, Advisor and proposal review enabled. The default
leaves existing stop and continue policies in control. Roadmap and private workspace
runs do not use this path. Set distinct author and advisor routes with adjudication
enabled for one bounded rebuttal.

Only an explicit worker block with passing slice checks is eligible. Ralph End may
propose a method rejection or missing input with evidence files, unchanged tracked
inputs and a falsifiable resume condition. Use relative regular files, up to 16 paths
and 128 MiB per list. Keep private evidence in durable ignored storage. Checkpoints
do not archive ignored files. The controller hashes files locally. The advisor must
confirm the conclusion before isolation. A veto leaves the checkout in place and
records the objection for the operator. Ordinary failed checks, unavailable tools,
limits and safety stops never gain approval from this mechanism.

After approval the controller journals the checkpoint before restoring the last safe
baseline. It supersedes the old plan and unfinished children together. The planner
can select another eligible task or propose a distinct method against current HEAD.
Prior commits remain. No goal or acceptance requirement is waived. A diagnostic
report change or unrelated commit cannot reopen a rejected method. Changed tracked
inputs, changed requirements or fresh one-time global or goal steering can justify
reconsideration. An empty input list gives no automatic input-based retry.
Use `symphony status` for conditions and the pending handoff when no eligible work
remains. Interrupted reviews and restores keep their journal entry. For changed
inputs, inspect the branch and checkpoint listed in the pending review card.
Resume with the original inputs or use `symphony run --mode goals --replan` to
abandon the pending review and supersede its unfinished tasks. This saves dirty
code and staged content in separate Git refs, preserves protected planning edits
and invalidates the related dispute. After isolation starts, the recorded checkpoint
must still match before replanning. Keep the original ref for inspection.

### Plan toward an owner decision

Set `calibration.focusGoals` to a nonempty list of active goal IDs to prioritize the earliest
representative outcome. While the reference is pending, each proposed task needs a
`milestone` with a route, its practical impact and an observable result. Delivery targets
a listed goal. A prerequisite explains the dependency. A repair names an open blocker.
Independent fallback requires all focus goals to be blocked. Unrelated findings stay
open and still prevent approval. The daemon logs the selected route and expected result.
Repeated work without measured gains pauses for owner review at the configured limits.
After a milestone progress hold, a new one-time global steer permits a fresh approach.
Review repair caps and required approvals still apply.

For several references, add `calibration.following` as an ordered list of rules with
distinct item IDs (see the example YAML). Each rule has its own evidence and optional
approver. Keep earlier evidence in the probe. Follow the item-specific command on the
pending review card, e.g. `symphony approve --global calibration/first/reference --by design-lead`.
By default only the first outstanding reference is eligible. Resume with `symphony run --mode goals`
without a one-task cap for continuous work through bounded repairs. Explicit task, cycle
and operator limits still apply. A milestone records an operator decision, never a release.

To review related references in one sitting, put `waitFor: [second/reference]`
on the first rule and list the peer immediately after it in `following`. Multiple
peers must appear in the listed order. Groups cannot overlap or nest. Have the probe
report every verified ID independently, even before the others are ready. The first
missing rule sets the focus. When all are verified and blocking findings are clear,
one card lists the evidence and a separate approval command for each outstanding
decision. Run each applicable command before resuming. Losing a peer on a later
probe retires the outstanding group request. Existing valid individual decisions
remain attached to their references.

Set `goals.requireReviewImpact: true` to require an `impact` description (12–1000 characters)
for each new blocking code or art finding and each blocking Advisor post-review finding.
Describe the affected outcome and the decision that cannot proceed. Existing findings
retain their classification and must still be independently resolved.

In goal mode, a repair completing all selected checks on the same candidate in the
current task can proceed directly to review. Changed inputs, deferred profiles and fresh
review entry still require verification. Final acceptance checks remain separate.

### Bound the work before an owner decision

For a stricter boundary, add `checkpoint` to the active calibration rule.
Use stable, project-defined outcome IDs. Put the primary user outcome first.

```yaml
goals:
  progressProbe: node tools/verified-items.js
  calibration:
    item: import/reference
    focusGoals: [G01, G02]
    checkpoint:
      required: [import/reopen, import/recover]
      maxStalledTasks: 2
```

The probe must check current evidence for each outcome, including applicable
dependencies, reviews and revisions. Report each verified ID independently.
For example, `{"verified":["import/reopen"]}` credits one outcome. Approval
requires both listed IDs and `import/reference` together, the configured
reference evidence and no blocking findings. A later probe retires the pending
request before rechecking. The required list is bound into the approval hash.
Changing it requires a new decision. Use distinct outcome IDs across rules.

Each plan must name the active checkpoint, an outstanding outcome, a route,
an observable result and a decisive check in `disproof`. Only `experiment`
requires a `hypothesis`. Use `prerequisite` for a dependency and `partial`
for an increment. Except for repairs, all targeted goals must appear in
`focusGoals`. Include necessary cross-cutting goals there.
When no outcomes remain, target the item itself for packaging. `submit` requires
all outcomes and no blockers. `repair` targets the item and an open blocker.
A repair can address a blocker on any active goal, including a different
group member, before or after verification. For a finding without a goal,
use `goalIds: []`, the matching `code_review` or `art_pass` origin and the
finding key as `gapKey`. Keep the repair limited to the cited blocker.
A supporting component can be used in a check. Work on a separate deliverable
must wait. The controller checks IDs. Reviewers still need to check that the
proposed work actually serves the named outcome. If no authorized work
remains, request direction with `blocked` and global scope.

An optional `checkpoint.setupBudget` (default zero) allows a bounded number of
completed `prerequisite` tasks without new outcomes to leave the stall count
unchanged. For example, set it to 1 to allow one baseline assessment before
charging subsequent setup work. Blocked and abandoned attempts receive no
allowance. An actual gain resets stalls without spending setup allowance.
The allowance is per checkpoint across restarts and steering, with no retroactive
credit for older selections. Attempts, elapsed session time and global limits still apply.

The budget counts selected parent tasks per checkpoint. Each new required
outcome or eligible submission earns credit once. Repeated evidence, renamed
tasks, unrelated progress, pivots and restarts do not restore credit. The log
reports summed recorded task and child session seconds, excluding unattributed
time. Goals or design revisions start a new assessment history. Existing global
caps still apply. At the limit, the controller pauses before another planning
session. A one-time global steer permits a fresh approach. It cannot approve
anything. With `waitFor`, use a checkpoint on each peer you want guarded.
The first missing item remains the focus. The group still needs separate
decisions. Omit `checkpoint` to retain the original routing and budget rules.

### Review quality and evidence

Reviewers classify violated requirements as `mandatory_defect` (always blocking), observable
issues as `material_defect` (configured severity threshold) and optional aesthetic choices as
`subjective_judgment` (medium or low, queued for the owner in `symphony goals`). Existing
defects cannot be silently downgraded. A disputed art finding upheld against an explicit
preference objection pauses for human judgment, with the original blocker still open.
When automated checks and required reviews pass, pending human decisions produce a
`paused` run with exit 0, never a completed run. They consume no rejection attempts.
Check the run status and use the printed approval commands. A fresh resume verifies again.

Task post-review checks the approved contract and regressions. A structured rejection
consisting only of preferences requires a corrected response. Preferences stay out of
subsequent review queues and agent memory packs. List them with `symphony goals` and
use the displayed key, for example `symphony findings ack art_pass:tone --by design-lead`
or `symphony findings ack post:42 --by design-lead`. Acknowledgment records a decision.
It cannot close defects or satisfy approval gates.

In standard goals mode, `symphony status` links to `.symphony/PENDING_REVIEW.md` on
calibration, proposal or post-review impasse, art dispute, review repair limit and final
approval pauses. Named task sets have separate suffixed files. The card summarizes the
decision, available checks, matching evidence and commands. It is refreshed on pause and
cleared on resume. Editing it has no effect on approvals.

Calibration and final approval cards show up to ten open owner choices from independent
reviews and task post-review. Choices from the reference revisions appear first, followed
by those from tasks with shared goals. Check the originating task and tree before applying
an earlier observation. Use `symphony goals --findings` for the full list. Art reviewers describe
the effect in ordinary use and the limits of the supplied evidence. Optional polish alone
does not justify a repair.

For standard-mode review of artifacts outside Git, configure `goals.artPass`. Example

```yaml
goals:
  artPass:
    enabled: true
    cadence: every_task
    captureManifest: build/final/manifest.json
    taskCaptureManifest: build/reviews/{task}/manifest.json
    requiredModalities: [image]
```

The final manifest is required at stop. The optional per-task template attaches a matching
manifest when present. An absent per-task package leaves a source-only review.
An invalid first package creates a mandatory finding. Submit a corrected package with
the repair task for independent review. A missing, stale or invalid final package returns
to planning with a repair note. During recovery, changed evidence on an already bound
review stops that review. Omit
`requiredModalities` to bind artifacts to human approval without sending them to the model.
**Setting required modalities authorizes sending those files and the manifest metadata to
the configured reviewer and eligible dispute participants.** Keep sensitive data out of them.
Codex uses native PNG input. Antigravity requires successful correlated read_file events
in its stream. Unsupported providers, modalities, missing observations and stale evidence
fail closed. The synthetic pilot's audio/video capabilities do not imply real provider support.

All Antigravity sessions use `stream-json`. Symphony logs each completed response
step and uses the last nonempty one as the answer when the steps reproduce the
provider's whole response. Otherwise the aggregate must stand on its own.
An incomplete stream cannot certify a review.

After a `review_unavailable` halt, restart in goals mode. Before planning, Symphony
reissues unfinished task reviews for the same task set, candidate tree, goals and
design. Use `--retry` for an unfinished review after other failures. The original
failure remains in the audit history and the replacement inherits its capture
binding. A changed capture stops the retry. A recorded verdict or an invalid
initial capture package is never retried by this recovery step.

In a standard goal run use `symphony capture-tree` after the final source and ledger
edits to obtain the revision for the manifest. Pass the same task set, goals and config
overrides as the run. Check it again after capturing. This command uses a temporary
index and grants no approval.

Use this manifest structure with actual hashes and measurements

```json
{
  "version": 1,
  "revision": "<non-protected Git tree SHA>",
  "settings": {"viewport": [1280, 720], "camera": "reference"},
  "measurements": {"frameTimeP95Ms": 12.4},
  "artifacts": [
    {"artifactId":"after","file":"after.png","sha256":"<64 lowercase hex digits>","modality":"image","mimeType":"image/png"}
  ]
}
```

Use project-relative manifest paths, and relative file names below the manifest directory.
Keep the manifest and media out of the candidate tree. No symlinks, hardlinks or parent traversal.
The review sample in `artifacts` allows up to 40 files and 24 MiB total. Use PNG, WAV,
WebM or PDF. Include positive `durationMs` for audio and video. For larger collections add
`"localEvidence":[{"file":"full/session.mov","sha256":"<64 lowercase hex digits>"}]`
to the same manifest. Symphony streams and checks these files locally. They are bound to
the receipt and excluded from provider delivery. The JSON limit is 4 MiB and each manifest
can reference up to 10,000 local files.
Changing any file, metadata or revision requires fresh review. The approval command checks
the current manifest against the pending stop. A source-only verdict cannot certify an
unseen capture. A review package never overrides failed tests or final human gates.

The inline diff limit is 60,000 characters for Advisor post-review and 50,000 for code and art
passes. Above that limit, a reviewer with read-only repository access receives an excerpt and a
complete file manifest marking partial and omitted changes for inspection. Evidence-only review
stops if the complete diff will not fit. All reviews stop if Git cannot produce the diff.

Roadmap mode (`execution.mode: roadmap`, the default) remains fully isolated by `mode_scope`.

## `timeoutCheck` & `watch`

`timeoutCheck` runs at `initialDelayMin` then every `intervalMin`, bounded by `hardTimeoutMin`.
Checks never overlap and verdicts are fenced by `(session_id, check_seq)`. Malformed, timed-out, or
failed check sessions are `inconclusive` and never kill execution (two consecutive inconclusive
checks raise a watch alert). `kill_and_rerun` checkpoints dirty work, kills the full process tree,
awaits full exit and closed stdio pipes before spawning a rerun, and records a `timeout_diagnosis`
note in SQLite (bounded by `maxRerunsOnKill`). Both `block` and `kill_and_rerun` require a
successful checkpoint before stopping execution. Windows uses PowerShell's `Get-CimInstance`
to identify descendants and checks their exit after `taskkill /T /F`. An unverified
shutdown prevents another attempt.

`watch` fires on critical SQLite events (errors, halts, blocks, timeout kills, repeated failures,
pivots) with a cooldown debounce, and otherwise every `intervalMin` (default 60) with a holistic
read-only principal-engineer digest backed by SQLite. Each digest uses a utility session
even when Slack is disabled. To keep manual Watch (`w`) while suppressing interval and
critical-event sessions, create `.symphony/WATCH_MANUAL` in the project. Remove it to
restore automatic digests. The daemon checks for the file on each trigger. Ordinary logs,
heartbeats and timeout checks are independent of Watch.

## Continuity and progress

Use `symphony status --json` or `symphony goals --markdown` to inspect the last recorded assessment, criterion evidence, outstanding decisions and prior approvals. The TUI reads stored observations. A matching revision alone cannot certify delivery. Recheck the candidate receipt before using an output.

For ordinary runs, `symphony steer G01 "Keep the public API" --duration until_resolved` leaves guidance active. The default is `once`. Use `project` with `--global` to retain a project constraint. List steering without message text, then use `symphony steer G01 --resolve ID`. Guidance is scoped to its task set. Share facts across modes explicitly with `symphony memory add --project`. Memory search and export include historical observations. Prompt retrieval filters superseded and retired notes. New worker reports supersede
earlier progress, verification and handoff snapshots for that task and mode. Prompt packs
collapse repeated facts and reserve space for the repository map and memory commands
after active constraints. A verified item with required checks and reviews complete yields
priority to unfinished work unless a regression, unmet requirement or owner direction
justifies reopening it.

Roadmap imports compare human requirements and current dependencies with the previous import. Changed contracts reopen dependent tasks and record prior acceptance in decisions. A competing pivot or deleted task pauses reconciliation. Preserve history while reconciling the human task and dependencies. Missed completion markers are retried at the next import.

Prompt and transcript expiry are separate opt-ins under `limits.promptRetentionDays` and `limits.transcriptRetentionDays`. Zero retains them. Scope is completed session files with exact recorded names in the active run directory. Store evidence and private workspaces separately and preserve them for the lifetime of an approval. Redaction covers common token patterns only. Keep secrets out of briefs, product files and logs and restrict access to controller storage.

## Offline evaluation

Use `npm run evaluate --silent -- replay` in this source checkout for the frozen controller checks. The [evaluation guide](docs/evaluation.md) covers decision packets, shadow counts, randomized trial plans, blind grading and guardrails. These local tools cannot spend money or start live runs. Keep per-task review enabled until independent trials support a change.

## SQLite memory & context

`.symphony/symphony.db` uses Node's built-in `node:sqlite` in WAL mode with versioned migrations
(`schema_migrations` + `PRAGMA user_version`), explicit FTS5 tables and synchronization triggers
(`knowledge_fts`, `decisions_fts`), and automatic `'rebuild'` during migration. Stream events are
pruned by `limits.streamRetentionDays` / `limits.maxStreamRows`; milestone events are retained.
`PRAGMA wal_checkpoint(TRUNCATE)` runs on clean daemon exit.

SQLite schema version 20 adds the goal_reassessments journal and retires unfinished descendants of superseded goal tasks. Version 19 added finding classifications and the proposal_turns journal. Back up a stopped installation before downgrading.

- Execution uses `runs`, `tasks`, `task_dependencies`, `sessions`, `events`, `control_queue`, and `roadmap_imports`.
- Planning and memory use `goal_set_state`, `goals`, `gap_assessments`, `goal_handoffs`, `knowledge_notes`, `decisions`, and `steering`.
- Reviews and acceptance use `review_passes`, `review_findings`, `media_inspections`, `gate_results`, and `approvals`.
- Advisor deliberation uses `advisor_disputes` for decisions, `advisor_turns` for reserved calls and replies, `advisor_finding_events` for immutable history, and `advisor_task_epochs` to distinguish reused task IDs.
- Pilots use `workspaces`, `pilot_reservations`, `pilot_attempts`, `pilot_contracts`, `pilot_ratifications`, `pilot_stops`, `pilot_decisions`, and `operator_decisions`.
- Schema history and search use `schema_migrations`, `knowledge_fts`, and `decisions_fts`.

## Deterministic acceptance gates

`symphony-acceptance` fenced blocks support `verify`, `diff`, `metric`, shell-backed
`visual-regression`/`visual-layout`, and revision-bound `human` approvals (`symphony approve`). Gate
results and approvals live in SQLite; approvals are bound to the exact worktree tree hash and
evidence hash, so stale revisions are rejected automatically. Legacy `visual-semantic` and
`semantic` gates were removed with vision/judge modes.

## Migration from v1

`symphony migrate` converts `.symphony/symphony.config.json` to commented
`.symphony/symphony.config.yaml` (reporting removed/refactored stanzas such as `jev`, `judge`,
`fallback`, `breakdown`, `vision`, `supervisor`, `mcp`, `escalation`, `modelTiers`, `tierRouting`,
`decomposition`, `metric`) and optionally seeds SQLite from `.symphony/state.json` and
`docs/progress/*.md`.

Removed legacy modes in v2: `jev`, `judge`, `fallback`, `breakdown`, `vision`, `supervisor`, `mcp`,
`escalation`, `modelTiers`/`modelTierPolicy`/`tierRouting`, `decomposition`, global `metric`, and the
hand-rolled ANSI TUI.

## MCP / context optimization

Symphony delegates per-session MCP and tool-context optimization to the agent harness. The
recommended approach is the **`mksglu/context-mode`** plugin in OpenCode, Claude Code, Codex, and
Antigravity rather than Symphony mutating client MCP configs per session.
