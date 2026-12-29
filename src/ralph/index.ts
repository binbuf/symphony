import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { acceptanceExcludes } from '../acceptance.js';
import { digest } from '../pilot/evidence.js';
import { canonical } from '../goals/contract.js';
import { contractsFor,validateContracts } from '../graph.js';
import { parseRoadmap, patchRoadmapFile,statusFromMarkers } from '../roadmap.js';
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

export function loadAndSyncTasks(ctx: Pick<RoadmapCtx, 'paths' | 'store' | 'taskSet'>,dryRun=false): { tasks: Task[]; bodies: Map<string, string>; reopened:Set<string> } {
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
  const children=store.listTasks(taskSet,{modeScope:'roadmap'}).filter(t=>t.parent_id && t.status!=='superseded');
  const universe=[...tasks,...children];
  const errors=validateContracts(universe,contracts);
  if(errors.length)throw new UsageError(errors.map(e=>e.taskId+' '+e.message).join('; '),4);
  const markers=new Map<string,'pending'|'done'|'accepted'>();
  const changed=new Set<string>();
  store.transaction(() => {
    // Roadmap previews historically seed the initial DAG. Preview edits against
    // existing rows without consuming the revalidation due on the next live run.
    if(dryRun)store.db.exec('SAVEPOINT roadmap_preview');
    const merged=new Map(contracts);
    const imports=store.db.prepare('SELECT * FROM roadmap_imports WHERE task_set=?').all(taskSet);
    for(const old of imports){
      if(!contracts.has(String(old.task_id)) && store.getTask(String(old.task_id),taskSet))
        throw new UsageError('Roadmap conflict. Removed imported task '+old.task_id+' requires explicit reconciliation.',4);
    }
    for (const t of tasks) {
      const existing=store.getTask(t.id,taskSet);
      if(existing?.mode_scope==='goals')throw new UsageError('Task ID conflicts with goals mode '+t.id,4);
      const seeded=existing && !(existing.sort_order===9999 && existing.title===t.id && !existing.task_file);
      const marker=roadmap.bullets.find(b=>b.id===t.id);
      const status=marker?statusFromMarkers(marker):'pending';
      const deps=contracts.get(t.id)!.dependsOn.slice().sort();
      const meaning={title:t.title,phase:t.phase,meta:t.meta,body:bodies.get(t.id),file:t.taskFileRel,deps};
      const body=canonical({...meaning,order:t.order});
      const hash=digest(canonical(meaning));
      const old=imports.find(i=>i.task_id===t.id);
      const prior=old ? JSON.parse(String(old.contract)) : undefined;
      const live=store.getTaskDependencies(taskSet,t.id).sort();
      // Compare the previous meaning directly so older hashes that included order upgrade quietly.
      const {order:priorOrder,...previousMeaning}=prior ?? {};
      const humanEdit=!!old && digest(canonical(previousMeaning))!==hash;
      const reordered=seeded && prior && existing.sort_order!==priorOrder;
      const pivoted=seeded && (prior ? (canonical(prior.deps)!==canonical(live) || reordered) : live.length>0);
      if(humanEdit && pivoted && (canonical(deps)!==canonical(live) || t.order!==existing.sort_order))
        throw new UsageError('Roadmap conflict for '+t.id+'. Reconcile the applied pivot with the human task before continuing.',4);
      if(humanEdit && seeded && !['pending','done','accepted','failed','blocked'].includes(existing.status))
        throw new UsageError('Roadmap conflict on active task '+t.id,4);
      if(humanEdit)changed.add(t.id);
      if(pivoted && !humanEdit)merged.set(t.id,{...contracts.get(t.id)!,dependsOn:live});
      store.upsertTask({
        id:t.id,taskSet,modeScope:'roadmap',origin:'roadmap',title:t.title,phase:t.phase,
        sortOrder:reordered && !humanEdit ? existing.sort_order : t.order,
        status:seeded?existing.status:(status==='accepted'||status==='done'?status:'pending'),
        taskFile:t.taskFileRel ?? null,humanOverride:extractHumanOverride(t),
      });
      if(!old || old.hash!==hash || prior.order!==t.order)store.db.prepare('INSERT OR REPLACE INTO roadmap_imports VALUES(?,?,?,?,?)')
        .run(taskSet,t.id,hash,body,new Date().toISOString());
    }
    // Children are valid pivot targets. Their own edges belong to the subtask
    // scheduler, which records the blocked parent and its deadlock diagnostic.
    const conflicts=validateContracts(universe,merged);
    if(conflicts.length)throw new UsageError('Stored roadmap dependency deadlock. '+conflicts.map(e=>e.taskId+' '+e.message).join('; '),2);
    for(const [id,contract] of merged)store.setTaskDependencies(taskSet,id,contract.dependsOn);
    for(let size=-1;size!==changed.size;){
      size=changed.size;
      for(const [id,contract] of merged)if(contract.dependsOn.some(d=>changed.has(d)))changed.add(id);
    }
    if(dryRun){
      if(imports.length || changed.size)store.db.exec('ROLLBACK TO roadmap_preview');
      store.db.exec('RELEASE roadmap_preview');
      return;
    }
    for(const t of tasks){
      const previous=store.getTask(t.id,taskSet)!;
      if(changed.has(t.id)){
        if (store.db.prepare(`SELECT 1 FROM advisor_disputes WHERE task_set=? AND subject=?
            AND gate IN ('advisor_post','pivot') AND phase IN ('active','ready')`).get(taskSet,t.id))
          throw new UsageError('Roadmap conflict. Reconcile the pending review for '+t.id+' before changing the task.',4);
        store.db.prepare(`INSERT INTO advisor_task_epochs (task_set,task_id,generation) VALUES(?,?,1)
          ON CONFLICT(task_set,task_id) DO UPDATE SET generation=generation+1`).run(taskSet,t.id);
        if(!['pending','done','accepted','failed','blocked'].includes(previous.status) ||
          store.listTasks(taskSet).some(c=>c.parent_id===t.id && !['done','accepted','superseded'].includes(c.status)))
          throw new UsageError('Roadmap conflict. Reconcile active work on '+t.id,4);
        store.addDecision({taskSet,taskId:t.id,kind:'scope_change',summary:'Revalidate edited task or dependency',
          rationale:canonical({prior:imports.find(i=>i.task_id===t.id)?.hash,status:previous.status,summary:previous.summary,
            approved:previous.approved_tree_sha,commit:previous.final_commit_sha,verified:previous.verified_tree_sha})});
        store.updateTask(t.id,taskSet,{status:'pending',verification_state:'unverified',verified_tree_sha:null,
          approved_tree_sha:null,final_commit_sha:null,final_commit_tree_sha:null,final_non_protected_tree_sha:null,
          base_sha:null,pre_task_ref:null,checkpoint_ref:null,implementation_plan:null,branch:null,summary:null,
          attempts:0,transient_retries:0,timeout_kills:0,post_rejections:0,last_fingerprint:null,stall_repeats:0});
        markers.set(t.id,'pending');
      }else if(previous.status==='accepted'||previous.status==='done')markers.set(t.id,previous.status);
    }
  });
  if(!dryRun)for(const [id,status] of markers){
    const marker=roadmap.bullets.find(b=>b.id===id);
    if(!marker || statusFromMarkers(marker)===status)continue;
    if(patchRoadmapFile(paths.roadmap,id,status)==='missing')throw new UsageError('Roadmap changed during reconciliation '+id,4);
  }
  return { tasks, bodies, reopened:changed };
}

