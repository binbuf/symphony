import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tempDir, writeFakeFixture, writeFakeProject, writeRoadmapTask } from './helpers.js';
import { resolvePaths } from '../src/paths.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { openMemoryStore, openStore } from '../src/store/index.js';
import { git } from '../src/git.js';
import { acceptanceExcludes } from '../src/acceptance.js';
import { actionable, adjudicate, consume, pending } from '../src/advisor/adjudication.js';
import { canonical } from '../src/goals/contract.js';
import { document, observations, hash } from '../src/advisor/evidence.js';
import {
  buildContextPack,
  loadAndSyncTasks,
  makeRunner,
  newRunControl,
  runTask,
  runRalphLoop,
  isolateFailedWork,
  type SharedRunCtx,
} from '../src/ralph/index.js';

const finding = { findingId: 'f', blocking: true, reason: 'unnecessary' };
const rejected = { verdict: 'NEEDS_CHANGES', feedback: 'check', findings: [finding] };
function answers(evidence: unknown) {
  const evidenceRefs = [evidence];
  return [
    { version: 1, findingResponses: [{ findingId: 'f', position: 'DISPUTE', reason: 'required', evidenceRefs }] },
    {
      version: 1,
      dispositions: [{ findingId: 'f', action: 'withdrawn', reason: 'rechecked', evidenceRefs }],
      decision: { verdict: 'APPROVED', feedback: 'ok' },
    },
  ];
}
function setup(t: TestContext) {
  const root = tempDir('review-recovery-');
  writeFakeProject(root);
  const paths = resolvePaths(root);
  const store = openMemoryStore();
  t.after(() => store.close());
  const { config } = loadConfig(paths);
  config.advisor.enabled = true;
  config.advisor.preReview = false;
  config.models.author = { provider: 'fake', model: 'fixture-media' };
  config.models.advisor = { provider: 'fake', model: 'fixture-image' };
  config.verify.command = 'node -e "process.exit(0)"';
  store.createRun({ id: 'r', pid: process.pid, status: 'running' });
  const ctx: SharedRunCtx = {
    paths,
    config,
    store,
    runId: 'r',
    taskSet: 'default',
    flags: {},
    log: createLogger(),
    env: {},
    control: newRunControl(),
    modeScope: 'roadmap',
    goal: 'g',
    taskBodies: new Map(),
    exclude: acceptanceExcludes(paths),
    protectedPaths: [],
  };
  const loaded = loadAndSyncTasks(ctx);
  ctx.taskBodies = loaded.bodies;
  return { ctx, store, root, task: loaded.tasks[0] };
}
function seed(store: ReturnType<typeof openMemoryStore>, gate: string, subject: string, phase = 'active') {
  store.db
    .prepare(
      "INSERT INTO advisor_disputes(id,task_set,gate,subject,binding,original,phase,rebuttals) VALUES(?,'default',?,?,'b','{}',?,1)",
    )
    .run(gate + subject, gate, subject, phase);
}

