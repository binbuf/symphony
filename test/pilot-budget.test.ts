import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULTS, resolveSession } from '../src/config.js';
import { openMemoryStore } from '../src/store/index.js';
import { runVerify } from '../src/verify.js';
import { tempDir } from './helpers.js';
import { pilotChecks } from '../src/pilot/profile.js';
import { resolvePaths } from '../src/paths.js';

function setup() {
  const cfg = structuredClone(DEFAULTS);
  Object.assign(cfg.limits, { maxCostUsdPerRun: 5, maxSessionsPerRun: 3, maxMinutesPerRun: 120 });
  cfg.flex.maxWaitMin = 2;
  const store = openMemoryStore();
  const row = store.prepareWorkspace({ id: 'c'.repeat(32), taskSet: 'pilot', ownerRoot: process.cwd(),
    commonGitDir: join(process.cwd(), '.git'), workspacesDir: join(process.cwd(), 'private'), baseSha: 'a'.repeat(40) });
  for (const id of ['one','two']) store.createRun({ id, taskSet: 'pilot', mode: 'goals', pid: process.pid, workspaceId: row.id });
  const clock = { now: Date.now(), tick: 0, utc() { return this.now; }, mono() { return this.tick; },
    advance(min: number) { this.now += min * 60000; this.tick += min * 60000; } };
  const spec = (provider: string, budgetUsd?: number) => resolveSession(cfg, {cli: {provider, model: 'fixture', budgetUsd}, env: {}}).spec;
  return { cfg, store, clock, spec, id: row.id };
}

test('pilot rejects zero per-call budget even through direct doctor API', () => {
  const checks = pilotChecks(resolvePaths(tempDir()), DEFAULTS, 'goals', 'pilot', {provider:'fake', budgetUsd: 0});
  assert.ok(checks.some(c => c.level === 'fail' && c.detail.includes('--budget')));
});

test('pilot reserves sessions and USD atomically, single-flights reporting-only and charges overshoot', async t => {
  const { startBudget } = await import('../src/pilot/budget.js');
  const {cfg,store,clock,spec,id} = setup();
  t.after(() => store.close());
  const b = startBudget(store, id, 'one', cfg, clock);
  assert.throws(() => b.reserve('zero', spec('claude', 0)), /budget/);
  assert.equal(b.reserve('A', spec('claude', 2)), 2);
  assert.equal(b.reserve('B', spec('opencode')), undefined);
  assert.throws(() => b.reserve('C', spec('claude')), /USD|flight/);
  assert.throws(() => b.pause(), /unsettled|active/);
  b.settle('A', 1);
  assert.throws(() => b.reserve('D', spec('claude')), /flight/);
  b.settle('B', 6);
  assert.throws(() => b.settle('B', 0), /settled/);
  assert.equal(b.summary().spentUsd, 7);
  assert.throws(() => b.reserve('E', spec('claude')), /USD/);
  b.pause();
  assert.throws(() => startBudget(store, id, 'two', {...cfg, limits: {...cfg.limits,maxCostUsdPerRun:10}},clock), /policy/);
});

test('pilot unmetered acknowledgement, restart, last slot, overnight pause and monotonic deadline', async t => {
  const { startBudget } = await import('../src/pilot/budget.js');
  const {cfg,store,clock,spec,id} = setup();
  t.after(() => store.close());
  cfg.limits.acknowledgeUnmeteredRoutes = [{ provider: 'codex', model: 'fixture' }];
  const b = startBudget(store, id, 'one', cfg, clock);
  assert.throws(() => b.reserve('bad', {...spec('codex'), model: 'other'}), /acknowledge/);
  b.reserve('a', spec('codex'));
  b.reserve('b', spec('codex'));
  clock.advance(40);
  b.settle('a', undefined);
  b.settle('b', undefined);
  b.pause();
  clock.advance(600);
  const next = startBudget(store, id, 'two', cfg, clock);
  assert.equal(next.remainingMs(), 80 * 60000);
  assert.equal(next.summary().unknown, 2);
  next.reserve('last', spec('codex'));
  assert.throws(() => next.reserve('extra', spec('codex')), /session/);
  next.settle('last', undefined);
  clock.advance(81);
  assert.throws(() => next.deadline(1), /active time/);
});

