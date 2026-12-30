import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {gitRepo,tempDir} from './helpers.js';
import {DEFAULTS,loadConfig} from '../src/config.js';
import {openMemoryStore} from '../src/store/index.js';
import {resolvePaths} from '../src/paths.js';
import {createLogger} from '../src/logger.js';
import {newRunControl,type SharedRunCtx} from '../src/ralph/executor.js';
import {createCheckpoint,currentBranch,git,worktreeRevision,headSha} from '../src/git.js';
import {saveHandoff,planningPolicy,type TaskHandoff} from '../src/goals/continuity.js';
import {hashes,enabled,prepareAttempt,resumeAttempt,parkedAttempts,supersedeTree} from '../src/goals/reassessment.js';
import {parseBoundaryResponse} from '../src/ralph/boundary.js';
import {parseAndValidateGapResponse} from '../src/goals/gap.js';
import type {GoalRow} from '../src/store/index.js';
import {document} from '../src/advisor/evidence.js';

const proposal={scope:'approach' as const,method:'Read legacy format',reason:'Missing field',
  inputPaths:['input.txt'],evidencePaths:['report.txt'],resumeCondition:'Producer exports the missing field'};
function fixture(){
  const root=tempDir();
  writeFileSync(join(root,'input.txt'),'original');
  writeFileSync(join(root,'.gitignore'),'report.txt\n');
  gitRepo(root);
  const store=openMemoryStore(), config=structuredClone(DEFAULTS), paths=resolvePaths(root);
  config.goals.onApproachBlocked='reassess';
  config.advisor.enabled=true;
  const ctx:SharedRunCtx={store,config,paths,taskSet:'default',modeScope:'goals',runId:'r',flags:{},
    log:createLogger(),control:newRunControl(),goal:'Read source',taskBodies:new Map(),exclude:[],protectedPaths:[]};
  store.createRun({id:'r',pid:1,mode:'goals'});
  const before=createCheckpoint(root,'D01','pre',{captureIndex:true})!;
  store.upsertTask({id:'D01',title:'Import',modeScope:'goals',goalIds:['G01'],specMarkdown:'spec',
    planningGoalsSha256:'g',planningDesignSha256:'d',status:'running',branch:currentBranch(root),preTaskRef:before.ref});
  for(const [id,status] of [['D01.1','done'],['D01.2','verifying'],['D01.3','pending']] as const)
    store.upsertTask({id,title:id,parentId:'D01',modeScope:'goals',status});
  const a=store.recordGapAssessment({runId:'r',assessmentNum:1,tasksExecuted:0,goalsSha256:'g',
    designManifestSha256:'d',decision:'next_task',rationale:'test',goalSnapshot:[],gaps:[],selectedTaskId:'D01'});
  saveHandoff(store,{version:1,scope:{task:'D01',set:'default',assessment:a.id},
    basis:{goals:'g',design:'d',policy:planningPolicy(ctx)},selected:{specMarkdown:'spec',goalIds:['G01'],verifyProfiles:[],
    addressesFindings:[],gapKey:'reader',approach:proposal.method}} as unknown as TaskHandoff);
  writeFileSync(join(root,'report.txt'),'result');
  writeFileSync(join(root,'partial.txt'),'partial');
  const tree=worktreeRevision(root)!.tree;
  store.updateTask('D01.2','default',{verification_state:'passed',verified_tree_sha:tree});
  const start=()=>prepareAttempt(ctx,'D01','D01.2',proposal,tree,'disproved','spec');
  return {ctx,store,root,start};
}

test('reassessment is opt-in and requires an explicit incomplete finish and safe inputs',t=>{
  const {ctx,store,root,start}=fixture(); t.after(()=>store.close());
  const result=JSON.stringify({version:1,sliceComplete:false,reassessment:proposal});
  assert.deepEqual(parseBoundaryResponse(result,{phase:'end'}).reassessment,proposal);
  assert.throws(()=>parseBoundaryResponse(result,{phase:'start'}));
  assert.throws(()=>hashes(root,['../outside']));
  assert.throws(()=>hashes(root,['report.txt'],true));
  assert.ok(enabled(ctx));
  assert.ok(!enabled({...ctx,modeScope:'roadmap'}));
  assert.ok(!enabled({...ctx,config:DEFAULTS}));
  ctx.config.execution.onBlocked='continue';
  assert.ok(!enabled(ctx));
  ctx.config.execution.onBlocked='stop';
  store.updateTask('D01.2','default',{verification_state:'failed'});
  assert.throws(start,/verified slice/);
  assert.equal(store.getTask('D01')?.status,'running');
});

