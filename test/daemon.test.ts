import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DEFAULTS } from '../src/config.js';
import { acquireDaemonLock, pidAlive, readDaemonLock, releaseDaemonLock } from '../src/daemon/lock.js';
import { reconcileOrphans, waitForRun } from '../src/daemon/index.js';
import { resolvePaths } from '../src/paths.js';
import { openStore } from '../src/store/index.js';
import { UsageError } from '../src/util.js';
import { main } from '../src/cli.js';
import { gitRepo, tempDir, writeFakeProject } from './helpers.js';

function deadPid(): number {
  // A freshly exited PID can already belong to another process by the daemon's liveness check.
  // This positive signed PID is above Unix PID limits and cannot be a Windows process ID.
  const pid = 0x7fffffff;
  assert.equal(pidAlive(pid), false, 'expected absent daemon PID');
  return pid;
}

test('atomic single-checkout lock: live PID with stale heartbeat is never auto-reclaimed', () => {
  const dir = tempDir('symphony-lock-');
  const paths = resolvePaths(dir);
  mkdirSync(join(dir, '.symphony'), { recursive: true });
  writeFileSync(paths.daemonLock, JSON.stringify({ runId: 'r_live', pid: process.pid, taskSet: 'default', startedAt: '2020-01-01T00:00:00Z' }));
  assert.throws(
    () => acquireDaemonLock(paths, { runId: 'r_new', pid: 999999, taskSet: 'other' }, { heartbeatAgeMs: 99_999_999 }),
    (e: unknown) => e instanceof UsageError && e.exitCode === 4 && /never auto-reclaimed/.test((e as Error).message),
  );
  const lock = readDaemonLock(paths);
  assert.equal(lock?.runId, 'r_live');
  releaseDaemonLock(paths, 'r_live');
});

test('confirmed dead PID lock is recovered through the serialized recovery lock and prior run is marked crashed', () => {
  const dir = tempDir('symphony-lock2-');
  gitRepo(dir);
  const paths = resolvePaths(dir);
  mkdirSync(join(dir, '.symphony'), { recursive: true });
  const dead = deadPid();
  writeFileSync(paths.daemonLock, JSON.stringify({ runId: 'r_dead', pid: dead, taskSet: 'default', startedAt: new Date().toISOString() }));
  const store = openStore(paths);
  store.createRun({ id: 'r_dead', pid: dead, status: 'running' });
  store.close();
  let marked = '';
  const res = acquireDaemonLock(paths, { runId: 'r_new', pid: process.pid, taskSet: 'default' }, {
    onDeadOwner: (deadLock) => {
      marked = deadLock.runId;
      const s = openStore(paths);
      s.updateRun(deadLock.runId, { status: 'error', halt_reason: 'daemon crashed', halt_category: 'daemon_crash', ended_at: new Date().toISOString(), exit_code: 1 });
      s.close();
    },
  });
  assert.equal(res.recovered?.runId, 'r_dead');
  assert.equal(marked, 'r_dead');
  assert.ok(res.staleLockFile && existsSync(res.staleLockFile));
  assert.equal(readDaemonLock(paths)?.runId, 'r_new');
  assert.equal(existsSync(paths.recoveryLock), false);
  const s = openStore(paths);
  assert.equal(s.getRun('r_dead')?.halt_reason, 'daemon crashed');
  s.close();
  releaseDaemonLock(paths, 'r_new');
});

test('two concurrent launchers recovering the same dead-PID lock serialize so exactly one owns it', async () => {
  const dir = tempDir('symphony-lock3-');
  const paths = resolvePaths(dir);
  mkdirSync(join(dir, '.symphony'), { recursive: true });
  const dead = deadPid();
  writeFileSync(paths.daemonLock, JSON.stringify({ runId: 'r_dead', pid: dead, taskSet: 'default', startedAt: new Date().toISOString() }));
  const script = join(dir, 'contend.mjs');
  const lockUrl = new URL('../src/daemon/lock.ts', import.meta.url).href;
  const pathsUrl = new URL('../src/paths.ts', import.meta.url).href;
  writeFileSync(script, `
    import { acquireDaemonLock, releaseDaemonLock } from ${JSON.stringify(lockUrl)};
    import { resolvePaths } from ${JSON.stringify(pathsUrl)};
    const id = process.argv[2];
    try {
      const res = acquireDaemonLock(resolvePaths(${JSON.stringify(dir)}), { runId: id, pid: process.pid, taskSet: 'default' });
      console.log('ACQUIRED ' + res.lock.runId);
      await new Promise(r => setTimeout(r, 1200));
      releaseDaemonLock(resolvePaths(${JSON.stringify(dir)}), id);
      process.exit(0);
    } catch (e) {
      console.error(e.message);
      process.exit(e.exitCode ?? 1);
    }
  `);
  const tsxUrl = import.meta.resolve('tsx');
  const run = (id: string) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, ['--import', tsxUrl, script, id], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('exit', (code) => resolve({ code, out, err }));
  });
  const [a, b] = await Promise.all([run('r_a'), run('r_b')]);
  const codes = [a.code, b.code].sort();
  assert.deepEqual(codes, [0, 4], `outputs: ${JSON.stringify({ a, b })}`);
  const winner = a.code === 0 ? 'r_a' : 'r_b';
  assert.match((a.code === 0 ? a.out : b.out), new RegExp(`ACQUIRED ${winner}`));
});