test('pilot unresolved USD survives crash, clock rollback blocks recovery, TTL continues across pauses', async t => {
  const { startBudget, recoverBudget } = await import('../src/pilot/budget.js');
  const {cfg,store,clock,spec,id} = setup();
  t.after(() => store.close());
  const b = startBudget(store, id, 'one', cfg, clock);
  b.reserve('a', spec('claude'));
  clock.advance(2);
  b.heartbeat();
  clock.advance(-1);
  assert.throws(() => recoverBudget(store, id, clock), /rollback/);
  clock.advance(5);
  recoverBudget(store, id, clock);
  recoverBudget(store, id, clock);
  const r = startBudget(store, id, 'two', cfg, clock);
  assert.equal(r.remainingMs(), 114 * 60000);
  assert.throws(() => r.reserve('b', spec('claude')), /USD|reconciliation/);
  assert.throws(() => r.settle('a', undefined), /report/);
  assert.equal(r.summary().reservedUsd, 5);
  store.db.prepare('UPDATE workspaces SET expires_at=? WHERE id=?').run(new Date(clock.now+5000).toISOString(), id);
  assert.equal(r.deadline(60000), 5000);
  clock.advance(1);
  assert.throws(() => r.deadline(60000), /expired/);
});

test('pilot holds partial reservations on missing reports, recovery and cap violations', async t => {
  const { startBudget, recoverBudget } = await import('../src/pilot/budget.js');
  const {cfg,store,clock,spec,id} = setup();
  t.after(() => store.close());
  const b = startBudget(store, id, 'one', cfg, clock);
  b.reserve('partial', spec('claude', 1));
  assert.throws(() => b.settle('partial', NaN), /report/);
  assert.throws(() => b.reserve('missing', spec('opencode')), /reconciliation/);
  b.settle('partial', 0.5);
  b.reserve('interrupted', spec('claude', 1));
  recoverBudget(store,id,clock);
  const next = startBudget(store,id,'two',cfg,clock);
  assert.throws(() => next.reserve('again',spec('claude')), /reconciliation/);
  assert.throws(() => next.settle('interrupted',1.5), /exceeded/);
  assert.equal(next.summary().spentUsd,2);
  assert.throws(() => next.reserve('oops',spec('claude')), /exceeded/);
});

test('pilot enforces strict caps, concurrent last slot and flex expiry', async t => {
  const { startBudget } = await import('../src/pilot/budget.js');
  const {cfg,store,clock,spec,id} = setup();
  t.after(() => store.close());
  cfg.limits.strictPerCallBudget = true;
  cfg.limits.maxSessionsPerRun = 1;
  const b = startBudget(store,id,'one',cfg,clock);
  assert.throws(() => b.reserve('bad',spec('opencode')), /strict/);
  const requests = await Promise.allSettled(['a','b'].map(async key => b.reserve(key,spec('claude',1))));
  assert.deepEqual(requests.map(r => r.status), ['fulfilled','rejected']);
  const wait = b.wait(10);
  clock.advance(121);
  await assert.rejects(wait, /active time/);
});

test('pilot verify uses only replacement environment, isolated home and temp, and waits for abort', async t => {
  const { childEnvironment } = await import('../src/pilot/environment.js');
  const root = tempDir();
  const key = 'SYMPHONY_TEST_AMBIENT_CANARY';
  process.env[key] = 'never-copy';
  t.after(() => { delete process.env[key]; });
  const env = childEnvironment(join(root, 'scratch'), {...process.env, Node_Options:'--bad', Git_Dir:'foreign'});
  assert.equal(Object.keys(env).some(k => /node_options|git_dir|ambient_canary/i.test(k)), false);
  writeFileSync(join(root,'check.cjs'), 'console.log(JSON.stringify([process.env.SYMPHONY_TEST_AMBIENT_CANARY,require("os").homedir(), require("os").tmpdir()]))');
  const r = await runVerify(root,'node check.cjs',10000,undefined,{replacementEnv: env});
  assert.equal(r.ok,true,r.output);
  assert.deepEqual(JSON.parse(r.output),[null,env.HOME,env.TEMP]);
  const abort = new AbortController();
  const result = runVerify(root,'node -e "setTimeout(()=>{},30000)"',20000,undefined,{replacementEnv:env,signal:abort.signal});
  setTimeout(()=>abort.abort(),150);
  const end = await result;
  assert.match(end.output,/aborted/);
  assert.equal(end.shutdownError, undefined);
});