test('makeRunner lets a producer provide read-only media evidence but only an independent reviewer can withdraw', async (t) => {
  const { ctx, store, root } = setup(t);
  const { digest } = await import('../src/pilot/evidence.js');
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const attachment = {
    bytes,
    artifactId: 'header',
    sha256: digest(bytes),
    byteLength: bytes.length,
    modality: 'image' as const,
    mimeType: 'image/png',
  };
  const replies = answers({ kind: 'artifact', id: 'header', sha256: attachment.sha256, region: 'top' });
  writeFakeFixture(root, 'adjudication-T01.author_review.jsonl', JSON.stringify(replies[0]));
  writeFakeFixture(root, 'adjudication-T01.art_pass.jsonl', JSON.stringify(replies[1]));
  store.createSession({
    id: 'producer',
    provider: 'fake',
    model: 'fixture-media',
    taskId: 'T01',
    kind: 'execution',
    runId: 'r',
    status: 'done',
  });
  const run = makeRunner(ctx);
  const req = {
    kind: 'art_pass' as const,
    role: 'advisor' as const,
    prompt: 'review',
    taskId: 'T01',
    attachments: [attachment],
  };
  assert.equal((await run({ ...req, role: 'author' })).ok, false);
  const result = await adjudicate(
    {
      store,
      config: ctx.config,
      env: {},
      set: 'default',
      gate: 'art_pass',
      subject: '1',
      binding: () => 1,
      manifest: () => observations({ store, set: 'default', tree: 'x', scopes: [], attachments: [attachment] }),
      claims: (s) => actionable(s, ['NEEDS_CHANGES']),
      validate: () => undefined,
    },
    run,
    req,
    async () => ({ ok: true, text: JSON.stringify(rejected) }),
  );
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.withdrawn, ['f']);
  const sessions = store.listSessions().filter((s) => s.id !== 'producer');
  assert.deepEqual(
    sessions.map((s) => s.kind),
    ['author_review', 'art_pass'],
  );
  assert.ok(sessions.every((s) => s.read_only));
});

test('accept and supersession retire only owned active and ready disputes', (t) => {
  const { store } = setup(t);
  store.upsertTask({ id: 'D01', title: 'goal', modeScope: 'goals' });
  for (const id of ['D01', 'T01']) {
    seed(store, 'pivot', id);
    seed(store, 'advisor_post', id, 'ready');
  }
  store.updateTask('T01', 'default', { status: 'accepted' });
  assert.equal(pending(store, 'default', 'pivot', 'T01'), undefined);
  assert.equal(pending(store, 'default', 'advisor_post', 'T01'), undefined);
  assert.ok(pending(store, 'default', 'pivot', 'D01'));
  store.updateTask('D01', 'default', { status: 'superseded' });
  assert.equal(pending(store, 'default', 'pivot', 'D01'), undefined);
  assert.equal(pending(store, 'default', 'advisor_post', 'D01'), undefined);
});
test('reset with identical task ID and evidence gets a new allowance without replaying history', async (t) => {
  const { ctx, store } = setup(t);
  const proof = document('input', 'spec');
  const ids = new Set<string>();
  for (const phase of ['applied', 'ready', 'active']) {
    const replies = answers(proof.ref);
    const result = await adjudicate(
      {
        store,
        config: ctx.config,
        env: {},
        set: 'default',
        gate: 'advisor_post',
        subject: 'T01',
        binding: () => 1,
        manifest: () => [proof],
        claims: (s) => actionable(s, ['NEEDS_CHANGES']),
        validate: () => undefined,
      },
      async () => ({ ok: phase !== 'active', text: JSON.stringify(replies.shift()) }),
      { kind: 'advisor_post', role: 'advisor', prompt: 'review' },
      async () => ({ ok: true, text: JSON.stringify(rejected) }),
    );
    const id = pending(store, 'default', 'advisor_post', 'T01')?.id;
    assert.ok(id, result.error);
    assert.equal(result.ok, phase !== 'active');
    ids.add(id);
    if (phase === 'applied') consume(store, result.decision);
    store.deleteTask('T01');
    assert.equal(pending(store, 'default', 'advisor_post', 'T01'), undefined);
    store.upsertTask({ id: 'T01', title: 'Do work' });
  }
  assert.equal(ids.size, 3);
  assert.equal(store.db.prepare('SELECT count(*) n FROM advisor_finding_events').get()?.n, 2);
});
test('pending pivot prevents a silent roadmap reopen, and goal disputes cannot hold a roadmap', async (t) => {
  const { ctx, store, root } = setup(t);
  store.upsertTask({ id: 'D01', title: 'goal', modeScope: 'goals' });
  seed(store, 'advisor_post', 'D01');
  ctx.control.pauseRequested = true;
  assert.equal((await runRalphLoop(ctx)).status, 'paused');
  seed(store, 'pivot', 'T01');
  writeRoadmapTask(root, 'T01', 'Changed');
  assert.throws(() => loadAndSyncTasks(ctx), /active work|pending review/i);
  assert.ok(pending(store, 'default', 'pivot', 'T01'));
});
test('review notes appear once, and pilot evidence cannot cross task sets', (t) => {
  const { store } = setup(t);
  store.addNote({
    taskSet: 'default',
    taskId: 'T01',
    modeScope: 'roadmap',
    category: 'adjudication',
    title: 'Test',
    content: 'uniqueobservation',
    importance: 3,
  });
  const pack = buildContextPack({ store, taskId: 'T01', modeScope: 'roadmap', taskTitle: 'uniqueobservation' });
  assert.equal(pack.split('uniqueobservation').length - 1, 1);
  assert.throws(
    () =>
      observations({
        store,
        set: 'default',
        tree: 'abc',
        scopes: [],
        pilot: { store, row: { task_set: 'other', id: 'w' } } as any,
      }),
    /task set/i,
  );
});

