import type {CalibrationRule} from '../config.js';
import type {SymphonyStore} from '../store/index.js';

export interface CheckpointState {
  item:string;
  credited:string[];
  attempts:number;
  setupUsed?:number;
  sessionSeconds:number;
  stalled:number;
  lastTask?:string;
}

// The trusted probe supplies the evidence. A submission without its required
// outcomes is never visible to calibration or the global progress counter.
export function eligibleItems(rules:CalibrationRule[], reported:string[]){
  const present=new Set(reported);
  for(const rule of rules){
    if(rule.checkpoint?.required.some(id=>!present.has(id)))present.delete(rule.item);
  }
  return [...present];
}

// Charge the preceding selection only while it is still linked to an assessment.
// Discarding an undispatched proposal clears that link. Pivots keep it.
// Replaying the same assessment starts from the same saved state.
export function checkpointStates(rules:CalibrationRule[], verified:string[], previous:CheckpointState[]=[],
  attempt?:{item:string;task:string;seconds?:number;completedPrerequisite?:boolean}):CheckpointState[]{
  const present=new Set(verified);
  return rules.flatMap(({item,checkpoint})=>{
    if(!checkpoint)return [];
    const old=previous.find(s=>s.item===item);
    const charged=attempt?.item===item;
    const credited=new Set(old?.credited);
    const prior=credited.size;
    for(const id of [...checkpoint.required,item])if(present.has(id))credited.add(id);
    const advanced=credited.size>prior;
    const used=old?.setupUsed??0;
    const setup=charged && !advanced && attempt.completedPrerequisite===true && used<(checkpoint.setupBudget??0);
    return [{item,credited:[...credited],attempts:(old?.attempts??0)+Number(charged),
      sessionSeconds:(old?.sessionSeconds??0)+(charged?attempt.seconds??0:0),
      ...(used || setup ? {setupUsed:used+Number(setup)} : {}),
      stalled:advanced?0:(old?.stalled??0)+Number(charged && !setup),
      lastTask:charged?attempt.task:old?.lastTask}];
  });
}

// A model switch or logging change may invalidate the planner context. It
// cannot refund work under the same goals, design and stable checkpoint ID.
export function restoreCheckpoints(store:SymphonyStore,taskSet:string,rules:CalibrationRule[],
  verified:string[],goals:string,design:string){
  if(!rules.some(r=>r.checkpoint))return [];
  const row=store.latestGapAssessment(taskSet);
  if(!row || row.goals_sha256!==goals || row.design_manifest_sha256!==design)
    return checkpointStates(rules,verified);
  const prior=JSON.parse(row.progress_vector_json??'null');
  const item=prior?.checkpointAttempt, task=row.selected_task_id;
  if(!task || !item)return checkpointStates(rules,verified,prior?.checkpoints);
  const cost=store.db.prepare(`SELECT SUM(s.duration_s) seconds FROM sessions s JOIN tasks t
    ON t.task_set=s.task_set AND t.id=s.task_id
    WHERE t.task_set=? AND (t.id=? OR t.parent_id=?)`).get(taskSet,task,task);
  // Only the controller's selected route and a finished parent qualify. Older
  // assessments, abandoned plans and parked tasks receive no retroactive credit.
  const completedPrerequisite=prior.checkpointPrerequisite===true && store.getTask(task,taskSet)?.status==='done';
  return checkpointStates(rules,verified,prior.checkpoints,{item,task,seconds:Number(cost?.seconds??0),completedPrerequisite});
}

export function checkpointFocus(rule:CalibrationRule, verified:string[], state:CheckpointState){
  const {required,maxStalledTasks}=rule.checkpoint!;
  const missing=required.filter(id=>!verified.includes(id));
  const satisfied=required.filter(id=>verified.includes(id));
  const budget=rule.checkpoint!.setupBudget??0;
  return {missing,satisfied,stalled:state.stalled,maxStalledTasks,attempts:state.attempts,
    ...(budget ? {setupRemaining:Math.max(0,budget-(state.setupUsed??0))} : {})};
}
