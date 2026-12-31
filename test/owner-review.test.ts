import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {tempDir,gitRepo} from './helpers.js';
import {openStore,openMemoryStore} from '../src/store/index.js';
import {resolvePaths} from '../src/paths.js';
import {DEFAULTS,loadConfig,taskCapacity} from '../src/config.js';
import {createLogger} from '../src/logger.js';
import {approveCalibration,calibrated,requestCalibration} from '../src/goals/calibration.js';
import {buildContextPack} from '../src/ralph/context.js';
import {buildWatchContext,WatchMonitor} from '../src/monitors/watch.js';
import {inputRevision} from '../src/goals/continuity.js';
import {buildReviewPassPrompt,reviewConflict} from '../src/goals/review.js';
import {parseGoalsDoc} from '../src/goals/parser.js';
import {updateReviewCard,reviewFile,type OwnerReview} from '../src/goals/handoff.js';
import {acknowledgeFinding,captureTree} from '../src/commands.js';
import {runAdvisorPostReview,parseReviewVerdict} from '../src/advisor/index.js';
import {deliberate} from '../src/advisor/protocol.js';
import {document,hash} from '../src/advisor/evidence.js';
import {digest} from '../src/pilot/evidence.js';
import {standardCaptures} from '../src/captures.js';

test('default repair reserve aligns both limits and explicit ceilings take priority',()=>{
  const paths=resolvePaths(tempDir());
  const base=loadConfig(paths).config;
  for(let i=0;i<=5;i++)assert.deepEqual(taskCapacity(base,i),{sessions:8+i,subtasks:8+i,held:5-i});
  assert.deepEqual(taskCapacity(base,20),taskCapacity(base,5));
  writeFileSync(paths.rootConfig,'ralph: {maxSessionsPerTask: 2, maxSubtasksPerTask: 3}');
  const explicit=loadConfig(paths).config;
  assert.deepEqual(taskCapacity(explicit,5),{sessions:2,subtasks:3,held:0});
  writeFileSync(paths.rootConfig,'ralph: {maxSessionsPerTask: 2, postReviewReserve: 2}');
  assert.throws(()=>loadConfig(paths),/postReviewReserve/);
});

test('calibration follows fixed reference evidence while final captures still require the current tree',t=>{
  const paths=resolvePaths(tempDir()),store=openMemoryStore(),config=structuredClone(DEFAULTS);
  t.after(()=>store.close());
  const old='1'.repeat(40),tree='2'.repeat(40);
  config.goals.calibration={manifest:'ref.json',item:'example',approver:'owner'};
  config.goals.artPass.captureManifest='ref.json';
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  writeFileSync(join(paths.root,'before.png'),png);
  const write=(ms:number)=>writeFileSync(join(paths.root,'ref.json'),JSON.stringify({version:1,revision:old,
    settings:{scale:1},measurements:{ms},artifacts:[{artifactId:'before',file:'before.png',sha256:digest(png),mimeType:'image/png',modality:'image'}]}));
  write(12);
  const c={config,paths,store,taskSet:'default',tree,goals:'g',design:'d'};
  const pending=requestCalibration(c);
  assert.throws(()=>standardCaptures(paths.root,config,tree),/Stale/);
  approveCalibration({...c,tree:'3'.repeat(40)},'owner');
  assert.equal(store.listApprovals('__calibration__')[0].revision_tree,old);
  config.watch.enabled=!config.watch.enabled;
  config.goals.maxCycles++;
  config.goals.artPass.requiredModalities=['image'];
  assert.ok(calibrated(c));
  assert.equal(requestCalibration(c),pending);
  assert.equal(calibrated({...c,goals:'other'}),false);
  const args={paths,config,store,taskSet:'default',runId:'r',log:createLogger()};
  updateReviewCard(args,{exitCode:0,status:'paused',processed:1,reason:'Check reference',
    review:{gate:'Calibration',tree:old,hash:digest(readFileSync(join(paths.root,'ref.json')))}});
  const text=readFileSync(reviewFile(paths,'default'),'utf8');
  assert.match(text,/before.png/);
  assert.match(text,/"ms":12/);
  write(15);
  assert.equal(calibrated(c),false);
  assert.throws(()=>approveCalibration(c,'owner'),/No pending/);
});

