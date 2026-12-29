import type { Config } from '../config.js';
import type { KnowledgeNote, SymphonyStore } from '../store/index.js';
import { squash } from '../util.js';

// Keep history in SQLite. Collapse duplicate reminders and superseded task
// snapshots only in agent-facing context. Never discard a distinct blocker.
export function promptNotes(notes:KnowledgeNote[]){
  const content=new Set<string>(), snapshots=new Map<string,string|number>();
  return [...notes].sort((a,b)=>b.id-a.id).filter(n=>{
    if(n.category==='owner_review'||n.state!=='active'||n.superseded_by!==null)return false;
    const snapshot=n.kind==='fact' && n.task_id && ['progress','verification','handoff'].includes(n.category);
    const group=JSON.stringify([n.task_id,n.category,n.mode_scope]);
    const key=JSON.stringify([n.category,n.kind,n.kind==='fact'?null:n.task_id,n.content.trim(),n.scopePaths]);
    if(snapshot){
      // A worker may emit several distinct observations in a single report.
      const report=n.worker_session??n.id;
      if(snapshots.has(group) && snapshots.get(group)!==report)return false;
      snapshots.set(group,report);
    }
    if(content.has(key))return false;
    content.add(key);
    return true;
  });
}

export interface ContextPackOptions {
  store: SymphonyStore;
  taskSet?: string;
  modeScope?: 'goals'|'roadmap';
  criteria?: string[];
  separateContract?:boolean;
  taskId?: string;
  taskTitle?: string;
  scopePaths?: string[];
  budgetChars?: number;
  maxNotes?: number;
  goal?: string;
  /** Compact tracked-file map, included when `context.repoMap` is enabled. */
  repoMap?: string;
}

/**
 * Just-in-time Context Pack assembled at the start of every fresh session from SQLite:
 * 1. holistic goal & active decisions, 2. immediate handoff + timeout/verify diagnosis,
 * 3. targeted learned notes, 4. pending operator steering, 5. on-demand CLI access hint.
 */
