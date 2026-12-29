import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join,relative} from 'node:path';
import {recordPendingStop} from '../src/goals/stop.js';
import {tempDir} from './helpers.js';
import {DEFAULTS} from '../src/config.js';
import {openMemoryStore} from '../src/store/index.js';
import {itemDelta,readVerifiedItems,reviewedDelivery} from '../src/goals/progress.js';
import {computeProgressVector,evaluateProgress,progressStateKey} from '../src/goals/loop.js';
import {reviewConflict,type ReviewPassOutput,openBlockingFindings} from '../src/goals/review.js';
import {approveCalibration,calibrated,requestCalibration} from '../src/goals/calibration.js';
import {resolvePaths} from '../src/paths.js';
import {standardCaptures} from '../src/captures.js';
import {criterionEvidenceHash} from '../src/acceptance.js';
import {deliberate} from '../src/advisor/protocol.js';
import {hash,document} from '../src/advisor/evidence.js';
import {digest} from '../src/pilot/evidence.js';
import {executionPlan} from '../src/goals/continuity.js';
import {codexProvider} from '../src/providers/codex.js';
import {antigravityProvider} from '../src/providers/antigravity.js';
import {runAgentSession} from '../src/agent-session.js';
import type {BuildCommandOpts} from '../src/providers/types.js';
import {requireInputs} from '../src/media.js';

test('verified item progress survives a flat scorecard, rejects duplicates and remembers loss',()=>{
  const prev=computeProgressVector([],[],0);
  const opts={visitedStates:new Set([progressStateKey(prev)])};
  assert.deepEqual(readVerifiedItems('{"verified":["b","a"]}'),['a','b']);
  assert.throws(()=>readVerifiedItems('{"verified":["a","a"]}'));
  assert.throws(()=>readVerifiedItems('{"verified":["story with spaces"]}'));
  const result=(a:string[],b:string[])=>evaluateProgress(prev,{...prev,itemChanges:itemDelta(a,b)},opts).improved;
  assert.ok(result(['a'],['a','b']));
  assert.ok(!result(['a'],['b']));
  assert.ok(!result(itemDelta(['a'],[]).highWater,['a']));
  assert.ok(!result(['a'],['a']));
  assert.ok(!evaluateProgress(prev,{...prev,delivery:true,itemChanges:itemDelta(['a'],[])},opts).improved);
});

test('fallback requires an unseen verified candidate and a clean independent review',t=>{
  const store=openMemoryStore();t.after(()=>store.close());
  store.createRun({id:'r',pid:1});
  store.upsertTask({id:'D01',title:'work',modeScope:'goals',planningGoalsSha256:'g',planningDesignSha256:'d'});
  store.updateTask('D01','default',{verification_state:'passed',status:'done',verified_tree_sha:'t',final_non_protected_tree_sha:'t'});
  const task=store.getTask('D01','default')!;
  const proof=(seen:string[]=[])=>reviewedDelivery(store,task,'t',new Set(seen));
  store.createSession({id:'w',runId:'r',taskId:'D01',kind:'execution',provider:'fake',model:'a'});
  store.createSession({id:'s',runId:'r',taskId:'D01',kind:'code_review',provider:'fake',model:'a',readOnly:true,status:'ok'});
  assert.equal(proof(),false);
  store.createReviewPass({runId:'r',cycleNum:1,passKind:'code_review',triggerReason:'every_task',sourceTaskId:'D01',
    reviewedTreeSha:'t',goalsSha256:'g',designManifestSha256:'d',sessionId:'s',status:'completed',verdict:'clean'});
  assert.equal(proof(),false);
  store.db.exec("UPDATE sessions SET model='b' WHERE id='s'");
  assert.equal(proof(),true);
  assert.equal(proof(['t']),false);
  assert.equal(reviewedDelivery(store,{...task,verification_state:'failed'},'t',new Set()),false);
});

