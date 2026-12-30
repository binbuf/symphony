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

const GOAL_DRIVEN_SCHEMA = `
ALTER TABLE runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'roadmap';
ALTER TABLE runs ADD COLUMN goals_sha256 TEXT;
ALTER TABLE runs ADD COLUMN design_manifest_sha256 TEXT;
ALTER TABLE runs ADD COLUMN goals_approved_tree_sha TEXT;

ALTER TABLE tasks ADD COLUMN mode_scope TEXT NOT NULL DEFAULT 'roadmap';
ALTER TABLE tasks ADD COLUMN origin TEXT NOT NULL DEFAULT 'roadmap';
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
  base_sha                TEXT NOT NULL,
  last_goals_sha256       TEXT,
  last_design_sha256      TEXT,
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS goals (
  id                  TEXT NOT NULL,
  task_set            TEXT NOT NULL DEFAULT 'default',
  priority            TEXT NOT NULL DEFAULT 'must',
  tags_json           TEXT NOT NULL DEFAULT '[]',
  title               TEXT NOT NULL,
  description         TEXT NOT NULL,
  acceptance_json     TEXT,
  sort_order          INTEGER NOT NULL DEFAULT 0,
  status              TEXT NOT NULL DEFAULT 'unmet',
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
  decision                TEXT NOT NULL,
  rationale               TEXT NOT NULL,
  selected_task_id        TEXT,
  goal_snapshot_json      TEXT NOT NULL DEFAULT '[]',
  gaps_json               TEXT NOT NULL DEFAULT '[]',
  lookahead_json          TEXT NOT NULL DEFAULT '[]',
  progress_vector_json    TEXT,
  verify_status           TEXT,
  stop_audit_verdict      TEXT,
  stop_audit_feedback     TEXT,
  created_at              TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gap_assessments_run ON gap_assessments(run_id, assessment_num);

CREATE TABLE IF NOT EXISTS review_passes (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id                  TEXT NOT NULL REFERENCES runs(id),
  task_set                TEXT NOT NULL DEFAULT 'default',
  cycle_num               INTEGER NOT NULL,
  pass_kind               TEXT NOT NULL,
  trigger_reason          TEXT NOT NULL,
  source_task_id          TEXT,
  base_sha                TEXT,
  reviewed_tree_sha       TEXT NOT NULL,
  goals_sha256            TEXT NOT NULL,
  design_manifest_sha256  TEXT NOT NULL,
  covered_files_json      TEXT NOT NULL DEFAULT '[]',
  session_id              TEXT REFERENCES sessions(id),
  status                  TEXT NOT NULL,
  verdict                 TEXT,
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
  pass_kind           TEXT NOT NULL,
  session_id          TEXT REFERENCES sessions(id),
  reviewed_tree_sha   TEXT NOT NULL,
  source_task_id      TEXT,
  finding_key         TEXT NOT NULL,
  severity            TEXT NOT NULL,
  category            TEXT NOT NULL,
  title               TEXT NOT NULL,
  detail              TEXT NOT NULL,
  files_json          TEXT NOT NULL DEFAULT '[]',
  recommendation      TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'open',
  resolved_by_task_id TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_review_findings_key
  ON review_findings(task_set, pass_kind, finding_key);
CREATE INDEX IF NOT EXISTS idx_review_findings_open
  ON review_findings(task_set, status, severity);
`;

const TASK_SELECTION_CONTEXT_SCHEMA = `
ALTER TABLE tasks ADD COLUMN selection_context TEXT;
`;