test('malformed or empty daemon lock fails closed as ambiguous ownership', () => {
  const dir = tempDir('symphony-lock-malformed-');
  const paths = resolvePaths(dir);
  mkdirSync(join(dir, '.symphony'), { recursive: true });
  writeFileSync(paths.daemonLock, '');
  assert.throws(
    () => acquireDaemonLock(paths, { runId: 'r_new', pid: process.pid, taskSet: 'default' }),
    (e: unknown) => e instanceof UsageError && e.exitCode === 4 && /ambiguous/i.test((e as Error).message),
  );
  assert.equal(readDaemonLock(paths), undefined);
  assert.equal(existsSync(paths.daemonLock), true, 'ambiguous lock is preserved for inspection');
  writeFileSync(paths.daemonLock, '{"runId": "partial');
  assert.throws(
    () => acquireDaemonLock(paths, { runId: 'r_new', pid: process.pid, taskSet: 'default' }),
    (e: unknown) => e instanceof UsageError && e.exitCode === 4 && /ambiguous/i.test((e as Error).message),
  );
});

test('orphan reconciliation ignores sessions owned by a live run (e.g. standalone advise)', async () => {
  const dir = tempDir('symphony-orphan-live-');
  gitRepo(dir);
  const paths = resolvePaths(dir);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  let store: ReturnType<typeof openStore> | undefined;
  try {
    assert.ok(child.pid);
    store = openStore(paths);
    store.createRun({ id: 'r_live_advise', pid: process.pid, status: 'running' });
    store.createSession({ id: 's_live', runId: 'r_live_advise', taskId: 'advise', kind: 'advisor_pre', provider: 'fake', childPid: child.pid, status: 'running' });
    const res = await reconcileOrphans(store, paths, { ...DEFAULTS, git: { ...DEFAULTS.git, checkpointMode: 'commit' } });
    assert.equal(res.sessionsInterrupted, 0);
    assert.equal(store.getSession('s_live')?.status, 'running');
    assert.equal(pidAlive(child.pid!), true, 'live run child must not be terminated');
  } finally {
    store?.close();
    if (child.pid && pidAlive(child.pid)) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  }
});

test('waitForRun detects a crashed daemon that left its lock behind', async () => {
  const dir = tempDir('symphony-wait-dead-');
  const paths = resolvePaths(dir);
  mkdirSync(paths.symphony, { recursive: true });
  const store = openStore(paths);
  const dead = deadPid();
  try {
    store.createRun({ id: 'r_crashed', pid: dead, status: 'running' });
    writeFileSync(paths.daemonLock, JSON.stringify({ runId: 'r_crashed', pid: dead, taskSet: 'default', startedAt: new Date().toISOString() }));
    const result = await Promise.race([
      waitForRun(paths, 'r_crashed', { pollMs: 10 }),
      new Promise<number>((resolve) => setTimeout(() => resolve(99), 3000)),
    ]);
    assert.equal(result, 1, 'waitForRun must not hang on a dead daemon lock');
    assert.equal(store.getRun('r_crashed')?.status, 'error');
    assert.equal(store.getRun('r_crashed')?.halt_category, 'daemon_crash');
  } finally {
    store.close();
  }
});

