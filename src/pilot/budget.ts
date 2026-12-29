import { RunCeilingError } from '../agent-session.js';
import type { Config, SessionSpec } from '../config.js';
import { getProvider } from '../providers/index.js';
import type { SymphonyStore } from '../store/index.js';
import { sleep } from '../util.js';
import { spendPolicy } from './profile.js';

interface Clock { utc(): number; mono(): number }
const realClock: Clock = { utc: Date.now, mono: () => performance.now() };
const iso = (ms: number) => new Date(ms).toISOString();
function check(value: unknown, reason: string): asserts value {
  if (!value) throw new RunCeilingError(reason);
}

export function usage(store: SymphonyStore, id: string) {
  const row = store.db.prepare(`SELECT COUNT(*) sessions, COALESCE(SUM(cost_usd),0) spentUsd,
      COALESCE(SUM(CASE WHEN settled=0 THEN reserved_usd ELSE 0 END),0) reservedUsd,
      COUNT(*) FILTER (WHERE settled=0) pending,
      COUNT(*) FILTER (WHERE settled=0 AND policy='reporting-only') reporting,
      COUNT(*) FILTER (WHERE settled=1 AND cost_usd IS NULL) unknown
    FROM pilot_reservations WHERE workspace_id=?`).get(id);
  return row as Record<'sessions'|'spentUsd'|'reservedUsd'|'pending'|'reporting'|'unknown',number>;
}

function state(store: SymphonyStore, id: string) {
  const row = store.db.prepare(`SELECT active_elapsed_ms, active_run, heartbeat_at, budget_policy, expires_at
    FROM workspaces WHERE id=?`).get(id);
  check(row, 'No workspace budget');
  return row as {active_elapsed_ms:number; active_run:string|null; heartbeat_at:string|null; budget_policy:string|null; expires_at:string|null};
}

/** Called only after confirming process-tree shutdown. Unsettled spend stays held. */
export function recoverBudget(store: SymphonyStore, id: string, clock = realClock) {
  store.transaction(() => {
    const row = state(store, id);
    if (!row.active_run) return;
    const now = clock.utc();
    const elapsed = now - Date.parse(row.heartbeat_at ?? '');
    check(elapsed >= 0, 'Clock rollback or missing active heartbeat');
    store.db.prepare("UPDATE pilot_reservations SET unresolved=1 WHERE workspace_id=? AND settled=0 AND policy!='unmetered'").run(id);
    store.db.prepare("UPDATE pilot_reservations SET settled=1 WHERE workspace_id=? AND settled=0 AND policy='unmetered'").run(id);
    store.db.prepare(`UPDATE workspaces SET active_elapsed_ms=active_elapsed_ms+?, active_since=NULL,
      active_run=NULL, heartbeat_at=? WHERE id=?`).run(elapsed, iso(now), id);
  });
}

export type PilotBudget = ReturnType<typeof startBudget>;

