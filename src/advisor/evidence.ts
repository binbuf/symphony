import { spawnSync } from 'node:child_process';
import { git } from '../git.js';
import type { SymphonyStore } from '../store/index.js';
import type { PilotWorkspace } from '../pilot/workspace.js';
import { verifyAttempt } from '../pilot/snapshot.js';
import type { DeliveredAttachment } from '../providers/types.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const hash = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
const lines = { first: z.number().int().positive().optional(), last: z.number().int().positive().optional() };
const id = z.string().trim().min(1).max(256);
export const reference = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('document'), id, sha256: digest, ...lines }),
  z.strictObject({ kind: z.literal('source'), path: id, tree: id, blob: id, ...lines }),
  z.strictObject({ kind: z.literal('requirement'), id, sha256: digest }),
  z.strictObject({ kind: z.literal('gate'), id: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('attempt'), id }),
  z.strictObject({ kind: z.literal('review'), id: z.number().int().positive(), findingKey: id.optional() }),
  z.strictObject({
    kind: z.literal('artifact'),
    id,
    sha256: digest,
    atMs: z.number().nonnegative().optional(),
    region: id.optional(),
  }),
]);
export type EvidenceRef = z.infer<typeof reference>;
export interface Observation {
  ref: EvidenceRef;
  text: string;
}
export function document(id: string, text: string): Observation {
  return { ref: { kind: 'document', id, sha256: hash(text) }, text };
}
export function verifyRefs(refs: EvidenceRef[], manifest: Observation[]) {
  for (const ref of refs) {
    const key = reference.parse(ref);
    if ('first' in key || 'last' in key) {
      delete key.first;
      delete key.last;
    }
    if (key.kind === 'artifact') {
      delete key.atMs;
      delete key.region;
    }
    const item = manifest.find((o) => JSON.stringify(reference.parse(o.ref)) === JSON.stringify(key));
    if (!item) throw Error('Unknown or stale evidence reference: ' + JSON.stringify(ref));
    if (ref.kind === 'artifact') {
      const meta = JSON.parse(item.text);
      if (
        ['image', 'pdf'].includes(meta.modality)
          ? !ref.region
          : ref.atMs === undefined || meta.durationMs === undefined || ref.atMs >= meta.durationMs
      )
        throw Error('Missing media location');
    }
    if (ref.kind === 'document' && hash(item.text) !== ref.sha256) throw Error('Changed document');
    if (ref.kind === 'source' || ref.kind === 'document') {
      const end = item.text.split('\n').length;
      if ((ref.first ?? 1) > (ref.last ?? end) || (ref.last ?? end) > end) throw Error('Invalid evidence range');
    }
  }
}

export interface CandidateInspection { root:string; tree:string; paths:string[] }

// Resolve only cited regular files in the immutable, non-excluded diff. Never
// trust model-provided blob IDs or use the working copy to validate citations.
export function candidateReferences(candidate:CandidateInspection) {
  const {root,tree}=candidate;
  const paths=new Set(candidate.paths);
  const cache=new Map<string,Observation>();
  let remaining=24*1024*1024;
  return (refs:EvidenceRef[])=>{
    const result:Observation[]=[];
    for(const ref of refs){
      if(ref.kind!=='source')continue;
      const path=ref.path;
      if(!paths.has(path) || ref.tree!==tree || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree) ||
        /[:\\\0]/.test(path) || path.split('/').some(p=>!p||p==='.'||p==='..') ||
        !ref.first || !ref.last)throw Error('Expected a changed candidate source with an exact line range');
      let item=cache.get(path);
      if(!item){
        if(cache.size>=24 || !remaining)throw Error('Candidate citation budget exhausted');
        const ls=git(root,['--literal-pathspecs','ls-tree','-z',tree,'--',path]);
        const entry=/^100(?:644|755) blob ([a-f0-9]+)\t([^\0]+)\0$/.exec(ls.stdout);
        if(ls.code || !entry || entry[2]!==path || entry[1]!==ref.blob)throw Error('Unknown candidate blob');
        const read=spawnSync('git',['-C',root,'cat-file','blob',entry[1]],{
          windowsHide:true,timeout:5000,maxBuffer:Math.min(remaining,8*1024*1024)});
        if(read.error || read.status!==0 || read.stdout.includes(0))throw Error('Candidate text unavailable');
        remaining-=read.stdout.length;
        // Only the range is needed by verifyRefs. Never copy file bodies into the transcript.
        item={ref:{kind:'source',tree,path,blob:entry[1]},text:read.stdout.toString('utf8').replace(/\n$/,'')};
        cache.set(path,item);
      }
      result.push(item);
    }
    return result;
  };
}

