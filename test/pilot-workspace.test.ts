import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig, DEFAULTS } from '../src/config.js';
import { acquireDaemonLock, releaseDaemonLock, reconcileOrphans, runPreflight } from '../src/daemon/index.js';
import {
  commitTreeRevision, createCheckpoint, currentBranch, headSha, realGitIndexPath, snapshotProtectedDocs, worktreeRevision,
} from '../src/git.js';
import { resolveProtectedPaths, runGoalLoop } from '../src/goals/index.js';
import { createLogger } from '../src/logger.js';
import { resolvePaths } from '../src/paths.js';
import { newRunControl } from '../src/ralph/executor.js';
import { startBudget } from '../src/pilot/budget.js';
import { launchAgentSession } from '../src/agent-session.js';
import { openStore } from '../src/store/index.js';
import { writeFakeFixture, writePilotProject } from './helpers.js';

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['--no-optional-locks', '-C', root, ...args], { encoding: 'utf8' }).trim();
const taskSet = 'pilot';
const goal = 'plan/GOALS.md';
const companion = 'plan/GOALS.contract.json';
const runId = 'controller';

function setup(t: TestContext) {
  const cleanup: Array<() => void> = [];
  const temporary = (parent: string) => {
    const base = realpathSync.native(parent);
    const dir = mkdtempSync(join(base, 'symphony-routing-'));
    cleanup.push(() => {
      if (dirname(dir) === base && realpathSync.native(dir) === dir) rmSync(dir, { recursive: true });
    });
    return dir;
  };
  const root = temporary(tmpdir());
  const workspacesDir = temporary(process.env.SYMPHONY_TEST_DURABLE_PARENT ?? homedir());
  writePilotProject(root);
  const paths = resolvePaths(root, { docs: 'plan', workspacesDir });
  const config = loadConfig(paths).config;
  const store = openStore(paths);
  acquireDaemonLock(paths, { runId, pid: process.pid, taskSet });
  t.after(() => { releaseDaemonLock(paths, runId); store.close(); cleanup.forEach(fn => fn()); });
  const prepare = async () => (await import('../src/pilot/workspace.js')).preparePilotWorkspace;
  return { paths, config, store, taskSet, root, prepare };
}

function fingerprint(root: string) {
  return [currentBranch(root), headSha(root), readFileSync(realGitIndexPath(root)),
    git(root, 'status', '--porcelain=v1', '--untracked-files=all', '--', '.', ':(exclude).symphony'),
    readFileSync(join(root, 'README.md')), readFileSync(join(root, goal))];
}

test('pilot protects the companion beside custom goals without changing standard protection', t => {
  const f = setup(t);
  assert.ok(resolveProtectedPaths(f.paths, f.config).includes(companion));
  assert.ok(!resolveProtectedPaths(f.paths, DEFAULTS).includes(companion));
});

test('pilot preflight requires the controller lock, clean product and safe, local planning inputs', async t => {
  const f = setup(t);
  const prepare = await f.prepare();
  releaseDaemonLock(f.paths, runId);
  assert.throws(() => prepare(f), /lock/);
  acquireDaemonLock(f.paths, { runId, taskSet, pid: process.pid });
  writeFileSync(join(f.root, 'README.md'), 'staged');
  git(f.root, 'add', 'README.md');
  writeFileSync(join(f.root, 'new code.ts'), 'new');
  assert.throws(() => prepare(f), /README.md/);
  assert.throws(() => prepare(f), /new code.ts/);
  git(f.root, 'add', '-A', '--', 'README.md', 'new code.ts');
  git(f.root, 'commit', '-qm', 'baseline');
  f.config.goals.designDocs = ['../escape'];
  assert.throws(() => prepare(f), /outside|escape/);
  f.config.goals.designDocs = [];
  symlinkSync(f.paths.workspacesDir, f.paths.designDir, 'junction');
  assert.throws(() => prepare(f), /link|junction/);
  assert.equal(f.store.getWorkspace(taskSet), undefined);
});

