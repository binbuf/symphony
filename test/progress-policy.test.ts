import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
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

test('provider adapters stage exact images, require successful file reads, and clean up',async t=>{
  const paths=resolvePaths(tempDir());
  const config=structuredClone(DEFAULTS);
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  const attachments=[{artifactId:'image',modality:'image' as const,mimeType:'image/png',bytes,
    byteLength:bytes.length,sha256:digest(bytes)}];
  for(const p of [codexProvider,antigravityProvider]){
    const build=p.buildCommand.bind(p);
    let file='',read=true;
    config.models.advisor={provider:p.name,model:'test-reviewer'};
    t.mock.method(p,'buildCommand',(o:BuildCommandOpts)=>{
      const result=build(o);
      file=o.imageFiles![0];
      assert.ok(existsSync(file));
      const events=p===codexProvider?[
        {type:'item.completed',item:{type:'agent_message',text:'inspected'}},{type:'turn.completed',usage:{}}
      ]:[
        ...(read?[{type:'tool_use',name:'read_file',input:{path:file},id:'read1'},
          {type:'tool_result',tool_use_id:'read1',content:'image',is_error:false}]:[]),
        {type:'result',result:'inspected',ok:true}];
      return {...result,bin:process.execPath,args:['-e',
        'require("node:fs").readFileSync(process.argv[1]);JSON.parse(process.argv[2]).forEach(row=>console.log(JSON.stringify(row)))',
        file,JSON.stringify(events)],stdinPayload:undefined};
    });
    const run=()=>runAgentSession({paths,config,attachments,readOnly:true,kind:'art_pass',role:'advisor',prompt:'inspect files'});
    const ok=await run();
    assert.ok(ok.outcome.result.ok,ok.outcome.stderrTail);
    assert.equal(existsSync(file),false);
    if(p===antigravityProvider){
      read=false;
      assert.equal((await run()).outcome.result.ok,false);
      assert.equal(existsSync(file),false);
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