// Read a bounded set of regular blobs at an immutable revision. Never follow checkout links.
export function sourceEvidence(root: string, tree: string, paths: string[]): Observation[] {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) return [];
  if (!paths.length) return [];
  const revision = git(root, ['rev-parse', '--verify', tree + '^{tree}']);
  if (revision.code) return [];
  tree = revision.stdout;
  const result: Observation[] = [];
  let probes = 0;
  for (const path of new Set(paths)) {
    if (
      !path ||
      path.length > 256 ||
      path.split('/').some((p) => !p || p === '.' || p === '..') ||
      /[:\\\0]/.test(path)
    )
      continue;
    if (!/^(?:src|lib|app|test|tests)\/[^\s]+\.(?:[mc]?[jt]sx?|py|rs|cs|css|html|go|java|cpp|h)$/i.test(path))
      continue;
    if (++probes > 6) break;
    const ls = git(root, ['--literal-pathspecs', 'ls-tree', '-z', tree, '--', path]);
    const entry = /^100(?:644|755) blob ([a-f0-9]+)\t([^\0]+)\0$/.exec(ls.stdout);
    if (ls.code || !entry || entry[2] !== path) continue;
    const blob = entry[1];
    const read = spawnSync('git', ['-C', root, 'cat-file', 'blob', blob], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 12000,
    });
    if (read.status || read.error || read.stdout.includes(0)) continue;
    result.push({ ref: { kind: 'source', path, tree, blob }, text: read.stdout.toString('utf8') });
  }
  return result;
}

export function requirements(raw: string, sha256: string, ids: string[]): Observation[] {
  if (hash(raw) !== sha256) return [];
  return ids.map((id) => ({
    ref: { kind: 'requirement', id, sha256 },
    text: 'See the supplied protected goals document for ' + id,
  }));
}

export function observations(o: {
  store: SymphonyStore;
  set: string;
  tree: string;
  goals?: string;
  design?: string;
  scopes: string[];
  reviewPolicies?: Partial<Record<'art_pass' | 'code_review', string>>;
  pilot?: PilotWorkspace;
  attachments?: DeliveredAttachment[];
}): Observation[] {
  const out: Observation[] = [];
  for (const scope of new Set(o.scopes)) {
    const latest = new Map(
      o.store.listGateResults(scope, o.set).map((g) => [JSON.stringify([g.criterion_id, g.gate_kind]), g]),
    );
    for (const g of latest.values()) {
      if (
        g.revision_tree !== o.tree ||
        g.goals_sha256 !== (o.goals ?? null) ||
        g.design_manifest_sha256 !== (o.design ?? null)
      )
        continue;
      if (g.status !== 'pass' || g.gate_kind === 'human') continue;
      out.push({
        ref: { kind: 'gate', id: g.id },
        text: JSON.stringify({
          scope,
          criterion: g.criterion_id,
          gate: g.gate_kind,
          status: g.status,
          evidenceDigest: hash(g.evidence_json),
        }),
      });
    }
  }
  const w = o.pilot;
  if (w) {
    if (w.row.task_set !== o.set || w.store !== o.store) throw Error('Evidence belongs to another task set or store');
    const attempts = w.store.db
      .prepare(
        'SELECT id,scenario,criterion,status,binding,receipt FROM pilot_attempts WHERE workspace_id=? ORDER BY rowid',
      )
      .all(w.row.id);
    const latest = new Map(attempts.map((a) => [JSON.stringify([a.scenario, a.criterion]), a]));
    for (const a of latest.values()) {
      if (
        !String(a.scenario).endsWith('/public') ||
        !o.scopes.includes(String(a.scenario).split('/')[0]) ||
        a.status !== 'passed' ||
        JSON.parse(String(a.binding)).trees.assessment !== o.tree ||
        !verifyAttempt(w, String(a.id))
      )
        continue;
      out.push({
        ref: { kind: 'attempt', id: String(a.id) },
        text: String(a.scenario) + ' ' + a.criterion + ' passed ' + hash(String(a.receipt)),
      });
    }
  }
  // An older clean result is ineligible after any later matching attempt.
  const baseSha = o.reviewPolicies && o.store.getGoalSetState(o.set)?.base_sha;
  for (const passKind of ['code_review', 'art_pass'] as const) {
    const reviewPolicy = o.reviewPolicies?.[passKind];
    if (!baseSha || !reviewPolicy || !o.goals || !o.design) continue;
    const p = o.store.findCompletedReviewPass({
      taskSet: o.set,
      passKind,
      reviewScope: 'holistic',
      baseSha,
      reviewPolicy,
      reviewedTreeSha: o.tree,
      goalsSha256: o.goals,
      designManifestSha256: o.design,
    });
    if (p)
      out.push({
        ref: { kind: 'review', id: p.id },
        text: [p.pass_kind, p.review_scope, p.review_policy, p.verdict].join(' '),
      });
  }
  for (const a of o.attachments ?? []) {
    if (createHash('sha256').update(a.bytes).digest('hex') !== a.sha256) throw Error('Changed media');
    out.push({
      ref: { kind: 'artifact', id: a.artifactId, sha256: a.sha256 },
      text: JSON.stringify({ modality: a.modality, durationMs: a.durationMs }),
    });
  }
  return out.slice(-100);
}
