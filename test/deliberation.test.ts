import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runAdviseConvergence, runAdvisorPreReview, sha256 } from '../src/advisor/index.js';
import { DEFAULTS } from '../src/config.js';

const doc = '\u0060\u0060\u0060md\r\n> VERDICT: BLOCKED\r\nAUTHOR_STATUS: REVISE\r\n\u0060\u0060\u0060  ';
const confirm = (draft = doc) => ({
  version: 1,
  draftCommitment: 'CONFIRM',
  draftSha256: sha256(draft),
  findingResponses: [],
});
const revise = (draft = doc) => ({ version: 1, draftCommitment: 'REVISE', draft, findingResponses: [] });
const approved = (draft = doc) => ({
  version: 1,
  verdict: 'APPROVED',
  draftSha256: sha256(draft),
  feedback: 'ok',
  findings: [],
  dispositions: [],
});
async function simulate(answers: unknown[], query?: string) {
  const roles: string[] = [];
  const result = await runAdviseConvergence({
    config: DEFAULTS,
    advise: { inputText: query ?? doc, inputLabel: 'test', query },
    runSession: async (r) => {
      roles.push(r.role);
      const next = answers.shift();
      return { ok: !!next, text: JSON.stringify(next) ?? '', costUsd: 1 };
    },
  });
  return { ...result, roles };
}
test('file preserves exact bytes on confirmation and rechecks a revision', async () => {
  const a = await simulate([approved(), confirm()]);
  assert.equal(a.converged, true);
  assert.equal(a.draft, doc);
  assert.deepEqual(a.roles, ['advisor', 'author']);
  const b = await simulate([approved(), revise('new'), approved('new')]);
  assert.equal(b.converged, true);
  assert.deepEqual(b.roles, ['advisor', 'author', 'advisor']);
});
test('query drafts first and cannot confirm, echo or approve nothing', async () => {
  for (const bad of [confirm(), revise('  '), revise('write')]) {
    const r = await simulate([bad, bad], 'write');
    assert.equal(r.converged, false);
    assert.deepEqual(r.roles, ['author', 'author']);
    assert.equal(r.draft, '');
    assert.ok(r.error);
  }
  const r = await simulate([revise(), approved()], 'write');
  assert.equal(r.converged, true);
  assert.deepEqual(r.roles, ['author', 'advisor']);
});
test('failed session halts immediately and validation correction is bounded', async () => {
  assert.deepEqual((await simulate([])).roles, ['advisor']);
  for (const bad of [
    revise(),
    { ...confirm(), draftSha256: sha256(doc).slice(0, 12) },
    confirm('other'),
    { ...confirm(), draft: 'evil' },
  ]) {
    const r = await simulate([approved(), bad, bad]);
    assert.equal(r.totalCostUsd, 3);
    assert.ok(r.error);
    assert.equal(r.converged, false);
  }
});

test('planner draft can be defended without contaminating its bytes', async () => {
  const evidenceRefs = [{ kind: 'document', id: 'current', sha256: sha256(doc) }];
  const turns = [
    {
      ...approved(),
      verdict: 'NEEDS_CHANGES',
      findings: [{ findingId: 'f', blocking: true, reason: 'No example' }],
    },
    {
      ...confirm(),
      findingResponses: [
        { findingId: 'f', position: 'DISPUTE', reason: 'Example occurs in the fence', evidenceRefs },
      ],
    },
    {
      ...approved(),
      dispositions: [
        { findingId: 'f', action: 'withdrawn', reason: 'Independently read the example', evidenceRefs },
      ],
    },
  ];
  const r = await runAdvisorPreReview({
    config: DEFAULTS,
    taskId: 'D1',
    taskSpec: doc,
    initialDraft: doc,
    mode: 'advisor_only',
    contextPack: '',
    goal: 'write',
    runSession: async () => ({ ok: true, text: JSON.stringify(turns.shift()) ?? '' }),
  });
  assert.equal(r.approved, true);
  assert.equal(r.plan, doc);
  assert.equal(r.history.length, 3);
  assert.match(r.history[2].prompt, /Example occurs/);
  assert.match(r.history[0].prompt, /material outcome or required risk reduction/);
  assert.match(r.history[0].prompt, /efficiency preferences alone as nonblocking/);
});

test('an accepted blocker requires revision and only a changed draft can be resolved', async () => {
  const rejection = {
    ...approved(),
    verdict: 'NEEDS_CHANGES',
    findings: [{ findingId: 'x', blocking: true, reason: 'missing clause' }],
  };
  const response = (position: string) => [{ findingId: 'x', position, reason: 'check clause', evidenceRefs: [] }];
  const closure = (text: string) => ({
    ...approved(text),
    dispositions: [
      {
        findingId: 'x',
        action: 'resolved',
        reason: 'verified clause',
        evidenceRefs: [{ kind: 'document', id: 'current', sha256: sha256(text) }],
      },
    ],
  });
  const bad = { ...confirm(), findingResponses: response('ACCEPT') };
  const wrong = await simulate([rejection, bad, bad]);
  assert.deepEqual(wrong.roles, ['advisor', 'author', 'author']);
  assert.equal(wrong.history.at(-1)?.ok, false);
  const same = await simulate([
    rejection,
    { ...confirm(), findingResponses: response('NEED_EVIDENCE') },
    closure(doc),
    closure(doc),
  ]);
  assert.equal(same.converged, false);
  assert.equal(same.history.at(-1)?.ok, false);
  const changed = doc + 'clause';
  assert.equal(
    (await simulate([rejection, { ...revise(changed), findingResponses: response('ACCEPT') }, closure(changed)]))
      .converged,
    true,
  );
});

test('design turns preserve session budget and usage failure categories', async () => {
  const { RunCeilingError } = await import('../src/agent-session.js');
  const { UsageError } = await import('../src/util.js');
  for (const error of [new RunCeilingError('budget'), new UsageError('invalid route', 4)]) {
    const result = await runAdvisorPreReview({
      config: DEFAULTS,
      taskId: 'D01',
      taskSpec: doc,
      contextPack: '',
      goal: 'draft',
      runSession: async () => {
        throw error;
      },
    });
    assert.equal(result.haltCategory, error instanceof RunCeilingError ? 'budget' : 'preflight');
    assert.equal(result.history.length, 1);
  }
});
