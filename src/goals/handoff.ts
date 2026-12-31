import {existsSync,readFileSync,unlinkSync} from 'node:fs';
import {dirname,join} from 'node:path';
import type {Paths} from '../paths.js';
import type {RalphRunOptions,RalphRunResult} from '../ralph/executor.js';
import {redact} from '../retention.js';
import {atomicWriteSync,squash} from '../util.js';
import {inspectCaptures} from '../captures.js';
import {digest} from '../pilot/evidence.js';
import {formatGoalCliFlags} from './stop.js';

export interface OwnerReview {
  gate:'Reassessment'|'Calibration'|'Final approval'|'Art dispute'|'Proposal'|'Post-review'|'Review repairs'|'Milestone progress';
  task?:string;
  peers?:string[];
  referenceTrees?:string[];
  replan?:boolean;
  manifest?:string;
  detail?:string;
  tree?:string;
  hash?:string;
  pass?:number;
  checks?:string;
}

const header='<!-- Symphony owner review ';
export function reviewFile(paths:Paths,set:string){
  return join(paths.symphony,set==='default'?'PENDING_REVIEW.md':'PENDING_REVIEW-'+digest(set).slice(0,16)+'.md');
}

export function pendingReview(paths:Paths,set:string,runId:string){
  const file=reviewFile(paths,set);
  if(!existsSync(file))return;
  const text=readFileSync(file,'utf8');
  if(text.startsWith(header+runId+' -->\n'))return {file,title:text.split('\n')[1]?.slice(2)};
}

// Rank by the actual references, then by shared goals so choices from earlier
// iterations survive a recapture. Keep the original task and revision visible.
function ownerChoices({store,taskSet}:RalphRunOptions,trees:string[]):string[]{
  const choices=[
    ...store.listReviewFindings({taskSet,status:'open'})
      .filter(f=>f.classification==='subjective_judgment')
      .map(f=>({task:f.source_task_id,tree:f.reviewed_tree_sha,key:f.pass_kind+':'+f.finding_key,
        title:f.title,detail:f.detail,recommendation:f.recommendation,at:f.updated_at})),
    ...store.listNotes({taskSet,category:'owner_review',modeScope:'goals',limit:-1})
      .map(n=>({task:n.task_id,tree:n.candidate,key:'post:'+n.id,
        title:n.title,detail:n.content,recommendation:'',at:n.created_at})),
  ];
  if(!choices.length)return [];
  const tasks=new Map(store.listTasks(taskSet,{modeScope:'goals'}).map(t=>[t.id,t]));
  const references=new Set(trees);
  const goals=new Set<string>();
  for(const t of tasks.values()){
    if(![t.verified_tree_sha,t.final_non_protected_tree_sha,t.final_commit_tree_sha].some(sha=>sha && trees.includes(sha)))continue;
    for(const id of t.goalIds)goals.add(id);
    // Post-review notes record the full candidate, including protected files.
    if(t.final_non_protected_tree_sha && trees.includes(t.final_non_protected_tree_sha) && t.final_commit_tree_sha)
      references.add(t.final_commit_tree_sha);
  }
  const rank=(c:typeof choices[number])=>c.tree && references.has(c.tree)?0:
    c.task && tasks.get(c.task)?.goalIds.some(id=>goals.has(id))?1:2;
  choices.sort((a,b)=>rank(a)-rank(b)||b.at.localeCompare(a.at));
  const lines=['','## Owner choices & deferred trade-offs','',
    'These choices do not block approval. Check whether earlier observations still apply.',''];
  for(const c of choices.slice(0,10)){
    const context=['reference','related goal','other review'][rank(c)];
    lines.push('- '+context+' · '+(c.task??'project')+' · tree '+(c.tree?.slice(0,12)??'unknown')+
      ' · '+squash(c.key,120)+' — '+squash(c.title,160)+' — '+squash(c.detail,420)+
      (c.recommendation?' '+squash(c.recommendation,220):''));
  }
  if(choices.length>10)lines.push('',(choices.length-10)+' more open choices. Add --findings to the goals command below for the full list.');
  return lines;
}

