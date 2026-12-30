import {lstatSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import type {BoundaryResponse} from '../ralph/boundary.js';
import type {SharedRunCtx, TaskOutcome} from '../ralph/executor.js';
import type {AdvisorSessionRunner} from '../advisor/index.js';
import type {SymphonyStore} from '../store/index.js';
import {adjudicate, actionable, consume, requestClaims, StaleDecision} from '../advisor/adjudication.js';
import {document} from '../advisor/evidence.js';
import {controlJson,runControl, verdictOf} from '../control-response.js';
import {git, currentBranch, headSha, createCheckpoint, restoreCheckpoint, checkpointPrefix,
  commitTreeRevision, worktreeRevision, snapshotProtectedDocs, diffProtectedSnapshots, type GitCheckpoint} from '../git.js';
import {parsePersistedSnapshot, unionProtectedPaths} from './design.js';
import {readHandoff, planningPolicy} from './continuity.js';
import {actionKeys,methodKey} from './gap.js';
import {canonical} from './contract.js';

type Proposal=NonNullable<BoundaryResponse['reassessment']>;
type Files=Record<string,string>;
interface Attempt {
  task:string; child:string; proposal:Proposal; goals:string; design:string; policy:string;
  goalsAffected:string[]; keys:string[]; approach:string; conditionAfter:number;
  inputs:Files; evidence:Files; verified:string; summary:string; spec:string;
  head:string; branch:string; before:string; target:string; index:string; saved?:GitCheckpoint;
}

export class ReassessmentHeld extends Error {}

function requireState(value:unknown, why:string):asserts value {
  if(!value)throw new ReassessmentHeld('Reassessment held. '+why);
}

export function hashes(root:string, paths:string[], input=false):Files {
  let total=0;
  return Object.fromEntries(paths.map(path=>{
    const parts=path.split('/');
    requireState(path.length<512 && !/[\\:\x00-\x1f]/.test(path) &&
      !parts.some(p=>!p || /[. ]$/.test(p) || /^(\.git|\.symphony|\.env.*)$/i.test(p)), 'Invalid path '+path);
    let file=root;
    for(const part of parts){
      file=join(file,part);
      requireState(!lstatSync(file).isSymbolicLink(),'Linked path '+path);
    }
    const info=lstatSync(file);
    requireState(info.isFile() && info.size && (total+=info.size)<=128*1024*1024,'Expected bounded regular file '+path);
    if(input){
      const entry=git(root,['--literal-pathspecs','ls-tree','HEAD','--',path]);
      requireState(/^100(644|755) blob /.test(entry.stdout) &&
        git(root,['--literal-pathspecs','diff','--quiet','HEAD','--',path]).code===0,'Expected unchanged tracked input '+path);
    }
    return [path,createHash('sha256').update(readFileSync(file)).digest('hex')];
  }));
}

export function supersedeTree(store:SymphonyStore,set:string,task:string,summary:string){
  store.transaction(()=>{
    store.updateTask(task,set,{status:'superseded',summary});
    store.db.prepare(`WITH RECURSIVE children(id) AS (
      SELECT id FROM tasks WHERE task_set=? AND parent_id=?
      UNION SELECT t.id FROM tasks t JOIN children c ON c.id=t.parent_id WHERE t.task_set=?
    ) UPDATE tasks SET status='superseded', updated_at=CURRENT_TIMESTAMP
      WHERE task_set=? AND id IN (SELECT id FROM children) AND status NOT IN ('done','accepted','superseded')`)
      .run(set,task,set,set);
  });
}

export function enabled(ctx:SharedRunCtx){
  return ctx.modeScope==='goals' && ctx.config.execution.profile==='standard' && !ctx.paths.pilot && ctx.config.goals.onApproachBlocked==='reassess' &&
    ctx.config.execution.onBlocked==='stop' && ctx.config.advisor.enabled && ctx.config.advisor.preReview &&
    ctx.config.goals.preReviewMode!=='off';
}

export function parkedAttempts(ctx:SharedRunCtx,goals:string,design:string){
  const {store,taskSet:set}=ctx;
  const steering=store.pendingSteering(set);
  return store.db.prepare("SELECT payload FROM goal_reassessments WHERE task_set=? AND phase='parked'").all(set)
    .map(row=>JSON.parse(String(row.payload)) as Attempt).filter(a=>{
      if(a.goals!==goals || a.design!==design || steering.some(s=>s.id>a.conditionAfter && s.duration==='once' &&
        (s.task_id==='__global__'|| a.goalsAffected.includes(s.task_id))))return false;
      // Missing or dirty files do not authorize another attempt.
      try{return canonical(hashes(ctx.paths.root,Object.keys(a.inputs),true))===canonical(a.inputs);}
      catch{return true;}
    }).map(a=>({task:a.task,keys:a.keys,goals:a.goalsAffected,approach:a.approach,method:a.proposal.method,
      scope:a.proposal.scope,reason:a.proposal.reason,resume:a.proposal.resumeCondition,
      alternative:a.proposal.alternateTest,checkpoint:a.saved?.ref,head:a.head}));
}

function inspect(ctx:SharedRunCtx,a:Attempt){
  const {paths:{root},store,taskSet:set}=ctx;
  const row=store.getTask(a.task,set);
  requireState(enabled(ctx) && planningPolicy(ctx)===a.policy && row?.pre_task_ref===a.before &&
    a.before.startsWith(checkpointPrefix(a.task)) && row.branch===a.branch && currentBranch(root)===a.branch &&
    headSha(root)===a.head && git(root,['rev-parse',a.before+'^']).stdout===a.head &&
    git(root,['rev-parse',a.before+'^{tree}']).stdout===a.target,'Checkout or policy changed');
  const skipPaths=unionProtectedPaths(ctx.protectedPaths,parsePersistedSnapshot(row.pre_protected_snapshot_json));
  const snap=parsePersistedSnapshot(row.pre_protected_snapshot_json);
  if(skipPaths.length)requireState(snap && !diffProtectedSnapshots(snap,snapshotProtectedDocs(root,skipPaths)).length,'Protected inputs changed');
  const tree=commitTreeRevision(root,skipPaths)?.tree;
  requireState(tree,'Candidate unavailable');
  return {tree,skipPaths,snap};
}

function fresh(ctx:SharedRunCtx,a:Attempt){
  const checked=inspect(ctx,a),root=ctx.paths.root;
  requireState(worktreeRevision(root,ctx.exclude)?.tree===a.verified && git(root,['write-tree']).stdout===a.index &&
    canonical(hashes(root,a.proposal.evidencePaths))===canonical(a.evidence) &&
    canonical(hashes(root,a.proposal.inputPaths??[],true))===canonical(a.inputs),'Verified inputs changed');
  return checked;
}

export function prepareAttempt(ctx:SharedRunCtx,task:string,child:string,proposal:Proposal,verified:string,summary:string,spec:string){
  const {paths:{root},store,taskSet:set}=ctx;
  const row=store.getTask(task,set)!;
  const h=readHandoff(store,row);
  const before=row.pre_task_ref;
  const receipt=store.getTask(child,set);
  // A deferred profile with no child intentionally has no parent receipt.
  const deferred=task===child && row.verification_state==='unverified' && row.verifyProfiles.length>0;
  requireState(h && before && row.branch && (deferred || (receipt?.verification_state==='passed' &&
    receipt.verified_tree_sha===verified)),'Missing verified slice or task contract');
  requireState(!proposal.inputPaths?.some(p=>proposal.evidencePaths.includes(p)),'Separate evidence from retry inputs');
  const a:Attempt={task,child,proposal,verified,summary,spec,goals:h.basis.goals,design:h.basis.design,policy:planningPolicy(ctx),
    keys:actionKeys(h.selected),goalsAffected:h.selected.goalIds,approach:h.selected.approach||proposal.method,
    conditionAfter:Number(store.db.prepare('SELECT MAX(id) n FROM steering WHERE task_set=?').get(set)?.n??0),
    head:headSha(root)!,branch:row.branch,before,target:git(root,['rev-parse',before+'^{tree}']).stdout,
    index:git(root,['write-tree']).stdout,inputs:hashes(root,proposal.inputPaths??[],true),evidence:hashes(root,proposal.evidencePaths)};
  const duplicate=parkedAttempts(ctx,a.goals,a.design).find(old=>
    old.goals.some(g=>a.goalsAffected.includes(g)) &&
    methodKey(old.method)===methodKey(proposal.method));
  requireState(!duplicate,'Method already parked by '+duplicate?.task);
  requireState(a.index && a.target && a.head && a.policy===h.basis.policy,'Missing or stale checkout');
  fresh(ctx,a);
  store.db.prepare("INSERT INTO goal_reassessments VALUES(?,?,'review',?)").run(set,task,JSON.stringify(a));
}

function verifiedCheckpoint(root:string,a:Attempt){
  const saved=a.saved;
  requireState(saved && saved.ref.startsWith(checkpointPrefix(a.task)) &&
    git(root,['rev-parse','--verify',saved.ref]).stdout===saved.sha &&
    git(root,['rev-parse','--verify',saved.sha+'^{tree}']).stdout===saved.tree,'Lost or changed isolation checkpoint');
  return saved;
}

export function pendingAttempt(store:SymphonyStore,set:string,task:string){
  const row=store.db.prepare("SELECT phase,payload FROM goal_reassessments WHERE task_set=? AND task_id=? AND phase!='parked'").get(set,task);
  if(row)return {phase:String(row.phase),attempt:JSON.parse(String(row.payload)) as Attempt};
}

type Pending=NonNullable<ReturnType<typeof pendingAttempt>>;

export function checkReplan(ctx:SharedRunCtx,task:string,pending:Pending){
  const {attempt:a,phase}=pending,root=ctx.paths.root;
  const row=ctx.store.getTask(task,ctx.taskSet);
  requireState(a.task===task && row?.pre_task_ref===a.before && a.before.startsWith(checkpointPrefix(task)) &&
    row.branch===a.branch && currentBranch(root)===a.branch &&
    git(root,['rev-parse','--verify',a.before+'^{tree}']).stdout===a.target &&
    git(root,['rev-parse','--verify',a.before+'^']).stdout===a.head,'Check the original branch and baseline '+a.before);
  if(phase==='isolating')verifiedCheckpoint(root,a);
}

export function retireAttempt(store:SymphonyStore,set:string,task:string,phase:string){
  requireState(store.db.prepare("DELETE FROM goal_reassessments WHERE task_set=? AND task_id=? AND phase=? AND phase!='parked'")
    .run(set,task,phase).changes,'Pending reassessment changed');
  store.db.prepare(`UPDATE advisor_disputes SET phase='invalid',updated_at=CURRENT_TIMESTAMP
    WHERE task_set=? AND gate='reassess' AND subject=? AND phase IN ('active','ready')`).run(set,task);
}

export function recoveryReview(task:string,{attempt:a,phase}:Pending){
  const saved=a.saved;
  return {gate:'Reassessment' as const,task,replan:true,detail:[
    'Pending '+phase+' on branch '+a.branch+'. Baseline '+a.before+'.',
    ...(saved?['Inspect git show --stat '+saved.ref+'. Verify the ref points to '+saved.sha+' before replanning.']:[]),
    'Restore the original inputs and resume, or explicitly replan to retire this review. Replanning checkpoints dirty code and preserves protected documents.'
  ].join(' ')};
}

// Checkpoint creation does not change the checkout. Record its immutable identity
// before restoring anything. Both sides of the restore are valid restart points.
function finishIsolation(ctx:SharedRunCtx,a:Attempt){
  const {store,taskSet:set,paths:{root}}=ctx;
  const saved=verifiedCheckpoint(root,a);
  const {tree,skipPaths,snap}=inspect(ctx,a);
  const index=git(root,['write-tree']).stdout;
  const baseIndex=git(root,['rev-parse',a.before.replace('/checkpoints/','/indexes/')+'^{tree}']);
  requireState(baseIndex.code===0 && (index===a.index || index===baseIndex.stdout),'Unexpected index changes');
  if(tree===saved.tree && index===a.index){
    requireState(canonical(hashes(root,a.proposal.evidencePaths))===canonical(a.evidence),'Evidence changed before isolation');
  }
  if(tree!==a.target || index!==baseIndex.stdout){
    requireState(tree===saved.tree && index===a.index && restoreCheckpoint(root,a.before,saved,a.branch,
      {skipPaths,preProtectedSnapshot:snap,runId:ctx.runId}),'Unsafe or partial restore. Inspect '+saved.ref);
  }
  requireState(inspect(ctx,a).tree===a.target && git(root,['write-tree']).stdout===baseIndex.stdout,'Restoration mismatch');
  store.transaction(()=>{
    requireState(store.db.prepare("UPDATE goal_reassessments SET phase='parked' WHERE task_set=? AND task_id=? AND phase='isolating'")
      .run(set,a.task).changes,'Missing isolation intent');
    supersedeTree(store,set,a.task,'Approach parked: '+a.proposal.reason);
    store.addNote({taskSet:set,taskId:a.task,modeScope:'goals',category:'blocker',kind:'blocker',importance:3,
      title:'Reassess '+a.task,content:a.summary+' Resume when '+a.proposal.resumeCondition+'. Evidence checkpoint '+saved.ref});
  });
  ctx.log.info(a.task+' parked · '+a.proposal.reason+' · checkpoint '+saved.ref+' · returning to goal planning');
}

export async function resumeAttempt(ctx:SharedRunCtx,task:string,run:AdvisorSessionRunner,
  requirements?:{goals:string;design:string}):Promise<TaskOutcome>{
  const pending=pendingAttempt(ctx.store,ctx.taskSet,task);
  requireState(pending,'Missing reassessment');
  try{
    const a=pending.attempt;
    requireState(!requirements || (requirements.goals===a.goals && requirements.design===a.design),'Requirements changed');
    return await advanceAttempt(ctx,task,run,pending);
  }catch(error){
    // A restore may have started in this call. Read the durable phase again.
    if(!(error instanceof ReassessmentHeld || error instanceof StaleDecision ||
      (error instanceof Error && 'syscall' in error)))throw error;
    return {kind:'blocked',summary:String(error),review:recoveryReview(task,pendingAttempt(ctx.store,ctx.taskSet,task)??pending)};
  }
}

async function advanceAttempt(ctx:SharedRunCtx,task:string,run:AdvisorSessionRunner,pending:Pending):Promise<TaskOutcome>{
  const {store,taskSet:set,config,paths:{root}}=ctx;
  const {attempt:a,phase}=pending;
  if(phase==='review'){
    ctx.control.poll?.();
    if(ctx.control.pauseRequested||ctx.signal?.aborted)return {kind:'paused'};
    const {tree}=fresh(ctx,a);
    const facts=JSON.stringify({proposal:a.proposal,worker:a.summary,evidence:a.evidence,inputs:a.inputs});
    const request={kind:'advisor_post' as const,taskId:task,role:config.advisor.advisorRole,timeoutMin:config.advisor.timeoutMin,
      prompt:['Read-only reassessment. Inspect only authorized local evidence. Reject unless the cited files prove a negative prediction or unavailable input, not a bug, incomplete verification or relaxed requirement. Check the tracked inputs are material, not generated reports. Require a concrete method and falsifiable resume condition. Never approve a goal here.',
        ctx.goal,a.spec,facts,requestClaims,'Return JSON with verdict APPROVED or NEEDS_CHANGES, feedback, and blocking findings for objections.'].join('\n')};
    const check=(text:string)=>{
      if(!controlJson(text))return 'Return a single structured verdict';
      const answer=verdictOf(text,['APPROVED','NEEDS_CHANGES']);
      if(!answer)return 'Return a single structured verdict';
      if(answer.verdict==='NEEDS_CHANGES' && !actionable(text,['NEEDS_CHANGES']).length)
        return 'Include a blocking finding for each objection';
      return undefined;
    };
    const res=await adjudicate({store,set,config,mode:'goals',gate:'reassess',subject:task,cli:ctx.cli,env:ctx.env,
      binding:()=>({attempt:a,tree,goal:ctx.goal}),current:()=>fresh(ctx,a).tree===tree,
      manifest:()=>[document('task',a.spec),document('evidence',facts)],
      validate:check,claims:t=>actionable(t,['NEEDS_CHANGES'])},run,request,()=>runControl(run,request,check));
    if(!res.ok)return {kind:'halted',review:recoveryReview(task,pending),halt:{category:res.haltCategory??'advisor_unavailable',
      taskId:task,reason:res.error??'Reassessment confirmation unavailable'}};
    const verdict=verdictOf(res.text,['APPROVED','NEEDS_CHANGES'])!;
    const {tree:confirmed,skipPaths}=fresh(ctx,a);
    requireState(confirmed===tree,'Advisor inputs changed');
    if(verdict.verdict!=='APPROVED'){
      const summary='Reassessment rejected. '+(verdict.feedback || verdict.findings?.map(f=>f.reason).join(' '));
      store.transaction(()=>{
        res.revalidate?.();consume(store,res.decision);
        for(const id of new Set([task,a.child]))store.updateTask(id,set,{status:'blocked',summary});
        store.db.prepare('DELETE FROM goal_reassessments WHERE task_set=? AND task_id=?').run(set,task);
      });
      return {kind:'blocked',summary,review:{gate:'Reassessment',task,detail:a.summary}};
    }
    ctx.control.poll?.();
    if(ctx.control.pauseRequested||ctx.signal?.aborted)return {kind:'paused'};
    const saved=createCheckpoint(root,task,'failed-reassess',{preserveHeadFor:skipPaths,captureIndex:true});
    requireState(saved && saved.tree===tree,'Unable to checkpoint verified work');
    store.transaction(()=>{
      res.revalidate?.();consume(store,res.decision);
      requireState(store.db.prepare("UPDATE goal_reassessments SET phase='isolating',payload=? WHERE task_set=? AND task_id=? AND phase='review'")
        .run(JSON.stringify({...a,saved}),set,task).changes,'Lost reassessment intent');
    });
    a.saved=saved;
  }
  finishIsolation(ctx,a);
  return {kind:'pivot',reassessed:true,summary:a.proposal.reason};
}