test('preferences stay out of blocking findings and mandatory failures cannot be relabeled',t=>{
  const store=openMemoryStore();t.after(()=>store.close());
  store.createRun({id:'r',pid:1});
  const pass=store.createReviewPass({runId:'r',cycleNum:1,passKind:'art_pass',triggerReason:'every_task',reviewedTreeSha:'t',goalsSha256:'g',designManifestSha256:'d'});
  const f={findingKey:'one',classification:'subjective_judgment' as const,severity:'medium' as const,
    title:'tone',detail:'two equivalent options',recommendation:'ask owner',category:'art',files:[]};
  const output:ReviewPassOutput={verdict:'minor_only',summary:'choice',resolvedFindingKeys:[],newFindings:[f]};
  assert.equal(reviewConflict(output,[],'medium'),undefined);
  const row={...f,runId:'r',reviewPassId:pass.id,cycleNum:1,passKind:'art_pass' as const,reviewedTreeSha:'t'};
  store.upsertReviewFinding(row);
  assert.equal(openBlockingFindings(store,'default',DEFAULTS).length,0);
  store.upsertReviewFinding({...row,classification:'mandatory_defect'});
  assert.equal(openBlockingFindings(store,'default',DEFAULTS).length,1);
  assert.ok(reviewConflict(output,store.listReviewFindings(),'medium'));
  assert.throws(()=>store.upsertReviewFinding(row));
});

test('capture digest binds metadata, artifact bytes and revision, independent of Git tracking',()=>{
  const root=tempDir(),config=structuredClone(DEFAULTS);
  const revision='1'.repeat(40);
  config.goals.artPass.captureManifest='manifest.json';
  config.goals.artPass.requiredModalities=['image'];
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  const write=(setting=1,file='image.png')=>writeFileSync(join(root,'manifest.json'),JSON.stringify({version:1,revision,
    settings:{scale:setting},measurements:{frameMs:11},artifacts:[{file,artifactId:'first',modality:'image',mimeType:'image/png',sha256:digest(bytes)}]}));
  const criterion={id:'human',text:'sign off',blocking:true,gates:[{kind:'human' as const}]};
  const proof=()=>criterionEvidenceHash(criterion,[],revision,{captureHash:standardCaptures(root,config,revision)!.captureHash});
  writeFileSync(join(root,'image.png'),bytes);write();
  const first=proof();
  const manifestPath=join(root,'manifest.json');
  const manifest=JSON.parse(readFileSync(manifestPath,'utf8'));
  writeFileSync(join(root,'raw.bin'),'local');
  writeFileSync(manifestPath,JSON.stringify({...manifest,localEvidence:[{file:'raw.bin',sha256:digest('local')}]}));
  assert.notEqual(proof(),first);
  assert.equal(standardCaptures(root,config,revision)!.delivery.length,1);
  writeFileSync(join(root,'raw.bin'),'changed');
  assert.throws(proof,/Changed local evidence/);
  write(2);assert.notEqual(proof(),first);
  assert.throws(()=>standardCaptures(root,config,'2'.repeat(40)));
  write(1,'../image.png');assert.throws(proof);
  write();writeFileSync(join(root,'image.png'),Buffer.concat([bytes,bytes]));assert.throws(proof);
});

test('calibration requires a pending receipt and matching owner, separate from final acceptance',t=>{
  const store=openMemoryStore();t.after(()=>store.close());
  const paths=resolvePaths(tempDir()),config=structuredClone(DEFAULTS);
  config.goals.calibration={item:'first',approver:'design'};
  const c={paths,config,store,tree:'tree',goals:'g',design:'d',taskSet:'default'};
  assert.throws(()=>approveCalibration(c,'design'));
  requestCalibration(c);
  assert.throws(()=>approveCalibration(c,'someone'));
  assert.throws(()=>approveCalibration({...c,tree:'changed'},'design'));
  approveCalibration(c,'design');
  assert.ok(calibrated({...c,tree:'next'}));
  assert.ok(!calibrated({...c,design:'new'}));
  assert.equal(store.listApprovals('__goals_global__').length,0);
});