function roadmapGoal(ctx: RoadmapCtx): string {
  const firstLines = ctx.tasks.map((t) => `${t.id} ${t.title}`).join('; ');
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
  const loaded = loadAndSyncTasks(ctx,flags.dryRun);
  ctx.tasks = loaded.tasks;
  ctx.taskBodies = loaded.bodies;
  ctx.goal = roadmapGoal(ctx);

  if (flags.dryRun) {
    const pending=ctx.tasks.filter(t=>loaded.reopened.has(t.id) || !['done','accepted'].includes(ctx.store.getTask(t.id,ctx.taskSet)?.status ?? 'pending'));
    opts.log.info(`dry-run: ${pending.length} pending task(s): ${pending.map((t) => t.id).join(', ')}`);
    return { exitCode: 0, status: 'done', processed: 0 };
  }

  let maxTasks = ctx.config.limits.maxTasksPerRun;
  if (flags.maxTasks !== undefined) maxTasks = flags.maxTasks;
  if (ctx.flags.maxIterations && ctx.flags.maxIterations > 0) {
    ctx.config = { ...ctx.config, ralph: { ...ctx.config.ralph, maxSessionsPerTask: ctx.flags.maxIterations, postReviewReserve: 0 } };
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
    const held = ctx.store.db.prepare(`
      SELECT d.subject FROM advisor_disputes d
      JOIN tasks t ON t.task_set=d.task_set AND t.id=d.subject
      WHERE d.task_set=? AND t.mode_scope='roadmap' AND d.gate IN ('pivot','advisor_post')
        AND d.phase IN ('active','ready') ORDER BY d.rowid LIMIT 1`).get(ctx.taskSet);
    const candidates = orderedTasks.filter((t) => eligibleIds.has(t.id) && !handled.has(t.id) && (!held||held.subject===t.id));
    if(held&&!candidates.length)return {exitCode:2,status:'error',processed:budgetState.processed,reason:'Resume pending review for '+held.subject+' first'};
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
