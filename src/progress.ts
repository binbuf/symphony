import { acceptanceExcludes } from './acceptance.js';
import type { Config } from './config.js';
import { worktreeRevision } from './git.js';
import { buildDesignManifest,resolveEffectiveProtectedPaths } from './goals/design.js';
import { loadGoalsDoc } from './goals/parser.js';
import { gateLedger, type Ledger } from './goals/continuity.js';
import type { Paths } from './paths.js';
import type { ModeScope, SymphonyStore, RunRow } from './store/index.js';

/** A scorecard is an observation. Only the stop protocol can issue an approval. */
export function progressView(store:SymphonyStore,set:string,mode:ModeScope,live?:{paths:Paths;config:Config}){
  const run=store.db.prepare('SELECT * FROM runs WHERE task_set=? AND mode=? ORDER BY started_at DESC,rowid DESC LIMIT 1')
    .get(set,mode) as unknown as RunRow|undefined;
  const approval=mode==='goals'?store.db.prepare('SELECT goals_approved_tree_sha tree,goals_sha256 goals,design_manifest_sha256 design FROM runs WHERE task_set=? AND mode=? AND goals_approved_tree_sha IS NOT NULL ORDER BY rowid DESC LIMIT 1').get(set,mode):undefined;
  const tasks=store.listTasks(set,{modeScope:mode}).filter(t=>!t.parent_id);
  const assessment=mode==='goals'?store.latestGapAssessment(set):undefined;
  const goals=mode==='goals'?store.listGoals(set):[];
  const vector=JSON.parse(assessment?.progress_vector_json ?? 'null');
  const ledger:Ledger|undefined=vector?.ledger;
  let evidence=ledger;
  let freshness='recorded';
  if(live && mode==='goals' && assessment){
    try{
      const {paths,config}=live;
      const doc=loadGoalsDoc(paths.goals);
      const design=buildDesignManifest(paths,config,doc).sha256;
      const revision=worktreeRevision(paths.root,acceptanceExcludes(paths,resolveEffectiveProtectedPaths(paths,config,store,set,doc)));
      if(!revision || doc.errors.length)throw new Error('Unavailable revision');
      freshness=doc.sha256!==assessment.goals_sha256 || design!==assessment.design_manifest_sha256?'requirements_changed':
        revision.tree!==assessment.tree_sha?'tree_changed':'snapshot_matches';
      evidence=gateLedger(store,set,doc,design,revision.tree,ledger?.verified);
    }catch{freshness='unknown';}
  }
  const open=mode==='goals'?store.listReviewFindings({taskSet:set,status:'open'}).map(f=>f.pass_kind+'/'+f.finding_key):[];
  const pendingReviews=mode==='goals'?store.listReviewPasses({taskSet:set}).filter(p=>['running','pending'].includes(p.status)).map(p=>p.id):[];
  const active=tasks.filter(t=>!['done','accepted','superseded','skipped'].includes(t.status));
  const next=active.find(t=>t.status==='pending'||t.status==='running') ?? active[0];
  const termination=run?.halt_category ?? run?.status ?? 'not_started';
  const action=freshness.endsWith('_changed')?'Reassess changes':pendingReviews.length?'Complete reviews':
    evidence?.pending?.length?'Inspect pending human criteria':next?'Review '+next.id:
    approval?'Confirm current approval and artifacts':'Review outstanding evidence';
  const sessions=run?store.listSessions({runId:run.id}):[];
  const limits=live?.config.limits;
  return {version:1,mode,set,freshness,termination,action,asOf:assessment?.created_at ?? run?.heartbeat_at ?? null,
    assessed:goals.map(g=>({id:g.id,status:g.status,remaining:g.remaining_summary})),
    verified:mode==='goals'?evidence?.verified ?? []:tasks.filter(t=>t.verification_state==='passed').map(t=>t.id),
    accepted:mode==='goals'?approval ?? null:tasks.filter(t=>t.status==='accepted').map(t=>t.id),
    evidence,open,pendingReviews,options:JSON.parse(assessment?.lookahead_json ?? '[]'),
    pendingTasks:active.map(t=>t.id),steering:store.pendingSteering(set).map(s=>s.id),
    runway:limits?{runId:run?.id,remainingSessions:limits.maxSessionsPerRun?Math.max(0,limits.maxSessionsPerRun-sessions.length):null,
      unmetered:sessions.filter(s=>s.cost_usd===null).length,
      remainingKnownUsd:limits.maxCostUsdPerRun?Math.max(0,limits.maxCostUsdPerRun-(run?.total_cost_usd ?? 0)):null}:undefined};
}

export function progressSummary(p:ReturnType<typeof progressView>){
  const assessed=p.assessed.filter(g=>g.status==='met').length;
  const accepted=Array.isArray(p.accepted)?p.accepted.length:p.accepted?'prior approval':'none';
  return (p.mode==='goals'?'Assessed met '+assessed+'/'+p.assessed.length+' · ':'')+
    'Verified '+p.verified.length+' · Accepted '+accepted+' · '+p.freshness+' · '+p.action;
}

export function progressMarkdown(p:ReturnType<typeof progressView>){
  return ['# Symphony progress · '+p.set+' / '+p.mode,'',progressSummary(p),'',
    'Recorded '+(p.asOf ?? 'before first run')+' · '+p.termination,'',
    'This read-only snapshot gives historical acceptance and recorded observations. Revalidate the stop receipt before delivery.','',
    '```json',JSON.stringify(p,null,2),'```'].join('\n');
}
