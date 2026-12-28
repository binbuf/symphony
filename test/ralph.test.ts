import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULTS } from '../src/config.js';
import { createCheckpoint, worktreeRevision } from '../src/git.js';
import { applyPivotProposal, validatePivotProposal } from '../src/ralph/pivot.js';
import { evaluateStall, resolveFlexDecision, candidateTreeForReview, diffForReview, verifyApprovedTree } from '../src/ralph/index.js';
import { TimeoutCheckMonitor, parseTimeoutVerdict, validateVerdictFence, applyVerdictFence, performKillAndRerun } from '../src/monitors/timeout-check.js';
import { openMemoryStore, openStore } from '../src/store/index.js';
import { resolvePaths } from '../src/paths.js';
import { gitRepo, tempDir } from './helpers.js';

test('pivots reject completed/running task edits and dependency cycles, and apply valid pending changes', () => {
  const store = openMemoryStore();
  try {
    store.upsertTask({ id: 'T01', title: 'done', status: 'done', sortOrder: 0 });
    store.upsertTask({ id: 'T02', title: 'pending', status: 'pending', sortOrder: 1 });
    store.upsertTask({ id: 'T03', title: 'pending', status: 'pending', sortOrder: 2 });
    store.setTaskDependencies('default', 'T03', ['T02']);

    const completed = validatePivotProposal(store, 'default', { reorder: ['T01', 'T02'] });
    assert.equal(completed.ok, false);
    assert.match(completed.reason ?? '', /immutable/);

    const completedAffected = validatePivotProposal(store, 'default', { affected_tasks: ['T01'], summary: 'touch done' });
    assert.equal(completedAffected.ok, false);

    const cycle = validatePivotProposal(store, 'default', { dependencies: { T02: ['T03'] } });
    assert.equal(cycle.ok, false);
    assert.match(cycle.reason ?? '', /cycle/);

    const valid = applyPivotProposal(store, 'default', {
      reorder: ['T03', 'T02'],
      subtasks: [{ id: 'T02.1', title: 'Subtask', parent_id: 'T02', depends_on: [] }],
      dependencies: { T03: ['T02', 'T02.1'] },
      summary: 'reorder pending work',
      rationale: 'dependency clarification',
    }, { parentTaskId: 'T02', maxSubtaskDepth: 2, maxSubtasksPerTask: 5 });
    assert.equal(valid.ok, true, valid.issues.join('; '));
    assert.ok(store.getTask('T02.1'));
    assert.deepEqual(store.getTaskDependencies('default', 'T03').sort(), ['T02', 'T02.1']);
    assert.equal(store.listDecisions({ taskSet: 'default' }).some((d) => d.kind === 'pivot'), true);
  } finally {
    store.close();
  }
});

test('stall detection uses deterministic fingerprint repeats', () => {
  assert.deepEqual(evaluateStall('a', 0, 'b', 2), { stalled: false, repeats: 0 });
  assert.deepEqual(evaluateStall('a', 0, 'a', 2), { stalled: false, repeats: 1 });
  assert.deepEqual(evaluateStall('a', 1, 'a', 2), { stalled: true, repeats: 2 });
});

test('flex policy defaults to waiting and never silently incurs standard pricing', () => {
  const config = { ...DEFAULTS, flex: { ...DEFAULTS.flex } };
  const wait = resolveFlexDecision(config, 'flex-high', 'rate_limit', 'capacity');
  assert.equal(wait.action, 'wait');
  const block = resolveFlexDecision({ ...config, flex: { ...config.flex, maxWaitMin: 1, onMaxWaitExceeded: 'block' } }, 'flex-high', 'overloaded', 'flex capacity');
  assert.equal(block.action, 'wait');
  const standard = resolveFlexDecision({ ...config, flex: { ...config.flex, onUnavailable: 'standard' } }, 'flex-high', 'rate_limit', 'capacity');
  assert.equal(standard.action, 'standard');
  assert.equal(standard.standardVariant, 'high');
  assert.equal(resolveFlexDecision(config, 'high', 'rate_limit', 'capacity').action, 'fail');
});

