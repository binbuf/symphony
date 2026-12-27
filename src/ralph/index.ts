import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { acceptanceExcludes } from '../acceptance.js';
import { contractsFor } from '../graph.js';
import { parseRoadmap, statusFromMarkers } from '../roadmap.js';
import { discoverTasks, parseFrontMatter, type Task } from '../tasks.js';
import { UsageError } from '../util.js';
import {
  addEvent,
  checkLoopControlsAndBudgets,
  finalizeTaskOutcome,
  newRunControl,
  runTask,
  slackNotify,
  type LoopBudgetState,
  type RalphRunOptions,
  type RalphRunResult,
  type SharedRunCtx,
} from './executor.js';

export * from './context.js';
export * from './boundary.js';
export * from './pivot.js';
export * from './executor.js';

interface RoadmapCtx extends SharedRunCtx {
  tasks: Task[];
}

function extractHumanOverride(task: Task): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const key of ['role', 'provider', 'model', 'modelProvider', 'variant', 'verify', 'timeoutMin']) {
    const v = task.meta?.[key];
    if (v !== undefined && v !== '') out[key] = v;
  }
  return Object.keys(out).length ? out : null;
}

function loadAndSyncTasks(ctx: Pick<RoadmapCtx, 'paths' | 'config' | 'store' | 'taskSet'>): { tasks: Task[]; bodies: Map<string, string> } {
  const { paths, store, taskSet } = ctx;
  if (!existsSync(paths.roadmap)) {
    throw new UsageError(`${paths.roadmap} is missing (run: symphony init)`, 4);
  }
  let roadmap;
  try { roadmap = parseRoadmap(readFileSync(paths.roadmap, 'utf8')); }
  catch (e) { throw new UsageError(`${paths.roadmap}: ${(e as Error).message}`, 4); }
  const { tasks } = discoverTasks(paths, roadmap);
  const bodies = new Map<string, string>();
  for (const t of tasks) {
    if (t.taskFile && existsSync(t.taskFile)) {
      bodies.set(t.id, parseFrontMatter(readFileSync(t.taskFile, 'utf8')).body);
    }
  }
  const contracts = contractsFor(tasks, bodies);
  store.transaction(() => {
    const newTasks: string[] = [];
    for (const t of tasks) {
      const existing = store.getTask(t.id, taskSet);
      const placeholder = existing?.sort_order === 9999 && existing.title === t.id && !existing.task_file;
      const bullet = roadmap.bullets.find((b) => b.id === t.id);
      const markerStatus = bullet ? statusFromMarkers(bullet) : 'pending';
      const seeded = existing && !placeholder;
      store.upsertTask({
        id: t.id,
        taskSet,
        modeScope: 'roadmap',
        origin: 'roadmap',
        title: t.title,
        phase: t.phase,
        sortOrder: seeded ? existing.sort_order : t.order,
        status: seeded ? existing.status : (markerStatus === 'accepted' || markerStatus === 'done' ? markerStatus : 'pending'),
        taskFile: t.taskFileRel ?? null,
        humanOverride: extractHumanOverride(t),
      });
      if (!seeded) newTasks.push(t.id);
    }
    for (const id of newTasks) store.setTaskDependencies(taskSet, id, contracts.get(id)?.dependsOn ?? []);
  });
  return { tasks, bodies };
}

function roadmapGoal(ctx: RoadmapCtx): string {
  const firstLines = ctx.tasks.slice(0, 6).map((t) => `${t.id} ${t.title}`).join('; ');
  return `Complete the roadmap for ${basename(ctx.paths.root)}: ${firstLines}. Preserve existing behaviour and deterministic acceptance gates.`;
}

/** Recompute execution order strictly within `mode_scope = 'roadmap'`. */
function currentTopoOrder(ctx: RoadmapCtx): Task[] {
  const taskById = new Map(ctx.tasks.map((t) => [t.id, t]));
  const sortOrder = (id: string): number => ctx.store.getTask(id, ctx.taskSet)?.sort_order ?? taskById.get(id)?.order ?? 0;
  const base = [...ctx.tasks].sort((a, b) => sortOrder(a.id) - sortOrder(b.id) || a.order - b.order || a.id.localeCompare(b.id));
  const known = new Set(base.map((t) => t.id));
  const depMap = new Map(base.map((t) => [t.id, ctx.store.getTaskDependencies(ctx.taskSet, t.id).filter((d) => known.has(d))]));
  const ordered: Task[] = [];
  const remaining = [...base];
  const placed = new Set<string>();
  while (remaining.length) {
    const idx = remaining.findIndex((t) => (depMap.get(t.id) ?? []).every((d) => placed.has(d)));
    if (idx < 0) { ordered.push(...remaining); break; }
    const [next] = remaining.splice(idx, 1);
    ordered.push(next);
    placed.add(next.id);
  }
  return ordered;
}

