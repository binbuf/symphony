import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { decideAcceptance, acceptanceExcludes, appendApproval, criterionEvidenceHash, evaluateAcceptance, parseAcceptanceSpec, readApprovals, readGateResults } from '../src/acceptance.js';
import { DEFAULTS } from '../src/config.js';
import { worktreeRevision } from '../src/git.js';
import { resolvePaths } from '../src/paths.js';
import { openStore } from '../src/store/index.js';
import { gitRepo, tempDir } from './helpers.js';

const task = { id: 'T01', num: 1, title: 't', phase: 'p', order: 0, meta: {} };

test('acceptance removes visual-semantic/semantic gates while keeping deterministic gates', () => {
  const removed = parseAcceptanceSpec('```symphony-acceptance\n' + JSON.stringify({
    version: 2, criteria: [{ id: 'c1', text: 'x', gates: [{ kind: 'visual-semantic', image: 'a.png', prompt: 'p' }] }],
  }) + '\n```');
  assert.equal(removed.spec, undefined);
  assert.ok(removed.errors.some((e) => /not a recognised gate/.test(e)));
  const semantic = parseAcceptanceSpec('```symphony-acceptance\n' + JSON.stringify({
    version: 2, criteria: [{ id: 'c1', text: 'x', gates: [{ kind: 'semantic' }] }],
  }) + '\n```');
  assert.ok(semantic.errors.length > 0);
});

test('SQLite gate results and revision-bound approvals reject stale revisions and accept exact revisions', async () => {
  const dir = tempDir('symphony-acc-');
  gitRepo(dir);
  const paths = resolvePaths(dir);
  const specBody = '```symphony-acceptance\n' + JSON.stringify({
    version: 2,
    criteria: [
      { id: 'tests', text: 'tests pass', blocking: true, gates: [{ kind: 'verify', command: 'true' }, { kind: 'diff', paths: ['src/'] }] },
      { id: 'metric', text: 'metric ok', blocking: true, gates: [{ kind: 'metric', command: 'echo 5', target: 5, operator: '>=' }] },
      { id: 'human', text: 'human ok', blocking: true, gates: [{ kind: 'human' }] },
    ],
  }) + '\n```';
  const parsed = parseAcceptanceSpec(specBody);
  assert.ok(parsed.spec);
  const config = { ...DEFAULTS, verify: { ...DEFAULTS.verify, timeoutMin: 1 } };
  const runVerify = async (_cmd: string) => ({ ok: true, code: 0, output: '5' });

  // Diff gate needs changed files under src/.
  writeFileSync(join(dir, 'src.ts'), 'x');
  const rev1 = worktreeRevision(dir, acceptanceExcludes(paths));
  assert.ok(rev1);
  let res = await evaluateAcceptance({
    paths, task, spec: parsed.spec!, config, revision: rev1!, runVerify,
    changedFiles: () => ['src/app.ts'],
  });
  assert.equal(res.decision.status, 'pending_human');

  const store = openStore(paths);
  try {
    const results = readGateResults(paths, 'T01', { store });
    assert.equal(results.length >= 3, true);
    const missing = results.filter(g=>g.gate!=='verify');
    assert.equal(decideAcceptance(parsed.spec!,missing,rev1!.tree).status,'inconclusive');
    const mixed = structuredClone(parsed.spec!);
    mixed.criteria[2].gates.push({kind:'verify'});
    assert.equal(decideAcceptance(mixed,results,rev1!.tree).criteria[2].status,'inconclusive');
    const humanCrit = parsed.spec!.criteria.find((c) => c.id === 'human')!;
    const hash = criterionEvidenceHash(humanCrit, results, rev1!.tree);
    appendApproval(paths, { taskId: 'T01', criterionId: 'human', approver: 'alice', at: new Date().toISOString(), revision: rev1!.tree, evidenceHash: hash }, { store });
    assert.equal(readApprovals(paths, 'T01', { store }).length, 1);

    res = await evaluateAcceptance({
      paths, task, spec: parsed.spec!, config, revision: rev1!, runVerify,
      changedFiles: () => ['src/app.ts'], store,
    });
    assert.equal(res.decision.status, 'accepted');

    // Changing the worktree invalidates the approval because the revision no longer matches.
    writeFileSync(join(dir, 'src.ts'), 'changed');
    const rev2 = worktreeRevision(dir, acceptanceExcludes(paths));
    assert.ok(rev2 && rev2.tree !== rev1!.tree);
    res = await evaluateAcceptance({
      paths, task, spec: parsed.spec!, config, revision: rev2!, runVerify,
      changedFiles: () => ['src/app.ts'], store,
    });
    assert.equal(res.decision.status, 'pending_human');
  } finally {
    store.close();
  }
});