test('pilot creation resumes after intent and registration, keeps exact public bytes and disjoint authority', async t => {
  const f = setup(t);
  const prepare = await f.prepare();
  writeFileSync(f.paths.goals, '# staged');
  git(f.root, 'add', goal);
  writeFileSync(f.paths.goals, '# Goals\n## Goals\n### G01 [must] Import\nWorking bytes.\n');
  writeFileSync(join(f.root, companion), '{"version":1}');
  const before = fingerprint(f.root);
  for (const step of ['intent', 'registered']) {
    assert.throws(() => prepare(f, s => { if (s === step) throw Error('interrupted ' + s); }), new RegExp('interrupted ' + step));
  }
  const w = prepare(f);
  const p = w.paths;
  assert.equal(w.row.status, 'ready');
  assert.equal(p.root, w.row.worktree_path);
  assert.notEqual(p.root, f.root);
  assert.equal(p.db, f.paths.db);
  assert.equal(p.daemonLock, f.paths.daemonLock);
  assert.equal(p.stop, f.paths.stop);
  assert.equal(p.runs, f.paths.runs);
  assert.deepEqual(readFileSync(p.goals), readFileSync(f.paths.goals));
  assert.equal(readFileSync(join(p.root, companion), 'utf8'), '{"version":1}');
  assert.equal(git(p.root, 'rev-parse', ':' + goal), git(f.root, 'rev-parse', 'HEAD:' + goal));
  assert.notEqual(git(p.root, 'rev-parse', ':' + goal), git(f.root, 'rev-parse', ':' + goal));
  assert.equal(prepare(f).row.id, w.row.id);
  assert.throws(() => runPreflight({ paths: resolvePaths(p.root), config: DEFAULTS, skipCatalog: true }), /managed worktree/);
  assert.throws(() => prepare({ ...f, paths: { ...f.paths, workspacesDir: join(f.paths.workspacesDir, 'new') } }), /root|location/);
  assert.deepEqual(fingerprint(f.root), before);
  writeFileSync(join(p.root, companion), 'tampered');
  assert.throws(() => prepare(f), /protected.*GOALS.contract.json/i);
  writeFileSync(join(p.root, companion), '{"version":1}');
  writeFileSync(join(f.root, companion), 'owner change');
  assert.throws(() => prepare(f), /protected.*GOALS.contract.json/i);
});

test('pilot refuses a foreign creation path and never replaces a missing ready workspace', async t => {
  const f = setup(t);
  const prepare = await f.prepare();
  assert.throws(() => prepare(f, s => { if (s === 'intent') throw Error('interrupted'); }), /interrupted/);
  const row = f.store.getWorkspace(taskSet)!;
  mkdirSync(row.worktree_path, { recursive: true });
  const foreign = join(row.worktree_path, 'foreign');
  writeFileSync(foreign, 'keep');
  assert.throws(() => prepare(f), /ownership|ambiguous|unregistered/i);
  assert.equal(readFileSync(foreign, 'utf8'), 'keep');
  const g = setup(t);
  const w = prepare(g);
  const moved = join(dirname(w.paths.root), 'moved');
  git(g.root, 'worktree', 'unlock', w.paths.root);
  git(g.root, 'worktree', 'move', w.paths.root, moved);
  assert.throws(() => prepare(g), /missing|ownership|registration|overlap/);
  assert.equal(existsSync(w.paths.root), false);
  assert.equal(headSha(moved), w.row.base_sha);
});

