import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULTS, loadConfig, type Config } from '../src/config.js';
import { makeFakeBin, tempDir, writePilotProject } from './helpers.js';
import { runDoctor } from '../src/doctor.js';
import { resolvePaths, type Paths } from '../src/paths.js';
import { inspectRepository } from '../src/pilot/identity.js';

function pilot() {
  const root = tempDir('symphony-pilot-');
  writePilotProject(root);
  const paths = resolvePaths(root, { docs: 'plan' });
  return { paths, config: loadConfig(paths).config, taskSet: 'pilot' };
}

test('pilot repository key follows the common Git directory and refuses nested and overlapping roots', () => {
  const { paths } = pilot();
  const owner = inspectRepository(paths);
  const linked = join(tempDir('pilot-linked-'), 'checkout');
  execFileSync('git', ['-C', paths.root, 'worktree', 'add', '--detach', '-q', linked, 'HEAD']);
  const other = inspectRepository(resolvePaths(linked));
  assert.equal(owner.repoHash, other.repoHash);
  assert.equal(owner.baseSha, other.baseSha);
  assert.notEqual(owner.ownerRoot, other.ownerRoot);
  assert.equal(existsSync(owner.repositoryDir), false);
  assert.throws(() => inspectRepository(resolvePaths(paths.docs)), /exact Git checkout root/);
  assert.throws(() => inspectRepository({ ...paths, workspacesDir: join(linked, 'private') }), /overlap/);
});

test('pilot doctor discloses least guarantee, effective overrides, strict rejection and exact unmetered route', t => {
  const input = pilot();
  const { config, paths } = input;
  const report = (cli = {}) => runDoctor({ ...input, cli }).map(c => c.level + ' ' + c.name + ' ' + c.detail).join('\n');
  const capped = report({ budgetUsd: 2 });
  assert.doesNotMatch(capped, /^fail /m);
  assert.match(capped, /fake.*capped.*simulat/i);
  assert.match(capped, /9 sessions.*60 active minutes.*3.*flex/i);
  assert.match(capped, /\$2.*per.call/i);
  config.providers.opencode.bin = process.execPath;
  config.providers.antigravity.bin = process.execPath;
  config.providers.codex.bin = process.execPath;
  config.providers.claude.bin = process.execPath;
  config.models.art = { provider: 'opencode', model: 'report' };
  assert.match(report(), /least.*reporting.only.*overshoot/i);
  const prior = process.env.SYMPHONY_PROVIDER;
  t.after(() => { if (prior === undefined) delete process.env.SYMPHONY_PROVIDER; else process.env.SYMPHONY_PROVIDER = prior; });
  process.env.SYMPHONY_PROVIDER = 'antigravity';
  assert.match(report(), /advisor.*antigravity.*reporting.only/i);
  config.limits.strictPerCallBudget = true;
  assert.match(report(), /fail .*strictPerCallBudget/);
  const override = report({ provider: 'claude', model: 'explicit' });
  assert.match(override, /fail .*fixture-only/);
  assert.match(override, /advisor.*claude.*explicit.*capped/i);
  config.limits.strictPerCallBudget = false;
  const cli = { provider: 'codex', model: 'code', variant: 'high' };
  assert.match(report(cli), /fail .*acknowledgeUnmeteredRoutes/);
  config.limits.acknowledgeUnmeteredRoutes = [{ provider: 'codex', model: 'code', variant: 'high' }];
  config.limits.maxCostUsdPerRun = 0;
  const unknown = report(cli);
  assert.match(unknown, /fail .*fixture-only/);
  assert.match(unknown, /least.*unmetered.*no dollar guarantee/i);
  assert.match(report({ ...cli, variant: 'low' }), /fail .*acknowledgeUnmeteredRoutes/);
  config.limits.strictPerCallBudget = true;
  assert.match(report(cli), /fail .*strictPerCallBudget/);
  assert.match(report({ provider: 'gemini' }), /fail .*read.only/i);
  assert.equal(existsSync(paths.symphony), false);
});

