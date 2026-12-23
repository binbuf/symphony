import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from '../src/cli.js';
import { resolvePaths } from '../src/paths.js';
import { buildContextPack } from '../src/ralph/context.js';
import { openStore, openMemoryStore } from '../src/store/index.js';
import { tempDir, writeFakeConfig, writeFakeFixture, writeFakeProject, gitRepo, writeRoadmapTask } from './helpers.js';

test('ralph.enabled=false skips boundary sessions and runs the execution session directly', async () => {
  const dir = tempDir('symphony-noralph-');
  writeFakeProject(dir, { extraConfig: 'ralph: { enabled: false }\n' });
  rmSync(join(dir, '.symphony', 'fixtures', 'T01.ralph_start.jsonl'), { force: true });
  rmSync(join(dir, '.symphony', 'fixtures', 'T01.ralph_end.jsonl'), { force: true });
  const code = await main(['run', '--foreground', '--root', dir]);
  assert.equal(code, 0);
  const store = openStore(resolvePaths(dir));
  try {
    assert.equal(store.listTasks()[0].status, 'done');
    assert.deepEqual(store.listSessions().map((s) => s.kind), ['execution']);
  } finally {
    store.close();
  }
});

test('nudgeOnMissingResult sends a nudge session when a clean session omits SYMPHONY_RESULT', async () => {
  const dir = tempDir('symphony-nudge-');
  writeFakeProject(dir);
  // Overwrite execution fixture with no SYMPHONY_RESULT block, add a nudge fixture that closes out.
  writeFakeFixture(dir, 'T01.execution.jsonl', 'I did the work but forgot the result block.');
  writeFakeFixture(dir, 'T01.nudge.jsonl', 'Closing out.\nSYMPHONY_RESULT\nstatus: done\nsummary: nudged completion\nEND_SYMPHONY_RESULT');
  const code = await main(['run', '--foreground', '--root', dir]);
  assert.equal(code, 0);
  const store = openStore(resolvePaths(dir));
  try {
    const kinds = store.listSessions().map((s) => s.kind);
    assert.ok(kinds.includes('execution'));
    assert.ok(kinds.includes('nudge'), `kinds=${kinds.join(',')}`);
    assert.equal(store.listTasks()[0].status, 'done');
  } finally {
    store.close();
  }
});

test('lifecycle hooks receive task/run environment and context.repoMap is included in context packs', async () => {
  const dir = tempDir('symphony-hook-');
  gitRepo(dir);
  writeRoadmapTask(dir);
  writeFakeConfig(dir, `hooks:
  afterTask: node -e "require('fs').writeFileSync(process.env.SYMPHONY_ROOT + '/after.txt', process.env.SYMPHONY_TASK + ':' + process.env.SYMPHONY_STATUS)"
  onRunEnd: node -e "require('fs').writeFileSync(process.env.SYMPHONY_ROOT + '/end.txt', process.env.SYMPHONY_EXIT)"
`);
  writeFakeFixture(dir, 'T01.ralph_start.jsonl', JSON.stringify({ recommendedRole: 'workhorse', brief: 'Do', subtasks: [], sliceComplete: false }));
  writeFakeFixture(dir, 'T01.execution.jsonl', 'done\nSYMPHONY_RESULT\nstatus: done\nsummary: ok\nEND_SYMPHONY_RESULT');
  writeFakeFixture(dir, 'T01.ralph_end.jsonl', JSON.stringify({ notes: [], handoff: 'done', sliceComplete: true }));
  const code = await main(['run', '--foreground', '--root', dir]);
  assert.equal(code, 0);
  assert.equal(existsSync(join(dir, 'after.txt')), true);
  assert.match(readFileSync(join(dir, 'after.txt'), 'utf8'), /T01:done/);
  assert.match(readFileSync(join(dir, 'end.txt'), 'utf8'), /0/);

  const mem = openMemoryStore();
  try {
    const pack = buildContextPack({ store: mem, taskId: 'T01', repoMap: 'src/app.ts\nREADME.md', budgetChars: 10000 });
    assert.match(pack, /Repository map/);
    assert.match(pack, /src\/app\.ts/);
  } finally {
    mem.close();
  }
});

test('checkpointMode ref restores the pre-task worktree when a task fails', async () => {
  const dir = tempDir('symphony-refrestore-');
  writeFakeProject(dir, { extraConfig: 'git: { checkpointMode: ref }\n' });
  // Execution writes a file then reports failed.
  const line = (t: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } });
  const result = (t: string) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: t });
  writeFileSync(join(dir, '.symphony', 'fixtures', 'T01.execution.jsonl'),
    `${JSON.stringify({ type: 'fake_write', path: 'failed-work.txt', content: 'bad' })}\n${line('failed')}\n${result('SYMPHONY_RESULT\nstatus: failed\nsummary: nope\nEND_SYMPHONY_RESULT')}\n`);
  const code = await main(['run', '--foreground', '--root', dir]);
  assert.equal(code, 2);
  assert.equal(existsSync(join(dir, 'failed-work.txt')), false, 'failed ref-mode worktree change is restored');
  const store = openStore(resolvePaths(dir));
  try {
    assert.ok(['blocked', 'failed'].includes(store.listTasks()[0].status));
    assert.ok(store.listNotes().some((n) => /Failed worktree checkpoint/.test(n.title)));
  } finally {
    store.close();
  }
});