test('pilot orphan recovery uses the dead run workspace before index handling even after a different set starts', async t => {
  const f = setup(t);
  const w = (await f.prepare())(f);
  const { store, root } = f;
  const cp = createCheckpoint(w.paths.root, 'D01', 'pre', { workspaceId: w.row.id, captureIndex: true, preserveHeadFor: w.protectedPaths })!;
  assert.ok(cp.ref.startsWith('refs/symphony/pilots/' + w.row.id + '/checkpoints/D01/'));
  store.createRun({ id: 'dead', taskSet, workspaceId: w.row.id, mode: 'goals', pid: 999999, branch: w.row.branch, status: 'running', currentTaskId: 'D01' });
  store.upsertTask({ id: 'D01', taskSet, modeScope: 'goals', title: 'work', status: 'running', preTaskRef: cp.ref,
    branch: w.row.branch, preProtectedSnapshotJson: JSON.stringify(snapshotProtectedDocs(w.paths.root, w.protectedPaths)) });
  writeFileSync(join(w.paths.root, 'README.md'), 'unfinished worker');
  writeFileSync(join(root, 'README.md'), 'owner staged');
  git(root, 'add', 'README.md');
  writeFileSync(join(root, 'README.md'), 'owner unstaged');
  const before = fingerprint(root);
  const indexLock = realGitIndexPath(w.paths.root) + '.lock';
  writeFileSync(indexLock, 'SYMPHONY_INDEX_LOCK v1 pid=999999 run=dead\n');
  releaseDaemonLock(f.paths, runId);
  acquireDaemonLock(f.paths, { runId, pid: process.pid, taskSet: 'other' });
  store.db.prepare("INSERT INTO pilot_attempts(id,workspace_id,run_id,scenario,criterion,status,binding,created_at,pid) VALUES('interrupted',?,'dead','stop','C1','running','{}','now',?)")
    .run(w.row.id,process.pid);
  await assert.rejects(reconcileOrphans(store, resolvePaths(root), DEFAULTS), /live check/);
  // The first reconciliation failed after the lock owner was replaced.
  store.updateRun('dead',{status:'error',halt_category:'daemon_crash'});
  store.db.prepare("UPDATE workspaces SET active_run='dead',heartbeat_at=datetime('now') || 'Z' WHERE id=?").run(w.row.id);
  store.db.prepare("UPDATE pilot_attempts SET pid=999999 WHERE id='interrupted'").run();
  const stats = await reconcileOrphans(store, resolvePaths(root), DEFAULTS);
  assert.equal(store.db.prepare("SELECT status FROM pilot_attempts WHERE id='interrupted'").get()?.status,'inconclusive');
  assert.equal(store.getWorkspace(taskSet)?.active_run,null);
  assert.equal(stats.worktreesRecovered, 1);
  assert.equal(existsSync(indexLock), false);
  assert.equal(git(w.paths.root, 'diff', '--', 'README.md'), '');
  assert.equal(store.getTask('D01', taskSet)?.status, 'pending');
  assert.deepEqual(fingerprint(root), before);
  assert.equal((await reconcileOrphans(store, resolvePaths(root), DEFAULTS)).worktreesRecovered, 0);
});

