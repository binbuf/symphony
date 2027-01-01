import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import React from 'react';
import { render } from 'ink-testing-library';
import { main as cliMain } from '../src/cli.js';
import { approveCommand, briefCommand, goalsCommand, initCommand, statusCommand, steerCommand } from '../src/commands.js';
import { loadConfig, type CliOverrides } from '../src/config.js';
import { reconcileOrphans, runDaemon } from '../src/daemon/index.js';
import { runDoctor } from '../src/doctor.js';
import { commitTreeRevision, createCheckpoint, snapshotProtectedDocs, worktreeRevision } from '../src/git.js';
import { buildDesignManifest, loadGoalsDoc, resolveProtectedPaths, runGoalLoop } from '../src/goals/index.js';
import { reviewedDelivery } from '../src/goals/progress.js';
import { lintDocs } from '../src/lint.js';
import { createLogger } from '../src/logger.js';
import { resolvePaths } from '../src/paths.js';
import { runRalphLoop } from '../src/ralph/index.js';
import { openMemoryStore, openStore } from '../src/store/index.js';
import { App } from '../src/tui/app.js';
import { gitRepo, tempDir, writeFakeFixture, writeRoadmapTask } from './helpers.js';

const NODE_PASS = `${JSON.stringify(process.execPath)} -e "process.exit(0)"`;
const NODE_FAIL = `${JSON.stringify(process.execPath)} -e "process.exit(1)"`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function gitOut(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
}

function makeSilentLogger() {
  const lines: string[] = [];
  const log = {
    info: (m: string) => { lines.push(m); },
    warn: (m: string) => { lines.push(m); },
    error: (m: string) => { lines.push(m); },
    plain: (m: string) => { lines.push(m); },
    debug: (_m: string) => {},
    banner: (_title: string, _lines: string[]) => {},
  };
  return { log, lines };
}

function writeFixtureEvents(dir: string, name: string, lines: Array<Record<string, unknown> | string>): void {
  mkdirSync(join(dir, '.symphony', 'fixtures'), { recursive: true });
  const encoded = lines.map((l) => (typeof l === 'string'
    ? JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: l }] } })
    : JSON.stringify(l)));
  const lastText = lines.filter((l): l is string => typeof l === 'string').at(-1) ?? '';
  encoded.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: lastText }));
  writeFileSync(join(dir, '.symphony', 'fixtures', name), `${encoded.join('\n')}\n`);
}

function writeGoalsRepo(
  dir: string,
  opts: {
    goalsMd?: string;
    designMd?: string;
    extraConfig?: string;
    advisorEnabled?: boolean;
    verifyCommand?: string;
    requireAdvisorStopApproval?: boolean;
    requireVerificationOnStop?: boolean;
    codeReviewCadence?: string;
    artPassCadence?: string;
    maxCycles?: number;
    maxNoProgressCycles?: number;
    maxConsecutiveStopAttempts?: number;
    checkpointMode?: 'commit' | 'ref';
    plannerRole?: string;
  } = {},
): void {
  gitRepo(dir);
  mkdirSync(join(dir, 'docs', 'design'), { recursive: true });
  mkdirSync(join(dir, '.symphony'), { recursive: true });
  writeFileSync(join(dir, '.gitignore'), '.symphony/\n');
  writeFileSync(join(dir, 'docs', 'design', 'arch.md'), opts.designMd ?? '# Architecture\nKeep it clean and modular.\n');
  writeFileSync(join(dir, 'docs', 'GOALS.md'), opts.goalsMd ?? `---
designDocs:
  - docs/design
---
# Goals

## Intent
Deliver core app module.

## Goals

### G01 [must] Implement app module
Create \`src/app.ts\` exporting \`greet\`.

\`\`\`symphony-acceptance
{
  "version": 2,
  "criteria": [
    {
      "id": "src_diff",
      "text": "src/app.ts changed since baseline",
      "blocking": true,
      "gates": [{ "kind": "diff", "paths": ["src/"] }]
    }
  ]
}
\`\`\`

### G02 [should] Optional polish
Optional polish task.
`);
  execFileSync('git', ['-C', dir, 'add', '.gitignore', 'docs/']);
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'add GOALS and design docs']);

  writeFakeFixture(dir, 'code_review.code_review.jsonl', JSON.stringify({ verdict: 'clean', summary: 'Integrated changes reviewed' }));
  const advEnabled = opts.advisorEnabled ?? true;
  const reqStopAdv = opts.requireAdvisorStopApproval ?? advEnabled;
  const reqVerifyStop = opts.requireVerificationOnStop ?? true;
  const verifyCmd = opts.verifyCommand !== undefined ? opts.verifyCommand : NODE_PASS;

  writeFileSync(join(dir, '.symphony', 'symphony.config.yaml'), `execution:
  mode: goals
models:
  workhorse: { provider: fake, model: test }
  art: { provider: fake, model: test }
  escalation: { provider: fake, model: test }
  author: { provider: fake, model: test }
  advisor: { provider: fake, model: test }
advisor:
  enabled: ${advEnabled}
  preReview: ${advEnabled}
  postReview: ${advEnabled}
watch: { enabled: false }
timeoutCheck: { enabled: false }
retry:
  baseSec: 0.05
  maxSec: 0.1
verify:
  command: ${JSON.stringify(verifyCmd)}
  infer: false
  profiles:
    unit: ${JSON.stringify(NODE_PASS)}
git:
  checkpointMode: ${opts.checkpointMode ?? 'commit'}
goals:
  plannerRole: ${opts.plannerRole ?? 'author'}
  preReviewMode: auto
  maxCycles: ${opts.maxCycles ?? 10}
  maxNoProgressCycles: ${opts.maxNoProgressCycles ?? 3}
  maxConsecutiveStopAttempts: ${opts.maxConsecutiveStopAttempts ?? 2}
  requireAdvisorStopApproval: ${reqStopAdv}
  requireVerificationOnStop: ${reqVerifyStop}
  codeReview:
    enabled: ${opts.codeReviewCadence !== 'off'}
    cadence: ${opts.codeReviewCadence ?? 'every_task'}
  artPass:
    enabled: ${opts.artPassCadence !== 'off'}
    cadence: ${opts.artPassCadence ?? 'on_ui_touch'}
${opts.extraConfig ?? ''}
`);
}

function writeStandardTaskFixtures(
  dir: string,
  taskId: string,
  opts: {
    writePath?: string;
    writeContent?: string;
    extraLines?: Array<Record<string, unknown>>;
    advisorApproved?: boolean;
  } = {},
): void {
  writeFakeFixture(dir, `${taskId}.author_review.jsonl`, 'Detailed Author plan.\nAUTHOR_STATUS: SATISFIED');
  writeFakeFixture(dir, `${taskId}.advisor_pre.jsonl`, 'Plan looks solid.\nVERDICT: APPROVED');
  writeFakeFixture(dir, `${taskId}.ralph_start.jsonl`, JSON.stringify({
    recommendedRole: 'workhorse',
    brief: `Execute ${taskId}`,
    subtasks: [],
    sliceComplete: false,
  }));
  const execLines: Array<Record<string, unknown> | string> = [];
  if (opts.writePath) {
    execLines.push({ type: 'fake_write', path: opts.writePath, content: opts.writeContent ?? `export const ${taskId} = true;\n` });
  }
  if (opts.extraLines) execLines.push(...opts.extraLines);
  execLines.push(`Completed ${taskId}.\nSYMPHONY_RESULT\nstatus: done\nsummary: implemented ${taskId}\nEND_SYMPHONY_RESULT`);
  writeFixtureEvents(dir, `${taskId}.execution.jsonl`, execLines);
  writeFakeFixture(dir, `${taskId}.ralph_end.jsonl`, JSON.stringify({
    notes: [{ category: 'learning', title: `${taskId} done`, content: `Finished ${taskId}` }],
    handoff: `Completed ${taskId}`,
    sliceComplete: true,
  }));
  writeFakeFixture(dir, `${taskId}.advisor_post.jsonl`, opts.advisorApproved === false ? 'Needs fix.\nVERDICT: NEEDS_CHANGES' : 'Looks good.\nVERDICT: APPROVED');
}

test('continuity fault injection rolls back handoff, then reopens with original worker checks, steering and lookahead',async()=>{
  const dir=tempDir('symphony-restart-contract-');
  writeGoalsRepo(dir,{advisorEnabled:false,codeReviewCadence:'off',artPassCadence:'off'});
  const paths=resolvePaths(dir);
  const {config}=loadConfig(paths);
  const {log}=makeSilentLogger();
  let store=openStore(paths);
  const plan={
    decision:'next_task',rationale:'Missing behavior',
    goalStatuses:[{id:'G01',status:'unmet',remaining:'greet'},{id:'G02',status:'deferred'}],
    gaps:[{key:'app',goalIds:['G01'],summary:'No module'}],
    nextTask:{title:'Add greeting',gapKey:'app',goalIds:['G01'],selectionRationale:'First dependency',
      suggestedChecks:['unique-restart-check'],verifyProfiles:['unit'],targets:['G01/src_diff'],
      alternativesDeferred:'Defer polish',hypothesis:'New module exports greet',disproof:'Missing export',
      specMarkdown:'## Goal\nImplement\n## Scope\nModule\n## Done when\nGreeting works'},
    lookahead:[{title:'unique-follow-up',goalIds:['G02']}],
  };
  writeFakeFixture(dir,'gap_1.gap_analysis.jsonl',JSON.stringify(plan));
  writeStandardTaskFixtures(dir,'D01',{writePath:'src/app.ts'});
  const run=(id:string)=>{
    store.createRun({id,pid:process.pid,mode:'goals'});
    return runGoalLoop({paths,config,store,runId:id,taskSet:'default',log,flags:{maxTasks:1,retry:id==='resume'},
      cli:id==='resume'?{mode:'goals',maxTasks:1,timeoutMin:30}:undefined});
  };
  try{
    store.addSteering({taskId:'G01',note:'unique-restart-direction'});
    store.addSteering({taskId:'G02',note:'next-task-only'});
    store.db.exec("CREATE TEMP TRIGGER interrupt BEFORE INSERT ON goal_handoffs BEGIN SELECT RAISE(ABORT,'fault at handoff'); END;");
    await assert.rejects(run('fail'),/fault at handoff/);
    assert.equal(store.listGapAssessments().length,0);
    assert.equal(store.listTasks().length,0);
    assert.equal(store.pendingSteering('default').length,2);
    store.db.exec('DROP TRIGGER interrupt');
    const original=store.addEvent.bind(store);
    store.addEvent=(input)=>{if(input.type==='gap_analysis')throw new Error('after durable selection');return original(input);};
    await assert.rejects(run('committed'),/after durable selection/);
    store.close();
    store=openStore(paths);
    assert.deepEqual(store.pendingSteering('default').map(s=>s.task_id),['G02']);
    const assessment=store.latestGapAssessment('default')!;
    assert.equal(assessment.selected_task_id,'D01');
    assert.ok(assessment.session_id);
    assert.equal(store.getTask('D01')!.status,'pending');
    const {discardSelection,readHandoff}=await import('../src/goals/continuity.js');
    const saved=readHandoff(store,store.getTask('D01')!)!;
    assert.throws(()=>store.transaction(()=>{
      const refunded=discardSelection(store,saved,'steering changed');
      assert.deepEqual(refunded.repeat,{});
      assert.equal(refunded.reviewFixes,0);
      assert.equal(store.pendingSteering('default').length,2);
      throw Error('rollback test');
    }),/rollback test/);
    // Commit-mode crash recovery returns active work to pending with a dirty tree.
    store.updateTask('D01','default',{base_sha:saved.basis.head});
    assert.throws(()=>discardSelection(store,saved,'active'),/active work/);
    writeFileSync(join(dir,'interrupted.txt'),'work in progress');
    const res=await run('resume');
    assert.equal(res.status,'paused',res.reason);
    const sessions=store.listSessions({runId:'resume'});
    const prompt=(kind:string)=>readFileSync(sessions.find(s=>s.kind===kind)!.prompt_path!,'utf8');
    assert.match(prompt('execution'),/unique-restart-check/);
    assert.match(prompt('execution'),/unique-restart-direction/);
    assert.match(prompt('gap_analysis'),/unique-follow-up/);
    assert.equal(store.getTask('D01')?.status,'done');
    assert.equal(store.listTasks().length,1);
    const {resetCommand}=await import('../src/commands.js');
    assert.equal(resetCommand(paths,'D01',{revert:false,log}),0);
    assert.equal(store.nextDynamicTaskId(),'D01');
    assert.equal(store.db.prepare('SELECT 1 FROM goal_handoffs').get(),undefined);
    const reopened=store.addEvent.bind(store);
    store.addEvent=(input)=>{if(input.type==='gap_analysis')throw new Error('reselected');return reopened(input);};
    await assert.rejects(run('after-reset'),/reselected/);
    assert.equal(store.latestGapAssessment()!.selected_task_id,'D01');
    assert.ok(readHandoff(store,store.getTask('D01')!));
  }finally{store.close();}
});

// ── 1. Full Multi-Cycle E2E: Gap -> D01 -> Code Review (1 high) -> D02 fix -> Clean -> GOALS_MET -> Stop Audit ──
test('full multi-cycle goals run: Gap -> D01 -> CodeReview finding -> D02 fix -> Clean -> GOALS_MET -> Stop Audit APPROVED', async () => {
  const dir = tempDir('symphony-goals-e2e-');
  writeGoalsRepo(dir);

  // Gap 1: synthesizes D01 (includes an UNTRUSTED symphony-acceptance block in specMarkdown with a failing command to prove harness ignores LLM acceptance blocks!)
  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'next_task',
    rationale: 'Implement core src/app.ts to satisfy G01',
    goalStatuses: [
      { id: 'G01', status: 'unmet', evidence: 'src/app.ts missing', remaining: 'create src/app.ts' },
      { id: 'G02', status: 'deferred', evidence: 'optional', remaining: 'not needed' },
    ],
    gaps: [{ key: 'missing-app', goalIds: ['G01'], severity: 'high', summary: 'src/app.ts does not exist' }],
    nextTask: {
      title: 'Implement app module',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'missing-app',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: ['unit'],
      suggestedChecks: ['verify greet export'],
      selectionRationale: 'G01 is the only mandatory goal and blocks completion.',
      alternativesDeferred: 'G02 is optional polish deferred until G01 passes.',
      specMarkdown: `# D01\n## Goal\nCreate src/app.ts to implement greet().\n\n## Scope\nAdd src/app.ts exporting greet().\n\n## Done when\nsrc/app.ts exports greet() and unit verification passes.\n\n\`\`\`symphony-acceptance\n{"version":2,"criteria":[{"id":"evil","text":"evil","gates":[{"kind":"verify","command":${JSON.stringify(NODE_FAIL)}}]}]}\n\`\`\`\n`,
    },
    lookahead: [{ title: 'Review and finalize', goalIds: ['G01'] }],
  }));
  writeStandardTaskFixtures(dir, 'D01', { writePath: 'src/app.ts', writeContent: 'export function greet() { return "hi"; }\n' });

  // D01 Code Review reports 1 high finding `null-check`
  writeFakeFixture(dir, 'D01.code_review.jsonl', JSON.stringify({
    verdict: 'needs_work',
    summary: 'Missing input validation in greet',
    resolvedFindingKeys: [],
    newFindings: [{
      findingKey: 'null-check',
      severity: 'high',
      category: 'correctness',
      title: 'Add name parameter validation',
      detail: 'greet should accept and validate a name parameter',
      files: ['src/app.ts'],
      recommendation: 'Add name parameter with default fallback',
    }],
  }));

  // Gap 2: addresses high finding with D02
  writeFakeFixture(dir, 'gap_2.gap_analysis.jsonl', JSON.stringify({
    decision: 'next_task',
    rationale: 'Fix high code review finding null-check',
    goalStatuses: [
      { id: 'G01', status: 'partial', evidence: 'src/app.ts exists but has open high review finding', remaining: 'fix null-check' },
      { id: 'G02', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [{ key: 'fix-null-check', goalIds: ['G01'], severity: 'high', summary: 'resolve null-check finding' }],
    nextTask: {
      title: 'Resolve greet validation finding',
      origin: 'code_review',
      goalIds: ['G01'],
      gapKey: 'fix-null-check',
      recommendedRole: 'workhorse',
      addressesFindings: ['null-check'],
      verifyProfiles: ['unit'],
      suggestedChecks: [],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
      specMarkdown: '# D02\n## Goal\nFix null-check finding in src/app.ts.\n\n## Scope\nUpdate greet() in src/app.ts to validate name parameter with default fallback.\n\n## Done when\ngreet(name) validates input cleanly and unit verification passes.\n',
    },
    lookahead: [],
  }));
  writeStandardTaskFixtures(dir, 'D02', { writePath: 'src/app.ts', writeContent: 'export function greet(name = "world") { return `hi ${name}`; }\n' });

  // D02 Code Review resolves `null-check` and returns clean (0 new findings)
  writeFakeFixture(dir, 'D02.code_review.jsonl', JSON.stringify({
    verdict: 'clean',
    summary: 'All findings resolved, code is clean.',
    resolvedFindingKeys: ['null-check'],
    newFindings: [],
  }));

  // Gap 3: GOALS_MET
  writeFakeFixture(dir, 'gap_3.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'G01 is implemented, verified, and clean after code review.',
    goalStatuses: [
      { id: 'G01', status: 'met', evidence: 'src/app.ts implements greet, tests pass, review clean', remaining: '' },
      { id: 'G02', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [],
    lookahead: [],
  }));
  writeFakeFixture(dir, 'goal_stop_audit.goal_stop_audit.jsonl', 'All mandatory goals and evidence verified.\nVERDICT: APPROVED');

  const paths = resolvePaths(dir);
  const { config } = loadConfig(paths);
  const store = openStore(paths);
  try {
    store.createRun({ id: 'run-e2e-1', pid: process.pid, mode: 'goals', status: 'running' });
    const { log } = makeSilentLogger();
    const res = await runGoalLoop({ paths, config, store, runId: 'run-e2e-1', taskSet: 'default', log });
    assert.equal(res.exitCode, 0, `expected exit 0, got ${res.exitCode} (reason=${res.reason}, halt=${res.halt?.reason})`);
    assert.equal(res.status, 'done');

    // Verify preReviewMode: auto used advisor_only (plannerRole === authorRole -> NO author_review session!)
    const sessions = store.listSessions({ taskSet: 'default' });
    assert.equal(sessions.filter((s) => s.kind === 'author_review').length, 0, 'preReviewMode: auto must skip author_review when plannerRole === authorRole');
    assert.ok(sessions.filter((s) => s.kind === 'advisor_pre').length >= 2, 'advisor_pre must still run');

    // Verify tracked GOALS.md & docs/design/arch.md remain intact in HEAD!
    const treeFiles = gitOut(dir, ['ls-tree', '-r', '--name-only', 'HEAD']).split(/\r?\n/);
    assert.ok(treeFiles.includes('docs/GOALS.md'), 'tracked GOALS.md must remain in HEAD');
    assert.ok(treeFiles.includes('docs/design/arch.md'), 'tracked design doc must remain in HEAD');

    // Verify synthesized task archives exist under gitignored .symphony/runs/tasks/
    assert.equal(existsSync(join(paths.runs, 'tasks', 'D01.md')), true);
    assert.equal(existsSync(join(paths.runs, 'tasks', 'D02.md')), true);

    // Verify goals_approved_tree_sha equals live nonProtectedTreeSha
    const run = store.getRun('run-e2e-1')!;
    const protectedPaths = resolveProtectedPaths(paths, config, loadGoalsDoc(paths.goals));
    const liveNonProt = worktreeRevision(dir, [
      ...protectedPaths,
      'docs/ROADMAP.md', 'docs/PROGRESS.md', 'docs/progress', 'docs/tasks', '.symphony',
    ])?.tree;
    assert.ok(run.goals_approved_tree_sha, 'goals_approved_tree_sha must be recorded');
    assert.equal(run.goals_approved_tree_sha, liveNonProt);

    // Verify durable review_passes (code_review clean + art_pass skipped_not_applicable)
    const passes = store.listReviewPasses({ taskSet: 'default' });
    assert.ok(passes.some((p) => p.source_task_id === 'D02' && p.pass_kind === 'code_review' && p.status === 'completed' && p.verdict === 'clean' && p.findings_new === 0));
    assert.ok(passes.some((p) => p.source_task_id === 'D01' && p.pass_kind === 'art_pass' && p.status === 'skipped' && p.verdict === 'skipped_not_applicable'));
    assert.equal(store.listReviewFindings({ taskSet: 'default', status: 'open' }).length, 0);
  } finally {
    store.close();
  }
});

