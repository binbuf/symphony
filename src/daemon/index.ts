import { OperatorStop } from '../quit.js';
import { LiveProgress, liveProgress } from '../monitors/live-progress.js';
import { pruneSessionFiles } from '../retention.js';
import { closeSync, existsSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { confirmTreeExit, terminateWindowsTree } from '../process-tree.js';
import { spawn, spawnSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { assertAuxiliaryReadOnly } from '../advisor/index.js';
import { RunCeilingError } from '../agent-session.js';
import { runAgentSession } from '../agent-session.js';
import { assertValidModelCatalog } from '../catalog.js';
import type { CliOverrides, Config } from '../config.js';
import { loadConfig } from '../config.js';
import { createCheckpoint, currentBranch, dirtyFiles, gitAvailable, gitToplevel, headSha, reconcileStaleIndexLock, resolveBaselineRef, restoreCheckpoint } from '../git.js';
import { loadGoalsDoc, resolveEffectiveProtectedPaths, resolveExecutionMode, runGoalLoop } from '../goals/index.js';
import { fireHook } from '../hooks.js';
import type { Logger } from '../logger.js';
import { notifySlack, slackProject } from '../slack.js';
import { WatchMonitor, runWatchDigest } from '../monitors/watch.js';
import type { Paths } from '../paths.js';
import { assertStandardExecution } from '../pilot/profile.js';
import { recoverPilotWorkspace } from '../pilot/workspace.js';
import { recoverBudget,startBudget } from '../pilot/budget.js';
import { activateWorkspace,pilotPreflight,requireRegistry } from '../pilot/authorization.js';
import type { PilotWorkspace } from '../pilot/workspace.js';
import { checkpointPrefix } from '../git.js';
import { parsePersistedSnapshot, runRalphLoop, newRunControl, unionProtectedPaths, type RalphFlags, type RunControl } from '../ralph/index.js';
import { openStore, type SymphonyStore } from '../store/index.js';
import { UsageError, ensureDir, nowIso, sleep, squash, stamp } from '../util.js';
import { acquireDaemonLock, pidAlive, readDaemonLock, releaseDaemonLock } from './lock.js';

export * from './lock.js';

function killProcessTree(pid: number): void {
  if (!pidAlive(pid)) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
    return;
  }
  try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ } }
  setTimeout(() => {
    if (!pidAlive(pid)) return;
    try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
  }, 2000).unref?.();
}

export interface ReconcileResult {
  sessionsInterrupted: number;
  tasksReset: number;
  worktreesRecovered: number;
}

/**
 * Crash recovery: kill orphaned child process trees, mark running sessions `interrupted`, reset
 * tasks stuck in running/advising/verifying to pending WITHOUT burning an attempt, and preserve /
 * restore dirty worktrees according to `git.checkpointMode`.
 */