test('isolation survives interruption on both sides of restore and remembers the method across unrelated commits',async t=>{
  const {ctx,store,root,start}=fixture();t.after(()=>store.close());
  start();
  const head=headSha(root);
  store.db.exec("CREATE TRIGGER fault BEFORE UPDATE OF phase ON goal_reassessments WHEN NEW.phase='parked' BEGIN SELECT RAISE(ABORT,'simulated crash'); END");
  const approved=async()=>({ok:true,text:JSON.stringify({verdict:'APPROVED',feedback:'verified'})});
  await assert.rejects(resumeAttempt(ctx,'D01',approved),/simulated crash/);
  assert.equal(store.db.prepare('SELECT phase FROM goal_reassessments').get()?.phase,'isolating');
  assert.equal(existsSync(join(root,'partial.txt')),false);
  assert.equal(store.getTask('D01.3')?.status,'pending');
  store.db.exec('DROP TRIGGER fault');
  const outcome=await resumeAttempt(ctx,'D01',async()=>{throw Error('duplicate review');});
  assert.equal(outcome.kind,'pivot');
  assert.equal(headSha(root),head);
  assert.equal(store.getTask('D01.1')?.status,'done');
  for(const id of ['D01','D01.2','D01.3'])assert.equal(store.getTask(id)?.status,'superseded');
  const rejected=()=>parkedAttempts(ctx,'g','d');
  assert.equal(git(root,['show',rejected()[0].checkpoint+':partial.txt']).stdout,'partial');
  writeFileSync(join(root,'report.txt'),'new timestamp');
  writeFileSync(join(root,'other'),'unrelated');
  assert.equal(git(root,['add','other']).code,0);
  assert.equal(git(root,['commit','-qm','independent']).code,0);
  assert.equal(rejected().length,1);
  const plan=(approach:string)=>parseAndValidateGapResponse(JSON.stringify({
    decision:'next_task',rationale:'Need data',goalStatuses:[{id:'G01',status:'partial',remaining:'complete'}],
    gaps:[{key:'renamed',goalIds:['G01'],summary:'input'}],
    nextTask:{title:'Read',gapKey:'renamed',goalIds:['G01'],selectionRationale:'Only input',approach,
      alternativesDeferred:'No other eligible task',specMarkdown:'## Goal\nLoad the source rows\n## Scope\nUse the file reader\n## Done when\nAll rows load and validate'}
  }),{rejections:rejected(),activeGoals:[{id:'G01',priority:'must'} as GoalRow],allowedVerifyProfiles:[]});
  const retried=plan('Read LEGACY format!');
  assert.ok(!retried.ok && retried.errors.join().includes('materially different'),JSON.stringify(retried));
  const alternative=plan('Compare schema through alternate import');
  assert.ok(alternative.ok,JSON.stringify(alternative));
  assert.deepEqual(parkedAttempts(ctx,'g2','d'),[]);
  store.addSteering({taskId:'G01',duration:'once',note:'retry'});
  assert.deepEqual(rejected(),[]);
  store.consumeSteering(store.pendingSteering('default').map(s=>s.id));
  assert.equal(rejected().length,1);
  writeFileSync(join(root,'input.txt'),'new data');
  assert.equal(git(root,['commit','-qam','change source']).code,0);
  assert.equal(rejected().length,0);
});

test('changed checkout after review cannot be restored over operator work',async t=>{
  const {ctx,store,root,start}=fixture();t.after(()=>store.close());start();
  const outcome=await resumeAttempt(ctx,'D01',async()=>{
    writeFileSync(join(root,'partial.txt'),'operator change');
    return {ok:true,text:JSON.stringify({verdict:'APPROVED',feedback:'fine'})};
  });
  assert.equal(outcome.kind,'blocked');
  assert.match(outcome.summary!,/changed/i);
  assert.ok(outcome.review?.replan);
  assert.equal(store.db.prepare('SELECT phase FROM goal_reassessments').get()?.phase,'review');
  assert.equal(readFileSync(join(root,'partial.txt'),'utf8'),'operator change');
  assert.equal(parkedAttempts(ctx,'g','d').length,0);
});

test('policy and missing evidence guards preserve pending review for explicit recovery',async t=>{
  const {ctx,store,root,start}=fixture();t.after(()=>store.close());start();
  const resume=()=>resumeAttempt(ctx,'D01',async()=>{throw Error('should not dispatch');});
  ctx.config.execution.onBlocked='continue';
  assert.match((await resume()).summary!,/policy changed/);
  ctx.config.execution.onBlocked='stop';
  unlinkSync(join(root,'report.txt'));
  assert.equal((await resume()).review?.replan,true);
  assert.equal(store.db.prepare('SELECT phase FROM goal_reassessments').get()?.phase,'review');
});

test('advisor veto after a single disputed turn keeps all work in place',async t=>{
  const {ctx,store,root,start}=fixture();t.after(()=>store.close());start();
  const claim={findingId:'missing',blocking:true,reason:'Missing evidence'};
  const veto={version:1,verdict:'NEEDS_CHANGES',feedback:'fixable',findings:[claim]};
  const ref=document('task','spec').ref;
  const turns=[veto,{version:1,findingResponses:[{findingId:'missing',position:'DISPUTE',reason:'see spec',evidenceRefs:[ref]}]},
    {version:1,dispositions:[{findingId:'missing',action:'upheld',reason:'still missing',evidenceRefs:[ref]}],decision:veto}];
  let count=0;
  const outcome=await resumeAttempt(ctx,'D01',async()=>({ok:true,text:JSON.stringify(turns[count++])}));
  assert.equal(count,3);
  assert.equal(outcome.kind,'blocked');
  assert.equal(outcome.review?.gate,'Reassessment');
  assert.equal(store.getTask('D01.2')?.status,'blocked');
  assert.equal(readFileSync(join(root,'partial.txt'),'utf8'),'partial');
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM goal_reassessments').get()?.n,0);
});

test('parent replacement reconciles nested descendants atomically',t=>{
  const {store}=fixture();t.after(()=>store.close());
  store.upsertTask({id:'D01.3.1',title:'nested',parentId:'D01.3',modeScope:'goals',status:'running'});
  supersedeTree(store,'default','D01','new plan');
  assert.equal(store.getTask('D01.1')?.status,'done');
  assert.equal(store.getTask('D01.3.1')?.status,'superseded');
  assert.deepEqual(store.pendingSubtasks('D01'),[]);
});

test('grouped milestones reject missing or nested peers',()=>{
  const paths=resolvePaths(tempDir());
  for(const config of ['{item: a, waitFor: [b]}','{item: a, waitFor: [b], following: [{item: b, waitFor: [c]}, {item: c}]}']){
    writeFileSync(paths.rootConfig,'goals:\n  calibration: '+config);
    assert.throws(()=>loadConfig(paths),/waitFor/);
  }
});
