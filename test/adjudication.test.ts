import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryStore, openStore, MIGRATIONS } from '../src/store/index.js';
import { DEFAULTS } from '../src/config.js';
import { document, verifyRefs, candidateReferences } from '../src/advisor/evidence.js';

test('durable dispute slots and enabled default', () => {
  const s = openMemoryStore();
  try {
    assert.equal(s.db.prepare('PRAGMA user_version').get()?.user_version, 19);
    assert.deepEqual(DEFAULTS.advisor.adjudication, { enabled: true, maxRebuttals: 1 });
    for (const table of ['advisor_disputes', 'advisor_turns', 'advisor_finding_events'])
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM ' + table).get()?.n, 0);
  } finally {
    s.close();
  }
});
test('references are scoped and ranges must exist', () => {
  const d = document('draft', 'a\nb');
  verifyRefs([{ ...d.ref, first: 2, last: 2 } as any], [d]);
  assert.throws(() => verifyRefs([{ ...d.ref, first: 3 } as any], [d]));
  assert.throws(() => verifyRefs([document('draft', 'stale').ref], [d]));
});

import { adjudicate, actionable, consume } from '../src/advisor/adjudication.js';
import { runAdvisorPostReview } from '../src/advisor/index.js';
const d = document('input', 'guard present');
const claim = { findingId: 'guard', blocking: true, reason: 'missing guard' };
const rejection = { version: 1, verdict: 'NEEDS_CHANGES', feedback: 'guard', findings: [claim] };
const contest = {
  version: 1,
  findingResponses: [{ findingId: 'guard', position: 'DISPUTE', reason: 'check guard', evidenceRefs: [d.ref] }],
};
const withdrawn = {
  version: 1,
  dispositions: [{ findingId: 'guard', action: 'withdrawn', reason: 'checked source', evidenceRefs: [d.ref] }],
  decision: { verdict: 'APPROVED', feedback: 'confirmed' },
};
function challenge(store: ReturnType<typeof openMemoryStore>) {
  return {
    store,
    config: DEFAULTS,
    set: 'default',
    gate: 'advisor_post',
    subject: 't',
    manifest: () => [d],
    binding: () => ({ tree: '1' }),
    claims: (s: string) => actionable(s, ['NEEDS_CHANGES']),
    validate: () => undefined,
  };
}
test('post-review challenges before remediation and recovers a saved result', async () => {
  const store = openMemoryStore();
  try {
    const replies = [rejection, contest, withdrawn];
    const run = () =>
      runAdvisorPostReview({
        config: DEFAULTS,
        taskId: 't',
        plan: '',
        taskSpec: '',
        diff: '',
        gateEvidence: '',
        candidateTree: '1',
        baseSha: '0',
        challenge: challenge(store),
        runSession: async () => ({ ok: true, text: JSON.stringify(replies.shift()) }),
      });
    const first = await run();
    assert.equal(first.verdict, 'APPROVED');
    assert.equal((await run()).decision, first.decision);
    assert.equal(
      store.db.prepare('SELECT disposition FROM advisor_finding_events').get()?.disposition,
      'withdrawn',
    );
    consume(store, first.decision);
    assert.throws(() => consume(store, first.decision));
  } finally {
    store.close();
  }
});
test('uncertain or failed launch cannot replenish a turn', async () => {
  const store = openMemoryStore();
  try {
    let calls = 0;
    const run = () =>
      adjudicate(
        challenge(store),
        async () => {
          calls++;
          throw Error('unavailable');
        },
        { role: 'advisor', kind: 'advisor_post', prompt: 'p' },
        async () => ({ ok: true, text: JSON.stringify(rejection) }),
      );
    assert.equal((await run()).ok, false);
    assert.equal((await run()).ok, false);
    assert.equal(calls, 1);
  } finally {
    store.close();
  }
});

import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tempDir, gitRepo } from './helpers.js';
import { writeFileSync } from 'node:fs';
import { git } from '../src/git.js';
import { prepareReviewDiff } from '../src/review-diff.js';

