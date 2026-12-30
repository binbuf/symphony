import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from '../src/cli.js';
import { DEFAULTS } from '../src/config.js';
import { resolvePaths } from '../src/paths.js';
import { runRalphLoop } from '../src/ralph/index.js';
import { openStore } from '../src/store/index.js';
import type { Logger } from '../src/logger.js';
import { gitRepo, tempDir, writeFakeFixture, writeRoadmapTask } from './helpers.js';

const silent: Logger = { info() {}, warn() {}, error() {}, plain() {}, banner() {} };

interface TestConfig {
  advisor?: string;
  watch?: string;
  timeoutCheck?: string;
  verify?: string;
  git?: string;
  retry?: string;
  halt?: string;
  ralph?: string;
  execution?: string;
  limits?: string;
}

function writeTestConfig(dir: string, c: TestConfig = {}): void {
  mkdirSync(join(dir, '.symphony'), { recursive: true });
  writeFileSync(join(dir, '.symphony', 'symphony.config.yaml'), `models:
  workhorse: { provider: fake, model: test }
  art: { provider: fake, model: test }
  escalation: { provider: fake, model: test }
  author: { provider: fake, model: test }
  advisor: { provider: fake, model: test }
advisor: ${c.advisor ?? '{ enabled: false }'}
watch: ${c.watch ?? '{ enabled: false }'}
timeoutCheck: ${c.timeoutCheck ?? '{ enabled: false }'}
verify: ${c.verify ?? '{ command: "node -e process.exit(0)", infer: false }'}
git: ${c.git ?? '{ checkpointMode: commit }'}
retry: ${c.retry ?? '{ maxAttempts: 1 }'}
halt: ${c.halt ?? '{ maxAttemptsPerTask: 3, maxConsecutiveFailures: 2 }'}
ralph: ${c.ralph ?? '{ stallDetection: { enabled: false } }'}
execution: ${c.execution ?? '{ nudgeOnMissingResult: false }'}
limits: ${c.limits ?? '{ maxSubtaskDepth: 2 }'}
`);
}

function writeFixture(dir: string, name: string, lines: string[]): void {
  mkdirSync(join(dir, '.symphony', 'fixtures'), { recursive: true });
  writeFileSync(join(dir, '.symphony', 'fixtures', name), `${lines.join('\n')}\n`);
}

function textFixture(dir: string, name: string, text: string): void {
  writeFakeFixture(dir, name, text);
}

function project(prefix: string, c: TestConfig = {}, body?: string): string {
  const dir = tempDir(prefix);
  gitRepo(dir);
  writeRoadmapTask(dir, 'T01', 'Do work', body);
  writeTestConfig(dir, c);
  return dir;
}

function defaultRalphFixtures(dir: string, taskId = 'T01'): void {
  textFixture(dir, `${taskId}.ralph_start.jsonl`, JSON.stringify({ recommendedRole: 'workhorse', brief: 'Do the work', subtasks: [], sliceComplete: false }));
  textFixture(dir, `${taskId}.execution.jsonl`, 'Done.\nSYMPHONY_RESULT\nstatus: done\nsummary: implemented\nEND_SYMPHONY_RESULT');
  textFixture(dir, `${taskId}.ralph_end.jsonl`, JSON.stringify({ notes: [], handoff: 'Done', sliceComplete: true }));
}

test('P0: a continue report cannot bypass failed deterministic verification', async () => {
  const dir = project('symphony-verify-bypass-', {
    verify: '{ command: "exit 1", infer: false }',
    halt: '{ maxAttemptsPerTask: 1, maxConsecutiveFailures: 2 }',
  });
  textFixture(dir, 'T01.ralph_start.jsonl', JSON.stringify({ recommendedRole: 'workhorse', brief: 'Do', subtasks: [], sliceComplete: false }));
  textFixture(dir, 'T01.execution.jsonl', 'Partial.\nSYMPHONY_RESULT\nstatus: continue\nsummary: partial\nEND_SYMPHONY_RESULT');
  textFixture(dir, 'T01.ralph_end.jsonl', JSON.stringify({ notes: [], handoff: 'Done', sliceComplete: true }));
  const code = await main(['run', '--foreground', '--root', dir]);
  assert.equal(code, 2, 'failed verify must never produce a successful exit');
  const store = openStore(resolvePaths(dir));
  try {
    const task = store.getTask('T01');
    assert.notEqual(task?.status, 'done');
    assert.equal(task?.status, 'failed');
  } finally {
    store.close();
  }
});