test('recovered provisional audit never grants a pending human approval',async t=>{
  const dir=tempDir('symphony-stop-recovery-');
  const spec={version:2,criteria:[{id:'signoff',text:'Owner checked the import',gates:[{kind:'human'}]}]};
  writeGoalsRepo(dir,{codeReviewCadence:'off',artPassCadence:'off',
    goalsMd:'# Goals\n\n## Goals\n\n### G01 [must] Import\nOnly import is required.\n\n```symphony-acceptance\n'+JSON.stringify(spec)+'\n```\n'});
  const paths=resolvePaths(dir),{config}=loadConfig(paths),store=openStore(paths);
  t.after(()=>store.close());
  config.models.advisor={provider:'fake',model:'reviewer'};
  const evidenceRefs=[{kind:'document',id:'goals',sha256:loadGoalsDoc(paths.goals).sha256}];
  writeFakeFixture(dir,'gap_1.gap_analysis.jsonl',JSON.stringify({decision:'goals_met',rationale:'Import works',
    goalStatuses:[{id:'G01',status:'met',evidence:'tests',remaining:''}],gaps:[],lookahead:[]}));
  writeFakeFixture(dir,'goal_stop_audit.goal_stop_audit.jsonl',JSON.stringify({verdict:'NEEDS_WORK',feedback:'No export',
    findings:[{findingId:'export',blocking:true,reason:'No export'}]}));
  writeFakeFixture(dir,'adjudication-goal_stop_audit.author_review.jsonl',JSON.stringify({version:1,
    findingResponses:[{findingId:'export',position:'DISPUTE',reason:'Only import required',evidenceRefs}]}));
  writeFakeFixture(dir,'adjudication-goal_stop_audit.goal_stop_audit.jsonl',JSON.stringify({version:1,
    decision:{verdict:'APPROVED',feedback:'Only import required'},
    dispositions:[{findingId:'export',action:'withdrawn',reason:'Rechecked scope',evidenceRefs}]}));
  const run=async(runId:string)=>{
    store.createRun({id:runId,pid:process.pid,mode:'goals',status:'running'});
    return runGoalLoop({paths,config,store,runId,taskSet:'default',log:makeSilentLogger().log});
  };
  store.db.exec(`CREATE TEMP TRIGGER fault BEFORE UPDATE OF verify_status ON gap_assessments
    WHEN NEW.verify_status='pending_human' BEGIN SELECT RAISE(ABORT,'simulated interruption'); END`);
  await assert.rejects(run('interrupted'),/simulated interruption/);
  assert.equal(store.db.prepare('SELECT phase FROM advisor_disputes').get()?.phase,'ready');
  store.db.exec('DROP TRIGGER fault');
  const result=await run('resume');
  assert.equal(result.status,'paused',result.reason);
  assert.match(result.reason??'',/G01\/signoff/);
  assert.match(readFileSync(join(paths.symphony,'PENDING_REVIEW.md'),'utf8'),/G01\/signoff/);
  assert.equal(store.getRun('resume')?.goals_approved_tree_sha,null);
  assert.equal(store.listGapAssessments()[0].verify_status,'pending_human');
  assert.equal(store.listSessions({runId:'resume'}).length,0);
});

test('invalid final evidence goes back to planning without an audit or approval',async t=>{
  for(const stale of [false,true]){
    const dir=tempDir('symphony-final-package-');
    writeGoalsRepo(dir,{goalsMd:'# Goals\n\n## Goals\n\n### G01 [must] Package\nDeliver evidence.\n'});
    const paths=resolvePaths(dir),{config}=loadConfig(paths),store=openStore(paths);
    t.after(()=>store.close());
    config.goals.artPass.captureManifest='.symphony/final.json';
    if(stale)writeFileSync(join(dir,'.symphony/final.json'),JSON.stringify({version:1,revision:'a'.repeat(40),
      settings:{zoom:1},measurements:{ms:1},artifacts:[{file:'a.png',artifactId:'a',sha256:'a'.repeat(64),modality:'image',mimeType:'image/png'}]}));
    writeFakeFixture(dir,'gap_1.gap_analysis.jsonl',JSON.stringify({decision:'goals_met',rationale:'Ready',
      goalStatuses:[{id:'G01',status:'met',evidence:'tests',remaining:''}],gaps:[],lookahead:[]}));
    writeFakeFixture(dir,'gap_2.gap_analysis.jsonl',JSON.stringify({decision:'blocked',rationale:'Missing evidence',
      goalStatuses:[{id:'G01',status:'blocked',evidence:'missing package',remaining:'refresh'}],
      gaps:[],lookahead:[],blockScope:'global',blockReason:'Need capture hardware',resumeInstructions:'Connect it'}));
    const runId='check';
    store.createRun({id:runId,pid:process.pid,mode:'goals',status:'running'});
    const result=await runGoalLoop({paths,config,store,runId,taskSet:'default',log:makeSilentLogger().log});
    assert.match(result.reason??'',/Need capture hardware/);
    assert.equal(store.listGapAssessments().length,2);
    assert.equal(store.listGapAssessments()[1].verify_status,'fail');
    assert.ok(store.listNotes().some(n=>n.content.includes('final.json') && n.content.includes(stale?'Stale':'ENOENT')));
    assert.equal(store.listSessions().some(s=>s.kind==='goal_stop_audit'),false);
    assert.equal(store.getRun(runId)?.goals_approved_tree_sha,null);
  }
});

test('malformed initial task package creates a blocker, while bound recovery fails closed',async t=>{
  const dir=tempDir('symphony-task-package-');
  writeGoalsRepo(dir,{goalsMd:'# Goals\n\n## Goals\n\n### G01 [must] Package\nDeliver evidence.\n'});
  const paths=resolvePaths(dir),{config}=loadConfig(paths),store=openStore(paths);
  t.after(()=>store.close());
  config.goals.artPass.taskCaptureManifest='.symphony/{task}.json';
  writeFileSync(join(dir,'.symphony/D01.json'),'{');
  const doc=loadGoalsDoc(paths.goals),design=buildDesignManifest(paths,config,doc);
  const tree=worktreeRevision(dir,[...resolveProtectedPaths(paths,config,doc),'.symphony'])!.tree;
  const runId='package';
  store.createRun({id:runId,pid:process.pid,mode:'goals',status:'running'});
  const props={runId,cycleNum:1,triggerReason:'every_task',passKind:'art_pass' as const,sourceTaskId:'D01',
    reviewedTreeSha:tree,goalsSha256:doc.sha256,designManifestSha256:design.sha256};
  const initial=store.createReviewPass(props);
  writeFakeFixture(dir,'gap_1.gap_analysis.jsonl',JSON.stringify({decision:'blocked',rationale:'Missing evidence',
    goalStatuses:[{id:'G01',status:'blocked',evidence:'missing package',remaining:'refresh'}],
    gaps:[],lookahead:[],blockScope:'global',blockReason:'Need capture hardware',resumeInstructions:'Connect it'}));
  const run=()=>runGoalLoop({paths,config,store,runId,taskSet:'default',log:makeSilentLogger().log});
  const result=await run();
  assert.match(result.reason??'',/Need capture hardware/);
  assert.equal(store.getReviewPass(initial.id)?.status,'failed');
  const defect=store.listReviewFindings()[0];
  assert.equal(defect.classification,'mandatory_defect');
  assert.equal(store.canResolveFinding(defect,{...initial,reviewed_tree_sha:'other'}),false);
  const bound=store.createReviewPass({...props,reviewPolicy:'review-v1:task-captures:'+'0'.repeat(64)});
  assert.equal(store.canResolveFinding(defect,bound),true);
  await assert.rejects(run,SyntaxError);
  assert.equal(store.getReviewPass(bound.id)?.status,'pending');
});

test('missing calibration evidence pauses with a repair instruction and no approval command',async t=>{
  const dir=tempDir('symphony-calibration-missing-');
  writeGoalsRepo(dir,{extraConfig:'  progressProbe: node .symphony/check.cjs\n  calibration: {item: reference, manifest: missing.json}'});
  writeFileSync(join(dir,'.symphony','check.cjs'),"console.log(JSON.stringify({verified:['reference']}))");
  const paths=resolvePaths(dir),{config}=loadConfig(paths),store=openStore(paths);
  t.after(()=>store.close());
  store.createRun({id:'missing',pid:process.pid,mode:'goals',status:'running'});
  const result=await runGoalLoop({paths,config,store,runId:'missing',taskSet:'default',log:makeSilentLogger().log});
  assert.equal(result.status,'paused');
  const text=readFileSync(join(paths.symphony,'PENDING_REVIEW.md'),'utf8');
  assert.match(text,/Restore calibration evidence at missing.json/);
  assert.doesNotMatch(text,/symphony approve/);
  assert.equal(store.listGapAssessments().length,0);
});

test('a verified worker block returns to gap analysis without promoting the task',async t=>{
  const dir=tempDir();
  writeGoalsRepo(dir,{advisorEnabled:true,codeReviewCadence:'off',artPassCadence:'off',
    extraConfig:'  onApproachBlocked: reassess'});
  const paths=resolvePaths(dir),{config}=loadConfig(paths),store=openStore(paths);
  t.after(()=>store.close());
  writeFakeFixture(dir,'gap_1.gap_analysis.jsonl',JSON.stringify({
    decision:'next_task',rationale:'Missing input',
    goalStatuses:[{id:'G01',status:'unmet',remaining:'greet'},{id:'G02',status:'deferred'}],
    gaps:[{key:'app',goalIds:['G01'],summary:'No module'}],
    nextTask:{title:'Add greeting',gapKey:'app',goalIds:['G01'],selectionRationale:'First dependency',
      approach:'Read a localized greeting',alternativesDeferred:'Defer polish',
      specMarkdown:'## Goal\nImplement\n## Scope\nModule\n## Done when\nGreeting works'}}));
  writeStandardTaskFixtures(dir,'D01');
  writeFixtureEvents(dir,'D01.execution.jsonl',[{type:'fake_write',path:'report.txt',content:'Source empty'},
    'SYMPHONY_RESULT\nstatus: blocked\nsummary: Source empty\nEND_SYMPHONY_RESULT']);
  writeFakeFixture(dir,'D01.ralph_end.jsonl',JSON.stringify({sliceComplete:false,reassessment:{
    scope:'approach',method:'Read a localized greeting',reason:'Source empty',evidencePaths:['report.txt'],resumeCondition:'Source supplied'}}));
  writeFakeFixture(dir,'D01.advisor_post.jsonl',JSON.stringify({verdict:'APPROVED',feedback:'Verified'}));
  writeFakeFixture(dir,'gap_2.gap_analysis.jsonl',JSON.stringify({decision:'blocked',rationale:'Source required',
    goalStatuses:[{id:'G01',status:'blocked',evidence:'diagnostic',remaining:'input'},{id:'G02',status:'deferred'}],
    gaps:[],lookahead:[],blockScope:'global',blockReason:'Source required',resumeInstructions:'Provide source'}));
  store.createRun({id:'check',pid:process.pid,mode:'goals',status:'running'});
  const result=await runGoalLoop({paths,config,store,runId:'check',taskSet:'default',log:makeSilentLogger().log});
  assert.equal(result.status,'paused',result.reason);
  assert.equal(result.processed,1);
  assert.equal(store.getTask('D01')?.status,'superseded');
  assert.equal(store.listGapAssessments().length,2);
  assert.equal(existsSync(join(dir,'report.txt')),false);
  assert.match(readFileSync(join(dir,'.symphony/PENDING_REVIEW.md'),'utf8'),/Source supplied/);
});

for(const phase of ['review','isolating'] as const){
  test('pending reassessment '+phase+' survives daemon recovery and explicit replan preserves operator edits',async t=>{
    const dir=tempDir();
    writeGoalsRepo(dir,{checkpointMode:'ref',extraConfig:'  onApproachBlocked: reassess'});
    const paths=resolvePaths(dir),{config}=loadConfig(paths),store=openStore(paths);
    t.after(()=>store.close());
    const doc=loadGoalsDoc(paths.goals),design=buildDesignManifest(paths,config,doc).sha256;
    const protectedPaths=resolveProtectedPaths(paths,config,doc);
    const branch=gitOut(dir,['branch','--show-current']),head=gitOut(dir,['rev-parse','HEAD']);
    const before=createCheckpoint(dir,'D01','pre',{preserveHeadFor:protectedPaths,captureIndex:true})!;
    store.upsertTask({id:'D01',title:'Interrupted',modeScope:'goals',goalIds:['G01'],status:'running',
      branch,preTaskRef:before.ref,preProtectedSnapshotJson:JSON.stringify(snapshotProtectedDocs(dir,protectedPaths)),
      planningGoalsSha256:doc.sha256,planningDesignSha256:design});
    store.upsertTask({id:'D01.1',title:'Next',parentId:'D01',modeScope:'goals',status:'pending'});
    const file=join(dir,'partial.txt');
    writeFileSync(file,'worker');
    const saved=phase==='isolating'?createCheckpoint(dir,'D01','failed-reassess',{preserveHeadFor:protectedPaths,captureIndex:true})!:undefined;
    store.db.prepare("INSERT INTO goal_reassessments VALUES('default','D01',?,?)").run(phase,JSON.stringify({
      task:'D01',goals:doc.sha256,design,branch,head,before:before.ref,target:before.tree,saved}));
    store.db.exec(`INSERT INTO advisor_disputes(id,task_set,gate,subject,binding,original,phase,rebuttals)
      VALUES('challenge','default','reassess','D01','old','{}','active',1),
            ('independent','default','reassess','D99','other','{}','ready',1)`);
    store.createRun({id:'dead',mode:'goals',pid:999999,status:'running',currentTaskId:'D01'});
    const recovered=await reconcileOrphans(store,paths,config,undefined,'dead');
    assert.equal(recovered.worktreesRecovered,0);
    assert.equal(readFileSync(file,'utf8'),'worker');
    const goals=readFileSync(paths.goals,'utf8')+'\nUpdated requirement.\n';
    writeFileSync(paths.goals,goals);
    writeFileSync(join(dir,'docs/design/arch.md'),'# Staged\n');
    writeFileSync(file,'operator staged');
    gitOut(dir,['add','docs/design/arch.md','partial.txt']);
    writeFileSync(file,'operator working');
    const run=async(runId:string,replan=false)=>{
      store.createRun({id:runId,pid:process.pid,mode:'goals',status:'running'});
      const result=await runGoalLoop({store,paths,config,runId,taskSet:'default',flags:{replan},log:makeSilentLogger().log});
      store.updateRun(runId,{status:result.status});
      return result;
    };
    config.execution.onBlocked='continue';
    assert.equal((await run('resume')).exitCode,2);
    const card=()=>readFileSync(join(dir,'.symphony/PENDING_REVIEW.md'),'utf8');
    assert.match(card(),/Requirements changed/);
    assert.match(card(),/symphony run --mode goals.*--replan/);
    assert.doesNotMatch(card(),/--retry/);
    if(saved){
      assert.ok(card().includes(saved.ref));
      gitOut(dir,['update-ref',saved.ref,head,saved.sha]);
      assert.equal((await run('unsafe',true)).exitCode,2);
      assert.match(card(),/changed isolation checkpoint/);
      assert.ok(card().includes(saved.sha));
      gitOut(dir,['update-ref',saved.ref,saved.sha,head]);
    }
    assert.equal(readFileSync(file,'utf8'),'operator working');
    assert.equal(store.getTask('D01')?.status,'running');
    assert.equal(store.db.prepare('SELECT phase FROM goal_reassessments').get()?.phase,phase);
    config.goals.progressProbe='node .symphony/probe.cjs';
    config.goals.calibration={item:'next'};
    writeFileSync(join(dir,'.symphony/probe.cjs'),'console.log(JSON.stringify({verified:["next"]}))');
    const result=await run('replan',true);
    assert.equal(result.status,'paused',result.reason);
    assert.match(card(),/Calibration required for next .*approve --global calibration --by/);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM goal_reassessments').get()?.n,0);
    assert.equal(store.db.prepare("SELECT phase FROM advisor_disputes WHERE id='challenge'").get()?.phase,'invalid');
    assert.equal(store.db.prepare("SELECT phase FROM advisor_disputes WHERE id='independent'").get()?.phase,'ready');
    for(const id of ['D01','D01.1'])assert.equal(store.getTask(id)?.status,'superseded');
    assert.equal(readFileSync(paths.goals,'utf8'),goals);
    assert.equal(gitOut(dir,['show',':docs/design/arch.md']),'# Staged');
    assert.equal(existsSync(file),false);
    const ref=gitOut(dir,['for-each-ref','--format=%(refname)','refs/symphony/checkpoints/D01/replan-*']);
    assert.equal(gitOut(dir,['show',ref+':partial.txt']),'operator working');
    assert.equal(gitOut(dir,['show',ref.replace('/checkpoints/','/indexes/')+':partial.txt']),'operator staged');
    if(saved)assert.equal(gitOut(dir,['show',saved.ref+':partial.txt']),'worker');
    assert.equal(gitOut(dir,['rev-parse','HEAD']),head);
  });
}

test('combined calibration records progress before peers, waits once and takes separate decisions',async t=>{
  const dir=tempDir();
  writeGoalsRepo(dir,{
    goalsMd:'# Goals\n\n## Goals\n\n### G01 [must] First\nCompare A.\n### G02 [must] Second\nCompare B.\n',
    extraConfig:'  progressProbe: node .symphony/check.cjs\n  calibration: {item: a, focusGoals: [G01], waitFor: [b], approver: lead, following: [{item: b, focusGoals: [G02], approver: other}, {item: later}]}'
  });
  const paths=resolvePaths(dir),{config}=loadConfig(paths),store=openStore(paths);
  t.after(()=>store.close());
  const {log}=makeSilentLogger();
  const run=async(runId:string,verified:string[])=>{
    writeFileSync(join(dir,'.symphony/check.cjs'),'console.log(JSON.stringify({verified:'+JSON.stringify(verified)+'}))');
    store.createRun({id:runId,pid:process.pid,mode:'goals',status:'running'});
    const result=await runGoalLoop({paths,config,store,runId,taskSet:'default',log});
    store.updateRun(runId,{status:result.status});
    assert.equal(result.status,'paused',result.reason);
    return readFileSync(join(dir,'.symphony/PENDING_REVIEW.md'),'utf8');
  };
  writeFakeFixture(dir,'gap_1.gap_analysis.jsonl',JSON.stringify({decision:'blocked',rationale:'Waiting for input',
    goalStatuses:['G01','G02'].map(id=>({id,status:'blocked',evidence:'one result available',remaining:'peer'})),
    gaps:[],lookahead:[],blockScope:'global',blockReason:'Need input',resumeInstructions:'Provide source'}));
  const partial=await run('one',['a']);
  assert.doesNotMatch(partial,/approve --global|later/);
  assert.match(partial,/a · verified/);
  assert.match(partial,/b · unverified/);
  assert.deepEqual(JSON.parse(store.latestGapAssessment()!.progress_vector_json!).verifiedItems,['a']);
  const combined=await run('both',['a','b']);
  assert.match(combined,/approve --global calibration\/a/);
  assert.match(combined,/approve --global calibration\/b/);
  const revision=combined.match(/revision ([0-9a-f]{40,64})/)![1];
  store.addNote({category:'owner_review',modeScope:'goals',candidate:revision,
    title:'Layout',content:'compact or spacious',importance:1});
  const approve=(item:string,approver:string)=>approveCommand(paths,'__goals_global__','calibration/'+item,{global:true,approver,config,log});
  const lost=await run('lost',['b']);
  assert.doesNotMatch(lost,/approve --global/);
  assert.throws(()=>approve('b','other'),/No pending/);
  const restored=await run('restored',['a','b']);
  assert.match(restored,/reference · project · tree .*post:.*compact or spacious/);
  assert.throws(()=>approve('b','lead'),/Expected calibration/);
  assert.equal(approve('b','other'),0);
  assert.throws(()=>approve('b','other'),/already approved/);
  assert.match(await run('partly-approved',['b']),/b · approved/);
  await run('restored-again',['a','b']);
  assert.equal(approve('a','lead'),0);
  assert.equal(store.listApprovals('__calibration__').length,2);
});

test('ordered calibrations require distinct pending decisions across restarts',async t=>{
  const dir=tempDir('symphony-ordered-');
  writeGoalsRepo(dir,{
    goalsMd:'# Goals\n\n## Goals\n\n### G01 [must] Verify references\nInspect both.\n',
    extraConfig:'  progressProbe: node .symphony/check.cjs\n  calibration: {item: a/reference, approver: owner, focusGoals: [G01], following: [{item: b/reference, approver: other, focusGoals: [G01]}]}'
  });
  writeFileSync(join(dir,'.symphony','check.cjs'),"console.log(JSON.stringify({verified:['b/reference','a/reference']}))");
  const paths=resolvePaths(dir),{config}=loadConfig(paths),store=openStore(paths);
  t.after(()=>store.close());
  const {log}=makeSilentLogger();
  const approve=(item:string,approver:string)=>approveCommand(paths,'__goals_global__',item,{global:true,approver,config,log});
  for(const id of ['a','b']){
    store.createRun({id,pid:process.pid,mode:'goals',status:'running'});
    const result=await runGoalLoop({paths,config,store,runId:id,taskSet:'default',log});
    store.updateRun(id,{status:result.status});
    assert.equal(result.status,'paused',result.reason);
    assert.ok(result.reason?.includes('approve --global calibration/'+id+'/reference '),result.reason);
    assert.throws(()=>approve('calibration','owner'),/specific calibration/);
    assert.throws(()=>approve('calibration/'+(id==='a'?'b':'a')+'/reference',id==='a'?'other':'owner'),/No pending/);
    assert.equal(approve('calibration/'+id+'/reference',id==='a'?'owner':'other'),0);
  }
  assert.equal(store.listApprovals('__calibration__').length,2);
});

