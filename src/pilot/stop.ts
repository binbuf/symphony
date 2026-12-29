import { acceptanceExcludes,readGateResults } from '../acceptance.js';
import type { Config,CliOverrides } from '../config.js';
import { git } from '../git.js';
import { canonical } from '../goals/contract.js';
import type { PendingHumanApprovalItem } from '../goals/stop.js';
import type { RalphRunResult } from '../ralph/executor.js';
import { UsageError, nowIso } from '../util.js';
import { adapterCommand, adapterInputs,matchesControl,type AdapterId } from './adapters.js';
import { usage } from './budget.js';
import { digest,readBlob,saveBlob } from './evidence.js';
import { runCheck,verifyAttempts,trees } from './snapshot.js';
import type { PilotWorkspace } from './workspace.js';
import { captureInputs } from '../media.js';
import { journeyFiles } from '../journey.js';
import { verifyOperatorFile } from './operator.js';

function requireStop(value:unknown,message:string):asserts value {
  if(!value) throw new UsageError('Pilot stop: '+message,4);
}

export async function runContractChecks(w:PilotWorkspace,exclude:string[],tree:string,signal?:AbortSignal){
  const draft=w.authorized?.();
  requireStop(draft,'missing ratified contract');
  const ids:string[]=[];
  const lines:string[]=[];
  for(const s of draft.scenarios){
    if(s.checkId==='human') continue;
    const criterion=s.checkId as AdapterId;
    for(const hidden of [false,true]){
      const scope=s.scopeId+'/'+s.scenarioId+'/'+(hidden?'holdout':'public');
      const inputs=Object.fromEntries(Object.entries(adapterInputs(criterion,hidden))
        .map(([name,bytes])=>[name,saveBlob(w,Buffer.from(bytes))]));
      const ui=criterion==='ui.confirmation';
      const result=await runCheck(w.paths,adapterCommand,ui?45000:15000,
        {signal,exclude,scenario:scope,criterion,inputs,expectedTree:tree,...(ui?{outputs:journeyFiles}:{})});
      if(!result.attempt || !matchesControl(criterion,result)){
        const blocked=result.code===null;
        // Never return raw evaluator text, private paths, rows or logs to the worker.
        return {ids,lines,failure:scope+(blocked?' inconclusive':' failed')+'. Reproduce with '+s.example+'. Expected '+s.expected,blocked};
      }
      ids.push(result.attempt);
      lines.push(scope+' passed '+criterion);
    }
  }
  requireStop(ids.length,'missing deterministic checks');
  return {ids,lines};
}

interface Target {
  digest:string; snapshot:string; audit_prompt:string; audit:string|null; status:string; assessment_id:number;
}
interface RecordInput {
  runId:string; assessmentId:number; tree:string; candidate:string; goals:string; design:string;
  pending:PendingHumanApprovalItem[]; attempts:string[]; prompt:string;
}

function current(w:PilotWorkspace){
  return w.store.db.prepare("SELECT * FROM pilot_stops WHERE workspace_id=? AND status!='retired'").get(w.row.id) as unknown as Target|undefined;
}

