import assert from 'node:assert/strict';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import React from 'react';
import { render } from 'ink-testing-library';
import { test } from 'node:test';
import { App, StopModal } from '../src/tui/app.js';
import { resolvePaths } from '../src/paths.js';
import { openMemoryStore } from '../src/store/index.js';
import { tempDir } from './helpers.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('attach follows the next daemon after a gap, clears prior output and routes controls to the displayed run', async () => {
  const store = openMemoryStore();
  const paths = resolvePaths(tempDir());
  mkdirSync(paths.symphony, { recursive: true });
  const lock = (runId: string) => writeFileSync(paths.daemonLock, JSON.stringify({ runId, pid: process.pid }));
  lock('old-run');
  store.createRun({ id: 'old-run', pid: process.pid, status: 'running', mode: 'goals' });
  store.addEvent({ runId: 'old-run', type: 'progress', message: 'old heartbeat' });
  store.addEvent({ runId: 'old-run', type: 'watch', message: 'old watch' });
  const app = render(React.createElement(App, {store, paths, pollMs: 25}));
  const frame = async () => { await sleep(100); return app.lastFrame() ?? ''; };
  try {
    assert.match(await frame(), /old heartbeat/);
    app.stdin.write('S');
    assert.match(await frame(), /Stop daemon/);
    store.updateRun('old-run', { status: 'paused', ended_at: new Date().toISOString() });
    unlinkSync(paths.daemonLock);
    assert.match(await frame(), /PAUSED/);
    lock('new-run'); // The lock is acquired before SQLite registration.
    assert.match(await frame(), /old-run/);
    store.createRun({ id: 'new-run', pid: process.pid, status: 'running' });
    const blank = await frame();
    assert.match(blank, /new-run/);
    assert.doesNotMatch(blank, /old-run|old heartbeat|old watch|Stop daemon|GOALS/);
    store.addEvent({ runId: 'new-run', type: 'progress', message: 'new heartbeat' });
    assert.match(await frame(), /new heartbeat/);
    app.stdin.write('p');
    await frame();
    assert.equal(store.listControl({targetRunId:'old-run'}).length, 0);
    assert.equal(store.nextPendingControl('new-run')?.action, 'pause');
  } finally { app.unmount(); store.close(); }
});

test('a stop confirmation never transfers to a replacement lock, even before the next refresh', async () => {
  const store = openMemoryStore();
  const paths = resolvePaths(tempDir());
  mkdirSync(paths.symphony, { recursive: true });
  store.createRun({ id: 'first', pid: process.pid, status: 'running' });
  const app = render(React.createElement(App, { store, paths, pollMs: 5000 }));
  try {
    await sleep(100);
    app.stdin.write('S');
    await sleep(100);
    assert.match(app.lastFrame()!, /Stop daemon/);
    writeFileSync(paths.daemonLock, JSON.stringify({runId:'next',pid:process.pid}));
    store.createRun({ id: 'next', pid: process.pid, status: 'running' });
    app.stdin.write('1');
    await sleep(100);
    assert.equal(store.listControl().length, 0);
  } finally { app.unmount(); store.close(); }
});

test('named attaches follow only that set and explicit run snapshots remain pinned', async () => {
  const store = openMemoryStore();
  const paths = resolvePaths(tempDir());
  store.createRun({id:'alpha1', taskSet:'alpha', pid:process.pid, status:'done'});
  store.createRun({id:'beta1', taskSet:'beta', pid:process.pid, status:'running'});
  store.addEvent({runId:'beta1', taskSet:'beta', type:'progress', message:'other set'});
  const view = render(React.createElement(App, {store, paths, taskSet:'alpha', pollMs:25}));
  const pinned = render(React.createElement(App, {store, paths, runId:'alpha1', pollMs:25}));
  try {
    await sleep(100);
    assert.match(view.lastFrame()!, /alpha1/);
    assert.doesNotMatch(view.lastFrame()!, /beta1|other set/);
    store.createRun({id:'alpha2', taskSet:'alpha', pid:process.pid, status:'running'});
    await sleep(100);
    assert.match(view.lastFrame()!, /alpha2/);
    assert.match(pinned.lastFrame()!, /alpha1/);
  } finally { view.unmount(); pinned.unmount(); store.close(); }
});

test('late attach immediately shows the live child and pins its latest progress across noisy streams', async () => {
  const store = openMemoryStore();
  store.createRun({ id: 'live', pid: process.pid, status: 'running' });
  store.upsertTask({ id: 'T01', title: 'Parent', status: 'running' });
  store.addEvent({ runId: 'live', taskId: 'T01.1', type: 'progress', message: 'T01.1 checking textures' });
  for (let n = 0; n < 500; n++) store.addEvent({ runId: 'live', taskId: 'T01', type: 'stream', message: 'old' });
  store.addEvent({ runId: 'live', taskId: 'T01.1', type: 'status', message: 'child output' });
  const app = render(React.createElement(App, {store, paths: resolvePaths(tempDir()), runId: 'live', pollMs: 1000}));
  try {
    await sleep(100);
    assert.match(app.lastFrame()!, /T01.1 checking textures/);
    assert.match(app.lastFrame()!, /child output/);
  } finally { app.unmount(); store.close(); }
});

