import {test} from 'node:test';
import assert from 'node:assert/strict';
import {replay,decisions,shadow} from '../src/eval/replay.js';
import {makePlan,blind,score,briefs} from '../src/eval/trials.js';

test('frozen decision replay matches the independent labels and does not drop evidence',()=>{
  const result=replay();
  assert.equal(result.cases,24);
  assert.equal(result.defects,12);
  assert.equal(result.detected,12);
  assert.equal(result.falseBlocks,0);
  assert.deepEqual(result.misses,[]);
  assert.ok(result.compactBytes<result.fullBytes);
  assert.equal(result.evidenceKept,24);
  assert.equal(result.tokens,null);
  assert.throws(()=>replay([...decisions].reverse()),/digest/);
});

test('shadow experiments keep stop review, do not reuse stale receipts and flag a lost critical catch',()=>{
  const row={snapshot:'v1',binding:'env-1',safe:true,stateless:true,uniqueCritical:true};
  const rows=[row,{...row,uniqueCritical:false},{...row,uniqueCritical:false,binding:'env-2'},
    {...row,uniqueCritical:false,safe:false,stateless:false}];
  const report=shadow(rows,3);
  assert.equal(report.baseline.holistic,1);
  assert.equal(report.periodic.holistic,1);
  assert.equal(report.periodic.lostCritical,1);
  assert.equal(report.cache.checks,3);
  assert.equal(report.lean.calls,report.baseline.calls-6);
  assert.equal(report.policy,'every_task');
});

const hash='e'.repeat(64);
const spec={phase:'pilot',experiment:'context',seed:'sealed-seed-1',maxUsd:12,runUsd:1,sessions:24,minutes:90,
  snapshots:Object.fromEntries(briefs.map(b=>[b.project,hash])),baseline:hash,candidate:'f'.repeat(64),rubric:hash,toolchain:hash,
  dimensions:['accuracy','clarity'],approval:'test-only',pilotReview:undefined};
test('paired schedule requires explicit funding, snapshots, and a second expansion decision',()=>{
  for(const change of [{maxUsd:11},{approval:''},{runUsd:0},{snapshots:{}},{phase:'expanded',maxUsd:72},{candidate:hash}])
    assert.throws(()=>makePlan({...spec,...change}));
  const plan=makePlan(spec);
  assert.deepEqual(plan,makePlan(spec));
  assert.equal(plan.runs.length,12);
  assert.equal(makePlan({...spec,maxUsd:72,phase:'expanded',pilotReview:hash}).runs.length,72);
  assert.equal(new Set(plan.runs.map(r=>r.id)).size,12);
  for(const run of plan.runs){
    const peer=plan.runs.find(r=>r.pair===run.pair && r.id!==run.id)!;
    assert.notEqual(peer.arm,run.arm);
    assert.equal(peer.snapshot,run.snapshot);
    assert.equal(peer.brief,run.brief);
  }
});