test('P0: malformed acceptance specifications fail closed', async () => {
  const body = `# Task

## Goal
Do work

## Scope
- thing

## Done when
- pass

## Hand-off

\`\`\`symphony-acceptance
{ this is not valid json
\`\`\`
`;
  const dir = project('symphony-bad-acceptance-', { halt: '{ maxAttemptsPerTask: 1, maxConsecutiveFailures: 2 }' }, body);
  defaultRalphFixtures(dir);
  const code = await main(['run', '--foreground', '--root', dir]);
  assert.equal(code, 2);
  const store = openStore(resolvePaths(dir));
  try {
    assert.equal(store.getTask('T01')?.status, 'blocked');
    assert.match(store.getTask('T01')?.summary ?? '', /invalid acceptance specification/);
  } finally {
    store.close();
  }
});

test('P0: unavailable post-review leaves task reviewing and restart resumes the review to finalization', async () => {
  const dir = project('symphony-review-resume-', {
    advisor: '{ enabled: true, preReview: false, postReview: true, timeoutMin: 5 }',
    git: '{ checkpointMode: ref }',
    retry: '{ maxAttempts: 1 }',
  });
  textFixture(dir, 'T01.ralph_start.jsonl', JSON.stringify({ recommendedRole: 'workhorse', brief: 'Do', subtasks: [], sliceComplete: false }));
  writeFixture(dir, 'T01.execution.jsonl', [
    JSON.stringify({ type: 'fake_write', path: 'feature.txt', content: 'implemented feature\n' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done.\nSYMPHONY_RESULT\nstatus: done\nsummary: implemented\nEND_SYMPHONY_RESULT' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done.\nSYMPHONY_RESULT\nstatus: done\nsummary: implemented\nEND_SYMPHONY_RESULT' }),
  ]);
  textFixture(dir, 'T01.ralph_end.jsonl', JSON.stringify({ notes: [], handoff: 'Done', sliceComplete: true }));
  // No T01.advisor_post fixture yet: the fake agent exits nonzero (advisor unavailable).
  const first = await main(['run', '--foreground', '--root', dir]);
  assert.equal(first, 3);
  const store = openStore(resolvePaths(dir));
  try {
    const task = store.getTask('T01');
    assert.equal(task?.status, 'reviewing');
    assert.equal(task?.approved_tree_sha, null);
    assert.equal(store.latestRun()?.status, 'halted');
  } finally {
    store.close();
  }

  // Restart with the advisor now available and approving.
  textFixture(dir, 'T01.advisor_post.jsonl', 'Approved.\nVERDICT: APPROVED');
  const second = await main(['run', '--foreground', '--root', dir]);
  assert.equal(second, 0);
  const after = openStore(resolvePaths(dir));
  try {
    const task = after.getTask('T01');
    assert.equal(task?.status, 'done');
    assert.ok(task?.approved_tree_sha);
    const headTree = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
    assert.equal(headTree, task?.approved_tree_sha, 'ref-mode final HEAD tree must equal approved_tree_sha');
    // Tracked roadmap/task documents remain in the approved candidate tree (not deleted).
    const docsInTree = execFileSync('git', ['-C', dir, 'ls-tree', task!.approved_tree_sha!, 'docs/ROADMAP.md'], { encoding: 'utf8' }).trim();
    assert.match(docsInTree, /docs\/ROADMAP\.md/);
    const featureInTree = execFileSync('git', ['-C', dir, 'ls-tree', task!.approved_tree_sha!, 'feature.txt'], { encoding: 'utf8' }).trim();
    assert.match(featureInTree, /feature\.txt/);
    assert.equal(readFileSync(join(dir, 'feature.txt'), 'utf8'), 'implemented feature\n');
  } finally {
    after.close();
  }
});

