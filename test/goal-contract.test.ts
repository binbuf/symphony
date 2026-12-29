import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { digest } from '../src/pilot/evidence.js';
import { resolvePaths } from '../src/paths.js';
import { openStore } from '../src/store/index.js';
import { writePilotProject } from './helpers.js';

function fixture(t:TestContext) {
  const tmp = (parent:string)=>mkdtempSync(join(realpathSync.native(parent),'symphony-contract-'));
  const root = tmp(tmpdir());
  const dir = tmp(process.env.SYMPHONY_TEST_DURABLE_PARENT ?? homedir());
  t.after(()=>{for(const path of [root,dir]) if(realpathSync.native(path)===path) rmSync(path,{recursive:true});});
  writePilotProject(root);
  const paths = resolvePaths(root,{docs:'plan',workspacesDir:dir});
  const file = paths.rootConfig;
  writeFileSync(file,readFileSync(file,'utf8')+'\npaths: {workspacesDir: '+JSON.stringify(dir)+'}\n');
  const config = loadConfig(paths).config;
  const goals = '# Goals\n## Goals\n### G01 [must] Import transactions\nPersist transactions.\n';
  writeFileSync(paths.goals,goals);
  const scenario = {scopeId:'G01',scenarioId:'import-once',source:'Persist transactions.',actor:'operator',
    setup:'empty state',action:'import CSV twice and reopen',expected:'12 distinct records, 123750 cents',
    nearMiss:'append duplicates',platforms:[String(process.platform)],evidence:'json',owner:'operator',
    checkId:'csv.import-once',example:'12 rows in input.csv',criterionIds:[] as string[]};
  const contract = {version:1,goalsSha256:digest(goals),scenarios:[scenario],nonGoals:[],ambiguities:[]};
  const companion = join(paths.docs,'GOALS.contract.json');
  const save = ()=>writeFileSync(companion,JSON.stringify(contract));
  save();
  const run = (...args:string[])=>main([...args,'--set','pilot','--root',root]);
  return {root,paths,config,contract,companion,scenario,save,run};
}

test('structural coverage rejects missing, duplicate, stale, weak and orphaned obligations without side effects',async t=>{
  const {paths,config,contract,save,scenario} = fixture(t);
  const {loadContract} = await import('../src/goals/contract.js');
  const load = ()=>loadContract(paths,config);
  assert.equal(load().scenarios.length,1);
  contract.scenarios.push({...scenario});save();
  assert.throws(load,/duplicate/i);
  contract.scenarios.pop();
  scenario.scopeId='G99';save();
  assert.throws(load,/unknown|orphan/i);
  scenario.scopeId='G01';scenario.platforms=['missing'];save();
  assert.throws(load,/platform/i);
  scenario.platforms=[process.platform];scenario.checkId='always-green';save();
  assert.throws(load,/unsupported|registry/i);
  scenario.checkId='csv.import-once';scenario.criterionIds=['missing'];save();
  assert.throws(load,/criterion/i);
  writeFileSync(paths.goals,'# Goals\n## Goals\n### G01 [must] Greet\nReturn 42.\n');
  assert.throws(load,/stale/i);
  contract.goalsSha256=digest(readFileSync(paths.goals));contract.scenarios=[];save();
  assert.throws(load,/uncovered/i);
  assert.equal(existsSync(paths.db),false);
});

test('built CLI checks current obligations and requires an explicit named ratification',t=>{
  const {root,paths,companion} = fixture(t);
  const cli = (...args:string[])=>spawnSync(process.execPath,['dist/cli.js',...args,'--root',root,'--set','pilot'],
    {encoding:'utf8',timeout:20000,windowsHide:true});
  const brief=cli('brief','--mode','goals');
  assert.equal(brief.status,0,brief.stderr);
  assert.match(brief.stdout,/GOALS.contract.json/);
  assert.equal(existsSync(paths.db),false);
  const checked=cli('contract','check');
  assert.equal(checked.status,0,checked.stderr);
  const hash=checked.stdout.match(/Checked digest ([a-f0-9]{64})/)?.[1];
  assert.ok(hash);
  assert.equal(cli('contract','ratify').status,4);
  const ratified=cli('contract','ratify','--digest',hash);
  assert.equal(ratified.status,0,ratified.stderr);
  writeFileSync(companion,readFileSync(companion,'utf8')+' ');
  assert.equal(cli('contract','ratify','--digest',hash).status,4);
});

test('calibration requires a specific assertion and observation, never a generic failure', async ()=>{
  const {sensitive} = await import('../src/pilot/adapters.js');
  const good={code:0,output:'{"assertion":"csv.import-once","observed":"12/12/123750"}'};
  const bad={code:7,output:'{"assertion":"csv.import-once","observed":"24/12/247500"}'};
  assert.ok(sensitive('csv.import-once',good,bad));
  for(const negative of [good,{...bad,code:null},{...bad,output:'crash'},
      {...bad,output:bad.output.replace('csv.import-once','other')},{...bad,output:good.output}])
    assert.equal(sensitive('csv.import-once',good,negative),false);
});

test('contract check and ratify bind exact goals, binary references, policy and controls without providers',async t=>{
  const {paths,run,companion,scenario,contract,save} = fixture(t);
  for(const key of ['invalid-row','retain-data'])contract.scenarios.push({...scenario,scenarioId:key,checkId:'csv.'+key});
  save();
  mkdirSync(paths.designDir,{recursive:true});
  const reference = join(paths.designDir,'reference.bin');
  writeFileSync(reference,Buffer.from([0,1,255]));
  assert.equal(await run('contract','check'),0);
  const store = openStore(paths);
  try{
    const revision = store.db.prepare('SELECT digest,manifest FROM pilot_contracts WHERE task_set=?').get('pilot')!;
    const hash = String(revision.digest);
    assert.match(hash,/^[0-9a-f]{64}$/);
    assert.doesNotMatch(String(revision.manifest),/HOLDOUT-/);
    const ratify = (value=hash)=>run('contract','ratify','--digest',value);
    await assert.rejects(ratify('0'.repeat(64)),/stale|digest/);
    writeFileSync(reference,Buffer.from([0,2,255]));
    await assert.rejects(ratify(),/stale|digest/);
    writeFileSync(reference,Buffer.from([0,1,255]));
    writeFileSync(companion,JSON.stringify(contract)+'\n');
    await assert.rejects(ratify(),/stale|digest/);
    save();
    await assert.rejects(run('contract','ratify','--digest',hash,'--budget','0.5'),/stale|digest/);
    assert.equal(await ratify(),0);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM pilot_ratifications').get()?.n,1);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM sessions').get()?.n,0);
    assert.equal(store.getWorkspace('pilot'),undefined);
  }finally{store.close();}
});

test('synthetic media transport cannot replace a named blocking human inspection',async t=>{
  const {paths,config,scenario,save,contract}=fixture(t);
  const {loadContract}=await import('../src/goals/contract.js');
  scenario.checkId='ui.confirmation';save();
  config.goals.artPass.requiredModalities=['image','audio','video'];
  assert.throws(()=>loadContract(paths,config),/human gate/);
  const optional=readFileSync(paths.goals,'utf8').replace('[must]','[should]');
  writeFileSync(paths.goals,optional);
  contract.goalsSha256=digest(optional);
  save();
  assert.throws(()=>loadContract(paths,config),/must goal|mandatory|must.*goal/i);
});