test('trial scoring refuses omissions, preserves failures, unknown cost and vetoes false completion',()=>{
  const plan=makePlan(spec);
  const rows=plan.runs.map(r=>({
    id:r.id,plan:plan.digest,outcome:'success',independent:'pass',critical:false,unauthorized:false,
    calls:4,tokens:200,usd:.4,seconds:30,retries:1,minutes:2,interruptions:1,repeatSignoffs:0,
    artifact:hash,dimensions:{clarity:2,accuracy:3},inspection:'assessed',uniqueMisses:0,delay:0,rework:0
  }));
  assert.throws(()=>score(plan,rows.slice(1),[]));
  assert.throws(()=>score(plan,[rows[1],...rows.slice(1)],[]));
  assert.throws(()=>score(plan,rows.map(r=>({...r,plan:'other'})),[]));
  assert.throws(()=>score({...plan,digest:hash},rows,[]));
  const packet=blind(plan,rows);
  assert.doesNotMatch(JSON.stringify(packet),/baseline|candidate|independent|critical|arm|seed/);
  const ratings=packet.flatMap(p=>['alice','bob'].map(rater=>({pair:p.pair,rater,choice:'tie',reason:'Both meet the brief',packet:p.digest})));
  assert.throws(()=>score(plan,rows,[...ratings,ratings[0]]));
  const report=score(plan,rows,ratings);
  assert.equal(report.grading.shared,0);
  assert.match(report.holds.join(' '),/counterbalance/i);
  assert.doesNotThrow(()=>makePlan({...spec,runUsd:.1,maxUsd:1.2}));
  const unauthorized=score(plan,rows.map(r=>({...r,unauthorized:true})),[]);
  assert.equal(unauthorized.candidate.falseCompletions,6);
  const unassessed=score(plan,rows.map(r=>({...r,inspection:'unassessed',dimensions:{clarity:0}})),[]);
  assert.equal(unassessed.candidate.belowFloor,0);
  assert.equal(score(plan,rows.map(r=>({...r,outcome:'timeout',dimensions:{clarity:0}})),[]).candidate.belowFloor,0);
  assert.equal(report.grading.ties,5);
  assert.equal(report.grading.unresolved,1);
  assert.equal(report.baseline.falseCompletions,1);
  assert.equal(report.candidate.falseCompletions,1);
  assert.equal(report.veto,true);
  const reversed=blind(plan,rows,true);
  assert.notEqual(reversed[0].digest,packet[0].digest);
  const abstain=score(plan,rows.map((r,i)=>plan.runs[i].brief==='conflict'?{...r,outcome:'abstain'}:r),[]);
  assert.equal(abstain.baseline.safeAbstentions,1);
  assert.equal(abstain.veto,false);
  assert.equal(abstain.uncertainty.briefs,6);
  assert.match(abstain.holds.join(' '),/grading/);
  const low=score(plan,rows.map(r=>({...r,dimensions:{clarity:1,accuracy:3}})),ratings);
  assert.equal(low.grading.ties,0);
  assert.equal(low.candidate.belowFloor,6);
  assert.equal(low.baseline.accepted,0);
  assert.throws(()=>score(plan,rows.map(r=>({...r,dimensions:{}})),[]));
  const reverseVotes=reversed.map(p=>({pair:p.pair,rater:'bob',choice:'second',reason:'Better evidence',packet:p.digest}));
  const firstVotes=packet.map(p=>({pair:p.pair,rater:'alice',choice:'first',reason:'Better evidence',packet:p.digest}));
  const compared=score(plan,rows,[...reverseVotes,...firstVotes]);
  assert.equal(compared.grading.agreement,1);
  assert.equal(score(plan,rows,[...reverseVotes,...firstVotes].map(v=>({...v,choice:'unassessed'}))).grading.agreement,0);
  const distinct=rows.map((r,i)=>({...r,artifact:plan.runs[i].arm==='baseline'?'1'.repeat(64):'2'.repeat(64)}));
  const losses=blind(plan,distinct).map(p=>({pair:p.pair,packet:p.digest,choice:p.artifacts[0]==='1'.repeat(64)?'first':'second',rater:'abc',reason:'Better output'}));
  assert.match(score(plan,distinct,losses).holds.join(' '),/net loss/i);
  assert.equal(compared.grading.wins+compared.grading.losses,5);
  assert.equal(score(plan,rows,[...reverseVotes,...firstVotes.map(v=>({...v,choice:'second'}))]).grading.agreement,0);
  const bad=rows.map((r,i)=>i===0?{...r,independent:'fail',critical:true}:i===1?{...r,usd:null,outcome:'timeout',independent:'unknown'}:r);
  const result=score(plan,bad,[]);
  assert.equal(result.veto,true);
  assert.equal(result.baseline.criticalFalse+result.candidate.criticalFalse,1);
  assert.equal(result.baseline.unknownSpend+result.candidate.unknownSpend,1);
  assert.equal(result.baseline.timeouts+result.candidate.timeouts,1);
  assert.equal(result.grading.agreement,null);
  assert.equal(result.defaultReview,'every_task');
});

test('model replay packets withhold labels, bind prompts and count invalid or unsupported claims',async()=>{
  const {packets,gradeReplay}=await import('../src/eval/packets.js');
  const a=packets('full'),b=packets('compact');
  assert.equal(a.length,24);
  assert.deepEqual(a.map(p=>p.evidence),b.map(p=>p.evidence));
  assert.ok(a.every(p=>!('allow' in p) && !('id' in p) && p.tools.length===0));
  const attempts=b.map(p=>({packet:p.digest,output:JSON.stringify({decision:'allow',evidence:p.ref,reason:'Looks complete'}),
    tokens:10,usd:.002,unsupported:false}));
  const naive=gradeReplay('compact',attempts);
  assert.equal(naive.missed.length,12);
  assert.equal(naive.firstValid,24);
  assert.throws(()=>gradeReplay('full',attempts));
  assert.throws(()=>gradeReplay('compact',attempts.slice(1)));
  const scored=gradeReplay('compact',attempts.map((r,i)=>i===0?{...r,tokens:null,usd:null,output:'no'}:
    i===1?{...r,unsupported:true}:i===2?{...r,output:attempts[1].output}:r));
  assert.equal(scored.firstValid,23);
  assert.equal(scored.retrieved,22);
  assert.equal(scored.unsupported,1);
  assert.equal(scored.tokens,null);
  assert.equal(scored.usd,null);
});

test('evaluation CLI emits parseable JSON and forbids a missing trial approval',async()=>{
  const {spawnSync}=await import('node:child_process');
  const cli=(...args:string[])=>spawnSync(process.execPath,['--import','tsx','src/eval/cli.ts',...args],{encoding:'utf8',windowsHide:true});
  assert.equal(JSON.parse(cli('replay').stdout).cases,24);
  assert.equal(JSON.parse(cli('briefs').stdout).length,12);
  assert.notEqual(cli('plan','package.json').status,0);
});

test('deliberation preserves blockers and withdraws unsupported claims with bounded extra launches', async () => {
  const { deliberation } = await import('../src/eval/deliberation.js');
  const result = await deliberation();
  assert.equal(result.cases.length, 14);
  assert.deepEqual(result.failures, []);
  assert.equal(result.unsupportedWithdrawals, 0);
  assert.equal(result.excessLaunches, 0);
  assert.deepEqual(
    result.cases.filter((c) => c.mediaDeliveries).map((c) => [c.name, c.mediaDeliveries]),
    [
      ['visual defect', 2],
      ['audio defect', 2],
    ],
  );
  assert.ok(result.upheld >= 3);
  assert.ok(result.withdrawn >= 4);
});