// A disposable projection of controller state. Files never confer authority.
export function updateReviewCard(opts:RalphRunOptions,result?:RalphRunResult){
  const {paths,config,taskSet,store,runId,log}=opts;
  if(paths.pilot || opts.flags?.dryRun)return;
  const file=reviewFile(paths,taskSet);
  try{
    if(existsSync(file) && !readFileSync(file,'utf8').startsWith(header)){
      log.warn('Preserved unrelated file '+file);
      return;
    }
    const info=result?.review;
    if(!info || (result?.status!=='paused' && !(info.gate==='Reassessment' && (result?.status==='error' || result?.status==='halted')))){
      if(existsSync(file))unlinkSync(file);
      return;
    }
    const pass=info.pass?store.getReviewPass(info.pass):undefined;
    const taskId=info.task??pass?.source_task_id;
    const task=taskId?store.getTask(taskId,taskSet):undefined;
    const tree=info.tree??pass?.reviewed_tree_sha??task?.verified_tree_sha;
    const lines=[header+runId+' -->','# '+info.gate+(taskId?' · '+taskId:''),'',
      'Task set '+taskSet+(tree?' · tree '+tree:''),'','## Decision needed','',result.reason??result.halt?.reason??''];
    if(info.detail)lines.push('',squash(info.detail,1800));
    if(info.pass || info.gate==='Review repairs' || info.gate==='Milestone progress'){
      const open=store.listReviewFindings({taskSet,status:'open',excludePreferences:true});
      for(const f of open.filter(f=>!info.pass || f.review_pass_id===info.pass).slice(0,10))
        lines.push('- '+f.finding_key+' — '+squash(f.detail,350));
    }
    lines.push('','## Evidence','');
    for(const peer of info.peers??[])lines.push('- '+peer);
    if(info.checks)lines.push(squash(info.checks,1000));
    if(task)lines.push('Task verification '+task.verification_state+(task.verified_tree_sha?' on '+task.verified_tree_sha:''));
    if(taskId && tree){
      const gates=new Map<string,string>();
      for(const g of store.listGateResults(taskId,taskSet)){
        if(g.revision_tree===tree)gates.set(g.criterion_id+' · '+g.gate_kind,g.status);
      }
      for(const [gate,status] of gates)lines.push('- '+gate+' · '+status);
    }
    if(tree){
      const reviews=store.listReviewPasses({taskSet,reviewedTreeSha:tree}).filter(p=>p.status==='completed');
      for(const p of reviews.slice(-5))lines.push('- '+p.pass_kind+' #'+p.id+' · '+p.verdict+' · '+p.blocking_open_count+' open blockers');
    }
    const calibration=info.gate==='Calibration';
    const art=config.goals.artPass;
    const manifest=calibration?(info.manifest ?? (config.goals.calibration?.following ? undefined : config.goals.calibration?.manifest)):
      pass?.source_task_id?art.taskCaptureManifest?.replaceAll('{task}',pass.source_task_id):
      info.gate==='Final approval'||pass?art.captureManifest:undefined;
    if(manifest){
      lines.push('Manifest '+manifest);
      const checked=inspectCaptures(paths.root,{...config,goals:{...config.goals,
        artPass:{...art,captureManifest:manifest,requiredModalities:[]}}},tree??undefined);
      const receipt=info.hash??pass?.review_policy?.split(':').at(-1);
      if(checked.ok && checked.captures && receipt===checked.captures.captureHash){
        for(const name of checked.captures.artifacts)lines.push('- '+join(dirname(manifest),name));
        lines.push('Recorded measurements '+squash(JSON.stringify(checked.captures.measures[0].measurements),1200));
      }else lines.push('No matching receipt. Refresh the evidence before approval.');
    }
    const base=task?.base_sha??pass?.base_sha;
    if(base && tree && [base,tree].every(s=>/^[0-9a-f]{40,64}$/.test(s)))lines.push('Inspect changes with git diff '+base+' '+tree);
    if(calibration || info.gate==='Final approval')
      lines.push(...ownerChoices(opts,info.referenceTrees??(tree?[tree]:[])));
    const flags=formatGoalCliFlags(opts);
    lines.push('','## Next steps','');
    if(!info.replan && info.gate!=='Final approval')lines.push('Replace quoted placeholders with your own values.','');
    lines.push('```text');
    if(taskId)lines.push('symphony logs '+taskId+flags);
    lines.push('symphony goals'+flags);
    if(!info.replan && info.gate!=='Final approval')lines.push('symphony steer --global "YOUR DECISION AND RATIONALE" --by "YOUR NAME"'+flags);
    if(info.replan)lines.push('symphony run --mode goals'+flags+'   # resume with original inputs',
      'symphony run --mode goals'+flags+' --replan   # abandon this review after inspection');
    else if(info.gate==='Reassessment')lines.push('symphony run --mode goals'+flags+' --retry   # only after resolving the objection');
    else if(info.gate!=='Final approval')lines.push('symphony run --mode goals'+flags+(['Proposal','Post-review'].includes(info.gate)?' --retry':''));
    lines.push('```','','This snapshot never approves work. Verify current evidence before acting.');
    // Quote untrusted details so Markdown cannot embed external content.
    const safe=lines.map((s,i)=>i===0?s:s.replaceAll('<name>','YOUR NAME')
      .replace(/[<>]/g,c=>c==='<'?'&lt;':'&gt;').replace(/!\[/g,'!\\['));
    atomicWriteSync(file,redact(safe.join('\n')+'\n'));
    log.info('Pending owner review saved to '+file);
  }catch(error){
    log.warn('Could not refresh owner review file. The pause is preserved. '+redact(String(error)));
  }
}