test('partial diff rebuttal can cite omitted lines from exact changed blobs only',async t=>{
  const root=tempDir(), store=openMemoryStore();
  t.after(()=>store.close());
  gitRepo(root);
  writeFileSync(join(root,'a.txt'),'x'.repeat(70000));
  writeFileSync(join(root,'z.txt'),'first\nreal evidence\n');
  writeFileSync(join(root,'protected.txt'),'excluded');
  git(root,['add','.']);
  const tree=git(root,['write-tree']).stdout;
  const diff=prepareReviewDiff(root,'HEAD',tree,['protected.txt'],60000,false);
  assert.ok(diff.ok && diff.partialPaths);
  assert.doesNotMatch(diff.diff,/real evidence/);
  assert.deepEqual(diff.partialPaths,['a.txt','z.txt']);
  writeFileSync(join(root,'z.txt'),'different working copy');
  const ref={kind:'source' as const,path:'z.txt',tree,blob:git(root,['rev-parse',tree+':z.txt']).stdout,first:2,last:2};
  const inspection={root,tree,paths:diff.partialPaths};
  const resolve=candidateReferences(inspection);
  for(const bad of [{...ref,tree:'0'.repeat(40)},{...ref,path:'protected.txt'},{...ref,path:'README.md'},
    {...ref,blob:'0'.repeat(40)},{...ref,last:3},{...ref,first:undefined}]){
    assert.throws(()=>verifyRefs([bad],resolve([bad])));
  }
  assert.throws(()=>verifyRefs([ref],[d]));
  const answer={...contest,findingResponses:[{...contest.findingResponses[0],evidenceRefs:[ref]}]};
  const counter={...withdrawn,dispositions:[{...withdrawn.dispositions[0],evidenceRefs:[ref]}]};
  let calls=0;
  const run=()=>adjudicate({...challenge(store),inspection,manifest:()=>[document('diff',diff.diff)]},async req=>{
    assert.match(req.prompt,/Inspect relevant omitted/);
    assert.match(req.prompt,/git ls-tree/);
    assert.ok(req.prompt.includes(tree));
    assert.equal(req.prompt.split('Partial diff from').length,2);
    assert.doesNotMatch(req.prompt,/different working copy/);
    return {ok:true,text:JSON.stringify(++calls===1?answer:counter)};
  },{role:'advisor',kind:'advisor_post',prompt:diff.diff},async()=>({ok:true,text:JSON.stringify(rejection)}));
  const result=await run();
  assert.ok(result.ok,result.error);
  assert.deepEqual(result.withdrawn,['guard']);
  assert.deepEqual((await run()).withdrawn,['guard']);
  assert.equal(calls,2);
});

test('upgrade from 17, reopen the bound result and apply exactly once', async () => {
  const path = join(tempDir('reopen-decision-'), 'control.db');
  const legacy = new DatabaseSync(path);
  for (const m of MIGRATIONS.filter((m) => m.version <= 17)) {
    legacy.exec(m.sql);
    legacy.prepare('INSERT INTO schema_migrations VALUES(?,?,?)').run(m.version, m.name, 'then');
  }
  legacy.exec('PRAGMA user_version=17');
  legacy.close();
  let store = openStore(path);
  const answers = [contest, withdrawn];
  const run = () =>
    adjudicate(
      challenge(store),
      async (r) => {
        assert.equal(r.singleAttempt, true);
        return { ok: true, text: JSON.stringify(answers.shift()) };
      },
      { kind: 'advisor_post', role: 'advisor', prompt: 'review' },
      async () => ({ ok: true, text: JSON.stringify(rejection) }),
    );
  try {
    const result = await run();
    assert.ok(result.ok, result.error);
    store.close();
    store = openStore(path);
    const resumed = await run();
    assert.equal(resumed.decision, result.decision);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM advisor_turns').get()?.n, 2);
    assert.throws(() =>
      store.transaction(() => {
        consume(store, resumed.decision);
        throw Error('rollback');
      }),
    );
    consume(store, resumed.decision);
    assert.equal(store.listNotes({ category: 'adjudication' }).length, 1);
    assert.throws(() => consume(store, resumed.decision));
    assert.throws(() => store.db.exec('DELETE FROM advisor_finding_events'), /immutable/);
  } finally {
    store.close();
  }
});

test('a changed binding, policy drift or simultaneous reservation cannot buy a second exchange', async () => {
  const store = openMemoryStore();
  try {
    let tree = 1,
      launches = 0;
    const opts = { ...challenge(store), binding: () => tree };
    const request = { kind: 'advisor_post' as const, role: 'advisor' as const, prompt: 'p' };
    const initial = async () => ({ ok: true, text: JSON.stringify(rejection) });
    const first = await adjudicate(
      opts,
      async () => {
        launches++;
        const concurrent = await adjudicate(
          opts,
          async () => {
            launches++;
            throw Error('duplicate');
          },
          request,
          initial,
        );
        assert.equal(concurrent.ok, false);
        tree++;
        return { ok: true, text: JSON.stringify(contest) };
      },
      request,
      initial,
    );
    assert.equal(first.ok, false);
    const again = await adjudicate(
      opts,
      async () => {
        launches++;
        throw Error('duplicate');
      },
      request,
      initial,
    );
    assert.equal(again.ok, false);
    assert.equal(launches, 1);
  } finally {
    store.close();
  }
});