function snapshot(w:PilotWorkspace,input:RecordInput) {
  const {store}=w;
  const row=w.row;
  const draft=w.authorized?.();
  requireStop(draft && row.contract_revision,'missing authority');
  const exclude=acceptanceExcludes(w.paths,w.protectedPaths);
  requireStop(!row.pending_task && row.current_sha && !row.pending_commit,'unfinished private commit');
  const revision=trees(w,exclude);
  requireStop(revision.assessment===input.tree && revision.candidate===input.candidate &&
    git(w.paths.root,['rev-parse',row.current_sha+'^{tree}']).stdout===input.candidate,'candidate changed');
  const set=row.task_set;
  if(row.expires_at) requireStop(Date.parse(row.expires_at)>Date.now(),'workspace calendar expiry reached');
  requireStop(!row.heartbeat_at || Date.parse(row.heartbeat_at)<=Date.now(),'clock rollback');
  const assessment=store.db.prepare('SELECT goal_snapshot_json,decision,goals_sha256,design_manifest_sha256 FROM gap_assessments WHERE task_set=? AND id=?')
    .get(set,input.assessmentId);
  requireStop(assessment?.decision==='goals_met' && assessment.goals_sha256===input.goals && assessment.design_manifest_sha256===input.design,'invalid assessment');
  const attempts=store.db.prepare('SELECT id,scenario,criterion,status,binding,receipt FROM pilot_attempts WHERE workspace_id=? ORDER BY rowid').all(row.id);
  const latest=new Map(attempts.map(a=>[canonical([a.scenario,a.criterion]),a]));
  for(const s of draft.scenarios){
    if(s.checkId==='human') continue;
    for(const variant of ['public','holdout']){
      const scope=s.scopeId+'/'+s.scenarioId+'/'+variant;
      const last=latest.get(canonical([scope,s.checkId]));
      requireStop(last?.status==='passed' && input.attempts.includes(String(last.id)), 'missing or superseded check '+scope);
      const evidence=JSON.parse(String(last.receipt));
      requireStop(matchesControl(s.checkId as AdapterId,{code:evidence.exit,output:readBlob(w,evidence.artifacts.log).toString()}),'incorrect check observation');
    }
  }
  requireStop(verifyAttempts(w,input.attempts),'missing, stale or modified evidence');
  for(const scope of new Set(draft.scenarios.map(s=>s.scopeId))){
    const results=readGateResults(w.paths,scope,{store,taskSet:set}).filter(r=>r.revision.tree===input.tree &&
      r.goalsSha256===input.goals && r.designManifestSha256===input.design);
    const latestGates=new Map(results.map(r=>[r.criterionId+'/'+r.gate,r]));
    for(const c of draft.obligations.find(o=>o.id===scope)?.criteria ?? []){
      for(const g of c.gates){
        const gate=latestGates.get(c.id+'/'+g.kind);
        if(g.kind==='human'){
          requireStop(gate?.status==='pending_human' && input.pending.some(p=>p.scopeId===scope &&
            p.criterionId===c.id && p.approver===g.approver),'missing mandatory decision '+scope+'/'+c.id);
        }else requireStop(gate?.status==='pass','unproved blocking gate '+scope+'/'+c.id+'/'+g.kind);
      }
    }
    for(const gate of latestGates.values()) for(const file of gate.evidence){
      if(file.path?.startsWith('sha256:')){
        requireStop(file.sha256 && file.path==='sha256:'+file.sha256,'invalid evidence link');
        readBlob(w,file.sha256);
      }
    }
  }
  const history = ['tasks','review_passes','review_findings','steering','gate_results','goals'].map(table=>
    digest(canonical(store.db.prepare('SELECT * FROM '+table+' WHERE task_set=? ORDER BY rowid').all(set))));
  requireStop(!store.db.prepare("SELECT 1 FROM tasks WHERE task_set=? AND mode_scope='goals' AND status NOT IN ('done','accepted','superseded','skipped')").get(set),'pending task');
  const media=store.db.prepare('SELECT m.*,s.provider,s.model,s.variant FROM media_inspections m JOIN review_passes p ON p.id=m.pass_id JOIN sessions s ON s.id=m.session_id WHERE p.task_set=? AND p.reviewed_tree_sha=? AND p.status=\'completed\' AND p.review_scope=\'holistic\' ORDER BY m.pass_id').all(set,input.tree);
  if(draft.ids.includes('ui.confirmation')){
    const manifest=captureInputs(w,input.attempts).delivery.map(({bytes,...meta})=>meta);
    requireStop(manifest.length && media.at(-1)?.manifest===JSON.stringify(manifest),'missing or stale inspection receipts');
  }
  const pendingCriteriaHash=digest(canonical(input.pending.map(p=>canonical([p.scopeId,p.criterionId,p.approver])).sort()));
  return canonical({version:2,pendingCriteriaHash,auditPolicy:'scenario-coverage-v1',media:digest(canonical(media)),workspace:row.id,commit:row.current_sha,contract:row.contract_revision,set,
    history,assessment,attempts:digest(canonical(attempts)),input:{...input,prompt:digest(input.prompt)}});
}

