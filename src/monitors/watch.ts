import {promptNotes} from '../ralph/context.js';
import type { AdvisorSessionRunner } from '../advisor/index.js';
import { OperatorStop } from '../quit.js';
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import type { SymphonyStore } from '../store/index.js';
import { nowIso, squash } from '../util.js';

export const CRITICAL_WATCH_EVENTS = new Set([
  'error',
  'halt',
  'blocked',
  'timeout_check_kill',
  'repeated_failure',
  'pivot',
  'goal_stop_rejected',
  'goals_changed',
  'protected_docs_modified',
]);

/** Whether a SQLite event type/message is a critical watch trigger. */
export function isCriticalWatchEvent(type: string, message = ''): boolean {
  if (CRITICAL_WATCH_EVENTS.has(type)) return true;
  if (type === 'timeout_check' && /kill_and_rerun|\bkill(ed)?\b|block/i.test(message)) return true;
  if (type === 'pivot') return true;
  if (type === 'error' || type === 'halt') return true;
  return false;
}

export interface WatchMonitorOptions {
  manualOnly?: () => boolean;
  intervalMin: number;
  eventCooldownMin: number;
  onDigest: (reason: 'interval' | 'critical' | 'manual', trigger?: { type: string; message: string }) => Promise<void> | void;
  /** Injectable clock for tests. */
  now?: () => number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}

/**
 * Event-driven + hourly watch scheduler: critical events fire immediately subject to a cooldown
 * debounce; otherwise a holistic digest runs every `intervalMin` (default 60).
 */
export class WatchMonitor {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private lastDigestAt = 0;
  private lastCriticalAt = 0;
  private readonly now: () => number;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;
  private running = false;
  private pendingCritical: { type: string; message: string } | undefined;
  private active: Promise<void> | undefined;

  constructor(private readonly opts: WatchMonitorOptions) {
    this.now = opts.now ?? Date.now;
    this.setTimeoutFn = opts.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = opts.clearTimeoutFn ?? clearTimeout;
  }

  get isRunning(): boolean { return this.running; }
  get lastDigestMs(): number { return this.lastDigestAt; }

  start(): void {
    this.stop();
    this.stopped = false;
    this.lastDigestAt = this.now();
    this.armInterval();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) { this.clearTimeoutFn(this.timer); this.timer = undefined; }
  }

  /** Wait for any in-flight digest to finish before callers close the datastore. */
  async drain(): Promise<void> {
    while (this.active) {
      const current = this.active;
      await current;
      if (this.active === current) this.active = undefined;
    }
  }

  private armInterval(): void {
    if (this.stopped) return;
    if (this.timer) this.clearTimeoutFn(this.timer);
    this.timer = this.setTimeoutFn(() => {
      this.timer = undefined;
      void this.fire('interval').finally(() => this.armInterval());
    }, Math.max(1000, this.opts.intervalMin * 60_000));
    (this.timer as { unref?: () => void })?.unref?.();
  }

  /** Feed an event; critical events trigger an immediate digest when the cooldown has elapsed. */
  async onEvent(type: string, message = ''): Promise<boolean> {
    if (this.stopped || this.opts.manualOnly?.()) return false;
    if (!isCriticalWatchEvent(type, message)) return false;
    const now = this.now();
    const cooldownMs = Math.max(0, this.opts.eventCooldownMin * 60_000);
    if (now - this.lastCriticalAt < cooldownMs) {
      this.pendingCritical = { type, message };
      return false;
    }
    this.lastCriticalAt = now;
    await this.fire('critical', { type, message });
    return true;
  }

  /** Trigger a digest now (watch_now control action / `w` key). */
  async triggerNow(reason: 'manual' = 'manual'): Promise<void> {
    await this.fire(reason);
  }

  private fire(reason: 'interval' | 'critical' | 'manual', trigger?: { type: string; message: string }): Promise<void> {
    if (this.running || (reason!=='manual' && this.opts.manualOnly?.())) return Promise.resolve();
    this.running = true;
    const work = (async () => {
      try {
        await this.opts.onDigest(reason, trigger);
        this.lastDigestAt = this.now();
        this.pendingCritical = undefined;
      } finally {
        this.running = false;
      }
    })();
    // Keep drain() waitable without letting a failed digest become an unhandled rejection.
    this.active = work.catch(() => {});
    return this.active;
  }
}

