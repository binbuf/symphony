import type { ModelRoleName } from '../config.js';
import { z } from 'zod';
import { controlJson, version } from '../control-response.js';
import { isChildId, type PivotProposal, type PivotSubtask } from './pivot.js';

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
  reassessment?: z.infer<typeof reassessment>;
  sliceComplete: boolean;
  summary?: string;
  raw: string;
}

const id = z.string().trim().min(1);
const ids = z.array(id);
const executionRole = z.enum(['workhorse', 'art', 'escalation']);
const child = z.strictObject({
  title: id, id: z.string().regex(/^[TD]\d+(?:[a-z]\d*)?(?:\.[1-9]\d*)+$/).optional(), parent_id: id.optional(), parentId: id.optional(),
  depends_on: ids.optional(), dependsOn: ids.optional(), role: executionRole.optional(),
}).refine(x => !(x.parentId && x.parent_id) && !(x.dependsOn && x.depends_on), 'Specify each child field once');
const change = z.strictObject({
  task_id: id.optional(), taskId: id.optional(), depends_on: ids.optional(), dependsOn: ids.optional(),
}).refine(x => !!x.taskId !== !!x.task_id && !!x.dependsOn !== !!x.depends_on);
export const pivot = z.strictObject({
  subtasks: z.array(child).optional(), reorder: ids.optional(), affected_tasks: ids.optional(), affectedTasks: ids.optional(),
  dependencies: z.union([z.array(change), z.record(id, ids)]).optional(), summary: id.optional(), rationale: id.optional(),
}).refine(x => !(x.affectedTasks && x.affected_tasks), 'Specify affected tasks once')
  .refine(x => !!(x.subtasks?.length || x.reorder?.length || Object.keys(x.dependencies ?? {}).length));
const note = z.strictObject({
  category: id.default('learning'), title: id, content: id, scope_paths: ids.optional(), scopePaths: ids.optional(),
  tags: ids.optional(), importance: z.number().int().optional(),
});
export const reassessment = z.strictObject({
  scope:z.enum(['approach','task']), method:id.max(500), reason:id.max(1200),
  evidencePaths:ids.min(1).max(16), inputPaths:ids.max(16).optional(),
  resumeCondition:id.max(800), alternateTest:id.max(800).optional(),
});
const boundary = z.strictObject({
  version, sliceComplete: z.boolean(), recommendedRole: executionRole.optional(),
  brief: id.optional(), slice: id.optional(), summary: id.optional(), handoff: id.optional(),
  notes: z.array(note).default([]), subtasks: z.array(child).default([]), pivot: pivot.optional(), reassessment:reassessment.optional(),
});

export function parseBoundaryResponse(text: string, opts: { parentTaskId?: string; phase?: 'start' | 'end' } = {}): BoundaryResponse {
  const parsed = boundary.parse(controlJson(text));
  if (parsed.reassessment && (opts.phase==='start' || parsed.pivot || parsed.sliceComplete))
    throw Error('Only an incomplete end boundary without a pivot may request reassessment');
  if (opts.phase === 'start' && (parsed.pivot || (!parsed.sliceComplete && !parsed.brief && !parsed.slice && !parsed.subtasks.length)))
    throw new Error('Start requires a brief or subtasks and cannot pivot');
  if (opts.phase === 'end' && (parsed.subtasks.length || parsed.recommendedRole))
    throw new Error('End must propose children through pivot.subtasks');
  for (const child of [...parsed.subtasks, ...parsed.pivot?.subtasks ?? []]) {
    const parent = child.parent_id ?? child.parentId ?? opts.parentTaskId;
    if (opts.phase === 'start' && opts.parentTaskId && parent !== opts.parentTaskId)
      throw new Error('Start may only append children to ' + opts.parentTaskId);
    if (child.id && parent && !isChildId(child.id, parent)) throw new Error('Invalid child id for ' + parent);
  }
  const notes: BoundaryNote[] = parsed.notes.map(n => ({ ...n, scopePaths: n.scopePaths ?? n.scope_paths }));
  if (parsed.handoff) notes.push({ category: 'handoff', title: 'Handoff for ' + (opts.parentTaskId ?? 'task'), content: parsed.handoff, importance: 3 });
  return { ...parsed, notes, raw: text };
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
  nextSubtask?: { id: string; title: string };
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
    'The session limit is a ceiling. Use the fewest cohesive slices that fit the approved plan. Combine routine setup and bookkeeping with substantive work where possible. Put the candidate and its direct check in the earliest safe slice, preserving dependencies, required safeguards and verification. Schedule any required independent critique as soon as stable evidence is available, before optional qualification.',
    opts.nextSubtask ? `The scheduler selected ${opts.nextSubtask.id} — ${opts.nextSubtask.title}. Write the brief for that subtask only. If the work appears complete, ask the worker to verify it and report done before moving on.` : '',
    `Available execution roles: ${opts.allowedRoles.join(', ')}.`,
    opts.readOnlyEvidenceMode
      ? 'All repository/shell tools are disabled for this session; rely only on the evidence above.'
      : 'Do not modify files. Inspect the repository read-only if useful.',
    'Preserve assigned escalation and operator overrides. Return a bounded slice for ONE fresh execution session. If the task is too large, split it into tracked subtasks. Omit child IDs for automatic numbering or use the current task ID followed by a dot and positive integer.',
    'Respond with only one strict JSON object with keys: recommendedRole, brief, subtasks [{id,title,depends_on}], sliceComplete.',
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
  allowReassessment?:boolean;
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
    opts.approvedPlan ? 'Compare this slice with the approved mechanism and constraints. Record material departures and any missing checks in the handoff. Distinguish unfinished work assigned to later slices from an actual deviation.' : '',
    'Extract durable knowledge notes and a handoff. You may append children to the current task. Otherwise propose changes only to pending tasks and keep dependencies acyclic.',
    opts.allowReassessment ? 'Worker explicitly blocked, slice checks passed. Only for a disproven method or demonstrably unavailable input, you may include reassessment:{scope:"approach"|"task",method,reason,evidencePaths:[relative files],inputPaths:[unchanged tracked material inputs only],resumeCondition,alternateTest?} with sliceComplete:false and no pivot. Give a falsifiable resume condition. No credentials, private media, generated logs as inputs, skipped checks, fixable bugs, approval or scope changes.' : '',
    'Respond with only one strict JSON object: { notes: [{category,title,content,scope_paths,tags,importance}], handoff, sliceComplete, pivot?: {reorder?, subtasks?, dependencies?, affected_tasks?, summary, rationale} }.',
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
    'Identify the cause and fix the product. Preserve assertions, fixtures and baselines. Check for regressions in earlier passing checks. The controller will re-run verification.',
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
    'Do not modify files. Return only JSON {"verdict":"healthy|kill_and_rerun|block|inconclusive","diagnosis":"..."}',
  ].join('\n\n');
}