test('preferences remain visible to the owner without affecting later verdicts or allowing defect acknowledgment',t=>{
  const paths=resolvePaths(tempDir()),store=openStore(paths);t.after(()=>store.close());
  store.createRun({id:'r',mode:'goals',pid:1});
  const pass=store.createReviewPass({runId:'r',cycleNum:1,passKind:'art_pass',triggerReason:'every_task',
    reviewedTreeSha:'a',goalsSha256:'g',designManifestSha256:'d'});
  const item={runId:'r',cycleNum:1,reviewPassId:pass.id,passKind:'art_pass' as const,reviewedTreeSha:'a',
    severity:'medium' as const,category:'style',title:'tone',detail:'warm or cool',recommendation:'inspect'};
  store.upsertReviewFinding({...item,classification:'subjective_judgment',findingKey:'tone'});
  assert.equal(reviewConflict({verdict:'clean',newFindings:[],resolvedFindingKeys:[],summary:'ok'},store.listReviewFindings(),'medium'),undefined);
  assert.equal(store.listReviewFindings({excludePreferences:true}).length,0);
  store.upsertReviewFinding({...item,classification:'mandatory_defect',findingKey:'missing'});
  assert.throws(()=>acknowledgeFinding(paths,'missing','lead'));
  assert.throws(()=>acknowledgeFinding(paths,'tone','lead','other'));
  const before=inputRevision(store,'default');
  assert.equal(acknowledgeFinding(paths,'art_pass:tone','lead'),0);
  assert.equal(inputRevision(store,'default'),before,'owner acknowledgment must not invalidate planning');
  assert.throws(()=>acknowledgeFinding(paths,'tone','lead'));
  const note=store.addNote({modeScope:'goals',category:'owner_review',title:'post',content:'not for repair',importance:3});
  assert.doesNotMatch(buildContextPack({store,modeScope:'goals'}),/not for repair/);
  assert.equal(acknowledgeFinding(paths,'post:'+note.id,'lead'),0);
  assert.equal(store.getNote(note.id)?.state,'resolved');
  assert.deepEqual(store.listReviewFindings({status:'open'}).map(f=>f.finding_key),['missing']);
});

test('owner cards prioritize grouped references and earlier shared goals without reviving closed choices',t=>{
  const paths=resolvePaths(tempDir()),store=openStore(paths);t.after(()=>store.close());
  const args={paths,config:structuredClone(DEFAULTS),store,taskSet:'default',runId:'r',log:createLogger()};
  store.createRun({id:'r',pid:1,mode:'goals'});
  const a='a'.repeat(40),b='b'.repeat(40),full='c'.repeat(40),old='d'.repeat(40);
  for(const [id,goal,revision] of [['D01','G01',old],['D02','G01',a],['D03','G02',b]]){
    store.upsertTask({id,title:id,modeScope:'goals',goalIds:[goal],finalNonProtectedTreeSha:revision,
      finalCommitTreeSha:id==='D03'?full:revision});
  }
  const pass=store.createReviewPass({runId:'r',cycleNum:1,passKind:'art_pass',triggerReason:'every_task',
    sourceTaskId:'D01',reviewedTreeSha:old,goalsSha256:'g',designManifestSha256:'d'});
  const choice={runId:'r',cycleNum:1,reviewPassId:pass.id,passKind:'art_pass' as const,reviewedTreeSha:old,
    sourceTaskId:'D01',classification:'subjective_judgment' as const,severity:'low' as const,
    category:'style',title:'Tone',detail:'warm or cool',recommendation:'compare tones'};
  store.upsertReviewFinding({...choice,findingKey:'tone'});
  store.upsertReviewFinding({...choice,findingKey:'closed'});
  acknowledgeFinding(paths,'art_pass:closed','lead');
  store.upsertReviewFinding({...choice,findingKey:'defect',classification:'material_defect'});
  store.upsertReviewFinding({...choice,findingKey:'foreign',taskSet:'other'});
  const note={modeScope:'goals' as const,category:'owner_review',importance:1 as const,title:'Layout',content:'two layouts'};
  const post=store.addNote({...note,taskId:'D03',candidate:full,content:'two layouts for navigation'});
  store.addNote({...note,taskSet:'other',title:'private'});
  store.addNote({...note,modeScope:'roadmap',title:'roadmap'});
  store.addNote({...note,title:'other choice'});
  const render=(review:OwnerReview)=>{
    updateReviewCard(args,{exitCode:0,status:'paused',processed:1,reason:'check',review});
    return readFileSync(reviewFile(paths,'default'),'utf8');
  };
  const grouped=render({gate:'Calibration',peers:['one','two'],referenceTrees:[a,b]});
  assert.match(grouped,/Owner choices & deferred trade-offs/);
  assert.match(grouped,/reference · D03 · tree c{12} · post:\d+.*two layouts/);
  assert.match(grouped,/related goal · D01 · tree d{12} · art_pass:tone.*compare tones/);
  assert.ok(grouped.indexOf('two layouts')<grouped.indexOf('warm or cool'));
  assert.ok(grouped.indexOf('warm or cool')<grouped.indexOf('other choice'));
  assert.doesNotMatch(grouped,/closed|defect|foreign|private|roadmap/);
  assert.doesNotMatch(render({gate:'Proposal'}),/Owner choices|warm or cool|two layouts/);
  assert.match(render({gate:'Final approval',tree:old}),/reference · D01/);
  for(let i=0;i<12;i++)store.addNote({...note,title:'extra '+i});
  assert.match(render({gate:'Calibration',tree:a}),/warm or cool[\s\S]*5 more open choices.*--findings/);
  acknowledgeFinding(paths,'post:'+post.id,'lead');
  acknowledgeFinding(paths,'art_pass:tone','lead');
  assert.doesNotMatch(render({gate:'Final approval',tree:b}),/art_pass:tone|two layouts for navigation/);
  assert.equal(store.listApprovals('__calibration__').length,0);
});