test('P0: blocked slice on a switched branch is never committed there', async () => {
  const dir = project('symphony-branch-switch-');
  const initial = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  textFixture(dir, 'T01.ralph_start.jsonl', JSON.stringify({ recommendedRole: 'workhorse', brief: 'Do', subtasks: [], sliceComplete: false }));
  writeFixture(dir, 'T01.execution.jsonl', [
    JSON.stringify({ type: 'fake_write', path: 'wrong-branch.txt', content: 'bad' }),
    JSON.stringify({ type: 'fake_run', command: 'git checkout -b evil' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'SYMPHONY_RESULT\nstatus: blocked\nsummary: nope\nEND_SYMPHONY_RESULT' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'SYMPHONY_RESULT\nstatus: blocked\nsummary: nope\nEND_SYMPHONY_RESULT' }),
  ]);
  textFixture(dir, 'T01.ralph_end.jsonl', JSON.stringify({ notes: [], handoff: 'blocked', sliceComplete: true }));
  const code = await main(['run', '--foreground', '--root', dir]);
  assert.equal(code, 2);
  assert.equal(execFileSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim(), 'evil');
  assert.equal(execFileSync('git', ['-C', dir, 'rev-parse', 'evil'], { encoding: 'utf8' }).trim(), initial, 'no commit may land on the agent-switched branch');
  assert.equal(execFileSync('git', ['-C', dir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(), '1');
  const status = execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' });
  assert.match(status, /wrong-branch\.txt/);
});

test('P1: approved implementation plan reaches Ralph planning and execution prompts', async () => {
  const dir = project('symphony-plan-prompt-', {
    advisor: '{ enabled: true, preReview: true, postReview: false, maxPreRounds: 1, onPreExhausted: block, timeoutMin: 5 }',
  });
  defaultRalphFixtures(dir);
  textFixture(dir, 'T01.author_review.jsonl', 'UNIQUE_PLAN_MARKER_XYZ\nAUTHOR_STATUS: SATISFIED');
  textFixture(dir, 'T01.advisor_pre.jsonl', 'Looks good.\nVERDICT: APPROVED');
  const code = await main(['run', '--foreground', '--root', dir]);
  assert.equal(code, 0);
  const store = openStore(resolvePaths(dir));
  try {
    const sessions = store.listSessions();
    const start = sessions.find((s) => s.kind === 'ralph_start');
    const exec = sessions.find((s) => s.kind === 'execution');
    assert.ok(start?.prompt_path && exec?.prompt_path);
    assert.match(readFileSync(start!.prompt_path!, 'utf8'), /UNIQUE_PLAN_MARKER_XYZ/, 'approved plan must reach start boundary');
    assert.match(readFileSync(exec!.prompt_path!, 'utf8'), /UNIQUE_PLAN_MARKER_XYZ/, 'approved plan must reach execution');
  } finally {
    store.close();
  }
});

test('post-review unlocks one reserved repair after the last planned session and respects explicit caps',async()=>{
  for(const reserve of [1,0]){
    const dir=project('symphony-post-reserve-',{
      advisor:'{enabled: true, preReview: false, postReview: true, maxPostRejections: 1, timeoutMin: 5}',
      ralph:'{maxSubtasksPerTask: 2, maxSessionsPerTask: '+(1+reserve)+', postReviewReserve: '+reserve+'}',
    });
    defaultRalphFixtures(dir);
    textFixture(dir,'T01.advisor_post.jsonl','Missing check\nVERDICT: NEEDS_CHANGES');
    textFixture(dir,'T01.1.execution.jsonl','Fixed.\nSYMPHONY_RESULT\nstatus: done\nsummary: fixed\nEND_SYMPHONY_RESULT');
    assert.equal(await main(['run','--foreground','--root',dir]),2);
    const store=openStore(resolvePaths(dir));
    try{
      assert.equal(store.listSessions().filter(s=>s.kind==='execution').length,1+reserve);
      assert.equal(store.getTask('T01')?.post_rejections,1+reserve);
      assert.equal(store.getTask('T01.1')?.status,reserve?'done':undefined);
      assert.equal(store.getTask('T01.2'),undefined);
    }finally{store.close()}
  }
});

test('P1: post-review remediation feedback is preserved in the remediation subtask execution prompt', async () => {
  const dir = project('symphony-remediation-', {
    advisor: '{ enabled: true, preReview: false, postReview: true, maxPostRejections: 1, timeoutMin: 5 }',
    ralph: '{ maxSubtasksPerTask: 5, stallDetection: { enabled: false } }',
  });
  defaultRalphFixtures(dir);
  textFixture(dir, 'T01.advisor_post.jsonl', 'FIX_FEEDBACK_MARKER_ABC\nVERDICT: NEEDS_CHANGES');
  textFixture(dir, 'T01.1.execution.jsonl', 'Fixed.\nSYMPHONY_RESULT\nstatus: done\nsummary: fixed\nEND_SYMPHONY_RESULT');
  const code = await main(['run', '--foreground', '--root', dir]);
  assert.equal(code, 2, 'second post-review rejection exceeds maxPostRejections=1');
  const store = openStore(resolvePaths(dir));
  try {
    const rem = store.getTask('T01.1');
    assert.ok(rem);
    assert.match(rem!.implementation_plan ?? '', /FIX_FEEDBACK_MARKER_ABC/);
    const remExec = store.listSessions({ taskId: 'T01.1' }).find((s) => s.kind === 'execution');
    assert.ok(remExec?.prompt_path);
    assert.match(readFileSync(remExec!.prompt_path!, 'utf8'), /FIX_FEEDBACK_MARKER_ABC/);
  } finally {
    store.close();
  }
});

test('P1: Ralph executes dependency-ready subtasks in dependency order', async () => {
  const dir = project('symphony-subtask-deps-');
  textFixture(dir, 'T01.ralph_start.jsonl', JSON.stringify({
    recommendedRole: 'workhorse', brief: 'Do', sliceComplete: false,
    subtasks: [
      { id: 'T01.1', title: 'First', depends_on: ['T01.2'] },
      { id: 'T01.2', title: 'Second' },
    ],
  }));
  textFixture(dir, 'T01.1.execution.jsonl', 'One.\nSYMPHONY_RESULT\nstatus: done\nsummary: one\nEND_SYMPHONY_RESULT');
  textFixture(dir, 'T01.2.execution.jsonl', 'Two.\nSYMPHONY_RESULT\nstatus: done\nsummary: two\nEND_SYMPHONY_RESULT');
  textFixture(dir, 'T01.ralph_end.jsonl', JSON.stringify({ notes: [], handoff: 'Done', sliceComplete: true }));
  const code = await main(['run', '--foreground', '--root', dir]);
  assert.equal(code, 0);
  const store = openStore(resolvePaths(dir));
  try {
    const order = store.listSessions()
      .filter((s) => s.kind === 'execution')
      .map((s) => s.task_id);
    assert.deepEqual(order, ['T01.2', 'T01.1']);
    assert.equal(store.getTask('T01')?.status, 'done');
  } finally {
    store.close();
  }
});

test('P1: subtask and top-level dependency deadlocks return a non-success status', async () => {
  const dir = project('symphony-subtask-deadlock-');
  defaultRalphFixtures(dir);
  const paths = resolvePaths(dir);
  const store = openStore(paths);
  try {
    store.upsertTask({ id: 'T01', title: 'Do work', sortOrder: 0, status: 'pending' });
    store.upsertTask({ id: 'T01.1', parentId: 'T01', title: 'One', sortOrder: 9000, status: 'pending' });
    store.upsertTask({ id: 'T01.2', parentId: 'T01', title: 'Two', sortOrder: 9001, status: 'pending' });
    store.setTaskDependencies('default', 'T01.1', ['T01.2']);
    store.setTaskDependencies('default', 'T01.2', ['T01.1']);
  } finally {
    store.close();
  }
  const code = await main(['run', '--foreground', '--root', dir]);
  assert.equal(code, 2);
  const after = openStore(paths);
  try {
    assert.equal(after.getTask('T01')?.status, 'blocked');
    assert.match(after.getTask('T01')?.summary ?? '', /deadlock/);
  } finally {
    after.close();
  }

  const dir2 = project('symphony-top-deadlock-');
  const p2 = resolvePaths(dir2);
  const s2 = openStore(p2);
  try {
    s2.upsertTask({ id: 'T01', title: 'One', sortOrder: 0, status: 'pending' });
    s2.upsertTask({ id: 'T02', title: 'Two', sortOrder: 1, status: 'pending' });
    s2.setTaskDependencies('default', 'T01', ['T02']);
    s2.setTaskDependencies('default', 'T02', ['T01']);
  } finally {
    s2.close();
  }
  const code2 = await main(['run', '--foreground', '--root', dir2]);
  assert.equal(code2, 2);
});

test('P1: persisted SQLite pivots survive restart re-sync from ROADMAP.md', async () => {
  const dir = tempDir('symphony-pivot-durable-');
  gitRepo(dir);
  mkdirSync(join(dir, 'docs', 'tasks'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'ROADMAP.md'), '# Roadmap\n\n## Phase 1\n\n- [ ] T01 — One\n- [ ] T02 — Two\n- [ ] T03 — Three\n');
  writeTestConfig(dir);
  const paths = resolvePaths(dir);
  const store = openStore(paths);
  try {
    const config = { ...DEFAULTS, ralph: { ...DEFAULTS.ralph, stallDetection: { enabled: false, maxRepeats: 2 } } };
    const opts = { paths, config, store, runId: 'r_test', taskSet: 'default', log: silent, flags: { dryRun: true } };
    await runRalphLoop(opts);
    store.updateTask('T02', 'default', { sort_order: -1 });
    store.updateTask('T03', 'default', { sort_order: -2 });
    store.setTaskDependencies('default', 'T01', ['T02']);
    await runRalphLoop(opts);
    assert.equal(store.getTask('T02')?.sort_order, -1);
    assert.equal(store.getTask('T03')?.sort_order, -2);
    assert.deepEqual(store.getTaskDependencies('default', 'T01'), ['T02']);
    assert.deepEqual(store.listTasks().map((t) => t.id), ['T03', 'T02', 'T01']);
  } finally {
    store.close();
  }
});

test('P1: watch digest drains before SQLite closes on daemon shutdown', async () => {
  const dir = project('symphony-watch-drain-', {
    watch: '{ enabled: true, intervalMin: 60, eventCooldownMin: 5, timeoutMin: 5 }',
    execution: '{ onBlocked: stop, nudgeOnMissingResult: false }',
  });
  textFixture(dir, 'T01.ralph_start.jsonl', JSON.stringify({ recommendedRole: 'workhorse', brief: 'Do', subtasks: [], sliceComplete: false }));
  textFixture(dir, 'T01.execution.jsonl', 'Blocked.\nSYMPHONY_RESULT\nstatus: blocked\nsummary: need help\nEND_SYMPHONY_RESULT');
  textFixture(dir, 'T01.ralph_end.jsonl', JSON.stringify({ notes: [], handoff: 'blocked', sliceComplete: true }));
  writeFixture(dir, 'watch.watch.jsonl', [
    JSON.stringify({ type: 'fake_sleep', ms: 300 }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'WATCH_DIGEST_DRAINED_OK' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'WATCH_DIGEST_DRAINED_OK' }),
  ]);
  const code = await main(['run', '--foreground', '--root', dir]);
  assert.equal(code, 2);
  const store = openStore(resolvePaths(dir));
  try {
    const digest = store.listEvents({ type: 'watch' });
    assert.ok(digest.some((e) => /WATCH_DIGEST_DRAINED_OK/.test(e.message)), 'watch digest must complete before SQLite closes');
    const watchSessions = store.listSessions().filter((s) => s.kind === 'watch');
    assert.ok(watchSessions.length >= 1);
    assert.ok(watchSessions.every((s) => s.status !== 'running'), 'watch session must not be left running');
  } finally {
    store.close();
  }
});

function gitAt(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function execution(dir: string, status: 'done' | 'blocked', ...actions: object[]): void {
  defaultRalphFixtures(dir);
  writeFixture(dir, 'T01.execution.jsonl', [
    ...actions.map(a => JSON.stringify(a)),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false,
      result: `SYMPHONY_RESULT\nstatus: ${status}\nsummary: fixture\nEND_SYMPHONY_RESULT` }),
  ]);
}