test('orphan reconciliation kills orphan process trees, marks sessions interrupted, and does not burn attempts', async () => {
  const dir = tempDir('symphony-orphan-');
  gitRepo(dir);
  const paths = resolvePaths(dir);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  let store: ReturnType<typeof openStore> | undefined;
  try {
    assert.ok(child.pid);
    store = openStore(paths);
    store.createRun({ id: 'r_dead', pid: deadPid(), status: 'running' });
    store.createSession({ id: 's_orphan', runId: 'r_dead', taskId: 'T01', kind: 'execution', provider: 'fake', childPid: child.pid, status: 'running' });
    store.upsertTask({ id: 'T01', title: 'Task', status: 'running' });
    store.updateTask('T01', 'default', { attempts: 2 });
    const res = await reconcileOrphans(store, paths, { ...DEFAULTS, git: { ...DEFAULTS.git, checkpointMode: 'commit' } });
    assert.equal(res.sessionsInterrupted, 1);
    assert.equal(res.tasksReset, 1);
    assert.equal(store.getSession('s_orphan')?.status, 'interrupted');
    assert.equal((await reconcileOrphans(store, paths, DEFAULTS)).sessionsInterrupted, 0);
    const task = store.getTask('T01');
    assert.equal(task?.status, 'pending');
    assert.equal(task?.attempts, 2, 'crash recovery must not burn an attempt');
    // Wait briefly for the tree termination.
    const deadline = Date.now() + 3000;
    while (pidAlive(child.pid!) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(pidAlive(child.pid!), false);
  } finally {
    store?.close();
    if (child.pid && pidAlive(child.pid)) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  }
});

test('invalid PID and partial recovery locks preserve ambiguous ownership', () => {
  const paths = resolvePaths(tempDir('symphony-lock-invalid-'));
  mkdirSync(paths.symphony, { recursive: true });
  const next = { runId: 'next', pid: process.pid, taskSet: 'default' };
  const stale = JSON.stringify({ ...next, runId: 'old', pid: deadPid() });
  for (const pid of [0, -1, 1.25, 2147483648]) {
    const invalid = JSON.stringify({ ...next, pid });
    writeFileSync(paths.daemonLock, invalid);
    assert.throws(() => acquireDaemonLock(paths, next), { exitCode: 4 });
    assert.equal(readFileSync(paths.daemonLock, 'utf8'), invalid);
  }
  writeFileSync(paths.daemonLock, stale);
  for (const text of ['', '{"pid":', '{"pid":0}']) {
    writeFileSync(paths.recoveryLock, text);
    assert.throws(() => acquireDaemonLock(paths, next), { exitCode: 4 });
    assert.equal(readFileSync(paths.recoveryLock, 'utf8'), text);
    assert.equal(readFileSync(paths.daemonLock, 'utf8'), stale);
  }
});

test('daemon startup reaps the previous worker even after --wait records a crash', async () => {
  const dir = tempDir('symphony-recover-startup-');
  writeFakeProject(dir);
  const paths = resolvePaths(dir);
  const store = openStore(paths);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  try {
    assert.ok(child.pid);
    const pid = deadPid();
    store.createRun({ id: 'old', pid, status: 'running' });
    store.upsertTask({ id: 'T01', status: 'running', title: 'Interrupted' });
    store.createSession({ id: 'worker', runId: 'old', taskId: 'T01', kind: 'execution', provider: 'fake', childPid: child.pid, status: 'running' });
    writeFileSync(paths.daemonLock, JSON.stringify({ runId: 'old', pid, taskSet: 'default', startedAt: new Date().toISOString() }));
    assert.equal(await waitForRun(paths, 'old'), 1);
    assert.equal(await main(['run', '--foreground', '--dry-run', '--root', dir]), 0);
    assert.equal(pidAlive(child.pid), false);
    assert.equal(store.getSession('worker')?.status, 'interrupted');
    assert.equal(store.getTask('T01')?.status, 'pending');
    assert.equal(store.getRun('old')?.status, 'error');
  } finally {
    store.close();
    if (child.pid && pidAlive(child.pid)) child.kill('SIGKILL');
  }
});

test('orphan fixture uses a stable absent PID and reconciliation is idempotent', async () => {
  const dir = tempDir('symphony-reconcile-unit-');
  const paths = resolvePaths(dir);
  const store = openStore(paths);
  try {
    const pid = deadPid();
    assert.equal(pidAlive(pid), false);
    store.createRun({ id: 'crashed', pid, status: 'running' });
    store.upsertTask({ id: 'T01', title: 'work', status: 'running' });
    store.updateTask('T01', 'default', { attempts: 2 });
    store.createSession({ id: 's', runId: 'crashed', taskId: 'T01', kind: 'execution', provider: 'fake', status: 'running' });
    const first = await reconcileOrphans(store, paths, DEFAULTS);
    assert.equal(first.sessionsInterrupted, 1);
    assert.equal(first.tasksReset, 1);
    assert.equal(store.getTask('T01')?.attempts, 2);
    assert.deepEqual(await reconcileOrphans(store, paths, DEFAULTS), { sessionsInterrupted: 0, tasksReset: 0, worktreesRecovered: 0 });
  } finally { store.close(); }
});

test('terminal dead owner between sessions cannot strand a running review or reset a live one', async (t) => {
  const paths = resolvePaths(tempDir('terminal-review-'));
  const store = openStore(paths);
  t.after(() => store.close());
  const passes = ['dead', 'live'].map((id) => {
    store.createRun({
      id,
      pid: id === 'live' ? process.pid : deadPid(),
      status: id === 'live' ? 'running' : 'error',
    });
    return store.createReviewPass({
      runId: id,
      cycleNum: 1,
      passKind: 'code_review',
      reviewedTreeSha: id,
      goalsSha256: 'g',
      designManifestSha256: 'd',
      triggerReason: 'before_stop',
      status: 'running',
    });
  });
  store.db
    .prepare(
      "INSERT INTO advisor_disputes(id,task_set,gate,subject,binding,original,phase,rebuttals) VALUES('live','default','code_review',?,'b','{}','active',1)",
    )
    .run(String(passes[1].id));
  await reconcileOrphans(store, paths, DEFAULTS);
  assert.deepEqual(
    passes.map((p) => store.getReviewPass(p.id)?.status),
    ['pending', 'running'],
  );
});