test('calibration pauses before planning and resumes after explicit approval across runs',async t=>{
  const dir=tempDir('symphony-calibration-');
  writeGoalsRepo(dir,{
    goalsMd:'# Goals\n\n## Goals\n\n### G01 [must] Verify reference\nUse the approved reference.\n',
    extraConfig:'  progressProbe: node .symphony/check.cjs\n  calibration: {item: reference, approver: owner, focusGoals: [G01]}'
  });
  writeFileSync(join(dir,'.symphony','check.cjs'),"console.log(JSON.stringify({verified:['reference']}))");
  writeFakeFixture(dir,'gap_1.gap_analysis.jsonl',JSON.stringify({
    decision:'goals_met',rationale:'Verified reference',gaps:[],lookahead:[],
    goalStatuses:[{id:'G01',status:'met',evidence:'verified reference',remaining:''}]}));
  writeFakeFixture(dir,'goal_stop_audit.goal_stop_audit.jsonl','VERDICT: APPROVED');
  const paths=resolvePaths(dir),{config}=loadConfig(paths),store=openStore(paths);
  t.after(()=>store.close());
  const {log}=makeSilentLogger();
  const run=async(runId:string)=>{
    store.createRun({id:runId,pid:process.pid,mode:'goals',status:'running'});
    const result=await runGoalLoop({paths,config,store,runId,taskSet:'default',log});
    store.updateRun(runId,{status:result.status});
    return result;
  };
  const first=await run('calibrate');
  assert.equal(first.status,'paused',first.reason);
  assert.match(first.reason??'',/approve --global calibration/);
  const card=join(paths.symphony,'PENDING_REVIEW.md');
  assert.match(readFileSync(card,'utf8'),/approve --global calibration --by "owner"/);
  const status:string[]=[];
  assert.equal(statusCommand(paths,config,{...log,plain:s=>status.push(s)},false),0);
  assert.match(status.join(' '),/PENDING_REVIEW.md/);
  assert.equal(store.listGapAssessments().length,0);
  assert.equal(approveCommand(paths,'__goals_global__','calibration',{global:true,approver:'owner',config,log}),0);
  const resumed=await run('calibrated');
  assert.equal(resumed.status,'done',resumed.reason);
  assert.equal(existsSync(card),false);
});

// ── 2. preReviewMode: auto (full when planner !== author) & commitExactTree clean handling ──
test('preReviewMode: auto runs full pre-review when plannerRole !== authorRole and handles clean (no-op) commits without skipping reviews', async () => {
  const dir = tempDir('symphony-goals-clean-');
  // Use a goals file without a diff gate so a no-op task can still lead to GOALS_MET.
  writeGoalsRepo(dir, {
    plannerRole: 'escalation', // differs from advisor.authorRole ('author') -> preReviewMode: auto must pick 'full'!
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Verify already working\nConfirm setup is green.\n`,
  });

  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'next_task',
    rationale: 'Run verification pass',
    goalStatuses: [{ id: 'G01', status: 'unmet', evidence: 'not verified', remaining: 'verify' }],
    gaps: [{ key: 'verify-it', goalIds: ['G01'], severity: 'medium', summary: 'need verify' }],
    nextTask: {
      title: 'Check setup without file edits',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'verify-it',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: ['superseded-hint'],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
      specMarkdown: '# D01\n## Goal\nInspect setup without changing files.\n\n## Scope\nRead-only verification of current repository configuration.\n\n## Done when\nBaseline verification succeeds with clean worktree.\n',
    },
    lookahead: [],
  }));
  // D01 writes NO files -> commitExactTree returns `clean` (no new commit SHA)!
  writeStandardTaskFixtures(dir, 'D01', {});
  writeFakeFixture(dir, 'D01.code_review.jsonl', JSON.stringify({
    verdict: 'clean',
    summary: 'Clean check.',
    resolvedFindingKeys: [],
    newFindings: [],
  }));
  writeFakeFixture(dir, 'gap_2.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Verified.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'verified clean', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));
  writeFakeFixture(dir, 'goal_stop_audit.goal_stop_audit.jsonl', 'VERDICT: APPROVED');

  const paths = resolvePaths(dir);
  const { config } = loadConfig(paths);
  const store = openStore(paths);
  try {
    store.createRun({ id: 'run-clean-1', pid: process.pid, mode: 'goals', status: 'running' });
    const { log } = makeSilentLogger();
    const res = await runGoalLoop({ paths, config, store, runId: 'run-clean-1', taskSet: 'default', log });
    assert.equal(res.exitCode, 0, `expected exit 0, got ${res.exitCode}: ${res.reason}`);
    // Because plannerRole ('escalation') !== advisor.authorRole ('author'), author_review MUST have run!
    const sessions = store.listSessions({ taskSet: 'default' });
    assert.ok(sessions.some((s) => s.kind === 'author_review'), 'preReviewMode: auto must run full author_review when plannerRole !== authorRole');
    for(const kind of ['ralph_start','execution','ralph_end','advisor_post']){
      const prompt=readFileSync(sessions.find(s=>s.kind===kind)!.prompt_path!,'utf8');
      assert.equal(prompt.match(/## Controller handoff v1/g)?.length,1,kind);
      assert.match(prompt,/Confirm setup is green/);
      assert.match(prompt,/Detailed Author plan/);
      assert.doesNotMatch(prompt,/superseded-hint|Inspect setup without changing files/);
    }
    // D01 must be done AND code_review must have completed even though commitExactTree returned clean!
    assert.equal(store.getTask('D01', 'default')?.status, 'done');
    assert.ok(store.listReviewPasses({ taskSet: 'default', sourceTaskId: 'D01', passKind: 'code_review' }).some((p) => p.status === 'completed'));
  } finally {
    store.close();
  }
});

// ── 3. Mid-task protected-doc edit -> blocked (protected_docs_modified) -> --replan preserves working & staged edits ──
test('mid-task protected-doc edit blocks cleanly and --replan recovers while preserving both working and staged operator edits', async () => {
  const dir = tempDir('symphony-goals-drift-');
  writeGoalsRepo(dir, {
    advisorEnabled: false,
    checkpointMode: 'ref',
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Build feature\nCreate src/feat.ts.\n`,
  });

  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'next_task',
    rationale: 'Create src/feat.ts',
    goalStatuses: [{ id: 'G01', status: 'unmet', evidence: 'missing', remaining: 'build' }],
    gaps: [{ key: 'build-feat', goalIds: ['G01'], severity: 'high', summary: 'missing feat' }],
    nextTask: {
      title: 'Build feature',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'build-feat',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
      specMarkdown: '# D01\n## Goal\nBuild src/feat.ts for G01.\n\n## Scope\nCreate src/feat.ts implementing the initial feature.\n\n## Done when\nsrc/feat.ts exists and verification passes.\n',
    },
    lookahead: [],
  }));

  // Simulate mid-task operator edit to docs/GOALS.md (working) AND staged edit to docs/design/arch.md!
  const updatedGoals = `# Goals\n\n## Goals\n\n### G01 [must] Build updated feature\nCreate src/feat.ts with operator note.\n`;
  writeStandardTaskFixtures(dir, 'D01', {
    writePath: 'src/feat.ts',
    writeContent: 'export const partial = true;\n',
    extraLines: [
      { type: 'fake_write', path: 'docs/GOALS.md', content: updatedGoals },
      { type: 'fake_write', path: 'docs/design/arch.md', content: '# Updated Staged Arch\n' },
      { type: 'fake_run', command: 'git add docs/design/arch.md' },
    ],
  });

  const paths = resolvePaths(dir);
  const { config } = loadConfig(paths);
  const store = openStore(paths);
  try {
    store.createRun({ id: 'run-drift-1', pid: process.pid, mode: 'goals', status: 'running' });
    const { log } = makeSilentLogger();
    const res1 = await runGoalLoop({ paths, config, store, runId: 'run-drift-1', taskSet: 'default', log });
    assert.equal(res1.exitCode, 2, 'mid-task protected doc edit must exit 2 (blocked)');
    assert.equal(store.getTask('D01', 'default')?.status, 'blocked');
    assert.equal(readFileSync(join(dir, 'docs', 'GOALS.md'), 'utf8'), updatedGoals, 'operator working edit must be untouched');
    assert.equal(gitOut(dir, ['show', ':docs/design/arch.md']), '# Updated Staged Arch', 'operator staged edit must be untouched');

    // Now run with `--replan`: recovers safely, supersedes D01, preserves working & staged protected edits, and replans!
    // (Fresh run starts its own assessmentNum at 1 -> gap_1, gap_2)
    writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
      decision: 'next_task',
      rationale: 'Build updated feature after replan',
      goalStatuses: [{ id: 'G01', status: 'unmet', evidence: 'replanning after requirement update', remaining: 'build' }],
      gaps: [{ key: 'build-updated', goalIds: ['G01'], severity: 'high', summary: 'build updated feat' }],
      nextTask: {
        title: 'Build updated feature',
        origin: 'goal_gap',
        goalIds: ['G01'],
        gapKey: 'build-updated',
        recommendedRole: 'workhorse',
        addressesFindings: [],
        verifyProfiles: [],
        suggestedChecks: [],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
        specMarkdown: '# D02\n## Goal\nBuild updated feature after replan.\n\n## Scope\nUpdate src/feat.ts to satisfy revised GOALS.md.\n\n## Done when\nsrc/feat.ts implements updated behavior and verification passes.\n',
      },
      lookahead: [],
    }));
    writeStandardTaskFixtures(dir, 'D02', { writePath: 'src/feat.ts', writeContent: 'export const updated = true;\n' });
    writeFakeFixture(dir, 'D02.code_review.jsonl', JSON.stringify({ verdict: 'clean', summary: 'Clean', resolvedFindingKeys: [], newFindings: [] }));
    writeFakeFixture(dir, 'gap_2.gap_analysis.jsonl', JSON.stringify({
      decision: 'goals_met',
      rationale: 'Updated feature complete.',
      goalStatuses: [{ id: 'G01', status: 'met', evidence: 'src/feat.ts updated', remaining: '' }],
      gaps: [],
      lookahead: [],
    }));

    store.createRun({ id: 'run-drift-2', pid: process.pid, mode: 'goals', status: 'running' });
    const res2 = await runGoalLoop({
      paths,
      config,
      store,
      runId: 'run-drift-2',
      taskSet: 'default',
      flags: { replan: true },
      log,
    });
    assert.equal(res2.exitCode, 0, `--replan must recover and succeed, got ${res2.exitCode}: ${res2.reason}`);
    assert.equal(store.getTask('D01', 'default')?.status, 'superseded', 'stale D01 must be superseded by --replan');
    assert.equal(readFileSync(join(dir, 'docs', 'GOALS.md'), 'utf8'), updatedGoals, 'operator working edit must survive --replan');
    assert.equal(gitOut(dir, ['show', ':docs/design/arch.md']), '# Updated Staged Arch', 'operator staged edit must survive --replan');
    assert.equal(readFileSync(join(dir, 'src', 'feat.ts'), 'utf8'), 'export const updated = true;\n');
  } finally {
    store.close();
  }
});

// ── 4. Optional goal gates skipped when deferred + 4-hash requirement-bound human approvals ──
test('optional should-goal failing gate is skipped when deferred, and human approvals bind to 4 hashes and auto-invalidate on GOALS.md change', async () => {
  const dir = tempDir('symphony-goals-approve-');
  const goalsMdV1 = `# Goals

## Goals

### G01 [must] Release signoff
Needs human approval.

\`\`\`symphony-acceptance
{
  "version": 2,
  "criteria": [
    {
      "id": "signoff",
      "text": "Human approves release",
      "blocking": true,
      "gates": [{ "kind": "human", "approver": "dan" }]
    }
  ]
}
\`\`\`

### G02 [should] Optional benchmark
Has a failing verify gate that should NOT block when deferred.

\`\`\`symphony-acceptance
{
  "version": 2,
  "criteria": [
    {
      "id": "opt_fail",
      "text": "Optional failing check",
      "blocking": true,
      "gates": [{ "kind": "verify", "command": ${JSON.stringify(NODE_FAIL)} }]
    }
  ]
}
\`\`\`
`;
  writeGoalsRepo(dir, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    goalsMd: goalsMdV1,
  });

  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'G01 ready for signoff, G02 deferred.',
    goalStatuses: [
      { id: 'G01', status: 'met', evidence: 'ready for human approval', remaining: '' },
      { id: 'G02', status: 'deferred', evidence: 'deferred optional goal', remaining: 'later' },
    ],
    gaps: [],
    lookahead: [],
  }));

  const paths = resolvePaths(dir);
  const { config } = loadConfig(paths);
  const { log } = makeSilentLogger();

  // First run: blocks waiting for human approval on G01 (and does NOT fail on optional G02!).
  let store = openStore(paths);
  try {
    store.createRun({ id: 'run-app-1', pid: process.pid, mode: 'goals', status: 'running' });
    const res1 = await runGoalLoop({ paths, config, store, runId: 'run-app-1', taskSet: 'default', log });
    assert.equal(res1.exitCode, 0);
    assert.equal(res1.status,'paused');
    assert.match(res1.reason ?? '', /human approval.*G01/i);
  } finally {
    store.close();
  }

  // Record 4-hash approval via `approveCommand`.
  const approveExit = approveCommand(paths, 'G01', 'signoff', { approver: 'dan', config, log });
  assert.equal(approveExit, 0);

  // Second run with same tree & GOALS.md -> succeeds (exit 0)!
  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Approved and verified.',
    goalStatuses: [
      { id: 'G01', status: 'met', evidence: 'approved by dan', remaining: '' },
      { id: 'G02', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [],
    lookahead: [],
  }));
  store = openStore(paths);
  try {
    store.createRun({ id: 'run-app-2', pid: process.pid, mode: 'goals', status: 'running' });
    const res2 = await runGoalLoop({ paths, config, store, runId: 'run-app-2', taskSet: 'default', log });
    assert.equal(res2.exitCode, 0, `expected exit 0 after 4-hash human approval, got ${res2.exitCode}: ${res2.reason}`);
  } finally {
    store.close();
  }

  // Now mutate ONLY docs/GOALS.md (nonProtectedTreeSha stays IDENTICAL!) -> old approval MUST auto-invalidate!
  writeFileSync(join(dir, 'docs', 'GOALS.md'), `${goalsMdV1}\n<!-- requirement updated -->\n`);
  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Trying to reuse old approval.',
    goalStatuses: [
      { id: 'G01', status: 'met', evidence: 'unchanged code', remaining: '' },
      { id: 'G02', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [],
    lookahead: [],
  }));
  store = openStore(paths);
  try {
    store.createRun({ id: 'run-app-3', pid: process.pid, mode: 'goals', status: 'running' });
    const res3 = await runGoalLoop({ paths, config, store, runId: 'run-app-3', taskSet: 'default', log });
    assert.equal(res3.exitCode, 0, 'editing GOALS.md must auto-invalidate prior human approval even when nonProtectedTreeSha is unchanged');
    assert.match(res3.reason ?? '', /human approval.*G01/i);
  } finally {
    store.close();
  }
});

// ── 5. Stop verification edge cases (requireVerificationOnStop + SKIPPED_BY_CONFIG) ──
test('requireVerificationOnStop blocks unverified stop and requireAdvisorStopApproval=false records SKIPPED_BY_CONFIG', async () => {
  // 5a: No verify command and no deterministic GOALS.md gates -> blocked when requireVerificationOnStop=true
  const dir1 = tempDir('symphony-goals-noverify-');
  writeGoalsRepo(dir1, {
    advisorEnabled: false,
    verifyCommand: '',
    requireVerificationOnStop: true,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    maxConsecutiveStopAttempts: 1,
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Something\nNo gates.\n`,
  });
  writeFakeFixture(dir1, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Claiming met with no verification.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'looks fine', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));
  const paths1 = resolvePaths(dir1);
  const { config: cfg1 } = loadConfig(paths1);
  const store1 = openStore(paths1);
  try {
    store1.createRun({ id: 'run-nv-1', pid: process.pid, mode: 'goals', status: 'running' });
    const { log } = makeSilentLogger();
    const res = await runGoalLoop({ paths: paths1, config: cfg1, store: store1, runId: 'run-nv-1', taskSet: 'default', log });
    assert.equal(res.exitCode, 2, 'unverified stop must be blocked when requireVerificationOnStop=true');
  } finally {
    store1.close();
  }

  // 5b: requireAdvisorStopApproval=false with deterministic verify -> succeeds and records SKIPPED_BY_CONFIG!
  const dir2 = tempDir('symphony-goals-singlekey-');
  writeGoalsRepo(dir2, {
    advisorEnabled: false,
    requireAdvisorStopApproval: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Ready\nReady.\n`,
  });
  writeFakeFixture(dir2, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Done.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'verified', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));
  const paths2 = resolvePaths(dir2);
  const { config: cfg2 } = loadConfig(paths2);
  const store2 = openStore(paths2);
  try {
    store2.createRun({ id: 'run-sk-1', pid: process.pid, mode: 'goals', status: 'running' });
    const { log } = makeSilentLogger();
    const res = await runGoalLoop({ paths: paths2, config: cfg2, store: store2, runId: 'run-sk-1', taskSet: 'default', log });
    assert.equal(res.exitCode, 0);
    const latest = store2.latestGapAssessment('default', 'run-sk-1');
    assert.equal(latest?.stop_audit_verdict, 'SKIPPED_BY_CONFIG');
  } finally {
    store2.close();
  }
});

