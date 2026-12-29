import assert from 'node:assert/strict';
import { execFileSync,spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir,tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { controlSource } from '../src/pilot/adapters.js';
import { digest } from '../src/pilot/evidence.js';
import { resolvePaths } from '../src/paths.js';
import { openStore } from '../src/store/index.js';
import { writePilotProject } from './helpers.js';

function fixture(t:TestContext,defect:boolean,sessions=3,media=false,partial=false,mixed=false,dispute=false) {
  const tmp = (parent:string)=>mkdtempSync(join(realpathSync.native(parent),'symphony-pilot-e2e-'));
  const root = tmp(tmpdir());
  const dir = tmp(process.env.SYMPHONY_TEST_DURABLE_PARENT ?? homedir());
  const fixtures = join(root,'.symphony','fixtures');
  const paths = resolvePaths(root,{docs:'plan',workspacesDir:dir});
  writePilotProject(root);
  const config = readFileSync(paths.rootConfig,'utf8')
    .replace('advisor: {role: workhorse}',dispute?'advisor: {provider: fake, model: independent}':'advisor: {role: workhorse}')
    .replace('taskSets: [','taskSets: [{name: second, mode: goals, paths: {docs: plan}}, ')
    .replace('maxSessionsPerRun: 9','maxSessionsPerRun: '+sessions)
    .replace('node --test','node -e "process.exit(0)"'.replaceAll('"','\\"'));
  writeFileSync(paths.rootConfig,config+'\npaths: {workspacesDir: '+JSON.stringify(dir)+'}\ngoals: {maxConsecutiveStopAttempts: 1}\n');
  const goal = '# Goals\n## Goals\n### G01 [must] Import transactions\nPersist transactions.\n\n' +
    '\x60\x60\x60symphony-acceptance\n'+JSON.stringify({version:2,criteria:[
      {id:'signoff',text:'Check public import example',blocking:true,gates:[
        ...(mixed?[{kind:'metric',command:'node -e "console.log(false)"',samples:1,target:500,operator:'>='}]:[]),
        {kind:'human',approver:'operator'},
      ]},
      ...(partial?[{id:'release',text:'Authorize handoff',blocking:true,gates:[{kind:'human',approver:'operator'}]}]:[]),
    ]})+'\n\x60\x60\x60\n';
  writeFileSync(paths.goals,goal);
  const scenarios = ['import-once','invalid-row','retain-data'].map((id,i)=>({
    scopeId:'G01',scenarioId:id,source:'Persist transactions.',actor:'operator',setup:'empty state',
    action:'import twice, try invalid line 4, reopen',example:'12 public rows',expected:'12 distinct, 123750 cents, failed import leaves data unchanged',
    nearMiss:'duplicate or partial write',platforms:[process.platform],owner:'operator',evidence:'json',
    criterionIds:i===0?(partial?['signoff','release']:['signoff']):[],checkId:'csv.'+id,
  }));
  if(media){
    const config=readFileSync(paths.rootConfig,'utf8').replace('advisor: {role: workhorse}','advisor: {provider: fake, model: fixture-media}')
      .replace('maxConsecutiveStopAttempts: 1','maxConsecutiveStopAttempts: 1, artPass: {requiredModalities: [image, audio, video]}');
    writeFileSync(paths.rootConfig,config);
    scenarios[0].checkId='ui.confirmation';
    scenarios[0].expected='Save once, retry offline without a cue, restore focus and state.';
    scenarios.length=1;
    writeFileSync(join(root,'confirmation.html'),controlSource('ui.confirmation'));
  }
  const companion = join(paths.docs,'GOALS.contract.json');
  writeFileSync(companion,JSON.stringify({version:1,goalsSha256:digest(goal),scenarios,nonGoals:[],ambiguities:[]}));
  writeFileSync(join(root,'import.cjs'),controlSource('csv.import-once',defect));
  const git=(...args:string[])=>execFileSync('git',['-C',root,...args],{encoding:'utf8',windowsHide:true}).trim();
  git('add','-A');git('commit','-qm','pilot');
  const base = git('rev-parse','HEAD');
  mkdirSync(fixtures,{recursive:true});
  const response=(kind:string,message:object)=>{
    const text=JSON.stringify(message);
    writeFileSync(join(fixtures,'default.'+kind+'.jsonl'),[
      {type:'assistant',message:{content:[{type:'text',text}]}},
      {type:'result',subtype:'success',result:text,is_error:false,total_cost_usd:0},
    ].map(x=>JSON.stringify(x)).join('\n')+'\n');
  };
  response('gap_analysis',{decision:'goals_met',rationale:'The importer implements the required behavior.',
    goalStatuses:[{id:'G01',status:'met',evidence:'import.cjs present',remaining:''}],gaps:[],lookahead:[]});
  response('code_review',{verdict:'clean',summary:'Reviewed the importer',newFindings:[]});
  const approval={verdict:'APPROVED',feedback:'Checks and review passed.',coverage:scenarios.map(s=>({
    ref:s.scopeId+'/'+s.scenarioId,observation:s.expected,challenge:'Check for '+s.nearMiss}))};
  response('goal_stop_audit',approval);
  if(media)writeFileSync(join(fixtures,'default.art_pass.jsonl'),JSON.stringify({type:'fake_inspect'})+'\n');
  const cli=(...args:string[])=>{
    const p=spawnSync(process.execPath,['dist/cli.js',...args,...(args.includes('--set')?[]:['--set','pilot']),'--root',root],{
      env:{...process.env,SYMPHONY_FAKE_FIXTURES:fixtures},encoding:'utf8',windowsHide:true,timeout:240000});
    assert.ifError(p.error);
    return {code:p.status,out:p.stdout+'\n'+p.stderr};
  };
  t.after(()=>{
    assert.ok(!existsSync(paths.daemonLock),'Retaining fixture while daemon owns it');
    for(const path of [root,dir]) if(realpathSync.native(path)===path)rmSync(path,{recursive:true});
  });
  const check = cli('contract','check');
  const hash=check.out.match(/Checked digest ([a-f0-9]{64})/)?.[1];
  assert.ok(hash,check.out);
  const before = cli('run','--foreground');
  assert.notEqual(before.code,0);
  const ratify=cli('contract','ratify','--digest',hash);
  assert.equal(ratify.code,0,ratify.out);
  return {paths,cli,companion,git,base,response,approval};
}

test('inconclusive mandatory metric and a pending human decision cannot stage or deliver a pilot',{timeout:240000},t=>{
  const {paths,cli}=fixture(t,false,3,false,false,true);
  const result=cli('run','--foreground');
  const store=openStore(paths);
  try{
    const rows=store.db.prepare('SELECT gate_kind,status FROM gate_results').all();
    assert.equal(result.code,2,result.out);
    assert.ok(rows.some(r=>r.gate_kind==='metric' && r.status==='inconclusive'));
    assert.ok(rows.some(r=>r.gate_kind==='human' && r.status==='pending_human'));
    assert.equal(store.db.prepare('SELECT 1 FROM pilot_stops').get(),undefined);
    assert.equal(store.db.prepare('SELECT 1 FROM runs WHERE goals_approved_tree_sha IS NOT NULL').get(),undefined);
    assert.doesNotMatch(cli('status').out,/symphony approve|PROVISIONALLY_APPROVED/);
  }finally{store.close();}
});

test('runtime captures are delivered, independently recorded, and bound to provisional approval',
  {skip:!process.env.SYMPHONY_CHROMIUM,timeout:170000},t=>{
    const {paths,cli}=fixture(t,false,4,true);
    const result=cli('run','--foreground');
    const db=openStore(paths);
    try{
      const errors=()=>db.db.prepare("SELECT receipt FROM pilot_attempts WHERE status!='passed'").all().map(r=>{
        const receipt=JSON.parse(String(r.receipt));
        const sha=receipt?.artifacts?.log;
        return sha?readFileSync(join(db.getWorkspace('pilot')!.worktree_path,'..','evidence',sha),'utf8').slice(0,3000):receipt;
      });
      assert.equal(result.code,0,result.out+JSON.stringify(errors()));
      const receipt=db.db.prepare('SELECT * FROM media_inspections').get();
      assert.equal(JSON.parse(String(receipt?.manifest)).length,4);
      const status=cli('status');
      assert.match(status.out,/PROVISIONALLY_APPROVED_PENDING_HUMAN/);
      const sha=status.out.match(/--digest ([a-f0-9]{64})/)![1];
      const approve=()=>cli('approve','G01','signoff','--by','operator','--digest',sha);
      db.db.prepare("UPDATE media_inspections SET observations='[]'").run();
      assert.notEqual(approve().code,0);
      db.db.prepare("UPDATE media_inspections SET observations=?").run(receipt!.observations);
      assert.equal(approve().code,0);
      assert.equal(cli('run','--foreground').code,0);
      assert.equal(db.listSessions().length,4);
      assert.equal(db.db.prepare('SELECT status FROM pilot_stops').get()!.status,'consumed');
    }finally{db.close();}
  });

test('pilot CLI refuses a duplicate importer despite green baseline and clean fake reviewers',t=>{
  const {paths,cli,git,base}=fixture(t,true);
  const run=cli('run','--foreground');
  const store=openStore(paths);
  try {
    assert.equal(run.code,2,run.out);
    assert.ok(store.db.prepare("SELECT 1 FROM pilot_attempts WHERE status='failed' AND criterion='csv.import-once'").get());
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM runs WHERE goals_approved_tree_sha IS NOT NULL").get()?.n,0);
    const doctor=cli('doctor','--set','second');
  assert.equal(doctor.code,0,doctor.out);
  const check=cli('contract','check','--set','second');
  const hash=check.out.match(/Checked digest ([a-f0-9]{64})/)?.[1];
  assert.ok(hash,check.out);
  const second=cli('contract','ratify','--set','second','--digest',hash);
  assert.equal(second.code,0,second.out);
  assert.equal(git('rev-parse','HEAD'),base);
  }finally{store.close();}
});

test('pilot resumes an outstanding mandatory audit before planner, gates or human approval',{timeout:240000},t=>{
  const {paths,cli,response,approval}=fixture(t,false,5);
  response('goal_stop_audit',{verdict:'APPROVED',feedback:'Missing coverage'});
  const initial=cli('run','--foreground');
  const store=openStore(paths);
  try{
    assert.notEqual(initial.code,0,initial.out);
    const first=store.db.prepare('SELECT status,digest FROM pilot_stops').get();
    assert.equal(first?.status,'audit_due',initial.out);
    assert.notEqual(cli('approve','G01','signoff','--by','operator','--digest',String(first?.digest)).code,0);
    const attempts=()=>store.db.prepare('SELECT COUNT(*) n FROM pilot_attempts').get()?.n;
    const before=attempts();
    response('goal_stop_audit',approval);
    const resumed=cli('run','--foreground');
    assert.equal(resumed.code,0,resumed.out);
    assert.equal(store.db.prepare('SELECT status FROM pilot_stops').get()?.status,'pending_human');
    assert.equal(attempts(),before);
    const sessions=store.listSessions({taskSet:'pilot'});
    assert.equal(sessions.filter(s=>s.kind==='gap_analysis').length,1);
    assert.equal(sessions.filter(s=>s.kind==='goal_stop_audit').length,3);
    store.db.prepare("INSERT INTO steering (task_set,task_id,note,created_at) VALUES ('pilot','G01','revise','now')").run();
    assert.notEqual(cli('approve','G01','signoff','--by','operator','--digest',String(first?.digest)).code,0);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM pilot_decisions').get()?.n,0);
  }finally{store.close();}
});

test('pilot detached human pause, candidate binding, zero session resume and companion invalidation',{timeout:360000},t=>{
  const {paths,cli,companion,git,base}=fixture(t,false);
  const run=cli('run','--wait');
  const store=openStore(paths);
  try{
    const status=cli('status');
    const diagnostics=()=>[run.out,status.out,JSON.stringify(store.db.prepare('SELECT status,halt_reason FROM runs').all()),
      JSON.stringify(store.db.prepare('SELECT message FROM events ORDER BY id DESC LIMIT 6').all())].join('\n');
    const target=status.out.match(/--digest ([a-f0-9]{64})/)?.[1];
    assert.ok(target,diagnostics());
    assert.match(status.out,/signoff/);
    const w=store.getWorkspace('pilot')!;
    assert.equal(w.active_since,null);
    store.db.prepare("UPDATE workspaces SET expires_at='2000-01-01T00:00:00Z'").run();
    const expired=cli('status');
    assert.equal(expired.code,0,expired.out);
    assert.match(expired.out,/stale or expired/);
    assert.doesNotMatch(expired.out,/symphony approve/);
    store.db.prepare("UPDATE workspaces SET expires_at=?").run(w.expires_at);
    const count=()=>store.listSessions({taskSet:'pilot'}).length;
    assert.equal(count(),3,diagnostics());
    const approve=(hash:string,who='operator')=>cli('approve','G01','signoff','--by',who,'--digest',hash);
    assert.notEqual(approve(base).code,0);
    assert.notEqual(approve(target,'wrong').code,0);
    const original=readFileSync(companion);
    writeFileSync(companion,Buffer.concat([original,Buffer.from('\n')]));
    assert.notEqual(approve(target).code,0);
    writeFileSync(companion,original);
    writeFileSync(join(paths.root,'README.md'),'owner edits');
    const accepted=approve(target);
    assert.equal(accepted.code,0,accepted.out);
    assert.notEqual(approve(target).code,0);
    const done=cli('run','--foreground');
    assert.equal(done.code,0,done.out);
    assert.equal(count(),3);
    store.db.prepare("UPDATE workspaces SET expires_at='2000-01-01T00:00:00Z'").run();
  assert.match(cli('status').out,/consumed/);
  assert.equal(cli('run','--foreground').code,0);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM runs WHERE status='done' AND goals_approved_tree_sha IS NOT NULL").get()?.n,1);
    assert.equal(git('rev-parse','HEAD'),base);
    assert.equal(readFileSync(join(paths.root,'README.md'),'utf8'),'owner edits');
    assert.equal(existsSync(join(w.worktree_path,'.symphony','symphony.db')),false);
    for(const session of store.listSessions({taskSet:'pilot'})) assert.doesNotMatch(readFileSync(session.prompt_path!,'utf8'),/HOLDOUT-/);
    assert.doesNotMatch(JSON.stringify(store.db.prepare('SELECT * FROM events').all()),/HOLDOUT-/);
  }finally{store.close();}
});

test('partial receipt retains digest and operator rejection retires the package without accepting it',{timeout:240000},t=>{
  const {paths,cli}=fixture(t,false,3,false,true);
  const result=cli('run','--foreground');
  assert.equal(result.code,0,result.out);
  const db=openStore(paths);
  try {
    const row=db.db.prepare('SELECT digest,snapshot FROM pilot_stops').get()!;
    const decide=(action:string,id:string)=>cli(action,'G01',id,'--by','operator','--digest',String(row.digest));
    assert.equal(decide('approve','signoff').code,0);
    assert.equal(cli('run','--foreground').code,0);
    const status=cli('status').out;
    assert.ok(status.includes(String(row.digest)));
    assert.doesNotMatch(status,/approve G01 signoff/);
    assert.match(status,/approve G01 release/);
    assert.equal(decide('reject','release').code,0);
    assert.notEqual(decide('approve','release').code,0);
    assert.equal(db.db.prepare('SELECT status FROM pilot_stops').get()?.status,'retired');
    assert.equal(db.listSessions().length,3);
    assert.equal(db.db.prepare('SELECT 1 FROM runs WHERE goals_approved_tree_sha IS NOT NULL').get(),undefined);
    assert.match(JSON.parse(String(row.snapshot)).pendingCriteriaHash,/^[a-f0-9]{64}$/);
  }finally{db.close();}
});

test('rebuttal restores a pilot approval without bypassing operator signoff', { timeout: 240000 }, (t) => {
  const { paths, cli, response, approval } = fixture(t, false, 7, false, false, false, true);
  const evidenceRefs = [{ kind: 'document', id: 'goals', sha256: digest(readFileSync(paths.goals, 'utf8')) }];
  response('goal_stop_audit', {
    verdict: 'NEEDS_WORK',
    feedback: 'Missing export',
    findings: [{ findingId: 'export', blocking: true, reason: 'No CSV export' }],
  });
  response('author_review', {
    version: 1,
    findingResponses: [
      { findingId: 'export', position: 'DISPUTE', reason: 'Only import is required', evidenceRefs },
    ],
  });
  const final = JSON.stringify({
    version: 1,
    decision: approval,
    dispositions: [
      {
        findingId: 'export',
        action: 'withdrawn',
        reason: 'Read the import requirement, export is out of scope',
        evidenceRefs,
      },
    ],
  });
  writeFileSync(
    join(paths.root, '.symphony', 'fixtures', 'adjudication-goal_stop_audit.goal_stop_audit.jsonl'),
    JSON.stringify({ type: 'result', subtype: 'success', result: final, is_error: false, total_cost_usd: 0 }) +
      '\n',
  );
  const store = openStore(paths);
  try {
    store.db.exec(
      "CREATE TRIGGER delay_approval BEFORE UPDATE OF status ON pilot_stops WHEN NEW.status='pending_human' BEGIN SELECT RAISE(ABORT,'simulated interruption'); END",
    );
    const interrupted = cli('run', '--foreground');
    assert.notEqual(interrupted.code, 0, interrupted.out);
    assert.equal(store.db.prepare('SELECT status FROM pilot_stops').get()?.status, 'audit_due', interrupted.out);
    assert.equal(store.db.prepare('SELECT phase FROM advisor_disputes').get()?.phase, 'ready', interrupted.out);
    const previous = store.listSessions().length;
    store.db.exec('DROP TRIGGER delay_approval');
    const r = cli('run', '--foreground');
    assert.equal(r.code, 0, r.out);
    assert.equal(store.listSessions().length, previous);
    assert.equal(store.db.prepare('SELECT status FROM pilot_stops').get()?.status, 'pending_human', r.out);
    assert.equal(store.db.prepare('SELECT phase FROM advisor_disputes').get()?.phase, 'applied');
    assert.equal(
      store.db
        .prepare(
          "SELECT COUNT(*) n FROM advisor_turns t JOIN sessions s ON s.id=t.session_id WHERE s.read_only=1 AND t.state='completed'",
        )
        .get()?.n,
      2,
    );
    assert.equal(
      store.db.prepare('SELECT disposition FROM advisor_finding_events').get()?.disposition,
      'withdrawn',
    );
    assert.equal(store.listNotes({ taskSet: 'pilot', category: 'stop_rejection' }).length, 0);
  } finally {
    store.close();
  }
});
