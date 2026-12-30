import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { dirname } from 'node:path';
import { assertPilotSet, workspaceLayout, type WorkspaceIdentity } from '../pilot/identity.js';
import type { Paths } from '../paths.js';
import { UsageError, nowIso } from '../util.js';
import { ADVISOR_TASK_EPOCHS, LATEST_SCHEMA_VERSION, MIGRATIONS } from './schema.js';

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

export type ModeScope = 'roadmap' | 'goals';

export interface WorkspaceRow {
  projection_json: string | null;
  pending_commit: string | null;
  pending_task: string | null;
  id: string;
  task_set: string;
  owner_root: string;
  common_git_dir: string;
  repo_hash: string;
  workspaces_dir: string;
  branch: string;
  worktree_path: string;
  base_sha: string;
  current_sha: string | null;
  assessment_tree_sha: string | null;
  candidate_tree_sha: string | null;
  contract_revision: string | null;
  status: string;
  created_at: string;
  active_elapsed_ms: number;
  active_since: string | null;
  heartbeat_at: string | null;
  expires_at: string | null;
}

function workspaceFor(db: DatabaseSync, set: string): WorkspaceRow | undefined {
  return db.prepare('SELECT * FROM workspaces WHERE task_set = ?').get(set) as unknown as WorkspaceRow | undefined;
}

// The full controller history matters, including standalone notes, approvals and
// runs that never produced a task. Only query known tables on pre-v8 databases.
function hasHistory(db: DatabaseSync, set: string): boolean {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => r.name));
  return ['runs', 'tasks', 'task_dependencies', 'sessions', 'knowledge_notes', 'decisions', 'gate_results',
    'approvals', 'events', 'steering', 'control_queue', 'goal_set_state', 'goals', 'gap_assessments',
    'review_passes', 'review_findings'].some(table => tables.has(table) &&
      db.prepare(`SELECT 1 FROM ${table} WHERE task_set = ? COLLATE NOCASE LIMIT 1`).get(set));
}

/** Inspect without opening a writable store, creating a database or applying migrations. */
export function inspectTaskSet(paths: Paths, set: string, checkHistory = false): { workspace?: WorkspaceRow; nonempty: boolean; managed: string[] } {
  const file = paths.db;
  const before = statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before) return { nonempty: false, managed: [] };
  // Even readOnly creates -shm/-wal on a closed WAL database. Use immutable
  // only for a quiet preview. Never ignore a live WAL or use a preview to bind.
  const quiet = () => !['-wal', '-shm', '-journal'].some(s => existsSync(file + s));
  const preview = checkHistory && quiet();
  const db = new DatabaseSync(preview ? pathToFileURL(file).href + '?immutable=1' : file, { readOnly: true });
  try {
    db.exec('BEGIN');
    const migrated = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspaces'").get();
    if (!migrated && Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 8) {
      throw new UsageError('Workspace registry missing from the controller database');
    }
    const workspace = migrated ? workspaceFor(db, set) : undefined;
    const nonempty = !workspace && checkHistory && hasHistory(db, set);
    if (preview) {
      const after = statSync(file, { bigint: true });
      if (!quiet() || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs) {
        throw new UsageError('Controller changed during inspection. Retry doctor.');
      }
    }
    const managed = migrated && checkHistory
      ? db.prepare('SELECT worktree_path FROM workspaces').all().map(r=>String(r.worktree_path)) : [];
    return { workspace, nonempty, managed };
  } finally { db.close(); }
}

export interface RunRow {
  id: string;
  workspace_id: string | null;
  task_set: string;
  mode: ModeScope;
  goals_sha256: string | null;
  design_manifest_sha256: string | null;
  goals_approved_tree_sha: string | null;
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
  mode_scope: ModeScope;
  origin: string;
  goal_ids_json: string;
  goalIds: string[];
  spec_markdown: string | null;
  verification_state: 'passed' | 'failed' | 'unverified';
  verified_tree_sha: string | null;
  selection_context: string | null;
  verify_profiles_json: string;
  verifyProfiles: string[];
  cycle_num: number | null;
  gap_key: string | null;
  planning_goals_sha256: string | null;
  planning_design_sha256: string | null;
  pre_protected_snapshot_json: string | null;
  finalizing_tree_sha: string | null;
  finalizing_non_protected_tree_sha: string | null;
  final_commit_tree_sha: string | null;
  final_non_protected_tree_sha: string | null;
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
  mode_scope: ModeScope | 'project' | null;
  kind: 'fact'|'hypothesis'|'decision'|'blocker'|'steering';
  state: 'active'|'resolved'|'invalidated';
  evidence_ref: string|null;
  worker_session: string|null;
  candidate: string|null;
  run_id: string|null;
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
  goals_sha256: string | null;
  design_manifest_sha256: string | null;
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
  goals_sha256: string | null;
  design_manifest_sha256: string | null;
  note: string | null;
  created_at: string;
}

export interface GoalSetStateRow {
  task_set: string;
  base_sha: string;
  last_goals_sha256: string | null;
  last_design_sha256: string | null;
  created_at: string;
  updated_at: string;
}

export type GoalPriority = 'must' | 'should' | 'nice';
export type GoalStatus = 'unmet' | 'partial' | 'met' | 'deferred' | 'blocked' | 'superseded';

export interface GoalRow {
  id: string;
  task_set: string;
  priority: GoalPriority;
  tags_json: string;
  tags: string[];
  title: string;
  description: string;
  acceptance_json: string | null;
  sort_order: number;
  status: GoalStatus;
  evidence_summary: string | null;
  remaining_summary: string | null;
  last_assessed_cycle: number | null;
  content_hash: string;
  created_at: string;
  updated_at: string;
}

export interface GapAssessmentRow {
  id: number;
  run_id: string;
  task_set: string;
  assessment_num: number;
  tasks_executed: number;
  session_id: string | null;
  head_sha: string | null;
  tree_sha: string | null;
  goals_sha256: string;
  design_manifest_sha256: string;
  decision: 'next_task' | 'goals_met' | 'blocked';
  rationale: string;
  selected_task_id: string | null;
  goal_snapshot_json: string;
  gaps_json: string;
  lookahead_json: string;
  progress_vector_json: string | null;
  verify_status: string | null;
  stop_audit_verdict: string | null;
  stop_audit_feedback: string | null;
  created_at: string;
}

export type ReviewPassKind = 'code_review' | 'art_pass';
export type ReviewPassStatus = 'pending' | 'running' | 'completed' | 'failed' | 'interrupted' | 'skipped' | 'superseded';

export type ReviewScope = 'task_diff' | 'holistic';

export interface ReviewPassRow {
  review_scope: ReviewScope | null;
  review_policy:string|null;
  id: number;
  run_id: string;
  task_set: string;
  cycle_num: number;
  pass_kind: ReviewPassKind;
  trigger_reason: string;
  source_task_id: string | null;
  base_sha: string | null;
  reviewed_tree_sha: string;
  goals_sha256: string;
  design_manifest_sha256: string;
  covered_files_json: string;
  coveredFiles: string[];
  session_id: string | null;
  status: ReviewPassStatus;
  verdict: string | null;
  findings_new: number;
  findings_resolved: number;
  blocking_open_count: number;
  summary: string | null;
  created_at: string;
  completed_at: string | null;
}

