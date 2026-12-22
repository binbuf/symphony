# Symphony v2 Modernization Proposal

## 1. Executive Summary

Symphony v1 has proven the value of unattended, fresh-session, provider-agnostic LLM task execution, but organic feature growth has accumulated significant architectural complexity:

- **~16,400 LOC across 72 TypeScript files**, dominated by monolithic modules (`src/runner.ts` at 2,670 LOC, `src/config.ts` at 2,260 LOC, `src/tui/` at 2,277 LOC, `src/acceptance.ts` at 1,103 LOC).
- **Overlapping control/decision loops**: `jev`, `judge`, `breakdown`, `escalation`, `fallback`, `tierRouting`, `supervisor`, and `decomposition` all compete to steer failing or slow tasks, creating complex interactions and a 322-line JSON config full of pseudo-comment `"_key"` hacks.
- **Dual execution paths**: Interactive `symphony run` executes in-process with stdout monkey-patching (`LocalTuiModel`) where closing the terminal or pressing `q` kills the active LLM session, while `symphony start` runs a separate daemon path (`RemoteTuiModel`).
- **Flat-file state & noisy git churn**: Operational state is fragmented across `state.json`, `runtime.json`, `attention.json`, `supervisor.json`, `.jsonl` append logs, and git-tracked markdown files (`docs/PROGRESS.md`, `docs/progress/TNN.md`, `docs/logs/TNN.md`) that lack structured querying and bloat commit history.

**Symphony v2** resets the harness around a **lean, daemon-first, Ralph-loop + Advisor architecture**:

1. **Always-headless daemon** with atomic single-checkout ownership, crash recovery, `--wait` CI exit codes, and a **library-backed TUI (`Ink`)** that strictly attaches/detaches without ever terminating sessions unless explicitly requested.
2. **YAML configuration (`symphony.config.yaml`)** validated via `zod`, organized around clean semantic **model roles** (`workhorse`, `art`, `escalation`, `author`, `advisor`) with strict preflight provider catalog validation.
3. **Lightweight gitignored SQLite datastore (`.symphony/symphony.db`)** using Node's built-in `node:sqlite` (WAL mode, versioned schema migrations, trigger-synchronized FTS5 search with capability detection) to store run state, sessions, learned knowledge notes, decisions, pivots, acceptance evidence, and events—serving targeted, just-in-time context packs to fresh sessions.
4. **Ralph mode as the default execution engine**, managing per-session start/finish boundaries, tracked subtasks, dependency-safe pivots, and deterministic anti-thrash/spend ceilings.
5. **Advisor mode** (Author LLM + Advisor LLM, strictly read-only) for pre-execution design/readiness review and post-completion verification, plus a standalone **`symphony advise` CLI** that guarantees mutual agreement on the exact same draft before writing output.
6. **LLM-backed `timeoutCheck`** (read-only, verdict-fenced, checkpoint-preserving) replacing deterministic `supervisor` + naive stalls, and a **holistic `watch` mode** firing on critical issues or hourly digests backed by SQLite.
7. **Aggressive removal of legacy modes** (`jev`, `judge`, `fallback`, `breakdown`, `vision`, `supervisor`, `mcp`, `escalation`, `modelTiers`, `tierRouting`, `decomposition`, global `metric`), cutting ~4,500–5,500 lines of legacy code while preserving all deterministic verification and human approval gates.

### High-Level v2 Architecture

```mermaid
flowchart TD
    CLI["CLI: run [--wait] / start / attach / stop / status / memory / advise"]
    TUI["Ink TUI Client (always attach-only; q detaches)"]

    CLI -->|"ensures single checkout daemon"| Daemon["Headless Symphony Daemon\n(atomic lock per checkout)"]
    CLI -->|"if TTY"| TUI
    TUI <-->|"SQLite WAL events + run-scoped control_queue"| DB[("SQLite Datastore\n.symphony/symphony.db\n(gitignored)")]
    Daemon <--> DB

    subgraph Execution["Default Ralph Execution Loop"]
        AdvPre["Advisor Pre-Review (optional, read-only)\n(Author LLM <-> Advisor LLM)"]
        StartB["Start Boundary Manager (per session)\n(Context Pack, slice/subtask, role)"]
        Exec["Fresh Execution Session\n(workhorse / art / escalation)"]
        Verify["Deterministic Verify, Acceptance Gates & Fingerprint"]
        EndB["Finish Boundary Manager (per session)\n(harvest notes, DAG-safe pivot, checkpoint)"]
        AdvPost["Advisor Post-Review (optional, read-only)\n(Advisor LLM)"]

        AdvPre --> StartB --> Exec --> Verify --> EndB
        EndB -->|"next slice"| StartB
        EndB -->|"all slices complete"| AdvPost
        AdvPost -->|"needs_changes (bounded)"| StartB
    end

    Daemon --> Execution
    Daemon --> TCheck["timeoutCheck Monitor (read-only)\n(initialDelayMin -> intervalMin, verdict-fenced)"]
    Daemon --> Watch["Watch Digest (read-only)\n(event-driven on errors/pivots + hourly summary)"]
    TCheck -.->|"healthy / kill_and_rerun / block"| Exec
    Watch -.->|"reads milestones, pivots, errors"| DB
    Watch --> Slack["Slack / TUI Watch Banner"]

    CLI -->|"standalone (no roadmap required)"| MiniAdv["symphony advise\n(Advisor LLM <-> Author LLM until same-draft SATISFIED)"]
```

---

## 2. Explicit Removals & Replacements

Removing overlapping legacy subsystems is the single biggest lever for making v2 reliable and maintainable.

| Removed Feature | Files / Commands / Config Removed | Replaced By in v2 |
|---|---|---|
| **`jev` mode** | `src/jev.ts` (369 LOC), `src/jev-eval.ts` (241 LOC), `jev` config stanza, `symphony jev-eval`, `jev` TUI log filter, doctor check | Direct structured outputs + Ralph boundary manager & Advisor mode |
| **`judge` mode** | `src/judge.ts` (388 LOC), `src/prompts/judge.md`, `judge` config stanza, `JudgeRecord`, `slack.events.taskJudge` | **Advisor mode post-completion review** (Antigravity Neon High) |
| **`fallback` mode** | `fallback` config stanza, `resolveFallback`, `switchToFallback` in `runner.ts` | Transient retries + explicit `flex` opt-in policy + explicit task overrides |
| **`breakdown` mode** | `src/breakdown.ts` (309 LOC), `src/prompts/breakdown.md`, `breakdown` config stanza, `autoBreakdown` | **Default Ralph loop** (per-session boundary slicing, tracked subtasks, DAG-safe pivots) |
| **`vision` mode** | `src/vision.ts` (165 LOC), `vision` config stanza, `symphony vision` CLI, `visual-semantic` acceptance gate wiring | Manual per-task instructions when needed + **`models.art`** role |
| **`supervisor` mode** | `src/supervisor.ts` (133 LOC), `supervisor` config stanza, `symphony supervise`, `.symphony/supervisor.json` | **`timeoutCheck`** (LLM session health) + event-driven/hourly **`watch`** + deterministic halt checks |
| **`mcp` config** | `src/mcp.ts` (253 LOC), `mcp` config stanza, `--mcp`/`--no-mcp` flags, `supportsMcp` provider plumbing, `scripts/bench-mcp.mjs` | Delegated to the target agent harness using the **`mksglu/context-mode`** plugin |
| **`escalation` mode** | `escalation` config stanza, `resolveEscalation`, `escalation*` task front matter, `slack.events.taskEscalated` | Explicit **model roles** (`workhorse`, `art`, `escalation`) + per-task/subtask overrides |
| **`modelTiers` & `modelTierPolicy` & `tierRouting`** | `src/routing.ts` (79 LOC), `modelTiers`, `modelTierPolicy`, `tierRouting` config stanzas | Redundant once `escalation`/`fallback` are gone; replaced by named roles in `models:` |
| **`decomposition` mode** | `src/decomposition.ts` (137 LOC), `decomposition` config stanza, `symphony decompose` | Brittle markdown-bullet regex splitting; superseded by Ralph subtask management |
| **Global `metric` stanza** | Top-level `metric` config stanza | Per-task `verify` command and deterministic per-task acceptance gates |
| **Custom ANSI TUI** | `src/tui/app.ts` (1,220 LOC), `src/tui/terminal.ts` (129 LOC), `src/tui/keys.ts` (151 LOC), `src/tui/text.ts` (192 LOC), `LocalTuiModel` | **Ink (React)** attach-only TUI client |

> **Note on MCP / Context Optimization:** Document `mksglu/context-mode` in `README.md` and `symphony doctor` guidance as the recommended way to keep tool/MCP context lean inside OpenCode, Claude Code, Codex, and Antigravity rather than having Symphony mutate client MCP configs per session.

---

## 3. Always-Headless Execution, Daemon Ownership & Recovery

### Current Problem
Today `symphony run` in a TTY runs the engine in-process (`runWithTui`), monkey-patches `process.stdout.write`, and wires `q`, `Ctrl-C`, and `SIGHUP` (closing the terminal tab) to kill the active LLM subprocess. Detached execution (`symphony start`) is a second, parallel code path, and multiple task sets could race against the same checkout if launched concurrently.