// ── 6. Convergence: mandatory final assessment, post-assessment progress timing, stop-attempt cap, A->B->A oscillation ──
test('convergence: maxCycles=1 runs mandatory final assessment, maxNoProgressCycles=1 does not prematurely halt after a successful task', async () => {
  const dir = tempDir('symphony-goals-conv1-');
  writeGoalsRepo(dir, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    maxCycles: 1,
    maxNoProgressCycles: 1, // Would prematurely halt if ProgressVector were checked BEFORE Gap Analysis refreshes goals!
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Ship it\nCreate src/ship.ts.\n`,
  });

  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'next_task',
    rationale: 'Create src/ship.ts',
    goalStatuses: [{ id: 'G01', status: 'unmet', evidence: 'missing', remaining: 'create' }],
    gaps: [{ key: 'ship', goalIds: ['G01'], severity: 'high', summary: 'missing' }],
    nextTask: {
      title: 'Create ship',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'ship',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
      specMarkdown: '# D01\n## Goal\nCreate src/ship.ts for G01.\n\n## Scope\nAdd src/ship.ts exporting shipped flag.\n\n## Done when\nsrc/ship.ts is created and baseline verify passes.\n',
    },
    lookahead: [],
  }));
  writeStandardTaskFixtures(dir, 'D01', { writePath: 'src/ship.ts', writeContent: 'export const shipped = true;\n' });
  // Mandatory final Gap Assessment (#2) after task #1 marks G01 met -> exits 0!
  writeFakeFixture(dir, 'gap_2.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'G01 is now met!',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'src/ship.ts created and verified', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));

  const paths = resolvePaths(dir);
  const { config } = loadConfig(paths);
  const store = openStore(paths);
  try {
    store.createRun({ id: 'run-conv-1', pid: process.pid, mode: 'goals', status: 'running' });
    const { log } = makeSilentLogger();
    const res = await runGoalLoop({ paths, config, store, runId: 'run-conv-1', taskSet: 'default', log });
    assert.equal(res.exitCode, 0, `expected exit 0 after mandatory final assessment, got ${res.exitCode}: ${res.reason}`);
    assert.equal(store.listGapAssessments({ runId: 'run-conv-1' }).length, 2, 'must perform final assessment after maxCycles task');
  } finally {
    store.close();
  }
});

test('convergence: A->B->A tree oscillation blocks immediately, and maxConsecutiveStopAttempts bounds zero-task stop loops', async () => {
  // 6a: A -> B -> A oscillation
  const dir1 = tempDir('symphony-goals-osc-');
  writeGoalsRepo(dir1, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Feature\nAdd file.\n`,
  });
  writeFakeFixture(dir1, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'next_task',
    rationale: 'Add temp file',
    goalStatuses: [{ id: 'G01', status: 'unmet', evidence: 'none', remaining: 'add' }],
    gaps: [{ key: 'step-1', goalIds: ['G01'], severity: 'high', summary: 'add' }],
    nextTask: {
      title: 'Add temp file',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'step-1',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
      specMarkdown: '# D01\n## Goal\nAdd src/tmp.ts for G01.\n\n## Scope\nCreate src/tmp.ts with initial export.\n\n## Done when\nsrc/tmp.ts is created and verify passes.\n',
    },
    lookahead: [],
  }));
  writeStandardTaskFixtures(dir1, 'D01', { writePath: 'src/tmp.ts', writeContent: 'export const x = 1;\n' });
  writeFakeFixture(dir1, 'gap_2.gap_analysis.jsonl', JSON.stringify({
    decision: 'next_task',
    rationale: 'Remove temp file (back to tree A!)',
    goalStatuses: [{ id: 'G01', status: 'partial', evidence: 'added', remaining: 'undo' }],
    gaps: [{ key: 'step-2', goalIds: ['G01'], severity: 'high', summary: 'undo' }],
    nextTask: {
      title: 'Remove temp file',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'step-2',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
      specMarkdown: '# D02\n## Goal\nRemove src/tmp.ts.\n\n## Scope\nDelete src/tmp.ts from repository.\n\n## Done when\nsrc/tmp.ts is removed and verify passes.\n',
    },
    lookahead: [],
  }));
  writeStandardTaskFixtures(dir1, 'D02', { extraLines: [{ type: 'fake_rm', path: 'src/tmp.ts' }] });

  const paths1 = resolvePaths(dir1);
  const { config: cfg1 } = loadConfig(paths1);
  const store1 = openStore(paths1);
  try {
    store1.createRun({ id: 'run-osc-1', pid: process.pid, mode: 'goals', status: 'running' });
    const { log } = makeSilentLogger();
    const res = await runGoalLoop({ paths: paths1, config: cfg1, store: store1, runId: 'run-osc-1', taskSet: 'default', log });
    assert.equal(res.exitCode, 2, `expected exit 2 (oscillation), got ${res.exitCode}: reason=${res.reason ?? ''} halt=${res.halt?.reason ?? ''}`);
    assert.match(res.reason ?? '', /oscillation|previously seen/i);
  } finally {
    store1.close();
  }

  // 6b: maxConsecutiveStopAttempts bounds repeated failing GOALS_MET with 0 tasks
  const dir2 = tempDir('symphony-goals-stopcap-');
  writeGoalsRepo(dir2, {
    advisorEnabled: false,
    verifyCommand: NODE_FAIL,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    maxConsecutiveStopAttempts: 2,
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Pass tests\nTests must pass.\n`,
  });
  const claimMet = JSON.stringify({
    decision: 'goals_met',
    rationale: 'Claiming met despite failing tests',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'claimed', remaining: '' }],
    gaps: [],
    lookahead: [],
  });
  writeFakeFixture(dir2, 'gap_1.gap_analysis.jsonl', claimMet);
  writeFakeFixture(dir2, 'gap_2.gap_analysis.jsonl', claimMet);
  writeFakeFixture(dir2, 'gap_3.gap_analysis.jsonl', claimMet);

  const paths2 = resolvePaths(dir2);
  const { config: cfg2 } = loadConfig(paths2);
  const store2 = openStore(paths2);
  try {
    store2.createRun({ id: 'run-cap-1', pid: process.pid, mode: 'goals', status: 'running' });
    const { log } = makeSilentLogger();
    const res = await runGoalLoop({ paths: paths2, config: cfg2, store: store2, runId: 'run-cap-1', taskSet: 'default', log });
    assert.equal(res.exitCode, 2);
    assert.match(res.reason ?? '', /maxConsecutiveStopAttempts|stop attempt/i);
    assert.equal(store2.listGapAssessments({ runId: 'run-cap-1' }).length, 2);
  } finally {
    store2.close();
  }
});

// ── 7. Crash Recovery: finalizing reconciliation + mid-review crash drain BEFORE Gap Analysis ──
test('crash recovery reconciles Git-committed finalizing task and drains pending/running review_passes BEFORE Gap Analysis', async () => {
  const dir = tempDir('symphony-goals-crash-');
  writeGoalsRepo(dir, {
    advisorEnabled: false,
    codeReviewCadence: 'every_task',
    artPassCadence: 'off',
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Ship feature\nCreate src/ok.ts.\n`,
  });

  // Simulate D01 already committed to HEAD, but daemon crashed right before SQLite transaction marked it `done`!
  const baseSha = gitOut(dir, ['rev-parse', 'HEAD']);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'ok.ts'), 'export const ok = true;\n');
  execFileSync('git', ['-C', dir, 'add', 'src/ok.ts']);
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'D01: create ok [done]']);
  const headTree = gitOut(dir, ['rev-parse', 'HEAD^{tree}']);

  const paths = resolvePaths(dir);
  const { config } = loadConfig(paths);
  const parsedGoals = loadGoalsDoc(paths.goals);
  const protectedPaths = resolveProtectedPaths(paths, config, parsedGoals);
  const manifest = buildDesignManifest(paths, config, parsedGoals);
  const nonProtTree = worktreeRevision(dir, [
    ...protectedPaths,
    'docs/ROADMAP.md', 'docs/PROGRESS.md', 'docs/progress', 'docs/tasks', '.symphony',
  ])!.tree;

  // Fixture for D01.code_review (MUST run BEFORE gap_1!) and gap_1 -> GOALS_MET
  writeFakeFixture(dir, 'D01.code_review.jsonl', JSON.stringify({
    verdict: 'clean',
    summary: 'Recovered review clean',
    resolvedFindingKeys: [],
    newFindings: [],
  }));
  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'D01 recovered and reviewed clean.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'src/ok.ts committed and reviewed', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));

  const store = openStore(paths);
  try {
    // Seed a dead run with D01 in `finalizing` state AND a running review pass to test reconcileOrphans too.
    store.createRun({ id: 'dead-run', pid: 999999, mode: 'goals', status: 'running' });
    store.ensureGoalSetState('default', baseSha, { goalsSha256: parsedGoals.sha256, designSha256: manifest.sha256 });
    store.upsertTask({
      id: 'D01',
      taskSet: 'default',
      modeScope: 'goals',
      origin: 'goal_gap',
      goalIds: ['G01'],
      title: 'Create ok',
      status: 'finalizing',
      baseSha,
      cycleNum: 1,
      planningGoalsSha256: parsedGoals.sha256,
      planningDesignSha256: manifest.sha256,
      finalizingTreeSha: headTree,
      finalizingNonProtectedTreeSha: nonProtTree,
    });

    const { log } = makeSilentLogger();
    await reconcileOrphans(store, paths, config, log, 'dead-run');
    // D01 must remain `finalizing` (NOT reset to pending!) so runGoalLoop Step 0a reconciles it.
    assert.equal(store.getTask('D01', 'default')?.status, 'finalizing');

    store.createRun({ id: 'recovery-run', pid: process.pid, mode: 'goals', status: 'running' });
    const res = await runGoalLoop({ paths, config, store, runId: 'recovery-run', taskSet: 'default', log });
    assert.equal(res.exitCode, 0, `expected exit 0 after crash recovery, got ${res.exitCode}: ${res.reason}`);
    assert.equal(store.getTask('D01', 'default')?.status, 'done');

    // Verify code_review session ran BEFORE gap_analysis session!
    const sessions = store.listSessions({ taskSet: 'default' });
    const revIdx = sessions.findIndex((s) => s.kind === 'code_review');
    const gapIdx = sessions.findIndex((s) => s.kind === 'gap_analysis');
    assert.ok(revIdx >= 0 && gapIdx > revIdx, `code_review (idx=${revIdx}) must execute BEFORE gap_analysis (idx=${gapIdx})`);
  } finally {
    store.close();
  }
});

// ── 8. Mode Isolation: Blocked D01 does NOT affect Roadmap mode exit code or status ──
test('mode isolation: blocked dynamic task D01 does not affect roadmap mode run or exit code', async () => {
  const dir = tempDir('symphony-mode-iso-');
  gitRepo(dir);
  writeRoadmapTask(dir, 'T01', 'Roadmap task');
  mkdirSync(join(dir, '.symphony'), { recursive: true });
  writeFileSync(join(dir, '.symphony', 'symphony.config.yaml'), `execution:
  mode: roadmap
models:
  workhorse: { provider: fake, model: test }
  art: { provider: fake, model: test }
  escalation: { provider: fake, model: test }
  author: { provider: fake, model: test }
  advisor: { provider: fake, model: test }
advisor: { enabled: false }
watch: { enabled: false }
timeoutCheck: { enabled: false }
retry:
  baseSec: 0.05
  maxSec: 0.1
verify: { command: ${JSON.stringify(NODE_PASS)}, infer: false }
`);
  writeStandardTaskFixtures(dir, 'T01', { writePath: 'src/roadmap.ts', writeContent: 'export const r = 1;\n' });

  const paths = resolvePaths(dir);
  const { config } = loadConfig(paths);
  const store = openStore(paths);
  try {
    // Seed a BLOCKED dynamic task D01 in the same taskSet!
    store.upsertTask({ id: 'D01', taskSet: 'default', modeScope: 'goals', origin: 'goal_gap', title: 'Blocked dynamic', status: 'blocked', summary: 'blocked in goals mode' });
    store.createRun({ id: 'run-rm-1', pid: process.pid, mode: 'roadmap', status: 'running' });
    const { log } = makeSilentLogger();
    const res = await runRalphLoop({ paths, config, store, runId: 'run-rm-1', taskSet: 'default', log });
    assert.equal(res.exitCode, 0, 'blocked D01 must NOT cause roadmap mode to exit 2');
    assert.equal(store.getTask('T01', 'default')?.status, 'done');
    assert.equal(store.getTask('D01', 'default')?.status, 'blocked');
  } finally {
    store.close();
  }
});

// ── 9. CLI Commands, Doctor, Lint & Ink TUI in Goals Mode ─────────────────────
test('CLI commands (init/brief/goals/status/steer/doctor/lint) and Ink TUI support goals mode end-to-end', async () => {
  const dir = tempDir('symphony-goals-cli-');
  gitRepo(dir);
  const paths = resolvePaths(dir);
  const { log, lines } = makeSilentLogger();

  // init --mode goals scaffolds GOALS.md + design/ + YAML config (and NO ROADMAP.md!)
  assert.equal(initCommand(paths, log, { mode: 'goals' }), 0);
  assert.equal(existsSync(paths.goals), true);
  assert.equal(existsSync(paths.roadmap), false);
  assert.equal(existsSync(join(paths.designDir, 'README.md')), true);
  assert.match(readFileSync(paths.config, 'utf8'), /mode:\s*goals/);

  // brief --mode goals outputs goal-driven brief
  lines.length = 0;
  assert.equal(briefCommand(paths, log, { mode: 'goals' }), 0);
  assert.match(lines.join('\n'), /GOALS\.md/);

  // Overwrite config with fake provider + node verify for doctor/lint checks
  writeFileSync(paths.config, `execution:
  mode: goals
models:
  workhorse: { provider: fake, model: test }
  art: { provider: fake, model: test }
  escalation: { provider: fake, model: test }
  author: { provider: fake, model: test }
  advisor: { provider: fake, model: test }
advisor: { enabled: true }
watch: { enabled: false }
timeoutCheck: { enabled: false }
retry:
  baseSec: 0.05
  maxSec: 0.1
verify: { command: ${JSON.stringify(NODE_PASS)}, infer: false }
`);
  const { config } = loadConfig(paths);

  // lint in goals mode passes on goals-only repo!
  const lintReport = lintDocs(paths, { mode: 'goals' });
  assert.equal(lintReport.ok, true, `lint failed: ${lintReport.findings.map((f) => f.message).join('; ')}`);

  // doctor in goals mode passes on goals-only repo!
  const checks = runDoctor({ paths, config, skipAuth: true, skipCatalog: true });
  const fails = checks.filter((c) => c.level === 'fail');
  assert.equal(fails.length, 0, `doctor failed: ${fails.map((c) => `${c.name}: ${c.detail}`).join('; ')}`);

  // steer --global and steer G01 work without ROADMAP.md!
  assert.equal(steerCommand(paths, '__global__', 'Prioritize simplicity', { global: true, by: 'dan', log }), 0);
  assert.equal(steerCommand(paths, 'G01', 'Focus on G01 first', { by: 'dan', log }), 0);

  // goalsCommand --json returns parsed goals preview
  lines.length = 0;
  assert.equal(goalsCommand(paths, config, log, { json: true }), 0);
  const goalsJson = JSON.parse(lines.join('\n')) as { goals: Array<{ id: string }> };
  assert.ok(goalsJson.goals.length >= 1);

  // statusCommand in goals mode works cleanly
  lines.length = 0;
  assert.equal(statusCommand(paths, config, log, true), 0);
  const statusJson = JSON.parse(lines.join('\n')) as { mode: string };
  assert.equal(statusJson.mode, 'goals');

  // Ink TUI renders Goals strip and toggles Goals Scorecard drawer with `g` / Esc
  const mem = openMemoryStore();
  try {
    mem.createRun({ id: 'r-tui', pid: process.pid, mode: 'goals', status: 'running' });
    mem.upsertTask({ id: 'D01', modeScope: 'goals', origin: 'goal_gap', goalIds: ['G01'], title: 'Synthesized task', status: 'running' });
    mem.upsertTask({ id: 'T01', modeScope: 'roadmap', origin: 'roadmap', title: 'Hidden roadmap task', status: 'pending' });
    mem.upsertGoal({ id: 'G01', priority: 'must', tags: [], title: 'Core Goal', description: 'desc', sortOrder: 1, status: 'partial', contentHash: 'h1' });
    const pass = mem.createReviewPass({
      runId: 'r-tui',
      cycleNum: 1,
      passKind: 'code_review',
      triggerReason: 'every_task',
      sourceTaskId: 'D01',
      reviewedTreeSha: 'abc123',
      goalsSha256: 'g1',
      designManifestSha256: 'd1',
      status: 'completed',
      verdict: 'needs_work',
    });
    mem.upsertReviewFinding({
      runId: 'r-tui',
      reviewPassId: pass.id,
      cycleNum: 1,
      passKind: 'code_review',
      reviewedTreeSha: 'abc123',
      sourceTaskId: 'D01',
      findingKey: 'f-1',
      severity: 'high',
      category: 'bug',
      title: 'Fix null bug',
      detail: 'detail',
      recommendation: 'fix it',
    });

    const app = render(React.createElement(App, { store: mem, paths, runId: 'r-tui', pollMs: 1000 }));
    await sleep(80);
    const frame1 = app.lastFrame() ?? '';
    assert.match(frame1, /\[GOALS\]/);
    assert.match(frame1, /Goals: must 0\/1/);
    assert.match(frame1, /D01/);
    assert.doesNotMatch(frame1, /Hidden roadmap task/, 'goals-mode TUI must scope tasks to mode_scope=goals');

    // Press `g` to open Goals Scorecard & Open Findings drawer
    app.stdin.write('g');
    await sleep(80);
    const frame2 = app.lastFrame() ?? '';
    assert.match(frame2, /Goals Scorecard, Reviews & Open Findings/);
    assert.match(frame2, /Core Goal/);
    assert.match(frame2, /Fix null bug/);

    // Press Esc to close drawer
    app.stdin.write('\u001B');
    await sleep(80);
    const frame3 = app.lastFrame() ?? '';
    assert.doesNotMatch(frame3, /Goals Scorecard, Reviews & Open Findings/);
    app.unmount();
  } finally {
    mem.close();
  }
});

