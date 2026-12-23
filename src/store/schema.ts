/**
 * SQLite schema migrations for Symphony v2.
 *
 * Migration 1 creates the operational tables. Migration 2 enables FTS5 search for knowledge
 * notes and decisions and rebuilds the indexes, so rows imported before FTS5 existed become
 * searchable immediately. Every migration runs inside its own BEGIN IMMEDIATE transaction.
 */
export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const CORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id              TEXT PRIMARY KEY,
  task_set        TEXT NOT NULL DEFAULT 'default',
  pid             INTEGER NOT NULL,
  branch          TEXT,
  status          TEXT NOT NULL,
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

CREATE TABLE IF NOT EXISTS tasks (
  id                  TEXT NOT NULL,
  task_set            TEXT NOT NULL DEFAULT 'default',
  parent_id           TEXT,
  phase               TEXT,
  title               TEXT NOT NULL,
  sort_order          INTEGER NOT NULL,
  status              TEXT NOT NULL,
  assigned_role       TEXT,
  human_override_json TEXT,
  implementation_plan TEXT,
  task_file           TEXT,
  base_sha            TEXT,
  pre_task_ref        TEXT,
  checkpoint_ref      TEXT,
  approved_tree_sha   TEXT,
  final_commit_sha    TEXT,
  attempts            INTEGER NOT NULL DEFAULT 0,
  transient_retries   INTEGER NOT NULL DEFAULT 0,
  timeout_kills       INTEGER NOT NULL DEFAULT 0,
  post_rejections     INTEGER NOT NULL DEFAULT 0,
  last_fingerprint    TEXT,
  stall_repeats       INTEGER NOT NULL DEFAULT 0,
  summary             TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (task_set, id)
);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_set    TEXT NOT NULL DEFAULT 'default',
  task_id     TEXT NOT NULL,
  depends_on  TEXT NOT NULL,
  PRIMARY KEY (task_set, task_id, depends_on),
  FOREIGN KEY (task_set, task_id) REFERENCES tasks(task_set, id) ON DELETE CASCADE,
  FOREIGN KEY (task_set, depends_on) REFERENCES tasks(task_set, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS sessions (
  id               TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL REFERENCES runs(id),
  task_set         TEXT NOT NULL,
  task_id          TEXT,
  kind             TEXT NOT NULL,
  role             TEXT,
  provider         TEXT NOT NULL,
  model            TEXT,
  variant          TEXT,
  read_only        INTEGER NOT NULL DEFAULT 0,
  child_pid        INTEGER,
  provider_sid     TEXT,
  status           TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_sessions_run ON sessions(run_id);
CREATE INDEX IF NOT EXISTS idx_sessions_task ON sessions(task_set, task_id);

CREATE TABLE IF NOT EXISTS knowledge_notes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_set        TEXT NOT NULL DEFAULT 'default',
  task_id         TEXT,
  session_id      TEXT REFERENCES sessions(id),
  category        TEXT NOT NULL,
  title           TEXT NOT NULL,
  content         TEXT NOT NULL,
  scope_paths     TEXT NOT NULL DEFAULT '[]',
  tags            TEXT NOT NULL DEFAULT '[]',
  importance      INTEGER NOT NULL DEFAULT 2,
  superseded_by   INTEGER REFERENCES knowledge_notes(id),
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_task ON knowledge_notes(task_set, task_id);

CREATE TABLE IF NOT EXISTS decisions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_set        TEXT NOT NULL DEFAULT 'default',
  task_id         TEXT,
  session_id      TEXT REFERENCES sessions(id),
  kind            TEXT NOT NULL,
  summary         TEXT NOT NULL,
  rationale       TEXT NOT NULL,
  affected_tasks  TEXT NOT NULL DEFAULT '[]',
  superseded_by   INTEGER REFERENCES decisions(id),
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_task ON decisions(task_set, task_id);

CREATE TABLE IF NOT EXISTS gate_results (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_set        TEXT NOT NULL DEFAULT 'default',
  task_id         TEXT NOT NULL,
  criterion_id    TEXT NOT NULL,
  gate_kind       TEXT NOT NULL,
  status          TEXT NOT NULL,
  revision_tree   TEXT NOT NULL,
  evidence_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gate_results_task ON gate_results(task_set, task_id);

CREATE TABLE IF NOT EXISTS approvals (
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
CREATE INDEX IF NOT EXISTS idx_approvals_task ON approvals(task_set, task_id);

CREATE TABLE IF NOT EXISTS events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id          TEXT,
  task_set        TEXT NOT NULL DEFAULT 'default',
  task_id         TEXT,
  session_id      TEXT,
  type            TEXT NOT NULL,
  level           TEXT NOT NULL DEFAULT 'info',
  message         TEXT NOT NULL,
  payload_json    TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_run_id ON events(run_id, id);
CREATE INDEX IF NOT EXISTS idx_events_type_created ON events(type, created_at);

CREATE TABLE IF NOT EXISTS steering (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_set        TEXT NOT NULL DEFAULT 'default',
  task_id         TEXT NOT NULL,
  author          TEXT,
  note            TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  consumed_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_steering_task ON steering(task_set, task_id, consumed_at);

CREATE TABLE IF NOT EXISTS control_queue (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  target_run_id   TEXT NOT NULL,
  task_set        TEXT NOT NULL DEFAULT 'default',
  action          TEXT NOT NULL,
  args_json       TEXT,
  status          TEXT NOT NULL DEFAULT 'pending',
  response_msg    TEXT,
  created_at      TEXT NOT NULL,
  handled_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_control_pending ON control_queue(target_run_id, status, id);
`;

const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
  title, content, scope_paths, tags,
  content='knowledge_notes', content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS knowledge_notes_ai AFTER INSERT ON knowledge_notes BEGIN
  INSERT INTO knowledge_fts(rowid, title, content, scope_paths, tags)
  VALUES (new.id, new.title, new.content, new.scope_paths, new.tags);
END;

CREATE TRIGGER IF NOT EXISTS knowledge_notes_ad AFTER DELETE ON knowledge_notes BEGIN
  INSERT INTO knowledge_fts(knowledge_fts, rowid, title, content, scope_paths, tags)
  VALUES ('delete', old.id, old.title, old.content, old.scope_paths, old.tags);
END;

CREATE TRIGGER IF NOT EXISTS knowledge_notes_au AFTER UPDATE ON knowledge_notes BEGIN
  INSERT INTO knowledge_fts(knowledge_fts, rowid, title, content, scope_paths, tags)
  VALUES ('delete', old.id, old.title, old.content, old.scope_paths, old.tags);
  INSERT INTO knowledge_fts(rowid, title, content, scope_paths, tags)
  VALUES (new.id, new.title, new.content, new.scope_paths, new.tags);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS decisions_fts USING fts5(
  kind, summary, rationale, affected_tasks,
  content='decisions', content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS decisions_ai AFTER INSERT ON decisions BEGIN
  INSERT INTO decisions_fts(rowid, kind, summary, rationale, affected_tasks)
  VALUES (new.id, new.kind, new.summary, new.rationale, new.affected_tasks);
END;

CREATE TRIGGER IF NOT EXISTS decisions_ad AFTER DELETE ON decisions BEGIN
  INSERT INTO decisions_fts(decisions_fts, rowid, kind, summary, rationale, affected_tasks)
  VALUES ('delete', old.id, old.kind, old.summary, old.rationale, old.affected_tasks);
END;

CREATE TRIGGER IF NOT EXISTS decisions_au AFTER UPDATE ON decisions BEGIN
  INSERT INTO decisions_fts(decisions_fts, rowid, kind, summary, rationale, affected_tasks)
  VALUES ('delete', old.id, old.kind, old.summary, old.rationale, old.affected_tasks);
  INSERT INTO decisions_fts(rowid, kind, summary, rationale, affected_tasks)
  VALUES (new.id, new.kind, new.summary, new.rationale, new.affected_tasks);
END;

INSERT INTO knowledge_fts(knowledge_fts) VALUES('rebuild');
INSERT INTO decisions_fts(decisions_fts) VALUES('rebuild');
`;

const TASK_BRANCH_SCHEMA = `
ALTER TABLE tasks ADD COLUMN branch TEXT;
`;

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'core-schema', sql: CORE_SCHEMA },
  { version: 2, name: 'fts5-search', sql: FTS_SCHEMA },
  { version: 3, name: 'task-branch', sql: TASK_BRANCH_SCHEMA },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;