### v2 Design: Single Daemon-First Execution Model

#### 1. Always-Headless Lifecycle & CLI Semantics
- **Every run is headless.** There is only one runtime engine: the detached headless daemon.
- **`symphony run [flags]`**:
  1. Acquires/validates preflight checks (config, git checkout, model catalog validation, no conflicting daemon).
  2. Spawns the detached headless daemon (`detached: true`, `stdio: 'ignore'`, `windowsHide: true`, unref'd) with a freshly generated `run_id`.
  3. **Startup acknowledgment**: Waits (up to 5 seconds, configurable) for the daemon to acquire the exclusive checkout lock, insert its `runs` row (`status = 'running'`), and write its initial heartbeat. If the daemon exits prematurely or fails to acknowledge, `symphony run` prints the startup error from `.symphony/daemon.log` and exits nonzero (`1` or `4`)—never claiming "started" blindly.
  4. **Attach / Wait / Detach behavior**:
     - Interactive TTY (default, unless `--detach` / `--no-tui` / `--wait`): immediately launches the **Ink TUI client** attached to `run_id`.
     - `--wait` (for CI, scripts, and automation): stays attached headlessly (optionally streaming concise status lines) until `run_id` reaches a terminal status, then exits with the daemon's exact semantic exit code (`0` done/paused, `2` blocked/failed, `3` halted, `4` preflight/usage, `1` unexpected error).
     - `--detach` / `--no-tui` (or non-TTY without `--wait`): prints the daemon PID, `run_id`, and attach/stop commands, then exits `0`.
- **`symphony start [flags]`**: Thin alias for `symphony run --detach [flags]`.
- **`symphony attach [--set NAME]`**: Connects the Ink TUI to the currently running daemon (or opens a read-only view of the most recent completed run).
- **`--foreground`**: Retained strictly as a non-TUI debug/container/test escape hatch; it never hosts the TUI.

#### 2. Safe Detach vs. Explicit Stop
- Pressing `q`, `Ctrl-C`, or closing the terminal window inside the TUI **only detaches the TUI client**. The daemon and active LLM session continue undisturbed. On detach, the TUI prints:
  `Detached from symphony daemon (run r_01J..., pid 14820, T05.2 running). Re-attach: symphony attach · Stop: symphony stop`
- Stopping a run always requires **explicit user intent**:
  - CLI: `symphony stop` (graceful pause at next boundary), `symphony stop --wrap-up` (interrupt active session, close out slice cleanly, commit, stop), or `symphony stop --force` (terminate active process tree + daemon immediately).
  - TUI: Pressing `S` (Stop menu) opens a confirmation modal with the same three choices (`Pause at next boundary`, `Wrap up now`, `Force stop daemon immediately`).

#### 3. Atomic Single-Daemon Ownership, Task-Set Exclusion & Crash Recovery
- **Single-checkout atomic lock**: Because all `taskSets` share the same git working tree, daemon ownership is enforced at the **git checkout root** via an atomic exclusive lock file (`.symphony/daemon.lock`, opened with `O_CREAT | O_EXCL` containing `{ runId, pid, taskSet, startedAt }`). Two task sets **cannot** concurrently run against the same checkout (attempting to start a second daemon exits `4` naming the active `runId`, `pid`, and `taskSet`). *(Multi-set concurrency will only be allowed once optional per-run `git worktree` isolation lands in v2.1.)*
- **Serialized stale-lock recovery (confirmed process death only)**: If `.symphony/daemon.lock` already exists (`EEXIST`), the launcher checks OS PID liveness (`process.kill(pid, 0)`) and the active run's SQLite `runs.heartbeat_at`.
  - **Live PID (even with a stale heartbeat)**: **Never auto-reclaimed.** Long verification commands or builds can legitimately pause event-loop heartbeats; reclaiming a live lock would spawn a competing daemon on the same checkout. Instead, `symphony run`/`start` exits `4` reporting the live `pid`, `runId`, `taskSet`, and heartbeat age, instructing the operator to inspect (`symphony status`) or terminate explicitly (`symphony stop --force`). *(In v2, `runVerify` should also migrate from `spawnSync` to async `spawn` so heartbeats remain responsive, while keeping confirmed-process-death as a non-negotiable lock invariant.)*
  - **Confirmed dead PID (`ESRCH`) — serialized via exclusive recovery lock**: To prevent two concurrent launchers from both observing the same dead PID and having the second launcher clobber the first launcher's newly acquired live lock:
    1. Acquire a separate exclusive recovery lock `.symphony/daemon.recovery.lock` (`O_CREAT | O_EXCL`, failing cleanly with exit `4` if another launcher is actively recovering; its own stale recovery lock is only cleared if its recorded recovery PID is confirmed `ESRCH`).
    2. **Re-read `.symphony/daemon.lock` inside the recovery lock** and re-verify that its `{ runId, pid }` **still** matches the confirmed-dead owner (if another launcher already replaced it with a live owner, release `.symphony/daemon.recovery.lock` and exit `4`).
    3. Only after revalidation succeeds: rename `.symphony/daemon.lock` → `.symphony/daemon.lock.stale-<ts>`, mark the prior `runs` row `status = 'error'` (`halt_reason = 'daemon crashed'`), atomically create the new `.symphony/daemon.lock` (`O_CREAT | O_EXCL`), release `.symphony/daemon.recovery.lock` in `finally`, and run orphaned-state reconciliation.
- **Orphaned subprocess & interrupted-session reconciliation**: Before the daemon starts its first task, it scans SQLite for any `sessions` with `status = 'running'` or `tasks` stuck in `running | advising | verifying` from a dead `run_id`:
  1. If a recorded `child_pid` is still alive and matches the orphaned session, terminates its full process tree (`process.kill(-pid, 'SIGTERM')` → `'SIGKILL'` on POSIX; `taskkill /pid <pid> /T /F` on Windows) and waits for exit.
  2. Marks the orphaned session `status = 'interrupted'` and **does not** count the crash against `halt.maxAttemptsPerTask`.
  3. Checks git worktree cleanliness: if `checkpointMode: ref` and a `pre_task_ref` exists, saves uncommitted dirty changes to `refs/symphony/checkpoints/<task>/crash-<session>` and restores the clean pre-task worktree; if `checkpointMode: commit`, records a recovery note in SQLite so the next Ralph Start Boundary inspects the partial worktree cleanly.
- **Run-scoped SQLite IPC (`events` + `control_queue`)**:
  - Every `control_queue` command is tagged with `target_run_id` (resolved from the live lock/run at submission time).
  - When a new daemon starts, any `pending` commands targeting older `run_id`s are immediately marked `status = 'expired'`—preventing stale commands queued against a dead daemon from replaying into a new run.
  - Multi-client attach is lock-free via SQLite WAL: clients poll `events WHERE run_id = ? AND id > ?` every 150–250ms, getting full output replay when re-attaching late and zero leftover filesystem temp files.

---

## 4. Replacing the Custom TUI with a Popular Library

### Library Evaluation

| Library | Ecosystem & Maturity | Windows / Node LTS Support | Layout & Ergonomics | Verdict |
|---|---|---|---|---|
| **Ink** (`ink` + `react` + `@inkjs/ui`) | Industry standard for TS/Node CLIs (powers Claude Code, Gemini CLI, Codex CLI, Prisma) | Excellent across Windows Terminal, PowerShell, macOS, Linux on Node 22/24 | Yoga Flexbox, declarative components, hooks (`useInput`, `useStdout`), `ink-testing-library` | **Recommended** |
| **OpenTUI** (`@opentui/core` / `@opentui/react`) | Modern, fast (powers OpenCode TUI) | Bun/Zig-centric native bindings; weaker friction-free Node.js portability on Windows | High performance, full-screen native buffer | Re-evaluate once Node/Windows packaging matures |
| **blessed / neo-blessed** | Legacy JS, largely unmaintained | Fragile on modern Windows Terminal, weak TypeScript types, quirky ANSI bugs | Imperative widget tree | Reject |
| **Bubble Tea (Go)** | Best-in-class TUI ergonomics | Cross-compiled binary | Elm architecture | Reject (two-language maintenance overhead) |

### Recommended Choice: **Ink (React + Yoga Flexbox)**

Replacing 2,277 lines of hand-rolled ANSI rendering (`app.ts`, `terminal.ts`, `keys.ts`, `text.ts`) with a declarative Ink component tree eliminates stdout monkey-patching and gives us Flexbox resizing, clean modals, and unit-testable UI components.

#### Component Layout
```text
┌─ Symphony v2 · project (run r_01J · pid 14820 · RUNNING · 00:42:18 · $1.84) ─────┐
│ [WATCH 14:00] T05.2 implementing SQLite FTS5 triggers; healthy after 18m.        │
├─ Tasks & Ralph Subtasks (focus: Tab) ────────────────────────────────────────────┤
│  ✓ T01  Bootstrap YAML config & Zod schema          workhorse   02:14   $0.08    │
│  ✓ T02  SQLite WAL datastore + migrations           workhorse   05:41   $0.22    │
│ ▶● T05  Refactor execution loop to Ralph mode       advisor→wh  18:22   $0.64    │
│     ├─ ✓ T05.1  Boundary manager & context pack     workhorse   06:10   $0.19    │
│     └─ ▶ T05.2  Pivot handler & subtask tracking    escalation  12:12   $0.45    │
│  ○ T06  Ink TUI attach client                       art         --:--     --     │
├─ Live Output · T05.2 (filter: all · follow: ON · wrap: OFF) ─────────────────────┤
│ 14:17:52 [advisor] Pre-review APPROVED (2 rounds, Neon High <-> Astra)           │
│ 14:18:04 [tool]    edit src/ralph/pivot.ts                                       │
│ 14:18:19 [text]    Recording pivot decision in symphony.db and reordering T06... │
├─ [q] Detach  [S] Stop Menu  [p] Pause  [a] Accept  [w] Watch  [f] Filter  [?] ───┤
```

#### Key Implementation Details
- **Alternate Screen Wrapper**: Enter alternate screen (`\x1b[?1049h`) on mount and restore (`\x1b[?1049l`) on unmount/signal/error so normal scrollback stays clean, followed by a concise detach/status line.
- **Keybindings**: Preserve familiar navigation (`Tab`, `↑/↓`, `PgUp/PgDn`, `n/N`, `p`, `a`, `c`, `w`, `f/F`, `t`, `z`, `?`), drop `jev` filter and manual `b` breakdown, bind `q`/`Ctrl-C` strictly to **Detach**, and bind `S` to the **Stop Daemon** modal.
- **Role & Cost Attribution**: Show active model role per task/subtask row and a role-level spend summary in the status/detail view.

---

## 5. Lightweight Gitignored Datastore (SQLite) & Structured Context

### Why Move Beyond Markdown-Only Tracking?
In v1, operational state is fragmented across `.symphony/state.json`, `runtime.json`, `attention.json`, `supervisor.json`, `.jsonl` append logs, and git-tracked `docs/PROGRESS.md`, `docs/progress/TNN.md`, and `docs/logs/TNN.md`. That causes linear scan overhead for new sessions, stale/unstructured prose notes, noisy git commits, and concurrent file-race hazards.

### Engine, Node Baseline & FTS5 Capability Detection
- **Location**: `.symphony/symphony.db` (gitignored inside `.symphony/`).
- **Engine**: Node.js built-in `node:sqlite` (`DatabaseSync`) with `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;`. Zero native addon compilation (`node-gyp`) across Windows, macOS, and Linux.
- **Node.js Baseline (Node >= 24.0 LTS Required)**:
  - Empirical testing confirmed that Node `22.13.1` fails with `no such module: fts5` and reopening an FTS5-trigger database under Node 22 fails on `INSERT`.
  - To keep the compatibility contract clean and avoid split-brain schema states, Symphony v2 **requires Node >= 24.0 LTS** (`engines.node: ">=24.0.0"`), where `node:sqlite` is non-experimental and ships with `FTS5` compiled in.
  - Retain explicit startup and `symphony doctor` capability detection (`CREATE VIRTUAL TABLE temp._fts_probe USING fts5(x)`): if `node:sqlite` or `fts5` is unavailable in the active runtime, **fail fast before opening or mutating the database (exit `4`)** with a clear message instructing the user to run on Node >= 24 LTS. Never attempt to run an FTS5-schema database under an FTS5-less runtime.

### Source-of-Truth Boundary: Git vs. SQLite

| Concern | Lives In | Tracked in Git? | Why |
|---|---|---|---|
| Roadmap & task specs (`docs/ROADMAP.md`, `docs/tasks/*.md`) | Markdown | **Yes** | Human-authored intent, reviewable in PRs |
| Architecture & durable design docs (`docs/design/`, ADRs) | Markdown | **Yes** | Long-lived engineering documentation |
| Run state, active daemon heartbeat, subtask DAG, attempts | SQLite (`runs`, `tasks`, `task_dependencies`, `sessions`) | **No** (`.symphony/symphony.db`) | Operational telemetry; zero git churn |
| Learned notes, gotchas, handoffs, file invariants, pivots | SQLite (`knowledge_notes`, `decisions` + FTS5) | **No** | Fast, scoped, supersede-able session memory |
| Deterministic acceptance gate results & human approvals | SQLite (`gate_results`, `approvals`) | **No** | Revision-bound evidence in one transactional store |
| Live stream events, watch digests, timeout checks, steering, IPC | SQLite (`events`, `steering`, `control_queue`) | **No** | Crash-safe, queryable, multi-client |
| Raw NDJSON provider transcripts & full prompts | `.symphony/runs/<session-id>.*` (indexed by path in `sessions`) | **No** | Keeps DB compact while preserving byte-faithful audit logs |

> **Human Export:** `symphony memory export [--out docs/SUMMARY.md]` dumps a clean markdown digest of learnings, pivots, and run metrics on demand.

### Schema Migrations & Event Retention
- **Schema Migrations**: Maintain a `schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)` table (checked alongside `PRAGMA user_version`). Every migration runs inside an explicit `BEGIN IMMEDIATE ... COMMIT` transaction on DB open, ensuring safe forward upgrades across Symphony versions without corrupting existing project databases.
- **Event Retention & Compaction**: Because `type = 'stream'` rows accumulate during long runs:
  - Retain high-value milestone events (`status`, `pivot`, `advisor`, `timeout_check`, `watch`, `halt`, `error`) indefinitely (small volume).
  - Prune `type = 'stream'` rows older than `limits.streamRetentionDays` (default `7` days) or beyond `limits.maxStreamRows` (default `100,000` rows, keeping the newest per run) automatically on daemon startup and run completion.
  - Run `PRAGMA wal_checkpoint(TRUNCATE)` on clean daemon exit so `.symphony/symphony.db-wal` never grows unboundedly.

### Proposed SQLite Schema & FTS5 Synchronization Triggers

```sql
CREATE TABLE schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE runs (
  id              TEXT PRIMARY KEY,
  task_set        TEXT NOT NULL DEFAULT 'default',
  pid             INTEGER NOT NULL,
  branch          TEXT,
  status          TEXT NOT NULL, -- starting | running | paused | halted | done | stopped | error
  current_task_id TEXT,
  pause_at_task   TEXT,
  halt_category   TEXT,
  halt_reason     TEXT,
  started_at      TEXT NOT NULL,
  heartbeat_at    TEXT NOT NULL,
  ended_at        TEXT,
  exit_code       INTEGER,
  total_cost_usd  REAL NOT NULL DEFAULT 0
);

CREATE TABLE tasks (
  id                  TEXT NOT NULL,
  task_set            TEXT NOT NULL DEFAULT 'default',
  parent_id           TEXT,          -- NULL for roadmap task; 'T05' for Ralph subtask 'T05.1'
  phase               TEXT,
  title               TEXT NOT NULL,
  sort_order          INTEGER NOT NULL,
  status              TEXT NOT NULL, -- pending | advising | running | verifying | done | accepted | blocked | failed | superseded
  assigned_role       TEXT,          -- Ralph/Advisor recommended role: workhorse | art | escalation
  human_override_json TEXT,          -- Explicit front-matter/CLI override (always takes precedence)
  implementation_plan TEXT,          -- Approved plan from Advisor / Ralph
  task_file           TEXT,
  base_sha            TEXT,
  pre_task_ref        TEXT,
  checkpoint_ref      TEXT,
  approved_tree_sha   TEXT,          -- Exact git tree hash approved by Advisor post-review (invalidated on any drift)
  final_commit_sha    TEXT,
  attempts            INTEGER NOT NULL DEFAULT 0,
  transient_retries   INTEGER NOT NULL DEFAULT 0,
  timeout_kills       INTEGER NOT NULL DEFAULT 0,
  post_rejections     INTEGER NOT NULL DEFAULT 0,
  last_fingerprint    TEXT,          -- Deterministic anti-thrash fingerprint
  stall_repeats       INTEGER NOT NULL DEFAULT 0,
  summary             TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (task_set, id)
);

CREATE TABLE task_dependencies (
  task_set    TEXT NOT NULL DEFAULT 'default',
  task_id     TEXT NOT NULL,
  depends_on  TEXT NOT NULL,
  PRIMARY KEY (task_set, task_id, depends_on),
  FOREIGN KEY (task_set, task_id) REFERENCES tasks(task_set, id) ON DELETE CASCADE,
  FOREIGN KEY (task_set, depends_on) REFERENCES tasks(task_set, id) ON DELETE CASCADE
);

CREATE TABLE sessions (
  id               TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL REFERENCES runs(id),
  task_set         TEXT NOT NULL,
  task_id          TEXT,
  kind             TEXT NOT NULL, -- ralph_start | ralph_end | execution | advisor_pre | advisor_post | author_review | timeout_check | watch | verify_repair | advise_cli
  role             TEXT,          -- workhorse | art | escalation | author | advisor | utility
  provider         TEXT NOT NULL,
  model            TEXT,
  variant          TEXT,
  read_only        INTEGER NOT NULL DEFAULT 0,
  child_pid        INTEGER,       -- For orphan cleanup after daemon crash
  provider_sid     TEXT,
  status           TEXT NOT NULL, -- running | ok | continue | failed | blocked | killed_timeout | interrupted
  summary          TEXT,
  prompt_path      TEXT,
  log_path         TEXT,
  jsonl_path       TEXT,
  input_tokens     INTEGER,
  cached_tokens    INTEGER,
  output_tokens    INTEGER,
  reasoning_tokens INTEGER,
  cost_usd         REAL,
  started_at       TEXT NOT NULL,
  ended_at         TEXT,
  duration_s       INTEGER
);

CREATE TABLE knowledge_notes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_set        TEXT NOT NULL DEFAULT 'default',
  task_id         TEXT,
  session_id      TEXT REFERENCES sessions(id),
  category        TEXT NOT NULL, -- learning | gotcha | handoff | file_note | invariant | verify_tip | blocker | timeout_diagnosis
  title           TEXT NOT NULL,
  content         TEXT NOT NULL,
  scope_paths     TEXT NOT NULL DEFAULT '[]',
  tags            TEXT NOT NULL DEFAULT '[]',
  importance      INTEGER NOT NULL DEFAULT 2, -- 1=low, 2=normal, 3=critical
  superseded_by   INTEGER REFERENCES knowledge_notes(id),
  created_at      TEXT NOT NULL
);

CREATE TABLE decisions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_set        TEXT NOT NULL DEFAULT 'default',
  task_id         TEXT,
  session_id      TEXT REFERENCES sessions(id),
  kind            TEXT NOT NULL, -- design | pivot | scope_change | task_reorder | model_override | advisor_verdict
  summary         TEXT NOT NULL,
  rationale       TEXT NOT NULL,
  affected_tasks  TEXT NOT NULL DEFAULT '[]',
  superseded_by   INTEGER REFERENCES decisions(id),
  created_at      TEXT NOT NULL
);

CREATE TABLE gate_results (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_set        TEXT NOT NULL DEFAULT 'default',
  task_id         TEXT NOT NULL,
  criterion_id    TEXT NOT NULL,
  gate_kind       TEXT NOT NULL, -- verify | diff | metric | visual-regression | visual-layout | human
  status          TEXT NOT NULL, -- pass | fail | inconclusive | pending_human
  revision_tree   TEXT NOT NULL,
  evidence_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL
);

CREATE TABLE approvals (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_set        TEXT NOT NULL DEFAULT 'default',
  task_id         TEXT NOT NULL,
  criterion_id    TEXT NOT NULL,
  approver        TEXT NOT NULL,
  revision_tree   TEXT NOT NULL,
  evidence_hash   TEXT NOT NULL,
  note            TEXT,
  created_at      TEXT NOT NULL
);

CREATE TABLE events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id          TEXT,
  task_set        TEXT NOT NULL DEFAULT 'default',
  task_id         TEXT,
  session_id      TEXT,
  type            TEXT NOT NULL, -- stream | status | error | warning | pivot | advisor | timeout_check | watch | flex_wait | halt
  level           TEXT NOT NULL DEFAULT 'info',
  message         TEXT NOT NULL,
  payload_json    TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX idx_events_run_id ON events(run_id, id);
CREATE INDEX idx_events_type_created ON events(type, created_at);

CREATE TABLE steering (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_set        TEXT NOT NULL DEFAULT 'default',
  task_id         TEXT NOT NULL,
  author          TEXT,
  note            TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  consumed_at     TEXT
);

CREATE TABLE control_queue (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  target_run_id   TEXT NOT NULL, -- Scoped to a specific daemon run; prevents stale replay
  task_set        TEXT NOT NULL DEFAULT 'default',
  action          TEXT NOT NULL, -- pause | resume | pause_at | wrap_up | stop | force_stop | accept | clear_halt | watch_now
  args_json       TEXT,
  status          TEXT NOT NULL DEFAULT 'pending', -- pending | done | error | expired
  response_msg    TEXT,
  created_at      TEXT NOT NULL,
  handled_at      TEXT
);
CREATE INDEX idx_control_pending ON control_queue(target_run_id, status, id);
```

#### Explicit FTS5 Tables, Synchronization Triggers & Index Rebuild
External-content FTS5 tables (`content=...`) do **not** auto-index inserts/updates/deletes without triggers, and pre-existing rows created before FTS5 installation (or bulk-imported during `symphony migrate`) are invisible to search until an explicit `'rebuild'` runs. The FTS5 migration installs all triggers AND runs `'rebuild'` inside the same transaction:

```sql
-- 1. Knowledge notes FTS5 + triggers
CREATE VIRTUAL TABLE knowledge_fts USING fts5(
  title, content, scope_paths, tags,
  content='knowledge_notes', content_rowid='id'
);

CREATE TRIGGER knowledge_notes_ai AFTER INSERT ON knowledge_notes BEGIN
  INSERT INTO knowledge_fts(rowid, title, content, scope_paths, tags)
  VALUES (new.id, new.title, new.content, new.scope_paths, new.tags);
END;

CREATE TRIGGER knowledge_notes_ad AFTER DELETE ON knowledge_notes BEGIN
  INSERT INTO knowledge_fts(knowledge_fts, rowid, title, content, scope_paths, tags)
  VALUES ('delete', old.id, old.title, old.content, old.scope_paths, old.tags);
END;

CREATE TRIGGER knowledge_notes_au AFTER UPDATE ON knowledge_notes BEGIN
  INSERT INTO knowledge_fts(knowledge_fts, rowid, title, content, scope_paths, tags)
  VALUES ('delete', old.id, old.title, old.content, old.scope_paths, old.tags);
  INSERT INTO knowledge_fts(rowid, title, content, scope_paths, tags)
  VALUES (new.id, new.title, new.content, new.scope_paths, new.tags);
END;

-- 2. Decisions FTS5 + triggers (makes pivots & design choices searchable alongside notes)
CREATE VIRTUAL TABLE decisions_fts USING fts5(
  kind, summary, rationale, affected_tasks,
  content='decisions', content_rowid='id'
);

CREATE TRIGGER decisions_ai AFTER INSERT ON decisions BEGIN
  INSERT INTO decisions_fts(rowid, kind, summary, rationale, affected_tasks)
  VALUES (new.id, new.kind, new.summary, new.rationale, new.affected_tasks);
END;

CREATE TRIGGER decisions_ad AFTER DELETE ON decisions BEGIN
  INSERT INTO decisions_fts(decisions_fts, rowid, kind, summary, rationale, affected_tasks)
  VALUES ('delete', old.id, old.kind, old.summary, old.rationale, old.affected_tasks);
END;

CREATE TRIGGER decisions_au AFTER UPDATE ON decisions BEGIN
  INSERT INTO decisions_fts(decisions_fts, rowid, kind, summary, rationale, affected_tasks)
  VALUES ('delete', old.id, old.kind, old.summary, old.rationale, old.affected_tasks);
  INSERT INTO decisions_fts(rowid, kind, summary, rationale, affected_tasks)
  VALUES (new.id, new.kind, new.summary, new.rationale, new.affected_tasks);
END;

-- 3. Required rebuild inside the migration (and after bulk migration imports)
--    so any pre-existing records are immediately indexed:
INSERT INTO knowledge_fts(knowledge_fts) VALUES('rebuild');
INSERT INTO decisions_fts(decisions_fts) VALUES('rebuild');
```

### Just-in-Time Context Pack Assembly
At the start of **every fresh session**, Symphony assembles a token-budgeted Context Pack (default `context.memoryBudgetChars: 10000`) from SQLite:
1. **Holistic Goal & Active Decisions**: Project goal + top non-superseded `decisions` (`kind IN ('pivot', 'design')`) matched via `decisions_fts` / recency.
2. **Immediate Handoff**: Latest `handoff` note from the parent task or immediately preceding Ralph slice, plus any `timeout_diagnosis` or failed `verify` output if retrying.
3. **Targeted Learned Notes**: Top-K active (`superseded_by IS NULL`) `knowledge_notes` ranked by `importance = 3`, overlapping `scope_paths`, and `knowledge_fts` BM25 score.
4. **Pending Operator Steering**: Any unconsumed `steering` notes for this task.
5. **On-Demand CLI Access**: `symphony memory search "<query>"` (searches both notes and decisions), `symphony memory notes [--task T05] [--path src/]`, `symphony memory decisions [--pivots]`, and `symphony memory add ...`.

---

## 6. YAML Configuration Overhaul & Full Stanza Audit

### Why YAML + Zod?
- Eliminates v1's pseudo-comment `"_key"` JSON fields in favor of native comments and clean grouping.
- Uses `yaml` (YAML 1.2, zero native deps) + `zod` for declarative schema validation and clear path-based error messages.

### Dual-Location Config Discovery
Supports running `symphony` (especially `symphony advise`) in both the main Symphony repo and installed target repos:
1. `--config <path>` (explicit CLI override)
2. `<projectRoot>/.symphony/symphony.config.yaml` (or `.yml`) — installed target repo
3. `<projectRoot>/symphony.config.yaml` (or `.yml`) — **main Symphony repo** (gitignored in `.gitignore`, alongside tracked `symphony.config.example.yaml`)
4. Optional fallback: `~/.config/symphony/config.yaml` (global user defaults for standalone `symphony advise`)

*(If only a legacy `.symphony/symphony.config.json` exists, emit a clear error directing the user to `symphony migrate`.)*

### Complete v1 → v2 Config Stanza Audit

| v1 Stanza / Keys | Action | Rationale & v2 Destination |
|---|---|---|
| `provider`, `providers` | **Refactor** | Keep `providers:` strictly for CLI transport (`bin`, `extraArgs`). Move model defaults to semantic **`models:`** roles (`workhorse`, `art`, `escalation`, `author`, `advisor`, `utility`). |
| `modelTiers`, `modelTierPolicy`, `tierRouting` | **Remove** | Existed to guard `escalation`/`fallback` and auto-promote tiers; replaced by explicit semantic roles in `models:`. |
| `escalation`, `fallback` | **Remove** | Replaced by `models.escalation` role + explicit overrides + transient retry + `flex`. |
| `jev`, `judge`, `breakdown`, `vision`, `supervisor`, `mcp`, `decomposition`, global `metric`, standalone `scheduling` | **Remove** | Replaced by Ralph loop, Advisor mode, `timeoutCheck`, updated `watch`, `models.art`, `mksglu/context-mode`, and built-in `dependsOn` DAG enforcement. |
| `flex` | **Refactor** | Remove orphaned `onUnavailable: "fallback"`; add explicit opt-in `"standard"` policy with safe default `onMaxWaitExceeded: "block"` so flex never silently incurs standard pricing. |
| `progress` | **Fold into `ralph.stallDetection`** | Keep deterministic HEAD + diff + verify fingerprinting inside Ralph; store fingerprints in SQLite. |
| `ceiling` + `timeoutMin`, `idleTimeoutMin`, `nudgeTimeoutMin`, `prepareTimeoutMin`, `maxContinuations`, `maxIterationsPerTask`, `maxTasksPerRun`, `maxCostUsdPerRun` | **Consolidate into `limits:` & `timeoutCheck:`** | `timeoutMin` → `timeoutCheck.hardTimeoutMin`; `idleTimeoutMin` → `timeoutCheck.idleFallbackMin` (fallback when `timeoutCheck` is off); `nudgeTimeoutMin`, `prepareTimeoutMin`, `maxTasksPerRun`, `maxCostUsdPerRun`, `maxCostUsdPerTask`, `maxMinutesPerTask`, `maxSubtaskDepth`, `streamRetentionDays`, `maxStreamRows` all live cleanly in `limits:`; `maxContinuations`/`maxIterationsPerTask` → `ralph.maxSessionsPerTask`. |
| `verifyCommand`, `verifyTimeoutMin`, `inferVerify`, `verifyRetries`, `verifyRepair`, `verifyRepairAttempts`, `verifyRepairTimeoutMin` | **Consolidate into `verify:`** | 7 scattered top-level keys unified in one `verify:` block. |
| `maxProgressBytes`, `progressDigest`, `inlineDesignDocs`, `repoMap`, `maxIndexBytes`, `maxTaskBytes`, `designDocs` | **Consolidate into `context:`** | Replaced legacy markdown-inlining knobs with SQLite Context Pack settings (`memoryBudgetChars`, `maxNotesPerSession`, `repoMap`, `designDocs`, `maxTaskBytes`). |
| `git` + `commitPerSession`, `commitMessageTemplate` | **Consolidate into `git:`** | All git behavior in one block. |
| `daemon` | **Remove** | Always headless by architecture. |
| `tui`, `timeZone` | **Consolidate into `ui:`** | Terminal display settings in one block. |
| `autoApprove`, `onBlocked`, `nudge` | **Consolidate into `execution:`** | Core execution flags in one block (`autoApprove` applies **only** to execution sessions, never read-only auxiliary sessions). |
| `watch` | **Update** | Default `intervalMin: 60`, hybrid event-driven (critical errors/pivots) + hourly SQLite digest. |
| `retry`, `halt`, `slack`, `hooks`, `paths`, `taskSets` | **Keep & Clean Up** | Drop legacy fixed `retry.backoffSec`; update Slack events for v2 (`advisorReview`, `ralphPivot`, `timeoutCheck`, `watch`); support `taskSets` in `symphony.db`. |

### Fixing the `flex` Stanza (Explicit Spend Safety)
In v1, `flex.onUnavailable: "fallback"` relied on the removed `fallback` stanza. In v2:
- **`onUnavailable: 'wait' | 'standard' | 'block'`** (default: **`wait`**):
  - `wait`: Poll every `pollIntervalSec` (honoring `Retry-After`) up to `maxWaitMin` (`0` = wait indefinitely).
  - `standard`: **Explicit opt-in**—strips `variantPrefix` (`flex-high` → `high`, or uses `standardVariant`) on the same provider/model.
  - `block`: Park the task and halt for a human.
- **`maxWaitMin: 0`** (default: `0`, wait indefinitely) and **`onMaxWaitExceeded: 'block' | 'fail' | 'standard'`** (default: **`block`**): Never silently switch from discounted flex pricing to full standard pricing unless the user explicitly configures `onUnavailable: standard` or `onMaxWaitExceeded: standard`.
- **Timer isolation**: Time spent in flex capacity waits is excluded from `timeoutCheck`, `limits.maxMinutesPerTask`, `retry.maxAttempts`, and `halt.maxAttemptsPerTask`.

### Minimal Starter Config (`symphony.config.yaml`)
Most projects only need a short file overriding models and optional Slack/verify settings; everything else inherits safe defaults:

```yaml
# Minimal Symphony v2 configuration (all other sections use built-in defaults)
models:
  workhorse:
    provider: opencode
    modelProvider: deepinfra
    model: deepseek-ai/DeepSeek-V4.1-Flash-1214   # Confirmed in OpenCode catalog
    variant: high
  art:
    provider: codex
    model: gpt-6.3-astra                         # User preference — verify slug via `symphony doctor` (current Codex catalog exposes `gpt-6-astra`)
    variant: high
  escalation:
    provider: codex
    model: gpt-6.3-astra                         # Verify via `symphony doctor`
    variant: high
  author:
    provider: codex
    model: gpt-6.3-astra                         # Verify via `symphony doctor`
    variant: high
  advisor:
    provider: antigravity
    model: gemini-4-neon-high                    # Confirmed via `agy models`
    variant: high

advisor:
  enabled: true

watch:
  enabled: true
  intervalMin: 60

timeoutCheck:
  enabled: true
  initialDelayMin: 25
  intervalMin: 15
```

### Full Annotated Reference (`symphony.config.example.yaml`)

```yaml
# Symphony v2 Complete Configuration Reference
# Installed target repo: .symphony/symphony.config.yaml
# Main symphony repo:    ./symphony.config.yaml (gitignored)

models:
  workhorse:
    provider: opencode
    modelProvider: deepinfra
    model: deepseek-ai/DeepSeek-V4.1-Flash-1214   # Confirmed in OpenCode DeepInfra catalog
    variant: high
  art:
    provider: codex
    model: gpt-6.3-astra                         # Unconfirmed in current local Codex catalog (`gpt-6-astra` present); doctor validates, never silently substitutes
    variant: high
  escalation:
    provider: codex
    model: gpt-6.3-astra                         # Unconfirmed; validate via `symphony doctor`
    variant: high
  author:
    provider: codex
    model: gpt-6.3-astra                         # Unconfirmed; validate via `symphony doctor`
    variant: high
  advisor:
    provider: antigravity
    model: gemini-4-neon-high                    # Confirmed via `agy models`
    variant: high
  utility:
    role: workhorse                              # Used by watch & timeoutCheck unless overridden

providers:
  opencode:    { bin: opencode, extraArgs: [] }
  codex:       { bin: codex,    extraArgs: [] }
  antigravity: { bin: agy,      extraArgs: [] }
  claude:      { bin: claude,   extraArgs: [] }
  cursor:      { bin: agent,    extraArgs: [] }
  gemini:      { bin: gemini,   extraArgs: [] }

ralph:
  enabled: true
  managerRole: author            # Read-only boundary manager role
  maxSessionsPerTask: 8          # Hard cap on fresh execution slices per top-level task
  maxSubtasksPerTask: 10         # Hard cap on created subtasks (including remediations)
  allowSubtasks: true
  allowPivot: true               # Pending tasks only; validated acyclic DAG before commit
  consultAdvisorOnPivot: true
  stallDetection:
    enabled: true
    maxRepeats: 2

advisor:
  enabled: true
  authorRole: author
  advisorRole: advisor
  preReview: true                # Author -> Advisor before execution (strictly read-only)
  postReview: true               # Advisor after verify passes (strictly read-only)
  granularity: task              # task | subtask
  maxPreRounds: 3
  onPreExhausted: block          # block (safe default) | proceed_with_advisor_notes
  maxPostRejections: 2
  timeoutMin: 15

timeoutCheck:
  enabled: true
  role: utility                  # Read-only health check LLM
  initialDelayMin: 25
  intervalMin: 15
  hardTimeoutMin: 240            # Absolute kill ceiling regardless of check verdicts
  idleFallbackMin: 20            # Used only when timeoutCheck.enabled is false
  maxRerunsOnKill: 2
  timeoutMin: 5                  # Cap for the health-check LLM session itself

watch:
  enabled: true
  role: utility                  # Read-only holistic digest LLM
  intervalMin: 60                # Hourly periodic update
  onCriticalEvents: true         # Immediate trigger on errors, halts, blocks, kills, pivots
  eventCooldownMin: 5
  timeoutMin: 5

flex:
  variantPrefix: "flex-"
  variants: []
  onUnavailable: wait            # wait (default) | block | standard (explicit spend opt-in)
  pollIntervalSec: 60
  maxWaitMin: 0                  # 0 = wait indefinitely on flex
  onMaxWaitExceeded: block       # block (safe default) | fail | standard (explicit opt-in)
  # standardVariant: high

execution:
  autoApprove: true              # Applies ONLY to execution sessions; auxiliary sessions are always read-only
  onBlocked: stop                # stop | continue
  nudgeOnMissingResult: true

context:
  memoryBudgetChars: 10000
  maxNotesPerSession: 12
  repoMap: true
  designDocs: true
  maxTaskBytes: 32768

verify:
  command: ""
  infer: true
  timeoutMin: 30
  retries: 1
  repair: false
  repairAttempts: 1
  repairTimeoutMin: 45

git:
  commitPerSession: true
  checkpointMode: commit         # commit | ref
  autoIgnoreUntracked: true
  extraIgnore: []
  commitMessageTemplate: "{id}: {title} [{status}]"

limits:
  maxTasksPerRun: 0
  maxCostUsdPerRun: 0
  maxCostUsdPerTask: 0
  maxMinutesPerTask: 0           # Excludes flex wait time
  maxSubtaskDepth: 2
  nudgeTimeoutMin: 45
  prepareTimeoutMin: 60
  streamRetentionDays: 7
  maxStreamRows: 100000

retry:
  maxAttempts: 8
  baseSec: 30
  factor: 2
  maxSec: 900
  jitter: 0.2
  honorRetryAfter: true

halt:
  maxConsecutiveFailures: 2
  maxAttemptsPerTask: 3
  onCategories: [auth, billing, usage_limit, model, config]

ui:
  tui: true
  timeZone: local

slack:
  enabled: false
  apiKeyEnv: SLACK_BOT_TOKEN
  project: ""
  channel: ""
  user: ""
  mention: true
  timeoutMs: 10000
  events:
    runStart: true
    taskStart: false
    taskDone: true
    taskFailed: true
    taskBlocked: true
    advisorReview: true
    ralphPivot: true
    timeoutCheck: true
    watch: true
    budgetClose: true
    budgetExceeded: true
    halt: true
    runEnd: true

hooks: {}
paths: {}
taskSets: []
```

---

## 7. Model Roles, Catalog Validation & Override Precedence

### Verified vs. Unconfirmed Model Identifiers
Symphony preserves the user's preferred models while enforcing **strict preflight validation**—never silently substituting a different model when a configured slug is unavailable:

| Role | Configured Preference | Provider | Catalog Verification Status (Checked Locally) |
|---|---|---|---|
| **`workhorse`** | DeepInfra DeepSeek v4.1 Flash 1214 High | `opencode` (`deepinfra`) | **Confirmed**: `deepseek-ai/DeepSeek-V4.1-Flash-1214` with variant `high` (plus `flex-high`) via `opencode api GET /api/model`. |
| **`advisor`** | Antigravity Neon High | `antigravity` (`agy`) | **Confirmed**: actual slug is **`gemini-4-neon-high`** via `agy models`. |
| **`author`**, **`art`**, **`escalation`** | Codex Astra 6.3 High | `codex` | **Unconfirmed**: current local Codex catalog exposes **`gpt-6-astra`** and has no `gpt-6.3-astra` entry yet. |
| **`utility`** | `watch` & `timeoutCheck` | Inherits `workhorse` | Inherits verified `workhorse` unless explicitly overridden. |

**Validation Policy**:
- `symphony doctor` and daemon startup validate every active role's `(provider, model, variant)` against the provider's live catalog (`opencode api GET /api/model`, `agy models`, Codex model probe/list) where exposed.
- If a configured slug (such as `gpt-6.3-astra`) is not served by the installed CLI, Symphony **fails loudly in preflight (exit `4`)** with the closest available catalog entries (e.g., *"model `gpt-6.3-astra` not found in Codex catalog; available Astra models: `gpt-6-astra`. Update `symphony.config.yaml`."*). Symphony **never silently downgrades or substitutes** another model.

### Strict Override Precedence
1. **CLI flags** (`--role`, `--provider`, `--model`, `--model-provider`, `--variant`)
2. **Environment variables** (`SYMPHONY_ROLE`, `SYMPHONY_PROVIDER`, `SYMPHONY_MODEL`, etc.)
3. **Human-authored task front matter** (`role: art` or explicit `provider:`/`model:`/`variant:`, stored in `tasks.human_override_json`)
4. **Ralph / Advisor dynamic role assignment** (`tasks.assigned_role` — **cannot** override a human-authored task override unless the human clears it via `symphony steer` or edits the task file)
5. **Default**: `models.workhorse`

---

## 8. Default Execution: Ralph Loop & Lifecycle Guarantees

### Core Philosophy
Every execution session runs in a **fresh context window**, while continuity, subtasks, decisions, and learned notes live in **SQLite + Git**. The Ralph Boundary Manager (`ralph.managerRole`, strictly **read-only**) manages the **start** and **finish** edges of **every execution session**.

### Authoritative Per-Session Lifecycle

```mermaid
sequenceDiagram
    participant D as Daemon (Ralph Loop)
    participant DB as SQLite Memory
    participant ADV as Advisor Mode (read-only)
    participant BM as Boundary Manager (read-only)
    participant EX as Execution Agent (Fresh Session)
    participant TC as timeoutCheck (read-only)

    D->>DB: Load task, dependencies, human overrides, active memory
    opt Advisor enabled & preReview (granularity: task) & not yet approved
        D->>ADV: Author <-> Advisor Pre-Review (maxPreRounds)
        alt Exhausted without approval & onPreExhausted == block
            D->>DB: Mark task BLOCKED (needs_attention) & halt/stop
        else Approved
            D->>DB: Persist implementation_plan & design decisions
        end
    end

    loop Per fresh session (while slices remain & within deterministic limits)
        D->>BM: Start Boundary (Context Pack, remaining slices, role catalog)
        BM-->>D: Bounded slice (or new subtasks T05.1..N), focused brief, recommended role
        Note over D: Human front-matter override ALWAYS wins over BM role recommendation
        D->>DB: Persist subtask rows + task_dependencies (validated acyclic)
        opt Advisor enabled & granularity == subtask
            D->>ADV: Subtask Pre-Review
        end

        D->>EX: Spawn fresh headless execution session (role: workhorse/art/escalation)
        par Monitored by timeoutCheck
            TC-->>D: Non-overlapping check (initialDelayMin -> intervalMin, fenced by session_id + check_seq)
            Note over TC,EX: On kill_and_rerun: checkpoint worktree -> await exit -> log diagnosis -> rerun
        end
        EX-->>D: Exit + worktree diff + summary

        D->>D: Run deterministic verify + acceptance gates + progress fingerprint
        opt verify failed & verify.repair == true
            D->>EX: Focused repair session (bounded by verify.repairAttempts) + re-verify
        end

        D->>BM: Finish Boundary (diff + verify/gate results + summary + holistic goal)
        BM-->>D: Extracted knowledge_notes, handoff, slice status, optional pivot proposal
        D->>DB: Persist knowledge_notes (FTS5 synced) & handoff

        opt Pivot proposed (pending tasks/subtasks ONLY)
            D->>D: Validate acyclic DAG + untouched completed tasks
            opt advisor.enabled & consultAdvisorOnPivot
                D->>ADV: Validate pivot against holistic design/goals
            end
            D->>DB: Apply subtask/roadmap reorder & record pivot decision
        end

        D->>D: Checkpoint slice (commit or refs/symphony/checkpoints/...)
    end

    opt All slices complete & Advisor postReview enabled
        D->>D: Snapshot candidate tree (HEAD in commit mode; latest checkpoint ref tree in ref mode)
        D->>ADV: Post-Review (approved plan + taskBaseSha..candidateTree diff + gate evidence)
        alt Verdict == APPROVED
            D->>DB: Record approved_tree_sha = candidateTree
            D->>D: Re-verify current tree === approved_tree_sha before final commit (invalidate if drifted)
            D->>D: Finalize task commit & mark DONE
        else Verdict == NEEDS_CHANGES (within maxPostRejections & maxSubtasksPerTask)
            D->>DB: Queue bounded remediation subtask (optional role: escalation) & loop
        else Verdict == PIVOT_NEEDED
            D->>DB: Record pivot decision & update pending downstream tasks
        else Verdict == BLOCKED or maxPostRejections reached
            D->>DB: Mark task BLOCKED (needs_attention) + Slack/Watch alert
        end
    end
```

### Lifecycle Invariants & Failure Matrix

| Condition | Deterministic Guarantee |
|---|---|
| **Human model override vs. Ralph/Advisor** | `tasks.human_override_json` (CLI/env/front matter) **always** takes precedence over Ralph/Advisor role recommendations. |
| **Mid-run pivots & DAG safety** | Pivots may only modify `status = 'pending'` tasks/subtasks; completed/running tasks are immutable. Before writing, Symphony runs full acyclic DAG validation (`task_dependencies` + `ROADMAP.md`). Invalid pivots are rejected, logged, and execution continues safely. |
| **Checkpointing vs. final commit & tree-bound approval** | With `git.checkpointMode: commit`, each green slice commits as `T05.1: ... [continue]` and the candidate tree for Advisor post-review is the current worktree/HEAD. With `git.checkpointMode: ref`, `HEAD` stays unchanged until approval while slices are stored under `refs/symphony/checkpoints/<task>/<slice>`; Advisor post-review diffs `taskBaseSha..<candidateCheckpointRef>` (never `taskBaseSha..HEAD`, which would be empty). In **both** modes, approval is bound to the exact `approved_tree_sha`; before finalizing the branch commit, the daemon verifies the candidate tree still matches `approved_tree_sha` and invalidates approval if any subsequent change occurred. |
| **Unavailable Ralph / Advisor LLM** | Transient faults use exponential retry backoff; fatal faults (auth/billing/missing model/exhausted retries) **halt** the run (`category: 'advisor_unavailable'` or `'ralph_unavailable'`) rather than silently bypassing configured guardrails. |
| **Recursive remediation / runaway spend** | Enforced deterministically by the daemon—no LLM can exceed `ralph.maxSessionsPerTask`, `ralph.maxSubtasksPerTask`, `advisor.maxPostRejections`, `limits.maxSubtaskDepth`, `limits.maxCostUsdPerTask`, `limits.maxCostUsdPerRun`, or `ralph.stallDetection.maxRepeats`. |

---

## 9. Advisor Mode & Enforced Read-Only Auxiliary Sessions

### Roles & Defaults
- **Author LLM** (`models.author`, preferred: Codex Astra 6.3 High — validated via `doctor`): Evaluates task design against the live codebase & SQLite memory and drafts concrete implementation plans.
- **Advisor LLM** (`models.advisor`, confirmed: **`gemini-4-neon-high`** via Antigravity): Independently critiques plans pre-execution and verifies completed work post-execution.

### Enforced Read-Only Permissions for All Auxiliary Sessions (Fail-Closed)
Every non-execution session (`advisor_pre`, `advisor_post`, `author_review`, `ralph_start`, `ralph_end`, `watch`, `timeout_check`, and `symphony advise`) **must** be prevented from writing to the live repository, completely independent of `execution.autoApprove`. Merely omitting `--auto`, emitting a warning, or setting `cwd` to a read-only snapshot directory alone is **not** sufficient (an agent with filesystem or shell tools can still traverse to the live checkout via relative or absolute paths). Each auxiliary session must satisfy one of these **enforceable** isolation modes:

1. **Enforced provider read-only sandbox or OS-level filesystem confinement**:
   - **Codex**: `--sandbox read-only --ask-for-approval never` (never `--dangerously-bypass-approvals-and-sandbox`).
   - **OpenCode**: explicit per-invocation `OPENCODE_CONFIG_CONTENT` (with `--standalone`) denying `edit`, `write`, `patch`, and `bash` permissions (or an enforced read-only agent profile).
   - **Antigravity (`agy`)** / **Claude** / **Gemini** / **Cursor**: verified CLI read-only / tool-denylist flags, **or** OS-enforced confinement (e.g., Landlock / Seatbelt / container / restricted OS sandbox that denies writes to the live checkout regardless of path).
2. **Evidence-only session (no repository/shell tools)**: Disable all filesystem and shell tools on the auxiliary session and supply the bounded evidence bundle (diff, task spec, Context Pack, stream tail) inline in the prompt.

**Fail-Closed Guarantee**: If a configured auxiliary provider cannot enforce either (1) a verified read-only/OS-confined sandbox denying writes to the live checkout or (2) an evidence-only tool-disabled session, `symphony doctor` and daemon startup **fail closed (exit `4`)** rather than running an unguarded write-capable auxiliary session.

### Pre-Execution & Post-Execution Guarantees
- **Pre-execution**: Author drafts/validates the plan → Advisor critiques → bounded convergence (`advisor.maxPreRounds`, default `3`). If rounds exhaust without agreement, `advisor.onPreExhausted` defaults to **`block`** (parks task for human decision rather than burning execution cost on an unapproved plan).
- **Post-execution**: Runs **after** deterministic `verify` and acceptance gates pass. Advisor inspects the diff between `taskBaseSha` and the **actual candidate tree** (`HEAD`/worktree in `checkpointMode: commit`, or the latest `refs/symphony/checkpoints/<task>/...` ref in `checkpointMode: ref`), plus the approved plan and gate evidence, returning `APPROVED`, `NEEDS_CHANGES`, `PIVOT_NEEDED`, or `BLOCKED`. `APPROVED` is cryptographically bound to `tasks.approved_tree_sha` and automatically invalidated if any file or ref changes before final commit.

---

## 10. Mini Advisor CLI (`symphony advise`)

A standalone refinement loop for markdown proposals, RFCs, or architectural queries—**requiring no `ROADMAP.md`, no `symphony init`, and no running daemon**.

### CLI Interface
```bash
symphony advise docs/v2-proposal.md --out docs/v2-proposal-final.md
symphony --advise docs/v2-proposal.md --out docs/v2-proposal-final.md
symphony advise --query "Design a zero-downtime auth token migration" --out docs/auth-rfc.md

# Optional flags:
#   --max-rounds N            (default: 5)
#   --context path1,path2     (extra reference paths)
#   --author-role / --advisor-role
#   --transcript <path>       (save full dialogue transcript)
```

### Strict Same-Draft Convergence Contract
To guarantee genuine mutual agreement—never silently writing an unapproved draft as final:

1. **Round 1**: Advisor LLM (`readOnly: true`) critiques the input `.md` or query (with read-only repo access) → Author LLM (`readOnly: true`, returning markdown text to Symphony) incorporates feedback and produces **Draft 1** (`draft_sha256 = H1`) + response + `AUTHOR_STATUS: SATISFIED | REVISE`.
2. **Round 2..N**: Advisor LLM reviews **Draft k** (`Hk`) + Author's reply and emits `ADVISOR_STATUS: SATISFIED | REVISE` + feedback.
   - **Convergence condition**: Terminates with success **only** when `AUTHOR_STATUS == SATISFIED` **and** `ADVISOR_STATUS == SATISFIED` on the **exact same `draft_sha256` (`Hk`)**.
   - If Author modifies the draft in response to any comment, the draft hash changes (`H(k+1) != Hk`), so Advisor **must** confirm `H(k+1)` before convergence is declared.
3. **Output & Exit Codes**:
   - **Mutual agreement reached**: Atomically writes the agreed draft to `--out <output.md>` (creating parent dirs if needed, saving a backup if overwriting in-place), logs transcript & cost, and exits **`0`**.
   - **Exhausted `--max-rounds` without agreement**:
     - Leaves `--out <output.md>` **untouched** (never publishes an unapproved document as the final output).
     - Writes the latest draft plus an appendix of open disagreements to `.symphony/runs/advise-<stamp>/unresolved-draft.md` (and prints its exact path).
     - Exits with distinct nonzero code **`5`** (`advise_unconverged`), so scripts/CI reliably detect disagreement.
4. **Dual-Location Config**: Works identically in the main `symphony` repo (reading gitignored `./symphony.config.yaml`) and in installed target repos (reading `.symphony/symphony.config.yaml`).

---

## 11. Modernized `timeoutCheck` & `watch` Modes

### `timeoutCheck` (Read-Only, Verdict-Fenced, Checkpoint-Preserving)

Replaces `supervisor` and naive static idle timeouts with a two-stage LLM health monitor:

1. **Schedule**: Fires at `initialDelayMin` (default `25`m), then every `intervalMin` (default `15`m), bounded by `hardTimeoutMin` (default `240`m). Paused automatically during `flex` waits.
2. **Read-Only Evidence Snapshot**: Task/subtask goal, elapsed time, time since last output, last ~40 stream events, worktree diff delta since session start AND since the previous check, and child-process CPU/alive state.
3. **Fault & Race-Condition Safety**:
   - **Check LLM fails / times out / returns malformed output**: **Never** kills the execution session. Logs an `inconclusive` warning event in SQLite; after 2 consecutive inconclusive checks, triggers a `watch` alert. `hardTimeoutMin` remains the absolute ceiling.
   - **Non-overlapping checks + strict `(session_id, check_seq)` verdict fencing**:
     - Checks **never overlap**: the next `intervalMin` timer is armed only *after* the current check settles (at most one in-flight `timeoutCheck` per session).
     - Every check binds `(session_id, check_seq)` where `check_seq` increments monotonically per session. Before acting on any verdict, the daemon validates **all four** conditions: `activeSession.id === check.session_id && activeSession.isRunning && check.check_seq === activeSession.currentCheckSeq && check.check_seq > activeSession.lastAppliedCheckSeq`, then advances `lastAppliedCheckSeq = check.check_seq`. Any late, duplicate, or out-of-order verdict is discarded and logged as `stale_verdict`.
   - **Safe `kill_and_rerun` (zero overlap, zero lost work)**:
     1. Captures a safety git checkpoint of uncommitted worktree changes (`refs/symphony/checkpoints/<task>/timeout-<session>`) + diff stat so recoverable progress is preserved.
     2. Signals the entire child process tree (`SIGTERM` → grace → `SIGKILL` / Windows `taskkill /T /F`) and **awaits full process exit + closed stdio pipes (`await activeSession.done`)** before spawning any rerun—guaranteeing zero overlapping subprocesses.
     3. Writes the LLM's diagnosis + checkpoint ref to SQLite `knowledge_notes` (`category: 'timeout_diagnosis'`) so the fresh rerun avoids the same trap (up to `maxRerunsOnKill`, after which the task parks as `blocked`).
   - **`block` verdict**: Stops the active process tree cleanly (with checkpoint), marks the task `blocked`, and notifies `watch`/Slack.

### Updated `watch` Mode (Critical Events + Hourly Holistic SQLite Digest)

- **Cadence**: Immediately fires on critical SQLite events (errors, halts, blocks, `timeoutCheck` kills, repeated failures, major Ralph pivots) with a `5`-minute cooldown debounce; otherwise runs every **`intervalMin: 60`** (hourly).
- **SQLite-Backed Context (Read-Only)**: Queries completed tasks/subtasks, active complex/long-running task elapsed time & recent `timeoutCheck` verdicts, recorded `decisions` & unexpected pivots, critical `knowledge_notes`, errors/flex waits, and role-level cost burn rate.
- **Principal-Engineer Summary**: Reports momentum, long-running complex task health/trajectory, unexpected pivots & rationale, and immediate risks to the TUI Watch banner, SQLite `events`, and Slack.

---

## 12. Additional Recommendations

1. **Bundle with `esbuild` + Built-in `node:sqlite`**: Bundle `src/cli.ts` plus pure-JS deps (`ink`, `react`, `yaml`, `zod`) into `dist/` (keeping `node:*` external and stubbing `react-devtools-core`) so `<target>/.symphony/` keeps its zero-`node_modules`, zero-`node-gyp` drop-in install via `install.sh` / `install.ps1`.
2. **Upgrade `src/providers/antigravity.ts` to a First-Class Adapter**: Currently a 27-line `GenericParser` stub. Upgrade to full JSON event/usage/cost parsing, `agy models` catalog validation, `authCheckArgs` in `doctor`, and read-only enforcement—and handle effort-encoded slugs like `gemini-4-neon-high` cleanly without conflicting `--effort` flags.
3. **Decompose `runner.ts` (2,670 LOC) and `config.ts` (2,260 LOC)**: Split into `src/config/`, `src/store/`, `src/daemon/`, `src/ralph/`, `src/advisor/`, `src/monitors/`, `src/tui/`, and `src/providers/`.
4. **Preserve Deterministic Acceptance Gates (`src/acceptance.ts`)**: Removing `judge` and `vision` deletes **only** `visual-semantic` (which depended on `vision`) and the unused `semantic` stub. Retain all deterministic gates (`verify`, `diff`, `metric`, shell-backed `visual-regression`/`visual-layout`, and cryptographic revision-bound `human` approvals + `symphony approve`), migrating their append-only evidence and approvals into SQLite (`gate_results`, `approvals`) so verification rigor is never weakened.
5. **Role-Level Cost & Token Attribution**: Record `kind` and `role` on every `sessions` row and surface a per-role cost breakdown (`Exec · Advisor · Ralph · Watch/Check`) in `symphony status` and the Ink TUI.
6. **Smooth Migration (`symphony migrate`)**: Convert v1 `.symphony/symphony.config.json` → commented `.symphony/symphony.config.yaml` (reporting removed stanzas) and optionally seed `symphony.db` from existing `state.json` and `docs/progress/*.md`.
7. **v2.1 Candidates (Deferred)**: Optional `git worktree` isolation per daemon (enabling concurrent task sets without checkout contention) and a read-only local web dashboard over `symphony.db`.

---

## 13. Phased Implementation Plan & Failure-Oriented Test Gates

| Phase | Scope | Verification & Failure-Oriented Acceptance Tests |
|---|---|---|
| **Phase 1: Cleanup, YAML/Zod & SQLite Foundation** | Delete legacy modes (`jev`, `judge`, `fallback`, `breakdown`, `vision`, `supervisor`, `mcp`, `escalation`, `routing`, `decomposition`). Add `yaml`, `zod`, `esbuild`. Implement dual-location YAML config loader, semantic `models:` roles, catalog validation, fixed `flex`, and SQLite store (`src/store/`) requiring Node >= 24 LTS with FTS5 capability check, schema migrations + `'rebuild'`, triggers, and `symphony memory` CLI. | **Tests:** FTS5 instant search after INSERT/UPDATE/DELETE for both `knowledge_notes` and `decisions`; pre-existing records migrated/imported before FTS5 enablement become searchable via `'rebuild'`; runtime lacking FTS5 fails fast (exit `4`) before mutating DB; unconfirmed model slug fails preflight loudly without substitution; corrupted/interrupted SQLite WAL recovery & idempotent migration re-run; event retention pruning. |
| **Phase 2: Always-Headless Daemon & Ink TUI** | Single daemon-first engine with atomic checkout lock, startup ack, serialized confirmed-dead-PID stale-lock recovery (`.symphony/daemon.recovery.lock` + ownership revalidation), orphan subprocess cleanup, run-scoped `control_queue`, async `runVerify`, and `--wait`. Replace custom `src/tui/` with Ink attach-only client (`q` detaches, `S` Stop menu). Update `install.sh` / `install.ps1` for `esbuild` bundle. | **Tests:** Two concurrent task sets on the same checkout fail atomically with exit `4`; live PID with stale heartbeat is **never** auto-replaced (exits `4` instead); two launchers simultaneously recovering the same abandoned dead-PID lock serialize through the recovery lock so **exactly one** acquires ownership and the winner's live lock is never clobbered; simulated daemon `SIGKILL` crash → confirmed dead PID lock reclaimed, orphan child killed, interrupted session reconciled without burning attempts; stale `control_queue` commands from a dead `run_id` marked `expired`; TUI `q`/close leaves daemon running; `--wait` propagates exit codes `0/2/3/4`. |
| **Phase 3: Provider Upgrades, Ralph Loop & `timeoutCheck`** | Upgrade `antigravity.ts` (JSON parser, catalog check, enforceable read-only). Implement per-session Ralph loop (`Start`/`Finish` boundaries inside loop, `task_dependencies` DAG validation, human-override precedence, `checkpointMode: commit\|ref`, anti-thrash stall detection). Implement non-overlapping, `(session_id, check_seq)`-fenced `timeoutCheck`. | **Tests:** Human front-matter model override beats Ralph role assignment; cyclic or completed-task pivot rejected safely; `timeoutCheck` malformed/timed-out LLM returns `inconclusive` without killing execution; overlapping checks prohibited and out-of-order/stale `(session_id, check_seq)` verdicts discarded; `kill_and_rerun` checkpoints dirty worktree and awaits full child exit before spawning rerun (no process overlap). |
| **Phase 4: Advisor Mode, `symphony advise` CLI & Updated `watch`** | Implement fail-closed read-only Advisor pre/post reviews (candidate checkpoint tree review + `approved_tree_sha` binding/invalidation) integrated with Ralph. Build standalone `symphony advise` CLI with same-draft hash convergence and exit `5` on exhaustion. Rewrite `watch` for critical events + hourly SQLite digest. | **Tests:** Auxiliary provider lacking enforceable read-only/OS-confined sandbox or evidence-only mode fails closed (exit `4`, never relying on read-only `cwd` alone); Advisor post-review in `checkpointMode: ref` diffs `taskBaseSha..candidateRef` (non-empty) and invalidates approval if tree drifts before final commit; Advisor pre-review exhaustion respects `onPreExhausted: block`; Advisor unavailable halts; `symphony advise` writes `--out` only on same-draft mutual `SATISFIED` and exits `5` leaving `--out` untouched on disagreement; works in main repo root with gitignored `symphony.config.yaml` and no `ROADMAP.md`. |
| **Phase 5: Acceptance Gate Migration, `symphony migrate` & Docs** | Remove `visual-semantic`/`semantic` from `acceptance.ts` while preserving all deterministic gates & `symphony approve` backed by SQLite `gate_results`/`approvals`. Implement `symphony migrate`. Update `README.md`, `Models.md`, `symphony.config.example.yaml`, and `.gitignore`. | **Tests:** Deterministic `verify`/`diff`/`human` acceptance gates and revision-bound approvals still reject stale revisions after migration to SQLite; `symphony migrate` cleanly converts a v1 config + `state.json` fixture; full `npm run build && npm run typecheck && npm test` green. |
