import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import { forceStopFallback, pidAlive, runDaemon, stopCommand } from '../src/daemon/index.js';
import { git, headSha } from '../src/git.js';
import { createLogger } from '../src/logger.js';
import { resolvePaths } from '../src/paths.js';
import { openStore } from '../src/store/index.js';
import { tempDir, writeFakeProject, writeFakeFixture } from './helpers.js';

function project(t: TestContext) {
  const root = tempDir('symphony-quit-');
  writeFakeProject(root);
  const paths = resolvePaths(root);
  const { config } = loadConfig(paths);
  config.verify.command = 'node -e "process.exit(0)"';
  config.halt.maxAttemptsPerTask = 1;
  const store = openStore(paths);
  t.after(() => store.close());
  const log = createLogger();
  const run = (runId: string) => runDaemon({ paths, config, log, runId });
  const marker = join(root, 'marker.txt');
  function delay(kind: string, ms: number, task = 'T01') {
    const fixture = join(root, '.symphony', 'fixtures', task + '.' + kind + '.jsonl');
    const events = [
      { type: 'fake_write', path: 'marker.txt', content: 'started' },
      { type: 'fake_sleep', ms },
      { type: 'fake_write', path: 'marker.txt', content: 'finished' },
    ];
    writeFileSync(fixture, events.map(e => JSON.stringify(e)).join('\n') + '\n' + readFileSync(fixture, 'utf8'));
  }
  async function stop(...actions: string[]) {
    let command: Promise<number> | undefined;
    const timer = setInterval(() => {
      if (!existsSync(marker)) return;
      clearInterval(timer);
      if (actions.length === 1 && ['wrap_up', 'force_stop', 'stop'].includes(actions[0])) {
        command = stopCommand(paths, log, { wrapUp: actions[0] === 'wrap_up', force: actions[0] === 'force_stop' });
      } else {
        for (const action of actions) store.enqueueControl({ targetRunId: 'first', action });
      }
    }, 25);
    try {
      const code = await run('first');
      if (command) assert.equal(await command, 0);
      const rows = store.listControl({ targetRunId: 'first' });
      assert.equal(rows.length, actions.length);
      assert.ok(rows.every(r => r.status === 'done'));
      assert.equal(code, 0, JSON.stringify(store.getRun('first')));
      return store.getRun('first')!.status;
    } finally { clearInterval(timer); }
  }
  function goals() {
    config.execution.mode = 'goals';
    config.goals.baselineVerifyOnStart = false;
    config.goals.artPass.cadence = 'off';
    config.goals.requireAdvisorStopApproval = false;
    writeFileSync(paths.goals, '# Goals\n\n## Goals\n\n### G01 [must] Do work\nDeliver work.\n');
    writeFileSync(join(root, '.gitignore'), '.symphony/\nmarker.txt\n');
    git(root, ['add', '.gitignore', 'docs']);
    git(root, ['commit', '-m', 'seed goals']);
    writeFakeFixture(root, 'gap_1.gap_analysis.jsonl', JSON.stringify({
      decision: 'goals_met', rationale: 'Complete', gaps: [], lookahead: [],
      goalStatuses: [{ id: 'G01', status: 'met', evidence: 'Implemented', remaining: '' }],
    }));
    writeFakeFixture(root, 'code_review.code_review.jsonl', JSON.stringify({ verdict: 'clean', summary: 'Clean' }));
  }
  return { root, marker, config, store, run, stop, delay, goals };
}

test('force fallback only terminates a still-owned unresponsive daemon', async t => {
  const { root } = project(t);
  const paths = resolvePaths(root);
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], {
    stdio: 'ignore', detached: true, windowsHide: true,
  });
  const pid = child.pid!;
  assert.ok(pid);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  writeFileSync(paths.daemonLock, JSON.stringify({ pid, runId: 'new', taskSet: 'default' }));
  await forceStopFallback(paths, 'old', pid, 0);
  assert.equal(pidAlive(pid), true);
  await forceStopFallback(paths, 'new', pid, 30);
  assert.equal(pidAlive(pid), false);
});

test('pause during goals planning saves the assessment and skips the stop protocol', async t => {
  const { goals, delay, store, stop } = project(t);
  goals();
  delay('gap_analysis', 750, 'gap_1');
  assert.equal(await stop('pause'), 'paused');
  assert.equal(store.latestGapAssessment('default', 'first')?.decision, 'goals_met');
  assert.deepEqual(store.listSessions().map(s => s.kind), ['gap_analysis']);
  assert.equal(store.getRun('first')?.goals_approved_tree_sha, null);
});