test('unchallenged claims, disabled policy and shared routes cannot authorize a withdrawal', async () => {
  for (const mode of ['accepted', 'disabled', 'same', 'zero', 'minor', 'denied', 'correction']) {
    const store = openMemoryStore();
    try {
      const config = structuredClone(DEFAULTS);
      if (mode === 'disabled') config.advisor.adjudication.enabled = false;
      if (mode === 'same') config.models.advisor = { role: 'author' };
      if (mode === 'zero') config.advisor.adjudication.maxRebuttals = 0;
      const initial = mode === 'minor' ? { ...rejection, findings: [{ ...claim, blocking: false }] } : rejection;
      const accepted = { ...contest, findingResponses: [{ ...contest.findingResponses[0], position: 'ACCEPT' }] };
      const replies =
        mode === 'correction'
          ? [{}, contest, {}, withdrawn]
          : mode === 'denied'
          ? [contest, { ...withdrawn, dispositions: [{ ...withdrawn.dispositions[0], evidenceRefs: [] }] }, {}]
          : [accepted];
      let count = 0;
      const result = await adjudicate(
        { ...challenge(store), config },
        async () => {
          count++;
          return { ok: true, costUsd: 1, text: JSON.stringify(replies.shift()) };
        },
        { role: 'advisor', kind: 'advisor_post', prompt: 'p' },
        async () => ({ ok: true, text: JSON.stringify(initial), costUsd: 1 }),
      );
      assert.equal(count, mode === 'accepted' ? 1 : mode === 'correction' ? 4 : mode === 'denied' ? 3 : 0);
      assert.equal(result.costUsd, count + 1);
      assert.equal(result.ok, mode !== 'denied');
      if (mode !== 'correction') assert.ok(!result.withdrawn?.length);
    } finally {
      store.close();
    }
  }
});

import { observations, sourceEvidence, hash } from '../src/advisor/evidence.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { gitRepo } from './helpers.js';
import { git } from '../src/git.js';

test('frozen regular sources and latest scoped gate evidence cannot be substituted', () => {
  const root = tempDir('frozen-source-');
  gitRepo(root);
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'guard.ts'), 'guard();\n');
  assert.equal(git(root, ['add', 'src/guard.ts']).code, 0);
  const tree = git(root, ['write-tree']).stdout;
  writeFileSync(join(root, 'src', 'guard.ts'), 'changed\n');
  const frozen = sourceEvidence(root, tree, ['README.md','../guard.ts','a','b','c','d','src/guard.ts','src/missing.ts']);
  assert.equal(frozen.length, 1);
  assert.match(frozen[0].text, /guard\(\)/);
  const store = openMemoryStore();
  try {
    const opts = { store, tree, scopes: ['G01'], set: 'one', goals: 'g', design: 'd' };
    const gate = {
      taskId: 'G01',
      criterionId: 'c',
      gateKind: 'verify',
      status: 'pass',
      revisionTree: tree,
      taskSet: 'one',
      goalsSha256: 'g',
      designManifestSha256: 'd',
    };
    const row = store.recordGateResult(gate);
    assert.equal(observations({ ...opts, set: 'two' }).length, 0);
    assert.equal(observations({ ...opts, design: 'stale' }).length, 0);
    verifyRefs([{ kind: 'gate', id: row.id }], observations(opts));
    store.recordGateResult({ ...gate, status: 'fail' });
    assert.throws(() => verifyRefs([{ kind: 'gate', id: row.id }], observations(opts)));
    const attachment = {
      artifactId: 'cue',
      sha256: hash('sound'),
      modality: 'audio' as const,
      bytes: Buffer.from('sound'),
      mimeType: 'audio/wav',
      byteLength: 5,
      durationMs: 500,
    };
    const ref = { kind: 'artifact' as const, id: 'cue', sha256: attachment.sha256, atMs: 100 };
    const artifacts = observations({ ...opts, attachments: [attachment] });
    verifyRefs([ref], artifacts);
    assert.throws(() => verifyRefs([{ ...ref, atMs: 500 }], artifacts));
    assert.throws(() =>
      observations({ ...opts, attachments: [{ ...attachment, bytes: Buffer.from('altered') }] }),
    );
  } finally {
    store.close();
  }
});