function taskFixtures(ctx: SharedRunCtx, pivot: boolean) {
  const root = ctx.paths.root;
  writeFileSync(join(root, '.gitignore'), '.symphony/\n');
  git(root, ['add', '.gitignore', 'docs']);
  git(root, ['commit', '-qm', 'plan']);
  ctx.protectedPaths = ['README.md'];
  ctx.exclude = [...ctx.exclude, 'README.md'];
  const proof = document('task', ctx.taskBodies.get('T01')!);
  const [author, reviewer] = answers(proof.ref);
  const proposal = { subtasks: [{ title: 'Check output' }] };
  if (pivot) {
    writeFakeFixture(root, 'T01.ralph_end.jsonl', JSON.stringify({ sliceComplete: true, pivot: proposal }));
    Object.assign(reviewer, { proposalDigest: hash(canonical(proposal)) });
  }
  const dir = join(root, '.symphony', 'fixtures');
  const file = join(dir, 'T01.execution.jsonl');
  writeFileSync(
    file,
    JSON.stringify({ type: 'fake_write', path: 'slice.txt', content: 'partial work' }) +
      '\n' +
      readFileSync(file, 'utf8'),
  );
  writeFakeFixture(root, 'T01.advisor_post.jsonl', JSON.stringify(rejected));
  writeFakeFixture(root, 'adjudication-T01.author_review.jsonl', JSON.stringify(author));
  writeFakeFixture(root, 'adjudication-T01.advisor_post.jsonl', JSON.stringify(reviewer));
}

test('pivot restart preserves the clean pre-task baseline and resumes once before another worker', async (t) => {
  const { ctx, store, root, task } = setup(t);
  taskFixtures(ctx, true);
  store.db.exec(
    "CREATE TRIGGER interrupt BEFORE UPDATE OF phase ON advisor_disputes WHEN NEW.phase='applied' BEGIN SELECT RAISE(ABORT,'interruption'); END",
  );
  await assert.rejects(runTask(ctx, task), /interruption/);
  const before = store.getTask('T01')!;
  assert.equal(pending(store, 'default', 'pivot')?.phase, 'ready');
  assert.ok(before.pre_task_ref);
  assert.ok(existsSync(join(root, 'slice.txt')));
  store.db.exec('DROP TRIGGER interrupt');
  store.updateTask('T01', 'default', { status: 'pending' });
  ctx.control.pauseRequested = true;
  const sessions = store.listSessions().length;
  const result = await runTask(ctx, task);
  assert.equal(result.kind, 'paused', JSON.stringify(result));
  assert.equal(store.listSessions().length, sessions);
  assert.equal(store.pendingSubtasks('T01', 'default').length, 1);
  assert.equal(store.getTask('T01')!.pre_task_ref, before.pre_task_ref);
  assert.equal(store.getTask('T01')!.pre_protected_snapshot_json, before.pre_protected_snapshot_json);
  assert.equal(isolateFailedWork(ctx, task), undefined);
  assert.equal(existsSync(join(root, 'slice.txt')), false);
});

