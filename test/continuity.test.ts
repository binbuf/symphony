import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openMemoryStore, type GoalRow } from '../src/store/index.js';
import { computeProgressVector,evaluateProgress } from '../src/goals/loop.js';
import { buildContextPack } from '../src/ralph/context.js';
import { parseAndValidateGapResponse } from '../src/goals/gap.js';
import { tempDir,writeRoadmapTask } from './helpers.js';
import { resolvePaths } from '../src/paths.js';
import { readFileSync,rmSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gateLedger } from '../src/goals/continuity.js';
import type { ParsedGoalsDoc } from '../src/goals/parser.js';
import { progressView,progressMarkdown } from '../src/progress.js';
import { redact,pruneSessionFiles } from '../src/retention.js';
import { DEFAULTS } from '../src/config.js';

test('historical assessment and human wait never claim acceptance, even after a zero exit',t=>{
  const store=openMemoryStore();t.after(()=>store.close());
  store.createRun({id:'a',pid:1,mode:'goals',status:'paused'});
  store.updateRun('a',{exit_code:0});
  store.recordGapAssessment({runId:'a',assessmentNum:1,tasksExecuted:0,goalsSha256:'g',designManifestSha256:'d',
    decision:'goals_met',rationale:'claimed',goalSnapshot:[],gaps:[],progressVector:{ledger:{pending:['G01/x'],verified:[]}}});
  store.createRun({id:'b',taskSet:'other',pid:1,mode:'goals',status:'done'});
  const view=progressView(store,'default','goals');
  assert.equal(view.accepted,null);
  assert.equal(view.termination,'paused');
  assert.match(progressMarkdown(view),/Inspect pending human criteria/);
});

test('redaction and opt-in prompt expiry preserve current transcripts and unrelated files',t=>{
  const root=tempDir('symphony-retention-'),store=openMemoryStore();
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  assert.equal(redact('Authorization: Bearer abcdefghij'),'Authorization: Bearer [redacted]');
  store.createRun({id:'r',pid:1});
  const promptPath=join(root,'id.prompt.md'),logPath=join(root,'id.log');
  for(const file of [promptPath,logPath,join(root,'foreign')])writeFileSync(file,'private');
  store.createSession({id:'id',runId:'r',kind:'execution',provider:'fake',promptPath,logPath});
  const limits={...DEFAULTS.limits,promptRetentionDays:1};
  const future=Date.now()+2*86400000;
  assert.equal(pruneSessionFiles(store,root,'default',limits,future),0);
  store.finishSession('id',{status:'ok'});
  assert.equal(pruneSessionFiles(store,root,'default',limits,future),1);
  assert.equal(readFileSync(logPath,'utf8'),'private');
  assert.equal(readFileSync(join(root,'foreign'),'utf8'),'private');
});

test('criterion ledger replaces failed, stale and missing evidence independently and requires every gate',t=>{
  const store=openMemoryStore();t.after(()=>store.close());
  const doc={sha256:'g',goals:[{id:'G01',acceptance:{criteria:[{id:'x',gates:[{kind:'verify'},{kind:'metric'}]}]}}]} as ParsedGoalsDoc;
  const read=(tree:string)=>gateLedger(store,'default',doc,'d',tree,['G01/x']);
  assert.deepEqual(read('t').unknown,['G01/x']);
  const record=(gateKind:string,status='pass')=>store.recordGateResult({taskId:'G01',criterionId:'x',gateKind,status,
    revisionTree:'t',goalsSha256:'g',designManifestSha256:'d'});
  record('verify');
  assert.deepEqual(read('t').unknown,['G01/x']);
  record('metric');
  assert.deepEqual(read('t').verified,['G01/x']);
  assert.deepEqual(read('next').stale,['G01/x']);
  assert.deepEqual(read('next').lost,[]);
  assert.deepEqual(read('next').baseline,['G01/x']);
  assert.deepEqual(read('next').verified,[]);
  record('metric','fail');
  assert.deepEqual(read('t').failed,['G01/x']);
  assert.deepEqual(read('t').lost,['G01/x']);
});