test('ordinary-use impact and still-image limits belong to independent art review only',t=>{
  const store=openMemoryStore();t.after(()=>store.close());
  store.createRun({id:'r',pid:1,mode:'goals'});
  const prompt=(passKind:'art_pass'|'code_review')=>buildReviewPassPrompt({
    pass:store.createReviewPass({runId:'r',cycleNum:1,passKind,triggerReason:'every_task',
      reviewedTreeSha:'a',goalsSha256:'g',designManifestSha256:'d'}),
    goalsDoc:parseGoalsDoc('# Test'),designContext:'',diff:'',openFindings:[],
    minBlockingSeverity:'medium',readOnlyEvidenceMode:true});
  const art=prompt('art_pass');
  assert.match(art,/ordinary use.*unassessed/);
  assert.match(art,/Stills alone cannot establish motion stability.*stereo fusion/);
  assert.match(art,/mandatory_defect.*localized.*material_defect.*subjective_judgment.*polish alone is never a defect/);
  assert.doesNotMatch(prompt('code_review'),/Stills alone|ordinary use/);
});

test('an open owner choice may drop from medium to low without relaxing defect protections',t=>{
  const store=openMemoryStore();t.after(()=>store.close());
  store.createRun({id:'r',pid:1,mode:'goals'});
  const pass=store.createReviewPass({runId:'r',cycleNum:1,passKind:'art_pass',triggerReason:'every_task',
    reviewedTreeSha:'a',goalsSha256:'g',designManifestSha256:'d'});
  const choice={runId:'r',cycleNum:1,reviewPassId:pass.id,passKind:'art_pass' as const,reviewedTreeSha:'a',
    findingKey:'tone',classification:'subjective_judgment' as const,severity:'medium' as const,
    category:'style',title:'tone',detail:'warm or cool',recommendation:'inspect'};
  store.upsertReviewFinding(choice);
  const next=store.createReviewPass({runId:'r',cycleNum:2,passKind:'art_pass',triggerReason:'every_task',
    reviewedTreeSha:'b',goalsSha256:'g',designManifestSha256:'d'});
  const updated={...choice,cycleNum:2,reviewPassId:next.id,reviewedTreeSha:'b',severity:'low' as const};
  assert.equal(store.upsertReviewFinding(updated).created,false);
  assert.deepEqual(store.listReviewFindings().map(f=>[f.status,f.severity,f.reviewed_tree_sha]),[['open','low','b']]);
  assert.equal(store.listReviewFindings({excludePreferences:true}).length,0);
  for(const classification of ['mandatory_defect','material_defect'] as const){
    const defect={...choice,classification,findingKey:classification};
    store.upsertReviewFinding(defect);
    assert.throws(()=>store.upsertReviewFinding({...defect,severity:'low'}),/lowering its severity/);
    assert.throws(()=>store.upsertReviewFinding({...defect,classification:'subjective_judgment'}),/reclassify/);
  }
});

test('preference-only rejection receives a correction, never an automatic approval or repair',async()=>{
  const choice={findingId:'style',classification:'subjective_judgment',reason:'Two equivalent choices',blocking:false};
  const answer=(verdict:string)=>JSON.stringify({verdict,feedback:'review',findings:[choice]});
  assert.equal(parseReviewVerdict(answer('NEEDS_CHANGES')).verdict,undefined);
  let calls=0;
  const result=await runAdvisorPostReview({config:DEFAULTS,taskId:'D01',taskSpec:'test',plan:'test',diff:'diff',candidateTree:'a',
    baseSha:'b',gateEvidence:'ok',runSession:async req=>{
      assert.match(req.prompt,/subjective_judgment/);
      return {ok:true,text:answer(++calls===1?'NEEDS_CHANGES':'APPROVED')};
    }});
  assert.equal(calls,2);
  assert.equal(result.verdict,'APPROVED');
  assert.equal(result.preferences?.[0].findingId,'style');
});