test('exact finalization keeps tracked ignored files and counts untracked files in diff gates', async () => {
  const body = '# New file\n\n```symphony-acceptance\n' + JSON.stringify({
    version: 2, criteria: [{ id: 'changed', text: 'Add source', blocking: true, gates: [{ kind: 'diff', paths: ['src/'] }] }],
  }) + '\n```\n';
  const dir = project('symphony-git-tree-', {
    git: '{ checkpointMode: ref }', halt: '{ maxAttemptsPerTask: 1 }',
  }, body);
  writeFileSync(join(dir, '.gitignore'), '.symphony/\n*.log\n');
  writeFileSync(join(dir, 'important.log'), 'tracked');
  gitAt(dir, 'add', '-f', 'important.log', '.gitignore', 'docs');
  gitAt(dir, 'commit', '-qm', 'baseline');
  execution(dir, 'done', { type: 'fake_write', path: 'src/new.ts', content: 'export {};' },
    { type: 'fake_write', path: '.env', content: 'dummy' });
  assert.equal(await main(['run', '--foreground', '--root', dir]), 0);
  assert.equal(gitAt(dir, 'show', 'HEAD:important.log'), 'tracked');
  assert.equal(gitAt(dir, 'show', 'HEAD:src/new.ts'), 'export {};');
  assert.equal(gitAt(dir, 'ls-files', '.env'), '');
});