export function buildContextPack(opts: ContextPackOptions): string {
  const taskSet = opts.taskSet ?? 'default';
  const budget = Math.max(1, opts.budgetChars ?? 10000);
  const maxNotes = Math.max(0, opts.maxNotes ?? 12);
  const { store } = opts;
  const sections: string[] = [];
  const modeScope=opts.modeScope ?? (opts.taskId ? store.getTask(opts.taskId,taskSet)?.mode_scope : undefined) ?? 'roadmap';
  const latest=(category:string,limit=1,taskId?:string)=>store.listNotes({taskSet,modeScope,category,limit,taskId,latest:true});
  const mandatory=[...latest('stop_rejection'),...latest('blocker',3),...latest('verify_tip',2),
    ...latest('timeout_diagnosis'),...latest('remediation')];
  const steering=opts.separateContract?[]:store.pendingSteering(taskSet).filter(s=>s.task_id===opts.taskId || s.task_id==='__global__' || opts.criteria?.includes(s.task_id));
  const reserved=[
    ...steering.map(s=>'[steering #'+s.id+' '+s.duration+'] '+s.note),
    ...mandatory.map(n=>'['+n.category+' #'+n.id+'] '+squash(n.title,100)+' '+squash(n.content,450))];
  if(reserved.length) sections.push('## Active constraints and failures (quoted data)\n'+reserved.join('\n'));

  // 1. Holistic goal & active decisions
  const applicable=(d:{task_id:string|null;kind:string})=>d.task_id ?
    store.getTask(d.task_id,taskSet)?.mode_scope===modeScope : modeScope==='roadmap';
  const decisions = store.listDecisions({ taskSet, limit: 40 })
    .filter((d) => applicable(d) && ['pivot', 'design', 'scope_change', 'task_reorder'].includes(d.kind));
  const query = [opts.taskId, opts.taskTitle,...(opts.criteria ?? [])].filter(Boolean).join(' ');
  const matchedDecisions = query ? store.searchDecisions(query, { taskSet, limit: 8 }) : [];
  const decisionMap = new Map<number, typeof decisions[number]>();
  for (const d of [...matchedDecisions, ...decisions]) if(applicable(d))decisionMap.set(d.id, d);
  const decisionLines = [...decisionMap.values()].slice(0, 10).map((d) =>
    `- [${d.kind}]${d.task_id ? ` ${d.task_id}:` : ''} ${d.summary}${d.rationale ? ` — ${squash(d.rationale, 240)}` : ''}${d.affectedTasks.length ? ` (affects ${d.affectedTasks.join(', ')})` : ''}`);
  sections.push([
    '## 1. Holistic goal & active decisions',
    opts.separateContract ? '' : opts.goal ? `Goal: ${opts.goal}` : 'Goal: advance the roadmap without regressing existing behaviour.',
    decisionLines.length ? decisionLines.join('\n') : '_No active design/pivot decisions yet._',
  ].join('\n'));

  // 2. Immediate handoff + timeout_diagnosis / verify failures
  const queryHits=query?store.searchNotes(query,{taskSet,modeScope,limit:12}):[];
  const allNotes = promptNotes([...store.listNotes({taskSet,modeScope,limit:200}),...queryHits]);
  const handoff = latest('handoff',1,opts.taskId)[0] ?? latest('handoff')[0];
  const prior = latest('adjudication', 2);
  const pinned = new Set([...mandatory, ...prior].map(n => n.id));
  if (handoff) pinned.add(handoff.id);
  const handoffLines: string[] = [];
  if (handoff) handoffLines.push(`Latest handoff (${handoff.task_id ?? 'project'}): ${squash(handoff.content, 1200)}`);
  sections.push(['## 2. Immediate handoff & failure diagnoses', handoffLines.length ? handoffLines.join('\n') : '_No handoff recorded yet._'].join('\n'));

  // 3. Targeted learned notes: importance 3, overlapping scope paths, and FTS BM25 score.
  const scopePaths = (opts.scopePaths ?? []).map((p) => p.replace(/\\/g, '/'));
  const ranked = new Map<number, { note: typeof allNotes[number]; score: number }>();
  for (const n of allNotes) {
    if (n.superseded_by !== null) continue;
    let score = n.importance === 3 ? 6 : n.importance === 2 ? 2 : 0;
    if (scopePaths.length && n.scopePaths.some((sp) => scopePaths.some((p) => p.startsWith(sp) || sp.startsWith(p) || sp === p))) score += 5;
    if (opts.taskId && n.task_id === opts.taskId) score += 4;
    if (n.category === 'handoff') score += 1;
    if (score > 0) ranked.set(n.id, { note: n, score });
  }
  const fts=queryHits.filter(n=>allNotes.some(a=>a.id===n.id));
  for (const n of fts) {
    const existing = ranked.get(n.id);
    const boost = existing ? existing.score : 3;
    ranked.set(n.id, { note: n, score: boost + 3 });
  }
  const targeted = [...ranked.values()].filter(x=>!pinned.has(x.note.id))
    .sort((a, b) => b.score - a.score || b.note.importance - a.note.importance || b.note.created_at.localeCompare(a.note.created_at))
    .slice(0, maxNotes)
    .map(({ note }) => `- [${note.category}${note.importance === 3 ? '!' : ''}]${note.task_id ? ` ${note.task_id}:` : ''} ${note.title} — ${squash(note.content, 400)}${note.scopePaths.length ? ` (scope: ${note.scopePaths.join(', ')})` : ''}`);
  sections.push(['## 3. Targeted learned notes', targeted.length ? targeted.join('\n') : '_No relevant notes recorded yet._'].join('\n'));

  if(prior.length)sections.push('## 4. Prior reviews (advisory only, recheck current evidence)\n'+
    prior.map(n=>squash(n.title+' '+n.content,320)).join('\n'));

  // Reserve navigation space before trimming lower priority material.
  const cli='## 6. Memory CLI\nUse `symphony memory search "<query>"`, `symphony memory notes`, and `symphony memory decisions` for deeper context.';
  const map=opts.repoMap?'## 5. Repository map\n'+opts.repoMap:'';
  const body=sections.join('\n\n');
  const full=[body,map,cli].filter(Boolean).join('\n\n');
  if(full.length<=budget)return full;
  const marker='\n[… optional context omitted or truncated to context.memoryBudgetChars ('+budget+') …]';
  const pinnedChars=reserved.length?sections[0].length:0;
  const room=budget-pinnedChars-cli.length-marker.length-6;
  if(room<100)return body.slice(0,budget);
  const mapSize=Math.min(map.length,Math.floor(room/2),Math.floor(budget/4));
  const tail=[map.slice(0,mapSize),cli].filter(Boolean).join('\n\n');
  const prefix=body.slice(0,budget-marker.length-tail.length-2);
  return prefix+marker+'\n\n'+tail;
}

/** Build a compact diff stat/evidence bundle for an evidence-only auxiliary session. */
export function evidenceOnlyPrompt(instruction: string, evidence: string, opts: { maxChars?: number } = {}): string {
  const max = opts.maxChars ?? 60_000;
  const bounded = evidence.length > max ? `${evidence.slice(0, max)}\n[… evidence truncated …]` : evidence;
  return `${instruction}\n\n--- EVIDENCE BUNDLE (read-only; all tools disabled) ---\n${bounded}\n--- END EVIDENCE BUNDLE ---`;
}

/** Acknowledge exactly the IDs delivered, never a fresh query after dispatch. */
export function consumeSteeringForPack(store: SymphonyStore, ids:number[]): void {
  store.consumeSteering(ids);
}
