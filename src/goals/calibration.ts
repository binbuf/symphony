import {appendApproval,readApprovals} from '../acceptance.js';
import {inspectCaptures} from '../captures.js';
import type {Config,CalibrationRule} from '../config.js';
import type {Paths} from '../paths.js';
import {digest} from '../pilot/evidence.js';
import type {SymphonyStore} from '../store/index.js';
import {nowIso,UsageError} from '../util.js';

export interface CalibrationContext{
  store:SymphonyStore;taskSet:string;paths:Paths;config:Config;tree:string;goals:string;design:string;
}
const scope='__calibration__';

export function calibrationRules(config:Config): CalibrationRule[] {
  const first=config.goals.calibration;
  return first ? [first,...(first.following ?? [])] : [];
}

export function calibrationKey(config:Config, rule:CalibrationRule){
  return config.goals.calibration?.following ? 'calibration/'+rule.item : 'calibration';
}

export function forCalibration(config:Config,rule:CalibrationRule):Config{
  return {...config,goals:{...config.goals,calibration:rule}};
}
export function calibrationGroups(config:Config){
  const rules=calibrationRules(config), groups:CalibrationRule[][]=[];
  for(let i=0;i<rules.length;){
    const count=1+(rules[i].waitFor?.length??0);
    groups.push(rules.slice(i,i+count));
    i+=count;
  }
  return groups;
}

// One pending request binds the whole group, while approvals remain per reference.
export function groupProof(c:CalibrationContext,group:CalibrationRule[]){
  const entries=group.map(rule=>{
    const item={...c,config:forCalibration(c.config,rule)};
    const proof=calibrationProof(item);
    return {rule,item,proof,approved:calibrated(item,proof)};
  });
  const hash=digest(JSON.stringify(entries.map(e=>[e.rule.item,e.proof.hash,e.rule.approver])));
  return {entries,hash};
}

// Retire a pending guarded decision before the next probe, including probes
// that fail. Approved references remain independently recorded.
export function invalidateCheckpointRequest(store:SymphonyStore,taskSet:string){
  const latest=store.listDecisions({taskSet,kind:scope,limit:1})[0];
  if(latest?.summary.startsWith('Checkpoint pending for '))
    store.addDecision({taskSet,kind:scope,summary:'Checkpoint awaiting fresh checks',rationale:'ineligible'});
}

export function invalidateGroupRequest(store:SymphonyStore,taskSet:string){
  const latest=store.listDecisions({taskSet,kind:scope,limit:1})[0];
  if(latest?.summary.startsWith('Group pending for '))
    store.addDecision({taskSet,kind:scope,summary:'Group awaiting fresh checks',rationale:'ineligible'});
}

export function requestGroup(c:CalibrationContext,group:CalibrationRule[],{entries,hash}:ReturnType<typeof groupProof>){
  const waiting=entries.filter(e=>!e.approved);
  if(waiting.length && c.store.listDecisions({taskSet:c.taskSet,kind:scope,limit:1})[0]?.rationale!==hash)
    c.store.addDecision({taskSet:c.taskSet,kind:scope,summary:(group.some(r=>r.checkpoint)?'Checkpoint':'Group')+' pending for '+group.map(r=>r.item).join(', '),rationale:hash});
  return waiting;
}

export function approveItem(c:CalibrationContext,rule:CalibrationRule,approver:string,note?:string){
  const group=calibrationGroups(c.config).find(g=>g.some(r=>r.item===rule.item));
  if(!group)throw new UsageError('Unknown calibration item',4);
  const proof=group.length>1?groupProof(c,group):undefined;
  if(proof?.entries.find(e=>e.rule.item===rule.item)?.approved)
    throw new UsageError('This reference is already approved',4);
  const batch=proof?.hash;
  approveCalibration({...c,config:forCalibration(c.config,rule)},approver,note,batch);
}
// A trusted progress probe verifies the item. The reference can predate a
// later repair. Hash its own revision and files, never unrelated runtime knobs.
export function calibrationProof(c:CalibrationContext){
  const {config,goals,design}=c;
  const {item,manifest,checkpoint}=config.goals.calibration!;
  let revision=c.tree, captureHash:string|undefined;
  if(manifest){
    const result=inspectCaptures(c.paths.root,{...config,goals:{...config.goals,
      artPass:{...config.goals.artPass,captureManifest:manifest,requiredModalities:[]}}},undefined);
    if(!result.ok)throw new UsageError('Restore calibration evidence at '+manifest+'. '+result.detail,4);
    revision=result.captures!.revision;
    captureHash=result.captures!.captureHash;
  }
  return {revision,captureHash,hash:digest(JSON.stringify({item,revision,captureHash,goals,design,required:checkpoint?.required}))};
}

// Approval sets a reference for later tasks. It never authorizes final acceptance.
export function calibrated(c:CalibrationContext,proof=calibrationProof(c)){
  const rule=c.config.goals.calibration!;
  return readApprovals(c.paths,scope,c).some(a=>a.criterionId===rule.item &&
    a.goalsSha256===c.goals && a.designManifestSha256===c.design &&
    (!rule.approver||a.approver===rule.approver) && a.evidenceHash===(rule.manifest?proof:calibrationProof({...c,tree:a.revision})).hash);
}
export function requestCalibration(c:CalibrationContext,proof=calibrationProof(c)){
  const {hash}=proof;
  if(c.store.listDecisions({taskSet:c.taskSet,kind:scope,limit:1})[0]?.rationale!==hash)
    c.store.addDecision({taskSet:c.taskSet,kind:scope,summary:(c.config.goals.calibration!.checkpoint?'Checkpoint':'Calibration')+' pending for '+c.config.goals.calibration!.item,
      rationale:hash});
  return hash;
}
export function approveCalibration(c:CalibrationContext,approver:string,note?:string,batch?:string){
  const rule=c.config.goals.calibration!;
  if(!approver.trim()||rule.approver && rule.approver!==approver)throw new UsageError('Expected calibration approver '+(rule.approver??'name'),4);
  const {hash,revision}=calibrationProof(c);
  if(c.store.listDecisions({taskSet:c.taskSet,kind:scope,limit:1})[0]?.rationale!==(batch??hash))
    throw new UsageError('No pending calibration on these inputs. Run the probe first.',4);
  appendApproval(c.paths,{taskId:scope,criterionId:rule.item,approver,revision,
    goalsSha256:c.goals,designManifestSha256:c.design,evidenceHash:hash,at:nowIso(),note},c);
}