test('ref retry captures new human commits, staged changes and unstaged edits as its baseline', async () => {
  const dir = project('symphony-retry-human-', { git: '{ checkpointMode: ref }' });
  execution(dir, 'blocked', { type: 'fake_write', path: 'partial.txt', content: 'partial' });
  assert.equal(await main(['run', '--foreground', '--root', dir]), 2);
  writeFileSync(join(dir, 'human.md'), 'committed');
  gitAt(dir, 'add', 'human.md');
  gitAt(dir, 'commit', '-qm', 'manual work');
  writeFileSync(join(dir, 'human.md'), 'staged');
  gitAt(dir, 'add', 'human.md');
  writeFileSync(join(dir, 'human.md'), 'unstaged');
  execution(dir, 'blocked', { type: 'fake_write', path: 'human.md', content: 'worker' },
    { type: 'fake_run', command: 'git add human.md' });
  assert.equal(await main(['run', '--foreground', '--retry', '--root', dir]), 2);
  assert.equal(gitAt(dir, 'show', 'HEAD:human.md'), 'committed');
  assert.equal(gitAt(dir, 'show', ':human.md'), 'staged');
  assert.equal(readFileSync(join(dir, 'human.md'), 'utf8'), 'unstaged');
  assert.equal(existsSync(join(dir, 'partial.txt')), false);
});