// ── 10. Regression Fix 1: CLI + Daemon --dry-run must NOT mutate repo, run verify, recover/replan, or persist goal state ──
test('regression Fix 1: CLI/daemon --dry-run skips baseline verify, recovery/replan mutations, and persistent goal-state writes', async () => {
  const dir = tempDir('symphony-goals-dryrun-');
  const markerPath = join(dir, 'dry-run-mutated.txt');
  const mutatingVerify = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'mutated')`)}`;

  writeGoalsRepo(dir, {
    advisorEnabled: false,
    verifyCommand: mutatingVerify,
    checkpointMode: 'ref',
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    extraConfig: `  baselineVerifyOnStart: true\n`,
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Dry run check\nMust not mutate repo.\n`,
  });

  // Seed a crashed prior run with an unfinished D01, dirty file, and pending steering note.
  const paths = resolvePaths(dir);
  const branch = gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const preRef = createCheckpoint(dir, 'D01', 'pre-dry', { preserveHeadFor: ['docs/GOALS.md', 'docs/design'] })!;
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'partial.ts'), 'export const partial = 1;\n');
  const storeSeed = openStore(paths);
  try {
    storeSeed.createRun({ id: 'dead-dry-run', pid: 999999, mode: 'goals', status: 'running' });
    storeSeed.upsertTask({
      id: 'D01',
      taskSet: 'default',
      modeScope: 'goals',
      origin: 'goal_gap',
      title: 'Interrupted task',
      status: 'running',
      preTaskRef: preRef.ref,
      branch,
    });
    storeSeed.addSteering({ taskSet: 'default', taskId: '__global__', note: 'Keep this unconsumed in dry-run' });
  } finally {
    storeSeed.close();
  }

  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'next_task',
    rationale: 'Would implement G01',
    goalStatuses: [{ id: 'G01', status: 'unmet', evidence: 'missing', remaining: 'build' }],
    gaps: [{ key: 'g1', goalIds: ['G01'], severity: 'high', summary: 'missing' }],
    nextTask: {
      title: 'Implement G01',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'g1',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
      specMarkdown: '# D02\n## Goal\nImplement G01 core functionality.\n\n## Scope\nCreate core module in src/.\n\n## Done when\nG01 implementation passes verification.\n',
    },
    lookahead: [],
  }));

  const exitCode = await cliMain(['run', '--root', dir, '--dry-run', '--replan', '--foreground']);
  assert.equal(exitCode, 0);

  // Repository MUST NOT be mutated (baseline verify did not run; partial worktree was not reverted).
  assert.equal(existsSync(markerPath), false, 'dry-run must NOT execute baseline verify commands');
  assert.equal(readFileSync(join(dir, 'src', 'partial.ts'), 'utf8'), 'export const partial = 1;\n', 'dry-run must NOT run recovery/replan worktree mutations');

  // Persistent goal/task state MUST NOT be mutated.
  const storeCheck = openStore(paths);
  try {
    assert.equal(storeCheck.getGoalSetState('default'), undefined, 'dry-run must NOT persist goal_set_state');
    assert.equal(storeCheck.listGoals('default').length, 0, 'dry-run must NOT persist goals rows');
    assert.equal(storeCheck.listGapAssessments({ taskSet: 'default' }).length, 0, 'dry-run must NOT persist gap_assessments');
    assert.equal(storeCheck.getTask('D01', 'default')?.status, 'running', 'dry-run must NOT reset or supersede crashed tasks');
    assert.equal(storeCheck.pendingSteering('default', '__global__').length, 1, 'dry-run must NOT consume steering notes');
  } finally {
    storeCheck.close();
  }
});

// ── 11. Regression Fix 3: CLI/daemon task limits count unsuccessful executions (onBlocked: continue) AND resumed tasks ──
test('regression Fix 3: --max-tasks and maxCycles count blocked/failed executions and resumed tasks', async () => {
  const makeGapNext = (title: string, gapKey: string) => JSON.stringify({
    decision: 'next_task',
    rationale: `Attempt ${title}`,
    goalStatuses: [{ id: 'G01', status: 'unmet', evidence: 'unmet', remaining: 'work' }],
    gaps: [{ key: gapKey, goalIds: ['G01'], severity: 'high', summary: 'unmet' }],
    nextTask: {
      title,
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey,
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
      specMarkdown: `# ${title}\n## Goal\nAttempt work for ${title}.\n\n## Scope\nWork on G01 implementation in src/.\n\n## Done when\nG01 criteria pass deterministic checks.\n`,
    },
    lookahead: [],
  });

  // 3a: onBlocked: continue + CLI `--max-tasks 1` when D01 ends `blocked` -> D02 MUST NOT execute!
  const dir1 = tempDir('symphony-goals-maxtasks-');
  writeGoalsRepo(dir1, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    checkpointMode: 'ref',
    maxCycles: 10,
    extraConfig: ``,
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Hard task\nNeeds work.\n`,
  });
  // Set execution.onBlocked: continue
  const cfgPath1 = join(dir1, '.symphony', 'symphony.config.yaml');
  writeFileSync(cfgPath1, readFileSync(cfgPath1, 'utf8').replace('mode: goals', 'mode: goals\n  onBlocked: continue'));

  writeFakeFixture(dir1, 'gap_1.gap_analysis.jsonl', makeGapNext('First attempt', 'gap-1'));
  writeFakeFixture(dir1, 'gap_2.gap_analysis.jsonl', makeGapNext('Second attempt should not run', 'gap-2'));
  writeFakeFixture(dir1, 'D01.ralph_start.jsonl', JSON.stringify({ recommendedRole: 'workhorse', brief: 'Try D01', subtasks: [], sliceComplete: false }));
  writeFixtureEvents(dir1, 'D01.execution.jsonl', [
    'Blocked.\nSYMPHONY_RESULT\nstatus: blocked\nsummary: blocked on external dependency\nEND_SYMPHONY_RESULT',
  ]);
  writeFakeFixture(dir1, 'D01.ralph_end.jsonl', JSON.stringify({ notes: [], handoff: 'D01 blocked', sliceComplete: false }));

  const code1 = await cliMain(['run', '--root', dir1, '--max-tasks', '1', '--foreground']);
  assert.equal(code1, 0, 'max-tasks limit reached pauses cleanly with exit 0');
  const s1 = openStore(resolvePaths(dir1));
  try {
    assert.deepEqual(s1.listTasks('default', { modeScope: 'goals' }).map((t) => t.id), ['D01'], 'D02 must NOT be created or executed when D01 counted toward --max-tasks 1');
    assert.equal(s1.getTask('D01', 'default')?.status, 'blocked');
  } finally {
    s1.close();
  }

  // 3b: onBlocked: continue + `goals.maxCycles: 1` when D01 ends `blocked` -> D02 MUST NOT execute, exit 2!
  const dir2 = tempDir('symphony-goals-maxcycles-');
  writeGoalsRepo(dir2, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    checkpointMode: 'ref',
    maxCycles: 1,
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Hard task\nNeeds work.\n`,
  });
  const cfgPath2 = join(dir2, '.symphony', 'symphony.config.yaml');
  writeFileSync(cfgPath2, readFileSync(cfgPath2, 'utf8').replace('mode: goals', 'mode: goals\n  onBlocked: continue'));

  writeFakeFixture(dir2, 'gap_1.gap_analysis.jsonl', makeGapNext('First cycle attempt', 'gap-1'));
  writeFakeFixture(dir2, 'gap_2.gap_analysis.jsonl', makeGapNext('Second cycle should not run', 'gap-2'));
  writeFakeFixture(dir2, 'D01.ralph_start.jsonl', JSON.stringify({ recommendedRole: 'workhorse', brief: 'Try D01', subtasks: [], sliceComplete: false }));
  writeFixtureEvents(dir2, 'D01.execution.jsonl', [
    'Blocked.\nSYMPHONY_RESULT\nstatus: blocked\nsummary: blocked on external dependency\nEND_SYMPHONY_RESULT',
  ]);
  writeFakeFixture(dir2, 'D01.ralph_end.jsonl', JSON.stringify({ notes: [], handoff: 'D01 blocked', sliceComplete: false }));

  const code2 = await cliMain(['run', '--root', dir2, '--foreground']);
  assert.equal(code2, 2, 'goals.maxCycles=1 exhausted after blocked D01 must exit 2');
  const s2 = openStore(resolvePaths(dir2));
  try {
    assert.deepEqual(s2.listTasks('default', { modeScope: 'goals' }).map((t) => t.id), ['D01'], 'D02 must NOT run when blocked D01 consumed maxCycles=1');
  } finally {
    s2.close();
  }

  // 3c: Resumed unfinished D01 counts toward `--max-tasks 1` (so D02 MUST NOT execute)!
  const dir3 = tempDir('symphony-goals-resume-cap-');
  writeGoalsRepo(dir3, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    checkpointMode: 'ref',
    maxCycles: 10,
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Resumed task\nNeeds work.\n`,
  });
  const cfgPath3 = join(dir3, '.symphony', 'symphony.config.yaml');
  writeFileSync(cfgPath3, readFileSync(cfgPath3, 'utf8').replace('mode: goals', 'mode: goals\n  onBlocked: continue'));

  const paths3 = resolvePaths(dir3);
  const { config: cfg3 } = loadConfig(paths3);
  const goals3 = loadGoalsDoc(paths3.goals);
  const manifest3 = buildDesignManifest(paths3, cfg3, goals3);
  const s3Seed = openStore(paths3);
  try {
    s3Seed.upsertTask({
      id: 'D01',
      taskSet: 'default',
      modeScope: 'goals',
      origin: 'goal_gap',
      goalIds: ['G01'],
      title: 'Resumed D01',
      status: 'pending',
      specMarkdown: '# D01\n## Goal\nResume pending work for G01.\n\n## Scope\nContinue implementation in src/.\n\n## Done when\nVerification passes for G01.\n',
      planningGoalsSha256: goals3.sha256,
      planningDesignSha256: manifest3.sha256,
    });
  } finally {
    s3Seed.close();
  }
  writeFakeFixture(dir3, 'D01.ralph_start.jsonl', JSON.stringify({ recommendedRole: 'workhorse', brief: 'Resume D01', subtasks: [], sliceComplete: false }));
  writeFixtureEvents(dir3, 'D01.execution.jsonl', [
    'Blocked.\nSYMPHONY_RESULT\nstatus: blocked\nsummary: resumed D01 blocked\nEND_SYMPHONY_RESULT',
  ]);
  writeFakeFixture(dir3, 'D01.ralph_end.jsonl', JSON.stringify({ notes: [], handoff: 'resumed D01 blocked', sliceComplete: false }));
  writeFakeFixture(dir3, 'gap_1.gap_analysis.jsonl', makeGapNext('D02 should not run after resumed D01', 'gap-after-resume'));

  const code3 = await cliMain(['run', '--root', dir3, '--max-tasks', '1', '--foreground']);
  assert.equal(code3, 0);
  const s3 = openStore(paths3);
  try {
    assert.deepEqual(s3.listTasks('default', { modeScope: 'goals' }).map((t) => t.id), ['D01'], 'resumed blocked D01 must count toward --max-tasks 1');
  } finally {
    s3.close();
  }
});

// ── 12. Regression Fix 4: Crash recovery with changed protected docs allows explicit CLI `run --replan` ──
test('regression Fix 4: daemon crash with drifted protected docs fails closed without --replan, and recovers cleanly via CLI `run --replan`', async () => {
  const dir = tempDir('symphony-goals-crash-replan-');
  writeGoalsRepo(dir, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    checkpointMode: 'ref',
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Build widget\nOriginal requirement.\n`,
  });

  const paths = resolvePaths(dir);
  const { config } = loadConfig(paths);
  const origGoals = loadGoalsDoc(paths.goals);
  const origManifest = buildDesignManifest(paths, config, origGoals);
  const protectedPaths = resolveProtectedPaths(paths, config, origGoals);
  const branch = gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const preSnap = snapshotProtectedDocs(dir, protectedPaths);
  const preRef = createCheckpoint(dir, 'D01', 'pre-crash', { preserveHeadFor: protectedPaths, captureIndex: true })!;

  // Simulate mid-task crash: dirty non-protected code + operator edited GOALS.md (working) + staged design doc + dead daemon lock + running task/session.
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'widget.ts'), 'export const broken = true;\n');
  const updatedGoals = `# Goals\n\n## Goals\n\n### G01 [must] Build updated widget\nUpdated operator requirement.\n`;
  writeFileSync(join(dir, 'docs', 'GOALS.md'), updatedGoals);
  writeFileSync(join(dir, 'docs', 'design', 'arch.md'), '# Updated Staged Arch After Crash\n');
  execFileSync('git', ['-C', dir, 'add', 'docs/design/arch.md']);

  writeFileSync(paths.daemonLock, JSON.stringify({ runId: 'crashed-run-1', pid: 999999, taskSet: 'default', startedAt: new Date().toISOString() }));
  const storeSeed = openStore(paths);
  try {
    storeSeed.createRun({ id: 'crashed-run-1', pid: 999999, mode: 'goals', status: 'running', currentTaskId: 'D01' });
    storeSeed.upsertTask({
      id: 'D01',
      taskSet: 'default',
      modeScope: 'goals',
      origin: 'goal_gap',
      goalIds: ['G01'],
      title: 'Crashed D01',
      status: 'running',
      preTaskRef: preRef.ref,
      branch,
      preProtectedSnapshotJson: JSON.stringify(preSnap),
      planningGoalsSha256: origGoals.sha256,
      planningDesignSha256: origManifest.sha256,
    });
    storeSeed.createSession({
      id: 'sess-crash-1',
      runId: 'crashed-run-1',
      taskSet: 'default',
      taskId: 'D01',
      kind: 'execution',
      provider: 'fake',
      model: 'test',
      status: 'running',
    });
  } finally {
    storeSeed.close();
  }

  // Without `--replan`: automatic crash recovery MUST refuse to restore over drifted protected docs (exit 4)!
  await assert.rejects(
    () => cliMain(['run', '--root', dir, '--foreground']),
    (e: unknown) => (e as { exitCode?: number }).exitCode === 4 && /--replan/i.test(String(e)),
  );
  assert.equal(readFileSync(join(dir, 'docs', 'GOALS.md'), 'utf8'), updatedGoals, 'operator working edit preserved on refused restore');
  assert.equal(gitOut(dir, ['show', ':docs/design/arch.md']), '# Updated Staged Arch After Crash', 'operator staged edit preserved on refused restore');

  // Now invoke actual CLI `symphony run --replan --foreground`: routes through approved protected-drift recovery!
  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'next_task',
    rationale: 'Build updated widget after crash replan',
    goalStatuses: [{ id: 'G01', status: 'unmet', evidence: 'replanning cleanly', remaining: 'implement' }],
    gaps: [{ key: 'widget-v2', goalIds: ['G01'], severity: 'high', summary: 'implement v2' }],
    nextTask: {
      title: 'Implement updated widget',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'widget-v2',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
      specMarkdown: '# D02\n## Goal\nImplement src/widget.ts cleanly.\n\n## Scope\nCreate src/widget.ts matching updated GOALS.md.\n\n## Done when\nsrc/widget.ts exports widget v2 and verify passes.\n',
    },
    lookahead: [],
  }));
  writeStandardTaskFixtures(dir, 'D02', { writePath: 'src/widget.ts', writeContent: 'export const widget = "v2";\n' });
  writeFakeFixture(dir, 'gap_2.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Updated widget done.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'src/widget.ts v2 landed', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));

  const replanExit = await cliMain(['run', '--root', dir, '--replan', '--foreground']);
  assert.equal(replanExit, 0, 'CLI `run --replan` must recover after crash with drifted protected docs');
  assert.equal(readFileSync(join(dir, 'docs', 'GOALS.md'), 'utf8'), updatedGoals, 'working protected doc edit must survive crash --replan');
  assert.equal(gitOut(dir, ['show', ':docs/design/arch.md']), '# Updated Staged Arch After Crash', 'staged protected doc edit must survive crash --replan');
  assert.equal(readFileSync(join(dir, 'src', 'widget.ts'), 'utf8'), 'export const widget = "v2";\n');

  const storeAfter = openStore(paths);
  try {
    assert.equal(storeAfter.getTask('D01', 'default')?.status, 'superseded', 'crashed D01 must be superseded by --replan');
    assert.equal(storeAfter.getTask('D02', 'default')?.status, 'done');
  } finally {
    storeAfter.close();
  }
});

// ── 13. Regression Fix 5: requireVerificationOnStop blocks when only deterministic gate is non-blocking and fails ──
test('regression Fix 5: failing non-blocking deterministic gate cannot satisfy requireVerificationOnStop', async () => {
  const dir = tempDir('symphony-goals-nonblocking-gate-');
  writeGoalsRepo(dir, {
    advisorEnabled: false,
    verifyCommand: '',
    requireVerificationOnStop: true,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    goalsMd: `# Goals

## Goals

### G01 [must] Feature with only non-blocking failing verify gate
Must not exit 0 when the only deterministic gate fails and is non-blocking.

\`\`\`symphony-acceptance
{
  "version": 2,
  "criteria": [
    {
      "id": "advisory_check",
      "text": "Advisory non-blocking verify gate that fails",
      "blocking": false,
      "gates": [{ "kind": "verify", "command": ${JSON.stringify(NODE_FAIL)} }]
    }
  ]
}
\`\`\`
`,
  });

  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Attempting unverified completion.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'looks done', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));

  const exitCode = await cliMain(['run', '--root', dir, '--foreground']);
  assert.equal(exitCode, 2, 'CLI/daemon must NOT exit 0 when the only deterministic gate fails and is non-blocking');
});

// ── 14. Regression Fix 6: CLI --baseline resolves HEAD/branch to immutable SHA and rejects invalid refs before persisting ──
test('regression Fix 6: CLI --baseline resolves HEAD and branch names to immutable SHAs and rejects invalid refs before persisting', async () => {
  const dir = tempDir('symphony-goals-baseline-');
  writeGoalsRepo(dir, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Baseline check\nDone.\n`,
  });
  const head = gitOut(dir, ['rev-parse', 'HEAD']);
  const branch = gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);

  // 1. Invalid ref must fail with exit 4 BEFORE persisting goal_set_state.
  await assert.rejects(
    () => cliMain(['run', '--root', dir, '--baseline', 'does-not-exist-ref', '--foreground']),
    (e: unknown) => (e as { exitCode?: number }).exitCode === 4 && /--baseline/i.test(String(e)),
  );
  const storeBefore = openStore(resolvePaths(dir));
  try {
    assert.equal(storeBefore.getGoalSetState('default'), undefined, 'invalid --baseline must not persist goal_set_state');
  } finally {
    storeBefore.close();
  }

  // 2. `--baseline HEAD` resolves to immutable 40-char commit SHA (not literal "HEAD").
  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Done.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'verified', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));
  assert.equal(await cliMain(['run', '--root', dir, '--baseline', 'HEAD', '--foreground']), 0);
  const storeAfterHead = openStore(resolvePaths(dir));
  try {
    assert.equal(storeAfterHead.getGoalSetState('default')?.base_sha, head, '--baseline HEAD must persist resolved commit SHA');
    assert.notEqual(storeAfterHead.getGoalSetState('default')?.base_sha, 'HEAD');
  } finally {
    storeAfterHead.close();
  }

  // 3. `--baseline <branch>` resolves to immutable 40-char commit SHA (not literal branch name).
  assert.equal(await cliMain(['run', '--root', dir, '--baseline', branch, '--foreground']), 0);
  const storeAfterBranch = openStore(resolvePaths(dir));
  try {
    assert.equal(storeAfterBranch.getGoalSetState('default')?.base_sha, head, '--baseline <branch> must persist resolved commit SHA');
    assert.notEqual(storeAfterBranch.getGoalSetState('default')?.base_sha, branch);
  } finally {
    storeAfterBranch.close();
  }
});

// ── 15. Regression: Protected document edits survive --replan AND subsequent D02 commits in BOTH checkpoint modes ──
for (const checkpointMode of ['ref', 'commit'] as const) {
  test(`regression (checkpointMode=${checkpointMode}): --replan and subsequent D02 commit preserve HEAD, staged, and working content of removed designDoc`, async () => {
    const dir = tempDir(`symphony-goals-union-prot-${checkpointMode}-`);
    writeGoalsRepo(dir, {
      advisorEnabled: false,
      codeReviewCadence: 'off',
      artPassCadence: 'off',
      checkpointMode,
      goalsMd: `---
designDocs:
  - docs/design
  - spec.md
---
# Goals

## Goals

### G01 [must] Implement feature
Follow spec.md.
`,
    });

    // Track spec.md and src/app.ts in HEAD.
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'spec.md'), '# Original Spec\n');
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 1;\n');
    execFileSync('git', ['-C', dir, 'add', 'spec.md', 'src/app.ts']);
    execFileSync('git', ['-C', dir, 'commit', '-qm', 'add spec.md and app.ts']);

    const paths = resolvePaths(dir);
    const { config } = loadConfig(paths);
    const origGoals = loadGoalsDoc(paths.goals);
    const origManifest = buildDesignManifest(paths, config, origGoals);
    const origProtected = resolveProtectedPaths(paths, config, origGoals);
    assert.ok(origProtected.includes('spec.md'), 'spec.md must initially be protected');

    const branch = gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const preSnap = snapshotProtectedDocs(dir, origProtected);
    const preRef = createCheckpoint(dir, 'D01', 'pre-union', { preserveHeadFor: origProtected, captureIndex: true })!;

    // Interrupted task modified src/app.ts; operator removed spec.md from GOALS.md designDocs
    // AND made BOTH a staged edit AND a separate unstaged working edit to spec.md!
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 999;\n');
    writeFileSync(join(dir, 'docs', 'GOALS.md'), `---
designDocs:
  - docs/design
---
# Goals

## Goals

### G01 [must] Implement feature
Spec removed from designDocs.
`);
    writeFileSync(join(dir, 'spec.md'), '# Spec staged content\n');
    execFileSync('git', ['-C', dir, 'add', 'spec.md']);
    writeFileSync(join(dir, 'spec.md'), '# Spec unstaged working content\n');

    writeFileSync(paths.daemonLock, JSON.stringify({ runId: 'crashed-union', pid: 999999, taskSet: 'default', startedAt: new Date().toISOString() }));
    const storeSeed = openStore(paths);
    try {
      storeSeed.createRun({ id: 'crashed-union', pid: 999999, mode: 'goals', status: 'running', currentTaskId: 'D01' });
      storeSeed.upsertTask({
        id: 'D01',
        taskSet: 'default',
        modeScope: 'goals',
        origin: 'goal_gap',
        goalIds: ['G01'],
        title: 'Interrupted task',
        status: 'running',
        preTaskRef: preRef.ref,
        branch,
        preProtectedSnapshotJson: JSON.stringify(preSnap),
        planningGoalsSha256: origGoals.sha256,
        planningDesignSha256: origManifest.sha256,
      });
    } finally {
      storeSeed.close();
    }

    if (checkpointMode === 'ref') {
      // Without --replan in ref mode: crash recovery must STILL detect drift on spec.md and refuse (exit 4)!
      await assert.rejects(
        () => cliMain(['run', '--root', dir, '--foreground']),
        (e: unknown) => (e as { exitCode?: number }).exitCode === 4,
      );
      assert.equal(readFileSync(join(dir, 'spec.md'), 'utf8'), '# Spec unstaged working content\n');
      assert.equal(gitOut(dir, ['show', ':spec.md']), '# Spec staged content');
    }

    // With --replan: supersedes D01, restores src/app.ts, AND executes + commits D02 -> GOALS_MET!
    writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
      decision: 'next_task',
      rationale: 'Implement v2 cleanly after replan',
      goalStatuses: [{ id: 'G01', status: 'unmet', evidence: 'replanning cleanly', remaining: 'update app' }],
      gaps: [{ key: 'update-app', goalIds: ['G01'], severity: 'high', summary: 'update app' }],
      nextTask: {
        title: 'Update app to v2',
        origin: 'goal_gap',
        goalIds: ['G01'],
        gapKey: 'update-app',
        recommendedRole: 'workhorse',
        addressesFindings: [],
        verifyProfiles: [],
        suggestedChecks: [],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
        specMarkdown: '# D02\n## Goal\nUpdate src/app.ts to v = 2.\n\n## Scope\nModify src/app.ts to export v = 2 without touching protected docs.\n\n## Done when\nsrc/app.ts exports v = 2 and verification passes.\n',
      },
      lookahead: [],
    }));
    writeStandardTaskFixtures(dir, 'D02', { writePath: 'src/app.ts', writeContent: 'export const v = 2;\n' });
    writeFakeFixture(dir, 'gap_2.gap_analysis.jsonl', JSON.stringify({
      decision: 'goals_met',
      rationale: 'G01 satisfied by D02.',
      goalStatuses: [{ id: 'G01', status: 'met', evidence: 'src/app.ts updated to v = 2', remaining: '' }],
      gaps: [],
      lookahead: [],
    }));

    const replanExit = await cliMain(['run', '--root', dir, '--replan', '--foreground']);
    assert.equal(replanExit, 0, `--replan + D02 commit + GOALS_MET must succeed in checkpointMode=${checkpointMode}`);

    // D02's code change MUST be committed in HEAD.
    assert.equal(gitOut(dir, ['show', 'HEAD:src/app.ts']), 'export const v = 2;', 'D02 commit must land src/app.ts in HEAD');
    assert.equal(readFileSync(join(dir, 'src', 'app.ts'), 'utf8').replace(/\r\n/g, '\n'), 'export const v = 2;\n');

    // HEAD, staged index, and working tree for removed designDoc `spec.md` MUST ALL remain independently intact!
    assert.equal(gitOut(dir, ['show', 'HEAD:spec.md']), '# Original Spec', 'HEAD:spec.md must NOT be overwritten by D02 commit');
    assert.equal(gitOut(dir, ['show', ':spec.md']), '# Spec staged content', 'staged :spec.md must NOT be replaced by D02 commit');
    assert.equal(readFileSync(join(dir, 'spec.md'), 'utf8').replace(/\r\n/g, '\n'), '# Spec unstaged working content\n', 'working spec.md must remain intact');

    const storeAfter = openStore(paths);
    try {
      assert.equal(storeAfter.getTask('D01', 'default')?.status, 'superseded');
      assert.equal(storeAfter.getTask('D02', 'default')?.status, 'done');
      assert.ok(storeAfter.getTask('D02', 'default')?.final_commit_sha, 'D02 must have a final commit SHA');
    } finally {
      storeAfter.close();
    }
  });

  test(`regression (checkpointMode=${checkpointMode}): untracked previously-protected notes/spec.md inside untracked dir remains untracked and unchanged after --replan, D02, and GOALS_MET`, async () => {
    const dir = tempDir(`symphony-goals-untracked-prot-${checkpointMode}-`);
    writeGoalsRepo(dir, {
      advisorEnabled: false,
      codeReviewCadence: 'off',
      artPassCadence: 'off',
      checkpointMode,
      goalsMd: `---
designDocs:
  - docs/design
  - notes/spec.md
---
# Goals

## Goals

### G01 [must] Implement feature
Follow notes/spec.md.
`,
    });

    // Track src/app.ts in HEAD, while notes/spec.md lives untracked inside an entirely untracked `notes/` directory!
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 1;\n');
    execFileSync('git', ['-C', dir, 'add', 'src/app.ts']);
    execFileSync('git', ['-C', dir, 'commit', '-qm', 'add src/app.ts']);

    mkdirSync(join(dir, 'notes'), { recursive: true });
    writeFileSync(join(dir, 'notes', 'spec.md'), '# Initial Untracked Spec Draft\n');

    const paths = resolvePaths(dir);
    const { config } = loadConfig(paths);
    const origGoals = loadGoalsDoc(paths.goals);
    const origManifest = buildDesignManifest(paths, config, origGoals);
    const origProtected = resolveProtectedPaths(paths, config, origGoals);
    assert.ok(origProtected.includes('notes/spec.md'), 'notes/spec.md must initially be protected');

    const branch = gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const preSnap = snapshotProtectedDocs(dir, origProtected);
    const preRef = createCheckpoint(dir, 'D01', 'pre-untracked', { preserveHeadFor: origProtected, captureIndex: true })!;

    // Interrupted task edits src/app.ts; operator removes notes/spec.md from GOALS.md designDocs and edits the untracked draft.
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 999;\n');
    writeFileSync(join(dir, 'docs', 'GOALS.md'), `---
designDocs:
  - docs/design
---
# Goals

## Goals

### G01 [must] Implement feature
notes/spec.md removed from designDocs.
`);
    const updatedDraft = '# Operator Untracked Spec Draft v2\n';
    writeFileSync(join(dir, 'notes', 'spec.md'), updatedDraft);

    writeFileSync(paths.daemonLock, JSON.stringify({ runId: 'crashed-untracked', pid: 999999, taskSet: 'default', startedAt: new Date().toISOString() }));
    const storeSeed = openStore(paths);
    try {
      storeSeed.createRun({ id: 'crashed-untracked', pid: 999999, mode: 'goals', status: 'running', currentTaskId: 'D01' });
      storeSeed.upsertTask({
        id: 'D01',
        taskSet: 'default',
        modeScope: 'goals',
        origin: 'goal_gap',
        goalIds: ['G01'],
        title: 'Interrupted task',
        status: 'running',
        preTaskRef: preRef.ref,
        branch,
        preProtectedSnapshotJson: JSON.stringify(preSnap),
        planningGoalsSha256: origGoals.sha256,
        planningDesignSha256: origManifest.sha256,
      });
    } finally {
      storeSeed.close();
    }

    writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
      decision: 'next_task',
      rationale: 'Update src/app.ts cleanly',
      goalStatuses: [{ id: 'G01', status: 'unmet', evidence: 'replanning cleanly', remaining: 'update app' }],
      gaps: [{ key: 'update-app', goalIds: ['G01'], severity: 'high', summary: 'update app' }],
      nextTask: {
        title: 'Update app to v2',
        origin: 'goal_gap',
        goalIds: ['G01'],
        gapKey: 'update-app',
        recommendedRole: 'workhorse',
        addressesFindings: [],
        verifyProfiles: [],
        suggestedChecks: [],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
        specMarkdown: '# D02\n## Goal\nUpdate src/app.ts to v = 2.\n\n## Scope\nModify src/app.ts to export v = 2 without touching protected docs.\n\n## Done when\nsrc/app.ts exports v = 2 and verification passes.\n',
      },
      lookahead: [],
    }));
    writeStandardTaskFixtures(dir, 'D02', { writePath: 'src/app.ts', writeContent: 'export const v = 2;\n' });
    writeFakeFixture(dir, 'gap_2.gap_analysis.jsonl', JSON.stringify({
      decision: 'goals_met',
      rationale: 'G01 satisfied by D02.',
      goalStatuses: [{ id: 'G01', status: 'met', evidence: 'src/app.ts updated to v = 2', remaining: '' }],
      gaps: [],
      lookahead: [],
    }));

    const replanExit = await cliMain(['run', '--root', dir, '--replan', '--foreground']);
    assert.equal(replanExit, 0, `--replan + D02 + GOALS_MET must succeed in checkpointMode=${checkpointMode}`);

    // D02 landed src/app.ts in HEAD.
    assert.equal(gitOut(dir, ['show', 'HEAD:src/app.ts']), 'export const v = 2;');

    // notes/spec.md MUST NOT be in HEAD, MUST NOT be staged in the index, MUST remain untracked and unchanged on disk!
    const headFiles = gitOut(dir, ['ls-tree', '-r', '--name-only', 'HEAD']).split(/\r?\n/);
    assert.equal(headFiles.includes('notes/spec.md'), false, 'notes/spec.md must NOT be committed to HEAD');
    assert.equal(gitOut(dir, ['ls-files', '--', 'notes/spec.md']), '', 'notes/spec.md must NOT be tracked/staged in index');
    const untracked = gitOut(dir, ['ls-files', '--others', '--exclude-standard']).split(/\r?\n/);
    assert.ok(untracked.includes('notes/spec.md'), 'notes/spec.md must remain untracked');
    assert.equal(readFileSync(join(dir, 'notes', 'spec.md'), 'utf8').replace(/\r\n/g, '\n'), updatedDraft, 'notes/spec.md working content must remain unchanged');
  });
}

// ── 16. Regression: Goals dry-run suppresses lifecycle hooks (onRunEnd, onHalt) and event pruning ──
test('regression: goals --dry-run suppresses onRunEnd and onHalt hooks and event pruning', async () => {
  const dir = tempDir('symphony-goals-dryhooks-');
  const runEndMarker = join(dir, 'hook-onRunEnd.txt');
  const haltMarker = join(dir, 'hook-onHalt.txt');
  const writeMarkerCmd = (target: string) =>
    `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(target)}, 'ran')`)}`;

  writeGoalsRepo(dir, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] No hooks on dry-run\nVerify dry-run suppresses hooks.\n`,
  });
  const cfgPath = join(dir, '.symphony', 'symphony.config.yaml');
  writeFileSync(cfgPath, `${readFileSync(cfgPath, 'utf8')}
limits:
  maxStreamRows: 1
hooks:
  onRunEnd: ${JSON.stringify(writeMarkerCmd(runEndMarker))}
  onHalt: ${JSON.stringify(writeMarkerCmd(haltMarker))}
`);

  // Seed 4 pre-existing stream events (with maxStreamRows: 1, pruneEvents would delete 3 of them!).
  const paths = resolvePaths(dir);
  const seedStore = openStore(paths);
  try {
    seedStore.createRun({ id: 'prior-run', pid: 999999, mode: 'goals', status: 'done' });
    for (let i = 1; i <= 4; i++) {
      seedStore.addEvent({ runId: 'prior-run', taskSet: 'default', type: 'tool_use', message: `prior stream event ${i}` });
    }
  } finally {
    seedStore.close();
  }

  // Case A: Successful goals dry-run (exit 0) must NOT run onRunEnd or prune events.
  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Dry run preview',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'ok', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));
  assert.equal(await cliMain(['run', '--root', dir, '--dry-run', '--foreground']), 0);
  assert.equal(existsSync(runEndMarker), false, 'goals --dry-run must NOT execute hooks.onRunEnd');
  assert.equal(existsSync(haltMarker), false, 'goals --dry-run must NOT execute hooks.onHalt');

  const checkA = openStore(paths);
  try {
    const priorEvents = checkA.listEvents({ runId: 'prior-run', limit: 20 });
    assert.equal(priorEvents.length, 4, 'goals --dry-run must NOT prune pre-existing stream events');
  } finally {
    checkA.close();
  }

  // Case B: Halted goals dry-run (missing fixture -> exit 3 via haltResult) must NOT run onHalt or onRunEnd!
  writeFileSync(join(dir, '.symphony', 'fixtures', 'gap_1.gap_analysis.jsonl'), JSON.stringify({
    type: 'result',
    subtype: 'error_max_turns',
    is_error: true,
    result: 'authentication failed: invalid api key',
  }) + '\n');
  const haltCode = await cliMain(['run', '--root', dir, '--dry-run', '--foreground']);
  assert.equal(haltCode, 3, 'fatal planner failure during dry-run exits 3');
  assert.equal(existsSync(haltMarker), false, 'goals --dry-run must NOT execute hooks.onHalt');
  assert.equal(existsSync(runEndMarker), false, 'goals --dry-run must NOT execute hooks.onRunEnd after halt');

  const checkB = openStore(paths);
  try {
    const priorEvents = checkB.listEvents({ runId: 'prior-run', limit: 20 });
    assert.equal(priorEvents.length, 4, 'goals --dry-run halt must NOT prune pre-existing stream events');
  } finally {
    checkB.close();
  }
});

// ── 17. P1 #1 + Rec #1 E2E: Repeated stop evaluations never make human approval permanently stale, AND pending approvals batch together ──
test('P1 #1 & Rec #1 E2E: repeated stop evaluations keep human approval valid, and multiple pending approvals batch into one HITL pause', async () => {
  const dir = tempDir('symphony-goals-approve-repeat-');
  const goalsMd = `# Goals

## Goals

### G01 [must] Core release signoff
Verified deterministically and approved by human.

\`\`\`symphony-acceptance
{
  "version": 2,
  "criteria": [
    {
      "id": "core_signoff",
      "text": "Unit tests pass and release lead approves G01",
      "blocking": true,
      "gates": [
        { "kind": "verify", "command": ${JSON.stringify(NODE_PASS)} },
        { "kind": "human", "approver": "dan" }
      ]
    }
  ]
}
\`\`\`

## Stop Criteria

\`\`\`symphony-acceptance
{
  "version": 2,
  "criteria": [
    {
      "id": "final_signoff",
      "text": "Global release signoff",
      "blocking": true,
      "gates": [
        { "kind": "verify", "command": ${JSON.stringify(NODE_PASS)} },
        { "kind": "human", "approver": "dan" }
      ]
    }
  ]
}
\`\`\`
`;
  writeGoalsRepo(dir, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    goalsMd,
  });
  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'All deterministic checks green; awaiting human signoff.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'verified green', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));

  const paths = resolvePaths(dir);
  const { config } = loadConfig(paths);
  const { log } = makeSilentLogger();

  config.goals.requireAdvisorStopApproval=true;
  writeFakeFixture(dir,'goal_stop_audit.goal_stop_audit.jsonl','VERDICT: APPROVED');
  // Run stop evaluation TWICE on the exact same tree to accumulate multiple gate_results rows in SQLite!
  for (let i = 1; i <= 2; i++) {
    const store = openStore(paths);
    try {
      store.createRun({ id: `run-rep-${i}`, pid: process.pid, mode: 'goals', status: 'running' });
      const res = await runGoalLoop({ paths, config, store, runId: `run-rep-${i}`, taskSet: 'default', log });
      assert.equal(res.status, 'paused');
      assert.ok(store.listSessions({runId:`run-rep-${i}`}).some(s=>s.kind==='goal_stop_audit'));
      assert.equal(store.getRun(`run-rep-${i}`)?.goals_approved_tree_sha,null);
      assert.equal(store.listGapAssessments({taskSet:'default'})[0].verify_status,'pending_human');
      store.updateRun(`run-rep-${i}`, {status: res.status, exit_code: res.exitCode});
      assert.equal(res.exitCode, 0, `stop run ${i} must block awaiting human approvals`);
      // Batched HITL: BOTH __goals_global__/final_signoff AND G01/core_signoff must be reported together!
      assert.match(res.reason ?? '', /__goals_global__\/final_signoff/);
      assert.match(res.reason ?? '', /G01\/core_signoff/);
      assert.match(res.reason ?? '', /symphony approve --global final_signoff/);
      assert.match(res.reason ?? '', /symphony approve G01 core_signoff/);
    } finally {
      store.close();
    }
  }

  // Record both approvals once (with historical duplicate gate_results rows present in SQLite!).
  assert.equal(approveCommand(paths, '--global', 'final_signoff', { global: true, approver: 'dan', config, log }), 0);
  assert.equal(approveCommand(paths, 'G01', 'core_signoff', { approver: 'dan', config, log }), 0);

  // Resume: MUST succeed with exit 0 (approvals MUST NOT be permanently stale)!
  const store3 = openStore(paths);
  try {
    store3.createRun({ id: 'run-rep-3', pid: process.pid, mode: 'goals', status: 'running' });
    const res3 = await runGoalLoop({ paths, config, store: store3, runId: 'run-rep-3', taskSet: 'default', log });
    assert.equal(res3.status,'done');
    assert.equal(res3.exitCode, 0, `expected exit 0 after batched approvals across repeated evaluations, got ${res3.exitCode}: ${res3.reason}`);
  } finally {
    store3.close();
  }
});

