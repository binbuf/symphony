import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink-testing-library';
import { test } from 'node:test';
import { App, StopModal } from '../src/tui/app.js';
import { resolvePaths } from '../src/paths.js';
import { openMemoryStore } from '../src/store/index.js';
import { tempDir } from './helpers.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
