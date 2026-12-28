import { findCycle, splitDepth } from '../graph.js';
import type { ModeScope, SymphonyStore, TaskRow } from '../store/index.js';
import { nowIso } from '../util.js';

export interface PivotSubtask {
  id?: string;
  title: string;
  parent_id?: string;
  parentId?: string;
  depends_on?: string[];
  dependsOn?: string[];
  role?: string;
}

export interface PivotDependencyUpdate {
  task_id?: string;
  taskId?: string;
  depends_on?: string[];
  dependsOn?: string[];
}

export interface PivotProposal {
  reorder?: string[];
  subtasks?: PivotSubtask[];
  dependencies?: PivotDependencyUpdate[] | Record<string, string[]>;
  affected_tasks?: string[];
  affectedTasks?: string[];
  summary?: string;
  rationale?: string;
}

export interface PivotValidation {
  ok: boolean;
  reason?: string;
  issues: string[];
}

export interface PivotApplyResult extends PivotValidation {
  applied?: {
    subtasks: string[];
    reordered: string[];
    dependencies: Record<string, string[]>;
  };
}

function taskStatus(store: SymphonyStore, taskSet: string, id: string): string | undefined {
  return store.getTask(id, taskSet)?.status;
}

export function isChildId(id: string, parent: string): boolean {
  return id.startsWith(parent + '.') && /^[1-9]\d*$/.test(id.slice(parent.length + 1));
}