test('roadmap edits reopen completed work and dependants, reconcile markers and reject competing pivots',async t=>{
  const {loadAndSyncTasks}=await import('../src/ralph/index.js');
  const root=tempDir('symphony-roadmap-history-');
  const paths=resolvePaths(root),store=openMemoryStore(),taskSet='default';
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  writeRoadmapTask(root);
  const spec=join(paths.tasksDir,'02-task.md');
  writeFileSync(spec,'---\ndependsOn: T01\n---\n## Goal\nSecond');
  writeFileSync(paths.roadmap,readFileSync(paths.roadmap,'utf8')+'- [ ] T02 — Second → [tasks/02-task.md](tasks/02-task.md)\n');
  const sync=()=>loadAndSyncTasks({paths,store,taskSet});
  sync();
  assert.deepEqual(store.getTaskDependencies(taskSet,'T02'),['T01']);
  for(const id of ['T01','T02'])store.updateTask(id,taskSet,{status:'accepted',summary:'preserve',verified_tree_sha:'proof'});
  sync();
  assert.match(readFileSync(paths.roadmap,'utf8'),/\[x\] T02/);
  const before=readFileSync(paths.roadmap,'utf8');
  writeFileSync(join(paths.tasksDir,'03-task.md'),'## Goal\nNew');
  writeFileSync(paths.roadmap,before.replace(/^- .*T01/m,m=>'- [ ] T03 — New → [tasks/03-task.md](tasks/03-task.md)\n'+m));
  loadAndSyncTasks({paths,store,taskSet},true);
  assert.equal(store.getTask('T03'),undefined);
  sync();
  assert.equal(store.getTask('T01')?.verified_tree_sha,'proof');
  assert.equal(store.getTask('T02')?.status,'accepted');
  store.upsertTask({id:'T01.1',parentId:'T01',title:'pivot',status:'done'});
  store.setTaskDependencies(taskSet,'T02',['T01.1']);
  sync();
  assert.deepEqual(store.getTaskDependencies(taskSet,'T02'),['T01.1']);
  store.setTaskDependencies(taskSet,'T02',['T01']);
  writeFileSync(join(paths.tasksDir,'01-task.md'),'## Goal\nNow require retention');
  const preview=loadAndSyncTasks({paths,store,taskSet},true);
  assert.deepEqual([...preview.reopened].sort(),['T01','T02']);
  assert.equal(store.getTask('T02')?.status,'accepted');
  assert.match(readFileSync(paths.roadmap,'utf8'),/\[x\] T02/);
  sync();
  assert.match(readFileSync(paths.roadmap,'utf8'),/\[ \] T02/);
  for(const id of ['T01','T02']){
    const row=store.getTask(id,taskSet)!;
    assert.equal(row.status,'pending');assert.equal(row.verified_tree_sha,null);
    assert.ok(store.listDecisions({taskSet}).some(d=>d.task_id===id && d.rationale.includes('preserve')));
  }
  writeFileSync(spec,'## Goal\nIndependent');
  sync();
  assert.deepEqual(store.getTaskDependencies(taskSet,'T02'),[]);
  store.setTaskDependencies(taskSet,'T02',['T01']);
  sync();
  assert.deepEqual(store.getTaskDependencies(taskSet,'T02'),['T01']);
  writeFileSync(spec,'## Goal\nConflicting edit');
  assert.throws(sync,/conflict/i);
  assert.deepEqual(store.getTaskDependencies(taskSet,'T02'),['T01']);
});

test('run controls preserve planning policy, and separate gaps in a single goal have independent limits',async t=>{
  const {planningPolicy}=await import('../src/goals/continuity.js');
  const {actionKeys}=await import('../src/goals/gap.js');
  const root=tempDir('symphony-policy-');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const policy=(cli:object)=>planningPolicy({paths:resolvePaths(root),config:DEFAULTS,cli} as Parameters<typeof planningPolicy>[0]);
  assert.equal(policy({}),policy({retry:true,maxTasks:3,maxCostUsd:1,mode:'goals',timeoutMin:1,maxIterations:2,budgetUsd:2}));
  assert.notEqual(policy({}),policy({model:'different'}));
  const keys=(gapKey:string)=>actionKeys({gapKey,addressesFindings:[],goalIds:['G01']} as Parameters<typeof actionKeys>[0]);
  assert.notDeepEqual(keys('first'),keys('second'));
});

test('mandatory regressions dominate simultaneous gains in other must goals and passing gates',()=>{
  const vector=(a:string,b:string,n:number)=>computeProgressVector([a,b,b].map((status,i)=>({
    id:'G0'+(i+1),priority:'must',status
  } as GoalRow)),[],n);
  const r=evaluateProgress(vector('met','partial',0),vector('partial','met',3));
  assert.equal(r.improved,false);
  assert.deepEqual(r.regressedGoals.map(x=>x.id),['G01']);
});

