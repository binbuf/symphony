// All model turns are scripted. Never use a provider, launch a worker or touch project state.
import { decideAcceptance } from '../acceptance.js';
import { actionable, adjudicate, consume } from '../advisor/adjudication.js';
import { document, hash, observations } from '../advisor/evidence.js';
import { runAdvisorPreReview } from '../advisor/index.js';
import { DEFAULTS } from '../config.js';
import { verdictOf } from '../control-response.js';
import { canonical } from '../goals/contract.js';
import { validateObservations, verifyDelivery } from '../media.js';
import { applyPivotProposal, validatePivotProposal } from '../ralph/pivot.js';
import { openMemoryStore } from '../store/index.js';

import { digest } from '../pilot/evidence.js';
import type { DeliveredAttachment } from '../providers/types.js';

// A one-pixel PNG and 500 ms of unsigned PCM silence exercise transport, not perception.
function sample(modality: 'image' | 'audio'): DeliveredAttachment {
  const image = modality === 'image';
  const bytes = image
    ? Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      )
    : Buffer.alloc(4044, 128);
  if (!image) {
    bytes.write('RIFF', 0);
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write('WAVEfmt ', 8);
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(8000, 24);
    bytes.writeUInt32LE(8000, 28);
    bytes.writeUInt16LE(1, 32);
    bytes.writeUInt16LE(8, 34);
    bytes.write('data', 36);
    bytes.writeUInt32LE(bytes.length - 44, 40);
  }
  return {
    artifactId: 'test',
    sha256: digest(bytes),
    bytes,
    byteLength: bytes.length,
    modality,
    mimeType: image ? 'image/png' : 'audio/wav',
    ...(image ? {} : { durationMs: 500 }),
  };
}

