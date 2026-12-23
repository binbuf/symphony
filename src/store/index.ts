import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Paths } from '../paths.js';
import { UsageError, nowIso } from '../util.js';
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from './schema.js';

export * from './schema.js';

export type SqlValue = string | number | bigint | null | Uint8Array;
type Row = Record<string, unknown>;

export interface SqliteCapabilities {
  ok: boolean;
  node: string;
  sqlite: boolean;
  fts5: boolean;
  reason?: string;
}

/**
 * Detect whether the active runtime has node:sqlite and FTS5. Symphony v2 requires Node >= 24 LTS,
 * where node:sqlite is stable and FTS5 is compiled in. Never mutates a project database.
 */
export function checkSqliteCapabilities(): SqliteCapabilities {
  const node = process.versions.node;
  const major = Number(node.split('.')[0]);
  if (!(major >= 24)) {
    return {
      ok: false,
      node,
      sqlite: false,
      fts5: false,
      reason: `Node ${node} is below the required Node >= 24.0 LTS baseline (node:sqlite FTS5 support is required)`,
    };
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(':memory:');
    db.exec('CREATE VIRTUAL TABLE temp._fts_probe USING fts5(x)');
    return { ok: true, node, sqlite: true, fts5: true };
  } catch (e) {
    return {
      ok: false,
      node,
      sqlite: true,
      fts5: false,
      reason: `node:sqlite is available but FTS5 is missing (${(e as Error).message}); run Symphony on Node >= 24.0 LTS`,
    };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** Probe FTS5 independently (used by doctor and tests). */
export function probeFts5(): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(':memory:');
    db.exec('CREATE VIRTUAL TABLE temp._fts_probe USING fts5(x)');
    return true;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** Fail closed with exit code 4 before opening or mutating any database file. */
export function assertSqliteCapabilities(): void {
  const caps = checkSqliteCapabilities();
  if (!caps.ok) {
    throw new UsageError(
      `SQLite FTS5 is required for Symphony v2 but unavailable: ${caps.reason}. Install Node >= 24.0 LTS and retry.`,
      4,
    );
  }
}

export interface RunRow {
  id: string;
  task_set: string;
  pid: number;
  branch: string | null;
  status: string;
  current_task_id: string | null;
  pause_at_task: string | null;
  halt_category: string | null;
  halt_reason: string | null;
  started_at: string;
  heartbeat_at: string;
  ended_at: string | null;
  exit_code: number | null;
  total_cost_usd: number;
}

export interface TaskRow {
  id: string;
  task_set: string;
  parent_id: string | null;
  phase: string | null;
  title: string;
  sort_order: number;
  status: string;
  assigned_role: string | null;
  human_override_json: string | null;
  humanOverride: Record<string, unknown> | null;
  implementation_plan: string | null;
  branch: string | null;
  task_file: string | null;
  base_sha: string | null;
  pre_task_ref: string | null;
  checkpoint_ref: string | null;
  approved_tree_sha: string | null;
  final_commit_sha: string | null;
  attempts: number;
  transient_retries: number;
  timeout_kills: number;
  post_rejections: number;
  last_fingerprint: string | null;
  stall_repeats: number;
  summary: string | null;
  created_at: string;
  updated_at: string;
}

export interface SessionRow {
  id: string;
  run_id: string;
  task_set: string;
  task_id: string | null;
  kind: string;
  role: string | null;
  provider: string;
  model: string | null;
  variant: string | null;
  read_only: number;
  child_pid: number | null;
  provider_sid: string | null;
  status: string;
  summary: string | null;
  prompt_path: string | null;
  log_path: string | null;
  jsonl_path: string | null;
  input_tokens: number | null;
  cached_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cost_usd: number | null;
  started_at: string;
  ended_at: string | null;
  duration_s: number | null;
}

export interface KnowledgeNote {
  id: number;
  task_set: string;
  task_id: string | null;
  session_id: string | null;
  category: string;
  title: string;
  content: string;
  scope_paths: string;
  scopePaths: string[];
  tags: string;
  tagList: string[];
  importance: number;
  superseded_by: number | null;
  created_at: string;
  rank?: number;
}

export interface DecisionRow {
  id: number;
  task_set: string;
  task_id: string | null;
  session_id: string | null;
  kind: string;
  summary: string;
  rationale: string;
  affected_tasks: string;
  affectedTasks: string[];
  superseded_by: number | null;
  created_at: string;
  rank?: number;
}

export interface EventRow {
  id: number;
  run_id: string | null;
  task_set: string;
  task_id: string | null;
  session_id: string | null;
  type: string;
  level: string;
  message: string;
  payload_json: string | null;
  payload: unknown;
  created_at: string;
}

export interface GateResultRow {
  id: number;
  task_set: string;
  task_id: string;
  criterion_id: string;
  gate_kind: string;
  status: string;
  revision_tree: string;
  evidence_json: string;
  evidence: unknown;
  created_at: string;
}

export interface ApprovalRow {
  id: number;
  task_set: string;
  task_id: string;
  criterion_id: string;
  approver: string;
  revision_tree: string;
  evidence_hash: string;
  note: string | null;
  created_at: string;
}

export interface SteeringRow {
  id: number;
  task_set: string;
  task_id: string;
  author: string | null;
  note: string;
  created_at: string;
  consumed_at: string | null;
}

export interface ControlRow {
  id: number;
  target_run_id: string;
  task_set: string;
  action: string;
  args_json: string | null;
  args: Record<string, unknown> | undefined;
  status: string;
  response_msg: string | null;
  created_at: string;
  handled_at: string | null;
}

export interface AddNoteInput {
  taskSet?: string;
  task_set?: string;
  taskId?: string | null;
  task_id?: string | null;
  sessionId?: string | null;
  session_id?: string | null;
  category: string;
  title: string;
  content: string;
  scopePaths?: string[];
  scope_paths?: string[];
  tags?: string[];
  importance?: number;
  createdAt?: string;
  created_at?: string;
}

export interface AddDecisionInput {
  taskSet?: string;
  task_set?: string;
  taskId?: string | null;
  task_id?: string | null;
  sessionId?: string | null;
  session_id?: string | null;
  kind: string;
  summary: string;
  rationale: string;
  affectedTasks?: string[];
  affected_tasks?: string[];
  createdAt?: string;
  created_at?: string;
}

export interface SearchOptions {
  taskSet?: string;
  taskId?: string;
  limit?: number;
  includeSuperseded?: boolean;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function stringArray(raw: unknown): string[] {
  const parsed = parseJson<unknown>(raw, []);
  return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
}

/** Turn a user search string into a safe FTS5 MATCH expression. */
export function ftsQuery(input: string): string | undefined {
  const tokens = input.match(/[\p{L}\p{N}_]+(?:[-./:][\p{L}\p{N}_]+)*/gu) ?? [];
  const cleaned = tokens.map((t) => t.trim()).filter(Boolean);
  if (!cleaned.length) return undefined;
  return cleaned.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
}

function hydrateNote(row: Row): KnowledgeNote {
  const scope_paths = typeof row.scope_paths === 'string' ? row.scope_paths : '[]';
  const tags = typeof row.tags === 'string' ? row.tags : '[]';
  const out: KnowledgeNote = {
    id: Number(row.id),
    task_set: String(row.task_set ?? 'default'),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    session_id: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
    category: String(row.category ?? 'learning'),
    title: String(row.title ?? ''),
    content: String(row.content ?? ''),
    scope_paths,
    scopePaths: stringArray(scope_paths),
    tags,
    tagList: stringArray(tags),
    importance: Number(row.importance ?? 2),
    superseded_by: row.superseded_by === null || row.superseded_by === undefined ? null : Number(row.superseded_by),
    created_at: String(row.created_at ?? ''),
  };
  if (row.rank !== undefined && row.rank !== null) out.rank = Number(row.rank);
  return out;
}

function hydrateDecision(row: Row): DecisionRow {
  const affected_tasks = typeof row.affected_tasks === 'string' ? row.affected_tasks : '[]';
  const out: DecisionRow = {
    id: Number(row.id),
    task_set: String(row.task_set ?? 'default'),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    session_id: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
    kind: String(row.kind ?? 'design'),
    summary: String(row.summary ?? ''),
    rationale: String(row.rationale ?? ''),
    affected_tasks,
    affectedTasks: stringArray(affected_tasks),
    superseded_by: row.superseded_by === null || row.superseded_by === undefined ? null : Number(row.superseded_by),
    created_at: String(row.created_at ?? ''),
  };
  if (row.rank !== undefined && row.rank !== null) out.rank = Number(row.rank);
  return out;
}

function hydrateTask(row: Row): TaskRow {
  const human_override_json = row.human_override_json === null || row.human_override_json === undefined
    ? null
    : String(row.human_override_json);
  return {
    id: String(row.id),
    task_set: String(row.task_set ?? 'default'),
    parent_id: row.parent_id === null || row.parent_id === undefined ? null : String(row.parent_id),
    phase: row.phase === null || row.phase === undefined ? null : String(row.phase),
    title: String(row.title ?? ''),
    sort_order: Number(row.sort_order ?? 0),
    status: String(row.status ?? 'pending'),
    assigned_role: row.assigned_role === null || row.assigned_role === undefined ? null : String(row.assigned_role),
    human_override_json,
    humanOverride: human_override_json ? parseJson<Record<string, unknown> | null>(human_override_json, null) : null,
    implementation_plan: row.implementation_plan === null || row.implementation_plan === undefined ? null : String(row.implementation_plan),
    branch: row.branch === null || row.branch === undefined ? null : String(row.branch),
    task_file: row.task_file === null || row.task_file === undefined ? null : String(row.task_file),
    base_sha: row.base_sha === null || row.base_sha === undefined ? null : String(row.base_sha),
    pre_task_ref: row.pre_task_ref === null || row.pre_task_ref === undefined ? null : String(row.pre_task_ref),
    checkpoint_ref: row.checkpoint_ref === null || row.checkpoint_ref === undefined ? null : String(row.checkpoint_ref),
    approved_tree_sha: row.approved_tree_sha === null || row.approved_tree_sha === undefined ? null : String(row.approved_tree_sha),
    final_commit_sha: row.final_commit_sha === null || row.final_commit_sha === undefined ? null : String(row.final_commit_sha),
    attempts: Number(row.attempts ?? 0),
    transient_retries: Number(row.transient_retries ?? 0),
    timeout_kills: Number(row.timeout_kills ?? 0),
    post_rejections: Number(row.post_rejections ?? 0),
    last_fingerprint: row.last_fingerprint === null || row.last_fingerprint === undefined ? null : String(row.last_fingerprint),
    stall_repeats: Number(row.stall_repeats ?? 0),
    summary: row.summary === null || row.summary === undefined ? null : String(row.summary),
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
  };
}

function hydrateEvent(row: Row): EventRow {
  const payload_json = row.payload_json === null || row.payload_json === undefined ? null : String(row.payload_json);
  return {
    id: Number(row.id),
    run_id: row.run_id === null || row.run_id === undefined ? null : String(row.run_id),
    task_set: String(row.task_set ?? 'default'),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    session_id: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
    type: String(row.type ?? 'status'),
    level: String(row.level ?? 'info'),
    message: String(row.message ?? ''),
    payload_json,
    payload: payload_json ? parseJson<unknown>(payload_json, null) : null,
    created_at: String(row.created_at ?? ''),
  };
}

function hydrateGate(row: Row): GateResultRow {
  const evidence_json = String(row.evidence_json ?? '[]');
  return {
    id: Number(row.id),
    task_set: String(row.task_set ?? 'default'),
    task_id: String(row.task_id ?? ''),
    criterion_id: String(row.criterion_id ?? ''),
    gate_kind: String(row.gate_kind ?? ''),
    status: String(row.status ?? ''),
    revision_tree: String(row.revision_tree ?? ''),
    evidence_json,
    evidence: parseJson<unknown>(evidence_json, []),
    created_at: String(row.created_at ?? ''),
  };
}

function hydrateControl(row: Row): ControlRow {
  const args_json = row.args_json === null || row.args_json === undefined ? null : String(row.args_json);
  return {
    id: Number(row.id),
    target_run_id: String(row.target_run_id ?? ''),
    task_set: String(row.task_set ?? 'default'),
    action: String(row.action ?? ''),
    args_json,
    args: args_json ? parseJson<Record<string, unknown> | undefined>(args_json, undefined) : undefined,
    status: String(row.status ?? 'pending'),
    response_msg: row.response_msg === null || row.response_msg === undefined ? null : String(row.response_msg),
    created_at: String(row.created_at ?? ''),
    handled_at: row.handled_at === null || row.handled_at === undefined ? null : String(row.handled_at),
  };
}

/**
 * The v2 SQLite datastore. All operational state (runs, tasks, sessions, memory, gate evidence,
 * events, steering, control queue) lives here. Every migration runs inside BEGIN IMMEDIATE.
 */
export class SymphonyStore {
  readonly path: string;
  readonly db: DatabaseSync;
  private closed = false;
  private txDepth = 0;

  constructor(dbPath: string) {
    assertSqliteCapabilities();
    this.path = dbPath;
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate(): void {
    const hasTable = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get() as Row | undefined;
    let current = 0;
    if (hasTable) {
      const row = this.db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as Row;
      current = Number(row?.v ?? 0);
      const user = this.db.prepare('PRAGMA user_version').get() as Row | undefined;
      if (current === 0 && user && Number(user.user_version ?? 0) > 0) current = Number(user.user_version);
    }
    if (current >= LATEST_SCHEMA_VERSION && hasTable) return;
    for (const m of MIGRATIONS) {
      if (m.version <= current) continue;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(m.sql);
        this.db.prepare('INSERT OR REPLACE INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)')
          .run(m.version, m.name, nowIso());
        this.db.exec(`PRAGMA user_version = ${m.version}`);
        this.db.exec('COMMIT');
        current = m.version;
      } catch (e) {
        try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw new UsageError(`SQLite migration ${m.version} (${m.name}) failed: ${(e as Error).message}`);
      }
    }
  }

  /** Run a unit of work in an immediate transaction (re-entrant via nesting depth). */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth += 1;
      try { return fn(); } finally { this.txDepth -= 1; }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    } finally {
      this.txDepth = 0;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* in-memory / read-only */ }
    try { this.db.close(); } catch { /* already closed */ }
  }

  // ── Runs ────────────────────────────────────────────────────────────────────
  createRun(input: {
    id: string;
    taskSet?: string;
    task_set?: string;
    pid: number;
    branch?: string | null;
    status?: string;
    currentTaskId?: string | null;
    current_task_id?: string | null;
    startedAt?: string;
    started_at?: string;
    heartbeatAt?: string;
    heartbeat_at?: string;
  }): RunRow {
    const now = input.startedAt ?? input.started_at ?? nowIso();
    const taskSet = input.taskSet ?? input.task_set ?? 'default';
    this.db.prepare(`INSERT INTO runs
      (id, task_set, pid, branch, status, current_task_id, started_at, heartbeat_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.id,
      taskSet,
      input.pid,
      input.branch ?? null,
      input.status ?? 'starting',
      input.currentTaskId ?? input.current_task_id ?? null,
      now,
      input.heartbeatAt ?? input.heartbeat_at ?? now,
    );
    return this.getRun(input.id)!;
  }

  getRun(id: string): RunRow | undefined {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Row | undefined;
    return row ? (row as unknown as RunRow) : undefined;
  }

  latestRun(): RunRow | undefined {
    const row = this.db.prepare('SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT 1').get() as Row | undefined;
    return row ? (row as unknown as RunRow) : undefined;
  }

  listRuns(limit = 20): RunRow[] {
    return this.db.prepare('SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?').all(limit) as unknown as RunRow[];
  }

  listActiveRuns(): RunRow[] {
    return this.db.prepare("SELECT * FROM runs WHERE status IN ('starting', 'running') ORDER BY started_at, rowid").all() as unknown as RunRow[];
  }

  updateRun(id: string, patch: Partial<Pick<RunRow,
    'status' | 'branch' | 'current_task_id' | 'pause_at_task' | 'halt_category' | 'halt_reason' |
    'ended_at' | 'exit_code' | 'total_cost_usd' | 'heartbeat_at' | 'pid'>>): void {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (!entries.length) return;
    const sets = entries.map(([k]) => `${k} = ?`).join(', ');
    this.db.prepare(`UPDATE runs SET ${sets} WHERE id = ?`).run(...entries.map(([, v]) => v as SqlValue), id);
  }

  heartbeatRun(id: string, at = nowIso()): void {
    this.db.prepare('UPDATE runs SET heartbeat_at = ? WHERE id = ?').run(at, id);
  }

  addRunCost(id: string, deltaUsd: number): void {
    if (!Number.isFinite(deltaUsd) || deltaUsd === 0) return;
    this.db.prepare('UPDATE runs SET total_cost_usd = total_cost_usd + ? WHERE id = ?').run(deltaUsd, id);
  }

  // ── Tasks ───────────────────────────────────────────────────────────────────
  upsertTask(input: {
    id: string;
    taskSet?: string;
    task_set?: string;
    parentId?: string | null;
    parent_id?: string | null;
    phase?: string | null;
    title: string;
    sortOrder?: number;
    sort_order?: number;
    status?: string;
    assignedRole?: string | null;
    assigned_role?: string | null;
    humanOverride?: Record<string, unknown> | null;
    human_override_json?: string | null;
    implementationPlan?: string | null;
    implementation_plan?: string | null;
    branch?: string | null;
    taskFile?: string | null;
    task_file?: string | null;
    baseSha?: string | null;
    base_sha?: string | null;
    preTaskRef?: string | null;
    pre_task_ref?: string | null;
    checkpointRef?: string | null;
    checkpoint_ref?: string | null;
    approvedTreeSha?: string | null;
    approved_tree_sha?: string | null;
    finalCommitSha?: string | null;
    final_commit_sha?: string | null;
    summary?: string | null;
  }): TaskRow {
    const now = nowIso();
    const taskSet = input.taskSet ?? input.task_set ?? 'default';
    const existing = this.getTask(input.id, taskSet);
    const override = input.human_override_json !== undefined
      ? input.human_override_json
      : input.humanOverride !== undefined
        ? (input.humanOverride === null ? null : JSON.stringify(input.humanOverride))
        : existing?.human_override_json ?? null;
    if (existing) {
      this.db.prepare(`UPDATE tasks SET
        parent_id = COALESCE(?, parent_id),
        phase = COALESCE(?, phase),
        title = ?,
        sort_order = ?,
        status = COALESCE(?, status),
        assigned_role = COALESCE(?, assigned_role),
        human_override_json = ?,
        implementation_plan = COALESCE(?, implementation_plan),
        branch = COALESCE(?, branch),
        task_file = COALESCE(?, task_file),
        base_sha = COALESCE(?, base_sha),
        pre_task_ref = COALESCE(?, pre_task_ref),
        checkpoint_ref = COALESCE(?, checkpoint_ref),
        approved_tree_sha = COALESCE(?, approved_tree_sha),
        final_commit_sha = COALESCE(?, final_commit_sha),
        summary = COALESCE(?, summary),
        updated_at = ?
        WHERE task_set = ? AND id = ?`).run(
        input.parentId ?? input.parent_id ?? null,
        input.phase ?? null,
        input.title,
        input.sortOrder ?? input.sort_order ?? existing.sort_order,
        input.status ?? null,
        input.assignedRole ?? input.assigned_role ?? null,
        override,
        input.implementationPlan ?? input.implementation_plan ?? null,
        input.branch ?? null,
        input.taskFile ?? input.task_file ?? null,
        input.baseSha ?? input.base_sha ?? null,
        input.preTaskRef ?? input.pre_task_ref ?? null,
        input.checkpointRef ?? input.checkpoint_ref ?? null,
        input.approvedTreeSha ?? input.approved_tree_sha ?? null,
        input.finalCommitSha ?? input.final_commit_sha ?? null,
        input.summary ?? null,
        now,
        taskSet,
        input.id,
      );
    } else {
      this.db.prepare(`INSERT INTO tasks
        (id, task_set, parent_id, phase, title, sort_order, status, assigned_role, human_override_json,
         implementation_plan, branch, task_file, base_sha, pre_task_ref, checkpoint_ref, approved_tree_sha,
         final_commit_sha, summary, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        input.id,
        taskSet,
        input.parentId ?? input.parent_id ?? null,
        input.phase ?? null,
        input.title,
        input.sortOrder ?? input.sort_order ?? 0,
        input.status ?? 'pending',
        input.assignedRole ?? input.assigned_role ?? null,
        override,
        input.implementationPlan ?? input.implementation_plan ?? null,
        input.branch ?? null,
        input.taskFile ?? input.task_file ?? null,
        input.baseSha ?? input.base_sha ?? null,
        input.preTaskRef ?? input.pre_task_ref ?? null,
        input.checkpointRef ?? input.checkpoint_ref ?? null,
        input.approvedTreeSha ?? input.approved_tree_sha ?? null,
        input.finalCommitSha ?? input.final_commit_sha ?? null,
        input.summary ?? null,
        now,
        now,
      );
    }
    return this.getTask(input.id, taskSet)!;
  }

  getTask(id: string, taskSet = 'default'): TaskRow | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE task_set = ? AND id = ?').get(taskSet, id) as Row | undefined;
    return row ? hydrateTask(row) : undefined;
  }

  listTasks(taskSet = 'default'): TaskRow[] {
    return (this.db.prepare('SELECT * FROM tasks WHERE task_set = ? ORDER BY sort_order, id').all(taskSet) as Row[]).map(hydrateTask);
  }

  updateTask(id: string, taskSet: string, patch: Record<string, unknown>): void {
    const allowed = new Set([
      'parent_id', 'phase', 'title', 'sort_order', 'status', 'assigned_role', 'human_override_json',
      'implementation_plan', 'branch', 'task_file', 'base_sha', 'pre_task_ref', 'checkpoint_ref',
      'approved_tree_sha', 'final_commit_sha', 'attempts', 'transient_retries', 'timeout_kills',
      'post_rejections', 'last_fingerprint', 'stall_repeats', 'summary',
    ]);
    const entries = Object.entries(patch).filter(([k, v]) => allowed.has(k) && v !== undefined);
    if (!entries.length) return;
    const sets = entries.map(([k]) => `${k} = ?`).join(', ');
    this.db.prepare(`UPDATE tasks SET ${sets}, updated_at = ? WHERE task_set = ? AND id = ?`)
      .run(...entries.map(([, v]) => v as SqlValue), nowIso(), taskSet, id);
  }

  deleteTask(id: string, taskSet = 'default'): void {
    this.db.prepare('DELETE FROM tasks WHERE task_set = ? AND id = ?').run(taskSet, id);
  }

  setTaskDependencies(taskSet: string, taskId: string, dependsOn: string[]): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM task_dependencies WHERE task_set = ? AND task_id = ?').run(taskSet, taskId);
      const stmt = this.db.prepare('INSERT OR IGNORE INTO task_dependencies(task_set, task_id, depends_on) VALUES (?, ?, ?)');
      for (const dep of dependsOn) {
        // Foreign keys require both rows to exist; create a placeholder for unknown roadmap ids.
        const exists = this.getTask(dep, taskSet);
        if (!exists) {
          const now = nowIso();
          this.db.prepare(`INSERT OR IGNORE INTO tasks (id, task_set, title, sort_order, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'pending', ?, ?)`).run(dep, taskSet, dep, 9999, now, now);
        }
        stmt.run(taskSet, taskId, dep);
      }
    });
  }

  getTaskDependencies(taskSet: string, taskId: string): string[] {
    const rows = this.db.prepare('SELECT depends_on FROM task_dependencies WHERE task_set = ? AND task_id = ? ORDER BY depends_on')
      .all(taskSet, taskId) as Row[];
    return rows.map((r) => String(r.depends_on));
  }

  allDependencies(taskSet = 'default'): Array<{ task_id: string; depends_on: string }> {
    return this.db.prepare('SELECT task_id, depends_on FROM task_dependencies WHERE task_set = ? ORDER BY task_id, depends_on')
      .all(taskSet) as unknown as Array<{ task_id: string; depends_on: string }>;
  }

  // ── Sessions ────────────────────────────────────────────────────────────────
  createSession(input: {
    id: string;
    runId?: string;
    run_id?: string;
    taskSet?: string;
    task_set?: string;
    taskId?: string | null;
    task_id?: string | null;
    kind: string;
    role?: string | null;
    provider: string;
    model?: string | null;
    variant?: string | null;
    readOnly?: boolean;
    read_only?: boolean;
    childPid?: number | null;
    child_pid?: number | null;
    providerSid?: string | null;
    provider_sid?: string | null;
    status?: string;
    promptPath?: string | null;
    prompt_path?: string | null;
    logPath?: string | null;
    log_path?: string | null;
    jsonlPath?: string | null;
    jsonl_path?: string | null;
    startedAt?: string;
    started_at?: string;
  }): SessionRow {
    const runId = input.runId ?? input.run_id;
    if (!runId) throw new UsageError('createSession: runId is required');
    const now = input.startedAt ?? input.started_at ?? nowIso();
    this.db.prepare(`INSERT INTO sessions
      (id, run_id, task_set, task_id, kind, role, provider, model, variant, read_only, child_pid,
       provider_sid, status, prompt_path, log_path, jsonl_path, started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.id,
      runId,
      input.taskSet ?? input.task_set ?? 'default',
      input.taskId ?? input.task_id ?? null,
      input.kind,
      input.role ?? null,
      input.provider,
      input.model ?? null,
      input.variant ?? null,
      (input.readOnly ?? input.read_only) ? 1 : 0,
      input.childPid ?? input.child_pid ?? null,
      input.providerSid ?? input.provider_sid ?? null,
      input.status ?? 'running',
      input.promptPath ?? input.prompt_path ?? null,
      input.logPath ?? input.log_path ?? null,
      input.jsonlPath ?? input.jsonl_path ?? null,
      now,
    );
    return this.getSession(input.id)!;
  }

  getSession(id: string): SessionRow | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Row | undefined;
    return row ? (row as unknown as SessionRow) : undefined;
  }

  updateSession(id: string, patch: Partial<Pick<SessionRow,
    'status' | 'summary' | 'child_pid' | 'provider_sid' | 'input_tokens' | 'cached_tokens' |
    'output_tokens' | 'reasoning_tokens' | 'cost_usd' | 'ended_at' | 'duration_s' | 'model' | 'variant'>>): void {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (!entries.length) return;
    const sets = entries.map(([k]) => `${k} = ?`).join(', ');
    this.db.prepare(`UPDATE sessions SET ${sets} WHERE id = ?`).run(...entries.map(([, v]) => v as SqlValue), id);
  }

  finishSession(id: string, patch: Partial<Pick<SessionRow,
    'status' | 'summary' | 'provider_sid' | 'input_tokens' | 'cached_tokens' | 'output_tokens' |
    'reasoning_tokens' | 'cost_usd' | 'duration_s' | 'model' | 'variant'>>): void {
    const ended_at = nowIso();
    const existing = this.getSession(id);
    const duration = patch.duration_s ?? (existing?.started_at ? Math.max(0, Math.round((Date.parse(ended_at) - Date.parse(existing.started_at)) / 1000)) : undefined);
    this.updateSession(id, { ...patch, ended_at, ...(duration !== undefined ? { duration_s: duration } : {}) });
  }

  listSessions(opts: { runId?: string; taskSet?: string; taskId?: string; status?: string } = {}): SessionRow[] {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (opts.runId) { where.push('run_id = ?'); args.push(opts.runId); }
    if (opts.taskSet) { where.push('task_set = ?'); args.push(opts.taskSet); }
    if (opts.taskId) { where.push('task_id = ?'); args.push(opts.taskId); }
    if (opts.status) { where.push('status = ?'); args.push(opts.status); }
    const sql = `SELECT * FROM sessions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at, rowid`;
    return this.db.prepare(sql).all(...args) as unknown as SessionRow[];
  }

  /** Sessions left running by a dead run (crash recovery). */
  orphanSessions(deadRunId?: string): SessionRow[] {
    if (deadRunId) {
      return this.db.prepare("SELECT * FROM sessions WHERE status = 'running' AND run_id = ?").all(deadRunId) as unknown as SessionRow[];
    }
    return this.db.prepare("SELECT * FROM sessions WHERE status = 'running'").all() as unknown as SessionRow[];
  }

  // ── Knowledge notes & decisions ─────────────────────────────────────────────
  addNote(input: AddNoteInput): KnowledgeNote {
    const now = input.createdAt ?? input.created_at ?? nowIso();
    const taskSet = input.taskSet ?? input.task_set ?? 'default';
    const scope = input.scopePaths ?? input.scope_paths ?? [];
    const tags = input.tags ?? [];
    const res = this.db.prepare(`INSERT INTO knowledge_notes
      (task_set, task_id, session_id, category, title, content, scope_paths, tags, importance, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      taskSet,
      input.taskId ?? input.task_id ?? null,
      input.sessionId ?? input.session_id ?? null,
      input.category,
      input.title,
      input.content,
      JSON.stringify(scope),
      JSON.stringify(tags),
      input.importance ?? 2,
      now,
    );
    return this.getNote(Number(res.lastInsertRowid))!;
  }

  getNote(id: number): KnowledgeNote | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_notes WHERE id = ?').get(id) as Row | undefined;
    return row ? hydrateNote(row) : undefined;
  }

  supersedeNote(oldId: number, newId: number): void {
    this.db.prepare('UPDATE knowledge_notes SET superseded_by = ? WHERE id = ?').run(newId, oldId);
  }

  deleteNote(id: number): void {
    this.db.prepare('DELETE FROM knowledge_notes WHERE id = ?').run(id);
  }

  listNotes(opts: { taskSet?: string; taskId?: string; category?: string; includeSuperseded?: boolean; limit?: number } = {}): KnowledgeNote[] {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (opts.taskSet) { where.push('task_set = ?'); args.push(opts.taskSet); }
    if (opts.taskId) { where.push('task_id = ?'); args.push(opts.taskId); }
    if (opts.category) { where.push('category = ?'); args.push(opts.category); }
    if (!opts.includeSuperseded) where.push('superseded_by IS NULL');
    const sql = `SELECT * FROM knowledge_notes ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY importance DESC, created_at DESC, id DESC LIMIT ?`;
    args.push(opts.limit ?? 100);
    return (this.db.prepare(sql).all(...args) as Row[]).map(hydrateNote);
  }

  searchNotes(query: string, opts: SearchOptions = {}): KnowledgeNote[] {
    const match = ftsQuery(query);
    if (!match) return [];
    const where = ['knowledge_fts MATCH ?'];
    const args: SqlValue[] = [match];
    if (opts.taskSet) { where.push('n.task_set = ?'); args.push(opts.taskSet); }
    if (opts.taskId) { where.push('n.task_id = ?'); args.push(opts.taskId); }
    if (!opts.includeSuperseded) where.push('n.superseded_by IS NULL');
    args.push(opts.limit ?? 20);
    const rows = this.db.prepare(`SELECT n.*, bm25(knowledge_fts) AS rank
      FROM knowledge_fts JOIN knowledge_notes n ON n.id = knowledge_fts.rowid
      WHERE ${where.join(' AND ')}
      ORDER BY rank, n.importance DESC, n.created_at DESC LIMIT ?`).all(...args) as Row[];
    return rows.map(hydrateNote);
  }

  addDecision(input: AddDecisionInput): DecisionRow {
    const now = input.createdAt ?? input.created_at ?? nowIso();
    const taskSet = input.taskSet ?? input.task_set ?? 'default';
    const affected = input.affectedTasks ?? input.affected_tasks ?? [];
    const res = this.db.prepare(`INSERT INTO decisions
      (task_set, task_id, session_id, kind, summary, rationale, affected_tasks, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      taskSet,
      input.taskId ?? input.task_id ?? null,
      input.sessionId ?? input.session_id ?? null,
      input.kind,
      input.summary,
      input.rationale,
      JSON.stringify(affected),
      now,
    );
    return this.getDecision(Number(res.lastInsertRowid))!;
  }

  getDecision(id: number): DecisionRow | undefined {
    const row = this.db.prepare('SELECT * FROM decisions WHERE id = ?').get(id) as Row | undefined;
    return row ? hydrateDecision(row) : undefined;
  }

  supersedeDecision(oldId: number, newId: number): void {
    this.db.prepare('UPDATE decisions SET superseded_by = ? WHERE id = ?').run(newId, oldId);
  }

  deleteDecision(id: number): void {
    this.db.prepare('DELETE FROM decisions WHERE id = ?').run(id);
  }

  listDecisions(opts: { taskSet?: string; taskId?: string; kind?: string; pivots?: boolean; includeSuperseded?: boolean; limit?: number } = {}): DecisionRow[] {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (opts.taskSet) { where.push('task_set = ?'); args.push(opts.taskSet); }
    if (opts.taskId) { where.push('task_id = ?'); args.push(opts.taskId); }
    if (opts.kind) { where.push('kind = ?'); args.push(opts.kind); }
    if (opts.pivots) where.push("kind IN ('pivot', 'task_reorder', 'scope_change')");
    if (!opts.includeSuperseded) where.push('superseded_by IS NULL');
    const sql = `SELECT * FROM decisions ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC, id DESC LIMIT ?`;
    args.push(opts.limit ?? 100);
    return (this.db.prepare(sql).all(...args) as Row[]).map(hydrateDecision);
  }

  searchDecisions(query: string, opts: SearchOptions = {}): DecisionRow[] {
    const match = ftsQuery(query);
    if (!match) return [];
    const where = ['decisions_fts MATCH ?'];
    const args: SqlValue[] = [match];
    if (opts.taskSet) { where.push('d.task_set = ?'); args.push(opts.taskSet); }
    if (opts.taskId) { where.push('d.task_id = ?'); args.push(opts.taskId); }
    if (!opts.includeSuperseded) where.push('d.superseded_by IS NULL');
    args.push(opts.limit ?? 20);
    const rows = this.db.prepare(`SELECT d.*, bm25(decisions_fts) AS rank
      FROM decisions_fts JOIN decisions d ON d.id = decisions_fts.rowid
      WHERE ${where.join(' AND ')}
      ORDER BY rank, d.created_at DESC LIMIT ?`).all(...args) as Row[];
    return rows.map(hydrateDecision);
  }

  /** Search both knowledge notes and decisions (used by `symphony memory search` and context packs). */
  searchMemory(query: string, opts: SearchOptions = {}): { notes: KnowledgeNote[]; decisions: DecisionRow[] } {
    return {
      notes: this.searchNotes(query, opts),
      decisions: this.searchDecisions(query, opts),
    };
  }

  // ── Gate results & approvals ────────────────────────────────────────────────
  recordGateResult(input: {
    taskSet?: string;
    task_set?: string;
    taskId?: string;
    task_id?: string;
    criterionId?: string;
    criterion_id?: string;
    gateKind?: string;
    gate_kind?: string;
    status: string;
    revisionTree?: string;
    revision_tree?: string;
    evidence?: unknown;
    evidence_json?: string;
    createdAt?: string;
    created_at?: string;
  }): GateResultRow {
    const evidenceJson = input.evidence_json ?? JSON.stringify(input.evidence ?? []);
    const res = this.db.prepare(`INSERT INTO gate_results
      (task_set, task_id, criterion_id, gate_kind, status, revision_tree, evidence_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.taskSet ?? input.task_set ?? 'default',
      input.taskId ?? input.task_id ?? '',
      input.criterionId ?? input.criterion_id ?? '',
      input.gateKind ?? input.gate_kind ?? '',
      input.status,
      input.revisionTree ?? input.revision_tree ?? '',
      evidenceJson,
      input.createdAt ?? input.created_at ?? nowIso(),
    );
    const row = this.db.prepare('SELECT * FROM gate_results WHERE id = ?').get(Number(res.lastInsertRowid)) as Row;
    return hydrateGate(row);
  }

  listGateResults(taskId: string, taskSet = 'default'): GateResultRow[] {
    const rows = this.db.prepare('SELECT * FROM gate_results WHERE task_set = ? AND task_id = ? ORDER BY id').all(taskSet, taskId) as Row[];
    return rows.map(hydrateGate);
  }

  recordApproval(input: {
    taskSet?: string;
    task_set?: string;
    taskId?: string;
    task_id?: string;
    criterionId?: string;
    criterion_id?: string;
    approver: string;
    revisionTree?: string;
    revision_tree?: string;
    evidenceHash?: string;
    evidence_hash?: string;
    note?: string | null;
    createdAt?: string;
    created_at?: string;
  }): ApprovalRow {
    const res = this.db.prepare(`INSERT INTO approvals
      (task_set, task_id, criterion_id, approver, revision_tree, evidence_hash, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.taskSet ?? input.task_set ?? 'default',
      input.taskId ?? input.task_id ?? '',
      input.criterionId ?? input.criterion_id ?? '',
      input.approver,
      input.revisionTree ?? input.revision_tree ?? '',
      input.evidenceHash ?? input.evidence_hash ?? '',
      input.note ?? null,
      input.createdAt ?? input.created_at ?? nowIso(),
    );
    return this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(Number(res.lastInsertRowid)) as unknown as ApprovalRow;
  }

  listApprovals(taskId: string, taskSet = 'default'): ApprovalRow[] {
    return this.db.prepare('SELECT * FROM approvals WHERE task_set = ? AND task_id = ? ORDER BY id')
      .all(taskSet, taskId) as unknown as ApprovalRow[];
  }

  // ── Events ──────────────────────────────────────────────────────────────────
  addEvent(input: {
    runId?: string | null;
    run_id?: string | null;
    taskSet?: string;
    task_set?: string;
    taskId?: string | null;
    task_id?: string | null;
    sessionId?: string | null;
    session_id?: string | null;
    type: string;
    level?: string;
    message: string;
    payload?: unknown;
    payload_json?: string | null;
    createdAt?: string;
    created_at?: string;
  }): EventRow {
    const payloadJson = input.payload_json !== undefined
      ? input.payload_json
      : input.payload !== undefined ? JSON.stringify(input.payload) : null;
    const res = this.db.prepare(`INSERT INTO events
      (run_id, task_set, task_id, session_id, type, level, message, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.runId ?? input.run_id ?? null,
      input.taskSet ?? input.task_set ?? 'default',
      input.taskId ?? input.task_id ?? null,
      input.sessionId ?? input.session_id ?? null,
      input.type,
      input.level ?? 'info',
      input.message,
      payloadJson,
      input.createdAt ?? input.created_at ?? nowIso(),
    );
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(Number(res.lastInsertRowid)) as Row;
    return hydrateEvent(row);
  }

  listEvents(opts: { runId?: string; afterId?: number; sessionId?: string; type?: string; limit?: number } = {}): EventRow[] {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (opts.runId) { where.push('run_id = ?'); args.push(opts.runId); }
    if (opts.afterId !== undefined) { where.push('id > ?'); args.push(opts.afterId); }
    if (opts.sessionId) { where.push('session_id = ?'); args.push(opts.sessionId); }
    if (opts.type) { where.push('type = ?'); args.push(opts.type); }
    const limit = opts.limit ?? 500;
    // Incremental consumers (the TUI polling with `afterId`) need the next page in ascending order.
    // Snapshot consumers (watch/timeoutCheck) need the newest N events, still returned ascending.
    if (opts.afterId !== undefined) {
      const rows = this.db.prepare(`SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id ASC LIMIT ?`)
        .all(...args, limit) as Row[];
      return rows.map(hydrateEvent);
    }
    const rows = this.db.prepare(`SELECT * FROM (SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?) ORDER BY id ASC`)
      .all(...args, limit) as Row[];
    return rows.map(hydrateEvent);
  }

  /** Prune stream events by age and total count; milestone events are always retained. */
  pruneEvents(opts: { retentionDays?: number; maxStreamRows?: number; now?: Date } = {}): { deleted: number } {
    const now = opts.now ?? new Date();
    let deleted = 0;
    if (opts.retentionDays !== undefined && opts.retentionDays > 0) {
      const cutoff = new Date(now.getTime() - opts.retentionDays * 86_400_000).toISOString();
      const res = this.db.prepare("DELETE FROM events WHERE type = 'stream' AND created_at < ?").run(cutoff);
      deleted += Number(res.changes ?? 0);
    }
    if (opts.maxStreamRows !== undefined && opts.maxStreamRows >= 0) {
      const keep = this.db.prepare("SELECT id FROM events WHERE type = 'stream' ORDER BY id DESC LIMIT ?")
        .all(opts.maxStreamRows) as Row[];
      const keepIds = new Set(keep.map((r) => Number(r.id)));
      const all = this.db.prepare("SELECT id FROM events WHERE type = 'stream' ORDER BY id").all() as Row[];
      const stmt = this.db.prepare('DELETE FROM events WHERE id = ?');
      for (const r of all) {
        const id = Number(r.id);
        if (!keepIds.has(id)) {
          stmt.run(id);
          deleted += 1;
        }
      }
    }
    return { deleted };
  }

  // ── Steering ────────────────────────────────────────────────────────────────
  addSteering(input: { taskSet?: string; task_set?: string; taskId: string; task_id?: string; author?: string | null; note: string; createdAt?: string; created_at?: string }): SteeringRow {
    const res = this.db.prepare(`INSERT INTO steering (task_set, task_id, author, note, created_at)
      VALUES (?, ?, ?, ?, ?)`).run(
      input.taskSet ?? input.task_set ?? 'default',
      input.taskId ?? input.task_id ?? '',
      input.author ?? null,
      input.note,
      input.createdAt ?? input.created_at ?? nowIso(),
    );
    return this.db.prepare('SELECT * FROM steering WHERE id = ?').get(Number(res.lastInsertRowid)) as unknown as SteeringRow;
  }

  pendingSteering(taskSet: string, taskId?: string): SteeringRow[] {
    const args: SqlValue[] = [taskSet];
    let sql = 'SELECT * FROM steering WHERE task_set = ? AND consumed_at IS NULL';
    if (taskId) { sql += ' AND task_id = ?'; args.push(taskId); }
    sql += ' ORDER BY id';
    return this.db.prepare(sql).all(...args) as unknown as SteeringRow[];
  }

  consumeSteering(ids: number[], at = nowIso()): void {
    const stmt = this.db.prepare('UPDATE steering SET consumed_at = ? WHERE id = ?');
    for (const id of ids) stmt.run(at, id);
  }

  // ── Control queue ───────────────────────────────────────────────────────────
  enqueueControl(input: { targetRunId: string; target_run_id?: string; taskSet?: string; task_set?: string; action: string; args?: Record<string, unknown> }): ControlRow {
    const res = this.db.prepare(`INSERT INTO control_queue (target_run_id, task_set, action, args_json, status, created_at)
      VALUES (?, ?, ?, ?, 'pending', ?)`).run(
      input.targetRunId ?? input.target_run_id ?? '',
      input.taskSet ?? input.task_set ?? 'default',
      input.action,
      input.args ? JSON.stringify(input.args) : null,
      nowIso(),
    );
    const row = this.db.prepare('SELECT * FROM control_queue WHERE id = ?').get(Number(res.lastInsertRowid)) as Row;
    return hydrateControl(row);
  }

  /** Expire pending commands targeting any run other than the live one. */
  expireStaleControls(liveRunId?: string): number {
    const res = liveRunId
      ? this.db.prepare("UPDATE control_queue SET status = 'expired', handled_at = ? WHERE status = 'pending' AND target_run_id != ?").run(nowIso(), liveRunId)
      : this.db.prepare("UPDATE control_queue SET status = 'expired', handled_at = ? WHERE status = 'pending'").run(nowIso());
    return Number(res.changes ?? 0);
  }

  nextPendingControl(runId: string): ControlRow | undefined {
    const row = this.db.prepare("SELECT * FROM control_queue WHERE target_run_id = ? AND status = 'pending' ORDER BY id LIMIT 1").get(runId) as Row | undefined;
    return row ? hydrateControl(row) : undefined;
  }

  finishControl(id: number, status: 'done' | 'error' | 'expired', responseMsg?: string): void {
    this.db.prepare('UPDATE control_queue SET status = ?, response_msg = ?, handled_at = ? WHERE id = ?')
      .run(status, responseMsg ?? null, nowIso(), id);
  }

  listControl(opts: { targetRunId?: string; status?: string; limit?: number } = {}): ControlRow[] {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (opts.targetRunId) { where.push('target_run_id = ?'); args.push(opts.targetRunId); }
    if (opts.status) { where.push('status = ?'); args.push(opts.status); }
    args.push(opts.limit ?? 100);
    const rows = this.db.prepare(`SELECT * FROM control_queue ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
      .all(...args) as Row[];
    return rows.map(hydrateControl);
  }

  // ── Memory export ───────────────────────────────────────────────────────────
  exportMemoryMarkdown(opts: { taskSet?: string } = {}): string {
    const taskSet = opts.taskSet;
    const notes = this.listNotes({ taskSet, includeSuperseded: false, limit: 500 });
    const decisions = this.listDecisions({ taskSet, includeSuperseded: false, limit: 500 });
    const runs = this.listRuns(50);
    const lines: string[] = ['# Symphony memory digest', '', `Generated: ${nowIso()}`, ''];
    lines.push('## Decisions & pivots', '');
    if (!decisions.length) lines.push('_None recorded._');
    for (const d of decisions) {
      lines.push(`- **${d.kind}**${d.task_id ? ` (${d.task_id})` : ''} — ${d.summary}`);
      if (d.rationale) lines.push(`  - Rationale: ${d.rationale}`);
      if (d.affectedTasks.length) lines.push(`  - Affected: ${d.affectedTasks.join(', ')}`);
    }
    lines.push('', '## Knowledge notes', '');
    if (!notes.length) lines.push('_None recorded._');
    for (const n of notes) {
      lines.push(`- **${n.category}**${n.task_id ? ` (${n.task_id})` : ''} — ${n.title}${n.importance === 3 ? ' ⚠' : ''}`);
      lines.push(`  - ${n.content.replace(/\s+/g, ' ').trim()}`);
      if (n.scopePaths.length) lines.push(`  - Scope: ${n.scopePaths.join(', ')}`);
    }
    lines.push('', '## Recent runs', '');
    if (!runs.length) lines.push('_No runs recorded._');
    for (const r of runs) {
      lines.push(`- ${r.id} · ${r.status}${r.current_task_id ? ` · ${r.current_task_id}` : ''} · $${Number(r.total_cost_usd ?? 0).toFixed(4)} · ${r.started_at}`);
    }
    return `${lines.join('\n')}\n`;
  }
}

/** Open the SQLite datastore at a path or a project's `Paths.db`. Fails closed without FTS5. */
export function openStore(target: string | Paths): SymphonyStore {
  const dbPath = typeof target === 'string' ? target : target.db;
  if (typeof target !== 'string' && !existsSync(target.symphony)) mkdirSync(target.symphony, { recursive: true });
  return new SymphonyStore(dbPath);
}

/** Convenience helper used by tests/tools that want an in-memory store. */
export function openMemoryStore(): SymphonyStore {
  return new SymphonyStore(':memory:');
}