// ── 18. P1 #2 E2E: Human approval works after --replan when a dirty previously-protected doc was removed from designDocs ──
test('P1 #2 E2E: approveCommand shares effective protected paths with runGoalLoop after --replan removes a dirty designDoc', async () => {
  const dir = tempDir('symphony-goals-approve-replan-');
  const goalsWithSpec = `---
designDocs:
  - docs/design
  - spec.md
---
# Goals

## Goals

### G01 [must] Release signoff
Needs human signoff.

\`\`\`symphony-acceptance
{
  "version": 2,
  "criteria": [
    {
      "id": "signoff",
      "text": "Human approves release",
      "blocking": true,
      "gates": [
        { "kind": "verify", "command": ${JSON.stringify(NODE_PASS)} },
        { "kind": "human", "approver": "dan" }
      ]
    }
  ]
}
\`\`\`
`;
  writeGoalsRepo(dir, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    checkpointMode: 'ref',
    goalsMd: goalsWithSpec,
  });
  writeFileSync(join(dir, 'spec.md'), '# Original Spec\n');
  execFileSync('git', ['-C', dir, 'add', 'spec.md']);
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'add tracked spec.md']);

  const paths = resolvePaths(dir);
  const { config } = loadConfig(paths);
  const origGoals = loadGoalsDoc(paths.goals);
  const origManifest = buildDesignManifest(paths, config, origGoals);
  const origProtected = resolveProtectedPaths(paths, config, origGoals);
  const branch = gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const preSnap = snapshotProtectedDocs(dir, origProtected);
  const preRef = createCheckpoint(dir, 'D01', 'pre', { preserveHeadFor: origProtected, captureIndex: true })!;

  // Remove spec.md from GOALS.md designDocs while spec.md remains dirty in the working tree!
  writeFileSync(join(dir, 'docs', 'GOALS.md'), goalsWithSpec.replace('  - spec.md\n', ''));
  writeFileSync(join(dir, 'spec.md'), '# Operator Uncommitted Spec Draft\n');

  const seedStore = openStore(paths);
  try {
    seedStore.createRun({ id: 'seed-r1', pid: 999999, mode: 'goals', status: 'stopped' });
    seedStore.upsertTask({
      id: 'D01',
      taskSet: 'default',
      modeScope: 'goals',
      origin: 'goal_gap',
      goalIds: ['G01'],
      title: 'Prior task',
      status: 'running',
      preTaskRef: preRef.ref,
      branch,
      preProtectedSnapshotJson: JSON.stringify(preSnap),
      planningGoalsSha256: origGoals.sha256,
      planningDesignSha256: origManifest.sha256,
    });
  } finally {
    seedStore.close();
  }

  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Ready for signoff after replan.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'ready', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));

  const { log } = makeSilentLogger();
  // First run with --replan: supersedes D01 and blocks waiting for G01/signoff (computing nonProtectedTreeSha excluding dirty spec.md).
  const code1 = await cliMain(['run', '--root', dir, '--replan', '--foreground']);
  assert.equal(code1, 0, 'must block waiting for human approval on G01/signoff');

  // approveCommand MUST compute the EXACT SAME effective protected paths (excluding dirty spec.md)!
  const approveExit = approveCommand(paths, 'G01', 'signoff', { approver: 'dan', config, log });
  assert.equal(approveExit, 0);

  // Resume: MUST accept the approval and exit 0 while keeping dirty spec.md untouched!
  const code2 = await cliMain(['run', '--root', dir, '--foreground']);
  assert.equal(code2, 0, 'run after approveCommand must succeed even with dirty previously-protected spec.md');
  assert.equal(readFileSync(join(dir, 'spec.md'), 'utf8'), '# Operator Uncommitted Spec Draft\n');
});

// ── 19. P2 #4 E2E: Unmetered sessions surface warnings & are bounded by limits.maxSessionsPerRun ──
test('P2 #4 E2E: unmetered sessions emit unmetered_usage warnings and halt cleanly under limits.maxSessionsPerRun', async () => {
  const dir = tempDir('symphony-goals-ceilings-');
  writeGoalsRepo(dir, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    extraConfig: `limits:\n  maxCostUsdPerRun: 5\n  maxSessionsPerRun: 2`,
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Feature\nBuild src/app.ts.\n`,
  });

  // Unmetered fake fixture (no total_cost_usd field, only usage tokens — just like Codex!).
  const writeUnmeteredFixture = (name: string, text: string) => {
    const fdir = join(dir, '.symphony', 'fixtures');
    mkdirSync(fdir, { recursive: true });
    writeFileSync(join(fdir, name), JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      usage: { input_tokens: 1200, output_tokens: 300 },
    }) + '\n');
  };

  writeUnmeteredFixture('gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'next_task',
    rationale: 'Build src/app.ts',
    goalStatuses: [{ id: 'G01', status: 'unmet', evidence: 'missing', remaining: 'build' }],
    gaps: [{ key: 'build-app', goalIds: ['G01'], severity: 'high', summary: 'missing app' }],
    nextTask: {
      title: 'Build app',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'build-app',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
      specMarkdown: '# D01\n## Goal\nCreate src/app.ts.\n\n## Scope\nWrite src/app.ts.\n\n## Done when\nVerify passes.\n',
    },
    lookahead: [],
  }));
  writeUnmeteredFixture('D01.ralph_start.jsonl', JSON.stringify({ recommendedRole: 'workhorse', brief: 'Build', subtasks: [], sliceComplete: false }));
  writeUnmeteredFixture('D01.execution.jsonl', 'Done.\nSYMPHONY_RESULT\nstatus: done\nsummary: done\nEND_SYMPHONY_RESULT');

  const code = await cliMain(['run', '--root', dir, '--foreground']);
  assert.equal(code, 3, 'run must halt with exit 3 (budget) when limits.maxSessionsPerRun=2 is reached by unmetered sessions');

  const paths = resolvePaths(dir);
  const store = openStore(paths);
  try {
    const run = store.latestRun()!;
    assert.equal(run.halt_category, 'budget');
    assert.match(run.halt_reason ?? '', /maxSessionsPerRun/i);
    const events = store.listEvents({ runId: run.id, limit: 50 });
    assert.ok(events.some((e) => e.type === 'unmetered_usage'), 'must record unmetered_usage warning when cost_usd is missing under maxCostUsdPerRun');
    const sessions = store.listSessions({ runId: run.id });
    assert.equal(sessions.length, 2, 'execution must stop once maxSessionsPerRun=2 is hit');
  } finally {
    store.close();
  }
});

// ── 20. P2 #5 E2E: Verification context refreshes after each task so Gap Analysis #2 sees post-D01 verify results ──
test('P2 #5 E2E: subsequent Gap Analysis receives refreshed post-task verification evidence instead of stale Cycle 1 baseline', async () => {
  const dir = tempDir('symphony-goals-refresh-verify-');
  const checkCmd = `${JSON.stringify(process.execPath)} -e "process.exit(require('fs').existsSync('src/ready.txt') ? 0 : 1)"`;
  writeGoalsRepo(dir, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    verifyCommand: checkCmd,
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Create ready marker\nCreate src/ready.txt so verification passes.\n`,
  });

  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'next_task',
    rationale: 'Create src/ready.txt so baseline verify turns green',
    goalStatuses: [{ id: 'G01', status: 'unmet', evidence: 'baseline verify failing because src/ready.txt missing', remaining: 'create src/ready.txt' }],
    gaps: [{ key: 'create-ready', goalIds: ['G01'], severity: 'high', summary: 'src/ready.txt missing' }],
    nextTask: {
      title: 'Create src/ready.txt',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'create-ready',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Highest-value remaining step for active goal.',
      alternativesDeferred: 'No other actionable higher-priority gaps remain.',
      specMarkdown: '# D01\n## Goal\nCreate src/ready.txt.\n\n## Scope\nWrite src/ready.txt.\n\n## Done when\nsrc/ready.txt exists and verify exits 0.\n',
    },
    lookahead: [],
  }));
  writeStandardTaskFixtures(dir, 'D01', { writePath: 'src/ready.txt', writeContent: 'ready\n' });
  writeFakeFixture(dir, 'gap_2.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Post-D01 verify is green and src/ready.txt exists.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'src/ready.txt created and verify passed', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));

  const paths = resolvePaths(dir);
  const { config } = loadConfig(paths);
  const store = openStore(paths);
  try {
    store.createRun({ id: 'run-refresh-1', pid: process.pid, mode: 'goals', status: 'running' });
    const { log } = makeSilentLogger();
    const res = await runGoalLoop({ paths, config, store, runId: 'run-refresh-1', taskSet: 'default', log });
    assert.equal(res.exitCode, 0, `expected exit 0, got ${res.exitCode}: ${res.reason}`);

    const gapSessions = store.listSessions({ runId: 'run-refresh-1' }).filter((s) => s.kind === 'gap_analysis');
    assert.equal(gapSessions.length, 2);
    const prompt1 = readFileSync(gapSessions[0].prompt_path!, 'utf8');
    const prompt2 = readFileSync(gapSessions[1].prompt_path!, 'utf8');
    assert.match(prompt1, /Initial baseline verify.*fail \(exit 1\)/s, 'gap_1 must see initial failing baseline');
    assert.match(prompt2, /After D01 \(done.*pass/s, 'gap_2 must see refreshed post-D01 passing verify evidence');
    assert.doesNotMatch(prompt2, /Initial baseline verify/s, 'gap_2 must NOT show stale Cycle 1 baseline summary');
  } finally {
    store.close();
  }
});