test('a worker session commit is preserved by the failed checkpoint while isolation restores the pre-task baseline', async () => {
  const dir = project('symphony-changed-history-', { git: '{ checkpointMode: ref }' });
  const baseline = gitAt(dir, 'rev-parse', 'HEAD');
  execution(dir, 'blocked', { type: 'fake_write', path: 'new.md', content: 'worker commit' },
    { type: 'fake_run', command: 'git add new.md && git commit -qm changed' });
  assert.equal(await main(['run', '--foreground', '--root', dir]), 2);
  assert.equal(gitAt(dir, 'rev-parse', 'HEAD'), baseline, 'HEAD is rewound to the pre-task baseline');
  assert.equal(existsSync(join(dir, 'new.md')), false, 'worker commit is removed from the active worktree');
  assert.equal(gitAt(dir, 'diff', '--name-only', 'HEAD'), '');
  const failed = gitAt(dir, 'for-each-ref', '--format=%(refname)', 'refs/symphony/checkpoints/T01/failed-*');
  assert.ok(failed, 'failed-work checkpoint ref exists');
  assert.equal(gitAt(dir, 'show', `${failed}:new.md`), 'worker commit');
});

test('commit mode isolates blocked work before continuing to the next task', async () => {
  const dir = project('symphony-blocked-continue-', { execution: '{ onBlocked: continue }' });
  writeFileSync(join(dir, 'docs', 'ROADMAP.md'), '# Roadmap\n\n## Phase 1\n\n- [ ] T01 — One\n- [ ] T02 — Two\n');
  writeFileSync(join(dir, 'docs', 'tasks', '02-task.md'), '# Second task\n');
  execution(dir, 'blocked', { type: 'fake_write', path: 'failed.txt', content: 'partial' });
  defaultRalphFixtures(dir, 'T02');
  assert.equal(await main(['run', '--foreground', '--root', dir]), 2);
  assert.equal(gitAt(dir, 'ls-files', 'failed.txt'), '');
  assert.equal(existsSync(join(dir, 'failed.txt')), false);
  const failed = gitAt(dir, 'for-each-ref', '--format=%(refname)', 'refs/symphony/checkpoints/T01/failed-*');
  assert.equal(gitAt(dir, 'show', failed + ':failed.txt'), 'partial');
  const db = openStore(resolvePaths(dir));
  try { assert.equal(db.getTask('T02')?.status, 'done'); } finally { db.close(); }
});