export async function reconcileOrphans(
  store: SymphonyStore,
  controller: Paths,
  config: Config,
  log?: Logger,
  recoveredRunId?: string,
  opts: { replan?: boolean } = {},
): Promise<ReconcileResult> {
  const out: ReconcileResult = { sessionsInterrupted: 0, tasksReset: 0, worktreesRecovered: 0 };
  const runs = new Map(store.listActiveRuns().map(r => [r.id, r]));
  const ids = new Set(store.orphanSessions().map(s => s.run_id));
  // Lock rotation can precede a failed reconciliation or a failed final pause.
  // Durable claims survive either failure, even when the run is already terminal.
  const claims = new Set(store.db.prepare(`
    SELECT active_run AS id FROM workspaces WHERE active_run IS NOT NULL
    UNION SELECT run_id FROM pilot_attempts WHERE status='running'
    UNION SELECT run_id FROM review_passes WHERE status='running'`).all().map(r=>String(r.id)));
  for (const id of claims) ids.add(id);
  if (recoveredRunId) ids.add(recoveredRunId);
  for (const id of ids) {
    const run = store.getRun(id);
    if (run && (claims.has(id) || run.halt_category === 'daemon_crash' || id === recoveredRunId)) runs.set(id, run);
  }
  // Resolve every dead run before touching any index. A different task set's
  // launcher must never restore a private checkpoint into the owner checkout.
  const dead = [...runs.values()].filter(run => !pidAlive(run.pid)).map(run => {
    const pilot = run.workspace_id ? recoverPilotWorkspace(controller, store, run.task_set, run.workspace_id) : undefined;
    if (pilot && run.branch !== pilot.row.branch) throw new UsageError('Dead run workspace branch mismatch');
    if (!pilot && store.getWorkspace(run.task_set)) throw new UsageError('Missing run workspace binding');
    return { run, paths: pilot?.paths ?? controller };
  });
  const recoverIndex = (paths: Paths) => {
    if (!gitAvailable() || !gitToplevel(paths.root)) return;
    const idxRec = reconcileStaleIndexLock(paths.root, (deadRunId) => {
      const r = store.getRun(deadRunId);
      return Boolean(r && r.workspace_id === (paths.pilot?.row.id ?? null) && !pidAlive(r.pid));
    });
    if (idxRec.recovered) log?.warn(`recovered stale Symphony git index.lock from dead pid ${idxRec.pid} (run ${idxRec.runId})`);
  };
  if (!dead.length || dead.some(d => !d.paths.pilot)) recoverIndex(controller);
  for (const { run, paths } of dead) {
    const tasks = new Set<string>();
    if (run.current_task_id) tasks.add(run.current_task_id);
    const sessions = store.orphanSessions(run.id);
    for (const s of sessions) {
      if (s.child_pid && pidAlive(s.child_pid)) {
        const pid = s.child_pid;
        if (pid === process.pid) throw new UsageError('Refusing to terminate the current daemon as an orphan', 4);
        log?.warn(`orphan recovery: terminating process tree ${pid} for session ${s.id}`);
        try {
          if (process.platform === 'win32') {
            await confirmTreeExit(pid, terminateWindowsTree(pid));
          } else {
            try { process.kill(-pid, 'SIGKILL'); }
            catch (e) {
              if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
              if (pidAlive(pid)) process.kill(pid, 'SIGKILL');
            }
            await confirmTreeExit(pid);
          }
        } catch (e) {
          throw new UsageError(`Cannot confirm termination of orphan ${s.id}: ${(e as Error).message}`, 4);
        }
      }
      if (s.task_id && s.kind !== 'advise_cli' && s.kind !== 'watch') {
        tasks.add(s.task_id);
        const parent = store.getTask(s.task_id, run.task_set)?.parent_id;
        if (parent) tasks.add(parent);
      }
    }

    if (paths.pilot) {
      paths.pilot.assertCurrent();
      const checks = store.db.prepare("SELECT id,pid FROM pilot_attempts WHERE workspace_id=? AND run_id=? AND status='running'")
        .all(paths.pilot.row.id,run.id);
      for(const check of checks) {
        // A PID alone cannot distinguish the original process from a reused PID.
        if(check.pid && pidAlive(Number(check.pid))) throw new UsageError('Cannot establish ownership of live check '+check.id,4);
        store.db.prepare("UPDATE pilot_attempts SET status='inconclusive',pid=NULL,receipt=? WHERE id=? AND status='running'")
          .run(JSON.stringify({reason:'interrupted check'}),check.id);
      }
      recoverIndex(paths);
      recoverBudget(store, paths.pilot.row.id);
    }
    let protectedPaths: string[] = paths.pilot?.protectedPaths ?? [];
    if (!paths.pilot && run.mode === 'goals') {
      let parsedGoals;
      try { parsedGoals = loadGoalsDoc(paths.goals, { maxBytes: config.goals.maxGoalsBytes }); } catch { /* fallback to config paths */ }
      protectedPaths = resolveEffectiveProtectedPaths(paths, config, store, run.task_set, parsedGoals);
    }
    const deferToReplan = !paths.pilot && run.mode === 'goals' && opts.replan === true;
    for (const id of tasks) {
      const t = store.getTask(id, run.task_set);
      if (!t || t.mode_scope !== (run.mode ?? 'roadmap')) continue;
      // Leave `finalizing` tasks intact so Step 0a in runGoalLoop reconciles HEAD^{tree} === finalizing_tree_sha!
      if (!['running', 'advising', 'verifying'].includes(t.status)) continue;
      if (paths.pilot && !t.parent_id && !t.pre_task_ref?.startsWith(checkpointPrefix(id, paths.pilot.row.id))) {
        throw new UsageError('Missing or foreign pilot checkpoint for ' + id);
      }
      // The goal loop owns both sides of a journaled restore. A generic
      // crash rollback here could destroy the frozen evidence before review.
      if (!paths.pilot && run.mode==='goals' && store.db.prepare(
        "SELECT 1 FROM goal_reassessments WHERE task_set=? AND task_id=? AND phase!='parked'"
      ).get(run.task_set,t.parent_id??id)) continue;
      // Read-only pivot review has no writable session to roll back. Preserve its frozen candidate.
      const pendingPivot=store.db.prepare("SELECT 1 FROM advisor_disputes WHERE task_set=? AND gate='pivot' AND subject=? AND phase IN ('active','ready')").get(run.task_set,t.parent_id??id);
      if(pendingPivot){
        store.updateTask(id,run.task_set,{status:'pending',summary:'Resume the pending pivot review before dispatch'});
        out.tasksReset++;
        continue;
      }
      if (deferToReplan) {
        // Explicit `--replan` routes protected-drift worktree recovery through runGoalLoop Step 0a's
        // approved protected-drift recovery path (preserving working + staged protected docs).
        store.addNote({
          taskSet: run.task_set, taskId: id, category: 'handoff', importance: 3,
          title: `Crash recovery deferred to --replan for ${id}`, tags: ['crash-recovery', 'replan'],
          content: 'Daemon crashed mid-task; worktree recovery deferred to explicit --replan protected-drift recovery.',
        });
      } else if ((paths.pilot || config.git.checkpointMode === 'ref') && !t.parent_id && t.pre_task_ref && (paths.pilot || dirtyFiles(paths.root).length)) {
        if (!t.branch || currentBranch(paths.root) !== t.branch) {
          throw new UsageError(`Cannot restore ${id}: checkout branch ownership changed`, 4);
        }
        const preProtected = parsePersistedSnapshot(t.pre_protected_snapshot_json);
        const taskProtected = unionProtectedPaths(protectedPaths, preProtected);
        const saved = createCheckpoint(paths.root, id, `crash-${run.id}`, {
          workspaceId: run.workspace_id ?? undefined,
          ...(taskProtected.length ? { preserveHeadFor: taskProtected } : {}),
        });
        if (!saved) throw new UsageError(`Cannot checkpoint interrupted work for ${id}; refusing restoration`, 4);
        if (!restoreCheckpoint(paths.root, t.pre_task_ref, saved, t.branch, {
          ...(taskProtected.length ? { skipPaths: taskProtected, allowProtectedDrift: false, preProtectedSnapshot: preProtected } : {}),
          runId: paths.pilot ? run.id : recoveredRunId ?? run.id,
        })) {
          const replanHint = taskProtected.length
            ? ' If protected planning docs changed, run `symphony run --replan` to preserve doc edits and replan.'
            : '';
          throw new UsageError(`Cannot safely restore ${t.pre_task_ref}; interrupted work saved to ${saved.ref}.${replanHint}`, 4);
        }
        store.addNote({
          taskSet: run.task_set, taskId: id, category: 'handoff', importance: 3,
          title: `Crash recovery checkpoint for ${id}`, tags: ['crash-recovery'],
          content: `Uncommitted work saved to ${saved.ref}; restored ${t.pre_task_ref}.`,
        });
        out.worktreesRecovered++;
      } else {
        store.addNote({
          taskSet: run.task_set, taskId: id, category: 'handoff', importance: 3,
          title: `Crash recovery note for ${id}`, tags: ['crash-recovery'],
          content: 'The daemon crashed. Inspect any partial work before continuing.',
        });
      }
      store.updateTask(id, run.task_set, { status: 'pending', summary: 'recovered from daemon crash (attempt not counted)' });
      store.addEvent({ runId: run.id, taskSet: run.task_set, taskId: id, type: 'status', level: 'warning',
        message: deferToReplan
          ? `task ${id} reset to pending after daemon crash; deferring worktree recovery to --replan`
          : `task ${id} reset to pending after daemon crash (attempt not counted)` });
      out.tasksReset++;
    }
    // Reset any review_passes left `running` by this dead run back to `pending` so Step 0b finishes them BEFORE Gap Analysis!
    const runningPasses = store.listReviewPasses({ taskSet: run.task_set, status: 'running' })
      .filter((p) => p.run_id === run.id);
    store.transaction(() => {
      for (const p of runningPasses) {
        store.updateReviewPass(p.id, { status: 'pending', summary: 'reset to pending after daemon crash recovery' });
      }
      for (const s of sessions) {
        store.updateSession(s.id, { status: 'interrupted', summary: s.summary ?? 'interrupted by daemon crash recovery', ended_at: nowIso() });
        store.addEvent({ runId: run.id, taskSet: s.task_set, taskId: s.task_id, sessionId: s.id,
          type: 'error', level: 'warning', message: `session ${s.id} interrupted by crash recovery` });
        out.sessionsInterrupted++;
      }
      store.updateRun(run.id, { status: 'error', halt_category: 'daemon_crash', ended_at: run.ended_at ?? nowIso(), exit_code: 1 });
    });
  }
  return out;
}