function nextSubtaskId(parentId: string, existing: Set<string>): string {
  const base = parentId.includes('.') ? parentId : parentId;
  for (let i = 1; i < 1000; i++) {
    const candidate = `${base}.${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${base}.${Date.now()}`;
}

/**
 * Validate a pivot proposal before writing. Pivots may only modify pending tasks/subtasks; completed,
 * running, verifying, blocked or failed tasks are immutable. The resulting dependency graph must be
 * acyclic and every edge must reference a known task.
 */
export interface PivotOptions {
  maxSubtaskDepth?: number;
  maxSubtasksPerTask?: number;
  parentTaskId?: string;
  allowNonPendingParent?: boolean;
  /** Restrict validation/mutation to this mode_scope (`roadmap` | `goals`). */
  modeScope?: ModeScope;
  /** When false (goals mode), pivots may only create/reorder/update subtasks under `parentTaskId`. */
  allowCrossTaskPivot?: boolean;
  recordDecision?: boolean;
}

export function validatePivotProposal(
  store: SymphonyStore,
  taskSet: string,
  proposal: PivotProposal,
  opts: PivotOptions = {},
): PivotValidation {
  const issues: string[] = [];
  const modeScope = opts.modeScope;
  const tasks = store.listTasks(taskSet, modeScope ? { modeScope } : {});
  const allTasks = store.listTasks(taskSet);
  const existing = new Map(tasks.map((t) => [t.id, t]));
  const otherScopeIds = new Set(allTasks.filter((t) => modeScope && t.mode_scope !== modeScope).map((t) => t.id));
  const newIds = new Set<string>();
  const pendingOrNew = (id: string): boolean => {
    if (newIds.has(id)) return true;
    const t = existing.get(id);
    return t !== undefined && t.status === 'pending';
  };
  const isChildOfParent = (id: string): boolean => {
    if (!opts.parentTaskId) return true;
    const t = existing.get(id);
    return Boolean(t && t.parent_id === opts.parentTaskId);
  };

  const affected = proposal.affected_tasks ?? proposal.affectedTasks ?? [];
  for (const id of affected) {
    if (otherScopeIds.has(id)) { issues.push(`task ${id} belongs to another mode_scope and cannot be modified by this pivot`); continue; }
    if (!existing.has(id) && !newIds.has(id)) { issues.push(`affected task ${id} does not exist`); continue; }
    if (opts.allowCrossTaskPivot === false && !isChildOfParent(id)) {
      issues.push(`cross-task pivot disallowed in goals mode: task ${id} is not a subtask of ${opts.parentTaskId ?? 'active task'}`);
      continue;
    }
    if (existing.has(id) && existing.get(id)!.status !== 'pending') {
      issues.push(`task ${id} is ${existing.get(id)!.status} (immutable); pivots may only modify pending tasks`);
    }
  }
  for (const id of proposal.reorder ?? []) {
    if (otherScopeIds.has(id)) { issues.push(`reorder references task ${id} from another mode_scope`); continue; }
    if (!existing.has(id) && !newIds.has(id)) { issues.push(`reorder references unknown task ${id}`); continue; }
    if (opts.allowCrossTaskPivot === false && !isChildOfParent(id)) {
      issues.push(`cross-task reorder disallowed in goals mode: ${id} is not a subtask of ${opts.parentTaskId ?? 'active task'}`);
      continue;
    }
    if (existing.has(id) && existing.get(id)!.status !== 'pending') {
      issues.push(`task ${id} is ${existing.get(id)!.status} (immutable); pivots may only reorder pending tasks`);
    }
  }

  const subtasks = proposal.subtasks ?? [];
  const existingCount = opts.parentTaskId ? tasks.filter(t => t.parent_id === opts.parentTaskId).length : 0;
  if (opts.maxSubtasksPerTask !== undefined && existingCount + subtasks.length > opts.maxSubtasksPerTask) {
    issues.push(`pivot creates ${subtasks.length} subtasks, above maxSubtasksPerTask (${opts.maxSubtasksPerTask})`);
  }
  const subtaskIds: string[] = [];
  for (const st of subtasks) {
    if (st.role && !['art', 'workhorse', 'escalation'].includes(st.role)) issues.push('invalid execution role: ' + st.role);
    const parentId = st.parent_id ?? st.parentId ?? opts.parentTaskId;
    if (opts.allowCrossTaskPivot === false && opts.parentTaskId && parentId !== opts.parentTaskId) {
      issues.push(`cross-task subtask creation disallowed in goals mode: subtask "${st.title}" must target ${opts.parentTaskId}`);
    }
    if (parentId) {
      if (otherScopeIds.has(parentId)) issues.push(`subtask "${st.title}" references parent ${parentId} in another mode_scope`);
      const parent = existing.get(parentId);
      if (!parent && !newIds.has(parentId)) issues.push(`subtask "${st.title}" has unknown parent ${parentId}`);
      else if (parent && parent.status !== 'pending' && !(opts.allowNonPendingParent
        && parentId === opts.parentTaskId && ['running', 'verifying', 'reviewing'].includes(parent.status))) {
        issues.push(`parent task ${parentId} is ${parent.status} (immutable); pivots may only modify pending tasks`);
      }
    }
    const id = st.id ?? (parentId ? nextSubtaskId(parentId, new Set([...existing.keys(), ...otherScopeIds, ...newIds])) : nextSubtaskId('S', new Set([...existing.keys(), ...otherScopeIds, ...newIds])));
    if (parentId && !isChildId(id, parentId)) issues.push(`subtask id ${id} must be ${parentId}.<positive integer>`);
    if (newIds.has(id) || existing.has(id) || otherScopeIds.has(id)) issues.push(`subtask id ${id} already exists`);
    newIds.add(id);
    subtaskIds.push(id);
    const depth = Math.max(splitDepth(id), id.split('.').length - 1, parentId?.split('.').length ?? 0);
    if (opts.maxSubtaskDepth !== undefined && opts.maxSubtaskDepth > 0 && depth > opts.maxSubtaskDepth) {
      issues.push(`subtask ${id} exceeds maxSubtaskDepth (${opts.maxSubtaskDepth})`);
    }
  }

  // Build proposed dependency graph strictly within modeScope.
  const deps = new Map<string, string[]>();
  for (const t of tasks) deps.set(t.id, store.getTaskDependencies(taskSet, t.id));
  for (const id of newIds) if (!deps.has(id)) deps.set(id, []);
  for (const st of subtasks) {
    const id = st.id ?? subtaskIds[subtasks.indexOf(st)];
    const d = st.depends_on ?? st.dependsOn ?? [];
    if (d.length) deps.set(id, [...new Set(d)]);
  }
  if (proposal.dependencies) {
    const entries: Array<[string, string[]]> = Array.isArray(proposal.dependencies)
      ? proposal.dependencies.map((upd) => [upd.task_id ?? upd.taskId ?? '', upd.depends_on ?? upd.dependsOn ?? []])
      : Object.entries(proposal.dependencies);
    for (const [id, list] of entries) {
      if (!id) { issues.push('dependency update missing task id'); continue; }
      if (otherScopeIds.has(id)) { issues.push(`task ${id} belongs to another mode_scope`); continue; }
      if (opts.allowCrossTaskPivot === false && !newIds.has(id) && !isChildOfParent(id)) {
        issues.push(`cross-task dependency edit disallowed in goals mode: ${id}`);
        continue;
      }
      if (!pendingOrNew(id)) { issues.push(`task ${id} is immutable; pivots may only modify pending tasks`); continue; }
      deps.set(id, [...new Set(list)]);
    }
  }
  const known = new Set([...existing.keys(), ...newIds]);
  for (const [id, list] of deps) {
    for (const dep of list) {
      if (otherScopeIds.has(dep)) issues.push(`task ${id} cannot depend on ${dep} in another mode_scope`);
      else if (!known.has(dep)) issues.push(`task ${id} depends on unknown task ${dep}`);
      if (dep === id) issues.push(`task ${id} depends on itself`);
    }
  }
  // A parent waits for its children even when there is no explicit dependency row.
  // Include those edges in cycle detection only, without persisting artificial dependencies.
  const addChild = (parent: string | undefined | null, id: string) => {
    if (parent && deps.has(parent)) deps.get(parent)!.push(id);
  };
  for (const t of tasks) addChild(t.parent_id, t.id);
  subtasks.forEach((st, i) => addChild(st.parent_id ?? st.parentId ?? opts.parentTaskId, subtaskIds[i]));
  const contracts = new Map([...deps.entries()].map(([id, list]) => [id, { dependsOn: list, blocks: [], acceptance: [] }]));
  const cycle = findCycle([...known], contracts);
  if (cycle) issues.push(`dependency cycle: ${cycle.join(' -> ')}`);

  return issues.length
    ? { ok: false, reason: issues[0], issues }
    : { ok: true, issues: [] };
}

/**
 * Validate and apply a pivot. Invalid pivots are rejected with no writes, so the caller can log the
 * rejection and continue execution safely.
 */
export function applyPivotProposal(
  store: SymphonyStore,
  taskSet: string,
  proposal: PivotProposal,
  opts: PivotOptions = {},
): PivotApplyResult {
  const validation = validatePivotProposal(store, taskSet, proposal, opts);
  if (!validation.ok) return validation;
  const modeScope = opts.modeScope ?? (opts.parentTaskId ? store.getTask(opts.parentTaskId, taskSet)?.mode_scope : undefined) ?? 'roadmap';
  const allTasks = store.listTasks(taskSet);
  const existingIds = new Set(allTasks.map((t) => t.id));
  const subtasks = proposal.subtasks ?? [];
  const createdIds: string[] = [];
  const newDeps = new Map<string, string[]>();
  const resolvedSubtasks: Array<{ id: string; title: string; parentId: string | null; role?: string; deps: string[] }> = [];
  const allIds = new Set(existingIds);

  for (const st of subtasks) {
    const parentId = st.parent_id ?? st.parentId ?? opts.parentTaskId ?? null;
    const id = st.id ?? nextSubtaskId(parentId ?? 'S', allIds);
    allIds.add(id);
    createdIds.push(id);
    const deps = st.depends_on ?? st.dependsOn ?? [];
    resolvedSubtasks.push({ id, title: st.title, parentId, ...(st.role ? { role: st.role } : {}), deps });
    if (deps.length) newDeps.set(id, deps);
  }
  if (proposal.dependencies) {
    if (Array.isArray(proposal.dependencies)) {
      for (const upd of proposal.dependencies) {
        const id = upd.task_id ?? upd.taskId;
        if (id) newDeps.set(id, upd.depends_on ?? upd.dependsOn ?? []);
      }
    } else {
      for (const [id, list] of Object.entries(proposal.dependencies)) newDeps.set(id, list);
    }
  }

  const reordered = proposal.reorder ?? [];
  let applied = false;
  store.transaction(() => {
    for (const st of resolvedSubtasks) {
      store.upsertTask({
        id: st.id,
        taskSet,
        modeScope,
        origin: modeScope === 'goals' ? 'remediation' : 'roadmap',
        parentId: st.parentId,
        title: st.title,
        sortOrder: 9000 + createdIds.indexOf(st.id),
        status: 'pending',
        assignedRole: st.parentId && store.getTask(st.parentId, taskSet)?.assigned_role === 'escalation'
          ? 'escalation' : st.role ?? null,
      });
    }
    for (const [id, deps] of newDeps) store.setTaskDependencies(taskSet, id, deps);
    if (reordered.length) {
      reordered.forEach((id, idx) => {
        const row = store.getTask(id, taskSet);
        if (row && row.mode_scope === modeScope) store.updateTask(id, taskSet, { sort_order: idx });
      });
    }
    if (opts.recordDecision !== false) {
      store.addDecision({
        taskSet,
        taskId: opts.parentTaskId ?? reordered[0] ?? null,
        kind: 'pivot',
        summary: proposal.summary ?? `Pivot applied${createdIds.length ? `: created ${createdIds.join(', ')}` : ''}${reordered.length ? `; reordered ${reordered.join(', ')}` : ''}`,
        rationale: proposal.rationale ?? 'Ralph finish-boundary pivot validated against the pending-task DAG.',
        affectedTasks: [...new Set([...(proposal.affected_tasks ?? proposal.affectedTasks ?? []), ...createdIds, ...reordered])],
      });
    }
    applied = true;
  });
  if (!applied) return { ok: false, reason: 'pivot transaction did not apply', issues: ['pivot transaction did not apply'] };
  return {
    ok: true,
    issues: [],
    applied: { subtasks: createdIds, reordered, dependencies: Object.fromEntries(newDeps.entries()) },
  };
}