test('pre-review carries only the approved plan and resumes exact exchanges without double spending',async t=>{
  assert.equal(executionPlan('new plan\n\n## Controller handoff v1\nold data'),'new plan');
  const store=openMemoryStore();t.after(()=>store.close());
  for(const shrink of [true,false]){
    let turn=0,calls=0,open:string[]=[];
    const run=()=>deliberate({config:DEFAULTS,taskId:'D01',journal:{store,basis:String(shrink)},
      context:'context',planner:true,pre:true,input:'draft1',maxRounds:6,
      runSession:async req=>{
        calls++;
        if(req.kind==='author_review')return {ok:true,text:JSON.stringify({version:1,draftCommitment:'REVISE',draft:'draft'+(turn+1),
          findingResponses:open.map(findingId=>({findingId,position:'ACCEPT',reason:'updated',evidenceRefs:[]}))})};
        turn++;
        const draft='draft'+turn;
        const next=['a','b','c'].slice(0,shrink?4-turn:3);
        const response={version:1,draftSha256:hash(draft),feedback:'review',verdict:next.length?'NEEDS_CHANGES':'APPROVED',
          findings:next.map(findingId=>({findingId,blocking:true,reason:'issue'})),
          dispositions:open.map(findingId=>({findingId,action:next.includes(findingId)?'upheld':'resolved',
            reason:'checked',evidenceRefs:[document('current',draft).ref]}))};
        open=next;
        return {ok:true,text:JSON.stringify(response)};
      }});
    const first=await run();
    assert.equal(first.converged,shrink,first.error);
    assert.equal(first.rounds,shrink?4:3);
    const spent=calls;
    assert.equal((await run()).converged,shrink);
    assert.equal(calls,spent);
  }
});

test('pending stop rolls back the decision, assessment and previous handoff on persistence failure',t=>{
  const store=openMemoryStore();t.after(()=>store.close());
  store.createRun({id:'run',pid:1});
  const row=store.recordGapAssessment({runId:'run',assessmentNum:1,tasksExecuted:0,goalsSha256:'g',designManifestSha256:'d',
    decision:'goals_met',rationale:'test',goalSnapshot:[],gaps:[],progressVector:{version:1}});
  store.addNote({taskSet:'default',modeScope:'goals',category:'handoff',evidenceRef:'pending-approval',title:'prior',content:'prior'});
  store.db.prepare(`INSERT INTO advisor_disputes(id,task_set,gate,subject,binding,original,phase,rebuttals)
    VALUES ('a','default','goal_stop_audit',?,'test','{}','ready',0)`).run(String(row.id));
  store.db.exec(`CREATE TEMP TRIGGER fault BEFORE UPDATE OF verify_status ON gap_assessments
    BEGIN SELECT RAISE(ABORT,'simulated interruption'); END`);
  const save=()=>recordPendingStop(store,'default',row.id,'new handoff','APPROVED','reviewed','digest','a');
  const phase=()=>store.db.prepare("SELECT phase FROM advisor_disputes WHERE id='a'").get()!.phase;
  assert.throws(save,/simulated interruption/);
  assert.equal(phase(),'ready');
  assert.equal(store.listGapAssessments()[0].verify_status,null);
  assert.deepEqual(store.listNotes({modeScope:'goals'}).map(n=>n.content),['prior']);
  store.db.exec('DROP TRIGGER fault');
  save();
  assert.equal(phase(),'applied');
  const saved=store.listGapAssessments()[0];
  assert.equal(saved.verify_status,'pending_human');
  assert.equal(saved.stop_audit_verdict,'APPROVED');
  assert.equal(JSON.parse(saved.progress_vector_json!).captureHash,'digest');
  assert.deepEqual(store.listNotes({modeScope:'goals'}).map(n=>n.content),['new handoff']);
});

test('unchanged defenses can retire objections, but a stalled reply or A-B-A draft cannot spin',async()=>{
  for(const scenario of ['withdraw','repeat','oscillate']){
    const config=structuredClone(DEFAULTS);
    config.advisor.preSoftLimit=4;
    let draft='A',round=0,open:string[]=[];
    const result=await deliberate({config,context:'review',taskId:'one',planner:true,pre:true,input:draft,maxRounds:6,
      runSession:async req=>{
        const evidenceRefs=[document('current',draft).ref];
        if(req.kind==='author_review'){
          const confirm=round===2 && scenario!=='oscillate';
          draft=round===1?'B':confirm?'B':round===2?'A':'C';
          return {ok:true,text:JSON.stringify({version:1,...(confirm?{draftCommitment:'CONFIRM',draftSha256:hash(draft)}:
            {draftCommitment:'REVISE',draft}),findingResponses:open.map(findingId=>({findingId,position:confirm?'DISPUTE':'ACCEPT',
              reason:'checked',evidenceRefs}))})};
        }
        round++;
        const next=round===4?[]:round===3 && scenario==='withdraw'?['a']:['a','b'];
        const response={version:1,draftSha256:hash(draft),verdict:next.length?'NEEDS_CHANGES':'APPROVED',feedback:'checked',
          findings:next.map(findingId=>({findingId,blocking:true,reason:'review'})),
          dispositions:open.map(findingId=>({findingId,action:next.includes(findingId)?'upheld':round===3?'withdrawn':'resolved',
            reason:'checked',evidenceRefs}))};
        open=next;
        return {ok:true,text:JSON.stringify(response)};
      }});
    assert.equal(result.error,undefined);
    assert.equal(result.converged,scenario==='withdraw');
    assert.equal(round,scenario==='withdraw'?4:3);
  }
});