// ── 21. P1 #1 E2E: Central ceiling enforcement blocks goal_stop_audit (2nd session) under maxSessionsPerRun=1 ──
test('P1 #1 E2E: maxSessionsPerRun=1 centrally blocks goal_stop_audit after gap_analysis (never runs 2 sessions or exits 0)', async () => {
  const dir = tempDir('symphony-goals-cap1-');
  writeGoalsRepo(dir, {
    advisorEnabled: true,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    extraConfig: `limits:\n  maxSessionsPerRun: 1`,
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Ready\nAlready ready for stop audit.\n`,
  });
  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'G01 is met and ready for stop audit.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'verified ready', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));
  writeFakeFixture(dir, 'goal_stop_audit.goal_stop_audit.jsonl', 'VERDICT: APPROVED');

  const code = await cliMain(['run', '--root', dir, '--foreground']);
  assert.equal(code, 3, 'maxSessionsPerRun=1 must halt with exit 3 before launching goal_stop_audit');

  const store = openStore(resolvePaths(dir));
  try {
    const run = store.latestRun()!;
    assert.equal(run.halt_category, 'budget', `expected budget halt, got ${run.halt_category}: ${run.halt_reason}`);
    assert.match(run.halt_reason ?? '', /maxSessionsPerRun/i);
    const sessions = store.listSessions({ runId: run.id });
    assert.equal(sessions.length, 1, `strictly at most 1 session may launch (got ${sessions.map((s) => s.kind).join(', ')})`);
    assert.equal(sessions[0].kind, 'gap_analysis');
  } finally {
    store.close();
  }
});

// ── 22. Additional #1 & #2 E2E: Final reviews run BEFORE requesting human approval, AND approval/resume commands preserve CLI overrides ──
test('Additional #1 & #2 E2E: stop protocol runs code_review before pausing on human approval and preserves --set/--goals/--config/--mode overrides', async () => {
  const dir = tempDir('symphony-goals-review-before-human-');
  const customGoals = join(dir, 'docs', 'CUSTOM_GOALS.md');
  const customCfg = join(dir, 'custom.symphony.yaml');
  writeGoalsRepo(dir, {
    advisorEnabled: false,
    codeReviewCadence: 'every_task',
    artPassCadence: 'off',
  });
  // Write a custom goals file and custom config with a named taskSet `pilot`!
  writeFileSync(customGoals, `# Custom Goals

## Goals

### G01 [must] Release candidate
Must pass verify, code review, and human signoff.

\`\`\`symphony-acceptance
{
  "version": 2,
  "criteria": [
    {
      "id": "rc_signoff",
      "text": "Tests pass and lead approves RC",
      "blocking": true,
      "gates": [
        { "kind": "verify", "command": ${JSON.stringify(NODE_PASS)} },
        { "kind": "human", "approver": "dan" }
      ]
    }
  ]
}
\`\`\`
`);
  writeFileSync(customCfg, readFileSync(join(dir, '.symphony', 'symphony.config.yaml'), 'utf8') + `\ntaskSets:\n  - name: pilot\n    mode: goals\n`);
  execFileSync('git', ['-C', dir, 'add', 'docs/CUSTOM_GOALS.md', 'custom.symphony.yaml']);
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'add custom goals and config']);

  // Cycle 1: Gap 1 says goals_met, but final code_review finds a blocking `high` issue!
  // Stop protocol MUST run code_review BEFORE asking for human approval and downgrade to CONTINUE!
  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Looks done, running stop checks.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'baseline verify green', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));
  writeFakeFixture(dir, 'code_review.code_review.jsonl', JSON.stringify({
    verdict: 'needs_work',
    summary: 'Found high bug before human signoff',
    resolvedFindingKeys: [],
    newFindings: [{
      findingKey: 'bug-before-signoff',
      severity: 'high',
      category: 'correctness',
      title: 'Fix edge case before signoff',
      detail: 'Must fix edge case before human approval',
      files: ['README.md'],
      recommendation: 'Patch src/fix.ts',
    }],
  }));
  // Cycle 2: Gap 2 fixes the finding via D01, then D01 code_review is clean, then Gap 3 says goals_met -> NOW blocks for human approval!
  writeFakeFixture(dir, 'gap_2.gap_analysis.jsonl', JSON.stringify({
    decision: 'next_task',
    rationale: 'Fix blocking review finding before asking human to sign off.',
    goalStatuses: [{ id: 'G01', status: 'partial', evidence: 'open blocking finding bug-before-signoff', remaining: 'fix bug' }],
    gaps: [{ key: 'bug-before-signoff', goalIds: ['G01'], severity: 'high', summary: 'fix edge case' }],
    nextTask: {
      title: 'Fix edge case before signoff',
      origin: 'code_review',
      goalIds: ['G01'],
      gapKey: 'bug-before-signoff',
      recommendedRole: 'workhorse',
      addressesFindings: ['bug-before-signoff'],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Blocking review finding must be fixed before human signoff.',
      alternativesDeferred: 'None — only remaining blocker.',
      specMarkdown: '## Goal\nFix edge case in src/fix.ts.\n\n## Scope\nAdd src/fix.ts.\n\n## Done when\nVerify passes and finding is resolved.\n',
    },
    lookahead: [],
  }));
  writeStandardTaskFixtures(dir, 'D01', { writePath: 'src/fix.ts', writeContent: 'export const fixed = true;\n',
    extraLines: [{ type: 'fake_write', path: '.symphony/fixtures/code_review.code_review.jsonl',
      content: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify({ verdict: 'clean', summary: 'Integration fixed' }) }) }],
  });
  writeFakeFixture(dir, 'gap_3.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Blocking finding fixed; ready for final review + human signoff.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'src/fix.ts landed', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));
  writeFakeFixture(dir, 'D01.code_review.jsonl', JSON.stringify({
    verdict: 'clean',
    summary: 'Edge case fixed cleanly.',
    resolvedFindingKeys: ['bug-before-signoff'],
    newFindings: [],
  }));

  const code1 = await cliMain([
    'run', '--root', dir, '--set', 'pilot', '--goals', customGoals, '--config', customCfg, '--mode', 'goals', '--foreground',
  ]);
  assert.equal(code1, 0, 'must fix code_review finding autonomously first, then pause for human approval once clean');

  const paths = resolvePaths(dir, { goals: customGoals });
  const store = openStore(paths);
  try {
    // D01 MUST have executed (proving Gap 1 downgraded to CONTINUE on blocking code_review instead of pausing on human approval first!).
    assert.equal(store.getTask('D01', 'pilot')?.status, 'done', 'blocking code_review finding must be fixed before pausing on human approval');
    const handoff = store.listNotes({ taskSet: 'pilot', category: 'handoff', limit: 10 })
      .find((n) => /Pending human approvals/i.test(n.title));
    assert.ok(handoff, 'must record batched pending human approval handoff after reviews are clean');
    assert.match(handoff.content, /--set pilot/, 'generated approve/resume commands must preserve --set');
    assert.match(handoff.content, /--goals /, 'generated approve/resume commands must preserve --goals');
    assert.match(handoff.content, /--config /, 'generated approve/resume commands must preserve --config');
    assert.match(handoff.content, /symphony run .*--mode goals/, 'generated resume command must preserve --mode');
  } finally {
    store.close();
  }
});

// ── 23. Additional #3 E2E: Persisted selection_context survives interrupted-task recovery and reaches Advisor pre-review ──
test('Additional #3 E2E: selectionRationale and alternativesDeferred persist in SQLite and reach Advisor pre-review on task recovery', async () => {
  const dir = tempDir('symphony-goals-selection-persist-');
  writeGoalsRepo(dir, {
    advisorEnabled: true,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    goalsMd: `# Goals\n\n## Goals\n\n### G01 [must] Core module\nCreate src/core.ts.\n`,
  });

  const paths = resolvePaths(dir);
  const { config } = loadConfig(paths);
  const goalsDoc = loadGoalsDoc(paths.goals);
  const manifest = buildDesignManifest(paths, config, goalsDoc);

  // Seed an interrupted pending task D01 with persisted selection_context (simulating crash right after synthesis).
  const seed = openStore(paths);
  try {
    seed.upsertTask({
      id: 'D01',
      taskSet: 'default',
      modeScope: 'goals',
      origin: 'goal_gap',
      goalIds: ['G01'],
      title: 'Recovered D01',
      status: 'pending',
      specMarkdown: '## Goal\nCreate src/core.ts.\n\n## Scope\nWrite src/core.ts.\n\n## Done when\nVerify passes.\n',
      selectionContext: 'Why highest-value next action: Unblocks every downstream module.\nAlternatives deferred: Deferred polish until core lands.',
      planningGoalsSha256: goalsDoc.sha256,
      planningDesignSha256: manifest.sha256,
    });
  } finally {
    seed.close();
  }

  writeStandardTaskFixtures(dir, 'D01', { writePath: 'src/core.ts', writeContent: 'export const core = 1;\n' });
  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'Recovered D01 satisfied G01.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'src/core.ts landed', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));
  writeFakeFixture(dir, 'goal_stop_audit.goal_stop_audit.jsonl', 'VERDICT: APPROVED');

  const store = openStore(paths);
  try {
    store.createRun({ id: 'run-sel-1', pid: process.pid, mode: 'goals', status: 'running' });
    const { log } = makeSilentLogger();
    const res = await runGoalLoop({ paths, config, store, runId: 'run-sel-1', taskSet: 'default', log });
    assert.equal(res.exitCode, 0, `expected exit 0, got ${res.exitCode}: ${res.reason}`);

    const preSess = store.listSessions({ runId: 'run-sel-1' }).find((s) => s.kind === 'advisor_pre');
    assert.ok(preSess?.prompt_path, 'advisor_pre session must have recorded prompt');
    const prePrompt = readFileSync(preSess.prompt_path, 'utf8');
    assert.match(prePrompt, /Unblocks every downstream module/, 'recovered task selectionRationale must reach Advisor pre-review');
    assert.match(prePrompt, /Deferred polish until core lands/, 'recovered task alternativesDeferred must reach Advisor pre-review');
  } finally {
    store.close();
  }
});

// ── 24. Final correction #1 E2E: Built CLI approval receipt always generates goals-mode resume command even when config defaults to roadmap ──
test('Final correction #1 E2E: built CLI goal approval receipt generates goals-mode resume command when execution.mode defaults to roadmap', () => {
  const dir = tempDir('symphony-goals-resume-mode-');
  const distCli = join(import.meta.dirname, '..', 'dist', 'cli.js');
  writeGoalsRepo(dir, {
    advisorEnabled: false,
    codeReviewCadence: 'off',
    artPassCadence: 'off',
    goalsMd: `# Goals

## Goals

### G01 [must] Release signoff
Needs human approval.

\`\`\`symphony-acceptance
{
  "version": 2,
  "criteria": [
    {
      "id": "signoff",
      "text": "Lead approves release",
      "blocking": true,
      "gates": [
        { "kind": "verify", "command": ${JSON.stringify(NODE_PASS)} },
        { "kind": "human", "approver": "dan" }
      ]
    }
  ]
}
\`\`\`
`,
  });
  // Switch default config to `execution.mode: roadmap` AND add a roadmap task T01 (with NO fixtures)
  // so accidentally resuming in roadmap mode would fail immediately!
  const cfgPath = join(dir, '.symphony', 'symphony.config.yaml');
  writeFileSync(cfgPath, readFileSync(cfgPath, 'utf8').replace('mode: goals', 'mode: roadmap'));
  mkdirSync(join(dir, 'docs', 'tasks'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'ROADMAP.md'), '# Roadmap\n\n## Phase 1\n\n- [ ] T01 — Roadmap task → [tasks/01-task.md](tasks/01-task.md)\n');
  writeFileSync(join(dir, 'docs', 'tasks', '01-task.md'), '# T01\nRoadmap task should never run.\n');
  execFileSync('git', ['-C', dir, 'add', 'docs/ROADMAP.md', 'docs/tasks/01-task.md']);
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'add roadmap alongside goals']);

  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'G01 ready for human signoff.',
    goalStatuses: [{ id: 'G01', status: 'met', evidence: 'verified ready', remaining: '' }],
    gaps: [],
    lookahead: [],
  }));

  const parseShellArgs = (cmd: string): string[] => {
    const out: string[] = [];
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cmd)) !== null) out.push(m[1] ?? m[2] ?? m[3]);
    return out;
  };

  // Step 1: Run built CLI in goals mode -> pauses awaiting human approval and writes exact approve command.
  let step1Status = 0;
  try {
    execFileSync(process.execPath, [distCli, 'run', '--mode', 'goals', '--foreground'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  } catch (e) {
    step1Status = (e as { status?: number }).status ?? 1;
  }
  assert.equal(step1Status, 0, 'initial goals run must pause awaiting human approval');

  const paths = resolvePaths(dir);
  let approveCmdLine = '';
  const store1 = openStore(paths);
  try {
    const handoff = store1.listNotes({ taskSet: 'default', category: 'handoff', limit: 5 })
      .find((n) => /Pending human approvals/i.test(n.title));
    assert.ok(handoff, 'pending human approval handoff note must be recorded');
    const approveMatch = /run `(symphony approve [^`]+)`/.exec(handoff.content);
    assert.ok(approveMatch, `expected generated approve command in handoff: ${handoff.content}`);
    approveCmdLine = approveMatch[1];
    assert.match(handoff.content, /Then resume with `symphony run --mode goals`/, 'handoff resume instruction must include --mode goals');
  } finally {
    store1.close();
  }

  // Step 2: Execute the EXACT generated `symphony approve ...` command via built CLI and capture its receipt!
  const approveArgs = parseShellArgs(approveCmdLine).slice(1); // strip leading "symphony"
  const approveOut = execFileSync(process.execPath, [distCli, ...approveArgs], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  const resumeMatch = /re-run `(symphony run[^`]*)`/.exec(approveOut);
  assert.ok(resumeMatch, `approval receipt must print exact resume command; got:\n${approveOut}`);
  const resumeCmdLine = resumeMatch[1];
  assert.match(resumeCmdLine, /--mode goals\b/, `goal approval receipt MUST explicitly specify --mode goals; got: ${resumeCmdLine}`);

  // Step 3: Follow the EXACT generated resume command (+ --foreground) via built CLI -> must resume goals mode and exit 0!
  const resumeArgs = [...parseShellArgs(resumeCmdLine).slice(1), '--foreground'];
  execFileSync(process.execPath, [distCli, ...resumeArgs], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });

  const store2 = openStore(paths);
  try {
    const latestRun = store2.latestRun()!;
    assert.equal(latestRun.mode, 'goals', 'resumed run must execute in goals mode, not roadmap mode');
    assert.equal(latestRun.status, 'done');
    assert.ok(latestRun.goals_approved_tree_sha, 'resumed goals run must confirm GOALS_MET');
    assert.equal(store2.getTask('T01', 'default'), undefined, 'roadmap task T01 must never have been executed');
  } finally {
    store2.close();
  }
});

function oneSlice(content: string, verdict = 'clean') {
  const dir = tempDir('symphony-contract-');
  writeGoalsRepo(dir);
  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'next_task',
    rationale: 'Implement core src/app.ts to satisfy G01',
    goalStatuses: [
      { id: 'G01', status: 'unmet', evidence: 'src/app.ts missing', remaining: 'create src/app.ts' },
      { id: 'G02', status: 'deferred', evidence: 'optional', remaining: 'not needed' },
    ],
    gaps: [{ key: 'missing-app', goalIds: ['G01'], severity: 'high', summary: 'src/app.ts does not exist' }],
    nextTask: {
      title: 'Implement app module',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'missing-app',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: ['unit'],
      suggestedChecks: ['verify greet export'],
      selectionRationale: 'G01 is the only mandatory goal and blocks completion.',
      alternativesDeferred: 'G02 is optional polish deferred until G01 passes.',
      specMarkdown: '# D01\n## Goal\nImplement greet().\n\n## Scope\nAdd src/app.ts exporting greet().\n\n## Done when\nThe export works and tests pass.\n',
    },
    lookahead: [{ title: 'Review and finalize', goalIds: ['G01'] }],
  }));
  writeStandardTaskFixtures(dir, 'D01', { writePath: 'src/app.ts', writeContent: content });
  const review = JSON.stringify({ verdict, summary: 'Checked greet', newFindings: [], resolvedFindingKeys: [] });
  writeFakeFixture(dir, 'D01.code_review.jsonl', review);
  writeFakeFixture(dir, 'code_review.code_review.jsonl', review);
  writeFakeFixture(dir, 'gap_2.gap_analysis.jsonl', JSON.stringify({
    decision: 'goals_met',
    rationale: 'G01 is implemented, verified, and clean after code review.',
    goalStatuses: [
      { id: 'G01', status: 'met', evidence: 'src/app.ts implements greet, tests pass, review clean', remaining: '' },
      { id: 'G02', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [],
    lookahead: [],
  }));
  writeFakeFixture(dir, 'goal_stop_audit.goal_stop_audit.jsonl', 'VERDICT: APPROVED');
  const paths = resolvePaths(dir);
  const { config } = loadConfig(paths);
  const store = openStore(paths);
  const runId = 'contract';
  store.createRun({ id: runId, pid: process.pid, mode: 'goals', status: 'running' });
  return { dir, config, store, run: (cli?: CliOverrides) => runGoalLoop({ paths, config, store, runId, cli, taskSet: 'default', log: makeSilentLogger().log }) };
}

test('contradictory needs_work cannot approve the tree', async () => {
  const { run, store } = oneSlice('export const unrelated = 1;', 'needs_work');
  try {
    await run();
    assert.equal(store.getRun('contract')?.goals_approved_tree_sha, null);
    assert.equal(store.listReviewPasses()[0]?.status, 'failed');
    assert.equal(store.listSessions().filter(s => s.kind === 'code_review').length, 2);
  } finally { store.close(); }
});

test('review_unavailable restart reissues only the unfinished task review before planning and credits delivery', async t => {
  const { dir, config, store, run } = oneSlice('export function greet(){return 42}');
  t.after(() => store.close());
  config.models.advisor = { provider: 'fake', model: 'reviewer' };
  config.goals.artPass.cadence = 'every_task';
  writeFakeFixture(dir, 'D01.art_pass.jsonl', 'unusable result');
  const first = await run();
  assert.equal(first.halt?.category, 'review_unavailable', first.reason);
  const [code, failed] = store.listReviewPasses();
  assert.equal(code.status, 'completed');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.verdict, null);
  assert.equal(failed.completed_at, null);
  const task = store.getTask('D01')!;
  const credited = () => reviewedDelivery(store, task, failed.reviewed_tree_sha, new Set());
  assert.equal(credited(), false);

  store.updateRun('contract', { status: 'halted', halt_category: first.halt!.category });
  const runId = 'restart';
  store.createRun({ id: runId, pid: process.pid, mode: 'goals', status: 'running' });
  writeFakeFixture(dir, 'D01.art_pass.jsonl', JSON.stringify({ verdict: 'clean', summary: 'Reviewed' }));
  writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
    decision: 'blocked', blockScope: 'global', rationale: 'Need input', blockReason: 'Need input', resumeInstructions: 'Provide input',
    goalStatuses: [{ id: 'G01', status: 'blocked', evidence: 'Source not supplied', remaining: 'input' }, { id: 'G02', status: 'deferred' }],
    gaps: [], lookahead: [],
  }));
  const result = await runGoalLoop({ paths: resolvePaths(dir), config, store, runId, taskSet: 'default', log: makeSilentLogger().log });
  assert.match(result.reason ?? '', /Need input/);
  assert.deepEqual(store.listSessions({ runId }).map(s => s.kind), ['art_pass', 'gap_analysis']);
  assert.deepEqual(store.getReviewPass(code.id), code);
  assert.deepEqual(store.getReviewPass(failed.id), { ...failed, status: 'superseded' });
  const [replacement] = store.listReviewPasses({ passKind: 'art_pass', status: 'completed' });
  assert.equal(replacement.run_id, runId);
  assert.equal(replacement.source_task_id, task.id);
  assert.equal(replacement.base_sha, failed.base_sha);
  assert.deepEqual(replacement.coveredFiles, failed.coveredFiles);
  assert.equal(credited(), true);
});

test('a clean review cannot replace the required greet behavior check', async () => {
  for (const pass of [false, true]) {
    const { run, config, store } = oneSlice(pass ? 'export function greet(){return 42}' : 'export const unrelated = 1;');
    try {
      config.verify.profiles.unit = `node -e "if(require('./src/app.ts').greet() !== 42) process.exit(1)"`;
      await run();
      assert.equal(Boolean(store.getRun('contract')?.goals_approved_tree_sha), pass);
    } finally { store.close(); }
  }
});

function splitGoal(finalValue: number) {
  const ctx = oneSlice('unexpected parent execution');
  ctx.config.halt.maxAttemptsPerTask = 1;
  ctx.config.verify.repair = false;
  ctx.config.goals.baselineVerifyOnStart = false;
  ctx.config.verify.command = `node -e "if(!require('fs').existsSync('src/app.ts')) process.exit(1)"`;
  ctx.config.verify.profiles.unit = `node -e "if(require('./src/app.ts').greet() !== 42) process.exit(1)"`;
  writeFakeFixture(ctx.dir, 'D01.ralph_start.jsonl', JSON.stringify({
    sliceComplete: false, subtasks: [
      { id: 'D01.1', title: 'Collect evidence' },
      { id: 'D01.2', title: 'Deliver result', depends_on: ['D01.1'] },
    ],
  }));
  for (const [id, value] of [['D01.1', 0], ['D01.2', finalValue]] as const) {
    writeFixtureEvents(ctx.dir, id + '.execution.jsonl', [
      { type: 'fake_write', path: 'src/app.ts', content: `export function greet(){return ${value}}` },
      'SYMPHONY_RESULT\nstatus: done\nsummary: slice complete\nEND_SYMPHONY_RESULT',
    ]);
  }
  return ctx;
}

test('intermediate children run the baseline and the final child must pass the parent profile', async () => {
  for (const value of [42, 1]) {
    const { run, store } = splitGoal(value);
    try {
      await run();
      const first = store.getTask('D01.1')!;
      assert.equal(first.status, 'done');
      assert.equal(first.attempts, 0);
      assert.equal(first.verification_state, 'passed');
      assert.equal(store.getTask('D01.2')?.status, value === 42 ? 'done' : 'failed');
      const parent = store.getTask('D01')!;
      assert.equal(parent.status, value === 42 ? 'done' : 'failed');
      assert.equal(parent.verification_state, value === 42 ? 'passed' : 'failed');
      assert.equal(Boolean(parent.verified_tree_sha), value === 42);
      assert.equal(store.listSessions().some(s => s.kind === 'advisor_post'), value === 42);
      assert.equal(Boolean(store.getRun('contract')?.goals_approved_tree_sha), value === 42);
    } finally { store.close(); }
  }
});