export interface WatchContextInput {
  store: SymphonyStore;
  runId?: string;
  taskSet?: string;
  now?: Date;
}

/** Query SQLite for the holistic read-only watch digest context. */
export function buildWatchContext(input: WatchContextInput): string {
  const { store } = input;
  const taskSet = input.taskSet ?? 'default';
  const now = input.now ?? new Date();
  const lines: string[] = [];
  const run = input.runId ? store.getRun(input.runId) : store.latestRun();
  if (run) {
    lines.push(`Run ${run.id} · mode ${run.mode ?? 'roadmap'} · status ${run.status} · started ${run.started_at} · heartbeat ${run.heartbeat_at} · cost $${Number(run.total_cost_usd ?? 0).toFixed(4)}`);
    if (run.halt_category || run.halt_reason) lines.push(`Halt: ${run.halt_category ?? ''} ${run.halt_reason ?? ''}`.trim());
  }
  const modeScope = run?.mode === 'goals' ? 'goals' : 'roadmap';
  const tasks = store.displayTasks(taskSet,modeScope).filter(t=>t.status!=='superseded');
  const completed = tasks.filter((t) => ['done', 'accepted'].includes(t.status));
  const active = tasks.filter((t) => ['running', 'advising', 'verifying', 'reviewing', 'finalizing'].includes(t.status));
  const blocked = tasks.filter((t) => t.status === 'blocked' || t.status === 'failed');
  lines.push(`Tasks (${modeScope}): ${completed.length} done · ${active.length} active · ${blocked.length} blocked/failed (of ${tasks.length})`);

  if (modeScope === 'goals') {
    const goals = store.listGoals(taskSet);
    const must = goals.filter((g) => g.priority === 'must');
    const mustMet = must.filter((g) => g.status === 'met').length;
    lines.push(`Goals: ${goals.filter((g) => g.status === 'met').length}/${goals.length} met (must ${mustMet}/${must.length})`);
    for (const g of goals) {
      lines.push(`  ${g.id} [${g.priority}] ${g.status} — ${g.title}`);
    }
    const latestGap = store.latestGapAssessment(taskSet, run?.id);
    if (latestGap) {
      lines.push(`Latest Gap Analysis #${latestGap.assessment_num}: ${latestGap.decision} — ${squash(latestGap.rationale, 200)}`);
    }
    const openFindings = store.listReviewFindings({ taskSet, status: 'open', excludePreferences:true });
    if (openFindings.length) {
      lines.push(`Open review findings (${openFindings.length}):`);
      for (const f of openFindings.slice(0, 8)) {
        lines.push(`  [${f.severity}/${f.pass_kind}] ${f.finding_key}: ${f.title}`);
      }
    }
  }
  for (const t of active) {
    const elapsedMin = Math.max(0, Math.round((now.getTime() - Date.parse(t.updated_at || t.created_at)) / 60_000));
    lines.push(`  active ${t.id} (${t.assigned_role ?? 'default'}) — ${t.title} · ${elapsedMin}m since update · attempts ${t.attempts} · timeout kills ${t.timeout_kills}`);
  }
  for (const t of blocked) lines.push(`  ${t.status} ${t.id} — ${t.title}${t.summary ? `: ${squash(t.summary, 160)}` : ''}`);

  const decisions = store.listDecisions({ taskSet, limit: 20 });
  const pivots = decisions.filter((d) => d.kind === 'pivot' || d.kind === 'task_reorder' || d.kind === 'scope_change');
  lines.push('', `Decisions & pivots (${decisions.length}):`);
  for (const d of decisions.slice(0, 12)) lines.push(`  [${d.kind}] ${d.task_id ? `${d.task_id}: ` : ''}${d.summary}${d.rationale ? ` — ${squash(d.rationale, 160)}` : ''}`);
  if (pivots.length) lines.push(`Unexpected/major pivots: ${pivots.length}`);

  const notes = promptNotes(store.listNotes({ taskSet, modeScope, limit: 60 })).filter((n) => n.importance >= 3 || n.category === 'timeout_diagnosis' || n.category === 'blocker' || n.category === 'gotcha');
  lines.push('', `Critical notes (${notes.length}):`);
  for (const n of notes.slice(0, 12)) lines.push(`  [${n.category}] ${n.task_id ? `${n.task_id}: ` : ''}${n.title} — ${squash(n.content, 200)}`);

  const events = store.listEvents({ runId: input.runId, limit: 300 });
  const errors = events.filter((e) => e.level === 'error' || e.type === 'error' || e.type === 'halt' || e.type === 'timeout_check');
  lines.push('', `Recent critical events (${errors.length}):`);
  for (const e of errors.slice(-15)) lines.push(`  ${e.created_at} [${e.type}] ${squash(e.message, 220)}`);

  // Role-level cost burn from sessions.
  const sessions = store.listSessions({ runId: input.runId, taskSet });
  const byRole = new Map<string, { cost: number; count: number }>();
  for (const s of sessions) {
    const key = s.role ?? s.kind;
    const cur = byRole.get(key) ?? { cost: 0, count: 0 };
    cur.cost += Number(s.cost_usd ?? 0);
    cur.count += 1;
    byRole.set(key, cur);
  }
  lines.push('', 'Role-level cost attribution:');
  if (!byRole.size) lines.push('  (no sessions yet)');
  for (const [role, v] of [...byRole.entries()].sort((a, b) => b[1].cost - a[1].cost)) {
    lines.push(`  ${role}: $${v.cost.toFixed(4)} across ${v.count} session${v.count === 1 ? '' : 's'}`);
  }
  return lines.join('\n');
}

