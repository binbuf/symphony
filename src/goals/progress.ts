import {z} from 'zod';
import {UsageError} from '../util.js';
import type {SymphonyStore,TaskRow} from '../store/index.js';

const result=z.strictObject({verified:z.array(z.string().regex(/^[\w.:/-]{1,160}$/)).max(10000)});

export function readVerifiedItems(output:string){
  const parsed=result.parse(JSON.parse(output));
  const ids=new Set(parsed.verified);
  if(ids.size!==parsed.verified.length)throw new UsageError('Duplicate verified item in progress probe',4);
  return [...ids].sort();
}

export function itemDelta(highWater:string[],items:string[]){
  const old=new Set(highWater),current=new Set(items);
  return {added:items.filter(id=>!old.has(id)),lost:highWater.filter(id=>!current.has(id)),
    highWater:[...new Set([...highWater,...items])].sort()};
}

// Credit the candidate only once, after all due passes. A worker cannot
// self-certify, even through a different role mapped to the same route.
export function reviewedDelivery(store:SymphonyStore,task:TaskRow,tree:string,seen:Set<string>){
  if(seen.has(tree)||task.status!=='done'||task.verification_state!=='passed'||
     task.verified_tree_sha!==tree||task.final_non_protected_tree_sha!==tree)return false;
  const passes=store.listReviewPasses({taskSet:task.task_set,sourceTaskId:task.id,reviewedTreeSha:tree})
    .filter(p=>p.status!=='skipped'&&p.status!=='superseded');
  if(!passes.length||passes.some(p=>p.status!=='completed'||p.blocking_open_count||
    !['clean','minor_only'].includes(p.verdict??'')||p.goals_sha256!==task.planning_goals_sha256||
    p.design_manifest_sha256!==task.planning_design_sha256))return false;
  const writers=store.db.prepare(`SELECT DISTINCT s.provider,s.model FROM sessions s JOIN tasks t
    ON t.task_set=s.task_set AND t.id=s.task_id WHERE s.task_set=? AND (t.id=? OR t.parent_id=?) AND s.read_only=0`)
    .all(task.task_set,task.id,task.id);
  return writers.length>0 && passes.some(p=>{
    const session=p.session_id && store.getSession(p.session_id);
    return session && session.read_only && session.status==='ok' &&
      writers.every(w=>String(w.provider).trim().toLowerCase()!==session.provider.trim().toLowerCase() ||
        !!w.model && !!session.model && String(w.model).trim().toLowerCase()!==session.model.trim().toLowerCase());
  });
}
