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
symphony run [--wait] [--detach|--no-tui] [--foreground] [flags]
symphony start [flags]               # alias: run --detach
symphony attach [--set NAME]         # Ink TUI (q / Ctrl-C detach; S opens Stop menu)
symphony stop [--wrap-up] [--force]  # graceful pause at next boundary / wrap up now / force stop
symphony status [--json]             # run/task table + role-level cost attribution
symphony logs [T05]
symphony doctor                      # Node>=24 FTS5, git, providers, catalog, read-only, verify
symphony lint
symphony init                        # scaffold docs/ROADMAP.md, tasks/, design/, adr/ + YAML config
symphony accept T05 [--note "..."]
symphony approve T05 [criterion] [--by "name"] [--note "..."]
symphony attention [--json]
symphony steer T05 "note" [--by "name"]
symphony reset T05 [--revert] | --all
symphony clear-halt
symphony memory search "<query>"
symphony memory notes [--task T05] [--path src/]
symphony memory decisions [--pivots]
symphony memory add --category learning --title "..." --content "..." [--task T05]
symphony memory export [--out docs/SUMMARY.md]
symphony advise <file.md> --out <final.md> [--max-rounds N] [--context a,b]
symphony advise --query "..." --out <doc.md>
symphony migrate [--no-seed]
symphony brief
```

Exit codes: `0` done/paused · `1` unexpected error · `2` blocked/failed · `3` halted ·
`4` usage/preflight · `5` `advise_unconverged`.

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

Run-scoped control commands and live stream events live in SQLite (`control_queue`, `events`); stale
commands targeting a dead run are marked `expired` when a new daemon starts.

## Ralph loop, Advisor mode & read-only enforcement

Each execution session runs in a fresh context window. The read-only **Ralph Boundary Manager**
manages start/finish boundaries, bounded slices, tracked subtasks (`T05.1`, …), DAG-safe pivots for
pending tasks only, and SQLite knowledge notes/handoffs. Context Packs are assembled just in time
from SQLite (`decisions`, `knowledge_notes`, `steering`) under `context.memoryBudgetChars`.

**Advisor mode** pairs an Author LLM with a read-only Advisor LLM for pre-execution plan review and
post-execution verification. Post-review diffs `taskBaseSha..candidateTree` (in `checkpointMode: ref`
this is the checkpoint ref tree, never an empty `..HEAD`), binds approval to `approved_tree_sha`, and
invalidates approval if any file or ref drifts before final commit.

With `execution.onBlocked: continue`, Symphony saves unsuccessful work under
`refs/symphony/checkpoints/` and restores the checkout before starting a different task.
The SQLite handoff note records the recovery ref. A retry takes a fresh snapshot of the
current worktree and index. If the branch or HEAD changed during the attempt, or Git
cannot preserve the work, Symphony halts instead of restoring an unsafe snapshot.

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
read-only principal-engineer digest backed by SQLite.

## SQLite memory & context

`.symphony/symphony.db` uses Node's built-in `node:sqlite` in WAL mode with versioned migrations
(`schema_migrations` + `PRAGMA user_version`), explicit FTS5 tables and synchronization triggers
(`knowledge_fts`, `decisions_fts`), and automatic `'rebuild'` during migration. Stream events are
pruned by `limits.streamRetentionDays` / `limits.maxStreamRows`; milestone events are retained.
`PRAGMA wal_checkpoint(TRUNCATE)` runs on clean daemon exit.

Tables: `runs`, `tasks`, `task_dependencies`, `sessions`, `knowledge_notes`, `decisions`,
`gate_results`, `approvals`, `events`, `steering`, `control_queue`.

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
