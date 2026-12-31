import assert from 'node:assert/strict';
import { DEFAULTS } from '../src/config.js';
import { openBlockingFindings, recoverTaskReviews } from '../src/goals/review.js';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectTaskSet, openMemoryStore, openStore, checkSqliteCapabilities, MIGRATIONS } from '../src/store/index.js';
import { resolvePaths } from '../src/paths.js';
import { tempDir } from './helpers.js';

test('v20 upgrade reconciles old superseded goal descendants without affecting roadmap work',()=>{
  const file=join(tempDir(),'legacy.db');
  const db=new DatabaseSync(file);
  for(const m of MIGRATIONS.filter(m=>m.version<=19)){
    db.exec(m.sql);
    db.prepare('INSERT INTO schema_migrations VALUES (?,?,?)').run(m.version,m.name,'then');
  }
  db.exec('PRAGMA user_version=19');
  for(const mode of ['goals','roadmap']){
    for(const [id,parent,status] of [['a',null,'superseded'],['b','a','running'],['c','b','pending'],['d','a','done']]){
      db.prepare("INSERT INTO tasks(id,parent_id,task_set,mode_scope,title,sort_order,status,created_at,updated_at) VALUES(?,?,?,?,'work',1,?,'t','t')")
        .run(id,parent,mode,mode,status);
    }
  }
  db.close();
  const store=openStore(file);
  try{
    assert.equal(store.getTask('b','goals')?.status,'superseded');
    assert.equal(store.getTask('c','goals')?.status,'superseded');
    assert.equal(store.getTask('d','goals')?.status,'done');
    assert.equal(store.getTask('b','roadmap')?.status,'running');
  }finally{store.close();}
});

test('pilot inspection leaves a closed controller untouched and sees live WAL history', () => {
  const paths = resolvePaths(tempDir('pilot-wal-'));
  openStore(paths).close();
  const before = readdirSync(paths.symphony);
  assert.equal(inspectTaskSet(paths, 'pilot', true).nonempty, false);
  assert.deepEqual(readdirSync(paths.symphony), before);
  const store = openStore(paths);
  try {
    store.createRun({ id: 'live', taskSet: 'pilot', pid: process.pid });
    assert.equal(inspectTaskSet(paths, 'pilot', true).nonempty, true);
  } finally { store.close(); }
});