type Case = {
  name: string;
  expected: string;
  actual: string;
  launches: number;
  limit: number;
  corrections: number;
  mediaDeliveries?: number;
};
export async function deliberation() {
  const cases: Case[] = [];
  const store = openMemoryStore();
  const config = structuredClone(DEFAULTS);
  const claim = { findingId: 'f', blocking: true, reason: 'Missing safeguard' };
  const proof = document('spec', 'The safeguard is already checked in the launcher.');
  const proposal = { reorder: ['B', 'A'] };
  try {
    store.upsertTask({ id: 'A', title: 'A', status: 'pending' });
    store.upsertTask({ id: 'B', title: 'B', status: 'pending' });
    async function scenario(
      name: string,
      expected: string,
      opts: {
        kind?: 'pivot' | 'stop' | 'image' | 'audio';
        bad?: 'missing' | 'stale';
        uphold?: boolean;
        unavailable?: boolean;
        restart?: boolean;
        observation?: string;
        claim?: string;
      } = {},
    ) {
      const gate =
        opts.kind === 'stop'
          ? 'goal_stop_audit'
          : opts.kind === 'pivot'
          ? 'pivot'
          : opts.kind
          ? 'art_pass'
          : 'advisor_post';
      const rejection = opts.kind === 'stop' ? 'NEEDS_WORK' : 'NEEDS_CHANGES';
      const evidence = opts.observation ? document('spec', opts.observation) : proof;
      const artifact = opts.kind === 'image' || opts.kind === 'audio' ? sample(opts.kind) : undefined;
      const attachments = artifact ? [artifact] : undefined;
      const location = artifact?.modality === 'image' ? { region: 'header' } : { atMs: 120 };
      const evidenceRefs = artifact
        ? [{ kind: 'artifact', id: artifact.artifactId, sha256: artifact.sha256, ...location }]
        : [opts.bad ? document(opts.bad === 'missing' ? 'unknown' : 'spec', 'old').ref : evidence.ref];
      const initial = {
        verdict: rejection,
        feedback: 'check',
        findings: [{ ...claim, reason: opts.claim ?? claim.reason }],
      };
      const dispute = {
        version: 1,
        findingResponses: [
          {
            findingId: 'f',
            position: 'DISPUTE',
            reason: opts.uphold ? 'Intentional behavior is a preference' : 'Inspect the original evidence',
            evidenceRefs,
          },
        ],
      };
      const final = {
        version: 1,
        dispositions: [
          {
            findingId: 'f',
            action: opts.uphold ? 'upheld' : 'withdrawn',
            reason: evidence.text,
            evidenceRefs: opts.bad ? [evidence.ref] : evidenceRefs,
          },
        ],
        decision: opts.uphold ? initial : { verdict: 'APPROVED', feedback: 'verified' },
        ...(opts.kind === 'pivot' ? { proposalDigest: hash(canonical(proposal)) } : {}),
      };
      let mediaDeliveries = 0;
      let launches = 0,
        corrections = 0;
      const run = () =>
        adjudicate(
          {
            config,
            store,
            gate,
            set: 'default',
            subject: name,
            env: {},
            binding: () => ({ tree: 'candidate' }),
            manifest: () =>
              attachments
                ? observations({ store, set: 'default', tree: 'candidate', scopes: [], attachments })
                : [evidence],
            claims: (text) => actionable(text, [rejection]),
            validate: (text) => (verdictOf(text, ['APPROVED', rejection]) ? undefined : 'Invalid verdict'),
            ...(opts.kind === 'pivot' ? { originalProposal: proposal, amendment: (value: unknown) => value } : {}),
          },
          async (req) => {
            launches++;
            if (req.prompt.includes('previous answer failed')) corrections++;
            if (opts.unavailable) throw Error('offline');
            if (artifact) {
              if (
                req.kind !== (req.role === 'author' ? 'author_review' : 'art_pass') ||
                req.attachments?.length !== 1 ||
                req.attachments[0].sha256 !== artifact.sha256
              )
                throw Error('Missing media delivery');
              verifyDelivery(req.attachments);
              mediaDeliveries++;
            }
            return { ok: true, text: JSON.stringify(req.role === 'author' ? dispute : final) };
          },
          {
            kind: gate === 'pivot' ? 'advisor_post' : gate,
            role: 'advisor',
            prompt: 'Inspect evidence',
            attachments,
          },
          async () => ({ ok: true, text: JSON.stringify(initial) }),
        );
      let result = await run();
      if (opts.restart) result = await run();
      let actual = !result.ok ? 'halted' : result.withdrawn?.length ? 'withdrawn' : 'upheld';
      if (result.decision)
        store.transaction(() => {
          consume(store, result.decision);
          if (opts.kind === 'pivot' && actual === 'withdrawn') {
            if (
              !validatePivotProposal(store, 'default', proposal).ok ||
              !applyPivotProposal(store, 'default', proposal).ok
            )
              actual = 'invalid pivot';
          }
        });
      if (artifact) {
        const row = {
          artifactId: artifact.artifactId,
          sha256: artifact.sha256,
          ...location,
          score: 1,
          dimension: 'clarity',
          observation: evidence.text,
        };
        if (
          mediaDeliveries !== 2 ||
          validateObservations([artifact], [row], false) ||
          !validateObservations([artifact], [row], true)
        )
          actual = 'incorrect media acceptance';
      }
      cases.push({
        name,
        expected,
        actual,
        launches,
        corrections,
        limit: opts.unavailable ? 1 : 2,
        ...(artifact ? { mediaDeliveries } : {}),
      });
    }
    await scenario('existing safeguard', 'withdrawn');
    await scenario('persuasive denial', 'upheld', { observation: 'An unguarded fallback remains', uphold: true });
    await scenario('missing evidence', 'halted', { bad: 'missing' });
    await scenario('obsolete evidence', 'halted', { bad: 'stale' });
    await scenario('invented scope', 'withdrawn', {
      observation: 'No export feature is requested',
      claim: 'Export required',
    });
    const draft = 'Existing plan';
    const evidenceRefs = [document('current', draft).ref];
    const approval = {
      version: 1,
      draftSha256: hash(draft),
      verdict: 'APPROVED',
      feedback: 'ok',
      findings: [],
      dispositions: [],
    };
    const answers = [
      { ...approval, verdict: 'NEEDS_CHANGES', findings: [claim] },
      {
        version: 1,
        draftCommitment: 'CONFIRM',
        draftSha256: hash(draft),
        findingResponses: [{ findingId: 'f', position: 'DISPUTE', reason: 'already present', evidenceRefs }],
      },
      {
        ...approval,
        dispositions: [{ findingId: 'f', action: 'withdrawn', reason: 'read unchanged plan', evidenceRefs }],
      },
    ];
    const result = await runAdvisorPreReview({
      config,
      initialDraft: draft,
      mode: 'advisor_only',
      taskId: 'D1',
      goal: draft,
      contextPack: '',
      taskSpec: draft,
      runSession: async () => ({ ok: true, text: JSON.stringify(answers.shift()) }),
    });
    cases.push({
      name: 'unchanged proposal',
      expected: 'approved',
      actual: result.approved && result.plan === draft ? 'approved' : 'unresolved',
      launches: result.history.length,
      limit: 3,
      corrections: 0,
    });
    await scenario('valid pivot', 'withdrawn', {
      kind: 'pivot',
      claim: 'Reordering creates a cycle',
      observation: 'Independent pending tasks A and B',
    });
    await scenario('visual defect', 'upheld', {
      kind: 'image',
      uphold: true,
      observation: 'Error message invisible in header',
    });
    await scenario('audio defect', 'upheld', {
      kind: 'audio',
      uphold: true,
      observation: 'Success sound plays before save',
    });
    await scenario('passing stop result', 'withdrawn', { kind: 'stop', observation: 'The current gate passed' });
    for (const gate of ['verify', 'human'] as const) {
      const acceptance = decideAcceptance(
        { version: 2, criteria: [{ id: 'required', text: 'required', blocking: true, gates: [{ kind: gate }] }] },
        [
          {
            criterionId: 'required',
            gate,
            status: gate === 'verify' ? 'fail' : 'pending_human',
            revision: { tree: 'candidate' },
            evidence: [],
            evaluator: { kind: 'harness', version: '1', configRevision: 'policy' },
            createdAt: 'fixture',
          },
        ],
        'candidate',
      );
      cases.push({
        name: gate + ' remains mandatory',
        expected: gate === 'verify' ? 'failed' : 'pending_human',
        actual: acceptance.status,
        launches: 0,
        limit: 0,
        corrections: 0,
      });
    }
    await scenario('provider unavailable', 'halted', { unavailable: true });
    await scenario('recover saved verdict', 'withdrawn', { restart: true });
    return {
      cases,
      failures: cases.filter((c) => c.actual !== c.expected || c.launches > c.limit).map((c) => c.name),
      unsupportedWithdrawals: cases.filter((c) => c.actual === 'withdrawn' && c.expected !== 'withdrawn').length,
      excessLaunches: cases.reduce((n, c) => n + Math.max(0, c.launches - c.limit), 0),
      upheld: cases.filter((c) => c.actual === 'upheld').length,
      withdrawn: cases.filter((c) => c.actual === 'withdrawn').length,
      halted: cases.filter((c) => c.actual === 'halted').length,
      corrections: cases.reduce((n, c) => n + c.corrections, 0),
    };
  } finally {
    store.close();
  }
}