test('soft round warns about stable IDs and grants at most one shrinking regression turn',async()=>{
  for(const more of [false,true]){
    const lists=[['a','b','c','d'],['a','b','c'],['a','changed'],more?['another']:[]];
    let round=0,open:string[]=[];
    const result=await deliberate({config:DEFAULTS,planner:true,pre:true,input:'v1',taskId:'D01',maxRounds:6,context:'test',
      runSession:async req=>{
        if(req.kind==='author_review')return {ok:true,text:JSON.stringify({version:1,draftCommitment:'REVISE',draft:'v'+(round+1),
          findingResponses:open.map(findingId=>({findingId,position:'ACCEPT',reason:'revised',evidenceRefs:[]}))})};
        const next=lists[round++],draft='v'+round;
        if(round===3)assert.match(req.prompt,/Keep stable blocker IDs/);
        const text=JSON.stringify({version:1,verdict:next.length?'NEEDS_CHANGES':'APPROVED',draftSha256:hash(draft),feedback:'review',
          findings:next.map(findingId=>({findingId,blocking:true,reason:'issue'})),
          dispositions:open.map(findingId=>({findingId,action:next.includes(findingId)?'upheld':'resolved',reason:'evidence',evidenceRefs:[document('current',draft).ref]}))});
        open=next;
        return {ok:true,text};
      }});
    assert.equal(result.error,undefined);
    assert.equal(result.rounds,4);
    assert.equal(result.converged,!more);
  }
});

test('manual-only Watch skips scheduled and critical sessions without disabling on-demand reports',async()=>{
  let manual=true,tick:()=>void;
  const reasons:string[]=[];
  const monitor=new WatchMonitor({intervalMin:1,eventCooldownMin:0,manualOnly:()=>manual,
    setTimeoutFn:((fn:()=>void)=>{tick=fn;return 1}) as any,onDigest:reason=>{reasons.push(reason)}});
  monitor.start();
  tick!();
  await monitor.drain();
  await monitor.onEvent('error');
  await monitor.triggerNow();
  assert.deepEqual(reasons,['manual']);
  manual=false;
  tick!();
  await monitor.drain();
  await monitor.onEvent('error');
  assert.deepEqual(reasons,['manual','interval','critical']);
  monitor.stop();
});

test('context preserves constraints, map and CLI, while watch drops stale children and duplicate notes',t=>{
  const store=openMemoryStore();t.after(()=>store.close());
  store.createRun({id:'r',mode:'goals',pid:1});
  store.upsertTask({id:'D01',modeScope:'goals',title:'old',status:'superseded'});
  store.upsertTask({id:'D01.1',modeScope:'goals',title:'old child',parentId:'D01',status:'running'});
  store.upsertTask({id:'D02',modeScope:'goals',title:'current',status:'running'});
  const note={taskId:'D02',category:'verification',title:'status',importance:3 as const,modeScope:'goals' as const};
  const old=store.addNote({...note,content:'old failure',workerSession:'w1'});
  const fresh=store.addNote({...note,content:'current result',workerSession:'w2'});
  assert.equal(store.getNote(old.id)?.superseded_by,fresh.id);
  store.addNote({...note,content:'sibling observation',workerSession:'w2'});
  const details=buildContextPack({store,taskId:'D02'});
  assert.match(details,/current result/);
  assert.match(details,/sibling observation/);
  for(let i=0;i<30;i++)store.addNote({...note,category:'learning',content:'duplicate result '+('x'.repeat(600))});
  const watch=buildWatchContext({store,runId:'r'});
  assert.doesNotMatch(watch,/active D01.1|old failure/);
  assert.match(watch,/active D02/);
  assert.equal(watch.split('duplicate result').length,2);
  store.addSteering({taskId:'D02',note:'protect-this',duration:'project'});
  const pack=buildContextPack({store,taskId:'D02',budgetChars:1500,repoMap:'example.ts\n'.repeat(900)});
  assert.ok(pack.length<=1500);
  assert.match(pack,/protect-this/);
  assert.match(pack,/example.ts/);
  assert.match(pack,/Memory CLI/);
  assert.doesNotMatch(pack,/old failure/);
});

test('capture tree tracks actual project inputs and excludes protected goals',()=>{
  const dir=tempDir();
  gitRepo(dir);
  const paths=resolvePaths(dir), config=loadConfig(paths).config;
  mkdirSync(join(dir,'docs'),{recursive:true});
  const doc='# Goals\n\n## Goals\n\n### G01 [must] Save\nDemonstrate persistence.\n';
  writeFileSync(paths.goals,doc);
  const tree=captureTree(paths,config);
  assert.match(tree,/^[a-f0-9]{40,64}$/);
  writeFileSync(paths.goals,doc+'More detail.\n');
  assert.equal(captureTree(paths,config),tree);
  writeFileSync(join(dir,'example.txt'),'new');
  assert.notEqual(captureTree(paths,config),tree);
});