export interface RunDaemonOptions {
  paths: Paths;
  config: Config;
  cli?: CliOverrides;
  flags?: RalphFlags;
  runId?: string;
  taskSet?: string;
  log: Logger;
  foreground?: boolean;
  signal?: AbortSignal;
}

function newRunId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `r_${stamp()}_${process.pid}_${rand}`;
}

/** The headless daemon engine: atomic lock -> crash recovery -> Ralph loop -> clean SQLite shutdown. */
export async function runDaemon(opts: RunDaemonOptions): Promise<number> {
  const { paths, config, log } = opts;
  const pilot = config.execution.profile !== 'standard';
  if(pilot) {
    requireRegistry(paths);
    if(opts.flags?.dryRun || opts.flags?.baseline!==undefined || opts.flags?.replan) throw new UsageError('Unsafe pilot execution flags',4);
  } else assertStandardExecution(paths, config, opts.taskSet);
  let workspace:PilotWorkspace|undefined;
  const runId = opts.runId ?? newRunId();
  const taskSet = opts.taskSet ?? 'default';
  const store = openStore(paths);
  let lockAcquired = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let reporter: LiveProgress | undefined;
  let controlPoll: ReturnType<typeof setInterval> | undefined;
  let watch: WatchMonitor | undefined;
  const control: RunControl = newRunControl();
  const interrupt = new AbortController();
  const signal = opts.signal ? AbortSignal.any([interrupt.signal, opts.signal]) : interrupt.signal;
  try {
    // Live PID locks are never reclaimed, even with a stale heartbeat. Compute heartbeat age for diagnostics.
    const existing = readDaemonLock(paths);
    let heartbeatAgeMs: number | undefined;
    if (existing) {
      const run = store.getRun(existing.runId);
      if (run) heartbeatAgeMs = Math.max(0, Date.now() - Date.parse(run.heartbeat_at));
    }
    const lock = acquireDaemonLock(paths, { runId, pid: process.pid, taskSet }, {
      heartbeatAgeMs,
      onDeadOwner: (dead) => {
        const prior = store.getRun(dead.runId);
        store.updateRun(dead.runId, {
          status: 'error',
          halt_category: 'daemon_crash',
          halt_reason: 'daemon crashed',
          ended_at: nowIso(),
          exit_code: 1,
        });
        store.addEvent({
          runId: dead.runId,
          taskSet: dead.taskSet,
          type: 'error',
          level: 'error',
          message: `daemon crash detected (pid ${dead.pid} confirmed dead); prior run marked error`,
          payload: { recoveredBy: runId, heartbeat: prior?.heartbeat_at ?? null },
        });
        log.warn(`recovered stale daemon lock from dead pid ${dead.pid} (run ${dead.runId})`);
      },
    });
    lockAcquired = true;

    // Crash recovery + retention + stale control expiry before the first task.
    // Scope read-only dry-run suppression to goals mode so roadmap mode preserves orphan reaping on startup.
    const mode = resolveExecutionMode(paths, config, { cli: opts.cli, taskSet });
    const goalsDryRun = mode === 'goals' && opts.flags?.dryRun === true;
    if (!goalsDryRun) {
      await reconcileOrphans(store, paths, config, log, lock.recovered?.runId, { replan: opts.flags?.replan === true });
      store.expireStaleControls(runId);
      pruneSessionFiles(store,paths.runs,taskSet,config.limits);
      store.pruneEvents({ retentionDays: config.limits.streamRetentionDays, maxStreamRows: config.limits.maxStreamRows });
    }
    if(pilot) workspace=activateWorkspace(opts,store);
    const executionPaths=workspace?.paths ?? paths;
    store.createRun({ id: runId, taskSet, mode, pid: process.pid, branch: currentBranch(executionPaths.root),
      workspaceId:workspace?.row.id,status: 'running' });
    if (config.slack.enabled && !goalsDryRun) {
      void notifySlack(config.slack, {
        event: 'runStart',
        title: `Run ${runId} started`,
        project: slackProject(config.slack, paths.root),
        lines: [`task set ${taskSet}`, `branch ${currentBranch(paths.root)}`],
      }, {}, (m) => log.warn(m));
    }

    const started = Date.now();
    if (!goalsDryRun && !workspace) {
      reporter = new LiveProgress(config.logging, store, log, runId, taskSet);
      liveProgress.set(paths, reporter);
    }
    heartbeat = setInterval(() => {
      try { store.heartbeatRun(runId); } catch { /* ignore */ }
      void reporter?.tick().catch(() => {});
      if(workspace?.budget) {
        try {workspace.budget.heartbeat();workspace.budget.deadline(1);}
        catch {control.stopRequested=true;control.active?.kill('force');}
      }
    }, 1000);
    heartbeat.unref?.();

    // Watch monitor: critical-event debounce + hourly holistic SQLite digest.
    if (config.watch.enabled && !goalsDryRun && !workspace) {
      const watchRunner = async (req: { kind: string; role: string; prompt: string; taskId?: string; timeoutMin?: number }) => {
        const res = await runAgentSession({
          paths,
          config,
          store,
          runId,
          taskSet,
          taskId: req.taskId ?? 'watch',
          fixtureTaskId: 'watch',
          kind: 'watch',
          signal,
          role: req.role as never,
          prompt: req.prompt,
          readOnly: true,
          timeoutMin: req.timeoutMin ?? config.watch.timeoutMin,
          log,
        });
        return {
          ok: res.outcome.result.ok,
          text: res.outcome.result.text || res.outcome.allText,
          costUsd: res.outcome.costUsd,
          ...(res.outcome.result.ok ? {} : { error: res.outcome.result.errorSubtype ?? 'watch session failed' }),
        };
      };
      watch = new WatchMonitor({
        intervalMin: config.watch.intervalMin,
        eventCooldownMin: config.watch.eventCooldownMin,
        manualOnly: () => existsSync(join(paths.symphony,'WATCH_MANUAL')),
        onDigest: async (reason, trigger) => {
          if (!control.pauseRequested && !signal.aborted)
            await runWatchDigest({ store, config, runId, taskSet, reason, trigger, runSession: watchRunner, log });
        },
      });
      if (config.watch.onCriticalEvents) {
        control.onWatchEvent = (type, message) => { void watch?.onEvent(type, message); };
      }
      watch.start();
    }

    // Run-scoped SQLite control queue poller.
    // Also drain synchronously at dispatch boundaries. Git work can occupy the
    // event loop longer than a poll interval. Never await a digest in this loop.
    control.poll = () => {
      try {
        let row = store.nextPendingControl(runId);
        while (row) {
          let message = 'ok';
          let status: 'done' | 'error' = 'done';
          try {
            switch (row.action) {
              case 'pause':
              case 'stop':
                control.pauseRequested = true;
                control.retryWait?.abort();
                message = 'pause requested; will stop at next boundary';
                break;
              case 'resume':
                if (interrupt.signal.aborted) throw new UsageError('Interruption already in progress');
                control.pauseRequested = false;
                message = 'boundary pause cancelled';
                break;
              case 'pause_at':
                control.pauseAtTask = typeof row.args?.id === 'string' ? row.args.id : undefined;
                store.updateRun(runId, { pause_at_task: control.pauseAtTask ?? null });
                message = control.pauseAtTask ? `will pause before ${control.pauseAtTask}` : 'pause target cleared';
                break;
              case 'wrap_up':
                control.pauseRequested = true;
                if (!control.forceStopRequested) {
                  control.wrapUpRequested = true;
                  interrupt.abort(new OperatorStop('wrap_up'));
                }
                message = control.forceStopRequested ? 'force stop already requested' : 'wrap-up requested';
                break;
              case 'force_stop':
                control.forceStopRequested = true;
                control.pauseRequested = true;
                if (interrupt.signal.aborted) control.active?.kill('force');
                interrupt.abort(new OperatorStop('force_stop'));
                message = 'force stop requested';
                break;
              case 'accept': {
                if (workspace) throw new UsageError('Pilot requires a candidate-bound decision');
                const ids = Array.isArray(row.args?.ids) ? row.args!.ids.filter((x): x is string => typeof x === 'string') : [];
                for (const id of ids) store.updateTask(id, taskSet, { status: 'accepted', summary: 'accepted by human' });
                message = `accepted ${ids.join(', ') || '(none)'}`;
                break;
              }
              case 'clear_halt':
                store.updateRun(runId, { halt_category: null, halt_reason: null, status: 'running' });
                message = 'halt cleared';
                break;
              case 'watch_now':
                void watch?.triggerNow('manual').catch(e => log.warn(String(e)));
                message = 'watch digest requested';
                break;
              default:
                status = 'error';
                message = `unknown control action ${row.action}`;
            }
          } catch (e) {
            status = 'error';
            message = (e as Error).message;
          }
          store.finishControl(row.id, status, message);
          row = store.nextPendingControl(runId);
        }
      } catch { /* control polling must never crash the daemon */ }
    };
    control.poll();
    controlPoll = setInterval(control.poll, 200);
    controlPoll.unref?.();

    let result;
    try {
      const loopOpts = {
        paths:executionPaths,
        config,
        store,
        runId,
        taskSet,
        cli: opts.cli,
        flags: opts.flags,
        log,
        control,
        signal,
      };
      if(workspace) {
        const {resumeStop}=await import('../pilot/stop.js');
        result=resumeStop(workspace,runId);
        if(!result) {
          workspace.budget=startBudget(store,workspace.row.id,runId,config,undefined,opts.cli?.maxCostUsd);
          result=await runGoalLoop(loopOpts);
          workspace.budget.pause();
          workspace.budget=undefined;
        }
      } else result = mode === 'goals' ? await runGoalLoop(loopOpts) : await runRalphLoop(loopOpts);
    } catch (e) {
      if (e instanceof OperatorStop) {
        result = { status: control.forceStopRequested ? 'stopped' as const : 'paused' as const,
          reason: control.forceStopRequested ? 'Force stop immediately' : e.message, exitCode: 0, processed: 0 };
      } else if (e instanceof RunCeilingError) {
        reporter?.finish('Budget limit', e.message);
        store.updateRun(runId, { status: 'halted', halt_category: 'budget', halt_reason: e.message, ended_at: nowIso(), exit_code: 3 });
        store.addEvent({ runId, taskSet, taskId: e.taskId ?? null, type: 'halt', level: 'error', message: `budget: ${e.message}` });
        return 3;
      } else if (e instanceof UsageError) {
        reporter?.finish('Preflight failed', e.message);
        if(workspace) log.error(e.message);
        store.updateRun(runId, { status: 'error', halt_category: 'preflight', halt_reason: e.message, ended_at: nowIso(), exit_code: e.exitCode });
        store.addEvent({ runId, taskSet, type: 'error', level: 'error', message: e.message });
        return e.exitCode;
      } else {
        const msg = (e as Error).stack ?? String(e);
        store.updateRun(runId, { status: 'error', halt_category: 'error', halt_reason: (e as Error).message, ended_at: nowIso(), exit_code: 1 });
        store.addEvent({ runId, taskSet, type: 'error', level: 'error', message: msg });
        if (reporter) reporter.finish('error', (e as Error).message);
        else log.error(`daemon error: ${msg}`);
        return 1;
      }
    }

    if ((control.pauseRequested || result.status === 'paused') && watch?.isRunning)
      interrupt.abort(new OperatorStop('boundary'));
    const finalStatus = result.status === 'error' && result.halt ? 'halted' : result.status;
    const retryable = result.exitCode === 2 && store.listTasks(taskSet, { modeScope: mode })
      .some(t => !t.parent_id && t.status === 'failed');
    reporter?.finish(finalStatus, result.halt?.reason ?? result.reason,
      retryable && /^[\w.-]+$/.test(taskSet)
        ? 'After fixing the failure, run symphony start --mode ' + mode + (taskSet === 'default' ? '' : ' --set ' + taskSet) + ' --retry'
        : undefined);
    store.updateRun(runId, {
      status: finalStatus,
      current_task_id: null,
      ...(result.halt ? { halt_category: result.halt.category, halt_reason: result.halt.reason } : {}),
      ended_at: nowIso(),
      exit_code: result.exitCode,
    });
    store.addEvent({
      runId,
      taskSet,
      type: result.exitCode === 0 ? 'status' : 'halt',
      level: result.exitCode === 0 ? 'info' : 'error',
      message: `run ${runId} finished: ${finalStatus} (exit ${result.exitCode})${result.reason ? ` — ${squash(result.reason, 200)}` : ''}${result.halt ? ` — ${result.halt.category}: ${result.halt.reason}` : ''}`,
    });
    if (!goalsDryRun) {
      store.pruneEvents({ retentionDays: config.limits.streamRetentionDays, maxStreamRows: config.limits.maxStreamRows });
      fireHook(config, 'onRunEnd', {
        SYMPHONY_ROOT: paths.root,
        SYMPHONY_RUN: runId,
        SYMPHONY_EXIT: String(result.exitCode),
        SYMPHONY_STATUS: finalStatus,
      }, (m) => log.warn(m));
      if (config.slack.enabled) {
        void notifySlack(config.slack, {
          event: 'runEnd',
          title: `Run ${runId} ${finalStatus} (exit ${result.exitCode})`,
          project: slackProject(config.slack, paths.root),
          lines: [result.halt ? `${result.halt.category}: ${result.halt.reason}` : (result.reason ?? '')].filter(Boolean),
        }, {}, (m) => log.warn(m));
      }
    }
    log.info(`run ${runId} finished in ${Math.round((Date.now() - started) / 1000)}s: ${finalStatus} (exit ${result.exitCode})`);
    return result.exitCode;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    liveProgress.delete(paths);
    if (controlPoll) clearInterval(controlPoll);
    watch?.stop();
    // Drain in-flight watch digests before closing SQLite so critical-event digests are not lost.
    await watch?.drain();
    if(workspace?.budget) {
      try {workspace.budget.pause();}
      catch(e){log.error('Pilot needs reconciliation: '+(e as Error).message);}
    }
    if (lockAcquired) releaseDaemonLock(paths, runId);
    store.close();
  }
}