test('Ink TUI q detaches without stopping the daemon and S opens the stop modal', async () => {
  const dir = tempDir('symphony-tui-');
  const paths = resolvePaths(dir);
  const store = openMemoryStore();
  try {
    store.createRun({ id: 'r1', pid: 12345, status: 'running' });
    store.upsertTask({ id: 'T01', title: 'Task one', status: 'running', assignedRole: 'workhorse' });
    let detached = false;
    let stopped: string | undefined;
    const app = render(React.createElement(App, {
      store,
      paths,
      runId: 'r1',
      pollMs: 1000,
      onDetach: () => { detached = true; },
      onStop: (action) => { stopped = action; },
    }));
    await sleep(80);
    const frame = app.lastFrame() ?? '';
    assert.match(frame, /Symphony v2/);
    assert.match(frame, /T01/);
    assert.match(frame, /\[q\] Detach/);

    app.stdin.write('S');
    await sleep(80);
    const menu = app.lastFrame() ?? '';
    assert.match(menu, /Pause at next boundary/);
    assert.match(menu, /Wrap up now/);
    assert.match(menu, /Force stop daemon immediately/);
    app.stdin.write('2');
    await sleep(80);
    assert.equal(stopped, 'wrap_up');

    app.stdin.write('q');
    await sleep(100);
    assert.equal(detached, true);
    assert.equal(store.listControl({ targetRunId: 'r1' }).length, 0, 'detach must not enqueue a stop command');
  } finally {
    store.close();
  }
});

test('quit label follows the run queue, cancellation and escalation across attaches', async () => {
  const store = openMemoryStore();
  const paths = resolvePaths(tempDir());
  store.createRun({ id: 'r1', pid: 12345, status: 'running' });
  const attach = () => render(React.createElement(App, { store, paths, runId: 'r1', pollMs: 25 }));
  let app = attach();
  try {
    const frame = async () => { await sleep(100); return app.lastFrame() ?? ''; };
    store.enqueueControl({ targetRunId: 'other', action: 'force_stop' });
    assert.doesNotMatch(await frame(), /Quit mode/);
    app.stdin.write('p');
    assert.match(await frame(), /Quit mode: Pause at next boundary.*queued/);
    store.finishControl(store.nextPendingControl('r1')!.id, 'done');
    app.unmount();
    app = attach();
    assert.match(await frame(), /Quit mode: Pause at next boundary.*active/);
    app.stdin.write('p');
    await frame();
    const resume = store.nextPendingControl('r1')!;
    assert.equal(resume.action, 'resume');
    store.finishControl(resume.id, 'done');
    assert.doesNotMatch(await frame(), /Quit mode/);
    store.updateRun('r1', { pause_at_task: 'T02' });
    assert.match(await frame(), /Quit mode: Pause before T02/);
    const stop = store.enqueueControl({ targetRunId: 'r1', action: 'stop' });
    store.finishControl(stop.id, 'done');
    assert.match(await frame(), /Quit mode: Pause at next boundary/);
    app.stdin.write('S');
    await frame();
    app.stdin.write('2');
    assert.match(await frame(), /Quit mode: Wrap up now.*queued/);
    const force = store.enqueueControl({ targetRunId: 'r1', action: 'force_stop' });
    store.finishControl(force.id, 'done');
    store.enqueueControl({ targetRunId: 'r1', action: 'pause' });
    assert.match(await frame(), /Quit mode: Force stop.*active/);
    store.updateRun('r1', { status: 'stopped', ended_at: new Date().toISOString() });
    assert.doesNotMatch(await frame(), /Quit mode:.*(active|queued)/);
    const count = store.listControl().length;
    app.stdin.write('p');
    await frame();
    assert.equal(store.listControl().length, count);
  } finally { app.unmount(); store.close(); }
});

test('StopModal exposes the three explicit stop choices and Escape cancels', async () => {
  let chosen: string | undefined;
  let cancelled = false;
  const app = render(React.createElement(StopModal, {
    runId: 'r1',
    onChoose: (a) => { chosen = a; },
    onCancel: () => { cancelled = true; },
  }));
  await sleep(50);
  const frame = app.lastFrame() ?? '';
  assert.match(frame, /Pause at next boundary/);
  assert.match(frame, /Wrap up now/);
  assert.match(frame, /Force stop daemon immediately/);
  app.stdin.write('3');
  await sleep(50);
  assert.equal(chosen, 'force_stop');
  app.unmount();
  const app2 = render(React.createElement(StopModal, { runId: 'r1', onChoose: () => {}, onCancel: () => { cancelled = true; } }));
  await sleep(50);
  app2.stdin.write('\u001B');
  await sleep(50);
  assert.equal(cancelled, true);
  app2.unmount();
});