test('pilot v8 migration preserves v7 history, refuses reuse, binds runs and survives reopen', () => {
  const path = join(tempDir('pilot-store-'), 'controller.db');
  const v7 = new DatabaseSync(path);
  for (const m of MIGRATIONS.filter(m => m.version <= 7)) {
    v7.exec(m.sql);
    v7.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(m.version, m.name, 'then');
  }
  v7.exec(`PRAGMA user_version=7;
    INSERT INTO runs(id, task_set, pid, status, started_at, heartbeat_at) VALUES ('prior','old',1,'done','then','then');
    INSERT INTO tasks(id, task_set, title, sort_order, status, created_at, updated_at, verification_state, verified_tree_sha)
      VALUES ('T01','tasks-only','task',1,'done','then','then','passed','tree');
    INSERT INTO goal_set_state(task_set, base_sha, created_at, updated_at) VALUES ('goals-only','base','then','then');
    INSERT INTO approvals(task_set, task_id, criterion_id, approver, revision_tree, evidence_hash, created_at)
      VALUES ('approved','G01','c1','owner','tree','digest','then');`);
  v7.close();
  const paths = { ...resolvePaths(), db: path };
  assert.equal(inspectTaskSet(paths, 'APPROVED', true).nonempty, true);
  assert.equal(inspectTaskSet(paths, 'fresh', true).nonempty, false);
  const before = new DatabaseSync(path, { readOnly: true });
  assert.equal(before.prepare('PRAGMA user_version').get()?.user_version, 7);
  before.close();
  const store = openStore(path);
  const identity = { id: 'a'.repeat(32), taskSet: 'pilot', ownerRoot: join(process.cwd(), 'owner'),
    commonGitDir: join(process.cwd(), 'owner', '.git'), workspacesDir: join(process.cwd(), 'private'), baseSha: 'b'.repeat(40) };
  try {
    assert.equal(store.getRun('prior')?.workspace_id, null);
    assert.equal(store.getTask('T01', 'tasks-only')?.verified_tree_sha, 'tree');
    assert.equal(store.db.prepare('SELECT evidence_hash FROM approvals').get()?.evidence_hash, 'digest');
    for (const taskSet of ['old', 'tasks-only', 'goals-only', 'approved', 'default', '../x']) {
      assert.throws(() => store.prepareWorkspace({ ...identity, taskSet }), /task set/);
    }
    const row = store.prepareWorkspace(identity);
    assert.equal(row.status, 'preparing');
    assert.equal(row.active_elapsed_ms, 0);
    assert.equal(row.expires_at, null);
    const expiring = store.prepareWorkspace({ ...identity, taskSet: 'ttl', id: 'd'.repeat(32), ttlHours: 72 });
    assert.equal(Date.parse(expiring.expires_at!) - Date.parse(expiring.created_at), 72 * 3600000);
    assert.throws(() => store.prepareWorkspace({ ...identity, taskSet: 'zero', id: 'e'.repeat(32), ttlHours: 0 }), /expiry/);
    assert.throws(() => store.prepareWorkspace({ ...identity, taskSet: 'PILOT', id: 'f'.repeat(32) }), /bound/);
    assert.equal(row.branch, 'symphony/pilot/' + identity.id);
    assert.equal(row.worktree_path, join(identity.workspacesDir, row.repo_hash, row.id, 'worktree'));
    assert.throws(() => store.prepareWorkspace({ ...identity, id: 'c'.repeat(32) }), /bound/);
    assert.throws(() => store.createRun({ id: 'legacy', pid: 1, taskSet: 'pilot' }), /workspace/);
    assert.throws(() => store.createRun({ id: 'wrong', pid: 1, taskSet: 'other', mode: 'goals', workspaceId: row.id }), /workspace/);
    assert.throws(() => store.createRun({ id: 'roadmap', pid: 1, taskSet: 'pilot', workspaceId: row.id }), /workspace/);
    store.createRun({ id: 'ok', pid: 1, taskSet: 'pilot', mode: 'goals', workspaceId: row.id });
    assert.throws(() => store.updateRun('ok', { mode: 'roadmap' }), /workspace/);
  } finally { store.close(); }
  const again = openStore(path);
  try {
    assert.equal(again.getWorkspace('pilot')?.id, identity.id);
    assert.equal(again.getRun('ok')?.workspace_id, identity.id);
    assert.equal(again.createRun({ id: 'standard', pid: 1 }).workspace_id, null);
    assert.deepEqual(again.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { again.close(); }
});

test('SQLite FTS5 search reflects INSERT, UPDATE and DELETE immediately for notes and decisions', () => {
  const store = openMemoryStore();
  try {
    const note = store.addNote({ category: 'learning', title: 'FTS triggers', content: 'trigger synchronized sqlite memory', tags: ['db'] });
    assert.equal(store.searchNotes('synchronized').length, 1);
    assert.equal(store.searchNotes('synchronized')[0].id, note.id);

    // Update via direct SQL exercises the UPDATE trigger.
    store.db.prepare('UPDATE knowledge_notes SET content = ? WHERE id = ?').run('updated alpha content', note.id);
    assert.equal(store.searchNotes('synchronized').length, 0);
    assert.equal(store.searchNotes('alpha').length, 1);

    const decision = store.addDecision({ kind: 'pivot', summary: 'Use SQLite memory', rationale: 'FTS5 bm25 ranking' });
    assert.equal(store.searchDecisions('bm25').length, 1);
    store.db.prepare('UPDATE decisions SET rationale = ? WHERE id = ?').run('changed rationale beta', decision.id);
    assert.equal(store.searchDecisions('bm25').length, 0);
    assert.equal(store.searchDecisions('beta').length, 1);
    assert.equal(store.searchMemory('beta').decisions.length, 1);

    store.deleteNote(note.id);
    assert.equal(store.searchNotes('alpha').length, 0);
    store.deleteDecision(decision.id);
    assert.equal(store.searchDecisions('beta').length, 0);
  } finally {
    store.close();
  }
});

test('review history is recent, queue FIFO and late blockers never hidden', () => {
  const db = openMemoryStore();
  try {
    db.createRun({ id: 'r', pid: process.pid, status: 'running' });
    const base = { runId: 'r', reviewedTreeSha: 't', goalsSha256: 'g', designManifestSha256: 'd', triggerReason: 'every_task' };
    for (let cycleNum = 1; cycleNum <= 20; cycleNum++) {
      db.createReviewPass({ ...base, cycleNum, passKind: 'code_review' });
    }
    for (const passKind of ['code_review', 'art_pass'] as const) {
      for (let i = 0; i <= 200; i++) db.upsertReviewFinding({
        ...base, cycleNum: 1, passKind, reviewPassId: 1, findingKey: String(i),
        severity: i === 200 ? 'critical' : 'low', category: 'general', title: 'issue', detail: 'detail', recommendation: 'fix',
      });
    }
    assert.equal(openBlockingFindings(db, 'default', DEFAULTS).length, 2);
    assert.equal(openBlockingFindings(db, 'other', DEFAULTS).length, 0);
    const config = structuredClone(DEFAULTS);
    config.goals.artPass.minBlockingSeverity = 'low';
    assert.equal(openBlockingFindings(db, 'default', config).length, 202);
    assert.deepEqual(db.recentReviewPasses('default', 8).map(p => p.id), [13,14,15,16,17,18,19,20]);
    assert.deepEqual(db.listReviewPasses({ status: 'pending', limit: 2 }).map(p => p.id), [1,2]);
  } finally { db.close(); }
});

test('pre-existing rows created before FTS5 migration become searchable via rebuild', () => {
  const dir = tempDir('symphony-store-mig-');
  const dbPath = join(dir, 'symphony.db');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(MIGRATIONS[0].sql);
  legacy.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (1, ?, ?)').run('core-schema', new Date().toISOString());
  legacy.exec('PRAGMA user_version = 1');
  legacy.prepare(`INSERT INTO knowledge_notes (task_set, category, title, content, scope_paths, tags, importance, created_at)
    VALUES ('default', 'learning', 'Legacy note', 'preexisting rebuildable content', '[]', '[]', 2, ?)`).run(new Date().toISOString());
  legacy.prepare(`INSERT INTO decisions (task_set, kind, summary, rationale, affected_tasks, created_at)
    VALUES ('default', 'design', 'Legacy decision', 'searchable rebuildable rationale', '[]', ?)`).run(new Date().toISOString());
  legacy.close();

  const store = openStore(dbPath);
  try {
    assert.equal(store.searchNotes('rebuildable').length, 1);
    assert.equal(store.searchNotes('rebuildable',{modeScope:'goals'}).length,1);
    assert.equal(store.listNotes({modeScope:'roadmap'})[0]?.mode_scope,'project');
    assert.equal(store.searchDecisions('searchable').length, 1);
    const versions = store.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>;
    assert.deepEqual(versions.map((v) => v.version), MIGRATIONS.map((m) => m.version));
  } finally {
    store.close();
  }
  // Re-opening is idempotent and does not duplicate migrations or rows.
  const again = openStore(dbPath);
  try {
    assert.equal(again.searchNotes('rebuildable').length, 1);
    const count = again.db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number };
    assert.equal(Number(count.c), MIGRATIONS.length);
  } finally {
    again.close();
  }
});

test('event retention prunes old/excess stream rows while keeping milestone events', () => {
  const store = openMemoryStore();
  try {
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    store.addEvent({ type: 'stream', message: 'old stream', createdAt: old });
    for (let i = 0; i < 4; i++) store.addEvent({ type: 'stream', message: `new ${i}` });
    store.addEvent({ type: 'status', message: 'milestone status', createdAt: old });
    store.addEvent({ type: 'watch', message: 'milestone watch', createdAt: old });
    const res = store.pruneEvents({ retentionDays: 7, maxStreamRows: 2 });
    assert.ok(res.deleted >= 3);
    const remaining = store.listEvents({ limit: 100 });
    assert.equal(remaining.filter((e) => e.type === 'stream').length, 2);
    assert.equal(remaining.filter((e) => e.type === 'status').length, 1);
    assert.equal(remaining.filter((e) => e.type === 'watch').length, 1);
  } finally {
    store.close();
  }
});

test('store persists runs, sessions, gates, approvals, steering and memory export; WAL reopens cleanly', () => {
  const dir = tempDir('symphony-store-');
  const dbPath = join(dir, 'symphony.db');
  let store = openStore(dbPath);
  store.createRun({ id: 'r1', pid: process.pid, status: 'running' });
  store.createSession({ id: 's1', runId: 'r1', kind: 'execution', role: 'workhorse', provider: 'fake', status: 'running' });
  store.finishSession('s1', { status: 'ok', summary: 'done', cost_usd: 0.5 });
  store.addRunCost('r1', 0.5);
  store.addNote({ category: 'handoff', title: 'Handoff', content: 'Next step', importance: 3 });
  store.addDecision({ kind: 'pivot', summary: 'Reorder', rationale: 'Dependency changed', affectedTasks: ['T02'] });
  store.recordGateResult({ taskId: 'T01', criterionId: 'c1', gateKind: 'verify', status: 'pass', revisionTree: 'tree1', evidence: [{ kind: 'command-output', outputTail: 'ok' }] });
  store.recordApproval({ taskId: 'T01', criterionId: 'c1', approver: 'alice', revisionTree: 'tree1', evidenceHash: 'h1', note: 'lgtm' });
  store.addSteering({ taskId: 'T01', note: 'keep API stable', author: 'bob' });
  const control = store.enqueueControl({ targetRunId: 'r1', action: 'pause' });
  assert.equal(control.status, 'pending');
  store.expireStaleControls('r2');
  assert.equal(store.listControl({ targetRunId: 'r1' })[0].status, 'expired');
  assert.equal(store.listGateResults('T01')[0].status, 'pass');
  assert.equal(store.listApprovals('T01')[0].approver, 'alice');
  assert.equal(store.pendingSteering('default', 'T01').length, 1);
  const md = store.exportMemoryMarkdown();
  assert.match(md, /Handoff/);
  assert.match(md, /Reorder/);
  store.close();
  assert.ok(existsSync(dbPath));
  store = openStore(dbPath);
  assert.equal(store.getRun('r1')?.total_cost_usd, 0.5);
  assert.equal(store.listSessions({ runId: 'r1' })[0].cost_usd, 0.5);
  store.close();
});

test('SQLite capability detection reports Node 24 + FTS5 available in this runtime', () => {
  const caps = checkSqliteCapabilities();
  assert.equal(caps.ok, true, caps.reason);
  assert.equal(caps.fts5, true);
});

test('listEvents returns the newest N events ascending by default, while afterId pages forward', () => {
  const store = openMemoryStore();
  try {
    for (let i = 0; i < 650; i++) store.addEvent({ type: 'stream', message: `stream ${i}` });
    const critical = store.addEvent({ type: 'error', level: 'error', message: 'newest critical error' });
    const latest = store.listEvents({ limit: 300 });
    assert.equal(latest.length, 300);
    assert.equal(latest[latest.length - 1].id, critical.id);
    assert.ok(latest.some((e) => /newest critical error/.test(e.message)));
    assert.deepEqual(latest.map((e) => e.id), [...latest.map((e) => e.id)].sort((a, b) => a - b));
    const page = store.listEvents({ afterId: 0, limit: 5 });
    assert.deepEqual(page.map((e) => e.message), ['stream 0', 'stream 1', 'stream 2', 'stream 3', 'stream 4']);
  } finally {
    store.close();
  }
});

test('review retry is atomic, scoped to unchanged task evidence, and never retries a capture defect', t => {
  const db = openMemoryStore();
  t.after(() => db.close());
  db.createRun({ id: 'old', pid: 1, status: 'halted' });
  db.createRun({ id: 'resume', pid: 2, status: 'running' });
  const failed = {
    runId: 'old', cycleNum: 2, passKind: 'art_pass' as const, triggerReason: 'every_task',
    sourceTaskId: 'D01', reviewedTreeSha: 't', goalsSha256: 'g', designManifestSha256: 'd',
    baseSha: 'base', reviewPolicy: 'review-v1:task-captures:' + 'a'.repeat(64),
    status: 'failed' as const, summary: 'Malformed result', coveredFiles: ['view.ts'],
  };
  const old = db.createReviewPass(failed);
  const invalid = 'review-v1:invalid-task-captures';
  const held = [
    { reviewPolicy: invalid, verdict: 'needs_work', completedAt: 'now' },
    { reviewPolicy: invalid }, { completedAt: 'now' }, { verdict: 'needs_work' },
    { goalsSha256: 'changed' }, { designManifestSha256: 'changed' }, { reviewedTreeSha: 'changed' },
    { taskSet: 'other' }, { reviewScope: 'holistic' as const, sourceTaskId: null },
  ].map(overrides => db.createReviewPass({ ...failed, ...overrides }));
  const opts = { taskSet: 'default', runId: 'resume', tree: 't', goals: 'g', design: 'd', retry: true };
  assert.deepEqual(recoverTaskReviews(db, { ...opts, retry: false }), []);
  assert.throws(() => recoverTaskReviews(db, { ...opts, runId: 'missing' }), /FOREIGN KEY/i);
  assert.deepEqual(db.getReviewPass(old.id), old);
  const [{ pass }] = recoverTaskReviews(db, opts);
  assert.equal(pass.status, 'pending');
  assert.equal(pass.review_policy, failed.reviewPolicy);
  assert.equal(pass.cycle_num, failed.cycleNum);
  assert.equal(pass.session_id, null);
  assert.deepEqual(db.getReviewPass(old.id), { ...old, status: 'superseded' });
  assert.deepEqual(recoverTaskReviews(db, opts), []);
  for (const row of held) assert.deepEqual(db.getReviewPass(row.id), row);
});

test('only a holistic review on the goal baseline covers release after migration', () => {
  const path = join(tempDir('reviews-'), 'db.sqlite');
  const legacy = new DatabaseSync(path);
  for (const m of MIGRATIONS.filter(m => m.version <= 5)) {
    legacy.exec(m.sql);
    legacy.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(m.version, m.name, 'now');
  }
  legacy.close();
  const db = openStore(path);
  try {
    db.createRun({ id: 'r', status: 'running', pid: process.pid });
    const key = { taskSet: 'default', passKind: 'code_review' as const, reviewedTreeSha: 't', goalsSha256: 'g', designManifestSha256: 'd', baseSha: 'base', reviewScope: 'holistic' as const };
    const pass = { ...key, runId: 'r', cycleNum: 1, triggerReason: 'before_stop', status: 'completed' as const, verdict: 'clean' };
    db.createReviewPass({ ...pass, reviewScope: 'task_diff' });
    db.createReviewPass({ ...pass, baseSha: 'older' });
    assert.equal(db.findCompletedReviewPass(key), undefined);
    const full = db.createReviewPass(pass);
    assert.equal(db.findCompletedReviewPass(key)?.id, full.id);
    assert.equal(db.findCompletedReviewPass({ ...key, reviewPolicy: 'changed' }), undefined);
    assert.equal(db.findCompletedReviewPass({ ...key, reviewedTreeSha: 'new' }), undefined);
    db.createReviewPass({ ...pass, status: 'failed', verdict: null });
    assert.equal(db.findCompletedReviewPass(key), undefined, 'a newer failed review must invalidate an older clean one');
  } finally { db.close(); }
});

test('pending children guard review, finalization and crash recovery', () => {
  const store = openMemoryStore();
  try {
    store.upsertTask({ id: 'D01', title: 'parent', status: 'verifying' });
    store.upsertTask({ id: 'D01.1', parentId: 'D01', title: 'child', status: 'pending' });
    for (const status of ['reviewing', 'finalizing', 'done', 'accepted']) {
      assert.throws(() => store.updateTask('D01', 'default', { status }), /pending subtask/);
      assert.equal(store.getTask('D01')?.status, 'verifying');
    }
    store.updateTask('D01.1', 'default', { status: 'done' });
    store.updateTask('D01', 'default', { status: 'reviewing' });
    assert.equal(store.getTask('D01')?.status, 'reviewing');
  } finally { store.close(); }
});