test('provider adapters stage exact images, require successful file reads, and clean up',async t=>{
  const paths=resolvePaths(tempDir());
  const config=structuredClone(DEFAULTS);
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  const attachments=[{artifactId:'image',modality:'image' as const,mimeType:'image/png',bytes,
    byteLength:bytes.length,sha256:digest(bytes)}];
  for(const p of [codexProvider,antigravityProvider]){
    const build=p.buildCommand.bind(p);
    let file='',read='normal';
    config.models.advisor={provider:p.name,model:'test-reviewer'};
    t.mock.method(p,'buildCommand',(o:BuildCommandOpts)=>{
      const result=build(o);
      file=o.imageFiles![0];
      assert.ok(existsSync(file));
      const path=read==='relative'?relative(o.cwd,file).replaceAll('\\','/'):
        read==='slashes'?file.replaceAll('\\','/').replace(/^[A-Z]:/,d=>d.toLowerCase()):file;
      const step={conversation_id:'test',step_type:'tool',step_index:2,tool_name:'read_file',
        tool_info:{name:'read_file',parameters:{Path:path}}};
      const events=p===codexProvider?[
        {type:'item.completed',item:{type:'agent_message',text:'inspected'}},{type:'turn.completed',usage:{}}
      ]:[
        ...(read==='normal'?[{type:'tool_use',name:'read_file',input:{path:file},id:'read1'},
          {type:'tool_result',tool_use_id:'read1',content:'image',is_error:false}]:read==='missing'?[]:[
          {event:'step_update',step_update:{...step,state:'ACTIVE'}},
          {event:'step_update',step_update:{...step,state:read==='error'?'ERROR':'DONE',step_index:read==='other'?3:2}}]),
        {event:'result',result:{status:'SUCCESS',response:'inspected'}}];
      return {...result,bin:process.execPath,args:['-e',
        'require("node:fs").readFileSync(process.argv[1]);JSON.parse(process.argv[2]).forEach(row=>console.log(JSON.stringify(row)))',
        file,JSON.stringify(events)],stdinPayload:undefined};
    });
    const run=()=>runAgentSession({paths,config,attachments,readOnly:true,kind:'art_pass',role:'advisor',prompt:'inspect files'});
    const ok=await run();
    assert.ok(ok.outcome.result.ok,ok.outcome.stderrTail);
    assert.equal(existsSync(file),false);
    if(p===antigravityProvider){
      for(read of ['relative','slashes','missing','error','other']){
        const result=(await run()).outcome.result;
        assert.equal(result.ok,['relative','slashes'].includes(read),read);
        if(result.ok)assert.equal(result.text,'inspected');
        assert.equal(existsSync(file),false);
      }
    }
  }
});

test('image delivery is read-only and opt-in, unsupported modalities stay unassessed',()=>{
  for(const p of [codexProvider,antigravityProvider]){
    requireInputs(p,'review',['image'],true);
    assert.throws(()=>requireInputs(p,'review',['video'],true));
    assert.throws(()=>requireInputs(p,'review',['image'],false));
    const command=p.buildCommand({cwd:'.',taskId:'art',prompt:'review',promptFile:'prompt',attempt:1,
      bin:'test',kind:'art_pass',readOnly:true,autoApprove:false,extraArgs:[],imageFiles:['capture.png'],
      attachments:[{artifactId:'sample',bytes:Buffer.alloc(1),sha256:'abc',modality:'image',mimeType:'image/png',byteLength:1}]});
    assert.deepEqual(command.delivered,['abc']);
    assert.ok(command.args.includes(p.name==='codex'?'--image':'stream-json'));
  }
});
