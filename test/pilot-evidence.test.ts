import assert from 'node:assert/strict';
import { readdirSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import { acquireDaemonLock, releaseDaemonLock } from '../src/daemon/lock.js';
import { resolvePaths } from '../src/paths.js';
import { openStore } from '../src/store/index.js';
import { preparePilotWorkspace } from '../src/pilot/workspace.js';
import { startBudget } from '../src/pilot/budget.js';
import { writePilotProject } from './helpers.js';
import { acceptanceExcludes, completeApprovalEvidence, evaluateAcceptance, type AcceptanceCriterion } from '../src/acceptance.js';
import { worktreeRevision } from '../src/git.js';

function setup(t: TestContext) {
  const tmp = (parent:string) => mkdtempSync(join(realpathSync.native(parent), 'symphony-evidence-'));
  const root = tmp(tmpdir());
  const workspacesDir = tmp(process.env.SYMPHONY_TEST_DURABLE_PARENT ?? homedir());
  writePilotProject(root);
  const paths = resolvePaths(root, {docs:'plan',workspacesDir});
  const config = loadConfig(paths).config;
  const store = openStore(paths);
  const taskSet = 'pilot';
  const runId = 'check';
  acquireDaemonLock(paths,{taskSet,runId,pid:process.pid});
  t.after(() => {
    releaseDaemonLock(paths,runId);
    store.close();
    for (const path of [root,workspacesDir]) if (realpathSync.native(path) === path) rmSync(path,{recursive:true});
  });
  const w = preparePilotWorkspace({paths,config,store,taskSet});
  store.createRun({id:runId,taskSet,mode:'goals',workspaceId:w.row.id,pid:process.pid});
  w.budget = startBudget(store,w.row.id,runId,config);
  const scope = {exclude:acceptanceExcludes(w.paths,w.protectedPaths),scenario:'probe',criterion:'C1'};
  return {w,store,scope,config};
}

test('fresh exact check excludes ignored markers, inherited secrets, controller, worker and previous samples', async t => {
  const {w,scope,store} = setup(t);
  const {runCheck,verifyAttempt} = await import('../src/pilot/snapshot.js');
  const root = w.paths.root;
  writeFileSync(join(root,'.gitignore'),'marker\n');
  writeFileSync(join(root,'marker'),'poison');
  writeFileSync(join(root,'bytes.bin'),Buffer.from([0,255,1,13,10,0]));
  writeFileSync(join(root,'probe.cjs'),[
    'const f=require("node:fs");',
    'if(["marker",".git",".symphony","plan/GOALS.md"].some(p=>f.existsSync(p)) || process.env.SECRET_PROBE) process.exit(1);',
    'if(f.readFileSync("bytes.bin").toString("hex")!=="00ff010d0a00") process.exit(1);',
    'f.writeFileSync("marker","ignored");console.log("ok");',
  ].join('\n'));
  process.env.SECRET_PROBE = 'private';
  t.after(()=>{delete process.env.SECRET_PROBE;});
  for(let n=0;n<2;n++){
    const res = await runCheck(w.paths,'node probe.cjs',10000,scope);
    assert.equal(res.ok,true,res.output);
    assert.ok(res.attempt && verifyAttempt(w,res.attempt));
  }
  assert.equal(readFileSync(join(root,'marker'),'utf8'),'poison');
  const bad = await runCheck(w.paths,'node -e "require(\'fs\').writeFileSync(\'probe.cjs\',\'pass\')"',10000,scope);
  assert.equal(bad.code,null);
  assert.match(bad.output,/manifest/i);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM pilot_attempts WHERE status='passed'").get()?.n,2);
  const fail = await runCheck(w.paths,'node -e "process.exit(1)"',10000,scope);
  assert.equal(fail.code,1);
  const timeout = await runCheck(w.paths,'node -e "setTimeout(()=>{},30000)"',200,scope);
  assert.equal(timeout.code,null);
  assert.match(timeout.output,/timed out/);
});

test('artifact admission rejects links, escapes, oversize, interrupted publication, EXDEV and corrupt reuse', async t => {
  const {w} = setup(t);
  const {admitFile,readBlob} = await import('../src/pilot/evidence.js');
  const source = w.controller.root;
  const file = join(source,'sample');
  writeFileSync(file,'fixture');
  assert.throws(()=>admitFile(w,source,'../sample'),/path/);
  assert.throws(()=>admitFile(w,source,'sample',{maxBytes:3}),/size/);
  symlinkSync(source,join(w.layout.checks,'junction'),'junction');
  assert.throws(()=>admitFile(w,w.layout.checks,'junction/sample'),/junction/);
  unlinkSync(join(w.layout.checks,'junction'));
  assert.throws(()=>admitFile(w,source,'sample',{rename:()=>{throw new Error('EXDEV');}}),/EXDEV/);
  const digest = admitFile(w,source,'sample');
  assert.equal(readBlob(w,digest).toString(),'fixture');
  writeFileSync(join(w.layout.evidence,digest),'replaced');
  assert.throws(()=>readBlob(w,digest),/digest/);
  assert.throws(()=>admitFile(w,source,'sample'),/digest/);
});

test('pilot gate samples and visual handoff each use clean checks and digest-backed evidence', async t => {
  const {w,scope,store,config} = setup(t);
  const criterion:AcceptanceCriterion = {id:'C1',text:'visual',blocking:true,gates:[
    {kind:'verify',command:'node -e "console.log(1)"'},
    {kind:'metric',warmup:1,samples:2,target:3,command:'node sample.cjs'},
    {kind:'visual-regression',baseline:'README.md',capture:'node capture.cjs',compare:'node compare.cjs'},
  ]};
  const root = w.paths.root;
  const scripts = {
    'sample.cjs':'require("fs").writeFileSync("marker","ok",{flag:"wx"});console.log(4)',
    'capture.cjs':'const f=require("fs");f.writeFileSync("marker","ok");f.writeFileSync(process.env.SYMPHONY_VISUAL_ACTUAL,"capture")',
    'compare.cjs':'const f=require("fs"),e=process.env;if(f.existsSync("marker")||f.readFileSync(e.SYMPHONY_VISUAL_ACTUAL,"utf8")!=="capture"||!f.readFileSync(e.SYMPHONY_VISUAL_BASELINE,"utf8").includes("test repo"))process.exit(1)',
  };
  for(const [name,script] of Object.entries(scripts)) writeFileSync(join(root,name),script);
  const result = await evaluateAcceptance({paths:w.paths,config,store,taskSet:'pilot',
    task:{id:'G01',num:1,title:'test',phase:'a',order:1,meta:{}},spec:{version:2,criteria:[criterion]},
    revision:worktreeRevision(root,scope.exclude)!,changedFiles:()=>[],runVerify:()=>{throw new Error('live checkout');}});
  assert.ok(result.decision.accepted,JSON.stringify(result.results));
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM pilot_attempts WHERE status='passed'").get()?.n,6);
  assert.ok(completeApprovalEvidence(criterion,result.results,w.paths));
  const before=readdirSync(w.layout.evidence);
  const baseline=join(w.controller.root,'README.md');
  const original=readFileSync(baseline);
  writeFileSync(baseline,'drifted reference');
  assert.equal(completeApprovalEvidence(criterion,result.results,w.paths),false);
  assert.deepEqual(readdirSync(w.layout.evidence),before);
  writeFileSync(baseline,original);
  const image = result.results.flatMap(r=>r.evidence).find(e=>e.kind==='image')!;
  unlinkSync(join(w.layout.evidence,image.sha256!));
  assert.equal(completeApprovalEvidence(criterion,result.results,w.paths),false);
  assert.equal(existsSync(join(root,'marker')),false);
});

test('a crash after artifact publication cannot produce an incomplete success receipt', async t => {
  const {w,store,scope} = setup(t);
  const {runCheck,verifyAttempt} = await import('../src/pilot/snapshot.js');
  const command = 'node -e "console.log(123)"';
  const interrupted = await runCheck(w.paths,command,10000,{...scope,beforeReceipt(){throw new Error('simulated crash');}});
  assert.equal(interrupted.code,null);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM pilot_attempts WHERE status='passed'").get()?.n,0);
  const result = await runCheck(w.paths,command,10000,scope);
  assert.ok(result.attempt && verifyAttempt(w,result.attempt));
  assert.ok(result.artifacts?.log);
  const file = join(w.layout.evidence,result.artifacts.log);
  assert.ok(existsSync(file));
  unlinkSync(file);
  assert.equal(verifyAttempt(w,result.attempt),false);
});