export function stageStop(w:PilotWorkspace,input:RecordInput){
  return w.store.transaction(()=>{
    const body=snapshot(w,input);
    const sha=digest(body);
    w.store.db.prepare("INSERT INTO pilot_stops(digest,workspace_id,run_id,assessment_id,snapshot,audit_prompt,status,created_at) VALUES(?,?,?,?,?,?,'audit_due',?)")
      .run(sha,w.row.id,input.runId,input.assessmentId,body,input.prompt,nowIso());
    return sha;
  });
}

function validate(w:PilotWorkspace,target:Target) {
  const input:RecordInput={...JSON.parse(target.snapshot).input,prompt:target.audit_prompt};
  requireStop(digest(target.snapshot)===target.digest && snapshot(w,input)===target.snapshot,'stale candidate, evidence, steering or review');
  return input;
}

export function recordAudit(w:PilotWorkspace,sha:string,verdict:string,feedback:string){
  w.store.transaction(()=>{
    const target=current(w);
    requireStop(target?.digest===sha && target.status==='audit_due','audit target changed');
    if(verdict==='APPROVED') validate(w,target);
    w.store.db.prepare('UPDATE pilot_stops SET status=?,audit=? WHERE digest=?').run(
      verdict==='APPROVED'?'pending_human':'retired',canonical({verdict,feedback,digest:sha}),sha);
    w.store.updateGapAssessment(target.assessment_id,{stop_audit_verdict:verdict,stop_audit_feedback:feedback});
  });
}

function outstanding(w:PilotWorkspace,target:Target,input:RecordInput){
  return input.pending.filter(p=>!w.store.db.prepare(
    'SELECT 1 FROM pilot_decisions WHERE digest=? AND scope=? AND criterion=? AND approver=?')
    .get(target.digest,p.scopeId,p.criterionId,p.approver ?? ''));
}

export function pilotDecision(w:PilotWorkspace,sha?:string,scope?:string,criterion?:string,by?:string,file?:string,reject=false){
  w.store.transaction(()=>{
    const target=current(w);
    requireStop(target?.status==='pending_human' && sha===target.digest,'supply the current candidate --digest');
    const input=validate(w,target);
    const item=outstanding(w,target,input).find(p=>p.scopeId===scope && p.criterionId===criterion);
    requireStop(item && by && item.approver===by,'unknown, already approved, or incorrect --by identity');
    if(w.isolated) verifyOperatorFile(w.controller,w.store,{repo:w.row.repo_hash,taskSet:w.row.task_set,purpose:reject?'reject':'approve',
      workspace:w.row.id,digest:sha,scope:item.scopeId,criterion:item.criterionId,principal:by},w.row.contract_revision!,file);
    if(reject){
      const reason='Operator '+by+' rejected '+item.scopeId+'/'+item.criterionId+' on '+target.digest;
      w.store.db.prepare("UPDATE pilot_stops SET status='retired' WHERE digest=?").run(sha);
      w.store.addDecision({taskSet:w.row.task_set,kind:'goal_stop',summary:'Human rejection',rationale:reason});
      w.store.addNote({taskSet:w.row.task_set,modeScope:'goals',category:'stop_rejection',kind:'blocker',
        title:'Human rejection',content:reason,evidenceRef:target.digest,importance:3});
      return;
    }
    w.store.db.prepare('INSERT INTO pilot_decisions VALUES(?,?,?,?,?)').run(sha,item.scopeId,item.criterionId,by,nowIso());
  });
}

export function dueAudit(w:PilotWorkspace) {
  const target=current(w);
  if(target?.status!=='audit_due') return undefined;
  validate(w,target);
  return target;
}

export function resumeStop(w:PilotWorkspace,runId:string):RalphRunResult|undefined {
  return w.store.transaction(()=>{
    const target=current(w);
    if(!target || target.status==='audit_due') return undefined;
    if(target.status==='consumed') return {exitCode:0,status:'done',processed:0,reason:'Previously delivered '+w.row.current_sha};
    const input=validate(w,target);
    const audit=JSON.parse(target.audit ?? '{}');
    requireStop(audit.verdict==='APPROVED' && audit.digest===target.digest,'required audit missing');
    const pending=outstanding(w,target,input);
    if(pending.length) return {exitCode:0,status:'paused',processed:0,reason:'Pending human decisions. See symphony status --set '+w.row.task_set};
    w.store.db.prepare("UPDATE pilot_stops SET status='consumed' WHERE digest=?").run(target.digest);
    w.store.retireNotes(w.row.task_set,'pending-approval');
    w.store.updateRun(runId,{goals_approved_tree_sha:input.tree,goals_sha256:input.goals,design_manifest_sha256:input.design});
    w.store.addDecision({taskSet:w.row.task_set,kind:'goal_stop',summary:'Delivered private commit '+w.row.current_sha,
      rationale:'Validated candidate '+target.digest+' and all mandatory decisions'});
    return {exitCode:0,status:'done',processed:0,reason:'Private branch '+w.row.branch+' at '+w.row.current_sha};
  });
}