// ── Launcher / CLI lifecycle ──────────────────────────────────────────────────

export interface PreflightOptions {
  paths: Paths;
  config: Config;
  cli?: CliOverrides;
  taskSet?: string;
  log?: Logger;
  /** `doctor`/tests can skip git checks. */
  skipGit?: boolean;
  skipCatalog?: boolean;
}

export function runPreflight(opts: PreflightOptions): void {
  const { paths, config, cli } = opts;
  if(config.execution.profile !== 'standard') {pilotPreflight(opts); return;}
  assertStandardExecution(paths, config, opts.taskSet);
  if (!opts.skipGit) {
    if (!gitAvailable()) throw new UsageError('git not found on PATH', 4);
    const top = gitToplevel(paths.root);
    if (!top) throw new UsageError(`${paths.root} is not inside a git repository (run git init)`, 4);
  }
  const mode = resolveExecutionMode(paths, config, { cli, taskSet: opts.taskSet });
  if (mode === 'goals') {
    loadGoalsDoc(paths.goals, { maxBytes: config.goals.maxGoalsBytes });
    if (!opts.skipGit && cli?.baseline !== undefined) {
      const resolved = resolveBaselineRef(paths.root, cli.baseline);
      if (!resolved) {
        throw new UsageError(`--baseline "${cli.baseline}" is not a valid git commit or tree ref`, 4);
      }
    }
  }
  if (!opts.skipCatalog) {
    assertValidModelCatalog(config, { cwd: paths.root });
  }
  assertAuxiliaryReadOnly(config, [], { mode });
  const live = readDaemonLock(paths);
  if (!live && existsSync(paths.daemonLock)) {
    throw new UsageError(
      `daemon lock ${paths.daemonLock} exists but is malformed or partially written; ownership is ambiguous and will not be auto-reclaimed. Confirm no symphony daemon is running, then remove the lock file manually.`,
      4,
    );
  }
  if (live && pidAlive(live.pid)) {
    const store = openStore(paths);
    let age = '';
    try {
      const run = store.getRun(live.runId);
      if (run) age = `, heartbeat age ${Math.max(0, Math.round((Date.now() - Date.parse(run.heartbeat_at)) / 1000))}s`;
    } finally { store.close(); }
    throw new UsageError(
      `another symphony daemon owns this checkout (run ${live.runId}, pid ${live.pid}, task set ${live.taskSet}${age}). Inspect with \`symphony status\` or stop it explicitly with \`symphony stop --force\`.`,
      4,
    );
  }
  void cli;
}