for (const pivot of [true, false])
  test(
    'protected edit at apply blocks without losing the operator document ' + (pivot ? 'pivot' : 'post'),
    async (t) => {
      const { ctx, store, task, root } = setup(t);
      taskFixtures(ctx, pivot);
      const tx = store.transaction.bind(store);
      let injected = false;
      store.transaction = (fn) => {
        if (!injected && pending(store, 'default', pivot ? 'pivot' : 'advisor_post')?.phase === 'ready') {
          injected = true;
          writeFileSync(join(root, 'README.md'), 'operator edit');
        }
        return tx(fn);
      };
      const result = await runTask(ctx, task);
      assert.ok(injected, JSON.stringify(result));
      assert.equal(result.kind, 'blocked');
      assert.equal(result.protectedDrift, true);
      assert.equal(store.getTask(task.id)?.status, 'blocked');
      assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), 'operator edit');
      assert.equal(store.pendingSubtasks('T01', 'default').length, 0);
      assert.equal(store.getTask(task.id)?.post_rejections, 0);
      assert.equal(
        store.db.prepare("SELECT count(*) n FROM events WHERE type='protected_docs_modified'").get()?.n,
        1,
      );
    },
  );

test('schema inventory matches migrated advisor tables', (t) => {
  const store = openMemoryStore();
  t.after(() => store.close());
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(
    readme.includes('SQLite schema version ' + store.db.prepare('PRAGMA user_version').get()?.user_version),
  );
  for (const row of store.db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'advisor_%'")
    .all())
    assert.ok(readme.includes(String(row.name)));
});

test('route case and whitespace cannot create independence, and a reviewer may escalate to BLOCKED', async (t) => {
  const { ctx, store } = setup(t);
  const proof = document('input', 'spec');
  const replies = answers(proof.ref);
  const run = () =>
    adjudicate(
      {
        store,
        config: ctx.config,
        env: {},
        set: 'default',
        gate: 'advisor_post',
        subject: 'T01',
        binding: () => 1,
        manifest: () => [proof],
        claims: (s) => actionable(s, ['NEEDS_CHANGES']),
        validate: () => undefined,
      },
      async () => ({ ok: true, text: JSON.stringify(replies.shift()) }),
      { kind: 'advisor_post', role: 'advisor', prompt: 'review' },
      async () => ({ ok: true, text: JSON.stringify(rejected) }),
    );
  ctx.config.models.advisor = { provider: 'fake', model: ' FIXTURE-media ' };
  assert.equal((await run()).text, JSON.stringify(rejected));
  assert.equal(replies.length, 2);
  ctx.config.models.advisor = { provider: 'fake', model: 'independent' };
  Object.assign(replies[1], {
    decision: { ...rejected, verdict: 'BLOCKED' },
    dispositions: [{ findingId: 'f', action: 'upheld', reason: 'cannot proceed', evidenceRefs: [] }],
  });
  const result = await run();
  assert.equal(result.ok, true, result.error);
  assert.equal(JSON.parse(result.text).verdict, 'BLOCKED');
  assert.equal(replies.length, 0);
});

test('opening a pre-revision v18 store installs task generation support without replacing history', () => {
  const file = join(tempDir('review-preview-'), 'preview.db');
  const db = openStore(file);
  seed(db, 'code_review', '12');
  db.db.exec(
    'DROP TRIGGER advisor_task_closed; DROP TRIGGER advisor_task_deleted; DROP TABLE advisor_task_epochs',
  );
  db.close();
  const upgraded = openStore(file);
  try {
    assert.ok(pending(upgraded, 'default', 'code_review', '12'));
    upgraded.upsertTask({ id: 'T01', title: 'task' });
    seed(upgraded, 'pivot', 'T01');
    upgraded.deleteTask('T01');
    assert.equal(pending(upgraded, 'default', 'pivot', 'T01'), undefined);
  } finally {
    upgraded.close();
  }
});