test('fresh roadmap forward references retain every edge and sort position', async () => {
  const dir = project('symphony-forward-');
  writeFileSync(join(dir, 'docs', 'ROADMAP.md'), '# Roadmap\n\n## Phase 1\n\n- [ ] T01 — One\n- [ ] T02 — Two\n- [ ] T03 — Three\n');
  for (let i = 1; i <= 3; i++) {
    const header = i === 3 ? '' : `---\ndependsOn: T0${i + 1}\n---\n`;
    writeFileSync(join(dir, 'docs', 'tasks', `0${i}-task.md`), header + '# Task\n');
  }
  assert.equal(await main(['run', '--foreground', '--dry-run', '--root', dir]), 0);
  const db = openStore(resolvePaths(dir));
  try {
    assert.deepEqual(db.listTasks().map(t => t.id), ['T01', 'T02', 'T03']);
    assert.deepEqual(db.getTaskDependencies('default', 'T01'), ['T02']);
    assert.deepEqual(db.getTaskDependencies('default', 'T02'), ['T03']);
  } finally { db.close(); }
});

test('execution ending during timeoutCheck drains the checker before SQLite shutdown', async () => {
  const dir = project('symphony-check-drain-', {
    timeoutCheck: '{ enabled: true, initialDelayMin: 0.001, intervalMin: 1 }',
  });
  execution(dir, 'done', { type: 'fake_sleep', ms: 500 });
  writeFixture(dir, 'timeout_check.timeout_check.jsonl', [
    JSON.stringify({ type: 'fake_sleep', ms: 6000 }),
    JSON.stringify({ type: 'result', subtype: 'success', result: 'VERDICT: kill_and_rerun' }),
  ]);
  assert.equal(await main(['run', '--foreground', '--root', dir]), 0);
  const db = openStore(resolvePaths(dir));
  try {
    const checks = db.listSessions().filter(s => s.kind === 'timeout_check');
    assert.equal(checks.length, 1);
    assert.equal(checks[0].status, 'interrupted');
    assert.ok(checks[0].ended_at);
    assert.equal(db.getTask('T01')?.timeout_kills, 0);
  } finally { db.close(); }
});

test('a failed safety checkpoint halts without cleaning up the worker files', async () => {
  const dir = project('symphony-failed-save-', { git: '{ checkpointMode: ref }' });
  // Git cannot stage a nested repository that has no checked out commit.
  execution(dir, 'blocked', { type: 'fake_write', path: 'valuable.txt', content: 'keep' },
    { type: 'fake_run', command: 'git init -q unborn-child' });
  assert.equal(await main(['run', '--foreground', '--root', dir]), 3);
  assert.equal(readFileSync(join(dir, 'valuable.txt'), 'utf8'), 'keep');
  const db = openStore(resolvePaths(dir));
  try { assert.match(db.latestRun()?.halt_reason ?? '', /preserve failed work/); }
  finally { db.close(); }
});

test('impact policy requires consequences for blocking reviews and keeps legacy protocols compatible',async()=>{
  const {parseReviewVerdict}=await import('../src/advisor/index.js');
  const {parseReviewPassOutput}=await import('../src/goals/review.js');
  const impact='Saving the document loses all edits.';
  const post=(consequence?:string)=>JSON.stringify({verdict:'NEEDS_CHANGES',findings:[
    {findingId:'save',reason:'Incorrect field',blocking:true,impact:consequence}]});
  assert.equal(parseReviewVerdict(post()).verdict,'NEEDS_CHANGES');
  assert.equal(parseReviewVerdict(post(),true).verdict,undefined);
  assert.equal(parseReviewVerdict(post(impact),true).verdict,'NEEDS_CHANGES');
  const review=(consequence?:string)=>JSON.stringify({verdict:'needs_work',summary:'save',
    newFindings:[{findingKey:'save',title:'save',severity:'high',detail:'field',recommendation:'fix',impact:consequence}]});
  assert.equal(parseReviewPassOutput(review()).ok,true);
  assert.equal(parseReviewPassOutput(review(),'high').ok,false);
  const out=parseReviewPassOutput(review(impact),'high');
  assert.ok(out.ok && out.value.newFindings[0].detail.startsWith(impact));
});

test('only a passed receipt for the exact current tree can satisfy the review boundary',async()=>{
  const {currentVerification}=await import('../src/ralph/executor.js');
  const pass={verification_state:'passed' as const,verified_tree_sha:'abc'};
  assert.equal(currentVerification(pass,'abc'),true);
  assert.equal(currentVerification(pass,'def'),false);
  assert.equal(currentVerification(pass),false);
  assert.equal(currentVerification({...pass,verification_state:'failed'},'abc'),false);
});