/** Run a read-only holistic watch digest and persist the summary as a `watch` event. */
export async function runWatchDigest(opts: {
  store: SymphonyStore;
  config: Config;
  runId?: string;
  taskSet?: string;
  reason: 'interval' | 'critical' | 'manual';
  trigger?: { type: string; message: string };
  runSession: AdvisorSessionRunner;
  log?: Logger;
}): Promise<string> {
  const context = buildWatchContext({ store: opts.store, runId: opts.runId, taskSet: opts.taskSet });
  const prompt = [
    'You are the read-only Watch monitor acting as a principal engineer.',
    `Digest reason: ${opts.reason}${opts.trigger ? ` (${opts.trigger.type}: ${opts.trigger.message})` : ''}`,
    `SQLite operational snapshot:\n${context}`,
    'Summarize momentum, long-running complex task health/trajectory, unexpected pivots and rationale, and immediate risks. Be concise and concrete. Do not modify files.',
  ].join('\n\n');
  let summary = '';
  try {
    const res = await opts.runSession({
      kind: 'watch',
      role: opts.config.watch.role,
      prompt,
      taskId: 'watch',
      timeoutMin: opts.config.watch.timeoutMin,
    });
    summary = res.ok ? res.text.trim() : `watch session failed: ${res.error ?? 'unknown error'}`;
  } catch (e) {
    if (e instanceof OperatorStop) return e.message;
    summary = `watch session failed: ${(e as Error).message}`;
  }
  if (!summary) summary = 'watch digest returned no summary';
  opts.store.addEvent({
    runId: opts.runId ?? null,
    taskSet: opts.taskSet ?? 'default',
    type: 'watch',
    level: 'info',
    message: summary,
    payload: { reason: opts.reason, trigger: opts.trigger ?? null },
    createdAt: nowIso(),
  });
  if (opts.config.slack.enabled) {
    try {
      const { notifySlack } = await import('../slack.js');
      await notifySlack(opts.config.slack, {
        event: 'watch',
        title: `Watch digest (${opts.reason})`,
        lines: [summary],
      }, {}, (m) => opts.log?.warn(m));
    } catch (e) {
      opts.log?.warn(`slack watch digest failed: ${(e as Error).message}`);
    }
  }
  opts.log?.info(`watch digest (${opts.reason}): ${squash(summary, 200)}`);
  return summary;
}