export interface SpawnDaemonOptions {
  paths: Paths;
  cliEntry: string;
  /** Raw CLI arguments for the daemon child (must include --root etc., excluding `run`). */
  childArgs: string[];
  runId: string;
  log: Logger;
  ackTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface SpawnDaemonResult {
  runId: string;
  pid: number;
  logFile: string;
}

function readLogTail(logFile: string, maxChars = 2000): string {
  try {
    const text = readFileSync(logFile, 'utf8');
    return text.slice(-maxChars).trim();
  } catch { return ''; }
}

/** Resolve source-mode loaders (`--import tsx`) to absolute URLs so the child works from any cwd. */
function daemonExecArgv(): string[] {
  const out: string[] = [];
  for (let i = 0; i < process.execArgv.length; i++) {
    const arg = process.execArgv[i];
    if (arg === '--import' && process.execArgv[i + 1] === 'tsx') {
      let resolved = 'tsx';
      try { resolved = import.meta.resolve('tsx'); } catch { /* keep bare name */ }
      out.push('--import', resolved);
      i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/** Spawn the detached headless daemon and wait for its explicit startup acknowledgement. */
export async function spawnDaemon(opts: SpawnDaemonOptions): Promise<SpawnDaemonResult> {
  const { paths, log } = opts;
  ensureDir(paths.symphony);
  const logFile = paths.daemonLog;
  const fd = openSync(logFile, 'a');
  let child;
  try {
    child = spawn(process.execPath, [...daemonExecArgv(), opts.cliEntry, '__daemon', '--run-id', opts.runId, ...opts.childArgs], {
      cwd: paths.root,
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      env: { ...process.env, ...(opts.env ?? {}), SYMPHONY_PREFLIGHT_DONE: '1' },
    });
  } finally {
    closeSync(fd);
  }
  if (child.pid === undefined) throw new UsageError('could not spawn symphony daemon', 1);
  child.unref();
  const pid = child.pid;
  const ackTimeout = opts.ackTimeoutMs ?? Number(process.env.SYMPHONY_ACK_TIMEOUT_MS ?? 5000);
  const deadline = Date.now() + Math.max(100, ackTimeout);
  let exited: number | null = null;
  child.once('exit', (code) => { exited = code ?? 1; });

  const store = openStore(paths);
  try {
    while (Date.now() < deadline) {
      const run = store.getRun(opts.runId);
      if (run && run.pid === pid && run.heartbeat_at) {
        log.info(`symphony daemon started (pid ${pid}, run ${opts.runId}); log → ${logFile}`);
        return { runId: opts.runId, pid, logFile };
      }
      if (exited !== null) {
        const tail = readLogTail(logFile);
        const code = exited === 4 ? 4 : 1;
        throw new UsageError(`symphony daemon exited before acknowledging startup (exit ${exited}).\n${tail ? `daemon.log:\n${tail}` : `see ${logFile}`}`, code);
      }
      await sleep(50);
    }
    const tail = readLogTail(logFile);
    try { killProcessTree(pid); } catch { /* ignore */ }
    throw new UsageError(`symphony daemon did not acknowledge startup within ${ackTimeout}ms; see ${logFile}${tail ? `\n${tail}` : ''}`, 1);
  } finally {
    store.close();
  }
}

const TERMINAL_RUN_STATUSES = new Set(['done', 'paused', 'halted', 'stopped', 'error']);

/** Wait until a run reaches a terminal status; returns the daemon's exact exit code. */
export async function waitForRun(paths: Paths, runId: string, opts: { pollMs?: number; log?: Logger } = {}): Promise<number> {
  const store = openStore(paths);
  try {
    for (;;) {
      const run = store.getRun(runId);
      if (run && TERMINAL_RUN_STATUSES.has(run.status)) {
        return run.exit_code ?? (run.status === 'done' || run.status === 'paused' ? 0 : run.status === 'halted' ? 3 : run.status === 'error' ? 1 : 0);
      }
      if (run && !TERMINAL_RUN_STATUSES.has(run.status)) {
        const lock = readDaemonLock(paths);
        const runPidDead = !pidAlive(run.pid);
        const lockGone = !lock;
        const lockPidDead = lock !== undefined && !pidAlive(lock.pid);
        // A crashed daemon can leave its lock file behind (with a dead PID) or vanish. Both mean
        // the run can never finalize itself, so `--wait` must not hang forever.
        if (runPidDead || lockGone || lockPidDead) {
          // Re-read before declaring a crash: the daemon may have finalized and released its lock
          // between the first status read and the lock/PID probe.
          const latest = store.getRun(runId);
          if (latest && TERMINAL_RUN_STATUSES.has(latest.status)) {
            return latest.exit_code ?? (latest.status === 'done' || latest.status === 'paused' ? 0 : latest.status === 'halted' ? 3 : latest.status === 'error' ? 1 : 0);
          }
          store.updateRun(runId, { status: 'error', halt_category: 'daemon_crash', halt_reason: 'daemon exited without finalizing run', ended_at: nowIso(), exit_code: 1 });
          store.addEvent({
            runId,
            taskSet: run.task_set,
            type: 'error',
            level: 'error',
            message: `daemon crash detected while waiting for run ${runId} (pid ${run.pid}, lock ${lock ? `pid ${lock.pid}` : 'missing'})`,
          });
          return 1;
        }
      }
      await sleep(opts.pollMs ?? 100);
    }
  } finally {
    store.close();
  }
}

export async function startCommand(paths: Paths, forwarded: string[], log: Logger, cliEntry?: string): Promise<number> {
  // Thin alias for `symphony run --detach`.
  const entry = cliEntry ?? process.argv[1];
  const { config } = loadConfig(paths, {});
  runPreflight({ paths, config, log });
  const runId = newRunId();
  const args = forwarded.filter((a) => a !== 'run' && a !== 'start' && a !== '--detach' && a !== '--no-tui');
  const res = await spawnDaemon({ paths, cliEntry: entry, childArgs: args, runId, log });
  log.info(`run ${res.runId} · attach: symphony attach · stop: symphony stop`);
  return 0;
}

/** Last resort for explicit force requests when synchronous work starves the poller.
 * Never follow the lock to a newer run or terminate an in-process caller. */
export async function forceStopFallback(paths: Paths, runId: string, pid: number, waitMs: number, log?: Logger): Promise<void> {
  if (pid === process.pid) return;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const owner = readDaemonLock(paths);
    if (owner?.runId !== runId || owner.pid !== pid || !pidAlive(pid)) return;
    if (Date.now() >= deadline) break;
    await sleep(50);
  }
  log?.warn(`daemon pid ${pid} still alive after force_stop; terminating process tree`);
  killProcessTree(pid);
  const shutdown = Date.now() + 3000;
  while (pidAlive(pid) && Date.now() < shutdown) await sleep(50);
  if (pidAlive(pid)) throw new UsageError('Could not confirm force stop of daemon pid ' + pid, 1);
}

/** `symphony stop`: graceful pause at next boundary (default), `--wrap-up`, or `--force`. */
export async function stopCommand(paths: Paths, log: Logger, opts: { wrapUp?: boolean; force?: boolean } = {}): Promise<number> {
  const lock = readDaemonLock(paths);
  if (!lock || !pidAlive(lock.pid)) {
    log.info('no running symphony daemon');
    return 0;
  }
  const store = openStore(paths);
  try {
    const action = opts.force ? 'force_stop' : opts.wrapUp ? 'wrap_up' : 'stop';
    const row = store.enqueueControl({ targetRunId: lock.runId, taskSet: lock.taskSet, action });
    log.info(`queued ${action} for run ${lock.runId} (pid ${lock.pid}) [control #${row.id}]`);
    // Wait briefly for the daemon to process the command and ack it.
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const latest = store.db.prepare('SELECT status, response_msg FROM control_queue WHERE id=? AND target_run_id=?')
        .get(row.id, lock.runId);
      if (latest?.status === 'error' || latest?.status === 'expired') {
        log.warn(String(latest.response_msg ?? 'Stop request expired'));
        return 1;
      }
      if (latest?.status === 'done' || readDaemonLock(paths)?.runId !== lock.runId) break;
      await sleep(50);
    }
    if (opts.force) await forceStopFallback(paths, lock.runId, lock.pid, 500, log);
    return 0;
  } finally {
    store.close();
  }
}

export interface RunCliOptions {
  paths: Paths;
  config: Config;
  cli?: CliOverrides;
  flags?: RalphFlags;
  log: Logger;
  cliEntry: string;
  childArgs: string[];
  detach?: boolean;
  wait?: boolean;
  noTui?: boolean;
  foreground?: boolean;
  taskSet?: string;
  /** Called for TTY attach; supplied by CLI to avoid a daemon↔tui cycle. */
  attachTui?: (runId: string) => Promise<number>;
}

/** `symphony run`: always headless daemon; attach, wait, or detach without killing sessions. */
export async function runCommand(opts: RunCliOptions): Promise<number> {
  const { paths, config, log } = opts;
  runPreflight({ paths, config, cli: opts.cli, taskSet: opts.taskSet, log });
  const runId = newRunId();
  if (opts.foreground) {
    return runDaemon({ paths, config, cli: opts.cli, flags: opts.flags, runId, taskSet: opts.taskSet, log, foreground: true });
  }
  const res = await spawnDaemon({ paths, cliEntry: opts.cliEntry, childArgs: opts.childArgs, runId, log,
    ...(config.execution.profile !== 'standard'?{ackTimeoutMs:30000}:{}) });
  if (opts.wait) {
    return waitForRun(paths, res.runId, { log });
  }
  const interactive = process.stdout.isTTY === true && process.stdin.isTTY === true;
  if (interactive && !opts.detach && !opts.noTui && config.ui.tui) {
    if (opts.attachTui) return opts.attachTui(res.runId);
  }
  log.info(`run ${res.runId} · pid ${res.pid}`);
  log.info(`attach: symphony attach    stop: symphony stop    log: ${res.logFile}`);
  return 0;
}

export function daemonStatus(paths: Paths): { lock?: ReturnType<typeof readDaemonLock>; alive: boolean } {
  const lock = readDaemonLock(paths);
  return { lock, alive: lock ? pidAlive(lock.pid) : false };
}

export { newRunId };
