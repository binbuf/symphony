import type { ModelRoleName } from '../config.js';
import { isRecord, str } from '../util.js';
import type { PivotProposal, PivotSubtask } from './pivot.js';

export interface BoundaryNote {
  category: string;
  title: string;
  content: string;
  scopePaths?: string[];
  tags?: string[];
  importance?: number;
}

export interface BoundaryResponse {
  recommendedRole?: ModelRoleName;
  brief?: string;
  slice?: string;
  subtasks: PivotSubtask[];
  notes: BoundaryNote[];
  handoff?: string;
  pivot?: PivotProposal;
  sliceComplete: boolean;
  summary?: string;
  raw: string;
}

const ROLES = new Set(['workhorse', 'art', 'escalation', 'author', 'advisor', 'utility']);

/** Extract the first JSON object from a model response (plain, fenced, or embedded). */
export function extractStructuredJson(text: string): unknown {
  if (!text) return undefined;
  const fenced = [...text.matchAll(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/gi)].map((m) => m[1]);
  for (const block of fenced) {
    try { return JSON.parse(block.trim()); } catch { /* try next */ }
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try { return JSON.parse(trimmed); } catch { /* fall through */ }
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(text.slice(start, end + 1)); } catch { /* ignore */ }
  }
  return undefined;
}

function normalizeNotes(raw: unknown): BoundaryNote[] {
  if (!Array.isArray(raw)) return [];
  const out: BoundaryNote[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ category: 'learning', title: item.trim().slice(0, 80), content: item.trim() });
      continue;
    }
    if (!isRecord(item)) continue;
    const content = str(item.content) ?? str(item.note) ?? str(item.text);
    const title = str(item.title) ?? (content ? content.slice(0, 80) : undefined);
    if (!content || !title) continue;
    out.push({
      category: str(item.category) ?? 'learning',
      title,
      content,
      ...(Array.isArray(item.scope_paths) || Array.isArray(item.scopePaths)
        ? { scopePaths: ((item.scope_paths ?? item.scopePaths) as unknown[]).filter((x): x is string => typeof x === 'string') }
        : {}),
      ...(Array.isArray(item.tags) ? { tags: (item.tags as unknown[]).filter((x): x is string => typeof x === 'string') } : {}),
      ...(typeof item.importance === 'number' ? { importance: item.importance } : {}),
    });
  }
  return out;
}

function normalizeSubtasks(raw: unknown, parentId?: string): PivotSubtask[] {
  if (!Array.isArray(raw)) return [];
  const out: PivotSubtask[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ title: item.trim(), ...(parentId ? { parent_id: parentId } : {}) });
      continue;
    }
    if (!isRecord(item)) continue;
    const title = str(item.title) ?? str(item.name) ?? str(item.task);
    if (!title) continue;
    const id = str(item.id);
    const parentIdRaw = str(item.parent_id) ?? str(item.parentId) ?? parentId;
    const depsRaw = item.depends_on ?? item.dependsOn ?? item.depends;
    const depends_on = Array.isArray(depsRaw) ? depsRaw.filter((x): x is string => typeof x === 'string') : undefined;
    const role = str(item.role) ?? str(item.assigned_role) ?? str(item.assignedRole);
    out.push({
      ...(id ? { id } : {}),
      title,
      ...(parentIdRaw ? { parent_id: parentIdRaw } : {}),
      ...(depends_on?.length ? { depends_on } : {}),
      ...(role ? { role } : {}),
    });
  }
  return out;
}

function normalizePivot(raw: unknown): PivotProposal | undefined {
  if (isRecord(raw)) {
    if (Object.keys(raw).length === 0) return undefined;
    return raw as unknown as PivotProposal;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (isRecord(parsed)) return parsed as unknown as PivotProposal;
    } catch { return undefined; }
  }
  return undefined;
}

function labeled(text: string, labels: string[]): string | undefined {
  for (const label of labels) {
    const re = new RegExp(`^\\s*${label}\\s*:\\s*(.*)$`, 'im');
    const m = re.exec(text);
    if (m) return m[1].trim();
  }
  return undefined;
}