test('pilot inspects flex fallback, operator caps and read-only args without invoking a configured binary', () => {
  const input = pilot();
  const { config, paths } = input;
  const marker = join(paths.root, 'probe');
  const bin = makeFakeBin(paths.root, 'probe-bin', "require('fs').writeFileSync(" + JSON.stringify(marker) + ", 'called')");
  config.providers.codex.bin = bin;
  config.providers.claude.bin = bin;
  config.models.art = { provider: 'codex', model: 'm', variant: 'flex-high' };
  config.flex.onMaxWaitExceeded = 'standard';
  config.limits.acknowledgeUnmeteredRoutes = [{ provider: 'codex', model: 'm', variant: 'flex-high' }];
  const failures = (cli = {}) => runDoctor({ ...input, cli }).filter(c => c.level === 'fail').map(c => c.detail).join('\n');
  assert.match(failures(), /m#high.*acknowledgeUnmeteredRoutes/);
  config.limits.acknowledgeUnmeteredRoutes.push({ provider: 'codex', model: 'm', variant: 'high' });
  assert.match(failures(), /fixture-only/);
  assert.match(failures({ maxCostUsd: 0 }), /max-cost/);
  config.providers.claude.extraArgs = ['--max-budget-usd=1000'];
  assert.match(failures({ provider: 'claude' }), /budget/);
  config.providers.codex.extraArgs = ['--yolo'];
  assert.match(failures({ provider: 'codex', model: 'm', variant: 'high' }), /read-only/i);
  assert.equal(existsSync(marker), false);
});

test('pilot doctor rejects disabled checks, missing bounds, unsafe task sets and overlapping or temporary roots', () => {
  const input = pilot();
  const { config, paths } = input;
  config.limits.maxSessionsPerRun = config.limits.maxMinutesPerRun = config.limits.maxCostUsdPerRun = 0;
  config.flex.maxWaitMin = 0;
  config.git.checkpointMode = 'commit';
  config.goals.requireVerificationOnStop = config.goals.baselineVerifyOnStart = config.goals.requireAdvisorStopApproval = false;
  config.goals.codeReview.cadence = 'periodic';
  config.goals.artPass.enabled = false;
  config.verify.command = '';
  config.hooks.afterTask = 'exit 1';
  const failures = () => runDoctor(input).filter(c => c.level === 'fail').map(c => c.detail).join('\n');
  const failuresOnce = failures();
  for (const key of ['maxSessionsPerRun', 'maxMinutesPerRun', 'maxCostUsdPerRun', 'maxWaitMin', 'checkpointMode',
    'requireVerificationOnStop', 'baselineVerifyOnStart', 'requireAdvisorStopApproval', 'codeReview', 'artPass', 'verify.command', 'hooks']) {
    assert.ok(failuresOnce.includes(key), key);
  }
  paths.workspacesDir = join(paths.root, 'storage');
  assert.match(failures(), /overlap/);
  paths.workspacesDir = join(tmpdir(), 'ephemeral');
  assert.match(failures(), /temp/i);
  const alias = join(paths.root, 'alias');
  symlinkSync(paths.docs, alias, 'junction');
  paths.workspacesDir = join(alias, 'new');
  assert.match(failures(), /link|junction/i);
  paths.workspacesDir = resolvePaths(paths.root).workspacesDir;
  paths.runs = join(alias, 'runs');
  assert.match(failures(), /link|junction/i);
  input.taskSet = config.taskSets[0].name = '../unsafe';
  assert.match(failures(), /task set/i);
});

function project(): { dir: string; paths: Paths } {
  const dir = mkdtempSync(join(tmpdir(), 'symphony-doctor-'));
  execFileSync('git', ['-C', dir, 'init', '-q']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 't@t']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 't']);
  const paths = resolvePaths(dir);
  mkdirSync(paths.tasksDir, { recursive: true });
  writeFileSync(paths.roadmap, '# R\n\n## Phase 1\n\n- [ ] T01 — One\n');
  writeFileSync(join(paths.tasksDir, '01-one.md'), '# T01 — One\n\n## Goal\nx\n\n## Scope\n- a\n\n## Done when\n- pass\n\n## Hand-off\n_(tbd)_\n');
  return { dir, paths };
}

function fakeConfig(): Config {
  return {
    ...DEFAULTS,
    models: {
      workhorse: { provider: 'fake', model: 'test' },
      art: { provider: 'fake', model: 'test' },
      escalation: { provider: 'fake', model: 'test' },
      author: { provider: 'fake', model: 'test' },
      advisor: { provider: 'fake', model: 'test' },
      utility: { role: 'workhorse' },
    },
    advisor: { ...DEFAULTS.advisor, enabled: false },
    watch: { ...DEFAULTS.watch, enabled: false },
    timeoutCheck: { ...DEFAULTS.timeoutCheck, enabled: false },
  };
}

