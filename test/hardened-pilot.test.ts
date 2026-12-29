import { test } from 'node:test';
import { spawnSync,execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { generateKeyPairSync,randomBytes,sign } from 'node:crypto';
import { join } from 'node:path';
import { homedir,tmpdir } from 'node:os';
import { mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync,existsSync } from 'node:fs';
import { digest } from '../src/pilot/evidence.js';
import { operatorMessage,type DecisionTarget } from '../src/pilot/operator.js';
import { resolvePaths } from '../src/paths.js';
import { openStore } from '../src/store/index.js';
import { writePilotProject } from './helpers.js';

test('Windows isolated pilot requires separate signatures on the contract and exact candidate and restricts all dispatch',
  {skip:process.platform!=='win32',timeout:180000},t=>{
  const make=(dir:string)=>mkdtempSync(join(realpathSync.native(dir),'symphony-signed-'));
  const root=make(tmpdir()),authority=make(tmpdir()),dir=make(process.env.SYMPHONY_TEST_DURABLE_PARENT??homedir());
  t.after(()=>{for(const path of [root,authority,dir]) if(realpathSync.native(path)===path)rmSync(path,{recursive:true});});
  writePilotProject(root);
  const paths=resolvePaths(root,{docs:'plan',workspacesDir:dir});
  const registry=join(authority,'keys.json'),proof=join(authority,'decision.json');
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  writeFileSync(registry,JSON.stringify({owner:publicKey.export({type:'spki',format:'pem'})}));
  const signTarget=(target:DecisionTarget)=>{
    const payload={...target,issued:Date.now(),expires:Date.now()+300000,nonce:randomBytes(16).toString('hex')};
    writeFileSync(proof,JSON.stringify({payload,signature:sign(null,operatorMessage(payload),privateKey).toString('base64')}));
  };
  const fixtures=join(authority,'fixtures');mkdirSync(fixtures);
  for(const [kind,result] of Object.entries({
    gap_analysis:{decision:'goals_met',rationale:'Tested',goalStatuses:[{id:'G01',status:'met',evidence:'greet.cjs',remaining:''}],gaps:[],lookahead:[]},
    code_review:{verdict:'clean',summary:'Reviewed',newFindings:[]},goal_stop_audit:{verdict:'APPROVED',feedback:'Good',coverage:[{ref:'G01/answer',observation:'Returned 42',challenge:'Mutant returned zero'}]},
  })){
    const text=JSON.stringify(result);
    writeFileSync(join(fixtures,'default.'+kind+'.jsonl'),[
      {type:'assistant',message:{content:[{type:'text',text}]}},
      {type:'result',subtype:'success',result:text,is_error:false,total_cost_usd:0},
    ].map(x=>JSON.stringify(x)).join('\n')+'\n');
  }
  const gates={version:2,criteria:[{id:'check',text:'Inspect',blocking:true,gates:[{kind:'human',approver:'owner'}]}]};
  const goals='# Goals\n## Goals\n### G01 [must] Greet\nReturn 42.\n\n\x60\x60\x60symphony-acceptance\n'+JSON.stringify(gates)+'\n\x60\x60\x60\n';
  writeFileSync(paths.goals,goals);
  writeFileSync(join(paths.docs,'GOALS.contract.json'),JSON.stringify({version:1,goalsSha256:digest(goals),
    scenarios:[{scopeId:'G01',scenarioId:'answer',source:'Return 42.',actor:'caller',setup:'installed',
      action:'call greet',expected:'42',nearMiss:'0',platforms:['win32'],evidence:'json',owner:'owner',
      checkId:'greet.result',example:'greet()',criterionIds:['check']}],nonGoals:[],ambiguities:[]}));
  writeFileSync(paths.rootConfig,readFileSync(paths.rootConfig,'utf8').replace('trusted_local','windows_appcontainer')
    .replace('node --test','node check.cjs')+'\npaths: {workspacesDir: '+JSON.stringify(dir)+'}\n');
  const canary=join(authority,'untouched');
  writeFileSync(canary,'original');
  const probe='const fs=require("node:fs");try{fs.writeFileSync('+JSON.stringify(canary)+',"bad");process.exit(9)}catch{}'+
    'if(process.env.SYMPHONY_OPERATOR_KEYS||fs.existsSync(".git"))process.exit(9);';
  writeFileSync(join(root,'check.cjs'),probe);
  writeFileSync(join(root,'greet.cjs'),probe+'exports.greet=()=>42;');
  execFileSync('git',['-C',root,'add','-A']);
  execFileSync('git',['-C',root,'commit','-qm','isolated']);
  const cli=(...args:string[])=>{
    const p=spawnSync(process.execPath,['dist/cli.js',...args,'--set','pilot','--root',root],{timeout:90000,
      env:{...process.env,SYMPHONY_OPERATOR_KEYS:registry,SYMPHONY_FAKE_FIXTURES:fixtures},encoding:'utf8',windowsHide:true});
    assert.ifError(p.error);
    return {code:p.status,out:p.stdout+'\n'+p.stderr};
  };
  const checked=cli('contract','check');
  assert.equal(checked.code,0,checked.out);
  const oldKeys=readFileSync(registry);
  writeFileSync(registry,'{}');
  assert.notEqual(cli('contract','check').code,0);
  writeFileSync(registry,oldKeys);
  const hash=checked.out.match(/Checked digest ([a-f0-9]{64})/)?.[1]!;
  const repo=checked.out.match(/Repository ([a-f0-9]{64})/)?.[1]!;
  assert.ok(hash&&repo,checked.out);
  const ratify=['contract','ratify','--digest',hash,'--by','owner'];
  assert.notEqual(cli(...ratify).code,0);
  signTarget({repo,taskSet:'pilot',purpose:'ratify',workspace:'unbound',scope:'contract',criterion:'v1',digest:hash,principal:'owner'});
  const accepted=cli(...ratify,'--decision-file',proof);
  assert.equal(accepted.code,0,accepted.out);
  assert.notEqual(cli(...ratify,'--decision-file',proof).code,0);
  const run=cli('run','--foreground');
  if(run.code!==0){
    const db=openStore(paths);
    try {run.out+=JSON.stringify(db.db.prepare('SELECT message FROM events ORDER BY id DESC LIMIT 5').all());}
    finally{db.close();}
  }
  assert.equal(run.code,0,run.out);
  const status=cli('status');
  const target=status.out.match(/--digest ([a-f0-9]{64})/)?.[1]!;
  assert.ok(target,status.out);
  const store=openStore(paths);
  try{
    const workspace=store.getWorkspace('pilot')!.id;
    const approve=['approve','G01','check','--by','owner','--digest',target];
    assert.notEqual(cli(...approve).code,0);
    signTarget({repo,workspace,taskSet:'pilot',purpose:'approve',scope:'G01',criterion:'check',digest:target,principal:'owner'});
        const replacement=generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'});
        writeFileSync(registry,JSON.stringify({owner:replacement}));
        assert.notEqual(cli(...approve,'--decision-file',proof).code,0);
        writeFileSync(registry,oldKeys);
    const success=cli(...approve,'--decision-file',proof);
    assert.equal(success.code,0,success.out);
    assert.equal(cli('run','--foreground').code,0);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM operator_decisions').get()?.n,2);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM sessions').get()?.n,3);
    assert.equal(readFileSync(canary,'utf8'),'original');
    assert.equal(existsSync(join(root,'approval')),false);
  }finally{store.close();}
});