/** Parse the Start/Finish Boundary Manager response (structured JSON or labeled text). */
export function parseBoundaryResponse(text: string, opts: { parentTaskId?: string } = {}): BoundaryResponse {
  const raw = text ?? '';
  const parsed = extractStructuredJson(raw);
  if (isRecord(parsed)) {
    const roleRaw = str(parsed.recommendedRole) ?? str(parsed.recommended_role) ?? str(parsed.role) ?? str(parsed.assigned_role);
    const recommendedRole = roleRaw && ROLES.has(roleRaw) ? roleRaw as ModelRoleName : undefined;
    const brief = str(parsed.brief) ?? str(parsed.focusedBrief) ?? str(parsed.focused_brief) ?? str(parsed.slice) ?? str(parsed.instructions);
    const handoffRaw = parsed.handoff;
    const handoff = typeof handoffRaw === 'string'
      ? handoffRaw
      : isRecord(handoffRaw)
        ? (str(handoffRaw.content) ?? str(handoffRaw.summary) ?? str(handoffRaw.text))
        : undefined;
    const sliceComplete = parsed.sliceComplete === true || parsed.slice_complete === true || parsed.done === true || parsed.complete === true || parsed.status === 'done' || parsed.status === 'complete';
    const notes = normalizeNotes(parsed.notes ?? parsed.knowledge_notes ?? parsed.knowledgeNotes);
    if (handoff) notes.push({ category: 'handoff', title: `Handoff for ${opts.parentTaskId ?? 'task'}`, content: handoff, importance: 3 });
    return {
      recommendedRole,
      ...(brief ? { brief } : {}),
      ...(str(parsed.slice) ? { slice: str(parsed.slice) } : {}),
      subtasks: normalizeSubtasks(parsed.subtasks ?? parsed.subTasks, opts.parentTaskId),
      notes,
      ...(handoff ? { handoff } : {}),
      ...(normalizePivot(parsed.pivot ?? parsed.proposal) ? { pivot: normalizePivot(parsed.pivot ?? parsed.proposal) } : {}),
      sliceComplete,
      ...(str(parsed.summary) ? { summary: str(parsed.summary) } : {}),
      raw,
    };
  }

  const roleRaw = labeled(raw, ['RECOMMENDED_ROLE', 'RECOMMENDED ROLE', 'ROLE']);
  const recommendedRole = roleRaw && ROLES.has(roleRaw) ? roleRaw as ModelRoleName : undefined;
  const brief = labeled(raw, ['BRIEF', 'FOCUSED_BRIEF', 'SLICE', 'INSTRUCTIONS']);
  const sliceCompleteRaw = labeled(raw, ['SLICE_COMPLETE', 'SLICE COMPLETE', 'DONE', 'COMPLETE']);
  const sliceComplete = sliceCompleteRaw ? /^(true|yes|1|done|complete)$/i.test(sliceCompleteRaw) : false;
  const handoff = labeled(raw, ['HANDOFF', 'HAND-OFF']);
  const summary = labeled(raw, ['SUMMARY']);
  const notes: BoundaryNote[] = [];
  const notesLabel = labeled(raw, ['NOTES', 'KNOWLEDGE_NOTES']);
  if (notesLabel) {
    const maybeJson = extractStructuredJson(notesLabel);
    notes.push(...normalizeNotes(Array.isArray(maybeJson) ? maybeJson : [notesLabel]));
  }
  const pivotRaw = labeled(raw, ['PIVOT', 'PIVOT_PROPOSAL']);
  const pivot = normalizePivot(pivotRaw);
  if (handoff) notes.push({ category: 'handoff', title: `Handoff for ${opts.parentTaskId ?? 'task'}`, content: handoff, importance: 3 });
  return {
    recommendedRole,
    ...(brief ? { brief } : {}),
    ...(sliceCompleteRaw ? { slice: brief } : {}),
    subtasks: normalizeSubtasks(extractStructuredJson(labeled(raw, ['SUBTASKS']) ?? '') ?? [], opts.parentTaskId),
    notes,
    ...(handoff ? { handoff } : {}),
    ...(pivot ? { pivot } : {}),
    sliceComplete,
    ...(summary ? { summary } : {}),
    raw,
  };
}

export function buildStartBoundaryPrompt(opts: {
  taskId: string;
  taskTitle: string;
  taskSpec: string;
  contextPack: string;
  goal: string;
  remainingSlices: number;
  allowedRoles: string[];
  pendingSubtasks?: string[];
  /** Approved plan from Advisor pre-review (must be respected by the slice brief). */
  approvedPlan?: string;
  /** Approved/assigned plans for pending subtasks (e.g. remediation feedback). */
  subtaskPlans?: Array<{ id: string; plan: string }>;
  readOnlyEvidenceMode: boolean;
}): string {
  return [
    `You are the Ralph Start Boundary Manager (strictly read-only) for task ${opts.taskId} — ${opts.taskTitle}.`,
    `Holistic goal:\n${opts.goal}`,
    `Task specification:\n${opts.taskSpec}`,
    opts.approvedPlan ? `Approved implementation plan from Advisor pre-review (follow it explicitly):\n${opts.approvedPlan}` : '',
    opts.subtaskPlans?.length
      ? `Approved/assigned plans for pending subtasks:\n${opts.subtaskPlans.map((s) => `### ${s.id}\n${s.plan}`).join('\n\n')}`
      : '',
    `Structured context pack:\n${opts.contextPack}`,
    `Remaining fresh sessions allowed: ${opts.remainingSlices}. Pending subtasks: ${opts.pendingSubtasks?.join(', ') || '(none)'}.`,
    `Available execution roles: ${opts.allowedRoles.join(', ')}.`,
    opts.readOnlyEvidenceMode
      ? 'All repository/shell tools are disabled for this session; rely only on the evidence above.'
      : 'Do not modify files. Inspect the repository read-only if useful.',
    'Return a bounded slice for ONE fresh execution session. If the task is too large, split it into tracked subtasks (T05.1, T05.2, …).',
    'Respond with a JSON object (preferred) with keys: recommendedRole, brief, subtasks [{id,title,depends_on}], sliceComplete.',
  ].filter(Boolean).join('\n\n');
}