export type FindingClass='mandatory_defect'|'material_defect'|'subjective_judgment';
export interface ReviewFindingRow {
  classification?:FindingClass;
  id: number;
  run_id: string;
  review_pass_id: number;
  task_set: string;
  cycle_num: number;
  pass_kind: ReviewPassKind;
  session_id: string | null;
  reviewed_tree_sha: string;
  source_task_id: string | null;
  finding_key: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  category: string;
  title: string;
  detail: string;
  files_json: string;
  files: string[];
  recommendation: string;
  status: 'open' | 'resolved' | 'withdrawn' | 'wont_fix' | 'superseded' | 'acknowledged';
  resolved_by_task_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface SteeringRow {
  duration: 'once'|'until_resolved'|'project';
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
  modeScope?: ModeScope|'project';
  kind?: KnowledgeNote['kind'];
  state?: KnowledgeNote['state'];
  evidenceRef?: string;
  workerSession?: string;
  candidate?: string;
  runId?: string;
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
  modeScope?: ModeScope;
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
    mode_scope: row.mode_scope as KnowledgeNote['mode_scope'],
    kind: row.kind as KnowledgeNote['kind'],
    state: row.state as KnowledgeNote['state'],
    evidence_ref: row.evidence_ref as string|null,
    worker_session: row.worker_session as string|null,
    candidate: row.candidate as string|null,
    run_id: row.run_id as string|null,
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
  const goal_ids_json = typeof row.goal_ids_json === 'string' ? row.goal_ids_json : '[]';
  const verify_profiles_json = typeof row.verify_profiles_json === 'string' ? row.verify_profiles_json : '[]';
  const optStr = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  return {
    id: String(row.id),
    task_set: String(row.task_set ?? 'default'),
    mode_scope: (row.mode_scope === 'goals' ? 'goals' : 'roadmap'),
    origin: String(row.origin ?? 'roadmap'),
    goal_ids_json,
    goalIds: stringArray(goal_ids_json),
    spec_markdown: optStr(row.spec_markdown),
    verification_state: row.verification_state === 'passed' || row.verification_state === 'failed' ? row.verification_state : 'unverified',
    verified_tree_sha: optStr(row.verified_tree_sha),
    selection_context: optStr(row.selection_context),
    verify_profiles_json,
    verifyProfiles: stringArray(verify_profiles_json),
    cycle_num: row.cycle_num === null || row.cycle_num === undefined ? null : Number(row.cycle_num),
    gap_key: optStr(row.gap_key),
    planning_goals_sha256: optStr(row.planning_goals_sha256),
    planning_design_sha256: optStr(row.planning_design_sha256),
    pre_protected_snapshot_json: optStr(row.pre_protected_snapshot_json),
    finalizing_tree_sha: optStr(row.finalizing_tree_sha),
    finalizing_non_protected_tree_sha: optStr(row.finalizing_non_protected_tree_sha),
    final_commit_tree_sha: optStr(row.final_commit_tree_sha),
    final_non_protected_tree_sha: optStr(row.final_non_protected_tree_sha),
    parent_id: optStr(row.parent_id),
    phase: optStr(row.phase),
    title: String(row.title ?? ''),
    sort_order: Number(row.sort_order ?? 0),
    status: String(row.status ?? 'pending'),
    assigned_role: optStr(row.assigned_role),
    human_override_json,
    humanOverride: human_override_json ? parseJson<Record<string, unknown> | null>(human_override_json, null) : null,
    implementation_plan: optStr(row.implementation_plan),
    branch: optStr(row.branch),
    task_file: optStr(row.task_file),
    base_sha: optStr(row.base_sha),
    pre_task_ref: optStr(row.pre_task_ref),
    checkpoint_ref: optStr(row.checkpoint_ref),
    approved_tree_sha: optStr(row.approved_tree_sha),
    final_commit_sha: optStr(row.final_commit_sha),
    attempts: Number(row.attempts ?? 0),
    transient_retries: Number(row.transient_retries ?? 0),
    timeout_kills: Number(row.timeout_kills ?? 0),
    post_rejections: Number(row.post_rejections ?? 0),
    last_fingerprint: optStr(row.last_fingerprint),
    stall_repeats: Number(row.stall_repeats ?? 0),
    summary: optStr(row.summary),
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
  };
}

function hydrateGoal(row: Row): GoalRow {
  const tags_json = typeof row.tags_json === 'string' ? row.tags_json : '[]';
  return {
    id: String(row.id),
    task_set: String(row.task_set ?? 'default'),
    priority: (row.priority === 'should' || row.priority === 'nice' ? row.priority : 'must'),
    tags_json,
    tags: stringArray(tags_json),
    title: String(row.title ?? ''),
    description: String(row.description ?? ''),
    acceptance_json: row.acceptance_json === null || row.acceptance_json === undefined ? null : String(row.acceptance_json),
    sort_order: Number(row.sort_order ?? 0),
    status: String(row.status ?? 'unmet') as GoalStatus,
    evidence_summary: row.evidence_summary === null || row.evidence_summary === undefined ? null : String(row.evidence_summary),
    remaining_summary: row.remaining_summary === null || row.remaining_summary === undefined ? null : String(row.remaining_summary),
    last_assessed_cycle: row.last_assessed_cycle === null || row.last_assessed_cycle === undefined ? null : Number(row.last_assessed_cycle),
    content_hash: String(row.content_hash ?? ''),
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
  };
}

function hydrateReviewPass(row: Row): ReviewPassRow {
  const covered_files_json = typeof row.covered_files_json === 'string' ? row.covered_files_json : '[]';
  return {
    id: Number(row.id),
    run_id: String(row.run_id ?? ''),
    task_set: String(row.task_set ?? 'default'),
    cycle_num: Number(row.cycle_num ?? 0),
    pass_kind: (row.pass_kind === 'art_pass' ? 'art_pass' : 'code_review'),
    trigger_reason: String(row.trigger_reason ?? ''),
    source_task_id: row.source_task_id === null || row.source_task_id === undefined ? null : String(row.source_task_id),
    review_policy: typeof row.review_policy==='string'?row.review_policy:null,
    review_scope: row.review_scope === 'holistic' || row.review_scope === 'task_diff' ? row.review_scope : null,
    base_sha: row.base_sha === null || row.base_sha === undefined ? null : String(row.base_sha),
    reviewed_tree_sha: String(row.reviewed_tree_sha ?? ''),
    goals_sha256: String(row.goals_sha256 ?? ''),
    design_manifest_sha256: String(row.design_manifest_sha256 ?? ''),
    covered_files_json,
    coveredFiles: stringArray(covered_files_json),
    session_id: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
    status: String(row.status ?? 'pending') as ReviewPassStatus,
    verdict: row.verdict === null || row.verdict === undefined ? null : String(row.verdict),
    findings_new: Number(row.findings_new ?? 0),
    findings_resolved: Number(row.findings_resolved ?? 0),
    blocking_open_count: Number(row.blocking_open_count ?? 0),
    summary: row.summary === null || row.summary === undefined ? null : String(row.summary),
    created_at: String(row.created_at ?? ''),
    completed_at: row.completed_at === null || row.completed_at === undefined ? null : String(row.completed_at),
  };
}

function hydrateReviewFinding(row: Row): ReviewFindingRow {
  const files_json = typeof row.files_json === 'string' ? row.files_json : '[]';
  return {
    id: Number(row.id),
    run_id: String(row.run_id ?? ''),
    review_pass_id: Number(row.review_pass_id ?? 0),
    task_set: String(row.task_set ?? 'default'),
    cycle_num: Number(row.cycle_num ?? 0),
    pass_kind: (row.pass_kind === 'art_pass' ? 'art_pass' : 'code_review'),
    session_id: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
    reviewed_tree_sha: String(row.reviewed_tree_sha ?? ''),
    source_task_id: row.source_task_id === null || row.source_task_id === undefined ? null : String(row.source_task_id),
    finding_key: String(row.finding_key ?? ''),
    classification: (row.classification ?? 'material_defect') as FindingClass,
    severity: String(row.severity ?? 'medium') as ReviewFindingRow['severity'],
    category: String(row.category ?? ''),
    title: String(row.title ?? ''),
    detail: String(row.detail ?? ''),
    files_json,
    files: stringArray(files_json),
    recommendation: String(row.recommendation ?? ''),
    status: String(row.status ?? 'open') as ReviewFindingRow['status'],
    resolved_by_task_id: row.resolved_by_task_id === null || row.resolved_by_task_id === undefined ? null : String(row.resolved_by_task_id),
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
    goals_sha256: row.goals_sha256 === null || row.goals_sha256 === undefined ? null : String(row.goals_sha256),
    design_manifest_sha256: row.design_manifest_sha256 === null || row.design_manifest_sha256 === undefined ? null : String(row.design_manifest_sha256),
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
    // The first uncommitted v18 preview lacked reset generations. Upgrade those review
    // databases in place without recreating decisions or touching pilot snapshot rows.
    if (current >= 18 && !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='advisor_task_epochs'").get()) {
      this.transaction(() => this.db.exec(ADVISOR_TASK_EPOCHS));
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

  getWorkspace(taskSet: string): WorkspaceRow | undefined {
    return workspaceFor(this.db, taskSet);
  }

  /** Persist creation intent before any worktree operation. Caller holds the controller lock. */
  prepareWorkspace(input: WorkspaceIdentity): WorkspaceRow {
    assertPilotSet(input.taskSet);
    const layout = workspaceLayout(input);
    return this.transaction(() => {
      if (this.getWorkspace(input.taskSet)) throw new UsageError(`task set ${input.taskSet} already bound to a workspace`);
      if (hasHistory(this.db, input.taskSet)) throw new UsageError(`nonempty task set ${input.taskSet} cannot become a pilot`);
      const created = new Date();
      const expiry = input.ttlHours === undefined ? null : new Date(created.getTime() + input.ttlHours * 3600000).toISOString();
      this.db.prepare(`INSERT INTO workspaces
        (id, task_set, owner_root, common_git_dir, repo_hash, workspaces_dir, branch, worktree_path, base_sha, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.id, input.taskSet, input.ownerRoot,
        input.commonGitDir, layout.repoHash, input.workspacesDir, layout.branch, layout.worktree, input.baseSha, created.toISOString(), expiry);
      return this.getWorkspace(input.taskSet)!;
    });
  }

  // ── Runs ────────────────────────────────────────────────────────────────────
  createRun(input: {
    id: string;
    workspaceId?: string;
    taskSet?: string;
    task_set?: string;
    mode?: ModeScope;
    goalsSha256?: string | null;
    designManifestSha256?: string | null;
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
      (id, workspace_id, task_set, mode, goals_sha256, design_manifest_sha256, pid, branch, status, current_task_id, started_at, heartbeat_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.id,
      input.workspaceId ?? null,
      taskSet,
      input.mode ?? 'roadmap',
      input.goalsSha256 ?? null,
      input.designManifestSha256 ?? null,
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

  latestRun(taskSet?: string): RunRow | undefined {
    const where = taskSet === undefined ? '' : ' WHERE task_set = ?';
    const row = this.db.prepare('SELECT * FROM runs' + where + ' ORDER BY started_at DESC, rowid DESC LIMIT 1')
      .get(...(taskSet === undefined ? [] : [taskSet])) as Row | undefined;
    return row ? (row as unknown as RunRow) : undefined;
  }

  listRuns(limit = 20): RunRow[] {
    return this.db.prepare('SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?').all(limit) as unknown as RunRow[];
  }

  listActiveRuns(): RunRow[] {
    return this.db.prepare("SELECT * FROM runs WHERE status IN ('starting', 'running') ORDER BY started_at, rowid").all() as unknown as RunRow[];
  }

  updateRun(id: string, patch: Partial<Pick<RunRow,
    'status' | 'mode' | 'goals_sha256' | 'design_manifest_sha256' | 'goals_approved_tree_sha' |
    'branch' | 'current_task_id' | 'pause_at_task' | 'halt_category' | 'halt_reason' |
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
    modeScope?: ModeScope;
    mode_scope?: ModeScope;
    origin?: string;
    goalIds?: string[];
    goal_ids_json?: string;
    specMarkdown?: string | null;
    spec_markdown?: string | null;
    selectionContext?: string | null;
    selection_context?: string | null;
    verifyProfiles?: string[];
    verify_profiles_json?: string;
    cycleNum?: number | null;
    cycle_num?: number | null;
    gapKey?: string | null;
    gap_key?: string | null;
    planningGoalsSha256?: string | null;
    planning_goals_sha256?: string | null;
    planningDesignSha256?: string | null;
    planning_design_sha256?: string | null;
    preProtectedSnapshotJson?: string | null;
    pre_protected_snapshot_json?: string | null;
    finalizingTreeSha?: string | null;
    finalizing_tree_sha?: string | null;
    finalizingNonProtectedTreeSha?: string | null;
    finalizing_non_protected_tree_sha?: string | null;
    finalCommitTreeSha?: string | null;
    final_commit_tree_sha?: string | null;
    finalNonProtectedTreeSha?: string | null;
    final_non_protected_tree_sha?: string | null;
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
    const modeScope: ModeScope = input.modeScope ?? input.mode_scope ?? existing?.mode_scope ?? 'roadmap';
    const origin = input.origin ?? existing?.origin ?? (modeScope === 'goals' ? 'goal_gap' : 'roadmap');
    const goalIdsJson = input.goal_ids_json ?? (input.goalIds ? JSON.stringify(input.goalIds) : existing?.goal_ids_json ?? '[]');
    const verifyProfilesJson = input.verify_profiles_json ?? (input.verifyProfiles ? JSON.stringify(input.verifyProfiles) : existing?.verify_profiles_json ?? '[]');
    const override = input.human_override_json !== undefined
      ? input.human_override_json
      : input.humanOverride !== undefined
        ? (input.humanOverride === null ? null : JSON.stringify(input.humanOverride))
        : existing?.human_override_json ?? null;
    if (existing) {
      this.db.prepare(`UPDATE tasks SET
        mode_scope = ?,
        origin = ?,
        goal_ids_json = ?,
        spec_markdown = COALESCE(?, spec_markdown),
        selection_context = COALESCE(?, selection_context),
        verify_profiles_json = ?,
        cycle_num = COALESCE(?, cycle_num),
        gap_key = COALESCE(?, gap_key),
        planning_goals_sha256 = COALESCE(?, planning_goals_sha256),
        planning_design_sha256 = COALESCE(?, planning_design_sha256),
        pre_protected_snapshot_json = COALESCE(?, pre_protected_snapshot_json),
        finalizing_tree_sha = COALESCE(?, finalizing_tree_sha),
        finalizing_non_protected_tree_sha = COALESCE(?, finalizing_non_protected_tree_sha),
        final_commit_tree_sha = COALESCE(?, final_commit_tree_sha),
        final_non_protected_tree_sha = COALESCE(?, final_non_protected_tree_sha),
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
        modeScope,
        origin,
        goalIdsJson,
        input.specMarkdown ?? input.spec_markdown ?? null,
        input.selectionContext ?? input.selection_context ?? null,
        verifyProfilesJson,
        input.cycleNum ?? input.cycle_num ?? null,
        input.gapKey ?? input.gap_key ?? null,
        input.planningGoalsSha256 ?? input.planning_goals_sha256 ?? null,
        input.planningDesignSha256 ?? input.planning_design_sha256 ?? null,
        input.preProtectedSnapshotJson ?? input.pre_protected_snapshot_json ?? null,
        input.finalizingTreeSha ?? input.finalizing_tree_sha ?? null,
        input.finalizingNonProtectedTreeSha ?? input.finalizing_non_protected_tree_sha ?? null,
        input.finalCommitTreeSha ?? input.final_commit_tree_sha ?? null,
        input.finalNonProtectedTreeSha ?? input.final_non_protected_tree_sha ?? null,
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
        (id, task_set, mode_scope, origin, goal_ids_json, spec_markdown, selection_context, verify_profiles_json, cycle_num, gap_key,
         planning_goals_sha256, planning_design_sha256, pre_protected_snapshot_json, finalizing_tree_sha,
         finalizing_non_protected_tree_sha, final_commit_tree_sha, final_non_protected_tree_sha,
         parent_id, phase, title, sort_order, status, assigned_role, human_override_json,
         implementation_plan, branch, task_file, base_sha, pre_task_ref, checkpoint_ref, approved_tree_sha,
         final_commit_sha, summary, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        input.id,
        taskSet,
        modeScope,
        origin,
        goalIdsJson,
        input.specMarkdown ?? input.spec_markdown ?? null,
        input.selectionContext ?? input.selection_context ?? null,
        verifyProfilesJson,
        input.cycleNum ?? input.cycle_num ?? null,
        input.gapKey ?? input.gap_key ?? null,
        input.planningGoalsSha256 ?? input.planning_goals_sha256 ?? null,
        input.planningDesignSha256 ?? input.planning_design_sha256 ?? null,
        input.preProtectedSnapshotJson ?? input.pre_protected_snapshot_json ?? null,
        input.finalizingTreeSha ?? input.finalizing_tree_sha ?? null,
        input.finalizingNonProtectedTreeSha ?? input.finalizing_non_protected_tree_sha ?? null,
        input.finalCommitTreeSha ?? input.final_commit_tree_sha ?? null,
        input.finalNonProtectedTreeSha ?? input.final_non_protected_tree_sha ?? null,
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

  listTasks(taskSet = 'default', opts: { modeScope?: ModeScope } = {}): TaskRow[] {
    if (opts.modeScope) {
      return (this.db.prepare('SELECT * FROM tasks WHERE task_set = ? AND mode_scope = ? ORDER BY sort_order, id')
        .all(taskSet, opts.modeScope) as Row[]).map(hydrateTask);
    }
    return (this.db.prepare('SELECT * FROM tasks WHERE task_set = ? ORDER BY sort_order, id').all(taskSet) as Row[]).map(hydrateTask);
  }

  /** For operator displays, a superseded plan retires its unfinished descendants.
   * Keep original records available for audit and recovery. */
  displayTasks(taskSet:string,modeScope:ModeScope){
    const tasks=this.listTasks(taskSet,{modeScope});
    const byId=new Map(tasks.map(t=>[t.id,t]));
    return tasks.map(t=>{
      if(!t.parent_id || ['done','accepted','superseded'].includes(t.status))return t;
      const seen=new Set<string>();
      let parent=byId.get(t.parent_id);
      while(parent && !seen.has(parent.id)){
        if(parent.status==='superseded')return {...t,status:'superseded' as const};
        seen.add(parent.id);
        parent=parent.parent_id?byId.get(parent.parent_id):undefined;
      }
      return t;
    });
  }

  /** Monotonic next dynamic task id (D01, D02, ...) scoped to `(task_set, mode_scope = 'goals')`. */
  nextDynamicTaskId(taskSet = 'default'): string {
    const rows = this.listTasks(taskSet, { modeScope: 'goals' });
    let maxNum = 0;
    for (const r of rows) {
      const m = /^D(\d+)$/i.exec(r.id);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    return `D${String(maxNum + 1).padStart(2, '0')}`;
  }

  pendingSubtasks(parent: string, taskSet: string): TaskRow[] {
    return (this.db.prepare(`SELECT * FROM tasks WHERE task_set = ? AND parent_id = ?
      AND status NOT IN ('done','accepted','superseded') ORDER BY sort_order, id`).all(taskSet, parent) as Row[]).map(hydrateTask);
  }

  updateTask(id: string, taskSet: string, patch: Record<string, unknown>): void {
    // Protect all promotion paths, including recovery and the final review enqueue transaction.
    if (['reviewing', 'finalizing', 'done', 'accepted'].includes(String(patch.status))) {
      return this.transaction(() => {
        const child = this.pendingSubtasks(id, taskSet)[0];
        if (child) throw new UsageError(`Cannot promote ${id}: pending subtask ${child.id}`);
        this.patchTask(id, taskSet, patch);
      });
    }
    this.patchTask(id, taskSet, patch);
  }

  private patchTask(id: string, taskSet: string, patch: Record<string, unknown>): void {
    const allowed = new Set([
      'mode_scope', 'origin', 'goal_ids_json', 'spec_markdown', 'selection_context', 'verification_state', 'verified_tree_sha', 'verify_profiles_json', 'cycle_num', 'gap_key',
      'planning_goals_sha256', 'planning_design_sha256', 'pre_protected_snapshot_json',
      'finalizing_tree_sha', 'finalizing_non_protected_tree_sha', 'final_commit_tree_sha', 'final_non_protected_tree_sha',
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
    this.transaction(()=>{
      this.db.prepare('DELETE FROM goal_reassessments WHERE task_set=? AND task_id=?').run(taskSet,id);
      this.db.prepare('DELETE FROM goal_handoffs WHERE task_set=? AND task_id=?').run(taskSet,id);
      this.db.prepare('DELETE FROM roadmap_imports WHERE task_set=? AND task_id=?').run(taskSet,id);
      this.db.prepare('DELETE FROM tasks WHERE task_set = ? AND id = ?').run(taskSet, id);
    });
  }

  setTaskDependencies(taskSet: string, taskId: string, dependsOn: string[]): void {
    this.transaction(() => {
      const owner = this.getTask(taskId, taskSet);
      const ownerScope: ModeScope = owner?.mode_scope ?? 'roadmap';
      this.db.prepare('DELETE FROM task_dependencies WHERE task_set = ? AND task_id = ?').run(taskSet, taskId);
      const stmt = this.db.prepare('INSERT OR IGNORE INTO task_dependencies(task_set, task_id, depends_on) VALUES (?, ?, ?)');
      for (const dep of dependsOn) {
        const exists = this.getTask(dep, taskSet);
        if (exists && exists.mode_scope !== ownerScope) {
          throw new UsageError(
            `cross-mode dependency rejected: ${taskId} (${ownerScope}) cannot depend on ${dep} (${exists.mode_scope})`,
            4,
          );
        }
        if (!exists) {
          const now = nowIso();
          this.db.prepare(`INSERT OR IGNORE INTO tasks (id, task_set, mode_scope, origin, title, sort_order, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(dep, taskSet, ownerScope, ownerScope === 'goals' ? 'goal_gap' : 'roadmap', dep, 9999, now, now);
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

  allDependencies(taskSet = 'default', opts: { modeScope?: ModeScope } = {}): Array<{ task_id: string; depends_on: string }> {
    if (opts.modeScope) {
      return this.db.prepare(`SELECT d.task_id, d.depends_on
        FROM task_dependencies d
        JOIN tasks t ON t.task_set = d.task_set AND t.id = d.task_id
        WHERE d.task_set = ? AND t.mode_scope = ?
        ORDER BY d.task_id, d.depends_on`).all(taskSet, opts.modeScope) as unknown as Array<{ task_id: string; depends_on: string }>;
    }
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
    const task = input.taskId ?? input.task_id;
    const session = input.sessionId ?? input.session_id;
    const mode = input.modeScope ?? (task && this.getTask(task,taskSet)?.mode_scope) ??
      (['stop_rejection','art_pass','code_review'].includes(input.category) ? 'goals' : 'roadmap');
    const runId = input.runId ?? (session ? this.db.prepare('SELECT run_id FROM sessions WHERE id=? AND task_set=?').get(session,taskSet)?.run_id : null);
    const res = this.db.prepare(`INSERT INTO knowledge_notes
      (task_set, task_id, session_id, category, title, content, scope_paths, tags, importance, created_at,
       mode_scope,kind,state,evidence_ref,worker_session,candidate,run_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      taskSet,
      input.taskId ?? input.task_id ?? null,
      input.sessionId ?? input.session_id ?? null,
      input.category,
      input.title,
      input.content,
      JSON.stringify(scope),
      JSON.stringify(tags),
      input.importance ?? 2,
      now, mode, input.kind ?? (input.category==='blocker'?'blocker':'fact'), input.state ?? 'active',
      input.evidenceRef ?? null,input.workerSession ?? null,input.candidate ?? null,runId ?? null,
    );
    // A fresh worker snapshot replaces earlier snapshots from another session,
    // preserving sibling observations from this session and all blocker notes.
    if(task && input.workerSession && ['progress','verification','handoff'].includes(input.category) &&
        (input.kind??'fact')==='fact' && (input.state??'active')==='active'){
      this.db.prepare(`UPDATE knowledge_notes SET superseded_by=? WHERE task_set=? AND task_id=?
        AND mode_scope=? AND category=? AND kind='fact' AND state='active' AND superseded_by IS NULL
        AND worker_session IS NOT NULL AND worker_session<>? AND id<?`)
        .run(res.lastInsertRowid,taskSet,task,mode,input.category,input.workerSession,res.lastInsertRowid);
    }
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

  retireNotes(taskSet:string,ref:string,state:'resolved'|'invalidated'='resolved'){
    this.db.prepare("UPDATE knowledge_notes SET state=? WHERE task_set=? AND evidence_ref=? AND state='active'").run(state,taskSet,ref);
  }

  listNotes(opts: SearchOptions & {category?:string;latest?:boolean} = {}): KnowledgeNote[] {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (opts.taskSet) { where.push('task_set = ?'); args.push(opts.taskSet); }
    if (opts.taskId) { where.push('task_id = ?'); args.push(opts.taskId); }
    if (opts.modeScope) { where.push("state='active' AND mode_scope IN (?, 'project')"); args.push(opts.modeScope); }
    if (opts.category) { where.push('category = ?'); args.push(opts.category); }
    if (!opts.includeSuperseded) where.push('superseded_by IS NULL');
    const sql = `SELECT * FROM knowledge_notes ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ${opts.latest ? '' : 'importance DESC,'} created_at DESC, id DESC LIMIT ?`;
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
    if (opts.modeScope) { where.push("n.state='active' AND n.mode_scope IN (?, 'project')"); args.push(opts.modeScope); }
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
    goalsSha256?: string | null;
    designManifestSha256?: string | null;
    evidence?: unknown;
    evidence_json?: string;
    createdAt?: string;
    created_at?: string;
  }): GateResultRow {
    const evidenceJson = input.evidence_json ?? JSON.stringify(input.evidence ?? []);
    const res = this.db.prepare(`INSERT INTO gate_results
      (task_set, task_id, criterion_id, gate_kind, status, revision_tree, goals_sha256, design_manifest_sha256, evidence_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.taskSet ?? input.task_set ?? 'default',
      input.taskId ?? input.task_id ?? '',
      input.criterionId ?? input.criterion_id ?? '',
      input.gateKind ?? input.gate_kind ?? '',
      input.status,
      input.revisionTree ?? input.revision_tree ?? '',
      input.goalsSha256 ?? null,
      input.designManifestSha256 ?? null,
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
    goalsSha256?: string | null;
    designManifestSha256?: string | null;
    note?: string | null;
    createdAt?: string;
    created_at?: string;
  }): ApprovalRow {
    const res = this.db.prepare(`INSERT INTO approvals
      (task_set, task_id, criterion_id, approver, revision_tree, evidence_hash, goals_sha256, design_manifest_sha256, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.taskSet ?? input.task_set ?? 'default',
      input.taskId ?? input.task_id ?? '',
      input.criterionId ?? input.criterion_id ?? '',
      input.approver,
      input.revisionTree ?? input.revision_tree ?? '',
      input.evidenceHash ?? input.evidence_hash ?? '',
      input.goalsSha256 ?? null,
      input.designManifestSha256 ?? null,
      input.note ?? null,
      input.createdAt ?? input.created_at ?? nowIso(),
    );
    return this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(Number(res.lastInsertRowid)) as unknown as ApprovalRow;
  }

  listApprovals(taskId: string, taskSet = 'default'): ApprovalRow[] {
    return this.db.prepare('SELECT * FROM approvals WHERE task_set = ? AND task_id = ? ORDER BY id')
      .all(taskSet, taskId) as unknown as ApprovalRow[];
  }

  // ── Goal-driven state: goal_set_state, goals, gap_assessments, review_passes, review_findings
  getGoalSetState(taskSet = 'default'): GoalSetStateRow | undefined {
    const row = this.db.prepare('SELECT * FROM goal_set_state WHERE task_set = ?').get(taskSet) as Row | undefined;
    return row ? (row as unknown as GoalSetStateRow) : undefined;
  }

  ensureGoalSetState(taskSet: string, baseSha: string, opts: { forceBaseline?: boolean; goalsSha256?: string; designSha256?: string } = {}): GoalSetStateRow {
    const now = nowIso();
    const existing = this.getGoalSetState(taskSet);
    if (!existing) {
      this.db.prepare(`INSERT INTO goal_set_state (task_set, base_sha, last_goals_sha256, last_design_sha256, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(taskSet, baseSha, opts.goalsSha256 ?? null, opts.designSha256 ?? null, now, now);
    } else if (opts.forceBaseline || opts.goalsSha256 !== undefined || opts.designSha256 !== undefined) {
      this.db.prepare(`UPDATE goal_set_state SET
        base_sha = ?,
        last_goals_sha256 = COALESCE(?, last_goals_sha256),
        last_design_sha256 = COALESCE(?, last_design_sha256),
        updated_at = ?
        WHERE task_set = ?`).run(
        opts.forceBaseline ? baseSha : existing.base_sha,
        opts.goalsSha256 ?? null,
        opts.designSha256 ?? null,
        now,
        taskSet,
      );
    }
    return this.getGoalSetState(taskSet)!;
  }

  invalidateGoalAssessments(taskSet: string): void {
    this.db.prepare(`UPDATE goals SET status = 'unmet', evidence_summary = NULL, remaining_summary = NULL,
      last_assessed_cycle = NULL, updated_at = ? WHERE task_set = ? AND status <> 'superseded'`).run(nowIso(), taskSet);
  }

  deleteGoalSetState(taskSet = 'default'): void {
    this.db.prepare('DELETE FROM goal_set_state WHERE task_set = ?').run(taskSet);
  }

  upsertGoal(input: {
    id: string;
    taskSet?: string;
    priority: GoalPriority;
    tags?: string[];
    title: string;
    description: string;
    acceptanceJson?: string | null;
    sortOrder: number;
    status?: GoalStatus;
    evidenceSummary?: string | null;
    remainingSummary?: string | null;
    lastAssessedCycle?: number | null;
    contentHash: string;
  }): GoalRow {
    const now = nowIso();
    const taskSet = input.taskSet ?? 'default';
    const existing = this.getGoal(input.id, taskSet);
    const tagsJson = JSON.stringify(input.tags ?? []);
    if (existing) {
      // Preserve live status unless explicitly specified (or revive if previously superseded).
      const nextStatus: GoalStatus = input.status ?? (existing.status === 'superseded' ? 'unmet' : existing.status);
      this.db.prepare(`UPDATE goals SET
        priority = ?, tags_json = ?, title = ?, description = ?, acceptance_json = ?,
        sort_order = ?, status = ?, evidence_summary = COALESCE(?, evidence_summary),
        remaining_summary = COALESCE(?, remaining_summary),
        last_assessed_cycle = COALESCE(?, last_assessed_cycle),
        content_hash = ?, updated_at = ?
        WHERE task_set = ? AND id = ?`).run(
        input.priority,
        tagsJson,
        input.title,
        input.description,
        input.acceptanceJson ?? null,
        input.sortOrder,
        nextStatus,
        input.evidenceSummary ?? null,
        input.remainingSummary ?? null,
        input.lastAssessedCycle ?? null,
        input.contentHash,
        now,
        taskSet,
        input.id,
      );
    } else {
      this.db.prepare(`INSERT INTO goals
        (id, task_set, priority, tags_json, title, description, acceptance_json, sort_order, status,
         evidence_summary, remaining_summary, last_assessed_cycle, content_hash, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        input.id,
        taskSet,
        input.priority,
        tagsJson,
        input.title,
        input.description,
        input.acceptanceJson ?? null,
        input.sortOrder,
        input.status ?? 'unmet',
        input.evidenceSummary ?? null,
        input.remainingSummary ?? null,
        input.lastAssessedCycle ?? null,
        input.contentHash,
        now,
        now,
      );
    }
    return this.getGoal(input.id, taskSet)!;
  }

  getGoal(id: string, taskSet = 'default'): GoalRow | undefined {
    const row = this.db.prepare('SELECT * FROM goals WHERE task_set = ? AND id = ?').get(taskSet, id) as Row | undefined;
    return row ? hydrateGoal(row) : undefined;
  }

  listGoals(taskSet = 'default', opts: { includeSuperseded?: boolean } = {}): GoalRow[] {
    const sql = opts.includeSuperseded
      ? 'SELECT * FROM goals WHERE task_set = ? ORDER BY sort_order, id'
      : "SELECT * FROM goals WHERE task_set = ? AND status != 'superseded' ORDER BY sort_order, id";
    return (this.db.prepare(sql).all(taskSet) as Row[]).map(hydrateGoal);
  }

  updateGoalStatus(id: string, taskSet: string, patch: { status: GoalStatus; evidenceSummary?: string | null; remainingSummary?: string | null; lastAssessedCycle?: number | null }): void {
    this.db.prepare(`UPDATE goals SET
      status = ?,
      evidence_summary = ?,
      remaining_summary = ?,
      last_assessed_cycle = COALESCE(?, last_assessed_cycle),
      updated_at = ?
      WHERE task_set = ? AND id = ?`).run(
      patch.status,
      patch.evidenceSummary ?? null,
      patch.remainingSummary ?? null,
      patch.lastAssessedCycle ?? null,
      nowIso(),
      taskSet,
      id,
    );
  }

  resetGoalState(taskSet = 'default'): void {
    this.transaction(() => {
      this.db.prepare("UPDATE advisor_disputes SET phase='invalid' WHERE task_set=? AND phase IN ('active','ready')").run(taskSet);
      this.db.prepare('DELETE FROM goal_reassessments WHERE task_set = ?').run(taskSet);
      this.db.prepare('DELETE FROM review_findings WHERE task_set = ?').run(taskSet);
      this.db.prepare('DELETE FROM review_passes WHERE task_set = ?').run(taskSet);
      this.db.prepare('DELETE FROM gap_assessments WHERE task_set = ?').run(taskSet);
      this.db.prepare('DELETE FROM goals WHERE task_set = ?').run(taskSet);
      this.db.prepare('DELETE FROM goal_set_state WHERE task_set = ?').run(taskSet);
    });
  }

  recordGapAssessment(input: {
    runId: string;
    taskSet?: string;
    assessmentNum: number;
    tasksExecuted: number;
    sessionId?: string | null;
    headSha?: string | null;
    treeSha?: string | null;
    goalsSha256: string;
    designManifestSha256: string;
    decision: 'next_task' | 'goals_met' | 'blocked';
    rationale: string;
    selectedTaskId?: string | null;
    goalSnapshot: unknown;
    gaps: unknown;
    lookahead?: unknown;
    progressVector?: unknown;
    verifyStatus?: string | null;
    stopAuditVerdict?: string | null;
    stopAuditFeedback?: string | null;
  }): GapAssessmentRow {
    const res = this.db.prepare(`INSERT INTO gap_assessments
      (run_id, task_set, assessment_num, tasks_executed, session_id, head_sha, tree_sha, goals_sha256,
       design_manifest_sha256, decision, rationale, selected_task_id, goal_snapshot_json, gaps_json,
       lookahead_json, progress_vector_json, verify_status, stop_audit_verdict, stop_audit_feedback, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.runId,
      input.taskSet ?? 'default',
      input.assessmentNum,
      input.tasksExecuted,
      input.sessionId ?? null,
      input.headSha ?? null,
      input.treeSha ?? null,
      input.goalsSha256,
      input.designManifestSha256,
      input.decision,
      input.rationale,
      input.selectedTaskId ?? null,
      JSON.stringify(input.goalSnapshot ?? []),
      JSON.stringify(input.gaps ?? []),
      JSON.stringify(input.lookahead ?? []),
      input.progressVector !== undefined ? JSON.stringify(input.progressVector) : null,
      input.verifyStatus ?? null,
      input.stopAuditVerdict ?? null,
      input.stopAuditFeedback ?? null,
      nowIso(),
    );
    return this.db.prepare('SELECT * FROM gap_assessments WHERE id = ?').get(Number(res.lastInsertRowid)) as unknown as GapAssessmentRow;
  }

  updateGapAssessment(id: number, patch: Partial<Pick<GapAssessmentRow,
    'selected_task_id' | 'progress_vector_json' | 'verify_status' | 'stop_audit_verdict' | 'stop_audit_feedback'>>): void {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (!entries.length) return;
    const sets = entries.map(([k]) => `${k} = ?`).join(', ');
    this.db.prepare(`UPDATE gap_assessments SET ${sets} WHERE id = ?`).run(...entries.map(([, v]) => v as SqlValue), id);
  }

  listGapAssessments(opts: { runId?: string; taskSet?: string; limit?: number } = {}): GapAssessmentRow[] {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (opts.runId) { where.push('run_id = ?'); args.push(opts.runId); }
    if (opts.taskSet) { where.push('task_set = ?'); args.push(opts.taskSet); }
    args.push(opts.limit ?? 50);
    return this.db.prepare(`SELECT * FROM gap_assessments ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
      .all(...args) as unknown as GapAssessmentRow[];
  }

  latestGapAssessment(taskSet = 'default', runId?: string): GapAssessmentRow | undefined {
    return this.listGapAssessments({ taskSet, ...(runId ? { runId } : {}), limit: 1 })[0];
  }

  createReviewPass(input: {
    reviewScope?: ReviewScope;
    reviewPolicy?: string;
    runId: string;
    taskSet?: string;
    cycleNum: number;
    passKind: ReviewPassKind;
    triggerReason: string;
    sourceTaskId?: string | null;
    baseSha?: string | null;
    reviewedTreeSha: string;
    goalsSha256: string;
    designManifestSha256: string;
    coveredFiles?: string[];
    sessionId?: string | null;
    status?: ReviewPassStatus;
    verdict?: string | null;
    summary?: string | null;
    completedAt?: string | null;
  }): ReviewPassRow {
    const now = nowIso();
    const res = this.db.prepare(`INSERT INTO review_passes
      (review_policy, review_scope, run_id, task_set, cycle_num, pass_kind, trigger_reason, source_task_id, base_sha, reviewed_tree_sha,
       goals_sha256, design_manifest_sha256, covered_files_json, session_id, status, verdict, summary, created_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.reviewPolicy ?? null,
      input.reviewScope ?? 'task_diff',
      input.runId,
      input.taskSet ?? 'default',
      input.cycleNum,
      input.passKind,
      input.triggerReason,
      input.sourceTaskId ?? null,
      input.baseSha ?? null,
      input.reviewedTreeSha,
      input.goalsSha256,
      input.designManifestSha256,
      JSON.stringify(input.coveredFiles ?? []),
      input.sessionId ?? null,
      input.status ?? 'pending',
      input.verdict ?? null,
      input.summary ?? null,
      now,
      input.completedAt ?? null,
    );
    return this.getReviewPass(Number(res.lastInsertRowid))!;
  }

  getReviewPass(id: number): ReviewPassRow | undefined {
    const row = this.db.prepare('SELECT * FROM review_passes WHERE id = ?').get(id) as Row | undefined;
    return row ? hydrateReviewPass(row) : undefined;
  }

  updateReviewPass(id: number, patch: Partial<{
    review_policy:string;
    session_id: string | null;
    status: ReviewPassStatus;
    verdict: string | null;
    findings_new: number;
    findings_resolved: number;
    blocking_open_count: number;
    summary: string | null;
    completed_at: string | null;
  }>): void {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (!entries.length) return;
    const sets = entries.map(([k]) => `${k} = ?`).join(', ');
    this.db.prepare(`UPDATE review_passes SET ${sets} WHERE id = ?`).run(...entries.map(([, v]) => v as SqlValue), id);
  }

  recentReviewPasses(taskSet: string, limit: number): ReviewPassRow[] {
    return (this.db.prepare('SELECT * FROM review_passes WHERE task_set = ? ORDER BY id DESC LIMIT ?')
      .all(taskSet, limit) as Row[]).map(hydrateReviewPass).reverse();
  }

  listReviewPasses(opts: { taskSet?: string; passKind?: ReviewPassKind; status?: ReviewPassStatus; sourceTaskId?: string; reviewedTreeSha?: string; limit?: number } = {}): ReviewPassRow[] {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (opts.taskSet) { where.push('task_set = ?'); args.push(opts.taskSet); }
    if (opts.passKind) { where.push('pass_kind = ?'); args.push(opts.passKind); }
    if (opts.status) { where.push('status = ?'); args.push(opts.status); }
    if (opts.sourceTaskId) { where.push('source_task_id = ?'); args.push(opts.sourceTaskId); }
    if (opts.reviewedTreeSha) { where.push('reviewed_tree_sha = ?'); args.push(opts.reviewedTreeSha); }
    args.push(opts.limit ?? -1);
    return (this.db.prepare(`SELECT * FROM review_passes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id ASC LIMIT ?`)
      .all(...args) as Row[]).map(hydrateReviewPass);
  }

  findCompletedReviewPass(opts: {
    reviewScope: ReviewScope;
    reviewPolicy?: string;
    baseSha: string;
    taskSet: string;
    passKind: ReviewPassKind;
    reviewedTreeSha: string;
    goalsSha256: string;
    designManifestSha256: string;
    allowSkipped?: boolean;
  }): ReviewPassRow | undefined {
    // Inspect the latest matching attempt first. An earlier clean result cannot mask a later rejection.
    const row = this.db.prepare(`SELECT * FROM review_passes
      WHERE task_set = ? AND pass_kind = ? AND reviewed_tree_sha = ? AND goals_sha256 = ? AND design_manifest_sha256 = ?
        AND review_scope = ? AND base_sha = ? AND review_policy IS ?
      ORDER BY id DESC LIMIT 1`).get(
      opts.taskSet, opts.passKind, opts.reviewedTreeSha, opts.goalsSha256, opts.designManifestSha256,
      opts.reviewScope, opts.baseSha, opts.reviewPolicy ?? null,
    ) as Row | undefined;
    if (!row) return undefined;
    const pass = hydrateReviewPass(row);
    if (opts.allowSkipped && pass.status === 'skipped' && pass.verdict === 'skipped_not_applicable') return pass;
    return pass.status === 'completed' && pass.blocking_open_count === 0 &&
      (pass.verdict === 'clean' || pass.verdict === 'minor_only') ? pass : undefined;
  }

  upsertReviewFinding(input: {
    runId: string;
    reviewPassId: number;
    taskSet?: string;
    cycleNum: number;
    passKind: ReviewPassKind;
    sessionId?: string | null;
    reviewedTreeSha: string;
    sourceTaskId?: string | null;
    findingKey: string;
    classification?:FindingClass;
    severity: 'critical' | 'high' | 'medium' | 'low';
    category: string;
    title: string;
    detail: string;
    files?: string[];
    recommendation: string;
    status?: 'open' | 'resolved' | 'withdrawn' | 'wont_fix' | 'superseded';
  }): { finding: ReviewFindingRow; created: boolean } {
    const now = nowIso();
    const taskSet = input.taskSet ?? 'default';
    const existing = this.db
      .prepare('SELECT * FROM review_findings WHERE task_set = ? AND pass_kind = ? AND finding_key = ?')
      .get(taskSet, input.passKind, input.findingKey) as Row | undefined;
    if (input.status && input.status !== 'open')
      throw new Error('Close findings through validated transitions only');
    const classification=input.classification??'material_defect';
    if(existing?.status==='open' && classification!==existing.classification &&
       (classification==='subjective_judgment'||existing.classification==='mandatory_defect'))
      throw Error('Cannot silently reclassify a defect');
    const ranks = ['low', 'medium', 'high', 'critical'];
    // Reprioritizing a pending owner choice cannot remove a repair obligation.
    const samePreference = existing?.classification === 'subjective_judgment' && classification === 'subjective_judgment';
    if (existing?.status === 'open' && !samePreference && ranks.indexOf(input.severity) < ranks.indexOf(String(existing.severity)))
      throw new Error('Close or independently withdraw a finding before lowering its severity');
    if (existing) {
      this.db
        .prepare(
          `UPDATE review_findings SET
        run_id = ?, review_pass_id = ?, cycle_num = ?, session_id = ?, reviewed_tree_sha = ?, source_task_id = ?,
        classification = ?, severity = ?, category = ?, title = ?, detail = ?, files_json = ?, recommendation = ?,
        status = ?, resolved_by_task_id = NULL, updated_at = ?
        WHERE id = ?`,
        )
        .run(
          input.runId,
          input.reviewPassId,
          input.cycleNum,
          input.sessionId ?? null,
          input.reviewedTreeSha,
          input.sourceTaskId ?? null,
          classification,
          input.severity,
          input.category,
          input.title,
          input.detail,
          JSON.stringify(input.files ?? []),
          input.recommendation,
          input.status ?? 'open',
          now,
          Number(existing.id),
        );
      const row = this.db.prepare('SELECT * FROM review_findings WHERE id = ?').get(Number(existing.id)) as Row;
      return { finding: hydrateReviewFinding(row), created: false };
    }
    const res = this.db
      .prepare(
        `INSERT INTO review_findings
      (run_id, review_pass_id, task_set, cycle_num, pass_kind, session_id, reviewed_tree_sha, source_task_id,
       finding_key, classification, severity, category, title, detail, files_json, recommendation, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.reviewPassId,
        taskSet,
        input.cycleNum,
        input.passKind,
        input.sessionId ?? null,
        input.reviewedTreeSha,
        input.sourceTaskId ?? null,
        input.findingKey,
        classification,
        input.severity,
        input.category,
        input.title,
        input.detail,
        JSON.stringify(input.files ?? []),
        input.recommendation,
        input.status ?? 'open',
        now,
        now,
      );
    const row = this.db
      .prepare('SELECT * FROM review_findings WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Row;
    return { finding: hydrateReviewFinding(row), created: true };
  }

  // A replacement package can change outside Git. Only a bound art review
  // can close a controller-reported capture defect, even on a new tree.
  isCaptureDefect(key:string,taskSet:string):boolean {
    // A later reviewer can reiterate a finding, moving its review_pass_id.
    const match=/^capture-package-(\d+)$/.exec(key);
    if(!match)return false;
    const origin=this.getReviewPass(Number(match[1]));
    return origin?.task_set===taskSet && origin.review_policy==='review-v1:invalid-task-captures';
  }

  canResolveFinding(finding:Pick<ReviewFindingRow,'finding_key'|'reviewed_tree_sha'>,pass:ReviewPassRow):boolean {
    return this.isCaptureDefect(finding.finding_key,pass.task_set)
      ? pass.pass_kind==='art_pass' && /^review-v1:task-captures:[a-f0-9]{64}$/.test(pass.review_policy??'')
      : pass.reviewed_tree_sha!==finding.reviewed_tree_sha;
  }

  resolveReviewFinding(
    taskSet: string,
    passKind: ReviewPassKind,
    findingKey: string,
    resolvedByTaskId?: string | null,
    status: 'resolved' | 'withdrawn' | 'wont_fix' | 'superseded' = 'resolved',
    proof?: { decision?: string; threshold?: string; passId?: number },
  ): boolean {
    const finding = this.db
      .prepare(
        "SELECT * FROM review_findings WHERE task_set=? AND pass_kind=? AND finding_key=? AND status='open'",
      )
      .get(taskSet, passKind, findingKey);
    if (!finding) return false;
    if (status === 'resolved') {
      const pass = proof?.passId ? this.getReviewPass(proof.passId) : undefined;
      if (
        !pass ||
        pass.status !== 'running' ||
        pass.task_set !== taskSet ||
        pass.pass_kind !== passKind ||
        !this.canResolveFinding(hydrateReviewFinding(finding),pass)
      )
        return false;
    }
    if (status === 'withdrawn' && this.isCaptureDefect(findingKey,taskSet))return false;
    if (status === 'superseded') return false; // no authenticated replacement operation here
    if (status === 'wont_fix') {
      const rank = ['low', 'medium', 'high', 'critical'];
      if (
        finding.classification==='mandatory_defect' || !proof?.threshold ||
        rank.indexOf(String(finding.severity)) < 0 ||
        rank.indexOf(String(finding.severity)) >= rank.indexOf(proof.threshold)
      )
        return false;
    }
    if (
      status === 'withdrawn' &&
      !this.db
        .prepare(
          `SELECT 1 FROM advisor_disputes d JOIN advisor_finding_events f ON d.id=f.dispute
        WHERE d.id=? AND d.task_set=? AND d.gate=? AND d.subject=? AND d.phase='ready' AND f.finding_key=? AND f.disposition='withdrawn'`,
        )
        .get(proof?.decision ?? null, taskSet, passKind, String(proof?.passId), findingKey)
    )
      return false;
    const res = this.db
      .prepare(
        `UPDATE review_findings SET status = ?, resolved_by_task_id = ?, updated_at = ?
      WHERE task_set = ? AND pass_kind = ? AND finding_key = ? AND status = 'open'`,
      )
      .run(status, status === 'resolved' ? resolvedByTaskId ?? null : null, nowIso(), taskSet, passKind, findingKey);
    return Number(res.changes ?? 0) > 0;
  }

  openFindingsAtSeverities(taskSet: string, kind: ReviewPassKind, severities: string[]): ReviewFindingRow[] {
    if (!severities.length) return [];
    const placeholders = severities.map(() => '?').join(',');
    return (this.db.prepare(`SELECT * FROM review_findings
      WHERE task_set = ? AND pass_kind = ? AND status = 'open' AND severity IN (${placeholders})
      ORDER BY id`).all(taskSet, kind, ...severities) as Row[]).map(hydrateReviewFinding);
  }

  listReviewFindings(opts: { taskSet?: string; passKind?: ReviewPassKind; excludePreferences?:boolean; status?: ReviewFindingRow['status']; limit?: number } = {}): ReviewFindingRow[] {
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (opts.taskSet) { where.push('task_set = ?'); args.push(opts.taskSet); }
    if (opts.passKind) { where.push('pass_kind = ?'); args.push(opts.passKind); }
    if (opts.status) { where.push('status = ?'); args.push(opts.status); }
    args.push(opts.limit ?? -1);
    if(opts.excludePreferences)where.push("classification != 'subjective_judgment'");
    return (this.db.prepare(`SELECT * FROM review_findings ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id ASC LIMIT ?`)
      .all(...args) as Row[]).map(hydrateReviewFinding);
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
  addSteering(input: { duration?: SteeringRow['duration']; taskSet?: string; task_set?: string; taskId: string; task_id?: string; author?: string | null; note: string; createdAt?: string; created_at?: string }): SteeringRow {
    const res = this.db.prepare(`INSERT INTO steering (task_set, task_id, author, note, created_at,duration)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      input.taskSet ?? input.task_set ?? 'default',
      input.taskId ?? input.task_id ?? '',
      input.author ?? null,
      input.note,
      input.createdAt ?? input.created_at ?? nowIso(),input.duration ?? 'once',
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

  resolveSteering(taskSet:string,id:number){
    return this.db.prepare('UPDATE steering SET consumed_at=? WHERE id=? AND task_set=? AND consumed_at IS NULL').run(nowIso(),id,taskSet).changes;
  }

  consumeSteering(ids: number[], at = nowIso()): void {
    const stmt = this.db.prepare("UPDATE steering SET consumed_at = ? WHERE id = ? AND duration='once' AND consumed_at IS NULL");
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

  /** Wrap-up and force are irreversible. Only a boundary pause can be cancelled.
   * Ignore unrelated controls, including any number of later watch requests. */
  quitControl(runId: string): ControlRow | undefined {
    const row = this.db.prepare(`SELECT * FROM control_queue
      WHERE target_run_id = ? AND status IN ('pending', 'done')
        AND action IN ('pause', 'stop', 'resume', 'wrap_up', 'force_stop')
      ORDER BY CASE action WHEN 'force_stop' THEN 2 WHEN 'wrap_up' THEN 1 ELSE 0 END DESC, id DESC LIMIT 1`)
      .get(runId) as Row | undefined;
    return row ? hydrateControl(row) : undefined;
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