test('a lightweight child check never substitutes for final baseline or profile verification', async () => {
  for (const failure of ['none', 'child', 'baseline', 'profile']) {
    const { run, store, config, dir } = splitGoal(failure === 'profile' ? 1 : 42);
    try {
      config.verify.intermediateCommand = failure === 'child' ? 'node -e "process.exit(1)"' :
        'node -e "require(\'fs\').writeFileSync(\'.symphony/child-check\', \'ran\')"';
      // Only the last child can pass this baseline.
      config.verify.command = failure === 'baseline' ? 'node -e "process.exit(1)"' :
        'node -e "if(!require(\'./src/app.ts\').greet()) process.exit(1)"';
      await run();
      const child = store.getTask('D01.1')!;
      assert.equal(child.status, failure === 'child' ? 'failed' : 'done', failure);
      assert.equal(child.verification_state, failure === 'child' ? 'failed' : 'unverified');
      assert.equal(child.verified_tree_sha, null);
      assert.equal(existsSync(join(dir, '.symphony/child-check')), failure !== 'child');
      assert.equal(store.getTask('D01')!.status, failure === 'none' ? 'done' : 'failed', failure);
      assert.equal(store.listSessions().some(s => s.kind === 'advisor_post'), failure === 'none');
      assert.equal(Boolean(store.getRun('contract')?.goals_approved_tree_sha), failure === 'none');
    } finally { store.close(); }
  }
});

test('retrying a failed child after an intermediate baseline failure preserves its original checkpoint', async () => {
  const { run, dir, store, config } = splitGoal(42);
  try {
    config.git.commitPerSession = false;
    config.verify.command = `node -e "if(!require('fs').existsSync('.symphony/ready')) process.exit(1)"`;
    await run();
    assert.equal(store.getTask('D01.1')?.status, 'failed');
    assert.equal(store.getTask('D01.1')?.attempts, 1);
    assert.equal(store.getTask('D01.2')?.status, 'pending');
    assert.equal(store.getTask('D01')?.verified_tree_sha, null);
    assert.equal(store.listSessions().some(s => s.kind === 'advisor_post'), false);
    const before = store.getTask('D01')!.pre_task_ref;
    assert.ok(before);
    writeFileSync(join(dir, '.symphony/ready'), 'ready');
    store.createRun({ id: 'retry', pid: process.pid, mode: 'goals', status: 'running' });
    await runGoalLoop({ paths: resolvePaths(dir), config, store, runId: 'retry', taskSet: 'default',
      log: makeSilentLogger().log, flags: { retry: true, maxTasks: 1 } });
    assert.equal(store.getTask('D01.1')?.attempts, 0);
    assert.equal(store.getTask('D01')?.status, 'done');
    assert.equal(store.getTask('D01')?.pre_task_ref, before);
  } finally { store.close(); }
});

test('an intermediate checkpoint cannot certify the parent, even without baseline commands', async () => {
  const { run, config, store } = splitGoal(42);
  try {
    config.verify.command = '';
    config.ralph.maxSessionsPerTask = 1;
    await run();
    const child = store.getTask('D01.1')!;
    assert.equal(child.status, 'done');
    assert.equal(child.verification_state, 'unverified');
    assert.equal(store.getTask('D01.2')?.status, 'pending');
    const parent = store.getTask('D01')!;
    assert.equal(parent.status, 'blocked');
    assert.equal(parent.verification_state, 'unverified');
    assert.equal(parent.verified_tree_sha, null);
  } finally { store.close(); }
});

test('a continuation promoted by Ralph cannot skip deferred profiles', async () => {
  const { dir, run, config, store } = oneSlice('export const incomplete = true');
  try {
    config.verify.profiles.unit = NODE_FAIL;
    config.verify.repair = false;
    const file = join(dir, '.symphony/fixtures/D01.execution.jsonl');
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll('status: done', 'status: continue'));
    await run();
    const parent = store.getTask('D01')!;
    assert.equal(parent.status, 'failed');
    assert.equal(parent.verification_state, 'failed');
    assert.match(parent.summary!, /profile:unit/);
    assert.equal(parent.attempts, 0);
    assert.equal(store.listSessions().some(s => s.kind === 'advisor_post'), false);
  } finally { store.close(); }
});

function repairSlice(compatible = false) {
  const ctx = oneSlice('export function greet(){return 1}');
  ctx.config.verify.repair = true;
  const check = (expected: string) => `node -e "if(!require('fs').readFileSync('src/app.ts','utf8').includes('${expected}')) process.exit(1)"`;
  ctx.config.verify.command = check(compatible ? 'greet' : 'return 1');
  ctx.config.verify.profiles.unit = check('return 2');
  writeFixtureEvents(ctx.dir, 'D01.verify_repair.jsonl', [
    { type: 'fake_write', path: 'src/app.ts', content: 'export function greet(){return 2}' },
    'Fixed.\nSYMPHONY_RESULT\nstatus: done\nsummary: fixed\nEND_SYMPHONY_RESULT',
  ]);
  return ctx;
}

test('a repair must pass A and B on one tree within one budget', async () => {
  for (const compatible of [false, true]) {
    const { run, store } = repairSlice(compatible);
    try {
      await run();
      assert.equal(store.getTask('D01')?.status === 'done', compatible);
      assert.equal(store.getTask('D01')?.verification_state, compatible ? 'passed' : 'failed');
      assert.equal(store.listSessions().filter(s => s.kind === 'verify_repair').length, 1);
    } finally { store.close(); }
  }
});

test('greenfield progress remains unverified when the plan is empty', async () => {
  const { run, config, store, dir } = oneSlice('export const greet = 42;');
  try {
    const file = join(dir, '.symphony/fixtures/gap_1.gap_analysis.jsonl');
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll('[\\"unit\\"]', '[]'));
    config.verify.command = '';
    await run();
    assert.equal(store.getTask('D01')?.verification_state, 'unverified');
    assert.equal(store.getRun('contract')?.goals_approved_tree_sha, null);
  } finally { store.close(); }
});

test('repair cannot launch after the parent session cap', async () => {
  const { run, store, config } = repairSlice(true);
  try {
    config.ralph.maxSessionsPerTask = 1;
    await run();
    assert.equal(store.listSessions().some(s => s.kind === 'verify_repair'), false);
    assert.equal(store.getRun('contract')?.goals_approved_tree_sha, null);
  } finally { store.close(); }
});

test('even a failed repair stops on protected drift and preserves operator files', async () => {
  const { run, store, dir } = repairSlice(true);
  try {
    writeFixtureEvents(dir, 'D01.verify_repair.jsonl', [
      { type: 'fake_write', path: 'docs/GOALS.md', content: 'operator edit' },
      { type: 'fake_exit', code: 1 },
    ]);
    await run();
    assert.equal(readFileSync(join(dir, 'docs/GOALS.md'), 'utf8'), 'operator edit');
    assert.equal(store.getTask('D01')?.status, 'blocked');
    assert.ok(store.listEvents().some(e => e.type === 'protected_docs_modified'));
  } finally { store.close(); }
});

test('Ralph Start cannot downgrade an escalated worker or its repair', async () => {
  const { dir, run, store } = repairSlice(true);
  try {
    const file = join(dir, '.symphony/fixtures/gap_1.gap_analysis.jsonl');
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll('workhorse', 'escalation'));
    await run();
    assert.equal(store.getTask('D01')?.assigned_role, 'escalation');
    for (const kind of ['execution', 'verify_repair']) assert.equal(store.listSessions().find(s => s.kind === kind)?.role, 'escalation');
  } finally { store.close(); }
});

test('End creates a required child before parent review on done and continue', async () => {
  for (const status of ['done', 'continue']) {
    const { dir, store, run } = oneSlice('export function greet(){}');
    try {
      const end = join(dir, '.symphony/fixtures/D01.ralph_end.jsonl');
      const normal = readFileSync(end, 'utf8');
      writeFakeFixture(dir, 'D01.ralph_end.jsonl', JSON.stringify({
        sliceComplete: status === 'continue', pivot: { subtasks: [{ id: 'D01.1', title: 'Test greet' }] },
      }));
      if (status === 'continue') {
        const file = join(dir, '.symphony/fixtures/D01.execution.jsonl');
        writeFileSync(file, readFileSync(file, 'utf8').replaceAll('status: done', 'status: continue'));
      }
      writeFixtureEvents(dir, 'D01.1.execution.jsonl', [
        { type: 'fake_write', path: '.symphony/fixtures/D01.ralph_end.jsonl', content: normal },
        'SYMPHONY_RESULT\nstatus: done\nsummary: verified child\nEND_SYMPHONY_RESULT',
      ]);
      await run();
      assert.equal(store.getTask('D01.1')?.status, 'done');
      assert.equal(store.getTask('D01')?.status, 'done');
      assert.equal(store.listReviewPasses({ sourceTaskId: 'D01', passKind: 'code_review' }).length, 1);
    } finally { store.close(); }
  }
});

test('review handoff includes staged and untracked files, profile results and substantive summary', async () => {
  const { dir, store, run } = oneSlice('export const greet = 1');
  try {
    writeStandardTaskFixtures(dir, 'D01', { writePath: 'src/app.ts', extraLines: [
      { type: 'fake_write', path: 'staged.ts', content: 'export {}' },
      { type: 'fake_run', command: 'git add staged.ts' },
      { type: 'fake_write', path: 'untracked.ts', content: 'export {}' },
    ] });
    await run();
    const prompt = (kind: string) => readFileSync(store.listSessions().find(s => s.kind === kind)!.prompt_path!, 'utf8');
    assert.match(prompt('ralph_end'), /staged\.ts/);
    assert.match(prompt('ralph_end'), /untracked\.ts/);
    assert.match(prompt('advisor_post'), /global verify.*pass/);
    assert.equal(store.getTask('D01')?.summary, 'implemented D01');
    assert.equal(store.listReviewPasses().filter(p => p.review_scope === 'holistic' && p.pass_kind === 'code_review').length, 1);
  } finally { store.close(); }
});

test('startup detects prior design revision once and preserves baseline', async () => {
  const { dir, config, store } = oneSlice('export const unrelated = 1;');
  const paths = resolvePaths(dir);
  config.goals.baselineVerifyOnStart = false;
  const { newRunControl } = await import('../src/ralph/executor.js');
  try {
    const startup = async (runId: string) => {
      store.createRun({ id: runId, status: 'running', mode: 'goals', pid: process.pid });
      const control = newRunControl();
      control.pauseRequested = true;
      await runGoalLoop({ paths, config, store, runId, taskSet: 'default', control, log: makeSilentLogger().log });
    };
    await startup('initial');
    const base = store.getGoalSetState('default')!.base_sha;
    store.updateGoalStatus('G01', 'default', { status: 'met', evidenceSummary: 'previous' });
    writeFileSync(join(paths.designDir, 'arch.md'), '# Revised design');
    await startup('changed');
    await startup('unchanged');
    assert.deepEqual(store.listEvents().filter(e => e.type === 'goals_changed').map(e => e.run_id), ['changed']);
    assert.equal(store.getGoal('G01')?.status, 'unmet');
    assert.equal(store.getGoalSetState('default')?.base_sha, base);
  } finally { store.close(); }
});

test('recovery cannot close a parent over a child before or after the Git commit', async () => {
  for (const committed of [true, false]) {
    const { store, config, dir } = oneSlice('export function greet(){}');
    try {
      const head = gitOut(dir, ['rev-parse', 'HEAD^{tree}']);
      store.upsertTask({ id: 'D01', modeScope: 'goals', title: 'parent', status: 'finalizing',
        finalizingTreeSha: committed ? head : 'other', finalizingNonProtectedTreeSha: head });
      store.upsertTask({ id: 'D01.1', modeScope: 'goals', title: 'child', parentId: 'D01', status: 'pending' });
      const { newRunControl } = await import('../src/ralph/executor.js');
      const control = newRunControl();
      control.pauseRequested = true;
      await runGoalLoop({ paths: resolvePaths(dir), config, store, runId: 'contract', taskSet: 'default', control, log: makeSilentLogger().log });
      assert.equal(store.getTask('D01')?.status, 'running');
      assert.equal(store.listReviewPasses().length, 0);
      assert.equal(store.getTask('D01.1')?.status, 'pending');
    } finally { store.close(); }
  }
});

test('stop rechecks completed task profiles even if the baseline stays green', async () => {
  const { dir, store, config, run } = oneSlice('export function greet(){}');
  try {
    const paths = resolvePaths(dir);
    const goals = loadGoalsDoc(paths.goals);
    store.upsertTask({ id: 'D01', title: 'previous', modeScope: 'goals', status: 'done',
      verifyProfiles: ['unit'], planningGoalsSha256: goals.sha256 });
    config.verify.profiles.unit = NODE_FAIL;
    writeFakeFixture(dir, 'gap_1.gap_analysis.jsonl', JSON.stringify({
      decision: 'goals_met', rationale: 'approved', gaps: [], lookahead: [],
      goalStatuses: [{ id: 'G01', status: 'met', evidence: 'claimed' }, { id: 'G02', status: 'deferred' }],
    }));
    config.goals.maxConsecutiveStopAttempts = 1;
    await run();
    assert.equal(store.getRun('contract')?.goals_approved_tree_sha, null);
    assert.ok(store.listNotes().some(n => n.title.includes('profile:unit')));
    assert.equal(store.listSessions().some(s => s.kind === 'goal_stop_audit'), false);
  } finally { store.close(); }
});

test('repeated gap escalation reaches a child session while an explicit operator role wins', async () => {
  for (const role of [undefined, 'art'] as const) {
    const { dir, run, store, config } = oneSlice('export const greet = 0;');
    config.goals.maxSameGapRepeats = 1;
    try {
      const fixture = (name: string) => readFileSync(join(dir, '.symphony/fixtures', name + '.jsonl'), 'utf8');
      writeFileSync(join(dir, '.symphony/fixtures/gap_3.gap_analysis.jsonl'), fixture('gap_2.gap_analysis'));
      writeFileSync(join(dir, '.symphony/fixtures/gap_2.gap_analysis.jsonl'), fixture('gap_1.gap_analysis').replaceAll('D01', 'D02'));
      if(!role){
        // D02 was the escalation. A real status gain permits the same gap again.
        writeFileSync(join(dir,'.symphony/fixtures/gap_4.gap_analysis.jsonl'),fixture('gap_3.gap_analysis'));
        writeFileSync(join(dir,'.symphony/fixtures/gap_3.gap_analysis.jsonl'),
          fixture('gap_1.gap_analysis').replaceAll('D01','D03').replaceAll('unmet','partial'));
        writeStandardTaskFixtures(dir,'D03',{writePath:'src/app.ts',writeContent:'export const greet=()=>42;'});
        writeFakeFixture(dir,'D03.code_review.jsonl',JSON.stringify({verdict:'clean',summary:'checked'}));
      }
      writeStandardTaskFixtures(dir, 'D02');
      writeFakeFixture(dir, 'D02.ralph_start.jsonl', JSON.stringify({
        recommendedRole: 'workhorse', brief: 'fix greet', sliceComplete: false,
        subtasks: [{ id: 'D02.1', title: 'fix greet', role: 'workhorse' }],
      }));
      writeFixtureEvents(dir, 'D02.1.execution.jsonl', [
        { type: 'fake_write', path: 'src/app.ts', content: 'export function greet(){return 42}' },
        'SYMPHONY_RESULT\nstatus: done\nsummary: fixed greet\nEND_SYMPHONY_RESULT',
      ]);
      writeFakeFixture(dir, 'D02.code_review.jsonl', JSON.stringify({ verdict: 'clean', summary: 'checked' }));
      const result = await run(role ? { role } : undefined);
      if(!role)assert.equal(store.getTask('D03')?.assigned_role,'workhorse',result.reason);
      assert.equal(store.getTask('D02')?.assigned_role, 'escalation', result.reason);
      assert.equal(store.getTask('D02.1')?.assigned_role, 'escalation', result.reason);
      const session = store.listSessions({ taskId: 'D02.1' }).find(s => s.kind === 'execution');
      assert.equal(session?.role, role ?? 'escalation', result.reason);
      assert.match(readFileSync(session!.prompt_path!, 'utf8'), new RegExp('as role "' + (role ?? 'escalation') + '"'));
    } finally { store.close(); }
  }
});

test('one completed prerequisite protects one checkpoint attempt across restarts',async t=>{
  const dir=tempDir('symphony-setup-');
  writeGoalsRepo(dir,{advisorEnabled:false,codeReviewCadence:'off',artPassCadence:'off',
    extraConfig:'  progressProbe: node .symphony/check.cjs\n  calibration: {item: reference, focusGoals: [G01], checkpoint: {required: [reopen], maxStalledTasks: 1, setupBudget: 1}}'});
  const paths=resolvePaths(dir),{config}=loadConfig(paths),store=openStore(paths);
  t.after(()=>store.close());
  writeFileSync(join(dir,'.symphony/check.cjs'),'console.log(JSON.stringify({verified:[]}))');
  for(const i of [1,2]){
    const key='setup-'+i;
    writeFakeFixture(dir,'gap_'+i+'.gap_analysis.jsonl',JSON.stringify({
      decision:'next_task',rationale:'Missing behavior',
      goalStatuses:[{id:'G01',status:'partial',remaining:'reopen'},{id:'G02',status:'deferred'}],
      gaps:[{key,goalIds:['G01'],summary:'Lost rows'}],
      nextTask:{title:'Capture input '+i,gapKey:key,goalIds:['G01'],selectionRationale:'Recover input',
        milestone:{checkpoint:'reference',outcome:'reopen',route:'prerequisite',impact:'Investigate lost rows',observable:'Fixture reproduces dropped row'},
        alternativesDeferred:'Defer polish',disproof:'Reload all rows',
        specMarkdown:'## Goal\nReproduce\n## Scope\nModule\n## Done when\nTest ran'},
    }));
    writeStandardTaskFixtures(dir,'D0'+i,{writePath:'src/input'+i+'.ts'});
  }
  for(const runId of ['first','again']){
    store.createRun({id:runId,pid:process.pid,mode:'goals',status:'running'});
    const result=await runGoalLoop({paths,config,store,runId,taskSet:'default',log:makeSilentLogger().log});
    store.updateRun(runId,{status:result.status});
    assert.equal(result.status,'paused',result.reason);
    assert.match(result.reason??'',/stalled 1\/1 · attempts 2 · setup remaining 0/);
    assert.equal(store.listGapAssessments().length,2);
    assert.equal(store.getTask('D02')?.status,'done');
  }
});

test('checkpoint scopes partial results, holds before more planning and requires every receipt on restart',async t=>{
  const dir=tempDir('symphony-checkpoint-');
  writeGoalsRepo(dir,{advisorEnabled:false,codeReviewCadence:'off',artPassCadence:'off',
    extraConfig:'  progressProbe: node .symphony/check.cjs\n  calibration: {item: reference, focusGoals: [G01], checkpoint: {required: [reopen, recover], maxStalledTasks: 1}}'});
  const paths=resolvePaths(dir),{config}=loadConfig(paths),store=openStore(paths);
  t.after(()=>store.close());
  const {log,lines}=makeSilentLogger();
  const run=async(runId:string,verified:string[])=>{
    writeFileSync(join(dir,'.symphony/check.cjs'),'console.log(JSON.stringify({verified:'+JSON.stringify(verified)+'}))');
    store.createRun({id:runId,pid:process.pid,mode:'goals',status:'running'});
    const result=await runGoalLoop({paths,config,store,runId,taskSet:'default',log});
    store.updateRun(runId,{status:result.status});
    assert.equal(result.status,'paused',result.reason);
    return readFileSync(join(dir,'.symphony/PENDING_REVIEW.md'),'utf8');
  };
  const plan={
    decision:'next_task',rationale:'Missing behavior',
    goalStatuses:[{id:'G01',status:'partial',remaining:'reopen'},{id:'G02',status:'deferred'}],
    gaps:[{key:'app',goalIds:['G01'],summary:'Lost rows'}],
    nextTask:{title:'Reproduce lost rows',gapKey:'app',goalIds:['G01'],selectionRationale:'First dependency',
      milestone:{checkpoint:'reference',outcome:'reopen',route:'experiment',impact:'Investigate lost rows',observable:'Fixture reproduces dropped row'},
      alternativesDeferred:'Defer polish',hypothesis:'An empty record truncates input',disproof:'Reload all rows',
      specMarkdown:'## Goal\nReproduce\n## Scope\nModule\n## Done when\nTest ran'},
  };
  writeFakeFixture(dir,'gap_1.gap_analysis.jsonl',JSON.stringify(plan));
  writeStandardTaskFixtures(dir,'D01',{writePath:'src/app.ts'});
  const partial=['recover','reference'];
  const card=await run('first',partial);
  assert.match(card,/Direction required for reference/);
  assert.match(card,/missing reopen/);
  assert.doesNotMatch(card,/approve --global/);
  assert.match(lines.join('\n'),/checkpoint reference · experiment → reopen/);
  assert.equal(store.listTasks().length,1);
  assert.equal(store.listGapAssessments().length,1);
  config.goals.maxCycles++; // unrelated policy edits cannot reset the stall budget
  assert.match(await run('restart',[...partial,'unrelated']),/stalled 1\/1/);
  assert.equal(store.listGapAssessments().length,1);
  const complete=[...partial,'reopen'];
  assert.match(await run('proof',complete),/approve --global calibration/);
  assert.match(await run('lost',partial),/Direction required/);
  const approve=()=>approveCommand(paths,'__goals_global__','calibration',{global:true,approver:'owner',config,log});
  assert.throws(approve,/No pending/);
  store.addSteering({taskSet:'default',taskId:'__global__',duration:'once',note:'Try a different input'});
  writeStandardTaskFixtures(dir,'D02',{writePath:'src/other.ts'});
  assert.match(await run('steer',partial),/attempts 2/);
  assert.equal(store.pendingSteering('default','__global__').length,0);
  assert.equal(store.listGapAssessments().length,2);
  assert.match(await run('restore',complete),/approve --global calibration/);
  assert.equal(approve(),0);
});