test('timeoutCheck parses malformed output as inconclusive, fences verdicts, and never overlaps checks', async () => {
  assert.equal(parseTimeoutVerdict('not a verdict').verdict, 'inconclusive');
  assert.equal(parseTimeoutVerdict('{"verdict":"kill_and_rerun","diagnosis":"stuck"}').verdict, 'kill_and_rerun');
  assert.equal(parseTimeoutVerdict('VERDICT: block\nDIAGNOSIS: human needed').verdict, 'block');

  const active = { id: 's1', isRunning: true, currentCheckSeq: 2, lastAppliedCheckSeq: 1 };
  assert.equal(validateVerdictFence(active, { session_id: 's2', check_seq: 2 }).reason, 'stale_session');
  assert.equal(validateVerdictFence(active, { session_id: 's1', check_seq: 1 }).reason, 'stale_seq');
  assert.equal(validateVerdictFence(active, { session_id: 's1', check_seq: 2 }).ok, true);
  assert.equal(applyVerdictFence(active, { session_id: 's1', check_seq: 2 }).ok, true);
  assert.equal(active.lastAppliedCheckSeq, 2);
  assert.equal(validateVerdictFence(active, { session_id: 's1', check_seq: 2 }).ok, false);

  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let checks = 0;
  const verdicts: string[] = [];
  const inconclusive: string[] = [];
  const monitor = new TimeoutCheckMonitor({
    initialDelayMin: 0,
    intervalMin: 1,
    timeoutMin: 1,
    runCheck: async () => {
      checks += 1;
      await gate;
      return { ok: true, text: 'not parseable' };
    },
    buildEvidence: () => 'evidence',
    onVerdict: (c) => { verdicts.push(c.verdict); },
    onInconclusive: (c) => { inconclusive.push(c.verdict); },
    setTimeoutFn: (() => 0 as unknown as ReturnType<typeof setTimeout>) as unknown as typeof setTimeout,
    clearTimeoutFn: (() => {}) as typeof clearTimeout,
  });
  monitor.start('s1');
  const first = monitor.runOnce();
  const second = monitor.runOnce();
  assert.equal(await second, false);
  release();
  assert.equal(await first, true);
  assert.equal(checks, 1);
  assert.equal(inconclusive.length, 1);
  assert.equal(verdicts.length, 0, 'malformed/inconclusive response must not invoke an action verdict');
  monitor.stop();
});

test('kill_and_rerun checkpoints before kill, awaits full exit before rerun, and bounds reruns', async () => {
  const order: string[] = [];
  const first = await performKillAndRerun({
    diagnosis: 'stuck',
    priorReruns: 0,
    maxReruns: 2,
    checkpoint: () => { order.push('checkpoint'); return 'refs/symphony/checkpoints/T01/timeout'; },
    kill: () => { order.push('kill'); },
    awaitExit: async () => { order.push('await_exit'); },
    recordDiagnosis: () => { order.push('note'); },
    rerun: () => { order.push('rerun'); },
    block: () => { order.push('block'); },
  });
  assert.equal(first.action, 'rerun');
  assert.deepEqual(order, ['checkpoint', 'kill', 'await_exit', 'note', 'rerun']);
  const blockedOrder: string[] = [];
  const second = await performKillAndRerun({
    diagnosis: 'still stuck',
    priorReruns: 2,
    maxReruns: 2,
    checkpoint: () => { blockedOrder.push('checkpoint'); return undefined; },
    kill: () => { blockedOrder.push('kill'); },
    awaitExit: async () => { blockedOrder.push('await_exit'); },
    recordDiagnosis: () => { blockedOrder.push('note'); },
    rerun: () => { blockedOrder.push('rerun'); },
    block: () => { blockedOrder.push('block'); },
  });
  assert.equal(second.action, 'blocked');
  assert.deepEqual(blockedOrder, ['checkpoint', 'block']);

  // A failed process-tree shutdown must never rerun the session.
  const unsafe: string[] = [];
  const third = await performKillAndRerun({
    diagnosis: 'tree survived',
    priorReruns: 0,
    maxReruns: 2,
    checkpoint: () => { unsafe.push('checkpoint'); return 'refs/symphony/checkpoints/T01/timeout'; },
    kill: () => { unsafe.push('kill'); },
    awaitExit: async () => { unsafe.push('await_exit'); throw new Error('pid still alive'); },
    recordDiagnosis: () => { unsafe.push('note'); },
    rerun: () => { unsafe.push('rerun'); },
    block: () => { unsafe.push('block'); },
  });
  assert.equal(third.action, 'blocked');
  assert.deepEqual(unsafe, ['checkpoint', 'kill', 'await_exit', 'note', 'block']);
});

test('checkpointMode ref candidate diff is non-empty and approval is invalidated on tree drift', () => {
  const dir = tempDir('symphony-ref-');
  gitRepo(dir);
  const paths = resolvePaths(dir);
  const config = { ...DEFAULTS, git: { ...DEFAULTS.git, checkpointMode: 'ref' as const } };
  const base = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'feature.txt'), 'implemented feature\n');
  const cp = createCheckpoint(dir, 'T01', 'slice-1');
  assert.ok(cp);
  const store = openStore(paths);
  try {
    store.upsertTask({ id: 'T01', title: 'task', status: 'running', baseSha: base, checkpointRef: cp!.ref });
    const candidate = candidateTreeForReview(paths, config, 'T01', store.getTask('T01'));
    assert.equal(candidate?.ref, cp!.ref);
    const diff = diffForReview(dir, base, candidate!.tree);
    assert.ok(diff !== undefined);
    assert.match(diff, /feature\.txt/);
    store.updateTask('T01', 'default', { approved_tree_sha: candidate!.tree });
    assert.equal(verifyApprovedTree(store, paths, config, 'T01', 'default').ok, true);
    // Drift the worktree after approval.
    writeFileSync(join(dir, 'feature.txt'), 'unapproved change\n');
    const drifted = verifyApprovedTree(store, paths, config, 'T01', 'default');
    assert.equal(drifted.ok, false);
    assert.equal(drifted.invalidated, true);
    assert.equal(store.getTask('T01')?.approved_tree_sha, null);
  } finally {
    store.close();
  }
});

