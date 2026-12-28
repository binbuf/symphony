import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULTS, type Config } from '../src/config.js';
import { runDoctor } from '../src/doctor.js';
import { resolvePaths, type Paths } from '../src/paths.js';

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