export function buildFinishBoundaryPrompt(opts: {
  taskId: string;
  taskTitle: string;
  taskSpec: string;
  goal: string;
  contextPack: string;
  diff: string;
  summary: string;
  verifyResult: string;
  gateEvidence: string;
  pendingTasks: string[];
  approvedPlan?: string;
  readOnlyEvidenceMode: boolean;
}): string {
  return [
    `You are the Ralph Finish Boundary Manager (strictly read-only) for task ${opts.taskId} — ${opts.taskTitle}.`,
    `Holistic goal:\n${opts.goal}`,
    `Task specification:\n${opts.taskSpec}`,
    opts.approvedPlan ? `Approved implementation plan from Advisor pre-review:\n${opts.approvedPlan}` : '',
    `Structured context pack:\n${opts.contextPack}`,
    `Session summary:\n${opts.summary}`,
    `Diff:\n${opts.diff}`,
    `Deterministic verify:\n${opts.verifyResult}`,
    `Acceptance gate evidence:\n${opts.gateEvidence}`,
    `Pending tasks/subtasks available for pivots (only pending tasks are mutable): ${opts.pendingTasks.join(', ') || '(none)'}`,
    opts.readOnlyEvidenceMode
      ? 'All repository/shell tools are disabled for this session; rely only on the evidence above.'
      : 'Do not modify files.',
    'Extract durable knowledge notes and a handoff. Optionally propose a DAG-safe pivot for pending tasks only.',
    'Respond with a JSON object (preferred): { notes: [{category,title,content,scope_paths,tags,importance}], handoff, sliceComplete, pivot?: {reorder?, subtasks?, dependencies?, affected_tasks?, summary, rationale} }.',
  ].filter(Boolean).join('\n\n');
}

export function buildExecutionPrompt(opts: {
  taskId: string;
  taskTitle: string;
  taskSpec: string;
  contextPack: string;
  brief: string;
  role: string;
  goal: string;
  steering: string;
  subtask?: string;
  /** Approved plan from Advisor pre-review for this task/subtask. */
  approvedPlan?: string;
  /** Approved plan specific to the selected subtask (may carry remediation feedback). */
  subtaskPlan?: string;
}): string {
  return [
    `You are executing task ${opts.taskId} — ${opts.taskTitle}${opts.subtask ? ` (subtask ${opts.subtask})` : ''} in a fresh context window as role "${opts.role}".`,
    `Holistic goal:\n${opts.goal}`,
    `Task specification:\n${opts.taskSpec}`,
    opts.approvedPlan ? `Approved implementation plan (from Advisor pre-review; follow it explicitly):\n${opts.approvedPlan}` : '',
    opts.subtaskPlan ? `Approved subtask plan / remediation feedback (follow it explicitly):\n${opts.subtaskPlan}` : '',
    `Structured context pack:\n${opts.contextPack}`,
    opts.brief ? `Focused slice brief from the Ralph Start Boundary Manager:\n${opts.brief}` : '',
    opts.steering ? `Pending operator steering:\n${opts.steering}` : '',
    'Implement only this bounded slice. Run relevant tests in the foreground. Do not create git commits, push, switch branches, or rewrite unrelated history; the harness owns commits and checkpoints.',
    'Before finishing, record what changed, check results, and remaining work in your final message.',
    'End with exactly one plain-text block (no code fence):',
    'SYMPHONY_RESULT',
    'status: <done|continue|blocked|failed>',
    'summary: <one line>',
    'END_SYMPHONY_RESULT',
  ].filter(Boolean).join('\n\n');
}

export function buildRepairPrompt(opts: {
  taskId: string;
  taskTitle: string;
  taskSpec: string;
  verifyCommand: string;
  verifyOutput: string;
  changedFiles: string[];
}): string {
  return [
    `You are in a focused verify-repair session for task ${opts.taskId} — ${opts.taskTitle}.`,
    `Task specification:\n${opts.taskSpec}`,
    `Verify command failed: ${opts.verifyCommand}`,
    `Output:\n${opts.verifyOutput.slice(-6000)}`,
    `Changed files:\n${opts.changedFiles.map((f) => `- ${f}`).join('\n') || '- (none)'}`,
    'Fix only what is needed to make the verify command pass. Run it in the foreground.',
    'End with exactly one plain-text block: SYMPHONY_RESULT / status: done|continue|blocked|failed / summary: ... / END_SYMPHONY_RESULT',
  ].join('\n\n');
}

export function buildTimeoutCheckPrompt(evidence: string): string {
  return [
    'You are the read-only timeoutCheck health monitor. Inspect the execution session evidence and decide:',
    '- healthy: the session is making progress; keep running.',
    '- kill_and_rerun: the session is stuck or thrashing; checkpoint and kill it, then rerun fresh.',
    '- block: a human is needed; stop the session and park the task.',
    'Evidence:\n' + evidence,
    'Do not modify files. End with exactly one line: VERDICT: healthy | kill_and_rerun | block',
    'Then optionally: DIAGNOSIS: <one line>.',
  ].join('\n\n');
}