test('failed verify/diff gates still fail acceptance', async () => {
  const dir = tempDir('symphony-acc2-');
  gitRepo(dir);
  const paths = resolvePaths(dir);
  const parsed = parseAcceptanceSpec('```symphony-acceptance\n' + JSON.stringify({
    version: 2,
    criteria: [
      { id: 'diff', text: 'diff', blocking: true, gates: [{ kind: 'diff', paths: ['src/'] }] },
      { id: 'verify', text: 'verify', blocking: true, gates: [{ kind: 'verify', command: 'false' }] },
    ],
  }) + '\n```');
  const rev = worktreeRevision(dir, acceptanceExcludes(paths));
  assert.ok(rev);
  const res = await evaluateAcceptance({
    paths, task, spec: parsed.spec!, config: DEFAULTS, revision: rev!,
    runVerify: async () => ({ ok: false, code: 1, output: 'failed' }),
    changedFiles: () => ['README.md'],
  });
  assert.equal(res.decision.status, 'failed');
  assert.equal(res.decision.criteria.find((c) => c.id === 'diff')?.status, 'fail');
  assert.equal(res.decision.criteria.find((c) => c.id === 'verify')?.status, 'fail');
});

test('approval requires each current gate and rejects a newer failed check', async () => {
  const { completeApprovalEvidence } = await import('../src/acceptance.js');
  const paths = resolvePaths(tempDir('symphony-receipts-'));
  const c = { id: 'ship', text: 'verify', blocking: true, gates: [{ kind: 'verify' }, { kind: 'diff' }, { kind: 'human' }] } as import('../src/acceptance.js').AcceptanceCriterion;
  const verify: import('../src/acceptance.js').GateResult = {
    criterionId: 'ship', gate: 'verify', status: 'pass', evidence: [],
    revision: { tree: 't' }, evaluator: { kind: 'harness', version: 'v1', configRevision: 'c' }, createdAt: 'now',
  };
  const diff = { ...verify, gate: 'diff' as const };
  assert.equal(completeApprovalEvidence(c, [verify], paths), false);
  assert.equal(completeApprovalEvidence(c, [verify, diff], paths), true);
  assert.equal(completeApprovalEvidence(c, [verify, diff, { ...verify, status: 'fail' }], paths), false);
});

test('human approval accepts inline metric samples and expires when a passing value changes', async () => {
  const { completeApprovalEvidence } = await import('../src/acceptance.js');
  const paths = resolvePaths(tempDir('symphony-metric-receipt-'));
  const spec = parseAcceptanceSpec('```symphony-acceptance\n' + JSON.stringify({
    version: 2,
    criteria: [{ id: 'speed', text: 'Throughput', blocking: true, gates: [
      { kind: 'metric', command: 'measure', operator: '>=', target: 5 }, { kind: 'human' },
    ] }],
  }) + '\n```').spec!;
  const criterion = spec.criteria[0];
  const run = (value: number) => evaluateAcceptance({
    paths, task, spec, config: DEFAULTS, revision: { tree: 'same' },
    runVerify: async () => ({ ok: true, code: 0, output: String(value) }), changedFiles: () => [],
  });
  assert.equal((await run(5)).decision.status, 'pending_human');
  const results = readGateResults(paths, task.id);
  assert.equal(completeApprovalEvidence(criterion, results, paths), true);
  appendApproval(paths, {
    taskId: task.id, criterionId: criterion.id, approver: 'alice', at: new Date().toISOString(),
    revision: 'same', evidenceHash: criterionEvidenceHash(criterion, results, 'same'),
  });
  assert.equal((await run(5)).decision.status, 'accepted');
  assert.equal((await run(6)).decision.status, 'pending_human');
});