test('reserved memory survives 201 older high priority notes, excludes resolved and wrong mode and honors steering duration',t=>{
  const store=openMemoryStore();
  t.after(()=>store.close());
  for(let i=0;i<201;i++)store.addNote({category:'learning',modeScope:'goals',title:'old',content:'x'.repeat(520),importance:3});
  for(const category of ['stop_rejection','blocker','verify_tip']){
    store.addNote({category,modeScope:'goals',title:'proof',content:'urgent-'+category,importance:1});
  }
  store.addNote({category:'blocker',modeScope:'roadmap',title:'other',content:'wrong-mode',importance:3});
  store.addNote({category:'blocker',modeScope:'goals',title:'old',content:'retired',state:'resolved',importance:3});
  const first=store.addSteering({taskId:'D01',note:'important-one',duration:'once'});
  const always=store.addSteering({taskId:'D01',note:'important-two',duration:'project'});
  const pack=()=>buildContextPack({store,modeScope:'goals',taskId:'D01',budgetChars:10000,maxNotes:100,goal:'Test'});
  const text=pack();
  assert.ok(text.length<=10000);
  for(const x of ['urgent-stop_rejection','urgent-blocker','urgent-verify_tip','important-one','important-two'])assert.ok(text.includes(x),x);
  assert.doesNotMatch(text,/wrong-mode|retired/);
  const late=store.addSteering({taskId:'D01',note:'later'});
  store.consumeSteering([first.id,always.id]);
  assert.deepEqual(store.pendingSteering('default','D01').map(x=>x.id),[always.id,late.id]);
  store.resolveSteering('default',always.id);
  assert.doesNotMatch(pack(),/important-two/);
});

test('global blocks require reasons for every waiting must and lookahead is bounded to valid options',()=>{
  const ctx={activeGoals:[{id:'G01',priority:'must'} as GoalRow],allowedVerifyProfiles:[]};
  const response={decision:'blocked',rationale:'waiting',blockScope:'global',blockReason:'dependency',resumeInstructions:'restore it',gaps:[],
    goalStatuses:[{id:'G01',status:'unmet',evidence:'',remaining:''}]};
  const valid=(extra:object)=>parseAndValidateGapResponse(JSON.stringify({...response,...extra}),ctx).ok;
  assert.equal(valid({}),false);
  response.goalStatuses[0].remaining='restore SDK';
  response.goalStatuses[0].evidence='missing build dependency';
  assert.equal(valid({}),true);
  assert.equal(valid({lookahead:Array(4).fill({title:'try',goalIds:['G01']})}),false);
  assert.equal(valid({lookahead:[{title:'try',goalIds:['missing']}]}),false);
});

test('pending calibration routes delivery, prerequisites, independent work and bounded repairs',()=>{
  const focus={item:'example',goalIds:['G01'],verified:false,blockers:['wrong-format']};
  const ctx={activeGoals:['G01','G02'].map(id=>({id,priority:'must'} as GoalRow)),allowedVerifyProfiles:[],focus,
    openFindingKeys:new Set(['wrong-format'])};
  const check=(route?:string,id='G01',blocked=false,addressesFindings:string[]=[])=>parseAndValidateGapResponse(JSON.stringify({
    decision:'next_task',rationale:'establish a reference',
    goalStatuses:ctx.activeGoals.map(g=>({id:g.id,status:blocked && g.id==='G01'?'blocked':'partial',remaining:'needs import',evidence:'missing import'})),
    gaps:[{key:'import',goalIds:[id],summary:'missing import'}],
    nextTask:{title:'Import',goalIds:[id],gapKey:'import',addressesFindings,
      milestone:route?{route,impact:'Restore saved work after restart',observable:'Reload and compare saved rows'}:undefined,
      selectionRationale:'Needed by owner',alternativesDeferred:'After the import',
      specMarkdown:'## Goal\nImport\n## Scope\nParser\n## Done when\nReload restores the table'}
  }),ctx);
  assert.equal(check().ok,false);
  assert.equal(check('deliver').ok,true);
  assert.equal(check('deliver','G02').ok,false);
  assert.equal(check('prerequisite','G02').ok,true);
  assert.equal(check('independent','G02').ok,false);
  assert.equal(check('independent','G02',true).ok,true);
  assert.equal(check('repair','G02').ok,false);
  focus.verified=true;
  assert.equal(check('deliver').ok,false);
  assert.equal(check('repair','G02',false,['wrong-format']).ok,true);
});