test('force during final goals review leaves pending coverage for resume', async t => {
  const { root, goals, delay, store, stop, run } = project(t);
  goals();
  delay('code_review', 3500, 'code_review');
  assert.equal(await stop('force_stop'), 'stopped');
  assert.equal(store.listSessions().at(-1)?.status, 'interrupted');
  assert.equal(store.listReviewPasses()[0]?.status, 'pending');
  assert.equal(store.getRun('first')?.goals_approved_tree_sha, null);
  writeFakeFixture(root, 'code_review.code_review.jsonl', JSON.stringify({ verdict: 'clean', summary: 'Clean' }));
  assert.equal(await run('second'), 0);
  assert.equal(store.listReviewPasses()[0]?.status, 'completed');
  assert.equal(store.getRun('second')?.status, 'done');
});

test('a cancelled boundary pause does not prevent normal completion', async t => {
  const { stop, delay, store } = project(t);
  delay('execution', 650);
  assert.equal(await stop('pause', 'resume'), 'done');
  assert.equal(store.getTask('T01')?.status, 'done');
});

test('boundary stop lets the slice finish, checkpoints it and pauses before the next slice', async t => {
  const { root, marker, store, stop, delay, run } = project(t);
  delay('execution', 700);
  assert.equal(await stop('stop'), 'paused');
  assert.equal(readFileSync(marker, 'utf8'), 'finished');
  assert.equal(store.listSessions().find(s => s.kind === 'execution')?.status, 'ok');
  const row = store.getTask('T01')!;
  assert.ok(row.checkpoint_ref || git(root, ['show', 'HEAD:marker.txt']).stdout === 'finished');
  assert.equal(row.attempts, 0);
  assert.equal(row.status, 'reviewing');
  assert.equal(await run('second'), 0);
  assert.equal(store.getTask('T01')?.status, 'done');
  assert.equal(store.listSessions().filter(s => s.kind === 'execution').length, 1);
});

test('wrap-up preserves interrupted work off HEAD without consuming an attempt, then resumes', async t => {
  const { root, marker, store, run, stop, delay } = project(t);
  const before = headSha(root);
  delay('execution', 3500);
  assert.equal(await stop('wrap_up'), 'paused');
  assert.equal(readFileSync(marker, 'utf8'), 'started');
  assert.equal(headSha(root), before);
  const row = store.getTask('T01')!;
  assert.equal(row.status, 'pending');
  assert.equal(row.attempts, 0);
  assert.equal(git(root, ['show', row.checkpoint_ref + ':marker.txt']).stdout, 'started');
  assert.equal(store.listSessions().at(-1)?.status, 'interrupted');
  writeFakeFixture(root, 'T01.execution.jsonl', 'SYMPHONY_RESULT\nstatus: done\nsummary: resumed\nEND_SYMPHONY_RESULT');
  assert.equal(await run('second'), 0);
  assert.equal(store.getTask('T01')?.status, 'done');
});

test('force wins over wrap-up and pause, stops the worker immediately and skips closeout', async t => {
  const { store, stop, delay, marker } = project(t);
  delay('execution', 3500);
  assert.equal(await stop('pause', 'wrap_up', 'force_stop', 'pause'), 'stopped');
  assert.equal(readFileSync(marker, 'utf8'), 'started');
  assert.equal(store.getTask('T01')?.checkpoint_ref, null);
  assert.equal(store.getTask('T01')?.status, 'pending');
  assert.equal(store.listSessions().at(-1)?.status, 'interrupted');
});

test('force interrupts a read-only boundary session before any writable dispatch', async t => {
  const { store, stop, delay, marker } = project(t);
  delay('ralph_start', 3500);
  assert.equal(await stop('force_stop'), 'stopped');
  assert.equal(readFileSync(marker, 'utf8'), 'started');
  assert.deepEqual(store.listSessions().map(s => s.status), ['interrupted']);
});

test('manual watch cannot delay or duplicate a queued force stop', async t => {
  const { config, root, store, stop, delay } = project(t);
  config.watch.enabled = true;
  writeFakeFixture(root, 'watch.watch.jsonl', 'Watch');
  delay('watch', 5000, 'watch');
  delay('execution', 5000);
  assert.equal(await stop('watch_now', 'force_stop'), 'stopped');
  assert.deepEqual(store.listSessions().filter(s => s.kind === 'watch').map(s => s.status), ['interrupted']);
  assert.equal(store.orphanSessions('first').length, 0);
});

test('wrap-up interrupts verification without a repair launch or false pass', async t => {
  const { config, store, stop, marker } = project(t);
  config.verify.command = `node -e "const write=x=>require('fs').writeFileSync('marker.txt',x);write('started');setTimeout(()=>write('finished'),3500)"`;
  config.verify.repair = true;
  assert.equal(await stop('wrap_up'), 'paused');
  assert.equal(readFileSync(marker, 'utf8'), 'started');
  assert.equal(store.getTask('T01')?.verification_state, 'unverified');
  assert.equal(store.getTask('T01')?.attempts, 0);
  assert.deepEqual(store.listSessions().map(s => s.kind), ['ralph_start', 'execution']);
});
