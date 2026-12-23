import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink-testing-library';
import { test } from 'node:test';
import { App, StopModal } from '../src/tui/app.js';
import { resolvePaths } from '../src/paths.js';
import { openMemoryStore } from '../src/store/index.js';
import { tempDir } from './helpers.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