test('review evidence requires latest passing coverage on this baseline, scope and policy', () => {
  const store = openMemoryStore();
  try {
    store.createRun({ id: 'r', pid: process.pid, status: 'running' });
    store.ensureGoalSetState('default', 'base');
    const pass = {
      runId: 'r',
      cycleNum: 1,
      passKind: 'code_review' as const,
      reviewScope: 'holistic' as const,
      reviewPolicy: 'v1',
      goalsSha256: 'g',
      designManifestSha256: 'd',
      baseSha: 'base',
      reviewedTreeSha: 'tree',
      triggerReason: 'before_stop',
      status: 'completed' as const,
      verdict: 'clean' as const,
    };
    const opts = {
      store,
      set: 'default',
      tree: 'tree',
      goals: 'g',
      design: 'd',
      scopes: [],
      reviewPolicies: { code_review: 'v1' },
    };
    const clean = store.createReviewPass(pass);
    const ref = { kind: 'review' as const, id: clean.id };
    verifyRefs([ref], observations(opts));
    store.createReviewPass({ ...pass, status: 'failed', verdict: null });
    assert.throws(() => verifyRefs([ref], observations(opts)));
    store.createReviewPass({ ...pass, reviewPolicy: 'old' });
    store.createReviewPass({ ...pass, reviewScope: 'task_diff' });
    store.createReviewPass({ ...pass, baseSha: 'other' });
    store.createReviewPass({ ...pass, passKind: 'art_pass' });
    assert.deepEqual(observations(opts), []);
    const latest = store.createReviewPass(pass);
    assert.deepEqual(
      observations(opts).map((x) => x.ref),
      [{ ...ref, id: latest.id }],
    );
    assert.deepEqual(observations({ ...opts, reviewPolicies: {} }), []);
  } finally {
    store.close();
  }
});

test('a pivot amendment must match the reviewed digest, pass DAG checks and apply once', async () => {
  const { canonical } = await import('../src/goals/contract.js');
  const { pivot } = await import('../src/ralph/boundary.js');
  const { validatePivotProposal, applyPivotProposal } = await import('../src/ralph/pivot.js');
  for (const mode of ['cycle', 'stale', 'approved']) {
    const store = openMemoryStore();
    try {
      for (const id of ['T01', 'T02']) store.upsertTask({ id, status: 'pending', title: id });
      const originalProposal = { reorder: ['T02', 'T01'] };
      const amendment = { dependencies: mode === 'cycle' ? { T01: ['T02'], T02: ['T01'] } : { T02: [' T01 '] } };
      const normalized = pivot.parse(amendment);
      const proposalDigest = hash(canonical(mode === 'stale' ? originalProposal : normalized));
      let launches = 0;
      const run = () =>
        adjudicate(
          {
            ...challenge(store),
            gate: 'pivot',
            originalProposal,
            amendment: (v) => {
              const proposal = pivot.parse(v);
              if (!validatePivotProposal(store, 'default', proposal).ok) throw Error('Invalid pivot');
              return proposal;
            },
          },
          async (req) => {
            launches++;
            if (req.role === 'author') return { ok: true, text: JSON.stringify({ ...contest, amendment }) };
            assert.ok(req.prompt.includes(JSON.stringify(normalized)));
            return { ok: true, text: JSON.stringify({ ...withdrawn, proposalDigest }) };
          },
          { role: 'advisor', kind: 'advisor_post', prompt: 'review' },
          async () => ({ ok: true, text: JSON.stringify(rejection) }),
        );
      const result = await run();
      assert.equal(result.ok, mode === 'approved', result.error);
      assert.deepEqual(store.getTaskDependencies('default', 'T02'), []);
      if (mode === 'approved') {
        const resume = await run();
        assert.deepEqual(resume.amendment, normalized);
        const apply = () =>
          store.transaction(() => {
            consume(store, resume.decision);
            assert.equal(applyPivotProposal(store, 'default', pivot.parse(resume.amendment)).ok, true);
          });
        apply();
        assert.throws(apply);
        assert.deepEqual(store.getTaskDependencies('default', 'T02'), ['T01']);
        assert.equal(store.listDecisions({ kind: 'pivot' }).length, 1);
      }
      assert.equal(launches, mode === 'stale' ? 3 : 2);
    } finally {
      store.close();
    }
  }
});