export const ADVISOR_TASK_EPOCHS = `
-- Keep reset generations separate so task rows in existing pilot stop receipts stay byte-stable.
CREATE TABLE IF NOT EXISTS advisor_task_epochs (
  task_set TEXT NOT NULL, task_id TEXT NOT NULL, generation INTEGER NOT NULL,
  PRIMARY KEY(task_set,task_id)
);
CREATE TRIGGER IF NOT EXISTS advisor_task_deleted AFTER DELETE ON tasks BEGIN
  UPDATE advisor_disputes SET phase='invalid', updated_at=CURRENT_TIMESTAMP
    WHERE task_set=OLD.task_set AND subject=OLD.id AND gate IN ('advisor_post','pivot') AND phase IN ('active','ready');
  INSERT INTO advisor_task_epochs VALUES(OLD.task_set,OLD.id,1)
    ON CONFLICT(task_set,task_id) DO UPDATE SET generation=generation+1;
END;
CREATE TRIGGER IF NOT EXISTS advisor_task_closed AFTER UPDATE OF status ON tasks
WHEN NEW.status IN ('accepted','superseded') AND OLD.status <> NEW.status BEGIN
  UPDATE advisor_disputes SET phase='invalid', updated_at=CURRENT_TIMESTAMP
    WHERE task_set=OLD.task_set AND subject=OLD.id AND gate IN ('advisor_post','pivot') AND phase IN ('active','ready');
  INSERT INTO advisor_task_epochs VALUES(OLD.task_set,OLD.id,1)
    ON CONFLICT(task_set,task_id) DO UPDATE SET generation=generation+1;
END;
`;

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'core-schema', sql: CORE_SCHEMA },
  { version: 2, name: 'fts5-search', sql: FTS_SCHEMA },
  { version: 3, name: 'task-branch', sql: TASK_BRANCH_SCHEMA },
  { version: 4, name: 'goal-driven-mode', sql: GOAL_DRIVEN_SCHEMA },
  { version: 5, name: 'task-selection-context', sql: TASK_SELECTION_CONTEXT_SCHEMA },
  { version: 6, name: 'review-coverage', sql: `
ALTER TABLE review_passes ADD COLUMN review_policy TEXT;
ALTER TABLE review_passes ADD COLUMN review_scope TEXT CHECK (review_scope IN ('task_diff','holistic'));
` },
  { version: 7, name: 'task-verification', sql: `
ALTER TABLE tasks ADD COLUMN verification_state TEXT NOT NULL DEFAULT 'unverified'
  CHECK (verification_state IN ('passed','failed','unverified'));
ALTER TABLE tasks ADD COLUMN verified_tree_sha TEXT;
` },
  { version: 8, name: 'pilot-workspace-identity', sql: `
CREATE TABLE workspaces (
  id                    TEXT PRIMARY KEY NOT NULL,
  task_set              TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (task_set <> 'default'),
  owner_root            TEXT NOT NULL,
  common_git_dir        TEXT NOT NULL,
  repo_hash             TEXT NOT NULL,
  workspaces_dir        TEXT NOT NULL,
  branch                TEXT NOT NULL UNIQUE,
  worktree_path         TEXT NOT NULL UNIQUE,
  base_sha              TEXT NOT NULL,
  current_sha           TEXT,
  assessment_tree_sha   TEXT,
  candidate_tree_sha    TEXT,
  contract_revision     TEXT,
  status                TEXT NOT NULL DEFAULT 'preparing',
  created_at            TEXT NOT NULL,
  active_elapsed_ms     INTEGER NOT NULL DEFAULT 0 CHECK(active_elapsed_ms >= 0),
  active_since          TEXT,
  heartbeat_at          TEXT,
  expires_at            TEXT
);
ALTER TABLE runs ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);
CREATE INDEX idx_runs_workspace ON runs(workspace_id) WHERE workspace_id IS NOT NULL;

-- A nullable FK alone would allow an ordinary run on a pilot set, or a run
-- carrying a different set's workspace. Match exact spelling even on Windows.
CREATE TRIGGER runs_workspace_insert BEFORE INSERT ON runs
WHEN NEW.workspace_id IS NOT (SELECT id FROM workspaces WHERE task_set = NEW.task_set)
  OR (NEW.workspace_id IS NOT NULL AND (NEW.mode <> 'goals'
    OR NEW.task_set <> (SELECT task_set FROM workspaces WHERE id = NEW.workspace_id)))
BEGIN SELECT RAISE(ABORT, 'run does not match workspace identity'); END;
CREATE TRIGGER runs_workspace_update BEFORE UPDATE OF workspace_id, task_set, mode ON runs
WHEN OLD.workspace_id IS NOT NEW.workspace_id OR OLD.task_set <> NEW.task_set
  OR (NEW.workspace_id IS NOT NULL AND NEW.mode <> 'goals')
BEGIN SELECT RAISE(ABORT, 'cannot change run workspace identity'); END;
` },
  { version: 9, name: 'pilot-projections-and-ref-intent', sql: `
ALTER TABLE workspaces ADD COLUMN projection_json TEXT;
ALTER TABLE workspaces ADD COLUMN pending_commit TEXT;
ALTER TABLE workspaces ADD COLUMN pending_task TEXT;
` },
  { version: 10, name: 'workspace-budget', sql: `
ALTER TABLE workspaces ADD COLUMN budget_policy TEXT;
ALTER TABLE workspaces ADD COLUMN active_run TEXT REFERENCES runs(id);
CREATE TABLE pilot_reservations (
  session_id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT,
  kind TEXT,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  provider TEXT NOT NULL,
  policy TEXT NOT NULL,
  reserved_usd REAL NOT NULL,
  unresolved INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,
  settled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX pilot_spend ON pilot_reservations(workspace_id, settled);
` },
  { version: 11, name: 'pilot-attempts', sql: `
CREATE TABLE pilot_attempts (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  scenario TEXT NOT NULL,
  criterion TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','passed','failed','inconclusive')),
  binding TEXT NOT NULL,
  receipt TEXT,
  pid INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX pilot_attempt_scope ON pilot_attempts(workspace_id, scenario, criterion);
CREATE TRIGGER pilot_attempt_final BEFORE UPDATE ON pilot_attempts WHEN OLD.status!='running'
BEGIN SELECT RAISE(ABORT,'completed attempts are immutable'); END;
` },
  { version:12, name:'pilot-contracts', sql:`
CREATE TABLE pilot_contracts (
  digest TEXT PRIMARY KEY NOT NULL,
  task_set TEXT NOT NULL,
  manifest TEXT NOT NULL,
  checked_at TEXT NOT NULL
);
CREATE TABLE pilot_ratifications (
  digest TEXT NOT NULL REFERENCES pilot_contracts(digest),
  task_set TEXT NOT NULL,
  ratified_at TEXT NOT NULL,
  PRIMARY KEY(task_set,digest)
);
CREATE TRIGGER pilot_contract_frozen BEFORE UPDATE ON pilot_contracts
BEGIN SELECT RAISE(ABORT,'checked contracts are immutable'); END;
` },
  { version:13, name:'pilot-stop-targets', sql:`
CREATE TABLE pilot_stops (
  digest TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  assessment_id INTEGER NOT NULL REFERENCES gap_assessments(id),
  snapshot TEXT NOT NULL,
  audit_prompt TEXT NOT NULL,
  audit TEXT,
  status TEXT NOT NULL CHECK(status IN ('audit_due','pending_human','consumed','retired')),
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX one_current_stop ON pilot_stops(workspace_id) WHERE status!='retired';
CREATE TABLE pilot_decisions (
  digest TEXT NOT NULL REFERENCES pilot_stops(digest),
  scope TEXT NOT NULL,
  criterion TEXT NOT NULL,
  approver TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  PRIMARY KEY(digest,scope,criterion)
);
` },
  { version:14, name:'operator-decisions',sql:`
CREATE TABLE operator_decisions (
  nonce TEXT PRIMARY KEY NOT NULL,
  key_id TEXT NOT NULL,
  target TEXT NOT NULL,
  payload TEXT NOT NULL,
  signature TEXT NOT NULL,
  consumed_at INTEGER NOT NULL
);
` },
  { version:15, name:'continuity', sql:`
ALTER TABLE steering ADD COLUMN duration TEXT NOT NULL DEFAULT 'once'
  CHECK(duration IN ('once','until_resolved','project'));
ALTER TABLE knowledge_notes ADD COLUMN mode_scope TEXT CHECK(mode_scope IN ('goals','roadmap','project'));
ALTER TABLE knowledge_notes ADD COLUMN kind TEXT NOT NULL DEFAULT 'fact'
  CHECK(kind IN ('fact','hypothesis','decision','blocker','steering'));
ALTER TABLE knowledge_notes ADD COLUMN state TEXT NOT NULL DEFAULT 'active'
  CHECK(state IN ('active','resolved','invalidated'));
ALTER TABLE knowledge_notes ADD COLUMN evidence_ref TEXT;
ALTER TABLE knowledge_notes ADD COLUMN worker_session TEXT;
ALTER TABLE knowledge_notes ADD COLUMN candidate TEXT;
ALTER TABLE knowledge_notes ADD COLUMN run_id TEXT;
UPDATE knowledge_notes SET mode_scope=(SELECT mode_scope FROM tasks t
  WHERE t.task_set=knowledge_notes.task_set AND t.id=knowledge_notes.task_id);
CREATE INDEX active_memory ON knowledge_notes(task_set,category,state,id DESC);
CREATE INDEX memory_reference ON knowledge_notes(task_set,evidence_ref);
CREATE TABLE goal_handoffs (
  assessment_id INTEGER PRIMARY KEY REFERENCES gap_assessments(id) ON DELETE CASCADE,
  task_set TEXT NOT NULL, task_id TEXT NOT NULL, body TEXT NOT NULL, hash TEXT NOT NULL,
  UNIQUE(task_set,task_id)
);
CREATE TRIGGER immutable_handoff BEFORE UPDATE ON goal_handoffs
BEGIN SELECT RAISE(ABORT,'task handoff is immutable'); END;
CREATE TABLE roadmap_imports (
  task_set TEXT NOT NULL, task_id TEXT NOT NULL, hash TEXT NOT NULL,
  contract TEXT NOT NULL, imported_at TEXT NOT NULL, PRIMARY KEY(task_set,task_id)
);
` },
  {version:16,name:'inspection-receipts',sql:`
CREATE TABLE media_inspections(
  pass_id INTEGER PRIMARY KEY REFERENCES review_passes(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  manifest TEXT NOT NULL, observations TEXT NOT NULL, prompt_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
` },
  {version:17,name:'restore-project-memory',sql:`
UPDATE knowledge_notes SET mode_scope='project' WHERE mode_scope IS NULL;
` },
  {version:18,name:'advisor-deliberation',sql:`
CREATE TABLE advisor_disputes (
  id TEXT PRIMARY KEY, task_set TEXT NOT NULL, gate TEXT NOT NULL, subject TEXT NOT NULL,
  binding TEXT NOT NULL, original TEXT NOT NULL, stop_digest TEXT REFERENCES pilot_stops(digest),
  phase TEXT NOT NULL CHECK(phase IN ('active','ready','applied','invalid')),
  rebuttals INTEGER NOT NULL CHECK(rebuttals IN (0,1)), result TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX advisor_current ON advisor_disputes(task_set,gate,subject) WHERE phase IN ('active','ready');
${ADVISOR_TASK_EPOCHS}
CREATE TABLE advisor_turns (
  dispute TEXT NOT NULL REFERENCES advisor_disputes(id), side TEXT NOT NULL CHECK(side IN ('author','reviewer')),
  correction INTEGER NOT NULL CHECK(correction IN (0,1)), request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('reserved','started','completed','failed')),
  session_id TEXT, response TEXT, PRIMARY KEY(dispute,side,correction)
);
CREATE TABLE advisor_finding_events (
  dispute TEXT NOT NULL REFERENCES advisor_disputes(id), finding_key TEXT NOT NULL,
  disposition TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(dispute,finding_key)
);
CREATE TRIGGER advisor_history_update BEFORE UPDATE ON advisor_finding_events BEGIN SELECT RAISE(ABORT,'immutable decision'); END;
CREATE TRIGGER advisor_history_delete BEFORE DELETE ON advisor_finding_events BEGIN SELECT RAISE(ABORT,'immutable decision'); END;
` },
  {version:19,name:'review-classification-and-proposal-turns',sql:`
ALTER TABLE review_findings ADD COLUMN classification TEXT NOT NULL DEFAULT 'material_defect'
  CHECK(classification IN ('mandatory_defect','material_defect','subjective_judgment'));
CREATE TABLE proposal_turns(
  binding TEXT NOT NULL, ordinal INTEGER NOT NULL, request_hash TEXT NOT NULL, response TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(binding,ordinal)
);
` },
  {version:20,name:'goal-reassessments',sql:`
-- Repair unfinished descendants left behind by older goal replans.
WITH RECURSIVE replaced(task_set,id) AS (
  SELECT task_set,id FROM tasks WHERE mode_scope='goals' AND status='superseded'
  UNION
  SELECT t.task_set,t.id FROM tasks t JOIN replaced r ON r.task_set=t.task_set AND r.id=t.parent_id
    WHERE t.mode_scope='goals'
)
UPDATE tasks SET status='superseded',updated_at=CURRENT_TIMESTAMP
  WHERE (task_set,id) IN (SELECT task_set,id FROM replaced) AND status NOT IN ('done','accepted','superseded');
CREATE TABLE goal_reassessments(
 task_set TEXT NOT NULL, task_id TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('review','isolating','parked')),
 payload TEXT NOT NULL, PRIMARY KEY(task_set,task_id)
);
` },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;