export function pilotStatus(w:PilotWorkspace,config:Config,cli:CliOverrides){
  const row=w.row;
  const used=usage(w.store,row.id);
  const target=current(w);
  const flags=['--set '+row.task_set,...(cli.safe?['--safe']:[]),...Object.entries({goals:cli.goalsPath,config:cli.configPath,mode:cli.mode,
    provider:cli.provider,model:cli.model,variant:cli.variant,budget:cli.budgetUsd,'max-cost':cli.maxCostUsd,
    'timeout-min':cli.timeoutMin,role:cli.role,'model-provider':cli.modelProvider,'max-tasks':cli.maxTasks,'max-iterations':cli.maxIterations})
    .filter(([,v])=>v!==undefined).map(([k,v])=>'--'+k+' '+JSON.stringify(v))].join(' ');
  const lines=['Private branch '+row.branch+' at '+row.current_sha,'Workspace '+row.id+' · '+row.worktree_path,
    'Contract '+row.contract_revision,'Repository '+row.repo_hash,'Evidence '+w.layout.evidence,
    'Remaining sessions '+(config.limits.maxSessionsPerRun-used.sessions)+', active ms '+Math.max(0,config.limits.maxMinutesPerRun*60000-row.active_elapsed_ms)+
      ', calendar expiry '+(row.expires_at ?? 'none'), 'Usage '+JSON.stringify(used)];
  if(target){
    if(target.status==='consumed')return [...lines,'Candidate '+target.digest+' · consumed · previously delivered'].join('\n');
    let input:RecordInput;
    try {input=validate(w,target);}
    catch(e){return [...lines,'Candidate '+target.digest+' · stale or expired · '+String(e)].join('\n');}
    lines.push('Candidate '+target.digest+' · '+target.status+' · '+input.attempts.length+' checks');
    if(target.status==='pending_human')lines.push('PROVISIONALLY_APPROVED_PENDING_HUMAN · review all evidence before authorizing this exact candidate.');

    for(const id of input.attempts){
      const check=w.store.db.prepare('SELECT scenario,criterion,receipt FROM pilot_attempts WHERE id=?').get(id)!;
      const {log,...artifacts}=JSON.parse(String(check.receipt)).artifacts;
      if(check.criterion==='ui.confirmation')lines.push('Captures '+JSON.stringify(artifacts));
      lines.push('Passed '+check.scenario+' / '+check.criterion+' · log '+log);
    }
    const pending=outstanding(w,target,input).sort((a,b)=>String(a.approver).localeCompare(String(b.approver)));
    if(target.status==='pending_human' && pending.length)lines.push('Review by owner. Approve only after checking the linked evidence. Replace approve with reject to withdraw the entire package. Work waits without consuming active time.');
    let owner='';
    if(target.status==='pending_human') for(const p of pending){
      if(p.approver && p.approver!==owner){owner=p.approver;lines.push('Owner '+owner);}
      const scope=p.scopeId==='__goals_global__'?'--global':p.scopeId;
      lines.push(p.text,'symphony approve '+scope+' '+p.criterionId+' --by '+JSON.stringify(p.approver)+' --digest '+target.digest+' '+flags+
        (w.isolated?' --decision-file ABSOLUTE_PATH':''));
    }
  }else{
    const failures=w.store.db.prepare("SELECT scenario,criterion,status FROM pilot_attempts WHERE workspace_id=? AND status!='passed' ORDER BY rowid DESC LIMIT 8").all(row.id);
    lines.push('Not yet proved '+JSON.stringify(failures));
  }
  if(target?.status!=='consumed') lines.push('Resume with symphony run '+flags);
  return lines.join('\n');
}