test('both stop verdicts require a checkpoint and confirmed process-tree shutdown', async () => {
  for (const blockOnly of [true, false]) {
    for (const saved of [true, false]) {
      let kills = 0;
      let reason = '';
      const result = await performKillAndRerun({
        blockOnly, diagnosis: 'stuck', priorReruns: 0, maxReruns: 2,
        checkpoint: () => saved ? 'refs/symphony/checkpoints/safe' : undefined,
        kill: () => { kills++; },
        awaitExit: async () => { throw new Error('descendant alive'); },
        recordDiagnosis: () => {},
        block: (message) => { reason = message; },
        rerun: () => assert.fail('cannot launch another worker'),
      });
      assert.equal(kills, saved ? 1 : 0);
      assert.match(reason, saved ? /descendant alive/ : /preserve worktree/);
      assert.equal(result.action, 'blocked');
    }
  }
});

test('boundary parse errors and ambiguous verdicts never become decisions', async () => {
  const { parseBoundaryResponse } = await import('../src/ralph/boundary.js');
  const { parseReviewVerdict, parseAuthorOutput } = await import('../src/advisor/index.js');
  const { parseStopAuditVerdict } = await import('../src/goals/stop.js');
  for (const bad of ['{}', '{"sliceComplete":', '{"sliceComplete":"false"}', '{"sliceComplete":true,"extra":1}']) {
    assert.throws(() => parseBoundaryResponse(bad));
  }
  for (const child of [
    { id: '../escape' }, { id: 'T02.1', parent_id: 'T01' },
    { parent_id: 'T01', parentId: 'T02' }, { dependsOn: [], depends_on: ['T02'] },
  ]) {
    assert.throws(() => parseBoundaryResponse(JSON.stringify({
      subtasks: [{ title: 'child', ...child }], sliceComplete: false,
    }), { phase: 'start', parentTaskId: 'T01' }));
  }
  for (const bad of ['{"verdict":"BLOCKED","verdict":"APPROVED"}', 'VERDICT: BLOCKED\nVERDICT: APPROVED', '{"bad":\nVERDICT: APPROVED', '> VERDICT: BLOCKED\nVERDICT: APPROVED']) {
    assert.equal(parseReviewVerdict(bad).verdict, undefined);
    assert.equal(parseStopAuditVerdict(bad).verdict, undefined);
  }
  assert.equal(parseAuthorOutput('x\nAUTHOR_STATUS: REVISE\nAUTHOR_STATUS: SATISFIED').status, 'REVISE');
  assert.equal(parseTimeoutVerdict('{"bad":\nVERDICT: kill_and_rerun').verdict, 'inconclusive');
  assert.equal(parseStopAuditVerdict('{"verdict":"APPROVED","feedback":"checked"}').verdict, 'APPROVED');
});

test('model-selected execution roles cannot grant advisor authority or bypass escalation', async () => {
  const { parseBoundaryResponse } = await import('../src/ralph/boundary.js');
  for (const role of ['author', 'advisor', 'utility']) {
    assert.throws(() => parseBoundaryResponse(JSON.stringify({ recommendedRole: role, sliceComplete: false })));
    assert.throws(() => parseBoundaryResponse(JSON.stringify({ subtasks: [{ role, title: 'child' }], sliceComplete: false })));
  }
  const store = openMemoryStore();
  try {
    store.upsertTask({ id: 'T01', title: 'parent', assignedRole: 'escalation', status: 'pending' });
    assert.equal(applyPivotProposal(store, 'default', { subtasks: [{ title: 'child', role: 'workhorse' }] }, { parentTaskId: 'T01' }).ok, true);
    assert.equal(store.getTask('T01.1')?.assigned_role, 'escalation');
  } finally { store.close(); }
});

test('active-parent exception is append-only, bounded and cannot introduce dependency cycles', () => {
  const db = openMemoryStore();
  try {
    db.upsertTask({ id: 'T01', title: 'parent', status: 'verifying' });
    db.upsertTask({ id: 'T02', title: 'closed', status: 'done' });
    const opts = { parentTaskId: 'T01', allowNonPendingParent: true, maxSubtasksPerTask: 1, maxSubtaskDepth: 1 };
    const append = (id: string, parent_id: string, deps: string[] = []) =>
      applyPivotProposal(db, 'default', { subtasks: [{ id, parent_id, title: 'test', depends_on: deps }] }, opts);
    assert.equal(append('D99', 'T01').ok, false);
    assert.equal(append('T02.1', 'T02').ok, false);
    assert.equal(append('T01.1.1', 'T01').ok, false);
    assert.equal(append('T01.1', 'T01', ['T01']).ok, false);
    assert.equal(append('T01.1', 'T01').ok, true);
    assert.equal(append('T01.2', 'T01').ok, false);
    assert.equal(db.pendingSubtasks('T01', 'default').length, 1);
  } finally { db.close(); }
});