test('doctor warns when no verify command or test script exists, and reports an inferred one', () => {
  const { dir, paths } = project();
  const config = fakeConfig();
  const before = runDoctor({ paths, config, taskCount: 1 });
  const verify = before.find((c) => c.name === 'verify');
  assert.equal(verify?.level, 'warn');
  assert.match(verify?.detail ?? '', /not independently checked/);

  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const after = runDoctor({ paths, config, taskCount: 1 });
  assert.equal(after.find((c) => c.name === 'verify')?.level, 'ok');
  assert.match(after.find((c) => c.name === 'verify')?.detail ?? '', /npm test \[package\.json\]/);
});

test('doctor fails clearly when a configured provider binary path does not exist', () => {
  const { dir, paths } = project();
  const config: Config = {
    ...fakeConfig(),
    models: { ...fakeConfig().models, advisor: { provider: 'gemini', model: 'gemini-test' } },
    providers: { ...DEFAULTS.providers, gemini: { bin: join(dir, 'no-such-gemini'), extraArgs: [] } },
  };
  const checks = runDoctor({ paths, config, skipCatalog: true });
  const fail = checks.find((c) => c.level === 'fail' && c.name === 'provider');
  assert.match(fail?.detail ?? '', /configured binary .* not found at/);
});

test('doctor fails closed for auxiliary providers without enforceable read-only mode and reports context-mode guidance', () => {
  const { paths } = project();
  const config: Config = {
    ...fakeConfig(),
    models: { ...fakeConfig().models, advisor: { provider: 'gemini', model: 'gemini-test' } },
    advisor: { ...DEFAULTS.advisor, enabled: true },
  };
  const checks = runDoctor({ paths, config, skipCatalog: true });
  assert.ok(checks.some((c) => c.name === 'read-only' && c.level === 'fail'));
  assert.ok(checks.some((c) => c.name === 'context-mode' && /mksglu\/context-mode/.test(c.detail)));
  assert.ok(checks.some((c) => c.name === 'node' && c.level === 'ok'));
});

test('doctor fails on a daemon lock held by a live process', async () => {
  const { paths } = project();
  mkdirSync(paths.symphony, { recursive: true });
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' });
  try {
    assert.ok(child.pid);
    writeFileSync(paths.daemonLock, JSON.stringify({ runId: 'r_live', pid: child.pid, taskSet: 'default', startedAt: new Date().toISOString() }));
    const checks = runDoctor({ paths, config: fakeConfig(), skipCatalog: true });
    const lock = checks.find((c) => c.name === 'lock');
    assert.equal(lock?.level, 'fail');
    assert.match(lock?.detail ?? '', /another daemon owns this checkout/);
  } finally {
    child.kill();
  }
});

test('doctor warns about an aliased art reviewer without failing text projects', () => {
  const { paths } = project();
  const config = structuredClone(fakeConfig());
  config.execution.mode = 'goals';
  config.models.advisor = { role: 'art' };
  config.goals.artPass.role = 'advisor';
  const checks = runDoctor({ paths, config, skipCatalog: true, skipAuth: true });
  const warning = checks.find(c => c.name === 'art-review');
  assert.equal(warning?.level, 'warn');
  assert.match(warning!.detail, /independent/);
  assert.match(warning!.detail, /multimodal/);
  assert.equal(DEFAULTS.goals.artPass.role, 'advisor');
  assert.equal(DEFAULTS.goals.codeReview.cadence, 'every_task');
});

test('doctor refuses an image-only reviewer for an audio obligation',()=>{
  const {paths}=project();
  const config=structuredClone(fakeConfig());
  config.execution.mode='goals';
  config.models.advisor={provider:'fake',model:'fixture-image'};
  config.goals.artPass.requiredModalities=['audio'];
  const check=runDoctor({paths,config,skipCatalog:true,skipAuth:true}).find(c=>c.name==='media');
  assert.equal(check?.level,'fail');
  assert.match(check!.detail,/audio/);
});

test('doctor fails when a model accepts PDFs but the pilot has no capture adapter',()=>{
  const {paths}=project();
  const config=structuredClone(fakeConfig());
  config.execution.mode='goals';
  config.execution.profile='trusted_local';
  config.models.advisor={provider:'fake',model:'fixture-media'};
  config.goals.artPass.requiredModalities=['pdf'];
  const check=runDoctor({paths,config,skipCatalog:true,skipAuth:true}).find(c=>c.name==='media');
  assert.equal(check?.level,'fail');
  assert.match(check!.detail,/PDF/);
});