test('pilot finalization recovers only the exact private commit, preserves baseline planning blobs and enqueues once', async t => {
  const f = setup(t);
  writeFileSync(join(f.root, companion), '{}');
  writeFileSync(f.paths.goals, '# Goals\n## Goals\n### G01 [must] Import\nEdited.\n');
  const prepare = await f.prepare();
  const w = prepare(f);
  const { store } = f;
  const root = w.paths.root;
  const before = fingerprint(f.root);
  writeFileSync(join(root, 'result.txt'), 'candidate');
  const candidate = commitTreeRevision(root, w.protectedPaths)!.tree;
  const assessment = worktreeRevision(root, w.protectedPaths)!.tree;
  assert.notEqual(candidate, assessment);
  assert.equal(git(root, 'rev-parse', candidate + ':' + goal), git(f.root, 'rev-parse', 'HEAD:' + goal));
  assert.equal(git(root, 'ls-tree', candidate, '--', companion), '');
  store.createRun({ id: runId, taskSet, mode: 'goals', workspaceId: w.row.id, pid: process.pid, branch: w.row.branch });
  store.upsertTask({ id: 'D01', title: 'test', taskSet, modeScope: 'goals', status: 'finalizing', branch: w.row.branch,
    baseSha: w.row.base_sha, finalizingTreeSha: candidate, finalizingNonProtectedTreeSha: assessment, approvedTreeSha: candidate });
  const control = newRunControl();
  control.pauseRequested = true;
  const resume = () => runGoalLoop({ paths: prepare(f).paths, config: f.config, taskSet, store, runId, log: createLogger(), control });
  await resume();
  assert.equal(store.getTask('D01', taskSet)?.status, 'reviewing');
  store.updateTask('D01', taskSet, {status: 'finalizing'});
  const sha = git(root, 'commit-tree', candidate, '-p', w.row.base_sha, '-m', 'reviewed');
  w.recordIntent('D01', sha, candidate, assessment);
  git(root, 'update-ref', 'HEAD', sha, w.row.base_sha);
  await resume();
  await resume();
  assert.equal(store.getTask('D01', taskSet)?.status, 'done');
  assert.equal(store.getWorkspace(taskSet)?.current_sha, sha);
  assert.deepEqual(store.listReviewPasses({taskSet}).map(p => p.pass_kind).sort(), ['art_pass', 'code_review']);
  assert.deepEqual(fingerprint(f.root), before);
  const other = git(root, 'commit-tree', candidate, '-p', sha, '-m', 'unapproved');
  git(root, 'update-ref', 'HEAD', other, sha);
  assert.throws(() => prepare(f), /tip|commit/);
});

test('pilot runs fixture worker and reviewers in the private checkout with logs on the controller', async t => {
  const f = setup(t);
  const w = (await f.prepare())(f);
  const { store, config } = f;
  const before = fingerprint(f.root);
  config.verify.command = 'node -e "if (!require(\'fs\').existsSync(\'product.txt\')) process.exit(1)"';
  config.retry.maxAttempts = 1;
  config.git.autoIgnoreUntracked = false;
  config.limits.maxSessionsPerRun = 6;
  const fixture = (name: string, text: string) => {
    writeFakeFixture(w.paths.root, name + '.jsonl', text);
    const path = join(w.paths.root, '.symphony', 'fixtures', name + '.jsonl');
    writeFileSync(path, readFileSync(path, 'utf8').replace('"type":"result"', '"type":"result","total_cost_usd":0'));
  };
  fixture('D01.advisor_pre', 'VERDICT: APPROVED');
  fixture('D01.author_review', 'Plan.\nAUTHOR_STATUS: SATISFIED');
  fixture('D01.ralph_start', JSON.stringify({recommendedRole: 'workhorse', brief: 'Create product.txt', subtasks: [], sliceComplete: false}));
  fixture('D01.ralph_end', JSON.stringify({sliceComplete: true, handoff: 'Created product.txt', notes: []}));
  fixture('D01.code_review', JSON.stringify({verdict: 'clean', summary: 'Reviewed product.txt'}));
  fixture('D01.advisor_post', 'VERDICT: APPROVED');
  fixture('D01.execution', 'SYMPHONY_RESULT\nstatus: done\nsummary: implemented\nEND_SYMPHONY_RESULT');
  const script = join(w.paths.root, '.symphony', 'fixtures', 'D01.execution.jsonl');
  writeFileSync(script, JSON.stringify({type: 'fake_write', path: 'product.txt', content: 'result'}) + '\n' + readFileSync(script, 'utf8'));
  store.createRun({ id: runId, taskSet, mode: 'goals', workspaceId: w.row.id, pid: process.pid, branch: w.row.branch });
  w.budget = startBudget(store, w.row.id, runId, config);
  store.upsertTask({ id: 'D01', title: 'Implement', taskSet, modeScope: 'goals', status: 'pending',
    specMarkdown: '# Test\n## Goal\nImplement\n## Scope\nproduct.txt\n## Done when\nresult', goalIds: ['G01'] });
  const result = await runGoalLoop({ paths: w.paths, config, taskSet, store, runId, log: createLogger(), flags: {maxTasks: 1} });
  const task = store.getTask('D01', taskSet)!;
  assert.equal(task.status, 'done', JSON.stringify({result, task}));
  assert.equal(task.final_commit_sha, w.row.current_sha);
  assert.equal(git(f.root, 'show', task.final_commit_sha + ':product.txt'), 'result');
  assert.ok(task.checkpoint_ref?.includes('/pilots/' + w.row.id + '/'));
  assert.equal(existsSync(join(f.root, 'product.txt')), false);
  assert.equal(existsSync(join(w.paths.root, '.symphony', 'symphony.db')), false);
  assert.ok(store.listSessions({runId}).some(s => s.kind === 'advisor_post'));
  assert.ok(store.listSessions({runId}).some(s => s.kind === 'code_review'));
  assert.ok(store.listSessions({runId}).every(s => s.prompt_path?.startsWith(f.paths.runs)));
  assert.equal(w.budget.summary().sessions, 6);
  assert.equal(w.budget.summary().pending, 0);
  w.budget.pause();
  assert.deepEqual(fingerprint(f.root), before);
});