/** Pre-defined roadmap loop (`mode_scope = 'roadmap'`). Isolated from dynamic goal tasks. */
export async function runRalphLoop(opts: RalphRunOptions): Promise<RalphRunResult> {
  const flags = opts.flags ?? {};
  const ctx: RoadmapCtx = {
    ...opts,
    control: opts.control ?? newRunControl(),
    flags,
    modeScope: 'roadmap',
    goal: '',
    tasks: [],
    taskBodies: new Map(),
    exclude: acceptanceExcludes(opts.paths),
    protectedPaths: [],
  };
  const loaded = loadAndSyncTasks(ctx);
  ctx.tasks = loaded.tasks;
  ctx.taskBodies = loaded.bodies;
  ctx.goal = roadmapGoal(ctx);

  if (flags.dryRun) {
    const pending = ctx.store.listTasks(ctx.taskSet, { modeScope: 'roadmap' }).filter((t) => !['done', 'accepted'].includes(t.status));
    opts.log.info(`dry-run: ${pending.length} pending task(s): ${pending.map((t) => t.id).join(', ')}`);
    return { exitCode: 0, status: 'done', processed: 0 };
  }

  let maxTasks = ctx.config.limits.maxTasksPerRun;
  if (flags.maxTasks !== undefined) maxTasks = flags.maxTasks;
  if (ctx.flags.maxIterations && ctx.flags.maxIterations > 0) {
    ctx.config = { ...ctx.config, ralph: { ...ctx.config.ralph, maxSessionsPerTask: ctx.flags.maxIterations } };
  }

  const onlySet = flags.only?.length ? new Set(flags.only) : undefined;
  const fromOrder = flags.from ? ctx.tasks.find((t) => t.id === flags.from)?.order : undefined;
  const toOrder = flags.to ? ctx.tasks.find((t) => t.id === flags.to)?.order : undefined;
  const eligibleIds = new Set(ctx.tasks.filter((t) => {
    if (onlySet && !onlySet.has(t.id)) return false;
    if (fromOrder !== undefined && t.order < fromOrder) return false;
    if (toOrder !== undefined && t.order > toOrder) return false;
    return true;
  }).map((t) => t.id));
  const handled = new Set<string>();
  const budgetState: LoopBudgetState = { processed: 0, consecutiveFailures: 0, budgetCloseSent: false, maxTasks };

  for (;;) {
    const orderedTasks = currentTopoOrder(ctx);
    const candidates = orderedTasks.filter((t) => eligibleIds.has(t.id) && !handled.has(t.id));
    if (!candidates.length) break;
    let task: Task | undefined;
    const waiting: Array<{ task: Task; unmet: string[] }> = [];
    let skippedAny = false;
    for (const cand of candidates) {
      const row = ctx.store.getTask(cand.id, ctx.taskSet);
      if (!row || row.mode_scope !== 'roadmap') { handled.add(cand.id); skippedAny = true; continue; }
      if (row.status === 'done' || row.status === 'accepted') { handled.add(cand.id); skippedAny = true; continue; }
      if ((row.status === 'blocked' || row.status === 'failed') && !flags.retry) {
        handled.add(cand.id);
        skippedAny = true;
        addEvent(ctx, { taskId: cand.id, type: 'status', message: `skipping ${row.status} task ${cand.id} (use --retry to retry)` });
        if (ctx.config.execution.onBlocked === 'stop') return { exitCode: 2, status: 'error', processed: budgetState.processed, reason: `task ${cand.id} is ${row.status}` };
        continue;
      }
      const deps = ctx.store.getTaskDependencies(ctx.taskSet, cand.id);
      const unmet = deps.filter((d) => {
        const dep = ctx.store.getTask(d, ctx.taskSet);
        return !dep || dep.mode_scope !== 'roadmap' || !['done', 'accepted'].includes(dep.status);
      });
      if (unmet.length) {
        waiting.push({ task: cand, unmet });
        continue;
      }
      task = cand;
      break;
    }
    if (!task) {
      if (skippedAny) continue;
      if (waiting.length) {
        const detail = waiting.map((w) => `${w.task.id} waits on ${w.unmet.join(', ')}`).join('; ');
        const reason = `unresolved task dependency deadlock: ${detail}`;
        addEvent(ctx, { type: 'error', level: 'error', message: reason });
        return { exitCode: 2, status: 'error', processed: budgetState.processed, reason };
      }
      break;
    }

    const stopped = await checkLoopControlsAndBudgets(ctx, budgetState, { nextTaskId: task.id });
    if (stopped) return stopped;

    ctx.store.updateRun(ctx.runId, { current_task_id: task.id });
    await slackNotify(ctx, 'taskStart', `Starting ${task.id} — ${task.title}`, [], task.id);
    const outcome = await runTask(ctx, task);
    handled.add(task.id);
    const terminal = await finalizeTaskOutcome(ctx, task, outcome, budgetState);
    if (terminal) return terminal;
  }

  // Strictly scope final exit-status check to `mode_scope = 'roadmap'` so dynamic goal tasks never interfere.
  const remaining = ctx.store.listTasks(ctx.taskSet, { modeScope: 'roadmap' }).filter((t) => !['done', 'accepted'].includes(t.status));
  if (remaining.some((t) => t.status === 'blocked' || t.status === 'failed')) {
    return { exitCode: 2, status: 'error', processed: budgetState.processed, reason: 'some tasks remain blocked/failed' };
  }
  return { exitCode: 0, status: 'done', processed: budgetState.processed };
}

export const runRoadmapLoop = runRalphLoop;
export const runRalph = runRalphLoop;