export function startBudget(store: SymphonyStore, id: string, run: string, config: Config, clock = realClock, maxCost?: number) {
  const { limits, flex, retry, verify, ralph, goals, halt } = structuredClone(config);
  const usd = Math.min(limits.maxCostUsdPerRun, maxCost ?? Infinity);
  const policy = JSON.stringify({limits, flex, retry, verify, ralph, goals, halt, usd,
    models: config.models, providers: config.providers, advisor: config.advisor, timeout: config.timeoutCheck, watch: config.watch});
  const allowance = Math.floor(limits.maxMinutesPerRun * 60000);
  check(Number.isSafeInteger(allowance) && allowance > 0 && Number.isSafeInteger(limits.maxSessionsPerRun) &&
    limits.maxSessionsPerRun > 0 && Number.isFinite(flex.maxWaitMin) && flex.maxWaitMin > 0,
    'Missing finite session, active time or flex limit');
  const initial = store.transaction(() => {
    const row = state(store, id);
    check(store.getRun(run)?.workspace_id === id, 'Invalid run for workspace budget');
    check(!row.active_run, 'Unclosed active interval needs confirmed shutdown');
    check(!row.budget_policy || row.budget_policy === policy, 'Workspace budget policy changed');
    const now = clock.utc();
    check(!row.heartbeat_at || now >= Date.parse(row.heartbeat_at), 'Clock rollback');
    check(!row.expires_at || Date.parse(row.expires_at) > now, 'Workspace expired');
    check(row.active_elapsed_ms < allowance, 'Workspace active time exhausted');
    store.db.prepare('UPDATE workspaces SET active_run=?,active_since=?,heartbeat_at=?,budget_policy=? WHERE id=?')
      .run(run, iso(now), iso(now), policy, id);
    return row.active_elapsed_ms;
  });
  const start = clock.mono();
  const elapsed = () => initial + Math.ceil(clock.mono() - start);
  const live = () => {
    const row = state(store, id);
    check(row.active_run === run, 'Inactive workspace budget');
    check(clock.utc() >= Date.parse(row.heartbeat_at!), 'Clock rollback');
    return row;
  };
  const remainingMs = () => {
    const row = live();
    const ttl = row.expires_at ? Date.parse(row.expires_at) - clock.utc() : Infinity;
    check(ttl > 0, 'Workspace expired');
    return Math.max(0, Math.min(ttl, allowance - elapsed()));
  };
  const deadline = (requested: number) => {
    const ms = Math.floor(Math.min(requested, remainingMs(), 2147483647));
    check(ms > 0, 'Workspace active time exhausted');
    return ms;
  };
  function heartbeat() {
    const row = live();
    const total = elapsed();
    check(total >= row.active_elapsed_ms, 'Monotonic clock rollback');
    store.db.prepare('UPDATE workspaces SET active_elapsed_ms=?,heartbeat_at=? WHERE id=? AND active_run=?')
      .run(total, iso(clock.utc()), id, run);
  }
  const summary = () => usage(store, id);
  return {
    remainingMs, deadline, heartbeat, summary, runId: run,
    async wait(ms: number, signal?: AbortSignal) {
      await sleep(deadline(Math.max(1,ms)), signal);
      deadline(1);
    },
    pause() {
      store.transaction(() => {
        heartbeat();
        check(!summary().pending, 'Cannot pause with unsettled sessions');
        check(!store.db.prepare("SELECT 1 FROM pilot_attempts WHERE workspace_id=? AND status='running'").get(id),
          'Cannot pause with active checks');
        store.db.prepare('UPDATE workspaces SET active_run=NULL,active_since=NULL WHERE id=?').run(id);
      });
    },
    reserve(session: string, spec: SessionSpec, task?: string, kind?: string) {
      return store.transaction(() => {
        heartbeat();
        check(Number.isFinite(spec.timeoutMin), 'Missing finite session timeout');
        deadline(spec.timeoutMin * 60000);
        const route = spendPolicy(getProvider(spec.providerName));
        const used = summary();
        check(used.sessions < limits.maxSessionsPerRun, 'Workspace session limit reached');
        if (task && ['execution','verify_repair','nudge'].includes(kind ?? '')) {
          const sessions = store.db.prepare(`SELECT kind FROM pilot_reservations WHERE workspace_id=? AND task_id=?
            AND kind IN ('execution','verify_repair','nudge')`).all(id, task);
          check(sessions.length < ralph.maxSessionsPerTask, 'Workspace task session limit reached');
          if (kind === 'verify_repair') check(sessions.filter(s => s.kind === kind).length < verify.repairAttempts,
            'Workspace task repair limit reached');
        }
        check(!limits.strictPerCallBudget || route === 'capped', 'strictPerCallBudget requires capped provider');
        check(spec.budgetUsd === undefined || (Number.isFinite(spec.budgetUsd) && spec.budgetUsd > 0), 'Invalid --budget');
        let amount = 0;
        if (route === 'unmetered') {
          check(limits.acknowledgeUnmeteredRoutes.some(r => r.provider === spec.providerName && r.model === spec.model &&
            r.variant === spec.variant), 'Unmetered route requires acknowledgement');
        } else {
          check(!store.db.prepare('SELECT 1 FROM pilot_reservations WHERE workspace_id=? AND unresolved=1 LIMIT 1').get(id),
            'Unresolved USD reservation requires reconciliation');
          check(!store.db.prepare("SELECT 1 FROM pilot_reservations WHERE workspace_id=? AND policy='capped' AND cost_usd>reserved_usd LIMIT 1").get(id),
            'Provider exceeded reserved USD cap');
          check(!used.reporting, 'Reporting-only USD reservation in flight');
          const available = usd - used.spentUsd - used.reservedUsd;
          check(Number.isFinite(available) && available > 0, 'No remaining USD or outstanding reservation needs reconciliation');
          amount = route === 'capped' ? Math.min(available, spec.budgetUsd ?? Infinity) : available;
        }
        store.db.prepare(`INSERT INTO pilot_reservations(session_id,workspace_id,run_id,provider,policy,reserved_usd,created_at,task_id,kind)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(session, id, run, spec.providerName, route, amount, iso(clock.utc()),task ?? null,kind ?? null);
        return route === 'capped' ? amount : undefined;
      });
    },
    settle(session: string, actual?: number) {
      const result = store.transaction(() => {
        const res = store.db.prepare('SELECT * FROM pilot_reservations WHERE session_id=? AND workspace_id=? AND settled=0').get(session,id);
        check(res, 'Unknown or already settled reservation');
        if (res.policy === 'unmetered' ? actual !== undefined : actual === undefined || !Number.isFinite(actual) || actual < 0) {
          store.db.prepare('UPDATE pilot_reservations SET unresolved=1 WHERE session_id=?').run(session);
          return 'Missing or invalid cost report, reservation requires reconciliation';
        }
        store.db.prepare('UPDATE pilot_reservations SET settled=1,unresolved=0,cost_usd=? WHERE session_id=?').run(actual ?? null,session);
        if (res.policy === 'capped' && actual! > Number(res.reserved_usd)) return 'Provider exceeded reserved USD cap';
      });
      // Throw after committing the hold or actual overspend.
      if (result) throw new RunCeilingError(result);
    },
  };
}