test('pilot provider sees replacement environment and only a session-local prompt path', async t => {
  const f = setup(t);
  const w = (await f.prepare())(f);
  const {store, config} = f;
  store.createRun({ id: runId, taskSet, mode: 'goals', workspaceId: w.row.id, pid: process.pid, branch: w.row.branch });
  const session = {paths: w.paths, store, taskSet, runId, config, kind: 'execution' as const, taskId: 'D01', prompt: 'password: string\napi_key: config.key\n'+'x'.repeat(128000)};
  assert.throws(() => launchAgentSession(session), /budget/);
  w.budget = startBudget(store, w.row.id, runId, config);
  assert.throws(() => launchAgentSession({...session, cli:{provider:'codex'}}), /credential|route/);
  process.env.PILOT_AMBIENT = 'canary';
  t.after(() => {delete process.env.PILOT_AMBIENT;});
  const dir = join(w.paths.root, '.symphony', 'fixtures');
  mkdirSync(dir, {recursive:true});
  const command = 'node -e "require(\'fs\').writeFileSync(\'received.json\',JSON.stringify([process.env.PILOT_AMBIENT,process.env.HOME]))"';
  writeFileSync(join(dir,'D01.execution.jsonl'), [JSON.stringify({type:'fake_run',command}),
    JSON.stringify({type:'result', result:'ok', total_cost_usd: 0.01})].join('\n'));
  const original = w.paths.pilot!;
  w.paths.pilot={...original,isolated:true,authorized:()=>({} as never)};
  try {
    assert.throws(()=>launchAgentSession(session),/fixture|isolated/i);
    assert.equal(w.budget.summary().sessions,0);
    assert.equal(store.listSessions({runId}).length,0);
  } finally { w.paths.pilot=original; }
  const deadline=w.budget.deadline;
  try {
    w.budget.deadline=()=>{throw Error('deadline after registration');};
    assert.throws(()=>launchAgentSession(session),/deadline after registration/);
    assert.equal(w.budget.summary().sessions,0);
    assert.equal(store.listSessions({runId}).length,0);
  }finally{w.budget.deadline=deadline;}
  const result = await launchAgentSession(session).done;
  assert.ok(result.outcome.result.ok, result.outcome.stderrTail);
  const [canary,home] = JSON.parse(readFileSync(join(w.paths.root,'received.json'),'utf8'));
  assert.equal(canary,null);
  assert.ok(home.startsWith(w.layout.checks));
  assert.equal(readFileSync(join(dirname(home),'prompt.md'),'utf8'),session.prompt);
  assert.equal(w.budget.summary().spentUsd,0.01);
  w.budget.pause();
});
